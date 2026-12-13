// SPDX-License-Identifier: AGPL-3.0-or-later
// Nominal extrusion beads for one toolpath layer, as plain typed arrays (no three.js, so it is testable).
//
// Each extrusion is drawn the way slicer previews draw it: a prism along the move with the slicer's
// stated line width and layer height. Its top is at the nozzle and it hangs down by the height along the
// print-up direction. The cross-section is a hexagon approximating the rounded rectangle Slic3r-family
// slicers assume: full width at mid-height, flat top and bottom (width minus height). Where consecutive
// moves join at an angle, each is extended by its mitre so outer corners close; free ends get caps.
// A move without a stated width is a line, and one without a height is a flat ribbon at the nozzle, so
// unknown dimensions never look like measured ones.

// Floats per served segment: x0 y0 z0 x1 y1 z1, width, height, role + 32 * kind.
export const SEGMENT_FLOATS = 9;
export const EXTRUDE = 1;
const PROFILE = 6;
const JOIN_MM = 1e-4;

function normalize(v) {
    const l = Math.hypot(v[0], v[1], v[2]);
    return l > 0 ? [v[0] / l, v[1] / l, v[2] / l] : null;
}

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * @param {Float32Array} data packed segments of one layer
 * @param {{ up?: number[], hidden?: Set<number>, colorOf: (role: number) => number[], travel?: boolean, linesOnly?: boolean }} options
 *   linesOnly draws every extrusion as its centre line (the viewer's fallback past its bead budget).
 * @returns {{ beads: number, ribbons: number, lines: number,
 *   mesh: { position: Float32Array, color: Uint8Array, index: Uint32Array },
 *   line: { position: Float32Array, color: Uint8Array }, travel: Float32Array }}
 */
export function buildBeads(data, { up = [0, 0, 1], hidden = new Set(), colorOf, travel = false, linesOnly = false }) {
    const U = normalize(up) ?? [0, 0, 1];
    const n = Math.floor(data.length / SEGMENT_FLOATS);
    // kind of drawing per segment: 0 skip, 1 bead, 2 ribbon, 3 line, 4 travel
    const draw = new Uint8Array(n);
    let beads = 0, ribbons = 0, lines = 0, travels = 0;
    for (let j = 0; j < n; j++) {
        const o = j * SEGMENT_FLOATS;
        const code = data[o + 8];
        const kind = Math.floor(code / 32);
        if (kind !== EXTRUDE) {
            if (travel) {
                draw[j] = 4;
                travels++;
            }
            continue;
        }
        if (hidden.has(code % 32)) continue;
        const d = [data[o + 3] - data[o], data[o + 4] - data[o + 1], data[o + 5] - data[o + 2]];
        const w = data[o + 6], h = data[o + 7];
        const side = normalize(cross(d, U));
        if (linesOnly || !(w > 0) || !side) {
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

    // Mitre extension where bead j-1 ends exactly where bead j starts.
    const extendStart = new Float32Array(n);
    const extendEnd = new Float32Array(n);
    const joinedStart = new Uint8Array(n);
    const joinedEnd = new Uint8Array(n);
    for (let j = 1; j < n; j++) {
        if (draw[j] !== 1 || draw[j - 1] !== 1) continue;
        const a = (j - 1) * SEGMENT_FLOATS, b = j * SEGMENT_FLOATS;
        if (Math.abs(data[a + 3] - data[b]) > JOIN_MM || Math.abs(data[a + 4] - data[b + 1]) > JOIN_MM
            || Math.abs(data[a + 5] - data[b + 2]) > JOIN_MM) continue;
        const d0 = normalize([data[a + 3] - data[a], data[a + 4] - data[a + 1], data[a + 5] - data[a + 2]]);
        const d1 = normalize([data[b + 3] - data[b], data[b + 4] - data[b + 1], data[b + 5] - data[b + 2]]);
        const c = Math.max(-1, Math.min(1, dot(d0, d1)));
        // tan(turn / 2), capped at 1 so a reversal ends half a width past the point, like a round end.
        const t = Math.min(1, Math.sqrt((1 - c) / (1 + c + 1e-12)));
        extendEnd[j - 1] = (data[a + 6] / 2) * t;
        extendStart[j] = (data[b + 6] / 2) * t;
        // A joined end is covered by its neighbour, so it gets no cap.
        joinedEnd[j - 1] = 1;
        joinedStart[j] = 1;
    }

    const vertexCount = beads * PROFILE * 2 + ribbons * 4;
    const position = new Float32Array(vertexCount * 3);
    const color = new Uint8Array(vertexCount * 3);
    // 6 side quads per bead plus up to two 4-triangle caps; 2 triangles per ribbon.
    let indexCount = 0;
    for (let j = 0; j < n; j++) {
        if (draw[j] === 1) indexCount += 36 + (joinedStart[j] ? 0 : 12) + (joinedEnd[j] ? 0 : 12);
        else if (draw[j] === 2) indexCount += 6;
    }
    const index = new Uint32Array(indexCount);
    const linePosition = new Float32Array(lines * 6);
    const lineColor = new Uint8Array(lines * 6);
    const travelPosition = new Float32Array(travels * 6);

    let v = 0, ix = 0, l = 0, t = 0;
    const put = (x, y, z, c) => {
        position[v * 3] = x;
        position[v * 3 + 1] = y;
        position[v * 3 + 2] = z;
        color[v * 3] = c[0];
        color[v * 3 + 1] = c[1];
        color[v * 3 + 2] = c[2];
        return v++;
    };
    const byte = (rgb) => rgb.map((x) => Math.max(0, Math.min(255, Math.round(x * 255))));
    const colorCache = new Map();
    const colorFor = (role) => {
        let c = colorCache.get(role);
        if (!c) colorCache.set(role, (c = byte(colorOf(role))));
        return c;
    };

    for (let j = 0; j < n; j++) {
        const kind = draw[j];
        if (!kind) continue;
        const o = j * SEGMENT_FLOATS;
        const x0 = data[o], y0 = data[o + 1], z0 = data[o + 2], x1 = data[o + 3], y1 = data[o + 4], z1 = data[o + 5];
        if (kind === 4) {
            travelPosition.set([x0, y0, z0, x1, y1, z1], t * 6);
            t++;
            continue;
        }
        const c = colorFor(data[o + 8] % 32);
        if (kind === 3) {
            linePosition.set([x0, y0, z0, x1, y1, z1], l * 6);
            lineColor.set([...c, ...c], l * 6);
            l++;
            continue;
        }
        const d = normalize([x1 - x0, y1 - y0, z1 - z0]);
        const s = normalize(cross(d, U));
        const w = data[o + 6] / 2;
        if (kind === 2) {
            const base = v;
            put(x0 + s[0] * w, y0 + s[1] * w, z0 + s[2] * w, c);
            put(x0 - s[0] * w, y0 - s[1] * w, z0 - s[2] * w, c);
            put(x1 - s[0] * w, y1 - s[1] * w, z1 - s[2] * w, c);
            put(x1 + s[0] * w, y1 + s[1] * w, z1 + s[2] * w, c);
            index.set([base, base + 1, base + 2, base, base + 2, base + 3], ix);
            ix += 6;
            continue;
        }
        const h = data[o + 7];
        const a = Math.max(0, w - h / 2);
        // Hexagon around the move, (side offset, up offset) from the nozzle point, counter-clockwise seen
        // from the move's start looking along it.
        const profile = [[a, 0], [w, -h / 2], [a, -h], [-a, -h], [-w, -h / 2], [-a, 0]];
        const es = extendStart[j];
        const ee = extendEnd[j];
        const p0 = [x0 - d[0] * es, y0 - d[1] * es, z0 - d[2] * es];
        const p1 = [x1 + d[0] * ee, y1 + d[1] * ee, z1 + d[2] * ee];
        const base = v;
        for (const p of [p0, p1]) {
            for (const [so, uo] of profile) {
                put(p[0] + s[0] * so + U[0] * uo, p[1] + s[1] * so + U[1] * uo, p[2] + s[2] * so + U[2] * uo, c);
            }
        }
        for (let k = 0; k < PROFILE; k++) {
            const k1 = (k + 1) % PROFILE;
            const a0 = base + k, a1 = base + k1, b0 = base + PROFILE + k, b1 = base + PROFILE + k1;
            index.set([a0, b0, b1, a0, b1, a1], ix);
            ix += 6;
        }
        if (!joinedStart[j]) {
            index.set([base, base + 2, base + 1, base, base + 3, base + 2, base, base + 4, base + 3, base, base + 5, base + 4], ix);
            ix += 12;
        }
        if (!joinedEnd[j]) {
            const e = base + PROFILE;
            index.set([e, e + 1, e + 2, e, e + 2, e + 3, e, e + 3, e + 4, e, e + 4, e + 5], ix);
            ix += 12;
        }
    }
    return {
        beads, ribbons, lines,
        mesh: { position, color, index },
        line: { position: linePosition, color: lineColor },
        travel: travelPosition,
    };
}
