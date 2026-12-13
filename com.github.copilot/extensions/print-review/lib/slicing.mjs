// SPDX-License-Identifier: AGPL-3.0-or-later
// The slice and list_profiles canvas actions: profile catalog of the installed OrcaSlicer, and one-model slices
// written to files/print-review/slices/<sliceId>/ in the session workspace (contract in docs/development.md).

import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { detectOrca } from "./orca/app.mjs";
import { buildCatalog, queryCatalog } from "./orca/catalog.mjs";
import { runSlice } from "./orca/runner.mjs";
import { readSource } from "./sources.mjs";
import { parseStl } from "./stl.mjs";

const catalogs = new Map();

/** The catalog for a detected engine, built once per app state (path, binary and preset caches) from its signed caches. */
export function catalogFor(engine) {
    const key = engine.stamp ?? `${engine.path}|${engine.version}`;
    let pending = catalogs.get(key);
    if (!pending) {
        pending = buildCatalog(engine.profilesDir);
        catalogs.set(key, pending);
        pending.catch(() => catalogs.delete(key));
    }
    return pending;
}

const engineInfo = (engine) => ({
    name: engine.name,
    version: engine.version,
    label: `${engine.name} ${engine.version}`,
    path: engine.path,
    binary: engine.binary,
    source: engine.source,
    profiles: engine.profiles,
    candidates: engine.candidates,
});

export async function listProfiles(input, { detect = detectOrca } = {}) {
    const engine = await detect({ location: input.orcaslicer });
    const catalog = await catalogFor(engine);
    try {
        const { orcaslicer, ...query } = input;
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
            ? `Sliced by ${engineLabel}, not Bambu Studio: do the final check in Bambu Studio before printing.`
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

/**
 * Slices one STL. `input`: { files: [source], machine, process?, filaments?, overrides?, placement?, checkout? };
 * a source is anything `load` takes.
 */
export async function slice(input, { workspace, checkout, detect = detectOrca, spawn, timeoutMs } = {}) {
    if (!workspace) throw new CanvasError("workspace_unavailable", "Slicing writes into the session workspace, which is not available");
    const [source] = input.files ?? [];
    if (!source || input.files.length !== 1) throw new CanvasError("invalid_input", "files must name exactly one STL to slice");
    const engine = await detect({ location: input.orcaslicer });
    const catalog = await catalogFor(engine);
    const { buffer, label, origin } = await readSource(source, checkout);
    let mesh;
    try {
        mesh = parseStl(buffer);
    } catch (error) {
        throw new CanvasError("stl_invalid", `${label}: ${error.message}`);
    }
    const result = await runSlice({
        engine,
        catalog,
        model: { positions: mesh.positions, bounds: mesh.bounds, label, path: origin.path, sha256: origin.sha256 },
        machine: input.machine,
        process: input.process,
        filaments: input.filaments,
        overrides: input.overrides,
        placement: input.placement,
        artifactRoot: path.join(workspace, "files", "print-review", "slices"),
        spawn,
        timeoutMs,
    });
    return { ...sliceSummary(result, { workspace, machineVendor: catalog.index.machine.get(input.machine)?.vendor }), slicer: engineInfo(engine) };
}
