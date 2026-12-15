// SPDX-License-Identifier: MIT
// Probe one local option at a time. Neither a global config entry nor a retained XML key proves scope.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { exportBambuProject } from "../bambu/export.mjs";
import { parseGcode } from "../gcode.mjs";
import { observeModifier } from "../modifier-paths.mjs";
import { maskMesh, supportScopes } from "../modifiers.mjs";
import { placedBounds } from "../orca/project.mjs";
import { plateTemperatureKey } from "../settings.mjs";

const cache = new WeakMap();
const box = (centerMm, sizeMm) => ({ shape: "box", centerMm, sizeMm });
const mesh = (...boxes) => {
    const positions = new Float32Array(boxes.flatMap(maskMesh));
    const bounds = placedBounds(positions, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    return { label: "probe", positions, bounds, triangles: positions.length / 9,
        sha256: createHash("sha256").update(Buffer.from(positions.buffer)).digest("hex") };
};
const block = mesh(box([0, 0, 6], [40, 24, 12]));
const tee = mesh(box([0, 0, 4.5], [8, 24, 9]), box([0, 0, 10.5], [40, 24, 3]));

function discriminates(key, a, b) {
    if (!a.schedule || !b.schedule || !a.coverage.checked || !b.coverage.checked) return false;
    if (key === "support_blocker" || key === "support_enforcer") {
        const [off, on] = key === "support_blocker" ? [b, a] : [a, b];
        return off.contact.roof && on.contact.crossing && !off.contact.crossing &&
            !off.inside.interfaceMm && on.inside.interfaceMm > 0 && a.opposite.roof && b.opposite.roof &&
            a.opposite.interfaceMm === b.opposite.interfaceMm && a.opposite.crossing === b.opposite.crossing;
    }
    if (b.status !== "observed") return false;
    if (key === "wall_loops") return a.wallPasses === 2 && b.wallPasses === 5 && a.outsideWallPasses === 2 && b.outsideWallPasses === 2;
    if (key === "sparse_infill_density") return b.inside.sparseMm > a.inside.sparseMm && a.outside.sparseMm > 0 &&
        Math.abs(b.outside.sparseMm - a.outside.sparseMm) < b.inside.sparseMm - a.inside.sparseMm;
    return b.schedule.objectLayers !== a.schedule.objectLayers && ["before", "after"].every((side) =>
        a.schedule[side] && a.schedule[side].heightMm === b.schedule[side]?.heightMm);
}

async function probe(engine, catalog, presets, scope, key, { run, spawn, verify, timeoutMs }) {
    const { machine, process, filaments } = presets;
    const mask = supportScopes(engine).find((s) => s.kind === key);
    const target = mask ? box([12.5, 0, 5], [17, 26, 10]) : scope === "volume"
        ? box([10, 0, 6], [20, 24, 12]) : { shape: "height", fromMm: 4, toMm: 8 };
    const values = { wall_loops: 5, sparse_infill_density: "60%", layer_height: Number(process._config.layer_height) / 2 };
    const modifier = { id: "probe", kind: mask ? key : "settings", target, ...(!mask && { overrides: { [key]: values[key] } }) };
    const plate = ["High Temp Plate", "Textured PEI Plate", "Cool Plate", "Engineering Plate", "Supertack Plate"].find((name) =>
        filaments.every((f) => Number(String(f._config[plateTemperatureKey(name)]).split(",")[0]) > 0));
    const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "print-review-region-"));
    const model = mask ? tee : block;
    const job = { engine, catalog, model, artifactRoot, spawn, verify, timeoutMs,
        machine: machine.name, process: process.name, filaments: filaments.map((f) => f.name),
        overrides: { ...(plate && { curr_bed_type: plate }), ...(engine.id === "bambu" && { enable_prime_tower: false }),
            wall_loops: 2, sparse_infill_density: "15%",
            ...(mask && { enable_support: true, support_type: mask.support_type, support_interface_top_layers: 2, support_interface_bottom_layers: 2 }) } };
    try {
        const control = await run(job);
        const changed = await run({ ...job, modifiers: [modifier] });
        const measure = async ({ record, gcode }) => {
            const tp = await parseGcode(gcode);
            const local = observeModifier(tp, record.placement, changed.record.modifiers[0]);
            // Interface strokes extend beyond the mask. Use the opposite roof, not the whole exterior.
            if (mask) {
                const other = observeModifier(tp, record.placement, { kind: key, target: box([-12.5, 0, 5], target.sizeMm) });
                local.opposite = { roof: other.contact?.roof, interfaceMm: other.inside.interfaceMm, crossing: !!other.contact?.crossing };
            }
            return local;
        };
        const a = await measure(control), b = await measure(changed);
        if (!discriminates(key, a, b)) return { supported: false, status: "unverified", exportEligible: false,
            reason: `No discriminating ${scope} witness for ${key}: ${b.reason ?? "check the control and outside paths"}` };
        const evidence = { supported: true, status: "supported", source: "path fixture", fixture: 1, exportEligible: false };
        if (engine.id === "bambu") {
            try {
                const { report } = await exportBambuProject({ engine, catalog, model, spawn, verify, timeoutMs,
                    name: "probe", outDir: path.join(artifactRoot, "export"),
                    slice: { job: changed.record, gcode: changed.gcode, result: changed.result } });
                evidence.exportEligible = report.verified;
            } catch (error) {
                if (!["export_invalid", "export_unverified", "export_failed"].includes(error.code)) throw error;
                evidence.exportReason = error.message.split(". Details:")[0];
            }
        }
        return evidence;
    } catch (error) {
        if (!["slice_failed", "invalid_input", "engine_incompatible", "model_too_large"].includes(error.code)) throw error;
        return { supported: false, status: "unverified", exportEligible: false, reason: `Local probe: ${error.message.split(". Details:")[0]}` };
    } finally {
        await rm(artifactRoot, { recursive: true, force: true });
    }
}

export function localProbe(engine, catalog, presets, scope, key, tools) {
    let entries = cache.get(catalog);
    if (!entries) cache.set(catalog, entries = new Map());
    const id = JSON.stringify([1, engine.id, engine.version, presets.machine.name, presets.process.name,
        presets.filaments.map((f) => f.name), scope, key]);
    if (!entries.has(id)) {
        const pending = probe(engine, catalog, presets, scope, key, tools);
        entries.set(id, pending);
        pending.then((v) => { if (!v.supported || v.exportReason) entries.delete(id); }, () => entries.delete(id));
    }
    return entries.get(id);
}

export async function checkLocal(engine, catalog, presets, modifier, tools) {
    const scope = modifier.target.shape === "height" ? "height" : "volume";
    const keys = modifier.kind === "settings" ? Object.keys(modifier.requested) : [modifier.kind];
    const evidence = {};
    for (const key of keys) {
        const result = await localProbe(engine, catalog, presets, scope, key, tools);
        if (!result.supported) throw new CanvasError("engine_incompatible", `${modifier.id}: ${result.reason}`);
        evidence[key] = result;
    }
    return evidence;
}
