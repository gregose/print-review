// SPDX-License-Identifier: AGPL-3.0-or-later
// inspect_settings and compare_slices: effective settings and output metrics of slice artifacts, bound
// to the hashes of the files they were read from. Engine outputs are normalized here, at the reader
// boundary: OrcaSlicer's statistics.json and Bambu Studio's result.json stay as the engines wrote them.
// A metric no engine output reports is unavailable (null with a reason), never zero or a derived guess.

import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { parseGcode } from "./gcode.mjs";
import { readSliceFolder, readJsonBytes, gcodeFrom3mf, boundedData } from "./toolpath.mjs";
import { resolveFile } from "./sources.mjs";
import { readConfigBlock, effectiveSettings, checkOverrides, checkPresets, normalizeValue, sameValue, specOf } from "./settings.mjs";

export const SETTINGS_REPORT_SCHEMA = "print-review/settings-report@1";
export const COMPARE_REPORT_SCHEMA = "print-review/compare-report@1";
const SLICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ARTIFACT_KINDS = new Set(["orca-statistics", "bambu-result"]);
const MAX_ARTIFACTS = 16;
const LIMITS = { settings: 50, features: 40, materials: 16, layers: 20, list: 50, keys: 50 };

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const round = (v, d = 4) => (num(v) === null ? null : Math.round(v * 10 ** d) / 10 ** d);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const metric = (value, source) => (num(value) === null ? { value: null, reason: `${source} does not report it` } : { value: round(value), source });
const unavailable = (reason) => ({ value: null, reason });

/** Picks the first available metric in priority order; otherwise reports why none was. */
function firstOf(...candidates) {
    for (const [value, source] of candidates) if (num(value) !== null) return { value: round(value), source };
    const sources = candidates.map(([, source]) => source);
    return unavailable(sources.length ? `not reported by ${sources.join(", ")}` : "no source reports it");
}

// ---------- Reading ----------

/** A slice is named by its ID in the session workspace or by a folder (relative to the checkout). */
export async function resolveSliceDir(ref, { workspace, checkout }, what = "slice") {
    const spec = typeof ref === "string" ? { sliceId: ref } : ref;
    if (!isObject(spec)) throw new CanvasError("input_invalid", `${what} must be a slice ID or { sliceId } or { sliceDir }`);
    const given = ["sliceId", "sliceDir"].filter((k) => spec[k] !== undefined);
    if (given.length !== 1) throw new CanvasError("input_invalid", `Give exactly one of sliceId or sliceDir for ${what}`);
    if (spec.sliceId !== undefined) {
        if (typeof spec.sliceId !== "string" || !SLICE_ID.test(spec.sliceId)) throw new CanvasError("input_invalid", `${what}: sliceId must be a slice ID`);
        if (!workspace) throw new CanvasError("workspace_unavailable", "This session has no workspace folder; pass sliceDir instead");
        return { dir: path.join(workspace, "files", "print-review", "slices", spec.sliceId), shown: `slices/${spec.sliceId}` };
    }
    if (typeof spec.sliceDir !== "string" || !spec.sliceDir) throw new CanvasError("input_invalid", `${what}: sliceDir must be a folder path`);
    const { full, info } = await resolveFile(spec.sliceDir, checkout, "Slice folder");
    if (!info.isDirectory()) throw new CanvasError("path_invalid", `Not a folder: ${spec.sliceDir}`);
    return { dir: full, shown: spec.sliceDir };
}

/**
 * Raw engine outputs named by job.json `artifacts` ({ kind, file, sha256, bytes }), each checked against
 * its hash. A job without `artifacts` (written before they existed) may still have statistics.json; it is
 * read and bound to the hash it has now.
 */
export async function readArtifacts(dir, job) {
    const out = { statistics: null, bambuResult: null, artifacts: [] };
    const list = job.artifacts;
    if (list !== undefined) {
        if (!Array.isArray(list) || list.length > MAX_ARTIFACTS) {
            throw new CanvasError("slice_invalid", `job.json artifacts must be a list of at most ${MAX_ARTIFACTS} descriptors`);
        }
        for (const d of list) {
            if (!isObject(d) || typeof d.kind !== "string" || typeof d.file !== "string" || !NAME.test(d.file) || !HEX64.test(d.sha256 ?? "")) {
                throw new CanvasError("slice_invalid", "Each job.json artifacts entry needs a kind, a plain file name in the slice folder and a sha256");
            }
            if (!ARTIFACT_KINDS.has(d.kind)) {
                out.artifacts.push({ kind: boundedData(d.kind), file: d.file, sha256: d.sha256, read: false, note: "unknown kind; not read" });
                continue;
            }
            const read = await readJsonBytes(path.join(dir, d.file), d.file);
            if (read.sha256 !== d.sha256 || (d.bytes !== undefined && d.bytes !== read.bytes.length)) {
                throw new CanvasError("slice_mismatch", `${d.file} does not match its sha256 in job.json artifacts; the slice folder changed after slicing`);
            }
            if (d.kind === "orca-statistics") out.statistics = requireStatistics(read.value, d.file);
            else out.bambuResult = requireBambuResult(read.value, d.file);
            out.artifacts.push({ kind: d.kind, file: d.file, sha256: read.sha256, bytes: read.bytes.length, bound: "job.json artifacts descriptor" });
        }
        return out;
    }
    try {
        const read = await readJsonBytes(path.join(dir, "statistics.json"), "statistics.json");
        out.statistics = requireStatistics(read.value, "statistics.json");
        out.artifacts.push({ kind: "orca-statistics", file: "statistics.json", sha256: read.sha256, bytes: read.bytes.length,
            bound: "hash taken when read; job.json has no artifacts descriptor" });
    } catch (error) {
        if (error.code !== "file_not_found") throw error;
    }
    return out;
}

function requireStatistics(value, file) {
    if (!isObject(value) || !isObject(value.summary)) throw new CanvasError("slice_invalid", `${file} has no summary object; it is not OrcaSlicer statistics`);
    return value;
}

function requireBambuResult(value, file) {
    if (!isObject(value) || !Array.isArray(value.sliced_plates)) throw new CanvasError("slice_invalid", `${file} has no sliced_plates list; it is not a Bambu Studio result`);
    return value;
}

/** A slice folder with its G-code, config block, raw outputs and parsed toolpath. */
export async function readSliceArtifact(dir) {
    const read = await readSliceFolder(dir);
    let gcode = read.buffer;
    let plate = null;
    if (/\.3mf$/i.test(read.file)) ({ buffer: gcode, plate } = gcodeFrom3mf(read.buffer));
    const raw = await readArtifacts(dir, read.job);
    let tp;
    try {
        tp = await parseGcode(gcode);
    } catch (error) {
        throw new CanvasError("gcode_invalid", `Could not parse the G-code: ${error.message}`);
    }
    return {
        job: read.job, jobSha256: read.jobSha256, file: read.file, sha256: read.sha256, plate, transform: read.transform,
        verified: typeof read.job.gcode?.sha256 === "string", config: readConfigBlock(gcode), raw, tp,
    };
}

export function engineOf(job) {
    const name = typeof job.engine?.name === "string" ? job.engine.name : null;
    const id = typeof job.engine?.id === "string" ? job.engine.id
        : name && /orca/i.test(name) ? "orca" : name && /bambu/i.test(name) ? "bambu" : null;
    return boundedData({ id, name, version: job.engine?.version ?? null });
}

function modelHashes(job) {
    const inputs = Array.isArray(job.inputs) ? job.inputs : [];
    const models = inputs.filter((e) => isObject(e) && (e.role === undefined || e.role === "model"));
    if (!models.length || !models.every((e) => typeof e.sha256 === "string" && HEX64.test(e.sha256))) return null;
    return models.map((e) => e.sha256).sort();
}

function identity(art, shown) {
    const inputs = Array.isArray(art.job.inputs) ? art.job.inputs : [];
    return boundedData({
        sliceId: typeof art.job.sliceId === "string" ? art.job.sliceId : null,
        folder: shown,
        jobSha256: art.jobSha256,
        gcode: { file: art.file, sha256: art.sha256, verified: art.verified, ...(art.plate ? { plate: art.plate } : {}) },
        artifacts: art.raw.artifacts,
        models: inputs.filter(isObject).map((e) => ({ label: e.label ?? null, role: e.role ?? null, sha256: e.sha256 ?? null })),
    });
}

// ---------- Metrics ----------

const bambuPlate = (result) => (result ? result.sliced_plates.find(isObject) ?? null : null);

// 2% absorbs the header's two-decimal rounding on small prints without letting a 1000x unit error through.
const VOLUME_TOLERANCE = 0.02;

/**
 * Bambu Studio's "total filament volume [cm^3]" value is mm^3 in the versions seen so far. Its unit is
 * taken from whichever reading equals filament length x cross-section; otherwise it is unavailable.
 */
function labelledVolume(h, config) {
    const raw = h.filamentVolumeLabelledCm3;
    const where = "G-code header total filament volume";
    const diameters = (config?.entries.get("filament_diameter") ?? "").split(/[;,]/).map((v) => Number(v.trim())).filter((v) => v > 0);
    const length = num(h.filamentMm);
    if (length === null || !diameters.length || diameters.some((d) => d !== diameters[0])) {
        return unavailable(`${where} is labelled cm^3 but its unit can't be confirmed without the filament length and a single filament_diameter`);
    }
    const expected = length * Math.PI * (diameters[0] / 2) ** 2;
    const near = (v) => Math.abs(v - expected) <= VOLUME_TOLERANCE * expected;
    if (near(raw)) return { value: round(raw), source: `${where} (labelled cm^3, but the value is mm^3: it equals filament length x cross-section)` };
    if (near(raw * 1000)) return { value: round(raw * 1000), source: where };
    return unavailable(`${where} (${raw}) matches neither cm^3 nor mm^3 for ${round(length)} mm of ${diameters[0]} mm filament (${round(expected)} mm^3)`);
}

/**
 * Normalized output metrics. `estimate` values are the slicer's predictions; `counted` values are summed
 * from the G-code moves; nothing here is a physically measured print.
 */
export function metricsOf(art) {
    const { tp } = art;
    const h = tp.header;
    const stats = art.raw.statistics;
    const s = stats?.summary ?? null;
    const plate = bambuPlate(art.raw.bambuResult);
    const statsSrc = "statistics.json";
    const resultSrc = "result.json";
    const objects = Array.isArray(stats?.objects) ? stats.objects.filter(isObject) : null;
    const sumObjects = (key) => (objects?.length && objects.every((o) => num(o[key]) !== null) ? objects.reduce((n, o) => n + o[key], 0) : null);
    const bambuFilaments = Array.isArray(plate?.filaments) ? plate.filaments.filter(isObject) : null;
    const bambuTotalG = bambuFilaments?.length && bambuFilaments.every((f) => num(f.total_used_g) !== null)
        ? bambuFilaments.reduce((n, f) => n + f.total_used_g, 0) : null;
    const statFeatures = isObject(s?.features) ? s.features : null;
    const lastZ = tp.layers.length ? tp.layers[tp.layers.length - 1].z : null;

    const totals = {
        estimatedPrintS: firstOf([s?.time, `${statsSrc} summary.time`], [plate?.total_predication, `${resultSrc} total_predication`],
            [h.totalTimeSeconds, "G-code header estimate"]),
        filamentLengthMm: firstOf([h.filamentMm, "G-code header"],
            [Array.isArray(s?.filaments) && s.filaments.length && s.filaments.every((f) => num(f?.length) !== null)
                ? s.filaments.reduce((n, f) => n + f.length, 0) : null, `${statsSrc} summary.filaments`]),
        filamentVolumeMm3: num(h.filamentCm3) !== null || num(h.filamentVolumeLabelledCm3) === null
            ? firstOf([num(h.filamentCm3) === null ? null : h.filamentCm3 * 1000, "G-code header"], [s?.volume, `${statsSrc} summary.volume`])
            : labelledVolume(h, art.config),
        filamentWeightG: firstOf([h.filamentG, "G-code header"], [s?.weight, `${statsSrc} summary.weight`], [bambuTotalG, `${resultSrc} filaments total_used_g`]),
        extrudedFilamentMm: metric(tp.totals.filamentMm, "counted from G-code extrusion moves"),
        travelMm: metric(tp.totals.travelMm, "counted from G-code travel moves"),
        layers: metric(tp.layers.length, "counted from G-code layer changes"),
        maxZMm: firstOf([h.maxZ, "G-code header"], [lastZ, "last G-code layer"]),
        filamentChanges: firstOf([s?.filament_changes, `${statsSrc} summary.filament_changes`], [plate?.filament_change_times, `${resultSrc} filament_change_times`]),
    };

    // OrcaSlicer splits each filament into model, support, prime tower and flush; a split it lists is a
    // reported value (0 included). Anything no output lists stays unavailable.
    const statFilaments = Array.isArray(s?.filaments) ? s.filaments.filter(isObject) : null;
    const split = (part, key) => (statFilaments?.length && statFilaments.every((f) => num(f[part]?.[key]) !== null)
        ? statFilaments.reduce((n, f) => n + f[part][key], 0) : null);
    const splitMetric = (part, key, what) => {
        if (split(part, key) !== null) return metric(split(part, key), `${statsSrc} summary.filaments ${part}.${key}`);
        return unavailable(stats ? `${statsSrc} does not split filament ${what}` : `no engine output reports ${what}`);
    };
    const accounting = {
        modelWeightG: split("model", "weight") !== null ? splitMetric("model", "weight", "model material")
            : objects ? metric(sumObjects("weight"), `${statsSrc} objects weight`) : unavailable("no engine output reports model material separately"),
        supportWeightG: split("support", "weight") !== null ? splitMetric("support", "weight", "support material")
            : objects ? metric(sumObjects("support_weight"), `${statsSrc} objects support_weight`) : unavailable("no engine output reports support material"),
        supportInterfaceWeightG: unavailable("no engine output reports support interface material separately"),
        primeTowerWeightG: splitMetric("prime_tower", "weight", "prime tower material"),
        flushWeightG: plate && !stats ? unavailable(`${resultSrc} reports flush time only, not material`) : splitMetric("flush", "weight", "flush material"),
        wasteWeightG: unavailable("no engine output reports a waste total; it is not derived from other totals"),
    };

    const materials = [];
    if (Array.isArray(s?.filaments)) {
        for (const f of s.filaments.filter(isObject).slice(0, LIMITS.materials)) {
            materials.push({ index: num(f.id), lengthMm: round(f.length), volumeMm3: round(f.volume), weightG: round(f.weight),
                modelWeightG: round(f.model?.weight), supportWeightG: round(f.support?.weight), primeTowerWeightG: round(f.prime_tower?.weight),
                flushWeightG: round(f.flush?.weight), source: statsSrc });
        }
    } else if (bambuFilaments) {
        for (const f of bambuFilaments.slice(0, LIMITS.materials)) {
            materials.push({ index: num(f.id), filamentId: boundedData(f.filament_id ?? null), mainUsedG: round(f.main_used_g), totalUsedG: round(f.total_used_g),
                lengthMm: null, volumeMm3: null, source: resultSrc, note: "main_used_g and total_used_g are as reported; their difference is not labelled waste" });
        }
    }

    const features = {};
    if (statFeatures) {
        for (const [name, f] of Object.entries(statFeatures)) if (isObject(f)) features[name] = { timeS: round(f.time, 2), volumeMm3: round(f.volume), weightG: round(f.weight), source: statsSrc };
    } else if (isObject(plate?.feature_type_times)) {
        for (const [name, t] of Object.entries(plate.feature_type_times)) features[name] = { timeS: round(t, 2), volumeMm3: null, weightG: null, source: `${resultSrc} feature_type_times` };
    }
    const roles = {};
    for (const [name, r] of Object.entries(tp.totals.roles)) roles[name] = { pathMm: r.pathMm, filamentMm: r.filamentMm, moves: r.moves };

    const statLayers = Array.isArray(stats?.layers) ? stats.layers : null;
    const layers = tp.layers.map((layer, i) => {
        const st = tp.rangeStats(layer.firstMove, layer.endMove);
        const engine = statLayers?.[i];
        const matched = isObject(engine) && num(engine.z) !== null && Math.abs(engine.z - layer.z) <= 1e-3;
        return {
            index: i, zMm: round(layer.z), heightMm: round(layer.height),
            filamentMm: st.filamentMm, pathMm: round(Object.values(st.roles).reduce((n, r) => n + r.pathMm, 0), 3),
            estimatedS: matched ? round(engine.time, 3) : null, weightG: matched ? round(engine.weight, 5) : null,
        };
    });

    return { totals, accounting, materials, features: boundedData(features), roles, layers };
}

// ---------- Reports ----------

async function saveReport(workspace, name, report) {
    if (!workspace) return { saved: false, reason: "This session has no workspace folder, so the detailed report was not saved" };
    const dir = path.join(workspace, "files", "print-review", "reports");
    await mkdir(dir, { recursive: true });
    if ((await lstat(dir)).isSymbolicLink()) throw new CanvasError("path_invalid", "The reports folder is a symlink; refusing to write through it");
    const text = `${JSON.stringify(report, null, 2)}\n`;
    const target = path.join(dir, name);
    const tmp = path.join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
    await writeFile(tmp, text, { flag: "wx" });
    await rename(tmp, target);
    return { saved: true, path: `files/print-review/reports/${name}`, sha256: sha256(text), bytes: Buffer.byteLength(text) };
}

const bindingName = (prefix, ...parts) => `${prefix}-${sha256(parts.join("\n")).slice(0, 16)}.json`;

// ---------- inspect_settings ----------

function overridesOf(job) {
    return isObject(job.overrides) ? job.overrides : {};
}

const MEASURED_PRINT = unavailable("no physical print is recorded with a slice; record measured time and mass separately from these estimates");

function settingsView(art) {
    const overrides = overridesOf(art.job);
    if (!art.config) return null;
    const effective = effectiveSettings(art.config.entries, overrides);
    const overrideChecks = checkOverrides(art.config.entries, overrides);
    const presets = checkPresets(art.config.entries, art.job.profiles);
    const presetList = [["machine", presets.machine], ["process", presets.process], ...presets.filaments.map((p, i) => [`filament ${i + 1}`, p])];
    const mismatches = [
        ...presetList.filter(([, p]) => p.status === "mismatch").map(([what, p]) => ({ kind: "preset", what, requested: p.requested, observed: p.observed })),
        ...overrideChecks.filter((o) => o.status === "mismatch").map((o) => ({ kind: "override", key: o.key, requested: o.requested, effective: o.effective })),
    ];
    const missing = [
        ...overrideChecks.filter((o) => o.status === "unavailable").map((o) => ({ kind: "override", key: o.key, reason: o.reason })),
        ...presetList.filter(([, p]) => p.status === "unavailable").map(([what, p]) => ({ kind: "preset", what, reason: p.reason ?? "the G-code does not name this preset" })),
        ...effective.unavailable.map((u) => ({ kind: "setting", ...u })),
    ];
    return { effective, overrideChecks, presets, mismatches, missing };
}

/** inspect_settings: requested input (job.json) against the effective settings in the G-code. */
export async function inspectSettings(input, { workspace, checkout }) {
    const { dir, shown } = await resolveSliceDir({ sliceId: input.sliceId, sliceDir: input.sliceDir }, { workspace, checkout });
    if (input.keys !== undefined && (!Array.isArray(input.keys) || input.keys.length > LIMITS.keys || !input.keys.every((k) => typeof k === "string" && /^[A-Za-z0-9_.\-[\]]{1,128}$/.test(k)))) {
        throw new CanvasError("input_invalid", `keys must be a list of up to ${LIMITS.keys} config key names`);
    }
    const art = await readSliceArtifact(dir);
    const view = settingsView(art);
    if (!view) {
        throw new CanvasError("gcode_invalid", "The G-code has no slicer config block (; CONFIG_BLOCK_START or ; prusaslicer_config), so its effective settings can't be read");
    }
    const metrics = metricsOf(art);
    const overrides = overridesOf(art.job);
    const keys = {};
    for (const key of input.keys ?? []) {
        keys[key] = art.config.entries.has(key)
            ? { ...normalizeValue(key, art.config.entries.get(key)), source: Object.hasOwn(overrides, key) ? "override" : "preset" }
            : { status: "unavailable", reason: "not in the G-code config block" };
    }
    const engine = engineOf(art.job);
    const time = {
        estimatedPrintS: metrics.totals.estimatedPrintS,
        measuredPrintS: MEASURED_PRINT,
        sliceRunMs: num(art.job.durationMs) === null ? unavailable("job.json has no durationMs")
            : { value: art.job.durationMs, source: "job.json durationMs: measured wall-clock time of the slicer run, not print time" },
    };
    const allSettings = Object.fromEntries([...art.config.entries].map(([key, raw]) => [key, { ...normalizeValue(key, raw), source: Object.hasOwn(overrides, key) ? "override" : "preset" }]));
    const id = identity(art, shown);
    const report = await saveReport(workspace, bindingName("settings", art.jobSha256, art.sha256), {
        schema: SETTINGS_REPORT_SCHEMA, createdAt: new Date().toISOString(), slice: id, engine,
        requested: { profiles: art.job.profiles ?? null, overrides }, presets: view.presets, overrides: view.overrideChecks,
        mismatches: view.mismatches, unavailable: view.missing, derived: view.effective.derived, time,
        config: { format: art.config.format, closed: art.config.closed, truncated: art.config.truncated, settings: allSettings },
    });
    return {
        slice: id,
        engine,
        requested: boundedData({ note: "job.json: the profiles and overrides that were asked for", profiles: art.job.profiles ?? null, overrides }),
        presets: boundedData(view.presets),
        effective: {
            note: "G-code config block: the values the slicer used. source is override (requested in job.json) or preset (inherited, not overridden).",
            format: art.config.format,
            keys: art.config.entries.size,
            ...(art.config.truncated || !art.config.closed ? { warning: "the config block was cut short or not closed; some keys may be missing" } : {}),
            groups: boundedData(view.effective.groups),
            derived: boundedData(view.effective.derived),
        },
        overrides: boundedData(view.overrideChecks.slice(0, LIMITS.list)),
        mismatches: boundedData(view.mismatches.slice(0, LIMITS.list)),
        unavailable: boundedData(view.missing.slice(0, LIMITS.list)),
        ...(input.keys ? { keys: boundedData(keys) } : {}),
        time,
        report,
    };
}

// ---------- compare_slices ----------

function sameMatrix(a, b) {
    return Array.isArray(a) && Array.isArray(b) && a.length === 16 && b.length === 16 && a.every((v, i) => num(v) !== null && Math.abs(v - b[i]) <= 1e-6);
}

function check(name, baseline, candidate, equal = (x, y) => JSON.stringify(x) === JSON.stringify(y), unavailableWhy = "not recorded") {
    if (baseline === null || baseline === undefined || candidate === null || candidate === undefined) {
        return { name, status: "unavailable", baseline: baseline ?? null, candidate: candidate ?? null, reason: unavailableWhy };
    }
    return { name, status: equal(baseline, candidate) ? "same" : "different", baseline, candidate };
}

function presetIdentity(p) {
    if (!p || p.status === "unavailable" && !p.observed?.settingsId) return null;
    return { requested: p.requested?.inherits ?? p.requested?.name ?? null, observed: p.observed?.inherits ?? p.observed?.settingsId ?? null };
}

function profileHashes(job) {
    const p = job.profiles;
    if (!isObject(p)) return null;
    const list = [p.machine, p.process, ...(Array.isArray(p.filaments) ? p.filaments : [])];
    return list.every((x) => isObject(x) && typeof x.sha256 === "string") ? list.map((x) => x.sha256) : null;
}

function comparability(a, b, va, vb) {
    const placement = (art) => (Array.isArray(art.job.placement?.modelToBed) ? art.job.placement.modelToBed : null);
    const engine = (art) => { const e = engineOf(art.job); return e.name ? e : null; };
    const checks = [
        check("model", modelHashes(a.job), modelHashes(b.job), undefined, "a model sha256 is missing from job.json inputs"),
        check("placement", placement(a), placement(b), sameMatrix, "job.json has no placement.modelToBed"),
        check("engine", engine(a), engine(b), undefined, "job.json has no engine name"),
        check("machine preset", presetIdentity(va?.presets.machine), presetIdentity(vb?.presets.machine), undefined, "the preset is not recorded"),
        check("process preset", presetIdentity(va?.presets.process), presetIdentity(vb?.presets.process), undefined, "the preset is not recorded"),
        check("filament presets", va ? va.presets.filaments.map(presetIdentity) : null, vb ? vb.presets.filaments.map(presetIdentity) : null, undefined, "the presets are not recorded"),
    ];
    const ha = profileHashes(a.job), hb = profileHashes(b.job);
    if (ha || hb) checks.push(check("preset contents", ha, hb, undefined, "only one slice records expanded preset hashes"));
    if (isObject(a.job.profiles?.source) || isObject(b.job.profiles?.source)) {
        checks.push(check("profile source", a.job.profiles?.source ?? null, b.job.profiles?.source ?? null, undefined, "only one slice records its profile source"));
    }
    checks.push({ name: "G-code hashes", status: a.verified && b.verified ? "verified" : "unverified",
        ...(a.verified && b.verified ? {} : { reason: "job.json lacks a G-code sha256, so the output can't be tied to the job" }) });
    const status = Object.fromEntries(checks.map((c) => [c.name, c.status]));
    const inputsSame = ["model", "placement", "engine"].every((n) => status[n] === "same");
    const presetsSame = ["machine preset", "process preset", "filament presets"].every((n) => status[n] === "same")
        && (status["preset contents"] ?? "same") === "same" && (status["profile source"] ?? "same") === "same";
    const verified = status["G-code hashes"] === "verified";
    const reasons = checks.filter((c) => !["same", "verified"].includes(c.status)).map((c) => `${c.name}: ${c.status}${c.reason ? ` (${c.reason})` : ""}`);
    let kind;
    if (verified && a.sha256 === b.sha256) kind = "identical output";
    else if (verified && inputsSame && presetsSame) kind = "controlled settings comparison";
    else if (verified && inputsSame) kind = "preset comparison";
    else kind = "uncontrolled";
    const meaning = {
        "identical output": "both slices produced byte-identical G-code",
        "controlled settings comparison": "same model, placement, engine and presets; differences come from the settings",
        "preset comparison": "same model, placement and engine, but different presets; many settings may differ together",
        uncontrolled: "the inputs differ or can't be verified; output deltas are not attributable to settings alone",
    }[kind];
    return { kind, controlled: kind === "identical output" || kind === "controlled settings comparison", meaning, reasons, checks: boundedData(checks) };
}

function delta(ma, mb) {
    const out = { baseline: ma.value, candidate: mb.value };
    if (ma.value === null || mb.value === null) {
        const why = ma.value === null && mb.value === null && ma.reason === mb.reason ? ma.reason
            : [ma.value === null ? `baseline: ${ma.reason}` : null, mb.value === null ? `candidate: ${mb.reason}` : null].filter(Boolean).join("; ");
        return { ...out, status: "unavailable", reason: why };
    }
    if (ma.source !== mb.source) return { ...out, status: "unavailable", reason: `reported by different sources (${ma.source} vs ${mb.source})` };
    const d = round(mb.value - ma.value);
    return {
        ...out, source: ma.source, delta: d,
        ...(ma.value === 0 ? { percent: null, percentNote: "the baseline is zero, so no percentage change is defined" } : { percent: round((d / Math.abs(ma.value)) * 100, 2) }),
    };
}

const valueOf = (v, source) => (num(v) === null ? unavailable(`${source} does not report it`) : { value: v, source });

// Fields neither side's engine output has (Bambu's used grams on two Orca slices) are left out.
function compareFields(a, b, fields, sourceA, sourceB) {
    const out = {};
    for (const f of fields) {
        if (a?.[f] === undefined && b?.[f] === undefined) continue;
        out[f] = delta(valueOf(a?.[f], sourceA), valueOf(b?.[f], sourceB));
    }
    return out;
}

function settingsChanges(va, vb, a, b) {
    if (!va || !vb) {
        const which = [!va ? "baseline" : null, !vb ? "candidate" : null].filter(Boolean).join(" and ");
        return { status: "unavailable", reason: `the ${which} G-code has no config block`, changes: [] };
    }
    const ea = a.config.entries, eb = b.config.entries;
    const oa = overridesOf(a.job), ob = overridesOf(b.job);
    const changes = [];
    for (const key of new Set([...ea.keys(), ...eb.keys()])) {
        const ra = ea.get(key), rb = eb.get(key);
        if (ra === rb) continue;
        const na = ra === undefined ? null : normalizeValue(key, ra);
        const nb = rb === undefined ? null : normalizeValue(key, rb);
        if (na && nb && na.type === nb.type && sameValue(na, nb)) continue;
        const change = { key, group: specOf(key)?.group ?? null, baseline: na?.raw ?? null, candidate: nb?.raw ?? null };
        if (!na || !nb) change.note = `only in the ${na ? "baseline" : "candidate"} config`;
        if (na?.type === "number" && nb?.type === "number") change.delta = round(nb.value - na.value, 6);
        if (Object.hasOwn(oa, key) || Object.hasOwn(ob, key)) change.requested = { baseline: oa[key] ?? null, candidate: ob[key] ?? null };
        changes.push(change);
    }
    const rank = (c) => (c.requested ? 0 : c.group ? 1 : 2);
    changes.sort((x, y) => rank(x) - rank(y) || x.key.localeCompare(y.key));
    const requestedOnly = [...new Set([...Object.keys(oa), ...Object.keys(ob)])]
        .filter((k) => JSON.stringify(oa[k] ?? null) !== JSON.stringify(ob[k] ?? null))
        .map((k) => ({ key: k, baseline: oa[k] ?? null, candidate: ob[k] ?? null }));
    return { status: "compared", count: changes.length, changes, requestedChanges: requestedOnly };
}

function layerComparison(ma, mb) {
    const la = ma.layers, lb = mb.layers;
    let firstDiff = -1;
    const n = Math.min(la.length, lb.length);
    for (let i = 0; i < n; i++) {
        if (Math.abs(la[i].zMm - lb[i].zMm) > 1e-4 || (la[i].heightMm !== null && lb[i].heightMm !== null && Math.abs(la[i].heightMm - lb[i].heightMm) > 1e-4)) {
            firstDiff = i;
            break;
        }
    }
    if (firstDiff < 0 && la.length !== lb.length) firstDiff = n;
    const range = (l) => (l.length ? `${l.length} layers, z ${l[0].zMm} to ${l[l.length - 1].zMm} mm` : "no layers");
    if (firstDiff >= 0) {
        const at = (l) => (l[firstDiff] ? `z ${l[firstDiff].zMm} mm` : "no layer");
        return {
            compared: false,
            reason: `The layer schedules differ (baseline ${range(la)}; candidate ${range(lb)}; first difference at layer ${firstDiff}: ${at(la)} vs ${at(lb)}). `
                + "Index-to-index deltas would compare different heights, so per-layer deltas are not reported.",
            all: null,
        };
    }
    const all = la.map((x, i) => {
        const y = lb[i];
        const row = { index: i, zMm: x.zMm, filamentMm: { baseline: x.filamentMm, candidate: y.filamentMm, delta: round(y.filamentMm - x.filamentMm) },
            pathMm: { baseline: x.pathMm, candidate: y.pathMm, delta: round(y.pathMm - x.pathMm, 3) } };
        if (x.estimatedS !== null && y.estimatedS !== null) row.estimatedS = { baseline: x.estimatedS, candidate: y.estimatedS, delta: round(y.estimatedS - x.estimatedS, 3) };
        return row;
    });
    const changed = all.filter((r) => r.filamentMm.delta !== 0 || r.pathMm.delta !== 0 || (r.estimatedS && r.estimatedS.delta !== 0));
    const largest = [...changed].sort((x, y) => Math.abs(y.filamentMm.delta) - Math.abs(x.filamentMm.delta) || x.index - y.index).slice(0, LIMITS.layers);
    return { compared: true, schedule: range(la), changedLayers: changed.length, largestFilamentChanges: largest, all };
}

/** compare_slices: settings, comparability checks and output deltas of two slices. */
export async function compareSlices(input, { workspace, checkout }) {
    if (input.baseline === undefined || input.candidate === undefined) throw new CanvasError("input_invalid", "Give baseline and candidate slices");
    const ra = await resolveSliceDir(input.baseline, { workspace, checkout }, "baseline");
    const rb = await resolveSliceDir(input.candidate, { workspace, checkout }, "candidate");
    const a = await readSliceArtifact(ra.dir);
    const b = await readSliceArtifact(rb.dir);
    const va = settingsView(a), vb = settingsView(b);
    const ma = metricsOf(a), mb = metricsOf(b);
    const comp = comparability(a, b, va, vb);
    const settings = settingsChanges(va, vb, a, b);
    const totals = Object.fromEntries(Object.keys(ma.totals).map((k) => [k, delta(ma.totals[k], mb.totals[k])]));
    const accounting = Object.fromEntries(Object.keys(ma.accounting).map((k) => [k, delta(ma.accounting[k], mb.accounting[k])]));
    const materialIndexes = [...new Set([...ma.materials, ...mb.materials].map((m) => m.index))].slice(0, LIMITS.materials);
    const materials = materialIndexes.map((index) => {
        const x = ma.materials.find((m) => m.index === index), y = mb.materials.find((m) => m.index === index);
        return { index, ...compareFields(x, y, ["lengthMm", "volumeMm3", "weightG", "modelWeightG", "supportWeightG", "primeTowerWeightG", "flushWeightG", "mainUsedG", "totalUsedG"], x?.source ?? "baseline", y?.source ?? "candidate") };
    });
    const featureNames = [...new Set([...Object.keys(ma.features), ...Object.keys(mb.features)])];
    const features = Object.fromEntries(featureNames.map((name) => {
        const x = ma.features[name], y = mb.features[name];
        return [name, compareFields(x, y, ["timeS", "volumeMm3", "weightG"], x?.source ?? "baseline (feature not listed)", y?.source ?? "candidate (feature not listed)")];
    }));
    const roleNames = [...new Set([...Object.keys(ma.roles), ...Object.keys(mb.roles)])];
    const roles = Object.fromEntries(roleNames.map((name) => {
        const counted = "counted from G-code";
        const x = ma.roles[name] ?? { pathMm: 0, filamentMm: 0 }, y = mb.roles[name] ?? { pathMm: 0, filamentMm: 0 };
        return [name, compareFields(x, y, ["pathMm", "filamentMm"], counted, counted)];
    }));
    const layers = layerComparison(ma, mb);
    const side = (art, id, view) => ({ ...id, engine: engineOf(art.job), mismatches: boundedData(view?.mismatches.slice(0, LIMITS.list) ?? []) });
    const baseline = side(a, identity(a, ra.shown), va);
    const candidate = side(b, identity(b, rb.shown), vb);
    const time = { note: "estimatedPrintS is the slicer's estimate for each slice", measuredPrintS: MEASURED_PRINT };
    const report = await saveReport(workspace, bindingName("compare", a.jobSha256, a.sha256, b.jobSha256, b.sha256), {
        schema: COMPARE_REPORT_SCHEMA, createdAt: new Date().toISOString(), baseline, candidate, comparability: comp,
        settings, totals, accounting, materials, features, roles, layers, time,
    });
    const { all: _all, ...layerSummary } = layers;
    return {
        baseline,
        candidate,
        comparability: comp,
        settings: { ...settings, changes: boundedData(settings.changes.slice(0, LIMITS.settings)), requestedChanges: boundedData(settings.requestedChanges.slice(0, LIMITS.list)),
            ...(settings.count > LIMITS.settings ? { more: `${settings.count - LIMITS.settings} more changes in the saved report` } : {}) },
        totals,
        accounting,
        materials,
        features: Object.fromEntries(Object.entries(features).slice(0, LIMITS.features)),
        roles,
        layers: layerSummary,
        time,
        report,
    };
}

// ---------- Panel overview ----------

// The settings a reviewer looks at first, in the order the toolpath inspector lists them.
export const KEY_SETTINGS = [
    ["layer_height", "Layer height"], ["initial_layer_print_height", "First layer height"], ["wall_loops", "Walls"],
    ["sparse_infill_density", "Infill"], ["sparse_infill_pattern", "Infill pattern"], ["top_shell_layers", "Top layers"],
    ["bottom_shell_layers", "Bottom layers"], ["nozzle_diameter", "Nozzle"], ["nozzle_temperature", "Nozzle temperature"],
    ["curr_bed_type", "Plate"], ["enable_support", "Supports"], ["filament_type", "Material"],
];
const OVERVIEW_COMPARES = 4;
const COMPARE_FILE = /^compare-[0-9a-f]{16}\.json$/;

/**
 * Read-only slice summary for the toolpath inspector: engine, presets, requested overrides against the
 * effective values, key settings and the slicer's estimates. Unavailable values carry a reason.
 * `art` is { job, sha256, verified, config, raw, tp }; a plain G-code file passes an empty job.
 */
export function sliceOverview(art) {
    const view = settingsView(art);
    const entries = art.config?.entries;
    // Per-extruder lists with one repeated value read as that value.
    const typed = (key) => (entries?.has(key) ? normalizeValue(key, entries.get(key)) : null);
    const plain = (key) => {
        const v = typed(key);
        if (!v) return null;
        if (v.type === "list") return new Set(v.value.map(String)).size === 1 ? String(v.value[0]) : v.value.map(String).join(", ");
        return String(v.value ?? v.raw);
    };
    const overrides = overridesOf(art.job);
    const settings = entries ? KEY_SETTINGS.filter(([key]) => entries.has(key)).map(([key, label]) => ({
        key, label, value: plain(key), unit: typed(key).unit ?? null, source: Object.hasOwn(overrides, key) ? "override" : "preset",
    })) : [];
    const presetRow = (what, p) => ({ what, requested: p.requested?.name ?? null, used: p.observed.settingsId, status: p.status });
    const presets = view ? [presetRow("Printer", view.presets.machine), presetRow("Process", view.presets.process),
        ...view.presets.filaments.map((p, i) => presetRow(view.presets.filaments.length > 1 ? `Filament ${i + 1}` : "Filament", p))] : [];
    const metrics = metricsOf(art);
    const featureTimes = Object.entries(metrics.features)
        .filter(([, f]) => num(f?.timeS) !== null && f.timeS > 0)
        .map(([name, f]) => ({ name, seconds: f.timeS }))
        .sort((a, b) => b.seconds - a.seconds)
        .slice(0, 20);
    return boundedData({
        engine: engineOf(art.job),
        sliceId: typeof art.job.sliceId === "string" ? art.job.sliceId : null,
        verified: Boolean(art.verified),
        printer: plain("printer_settings_id") ?? plain("printer_model"),
        filament: plain("filament_settings_id"),
        presets,
        overrides: view ? view.overrideChecks.slice(0, 20) : [],
        mismatches: view ? view.mismatches.length : 0,
        settings,
        ...(view ? {} : { settingsUnavailable: "The G-code has no slicer config block, so its settings can't be read" }),
        estimates: {
            printTimeS: metrics.totals.estimatedPrintS,
            filamentWeightG: metrics.totals.filamentWeightG,
            filamentLengthMm: metrics.totals.filamentLengthMm,
            filamentVolumeMm3: metrics.totals.filamentVolumeMm3,
        },
        measured: "No physical print is recorded with a slice; these are the slicer's estimates.",
        featureTimes,
        featureTimesSource: featureTimes.length ? Object.values(metrics.features)[0]?.source ?? null : null,
    });
}

/** Builds the overview for a slice folder or a plain G-code buffer, without writing anything. */
export async function readSliceOverview({ dir, job = {}, sha256, gcode, tp }) {
    let raw = { statistics: null, bambuResult: null, artifacts: [] };
    let warning;
    if (dir) {
        try {
            raw = await readArtifacts(dir, job);
        } catch (error) {
            warning = error.message;
        }
    }
    const overview = sliceOverview({ job, sha256, verified: typeof job.gcode?.sha256 === "string", config: readConfigBlock(gcode), raw, tp });
    return warning ? { ...overview, warning: boundedData(warning) } : overview;
}

/**
 * Compare reports in the session workspace that include this G-code (by sha256), newest first, reduced
 * to what the inspector shows. Read-only; unreadable reports are skipped.
 */
export async function compareSummaries(workspace, gcodeSha256) {
    if (!workspace || !HEX64.test(gcodeSha256 ?? "")) return [];
    const dir = path.join(workspace, "files", "print-review", "reports");
    let names;
    try {
        if ((await lstat(dir)).isSymbolicLink()) return [];
        names = (await readdir(dir)).filter((n) => COMPARE_FILE.test(n)).slice(0, 200);
    } catch {
        return [];
    }
    const out = [];
    for (const name of names) {
        let report;
        try {
            report = (await readJsonBytes(path.join(dir, name), name)).value;
        } catch {
            continue;
        }
        if (!isObject(report) || report.schema !== COMPARE_REPORT_SCHEMA) continue;
        const role = report.baseline?.gcode?.sha256 === gcodeSha256 ? "baseline" : report.candidate?.gcode?.sha256 === gcodeSha256 ? "candidate" : null;
        if (!role) continue;
        const other = role === "baseline" ? report.candidate : report.baseline;
        const changes = Array.isArray(report.settings?.changes) ? report.settings.changes : [];
        out.push(boundedData({
            report: `files/print-review/reports/${name}`,
            createdAt: typeof report.createdAt === "string" ? report.createdAt : null,
            role,
            other: { sliceId: other?.sliceId ?? null, folder: other?.folder ?? null },
            kind: report.comparability?.kind ?? null,
            controlled: report.comparability?.controlled === true,
            meaning: report.comparability?.meaning ?? null,
            settingChanges: num(report.settings?.count) ?? changes.length,
            changes: changes.slice(0, 8).map((c) => ({ key: c.key, baseline: c.baseline, candidate: c.candidate })),
            totals: Object.fromEntries(["estimatedPrintS", "filamentWeightG", "filamentLengthMm"].filter((k) => isObject(report.totals?.[k]))
                .map((k) => { const t = report.totals[k]; return [k, { baseline: t.baseline, candidate: t.candidate, delta: t.delta ?? null, percent: t.percent ?? null, reason: t.reason ?? null }]; })),
        }));
    }
    out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return out.slice(0, OVERVIEW_COMPARES);
}
