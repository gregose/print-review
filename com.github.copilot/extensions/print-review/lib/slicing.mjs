// SPDX-License-Identifier: MIT
// The slice and list_presets canvas actions: preset catalog of the installed OrcaSlicer (default) or Bambu
// Studio (`engine: "bambu"`), and one-model slices written to files/print-review/slices/<sliceId>/ in the session
// workspace (contract in docs/development.md).

import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { detectBambu } from "./bambu/app.mjs";
import { buildBambuCatalog } from "./bambu/profiles.mjs";
import { exportBambuProject } from "./bambu/export.mjs";
import { runBambuSlice } from "./bambu/runner.mjs";
import { detectOrca } from "./orca/app.mjs";
import { buildCatalog, queryCatalog } from "./orca/catalog.mjs";
import { saveLocalFilament, withLocalFilaments } from "./orca/filaments.mjs";
import { checkFilamentPatch, filamentPatch, validateInactiveRows } from "./orca/filament-settings.mjs";
import { newSliceId, normalizeOverrides, resolvePresets, runSlice } from "./orca/runner.mjs";
import { validateMaterials } from "./slicer/materials.mjs";
import { installedProfile, presetHash, resolutionChanges, shareJobProfile, storeProfile } from "./slice-profiles.mjs";
import { compareSlices, inspectSettings, metricsOf, readArtifacts, resolveSliceDir } from "./evidence.mjs";
import { headerAmount, headerTotals, parseGcode } from "./gcode.mjs";
import { readConfigBlock } from "./settings.mjs";
import { readJsonBytes, readSliceFolder } from "./toolpath.mjs";
import { trialTarget, trialWorkspace } from "./trials.mjs";
import { placementSource, readSource } from "./sources.mjs";
import { parseStl } from "./stl.mjs";
import { listSettings, profileKeys, tuningCatalog } from "./slicer/tuning.mjs";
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

async function requestCatalog(engine, input) {
    const factory = await catalogFor(engine);
    if (engine.id === "bambu" || (input.type !== "filament" &&
        !(Array.isArray(input.filaments) && input.filaments.some((name) => !factory.index.filament.has(name))))) return factory;
    return withLocalFilaments(factory, engine.home);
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
    const engine = { id: selected.id, ...await (detect ?? selected.detect)({ location: input[selected.location] }) };
    const catalog = await requestCatalog(engine, input);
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
const sum = (rows, key) => rows.length && rows.every((f) => Number.isFinite(f[key])) ? rows.reduce((n, f) => n + f[key], 0) : null;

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
        ...(record.buildPlate && { buildPlate: record.buildPlate }),
        layers: header.layers ?? s.layer_count ?? null,
        maxZ: header.maxZ ?? null,
        timeS: round(s.time, 1),
        filament: { lengthMm: round(sum(s.filaments ?? [], "length")), weightG: round(s.weight), perFilament: filaments },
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
 * Studio reports grams in result.json and lengths in the G-code header.
 */
export function bambuSummary({ record, artifactDir, gcode, result, warnings }, { workspace }) {
    const header = headerTotals(gcode.subarray(0, 64 * 1024).toString("utf8"));
    const plate = result?.sliced_plates?.[0] ?? null;
    const perFilament = (plate?.filaments ?? []).map((f) => ({ id: f.id, filamentId: f.filament_id ?? null,
        lengthMm: headerAmount(header, header.filamentMmByTool, f.id, record.profiles?.filaments?.length ?? 1),
        weightG: round(f.total_used_g, 3), volumeMm3: null }));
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
        filament: { lengthMm: header.filamentMm ?? null, weightG: round(sum(plate?.filaments ?? [], "total_used_g"), 3), perFilament },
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

export const setupFields = ["engine", "machine", "process", "filaments", "overrides"];
const orcaPlates = new Set(["Cool Plate", "Engineering Plate", "High Temp Plate", "Textured PEI Plate", "Textured Cool Plate", "Supertack Plate"]);

export async function resolveProfile(input, { detect, profile, refresh = false } = {}) {
    if (profile) {
        if (setupFields.some((key) => input[key] !== undefined)) throw new CanvasError("invalid_input", "Give profileId or inline settings, not both");
        input = { ...input, ...Object.fromEntries(setupFields.map((key) => [key, profile[key]])) };
        if (profile.filamentIds) input.filaments = profile.filaments.map((name, i) => profile.filamentIds[i] ?? name);
    }
    const selected = selectEngine(input);
    const engine = { id: selected.id, ...await (detect ?? selected.detect)({ location: input[selected.location] }) };
    const catalog = await requestCatalog(engine, input);
    if (profile?.filamentIds?.some((id) => id && !catalog.index.filament.has(id))) {
        throw new CanvasError("profile_changed", "Local filament missing or no longer readable. Check list_presets.");
    }
    const presets = resolvePresets(catalog, input);
    const keys = await profileKeys(engine, catalog, presets);
    const overrides = normalizeOverrides(input.overrides, keys, engine.name, presets.machine);
    validateMaterials(presets, overrides);
    const resolved = installedProfile(engine, catalog, presets, overrides);
    if (profile && !refresh) {
        const changes = resolutionChanges(profile.resolution, resolved.resolution);
        if (profile.vendors.some((vendor, i) => vendor !== resolved.vendors[i])) changes.push("preset vendor");
        if (changes.length) throw new CanvasError("profile_changed", `Changed ${changes.join(", ")}. Use save_slice_profile with refresh: true to accept.`);
    }
    return { selected, engine, catalog, input, resolved };
}

export async function slice(input, { workspace, checkout, detect, spawn, timeoutMs, verify, placements, resolveSource, resolveRegion, profile, expectedSource,
    checkLocal: probe = checkLocal } = {}) {
    if (!workspace) throw new CanvasError("workspace_unavailable", "Slicing writes into the session workspace, which is not available");
    if (input.profileId !== undefined && profile?.profileId !== input.profileId) throw new CanvasError("not_found", "Unknown Slice profile");
    const [source] = input.files ?? [];
    if (!source || input.files.length !== 1) throw new CanvasError("invalid_input", "files must name exactly one STL to slice");
    if (input.expectedSha256 !== undefined && input.filamentPatch === undefined) {
        throw new CanvasError("invalid_input", "expectedSha256 requires a filamentPatch");
    }
    if (input.filamentPatch !== undefined || input.buildPlate !== undefined) {
        if (!input.trial || input.filaments?.length !== 1 || profile ||
            input.overrides !== undefined || input.modifiers !== undefined || (input.engine ?? "orca") !== "orca") {
            throw new CanvasError("invalid_input", "Use buildPlate or filamentPatch in an OrcaSlicer trial with one filament and no overrides or modifiers");
        }
        if (input.buildPlate !== undefined && !orcaPlates.has(input.buildPlate)) {
            throw new CanvasError("invalid_input", "Choose an OrcaSlicer build plate, for example Textured PEI Plate");
        }
    }
    const setup = await resolveProfile(input, { detect, profile });
    const { selected, engine, catalog, resolved } = setup;
    input = setup.input;
    let patch, filament;
    if (input.filamentPatch !== undefined) {
        filament = catalog.index.filament.get(input.filaments[0]);
        if (filament.local && (input.filaments[0] !== filament.local.presetId || !input.expectedSha256)) {
            throw new CanvasError("invalid_input", "Use the local presetId and expectedSha256 from list_presets");
        }
        if (input.expectedSha256 !== filament.sha256) throw new CanvasError("preset_conflict", "The filament changed. Read list_presets again.");
        patch = filamentPatch(input.filamentPatch, filament, catalog);
    }
    const { buffer, label, origin } = await readSource(source, checkout);
    const sourceKey = placementSource(origin, checkout);
    if (expectedSource && sourceKey !== expectedSource) throw new CanvasError("model_changed", "The STL no longer matches the selected Version or Placement");
    let mesh;
    try {
        mesh = parseStl(buffer);
    } catch (error) {
        throw new CanvasError("stl_invalid", `${label}: ${error.message}`);
    }
    let modifiers = input.modifiers;
    const regionId = Array.isArray(modifiers) ? modifiers[0]?.regionId : undefined;
    if (regionId !== undefined) {
        if (!resolveRegion || modifiers.length !== 1) throw new CanvasError("invalid_input", "A regionId requires the loaded review and a single modifier");
        modifiers = [await resolveRegion(modifiers[0], origin.sha256)];
    } else if (modifiers?.[0]?.source !== undefined && modifiers[0].target?.shape !== "mesh") {
        if (!resolveSource || !Array.isArray(modifiers) || modifiers.length !== 1) throw new CanvasError("invalid_input", "A single source target requires the loaded review");
        modifiers = [await resolveSource(modifiers[0], origin.sha256)];
    }
    if (Array.isArray(modifiers) && modifiers.length === 1) modifiers = [await readModifierMask(modifiers[0], checkout)];
    const verifiedCatalog = await tuningCatalog(engine, catalog, input, { run: selected.run, spawn, timeoutMs, verify });
    const output = input.trial ? await trialWorkspace(workspace) : workspace;
    if (profile && !input.trial) await storeProfile(workspace, resolved);
    const job = {
        engine,
        catalog: verifiedCatalog,
        model: { positions: mesh.positions, bounds: mesh.bounds, label, path: origin.path, sha256: origin.sha256, sourceKey },
        machine: input.machine,
        process: input.process,
        filaments: input.filaments,
        filamentPatch: patch,
        buildPlate: input.buildPlate,
        overrides: input.overrides,
        modifiers,
        checkLocal: (presets, modifier) => probe(engine, catalog, presets, modifier, { run: selected.run, spawn, timeoutMs, verify }),
        placement: input.placement === undefined ? placements?.get(sourceKey) : input.placement,
        artifactRoot: path.join(output, "files", "print-review", "slices"),
        spawn,
        timeoutMs,
        verify,
    };
    const result = await selected.run(job);
    const summary = selected.id === "bambu" ? bambuSummary(result, { workspace })
        : sliceSummary(result, { workspace, machineVendor: catalog.index.machine.get(input.machine)?.vendor });
    if (resolved.filaments.length > 1) {
        const metrics = metricsOf({ job: result.record, tp: await parseGcode(result.gcode), config: readConfigBlock(result.gcode),
            raw: { statistics: result.statistics, bambuResult: result.result } }, { includeLayers: false });
        summary.materials = metrics.materials;
        summary.tools = metrics.tools;
        summary.filamentChanges = metrics.totals.filamentChanges;
    }
    let toolpathKey = `slice:${summary.sliceId}`;
    if (input.trial) {
        const header = await readJsonBytes(path.join(result.artifactDir, "job.json"), "job.json");
        toolpathKey = `trial:${summary.sliceId}:${header.sha256}`;
        summary.trial = true;
        if (patch) {
            const target = await trialTarget(workspace, toolpathKey);
            const inspection = await inspectFilament(patch, { workspace, checkout, target });
            summary.filamentPatch = checkFilamentPatch(catalog, filament, patch, inspection);
            await validateInactiveRows(job, selected.run, summary.filamentPatch);
        }
    } else shareJobProfile(workspace, resolved);
    return { ...summary, toolpathKey, ...(!patch && !input.buildPlate && { profileId: resolved.profileId }), ...(regionId && { regionId }), slicer: engineInfo(engine), ...(result.record.modifiers && {
        modifiers: result.record.modifiers, modifierDigest: result.record.modifierDigest,
        exportEligible: editableModifier(result.record) && Boolean(result.result),
    }) };
}

async function inspectFilament(settings, tools) {
    const keys = [...Object.keys(settings), "filament_extruder_variant"];
    const inspection = await inspectSettings({ trial: true, keys }, { ...tools, requireComplete: true });
    if (Object.keys(inspection.requested.overrides).length) throw new CanvasError("preset_unverified", "Unexpected verification overrides");
    return inspection;
}

/** Validate in isolation before publication, then replay from disk without a patch or overrides. */
export async function saveFilamentPreset(input, { request, ...tools }) {
    const { machine, process, orcaslicer, settings, buildPlate } = input;
    const detect = tools.detect ?? ENGINES.orca.detect;
    const engine = await detect({ location: orcaslicer });
    const factory = await catalogFor(engine);
    const job = (preset) => ({ files: request.files, placement: request.placement, machine, process, orcaslicer, buildPlate,
        filaments: [preset.local?.presetId ?? preset.name], trial: true });
    const run = async (preset) => {
        const result = await slice(job(preset), tools);
        if (result.profiles.filaments[0].sha256 !== presetHash(preset)) {
            throw new CanvasError("preset_conflict", "The filament changed during verification");
        }
        const target = await trialTarget(tools.workspace, result.toolpathKey);
        const inspection = await inspectFilament(settings, { ...tools, target });
        return { target, inspection, profiles: result.profiles };
    };
    const trial = async (preset, edits) => {
        const result = await slice({ ...job(preset), filamentPatch: edits, expectedSha256: preset.sha256 }, tools);
        if (result.profiles.filaments[0].sourceSha256 !== presetHash(preset)) {
            throw new CanvasError("preset_conflict", "The filament changed during the trial");
        }
        return result;
    };
    return saveLocalFilament(engine, factory, input, { baseline: run, trial, replay: async (preset, { before, preview, source, edits }) => {
        const candidate = await run(preset);
        const evidence = checkFilamentPatch(factory, source, edits, candidate.inspection, preset);
        if (evidence.selected !== before.inspection.keys.filament_extruder_variant.value ||
            !isDeepStrictEqual(evidence, preview.filamentPatch)) {
            throw new CanvasError("preset_unverified", "The selected variant or filament values changed between trial and replay");
        }
        const changes = [];
        for (const { key, effective, unavailable } of evidence.fields) {
            const prior = before.inspection.keys[key];
            if (!unavailable) changes.push({ key, before: prior.value ?? null, effective });
            else if (prior.source === "preset") throw new CanvasError("preset_unverified", `Lost ${key} from the G-code config block`);
        }
        const targets = { baseline: before.target, candidate: candidate.target };
        const compared = await compareSlices({ trial: true, baseline: before.target.key, candidate: candidate.target.key }, { ...tools, targets });
        const required = ["model", "placement", "engine", "machine preset", "process preset", "profile source"];
        if (buildPlate) required.push("build plate");
        if (compared.settings.status !== "compared" || !required.every((name) => compared.comparability.checks.some((c) => c.name === name && c.status === "same")) ||
            ["machine", "process"].some((key) => before.profiles[key].sha256 !== candidate.profiles[key].sha256)) {
            throw new CanvasError("preset_unverified", "The model, placement, slicer or printer setup changed during verification");
        }
        return { verified: true, changes, ...evidence, ...(buildPlate && { buildPlate }), commands: compared.settings.commands, m900K: compared.settings.m900K, baseline: before.target.key,
            trial: preview.toolpathKey, candidate: candidate.target.key,
            inspection: candidate.inspection.report, comparison: compared.report, kind: compared.comparability.kind };
    } });
}

/** A file name for the project from the model's label: its base name, without .stl, in safe characters. */
export function projectName(label) {
    const base = path.posix.basename(String(label ?? "").replaceAll("\\", "/")).replace(/\.stl$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "");
    return base.slice(0, 64) || "model";
}

/**
 * Exports a reviewed Bambu Studio toolpath as an editable Bambu Studio project and verifies it by slicing it again on
 * its own. `input`: { sliceId | sliceDir, file?, bambustudio?, checkout? }; the model defaults to the toolpath's own
 * input path. Writes files/print-review/projects/<exportId>/ in the session workspace.
 */
export async function exportProject(input, { workspace, checkout, detect, spawn, timeoutMs, verify, build, onUnverified } = {}) {
    if (!workspace) throw new CanvasError("workspace_unavailable", "Project export writes into the session workspace, which is not available");
    const { dir } = await resolveSliceDir(input.sliceDir !== undefined ? { sliceDir: input.sliceDir } : { sliceId: input.sliceId }, { workspace, checkout });
    const art = await readSliceFolder(dir);
    if (/\.3mf$/i.test(art.file)) throw new CanvasError("slice_invalid", "Project export starts from a toolpath with plain G-code (plate_1.gcode)");
    if (typeof art.job.gcode?.sha256 !== "string") throw new CanvasError("slice_invalid", "job.json has no G-code sha256, so the reviewed G-code can't be bound to the export");
    art.raw = await readArtifacts(dir, art.job);
    if (art.job.engine?.id !== "bambu") throw new CanvasError("invalid_input", "Only a Bambu Studio toolpath (engine bambu) can be exported as a Bambu Studio project");
    if (!art.raw.bambuResult) throw new CanvasError("slice_invalid", "The toolpath has no Bambu Studio result.json bound in job.json, so its estimates can't be checked");
    const model = art.job.inputs?.find((i) => i.role === "model");
    const source = input.file ?? model?.path;
    if (!source) throw new CanvasError("invalid_input", "The toolpath records no model path; pass file");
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
