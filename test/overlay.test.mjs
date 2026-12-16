// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { box, hollowCube, pin, tube } from "../fixtures/analytic.mjs";
import { classifyOverlay } from "../com.github.copilot/extensions/print-review/lib/overlay.mjs";
import { MeshIndex } from "../com.github.copilot/extensions/print-review/lib/mesh.mjs";

const mesh = (faces) => Float64Array.from(faces.flat(2));
const cube = box([0, 0, 0], [10, 10, 10]);
const block = (min, max) => box([min, min, min], [max, max, max]);

function compare(a, b, volumes) {
    const result = classifyOverlay(mesh(a), mesh(b));
    assert.equal(result.status, "completed", result.reason);
    const regions = Object.values(result.regions);
    volumes.forEach((expected, i) => {
        assert.ok(Math.abs(regions[i].volumeMm3 - expected) < 1e-8, `${regions[i].volumeMm3} vs ${expected}`);
        assert.equal(regions[i].positions.length === 0, expected === 0);
    });
    return regions.map(({ positions }) => positions.length && new MeshIndex(positions));
}

test("partial overlap splits shared faces, including opposite diagonals, and swaps only the differences", () => {
    const second = box([5, 0, 0], [20, 10, 10]);
    for (const swap of [false, true]) {
        const [a, b, both] = swap ? compare(second, cube, [1000, 500, 500]) : compare(cube, second, [500, 1000, 500]);
        const intervals = [a, b, both].map((m) => m.raycastAll([-1, 4, 6], [1, 0, 0]).map((h) => [h.t - 1, h.sign]));
        assert.deepEqual(intervals[+swap], [[0, -1], [5, 1]]);
        assert.deepEqual(intervals[1 - swap], [[10, -1], [20, 1]]);
        assert.deepEqual(intervals[2], [[5, -1], [10, 1]]);
    }
    compare(cube, cube.map((t) => t.map(([x, y, z]) => [10 - x, y, z]).reverse()), [0, 0, 1000]);
    compare(cube, box([10, 2, 2], [15, 8, 8]), [1000, 180, 0]);
});

test("an enclosed solid leaves a cavity in the shell and appears once as shared material", () => {
    const inside = block(1, 9);
    const [, shell, both] = compare(inside, cube, [0, 488, 512]);
    assert.deepEqual(shell.raycastAll([2, 4, -1], [0, 0, 1]).map((h) => h.t), [1, 2, 10, 11]);
    assert.deepEqual(both.raycastAll([2, 4, -1], [0, 0, 1]).map((h) => h.t), [2, 10]);
    compare(cube, inside, [488, 0, 512]);
});

test("aligned islands, cavities and through holes do not create shared material across air", () => {
    compare(hollowCube(), block(5, 15), [4416, 1000, 0]);
    const stack = [...cube, ...box([0, 0, 14], [10, 10, 24])];
    compare(stack, box([1, 1, 10.000002], [9, 9, 13]), [2000, 64 * 2.999998, 0]);
    const { regions } = classifyOverlay(mesh(pin()), mesh(tube()));
    assert.equal(regions.both.positions.length, 0);
});

test("cutting a cavity obliquely conserves both source volumes", () => {
    const skew = cube.map((face) => face.map(([x, y, z]) => [x + y / 3, y, z]));
    const { regions: { a, b, both } } = classifyOverlay(mesh(hollowCube()), mesh(skew));
    assert.ok(both.volumeMm3 > 0 && both.volumeMm3 < 1000);
    assert.ok(Math.abs(a.volumeMm3 + both.volumeMm3 - 4416) < 1e-8);
    assert.ok(Math.abs(b.volumeMm3 + both.volumeMm3 - 1000) < 1e-8);
});

test("retriangulating a binary sloping wall at a different height leaves no exclusive skin", () => {
    const prism = (height) => Float32Array.from(box([0, 0, 0], [10, 10, height]).map((face) =>
        face.map(([x, y, z]) => [x + 0.123464 * y, y + 0.127892 * z, z - 0.654242 * x])).flat(2));
    const section = 100 * (1 - 0.123464 * 0.127892 * 0.654242);
    const { regions: { a, b, both } } = classifyOverlay(prism(10), prism(2));
    assert.equal(b.positions.length, 0);
    assert.ok(Math.abs(a.volumeMm3 - 8 * section) < 0.0001);
    assert.ok(Math.abs(both.volumeMm3 - 2 * section) < 0.0001);
});

test("one representable step is still a real gap, overlap or extension", () => {
    const solid = (x, end) => Float32Array.from(box([x, 0, 0], [end, 10, 10]).flat(2));
    const a = solid(0, 128);
    const below = 2 ** -17, above = 2 ** -16;
    const gap = classifyOverlay(a, solid(128 + above, 140));
    assert.equal(gap.regions.both.positions.length, 0);
    const overlap = classifyOverlay(a, solid(128 - below, 140));
    assert.ok(Math.abs(overlap.regions.both.volumeMm3 - 100 * below) < 1e-10);
    const extension = classifyOverlay(a, solid(0, 128 + above));
    assert.ok(Math.abs(extension.regions.b.volumeMm3 - 100 * above) < 1e-10);
    assert.equal(extension.regions.a.positions.length, 0);
});
