// SPDX-License-Identifier: MIT
// Nominal extrusion beads for one toolpath layer, as plain typed arrays (no three.js, so it is testable).
//
// A bead is the slicer's stated geometry swept along the path, the way a nozzle lays it down: a
// cross-section of the stated line width and layer height whose top is at the nozzle and which hangs down
// along the print-up direction. As in slicer previews, the cross-section is a diamond (top at the nozzle,
// full width half a height below it, bottom one height below) whose vertices carry the outward normals
// of the inscribed ellipse (up, right, down, left). Interpolated, those make it shade as a rounded tube.
// This follows the approach of the Bambu Studio legacy G-code viewer and PrusaSlicer's libvgcode (both
// draw a width x height diamond around a centre half a layer below the nozzle, with radial normals);
// it is an independent implementation, not their code.
//
// Consecutive moves form a chain, and chains that end where another of the same role starts (a loop's
// seam, or a path resumed after a wipe or travel) are linked. Where two moves meet, both end on shared
// geometry: a gentle turn shares one mitred cross-section, and a sharper turn or a reversal sweeps the
// outer side around the nozzle point (a round join, as a round nozzle makes) with the inner side pinned
// to the bead's centre there. A width or height change gets a closed step. Only free ends are capped,
// rounded half a width past the endpoint as a round nozzle leaves them (slicers stop a loop just short of
// its start, and the rounded ends meet over that seam gap as they do in slicer previews). Nothing pokes
// outside the region the stated bead could cover.
//
// A move without a stated width is a line, and one without a height is a flat ribbon at the nozzle, so
// unknown dimensions never look like measured ones.

// Floats per served segment: x0 y0 z0 x1 y1 z1, width, height, role + 32 * kind + 128 * tool.
export const SEGMENT_FLOATS = 9;
export const segmentSlot = (code) => (code >> 7) + 1;
export const segmentKind = (code) => (code >> 5) & 3;
export const EXTRUDE = 1;

export function railEntry(text, layers) {
    const match = /^(\d+(?:\.\d*)?|\.\d+)\s*(mm)?$/i.exec(text.trim());
    if (!match) return null;
    const n = Number(match[1]);
    if (!match[2] && !match[1].includes(".")) return n >= 1 && n <= layers.length ? n - 1 : null;
    return n <= layers.at(-1)[0] ? nearestLayer(layers, n) : null;
}

export function gripDirection(dy) {
    return dy < 0 ? "top" : dy > 0 ? "bottom" : null;
}
// Turns up to this share one mitred cross-section (its outer corner is at most 2% past the round join).
export const MITRE_MAX_RAD = Math.PI / 8;
// A round join adds a cross-section every this many radians of turn.
export const SWEEP_STEP_RAD = Math.PI / 8;
// Endpoints closer than this are the same point.
export const JOIN_MM = 1e-3;
const RING = 4;
const CAP_STEPS = 8;

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function normalize(v) {
    const l = Math.hypot(v[0], v[1], v[2]);
    return l > 0 && Number.isFinite(l) ? [v[0] / l, v[1] / l, v[2] / l] : null;
}

// Rotates v about the unit axis u by angle a (Rodrigues).
function rotate(v, u, a) {
    const c = Math.cos(a), s = Math.sin(a), k = dot(u, v) * (1 - c), x = cross(u, v);
    return [v[0] * c + x[0] * s + u[0] * k, v[1] * c + x[1] * s + u[1] * k, v[2] * c + x[2] * s + u[2] * k];
}

/**
 * Cross-section of a bead of width w and height h, as (side, up) offsets from the nozzle point, with the
 * outward unit normals of the ellipse inscribed in the w x h box. Order: clockwise seen looking along the
 * move with side to the right (top, right, bottom, left).
 */
export function beadProfile(w, h) {
    return {
        points: [[0, 0], [w / 2, -h / 2], [0, -h], [-w / 2, -h / 2]],
        normals: [[0, 1], [1, 0], [0, -1], [-1, 0]],
    };
}

class Grow {
    constructor(Type, size = 1024) {
        this.Type = Type;
        this.a = new Type(size);
        this.n = 0;
    }

    push(...values) {
        if (this.n + values.length > this.a.length) {
            const next = new this.Type(Math.max(this.a.length * 2, this.n + values.length));
            next.set(this.a.subarray(0, this.n));
            this.a = next;
        }
        for (const v of values) this.a[this.n++] = v;
    }

    final() {
        return this.a.slice(0, this.n);
    }
}

/**
 * @param {Float32Array} data packed segments of one layer
 * @param {{ up?: number[], hidden?: Set<number>, hiddenFilaments?: Set<number>, colorOf: (role: number, slot: number) => number[], travel?: boolean, linesOnly?: boolean }} options
 *   linesOnly draws every extrusion as its centre line (the viewer's fallback past its bead budget).
 */
export function buildBeads(data, { up = [0, 0, 1], hidden = new Set(), hiddenFilaments = new Set(), colorOf, travel = false, linesOnly = false }) {
    const U = normalize(up) ?? [0, 0, 1];
    const count = Math.floor(data.length / SEGMENT_FLOATS);
    // Drawing per segment: 0 skip, 1 bead, 2 ribbon, 3 line, 4 travel.
    const draw = new Uint8Array(count);
    let beads = 0, ribbons = 0, lines = 0, travels = 0;
    for (let j = 0; j < count; j++) {
        const o = j * SEGMENT_FLOATS;
        const code = data[o + 8];
        if (segmentKind(code) !== EXTRUDE) {
            if (travel) {
                draw[j] = 4;
                travels++;
            }
            continue;
        }
        if (hidden.has(code % 32) || hiddenFilaments.has(segmentSlot(code))) continue;
        const d = [data[o + 3] - data[o], data[o + 4] - data[o + 1], data[o + 5] - data[o + 2]];
        const w = data[o + 6], h = data[o + 7];
        if (linesOnly || !(w > 0) || !normalize(cross(d, U))) {
            draw[j] = 3;
            lines++;
        } else if (!(h > 0)) {
            draw[j] = 2;
            ribbons++;
        } else {
            draw[j] = 1;
            beads++;
        }
    }

    const P = (j, end) => {
        const o = j * SEGMENT_FLOATS + (end ? 3 : 0);
        return [data[o], data[o + 1], data[o + 2]];
    };
    const role = (j) => data[j * SEGMENT_FLOATS + 8] % 32;
    const slot = (j) => segmentSlot(data[j * SEGMENT_FLOATS + 8]);
    const same = (a, b) => Math.abs(a[0] - b[0]) <= JOIN_MM && Math.abs(a[1] - b[1]) <= JOIN_MM && Math.abs(a[2] - b[2]) <= JOIN_MM;

    // Chains of consecutive beads that meet end to start.
    const chains = [];
    let current = null;
    for (let j = 0; j < count; j++) {
        if (draw[j] !== 1) {
            current = null;
            continue;
        }
        if (current && slot(current.at(-1)) === slot(j) && same(P(current.at(-1), true), P(j, false))) current.push(j);
        else chains.push((current = [j]));
    }
    // Link a chain to one that starts where it ends, with the same role (a seam, or a resumed path).
    const key = (p) => `${Math.round(p[0] / JOIN_MM)},${Math.round(p[1] / JOIN_MM)},${Math.round(p[2] / JOIN_MM)}`;
    const startsAt = new Map();
    chains.forEach((c, i) => {
        const k = key(P(c[0], false));
        if (!startsAt.has(k)) startsAt.set(k, []);
        startsAt.get(k).push(i);
    });
    const next = new Int32Array(chains.length).fill(-1);
    const prev = new Int32Array(chains.length).fill(-1);
    chains.forEach((c, i) => {
        const end = P(c.at(-1), true);
        for (const t of startsAt.get(key(end)) ?? []) {
            if (prev[t] !== -1 || slot(chains[t][0]) !== slot(c.at(-1)) || role(chains[t][0]) !== role(c.at(-1)) || !same(end, P(chains[t][0], false))) continue;
            next[i] = t;
            prev[t] = i;
            break;
        }
    });
    const sequences = [];
    const seen = new Uint8Array(chains.length);
    const follow = (i) => {
        const segs = [];
        let c = i;
        do {
            seen[c] = 1;
            segs.push(...chains[c]);
            c = next[c];
        } while (c !== -1 && !seen[c]);
        return { segs, closed: c === i };
    };
    for (let i = 0; i < chains.length; i++) if (prev[i] === -1) sequences.push(follow(i));
    for (let i = 0; i < chains.length; i++) if (!seen[i]) sequences.push(follow(i));

    const position = new Grow(Float32Array);
    const normal = new Grow(Int8Array);
    const color = new Grow(Uint8Array);
    const index = new Grow(Uint32Array);
    let vertices = 0;
    const stats = { caps: 0, mitred: 0, swept: 0, closedLoops: 0 };
    const byte = (rgb) => rgb.map((x) => Math.max(0, Math.min(255, Math.round(x * 255))));
    const colors = new Map();
    const colorFor = (j) => {
        const code = data[j * SEGMENT_FLOATS + 8];
        let c = colors.get(code);
        if (!c) colors.set(code, (c = byte(colorOf(role(j), slot(j)))));
        return c;
    };
    const profiles = new Map();
    const profileOf = (w, h) => {
        const k = `${w},${h}`;
        let p = profiles.get(k);
        if (!p) profiles.set(k, (p = beadProfile(w, h)));
        return p;
    };
    const pinnedCache = new Map();
    const pinned = (prof, inner) => {
        let byInner = pinnedCache.get(prof);
        if (!byInner) pinnedCache.set(prof, (byInner = []));
        if (!byInner[inner]) {
            const points = prof.points.slice();
            points[inner] = [0, points[inner][1]];
            byInner[inner] = { points, normals: prof.normals };
        }
        return byInner[inner];
    };
    const vertex = (p, n, c) => {
        position.push(p[0], p[1], p[2]);
        normal.push(Math.round(n[0] * 127), Math.round(n[1] * 127), Math.round(n[2] * 127));
        color.push(c[0], c[1], c[2]);
        return vertices++;
    };
    // A cross-section at point p: offsets along `side` (scaled for a mitre) and U; normals use `sideUnit`.
    const ring = (p, side, sideUnit, prof, c) => {
        const first = vertices;
        for (let k = 0; k < RING; k++) {
            const [so, uo] = prof.points[k];
            const [ns, nu] = prof.normals[k];
            vertex([p[0] + side[0] * so + U[0] * uo, p[1] + side[1] * so + U[1] * uo, p[2] + side[2] * so + U[2] * uo],
                [sideUnit[0] * ns + U[0] * nu, sideUnit[1] * ns + U[1] * nu, sideUnit[2] * ns + U[2] * nu], c);
        }
        return first;
    };
    // One packed move per ring band (eight triangles), including swept joints and end caps.
    const bands = new Grow(Uint32Array);
    let owner;
    const band = (a, b) => {
        bands.push(owner);
        for (let k = 0; k < RING; k++) {
            const k1 = (k + 1) % RING;
            index.push(a + k, b + k1, b + k, a + k, a + k1, b + k1);
        }
    };
    // A rounded end: the half of the cross-section on side `side` swept half a turn about U through the
    // move's direction, as a round nozzle leaves the end of a line. Its edges meet the end cross-section.
    const cap = (p, side, prof, c) => {
        let last = -1;
        for (let i = 0; i <= CAP_STEPS; i++) {
            const turned = rotate(side, U, (Math.PI * i) / CAP_STEPS);
            const r = ring(p, turned, turned, pinned(prof, 3), c);
            if (last >= 0) band(last, r);
            last = r;
        }
        stats.caps++;
    };

    for (const { segs, closed } of sequences) {
        const m = segs.length;
        const seg = segs.map((j) => {
            const o = j * SEGMENT_FLOATS;
            const p0 = P(j, false), p1 = P(j, true);
            const d = normalize([p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]]);
            const s = normalize(cross(d, U));
            const w = data[o + 6], h = data[o + 7];
            return { p0, p1, d, s, w, h, role: role(j), prof: profileOf(w, h), c: colorFor(j) };
        });
        // Joint k is between segment k - 1 (or the last, when closed) and segment k.
        const joint = new Array(m).fill(null);
        for (let k = closed ? 0 : 1; k < m; k++) {
            const a = seg[(k + m - 1) % m], b = seg[k];
            const turn = Math.atan2(dot(U, cross(a.d, b.d)), dot(a.d, b.d));
            const sameSize = Math.abs(a.w - b.w) < 1e-4 && Math.abs(a.h - b.h) < 1e-4;
            const shared = Math.abs(turn) <= MITRE_MAX_RAD && sameSize && a.role === b.role;
            joint[k] = { turn, sameSize, shared, ring: -1 };
            if (shared) {
                const bis = normalize([a.s[0] + b.s[0], a.s[1] + b.s[1], a.s[2] + b.s[2]]) ?? b.s;
                const scale = 1 / Math.max(1e-6, dot(bis, b.s));
                joint[k].ring = ring(b.p0, bis.map((v) => v * scale), bis, b.prof, b.c);
                stats.mitred++;
            }
        }
        const startRing = new Int32Array(m);
        const endRing = new Int32Array(m);
        for (let k = 0; k < m; k++) {
            const b = seg[k];
            startRing[k] = joint[k]?.shared ? joint[k].ring : ring(b.p0, b.s, b.s, b.prof, b.c);
            const after = joint[(k + 1) % m];
            const hasAfter = k + 1 < m || closed;
            endRing[k] = hasAfter && after?.shared ? after.ring : ring(b.p1, b.s, b.s, b.prof, b.c);
            owner = segs[k];
            band(startRing[k], endRing[k]);
        }
        for (let k = 0; k < m; k++) {
            const j = joint[k];
            if (!j || j.shared) continue;
            owner = segs[k];
            const a = seg[(k + m - 1) % m], b = seg[k];
            const steps = Math.max(1, Math.ceil(Math.abs(j.turn) / SWEEP_STEP_RAD - 1e-9));
            // The outer side sweeps around the nozzle point; the inner side is pinned to the bead's centre
            // there, so nothing on the inside turns back on itself.
            const inner = j.turn >= 0 ? 3 : 1;
            let last = endRing[(k + m - 1) % m];
            for (let i = 0; i <= steps; i++) {
                const t = i / steps;
                const side = i === steps ? b.s : rotate(a.s, U, j.turn * t);
                const prof = j.sameSize ? b.prof : profileOf(a.w + (b.w - a.w) * t, a.h + (b.h - a.h) * t);
                const r = ring(b.p0, side, side, pinned(prof, inner), t < 0.5 ? a.c : b.c);
                band(last, r);
                last = r;
            }
            band(last, startRing[k]);
            stats.swept++;
        }
        if (closed) stats.closedLoops++;
        else {
            const first = seg[0], end = seg[m - 1];
            owner = segs[0];
            cap(first.p0, first.s.map((v) => -v), first.prof, first.c);
            owner = segs[m - 1];
            cap(end.p1, end.s, end.prof, end.c);
        }
    }

    // Ribbons (no stated height): flat at the nozzle, facing up.
    const nU = U;
    const linePosition = new Float32Array(lines * 6);
    const lineColor = new Uint8Array(lines * 6);
    const travelPosition = new Float32Array(travels * 6);
    const ribbonMoves = new Uint32Array(ribbons), lineMoves = new Uint32Array(lines), travelMoves = new Uint32Array(travels);
    let ribbon = 0;
    let l = 0, t = 0;
    for (let j = 0; j < count; j++) {
        const kind = draw[j];
        if (kind < 2) continue;
        const [x0, y0, z0] = P(j, false);
        const [x1, y1, z1] = P(j, true);
        if (kind === 4) {
            travelMoves[t] = j;
            travelPosition.set([x0, y0, z0, x1, y1, z1], t++ * 6);
            continue;
        }
        const c = colorFor(j);
        if (kind === 3) {
            lineMoves[l] = j;
            linePosition.set([x0, y0, z0, x1, y1, z1], l * 6);
            lineColor.set([...c, ...c], l++ * 6);
            continue;
        }
        const d = normalize([x1 - x0, y1 - y0, z1 - z0]);
        const s = normalize(cross(d, U));
        const w = data[j * SEGMENT_FLOATS + 6] / 2;
        ribbonMoves[ribbon++] = j;
        const base = vertices;
        vertex([x0 + s[0] * w, y0 + s[1] * w, z0 + s[2] * w], nU, c);
        vertex([x0 - s[0] * w, y0 - s[1] * w, z0 - s[2] * w], nU, c);
        vertex([x1 - s[0] * w, y1 - s[1] * w, z1 - s[2] * w], nU, c);
        vertex([x1 + s[0] * w, y1 + s[1] * w, z1 + s[2] * w], nU, c);
        index.push(base, base + 2, base + 1, base, base + 3, base + 2);
    }

    const bandMoves = bands.final();
    const ribbonStart = bandMoves.length * RING * 2;
    return {
        beads, ribbons, lines, ...stats,
        lineMoves, travelMoves,
        faceMove: (face) => face < ribbonStart ? bandMoves[Math.floor(face / (RING * 2))] : ribbonMoves[Math.floor((face - ribbonStart) / 2)],
        mesh: { position: position.final(), normal: normal.final(), color: color.final(), index: index.final() },
        line: { position: linePosition, color: lineColor },
        travel: travelPosition,
    };
}

// Change map roles: a toolpath overlay recolours each layer shown by whether each extrusion is in
// both slices, only in A, or only in B. Hidden ones are left out (A's copy of a shared path, and line
// types the user hid).
export const CHANGE_HIDDEN = 28;
export const CHANGE_BOTH = 29;
export const CHANGE_ONLY_A = 30;
export const CHANGE_ONLY_B = 31;
// A path is shared when at least this share of it lies within half a line width of the other slice's paths.
const SHARED_FRACTION = 0.8;

function extrusionIndex(data, hidden, cell) {
    const grid = new Map();
    const count = data.length / SEGMENT_FLOATS;
    for (let j = 0; j < count; j++) {
        const o = j * SEGMENT_FLOATS;
        const code = data[o + 8];
        if (segmentKind(code) !== EXTRUDE || hidden(code)) continue;
        const pad = Math.max(data[o + 6] || 0.4, 0.1);
        const x0 = Math.floor((Math.min(data[o], data[o + 3]) - pad) / cell), x1 = Math.floor((Math.max(data[o], data[o + 3]) + pad) / cell);
        const y0 = Math.floor((Math.min(data[o + 1], data[o + 4]) - pad) / cell), y1 = Math.floor((Math.max(data[o + 1], data[o + 4]) + pad) / cell);
        for (let x = x0; x <= x1; x++) {
            for (let y = y0; y <= y1; y++) {
                const key = x * 100003 + y;
                const list = grid.get(key);
                if (list) list.push(o);
                else grid.set(key, [o]);
            }
        }
    }
    return grid;
}

function nearSegment(data, o, x, y, tol) {
    const ax = data[o], ay = data[o + 1], dx = data[o + 3] - ax, dy = data[o + 4] - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
    const ex = ax + t * dx - x, ey = ay + t * dy - y;
    return ex * ex + ey * ey <= tol * tol;
}

function classify(data, other, hidden, otherHidden, cell, onlyRole, sharedRole, original) {
    const grid = extrusionIndex(other, otherHidden, cell);
    const out = Float32Array.from(original);
    const count = data.length / SEGMENT_FLOATS;
    const counts = { shared: 0, only: 0 };
    for (let j = 0; j < count; j++) {
        const o = j * SEGMENT_FLOATS;
        const code = data[o + 8];
        if (segmentKind(code) !== EXTRUDE) continue;
        if (hidden(code)) {
            out[o + 8] = (code & ~31) + CHANGE_HIDDEN;
            continue;
        }
        const tol = Math.max(data[o + 6] || 0.4, 0.1) / 2;
        const len = Math.hypot(data[o + 3] - data[o], data[o + 4] - data[o + 1]);
        const n = Math.min(200, Math.max(2, Math.ceil(len / Math.max(tol, 0.25)) + 1));
        let hits = 0;
        for (let s = 0; s < n; s++) {
            const t = s / (n - 1);
            const x = data[o] + t * (data[o + 3] - data[o]), y = data[o + 1] + t * (data[o + 4] - data[o + 1]);
            const list = grid.get(Math.floor(x / cell) * 100003 + Math.floor(y / cell));
            if (list?.some((p) => nearSegment(other, p, x, y, tol))) hits++;
        }
        const shared = hits / n >= SHARED_FRACTION;
        counts[shared ? "shared" : "only"]++;
        out[o + 8] = (code & ~31) + (shared ? sharedRole : onlyRole);
    }
    return { data: out, counts };
}

// Segment endpoints moved by a row-major 4x4 matrix (a slice's model-to-bed placement).
function placed(data, m) {
    if (!m) return data;
    const out = data.slice();
    for (let i = 0; i < data.length; i += SEGMENT_FLOATS) for (const o of [i, i + 3]) {
        const x = data[o], y = data[o + 1], z = data[o + 2];
        out[o] = m[0] * x + m[1] * y + m[2] * z + m[3];
        out[o + 1] = m[4] * x + m[5] * y + m[6] * z + m[7];
        out[o + 2] = m[8] * x + m[9] * y + m[10] * z + m[11];
    }
    return out;
}

/**
 * Compares two toolpath layers (A and B, served segments) and returns copies whose role codes are the
 * change map roles. B carries the shared paths (CHANGE_BOTH); A's copies of them are CHANGE_HIDDEN.
 * Paths are matched on the bed as printed: toBedA and toBedB (row-major 4x4, each slice's model-to-bed
 * placement) put both in the common bed frame, and matching is in plan view there, within half the
 * path's line width, so pass the layers nearest in print height. The copies keep each side's own coordinates.
 * Hidden line types are role indices, per side since two slices may number roles differently.
 */
export function changeMap(a, b, { hidden = new Set(), hiddenA = hidden, hiddenB = hidden, slotsA, slotsB, toBedA = null, toBedB = null } = {}) {
    const cell = 1;
    const pa = placed(a, toBedA), pb = placed(b, toBedB);
    const omitA = (code) => hiddenA.has(code % 32) || slotsA?.has(segmentSlot(code));
    const omitB = (code) => hiddenB.has(code % 32) || slotsB?.has(segmentSlot(code));
    const ca = classify(pa, pb, omitA, omitB, cell, CHANGE_ONLY_A, CHANGE_HIDDEN, a);
    const cb = classify(pb, pa, omitB, omitA, cell, CHANGE_ONLY_B, CHANGE_BOTH, b);
    return { a: ca.data, b: cb.data, onlyA: ca.counts.only, onlyB: cb.counts.only, shared: cb.counts.shared };
}

// Completion is decided at the displayed nozzle Z, not the bottom of a possibly thicker layer.
const pastTop = (z, top) => z > top + 1e-6;

/**
 * Each layer of the other slice goes with the nearest rail layer at or below the other slice's top
 * (the lower on a tie). Finer layers are drawn once, and a staggered last layer stays in the history
 * rather than being matched to a rail layer on which only the taller print is still running.
 * Returns a Map from rail layer index to the other slice's layer indexes (possibly none). If the
 * finer slice hits the window limit, drop whole groups from the bottom, not just one side's paths.
 * Heights are each slice's print Z values in order.
 */
export function overlayLayerGroups(heights, otherHeights, from, to, maxBelow = Infinity) {
    const groups = new Map();
    for (let i = from; i <= to; i++) groups.set(i, []);
    const top = otherHeights.at(-1);
    const last = heights.findLastIndex((z) => !pastTop(z, top));
    if (from > last) return groups;
    let best = 0;
    let count = 0;
    for (let p = 0; p < otherHeights.length; p++) {
        const z = otherHeights[p];
        while (best < last && z > (heights[best] + heights[best + 1]) / 2) best++;
        if (best > to) break;
        if (best < from) continue;
        groups.get(best).push(p);
        count++;
    }
    while (count > maxBelow + 1 && from < to) {
        count -= groups.get(from).length;
        groups.delete(from++);
    }
    if (count > maxBelow + 1) groups.set(to, groups.get(to).slice(-maxBelow - 1));
    return groups;
}

export function overlayWindow(rail, layer, below, other, maxBelow) {
    return overlayLayerGroups(rail.map(([z]) => z), other.map(([z]) => z), Math.max(0, layer - below), layer, maxBelow);
}

/** The layer whose print Z is nearest z (the lower on a tie). */
export function nearestLayer(layers, z) {
    let best = 0;
    for (let i = 1; i < layers.length; i++) if (Math.abs(layers[i][0] - z) < Math.abs(layers[best][0] - z)) best = i;
    return best;
}

/**
 * Which slice of a toolpath comparison the shared print-height rail runs through: the one that prints
 * taller, whatever the A/B order (A on a tie). Layers are each slice's [print Z, layer height] rows.
 */
export function railSide(layersA, layersB) {
    return pastTop(layersB.at(-1)[0], layersA.at(-1)[0]) ? "b" : "a";
}

/**
 * Where the other slice is at a rail position (the rail slice's current layer and how many below it are
 * shown): its layer at the same print height and a window down to the rail window's lowest height, at
 * most `max` layers below. Once the rail's print Z exceeds the other's top, the other has
 * finished: its window ends at its top layer and none of it is the current layer. A window wholly above
 * its top keeps just that top layer, as finished history.
 */
export function followRail(railLayers, layer, below, otherLayers, max = Infinity) {
    const last = otherLayers.length - 1;
    const top = otherLayers[last][0];
    const low = Math.max(0, layer - below);
    const finished = pastTop(railLayers[layer][0], top);
    const at = finished ? last : nearestLayer(otherLayers, railLayers[layer][0]);
    const from = nearestLayer(otherLayers, railLayers[low][0]);
    return { layer: at, below: Math.min(max, Math.max(0, at - from)), finished };
}
