// SPDX-License-Identifier: MIT
// Planned extrusion coverage. Each model bead's footprint is tested against the plastic planned on
// the slab beneath it, matched by physical height rather than layer index. Work in the slicer's XY frame.
import { createHash } from "node:crypto";
import { ruleResult, finding, unavailable, UNSUPPORTED_KEYS, isUnsupportedRule } from "./analysis.mjs";
import { apply } from "./mesh.mjs";
import { round } from "./measure.mjs";
import { EXTRUDE, ROLES } from "./gcode.mjs";
import { moveXY } from "./extruder-offset.mjs";
import { bedRegion } from "./modifier-paths.mjs";

export { UNSUPPORTED_KEYS, isUnsupportedRule };

// G-code writes Z to three decimals; a bead's bottom is Z minus its height.
const ZTOL = 0.002;
const CELL = 4;
const PRESENCE_CELL = 1;
const PATH_POINTS = 17;
const CHUNK = 8;
const PITCH_REACH = 20;
const PITCH_SAMPLES = 48;
const MERGE = 0.01;
const SUBJECT = new Set(["outer_wall", "inner_wall", "overhang_wall", "solid_infill", "top_surface", "bottom_surface", "bridge", "gap_fill"]);
const KIND = {
    outer_wall: 0, inner_wall: 0, overhang_wall: 0, sparse_infill: 0, solid_infill: 0, top_surface: 0, bottom_surface: 0,
    bridge: 0, gap_fill: 0, support_interface: 1, support: 2, support_transition: 2, raft: 2, raft_or_support: 2, other: 3,
};
const KINDS = ["model", "interface", "support", "unclassified", "bed"];
// Roles drawn as spaced lines. Openings between their lines narrower than the measured pitch close.
const PATTERN = new Set(["support", "support_transition", "support_interface", "sparse_infill", "raft_or_support"]);
const SUPPORT_KINDS = new Set(["support", "support_transition", "support_interface"]);
const names = { unsupportedSpan: "Unsupported span", unanchored: "Unanchored" };
const mm = (x) => round(x, 4);
const hash = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const KEY_OFFSET = 1 << 20;
const cellKey = (ix, iy) => (ix + KEY_OFFSET) * 2097152 + (iy + KEY_OFFSET);
// Four times the largest measured presence record, kept for matching regions across revisions; see docs/development.md.
const PRESENCE_LIMIT = 4 * 3_428_352;

export function unsupportedRules({ inputHash, coverage }) {
    return UNSUPPORTED_KEYS.map((key) => ruleResult({
        rule: `slice.${key}`, version: 1, inputHash, scope: "Placed model", category: "process risk",
        method: "Union of planned bead footprints on the slab beneath, matched by print height, with support and interface at their measured gap",
        tolerance: { zMm: ZTOL, spanMm: "max(bead width, resolution)" }, coverage: { ...coverage },
    }));
}

// Parameter interval of segment a->b inside the stadium of radius R about segment c->d, or null.
function clipStadium(ax, ay, bx, by, cx, cy, dx, dy, R) {
    const sx = bx - ax, sy = by - ay;
    let lo = Infinity, hi = -Infinity;
    const take = (a, b) => {
        if (a > b) return;
        if (a < lo) lo = a;
        if (b > hi) hi = b;
    };
    const disc = (px, py) => {
        const fx = ax - px, fy = ay - py;
        const A = sx * sx + sy * sy;
        const C = fx * fx + fy * fy - R * R;
        if (A < 1e-18) {
            if (C <= 0) take(0, 1);
            return;
        }
        const B = 2 * (fx * sx + fy * sy);
        const D = B * B - 4 * A * C;
        if (D < 0) return;
        const root = Math.sqrt(D);
        take((-B - root) / (2 * A), (-B + root) / (2 * A));
    };
    disc(cx, cy);
    disc(dx, dy);
    const ex = dx - cx, ey = dy - cy, length = Math.hypot(ex, ey);
    if (length > 1e-9) {
        const ux = ex / length, uy = ey / length;
        let a = 0, b = 1;
        const bound = (p, step, min, max) => {
            if (Math.abs(step) < 1e-12) {
                if (p < min || p > max) { a = 1; b = 0; }
                return;
            }
            const first = (min - p) / step, second = (max - p) / step;
            a = Math.max(a, Math.min(first, second));
            b = Math.min(b, Math.max(first, second));
        };
        bound((ax - cx) * ux + (ay - cy) * uy, sx * ux + sy * uy, 0, length);
        bound(-(ax - cx) * uy + (ay - cy) * ux, -sx * uy + sy * ux, -R, R);
        take(a, b);
    }
    lo = Math.max(0, lo);
    hi = Math.min(1, hi);
    return lo <= hi ? [lo, hi] : null;
}

function union(list) {
    const out = [];
    for (const [lo, hi] of list.sort((a, b) => a[0] - b[0])) {
        const last = out.at(-1);
        if (last && last[1] >= lo - 1e-9) last[1] = Math.max(last[1], hi);
        else out.push([lo, hi]);
    }
    return out;
}

function complement(merged) {
    const out = [];
    let at = 0;
    for (const [lo, hi] of merged) {
        if (lo > at + 1e-9) out.push([at, lo]);
        at = Math.max(at, hi);
    }
    if (at < 1 - 1e-9) out.push([at, 1]);
    return out;
}

// Every grid cell a segment passes through, corners included.
function traverse(ax, ay, bx, by, cell, visit) {
    let ix = Math.floor(ax / cell), iy = Math.floor(ay / cell);
    const ex = Math.floor(bx / cell), ey = Math.floor(by / cell);
    visit(ix, iy);
    const dx = bx - ax, dy = by - ay;
    const sx = Math.sign(dx), sy = Math.sign(dy);
    let tx = dx ? ((sx > 0 ? (ix + 1) * cell : ix * cell) - ax) / dx : Infinity;
    let ty = dy ? ((sy > 0 ? (iy + 1) * cell : iy * cell) - ay) / dy : Infinity;
    const stepX = dx ? cell / Math.abs(dx) : Infinity, stepY = dy ? cell / Math.abs(dy) : Infinity;
    for (let guard = Math.abs(ex - ix) + Math.abs(ey - iy) + 4; (ix !== ex || iy !== ey) && guard-- > 0;) {
        if (tx < ty && ix !== ex) { ix += sx; tx += stepX; }
        else if (ty < tx && iy !== ey) { iy += sy; ty += stepY; }
        else {
            if (ix !== ex) { ix += sx; tx += stepX; }
            if (iy !== ey) { iy += sy; ty += stepY; }
        }
        visit(ix, iy);
    }
}

// A line pattern's closing reaches across its gaps, not beyond the ends of its lines.
function shorten(ax, ay, bx, by, d) {
    const length = Math.hypot(bx - ax, by - ay);
    if (length <= 2 * d) return [(ax + bx) / 2, (ay + by) / 2, (ax + bx) / 2, (ay + by) / 2];
    const k = d / length;
    return [ax + (bx - ax) * k, ay + (by - ay) * k, bx - (bx - ax) * k, by - (by - ay) * k];
}

function nearestOnSegment(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const length2 = dx * dx + dy * dy;
    const t = length2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length2)) : 0;
    return [ax + t * dx, ay + t * dy];
}

// The plastic planned on one layer, with the cell indexes a footprint query needs.
class Slab {
    constructor(layer) {
        this.layer = layer;
        this.z = layer.z;
        this.ax = []; this.ay = []; this.bx = []; this.by = [];
        this.r = []; this.top = []; this.h = []; this.kind = []; this.role = []; this.chain = []; this.move = [];
        this.R = [];
        this.solid = new Map();
        this.pattern = new Map();
        this.maxH = 0;
        this.maxR = [0, 0];
        this.seen = null;
    }

    add(move, role, kind, a, b, z, width, height, chain) {
        const id = this.ax.length;
        this.ax.push(a[0]); this.ay.push(a[1]); this.bx.push(b[0]); this.by.push(b[1]);
        this.r.push(width / 2); this.top.push(z); this.h.push(height); this.kind.push(kind); this.role.push(role);
        this.chain.push(chain); this.move.push(move);
        this.maxH = Math.max(this.maxH, height);
        return id;
    }

    // Close the line patterns by their measured pitch, then index every bead by the cells its centreline crosses.
    finish(shape) {
        const byRole = new Map();
        for (let id = 0; id < this.ax.length; id++) {
            if (!PATTERN.has(this.role[id])) continue;
            if (!byRole.has(this.role[id])) byRole.set(this.role[id], []);
            byRole.get(this.role[id]).push(id);
        }
        for (const [role, ids] of byRole) shape.pitch(this, role, ids);
        for (let id = 0; id < this.ax.length; id++) {
            const pattern = PATTERN.has(this.role[id]);
            const grid = pattern ? this.pattern : this.solid;
            this.R[id] ??= this.r[id];
            this.maxR[pattern ? 1 : 0] = Math.max(this.maxR[pattern ? 1 : 0], this.R[id]);
            shape.work += 1;
            traverse(this.ax[id], this.ay[id], this.bx[id], this.by[id], CELL, (ix, iy) => {
                const key = cellKey(ix, iy);
                const list = grid.get(key);
                if (list) list.push(id);
                else grid.set(key, [id]);
                shape.work += 1;
            });
        }
        this.seen = new Int32Array(this.ax.length);
    }

    // Beads whose cells meet a box grown by `margin`, each once per token.
    gather(grid, x0, y0, x1, y1, margin, token, out, shape) {
        const ix0 = Math.floor((x0 - margin) / CELL), ix1 = Math.floor((x1 + margin) / CELL);
        const iy0 = Math.floor((y0 - margin) / CELL), iy1 = Math.floor((y1 + margin) / CELL);
        for (let ix = ix0; ix <= ix1; ix++) {
            for (let iy = iy0; iy <= iy1; iy++) {
                shape.work += 1;
                const list = grid.get(cellKey(ix, iy));
                if (!list) continue;
                for (const id of list) {
                    if (this.seen[id] === token) continue;
                    this.seen[id] = token;
                    out.push(id);
                }
            }
        }
    }
}

export function checkUnsupported(data, rules, { workLimit, regionLimit, region, inputHash }) {
    const { layers, pts, roles, kind, widths, heights, lines, config, transform } = data;
    const [spanRule, anchorRule] = rules;
    const resolution = Number(config.resolution) || 0;
    const gap = Math.max(0, ...["support_top_z_distance", "support_material_contact_distance", "raft_contact_distance"]
        .map((key) => Number(config[key])).filter(Number.isFinite));
    const coverage = {
        checked: 0, total: layers.length, excluded: 0, moves: 0, work: 0, supportGapMm: mm(gap),
        excludedRegions: { plannedBridge: { count: 0, longestMm: 0 }, short: 0, pitch: 0 },
        pitchMm: {},
        ...(region && { region: { moves: 0 } }),
    };
    const shape = { work: 0, pitch: (slab, role, ids) => measurePitch(slab, role, ids, shape) };
    let interrupted, problem;
    // A bead is in the region where its footprint meets it. Z is the bead's mid-height, where slicers cut a modifier.
    const band = region?.target.shape === "height" ? region.target : null;
    const bed = region && !band ? bedRegion(region.target, transform, region.positions) : null;
    if (region && !band && !bed) problem = "Region geometry unavailable";
    // Intervals of the move whose footprint meets the region; a bead that only clips its edge is found by sub-width steps.
    function reachOf(m) {
        const z = mm(m.bottom + m.height / 2);
        if (band) return z >= band.fromMm && z < band.toMm ? [[0, 1]] : [];
        if (!bed) return [];
        const dx = m.b[0] - m.a[0], dy = m.b[1] - m.a[1];
        const cuts = bed.cuts(m.a[0], m.a[1], z, dx, dy);
        if (cuts.length) {
            const pad = m.length ? m.r / m.length : 0;
            return union(cuts.map(([lo, hi]) => [Math.max(0, lo - pad), Math.min(1, hi + pad)]));
        }
        if (!bed.touches(m.a[0], m.a[1], z, dx, dy, m.r, cuts)) return [];
        const n = Math.max(1, Math.ceil(m.length / (2 * m.r)));
        const hits = [];
        for (let k = 0; k < n; k++) {
            const sx = m.a[0] + dx * k / n, sy = m.a[1] + dy * k / n, part = bed.cuts(sx, sy, z, dx / n, dy / n);
            if (part.length || bed.touches(sx, sy, z, dx / n, dy / n, m.r, part)) hits.push([k / n, (k + 1) / n]);
        }
        shape.work += n;
        return union(hits);
    }
    // Any part of the span, not its midpoint; the span is reported whole.
    function spanReaches(span) {
        const pieces = span.wrap ? [span.run, span.wrap] : [span.run];
        return pieces.some(({ s0, s1 }) => span.chain.some((m) => {
            const lo = Math.max(s0, m.offset), hi = Math.min(s1, m.offset + m.length);
            if (hi - lo <= 1e-9) return false;
            const t0 = (lo - m.offset) / m.length, t1 = (hi - m.offset) / m.length;
            return m.reach.some(([a, b]) => a < t1 - 1e-9 && b > t0 + 1e-9);
        }));
    }

    // One pass: where the print lies, how tall a bead is, and where support was planned.
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, maxHeight = 0;
    const supportMoves = [];
    for (const layer of layers) {
        for (let i = layer.firstMove; i < layer.endMove; i++) {
            if (kind[i] !== EXTRUDE) continue;
            if (!(widths[i] > 0)) continue;
            const [a, b, c, d] = moveXY(data, i);
            for (const [x, y] of [[a, b], [c, d]]) {
                if (x < x0) x0 = x;
                if (x > x1) x1 = x;
                if (y < y0) y0 = y;
                if (y > y1) y1 = y;
            }
            if (heights[i] > maxHeight) maxHeight = heights[i];
            if (SUPPORT_KINDS.has(ROLES[roles[i]])) supportMoves.push(i);
        }
    }
    shape.work += kind.length;
    const lookback = gap + 2 * maxHeight + 2 * ZTOL;
    const cols = Math.ceil((x1 - x0) / PRESENCE_CELL) + 1, rows = Math.ceil((y1 - y0) / PRESENCE_CELL) + 1;
    const presence = { cellMm: PRESENCE_CELL, origin: [x0, y0], cols, rows, layers: [] };
    const presenceBytes = Math.ceil(cols * rows / 8);

    const slabs = [], checked = [];
    const groups = [];
    let ordinal = 0, token = 0, lastChecked = -1, window = [];

    function measurePitch(slab, role, ids, owner) {
        const step = Math.max(1, Math.floor(ids.length / PITCH_SAMPLES));
        const deltas = [];
        const roleGrid = new Map();
        for (const id of ids) {
            traverse(slab.ax[id], slab.ay[id], slab.bx[id], slab.by[id], CELL, (ix, iy) => {
                const key = cellKey(ix, iy);
                if (roleGrid.has(key)) roleGrid.get(key).push(id);
                else roleGrid.set(key, [id]);
            });
        }
        const reach = Math.ceil(PITCH_REACH / CELL);
        for (let n = 0; n < ids.length; n += step) {
            const s = ids[n];
            const dx = slab.bx[s] - slab.ax[s], dy = slab.by[s] - slab.ay[s];
            const length = Math.hypot(dx, dy);
            if (length < 4 * slab.r[s]) continue;
            const mx = (slab.ax[s] + slab.bx[s]) / 2, my = (slab.ay[s] + slab.by[s]) / 2;
            const ux = dx / length, uy = dy / length;
            let best = Infinity;
            const cx = Math.floor(mx / CELL), cy = Math.floor(my / CELL);
            for (let ix = cx - reach; ix <= cx + reach; ix++) {
                for (let iy = cy - reach; iy <= cy + reach; iy++) {
                    owner.work += 1;
                    for (const c of roleGrid.get(cellKey(ix, iy)) ?? []) {
                        if (c === s) continue;
                        const ex = slab.bx[c] - slab.ax[c], ey = slab.by[c] - slab.ay[c];
                        const lengthC = Math.hypot(ex, ey);
                        if (!lengthC || Math.abs(ux * ey - uy * ex) / lengthC > 0.342) continue;
                        const rx = mx - slab.ax[c], ry = my - slab.ay[c];
                        const t = (rx * ex + ry * ey) / (lengthC * lengthC);
                        if (t < 0 || t > 1) continue;
                        const delta = Math.abs(rx * ey - ry * ex) / lengthC;
                        if (delta > slab.r[s] + slab.r[c] - 1e-6 && delta < best && delta <= PITCH_REACH) best = delta;
                    }
                }
            }
            if (best < Infinity) deltas.push(best);
        }
        if (!deltas.length) return;
        deltas.sort((a, b) => a - b);
        const pitch = deltas[deltas.length >> 1];
        for (const id of ids) slab.R[id] = Math.max(slab.r[id], pitch / 2);
        const range = coverage.pitchMm[role] ??= { min: pitch, max: pitch };
        range.min = Math.min(range.min, pitch);
        range.max = Math.max(range.max, pitch);
    }

    // The plastic that rests under a bead, by kind. `plain` is the same cover without the line patterns' closing.
    function cover(m) {
        const byKind = [[], [], [], []], plain = [];
        let closed = false;
        const out = [];
        for (const slab of window) {
            if (slab.z > m.z - ZTOL || slab.z < m.bottom - gap - slab.maxH - ZTOL) continue;
            for (const [which, grid] of [[0, slab.solid], [1, slab.pattern]]) {
                if (!grid.size) continue;
                token += 1;
                out.length = 0;
                const margin = m.r + slab.maxR[which];
                const chunks = Math.max(1, Math.ceil(m.length / CHUNK));
                for (let c = 0; c < chunks; c++) {
                    const t0 = c / chunks, t1 = (c + 1) / chunks;
                    const ax = m.a[0] + (m.b[0] - m.a[0]) * t0, ay = m.a[1] + (m.b[1] - m.a[1]) * t0;
                    const bx = m.a[0] + (m.b[0] - m.a[0]) * t1, by = m.a[1] + (m.b[1] - m.a[1]) * t1;
                    slab.gather(grid, Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by), margin, token, out, shape);
                }
                for (const id of out) {
                    shape.work += 1;
                    const top = slab.top[id];
                    if (top > m.z - ZTOL) continue;
                    if (slab.kind[id] === 0 ? top < m.bottom - ZTOL : top < m.bottom - gap - slab.h[id] - ZTOL) continue;
                    const exact = clipStadium(m.a[0], m.a[1], m.b[0], m.b[1], slab.ax[id], slab.ay[id], slab.bx[id], slab.by[id], m.r + slab.r[id]);
                    if (exact) plain.push(exact);
                    if (slab.R[id] <= slab.r[id]) {
                        if (exact) byKind[slab.kind[id]].push(exact);
                        continue;
                    }
                    const [cx, cy, dx, dy] = shorten(slab.ax[id], slab.ay[id], slab.bx[id], slab.by[id], slab.R[id] - slab.r[id]);
                    const hit = clipStadium(m.a[0], m.a[1], m.b[0], m.b[1], cx, cy, dx, dy, m.r + slab.R[id]);
                    if (!hit) continue;
                    closed = true;
                    byKind[slab.kind[id]].push(hit);
                }
            }
        }
        return { byKind, plain, closed };
    }

    function chainRuns(chain) {
        // Uncovered intervals along one chain, merged across moves.
        const runs = [];
        let offset = 0, cur = null;
        for (const m of chain) {
            m.offset = offset;
            for (const [t0, t1] of m.uncovered) {
                const s0 = offset + t0 * m.length, s1 = offset + t1 * m.length;
                if (cur && s0 <= cur.s1 + MERGE) {
                    cur.s1 = Math.max(cur.s1, s1);
                    cur.endMove = m; cur.endT = t1;
                } else {
                    cur = { s0, s1, startMove: m, startT: t0, endMove: m, endT: t1, width: 0, height: 0, roleMm: {}, bbox: [Infinity, Infinity, -Infinity, -Infinity] };
                    runs.push(cur);
                }
                cur.roleMm[m.role] = (cur.roleMm[m.role] ?? 0) + (t1 - t0) * m.length;
                cur.width = Math.max(cur.width, m.r * 2);
                cur.height = Math.max(cur.height, m.height);
                for (const t of [t0, t1]) {
                    const x = m.a[0] + (m.b[0] - m.a[0]) * t, y = m.a[1] + (m.b[1] - m.a[1]) * t;
                    cur.bbox[0] = Math.min(cur.bbox[0], x); cur.bbox[1] = Math.min(cur.bbox[1], y);
                    cur.bbox[2] = Math.max(cur.bbox[2], x); cur.bbox[3] = Math.max(cur.bbox[3], y);
                }
            }
            offset += m.length;
        }
        return { runs, total: offset };
    }

    const pointAt = (m, t) => [m.a[0] + (m.b[0] - m.a[0]) * t, m.a[1] + (m.b[1] - m.a[1]) * t];
    // What plastic covers a chain position, by precedence.
    function kindAt(chain, s) {
        for (const m of chain) {
            if (s > m.offset + m.length + 1e-9 && m !== chain.at(-1)) continue;
            const t = m.length ? Math.min(1, Math.max(0, (s - m.offset) / m.length)) : 0;
            for (let rank = 0; rank < KINDS.length; rank++) {
                if (m.byKind[rank].some(([lo, hi]) => t >= lo - 1e-6 && t <= hi + 1e-6)) return KINDS[rank];
            }
            return null;
        }
        return null;
    }

    // A loop's seam is one point: a covered seam anchors both of its ends.
    function spanFrom(chain, run, wrap, total, layer, free) {
        const roleMm = { ...run.roleMm };
        for (const [name, length] of Object.entries(wrap?.roleMm ?? {})) roleMm[name] = (roleMm[name] ?? 0) + length;
        const roles = Object.keys(roleMm).sort((x, y) => roleMm[y] - roleMm[x] || (x < y ? -1 : 1));
        const role = roles[0];
        const first = run.startMove, last = (wrap ?? run).endMove;
        const length = wrap ? run.s1 - run.s0 + wrap.s1 - wrap.s0 : run.s1 - run.s0;
        const freeStart = free && !wrap && run.s0 <= MERGE;
        const freeEnd = free && !wrap && run.s1 >= total - MERGE;
        const anchor = freeStart && freeEnd ? "none" : freeStart ? "start" : freeEnd ? "end" : "both";
        const from = pointAt(first, run.startT), to = pointAt(last, (wrap ?? run).endT);
        const bbox = wrap ? [Math.min(run.bbox[0], wrap.bbox[0]), Math.min(run.bbox[1], wrap.bbox[1]),
            Math.max(run.bbox[2], wrap.bbox[2]), Math.max(run.bbox[3], wrap.bbox[3])] : run.bbox;
        const before = freeStart ? "free" : kindAt(chain, Math.max(0, run.s0 - MERGE / 2)) ?? "unclassified";
        const after = freeEnd ? "free" : kindAt(chain, Math.min(total, (wrap ?? run).s1 + MERGE / 2)) ?? "unclassified";
        return {
            rule: anchor === "both" ? "unsupportedSpan" : "unanchored", role, roles, anchor, ends: [before, after], lengthMm: length,
            width: Math.max(run.width, wrap?.width ?? 0), height: Math.max(run.height, wrap?.height ?? 0),
            top: first.z, bottom: first.bottom, layer: layer.index, ordinal, from, to, bbox, chain,
            moves: [first.i, last.i], run, wrap, total,
        };
    }

    function handle(chain, layer, slab) {
        const { runs, total } = chainRuns(chain);
        if (!runs.length) return;
        const loop = Math.hypot(chain[0].a[0] - chain.at(-1).b[0], chain[0].a[1] - chain.at(-1).b[1]) < 1e-3;
        const lead = runs[0].s0 <= MERGE, tail = runs.at(-1).s1 >= total - MERGE;
        // Only a loop that is uncovered everywhere has no anchor at its seam.
        const free = !loop || (runs.length === 1 && lead && tail);
        let wrapped = null;
        if (loop && runs.length > 1 && lead && tail) wrapped = [runs.pop(), runs.shift()];
        const spans = runs.map((run) => spanFrom(chain, run, null, total, layer, free));
        if (wrapped) spans.push(spanFrom(chain, wrapped[0], wrapped[1], total, layer, false));
        for (const span of spans) {
            if (region && !spanReaches(span)) continue;
            if (span.lengthMm < Math.max(span.width, resolution)) { coverage.excludedRegions.short++; continue; }
            if (span.role === "bridge" && span.roles.length === 1 && span.anchor === "both") {
                const planned = coverage.excludedRegions.plannedBridge;
                planned.count++;
                planned.longestMm = Math.max(planned.longestMm, mm(span.lengthMm));
                continue;
            }
            collect(span, layer, slab);
            if (interrupted) return;
        }
    }

    function collect(span, layer, slab) {
        const pad = span.width;
        const key = `${span.rule}:${span.role}`;
        const [a, b, c, d] = span.bbox;
        const matched = groups.filter((g) => g.key === key && g.lastOrdinal + 1 >= span.ordinal &&
            a <= g.max[0] + pad && c >= g.min[0] - pad && b <= g.max[1] + pad && d >= g.min[1] - pad);
        let group = matched[0];
        if (!group) {
            if (groups.length >= regionLimit) { interrupted = "Region limit reached"; return; }
            group = { key, rule: span.rule, role: span.role, first: span.layer, last: span.layer, lastOrdinal: span.ordinal,
                min: [a, b], max: [c, d], spans: 0, totalMm: 0, bottom: span.bottom, top: span.top, witness: null, peers: null };
            groups.push(group);
        }
        for (const other of matched.slice(1)) {
            group.first = Math.min(group.first, other.first);
            group.spans += other.spans;
            group.totalMm += other.totalMm;
            group.min = group.min.map((v, k) => Math.min(v, other.min[k]));
            group.max = group.max.map((v, k) => Math.max(v, other.max[k]));
            group.bottom = Math.min(group.bottom, other.bottom);
            group.top = Math.max(group.top, other.top);
            if (other.witness && (!group.witness || other.witness.lengthMm > group.witness.lengthMm)) group.witness = other.witness;
            groups.splice(groups.indexOf(other), 1);
        }
        group.last = Math.max(group.last, span.layer);
        group.lastOrdinal = Math.max(group.lastOrdinal, span.ordinal);
        group.min = [Math.min(group.min[0], a), Math.min(group.min[1], b)];
        group.max = [Math.max(group.max[0], c), Math.max(group.max[1], d)];
        group.bottom = Math.min(group.bottom, span.bottom);
        group.top = Math.max(group.top, span.top);
        group.spans++;
        group.totalMm += span.lengthMm;
        if (!group.witness || span.lengthMm > group.witness.lengthMm + 1e-9) {
            group.witness = { ...evidence(span, layer, slab), key };
        }
    }

    // Beside the witness: whether a covered neighbour on the same layer holds it, and where support lies.
    function evidence(span, layer, slab) {
        const m = pointOnSpan(span);
        const lateral = neighbourCovered(span, m, slab);
        const bottom = span.bottom;
        const reach = Math.max(10, span.lengthMm);
        const nearest = { support: null, interface: null };
        for (const i of supportMoves) {
            shape.work += 1;
            const k = i * 3;
            const top = pts[k + 5];
            if (top > bottom + ZTOL) break;
            const rank = ROLES[roles[i]] === "support_interface" ? "interface" : "support";
            const [qx, qy] = nearestOnSegment(m[0], m[1], ...moveXY(data, i));
            const distance = Math.hypot(qx - m[0], qy - m[1]) - widths[i] / 2;
            if (distance > reach) continue;
            const best = nearest[rank];
            const zGap = bottom - top;
            if (!best || distance < best.distanceMm - 1e-9 || (Math.abs(distance - best.distanceMm) <= 1e-9 && zGap < best.zGapMm)) {
                nearest[rank] = { distanceMm: Math.max(0, mm(distance)), zGapMm: mm(zGap) };
            }
        }
        let below = 1;
        for (const s of window) if (s.z >= bottom - gap - s.maxH - ZTOL && s.z <= bottom + ZTOL) below = Math.max(below, layer.index - s.layer.index);
        return { ...span, lateral, nearest, below, path: pathOf(span, PATH_POINTS), chain: undefined, run: undefined, wrap: undefined, mid: m };
    }

    // Points at even steps along the span, across the seam of a loop.
    function pathOf(span, count) {
        const { run, wrap, chain } = span;
        const at = (s) => {
            for (const m of chain) {
                if (s <= m.offset + m.length + 1e-9 || m === chain.at(-1)) return pointAt(m, m.length ? Math.min(1, Math.max(0, (s - m.offset) / m.length)) : 0);
            }
            return span.from;
        };
        const tail = run.s1 - run.s0, length = tail + (wrap ? wrap.s1 - wrap.s0 : 0);
        return Array.from({ length: count }, (_, k) => {
            const t = count > 1 ? length * k / (count - 1) : length / 2;
            return at(t <= tail || !wrap ? run.s0 + t : wrap.s0 + (t - tail));
        });
    }
    const pointOnSpan = (span) => pathOf(span, 3)[1];

    function neighbourCovered(span, m, slab) {
        token += 1;
        const out = [];
        const reach = span.width;
        for (const grid of [slab.solid, slab.pattern]) {
            slab.gather(grid, m[0], m[1], m[0], m[1], reach + slab.maxR[0] + slab.maxR[1], token, out, shape);
        }
        const chain = span.chain;
        const ids = new Set(chain.map((c) => c.i));
        for (const id of out) {
            if (ids.has(slab.move[id]) || slab.kind[id] !== 0) continue;
            const [qx, qy] = nearestOnSegment(m[0], m[1], slab.ax[id], slab.ay[id], slab.bx[id], slab.by[id]);
            if (Math.hypot(qx - m[0], qy - m[1]) > span.width / 2 + slab.r[id] + 5 * ZTOL) continue;
            const neighbour = { a: [qx, qy], b: [qx, qy], r: slab.r[id], length: 0, z: slab.top[id], bottom: slab.top[id] - slab.h[id] };
            const covers = cover(neighbour).byKind;
            if (covers.some((list) => list.length)) return true;
        }
        return false;
    }

    function mark(bits, a, b) {
        traverse(a[0] - x0, a[1] - y0, b[0] - x0, b[1] - y0, PRESENCE_CELL, (ix, iy) => {
            if (ix < 0 || iy < 0 || ix >= cols || iy >= rows) return;
            const bit = iy * cols + ix;
            bits[bit >> 3] |= 1 << (bit & 7);
        });
    }

    const keep = !region && presenceBytes * layers.length <= PRESENCE_LIMIT;
    for (const layer of layers) {
        const i = layer.index;
        if (i && layers[i - 1].z >= layer.z) { problem ??= "Non-increasing cut heights"; continue; }
        if (!Number.isFinite(layer.z)) { problem ??= "Cut height unavailable"; continue; }
        // Build this layer's plastic and the subject chains in one walk of its moves.
        const slab = new Slab(layer);
        const chains = [];
        let current = null, previous = -2, chainId = 0, bad = null;
        for (let n = layer.firstMove; n < layer.endMove; n++) {
            if (kind[n] !== EXTRUDE) { current = null; continue; }
            const name = ROLES[roles[n]];
            const rank = KIND[name];
            if (rank === undefined) { current = null; continue; }
            const w = widths[n], h = heights[n];
            if (!(w > 0 && Number.isFinite(w))) { bad ??= "Line width unavailable"; current = null; continue; }
            if (!(h > 0 && Number.isFinite(h))) { bad ??= "Line height unavailable"; current = null; continue; }
            const k = n * 3;
            const [x, y, u, v] = moveXY(data, n);
            const a = [x, y], b = [u, v], z = pts[k + 5];
            if (![...a, ...b, z].every(Number.isFinite)) { bad ??= "Path coordinates unavailable"; current = null; continue; }
            const joined = previous === n - 1 && current && data.tools?.[previous] === data.tools?.[n] && Math.hypot(a[0] - current.end[0], a[1] - current.end[1]) < 1e-3;
            if (!joined) chainId += 1;
            slab.add(n, name, rank, a, b, z, w, h, chainId);
            previous = n;
            if (SUBJECT.has(name)) {
                const move = { i: n, role: name, a, b, r: w / 2, height: h, z, bottom: z - h, length: Math.hypot(b[0] - a[0], b[1] - a[1]) };
                // One chain is a continuous stretch of model extrusion, whatever line types it passes through.
                let chain = joined && current.chain;
                if (chain) chain.moves.push(move);
                else chains.push(chain = { moves: [move] });
                current = { end: b, chain };
            } else current = { end: b, chain: null };
        }
        if (bad) { problem ??= bad; continue; }
        slab.finish(shape);
        if (shape.work > workLimit) { interrupted = "Path limit reached"; break; }
        const subjects = chains.reduce((count, c) => count + c.moves.length, 0);
        let bits = null;
        if (subjects) {
            ordinal += 1;
            if (keep) {
                bits = new Uint8Array(presenceBytes);
                presence.layers.push({ z: mm(layer.z), bottom: mm(layer.z - slab.maxH), bits });
            }
        }
        for (const { moves } of chains) {
            if (region) {
                let reaches = false;
                for (const m of moves) {
                    m.reach = reachOf(m);
                    reaches ||= m.reach.length > 0;
                }
                if (!reaches) continue;
            }
            const chain = [];
            for (const m of moves) {
                if (m.length < 1e-6) continue;
                coverage.moves++;
                if (region && m.reach.length) coverage.region.moves++;
                if (bits) mark(bits, m.a, m.b);
                shape.work += 1;
                if (shape.work > workLimit) { interrupted = "Path limit reached"; break; }
                let byKind = [[], [], [], [], []], uncovered;
                if (m.bottom <= ZTOL) {
                    // The bed carries the first layer.
                    byKind[4] = [[0, 1]];
                    uncovered = [];
                } else {
                    const found = cover(m);
                    byKind = [...found.byKind.map(union), []];
                    uncovered = complement(union(found.byKind.flat()));
                    if (found.closed) {
                        for (const [t0, t1] of complement(union(found.plain))) {
                            if ((t1 - t0) * m.length >= Math.max(m.r * 2, resolution) &&
                                !uncovered.some(([u0, u1]) => u0 < t1 - 1e-9 && u1 > t0 + 1e-9)) coverage.excludedRegions.pitch++;
                        }
                    }
                }
                chain.push({ ...m, byKind, uncovered: uncovered.filter(([t0, t1]) => (t1 - t0) * m.length > 1e-6) });
            }
            if (interrupted) break;
            if (chain.length) handle(chain, layer, slab);
            if (interrupted) break;
        }
        if (interrupted) break;
        slabs.push([mm(layer.z - (slab.maxH || layer.height || 0)), mm(layer.z)]);
        checked.push(layer.index);
        lastChecked = i;
        coverage.checked++;
        window.push(slab);
        window = window.filter((s) => s.z >= layer.z - lookback);
    }
    coverage.work = shape.work;

    // Spans that touch on a layer, or on neighbouring layers, are one place.
    const pad = Math.max(0, ...groups.map((g) => g.witness?.width ?? 0));
    for (const [n, a] of groups.entries()) {
        for (const b of groups.slice(n + 1)) {
            if (a.last + 1 < b.first || b.last + 1 < a.first) continue;
            if (a.min.some((v, k) => v > b.max[k] + pad) || b.min.some((v, k) => v > a.max[k] + pad)) continue;
            (a.peers ??= new Set()).add(b);
            (b.peers ??= new Set()).add(a);
        }
    }
    const visited = new Set();
    for (const g of groups) {
        if (!g.peers || visited.has(g)) continue;
        const feature = new Set([g]);
        for (const member of feature) {
            visited.add(member);
            for (const peer of member.peers) feature.add(peer);
        }
        const members = [...feature];
        if (new Set(members.map((m) => m.key)).size !== members.length) continue;
        const key = hash([inputHash, members.map(({ first, last, witness }) => [first, last, witness.from, witness.to]).sort()]);
        for (const member of members) member.featureKey = key;
    }
    for (const g of groups) record(g, g.rule === "unsupportedSpan" ? spanRule : anchorRule);

    function record(group, rule) {
        const { witness: w } = group;
        const layer = layers[w.layer];
        const point = (x, y, z) => apply(transform, [x, y, z]).map(mm);
        const cutHeightMm = mm(layer.z - (layer.height > 0 ? layer.height : w.height) / 2);
        const at = point(...w.mid, cutHeightMm);
        const cornersAt = (min, max, z0, z1) => [z0, z1].flatMap((z) => [min[0], max[0]].flatMap((x) => [min[1], max[1]].map((y) => point(x, y, z))));
        const corners = cornersAt(group.min, group.max, group.bottom, group.top);
        const boundsMm = { min: at.map((_, k) => Math.min(...corners.map((p) => p[k]))), max: at.map((_, k) => Math.max(...corners.map((p) => p[k]))) };
        const bedBoundsMm = { min: [mm(group.min[0]), mm(group.min[1]), mm(group.bottom)], max: [mm(group.max[0]), mm(group.max[1]), mm(group.top)] };
        const moves = w.moves.map((move) => ({ move, line: lines[move] }));
        const location = { at, boundsMm, bedBoundsMm, layer: w.layer, layerRange: [group.first, group.last],
            heightRangeMm: [mm(group.bottom), mm(group.top)], cutHeightMm, moves, below: w.below };
        const observed = {
            role: w.role, roles: w.roles, widthMm: mm(w.width), heightMm: mm(w.height), printZMm: mm(w.top), bottomZMm: mm(w.bottom),
            fromBed: w.from.map(mm), toBed: w.to.map(mm), pathBed: w.path.map((p) => p.map(mm)), spanMm: mm(w.lengthMm), anchor: w.anchor, ends: w.ends,
            nearest: w.nearest, lateral: w.lateral, spans: group.spans, totalMm: mm(group.totalMm),
            checkedLayers: Math.max(0, Math.min(group.last, lastChecked) - group.first + 1), totalLayers: group.last - group.first + 1,
        };
        const label = w.anchor === "both" ? names.unsupportedSpan : w.anchor === "none" ? "Unanchored extrusion" : `Unanchored ${w.anchor}`;
        finding(rule, { text: `${label} · ${Number(w.lengthMm.toFixed(1))} mm`, location, observed, featureKey: group.featureKey,
            region: boundsMm, severity: w.anchor === "both" || w.anchor === "end" ? "medium" : "high" });
    }

    for (const rule of rules) {
        rule.coverage = { ...coverage, excludedRegions: structuredClone(coverage.excludedRegions) };
        if (rule.status !== "pending") continue;
        if (interrupted) unavailable(rule, "interrupted", interrupted);
        else if (problem || (!coverage.moves && !coverage.checked)) unavailable(rule, "skipped", problem ?? "No model extrusion");
        else rule.status = "completed";
    }
    return { slabs, presence: keep && presence.layers.length ? presence : null };
}
