// SPDX-License-Identifier: MIT
// The slice and list_profiles canvas actions: profile catalog of the installed OrcaSlicer (default) or Bambu
// Studio (`engine: "bambu"`), and one-model slices written to files/print-review/slices/<sliceId>/ in the session
// workspace (contract in docs/development.md).

import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { detectBambu } from "./bambu/app.mjs";
import { buildBambuCatalog } from "./bambu/profiles.mjs";
import { exportBambuProject } from "./bambu/export.mjs";
import { runBambuSlice } from "./bambu/runner.mjs";
import { detectOrca } from "./orca/app.mjs";
import { buildCatalog, queryCatalog } from "./orca/catalog.mjs";
import { newSliceId, runSlice } from "./orca/runner.mjs";
import { readArtifacts, resolveSliceDir } from "./evidence.mjs";
import { readSliceFolder } from "./toolpath.mjs";
import { placementSource, readSource } from "./sources.mjs";
import { parseStl } from "./stl.mjs";
import { listSettings, tuningCatalog } from "./slicer/tuning.mjs";
import { checkLocal } from "./slicer/local-probe.mjs";
import { editableModifier, readModifierMask } from "./modifiers.mjs";

// Each engine: its detector, catalog builder, runner and the action input that names a non-standard app location.
export const ENGINES = {
    orca: { detect: detectOrca, build: buildCatalog, run: runSlice, location: "orcaslicer" },
    bambu: { detect: detectBambu, build: buildBambuCatalog, run: runBambuSlice, location: "bambustudio" },
};

/** The engine an action input selects ("orca" when omitted), refusing an app location meant for the other one. */
export function selectEngine(input) {
    const id = input.engine ?? "orca";
    const engine = ENGINES[id];
    if (!engine) throw new CanvasError("invalid_input", `engine must be one of ${Object.keys(ENGINES).join(", ")}`);
    for (const [other, { location }] of Object.entries(ENGINES)) {
        if (other !== id && input[location] !== undefined) throw new CanvasError("invalid_input", `${location} applies to engine ${other}, not ${id}`);
    }
    return { id, ...engine };
}

const catalogs = new Map();

/** The catalog for a detected engine, built once per app state (path, binary and profiles) from its signed profiles. */
export function catalogFor(engine) {
    const key = engine.stamp ?? `${engine.path}|${engine.version}`;
    let pending = catalogs.get(key);
    if (!pending) {
        pending = (engine.id === "bambu" ? buildBambuCatalog : buildCatalog)(engine.profilesDir);
        catalogs.set(key, pending);
        pending.catch(() => catalogs.delete(key));
    }
    return pending;
}

const engineInfo = (engine) => ({
    id: engine.id,
    name: engine.name,
    version: engine.version,
    label: `${engine.name} ${engine.version}`,
    path: engine.path,
    binary: engine.binary,
    source: engine.source,
    profiles: engine.profiles,
    candidates: engine.candidates,
});

export async function listProfiles(input, { detect, spawn, timeoutMs, verify } = {}) {
    if (input.scope !== undefined && input.type !== "setting") throw new CanvasError("invalid_input", "scope applies to type setting");
    const selected = selectEngine(input);
    const engine = await (detect ?? selected.detect)({ location: input[selected.location] });
    const catalog = await catalogFor(engine);
    if (input.type === "setting") {
        const result = await listSettings(engine, catalog, input, { run: selected.run, spawn, timeoutMs, verify });
        return { engine: engineInfo(engine), type: input.type, ...result };
    }
    try {
        const { orcaslicer, bambustudio, engine: _engine, ...query } = input;
        const result = queryCatalog(catalog, query);
        return { engine: engineInfo(engine), type: input.type, ...result };
    } catch (error) {
        throw new CanvasError("invalid_input", error.message);
    }
}

/** Reads `; key: value` lines of the G-code header block (both Bambu and other dialects write one). */
export function gcodeHeader(gcode) {
    const head = gcode.subarray(0, Math.min(gcode.length, 64 * 1024)).toString("utf8");
    const out = {};
    const layers = /^; total layer number: (\d+)/m.exec(head);
    if (layers) out.layers = Number(layers[1]);
    const maxZ = /^; max_z_height: ([\d.]+)/m.exec(head);
    if (maxZ) out.maxZ = Number(maxZ[1]);
    return out;
}

const round = (v, d = 2) => (typeof v === "number" ? Number(v.toFixed(d)) : null);

export function sliceSummary({ record, artifactDir, gcode, statistics }, { workspace, machineVendor }) {
    const header = gcodeHeader(gcode);
    const s = statistics?.summary ?? {};
    const filaments = (s.filaments ?? []).map((f) => ({ id: f.id, lengthMm: round(f.length), weightG: round(f.weight), volumeMm3: round(f.volume) }));
    const features = Object.fromEntries(Object.entries(s.features ?? {}).map(([name, f]) => [name, { timeS: round(f.time, 1), weightG: round(f.weight, 3) }]));
    const engineLabel = `${record.engine.name} ${record.engine.version}`;
    return {
        sliceId: record.sliceId,
        engine: engineLabel,
        note: machineVendor === "BBL"
            ? `Sliced by ${engineLabel} with a Bambu Lab printer preset.`
            : `Sliced by ${engineLabel}.`,
        profiles: record.profiles,
        overrides: record.overrides,
        layers: header.layers ?? s.layer_count ?? null,
        maxZ: header.maxZ ?? null,
        timeS: round(s.time, 1),
        filament: { lengthMm: round(filaments.reduce((n, f) => n + (f.lengthMm ?? 0), 0)), weightG: round(s.weight), perFilament: filaments },
        features,
        durationMs: record.durationMs,
        placement: record.placement,
        artifact: {
            folder: path.relative(workspace, artifactDir).split(path.sep).join("/"),
            path: artifactDir,
            files: ["job.json", "plate_1.gcode", ...(statistics ? ["statistics.json"] : [])],
            gcodeBytes: record.gcode.bytes,
        },
    };
}

const BAMBU_NOTE = (label) => `Sliced by ${label} from the command line (no GUI).`;

/**
 * The action result for a Bambu Studio slice, from its result.json: time is Bambu's estimate, filament is in grams
 * only (result.json has no lengths) and features carry times only. Anything result.json lacks is null.
 */
export function bambuSummary({ record, artifactDir, gcode, result, warnings }, { workspace }) {
    const header = gcodeHeader(gcode);
    const plate = result?.sliced_plates?.[0] ?? null;
    const perFilament = (plate?.filaments ?? []).map((f) => ({ id: f.id, filamentId: f.filament_id ?? null, lengthMm: null, weightG: round(f.total_used_g, 3), volumeMm3: null }));
    const features = Object.fromEntries(Object.entries(plate?.feature_type_times ?? {}).map(([name, t]) => [name, { timeS: round(t, 1), weightG: null }]));
    const label = `${record.engine.name} ${record.engine.version}`;
    return {
        sliceId: record.sliceId,
        engine: label,
        note: BAMBU_NOTE(label),
        estimated: true,
        profiles: record.profiles,
        overrides: record.overrides,
        layers: header.layers ?? null,
        maxZ: header.maxZ ?? null,
        timeS: round(plate?.total_predication, 1),
        filament: { lengthMm: null, weightG: plate ? round(perFilament.reduce((n, f) => n + (f.weightG ?? 0), 0), 3) : null, perFilament },
        features,
        durationMs: record.durationMs,
        placement: record.placement,
        warnings,
        artifact: {
            folder: path.relative(workspace, artifactDir).split(path.sep).join("/"),
            path: artifactDir,
            files: ["job.json", "plate_1.gcode", ...record.artifacts.map((a) => a.file)],
            gcodeBytes: record.gcode.bytes,
        },
        raw: record.artifacts,
    };
}

/**
 * Slices one STL. `input`: { files: [source], engine?, machine, process?, filaments?, overrides?, placement?,
 * orcaslicer? | bambustudio? }; a source is anything `load` takes.
 */
export async function slice(input, { workspace, checkout, detect, spawn, timeoutMs, verify, placements, resolveSource } = {}) {
    if (!workspace) throw new CanvasError("workspace_unavailable", "Slicing writes into the session workspace, which is not available");
    const [source] = input.files ?? [];
    if (!source || input.files.length !== 1) throw new CanvasError("invalid_input", "files must name exactly one STL to slice");
    const selected = selectEngine(input);
    const engine = await (detect ?? selected.detect)({ location: input[selected.location] });
    const catalog = await catalogFor(engine);
    const { buffer, label, origin } = await readSource(source, checkout);
    const sourceKey = placementSource(origin, checkout);
    let mesh;
    try {
        mesh = parseStl(buffer);
    } catch (error) {
        throw new CanvasError("stl_invalid", `${label}: ${error.message}`);
    }
    let modifiers = input.modifiers;
    if (modifiers?.[0]?.source !== undefined && modifiers[0].target?.shape !== "mesh") {
        if (!resolveSource || !Array.isArray(modifiers) || modifiers.length !== 1) throw new CanvasError("invalid_input", "A single source target requires the loaded review");
        modifiers = [await resolveSource(modifiers[0], origin.sha256)];
    }
    if (Array.isArray(modifiers) && modifiers.length === 1) modifiers = [await readModifierMask(modifiers[0], checkout)];
    const result = await selected.run({
        engine,
        catalog: await tuningCatalog(engine, catalog, input, { run: selected.run, spawn, timeoutMs, verify }),
        model: { positions: mesh.positions, bounds: mesh.bounds, label, path: origin.path, sha256: origin.sha256, sourceKey },
        machine: input.machine,
        process: input.process,
        filaments: input.filaments,
        overrides: input.overrides,
        modifiers,
        checkLocal: (presets, modifier) => checkLocal(engine, catalog, presets, modifier, { run: selected.run, spawn, timeoutMs, verify }),
        placement: input.placement === undefined ? placements?.get(sourceKey) : input.placement,
        artifactRoot: path.join(workspace, "files", "print-review", "slices"),
        spawn,
        timeoutMs,
        verify,
    });
    const summary = selected.id === "bambu" ? bambuSummary(result, { workspace })
        : sliceSummary(result, { workspace, machineVendor: catalog.index.machine.get(input.machine)?.vendor });
    return { ...summary, slicer: engineInfo(engine), ...(result.record.modifiers && {
        modifiers: result.record.modifiers, modifierDigest: result.record.modifierDigest,
        exportEligible: editableModifier(result.record) && Boolean(result.result),
    }) };
}

/** A file name for the project from the model's label: its base name, without .stl, in safe characters. */
export function projectName(label) {
    const base = path.posix.basename(String(label ?? "").replaceAll("\\", "/")).replace(/\.stl$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "");
    return base.slice(0, 64) || "model";
}

/**
 * Exports a reviewed Bambu Studio slice as an editable Bambu Studio project and verifies it by slicing it again on
 * its own. `input`: { sliceId | sliceDir, file?, bambustudio?, checkout? }; the model defaults to the slice's own
 * input path. Writes files/print-review/projects/<exportId>/ in the session workspace.
 */
export async function exportProject(input, { workspace, checkout, detect, spawn, timeoutMs, verify, build, onUnverified } = {}) {
    if (!workspace) throw new CanvasError("workspace_unavailable", "Project export writes into the session workspace, which is not available");
    const { dir } = await resolveSliceDir(input.sliceDir !== undefined ? { sliceDir: input.sliceDir } : { sliceId: input.sliceId }, { workspace, checkout });
    const art = await readSliceFolder(dir);
    if (/\.3mf$/i.test(art.file)) throw new CanvasError("slice_invalid", "Project export starts from a slice with plain G-code (plate_1.gcode)");
    if (typeof art.job.gcode?.sha256 !== "string") throw new CanvasError("slice_invalid", "job.json has no G-code sha256, so the reviewed G-code can't be bound to the export");
    art.raw = await readArtifacts(dir, art.job);
    if (art.job.engine?.id !== "bambu") throw new CanvasError("invalid_input", "Only a Bambu Studio slice (engine bambu) can be exported as a Bambu Studio project");
    if (!art.raw.bambuResult) throw new CanvasError("slice_invalid", "The slice has no Bambu Studio result.json bound in job.json, so its estimates can't be checked");
    const model = art.job.inputs?.find((i) => i.role === "model");
    const source = input.file ?? model?.path;
    if (!source) throw new CanvasError("invalid_input", "The slice records no model path; pass file");
    const engine = await (detect ?? ENGINES.bambu.detect)({ location: input.bambustudio });
    const catalog = await catalogFor(engine);
    const { buffer, label, origin } = await readSource(source, checkout);
    let mesh;
    try {
        mesh = parseStl(buffer);
    } catch (error) {
        throw new CanvasError("stl_invalid", `${label}: ${error.message}`);
    }
    const exportId = newSliceId();
    const outDir = path.join(workspace, "files", "print-review", "projects", exportId);
    const { report } = await exportBambuProject({
        engine, catalog,
        slice: { job: art.job, jobSha256: art.jobSha256, gcode: art.buffer, result: art.raw.bambuResult, modifier: art.modifier },
        model: { positions: mesh.positions, bounds: mesh.bounds, sha256: origin.sha256, triangles: mesh.positions.length / 9 },
        name: projectName(model?.label ?? label), outDir, spawn, timeoutMs, verify, build,
        onUnverified: onUnverified && ((report) => onUnverified({ report, dir, outDir, sliceId: input.sliceId, transform: art.transform })),
    });
    const rel = (f) => path.relative(workspace, path.join(outDir, f)).split(path.sep).join("/");
    return {
        exportId,
        sliceId: art.job.sliceId,
        verified: report.verified,
        ...(report.modifier && { modifier: report.modifier }),
        project: rel(report.project.file),
        report: rel("export.json"),
        roundTripGcode: rel("roundtrip.gcode"),
        checks: [...report.checks, ...report.roundTrip.checks],
        explained: report.roundTrip.explained.map(({ key, why }) => ({ key, why })),
        objectLabels: report.roundTrip.objectLabels,
        engine: report.engine,
        note: "Bambu Studio saved the project with plate G-code and re-sliced it independently. The thumbnails are top-down silhouettes from print-review.",
    };
}
