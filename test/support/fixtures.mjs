// SPDX-License-Identifier: AGPL-3.0-or-later
// Analytic mesh fixtures written as binary or ASCII STL.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Axis-aligned box from min to max as 12 outward-facing triangles.
export function boxTriangles(min = [0, 0, 0], max = [10, 10, 10]) {
    const [x0, y0, z0] = min;
    const [x1, y1, z1] = max;
    const v = [
        [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
        [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
    ];
    const faces = [
        [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
        [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5],
        [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7],
    ];
    return faces.map((f) => f.map((i) => v[i]));
}

export function binaryStl(triangles) {
    const buffer = Buffer.alloc(84 + triangles.length * 50);
    buffer.write("fixture", 0, "latin1");
    buffer.writeUInt32LE(triangles.length, 80);
    triangles.forEach((tri, i) => {
        const base = 84 + i * 50 + 12;
        tri.flat().forEach((value, k) => buffer.writeFloatLE(value, base + k * 4));
    });
    return buffer;
}

export function asciiStl(triangles) {
    const facets = triangles.map((tri) => [
        "facet normal 0 0 0", " outer loop",
        ...tri.map((p) => `  vertex ${p.join(" ")}`),
        " endloop", "endfacet",
    ].join("\n"));
    return Buffer.from(`solid fixture\n${facets.join("\n")}\nendsolid fixture\n`, "latin1");
}

export function tempDir(t) {
    const dir = mkdtempSync(path.join(tmpdir(), "print-review-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}
