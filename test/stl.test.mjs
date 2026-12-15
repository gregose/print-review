// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { parseStl, sectionStats, describeBounds } from "../com.github.copilot/extensions/print-review/lib/stl.mjs";
import { boxTriangles, binaryStl, asciiStl } from "./support/fixtures.mjs";

const box = boxTriangles([0, 0, 0], [20, 10, 5]);

test("parses binary and ASCII STL to the same mesh", () => {
    const binary = parseStl(binaryStl(box));
    const ascii = parseStl(asciiStl(box));
    assert.equal(binary.format, "binary");
    assert.equal(ascii.format, "ascii");
    assert.equal(binary.triangles, 12);
    assert.deepEqual(Array.from(binary.positions), Array.from(ascii.positions));
    assert.deepEqual(describeBounds(binary.bounds), { min: [0, 0, 0], max: [20, 10, 5], size: [20, 10, 5] });
});

test("binary STL whose header starts with solid is still read as binary", () => {
    const buffer = binaryStl(box);
    buffer.write("solid looks-ascii", 0, "latin1");
    assert.equal(parseStl(buffer).format, "binary");
});

test("rejects data that is not an STL", () => {
    assert.throws(() => parseStl(Buffer.from("hello world")), /Not a recognizable STL/);
    assert.throws(() => parseStl(Buffer.from("solid empty\nendsolid empty\n")), /no triangles/);
});

test("rejects non-finite coordinates", () => {
    const bad = boxTriangles();
    bad[0][0] = [Number.NaN, 0, 0];
    assert.throws(() => parseStl(binaryStl(bad)), /non-finite/);
});

test("file integrity distinguishes truncated, trailing, empty and malformed input", () => {
    const bytes = binaryStl(box);
    assert.throws(() => parseStl(bytes.subarray(0, -1)), /12 triangles require 684 bytes, found 683/);
    assert.equal(parseStl(Buffer.concat([bytes, Buffer.alloc(5)])).trailingBytes, 5);
    bytes.writeFloatLE(Infinity, 84);
    assert.throws(() => parseStl(bytes), /non-finite normal/);
    assert.throws(() => parseStl(Buffer.alloc(0)), /Empty/);
    assert.throws(() => parseStl(binaryStl([])), /no triangles/);
    const ascii = asciiStl(box).toString();
    assert.throws(() => parseStl(Buffer.from(ascii.replace("endloop", "vertex 1 2 3"))), /expected endloop/);
    assert.throws(() => parseStl(Buffer.from(ascii.replace("vertex 0", "vertex NaN"))), /non-finite/);
    assert.throws(() => parseStl(Buffer.from(`${ascii}extra`)), /trailing data/);
});

test("section through a box gives its perimeter and bounds", () => {
    const { positions } = parseStl(binaryStl(box));
    const z = sectionStats(positions, "z", 2.5);
    assert.equal(z.outlineLengthMm, 60);
    assert.deepEqual(z.outlineBoundsMm, { x: [0, 20], y: [0, 10] });
    const x = sectionStats(positions, "x", 7);
    assert.equal(x.outlineLengthMm, 30);
    assert.deepEqual(x.outlineBoundsMm, { y: [0, 10], z: [0, 5] });
});

test("section outside the mesh is empty", () => {
    const { positions } = parseStl(binaryStl(box));
    assert.deepEqual(sectionStats(positions, "z", 50), { segments: 0, outlineLengthMm: 0, outlineBoundsMm: null });
});
