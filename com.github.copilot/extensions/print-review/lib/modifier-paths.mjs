// SPDX-License-Identifier: MIT
// Single-slice evidence, not an attribution of changes to a setting.
import { EXTRUDE, ROLES } from "./gcode.mjs";
import { gcodeBedOffset, parseExtruderOffsets, translationXY } from "./extruder-offset.mjs";
import { maskPositions } from "./mask-geometry.mjs";
import { apply, invertRigid, multiply, placementRotation } from "./orca/project.mjs";

const mm = (x) => 0 + Math.round(x * 1e5) / 1e5;
const Z_TOL = 0.001;
const roles = {
    outer_wall: "wallMm", inner_wall: "wallMm", overhang_wall: "wallMm",
    sparse_infill: "sparseMm", gap_fill: "gapFillMm", bridge: "bridgeMm",
    solid_infill: "solidMm", top_surface: "solidMm", bottom_surface: "solidMm",
    support: "supportMm", support_interface: "interfaceMm", support_transition: "transitionMm",
};
const support = new Set(["supportMm", "interfaceMm", "transitionMm"]);
const totals = (value) => Object.fromEntries([...Object.values(roles), "sparseVolumeMm3"].map((k) => [k, value]));
const inBand = (target, z) => z >= target.fromMm && z < target.toMm;
const identity = translationXY([0, 0]);

// Opposing faces in pairs. Use the actual inscribed 64-gon, including its
// angular phase, rather than testing against a larger analytic cylinder.
function volume(target, toModel) {
    const box = target.shape === "box";
    const centered = toModel.slice();
    target.centerMm.forEach((v, i) => { centered[4 * i + 3] -= v; });
    const m = box ? centered : multiply(placementRotation({ faceNormal: target.axis.map((v) => -v) }), centered);
    const planes = [];
    const pair = (row, half) => {
        const [x, y, z, d] = row;
        planes.push({ x, y, z, d, half, xy: Math.hypot(x, y) });
    };
    let extent = 0;
    if (box) {
        target.sizeMm.forEach((v, i) => {
            pair(m.slice(i * 4, i * 4 + 4), v / 2);
            extent += Math.abs(m[i * 4 + 2]) * v / 2;
        });
    } else {
        pair(m.slice(8, 12), target.lengthMm / 2);
        const step = Math.PI / 32;
        for (let i = 0; i < 32; i++) {
            const a = i * step, c = Math.cos(a + step / 2), s = Math.sin(a + step / 2);
            pair([0, 1, 2, 3].map((j) => c * m[j] + s * m[j + 4]), target.radiusMm * Math.cos(step / 2));
            extent = Math.max(extent, Math.abs(m[2] * Math.cos(a) + m[6] * Math.sin(a)) * target.radiusMm);
        }
        extent += Math.abs(m[10]) * target.lengthMm / 2;
    }
    const center = apply(invertRigid(m), [0, 0, 0]);
    return { planes, center, range: [center[2] - extent, center[2] + extent] };
}

// XY centreline interval at slab mid-height. Offsetting the planes in the
// section also gives a conservative boundary strip for finite-width beads.
function clip(planes, x, y, z, dx, dy, pad = 0) {
    let lo = 0, hi = 1;
    for (const p of planes) {
        const start = p.x * x + p.y * y + p.z * z + p.d;
        const delta = p.x * dx + p.y * dy;
        const limit = p.half + pad * p.xy;
        if (limit < 0) return null;
        if (Math.abs(delta) < 1e-12) {
            if (Math.abs(start) > limit + 1e-8) return null;
        } else {
            const mid = -start / delta, half = limit / Math.abs(delta);
            lo = Math.max(lo, mid - half);
            hi = Math.min(hi, mid + half);
            if (lo >= hi) return null;
        }
    }
    return [lo, hi];
}

function convex({ planes, center, range }) {
    return {
        center, range,
        cuts: (x, y, z, dx, dy) => {
            const cut = clip(planes, x, y, z, dx, dy);
            return cut ? [cut] : [];
        },
        // Neither wholly inside the region shrunk by half a bead nor wholly outside it grown by one.
        touches: (x, y, z, dx, dy, half, cuts) => {
            const inner = cuts.length && clip(planes, x, y, z, dx, dy, -half);
            return Boolean((!inner || inner[0] > 0 || inner[1] < 1) && (cuts.length || clip(planes, x, y, z, dx, dy, half)));
        },
        covers: (x0, y0, x1, y1, z) => [x0, x1].every((x) => [y0, y1].every((y) => clip(planes, x, y, z, 0, 0))),
        contains: (x, y, z) => !!clip(planes, x, y, z, 0, 0),
    };
}

const BINS = 512, CACHED_SECTIONS = 64, EPS = 1e-7;

// Rows and cells of one section's segments; a segment is listed in every cell its bounds touch.
function sectionIndex(segs) {
    const n = segs.length / 4;
    if (!n) return { n };
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < segs.length; i += 2) {
        x0 = Math.min(x0, segs[i]); x1 = Math.max(x1, segs[i]);
        y0 = Math.min(y0, segs[i + 1]); y1 = Math.max(y1, segs[i + 1]);
    }
    const cells = Math.max(1, Math.min(256, Math.ceil(Math.sqrt(n))));
    const cell = Math.max(x1 - x0, y1 - y0, 1e-6) / cells;
    const nx = Math.max(1, Math.ceil((x1 - x0) / cell)), ny = Math.max(1, Math.ceil((y1 - y0) / cell));
    const s = { n, segs, x0, y0, x1, y1, cell, nx, ny, stamps: new Uint32Array(n), stamp: 0 };
    const col = (x) => Math.min(nx - 1, Math.max(0, Math.floor((x - x0) / cell)));
    const row = (y) => Math.min(ny - 1, Math.max(0, Math.floor((y - y0) / cell)));
    s.col = col; s.row = row;
    const span = (k) => {
        const ax = segs[4 * k], ay = segs[4 * k + 1], bx = segs[4 * k + 2], by = segs[4 * k + 3], pad = EPS * cell;
        return [col(Math.min(ax, bx) - pad), col(Math.max(ax, bx) + pad), row(Math.min(ay, by) - pad), row(Math.max(ay, by) + pad)];
    };
    const build = (size, each) => {
        const offsets = new Int32Array(size + 1);
        for (let k = 0; k < n; k++) each(k, (c) => offsets[c + 1]++);
        for (let c = 0; c < size; c++) offsets[c + 1] += offsets[c];
        const items = new Int32Array(offsets[size]), fill = offsets.slice(0, size);
        for (let k = 0; k < n; k++) each(k, (c) => { items[fill[c]++] = k; });
        return { offsets, items };
    };
    s.grid = build(nx * ny, (k, add) => {
        const [c0, c1, r0, r1] = span(k);
        for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) add(r * nx + c);
    });
    s.rows = build(ny, (k, add) => {
        const [, , r0, r1] = span(k);
        for (let r = r0; r <= r1; r++) add(r);
    });
    return s;
}

// Even-odd: Mesh integrity proved the mask closed, consistently oriented and free of overlaps.
function parity(s, x, y) {
    if (!s.n || x < s.x0 || x > s.x1 || y < s.y0 || y > s.y1) return false;
    const { segs, rows: { offsets, items } } = s, r = s.row(y);
    let inside = false;
    for (let j = offsets[r]; j < offsets[r + 1]; j++) {
        const k = 4 * items[j], ax = segs[k], ay = segs[k + 1], bx = segs[k + 2], by = segs[k + 3];
        if ((ay > y) !== (by > y) && x < ax + (y - ay) * (bx - ax) / (by - ay)) inside = !inside;
    }
    return inside;
}

// Every segment listed in the cells within r cells of the move (Amanatides–Woo), each once.
function visit(s, x, y, dx, dy, r, fn) {
    if (++s.stamp === 0xffffffff) { s.stamps.fill(0); s.stamp = 1; }
    const { x0, y0, cell, nx, ny, stamps, grid: { offsets, items } } = s;
    const fx = (x - x0) / cell, fy = (y - y0) / cell, gx = dx / cell, gy = dy / cell;
    let t0 = 0, t1 = 1;
    for (const [f, g, n] of [[fx, gx, nx], [fy, gy, ny]]) {
        if (!g) {
            if (f < -r - 1 || f > n + r + 1) return;
            continue;
        }
        const a = (-r - 1 - f) / g, b = (n + r + 1 - f) / g;
        t0 = Math.max(t0, Math.min(a, b));
        t1 = Math.min(t1, Math.max(a, b));
    }
    if (t0 > t1) return;
    let ix = Math.floor(fx + t0 * gx), iy = Math.floor(fy + t0 * gy);
    const ex = Math.floor(fx + t1 * gx), ey = Math.floor(fy + t1 * gy);
    const sx = Math.sign(gx), sy = Math.sign(gy);
    const tdx = sx ? Math.abs(1 / gx) : Infinity, tdy = sy ? Math.abs(1 / gy) : Infinity;
    let tmx = sx > 0 ? (ix + 1 - fx) / gx : sx < 0 ? (ix - fx) / gx : Infinity;
    let tmy = sy > 0 ? (iy + 1 - fy) / gy : sy < 0 ? (iy - fy) / gy : Infinity;
    for (let steps = nx + ny + 4 * r + 8; steps > 0; steps--) {
        for (let cy = Math.max(0, iy - r); cy <= Math.min(ny - 1, iy + r); cy++) {
            for (let cx = Math.max(0, ix - r); cx <= Math.min(nx - 1, ix + r); cx++) {
                const c = cy * nx + cx;
                for (let j = offsets[c]; j < offsets[c + 1]; j++) {
                    const k = items[j];
                    if (stamps[k] === s.stamp) continue;
                    stamps[k] = s.stamp;
                    fn(k);
                }
            }
        }
        if ((ix === ex && iy === ey) || Math.min(tmx, tmy) > t1) break;
        if (tmx < tmy) { ix += sx; tmx += tdx; } else { iy += sy; tmy += tdy; }
    }
}

function pointSegment(px, py, ax, ay, bx, by) {
    const ex = bx - ax, ey = by - ay, l = ex * ex + ey * ey;
    const t = l ? Math.min(1, Math.max(0, ((px - ax) * ex + (py - ay) * ey) / l)) : 0;
    return Math.hypot(px - ax - t * ex, py - ay - t * ey);
}

function segmentDistance(ax, ay, bx, by, cx, cy, dx, dy) {
    const side = (px, py, qx, qy, rx, ry) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
    const d1 = side(ax, ay, bx, by, cx, cy), d2 = side(ax, ay, bx, by, dx, dy);
    const d3 = side(cx, cy, dx, dy, ax, ay), d4 = side(cx, cy, dx, dy, bx, by);
    if (((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0))) return 0;
    return Math.min(pointSegment(ax, ay, cx, cy, dx, dy), pointSegment(bx, by, cx, cy, dx, dy),
        pointSegment(cx, cy, ax, ay, bx, by), pointSegment(dx, dy, ax, ay, bx, by));
}

/**
 * A closed mask of any shape, cut at each print Z into G-code XY segments. Shared edges are interpolated from
 * their lower end, so neighbouring triangles meet exactly; a vertex on the plane counts as below it.
 */
class Sections {
    constructor(positions, toModel) {
        const m = invertRigid(toModel);
        const p = new Float64Array(positions.length);
        const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < positions.length; i += 3) {
            const x = positions[i], y = positions[i + 1], z = positions[i + 2];
            for (let k = 0; k < 3; k++) {
                lo[k] = Math.min(lo[k], positions[i + k]);
                hi[k] = Math.max(hi[k], positions[i + k]);
                p[i + k] = m[4 * k] * x + m[4 * k + 1] * y + m[4 * k + 2] * z + m[4 * k + 3];
            }
        }
        let zmin = Infinity, zmax = -Infinity;
        for (let i = 2; i < p.length; i += 3) { zmin = Math.min(zmin, p[i]); zmax = Math.max(zmax, p[i]); }
        this.p = p;
        this.center = apply(m, lo.map((v, k) => (v + hi[k]) / 2));
        this.range = [zmin, zmax];
        const width = (zmax - zmin) / BINS || 1;
        const bin = (z) => Math.min(BINS - 1, Math.max(0, Math.floor((z - zmin) / width)));
        this.bin = bin;
        const count = p.length / 9, offsets = new Int32Array(BINS + 1);
        const each = (fn) => {
            for (let t = 0; t < count; t++) {
                const a = p[9 * t + 2], b = p[9 * t + 5], c = p[9 * t + 8];
                for (let k = bin(Math.min(a, b, c)); k <= bin(Math.max(a, b, c)); k++) fn(k, t);
            }
        };
        each((k) => offsets[k + 1]++);
        for (let k = 0; k < BINS; k++) offsets[k + 1] += offsets[k];
        const items = new Int32Array(offsets[BINS]), fill = offsets.slice(0, BINS);
        each((k, t) => { items[fill[k]++] = t; });
        this.bins = { offsets, items };
        this.cache = new Map();
    }

    section(z) {
        let s = this.cache.get(z);
        if (s) return s;
        const { p } = this, segs = [];
        if (z >= this.range[0] && z <= this.range[1]) {
            const { offsets, items } = this.bins, b = this.bin(z);
            for (let j = offsets[b]; j < offsets[b + 1]; j++) {
                const t = 9 * items[j], points = [];
                for (const [u, v] of [[0, 3], [3, 6], [6, 0]]) {
                    const za = p[t + u + 2], zb = p[t + v + 2];
                    if ((za > z) === (zb > z)) continue;
                    const [low, high] = za > z ? [t + v, t + u] : [t + u, t + v];
                    const f = (z - p[low + 2]) / (p[high + 2] - p[low + 2]);
                    points.push(p[low] + f * (p[high] - p[low]), p[low + 1] + f * (p[high + 1] - p[low + 1]));
                }
                if (points.length === 4) segs.push(...points);
            }
        }
        s = sectionIndex(Float64Array.from(segs));
        this.cache.set(z, s);
        if (this.cache.size > CACHED_SECTIONS) this.cache.delete(this.cache.keys().next().value);
        return s;
    }

    contains(x, y, z) {
        return parity(this.section(z), x, y);
    }

    cuts(x, y, z, dx, dy) {
        const s = this.section(z);
        if (!s.n || Math.max(x, x + dx) < s.x0 || Math.min(x, x + dx) > s.x1 || Math.max(y, y + dy) < s.y0 || Math.min(y, y + dy) > s.y1) return [];
        if (!dx && !dy) return parity(s, x, y) ? [[0, 1]] : [];
        const hits = [], { segs } = s;
        visit(s, x, y, dx, dy, 0, (k) => {
            const ax = segs[4 * k], ay = segs[4 * k + 1], bx = segs[4 * k + 2], by = segs[4 * k + 3];
            if ((dx * (ay - y) - dy * (ax - x) > 0) === (dx * (by - y) - dy * (bx - x) > 0)) return;
            const ex = bx - ax, ey = by - ay, det = dx * ey - dy * ex;
            const t = det && ((ax - x) * ey - (ay - y) * ex) / det;
            if (t > 0 && t < 1) hits.push(t);
        });
        hits.sort((a, b) => a - b);
        const first = (hits[0] ?? 1) / 2;
        let inside = parity(s, x + first * dx, y + first * dy), last = 0;
        const out = [];
        for (const t of hits) {
            if (inside && t > last) out.push([last, t]);
            inside = !inside;
            last = t;
        }
        if (inside && last < 1) out.push([last, 1]);
        return out;
    }

    touches(x, y, z, dx, dy, half, cuts) {
        if (cuts.length && (cuts.length > 1 || cuts[0][0] > 0 || cuts[0][1] < 1)) return true;
        const s = this.section(z);
        if (!s.n || Math.max(x, x + dx) < s.x0 - half || Math.min(x, x + dx) > s.x1 + half ||
            Math.max(y, y + dy) < s.y0 - half || Math.min(y, y + dy) > s.y1 + half) return false;
        // As for the planes, a bead edge exactly on the face touches it from outside, not from inside.
        const { segs } = s, inside = cuts.length > 0;
        let near = false;
        visit(s, x, y, dx, dy, Math.ceil(half / s.cell), (k) => {
            const d = segmentDistance(x, y, x + dx, y + dy, segs[4 * k], segs[4 * k + 1], segs[4 * k + 2], segs[4 * k + 3]);
            near ||= inside ? d < half : d <= half;
        });
        return near;
    }

    // An axis-aligned window wholly inside: centre inside and no section segment within or across it.
    covers(x0, y0, x1, y1, z) {
        const s = this.section(z);
        if (!s.n || x0 < s.x0 || y0 < s.y0 || x1 > s.x1 || y1 > s.y1 || !parity(s, (x0 + x1) / 2, (y0 + y1) / 2)) return false;
        const { segs, grid: { offsets, items } } = s;
        for (let r = s.row(y0); r <= s.row(y1); r++) for (let c = s.col(x0); c <= s.col(x1); c++) {
            for (let j = offsets[r * s.nx + c]; j < offsets[r * s.nx + c + 1]; j++) {
                const k = 4 * items[j], ax = segs[k], ay = segs[k + 1], bx = segs[k + 2], by = segs[k + 3];
                let lo = 0, hi = 1;
                for (const [a, d, min, max] of [[ax, bx - ax, x0, x1], [ay, by - ay, y0, y1]]) {
                    if (!d) { if (a < min || a > max) { lo = 1; hi = 0; } continue; }
                    const u = (min - a) / d, v = (max - a) / d;
                    lo = Math.max(lo, Math.min(u, v));
                    hi = Math.min(hi, Math.max(u, v));
                }
                if (lo <= hi) return false;
            }
        }
        return true;
    }
}

// Box and cylinder keep their exact planes; a sphere or STL mask is cut from the triangles the slicer received.
function maskRegion(target, toModel, positions) {
    if (target.shape === "box" || target.shape === "cylinder") return convex(volume(target, toModel));
    return positions?.length ? new Sections(positions, toModel) : null;
}

const longest = (cuts) => cuts.reduce((best, cut) => (!best || cut[1] - cut[0] > best[1] - best[0] ? cut : best), null);

/** A box, cylinder, sphere or mask in the toolpath's bed frame, with the bead cuts and boundary tests the modifier checks use. */
export function bedRegion(target, toModel, positions) {
    return maskRegion(target, toModel, positions ?? maskPositions({ target }));
}

const regions = new WeakMap();
export function containsPoint(target, modelPoint, bedMidZ, positions) {
    if (target.shape === "height") return inBand(target, bedMidZ);
    const key = target.shape === "mesh" ? positions : target;
    if (!regions.has(key)) regions.set(key, maskRegion(target, identity, positions ?? maskPositions({ target })));
    return regions.get(key).contains(...modelPoint);
}

function unavailable(tp, placement, differs) {
    const m = placement?.bedToModel;
    if (m?.length !== 16 || !m.every(Number.isFinite) ||
        multiply(m, invertRigid(m)).some((v, i) => Math.abs(v - identity[i]) > 1e-5)) return "Rigid placement unavailable";
    if (differs) return "Extruder offsets differ";
    if (tp.config.extruder_offset && !parseExtruderOffsets(tp.config.extruder_offset)) return "Extruder offset unavailable";
    if (!tp.markers.layerMarkers || !tp.layers.length) return "Layer schedule unavailable";
    if (!tp.markers.featureMarkers) return "Line types unavailable";
    if (tp.config.spiral_mode === "1" || tp.config.spiral_vase === "1") return "Continuous Z extrusion";
    if (Number(tp.config.raft_layers) > 0) return "Object bottom above raft unverified";
    const { layers, maxZ, filamentMm } = tp.header;
    if ((layers != null && tp.layers.length !== layers) || (maxZ != null && Math.abs(tp.layers.at(-1).z - maxZ) > Z_TOL) ||
        (filamentMm != null && Math.abs(tp.totals.filamentMm - filamentMm) > Math.max(0.01, filamentMm * 0.001))) {
        return "Incomplete G-code or header mismatch";
    }
}

// Object slabs are not the marker-to-marker distances: a support-only
// layer can intervene. Prefer a perimeter's reported height to thick bridges.
function slab(tp, layer, previousZ) {
    let model, wall, auxiliary = false;
    const { pts, kind, widths, heights } = tp;
    if (!Number.isFinite(layer.z) || layer.z <= 0) return { reason: "Print Z unavailable" };
    for (let i = layer.firstMove; i < layer.endMove; i++) {
        if (kind[i] !== EXTRUDE) continue;
        const role = ROLES[tp.roles[i]];
        if (role === "other") return { reason: "Line type unavailable" };
        const key = roles[role];
        if (!key) continue;
        if (!(widths[i] > 0 && Number.isFinite(widths[i]))) return { reason: "Line width unavailable" };
        if (!(heights[i] > 0 && Number.isFinite(heights[i]))) return { reason: "Layer height unavailable" };
        if (Math.abs(pts[3 * i + 2] - layer.z) > Z_TOL || Math.abs(pts[3 * i + 5] - layer.z) > Z_TOL) {
            return { reason: "Continuous Z extrusion or inconsistent print Z" };
        }
        if (support.has(key)) auxiliary = true;
        else {
            model ??= i;
            if (role === "outer_wall" || role === "inner_wall") wall ??= i;
        }
    }
    if (model === undefined) return auxiliary ? {} : { reason: "No classified extrusion on layer" };
    const move = wall ?? model, reported = tp.heights[move], height = layer.z - previousZ;
    if (height <= 0 || Math.abs(height - reported) > Z_TOL) {
        return { reason: "Object Z spacing and reported layer height disagree" };
    }
    return { object: { layer: layer.index, zMm: mm(layer.z), heightMm: mm(height), reportedMm: mm(reported),
        move, line: tp.lines[move] }, mid: mm(layer.z - height / 2) };
}

function witness(tp, transform, layer, i, x, y, z) {
    return { layer: layer.index, zMm: mm(layer.z), move: i, line: tp.lines[i], role: ROLES[tp.roles[i]],
        at: apply(transform, [x, y, z]).map(mm) };
}

// Only count crossings normal to straight runs, clear of seams and turns.
// A touching pair of outer walls on opposite sides is a boundary sample,
// not a single deep perimeter stack.
function wallSamples(rows, tolerance, record) {
    for (const row of rows) {
        row.sort((a, b) => a.pos - b.pos);
        let start = 0;
        for (let i = 1; i <= row.length; i++) {
            const prev = row[i - 1], next = row[i];
            if (next && next.pos - prev.pos <= (prev.width + next.width) / 2 + tolerance) continue;
            const group = row.slice(start, i);
            start = i;
            if (group.some((p, j) => !p.clear || (j && p.pos - group[j - 1].pos < (p.width + group[j - 1].width) / 4))) continue;
            const outer = group.filter((p) => p.role === "outer_wall");
            const edge = outer.length === 2 && outer[0].inside !== outer[1].inside &&
                group.indexOf(outer[1]) === group.indexOf(outer[0]) + 1;
            if (!edge && (outer.length !== 1 || (group[0] !== outer[0] && prev !== outer[0]) ||
                group.some((p) => p.inside !== prev.inside))) continue;
            const inside = group.filter((p) => p.inside).length;
            const { layer, zMm, at } = outer.find((p) => p.inside) ?? outer[0];
            record(edge ? "boundary" : inside ? "inside" : "outside", {
                layer, zMm, at, passes: group.length,
                unionWidthMm: union(group.map(({ pos, width }) => [pos - width / 2, pos + width / 2])),
                ...(edge && { insidePasses: inside, outsidePasses: group.length - inside }),
                moves: group.slice(0, 32).map(({ move, line }) => ({ move, line })),
            });
        }
    }
}

function union(spans) {
    let length = 0, end = -Infinity;
    for (const [lo, hi] of spans.sort((a, b) => a[0] - b[0])) {
        length += Math.max(0, hi - Math.max(end, lo));
        end = Math.max(end, hi);
    }
    return mm(length);
}

// A fixed window makes the denominator reproducible without pretending the
// toolpath supplies a full STL section. Discard mixed skin/core windows.
function sparseWindow(tp, transform, region, [cx, cy], sample, tolerance) {
    const layer = tp.layers[sample.layer], z = sample.midMm;
    const half = 3;
    if (region && !region.covers(cx - half, cy - half, cx + half, cy + half, z)) return null;
    const planes = [
        { x: 1, y: 0, z: 0, d: -cx, half, xy: 1 },
        { x: 0, y: 1, z: 0, d: -cy, half, xy: 1 },
    ];
    let length = 0, normal;
    const crossings = [];
    for (let i = layer.firstMove; i < layer.endMove; i++) {
        if (tp.kind[i] !== EXTRUDE) continue;
        const k = 3 * i, x = tp.pts[k], y = tp.pts[k + 1], dx = tp.pts[k + 3] - x, dy = tp.pts[k + 4] - y;
        if (ROLES[tp.roles[i]] !== "sparse_infill") {
            if (clip(planes, x, y, z, dx, dy, tp.widths[i] / 2)) return null;
            continue;
        }
        const cut = clip(planes, x, y, z, dx, dy);
        if (!cut) continue;
        const len = Math.hypot(dx, dy);
        length += len * (cut[1] - cut[0]);
        normal ??= [-dy / len, dx / len];
        const [nx, ny] = normal, det = dx * ny - dy * nx;
        if (Math.abs(det) < 0.995 * len) continue;
        const t = ((cx - x) * ny - (cy - y) * nx) / det;
        if (t >= cut[0] && t < cut[1]) crossings.push((x + t * dx - cx) * nx + (y + t * dy - cy) * ny);
    }
    if (!length) return null;
    crossings.sort((a, b) => a - b);
    const pitch = (crossings.at(-1) - crossings[0]) / (crossings.length - 1);
    const regular = crossings.length >= 3 && pitch > tolerance &&
        crossings.every((v, i) => !i || Math.abs(v - crossings[i - 1] - pitch) <= tolerance);
    return { layer: layer.index, zMm: mm(layer.z), at: apply(transform, [cx, cy, z]).map(mm),
        areaMm2: 4 * half ** 2, pathMm: mm(length), pathPerMm2: mm(length / (4 * half ** 2)), spacingMm: regular ? mm(pitch) : null };
}

// Pick a clipped roof transect at its underside, then inspect the projected
// column down to the plate, including support *below* a shallow mask.
function roofSample(tp, region, transform) {
    let roof;
    for (const layer of tp.layers) {
        if (layer.z < region.range[0]) continue;
        for (let i = layer.firstMove; i < layer.endMove; i++) {
            if (tp.kind[i] !== EXTRUDE || ROLES[tp.roles[i]] !== "bridge") continue;
            const z = mm(layer.z - tp.heights[i]);
            if (z <= 0 || z < region.range[0] || z > region.range[1]) continue;
            const k = 3 * i, x = tp.pts[k], y = tp.pts[k + 1], dx = tp.pts[k + 3] - x, dy = tp.pts[k + 4] - y;
            const cut = longest(region.cuts(x, y, z, dx, dy));
            if (!cut) continue;
            const [lo, hi] = cut, span = Math.hypot(dx, dy) * (hi - lo);
            if (roof && span <= roof.span) continue;
            const t = (lo + hi) / 2;
            roof = { x: x + dx * lo, y: y + dy * lo, dx: dx * (hi - lo), dy: dy * (hi - lo), span, z, width: tp.widths[i],
                sample: witness(tp, transform, layer, i, x + dx * t, y + dy * t, z) };
        }
    }
    return roof;
}

function roofCrossing(roof, x, y, dx, dy, width, lo, hi) {
    const det = roof.dx * dy - roof.dy * dx;
    if (!det) return null;
    const rx = x - roof.x, ry = y - roof.y;
    const t = (rx * dy - ry * dx) / det, u = (rx * roof.dy - ry * roof.dx) / det;
    if (t < 0 || t > 1 || u < lo || u > hi) return null;
    const half = width * Math.hypot(dx, dy) / (2 * Math.abs(det));
    return { x: x + u * dx, y: y + u * dy,
        span: [Math.max(0, t - half) * roof.span, Math.min(1, t + half) * roof.span] };
}

export function observeModifier(tp, placement, modifier, positions = maskPositions(modifier)) {
    const { offset, differs } = gcodeBedOffset(tp);
    const { target, requested = {}, overrides = {} } = modifier;
    const band = target.shape === "height", mask = modifier.kind !== "settings";
    const coverage = { checked: 0, total: tp.layers.length, excluded: 0, boundaryMoves: 0 };
    const result = { status: "unavailable", coverage, layers: null, at: null,
        heightRangeMm: modifier.heightRangeMm ?? (band ? [target.fromMm, target.toMm] : null),
        inside: totals(null), outside: totals(null), wallPasses: null, outsideWallPasses: null };
    const reason = unavailable(tp, placement, differs);
    if (reason) return { ...result, reason };
    const transform = multiply(placement.bedToModel, translationXY(offset));
    const region = !band && maskRegion(target, transform, positions);
    if (!band && !region) return { ...result, reason: "Mask geometry unavailable" };
    if (region) result.heightRangeMm ??= region.range.map(mm);
    const [low, high] = result.heightRangeMm, middle = (low + high) / 2;
    const center = region ? region.center : (placement.center ?? [0, 0]).map((v, i) => v - offset[i]);
    const roof = mask && roofSample(tp, region, transform);
    const contact = mask && { roof: roof?.sample ?? null, undersideMm: roof?.z ?? null, bridgeSpanMm: roof ? mm(roof.span) : null,
        interfaceZMm: [], gapMm: null, crossing: null, sampledAreaMm2: null,
        method: "Nearest projected support crossings on one clipped bridge; union of crossing strips × bridge width" };
    const tolerance = Math.max(0.001, Number(tp.config.resolution) || 0);
    const schedule = { objectLayers: 0, printZMm: null, slabRangeMm: null, before: null, after: null,
        expectedMm: overrides.layer_height ? Number(overrides.layer_height) : null, mismatches: 0 };
    const samples = {}, inside = totals(0), outside = totals(0), witnesses = {};
    let previousZ = 0, gap;
    const nearer = (p, z) => !p || Math.abs(z - middle) < Math.abs(p.zMm - middle);
    const { pts } = tp;
    for (const layer of tp.layers) {
        const slabInfo = slab(tp, layer, previousZ);
        if (slabInfo.reason) { gap = slabInfo.reason; break; }
        const { object, mid } = slabInfo;
        const selected = object && (band ? inBand(target, mid) : mid >= low && mid <= high);
        if (object) {
            previousZ = layer.z;
            if (selected) {
                schedule.objectLayers++;
                schedule.printZMm ??= [object.zMm, object.zMm];
                schedule.printZMm[1] = object.zMm;
                schedule.slabRangeMm ??= [mm(layer.z - object.heightMm), object.zMm];
                schedule.slabRangeMm[1] = object.zMm;
                if (schedule.expectedMm && Math.abs(object.heightMm - schedule.expectedMm) > Z_TOL) {
                    schedule.mismatches++;
                    if (!schedule.firstMismatch) {
                        const k = object.move * 3;
                        const point = witness(tp, transform, layer, object.move, (pts[k] + pts[k + 3]) / 2, (pts[k + 1] + pts[k + 4]) / 2, mid);
                        schedule.firstMismatch = { ...object, ...point };
                    }
                }
            } else if (mid < low) schedule.before = object;
            else schedule.after ??= object;
        }
        const rows = [[], []], contacts = [];
        let included = (band && !!selected) || (!!roof && layer.z <= roof.sample.zMm);
        for (let i = layer.firstMove; i < layer.endMove; i++) {
            if (tp.kind[i] !== EXTRUDE) continue;
            const role = ROLES[tp.roles[i]], key = roles[role];
            if (!key) continue;
            const aux = support.has(key);
            const z = aux ? mm(layer.z - tp.heights[i] / 2) : mid;
            const projected = roof && aux && layer.z <= roof.z + Z_TOL;
            const section = projected ? roof.z : z;
            const k = i * 3, x = pts[k], y = pts[k + 1], dx = pts[k + 3] - x, dy = pts[k + 4] - y;
            const length = Math.hypot(dx, dy), width = tp.widths[i];
            const eligible = band ? inBand(target, z) : section >= low && section <= high && !(roof && aux && !projected);
            const cuts = !eligible ? [] : band ? [[0, 1]] : region.cuts(x, y, section, dx, dy);
            const fraction = cuts.reduce((f, [lo, hi]) => f + hi - lo, 0);
            const cut = longest(cuts);
            inside[key] += length * fraction;
            outside[key] += length * (1 - fraction);
            if (key === "sparseMm") {
                const diameter = tp.toolConfig.diameterMm[tp.tools[i]];
                if (!(diameter > 0)) inside.sparseVolumeMm3 = outside.sparseVolumeMm3 = null;
                else if (inside.sparseVolumeMm3 !== null) {
                    const volume = tp.des[i] * Math.PI * (diameter / 2) ** 2;
                    inside.sparseVolumeMm3 += volume * fraction;
                    outside.sparseVolumeMm3 += volume * (1 - fraction);
                }
            }
            if (cut) {
                included ||= !aux || mask;
                const t = (cut[0] + cut[1]) / 2;
                if (nearer(witnesses[key], layer.z)) witnesses[key] = {
                    ...witness(tp, transform, layer, i, x + dx * t, y + dy * t, z), midMm: z,
                };
                if (projected) {
                    if (key === "interfaceMm" && contact.interfaceZMm.at(-1) !== mm(layer.z)) contact.interfaceZMm.push(mm(layer.z));
                    let crossing = null;
                    for (const part of cuts) crossing ??= roofCrossing(roof, x, y, dx, dy, width, ...part);
                    if (crossing) {
                        contacts.push(crossing.span);
                        contact.gapMm = mm(roof.z - layer.z);
                        contact.crossing = witness(tp, transform, layer, i, crossing.x, crossing.y, z);
                    }
                }
            }
            if (!band && eligible && region.touches(x, y, section, dx, dy, width / 2, cuts)) coverage.boundaryMoves++;
            if (key !== "wallMm" || (!band && !eligible) || mask) continue;
            for (let a = 0; a < 2; a++) {
                const delta = a ? dx : dy, t = (center[1 - a] - (a ? x : y)) / delta;
                if (!(t >= 0 && t < 1)) continue;
                const u = x + t * dx, v = y + t * dy;
                rows[a].push({ ...witness(tp, transform, layer, i, u, v, z), width, pos: a ? v : u,
                    inside: cuts.some(([lo, hi]) => t >= lo && t <= hi),
                    clear: role !== "overhang_wall" && Math.abs(delta) >= 0.995 * length && Math.min(t, 1 - t) * length >= width / 2 });
            }
        }
        if (contacts.length) contact.sampledAreaMm2 = mm(union(contacts) * roof.width);
        if (included) {
            coverage.checked++;
            result.layers ??= [layer.index, layer.index];
            result.layers[1] = layer.index;
        } else coverage.excluded++;
        wallSamples(rows, tolerance, (side, sample) => {
            if (nearer(samples[side], sample.zMm)) samples[side] = sample;
        });
    }
    if (gap) return { ...result, reason: gap };
    for (const side of [inside, outside]) for (const key in side) if (side[key] !== null) side[key] = mm(side[key]);
    const wallPasses = samples.inside?.passes ?? null;
    const primary = requested.layer_height && schedule.firstMismatch ||
        (mask ? contact.roof : requested.wall_loops ? samples.inside : witnesses.sparseMm);
    Object.assign(result, { inside, outside, schedule, wallPasses, outsideWallPasses: samples.outside?.passes ?? null,
        wallSample: samples.inside ?? null, outsideWallSample: samples.outside ?? null, boundary: samples.boundary ?? null,
        sparseSample: !mask && witnesses.sparseMm ? sparseWindow(tp, transform, region, center, witnesses.sparseMm, tolerance) : null,
        at: primary?.at ?? Object.values(witnesses)[0]?.at ?? null, witnesses, ...(mask && { contact }),
        method: "Extrusion centrelines clipped at slab midpoints; orthogonal wall transects through the target or placement centre",
        tolerance: { zMm: Z_TOL, wallGapMm: tolerance } });
    if (mask) {
        if (!roof) result.reason = "No bridge underside identified in the mask";
        else if (!contact.crossing) result.reason = "No projected support crossing at the sampled roof; a supported control is needed";
        else result.status = "observed";
    } else if (!coverage.checked) result.reason = "No object extrusion in the target";
    else if (requested.layer_height && schedule.mismatches) {
        result.status = "contradicted";
        result.reason = "Observed object layer spacing differs from the requested height";
    } else if (requested.wall_loops && wallPasses === null) result.reason = "No unambiguous normal wall transect";
    else if (requested.wall_loops && wallPasses !== Number(requested.wall_loops)) {
        result.reason = "Sampled perimeter count differs; room for the requested offsets is unverified";
    } else if (requested.sparse_infill_density && !inside.sparseMm) result.reason = "No sparse core observed; opportunity unverified";
    else result.status = "observed";
    return result;
}
