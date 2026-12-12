// SPDX-License-Identifier: AGPL-3.0-or-later
// STL parsing, bounds and cross-section statistics (binary and ASCII).

const AXES = { x: 0, y: 1, z: 2 };

export function parseStl(buffer) {
    if (buffer.length >= 84) {
        const count = buffer.readUInt32LE(80);
        if (84 + count * 50 === buffer.length) return parseBinary(buffer, count);
    }
    const head = buffer.subarray(0, Math.min(buffer.length, 512)).toString("latin1").trimStart();
    if (head.startsWith("solid")) {
        const parsed = parseAscii(buffer.toString("latin1"));
        if (parsed.triangles > 0) return parsed;
    }
    throw new Error("Not a recognizable STL: binary size does not match its triangle count and no ASCII facets were found");
}

function parseBinary(buffer, count) {
    const positions = new Float32Array(count * 9);
    for (let i = 0; i < count; i++) {
        const base = 84 + i * 50 + 12;
        for (let k = 0; k < 9; k++) positions[i * 9 + k] = buffer.readFloatLE(base + k * 4);
    }
    return finish(positions, "binary");
}

function parseAscii(text) {
    const values = [];
    const pattern = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g;
    let match;
    while ((match = pattern.exec(text)) !== null) {
        values.push(Number(match[1]), Number(match[2]), Number(match[3]));
    }
    if (values.length % 9 !== 0) throw new Error("ASCII STL vertex count is not a multiple of three");
    return finish(Float32Array.from(values), "ascii");
}

function finish(positions, format) {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < positions.length; i += 3) {
        for (let k = 0; k < 3; k++) {
            const v = positions[i + k];
            if (!Number.isFinite(v)) throw new Error("STL contains non-finite coordinates");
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

// Intersect every triangle with the plane `axis = position`. Vertices exactly on
// the plane count as above it, so shared edges are not emitted twice.
export function sectionStats(positions, axis, position) {
    const a = AXES[axis];
    const u = (a + 1) % 3;
    const v = (a + 2) % 3;
    let segments = 0;
    let length = 0;
    const lo = [Infinity, Infinity];
    const hi = [-Infinity, -Infinity];
    const point = (p, q, dp, dq) => {
        const t = dp / (dp - dq);
        return [positions[p + u] + t * (positions[q + u] - positions[p + u]),
            positions[p + v] + t * (positions[q + v] - positions[p + v])];
    };
    for (let i = 0; i < positions.length; i += 9) {
        const d = [positions[i + a] - position, positions[i + 3 + a] - position, positions[i + 6 + a] - position];
        const above = d.map((x) => x >= 0);
        if (above[0] === above[1] && above[1] === above[2]) continue;
        const hits = [];
        for (let e = 0; e < 3; e++) {
            const f = (e + 1) % 3;
            if (above[e] !== above[f]) hits.push(point(i + e * 3, i + f * 3, d[e], d[f]));
        }
        if (hits.length !== 2) continue;
        segments++;
        length += Math.hypot(hits[1][0] - hits[0][0], hits[1][1] - hits[0][1]);
        for (const h of hits) {
            for (let k = 0; k < 2; k++) {
                if (h[k] < lo[k]) lo[k] = h[k];
                if (h[k] > hi[k]) hi[k] = h[k];
            }
        }
    }
    const names = ["x", "y", "z"];
    return {
        segments,
        outlineLengthMm: round(length),
        outlineBoundsMm: segments ? {
            [names[u]]: [round(lo[0]), round(hi[0])],
            [names[v]]: [round(lo[1]), round(hi[1])],
        } : null,
    };
}

export { AXES };
