// SPDX-License-Identifier: MIT
// Editable Bambu Studio project (.3mf) for a reviewed Bambu slice, written by Bambu Studio's own exporter and
// checked by slicing it again with nothing but the project.
//  - Inputs are taken from the reviewed toolpath's job.json: the same system presets (their files must still hash as
//    they did), the same overrides, the same placement (recomputed and required to equal the recorded matrix), and
//    the model, whose sha256 must match. The installed Bambu Studio must be the version that made the toolpath and
//    passes its code signature check again just before each launch.
//  - Export: `--slice 1 --export-3mf` from a Bambu Studio 3MF that already carries the reviewed settings (system
//    presets plus overrides, each override listed in its preset's different_settings_to_system entry, as the app
//    saves an edited system preset) and the plate's four images, with `--arrange 0` and no presets or settings on
//    the command line, so the exporter keeps those settings and reuses the images instead of rendering with
//    OpenGL; it runs in the same sandbox as
//    slicing (no WindowServer, no network, writes only to the job folder). There is no unsandboxed fallback.
//    The toolpath is needed: only the slicing pass stores the nozzle layout (extruder_nozzle_stats) in the project,
//    and a project saved without it doesn't slice again. So the project also carries its plate G-code, as one
//    saved from Bambu Studio after slicing does; the meshes stay in it and it opens as an editable project.
//  - Round trip: the exported project, alone (no presets, filaments or overrides on the command line), is sliced
//    in a fresh job folder. The project is reported verified only when that G-code's settings block and toolpath
//    equal the reviewed toolpath's, and the project's mesh, placement and preset names are the reviewed ones.
//  - App load: the command line applies a project's settings as they are, but the app resets every key of a system
//    preset that different_settings_to_system doesn't list (PresetCollection::load_external_preset). That rule is
//    replayed on the exported settings: each override must be listed in its preset's entry, nothing unrequested may
//    be listed (bar Bambu Studio's own prime-tower normalization), and no other setting may differ from its preset.

import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { readConfigBlock, sameDryingValue } from "../settings.mjs";
import { PART_ENCODING, placedBounds } from "../orca/project.mjs";
import { DEFAULT_TIMEOUT_MS, normalizeOverrides, planPlacement, resolvePresets, serialized, summarizeLog } from "../orca/runner.mjs";
import { SANDBOX_EXEC, runProcess, sandboxArgs } from "../orca/sandbox.mjs";
import { defaultTools, presetVersion } from "./app.mjs";
import { expandedPreset } from "./profiles.mjs";
import { appLoadReplay, bambuInputProject, differenceSlots, filamentValues, overrideSlots, projectValue, readBambuProject } from "./project.mjs";
import { plateThumbnails } from "./thumbnail.mjs";
import { modifierProject } from "./runner.mjs";
import { savedModel, verifyParts } from "./parts.mjs";
import { jobMaterials, validateMaterials } from "../slicer/materials.mjs";
import { maskPositions, recordedModifier, resolveModifier, withMask } from "../modifiers.mjs";
import { observeModifier } from "../modifier-paths.mjs";
import { headerTotals, parseGcode } from "../gcode.mjs";
import { gcodeFrom3mf } from "../toolpath.mjs";
import { BUILD } from "../build.mjs";
import { bodyLines, describeStage, explainStage } from "./differences.mjs";

export const EXPORT_SCHEMA = "print-review/bambu-project@1";
const PROJECT_FILE = "project.3mf";
const REFUSED = /^--(export-slicedata|load-slicedata|export-settings|export-stls?|export-png|min-save|skip-useless-pick|pipe|help|info|uptodate|load-defaultfila|load-assemble-list|estimate-mode|orient|repetitions|duplicate|clone-objects|allow-newer-file|makerlab|metadata)/;

/** Export argv: exactly one --export-3mf of a plain file name with `--slice 1`, never orient, arrange or a minimal save. */
export function validateExportArgv(argv) {
    if (!Array.isArray(argv) || argv.some((a) => typeof a !== "string" || a.includes("\0"))) throw new Error("argv must be an array of strings");
    const at = argv.flatMap((a, i) => (a === "--export-3mf" ? [i] : []));
    if (at.length !== 1 || !/^[A-Za-z0-9._-]+\.3mf$/.test(argv[at[0] + 1] ?? "")) throw new Error("refusing to launch Bambu Studio without exactly one --export-3mf <name>.3mf: it would start the GUI");
    const bad = argv.find((a) => REFUSED.test(a) || /^--load-(settings|filaments)$/.test(a) || (/^--[a-z0-9-]+=/.test(a)));
    if (bad) throw new Error(`refusing Bambu Studio argument ${bad} in a project export`);
    const slice = argv.indexOf("--slice");
    if (slice < 0 || argv[slice + 1] !== "1") throw new Error("a project export must pass --slice 1, or the project lacks its nozzle layout");
    const arrange = argv.indexOf("--arrange");
    if (arrange < 0 || argv[arrange + 1] !== "0") throw new Error("a project export must pass --arrange 0, or Bambu Studio re-renders the thumbnails");
    return argv;
}

/** Export argv: the input project alone; its settings are the reviewed ones, so none are given here. */
export function buildExportArgv({ datadir, input, out }) {
    return validateExportArgv([
        "--datadir", datadir,
        "--arrange", "0",
        "--ensure-on-bed",
        "--slice", "1",
        "--export-3mf", PROJECT_FILE,
        "--outputdir", out,
        "--debug", "2",
        input,
    ]);
}

/**
 * Round-trip argv: slice the project alone; no presets, filaments or settings from the command line. It drops each
 * object onto the bed as the app does when it opens a project (`ensure_on_bed(is_project_file)` in `Plater.cpp`), so
 * a lift that the saved nine-digit transform can't hold exactly is applied as in the reviewed toolpath.
 */
export function validateRoundTripArgv(argv) {
    if (!Array.isArray(argv) || argv.some((a) => typeof a !== "string" || a.includes("\0"))) throw new Error("argv must be an array of strings");
    if (!argv.includes("--slice")) throw new Error("refusing to launch Bambu Studio without --slice: it would start the GUI");
    const bad = argv.find((a) => /^--/.test(a) && !["--datadir", "--slice", "--outputdir", "--debug", "--arrange", "--ensure-on-bed"].includes(a));
    if (bad) throw new Error(`refusing Bambu Studio argument ${bad} in a round-trip slice: the project alone must carry the settings`);
    return argv;
}

export const buildRoundTripArgv = ({ datadir, input, out }) =>
    validateRoundTripArgv(["--datadir", datadir, "--arrange", "0", "--ensure-on-bed", "--slice", "1", "--outputdir", out, "--debug", "2", input]);

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

// ---------- Comparison ----------

const OBJECT_LABEL = /^; OBJECT_ID: (\d+)$/;

/** The G-code outside its header and config blocks: the toolpath and machine G-code as printed. */
export function gcodeBody(buffer) {
    return Array.from(bodyLines(buffer), ({ raw }) => raw);
}

/**
 * Compares two G-code bodies line by line. The only difference allowed is the object label comment
 * (`; OBJECT_ID: n`), which numbers the object by its id in the loaded model (a project keeps its own ids), and
 * only as one consistent one-to-one renumbering. Returns { same, labels: [[reviewed, other]], first }.
 */
export function compareBodies(a, b) {
    const forward = new Map();
    const backward = new Map();
    const diff = (i) => ({ line: i + 1, reviewed: (a[i] ?? "").slice(0, 200), roundTrip: (b[i] ?? "").slice(0, 200) });
    if (a.length !== b.length) {
        const i = a.findIndex((l, k) => l !== b[k]);
        return { same: false, labels: [], first: diff(i < 0 ? Math.min(a.length, b.length) : i) };
    }
    for (let i = 0; i < a.length; i++) {
        if (a[i] === b[i]) continue;
        const [x, y] = [OBJECT_LABEL.exec(a[i]), OBJECT_LABEL.exec(b[i])];
        if (!x || !y || (forward.get(x[1]) ?? y[1]) !== y[1] || (backward.get(y[1]) ?? x[1]) !== x[1]) return { same: false, labels: [...forward], first: diff(i) };
        forward.set(x[1], y[1]);
        backward.set(y[1], x[1]);
    }
    return { same: true, labels: [...forward], first: null };
}

/** A G-code config block string list (`"a;b";"";c`): entries separated by `;`, optionally quoted with C escapes. */
export function stringList(text) {
    const out = [];
    const s = String(text ?? "");
    let i = 0;
    for (;;) {
        let value = "";
        if (s[i] === '"') {
            i++;
            while (i < s.length && s[i] !== '"') {
                if (s[i] === "\\" && i + 1 < s.length) i++;
                value += s[i++];
            }
            i++;
        } else {
            while (i < s.length && s[i] !== ";") value += s[i++];
        }
        out.push(value);
        if (s[i] !== ";") return out;
        i++;
    }
}

/**
 * Why a settings difference between the reviewed toolpath and the project's is Bambu Studio's documented project
 * handling rather than a changed setting, or null. Each rule checks the exact values.
 */
export function explainDifference({ key, reviewed, roundTrip }, { filaments, bodiesSame, marked = [] }) {
    if (key === "enable_prime_tower" && reviewed === "1" && roundTrip === "0" && filaments === 1 && bodiesSame) {
        return "Bambu Studio turns the prime tower off when a project's filaments all map to one loaded filament (BambuStudio.cpp, disable_wipe_tower_after_mapping); with one filament none was printed, and the toolpath is identical";
    }
    if (key === "different_settings_to_system" && filaments === 1 && bodiesSame) {
        // The reviewed toolpath ran with the overrides on the command line and lists none; the project lists each
        // override, and may add the prime tower change. The G-code form can't show which preset lists a key (an entry
        // holding several keys is written unquoted, so its ';' look like entry separators), so the keys are
        // compared as a set here; checkAppLoad checks the per-preset entries in the project itself.
        const keys = (text) => new Set(stringList(text).flatMap((entry) => entry.split(";")).filter(Boolean));
        const want = new Set([...keys(reviewed), ...marked.flat()]);
        const got = keys(roundTrip);
        if (!want.has("enable_prime_tower")) got.delete("enable_prime_tower");
        if (got.size === want.size && [...got].every((k) => want.has(k))) {
            return "lists the overrides (and any prime tower change above) as edits of the system presets, as Bambu Studio saves them";
        }
    }
    if (filaments === 1 && sameDryingValue(key, reviewed, roundTrip)) {
        return "a filament device (drying) list: the project keeps the filament preset's whole list, the reviewed toolpath its first value; not used in the G-code";
    }
    return null;
}

/** Settings that differ between two G-code config blocks: [{ key, reviewed, roundTrip }]. */
export function configDifferences(reviewed, roundTrip) {
    const a = readConfigBlock(reviewed)?.entries ?? new Map();
    const b = readConfigBlock(roundTrip)?.entries ?? new Map();
    const diffs = [];
    for (const key of new Set([...a.keys(), ...b.keys()])) {
        if (a.get(key) !== b.get(key)) diffs.push({ key, reviewed: a.get(key) ?? null, roundTrip: b.get(key) ?? null });
    }
    // extruder_nozzle_stats_new is the newer spelling of extruder_nozzle_stats that a project load adds.
    const added = diffs.findIndex((d) => d.key === "extruder_nozzle_stats_new" && d.reviewed === null && d.roundTrip === (b.get("extruder_nozzle_stats") ?? a.get("extruder_nozzle_stats")));
    const explainedNew = added < 0 ? [] : diffs.splice(added, 1).map((d) => ({ ...d, why: "the newer spelling of extruder_nozzle_stats, same value" }));
    return { diffs, explainedNew, reviewedKeys: a.size, roundTripKeys: b.size };
}

const plateResult = (data) => data?.sliced_plates?.[0] ?? null;

/** Compares a project toolpath (the export's own, or the round trip) with the reviewed toolpath. */
export function compareRoundTrip({ reviewedGcode, roundTripGcode, reviewedResult, roundTripResult, filaments = 1, marked = [] }) {
    const bodies = compareBodies(gcodeBody(reviewedGcode), gcodeBody(roundTripGcode));
    const config = configDifferences(reviewedGcode, roundTripGcode);
    const explained = [...config.explainedNew];
    const unexplained = [];
    for (const d of config.diffs) {
        const why = explainDifference(d, { filaments, bodiesSame: bodies.same, marked });
        (why ? explained : unexplained).push(why ? { ...d, why } : d);
    }
    const [pa, pb] = [plateResult(reviewedResult), plateResult(roundTripResult)];
    const metrics = {};
    for (const key of ["total_predication", "main_predication"]) metrics[key] = { reviewed: pa?.[key] ?? null, roundTrip: pb?.[key] ?? null };
    metrics.filaments = { reviewed: pa?.filaments ?? null, roundTrip: pb?.filaments ?? null };
    const estimatesOk = pa !== null && pb !== null && pa.total_predication === pb.total_predication && pa.main_predication === pb.main_predication
        && JSON.stringify(pa.filaments) === JSON.stringify(pb.filaments);
    const labels = bodies.labels.map(([r, t]) => `${r}->${t}`).join(", ");
    const checks = [
        { check: "settings", ok: config.reviewedKeys > 0 && unexplained.length === 0,
            detail: config.reviewedKeys === 0 ? "the reviewed G-code has no config block"
                : `${config.reviewedKeys} settings: ${unexplained.length} changed, ${explained.length} explained by Bambu Studio's project handling` },
        { check: "toolpath", ok: bodies.same,
            detail: bodies.same ? `identical outside the header and config blocks${labels ? ` (object label renumbered ${labels})` : ""}` : `first difference at body line ${bodies.first.line}` },
        { check: "estimates", ok: estimatesOk, detail: "result.json plate total and main predictions and per-filament usage" },
    ];
    if (filaments > 1) {
        const header = (buffer) => headerTotals(buffer.subarray(0, 64 * 1024).toString("utf8"));
        const a = header(reviewedGcode), b = header(roundTripGcode);
        const same = (key) => JSON.stringify(a[key]) === JSON.stringify(b[key]);
        checks.push({ check: "filament totals", ok: Boolean(a.filamentMmByTool && a.filamentGByTool) &&
            same("filamentSlots") && same("filamentMmByTool") && same("filamentGByTool"),
            detail: "Per-slot G-code header lengths and weights" });
    }
    return {
        checks, changed: unexplained.slice(0, 50), explained, objectLabels: bodies.labels, firstDifferentLine: bodies.first, metrics,
        identical: sha256(reviewedGcode) === sha256(roundTripGcode),
    };
}

/** Checks an exported project against what was reviewed: generator, one plate and object, mesh, placement, preset names. */
export function checkProject(project, { appVersion, presets, model, modelToBed, overrides, partChecks, config }) {
    const s = project.settings ?? {};
    const near = (p, q) => p.every((v, i) => Math.abs(v - q[i]) <= 1e-3);
    const { min, max } = placedBounds(model.positions, modelToBed);
    const want = [...min, ...max];
    const got = project.worldVertices.length ? [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity] : null;
    for (const vertex of project.worldVertices) {
        for (let k = 0; k < 3; k++) {
            got[k] = Math.min(got[k], vertex[k]);
            got[k + 3] = Math.max(got[k + 3], vertex[k]);
        }
    }
    const plate = project.plates[0] ?? {};
    const filamentIds = Array.isArray(s.filament_settings_id) ? s.filament_settings_id : [s.filament_settings_id];
    const wantMap = overrides.filament_map === undefined ? null : String(overrides.filament_map).split(",").map((v) => v.trim()).join(" ");
    const checks = [
        { check: "generator", ok: project.generator === `BambuStudio-${appVersion}`, detail: String(project.generator) },
        { check: "plates", ok: project.plates.length === 1 && project.items.length === 1, detail: `${project.plates.length} plate(s), ${project.items.length} build item(s)` },
        ...(partChecks ?? [
            { check: "mesh", ok: project.triangles === model.triangles, detail: `${project.triangles} triangles (model ${model.triangles})` },
            { check: "placement", ok: got !== null && near(got, want), detail: got ? `bed bounds ${got.map((v) => +v.toFixed(3)).join(", ")}` : "no vertices" },
        ]),
        { check: "presets", ok: s.printer_settings_id === presets.machine.name && s.print_settings_id === presets.process.name
            && filamentIds.length === presets.filaments.length && filamentIds.every((f, i) => f === presets.filaments[i].name),
        detail: `${s.printer_settings_id} / ${s.print_settings_id} / ${filamentIds.join(", ")}` },
        { check: "thumbnails", ok: ["thumbnail_file", "thumbnail_no_light_file", "top_file", "pick_file"].every((k) => plate[k] && project.entries.includes(plate[k])),
            detail: "plate thumbnail, no-light, top and pick images" },
    ];
    if (wantMap !== null) checks.push({ check: "filament map", ok: plate.filament_maps === wantMap, detail: `plate filament_maps ${plate.filament_maps ?? "missing"}` });
    if (presets.filaments.length > 1) {
        const expected = presets.filaments.flatMap((f, i) => f._config.filament_extruder_variant?.map(() => String(i + 1)) ?? []);
        checks.push({ check: "model filament", ok: project.objects[0]?.filament === (overrides.model_filament ?? "1"),
            detail: `Slot ${project.objects[0]?.filament ?? "missing"}` });
        if (expected.length) checks.push({ check: "filament variants", ok: JSON.stringify(s.filament_self_index) === JSON.stringify(expected),
            detail: `Expected ${expected.join(", ")}` });
        for (const key of ["filament_map", "filament_map_mode", "filament_ids", "filament_colour", "filament_nozzle_map", "filament_volume_map"]) {
            const value = config?.get(key);
            if (value === undefined) continue;
            const got = key === "filament_map" ? plate.filament_maps?.split(/\s+/) : key === "filament_map_mode" ? [plate.filament_map_mode] : s[key];
            checks.push({ check: `saved ${key}`, ok: JSON.stringify(got) === JSON.stringify(value.split(/[;,]/)), detail: `Reviewed ${value}` });
        }
    }
    checks.push(...checkAppLoad(s, presets, overrides));
    return checks;
}

/**
 * The checks that stand in for opening the project in the Bambu Studio app, which resets every key of a system
 * preset that different_settings_to_system doesn't list: each override holds its value and is listed in its
 * preset's entry; nothing else is listed except Bambu Studio's prime-tower normalization; and replaying the app's
 * reset changes nothing.
 */
export function checkAppLoad(s, presets, overrides) {
    const { slots } = overrideSlots(presets, overrides);
    const entries = Array.isArray(s.different_settings_to_system) ? s.different_settings_to_system : [];
    const listed = differenceSlots(presets).map((_, i) => String(entries[i] ?? "").split(";").filter(Boolean));
    const names = ["process", ...presets.filaments.map((_, i) => `filament ${i + 1}`), "machine"];
    const missing = [];
    const extra = [];
    const values = [];
    slots.forEach((keys, i) => {
        for (const k of keys) {
            if (!listed[i].includes(k)) missing.push(`${k} (${names[i]})`);
            const want = presets.filaments.length > 1 && i > 0 && i <= presets.filaments.length
                ? filamentValues(presets.filaments, k, overrides[k])
                : projectValue(expandedPreset(differenceSlots(presets)[i]._config)[k], overrides[k]);
            if (JSON.stringify(Array.isArray(s[k]) ? s[k].map(String) : String(s[k])) !== JSON.stringify(Array.isArray(want) ? want.map(String) : String(want))) values.push(`${k} = ${JSON.stringify(s[k] ?? null)}`);
        }
        for (const k of listed[i]) {
            const primeTower = i === 0 && k === "enable_prime_tower" && presets.filaments.length === 1 && String(s.enable_prime_tower) === "0";
            if (!keys.includes(k) && !primeTower) extra.push(`${k} (${names[i]})`);
        }
    });
    const { resets, dropped } = appLoadReplay(s, presets);
    const lost = resets.filter((r) => k_in(slots, r.key));
    const other = resets.filter((r) => !k_in(slots, r.key));
    return [
        { check: "overrides in project", ok: values.length === 0, detail: values.length ? `not the requested value: ${values.join(", ")}` : `${slots.flat().length} preset override(s) hold their requested values` },
        { check: "overrides marked as edits", ok: entries.length === slots.length && missing.length === 0 && extra.length === 0,
            detail: entries.length !== slots.length ? `different_settings_to_system has ${entries.length} entries, expected ${slots.length}`
                : missing.length || extra.length ? [missing.length ? `not listed: ${missing.join(", ")}` : "", extra.length ? `listed but not requested: ${extra.join(", ")}` : ""].filter(Boolean).join("; ")
                    : listed.map((keys, i) => `${names[i]}: ${keys.join(";") || "none"}`).join(" | ") },
        { check: "app load keeps settings", ok: resets.length === 0,
            ...(resets.length && { resets }),
            detail: resets.length === 0 ? `replaying the app's reset of unlisted keys to their system values changes nothing${dropped.length ? ` (${dropped.length} preset key(s) this Bambu Studio doesn't carry: ${dropped.map((d) => d.key).join(", ")})` : ""}`
                : [lost.length ? `would reset overrides ${lost.map((r) => r.key).join(", ")}` : "", other.length ? `${other.length} other setting(s) differ from their preset but aren't listed: ${other.slice(0, 10).map((r) => `${r.key} (${r.type})`).join(", ")}` : ""].filter(Boolean).join("; ") },
    ];
}

const k_in = (slots, key) => slots.some((keys) => keys.includes(key));

// ---------- Running ----------

async function readJson(file) {
    const buffer = await readFile(file).catch(() => null);
    if (!buffer) return null;
    try {
        return { buffer, data: JSON.parse(buffer.toString("utf8")) };
    } catch {
        return { buffer, data: null };
    }
}

/**
 * Prepares an export of a reviewed Bambu slice. `job`: { engine, catalog, slice: { job, gcode, result }, model:
 * { positions, bounds, sha256, triangles }, name, outDir, spawn?, verify?, timeoutMs?, tempRoot? }.
 */
export function exportBambuProject(job) {
    const record = job.slice.job;
    if (record.engine?.id !== "bambu") throw new CanvasError("invalid_input", "Only a Bambu Studio toolpath (engine bambu) can be exported as a Bambu Studio project");
    if (record.engine.version !== job.engine.version) {
        throw new CanvasError("engine_changed", `The toolpath was made with Bambu Studio ${record.engine.version}; the installed one is ${job.engine.version}. Slice again with it, review, then export`);
    }
    const input = record.inputs?.find((i) => i.role === "model");
    if (!input || input.sha256 !== job.model.sha256) throw new CanvasError("model_changed", "The model no longer matches the sha256 the toolpath recorded; slice it again, review, then export");
    if (record.encoding !== PART_ENCODING) {
        throw new CanvasError("slice_outdated", "This toolpath was made by an earlier print-review, which wrote parts that Bambu Studio moves slightly when it saves a project; slice again, review, then export");
    }
    const profiles = record.profiles ?? {};
    const presets = resolvePresets(job.catalog, {
        machine: profiles.machine?.name, process: profiles.process?.name, filaments: (profiles.filaments ?? []).map((f) => f.name),
    });
    for (const [what, p, was] of [["machine", presets.machine, profiles.machine], ["process", presets.process, profiles.process],
        ...presets.filaments.map((f, i) => ["filament", f, profiles.filaments[i]])]) {
        if (was?.sha256 && p.sha256 !== was.sha256) {
            throw new CanvasError("profile_changed", `The installed ${what} preset ${JSON.stringify(p.name)} changed since the toolpath was generated; slice again, review, then export`);
        }
    }
    const overrides = normalizeOverrides(record.overrides ?? {}, job.catalog.keys, "Bambu Studio", presets.machine);
    validateMaterials(presets, overrides);
    try {
        overrideSlots(presets, overrides);
    } catch (error) {
        throw new CanvasError("invalid_input", `Can't export this toolpath as an editable project: ${error.message}`);
    }
    const recorded = record.placement?.modelToBed;
    const flat = Array.isArray(recorded?.[0]) ? recorded.flat() : recorded;
    const { placement, bed } = planPlacement(job.model, presets.machine._config, overrides, record.placement);
    if (!Array.isArray(flat) || flat.length !== 16 || flat.some((v, i) => !Number.isFinite(v) || Math.abs(v - placement.modelToBed[i]) > 1e-9)) {
        throw new CanvasError("slice_invalid", "job.json placement.modelToBed does not match the recorded orientation and center; the placement can't be reproduced");
    }
    const ready = { ...job, presets, overrides, placement, bed };
    const saved = job.slice.modifier ?? recordedModifier(record);
    if (saved) {
        const { id, label, kind, target, source, requested } = saved;
        const input = withMask({ id, label, kind, target, source, ...(kind === "settings" && { overrides: requested }) }, saved);
        ready.modifier = resolveModifier({ ...ready, modifiers: [input] });
        if (sha256(job.slice.gcode) !== record.gcode.sha256 || sha256(modifierProject(ready)) !== record.projectSha256) {
            throw new CanvasError("slice_mismatch", "Cannot reproduce the reviewed modifier project; slice it again before export");
        }
    }
    return serialized(() => execute(ready));
}

async function checkEmbedded(job, project, replay, report, marked) {
    const { modifier, placement, slice } = job;
    const embedded = gcodeFrom3mf(project, 1);
    const plate = compareRoundTrip({ reviewedGcode: slice.gcode, roundTripGcode: embedded.buffer, filaments: job.presets.filaments.length, marked });
    report.checks.push(...plate.checks.filter((c) => c.check !== "estimates").map((c) => ({ ...c, check: `embedded ${c.check}` })));
    if (!modifier) return;
    const observe = async (buffer) => observeModifier(await parseGcode(buffer), placement, modifier);
    const reviewed = await observe(slice.gcode);
    // The body checks cover every command (including widths, feeds and outside travel).
    // Compare measurements too, without tying a witness to its absolute header line number.
    const roundTrip = await observe(replay);
    const metrics = ({ coverage, inside, outside, wallPasses, schedule, contact }) =>
        JSON.stringify({ coverage, inside, outside, wallPasses, schedule, contact }, (key, v) => key === "line" ? undefined : v);
    const complete = reviewed.coverage.checked > 0 && reviewed.coverage.checked + reviewed.coverage.excluded === reviewed.coverage.total;
    const ok = complete && metrics(reviewed) === metrics(roundTrip) && embedded.plates.length === 1;
    report.modifier = { id: modifier.id, retained: report.checks.find((c) => c.check === "editable parts")?.ok === true, reviewed, roundTrip };
    report.checks.push({ check: "modifier paths", ok, detail: !complete ? reviewed.reason ?? "No regional coverage"
        : ok ? `${modifier.id}: ${reviewed.coverage.checked} layers, inside and outside measurements match` : "Regional coverage or measurements differ" });
}

async function launch(job, dirs, argv, timeoutMs) {
    const identity = await (job.verify ?? ((e) => defaultTools.verify(e.path)))(job.engine);
    if (!identity.ok) {
        throw new CanvasError("engine_untrusted", `Bambu Studio at ${job.engine.path} no longer passes its code signature check, so it was not launched: ${identity.detail || "invalid signature"}`);
    }
    const tmp = path.join(dirs.out, "tmp");
    await mkdir(tmp, { recursive: true });
    const env = { PATH: "/usr/bin:/bin", TMPDIR: `${tmp}/`, HOME: dirs.out, LANG: "en_US.UTF-8" };
    return runProcess(job.spawn ?? nodeSpawn, SANDBOX_EXEC, sandboxArgs({ app: job.engine.path, input: dirs.input, datadir: dirs.datadir, out: dirs.out }, job.engine.binary, argv),
        { cwd: dirs.out, env, timeoutMs });
}

function failure(run, result, timeoutMs, missing) {
    const code = result?.data?.return_code;
    if (run.timedOut) return `timed out after ${Math.round(timeoutMs / 1000)} s`;
    if (run.error) return `could not start: ${run.error.message}`;
    if (typeof result?.data?.error_string === "string" && code !== 0 && code !== undefined) return `${result.data.error_string} (return code ${code}, exit code ${run.code ?? run.signal})`;
    if (run.code === 0) return `finished without writing ${missing}`;
    return `exit code ${run.code ?? run.signal}`;
}

function explainFailure(job, report, project, exportGcode, exportResult, replay, result) {
    const { slice, modifier } = job;
    const stage = (buffer, data) => {
        const { diffs, explainedNew } = buffer ? configDifferences(slice.gcode, buffer) : { diffs: [], explainedNew: [] };
        return explainStage(slice.gcode, buffer, [...diffs, ...explainedNew], slice.result, data);
    };
    const stages = { standalone: stage(replay, result), export: stage(exportGcode, exportResult) };
    if (modifier || report.project.hasPlate) {
        try {
            stages.embedded = stage(gcodeFrom3mf(project, 1).buffer);
        } catch (error) {
            stages.embedded = { status: "unavailable", reason: error.message };
        }
    }
    report.differences = stages;
    const required = modifier ? ["editable parts", "normal_part geometry"] : ["mesh", "placement"];
    if (modifier && modifier.target.shape !== "height") required.push(`${modifier.kind === "settings" ? "modifier_part" : modifier.kind} geometry`);
    report.aligned = !stages.standalone.unplaced && ["plates", ...required].every((name) => report.checks.some((c) => c.check === name && c.ok));
    const names = { standalone: "Standalone re-slice", export: "Export slice", embedded: "Embedded plate" };
    const details = Object.entries(stages).map(([key, value]) => `${names[key]}: ${describeStage(value)}`);
    const moved = (report.encoding?.saved ?? []).filter((part) => !part.exact);
    if (moved.length) details.push(`Saved geometry: ${moved.map((part) => `${part.part} ${part.detail}`).join("; ")}`);
    if (!report.aligned) details.push("Comparison unavailable: model or placement not verified");
    return details;
}

async function execute(job) {
    const { engine, presets, placement, bed, model } = job;
    const overrides = jobMaterials(job);
    const marked = overrideSlots(presets, overrides).slots;
    const timeoutMs = job.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const root = await realpath(await mkdtemp(path.join(job.tempRoot ?? os.tmpdir(), "print-review-export-")));
    if (/[;,\0]/.test(root)) throw new CanvasError("export_failed", "The temporary folder path contains ';' or ',', which Bambu Studio cannot take in a preset list");
    const log = [];
    const replacements = [[root, "<job>"], [engine.path, "<app>"]];
    const report = {
        schema: EXPORT_SCHEMA,
        build: job.build ?? BUILD,
        createdAt: new Date().toISOString(),
        slice: { sliceId: job.slice.job.sliceId, jobSha256: job.slice.jobSha256 ?? null, gcodeSha256: job.slice.job.gcode?.sha256 ?? null },
        engine: { id: "bambu", name: engine.name, version: engine.version, teamId: engine.teamId },
        mode: "sandboxed",
        thumbnails: "supplied by print-review (top-down silhouettes), reused by Bambu Studio",
        project: null,
        checks: [],
        roundTrip: null,
        verified: false,
    };
    const fail = async (code, message, details = []) => {
        report.error = message;
        await mkdir(job.outDir, { recursive: true });
        if (log.length) await writeFile(path.join(job.outDir, "bambu.log"), log.join("\n") + "\n");
        await writeFile(path.join(job.outDir, "export.json"), JSON.stringify(report, null, 2) + "\n");
        if (report.differences && job.onUnverified && report.aligned && report.differences.standalone.parsed) {
            try {
                const comparison = await job.onUnverified(report);
                if (comparison) details.push(`Comparisons: ${comparison.label} (${comparison.id})`);
            } catch (error) {
                details.push(`Comparison unavailable: ${error.message}`);
            }
        }
        return new CanvasError(code, [`${message}.`, ...details, `Details: ${path.join(job.outDir, "export.json")}`].join("\n"));
    };
    try {
        // 1. Export.
        const dirs = { input: path.join(root, "in"), datadir: path.join(root, "datadir"), out: path.join(root, "out") };
        await Promise.all(Object.values(dirs).map((d) => mkdir(d)));
        const inputFile = path.join(dirs.input, "model.3mf");
        const config = readConfigBlock(job.slice.gcode)?.entries ?? new Map();
        await writeFile(inputFile, bambuInputProject({
            positions: model.positions, modelToBed: placement.modelToBed, name: job.name, presets, overrides, modifier: job.modifier,
            appVersion: engine.version, presetVersion: presetVersion(engine.version), thumbnails: plateThumbnails(model.positions, placement.modelToBed, bed),
            sliceConfig: config,
        }));
        const exported = await launch(job, dirs, buildExportArgv({ datadir: dirs.datadir, input: inputFile, out: dirs.out }), timeoutMs);
        report.exportDurationMs = exported.durationMs;
        const exportResult = await readJson(path.join(dirs.out, "result.json"));
        const project = exported.code === 0 && !exported.timedOut ? await readFile(path.join(dirs.out, PROJECT_FILE)).catch(() => null) : null;
        if (!project) {
            const why = failure(exported, exportResult, timeoutMs, PROJECT_FILE);
            const detail = summarizeLog(`${exported.stdout ?? ""}\n${exported.stderr ?? ""}`, replacements);
            log.push(`Export failed: ${why}`, detail.tail);
            throw await fail("export_failed", `Bambu Studio's project export failed (${why})${detail.reasons.length ? `: ${detail.reasons.join(" | ")}` : ""}`);
        }
        let parsed;
        try {
            parsed = readBambuProject(project, { flatten: !job.modifier });
        } catch (error) {
            throw await fail("export_invalid", `Bambu Studio wrote a project print-review can't read: ${error.message}`);
        }
        const parts = job.modifier ? verifyParts(project, { positions: model.positions, modelToBed: placement.modelToBed,
            modifier: job.modifier, modelFilament: overrides.model_filament, maskPositions: maskPositions(job.modifier) }) : undefined;
        const partChecks = parts?.map(({ name, saved, ...c }) => ({ check: name, ...c }));
        report.encoding = { version: PART_ENCODING, saved: parts ? parts.filter((c) => c.saved).map((c) => ({ part: c.name.replace(/ geometry$/, ""), ...c.saved }))
            : [savedModel(project, { positions: model.positions, modelToBed: placement.modelToBed })] };
        report.checks = checkProject(parsed, { appVersion: engine.version, presets, model, modelToBed: placement.modelToBed, overrides, partChecks, config });
        // The export's own slice: the settings it was given produce the reviewed G-code.
        const exportGcode = await readFile(path.join(dirs.out, "plate_1.gcode")).catch(() => null);
        if (exportGcode) {
            const same = compareRoundTrip({ reviewedGcode: job.slice.gcode, roundTripGcode: exportGcode, reviewedResult: job.slice.result, roundTripResult: exportResult?.data ?? null, filaments: presets.filaments.length, marked });
            report.checks.push(...same.checks.filter((c) => job.modifier || presets.filaments.length > 1 || c.check !== "estimates")
                .map((c) => ({ ...c, check: `export ${c.check}` })));
        } else {
            report.checks.push({ check: "export settings", ok: false, detail: "the export wrote no plate_1.gcode to compare with the reviewed toolpath" });
        }

        // 2. Round trip: the project alone, fresh folders.
        const rt = { input: path.join(root, "rt-in"), datadir: path.join(root, "rt-datadir"), out: path.join(root, "rt-out") };
        await Promise.all(Object.values(rt).map((d) => mkdir(d)));
        const rtInput = path.join(rt.input, PROJECT_FILE);
        await writeFile(rtInput, project);
        const sliced = await launch(job, rt, buildRoundTripArgv({ datadir: rt.datadir, input: rtInput, out: rt.out }), timeoutMs);
        const rtResult = await readJson(path.join(rt.out, "result.json"));
        const rtGcode = sliced.code === 0 && !sliced.timedOut ? await readFile(path.join(rt.out, "plate_1.gcode")).catch(() => null) : null;

        await mkdir(job.outDir, { recursive: true });
        const fileName = `${job.name}.3mf`;
        await writeFile(path.join(job.outDir, fileName), project);
        report.project = { file: fileName, sha256: sha256(project), bytes: project.length, entries: parsed.entries.length,
            hasPlate: parsed.entries.includes("Metadata/plate_1.gcode") };
        const details = () => explainFailure(job, report, project, exportGcode, exportResult?.data, rtGcode, rtResult?.data);
        if (!rtGcode) {
            const why = failure(sliced, rtResult, timeoutMs, "plate_1.gcode");
            const detail = summarizeLog(`${sliced.stdout ?? ""}\n${sliced.stderr ?? ""}`, replacements);
            log.push(`Round-trip slice failed: ${why}`, detail.tail);
            report.roundTrip = { ok: false, error: why };
            throw await fail("export_unverified", `The exported project did not slice on its own (${why}); it is kept but not verified`, details());
        }
        await writeFile(path.join(job.outDir, "roundtrip.gcode"), rtGcode);
        if (rtResult) await writeFile(path.join(job.outDir, "roundtrip-result.json"), rtResult.buffer);
        const comparison = compareRoundTrip({ reviewedGcode: job.slice.gcode, roundTripGcode: rtGcode, reviewedResult: job.slice.result, roundTripResult: rtResult?.data ?? null, filaments: presets.filaments.length, marked });
        report.roundTrip = {
            gcode: { file: "roundtrip.gcode", sha256: sha256(rtGcode), bytes: rtGcode.length },
            result: rtResult ? { file: "roundtrip-result.json", sha256: sha256(rtResult.buffer), bytes: rtResult.buffer.length } : null,
            durationMs: sliced.durationMs,
            ...comparison,
        };
        if (job.modifier || presets.filaments.length > 1) {
            try {
                await checkEmbedded(job, project, rtGcode, report, marked);
            } catch (error) {
                report.checks.push({ check: job.modifier ? "modifier paths" : "embedded plate", ok: false, detail: error.message });
            }
        }
        report.verified = report.checks.every((c) => c.ok) && comparison.checks.every((c) => c.ok);
        if (!report.verified) {
            const failed = [...report.checks, ...comparison.checks].filter((c) => !c.ok).map((c) => `${c.check} (${c.detail})`);
            throw await fail("export_unverified", `The exported project is kept but not verified: ${failed.join("; ")}`, details());
        }
        await writeFile(path.join(job.outDir, "export.json"), JSON.stringify(report, null, 2) + "\n");
        return { report, outDir: job.outDir };
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}
