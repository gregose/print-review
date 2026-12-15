// SPDX-License-Identifier: MIT
// STL parsing, bounds and cross-section statistics (binary and ASCII).

const AXES = { x: 0, y: 1, z: 2 };

function invalid(message, location, observed) {
    throw Object.assign(new Error(message), { location, observed });
}

export function parseStl(buffer) {
    if (!buffer.length) throw new Error("Empty STL file (0 bytes)");
    const head = buffer.subarray(0, 512).toString("latin1").trimStart();
    if (buffer.length >= 84) {
        const count = buffer.readUInt32LE(80);
        const expected = 84 + count * 50;
        if (expected === buffer.length || head.includes("\0") || !/^solid\b/i.test(head)) {
            if (expected > buffer.length) invalid(`Binary STL: ${count} triangles require ${expected} bytes, found ${buffer.length}`,
                { byteOffset: 80 }, { declaredTriangles: count, expectedBytes: expected, completeTriangles: Math.floor((buffer.length - 84) / 50) });
            return { ...parseBinary(buffer, count), trailingBytes: buffer.length - expected };
        }
    }
    if (/^solid\b/i.test(head)) return parseAscii(buffer.toString("latin1"));
    throw new Error(`Not a recognizable STL: ${buffer.length} bytes, expected a binary header (84 bytes) or ASCII solid`);
}

function parseBinary(buffer, count) {
    const positions = new Float32Array(count * 9);
    for (let i = 0; i < count; i++) {
        const base = 84 + i * 50 + 12;
        for (let k = base - 12; k < base; k += 4) {
            if (!Number.isFinite(buffer.readFloatLE(k))) invalid(`STL contains a non-finite normal at byte ${k}`, { byteOffset: k, faces: [i] });
        }
        for (let k = 0; k < 9; k++) positions[i * 9 + k] = buffer.readFloatLE(base + k * 4);
    }
    return finish(positions, "binary");
}

function parseAscii(text) {
    const values = [];
    const sequence = ["solid", "facet normal", "outer loop", "vertex", "vertex", "vertex", "endloop", "endfacet"];
    const decimal = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
    let step = 0;
    let line = 0;
    for (const [raw] of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
        if (!raw) break;
        line++;
        const row = raw.trim().replace(/\s+/g, " ").toLowerCase();
        if (!row) continue;
        if (step === 1 && /^endsolid\b/.test(row)) {
            step = 0;
            continue;
        }
        const want = sequence[step];
        if (want === "vertex" || want === "facet normal") {
            const fields = row.slice(want.length + 1).split(" ");
            if (!row.startsWith(`${want} `) || fields.length !== 3) invalid(`ASCII STL line ${line}: expected ${want} and three numbers`, { line });
            for (const field of fields) {
                const value = Number(field);
                if (!decimal.test(field) || !Number.isFinite(Math.fround(value))) invalid(`ASCII STL line ${line}: invalid or non-finite value`, { line });
                if (want === "vertex") values.push(value);
            }
        } else if (step === 0 ? !/^solid\b/.test(row) : row !== want) {
            invalid(`ASCII STL line ${line}: ${step === 0 ? "trailing data" : `expected ${want}`}`, { line });
        }
        step = step === 7 ? 1 : step + 1;
    }
    if (step) invalid(`ASCII STL ended before ${step === 1 ? "endsolid" : sequence[step]}`, { line });
    const mesh = finish(Float32Array.from(values), "ascii");
    if (values.some((v, i) => v !== mesh.positions[i])) mesh.exactPositions = Float64Array.from(values);
    return mesh;
}

function finish(positions, format) {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < positions.length; i += 3) {
        for (let k = 0; k < 3; k++) {
            const v = positions[i + k];
            if (!Number.isFinite(v)) invalid(`STL contains non-finite coordinates in facet ${Math.floor(i / 9) + 1}`, { faces: [Math.floor(i / 9)] });
            if (v < min[k]) min[k] = v;
            if (v > max[k]) max[k] = v;
        }
    }
    if (positions.length === 0) throw new Error("STL contains no triangles");
    return { positions, format, triangles: positions.length / 9, bounds: { min, max } };
}

export function round(value, digits = 3) {
    const f = 10 ** digits;
    return Math.round(value * f) / f;
}

export function describeBounds(bounds) {
    return {
        min: bounds.min.map((v) => round(v)),
        max: bounds.max.map((v) => round(v)),
        size: bounds.max.map((v, k) => round(v - bounds.min[k])),
    };
}

// A linked tilted section uses print height: bed Z = normal dot model point + offset.
export function sectionCoordinate(vertices, i, axis, plane) {
    if (!plane) return vertices[i + axis];
    const n = plane.normal;
    return n[0] * vertices[i] + n[1] * vertices[i + 1] + n[2] * vertices[i + 2] + plane.offset;
}

// Intersect every triangle with the plane `axis = position`. Vertices exactly on
// the plane count as above it, so shared edges are not emitted twice.
export function sectionStats(positions, axis, position, plane) {
    const a = AXES[axis];
    const u = (a + 1) % 3;
    const v = (a + 2) % 3;
    let segments = 0;
    let length = 0;
    const dims = plane ? [0, 1, 2] : [u, v];
    const lo = dims.map(() => Infinity);
    const hi = dims.map(() => -Infinity);
    const distance = (i) => sectionCoordinate(positions, i, a, plane) - position;
    const point = (p, q, dp, dq) => {
        const t = dp / (dp - dq);
        return dims.map((k) => positions[p + k] + t * (positions[q + k] - positions[p + k]));
    };
    for (let i = 0; i < positions.length; i += 9) {
        const d = [distance(i), distance(i + 3), distance(i + 6)];
        const above = d.map((x) => x >= 0);
        if (above[0] === above[1] && above[1] === above[2]) continue;
        const hits = [];
        for (let e = 0; e < 3; e++) {
            const f = (e + 1) % 3;
            if (above[e] !== above[f]) hits.push(point(i + e * 3, i + f * 3, d[e], d[f]));
        }
        if (hits.length !== 2) continue;
        segments++;
        length += Math.hypot(hits[1][0] - hits[0][0], hits[1][1] - hits[0][1], plane ? hits[1][2] - hits[0][2] : 0);
        for (const h of hits) {
            for (let k = 0; k < dims.length; k++) {
                if (h[k] < lo[k]) lo[k] = h[k];
                if (h[k] > hi[k]) hi[k] = h[k];
            }
        }
    }
    const names = ["x", "y", "z"];
    return {
        segments,
        outlineLengthMm: round(length),
        outlineBoundsMm: segments ? Object.fromEntries(dims.map((k, i) => [names[k], [round(lo[i]), round(hi[i])]])) : null,
    };
}

export { AXES };
