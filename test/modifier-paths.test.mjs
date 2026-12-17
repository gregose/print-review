// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { parseGcode } from "../com.github.copilot/extensions/print-review/lib/gcode.mjs";
import { containsPoint, observeModifier } from "../com.github.copilot/extensions/print-review/lib/modifier-paths.mjs";
import { boxTriangles } from "./support/fixtures.mjs";

const placement = { bedToModel: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] };
const band = (fromMm, toMm) => ({ shape: "height", fromMm, toMm });
const box = (centerMm, sizeMm) => ({ shape: "box", centerMm, sizeMm });
const settings = (target, requested) => ({ kind: "settings", target, requested, overrides: requested });
const line = (x, role = "Outer wall") => `;TYPE:${role}\nG0 X${x} Y-5\nG1 Y5 E1`;
const layer = (z, height, paths) => `;LAYER_CHANGE\n;Z:${z}\n;HEIGHT:${height}\nG0 Z${z}\n${paths}`;
const parse = (...blocks) => parseGcode(`M83\n;WIDTH:0.4\n${blocks.join("\n")}`);
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-5, `${actual} vs ${expected}`);

test("Studio's floating vertical shell counts as solid, not an unknown role or sparse opportunity", async () => {
    const tp = await parse(layer(0.2, 0.2, line(1, "Floating vertical shell")));
    const r = observeModifier(tp, placement, settings(band(0, 1), { sparse_infill_density: "60%" }));
    assert.equal(r.inside.solidMm, 10);
    assert.equal(r.inside.sparseMm, 0);
    assert.match(r.reason, /No sparse core/);
});

test("half-open bands use actual object slabs, not adjacent support-only Z levels", async () => {
    const tp = await parse(layer(0.2, 0.2, line(1)), layer(0.26, 0.06, line(1, "Support")),
        layer(0.3, 0.1, line(1)), layer(0.4, 0.1, line(1)), layer(0.5, 0.1, line(1)));
    const target = band(0.25, 0.45);
    const observed = observeModifier(tp, placement, settings(target, { layer_height: "0.1" }));
    assert.equal(observed.status, "observed");
    assert.deepEqual(observed.layers, [2, 3]);
    assert.deepEqual(observed.schedule.slabRangeMm, [0.2, 0.4]);
    assert.deepEqual(observed.schedule.printZMm, [0.3, 0.4]);
    assert.equal(observed.schedule.before.layer, 0);
    assert.equal(observed.schedule.after.layer, 4);
    assert.equal(observed.inside.wallMm, 20);
    assert.equal(observed.outside.wallMm, 20);
    assert.equal(observed.outside.supportMm, 10);
    assert.equal(observed.coverage.checked, 2);
    const mismatch = observeModifier(tp, placement, settings(target, { layer_height: "0.2" }));
    assert.equal(mismatch.status, "contradicted");
    assert.equal(mismatch.schedule.firstMismatch.layer, 2);
    assert.ok(mismatch.schedule.firstMismatch.line > 0);
    assert.ok(containsPoint(target, [0, 0, 0], 0.25));
    assert.ok(!containsPoint(target, [0, 0, 0], 0.45));
});

test("clips both ends of a crossing after extruder offset and rotated placement; only sparse moves supply volume", async () => {
    const pose = { bedToModel: [0, 1, 0, -3, -1, 0, 0, 12, 0, 0, 1, 4, 0, 0, 0, 1] };
    const target = box([0, 0, 4.1], [2, 1, 0.2]);
    const tp = await parse("; filament_diameter = 2\n; extruder_offset = 2x1",
        layer(0.2, 0.2, [line(10, "Sparse infill"), line(10, "Gap fill"), line(10, "Solid infill"), line(12)].join("\n")));
    const r = observeModifier(tp, pose, settings(target, { sparse_infill_density: "40%" }));
    assert.equal(r.status, "observed");
    assert.deepEqual(r.heightRangeMm, [0, 0.2]);
    assert.deepEqual(r.at, [0, 0, 4.1]);
    assert.equal(r.inside.sparseMm, 2);
    assert.equal(r.outside.sparseMm, 8);
    near(r.inside.sparseVolumeMm3, Math.PI / 5);
    assert.equal(r.inside.gapFillMm, 2);
    assert.equal(r.inside.solidMm, 2);
    assert.equal(r.inside.wallMm, 0);
    assert.equal(r.coverage.boundaryMoves, 3);
});

test("cylinder clipping uses the same inscribed facets as point queries, including tilted end caps", async () => {
    const target = { shape: "cylinder", centerMm: [0, 0, 0.1], axis: [1, 0, 0], radiusMm: 2, lengthMm: 4 };
    const a = Math.PI / 64;
    assert.ok(containsPoint(target, [2, 0, -1.9], 0));
    assert.ok(!containsPoint(target, [2.01, 0, 0.1], 0));
    assert.ok(!containsPoint(target, [0, 2 * Math.sin(a), 0.1 - 2 * Math.cos(a)], 0));
    const tp = await parse(layer(0.2, 0.2, [line(1, "Sparse infill"), line(3, "Sparse infill")].join("\n")));
    const r = observeModifier(tp, placement, settings(target, { sparse_infill_density: "50%" }));
    assert.equal(r.inside.sparseMm, 4);
    assert.equal(r.outside.sparseMm, 16);
    assert.deepEqual(r.heightRangeMm, [-1.9, 2.1]);
});

test("counts distinct perimeter passes and union width separately from paired boundary walls", async () => {
    const inner = (x) => line(x, "Inner wall");
    const tp = await parse(layer(0.2, 0.2, [line(-5.8), inner(-5.42), inner(-0.58), line(-0.2),
        line(0.2), inner(0.58), inner(0.96), inner(5.04), inner(5.42), line(5.8)].join("\n")));
    const target = box([3, 0, 0.1], [6, 12, 1]);
    const r = observeModifier(tp, placement, settings(target, { wall_loops: "3" }));
    assert.equal(r.status, "observed");
    assert.equal(r.wallPasses, 3);
    assert.equal(r.outsideWallPasses, 2);
    assert.equal(r.wallSample.unionWidthMm, 1.16);
    assert.equal(r.boundary.passes, 5);
    assert.equal(r.boundary.insidePasses, 3);
    assert.equal(r.boundary.outsidePasses, 2);
    assert.ok(r.boundary.moves.every(({ move, line }) => tp.lines[move] === line));
    assert.equal(observeModifier(tp, placement, settings(target, { wall_loops: "5" })).status, "unavailable");
    assert.match(observeModifier(tp, placement, settings(target, { sparse_infill_density: "40%" })).reason, /No sparse core/);
});

test("reports measured spacing only on a regular sparse transect clear of solid paths", async () => {
    const moves = [-2, 0, 2].map((x) => line(x, "Sparse infill")).join("\n");
    const target = settings(band(0, 0.2), { sparse_infill_density: "15%" });
    const r = observeModifier(await parse(layer(0.2, 0.2, moves)), placement, target);
    assert.equal(r.sparseSample.spacingMm, 2);
    assert.equal(r.sparseSample.pathPerMm2, 0.5);
    assert.equal(r.inside.sparseVolumeMm3, null);
    const mixed = await parse(layer(0.2, 0.2, `${moves}\n${line(1, "Solid infill")}`));
    assert.equal(observeModifier(mixed, placement, target).sparseSample, null);
});

test("support counts project a shallow underside to the plate; a clear column alone is inconclusive", async () => {
    const mask = { kind: "support_enforcer", target: box([0, 0, 0.8], [4, 4, 0.1]) };
    const tee = (x) => parse(layer(0.2, 0.2, line(x, "Support")), layer(0.4, 0.2, line(x, "Support transition")),
        layer(0.6, 0.2, line(x, "Support interface")), layer(0.8, 0.8, line(6)),
        layer(1, 0.2, ";TYPE:Bridge\nG0 X-5 Y1\nG1 X5 E1"));
    const r = observeModifier(await tee(0), placement, mask);
    assert.equal(r.status, "observed");
    assert.equal(r.inside.supportMm, 4);
    assert.equal(r.inside.interfaceMm, 4);
    assert.equal(r.inside.transitionMm, 4);
    assert.equal(r.contact.undersideMm, 0.8);
    assert.equal(r.contact.gapMm, 0.2);
    assert.equal(r.contact.bridgeSpanMm, 4);
    assert.equal(r.contact.sampledAreaMm2, 0.16);
    assert.deepEqual(r.contact.interfaceZMm, [0.6]);
    assert.deepEqual(r.contact.crossing.at, [0, 1, 0.5]);
    const clear = observeModifier(await tee(3), placement, { ...mask, kind: "support_blocker" });
    assert.equal(clear.inside.interfaceMm, 0);
    assert.equal(clear.outside.interfaceMm, 10);
    assert.equal(clear.status, "unavailable");
    assert.match(clear.reason, /control/);
});

test("unusable paths return specific reasons and never report missing metrics as counted zeroes", async () => {
    const target = settings(band(0, 0.4), { wall_loops: "1" });
    const good = layer(0.2, 0.2, line(1));
    for (const [tp, pose, reason] of [
        [await parse(good), {}, /placement/],
        [await parse("; total layer number: 2", good), placement, /Incomplete/],
        [await parse("; extruder_offset = 0x0,1x0", good, "T1", layer(0.4, 0.2, line(3))), placement, /offsets differ/],
        [await parse(good, layer(0.4, 0.2, `;WIDTH:0\n${line(1)}`)), placement, /width/],
        [await parse(good, layer(0.4, 0.2, line(1, "Unknown"))), placement, /type/],
        [await parse(good.replace("G1 Y5", "G1 Y5 Z0.25")), placement, /Continuous Z/],
    ]) {
        const r = observeModifier(tp, pose, target);
        assert.equal(r.status, "unavailable");
        assert.match(r.reason, reason);
        assert.equal(r.inside.wallMm, null);
        assert.ok(r.coverage.checked < r.coverage.total);
    }
});

test("an STL mask cut from its own triangles gives the box planes' evidence; disjoint shells clip each move by parity", async () => {
    const stl = (...boxes) => Float32Array.from(boxes.flatMap(({ centerMm: c, sizeMm: s }) =>
        boxTriangles(c.map((v, i) => v - s[i] / 2), c.map((v, i) => v + s[i] / 2)).flat(2)));
    const mesh = (m) => observeModifier(...m.slice(0, 2), { ...m[2], target: { shape: "mesh" } }, stl(m[2].target));
    const inner = (x) => line(x, "Inner wall");
    const tee = parse(layer(0.2, 0.2, line(0, "Support")), layer(0.4, 0.2, line(0, "Support transition")),
        layer(0.6, 0.2, line(0, "Support interface")), layer(0.8, 0.8, line(6)), layer(1, 0.2, ";TYPE:Bridge\nG0 X-5 Y1\nG1 X5 E1"));
    for (const c of [
        [await parse("; filament_diameter = 2\n; extruder_offset = 2x1", layer(0.2, 0.2, [line(10, "Sparse infill"), line(10, "Gap fill"), line(12)].join("\n"))),
            { bedToModel: [0, 1, 0, -3, -1, 0, 0, 12, 0, 0, 1, 4, 0, 0, 0, 1] }, settings(box([0, 0, 4.1], [2, 1, 0.2]), { sparse_infill_density: "40%" })],
        // Beads exactly half a width outside the face touch it; those half a width inside don't.
        [await parse(layer(0.2, 0.2, [line(-5.8), inner(-5.42), inner(-0.58), line(-0.2), line(0.2), inner(0.58), inner(0.96), inner(5.04), inner(5.42), line(5.8)].join("\n"))),
            placement, settings(box([3, 0, 0.1], [6, 12, 1]), { wall_loops: "3" })],
        [await tee, placement, { kind: "support_enforcer", target: box([0, 0, 0.8], [4, 4, 0.1]) }],
    ]) {
        const exact = observeModifier(...c);
        assert.equal(exact.status, "observed");
        assert.deepEqual(mesh(c), exact);
    }
    const shells = stl(box([1, 0, 0.1], [2, 2, 1]), box([5, 0, 0.1], [2, 2, 1]));
    const tp = await parse(layer(0.2, 0.2, [...[1, 3, 5].map((x) => line(x, "Sparse infill")), ";TYPE:Sparse infill\nG0 X-1 Y0.5\nG1 X7 E1"].join("\n")));
    const r = observeModifier(tp, placement, settings({ shape: "mesh" }, { sparse_infill_density: "40%" }), shells);
    assert.equal(r.inside.sparseMm, 8);
    assert.equal(r.outside.sparseMm, 30);
    assert.deepEqual(r.heightRangeMm, [-0.4, 0.6]);
    const target = { shape: "mesh" };
    assert.ok(containsPoint(target, [1, 0, 0.1], 0, shells) && containsPoint(target, [5, 0.9, 0.5], 0, shells));
    assert.ok(!containsPoint(target, [3, 0, 0.1], 0, shells) && !containsPoint(target, [1, 0, 0.7], 0, shells));
});
