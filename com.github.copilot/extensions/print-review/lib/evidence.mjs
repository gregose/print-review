// SPDX-License-Identifier: MIT
// inspect_settings and compare_slices: effective settings and output metrics of slice artifacts, bound
// to the hashes of the files they were read from. Engine outputs are normalized here, at the reader
// boundary: OrcaSlicer's statistics.json and Bambu Studio's result.json stay as the engines wrote them.
// A metric no engine output reports is unavailable (null with a reason), never zero or a derived guess.

import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { MAX_TOOL, MODEL_ROLES, headerAmount, parseGcode, roleOf, toolSummary } from "./gcode.mjs";
import { KEY_SETTINGS, comparisonInputs, presetRows, sliceInputs } from "./inputs.mjs";
import { observeModifier } from "./modifier-paths.mjs";
import { editableModifier, maskPositions, sameRegion } from "./modifiers.mjs";
import { MASK } from "./mask-geometry.mjs";
import { MASK_FILE, MASK_KIND } from "./masks.mjs";
import { checkJobTarget, publishTrials, TRIALS, trialWorkspace } from "./trials.mjs";
import { readSliceFolder, readJsonBytes, gcodeFrom3mf, boundedData } from "./toolpath.mjs";
import { resolveFile } from "./sources.mjs";
import { readConfigBlock, effectiveSettings, checkOverrides, checkPresets, normalizeValue, requestedText, sameDryingValue, sameValue, settingSource, specOf } from "./settings.mjs";

export const SETTINGS_REPORT_SCHEMA = "print-review/settings-report@1";
export const COMPARE_REPORT_SCHEMA = "print-review/compare-report@1";
const SLICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ARTIFACT_KINDS = new Set(["orca-statistics", "bambu-result"]);
const MAX_ARTIFACTS = 16;
const LIMITS = { settings: 50, features: 40, materials: MAX_TOOL, layers: 20, list: 50, keys: 50 };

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
export async function resolveSliceDir(ref, { workspace, checkout }, what = "toolpath") {
    const spec = typeof ref === "string" ? { sliceId: ref } : ref;
    if (!isObject(spec)) throw new CanvasError("input_invalid", `${what} must be a job ID or { sliceId } or { sliceDir }`);
    const given = ["sliceId", "sliceDir"].filter((k) => spec[k] !== undefined);
    if (given.length !== 1) throw new CanvasError("input_invalid", `Give exactly one of sliceId or sliceDir for ${what}`);
    if (spec.sliceId !== undefined) {
        if (typeof spec.sliceId !== "string" || !SLICE_ID.test(spec.sliceId)) throw new CanvasError("input_invalid", `${what}: sliceId must be a job ID`);
        if (!workspace) throw new CanvasError("workspace_unavailable", "This session has no workspace folder; pass sliceDir instead");
        return { dir: path.join(workspace, "files", "print-review", "slices", spec.sliceId), shown: `slices/${spec.sliceId}` };
    }
    if (typeof spec.sliceDir !== "string" || !spec.sliceDir) throw new CanvasError("input_invalid", `${what}: sliceDir must be a folder path`);
    const { full, info } = await resolveFile(spec.sliceDir, checkout, "Job folder");
    if (!info.isDirectory()) throw new CanvasError("path_invalid", `Not a folder: ${spec.sliceDir}`);
    return { dir: full, shown: spec.sliceDir };
}

/**
 * Raw engine outputs named by job.json `artifacts` ({ kind, file, sha256, bytes }), each checked against
 * its hash. A job without `artifacts` (written before they existed) may still have statistics.json; it is
 * read and bound to the hash it has now.
 */
export async function readArtifacts(dir, job, files) {
    const out = { statistics: null, bambuResult: null, artifacts: [] };
    const list = job.artifacts;
    if (list !== undefined) {
        if (!Array.isArray(list) || list.length > MAX_ARTIFACTS) {
            throw new CanvasError("slice_invalid", `job.json artifacts must be a list of at most ${MAX_ARTIFACTS} descriptors`);
        }
        for (const d of list) {
            if (!isObject(d) || typeof d.kind !== "string" || typeof d.file !== "string" || !NAME.test(d.file) || !HEX64.test(d.sha256 ?? "")) {
                throw new CanvasError("slice_invalid", "Each job.json artifacts entry needs a kind, a plain file name in the job folder and a sha256");
            }
            if (files && !(d.kind === "orca-statistics" && d.file === "statistics.json" ||
                d.kind === "bambu-result" && d.file === "result.json" ||
                d.kind === MASK_KIND && d.file === MASK_FILE && files.has(MASK_FILE))) {
                throw new CanvasError("slice_invalid", "Unsupported trial artifact");
            }
            if (!ARTIFACT_KINDS.has(d.kind)) {
                out.artifacts.push({ kind: boundedData(d.kind), file: d.file, sha256: d.sha256, read: false, note: "unknown kind; not read" });
                continue;
            }
            const read = await readJsonBytes(path.join(dir, d.file), d.file);
            if (read.sha256 !== d.sha256 || (d.bytes !== undefined && d.bytes !== read.bytes.length)) {
                throw new CanvasError("slice_mismatch", `${d.file} does not match its sha256 in job.json artifacts; the job folder changed after slicing`);
            }
            if (d.kind === "orca-statistics") out.statistics = requireStatistics(read.value, d.file);
            else out.bambuResult = requireBambuResult(read.value, d.file);
            files?.set(d.file, read.bytes);
            out.artifacts.push({ kind: d.kind, file: d.file, sha256: read.sha256, bytes: read.bytes.length, bound: "job.json artifacts descriptor" });
        }
        return out;
    }
    try {
        const read = await readJsonBytes(path.join(dir, "statistics.json"), "statistics.json");
        out.statistics = requireStatistics(read.value, "statistics.json");
        files?.set("statistics.json", read.bytes);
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

/** A job folder with its G-code, config block, raw outputs and parsed toolpath. */
export async function readSliceArtifact(dir, { compareCommands = false, target, files } = {}) {
    const read = await readSliceFolder(dir);
    checkJobTarget(target, read);
    if (files) {
        files.set("job.json", read.jobBytes);
        files.set(read.file, read.buffer);
        if (read.modifier?.[MASK]) files.set(MASK_FILE, read.modifier[MASK].bytes);
    }
    let gcode = read.buffer;
    let plate = null;
    if (/\.3mf$/i.test(read.file)) ({ buffer: gcode, plate } = gcodeFrom3mf(read.buffer, target?.plate));
    const raw = await readArtifacts(dir, read.job, files);
    let tp;
    const commands = compareCommands ? createHash("sha256") : null;
    const m900K = new Set();
    try {
        tp = await parseGcode(gcode, { onCommand: commands ? (line) => {
            commands.update(`${line}\n`);
            if (line.startsWith("M900 ") && m900K.size < 16) {
                const match = /\sK(\d+(?:\.\d+)?)(?:\s|$)/.exec(line);
                if (match && Number.isFinite(Number(match[1]))) m900K.add(Number(match[1]));
            }
        } : undefined });
    } catch (error) {
        throw new CanvasError("gcode_invalid", `Could not parse the G-code: ${error.message}`);
    }
    return {
        job: read.job, jobSha256: read.jobSha256, file: read.file, sha256: read.sha256, plate, transform: read.transform,
        verified: typeof read.job.gcode?.sha256 === "string", config: readConfigBlock(gcode), raw, tp,
        commandHash: commands?.digest("hex"), m900K: [...m900K], modifier: read.modifier,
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
        ...(art.job.modifierDigest && { modifierDigest: art.job.modifierDigest }),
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

// The catalogue has the header and, for Orca, the summary before a toolpath is parsed.
export function printEstimates(header, summary, plate, bambuTotalG) {
    const filaments = summary?.filaments;
    const length = Array.isArray(filaments) && filaments.length && filaments.every((f) => num(f?.length) !== null)
        ? filaments.reduce((total, f) => total + f.length, 0) : null;
    return {
        printTimeS: firstOf([summary?.time, "statistics.json summary.time"], [plate?.total_predication, "result.json total_predication"],
            [header?.totalTimeSeconds, "G-code header estimate"]),
        filamentLengthMm: firstOf([header?.filamentMm, "G-code header"], [length, "statistics.json summary.filaments"]),
        filamentWeightG: firstOf([header?.filamentG, "G-code header"], [summary?.weight, "statistics.json summary.weight"],
            [bambuTotalG, "result.json filaments total_used_g"]),
    };
}

/**
 * Normalized output metrics. `estimate` values are the slicer's predictions; `counted` values are summed
 * from the G-code moves.
 */
export function metricsOf(art, { includeLayers = true } = {}) {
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

    const estimates = printEstimates(h, s, plate, bambuTotalG);
    const totals = {
        estimatedPrintS: estimates.printTimeS,
        filamentLengthMm: estimates.filamentLengthMm,
        filamentVolumeMm3: num(h.filamentCm3) !== null || num(h.filamentVolumeLabelledCm3) === null
            ? firstOf([num(h.filamentCm3) === null ? null : h.filamentCm3 * 1000, "G-code header"], [s?.volume, `${statsSrc} summary.volume`])
            : labelledVolume(h, art.config),
        filamentWeightG: estimates.filamentWeightG,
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
    const combined = tp.auxiliary.raft ? "the slicer does not separate raft from support" : null;
    const accounting = {
        modelWeightG: split("model", "weight") !== null ? splitMetric("model", "weight", "model material")
            : objects ? metric(sumObjects("weight"), `${statsSrc} objects weight`) : unavailable("no engine output reports model material separately"),
        supportWeightG: combined ? unavailable(combined) : split("support", "weight") !== null ? splitMetric("support", "weight", "support material")
            : objects ? metric(sumObjects("support_weight"), `${statsSrc} objects support_weight`) : unavailable("no engine output reports support material"),
        supportBaseWeightG: combined ? unavailable(combined) : featureWeight(tp, statFeatures, "support", statsSrc, stats),
        supportInterfaceWeightG: combined ? unavailable(combined) : featureWeight(tp, statFeatures, "support_interface", statsSrc, stats),
        primeTowerWeightG: splitMetric("prime_tower", "weight", "prime tower material"),
        flushWeightG: plate && !stats ? unavailable(`${resultSrc} reports flush time only, not material`) : splitMetric("flush", "weight", "flush material"),
        wasteWeightG: unavailable("no engine output reports a waste total; it is not derived from other totals"),
    };

    const support = supportOf(art, { statFeatures, plate, combined });
    const auxiliary = auxiliaryOf(art, { statFeatures, plate });
    const reported = [];
    if (Array.isArray(s?.filaments)) {
        for (const f of s.filaments.filter(isObject).slice(0, LIMITS.materials)) {
            reported.push({ index: num(f.id), lengthMm: round(f.length), volumeMm3: round(f.volume), weightG: round(f.weight),
                modelWeightG: round(f.model?.weight), supportWeightG: combined ? null : round(f.support?.weight), primeTowerWeightG: round(f.prime_tower?.weight),
                flushWeightG: round(f.flush?.weight), source: statsSrc });
        }
    } else if (bambuFilaments) {
        for (const f of bambuFilaments.slice(0, LIMITS.materials)) {
            reported.push({ index: num(f.id), filamentId: boundedData(f.filament_id ?? null), mainUsedG: round(f.main_used_g), totalUsedG: round(f.total_used_g),
                lengthMm: null, volumeMm3: null, source: resultSrc, note: "main_used_g and total_used_g are as reported; their difference is not labelled waste" });
        }
    }
    const materials = slotRows(art, reported);
    const tools = toolSummary(tp);
    totals.toolChanges = metric(tools?.changes ?? 0, "G-code tool selections");

    const features = {};
    // Keep the engine's unsplit estimates visible, but never compare them to a support-only or skirt-only feature.
    const featureLabel = (name) => {
        const role = roleOf(name);
        if (combined && (role === "support" || role === "support_interface")) return `${name} (raft not separated)`;
        if (tp.auxiliary.draftShield && role === "skirt") return tp.auxiliary.draftShield.reason ? `${name} (shield unknown)` : "Skirt (draft shield)";
        return name;
    };
    if (statFeatures) {
        for (const [name, f] of Object.entries(statFeatures)) if (isObject(f)) features[featureLabel(name)] = { timeS: round(f.time, 2), volumeMm3: round(f.volume), weightG: round(f.weight), source: statsSrc };
    } else if (isObject(plate?.feature_type_times)) {
        for (const [name, t] of Object.entries(plate.feature_type_times)) features[featureLabel(name)] = { timeS: round(t, 2), volumeMm3: null, weightG: null, source: `${resultSrc} feature_type_times` };
    }
    const roles = {};
    for (const [name, r] of Object.entries(tp.totals.roles)) roles[name] = { pathMm: r.pathMm, filamentMm: r.filamentMm, moves: r.moves };

    const statLayers = Array.isArray(stats?.layers) ? stats.layers : null;
    const layers = includeLayers ? tp.layers.map((_, i) => layerMetrics(tp, i, statLayers?.[i])) : null;

    return { totals, accounting, support, auxiliary, materials, tools, features: boundedData(features), roles, layers };
}

function slotRows({ job, config, tp }, reported) {
    const presets = presetRows(job, config && checkPresets(config.entries, job.profiles)).slice(2);
    const h = tp.header;
    const count = Math.max(presets.length, tp.toolConfig.type.length, h.filamentMmByTool?.length ?? 0, h.filamentGByTool?.length ?? 0,
        reported.length, ...(h.filamentSlots ?? []), ...tp.usedTools.map((tool) => tool + 1));
    if (count <= 1) return reported;
    return Array.from({ length: Math.min(LIMITS.materials, count) }, (_, i) => {
        const index = i + 1;
        const f = reported.find((row) => row.index === index);
        const header = (list) => headerAmount(h, list, index, count);
        const lengthMm = f?.lengthMm ?? header(h.filamentMmByTool);
        const weightG = f?.weightG ?? f?.totalUsedG ?? header(h.filamentGByTool);
        const roles = tp.totals.tools?.[i]?.roles ?? (tp.usedTools.length === 1 && tp.usedTools[0] === i ? tp.totals.roles : {});
        const observed = Object.fromEntries(Object.entries(roles).map(([role, r]) => [role, {
            filamentMm: r.filamentMm, weightG: derivedMass(tp, [{ tool: i, filamentMm: r.filamentMm }]).weightG.value,
        }]));
        return { ...f, index, tool: i, preset: presets[i]?.used ?? presets[i]?.requested ?? null,
            nozzle: tp.toolConfig.nozzle[i] ?? null, material: tp.toolConfig.type[i] ?? null, colour: tp.toolConfig.colour[i] ?? null,
            lengthMm, weightG, lengthSource: f?.lengthMm != null ? f.source : lengthMm === null ? null : "G-code header",
            weightSource: f?.weightG != null || f?.totalUsedG != null ? f.source : weightG === null ? null : "G-code header",
            supportWeightG: f?.supportWeightG ?? null, primeTowerWeightG: f?.primeTowerWeightG ?? null,
            flushWeightG: f?.flushWeightG ?? null, purgeWeightG: null, observed, observedSource: DERIVED };
    });
}

function layerMetrics(tp, index, engine) {
    const layer = tp.layers[index];
    const st = tp.rangeStats(layer.firstMove, layer.endMove);
    const matched = isObject(engine) && num(engine.z) !== null && Math.abs(engine.z - layer.z) <= 1e-3;
    return {
        index, zMm: round(layer.z), heightMm: round(layer.height), roles: st.roles,
        filamentMm: st.filamentMm, pathMm: round(Object.values(st.roles).reduce((n, r) => n + r.pathMm, 0), 3),
        estimatedS: matched ? round(engine.time, 3) : null, weightG: matched ? round(engine.weight, 5) : null,
    };
}

// ---------- Support ----------

const SUPPORT_ROLES = ["support", "support_interface", "support_transition"];
const AUX_ROLES = ["raft", "raft_or_support", "draft_shield"];
const COUNTED = "counted from G-code extrusion moves";
const DERIVED = "derived from G-code extrusion: filament length x cross-section (x density)";

// Slicer features whose label maps to `role` ("Support interface" -> support_interface).
const featuresOfRole = (features, role) => Object.entries(features ?? {}).filter(([name, f]) => isObject(f) && roleOf(name) === role).map(([, f]) => f);

function roleCounted(tp, role) {
    return tp.totals.roles[role] ?? { moves: 0, pathMm: 0, filamentMm: 0 };
}

/**
 * The slicer's own weight for one feature role (OrcaSlicer lists a weight per feature). A role it does not list is
 * 0 only when the toolpath also has no such extrusion; otherwise it stays unavailable, never guessed.
 */
function featureWeight(tp, features, role, source, stats) {
    if (!stats || !features) return unavailable(stats ? `${source} does not list features` : "no engine output reports it");
    const listed = featuresOfRole(features, role).filter((f) => num(f.weight) !== null);
    if (listed.length) return metric(listed.reduce((n, f) => n + f.weight, 0), `${source} features (${role.replaceAll("_", " ")})`);
    // The source stays the same as when the feature is listed, so a zero and a listed value compare as one metric.
    if (roleCounted(tp, role).moves === 0) return { value: 0, source: `${source} features (${role.replaceAll("_", " ")})`, basis: "not listed, and the G-code has no such extrusion" };
    return unavailable(`${source} lists no ${role.replaceAll("_", " ")} feature although the G-code has such extrusion`);
}

// Filament length per tool for one role. A single-tool slice is one row; a slice that never selects a tool is tool 0.
function roleRows(tp, role) {
    if (tp.totals.tools) {
        return Object.entries(tp.totals.tools).filter(([, t]) => t.roles[role]).map(([tool, t]) => ({ tool: Number(tool), ...t.roles[role] }));
    }
    const r = tp.totals.roles[role];
    return r ? [{ tool: tp.usedTools[0] ?? 0, ...r }] : [];
}

// Volume and mass from filament length with each tool's own diameter and density; any tool missing one makes it unavailable.
function derivedMass(tp, rows) {
    let volume = 0, grams = 0, why = null, whyMass = null;
    for (const r of rows) {
        const d = tp.toolConfig.diameterMm[r.tool];
        if (!(d > 0)) { why ??= `the G-code config has no filament_diameter for tool ${r.tool}`; continue; }
        const mm3 = r.filamentMm * Math.PI * (d / 2) ** 2;
        volume += mm3;
        const rho = tp.toolConfig.densityGPerCm3[r.tool];
        if (rho > 0) grams += (mm3 / 1000) * rho;
        else whyMass ??= `the G-code config has no filament_density for tool ${r.tool}`;
    }
    return {
        volumeMm3: why ? unavailable(why) : { value: round(volume), source: DERIVED },
        weightG: why ? unavailable(why) : whyMass ? unavailable(whyMass) : { value: round(grams, 5), source: DERIVED },
    };
}

// The slicer's time, volume and weight for a role: from OrcaSlicer's features, or Bambu Studio's feature times.
function roleEstimate(tp, role, { statFeatures, plate, combined }, observed) {
    const none = (why) => ({ timeS: unavailable(why), volumeMm3: unavailable(why), weightG: unavailable(why) });
    if (combined && role !== "support_transition") return none(combined);
    if (AUX_ROLES.includes(role) && !featuresOfRole(statFeatures, role).length
        && !Object.keys(plate?.feature_type_times ?? {}).some((name) => roleOf(name) === role)) {
        return none(`the slicer does not report ${role.replaceAll("_", " ")} separately`);
    }
    if (statFeatures) {
        const listed = featuresOfRole(statFeatures, role);
        if (!listed.length) {
            const zero = { value: 0, source: `statistics.json features (${role.replaceAll("_", " ")})`, basis: "not listed, and the G-code has no such extrusion" };
            return observed.moves === 0 ? { timeS: zero, volumeMm3: zero, weightG: zero }
                : none(`statistics.json lists no ${role.replaceAll("_", " ")} feature although the G-code has such extrusion`);
        }
        const sum = (key) => (listed.every((f) => num(f[key]) !== null) ? listed.reduce((n, f) => n + f[key], 0) : null);
        const src = `statistics.json features (${role.replaceAll("_", " ")})`;
        return { timeS: metric(sum("time"), src), volumeMm3: metric(sum("volume"), src), weightG: metric(sum("weight"), src) };
    }
    if (isObject(plate?.feature_type_times)) {
        const times = Object.entries(plate.feature_type_times).filter(([name]) => roleOf(name) === role).map(([, t]) => t);
        const noMaterial = unavailable("result.json reports time per feature type, not material");
        if (times.length && times.every((t) => num(t) !== null)) {
            return { timeS: { value: round(times.reduce((n, t) => n + t, 0), 2), source: `result.json feature_type_times (${role.replaceAll("_", " ")})` }, volumeMm3: noMaterial, weightG: noMaterial };
        }
        if (observed.moves === 0) {
            return { timeS: { value: 0, source: `result.json feature_type_times (${role.replaceAll("_", " ")})`, basis: "not listed, and the G-code has no such extrusion" }, volumeMm3: noMaterial, weightG: noMaterial };
        }
        return { timeS: unavailable(`result.json lists no ${role.replaceAll("_", " ")} feature type although the G-code has such extrusion`), volumeMm3: noMaterial, weightG: noMaterial };
    }
    return none("no engine output reports it");
}

const effective = (config, key) => (config?.entries.has(key) ? normalizeValue(key, config.entries.get(key)) : null);

/** What the effective settings say about supports, and whether the toolpath agrees. Absence of support can be legitimate. */
function supportObservation(settings, counted, tp) {
    if (tp.auxiliary.raft?.reason) return { status: "unknown", note: tp.auxiliary.raft.reason };
    const present = counted.support.moves + counted.support_interface.moves + counted.support_transition.moves > 0;
    let status, note;
    if (settings.enabled === null) {
        status = "unknown";
        note = "the G-code config does not say whether supports were enabled";
    } else if (settings.enabled && present) {
        status = "consistent";
        note = "support toolpaths are present";
    } else if (settings.enabled) {
        status = "none observed";
        note = "supports are enabled but no support toolpaths were found; the model may need none, the support type or threshold may not apply to it, or the slicer ignored the setting";
    } else if (present) {
        status = "present although off";
        note = "supports are off in the effective settings but support toolpaths are present";
    } else {
        status = "consistent";
        note = "supports are off and no support toolpaths were found";
    }
    if (tp.totals.roles.raft_or_support) note += "; shared raft or support lines are counted separately";
    else if (tp.totals.roles.raft) note += "; raft lines are counted separately";
    const interfaceMoves = counted.support_interface.moves;
    const top = settings.interfaceTopLayers, bottom = settings.interfaceBottomLayers;
    let interfaceNote = null;
    if (settings.enabled && present && top === 0 && bottom !== null && bottom <= 0 && interfaceMoves > 0) interfaceNote = "interface layers are 0 but support interface toolpaths were found";
    else if (settings.enabled && present && top > 0 && interfaceMoves === 0) interfaceNote = "interface layers are requested but none were found; the support may be too short for them or the slicer treated them as a no-op";
    return { status, note, ...(interfaceNote ? { interface: interfaceNote } : {}) };
}

function roleMaterial(tp, role, sources, reason) {
    const c = roleCounted(tp, role);
    const rows = roleRows(tp, role);
    const observed = reason ? { moves: null, pathMm: unavailable(reason), filamentMm: unavailable(reason), volumeMm3: unavailable(reason), weightG: unavailable(reason) }
        : { moves: c.moves, pathMm: { value: round(c.pathMm, 3), source: COUNTED }, filamentMm: { value: round(c.filamentMm), source: COUNTED }, ...derivedMass(tp, rows) };
    const estimate = roleEstimate(tp, role, sources, observed);
    const entry = { observed, estimate };
    if (observed.volumeMm3.value !== null && estimate.volumeMm3.value !== null && estimate.volumeMm3.value > 0) {
        entry.volumeCrossCheck = { derivedMm3: observed.volumeMm3.value, reportedMm3: estimate.volumeMm3.value, relativeDifference: round((observed.volumeMm3.value - estimate.volumeMm3.value) / estimate.volumeMm3.value, 4) };
    }
    if (tp.totals.tools && !reason) {
        entry.byTool = rows.map((r) => ({ tool: r.tool, material: tp.toolConfig.type[r.tool] ?? null, filamentMm: round(r.filamentMm), ...derivedMass(tp, [r]) }));
    }
    return entry;
}

function auxiliaryOf({ tp, config }, sources) {
    const mode = effective(config, "draft_shield")?.value;
    const settings = {
        raftLayers: num(effective(config, "raft_layers")?.value),
        draftShield: typeof mode === "string" ? boundedData(mode) : null,
        skirtHeight: num(effective(config, "skirt_height")?.value),
    };
    const { raft, draftShield } = tp.auxiliary;
    const raftReason = raft?.reason ?? (settings.raftLayers === null && !tp.totals.roles.raft ? "the G-code has no raft_layers setting" : null);
    const shieldReason = draftShield?.reason ?? (settings.draftShield === null && !tp.totals.roles.draft_shield ? "the G-code has no draft_shield setting" : null);
    const roles = {
        raft: roleMaterial(tp, "raft", sources, raftReason),
        raft_or_support: roleMaterial(tp, "raft_or_support", sources, raftReason),
        draft_shield: roleMaterial(tp, "draft_shield", sources, shieldReason),
    };
    const observation = {
        raft: raftReason ?? (raft ? `raft layers: ${raft.layers}; contact Z ${raft.contactZMm} mm; model starts at Z ${raft.firstModelZMm} mm` : tp.totals.roles.raft ? "explicit raft lines" : "no raft lines"),
        draftShield: shieldReason ?? (draftShield ? `${draftShield.layers} layers with skirt lines in draft shield mode` : tp.totals.roles.draft_shield ? "explicit draft shield lines" : "no draft shield lines"),
    };
    return { settings, observation, roles,
        note: "Observed material comes from G-code. Shared raft or support paths are counted separately because the slicer uses the same labels for both." };
}

function supportOf(art, sources) {
    const { tp, config } = art;
    const number = (key) => { const v = effective(config, key); return typeof v?.value === "number" ? v.value : null; };
    const settings = {
        enabled: effective(config, "enable_support")?.type === "bool" ? effective(config, "enable_support").value : (effective(config, "support_material")?.type === "bool" ? effective(config, "support_material").value : null),
        type: typeof effective(config, "support_type")?.value === "string" ? effective(config, "support_type").value : null,
        raftLayers: number("raft_layers"),
        interfaceTopLayers: number("support_interface_top_layers"),
        interfaceBottomLayers: number("support_interface_bottom_layers"),
        filament: number("support_filament"),
        interfaceFilament: number("support_interface_filament"),
    };
    const counted = Object.fromEntries(SUPPORT_ROLES.map((role) => [role, roleCounted(tp, role)]));
    const reason = tp.auxiliary.raft?.reason;
    const roles = Object.fromEntries(SUPPORT_ROLES.map((role) => [role, roleMaterial(tp, role, sources, role === "support_transition" ? null : reason)]));
    const total = reason ? { moves: null, filamentMm: unavailable(reason), volumeMm3: unavailable(reason), weightG: unavailable(reason) } : {
        moves: SUPPORT_ROLES.reduce((n, r) => n + counted[r].moves, 0),
        filamentMm: { value: round(SUPPORT_ROLES.reduce((n, r) => n + counted[r].filamentMm, 0)), source: COUNTED },
        ...derivedMass(tp, SUPPORT_ROLES.flatMap((role) => roleRows(tp, role))),
    };
    return {
        settings,
        observation: supportObservation(settings, counted, tp),
        roles,
        total,
        note: "observed counts G-code extrusion; estimate comes from the slicer. Support interface is a line type. For multi-tool paths, byTool identifies the tools used.",
    };
}

// ---------- Reports ----------

async function saveReport(workspace, name, report, { trial, jobs } = {}) {
    if (trial) workspace = await trialWorkspace(workspace);
    if (!workspace) return { saved: false, reason: "This session has no workspace folder, so the detailed report was not saved" };
    const dir = path.join(workspace, "files", "print-review", "reports");
    await mkdir(dir, { recursive: true });
    if ((await lstat(dir)).isSymbolicLink()) throw new CanvasError("path_invalid", "The reports folder is a symlink; refusing to write through it");
    const encode = (value) => `${JSON.stringify(value, null, report.layers?.all ? 0 : 2)}\n`;
    let text = encode(report);
    const target = path.join(dir, name);
    const tmp = path.join(dir, `.${name}.${randomUUID()}.tmp`);
    if (jobs?.length) {
        // Only the report timestamp may differ on retry. Check collisions before promoting either job.
        const existing = async () => {
            const info = await lstat(target).catch((error) => {
                if (error.code !== "ENOENT") throw error;
                return null;
            });
            if (!info) return null;
            if (info.isFile() && info.size === Buffer.byteLength(text)) {
                const prior = await readFile(target, "utf8");
                if (encode({ ...report, createdAt: JSON.parse(prior).createdAt }) === prior) return prior;
            }
            throw new CanvasError("slice_mismatch", "The saved comparison report differs");
        };
        const prior = await existing();
        await writeFile(tmp, text, { flag: "wx" });
        try {
            await publishTrials(workspace, jobs);
            if (prior) text = prior;
            else await link(tmp, target).catch(async (error) => {
                if (error.code !== "EEXIST") throw error;
                text = await existing();
                if (!text) throw error;
            });
        } finally {
            await unlink(tmp);
        }
    } else {
        await writeFile(tmp, text, { flag: "wx" });
        await rename(tmp, target);
    }
    return { saved: true, path: `${trial ? `${TRIALS}/` : ""}files/print-review/reports/${name}`, sha256: sha256(text), bytes: Buffer.byteLength(text) };
}

const bindingName = (prefix, ...parts) => `${prefix}-${sha256(parts.join("\n")).slice(0, 16)}.json`;

// ---------- inspect_settings ----------

function overridesOf(job) {
    return isObject(job.overrides) ? job.overrides : {};
}

const MEASURED_PRINT = unavailable("the toolpath has no recorded print time from the printer");

function settingsView(art) {
    const overrides = overridesOf(art.job);
    if (!art.config) return null;
    const effective = effectiveSettings(art.config.entries, overrides, art.job.buildPlate);
    const overrideChecks = checkOverrides(art.config.entries, overrides);
    const assignment = overrideChecks.find((o) => o.key === "model_filament");
    if (assignment && assignment.status === "unavailable") {
        const slots = art.tp.usedTools.filter((tool) =>
            Object.keys(art.tp.totals.tools?.[tool]?.roles ?? art.tp.totals.roles).some((name) => MODEL_ROLES.has(name)));
        if (slots.length) {
            const observed = slots.map((tool) => tool + 1).join(",");
            const i = overrideChecks.indexOf(assignment);
            overrideChecks[i] = { key: assignment.key, requested: assignment.requested, effective: observed,
                source: "G-code model extrusion", status: observed === assignment.requested ? "match" : "mismatch" };
        }
    }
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
export async function inspectSettings(input, { workspace, checkout, target, requireComplete = false }) {
    const { dir, shown } = target ?? await resolveSliceDir(input, { workspace, checkout });
    if (input.keys !== undefined && (!Array.isArray(input.keys) || input.keys.length > LIMITS.keys || !input.keys.every((k) => typeof k === "string" && /^[A-Za-z0-9_.\-[\]]{1,128}$/.test(k)))) {
        throw new CanvasError("input_invalid", `keys must be a list of up to ${LIMITS.keys} config key names`);
    }
    const art = await readSliceArtifact(dir, { target });
    const view = settingsView(art);
    if (requireComplete) {
        const gaps = designEvidence(art, view);
        if (gaps.length) throw new CanvasError("preset_unverified", gaps.join("; "));
    }
    if (!view) {
        throw new CanvasError("gcode_invalid", "The G-code has no slicer config block (; CONFIG_BLOCK_START or ; prusaslicer_config), so its effective settings can't be read");
    }
    const metrics = metricsOf(art, { includeLayers: false });
    const overrides = overridesOf(art.job);
    const { buildPlate } = art.job;
    const requested = { profiles: art.job.profiles ?? null, overrides, ...(buildPlate && { buildPlate }) };
    const allSettings = Object.fromEntries([...art.config.entries].map(([key, raw]) => [key, { ...normalizeValue(key, raw), source: settingSource(key, overrides, buildPlate) }]));
    const keys = {};
    for (const key of input.keys ?? []) {
        keys[key] = Object.hasOwn(allSettings, key)
            ? allSettings[key]
            : { status: "unavailable", reason: "not in the G-code config block" };
    }
    const engine = engineOf(art.job);
    const time = {
        estimatedPrintS: metrics.totals.estimatedPrintS,
        measuredPrintS: MEASURED_PRINT,
        sliceRunMs: num(art.job.durationMs) === null ? unavailable("job.json has no durationMs")
            : { value: art.job.durationMs, source: "job.json durationMs: elapsed time of the slicer run" },
    };
    const id = identity(art, target?.folder ?? shown);
    const local = art.job.modifiers ? {
        modifierDigest: art.job.modifierDigest, exportEligible: editableModifier(art.job) && Boolean(art.raw.bambuResult),
        modifiers: art.job.modifiers.map((m) => ({ ...m, serialized: m.overrides,
            observed: observeModifier(art.tp, art.job.placement, m, maskPositions(art.modifier)), retained: "Check export_project for the saved project" })),
    } : {};
    const report = await saveReport(workspace, bindingName("settings", art.jobSha256, art.sha256), {
        schema: SETTINGS_REPORT_SCHEMA, createdAt: new Date().toISOString(), slice: id, engine, ...local,
        requested, presets: view.presets, overrides: view.overrideChecks,
        mismatches: view.mismatches, unavailable: view.missing, derived: view.effective.derived, time, support: metrics.support, auxiliary: metrics.auxiliary,
        materials: metrics.materials, tools: metrics.tools, filamentChanges: metrics.totals.filamentChanges,
        config: { format: art.config.format, closed: art.config.closed, truncated: art.config.truncated, settings: allSettings },
    }, { trial: input.trial });
    return {
        ...(input.trial && { trial: true }),
        slice: id,
        engine,
        ...local,
        requested: boundedData({ note: buildPlate ? "job.json: the requested slice setup" : "job.json: the profiles and overrides that were asked for", ...requested }),
        presets: boundedData(view.presets),
        effective: {
            note: buildPlate ? "G-code config block: the values the slicer used. The build plate comes from the project, not the filament preset."
                : "G-code config block: the values the slicer used. source is override (requested in job.json) or preset (inherited, not overridden).",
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
        materials: boundedData(metrics.materials), tools: metrics.tools, filamentChanges: metrics.totals.filamentChanges,
        support: boundedData(metrics.support),
        auxiliary: boundedData(metrics.auxiliary),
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
    if (p.requested?.local) return { requested: p.requested.local.name, observed: p.observed?.settingsId, presetId: p.requested.local.presetId };
    return { requested: p.requested?.inherits ?? p.requested?.name ?? null, observed: p.observed?.inherits ?? p.observed?.settingsId ?? null };
}

function profileHashes(job) {
    const p = job.profiles;
    if (!isObject(p)) return null;
    const list = [p.machine, p.process, ...(Array.isArray(p.filaments) ? p.filaments : [])];
    return list.every((x) => isObject(x) && typeof x.sha256 === "string") ? list.map((x) => x.sha256) : null;
}

function comparability(a, b, va, vb) {
    const placement = (art) => {
        const m = art.job.placement?.modelToBed;
        const flat = Array.isArray(m) ? m.flat() : null;
        return flat?.length === 16 && flat.every(Number.isFinite) ? flat : null;
    };
    const engine = (art) => { const e = engineOf(art.job); return e.name ? e : null; };
    const checks = [
        check("model", modelHashes(a.job), modelHashes(b.job), undefined, "a model sha256 is missing from job.json inputs"),
        check("placement", placement(a), placement(b), sameMatrix, "job.json has no valid placement.modelToBed"),
        check("engine", engine(a), engine(b), undefined, "job.json has no engine name"),
        check("machine preset", presetIdentity(va?.presets.machine), presetIdentity(vb?.presets.machine), undefined, "the preset is not recorded"),
        check("process preset", presetIdentity(va?.presets.process), presetIdentity(vb?.presets.process), undefined, "the preset is not recorded"),
        check("filament presets", va ? va.presets.filaments.map(presetIdentity) : null, vb ? vb.presets.filaments.map(presetIdentity) : null, undefined, "the presets are not recorded"),
    ];
    const ha = profileHashes(a.job), hb = profileHashes(b.job);
    if (a.job.buildPlate || b.job.buildPlate) checks.push(check("build plate", a.job.buildPlate, b.job.buildPlate));
    if (ha || hb) checks.push(check("preset contents", ha, hb, undefined, "only one toolpath records expanded preset hashes"));
    if (isObject(a.job.profiles?.source) || isObject(b.job.profiles?.source)) {
        checks.push(check("profile source", a.job.profiles?.source ?? null, b.job.profiles?.source ?? null, undefined, "only one toolpath records its profile source"));
    }
    checks.push({ name: "G-code hashes", status: a.verified && b.verified ? "verified" : "unverified",
        ...(a.verified && b.verified ? {} : { reason: "job.json lacks a G-code sha256, so the output can't be tied to the job" }) });
    const status = Object.fromEntries(checks.map((c) => [c.name, c.status]));
    const inputsSame = ["model", "placement", "engine"].every((n) => status[n] === "same") && (status["build plate"] ?? "same") === "same";
    const presetsSame = ["machine preset", "process preset", "filament presets"].every((n) => status[n] === "same")
        && (status["preset contents"] ?? "same") === "same" && (status["profile source"] ?? "same") === "same";
    const verified = status["G-code hashes"] === "verified";
    if (status.placement === "different") {
        const pose = checks.find((c) => c.name === "placement");
        const rotated = pose.baseline.some((v, i) => i % 4 !== 3 && Math.abs(v - pose.candidate[i]) > 1e-6);
        pose.reason = rotated ? "model orientation differs" : "model position on the bed differs";
    }
    const reasons = checks.filter((c) => !["same", "verified"].includes(c.status)).map((c) => `${c.name}: ${c.status}${c.reason ? ` (${c.reason})` : ""}`);
    let kind;
    if (status.model === "same" && status.placement === "different") kind = "pose comparison";
    else if (verified && a.sha256 === b.sha256) kind = "identical output";
    else if (verified && inputsSame && presetsSame) kind = "controlled settings comparison";
    else if (verified && inputsSame) kind = "preset comparison";
    else kind = "uncontrolled";
    const meaning = {
        "identical output": "both toolpaths produced byte-identical G-code",
        "controlled settings comparison": "same model, placement, engine and presets; differences come from the settings",
        "preset comparison": "same model, placement and engine, but different presets; many settings may differ together",
        "pose comparison": "the same model was placed differently; deltas are not attributable to settings alone",
        uncontrolled: "the inputs differ or can't be verified; output deltas are not attributable to settings alone",
    }[kind];
    return { kind, controlled: verified && inputsSame && presetsSame, designControlled: false, meaning, reasons, checks };
}

// Equal requests alone don't establish that either job used the requested presets or overrides.
function designEvidence({ job, config, tp, transform, verified, modifier }, view) {
    const gaps = [];
    const named = (v) => typeof v === "string" && v.trim().length > 0;
    if (modelHashes(job)?.length !== 1) gaps.push("Expected one model hash");
    if (!verified) gaps.push("G-code hash missing");
    if (!transform || !job.placement?.modelToBed) gaps.push("Placement missing");
    const engine = engineOf(job);
    if (!named(engine.name)) gaps.push("Slicer missing");
    else if (!named(engine.version)) gaps.push("Slicer version missing");
    else if (!["orca", "bambu"].includes(engine.id) || engine.name !== (engine.id === "orca" ? "OrcaSlicer" : "Bambu Studio") ||
        engine.version !== job.engine.version) gaps.push("Slicer identity mismatch");
    else if (tp.header.generator && tp.header.generator !== `${engine.name} ${engine.version}`) gaps.push("Slicer differs from G-code");
    if (!tp.layers.length || !tp.totals.extrusionMoves || (tp.header.layers !== null && tp.header.layers !== tp.layers.length)) {
        gaps.push("Incomplete toolpath");
    }
    if (!isObject(job.overrides)) gaps.push("Overrides not recorded");
    const source = job.profiles?.source;
    if (source !== undefined && ![source?.format, source?.vendor, source?.version].every(named)) gaps.push("Preset source incomplete");
    if (!view) return [...gaps, "Settings block missing"];
    if (!config.closed || config.truncated || config.malformed) gaps.push("Settings block incomplete");
    for (const key of ["nozzle_diameter", "filament_diameter", "filament_type", "layer_height", "initial_layer_print_height",
        "wall_loops", "sparse_infill_density", "enable_support"]) {
        if (!config.entries.get(key)?.trim()) gaps.push(`${key} missing`);
    }
    if (config.conflict) gaps.push(`Conflicting values for ${config.conflict}`);
    const { machine, process, filaments, inheritsGroup } = view.presets;
    const ids = effective(config, "filament_settings_id")?.value;
    if (!filaments.length || filaments.length !== (Array.isArray(ids) ? ids.length : 1)) gaps.push("Filament presets incomplete");
    if (inheritsGroup?.note) gaps.push("Preset inheritance incomplete");
    const presets = [["Printer", machine], ["Process", process], ...filaments.map((p, i) => [`Filament ${i + 1}`, p])];
    for (const [name, p] of presets) {
        const localRoot = name.startsWith("Filament ") && p.requested?.local?.name === p.requested?.name &&
            /^orca-local:[a-f0-9]{64}$/.test(p.requested?.local?.presetId) && !p.requested.inherits && !p.observed.inherits;
        if (p.status !== "match" || !named(p.requested?.name) || ((p.observed.inherits || (engine.id === "orca" && !localRoot)) && !named(p.requested.inherits)) ||
            (p.requested.inherits && p.requested.inherits !== p.requested.name && p.observed.inherits !== p.requested.inherits)) {
            gaps.push(`${name} preset ${p.status === "mismatch" ? "mismatch" : "unverified"}`);
        }
    }
    const profiles = [job.profiles?.machine, job.profiles?.process, ...(Array.isArray(job.profiles?.filaments) ? job.profiles.filaments : [])];
    if (profiles.some((p) => p?.sha256 !== undefined) && !profiles.every((p) => HEX64.test(p?.sha256 ?? ""))) gaps.push("Preset hashes incomplete");
    for (const o of view.overrideChecks) if (o.status !== "match") gaps.push(`${o.key} ${o.status}`);
    if (modifier) {
        const keys = modifier.kind === "settings" ? Object.keys(modifier.requested) : [modifier.kind];
        const height = modifier.target.shape === "height";
        const inherited = height && !modifier.requested.layer_height;
        if (modifier.frame !== (height ? "print" : "model") ||
            (height && (!isDeepStrictEqual(modifier.heightRangeMm, [modifier.target.fromMm, modifier.target.toMm]) ||
                !(Number(modifier.overrides.layer_height) > 0))) ||
            (inherited && Number(modifier.overrides.layer_height) !== Number(config.entries.get("layer_height"))) ||
            Object.keys(modifier.overrides).some((k) => !Object.hasOwn(modifier.requested, k) && !(inherited && k === "layer_height")) ||
            keys.some((k) => modifier.evidence?.[k]?.supported !== true || modifier.evidence[k].status !== "supported")) {
            gaps.push("Local settings unverified");
        } else if (modifier.requested.layer_height && observeModifier(tp, job.placement, modifier).status === "contradicted") {
            gaps.push("Local layer height mismatch");
        }
    }
    return gaps;
}

function sameModifier(a, b) {
    if (!a || !b) return !a && !b;
    return a.kind === b.kind && a.frame === b.frame && sameRegion(a, b) &&
        isDeepStrictEqual(a.requested, b.requested) && isDeepStrictEqual(a.overrides, b.overrides);
}

function compareDesign(comp, a, b, va, vb, settings) {
    const checks = comp.checks;
    const placement = checks.find((c) => c.name === "placement");
    if (placement.status === "same" && (!a.transform || !b.transform)) {
        placement.status = "unverified";
        placement.reason = "Missing inverse placement";
    }
    for (const [side, art, view] of [["A", a, va], ["B", b, vb]]) {
        const gaps = designEvidence(art, view);
        checks.push({ name: `${side} evidence`, status: gaps.length ? "unverified" : "verified",
            ...(gaps.length && { reason: gaps.join("; ") }) });
    }
    const evidence = (name, changes) => ({
        name, status: changes.length ? "different" : "same",
        ...(changes.length && { reason: changes.map((c) => c.key).join(", ") }),
    });
    checks.push(isObject(a.job.overrides) && isObject(b.job.overrides) ? evidence("overrides", settings.requestedChanges)
        : { name: "overrides", status: "unavailable", reason: "Overrides not recorded" },
        settings.status === "compared" ? evidence("effective settings", settings.changes)
            : { name: "effective settings", status: "unavailable", reason: settings.reason },
        { name: "local settings", status: sameModifier(a.modifier, b.modifier) ? "same" : "different" });
    const failures = checks.filter((c) => c.name !== "model" && !["same", "verified"].includes(c.status));
    comp.designControlled = !failures.length;
    if (comp.designControlled) {
        comp.reasons = [];
        if (comp.kind !== "identical output") {
            comp.kind = "Geometry changed, settings controlled";
            comp.meaning = "Different model versions with matching placement, slicer, presets, overrides, local and effective settings";
        }
    } else {
        comp.reasons = ["model: different", ...failures.map((c) => `${c.name}: ${c.reason ?? c.status}`)];
    }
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

function singleMaterialStudio(art) {
    const plate = bambuPlate(art.raw.bambuResult);
    return art.job.engine.id === "bambu" && art.job.profiles?.filaments?.length === 1 &&
        plate?.filaments?.length === 1 && plate.filament_change_times === 0 && art.tp.usedTools.length === 1;
}

// Studio expands device lists and rewrites flush slots when it reads a project instead of a mesh.
// With one filament there is no off-diagonal transition. Keep edits and unexpected values visible.
function sameStudioSlots(key, mesh, project) {
    if (sameDryingValue(key, mesh.raw, project.raw)) return true;
    if (key === "flush_multiplier" || key === "flush_multiplier_fast") return sameValue(mesh, project);
    if (key !== "flush_volumes_matrix" || mesh.itemType !== "number" || project.itemType !== "number") return false;
    const size = Math.sqrt(mesh.value.length);
    return Number.isInteger(size) && mesh.value.every((v, i) => i % (size + 1) !== 0 || v === 0) &&
        project.value.every((v) => v === 0);
}

function settingsChanges(va, vb, a, b, comp) {
    const oa = overridesOf(a.job), ob = overridesOf(b.job);
    const revision = comp.checks.some((c) => c.name === "model" && c.status === "different");
    const requestedChanges = [...new Set([...Object.keys(oa), ...Object.keys(ob)])]
        .filter((k) => !revision ? JSON.stringify(oa[k] ?? null) !== JSON.stringify(ob[k] ?? null) :
            !Object.hasOwn(oa, k) || !Object.hasOwn(ob, k) ||
            !sameValue(normalizeValue(k, requestedText(oa[k])), normalizeValue(k, requestedText(ob[k]))))
        .map((k) => ({ key: k, baseline: oa[k] ?? null, candidate: ob[k] ?? null }));
    if (!va || !vb) {
        const which = [!va ? "baseline" : null, !vb ? "candidate" : null].filter(Boolean).join(" and ");
        return { status: "unavailable", reason: `the ${which} G-code has no config block`, changes: [], requestedChanges };
    }
    const ea = a.config.entries, eb = b.config.entries;
    const meshAndProject = comp.controlled && Boolean(a.job.modifiers) !== Boolean(b.job.modifiers) &&
        singleMaterialStudio(a) && singleMaterialStudio(b) && a.tp.usedTools[0] === b.tp.usedTools[0];
    const changes = [];
    for (const key of new Set([...ea.keys(), ...eb.keys()])) {
        const ra = ea.get(key), rb = eb.get(key);
        if (ra === rb) continue;
        const na = ra === undefined ? null : normalizeValue(key, ra);
        const nb = rb === undefined ? null : normalizeValue(key, rb);
        if (na && nb && (na.type === nb.type || (revision && specOf(key)?.perTool)) && sameValue(na, nb)) continue;
        if (meshAndProject && na && nb && !Object.hasOwn(oa, key) && !Object.hasOwn(ob, key) &&
            (a.job.modifiers ? sameStudioSlots(key, nb, na) : sameStudioSlots(key, na, nb))) continue;
        const change = { key, group: specOf(key)?.group ?? null, baseline: na?.raw ?? null, candidate: nb?.raw ?? null };
        if (!na || !nb) change.note = `only in the ${na ? "baseline" : "candidate"} config`;
        if (na?.type === "number" && nb?.type === "number") change.delta = round(nb.value - na.value, 6);
        if (Object.hasOwn(oa, key) || Object.hasOwn(ob, key)) change.requested = { baseline: oa[key] ?? null, candidate: ob[key] ?? null };
        changes.push(change);
    }
    const rank = (c) => (c.requested ? 0 : c.group ? 1 : 2);
    changes.sort((x, y) => rank(x) - rank(y) || x.key.localeCompare(y.key));
    return { status: "compared", count: changes.length, changes, requestedChanges };
}

// Compare all commands (including fan, temperature and speed), not just movement totals. A
// group of overrides can only be assessed together; don't attribute an effect to each key.
function settingEffect(a, b, va, vb, comp, settings) {
    if (comp.checks.some((c) => c.name === "model" && c.status === "different")) return { status: "unavailable", reason: "Geometry changed" };
    if (!comp.controlled || comp.reasons.length) return { status: "unavailable", reason: "Requires the same verified inputs and presets" };
    if (![a, b].every((art) => art.config?.closed && !art.config.truncated && art.commandHash && art.tp.moves)) {
        return { status: "unavailable", reason: "Requires complete config blocks and toolpaths" };
    }
    if (!settings.requestedChanges.length) return { status: "unavailable", reason: "No override changed" };
    if ([va, vb].some((v) => v.overrideChecks.some((o) => o.status !== "match"))) {
        return { status: "unavailable", reason: "Not all overrides matched the effective settings" };
    }
    return {
        status: a.commandHash === b.commandHash ? "commands unchanged" : "commands changed",
        note: "Compares the combined effect of the changed overrides on this model's G-code commands, excluding comments and blank lines.",
    };
}

const OBSERVED = ["pathMm", "filamentMm", "volumeMm3", "weightG"];
const ESTIMATE = ["timeS", "volumeMm3", "weightG"];

function moveDelta(baseline, candidate) {
    return { baseline, candidate, delta: baseline === null || candidate === null ? null : candidate - baseline };
}

// Deltas per line type, keeping engine estimates separate from observed G-code.
function materialComparison(sa, sb) {
    const out = { settings: { baseline: sa.settings, candidate: sb.settings }, observation: { baseline: sa.observation, candidate: sb.observation }, roles: {} };
    for (const role of Object.keys(sa.roles)) {
        const x = sa.roles[role], y = sb.roles[role];
        out.roles[role] = {
            moves: moveDelta(x.observed.moves, y.observed.moves),
            observed: Object.fromEntries(OBSERVED.map((k) => [k, delta(x.observed[k], y.observed[k])])),
            estimate: Object.fromEntries(ESTIMATE.map((k) => [k, delta(x.estimate[k], y.estimate[k])])),
        };
    }
    if (!sa.total) return { ...out, note: sa.note };
    out.total = {
        moves: moveDelta(sa.total.moves, sb.total.moves),
        observed: Object.fromEntries(["filamentMm", "volumeMm3", "weightG"].map((k) => [k, delta(sa.total[k], sb.total[k])])),
    };
    out.note = "observed deltas compare G-code extrusion. Estimate deltas require the same slicer metric on both sides. Support interface is a line type.";
    return out;
}

function roleComparison(left, right, unavailableRoles, material) {
    const roles = {};
    for (const name of new Set([...Object.keys(left), ...Object.keys(right)])) {
        const x = left[name], y = right[name];
        const reason = unavailableRoles[name];
        const amount = (key) => {
            if (material?.[name]) return material[name].observed[key];
            const a = x?.[key] ?? 0, b = y?.[key] ?? 0;
            if (reason) return { baseline: null, candidate: null, status: "unavailable", reason };
            if (!material) return { baseline: a, candidate: b, delta: round(b - a) };
            const source = "counted from G-code";
            return delta({ value: a, source }, { value: b, source });
        };
        const pathMm = amount("pathMm"), filamentMm = amount("filamentMm");
        const change = reason ? "unavailable" : !x ? "added" : !y ? "removed" : pathMm.delta || filamentMm.delta ? "changed" : "same";
        roles[name] = { change, pathMm, filamentMm };
    }
    return roles;
}

function layerDelta(x, y, unavailableRoles) {
    const row = { index: x.index, zMm: x.zMm, heightMm: x.heightMm,
        filamentMm: { baseline: x.filamentMm, candidate: y.filamentMm, delta: round(y.filamentMm - x.filamentMm) },
        pathMm: { baseline: x.pathMm, candidate: y.pathMm, delta: round(y.pathMm - x.pathMm, 3) },
        roles: roleComparison(x.roles, y.roles, unavailableRoles) };
    if (x.estimatedS !== null && y.estimatedS !== null) row.estimatedS = { baseline: x.estimatedS, candidate: y.estimatedS, delta: round(y.estimatedS - x.estimatedS, 3) };
    return row;
}

const changedAmounts = (r) => r.filamentMm.delta !== 0 || r.pathMm.delta !== 0 ||
    Object.values(r.roles).some(({ change }) => change !== "same" && change !== "unavailable");

// Only the open pair needs navigation beyond the action's bounded examples.
// Remember the next change across a run of unchanged layers while scrubbing.
const navigation = new WeakMap();
export function currentLayerDelta(a, b, index, layers) {
    const { unavailableRoles, firstChange } = layers;
    if (!navigation.has(layers)) navigation.set(layers, { next: [] });
    const cache = navigation.get(layers);
    const { next } = cache;
    const read = (i) => layerDelta(layerMetrics(a, i), layerMetrics(b, i), unavailableRoles);
    if (cache.current?.index !== index) cache.current = read(index);
    if (!firstChange || index < firstChange.index) return { ...cache.current, nextZMm: firstChange?.zMm ?? null };
    if (next[index] === undefined) {
        let height = null, i = index;
        while (++i < a.layers.length) {
            const row = read(i);
            if (changedAmounts(row)) {
                height = row.zMm;
                break;
            }
            if (next[i] !== undefined) {
                height = next[i];
                break;
            }
        }
        for (let j = index; j < i; j++) next[j] = height;
    }
    return { ...cache.current, nextZMm: next[index] };
}

function layerComparison(ma, mb, unavailableRoles) {
    const la = ma.layers, lb = mb.layers;
    let firstDiff = -1;
    const n = Math.min(la.length, lb.length);
    for (let i = 0; i < n; i++) {
        if (la[i].zMm === null || lb[i].zMm === null || Math.abs(la[i].zMm - lb[i].zMm) > 1e-4 ||
            la[i].heightMm === null || lb[i].heightMm === null || Math.abs(la[i].heightMm - lb[i].heightMm) > 1e-4) {
            firstDiff = i;
            break;
        }
    }
    if (firstDiff < 0 && la.length !== lb.length) firstDiff = n;
    const range = (l) => (l.length ? `${l.length} layers, z ${l[0].zMm} to ${l[l.length - 1].zMm} mm` : "no layers");
    if (firstDiff >= 0) {
        const side = (l) => l[firstDiff] ? { zMm: l[firstDiff].zMm, heightMm: l[firstDiff].heightMm } : null;
        const firstMismatch = { index: firstDiff, baseline: side(la), candidate: side(lb) };
        const thickness = firstMismatch.baseline?.zMm === firstMismatch.candidate?.zMm;
        const at = (l) => !l ? "no layer" : thickness ? `height ${l.heightMm === null ? "unknown" : `${l.heightMm} mm`}`
            : l.zMm === null ? "Z unknown" : `z ${l.zMm} mm`;
        return {
            compared: false, firstMismatch,
            reason: `The layer schedules differ (baseline ${range(la)}; candidate ${range(lb)}; first difference at layer ${firstDiff}: ${at(firstMismatch.baseline)} vs ${at(firstMismatch.candidate)}).`,
            all: null,
        };
    }
    const all = la.map((x, i) => layerDelta(x, lb[i], unavailableRoles));
    const amounts = all.filter(changedAmounts);
    const changed = all.filter((r) => changedAmounts(r) || r.estimatedS?.delta);
    const largest = [...changed].sort((x, y) => Math.abs(y.filamentMm.delta) - Math.abs(x.filamentMm.delta) || x.index - y.index).slice(0, LIMITS.layers);
    return { compared: true, schedule: range(la), changedLayers: changed.length, changedAmounts: amounts.length,
        firstChange: amounts[0] ?? null, largestFilamentChanges: largest, all };
}

// Measure the same window on both sides, including when the control had no target.
function regionChanges(a, b, comp) {
    const left = a.job.modifiers?.[0], right = b.job.modifiers?.[0];
    if (!left && !right) return [];
    const same = sameModifier(left, right);
    const windows = left && right && !same && !sameRegion(left, right)
        ? [[left, "removed", a], [right, "added", b]]
        : [[right ?? left, same ? "same" : !left ? "added" : !right ? "removed" : "changed", right ? b : a]];
    return windows.map(([modifier, change, owner]) => {
        const { id, target, kind } = modifier;
        const result = { id, target, kind, change };
        if (!comp.controlled) return { ...result, status: "unavailable", reason: "Local effect requires the same verified model, placement and presets" };
        const positions = maskPositions(owner.modifier);
        const read = (art) => {
            const own = art.job.modifiers?.[0];
            const matches = own && sameRegion(own, modifier) && own.kind === kind;
            return observeModifier(art.tp, art.job.placement, matches ? own : { ...modifier, requested: {}, overrides: {} }, positions);
        };
        const baseline = read(a), candidate = read(b);
        const diff = (region) => Object.fromEntries(Object.keys(baseline[region]).map((key) =>
            [key, moveDelta(baseline[region][key], candidate[region][key])]));
        const inside = diff("inside"), outside = diff("outside");
        const changed = Object.values(inside).some((v) => v.delta !== null && v.delta !== 0) ||
            baseline.wallPasses !== candidate.wallPasses || baseline.schedule?.objectLayers !== candidate.schedule?.objectLayers;
        const mask = kind !== "settings";
        const control = change === "removed" ? candidate : baseline;
        const test = change === "removed" ? baseline : candidate;
        const complete = [baseline, candidate].every((o) => o.schedule && o.coverage.checked);
        let status = !complete ? "unavailable" : changed ? "observed" : "unchanged";
        let reason;
        if (!complete) reason = baseline.reason ?? candidate.reason ?? "Missing target coverage";
        else if (mask && (!test.contact?.roof || !control.contact?.roof ||
            test.contact.undersideMm !== control.contact.undersideMm || (kind === "support_blocker" && !control.contact.crossing))) {
            status = "unavailable";
            reason = "No matched roof and contact control";
        } else if (mask && Boolean(test.contact.crossing) === Boolean(control.contact.crossing)) {
            status = "unchanged";
            reason = "No change in support contact at the sampled roof";
        } else if (mask && kind === "support_enforcer" && !test.contact.crossing) {
            status = "contradicted";
            reason = "The supported control lost contact at the sampled roof";
        } else if (!mask && test.status !== "observed") {
            status = test.status;
            reason = test.reason;
        } else if (!changed) {
            reason = "The measured paths inside the target match";
        }
        return { ...result, status, reason, baseline, candidate, inside, outside };
    });
}

/** compare_slices: settings, comparability checks and output deltas of two toolpaths. */
export async function compareSlices(input, { workspace, checkout, targets = {} }) {
    if (input.baseline === undefined || input.candidate === undefined) throw new CanvasError("input_invalid", "Give baseline and candidate toolpaths");
    const jobs = [];
    const read = async (side) => {
        const target = targets[side];
        const { dir, shown } = target ?? await resolveSliceDir(input[side], { workspace, checkout }, side);
        const files = input.share && target?.trial ? new Map() : undefined;
        const art = await readSliceArtifact(dir, { compareCommands: true, target, files });
        if (files) jobs.push({ target, files });
        const folder = input.share ? `slices/${target.sliceId}` : target?.folder ?? shown;
        return { art, id: identity(art, folder) };
    };
    const { art: a, id: aid } = await read("baseline");
    const { art: b, id: bid } = await read("candidate");
    const va = settingsView(a), vb = settingsView(b);
    const ma = metricsOf(a), mb = metricsOf(b);
    const comp = comparability(a, b, va, vb);
    const settings = settingsChanges(va, vb, a, b, comp);
    if (comp.checks.some((c) => c.name === "model" && c.status === "different")) compareDesign(comp, a, b, va, vb, settings);
    if (!sameModifier(a.modifier, b.modifier)) {
        settings.requestedChanges.unshift({ key: "modifiers", baseline: a.job.modifiers ?? [], candidate: b.job.modifiers ?? [] });
    }
    const modifiers = regionChanges(a, b, comp);
    settings.effect = settingEffect(a, b, va, vb, comp, settings);
    if (input.trial && [a, b].every((art) => art.job.engine?.id === "orca" && art.commandHash && art.verified && art.tp.moves)) {
        settings.commands = a.commandHash === b.commandHash ? "unchanged" : "changed";
        if (a.m900K.length || b.m900K.length) settings.m900K = { baseline: a.m900K, candidate: b.m900K };
    }
    const totals = Object.fromEntries(Object.keys(ma.totals).map((k) => [k, delta(ma.totals[k], mb.totals[k])]));
    const accounting = Object.fromEntries(Object.keys(ma.accounting).map((k) => [k, delta(ma.accounting[k], mb.accounting[k])]));
    const support = materialComparison(ma.support, mb.support);
    const auxiliary = materialComparison(ma.auxiliary, mb.auxiliary);
    const materialIndexes = [...new Set([...ma.materials, ...mb.materials].map((m) => m.index))].slice(0, LIMITS.materials);
    const multi = ma.materials.length > 1 || mb.materials.length > 1;
    const engineA = engineOf(a.job).id, engineB = engineOf(b.job).id;
    const crossEngine = engineA && engineB && engineA !== engineB;
    const materials = materialIndexes.map((index) => {
        const x = ma.materials.find((m) => m.index === index), y = mb.materials.find((m) => m.index === index);
        const identity = (row, art) => row && { preset: row.preset ?? presetRows(art.job)[index + 1]?.requested ?? null,
            hash: art.job.profiles?.filaments?.[index - 1]?.sha256 ?? null };
        const left = identity(x, a), right = identity(y, b);
        // Native preset hashes and summary formats differ across engines. Compare like-labelled slots
        // from the two G-code headers without declaring the presets or their other metrics equivalent.
        let headerWeightG;
        if (multi && crossEngine && x?.material && x.material === y?.material && left.preset && left.preset === right.preset) {
            const grams = ({ tp }, rows) => metric(headerAmount(tp.header, tp.header.filamentGByTool, index, rows.length), "G-code header");
            headerWeightG = delta(grams(a, ma.materials), grams(b, mb.materials));
        }
        if (multi && (!left?.preset || !isDeepStrictEqual(left, right) || (x.material && y.material && x.material !== y.material))) {
            return { index, a: x ?? null, b: y ?? null, status: !x ? "added" : !y ? "removed" : "unmatched",
                ...(headerWeightG && { headerWeightG }) };
        }
        const fields = compareFields(x, y, ["lengthMm", "volumeMm3", "weightG", "modelWeightG", "supportWeightG", "primeTowerWeightG", "flushWeightG", "mainUsedG", "totalUsedG"], x?.source ?? "baseline", y?.source ?? "candidate");
        if (multi) {
            fields.preset = left.preset;
            fields.material = x.material ?? y.material;
            if (headerWeightG) fields.headerWeightG = headerWeightG;
            fields.lengthMm = delta(valueOf(x.lengthMm, x.lengthSource ?? x.source), valueOf(y.lengthMm, y.lengthSource ?? y.source));
            fields.weightG = delta(valueOf(x.weightG ?? x.totalUsedG, x.weightSource ?? x.source), valueOf(y.weightG ?? y.totalUsedG, y.weightSource ?? y.source));
        }
        return { index, ...fields };
    });
    const featureNames = [...new Set([...Object.keys(ma.features), ...Object.keys(mb.features)])];
    const features = Object.fromEntries(featureNames.map((name) => {
        const x = ma.features[name], y = mb.features[name];
        return [name, compareFields(x, y, ["timeS", "volumeMm3", "weightG"], x?.source ?? "baseline (feature not listed)", y?.source ?? "candidate (feature not listed)")];
    }));
    const material = { ...support.roles, ...auxiliary.roles };
    const unavailableRoles = {};
    for (const [name, { observed }] of Object.entries(material)) {
        if (observed.pathMm.reason) unavailableRoles[name] = observed.pathMm.reason;
    }
    const roles = roleComparison(ma.roles, mb.roles, unavailableRoles, material);
    const layers = layerComparison(ma, mb, unavailableRoles);
    const side = (art, id, view) => ({ ...id, engine: engineOf(art.job), mismatches: boundedData(view?.mismatches.slice(0, LIMITS.list) ?? []) });
    const baseline = side(a, aid, va);
    const candidate = side(b, bid, vb);
    const time = { note: "estimatedPrintS is the slicer's estimate for each toolpath", measuredPrintS: MEASURED_PRINT };
    const report = await saveReport(workspace, bindingName("compare", a.jobSha256, a.sha256, b.jobSha256, b.sha256), {
        schema: COMPARE_REPORT_SCHEMA, createdAt: new Date().toISOString(), baseline, candidate, comparability: comp,
        settings, totals, accounting, support, auxiliary, materials, features, roles, layers, time, ...(modifiers.length && { modifiers }),
    }, { trial: input.trial, jobs });
    const { all: _all, ...layerSummary } = layers;
    return {
        ...(input.trial && { trial: true }),
        baseline,
        candidate,
        ...comparisonInputs({ a: sliceInputs(a.job, va?.presets), b: sliceInputs(b.job, vb?.presets) },
            comp.checks, settings, modifiers, comp.designControlled),
        comparability: { ...comp, reasons: boundedData(comp.reasons), checks: boundedData(comp.checks) },
        ...(modifiers.length && { modifiers }),
        settings: { ...settings, changes: boundedData(settings.changes.slice(0, LIMITS.settings)), requestedChanges: boundedData(settings.requestedChanges.slice(0, LIMITS.list)),
            ...(settings.count > LIMITS.settings ? { more: `${settings.count - LIMITS.settings} more changes in the saved report` } : {}) },
        totals,
        accounting,
        support,
        auxiliary,
        materials,
        features: Object.fromEntries(Object.entries(features).slice(0, LIMITS.features)),
        roles,
        layers: layerSummary,
        time,
        report,
    };
}

// ---------- Panel overview ----------

export { KEY_SETTINGS };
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
        key, label, value: plain(key), unit: typed(key).unit ?? null, source: settingSource(key, overrides, art.job.buildPlate),
    })) : [];
    const presets = presetRows(art.job, view?.presets);
    const metrics = metricsOf(art, { includeLayers: false });
    const featureTimes = Object.entries(metrics.features)
        .filter(([, f]) => num(f?.timeS) !== null && f.timeS > 0)
        .map(([name, f]) => {
            const key = name.trim().toLowerCase();
            const role = key === "travel" ? "travel" : roleOf(name);
            // Unrecognized and combined engine times don't belong to a single path switch.
            return { name, seconds: f.timeS, role: role === "other" || key === "skirt/brim" ? null : role };
        })
        .sort((a, b) => b.seconds - a.seconds)
        .slice(0, 20);
    const lineMaterial = Object.fromEntries(Object.entries(metrics.roles).map(([role, r]) => {
        const rows = roleRows(art.tp, role);
        const weightG = rows.length ? derivedMass(art.tp, rows).weightG : unavailable("No extrusion tool for this line type");
        return [role, { filamentMm: { value: r.filamentMm, source: COUNTED }, weightG }];
    }));
    const support = materialOverview(metrics.support);
    const auxiliary = materialOverview(metrics.auxiliary);
    return boundedData({
        engine: engineOf(art.job),
        sliceId: typeof art.job.sliceId === "string" ? art.job.sliceId : null,
        verified: Boolean(art.verified),
        printer: presets[0]?.used ?? presets[0]?.requested ?? plain("printer_model"),
        filament: presets.slice(2).map((p) => p.used ?? p.requested).join(", ") || null,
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
        featureTimes,
        materials: metrics.materials, tools: metrics.tools, filamentChanges: metrics.totals.filamentChanges,
        lineMaterial,
        featureTimesSource: featureTimes.length ? Object.values(metrics.features)[0]?.source ?? null : null,
        ...(support ? { support } : {}),
        ...(auxiliary ? { auxiliary } : {}),
    });
}

function materialOverview(block) {
    const rows = Object.entries(block.roles).filter(([, { observed }]) => observed.moves > 0).map(([role, { observed }]) => {
        const w = observed.weightG;
        return { role, moves: observed.moves, weightG: w.value, ...(w.value === null ? { reason: w.reason } : {}) };
    });
    if (!block.total) {
        for (const [role, requested] of [["raft", block.settings.raftLayers > 0], ["draft_shield", ["enabled", "limited"].includes(block.settings.draftShield)]]) {
            const { observed } = block.roles[role];
            if (requested && observed.moves === null) rows.push({ role, moves: null, weightG: null, reason: observed.weightG.reason });
        }
        return rows.length ? { rows } : null;
    }
    if (!rows.length && block.settings.enabled !== true) return null;
    return { enabled: block.settings.enabled, status: block.observation.status, rows, totalWeightG: block.total.weightG.value,
        ...(block.total.moves === null ? { reason: block.total.weightG.reason } : {}) };
}

/** Builds the overview for a job folder or a plain G-code buffer, without writing anything. */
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
export async function compareSummaries(workspace, gcodeSha256, modifierDigest, jobSha256) {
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
        const role = ["baseline", "candidate"].find((side) => report[side]?.gcode?.sha256 === gcodeSha256 &&
            report[side].modifierDigest === modifierDigest && (!jobSha256 || report[side].jobSha256 === jobSha256));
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
            designControlled: report.comparability?.designControlled === true,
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
