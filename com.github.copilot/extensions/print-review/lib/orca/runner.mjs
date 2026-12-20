// SPDX-License-Identifier: MIT
// Runs one OrcaSlicer CLI slice inside guard rails and writes the toolpath artifact (job.json schema
// print-review/slice@1, plate_1.gcode, statistics.json). Guard rails:
//  - the binary is spawned directly with an argv array (no shell), always under sandbox-exec with a profile that
//    denies the network and the WindowServer, with a timeout;
//  - argv must contain --slice (OrcaSlicer starts its GUI when there is no action) and no --export-3mf;
//  - every job gets a fresh folder used as cwd, TMPDIR, --outputdir and --datadir, holding only copies of the
//    needed vendor caches, selected local filament snapshots and generated `from: User` presets;
//  - presets and filament compatibility are checked against the catalog before anything is spawned (the CLI
//    itself never checks filaments);
//  - placement is chosen here, written into the input 3MF and recorded, and sliced with --arrange 0.

import { spawn as nodeSpawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { LIBRARY, compatibleWithPrint, compatibleWithPrinter } from "./catalog.mjs";
import { bindFilamentRows } from "./filament-settings.mjs";
import { PART_ENCODING, bedFromPrintableArea, build3mf, computePlacement, fitsPolygon, placedBounds } from "./project.mjs";
import { checkTypedSetting, engineIdOf, nozzleDiameter } from "../typed-settings.mjs";
import { PROJECT_KEYS, jobMaterials, validateMaterials } from "../slicer/materials.mjs";
import { SANDBOX_EXEC, SANDBOX_PROFILE, runProcess, sandboxArgs } from "./sandbox.mjs";
import { orcaModifierProject } from "../bambu/project.mjs";
import { checkedLaunch, pinMask, recordModifier, resolveModifier } from "../modifiers.mjs";
import { presetHash } from "../slice-profiles.mjs";
import { readConfigBlock } from "../settings.mjs";

export { SANDBOX_PROFILE };

export const SCHEMA = "print-review/slice@1";
export const DEFAULT_TIMEOUT_MS = 180_000;

// Project-level keys that are not in any preset but that the CLI accepts as overrides.
export { PROJECT_KEYS };
// Preset membership never authorizes templates, scripts, profile selection or CLI actions.
export const BLOCKED_KEYS = new Set(["post_process", "filename_format", "output_filename_format", "inherits", "inherits_group",
    "include", "includes", "from", "name", "version", "different_settings_to_system", "datadir", "outputdir", "slice", "arrange", "orient"]);
const RESERVED = /(?:^|_)(?:gcodes?|scripts?|commands?|plugins?|profiles?|settings_id)(?:_|$)|^(?:load|export|import)_/;
const MAX_OVERRIDES = 200;
const MAX_VALUE_LENGTH = 8192;


const ACTIONS_ALLOWED = new Set(["--slice"]);
const ACTIONS_REFUSED = /^--(export-3mf|export-slicedata|load-slicedata|export-settings|export-stls?|export-png|pipe|help|info|inspect-|uptodate|downward)/;

/** Refuses any argv that could start the GUI or write a project file. */
export function validateArgv(argv) {
    if (!Array.isArray(argv) || argv.some((a) => typeof a !== "string" || a.includes("\0"))) throw new Error("argv must be an array of strings");
    if (!argv.some((a) => ACTIONS_ALLOWED.has(a))) throw new Error("refusing to launch OrcaSlicer without --slice: it would start the GUI");
    const bad = argv.find((a) => ACTIONS_REFUSED.test(a));
    if (bad) throw new Error(`refusing OrcaSlicer argument ${bad}`);
    return argv;
}

function scalar(key, value) {
    if (typeof value === "boolean") return value ? "1" : "0";
    if (typeof value === "number") {
        if (!Number.isFinite(value)) throw new CanvasError("invalid_input", `overrides.${key} must be a finite number`);
        return String(value);
    }
    if (typeof value === "string") {
        if (/[\u0000-\u001f\u007f]/.test(value)) throw new CanvasError("invalid_input", `overrides.${key} must not contain control characters`);
        return value;
    }
    throw new CanvasError("invalid_input", `overrides.${key} must be a string, number, boolean or an array of those`);
}

/**
 * Normalises overrides to snake_case keys and string values, refusing unknown or blocked keys. `knownKeys` is the
 * set of configuration keys in the installed app's presets plus verified tuning keys.
 */
export function normalizeOverrides(overrides, knownKeys, engineName = "OrcaSlicer", machine) {
    if (overrides === undefined || overrides === null) return {};
    if (typeof overrides !== "object" || Array.isArray(overrides)) throw new CanvasError("invalid_input", "overrides must be an object of setting: value");
    const entries = Object.entries(overrides);
    if (entries.length > MAX_OVERRIDES) throw new CanvasError("invalid_input", `at most ${MAX_OVERRIDES} overrides`);
    const nozzle = nozzleDiameter(machine, overrides);
    const out = {};
    for (const [raw, value] of entries) {
        const key = raw.replace(/-/g, "_");
        if (!/^[a-z][a-z0-9_]*$/.test(key)) throw new CanvasError("invalid_input", `override key ${JSON.stringify(raw)} is not a setting name`);
        if (BLOCKED_KEYS.has(key) || RESERVED.test(key)) throw new CanvasError("invalid_input", `override ${key} is not allowed`);
        if (!knownKeys.has(key) && !PROJECT_KEYS.has(key)) throw new CanvasError("invalid_input", `unknown ${engineName} setting: ${key}`);
        if (key in out) throw new CanvasError("invalid_input", `override ${key} is given twice`);
        const text = Array.isArray(value) ? value.map((v) => scalar(key, v)).join(",") : scalar(key, value);
        if (text.length > MAX_VALUE_LENGTH) throw new CanvasError("invalid_input", `overrides.${key} is longer than ${MAX_VALUE_LENGTH} characters`);
        out[key] = checkTypedSetting(key, text, engineIdOf(engineName), engineName, { raw: value, nozzle });
    }
    if (out.model_filament === "1") delete out.model_filament;
    return out;
}

// The slicers print "Params in command line error:" for an out-of-range value without naming the setting.
export function rangeHint(reason, overrides) {
    if (!/Params in command line error/.test(reason) || /Invalid (?:value|option)/.test(reason)) return "";
    const keys = Object.keys(overrides).slice(0, 12);
    return keys.length ? `. The slicer does not say which setting is out of range; the overrides were ${keys.map((k) => `${k}=${overrides[k]}`).join(", ")}` : "";
}

export const overrideArgs = (overrides) => Object.entries(overrides).filter(([k]) => k !== "model_filament")
    .map(([k, v]) => `--${k.replace(/_/g, "-")}=${k === "filament_colour" ? v.replaceAll(",", ";") : v}`);

/**
 * Resolves and checks the presets before anything runs. Missing process/filaments default to the printer's
 * defaults. Returns catalog records { machine, process, filaments }.
 */
export function resolvePresets(catalog, { machine, process, filaments }) {
    if (typeof machine !== "string" || !machine) throw new CanvasError("invalid_input", "machine (a printer preset name) is required; see list_presets");
    const printer = catalog.index.machine.get(machine);
    if (!printer) throw new CanvasError("unknown_profile", `Unknown printer preset ${JSON.stringify(machine)}; see list_presets type machine`);
    const processName = process ?? printer.defaultProcess;
    if (!processName) throw new CanvasError("invalid_input", `${machine} has no default process; pass process`);
    const print = catalog.index.process.get(processName);
    if (!print) throw new CanvasError("unknown_profile", `Unknown process preset ${JSON.stringify(processName)}; see list_presets type process`);
    if (!compatibleWithPrinter(print, printer)) {
        throw new CanvasError("incompatible_profile", `Process ${JSON.stringify(print.name)} is not compatible with ${printer.name}; see list_presets type process with machine`);
    }
    const names = filaments ?? printer.defaultFilaments.slice(0, 1);
    if (!Array.isArray(names) || names.length === 0) throw new CanvasError("invalid_input", "filaments must be a non-empty array of filament preset names");
    if (names.length > 16) throw new CanvasError("invalid_input", "filaments exceeds the 16 slots in the slice schema");
    const resolved = names.map((name) => {
        const f = catalog.index.filament.get(name);
        if (!f) throw new CanvasError("unknown_profile", `Unknown filament preset ${JSON.stringify(name)}; see list_presets type filament`);
        if (!compatibleWithPrinter(f, printer)) {
            throw new CanvasError("incompatible_profile", `Filament ${JSON.stringify(name)} is not compatible with ${printer.name}; see list_presets type filament with machine`);
        }
        if (!compatibleWithPrint(f, print)) throw new CanvasError("incompatible_profile", `Filament ${JSON.stringify(name)} is not compatible with process ${print.name}`);
        return f;
    });
    return { machine: printer, process: print, filaments: resolved };
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

export function newSliceId(now = new Date()) {
    const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-");
    return `${stamp}-${randomBytes(3).toString("hex")}`;
}

function userPreset(type, name, inherits, version, edits) {
    return JSON.stringify({ ...edits, type, from: "User", name, inherits, version }, null, 1) + "\n";
}

// Orca resolves --load-filaments by file identity in its datadir. A derived
// user preset and its wrapper can't be siblings: Orca loads siblings in parallel.
async function stageBases(dir, filaments) {
    const bases = new Set(filaments.map((f) => f.local?.base ? f : f._parent).filter((f) => f?.local?.base));
    if (!bases.size) return;
    const folder = path.join(dir, "base");
    await mkdir(folder);
    for (const base of bases) {
        await writeFile(path.join(folder, `${base.name}.json`), JSON.stringify(base._snapshot), { flag: "wx" });
    }
}

// Orca treats a numeric CLI list as extruder variants of the first filament.
// Put slot-specific values on each inherited preset, retaining its variant count.
function filamentEdits(filaments, prepared) {
    const edits = filaments.map(() => ({}));
    if (filaments.length === 1) return edits;
    for (const [key, text] of Object.entries(prepared)) {
        if (PROJECT_KEYS.has(key) || !filaments.some((f) => Object.hasOwn(f._config, key))) continue;
        const parts = text.split(",");
        if (parts.length === 1) continue;
        filaments.forEach((f, i) => {
            const value = f._config[key];
            const count = Array.isArray(value) ? value.length : String(value).split(",").length;
            edits[i][key] = Array(Math.max(1, count)).fill(parts[i]);
        });
        delete prepared[key];
    }
    return edits;
}

/**
 * The OrcaSlicer command-line options the runner passes, and why. Discovery checks that the installed app's
 * `--help` lists every one, so an app without them is refused up front with the missing options named.
 */
export const REQUIRED_CLI_OPTIONS = {
    "--datadir": "per-job preset folder",
    "--load-settings": "printer and process presets",
    "--load-filaments": "filament presets",
    "--arrange": "keeping the recorded placement",
    "--ensure-on-bed": "dropping the model onto the bed",
    "--slice": "headless slicing",
    "--export-statistics": "statistics.json",
    "--outputdir": "per-job output folder",
    "--debug": "failure diagnosis",
    "--logfile": "failure diagnosis",
};

/** Builds the CLI argv for a prepared job directory. */
export function buildArgv({ datadir, machineFile, processFile, filamentFiles, overrides, input, out, debugLog }) {
    const argv = [
        "--datadir", datadir,
        "--load-settings", `${machineFile};${processFile}`,
        "--load-filaments", filamentFiles.join(";"),
        ...overrideArgs(overrides),
        "--arrange", "0",
        "--ensure-on-bed",
        "--slice", "0",
        "--export-statistics",
        "--outputdir", out,
    ];
    if (debugLog) argv.push("--debug", "2", "--logfile", debugLog);
    argv.push(input);
    return validateArgv(argv);
}

const EXIT_REASONS = {
    239: "the process preset is not compatible with the printer",
    250: "the model could not be loaded",
    251: "a preset could not be resolved",
    134: "the slicer aborted",
};

/** Picks the useful lines of an OrcaSlicer debug log, with job paths replaced by placeholders. */
export function summarizeLog(text, replacements) {
    let clean = text;
    for (const [from, to] of replacements) clean = clean.split(from).join(to);
    const lines = clean.split(/\r?\n/).filter(Boolean);
    const important = lines.filter((l) => /\b(error|fatal|failed|invalid|not compatible|exception|abort)/i.test(l) && !/\bdebug\b.*\bno error\b/i.test(l));
    // Without a recognisable error line, the last lines usually say what happened.
    const picked = important.length ? important.slice(-12) : lines.filter((l) => !/^cli mode\b/.test(l)).slice(-3);
    return { tail: lines.slice(-60).join("\n"), reasons: picked.map((l) => l.replace(/^\[[^\]]*\]\s*/, "").slice(0, 400)) };
}

/** Refuses a placement that leaves the bed or the build height: OrcaSlicer would only say "Nothing to be sliced". */
export function checkFits(positions, placement, bed, height) {
    const { min: lo, max: hi } = placedBounds(positions, placement.modelToBed);
    const eps = 1e-6;
    const size = (k) => (hi[k] - lo[k]).toFixed(1);
    if (lo[0] < bed.min[0] - eps || lo[1] < bed.min[1] - eps || hi[0] > bed.max[0] + eps || hi[1] > bed.max[1] + eps) {
        throw new CanvasError("model_outside_bed",
            `The placed model (${size(0)} x ${size(1)} mm) spans X ${lo[0].toFixed(1)}..${hi[0].toFixed(1)}, Y ${lo[1].toFixed(1)}..${hi[1].toFixed(1)} mm, outside the ${bed.max[0] - bed.min[0]} x ${bed.max[1] - bed.min[1]} mm bed; change placement or choose a larger printer`);
    }
    if (bed.polygon && !fitsPolygon(positions, placement.modelToBed, bed.polygon)) {
        throw new CanvasError("model_outside_bed", "The placed model extends outside the printer's printable_area polygon; change placement or choose a larger printer");
    }
    if (Number.isFinite(height) && height > 0 && hi[2] > height + eps) {
        throw new CanvasError("model_outside_bed", `The model is ${size(2)} mm tall; the printer's build height is ${height} mm`);
    }
}

let queue = Promise.resolve();
/** Runs `fn` after every earlier job, whatever the engine: one toolpath at a time (each can take over a GiB). */
export function serialized(fn) {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
}

/**
 * Slices one model.
 * @param {object} job
 * @param {object} job.engine          detectOrca() result
 * @param {object} job.catalog         buildCatalog() result for that engine
 * @param {object} job.model           { positions, bounds, label, path, sha256 }
 * @param {string} job.machine         printer preset name; job.process / job.filaments default to its defaults
 * @param {object} [job.overrides]     setting: value (snake_case or kebab-case)
 * @param {object} [job.placement]     X/Y rotation or faceNormal, then rotateZDeg and center on the bed
 * @param {string} job.artifactRoot    folder that receives <sliceId>/
 */
export function runSlice(job) {
    // Validation happens before queueing so bad requests fail immediately and never spawn.
    const presets = resolvePresets(job.catalog, job);
    const overrides = normalizeOverrides(job.overrides, job.catalog.keys, "OrcaSlicer", presets.machine);
    validateMaterials(presets, overrides);
    const { placement, bed } = planPlacement(job.model, presets.machine._config, overrides, job.placement);
    const ready = { ...job, presets, overrides, placement, bed };
    const modifier = resolveModifier(ready);
    return checkedLaunch(ready, modifier, () => serialized(() => execute({ ...ready, modifier })));
}

export function validatePlacement(placementOptions) {
    if (!placementOptions || typeof placementOptions !== "object" || Array.isArray(placementOptions)) {
        throw new CanvasError("invalid_input", "placement must be an object");
    }
    for (const key of ["rotateXDeg", "rotateYDeg", "rotateZDeg"]) {
        const deg = placementOptions[key];
        if (deg !== undefined && (!Number.isFinite(deg) || Math.abs(deg) > 360)) throw new CanvasError("invalid_input", `placement.${key} must be a number from -360 to 360`);
    }
    const { faceNormal, rotateXDeg, rotateYDeg } = placementOptions;
    if (faceNormal !== undefined) {
        if (!Array.isArray(faceNormal) || faceNormal.length !== 3 || !faceNormal.every(Number.isFinite) || !faceNormal.some((v) => v !== 0)) {
            throw new CanvasError("invalid_input", "placement.faceNormal must be a nonzero outward normal [x, y, z] in model coordinates");
        }
        if (rotateXDeg !== undefined || rotateYDeg !== undefined) throw new CanvasError("invalid_input", "Use placement.faceNormal instead of rotateXDeg and rotateYDeg");
    }
    if (placementOptions.center !== undefined && !(Array.isArray(placementOptions.center) && placementOptions.center.length === 2 && placementOptions.center.every(Number.isFinite))) {
        throw new CanvasError("invalid_input", "placement.center must be [x, y] in bed millimetres");
    }
}

/** Validates the placement input, places the model on the printer's bed and checks that it fits. */
export function planPlacement({ bounds, positions }, machineConfig, overrides, options = {}) {
    validatePlacement(options);
    const bed = bedFromPrintableArea(overrides.printable_area ?? machineConfig.printable_area);
    const placement = computePlacement(bounds, bed, options, positions);
    // Keep automatic centring distinct from an explicit XY when reusing a pose on another printer.
    if (options.center === undefined) placement.autoCenter = true;
    checkFits(positions, placement, bed, Number(overrides.printable_height ?? machineConfig.printable_height));
    return { placement, bed };
}

export const artifactRecord = (kind, file, buffer) => ({ kind, file, sha256: sha256(buffer), bytes: buffer.length });

async function execute(job) {
    const { engine, presets, overrides, placement, bed, model } = job;
    const spawn = job.spawn ?? nodeSpawn;
    const timeoutMs = job.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const sliceId = job.sliceId ?? newSliceId();
    if (!/^[A-Za-z0-9-]{1,64}$/.test(sliceId)) throw new Error("bad slice id");
    const root = await realpath(await mkdtemp(path.join(job.tempRoot ?? os.tmpdir(), "print-review-slice-")));
    if (/[;,\0]/.test(root)) throw new CanvasError("slice_failed", "The temporary folder path contains ';' or ',', which OrcaSlicer cannot take in a preset list");
    try {
        const dirs = { input: path.join(root, "in"), datadir: path.join(root, "datadir"), out: path.join(root, "out") };
        const tmp = path.join(dirs.out, "tmp");
        const userDir = (type) => path.join(dirs.datadir, "user", "default", type);
        await Promise.all([mkdir(dirs.input), mkdir(tmp, { recursive: true }), mkdir(path.join(dirs.datadir, "system"), { recursive: true }),
            ...["machine", "process", "filament"].map((t) => mkdir(userDir(t), { recursive: true }))]);

        const vendors = new Set([presets.machine.vendor, presets.process.vendor, LIBRARY]);
        for (const f of presets.filaments) if (f.vendor !== "Local") vendors.add(f.vendor);
        await Promise.all([...vendors].map((v) => copyFile(path.join(engine.profilesDir, `${v}.opc`), path.join(dirs.datadir, "system", `${v}.opc`))));
        await stageBases(userDir("filament"), presets.filaments);

        const profiles = {
            machine: { name: "print-review machine", inherits: presets.machine.name },
            process: { name: "print-review process", inherits: presets.process.name },
            filaments: presets.filaments.map((f, i) => f.local && !f.local.base ? { name: f.name, inherits: f.inherits }
                : { name: `print-review filament ${i + 1}`, inherits: f.name }),
        };
        const machineFile = path.join(userDir("machine"), "machine.json");
        const processFile = path.join(userDir("process"), "process.json");
        const filamentFiles = profiles.filaments.map((_, i) => path.join(userDir("filament"), `filament-${i + 1}.json`));
        await writeFile(machineFile, userPreset("machine", profiles.machine.name, profiles.machine.inherits, engine.presetVersion));
        await writeFile(processFile, userPreset("process", profiles.process.name, profiles.process.inherits, engine.presetVersion));
        const prepared = jobMaterials(job);
        const edits = filamentEdits(presets.filaments, prepared);
        if (job.filamentPatch) edits[0] = bindFilamentRows(presets.filaments[0], job.filamentPatch);
        await Promise.all(profiles.filaments.map((f, i) => {
            const preset = presets.filaments[i];
            const data = preset.local && !preset.local.base ? JSON.stringify({ ...preset._snapshot, ...edits[i] })
                : userPreset("filament", f.name, f.inherits, engine.presetVersion, edits[i]);
            return writeFile(filamentFiles[i], data);
        }));

        const input = path.join(dirs.input, "model.3mf");
        const project = job.modifier || overrides.model_filament ? orcaModifierProject(job) : build3mf(model.positions, placement.modelToBed, "model", job.buildPlate);
        await writeFile(input, project);

        const base = { datadir: dirs.datadir, machineFile, processFile, filamentFiles, overrides: prepared, input, out: dirs.out };
        const sandboxed = (argv) => sandboxArgs({ app: engine.path, input: dirs.input, datadir: dirs.datadir, out: dirs.out }, engine.binary, argv);
        const env = { PATH: "/usr/bin:/bin", TMPDIR: `${tmp}/`, HOME: dirs.out, LANG: "en_US.UTF-8" };
        const run = await runProcess(spawn, SANDBOX_EXEC, sandboxed(buildArgv(base)), { cwd: dirs.out, env, timeoutMs });

        const artifactDir = path.join(job.artifactRoot, sliceId);
        await mkdir(artifactDir, { recursive: true });
        const record = {
            schema: SCHEMA,
            sliceId,
            createdAt: new Date().toISOString(),
            engine: { id: "orca", name: engine.name, version: engine.version, path: engine.path, teamId: engine.teamId },
            inputs: [{ path: model.path, sha256: model.sha256, label: model.label, role: "model", sourceKey: model.sourceKey }],
            profiles: {
                machine: { ...profiles.machine, vendor: presets.machine.vendor, sha256: presetHash(presets.machine) },
                process: { ...profiles.process, vendor: presets.process.vendor, sha256: presetHash(presets.process) },
                filaments: profiles.filaments.map((f, i) => {
                    const preset = presets.filaments[i];
                    const sourceSha256 = presetHash(preset);
                    const trial = job.filamentPatch && { patch: job.filamentPatch, sourceSha256 };
                    return { ...f, vendor: preset.vendor, sha256: trial ? sha256(JSON.stringify(trial)) : sourceSha256,
                        ...(preset.local && { local: preset.local }), ...trial };
                }),
                source: { format: "orca-opc", vendor: presets.machine.vendor, version: job.catalog.vendors?.[presets.machine.vendor]?.version ?? null },
            },
            overrides,
            buildPlate: job.buildPlate,
            placement,
            encoding: PART_ENCODING,
            gcode: null,
            durationMs: run.durationMs,
            exitCode: run.code,
            artifacts: [],
        };
        const replacements = [[root, "<job>"], [engine.path, "<app>"]];

        const ok = run.code === 0 && !run.timedOut;
        let gcode = null;
        if (ok) {
            gcode = await readFile(path.join(dirs.out, "plate_1.gcode")).catch(() => null);
        }
        if (!ok || !gcode) {
            let reason;
            if (run.timedOut) reason = `timed out after ${Math.round(timeoutMs / 1000)} s`;
            else if (run.error) reason = `could not start: ${run.error.message}`;
            else if (run.code === 0) reason = "finished without writing plate_1.gcode";
            else reason = EXIT_REASONS[run.code] ?? `exit code ${run.code ?? run.signal}`;
            // Exit codes say little (239 prints nothing), so re-run once with a debug log to find out why.
            let detail = { tail: "", reasons: [] };
            if (!run.timedOut && !run.error) {
                const debugLog = path.join(dirs.out, "debug.log");
                await runProcess(spawn, SANDBOX_EXEC, sandboxed(buildArgv({ ...base, debugLog })), { cwd: dirs.out, env, timeoutMs });
                const text = await readFile(debugLog, "utf8").catch(() => "");
                detail = summarizeLog(`${text}\n${run.stderr}`, replacements);
            }
            record.log = "orca.log";
            await writeFile(path.join(artifactDir, "orca.log"), `Slice failed: ${reason}\n${detail.tail ? `${detail.tail}\n` : ""}`);
            await writeFile(path.join(artifactDir, "job.json"), JSON.stringify(record, null, 2) + "\n");
            let why = detail.reasons.length ? `: ${detail.reasons.join(" | ")}` : "";
            why += rangeHint(why, overrides);
            if (/Plate \d+: .* does not support filament/.test(why) && !overrides.curr_bed_type) {
                why += ". Choose a compatible plate with buildPlate for filament calibration or overrides.curr_bed_type for ordinary slices, for example \"Textured PEI Plate\" or \"High Temp Plate\"";
            }
            throw new CanvasError("slice_failed", `OrcaSlicer failed (${reason})${why}. Details: ${path.join(artifactDir, "orca.log")}`);
        }

        if (job.buildPlate) {
            const config = readConfigBlock(gcode);
            if (!config?.closed || config.truncated || config.malformed || config.conflict || config.entries.get("curr_bed_type") !== job.buildPlate) {
                throw new CanvasError("preset_unverified", `G-code does not confirm the selected build plate: ${job.buildPlate}`);
            }
        }
        const statistics = await readFile(path.join(dirs.out, "plate_1.statistics.json")).catch(() => null);
        await writeFile(path.join(artifactDir, "plate_1.gcode"), gcode);
        if (statistics) await writeFile(path.join(artifactDir, "statistics.json"), statistics);
        record.gcode = { file: "plate_1.gcode", sha256: sha256(gcode), bytes: gcode.length };
        record.artifacts = statistics ? [artifactRecord("orca-statistics", "statistics.json", statistics)] : [];
        await pinMask(record, job.modifier, artifactDir);
        recordModifier(record, job.modifier, project);
        await writeFile(path.join(artifactDir, "job.json"), JSON.stringify(record, null, 2) + "\n");
        return { record, artifactDir, gcode, statistics: statistics ? JSON.parse(statistics.toString("utf8")) : null };
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}
