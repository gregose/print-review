// SPDX-License-Identifier: MIT
import { sub, dot, cross, length } from "./mesh.mjs";

// Roundoff on the local scalar triple product, independent of the measurement grid.
function side(n, v) {
    const value = dot(n, v);
    const error = 16 * Number.EPSILON * (Math.abs(n[0] * v[0]) + Math.abs(n[1] * v[1]) + Math.abs(n[2] * v[2]));
    return Math.abs(value) <= error ? 0 : value;
}

function coplanar(a, b, normal, shared) {
    // Each edge bounds a half-plane. A supporting edge with contact only along
    // the common boundary is normal triangulation, not a folded face.
    for (const [p, q] of [[a, b], [b, a]]) {
        for (let i = 0; i < 3; i++) {
            const axis = cross(normal, sub(p[(i + 1) % 3], p[i]));
            const sign = Math.sign(dot(axis, sub(p[(i + 2) % 3], p[i])));
            const high = Math.max(...q.map((v) => sign * side(axis, sub(v, p[i]))));
            if (high < 0 || (high === 0 && shared)) return false;
        }
    }
    return true;
}

function interval(points, distances, origin, axis) {
    const values = [];
    for (let i = 0; i < 3; i++) {
        const j = (i + 1) % 3;
        const a = points[i][axis] - origin;
        if (!distances[i]) values.push(a);
        else if (distances[i] * distances[j] < 0) {
            values.push(a + (points[j][axis] - points[i][axis]) * (distances[i] / (distances[i] - distances[j])));
        }
    }
    return [Math.min(...values), Math.max(...values)];
}

function intersects(index, i, j) {
    if (!index.A[i] || !index.A[j]) return false;
    const { T, V } = index;
    for (let k = 0; k < 3; k++) {
        const a = V[T[i * 3] * 3 + k], b = V[T[i * 3 + 1] * 3 + k], c = V[T[i * 3 + 2] * 3 + k];
        const d = V[T[j * 3] * 3 + k], e = V[T[j * 3 + 1] * 3 + k], f = V[T[j * 3 + 2] * 3 + k];
        if (Math.max(a, b, c) < Math.min(d, e, f) || Math.max(d, e, f) < Math.min(a, b, c)) return false;
    }
    let shared = 0;
    for (let k = i * 3; k < i * 3 + 3; k++) {
        if (T[k] === T[3 * j] || T[k] === T[3 * j + 1] || T[k] === T[3 * j + 2]) shared++;
    }
    if (shared === 3) return false; // duplicate rule
    const a = index.triangle(i), b = index.triangle(j);
    const n = index.normal(i), m = index.normal(j);
    const distance = (p, q, normal) => q.some((v) => p.every((x, k) => x === v[k])) ? 0 : side(normal, sub(p, q[0]));
    const da = a.map((p) => distance(p, b, m));
    const db = b.map((p) => distance(p, a, n));
    if (Math.min(...da) > 0 || Math.max(...da) < 0 || Math.min(...db) > 0 || Math.max(...db) < 0) return false;
    if (da.every((d) => !d) && db.every((d) => !d)) return coplanar(a, b, n, shared);
    if (shared === 2) return false;
    // Cut each face by the other's plane and compare intervals on their common line.
    const direction = cross(n, m).map(Math.abs);
    const axis = direction.indexOf(Math.max(...direction));
    const origin = Math.min(...a.map((v) => v[axis]), ...b.map((v) => v[axis]));
    const x = interval(a, da, origin, axis), y = interval(b, db, origin, axis);
    const overlap = Math.min(x[1], y[1]) - Math.max(x[0], y[0]);
    return shared ? overlap > 0 : overlap >= 0;
}

export function intersections(index, limit, hitLimit) {
    const { box, left, count, order, start } = index.bvh;
    const stack = [[0, 0]];
    const pairs = [];
    let tested = 0;
    while (stack.length) {
        const [a, b] = stack.pop();
        if (a === b && left[a] >= 0) {
            const l = left[a];
            stack.push([l, l], [l, l + 1], [l + 1, l + 1]);
            continue;
        }
        if ([0, 1, 2].some((k) => box[a * 6 + k] > box[b * 6 + k + 3] || box[b * 6 + k] > box[a * 6 + k + 3])) continue;
        if (left[a] >= 0) stack.push([left[a], b], [left[a] + 1, b]);
        else if (left[b] >= 0) stack.push([a, left[b]], [a, left[b] + 1]);
        else for (let i = start[a]; i < start[a] + count[a]; i++) {
            for (let j = a === b ? i + 1 : start[b]; j < start[b] + count[b]; j++) {
                if (tested >= limit) return { tested, pairs, reason: "Face pair limit reached" };
                if (pairs.length >= hitLimit) return { tested, pairs, reason: "Intersection limit reached" };
                tested++;
                if (intersects(index, order[i], order[j])) pairs.push([order[i], order[j]]);
            }
        }
    }
    return { tested, pairs };
}

// Closed, mutually disjoint surfaces only. A point on one shell is either
// wholly inside or outside another. Solid angle avoids ambiguous edge ray hits.
function contains(index, shell, point) {
    let sum = 0;
    for (const t of shell.faces) {
        const [a, b, c] = index.triangle(t).map((v) => sub(v, point));
        const x = length(a), y = length(b), z = length(c);
        sum += 2 * Math.atan2(dot(a, cross(b, c)), x * y * z + dot(a, b) * z + dot(b, c) * x + dot(c, a) * y);
    }
    return Math.abs(sum) > 2 * Math.PI;
}

export function nesting(index, shells, limit, coverage) {
    coverage.work = 0;
    coverage.shellsChecked = 0;
    for (const s of shells) {
        let depth = 0;
        for (const other of shells) {
            if (coverage.work >= limit) return false;
            coverage.work++;
            if (s === other || s.min.some((x, k) => x < other.min[k] || s.max[k] > other.max[k])) continue;
            if (coverage.work + other.faces.length > limit) return false;
            coverage.work += other.faces.length;
            if (contains(index, other, index.vertex(index.T[s.faces[0] * 3]))) depth++;
        }
        s.depth = depth;
        coverage.shellsChecked++;
    }
    return true;
}
