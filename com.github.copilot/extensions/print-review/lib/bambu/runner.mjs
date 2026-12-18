// SPDX-License-Identifier: MIT
// Runs one Bambu Studio CLI slice inside the same guard rails as OrcaSlicer (see ../orca/runner.mjs) and writes
// the slice artifact: job.json (schema print-review/slice@1), plate_1.gcode and Bambu Studio's own result.json,
// kept unchanged (no statistics.json: Bambu writes none).
//  - The app's signature is checked again just before the launch, so an app replaced after discovery is refused.
//  - Presets are Bambu Studio's own system presets, expanded through inherits/include (the CLI doesn't resolve
//    inherits) and written under their system names, so the G-code names them as Bambu Studio does. Nothing is
//    read from or written to the maintainer's own Bambu Studio profile folder; the datadir is a fresh job folder.
//  - Overrides are Bambu Studio setting keys from the installed profiles (plus the plate and filament-map project
//    keys), passed as --key=value for ordinary jobs or stored in the native modifier project.
//  - Slice only (`--slice 1`), never a project export: that is export_project's own run (./export.mjs).
//  - One model, one plate and one filament for now.

import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { PART_ENCODING, build3mf } from "../orca/project.mjs";
import {
    DEFAULT_TIMEOUT_MS, SCHEMA, artifactRecord, newSliceId, normalizeOverrides, overrideArgs, planPlacement,
    rangeHint, resolvePresets, serialized, summarizeLog,
} from "../orca/runner.mjs";
import { SANDBOX_EXEC, runProcess, sandboxArgs } from "../orca/sandbox.mjs";
import { defaultTools, presetVersion } from "./app.mjs";
import { bambuInputProject, overrideSlots } from "./project.mjs";
import { plateThumbnails } from "./thumbnail.mjs";
import { checkedLaunch, pinMask, recordModifier, resolveModifier } from "../modifiers.mjs";
import { presetJson } from "./profiles.mjs";
import { checkFilamentIndexes } from "../typed-settings.mjs";

const ACTIONS_ALLOWED = new Set(["--slice"]);
const ACTIONS_REFUSED = /^--(export-3mf|export-slicedata|load-slicedata|export-settings|export-stls?|export-png|min-save|skip-useless-pick|pipe|help|info|uptodate|load-defaultfila|load-assemble-list|estimate-mode)/;

/** Refuses any argv that could start the GUI or write a project file. */
export function validateArgv(argv) {
    if (!Array.isArray(argv) || argv.some((a) => typeof a !== "string" || a.includes("\0"))) throw new Error("argv must be an array of strings");
    if (!argv.some((a) => ACTIONS_ALLOWED.has(a))) throw new Error("refusing to launch Bambu Studio without --slice: it would start the GUI");
    const bad = argv.find((a) => ACTIONS_REFUSED.test(a));
    if (bad) throw new Error(`refusing Bambu Studio argument ${bad}`);
    return argv;
}

/** Builds the CLI argv for a prepared job directory. */
export function buildArgv({ datadir, machineFile, processFile, filamentFiles, overrides, input, out, nativeProject = false }) {
    // Reloading presets over a native project remaps its filament and can disable the prime tower.
    return validateArgv([
        "--datadir", datadir,
        ...(nativeProject ? [] : [
            "--load-settings", `${machineFile};${processFile}`,
            "--load-filaments", filamentFiles.join(";"),
            ...overrideArgs(overrides),
        ]),
        "--arrange", "0",
        "--ensure-on-bed",
        "--slice", "1",
        "--outputdir", out,
        // Warnings and errors only, on stdout: the reason when a slice fails.
        "--debug", "2",
        input,
    ]);
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

const provenance = (p) => ({ name: p.name, inherits: p.name, vendor: p.vendor, settingId: p.settingId, chain: p.chain, include: p.include, sha256: p.sha256 });

/** Reads result.json; returns { buffer, data } (data null when it isn't JSON) or null when it is missing. */
async function readResult(file) {
    const buffer = await readFile(file).catch(() => null);
    if (!buffer) return null;
    try {
        return { buffer, data: JSON.parse(buffer.toString("utf8")) };
    } catch {
        return { buffer, data: null };
    }
}

/**
 * Slices one model with Bambu Studio. Same job fields as the OrcaSlicer runner, plus optional `verify(engine)`
 * (default: the codesign identity check) run just before launching.
 */
const singleMaterial = () => new CanvasError("invalid_input",
    "Bambu Studio slicing takes exactly one filament; choose the nozzle with overrides.filament_map");

export function resolveBambuPresets(catalog, input) {
    if (Array.isArray(input.filaments) && input.filaments.length > 1) throw singleMaterial();
    const presets = resolvePresets(catalog, input);
    if (presets.filaments.length !== 1) throw singleMaterial();
    return presets;
}

export function runBambuSlice(job) {
    const presets = resolveBambuPresets(job.catalog, job);
    const overrides = normalizeOverrides(job.overrides, job.catalog.keys, "Bambu Studio", presets.machine);
    checkFilamentIndexes(overrides, presets.filaments.length);
    const { placement, bed } = planPlacement(job.model, presets.machine._config, overrides, job.placement);
    const ready = { ...job, presets, overrides, placement, bed };
    const modifier = resolveModifier(ready);
    if (modifier) {
        try {
            overrideSlots(presets, overrides);
        } catch (error) {
            throw new CanvasError("invalid_input", `Cannot encode a Bambu modifier project: ${error.message}`);
        }
    }
    return checkedLaunch(ready, modifier, () => serialized(() => execute({ ...ready, modifier })));
}

export function modifierProject({ model, placement, presets, overrides, engine, modifier, bed }) {
    return bambuInputProject({
        positions: model.positions, modelToBed: placement.modelToBed, name: "model", presets, overrides,
        appVersion: engine.version, presetVersion: presetVersion(engine.version), modifier,
        thumbnails: plateThumbnails(model.positions, placement.modelToBed, bed),
    });
}

async function execute(job) {
    const { engine, presets, overrides, placement, model, catalog } = job;
    const spawn = job.spawn ?? nodeSpawn;
    const timeoutMs = job.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const sliceId = job.sliceId ?? newSliceId();
    if (!/^[A-Za-z0-9-]{1,64}$/.test(sliceId)) throw new Error("bad slice id");

    const identity = await (job.verify ?? ((e) => defaultTools.verify(e.path)))(engine);
    if (!identity.ok) {
        throw new CanvasError("engine_untrusted", `Bambu Studio at ${engine.path} no longer passes its code signature check, so it was not launched: ${identity.detail || "invalid signature"}`);
    }

    const root = await realpath(await mkdtemp(path.join(job.tempRoot ?? os.tmpdir(), "print-review-slice-")));
    if (/[;,\0]/.test(root)) throw new CanvasError("slice_failed", "The temporary folder path contains ';' or ',', which Bambu Studio cannot take in a preset list");
    try {
        const dirs = { input: path.join(root, "in"), datadir: path.join(root, "datadir"), out: path.join(root, "out") };
        const tmp = path.join(dirs.out, "tmp");
        await Promise.all([mkdir(dirs.input), mkdir(dirs.datadir), mkdir(tmp, { recursive: true })]);

        const machineFile = path.join(dirs.input, "machine.json");
        const processFile = path.join(dirs.input, "process.json");
        const filamentFiles = presets.filaments.map((_, i) => path.join(dirs.input, `filament-${i + 1}.json`));
        if (!job.modifier) {
            await writeFile(machineFile, presetJson(presets.machine._config));
            await writeFile(processFile, presetJson(presets.process._config));
            await Promise.all(presets.filaments.map((f, i) => writeFile(filamentFiles[i], presetJson(f._config))));
        }
        const input = path.join(dirs.input, "model.3mf");
        const project = job.modifier ? modifierProject(job) : build3mf(model.positions, placement.modelToBed, "model");
        await writeFile(input, project);

        const argv = buildArgv({ datadir: dirs.datadir, machineFile, processFile, filamentFiles, overrides, input, out: dirs.out,
            nativeProject: Boolean(job.modifier) });
        const env = { PATH: "/usr/bin:/bin", TMPDIR: `${tmp}/`, HOME: dirs.out, LANG: "en_US.UTF-8" };
        const run = await runProcess(spawn, SANDBOX_EXEC, sandboxArgs({ app: engine.path, input: dirs.input, datadir: dirs.datadir, out: dirs.out }, engine.binary, argv),
            { cwd: dirs.out, env, timeoutMs });

        const artifactDir = path.join(job.artifactRoot, sliceId);
        await mkdir(artifactDir, { recursive: true });
        const vendor = presets.machine.vendor;
        const record = {
            schema: SCHEMA,
            sliceId,
            createdAt: new Date().toISOString(),
            engine: { id: "bambu", name: engine.name, version: engine.version, path: engine.path, teamId: engine.teamId },
            inputs: [{ path: model.path, sha256: model.sha256, label: model.label, role: "model", sourceKey: model.sourceKey }],
            profiles: {
                machine: provenance(presets.machine),
                process: provenance(presets.process),
                filaments: presets.filaments.map(provenance),
                source: { format: "bambu-json", vendor, version: catalog.vendors?.[vendor]?.version ?? null },
            },
            overrides,
            placement,
            encoding: PART_ENCODING,
            gcode: null,
            durationMs: run.durationMs,
            exitCode: run.code,
            artifacts: [],
        };

        const result = await readResult(path.join(dirs.out, "result.json"));
        if (result) {
            await writeFile(path.join(artifactDir, "result.json"), result.buffer);
            record.artifacts.push(artifactRecord("bambu-result", "result.json", result.buffer));
        }
        const returnCode = result?.data?.return_code;
        const gcode = run.code === 0 && !run.timedOut ? await readFile(path.join(dirs.out, "plate_1.gcode")).catch(() => null) : null;
        const ok = gcode && (returnCode === undefined || returnCode === 0);
        if (!ok) {
            let reason;
            if (run.timedOut) reason = `timed out after ${Math.round(timeoutMs / 1000)} s`;
            else if (run.error) reason = `could not start: ${run.error.message}`;
            else if (typeof result?.data?.error_string === "string" && returnCode !== 0) reason = `${result.data.error_string} (return code ${returnCode}, exit code ${run.code ?? run.signal})`;
            else if (run.code === 0) reason = "finished without writing plate_1.gcode";
            else reason = `exit code ${run.code ?? run.signal}`;
            const detail = summarizeLog(`${run.stdout ?? ""}\n${run.stderr ?? ""}`, [[root, "<job>"], [engine.path, "<app>"]]);
            record.log = "bambu.log";
            await writeFile(path.join(artifactDir, "bambu.log"), `Slice failed: ${reason}\n${detail.tail ? `${detail.tail}\n` : ""}`);
            await writeFile(path.join(artifactDir, "job.json"), JSON.stringify(record, null, 2) + "\n");
            const why = (detail.reasons.length ? `: ${detail.reasons.join(" | ")}` : "") + rangeHint(detail.reasons.join(" | "), overrides);
            throw new CanvasError("slice_failed", `Bambu Studio failed (${reason})${why}. Details: ${path.join(artifactDir, "bambu.log")}`);
        }

        await writeFile(path.join(artifactDir, "plate_1.gcode"), gcode);
        record.gcode = { file: "plate_1.gcode", sha256: sha256(gcode), bytes: gcode.length };
        await pinMask(record, job.modifier, artifactDir);
        recordModifier(record, job.modifier, project);
        await writeFile(path.join(artifactDir, "job.json"), JSON.stringify(record, null, 2) + "\n");
        const warnings = [];
        if (!result) warnings.push("Bambu Studio wrote no result.json: time, filament and per-feature estimates are unavailable");
        else if (!result.data) warnings.push("Bambu Studio's result.json is not valid JSON: time, filament and per-feature estimates are unavailable");
        if (typeof result?.data?.sliced_plates?.[0]?.warning_message === "string" && result.data.sliced_plates[0].warning_message) {
            warnings.push(`Bambu Studio: ${result.data.sliced_plates[0].warning_message}`);
        }
        return { record, artifactDir, gcode, result: result?.data ?? null, warnings };
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}
