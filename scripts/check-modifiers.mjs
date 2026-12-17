// SPDX-License-Identifier: MIT
// node --import ./test/support/register.mjs scripts/check-modifiers.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { binaryStl, boxTriangles } from "../test/support/fixtures.mjs";
import { exportProject, slice } from "../com.github.copilot/extensions/print-review/lib/slicing.mjs";
import { compareSlices, inspectSettings, readSliceArtifact } from "../com.github.copilot/extensions/print-review/lib/evidence.mjs";
import { observeModifier } from "../com.github.copilot/extensions/print-review/lib/modifier-paths.mjs";

const root = await mkdtemp(path.join(os.tmpdir(), "print-review-modifiers-"));
const context = { workspace: root, checkout: root };
const band = { shape: "height", fromMm: 4, toMm: 8 };
const box = { shape: "box", centerMm: [10, 0, 6], sizeMm: [20, 24, 12] };
const cylinder = { shape: "cylinder", centerMm: [10, 0, 6], axis: [0, 0, 1], radiusMm: 8, lengthMm: 12 };
const mask = { shape: "box", centerMm: [12.5, 0, 5], sizeMm: [17, 26, 10] };
const dense = { sparse_infill_density: "60%" };
const both = { ...dense, wall_loops: 5 };
const cases = [
    { id: "band", target: band, overrides: both },
    { id: "height", target: band, overrides: { layer_height: 0.1 } },
    { id: "box", target: box, overrides: both },
    { id: "cylinder", target: cylinder, overrides: dense },
    { id: "offset", target: { shape: "box", centerMm: [10, -1, 6], sizeMm: [16, 18, 10] }, overrides: dense },
    { id: "enforce", kind: "support_enforcer", target: mask },
    { id: "block", kind: "support_blocker", target: mask },
    { id: "sphere", target: { shape: "sphere", centerMm: [10, 0, 6], radiusMm: 7 }, overrides: dense },
    // Two disjoint boxes written inside out: normalised, and cut as a non-convex section.
    { id: "mesh", target: { shape: "mesh", file: "two-shells.stl" }, overrides: dense },
    // The same box as "block", read from an STL: the general sections must agree with the box planes.
    { id: "mesh-block", kind: "support_blocker", target: { shape: "mesh", file: "block-mask.stl" } },
];
const inverted = (triangles) => triangles.map(([a, b, c]) => [a, c, b]);
try {
    const block = path.join(root, "block.stl"), tee = path.join(root, "tee.stl");
    await writeFile(block, binaryStl(boxTriangles([-20, -12, 0], [20, 12, 12])));
    await writeFile(tee, binaryStl([...boxTriangles([-4, -12, 0], [4, 12, 9]), ...boxTriangles([-20, -12, 9], [20, 12, 12])]));
    await writeFile(path.join(root, "two-shells.stl"), binaryStl(inverted([...boxTriangles([2, -8, 2], [9, 8, 10]), ...boxTriangles([11, -8, 2], [18, 8, 10])])));
    await writeFile(path.join(root, "block-mask.stl"), binaryStl(boxTriangles([4, -13, 0], [21, 13, 10])));
    for (const engine of ["bambu", "orca"]) {
        const controls = new Map(), seen = new Map();
        for (const c of cases) {
            const input = {
                engine, files: [c.kind ? tee : block], machine: "Bambu Lab H2D 0.4 nozzle",
                process: "0.20mm Standard @BBL H2D", filaments: ["Bambu PETG HF @BBL H2D 0.4 nozzle"],
                ...(c.id === "offset" && { placement: { rotateZDeg: 17, center: [127, 136] } }),
                overrides: { curr_bed_type: "High Temp Plate",
                    ...(engine === "bambu" && { filament_map: 2, filament_map_mode: "Manual" }),
                    ...(c.kind && { enable_support: true, support_type: c.kind === "support_blocker" ? "normal(auto)" : "normal(manual)",
                        support_interface_top_layers: 2, support_interface_bottom_layers: 2 }) },
            };
            const key = c.kind ?? (input.placement ? "offset" : "control");
            if (!controls.has(key)) controls.set(key, await slice(input, context));
            const result = await slice({ ...input, modifiers: [{ kind: "settings", ...c }] }, context);
            const control = await readSliceArtifact(controls.get(key).artifact.path);
            const candidate = await readSliceArtifact(result.artifact.path);
            const measure = (art) => observeModifier(art.tp, art.job.placement, result.modifiers[0]);
            const a = measure(control), b = measure(candidate);
            seen.set(c.id, b);
            console.info(engine, c.id, b.status, b.reason ?? "", b.wallPasses, a.inside.sparseMm, b.inside.sparseMm, a.inside.interfaceMm, b.inside.interfaceMm);
            try {
                const inspected = await inspectSettings({ sliceId: result.sliceId }, context);
                assert.equal(inspected.exportEligible, engine === "bambu");
                assert.deepEqual(inspected.modifiers[0].observed.inside, b.inside);
                const compared = await compareSlices({ baseline: controls.get(key).sliceId, candidate: result.sliceId }, context);
                assert.equal(compared.comparability.controlled, true);
                assert.equal(compared.modifiers[0].status, "observed", compared.modifiers[0].reason);
                assert.equal(compared.settings.effect.status, "commands changed");
                if (engine === "bambu") {
                    if (c.id === "band" || c.id === "box") assert.deepEqual(compared.settings.changes, []);
                    const tower = control.config.entries.get("enable_prime_tower");
                    assert.ok(tower !== undefined);
                    assert.equal(candidate.config.entries.get("enable_prime_tower"), tower);
                    const saved = await exportProject({ sliceId: result.sliceId }, context);
                    assert.ok(saved.verified && saved.modifier.retained);
                    assert.deepEqual(saved.modifier.roundTrip.inside, b.inside);
                }
                if (c.overrides?.wall_loops) assert.deepEqual([a.wallPasses, b.wallPasses], [2, 5]);
                if (c.id === "box") assert.deepEqual([a.outsideWallPasses, b.outsideWallPasses, b.boundary.passes], [2, 2, 7]);
                if (c.overrides?.sparse_infill_density) assert.ok(b.inside.sparseMm > a.inside.sparseMm);
                if (c.id === "height") assert.deepEqual([a.schedule.objectLayers, b.schedule.objectLayers], [20, 40]);
                if (c.id === "block" || c.id === "mesh-block") assert.ok(a.inside.interfaceMm > 0 && b.inside.interfaceMm === 0);
                if (c.id === "mesh") assert.deepEqual([result.modifiers[0].mask.shells, result.modifiers[0].mask.reversed], [2, true]);
                if (c.id === "mesh-block") {
                    const box = seen.get("block");
                    for (const side of ["inside", "outside"]) for (const [key, value] of Object.entries(b[side])) {
                        assert.ok(Math.abs(value - box[side][key]) <= Math.max(0.5, Math.abs(box[side][key]) * 0.01), `${side} ${key}: ${value} vs box ${box[side][key]}`);
                    }
                }
                if (c.id === "enforce") assert.ok(a.inside.interfaceMm === 0 && b.inside.interfaceMm > 0);
            } catch (error) {
                console.error(`${engine} ${c.id}: ${error.message}`);
                process.exitCode = 1;
            }
        }
    }
} finally {
    await rm(root, { recursive: true, force: true });
}
