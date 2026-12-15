// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { box, CUBE, hollowCube } from "../fixtures/analytic.mjs";
import { asciiStl, binaryStl, boxTriangles } from "./support/fixtures.mjs";
import { parseStl } from "../com.github.copilot/extensions/print-review/lib/stl.mjs";
import { MAX_FACES, checkIntegrity } from "../com.github.copilot/extensions/print-review/lib/integrity.mjs";
import { intersections } from "../com.github.copilot/extensions/print-review/lib/solid.mjs";
import { compareAnalysis } from "../com.github.copilot/extensions/print-review/lib/analysis.mjs";
import { buildIndex, extents } from "../com.github.copilot/extensions/print-review/lib/measure.mjs";

const cube = boxTriangles();
const shifted = (v) => box(v, v.map((x) => x + 10));
const edge = shifted([10, 10, 0]);
const missing = cube.toSpliced(2, 1);
const split = (dx, t, k) => {
    const triangles = boxTriangles();
    const [x, y, z] = triangles[t][k];
    triangles[t][k] = [x + dx, y, z];
    return triangles;
};
const inspect = (faces, options) => checkIntegrity(parseStl(binaryStl(faces)).positions, options);
const rule = (result, name) => result.rules.find((r) => r.rule === `mesh.${name}`);
const regions = (result) => result.rules.flatMap((r) => r.findings.map((f) => [f.key, f.text, f.location.at]));

for (const [name, faces, shells, volume, issue, gridEdges] of [
    ["intact", cube, 1, 1000],
    ["missing triangle", missing, 1, null, "border"],
    ["flipped triangle", cube.with(2, cube[2].toReversed()), 1, null, "winding"],
    ["inside out", cube.map((f) => f.toReversed()), 1, null, "nesting"],
    ["shared edge", [...cube, ...edge], 1, null, "junction"],
    ["shared edge, interleaved", cube.flatMap((f, i) => [f, edge[i]]), 1, null, "junction"],
    ["shared vertex", [...cube, ...shifted([10, 10, 10])], 2, null, "pinch"],
    ["125 mm³ overlap", [...cube, ...shifted([5, 5, 5])], 2, null, "intersection"],
    ["cavity", hollowCube(), 2, 4416],
    ["embedded body", [...box(...CUBE.outer), ...box(...CUBE.cavity)], 2, null, "nesting"],
    ["2e-6 split", split(2e-6, 3, 1), 1, null, "border", 0],
    ["4.9e-6 split", split(4.9e-6, 0, 0), 1, null, "border", 0],
    ["5.1e-6 split", split(5.1e-6, 0, 0), 1, null, "border", 4],
    ["1e-4 split", split(1e-4, 3, 1), 1, null, "border", 4],
]) {
    test(`mesh integrity: ${name}, independent of triangle order`, () => {
        const a = inspect(faces);
        const b = inspect(faces.toReversed());
        assert.deepEqual(a.exact, b.exact);
        assert.deepEqual(regions(a), regions(b));
        assert.equal(a.exact.shells, shells);
        const index = buildIndex(parseStl(binaryStl(faces)).positions);
        const result = extents({ index }, { material: "pla" });
        assert.equal(result.shells, shells);
        assert.equal(result.volumeMm3, volume);
        if (issue) {
            assert.equal(result.mass, null);
            assert.equal(result.centroidMm, null);
            assert.ok(result.volumeReason);
            const found = rule(a, issue).findings;
            assert.equal(found.length, 1);
            if (issue === "junction") assert.equal(found[0].location.faces.length, 4);
            if (issue === "pinch") assert.equal(found[0].observed.fans, 2);
            if (issue === "winding") assert.equal(found[0].observed.edges, 3);
            if (issue === "nesting") assert.equal(found[0].observed.role, shells === 1 ? "reversed" : "embedded");
            if (gridEdges !== undefined) {
                assert.equal(regions(a).length, 1);
                assert.ok(found[0].observed.intersectingPairs > 0);
                assert.equal(a.grid.openEdges, gridEdges);
                assert.equal(a.exact.vertices, 9);
                assert.equal(a.exact.openEdges, 4);
                assert.equal(found[0].location.edges.length, 4);
            }
        } else {
            assert.ok(Math.abs(result.mass.grams - volume * 0.00124) < 0.001);
            assert.deepEqual(regions(a), []);
        }
    });
}

test("a split corner does not hide an independent overlap", () => {
    const result = inspect([...split(1e-4, 3, 1), ...shifted([5, 5, 5])]);
    assert.equal(rule(result, "border").findings.length, 1);
    assert.equal(rule(result, "intersection").findings.length, 1);
});

test("bounds a hole as a loop; keeps ASCII corners distinct even at the same Float32 position", () => {
    const [{ observed }] = rule(inspect(missing), "border").findings;
    assert.equal(observed.loop, true);
    assert.equal(observed.edges, 3);
    assert.equal(observed.perimeterMm, 20 + Math.hypot(10, 10));
    assert.equal(observed.spanMm, Math.hypot(10, 10));
    const mesh = parseStl(asciiStl(split(1e-8, 3, 1)));
    const a = checkIntegrity(mesh.positions, mesh);
    assert.equal(a.grid.openEdges, 0);
    assert.equal(a.exact.openEdges, 4);
    assert.ok(rule(a, "border").findings[0].location.edges.flat().some(([x]) => x === 10 + 1e-8));
});

test("separates exact zero areas, threshold risks and both duplicate orientations", () => {
    const a = inspect([
        [[0, 0, 0], [0, 0, 0], [1, 0, 0]],
        [[0, 0, 0], [1, 0, 0], [2, 0, 0]],
        [[0, 0, 0], [1, 0, 0], [0, 1e-9, 0]],
    ]);
    assert.deepEqual(rule(a, "degenerate").findings[0].observed, { repeatedCorners: 1, collinear: 1, areaMm2: 0 });
    assert.equal(rule(a, "degenerate").observed.zeroAreaFaces, 2);
    assert.equal(rule(a, "small").observed.nonzeroFacesBelowThreshold, 1);
    const b = inspect([...cube, cube[1], cube[0].toReversed()]);
    assert.deepEqual(rule(b, "duplicate").findings[0].observed, { same: 1, reversed: 1 });
});

test("ignores shared boundaries but detects coplanar folds and a crossing beyond a shared vertex", () => {
    const first = [[0, 0, 0], [4, 0, 0], [0, 4, 0]];
    const hits = (other) => rule(inspect([first, other]), "intersection").findings.length;
    assert.equal(hits([first[1], first[0], [3, -1, 0]]), 0);
    assert.equal(hits([first[1], first[0], [3, 1, 0]]), 1);
    assert.equal(hits([first[0], [1, 1, 1], [1, 1, -1]]), 1);
    assert.equal(hits([first[0], [-1, 1, 1], [-1, 1, -1]]), 0);
});

test("an island inside a cavity adds its volume back; pending checks withhold it", () => {
    const faces = [...hollowCube(), ...box([4, 4, 4], [6, 6, 6])];
    const a = inspect(faces);
    assert.equal(Math.round(a.solid.volumeMm3), 4424);
    assert.deepEqual(rule(a, "components").observed.components.map((s) => s.role), ["solid", "cavity", "island"]);
    const pending = inspect(faces, { deep: false });
    assert.equal(pending.solid.volumeMm3, null);
    assert.equal(rule(pending, "intersection").status, "pending");
    assert.equal(pending.solid.reason, "Pending");
    assert.deepEqual(compareAnalysis(pending, a, true).incomplete, ["mesh.intersection", "mesh.nesting"]);
});

test("matches regions by geometry, not face ids, and separates disjoint changes", () => {
    const old = inspect(missing);
    const same = compareAnalysis(old, inspect(missing.toReversed()), true);
    assert.equal(same.remaining.length, 1);
    assert.notEqual(same.remaining[0].a, same.remaining[0].b);
    assert.equal(compareAnalysis(old, inspect(cube), false).unverified.length, 1);
    const opposite = compareAnalysis(old, inspect(cube.slice(1)), true);
    assert.equal(opposite.resolved.length, 1);
    assert.equal(opposite.new.length, 1);
    assert.equal(compareAnalysis(old, inspect(cube.toSpliced(3, 1)), true).unverified.length, 2);
});

test("candidate and intersection limits keep the pairs already located", () => {
    const faces = Array.from({ length: 317 }, (_, i) => [[i / 2000, 0, 0], [1, 0, 0], [0, 1, 0]]);
    const index = buildIndex(parseStl(binaryStl(faces)).positions);
    const partial = intersections(index, 3, 10);
    assert.equal(partial.reason, "Face pair limit reached");
    assert.equal(partial.pairs.length, 3);
    const a = inspect(faces);
    const r = rule(a, "intersection");
    assert.equal(r.status, "interrupted");
    assert.equal(r.findings[0].observed.pairs, 50000);
    assert.equal(r.category, "defect");
    assert.equal(rule(inspect(faces, { retry: true }), "intersection").coverage.intersectingPairs, 50086);
    assert.equal(a.solid.volumeMm3, null);
});

test("large sets retain deterministic regions, retry completes and partial comparisons stay unverified", () => {
    const faces = Array.from({ length: 2049 }, (_, i) => [[i, 0, 0], [i + 0.5, 0, 0], [i, 1, 0]]);
    const a = inspect(faces);
    assert.equal(rule(a, "border").status, "interrupted");
    assert.deepEqual(regions(a), regions(inspect(faces.toReversed())));
    const b = inspect(faces, { retry: true });
    assert.equal(rule(b, "border").findings.length, faces.length);
    const changes = compareAnalysis(a, b, true);
    assert.equal(changes.unverified.length, 2048 + 2049);
    assert.deepEqual(changes.new, []);
});

test("an oversized mesh is interrupted before indexing and never reports volume", () => {
    const result = checkIntegrity({ length: (MAX_FACES + 1) * 9 }, { inputHash: "oversize" });
    assert.equal(rule(result, "components").status, "interrupted");
    assert.equal(result.solid.reason, "Mesh integrity limit exceeded (1,048,576 faces)");
    assert.equal(result.solid.volumeMm3, null);
});

test("readable trailing bytes have explicit coverage and withhold volume", () => {
    const b = inspect(cube, { trailingBytes: 4 });
    assert.deepEqual(rule(b, "file").findings[0].location, { byteOffset: 684 });
    assert.equal(b.solid.reason, "Trailing data");
});
