// SPDX-License-Identifier: MIT
// Indexed triangle mesh built from STL triangle soup: welded vertices, triangle normals and
// areas, edge adjacency, feature edges, shells and a bounding volume hierarchy for ray casts,
// closest-point and mesh-to-mesh distance queries. All values are in model (export) millimetres.

export const GRID_MM = 1e-5;
export const apply = (m, p) => [
    m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
    m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
    m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
];
const WELD = 1e5; // round each axis independently, not a distance tolerance
const LEAF = 4;

export class MeshIndex {
    constructor(positions, { exact = false, spatial = true } = {}) {
        this.positions = positions;
        this.weld(positions, exact);
        this.triangleData();
        this.edgeData();
        this.shellData();
        if (spatial) this.buildBvh();
        this.featureCache = new Map();
    }

    weld(positions, exact) {
        const lookup = new Map();
        const coords = [];
        const tris = new Uint32Array(positions.length / 3);
        for (let i = 0; i < positions.length; i += 3) {
            const x = positions[i];
            const y = positions[i + 1];
            const z = positions[i + 2];
            const key = exact ? `${x},${y},${z}` : `${Math.round(x * WELD)},${Math.round(y * WELD)},${Math.round(z * WELD)}`;
            let id = lookup.get(key);
            if (id === undefined) {
                id = coords.length / 3;
                lookup.set(key, id);
                coords.push(x, y, z);
            } else if (x !== coords[id * 3] || y !== coords[id * 3 + 1] || z !== coords[id * 3 + 2]) this.gridMerged = true;
            tris[i / 3] = id;
        }
        this.V = Float64Array.from(coords);
        this.T = tris;
        this.vertexCount = coords.length / 3;
        this.triangleCount = tris.length / 3;
    }

    triangleData() {
        const { V, T, triangleCount: n } = this;
        this.N = new Float64Array(n * 3);
        this.A = new Float64Array(n);
        this.C = new Float64Array(n * 3);
        for (let t = 0; t < n; t++) {
            const a = T[t * 3] * 3;
            const b = T[t * 3 + 1] * 3;
            const c = T[t * 3 + 2] * 3;
            const ux = V[b] - V[a], uy = V[b + 1] - V[a + 1], uz = V[b + 2] - V[a + 2];
            const vx = V[c] - V[a], vy = V[c + 1] - V[a + 1], vz = V[c + 2] - V[a + 2];
            const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
            const len = Math.hypot(nx, ny, nz);
            this.A[t] = len / 2;
            if (len > 0) {
                this.N[t * 3] = nx / len;
                this.N[t * 3 + 1] = ny / len;
                this.N[t * 3 + 2] = nz / len;
            }
            for (let k = 0; k < 3; k++) this.C[t * 3 + k] = (V[a + k] + V[b + k] + V[c + k]) / 3;
        }
    }

    // Keep the common two-face path packed, with overflow only at non-manifold edges.
    edgeData() {
        const { T, triangleCount: n, vertexCount: nv } = this;
        const ids = new Map();
        const ev = [];
        const et = [];
        const count = [];
        this.extraFaces = new Map();
        this.triEdge = new Int32Array(n * 3);
        for (let t = 0; t < n; t++) {
            for (let e = 0; e < 3; e++) {
                const a = T[t * 3 + e];
                const b = T[t * 3 + ((e + 1) % 3)];
                if (a === b) {
                    this.triEdge[t * 3 + e] = -1;
                    continue;
                }
                const key = a < b ? a * nv + b : b * nv + a;
                let id = ids.get(key);
                if (id === undefined) {
                    id = count.length;
                    ids.set(key, id);
                    ev.push(Math.min(a, b), Math.max(a, b));
                    et.push(t, -1);
                    count.push(1);
                } else {
                    if (count[id] === 1) et[id * 2 + 1] = t;
                    else if (count[id] === 2) this.extraFaces.set(id, [t]);
                    else this.extraFaces.get(id).push(t);
                    count[id]++;
                }
                this.triEdge[t * 3 + e] = id;
            }
        }
        this.edgeIds = ids;
        this.EV = Uint32Array.from(ev);
        this.ET = Int32Array.from(et);
        this.edgeUse = Uint32Array.from(count);
        this.edgeCount = count.length;
        let boundary = 0;
        let nonManifold = 0;
        for (const c of count) {
            if (c === 1) boundary++;
            else if (c > 2) nonManifold++;
        }
        this.boundaryEdges = boundary;
        this.nonManifoldEdges = nonManifold;
    }

    edgeId(a, b) {
        const nv = this.vertexCount;
        return this.edgeIds.get(a < b ? a * nv + b : b * nv + a);
    }

    incident(e) {
        const a = this.ET[e * 2], b = this.ET[e * 2 + 1];
        return b < 0 ? [a] : [a, b, ...(this.extraFaces.get(e) ?? [])];
    }

    // Triangle across edge e of triangle t, or -1 for boundary and non-manifold edges.
    neighbor(t, e) {
        const id = this.triEdge[t * 3 + e];
        if (id < 0 || this.edgeUse[id] !== 2) return -1;
        const a = this.ET[id * 2];
        return a === t ? this.ET[id * 2 + 1] : a;
    }

    shellData() {
        const n = this.triangleCount;
        const parent = new Int32Array(n);
        for (let i = 0; i < n; i++) parent[i] = i;
        const find = (i) => {
            while (parent[i] !== i) {
                parent[i] = parent[parent[i]];
                i = parent[i];
            }
            return i;
        };
        for (let i = 0; i < this.triEdge.length; i++) {
            const edge = this.triEdge[i];
            if (edge < 0) continue;
            const ra = find(this.ET[edge * 2]);
            const rb = find(Math.floor(i / 3));
            if (ra !== rb) parent[ra] = rb;
        }
        const label = new Map();
        this.shell = new Int32Array(n);
        for (let t = 0; t < n; t++) {
            const r = find(t);
            if (!label.has(r)) label.set(r, label.size);
            this.shell[t] = label.get(r);
        }
        this.shellCount = label.size;
    }

    // Angle between the normals of the two triangles on an edge, in degrees; 180 for open or non-manifold edges.
    dihedral(edge) {
        if (this.edgeUse[edge] !== 2) return 180;
        const a = this.ET[edge * 2] * 3;
        const b = this.ET[edge * 2 + 1] * 3;
        const dot = this.N[a] * this.N[b] + this.N[a + 1] * this.N[b + 1] + this.N[a + 2] * this.N[b + 2];
        return (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI;
    }

    featureEdges(angleDeg = 30) {
        if (!this.featureCache.has(angleDeg)) {
            const list = [];
            for (let e = 0; e < this.edgeCount; e++) if (this.dihedral(e) >= angleDeg) list.push(e);
            this.featureCache.set(angleDeg, Int32Array.from(list));
        }
        return this.featureCache.get(angleDeg);
    }

    vertex(i) {
        return [this.V[i * 3], this.V[i * 3 + 1], this.V[i * 3 + 2]];
    }

    normal(t) {
        return [this.N[t * 3], this.N[t * 3 + 1], this.N[t * 3 + 2]];
    }

    triangle(t) {
        return [this.vertex(this.T[t * 3]), this.vertex(this.T[t * 3 + 1]), this.vertex(this.T[t * 3 + 2])];
    }

    // ---------- BVH ----------

    buildBvh() {
        const n = this.triangleCount;
        const order = new Uint32Array(n);
        for (let i = 0; i < n; i++) order[i] = i;
        const tb = new Float64Array(n * 6);
        const { V, T } = this;
        for (let t = 0; t < n; t++) {
            for (let k = 0; k < 3; k++) {
                const a = V[T[t * 3] * 3 + k];
                const b = V[T[t * 3 + 1] * 3 + k];
                const c = V[T[t * 3 + 2] * 3 + k];
                tb[t * 6 + k] = Math.min(a, b, c);
                tb[t * 6 + 3 + k] = Math.max(a, b, c);
            }
        }
        // Every split leaves both children non-empty, so a binary tree over n leaves-of-triangles has at most 2n - 1 nodes.
        const maxNodes = Math.max(1, 2 * n - 1);
        const box = new Float64Array(maxNodes * 6);
        const left = new Int32Array(maxNodes);
        const start = new Uint32Array(maxNodes);
        const count = new Uint32Array(maxNodes);
        let used = 0;
        const C = this.C;
        const stack = [[0, n, used++]];
        while (stack.length) {
            const [lo, hi, node] = stack.pop();
            const b = node * 6;
            box.fill(Infinity, b, b + 3);
            box.fill(-Infinity, b + 3, b + 6);
            const cmin = [Infinity, Infinity, Infinity];
            const cmax = [-Infinity, -Infinity, -Infinity];
            for (let i = lo; i < hi; i++) {
                const t = order[i];
                for (let k = 0; k < 3; k++) {
                    if (tb[t * 6 + k] < box[b + k]) box[b + k] = tb[t * 6 + k];
                    if (tb[t * 6 + 3 + k] > box[b + 3 + k]) box[b + 3 + k] = tb[t * 6 + 3 + k];
                    const c = C[t * 3 + k];
                    if (c < cmin[k]) cmin[k] = c;
                    if (c > cmax[k]) cmax[k] = c;
                }
            }
            const span = [0, 1, 2].map((k) => cmax[k] - cmin[k]);
            const axis = span[0] >= span[1] && span[0] >= span[2] ? 0 : span[1] >= span[2] ? 1 : 2;
            if (hi - lo <= LEAF || span[axis] <= 0) {
                left[node] = -1;
                start[node] = lo;
                count[node] = hi - lo;
                continue;
            }
            const mid = (cmin[axis] + cmax[axis]) / 2;
            let i = lo;
            let j = hi - 1;
            while (i <= j) {
                if (C[order[i] * 3 + axis] < mid) i++;
                else {
                    const tmp = order[i];
                    order[i] = order[j];
                    order[j] = tmp;
                    j--;
                }
            }
            let split = i;
            if (split === lo || split === hi) split = (lo + hi) >> 1;
            if (used + 2 > maxNodes) throw new Error(`BVH node budget ${maxNodes} exceeded`);
            const l = used++;
            used++;
            left[node] = l;
            stack.push([lo, split, l], [split, hi, l + 1]);
        }
        this.bvh = { box, left, start, count, order, nodes: used };
    }

    // Nearest ray hit with t in (tmin, tmax). `skip` excludes one triangle; `accept(t, tri)` can veto hits.
    raycast(origin, dir, { tmin = 1e-7, tmax = Infinity, skip = -1, accept } = {}) {
        const { box, left, start, count, order } = this.bvh;
        const inv = [1 / dir[0], 1 / dir[1], 1 / dir[2]];
        let best = tmax;
        let hit = -1;
        const stack = [0];
        while (stack.length) {
            const node = stack.pop();
            const near = rayBox(box, node * 6, origin, inv, best);
            if (near === Infinity) continue;
            if (left[node] < 0) {
                for (let i = start[node], end = start[node] + count[node]; i < end; i++) {
                    const t = order[i];
                    if (t === skip) continue;
                    const d = this.rayTriangle(t, origin, dir);
                    if (d > tmin && d < best && (!accept || accept(d, t))) {
                        best = d;
                        hit = t;
                    }
                }
            } else {
                stack.push(left[node], left[node] + 1);
            }
        }
        return hit < 0 ? null : { t: best, tri: hit };
    }

    // Every ray hit with t in (tmin, tmax), nearest first, as { t, tri, sign } where sign is +1 when the
    // ray leaves through the triangle's front (outward) side. Hits on a shared edge are reported once.
    raycastAll(origin, dir, { tmin = 1e-7, tmax = Infinity, skip = -1 } = {}) {
        const { box, left, start, count, order } = this.bvh;
        const inv = [1 / dir[0], 1 / dir[1], 1 / dir[2]];
        const hits = [];
        const stack = [0];
        while (stack.length) {
            const node = stack.pop();
            if (rayBox(box, node * 6, origin, inv, tmax) === Infinity) continue;
            if (left[node] < 0) {
                for (let i = start[node], end = start[node] + count[node]; i < end; i++) {
                    const t = order[i];
                    if (t === skip) continue;
                    const d = this.rayTriangle(t, origin, dir);
                    if (d > tmin && d < tmax) {
                        const n = t * 3;
                        hits.push({ t: d, tri: t, sign: this.N[n] * dir[0] + this.N[n + 1] * dir[1] + this.N[n + 2] * dir[2] > 0 ? 1 : -1 });
                    }
                }
            } else {
                stack.push(left[node], left[node] + 1);
            }
        }
        hits.sort((a, b) => a.t - b.t);
        return hits.filter((h, i) => i === 0 || h.t - hits[i - 1].t > 1e-7 * Math.max(1, h.t) || h.sign !== hits[i - 1].sign);
    }

    // Moller-Trumbore, two-sided. Returns the distance or Infinity.
    rayTriangle(t, o, d) {
        const { V, T } = this;
        const a = T[t * 3] * 3;
        const b = T[t * 3 + 1] * 3;
        const c = T[t * 3 + 2] * 3;
        const e1x = V[b] - V[a], e1y = V[b + 1] - V[a + 1], e1z = V[b + 2] - V[a + 2];
        const e2x = V[c] - V[a], e2y = V[c + 1] - V[a + 1], e2z = V[c + 2] - V[a + 2];
        const px = d[1] * e2z - d[2] * e2y, py = d[2] * e2x - d[0] * e2z, pz = d[0] * e2y - d[1] * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (Math.abs(det) < 1e-14) return Infinity;
        const f = 1 / det;
        const sx = o[0] - V[a], sy = o[1] - V[a + 1], sz = o[2] - V[a + 2];
        const u = f * (sx * px + sy * py + sz * pz);
        if (u < -1e-9 || u > 1 + 1e-9) return Infinity;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const v = f * (d[0] * qx + d[1] * qy + d[2] * qz);
        if (v < -1e-9 || u + v > 1 + 1e-9) return Infinity;
        return f * (e2x * qx + e2y * qy + e2z * qz);
    }

    // Closest surface point to p: { point, tri, distance }.
    closestPoint(p, maxDistance = Infinity) {
        const { box, left, start, count, order } = this.bvh;
        let best = maxDistance * maxDistance;
        let result = null;
        const stack = [0];
        while (stack.length) {
            const node = stack.pop();
            if (pointBoxSq(box, node * 6, p) > best) continue;
            if (left[node] < 0) {
                for (let i = start[node], end = start[node] + count[node]; i < end; i++) {
                    const t = order[i];
                    const [a, b, c] = this.triangle(t);
                    const q = closestOnTriangle(p, a, b, c);
                    const d = dist2(p, q);
                    if (d < best) {
                        best = d;
                        result = { point: q, tri: t };
                    }
                }
            } else {
                const l = left[node];
                const dl = pointBoxSq(box, l * 6, p);
                const dr = pointBoxSq(box, (l + 1) * 6, p);
                if (dl < dr) stack.push(l + 1, l);
                else stack.push(l, l + 1);
            }
        }
        if (result) result.distance = Math.sqrt(best);
        return result;
    }

    // Minimum distance between the triangles of this mesh selected by `mine` and those of `other`
    // selected by `theirs` (predicates over triangle index). Returns { distance, a, b, triA, triB }.
    distanceTo(other, mine = () => true, theirs = () => true) {
        const A = this.bvh;
        const B = other.bvh;
        let best = Infinity;
        let result = null;
        const stack = [[0, 0]];
        while (stack.length) {
            const [na, nb] = stack.pop();
            const gap = boxBoxSq(A.box, na * 6, B.box, nb * 6);
            if (gap > best) continue;
            const leafA = A.left[na] < 0;
            const leafB = B.left[nb] < 0;
            if (leafA && leafB) {
                for (let i = A.start[na]; i < A.start[na] + A.count[na]; i++) {
                    const ta = A.order[i];
                    if (!mine(ta)) continue;
                    const triA = this.triangle(ta);
                    for (let j = B.start[nb]; j < B.start[nb] + B.count[nb]; j++) {
                        const tb = B.order[j];
                        if (!theirs(tb)) continue;
                        const r = triangleDistance(triA, other.triangle(tb));
                        if (r.d2 < best) {
                            best = r.d2;
                            result = { a: r.p, b: r.q, triA: ta, triB: tb };
                        }
                    }
                }
                continue;
            }
            const splitA = !leafA && (leafB || boxSize(A.box, na * 6) >= boxSize(B.box, nb * 6));
            const pairs = splitA
                ? [[A.left[na], nb], [A.left[na] + 1, nb]]
                : [[na, B.left[nb]], [na, B.left[nb] + 1]];
            pairs.sort((x, y) => boxBoxSq(A.box, y[0] * 6, B.box, y[1] * 6) - boxBoxSq(A.box, x[0] * 6, B.box, x[1] * 6));
            stack.push(...pairs);
        }
        if (result) result.distance = Math.sqrt(best);
        return result;
    }
}

function rayBox(box, b, o, inv, tmax) {
    let lo = 0;
    let hi = tmax;
    for (let k = 0; k < 3; k++) {
        let t1 = (box[b + k] - o[k]) * inv[k];
        let t2 = (box[b + 3 + k] - o[k]) * inv[k];
        if (Number.isNaN(t1) || Number.isNaN(t2)) {
            if (o[k] < box[b + k] || o[k] > box[b + 3 + k]) return Infinity;
            continue;
        }
        if (t1 > t2) [t1, t2] = [t2, t1];
        if (t1 > lo) lo = t1;
        if (t2 < hi) hi = t2;
        if (lo > hi + 1e-9) return Infinity;
    }
    return lo;
}

function pointBoxSq(box, b, p) {
    let d = 0;
    for (let k = 0; k < 3; k++) {
        const v = p[k] < box[b + k] ? box[b + k] - p[k] : p[k] > box[b + 3 + k] ? p[k] - box[b + 3 + k] : 0;
        d += v * v;
    }
    return d;
}

function boxBoxSq(a, i, b, j) {
    let d = 0;
    for (let k = 0; k < 3; k++) {
        const v = Math.max(0, a[i + k] - b[j + 3 + k], b[j + k] - a[i + 3 + k]);
        d += v * v;
    }
    return d;
}

function boxSize(box, b) {
    return (box[b + 3] - box[b]) + (box[b + 4] - box[b + 1]) + (box[b + 5] - box[b + 2]);
}

// ---------- Small vector helpers ----------

export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const length = (a) => Math.hypot(a[0], a[1], a[2]);
export const dist2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
export const normalize = (a) => {
    const l = length(a);
    return l > 0 ? scale(a, 1 / l) : [0, 0, 0];
};

// Closest point on triangle abc to p (Ericson, Real-Time Collision Detection 5.1.5).
export function closestOnTriangle(p, a, b, c) {
    const ab = sub(b, a);
    const ac = sub(c, a);
    const ap = sub(p, a);
    const d1 = dot(ab, ap);
    const d2 = dot(ac, ap);
    if (d1 <= 0 && d2 <= 0) return a;
    const bp = sub(p, b);
    const d3 = dot(ab, bp);
    const d4 = dot(ac, bp);
    if (d3 >= 0 && d4 <= d3) return b;
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) return add(a, scale(ab, d1 / (d1 - d3)));
    const cp = sub(p, c);
    const d5 = dot(ab, cp);
    const d6 = dot(ac, cp);
    if (d6 >= 0 && d5 <= d6) return c;
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) return add(a, scale(ac, d2 / (d2 - d6)));
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
        return add(b, scale(sub(c, b), (d4 - d3) / ((d4 - d3) + (d5 - d6))));
    }
    const denom = 1 / (va + vb + vc);
    return add(a, add(scale(ab, vb * denom), scale(ac, vc * denom)));
}

// Closest points between segments p1q1 and p2q2 (Ericson 5.1.9).
export function closestSegmentSegment(p1, q1, p2, q2) {
    const d1 = sub(q1, p1);
    const d2 = sub(q2, p2);
    const r = sub(p1, p2);
    const a = dot(d1, d1);
    const e = dot(d2, d2);
    const f = dot(d2, r);
    let s;
    let t;
    if (a <= 1e-18 && e <= 1e-18) return [p1, p2];
    if (a <= 1e-18) {
        s = 0;
        t = clamp01(f / e);
    } else {
        const c = dot(d1, r);
        if (e <= 1e-18) {
            t = 0;
            s = clamp01(-c / a);
        } else {
            const b = dot(d1, d2);
            const denom = a * e - b * b;
            s = denom > 1e-18 ? clamp01((b * f - c * e) / denom) : 0;
            t = (b * s + f) / e;
            if (t < 0) {
                t = 0;
                s = clamp01(-c / a);
            } else if (t > 1) {
                t = 1;
                s = clamp01((b - c) / a);
            }
        }
    }
    return [add(p1, scale(d1, s)), add(p2, scale(d2, t))];
}

export function closestOnSegment(p, a, b) {
    const ab = sub(b, a);
    const l = dot(ab, ab);
    if (l <= 0) return a;
    return add(a, scale(ab, clamp01(dot(sub(p, a), ab) / l)));
}

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

function segmentHitsTriangle(p, q, [a, b, c]) {
    const d = sub(q, p);
    const e1 = sub(b, a);
    const e2 = sub(c, a);
    const h = cross(d, e2);
    const det = dot(e1, h);
    if (Math.abs(det) < 1e-14) return null;
    const f = 1 / det;
    const s = sub(p, a);
    const u = f * dot(s, h);
    if (u < 0 || u > 1) return null;
    const g = cross(s, e1);
    const v = f * dot(d, g);
    if (v < 0 || u + v > 1) return null;
    const t = f * dot(e2, g);
    return t >= 0 && t <= 1 ? add(p, scale(d, t)) : null;
}

// Distance between two triangles; zero (with the contact point) when they intersect.
export function triangleDistance(A, B) {
    for (const [tri, other] of [[A, B], [B, A]]) {
        for (let e = 0; e < 3; e++) {
            const hit = segmentHitsTriangle(tri[e], tri[(e + 1) % 3], other);
            if (hit) return { d2: 0, p: hit, q: hit };
        }
    }
    let best = { d2: Infinity };
    const consider = (p, q) => {
        const d2 = dist2(p, q);
        if (d2 < best.d2) best = { d2, p, q };
    };
    for (const v of A) consider(v, closestOnTriangle(v, ...B));
    for (const v of B) consider(closestOnTriangle(v, ...A), v);
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            const [p, q] = closestSegmentSegment(A[i], A[(i + 1) % 3], B[j], B[(j + 1) % 3]);
            consider(p, q);
        }
    }
    return best;
}
