// SPDX-License-Identifier: MIT
// Build oriented boundaries for A minus B, B minus A and the intersection. The
// caller checks both solids first. Nothing here depends on the camera or cut.
import { MeshIndex, add, sub, scale, dot, cross, normalize, length } from "./mesh.mjs";
import { MAX_FACES } from "./integrity.mjs";

// Cold worker measurements: docs/development.md, Geometry Overlay.
const MAX_WORK = 10_000_000;
const FLOAT_EPSILON = 2 ** -23;

class Interrupted extends Error {}

function* candidates(triangle, { box, left, start, count, order }) {
    const low = [], high = [];
    for (let k = 0; k < 3; k++) {
        low.push(Math.min(triangle[0][k], triangle[1][k], triangle[2][k]));
        high.push(Math.max(triangle[0][k], triangle[1][k], triangle[2][k]));
    }
    const stack = [0];
    while (stack.length) {
        const node = stack.pop();
        if (low.some((v, k) => v > box[node * 6 + k + 3] || high[k] < box[node * 6 + k])) continue;
        if (left[node] >= 0) stack.push(left[node], left[node] + 1);
        else for (let j = start[node]; j < start[node] + count[node]; j++) yield order[j];
    }
}

function offsets(points, origin, normal, error) {
    return points.map((p) => {
        const d = dot(sub(p, origin), normal);
        return Math.abs(d) <= error ? 0 : d;
    });
}

// The same planar wall triangulated differently can round in opposite
// directions in two binary files. Project one Float32 ULP onto its normal.
function precision([a, b, c], normal, error) {
    // An axis-aligned face has a single, exactly comparable stored coordinate.
    if (normal.filter(Boolean).length === 1) return error;
    const resolution = normal.reduce((sum, v, k) =>
        sum + Math.abs(v) * 2 ** (Math.floor(Math.log2(Math.max(Math.abs(a[k]), Math.abs(b[k]), Math.abs(c[k])))) - 23), 0);
    return Math.max(error, resolution - error);
}

function chord(points, distances, positive, negative) {
    const ends = [];
    for (let i = 0; i < points.length; i++) {
        const j = (i + 1) % points.length;
        const p = points[i], d = distances[i];
        if (d >= 0) positive?.push(p);
        if (d <= 0) negative?.push(p);
        if (d === 0) ends.push(p);
        if (d * distances[j] < 0) {
            const at = add(p, scale(sub(points[j], p), d / (d - distances[j])));
            ends.push(at);
            positive?.push(at);
            negative?.push(at);
        }
    }
    return ends;
}

// A triangle can meet many disjoint walls. Split only pieces reached by the
// actual intersection segment, not every piece crossed by its infinite line.
function partition(triangle, normal, other, error, tolerance, coverage) {
    const pieces = [triangle];
    for (const index of candidates(triangle, other.bvh)) {
        if (++coverage.work > coverage.workLimit) throw new Interrupted("Face pair limit reached");
        const face = other.triangle(index);
        const d = offsets(face, triangle[0], normal, error);
        // For two rounded endpoints the opposite wall can end just short
        // of this plane. Split at its full edge, not just a point of contact.
        if (tolerance > error && d.filter((x) => Math.abs(x) <= 2 * tolerance).length === 2) {
            for (let k = 0; k < 3; k++) if (Math.abs(d[k]) <= 2 * tolerance) d[k] = 0;
        }
        if (d.every((x) => !x) || d.every((x) => x > 0) || d.every((x) => x < 0)) continue;
        const [p, q] = chord(face, d);
        if (!q) continue;
        const axis = sub(q, p);
        const span = dot(axis, axis);
        const n = other.normal(index);
        const opposite = tolerance > error ? precision(face, n, error) : error;
        for (let i = pieces.length - 1; i >= 0; i--) {
            if (++coverage.work > coverage.workLimit) throw new Interrupted("Face pair limit reached");
            const distances = offsets(pieces[i], face[0], n, error);
            // Require material on both sides, but interpolate the crossing
            // with the original distances, not a quantized position.
            if (!distances.some((x) => x < -opposite) || !distances.some((x) => x > opposite)) continue;
            const positive = [], negative = [];
            const line = chord(pieces[i], distances, positive, negative).map((v) => dot(sub(v, p), axis));
            if (line.every((x) => x <= 0) || line.every((x) => x >= span)) continue;
            pieces[i] = positive;
            pieces.push(negative);
        }
    }
    return pieces;
}

// The centroid is interior to a convex piece. A ray starting inside an
// oriented solid exits first, including when the next face bounds a cavity.
function classify(piece, normal, other, error, tolerance) {
    const center = scale(piece.reduce(add), 1 / piece.length);
    // Skew away from axis-aligned edges while keeping the ray outward.
    const ray = add(normal, [Math.SQRT2 / 4, Math.sqrt(3) / 4, Math.sqrt(5) / 4]);
    const hit = other.raycast(center, ray, { tmin: -error });
    if (hit && hit.t <= error) return dot(other.normal(hit.tri), normal) > 0 ? "coincident" : "outside";
    // Check along the normal, never welding opposite skins across air.
    if (tolerance > error) {
        const range = { tmin: -error, tmax: tolerance };
        const near = other.raycast(center, normal, range) ?? other.raycast(center, scale(normal, -1), range);
        if (near && dot(normal, other.normal(near.tri)) > 1 - FLOAT_EPSILON) return "coincident";
    }
    return hit && dot(other.normal(hit.tri), ray) > 0 ? "inside" : "outside";
}

function region(coverage) {
    let data = new Float32Array(0);
    let size = 0, volume = 0, area = 0;
    let origin;
    let flux = [0, 0, 0];
    return {
        append(poly, reverse = false) {
            const a = poly[0];
            for (let i = 1; i + 1 < poly.length; i++) {
                const b = poly[reverse ? i + 1 : i], c = poly[reverse ? i : i + 1];
                const n = cross(sub(b, a), sub(c, a));
                const magnitude = length(n);
                if (!magnitude) continue;
                if (++coverage.faces > coverage.faceLimit) throw new Interrupted("Overlay face limit reached");
                if (size === data.length) {
                    const next = new Float32Array(Math.max(9, size * 2));
                    next.set(data);
                    data = next;
                }
                origin ??= a;
                area += magnitude;
                flux = add(flux, n);
                volume += dot(sub(a, origin), n) / 6;
                data.set(a, size);
                data.set(b, size + 3);
                data.set(c, size + 6);
                size += 9;
            }
        },
        finish() {
            // Integrated oriented area cancels over a closed boundary. Don't
            // publish a partial solid if numerical classification broke it.
            if (size && (!(volume > 0) || length(flux) > area * FLOAT_EPSILON)) return null;
            return { positions: data.slice(0, size), volumeMm3: volume };
        },
    };
}

function boundary(source, target, mine, theirs, both, sharedFaces, coverage, binary) {
    const other = new MeshIndex(target, { exact: true });
    for (let i = 0; i < source.length; i += 9) {
        const triangle = [0, 3, 6].map((k) => [source[i + k], source[i + k + 1], source[i + k + 2]]);
        const [a, b, c] = triangle;
        const normal = normalize(cross(sub(b, a), sub(c, a)));
        const error = 32 * Number.EPSILON * Math.max(length(a), length(b), length(c));
        const tolerance = binary ? precision(triangle, normal, error) : error;
        for (const piece of partition(triangle, normal, other, error, tolerance, coverage)) {
            const where = classify(piece, normal, other, error, tolerance);
            if (where === "outside") mine.append(piece);
            else if (where === "coincident") {
                if (sharedFaces) both.append(piece);
            } else {
                // An inside face is a wall of the intersection and, reversed,
                // the boundary of the void left in the opposite difference.
                both.append(piece);
                theirs.append(piece, true);
            }
        }
    }
}

function regionsFor(a, b, coverage, binary) {
    const left = region(coverage), right = region(coverage), both = region(coverage);
    boundary(a, b, left, right, both, true, coverage, binary);
    boundary(b, a, right, left, both, false, coverage, binary);
    const regions = { a: left.finish(), b: right.finish(), both: both.finish() };
    return Object.values(regions).includes(null) ? null : regions;
}

export function classifyOverlay(a, b, { retry = false } = {}) {
    const budget = retry ? 2 : 1;
    const coverage = { work: 0, workLimit: MAX_WORK * budget, faces: 0, faceLimit: MAX_FACES * budget };
    const binary = a instanceof Float32Array && b instanceof Float32Array;
    try {
        let regions = regionsFor(a, b, coverage, binary);
        // Far from the origin an ULP can span a real intersection. In that
        // case rebuild from the stored coordinates within the same budget.
        if (!regions && binary) {
            coverage.exactPass = true;
            regions = regionsFor(a, b, coverage, false);
        }
        if (!regions) return { status: "unavailable", reason: "Inconsistent region boundary", coverage };
        return { status: "completed", regions, coverage };
    } catch (error) {
        if (!(error instanceof Interrupted)) throw error;
        return { status: "interrupted", reason: error.message, coverage };
    }
}
