// SPDX-License-Identifier: MIT
// Measurement math against the committed analytic fixtures. Expected values are exact for the
// faceted geometry (96 segments), and every comparison uses a 0.01 mm tolerance.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { box, CHAMFER, generate, LADDER, SEGMENTS } from "../fixtures/analytic.mjs";
import * as M from "../com.github.copilot/extensions/print-review/lib/measure.mjs";
import { runMeasurement } from "../com.github.copilot/extensions/print-review/lib/review.mjs";
import { parseStl } from "../com.github.copilot/extensions/print-review/lib/stl.mjs";
import { boxTriangles } from "./support/fixtures.mjs";

const TOL = 0.01;
const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) <= TOL, `${message ?? ""} expected ${expected}, got ${actual}`);
const nearVec = (actual, expected, message) => expected.forEach((v, i) => near(actual[i], v, `${message ?? ""}[${i}]`));
const COS = Math.cos(Math.PI / SEGMENTS);

const load = (name, position) => {
    const { positions } = parseStl(readFileSync(new URL(`../fixtures/${name}.stl`, import.meta.url)));
    return { id: name, label: name, sha256: name, visible: true, position, index: M.buildIndex(positions) };
};
const cube = load("hollow-cube", 0);
const tube = load("tube", 1);
const pin = load("pin", 2);
const ladder = load("wall-ladder", 3);
const chamfer = load("chamfer-wall", 4);
const frame = { minZ: 0 };

test("committed fixtures match the generator", () => {
    for (const [name, data] of Object.entries(generate())) {
        assert.ok(readFileSync(new URL(`../fixtures/${name}`, import.meta.url)).equals(data), `${name} is stale; run node fixtures/analytic.mjs`);
    }
});

test("extents, volume, area and mass", () => {
    const c = M.extents(cube, { material: "pla" });
    nearVec(c.boundsMm.size, [20, 20, 20]);
    near(c.volumeMm3, 8000 - 16 * 16 * 14);
    near(c.surfaceAreaMm2, 6 * 400 + 2 * (16 * 16 + 2 * 16 * 14));
    assert.equal(c.shells, 2);
    assert.equal(c.openEdges, 0);
    near(c.mass.grams, (4416 / 1000) * 1.24);
    const t = M.extents(tube, { densityGcm3: 1 });
    const polygonArea = (r) => (SEGMENTS / 2) * r * r * Math.sin((2 * Math.PI) / SEGMENTS);
    near(t.volumeMm3, (polygonArea(10) - polygonArea(3)) * 10);
    near(M.extents(ladder).volumeMm3, LADDER.depth * (44 * LADDER.base + LADDER.thicknesses.reduce((s, x) => s + x, 0) * 8));
});

test("distance snaps to vertices and faces and reports axis deltas", () => {
    const d = M.distance([cube], { at: [0.3, -0.2, 20.4], snap: "vertex" }, { at: [19.8, 20.1, 0.2], snap: "vertex" }, frame);
    near(d.distanceMm, Math.sqrt(3) * 20);
    assert.deepEqual(d.deltaMm, { x: 20, y: 20, z: -20 });
    near(d.from.printHeightMm, 20);
    const f = M.distance([cube], { at: [5, 5, 23], snap: "face" }, [5, 5, 0], frame);
    near(f.distanceMm, 20);
    const e = M.distance([cube], { at: [10, 0.3, 20.2], snap: "edge" }, { at: [10, 10, 10], snap: "none" }, frame);
    nearVec(e.from.mm, [10, 0, 20]);
    const auto = M.distance([cube], { at: [10, 10, 25], snap: "centroid" }, [10, 10, 0], frame);
    assert.equal(auto.from.snap, "centroid");
});

test("same-edge distances require the same resolved mesh and edge, not just close points", () => {
    const at = (x, y, z, layer = cube.id) => ({ at: [x, y, z], snap: "edge", layer });
    const copy = { ...cube, id: "copy", position: 1 };
    const first = at(1, 0, 20);
    const along = M.distance([cube], first, at(19, 0, 20), frame);
    assert.equal(along.sameEdge, true);
    assert.equal(along.distanceMm, 18);
    const corner = M.distance([cube], at(.002, 0, 20), at(0, .002, 20), frame);
    assert.equal(corner.sameEdge, false);
    assert.notEqual(corner.overlay.text, "0.00 mm");
    const between = M.distance([cube, copy], first, at(1, 0, 20, copy.id), frame);
    assert.equal(between.sameEdge, false);
    assert.equal(between.overlay.text, "0.00 mm");
    const tiny = M.distance([cube], first, at(1.00001, 0, 20), frame);
    assert.equal(tiny.distanceMm, .00001);
    assert.notDeepEqual(tiny.from.mm, tiny.to.mm);
});

test("point to plane, from an axis plane and from a picked face", () => {
    near(M.pointToPlane([cube], [5, 5, 20], { axis: "z", position: 0 }, frame).distanceMm, 20);
    const p = M.pointToPlane([cube], { at: [2.3, 9, 9], snap: "face" }, { face: { at: [18, 9, 9] } }, frame);
    near(p.distanceMm, 16, "cavity wall to cavity wall");
});

test("clearance between a pin and the hole it sits in", () => {
    const c = M.clearance([tube, pin], { layer: "tube" }, { layer: "pin" }, frame);
    near(c.clearanceMm, 0.5 * COS);
    assert.equal(c.touching, false);
});

test("angles from points and from faces", () => {
    near(M.angle([cube], { points: [[1, 0, 0], [0, 0, 0], [1, 1, 0]] }, frame).angleDeg, 45);
    near(M.angle([cube], { faces: [{ at: [0, 5, 5] }, { at: [5, 5, 0] }] }, frame).betweenPlanesDeg, 90);
    near(M.angle([cube], { faces: [{ at: [0, 5, 5] }, { at: [20, 5, 5] }] }, frame).betweenPlanesDeg, 0);
});

test("hole and boss diameters from edge loops and sections", () => {
    const hole = M.circleFromEdges([tube], { at: [3, 0.1, 10] }, frame);
    assert.equal(hole.type, "hole");
    near(hole.diameterMm, 6);
    nearVec(hole.centerMm, [0, 0, 10]);
    const boss = M.circleFromEdges([tube], { at: [9.9, 0.5, 0] }, frame);
    assert.equal(boss.type, "boss");
    near(boss.diameterMm, 20);
    near(M.circleFromEdges([pin], { at: [2.5, 0, 12] }, frame).diameterMm, 5);
    const section = M.circleFromSection([tube], { layer: "tube", axis: "z", position: 5, at: [3, 0, 5] }, frame);
    assert.equal(section.type, "hole");
    near(section.diameterMm, 6);
    nearVec(section.centerMm, [0, 0, 5]);
});

// A solid of revolution about z from an (r, z) profile listed counter-clockwise; sx stretches x to make it oval.
const revolve = (profile, { segments = 48, sx = 1 } = {}) => {
    const out = [];
    const pt = ([r, z], a) => [r * Math.cos(a) * sx, r * Math.sin(a), z];
    for (let s = 0; s < segments; s++) {
        const a0 = (2 * Math.PI * s) / segments;
        const a1 = (2 * Math.PI * (s + 1)) / segments;
        profile.forEach((p0, i) => {
            const p1 = profile[(i + 1) % profile.length];
            const [A, B, C, D] = [pt(p0, a0), pt(p1, a0), pt(p1, a1), pt(p0, a1)];
            if (p1[0] > 0) out.push(...A, ...C, ...B);
            if (p0[0] > 0) out.push(...A, ...D, ...C);
        });
    }
    return { id: "revolved", label: "revolved", sha256: "revolved", visible: true, position: 5, index: M.buildIndex(new Float32Array(out)) };
};

test("the edge at the top of a 45° chamfer still tells a boss from a hole", () => {
    const boss = M.circleFromEdges([revolve([[0, 0], [5, 0], [5, 8], [4, 9], [0, 9]])], { at: [4, 0.05, 9] }, frame);
    assert.equal(boss.type, "boss");
    near(boss.diameterMm, 8);
    const countersink = M.circleFromEdges([revolve([[3, 0], [10, 0], [10, 9], [4, 9], [3, 8]])], { at: [4, 0.05, 9] }, frame);
    assert.equal(countersink.type, "hole");
    near(countersink.diameterMm, 8);
});

test("a circle measure on something that is not round fails with not_a_circle", () => {
    const notCircle = { code: "not_a_circle", message: "Not a circle" };
    assert.throws(() => M.circleFromEdges([revolve([[0, 0], [5, 0], [5, 8], [0, 8]], { sx: 2 })], { at: [10, 0.05, 8] }, frame), notCircle);
    const oval = revolve([[0, 0], [5, 0], [5, 8], [0, 8]], { sx: 2 });
    assert.throws(() => M.circleFromSection([oval], { axis: "z", position: 4, at: [10, 0, 4] }, frame), notCircle);
    const flange = { ...cube, id: "flange", index: M.buildIndex(new Float32Array(boxTriangles([0, 0, 0], [20, 3, 10]).flat(2))) };
    assert.throws(() => M.circleFromSection([flange], { axis: "y", position: 1.5, at: [10, 1.5, 5] }, frame), notCircle);
});

test("a diagonal print plane measures the actual section area and keeps wall endpoints in STL coordinates", () => {
    const plane = { normal: [Math.SQRT1_2, Math.SQRT1_2, 0], offset: 0 };
    const height = 19 * Math.SQRT1_2;
    const cut = M.sectionMeasure(cube, "z", height, frame, { plane });
    // x + y = 19 cuts a 19 sqrt(2) by 20 rectangle and a 15 sqrt(2) by 14 cavity.
    near(cut.materialAreaMm2, (19 * 20 - 15 * 14) * Math.SQRT2);
    assert.equal(cut.holes, 1);
    near(cut.minWallWidth.printHeightMm, height);
    for (const [x, y] of [cut.minWallWidth.fromMm, cut.minWallWidth.toMm]) near(x + y, 19);
});

test("section loops, perimeters and minimum wall width", () => {
    const c = M.sectionMeasure(cube, "z", 10, frame);
    assert.equal(c.outerLoops, 1);
    assert.equal(c.holes, 1);
    near(c.loops.find((l) => l.role === "outer").perimeterMm, 80);
    near(c.loops.find((l) => l.role === "hole").perimeterMm, 64);
    near(c.materialAreaMm2, 400 - 256);
    near(c.minWallWidth.widthMm, 2);

    const t = M.sectionMeasure(tube, "z", 5, frame);
    const hole = t.loops.find((l) => l.role === "hole");
    near(hole.perimeterMm, 2 * SEGMENTS * 3 * Math.sin(Math.PI / SEGMENTS));
    near(hole.circle.diameterMm, 6);
    near(t.minWallWidth.widthMm, 7 * COS);

    const l = M.sectionMeasure(ladder, "z", 6, frame);
    assert.equal(l.outerLoops, LADDER.thicknesses.length);
    near(l.minWallWidth.widthMm, 0.2);
    near(M.sectionMeasure(ladder, "z", 1, frame).minWallWidth.widthMm, LADDER.depth, "base slab is depth-limited in plane");
});

test("thickness at a point", () => {
    near(M.thicknessPoint([cube], { at: [0, 5, 5] }, frame).thicknessMm, 2);
    near(M.thicknessPoint([cube], { at: [5, 5, 20] }, frame).thicknessMm, 3);
    near(M.thicknessPoint([ladder], { at: [3 + 0.2 + 3 + 0.4, 5, 6] }, frame).thicknessMm, 0.4);
});

test("minimum wall by rays finds the thinnest rung and where it is", () => {
    const l = M.minWallRay(ladder, frame);
    near(l.minThicknessMm, 0.2);
    near(l.at.midMm[0], LADDER.margin + 0.1, "rung x");
    assert.ok(l.at.printHeightMm > LADDER.base && l.at.printHeightMm < LADDER.height);
    near(M.minWallRay(cube, frame).minThicknessMm, 2);
    near(M.minWallRay(tube, frame).minThicknessMm, 7 * COS);
});

test("minimum wall by sections matches the rays", () => {
    const l = M.minWallSections(ladder, frame, { stepMm: 0.5 });
    near(l.minWidthMm, 0.2);
    near(l.at.midMm[0], LADDER.margin + 0.1);
    near(M.minWallSections(cube, frame, { stepMm: 1 }).minWidthMm, 2);
    near(M.minWallSections(tube, frame, { stepMm: 1 }).minWidthMm, 7 * COS);
    assert.throws(() => M.minWallSections(cube, frame, { stepMm: 0.001 }), { code: "too_many_planes" });
});

test("minimum wall is a sampled, angle-filtered estimate that can miss a steep taper", () => {
    // The true in-plane minimum is 0.6 mm at the top edge; the chamfer lies outside the 30 deg filter.
    const width = (z) => 2 - ((2 - CHAMFER.profile[3][0]) * (z - 3)) / 1;
    for (const r of [M.minWallRay(chamfer, frame), M.minWallSections(chamfer, frame, { stepMm: 0.1 })]) {
        near(r.minThicknessMm ?? r.minWidthMm, 2, `${r.method} reports only the parallel wall`);
        assert.equal(r.scope.provenGlobalMinimum, false);
        assert.equal(r.scope.estimate, "sampled");
        assert.equal(r.scope.maxOpposingAngleDeg, 30);
        assert.ok(r.scope.excludedSamples > 0, `${r.method} counts the excluded taper samples`);
        assert.match(r.scope.excludes, /taper/);
        assert.match(r.overlay.text, /^sampled min .*\(≤30°\)$/);
    }
    const section = M.sectionMeasure(chamfer, "z", 3.95, frame).minWallWidth;
    assert.equal(section.scope.provenGlobalMinimum, false);
    assert.ok(section.widthMm > 1, "default section width skips the taper");
    const wide = M.minWallSections(chamfer, frame, { from: 3.95, to: 3.95, maxOpposingAngleDeg: 60 });
    assert.equal(wide.planes, 1);
    near(wide.minWidthMm, width(3.95), "a 60 deg filter measures the taper in that plane");
    assert.match(wide.overlay.text, /^section width .*\(≤60°\)$/);
});

test("thin tapers are flagged separately without changing the reported minimum", () => {
    const width = (z) => 2 - ((2 - CHAMFER.profile[3][0]) * (z - 3)) / 1;
    for (const r of [M.minWallRay(chamfer, frame), M.minWallSections(chamfer, frame, { stepMm: 0.1 })]) {
        near(r.minThicknessMm ?? r.minWidthMm, 2, `${r.method} minimum stays at the 30 deg wall`);
        assert.ok(r.taperWarnings.length >= 1, `${r.method} lists the taper`);
        const [w] = r.taperWarnings;
        near(w.widthMm, width(w.printHeightMm), "taper width matches the chamfer at that height");
        assert.ok(w.widthMm < 0.8, "the warning is near the 0.6 mm top edge");
        assert.ok(w.opposingAngleDeg > 30 && w.opposingAngleDeg <= 60);
        assert.equal(w.scope.provenGlobalMinimum, false);
        assert.equal(w.scope.estimate, "sampled");
        assert.deepEqual([w.scope.minOpposingAngleDeg, w.scope.maxOpposingAngleDeg], [30, 60]);
        assert.match(r.overlay.labels[0].text, /^taper warning /);
    }
    near(M.minWallSections(chamfer, frame, { stepMm: 0.1 }).taperWarnings[0].widthMm, width(3.95));
    const section = M.sectionMeasure(chamfer, "z", 3.95, frame);
    near(section.taperWarnings[0].widthMm, width(3.95), "the section action flags the taper too");
    assert.equal(M.minWallRay(chamfer, frame, { taperMaxAngleDeg: 0 }).taperWarnings, undefined);
});

test("knife edges are not reported as walls", () => {
    // A 45 degree wedge, 5 mm wide: only its parallel sides form a wall; the tip is a knife edge.
    const h = 10;
    const v = [[0, 0, 0], [10, 0, 0], [10, 0, h], [0, 5, 0], [10, 5, 0], [10, 5, h]];
    const tris = [[0, 1, 2], [3, 5, 4], [0, 4, 1], [0, 3, 4], [1, 5, 2], [1, 4, 5], [0, 5, 3], [0, 2, 5]];
    const positions = new Float32Array(tris.flatMap((t) => t.flatMap((i) => v[i])));
    const wedge = { id: "w", label: "wedge", visible: true, position: 0, index: M.buildIndex(positions) };
    near(M.extents(wedge).volumeMm3, 250);
    const r = M.minWallRay(wedge, frame);
    near(r.minThicknessMm, 5);
    assert.ok(r.sharpEdgeRays > 0);
    // Warnings come only from section planes: each is the width a slicer sees there, never a ray sample.
    assert.ok(r.taperWarnings.length > 0);
    for (const w of r.taperWarnings) {
        assert.equal(w.scope.method, "sections");
        near(w.widthMm, h - w.zMm, "warning is the true in-plane width of the ramp");
    }
});

const solid = (id, triangles) => ({ id, label: id, sha256: id, visible: true, position: 9, index: M.buildIndex(new Float32Array(triangles.flat(2))) });
const frameOf = (model) => {
    const V = model.index.V;
    const min = [0, 1, 2].map((k) => Math.min(...V.filter((_, i) => i % 3 === k)));
    return { minZ: min[2], bounds: { min } };
};

test("default min_wall on tall parts coarsens the taper sweep instead of failing", () => {
    for (const height of [121, 200]) {
        const part = solid(`tall-${height}`, box([0, 0, 0], [3, 40, height]));
        const r = runMeasurement([part], { kind: "min_wall" }, frameOf(part));
        near(r.minThicknessMm, 3);
        assert.deepEqual(r.taperWarnings, [], "a plain box has no tapers");
    }
});

test("a coarsened taper sweep that finds nothing still records its scope on the result", () => {
    const part = solid("tall-400", box([0, 0, 0], [3, 40, 400]));
    const short = solid("short", box([0, 0, 0], [3, 40, 10]));
    const sections = runMeasurement([short], { kind: "min_wall", method: "sections" }, frameOf(short));
    assert.deepEqual(sections.taperWarnings, []);
    assert.equal(sections.taperScope.planes, sections.planes);
    assert.equal(sections.taperScope.requestedStepMm, undefined);
    for (const method of ["ray"]) {
        const r = runMeasurement([part], { kind: "min_wall", method }, frameOf(part));
        assert.deepEqual(r.taperWarnings, []);
        assert.equal(r.taperScope.provenGlobalMinimum, false);
        assert.ok(r.taperScope.planes <= 600, `${method} planes ${r.taperScope.planes}`);
        assert.ok(r.taperScope.stepMm > 0.6, `${method} step ${r.taperScope.stepMm}`);
        assert.equal(r.taperScope.requestedStepMm, 0.2);
        assert.match(r.taperScope.sampling, /coarsened from 0\.2 mm/);
    }
});

test("min_wall ray honours heightRangeMm and stepMm, and rejects a reversed range", () => {
    const part = solid("stack", [...box([0, 0, 0], [6, 20, 10]), ...box([0, 0, 10], [2, 20, 30])]);
    const f = frameOf(part);
    const all = runMeasurement([part], { kind: "min_wall" }, f);
    near(all.minThicknessMm, 2);
    const low = runMeasurement([part], { kind: "min_wall", heightRangeMm: [1, 9], stepMm: 1 }, f);
    near(low.minThicknessMm, 6);
    assert.deepEqual(low.heightRangeMm, [1, 9]);
    assert.ok(low.at.printHeightMm >= 1 && low.at.printHeightMm <= 9);
    for (const method of ["ray", "sections"]) {
        assert.throws(() => runMeasurement([part], { kind: "min_wall", method, heightRangeMm: [10, 5] }, f), (e) => e.code === "range_invalid");
    }
});

test("taper sweep records a coarsened step when the part needs more than maxPlanes", () => {
    const r = M.minWallRay(chamfer, frame, { maxPlanes: 10 });
    assert.ok(r.taperWarnings.length > 0, "the chamfer still warns at the coarser step");
    const { scope } = r.taperWarnings[0];
    assert.equal(scope.planes, 10);
    assert.equal(scope.requestedStepMm, 0.2);
    assert.ok(scope.stepMm > 0.2);
    assert.match(scope.sampling, /coarsened from 0\.2 mm/);
});

test("auto snap only snaps to a vertex or edge within the tolerance", () => {
    const plate = solid("plate", box([0, 0, 0], [100, 100, 10]));
    const r = M.distance([plate], { at: [40, 50, 10], snap: "auto" }, { at: [60, 50, 10], snap: "auto" }, frame);
    near(r.distanceMm, 20);
    assert.equal(r.from.snap, "face");
    const corner = M.distance([plate], { at: [0.2, 0.2, 10], snap: "auto" }, { at: [60, 50, 10], snap: "auto" }, frame);
    assert.equal(corner.from.snap, "vertex");
    nearVec(corner.from.mm, [0, 0, 10]);
});

test("an angle with a zero-length arm is an error, not 90 degrees", () => {
    assert.throws(() => M.angle([cube], { points: [[1, 2, 3], [1, 2, 3], [5, 2, 3]] }, frame), (e) => e.code === "degenerate_angle");
});

test("bounding-volume tree fits a maximally unbalanced split", () => {
    const tris = [0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384]
        .map((x) => [[x, 0, 0], [x + 1e-3, 0, 0], [x, 1e-3, 0]]);
    const index = M.buildIndex(new Float32Array(tris.flat(2)));
    assert.ok(index.bvh.nodes <= 2 * tris.length - 1);
    for (const x of [0, 4, 16384]) near(index.closestPoint([x, 0, 1]).distance, 1);
    const hit = index.raycast([16384.0002, 0.0002, 5], [0, 0, -1]);
    assert.ok(hit, "the far triangle is reachable");
});
