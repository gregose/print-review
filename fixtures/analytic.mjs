// SPDX-License-Identifier: MIT
// Analytic measurement fixtures. Run `node fixtures/analytic.mjs` to regenerate the committed STLs;
// the tests check that the committed files still match this generator byte for byte.
//
//   hollow-cube.stl  20 mm cube with a sealed 16 x 16 x 14 mm cavity: 2 mm side walls, 3 mm floor and roof
//   tube.stl         96-sided cylinder, outer D 20 mm, through hole D 6 mm, 10 mm tall
//   pin.stl          96-sided pin D 5 mm, 14 mm tall, coaxial with the tube hole (nominal 0.5 mm radial gap)
//   wall-ladder.stl  2 mm base with ten 8 mm tall walls, 0.2 to 2.0 mm thick in 0.2 mm steps
//   overhang-tee.stl 26 x 20 x 18 mm tee: 6 mm stem, a flat 12 mm overhang on one side and a 45 degree one on the other

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SEGMENTS = 96;
export const CUBE = { outer: [[0, 0, 0], [20, 20, 20]], cavity: [[2, 2, 3], [18, 18, 17]] };
export const TUBE = { outerRadius: 10, holeRadius: 3, height: 10, center: [0, 0] };
export const PIN = { radius: 2.5, z: [-2, 12], center: [0, 0] };
// Wall 2 mm thick with a steep chamfer on top: in-plane width falls from 2 mm at z 3 to 0.6 mm at z 4.
// The chamfer is tilted atan(1.4) = 54.5 deg from the opposite face, outside the default 30 deg filter.
export const CHAMFER = { profile: [[0, 0], [2, 0], [2, 3], [0.6, 4], [0, 4]], depth: 10 };
export const LADDER = { thicknesses: [0.2, 0.4, 0.6, 0.8, 1.0, 1.2, 1.4, 1.6, 1.8, 2.0], gap: 3, margin: 3, base: 2, height: 10, depth: 10 };

const QUADS = [
    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5],
    [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7],
];

export function box([x0, y0, z0], [x1, y1, z1], inward = false) {
    const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
    return QUADS.map((f) => (inward ? [f[0], f[2], f[1]] : f).map((i) => v[i]));
}

function ring(radius, z, [cx, cy]) {
    return Array.from({ length: SEGMENTS }, (_, i) => {
        const a = (2 * Math.PI * i) / SEGMENTS;
        return [cx + radius * Math.cos(a), cy + radius * Math.sin(a), z];
    });
}

const flip = ([a, b, c]) => [a, c, b];

// Prism side over a ring of radius r with outward normals, or facing the axis for a hole wall.
function wall(r, z0, z1, center, inward) {
    const lo = ring(r, z0, center);
    const hi = ring(r, z1, center);
    const out = [];
    for (let i = 0; i < SEGMENTS; i++) {
        const j = (i + 1) % SEGMENTS;
        const a = [lo[i], lo[j], hi[j]];
        const b = [lo[i], hi[j], hi[i]];
        out.push(inward ? flip(a) : a, inward ? flip(b) : b);
    }
    return out;
}

export function tube() {
    const { outerRadius: R, holeRadius: r, height: h, center } = TUBE;
    const tris = [...wall(R, 0, h, center, false), ...wall(r, 0, h, center, true)];
    for (const [z, up] of [[0, false], [h, true]]) {
        const o = ring(R, z, center);
        const n = ring(r, z, center);
        for (let i = 0; i < SEGMENTS; i++) {
            const j = (i + 1) % SEGMENTS;
            const a = [n[i], o[i], o[j]];
            const b = [n[i], o[j], n[j]];
            tris.push(up ? a : flip(a), up ? b : flip(b));
        }
    }
    return tris;
}

export function pin() {
    const { radius, z: [z0, z1], center } = PIN;
    const tris = wall(radius, z0, z1, center, false);
    const c0 = [center[0], center[1], z0];
    const c1 = [center[0], center[1], z1];
    const lo = ring(radius, z0, center);
    const hi = ring(radius, z1, center);
    for (let i = 0; i < SEGMENTS; i++) {
        const j = (i + 1) % SEGMENTS;
        tris.push([c1, hi[i], hi[j]], [c0, lo[j], lo[i]]);
    }
    return tris;
}

export function hollowCube() {
    return [...box(...CUBE.outer), ...box(...CUBE.cavity, true)];
}

// Comb profile in the XZ plane, counter-clockwise, extruded along +Y. The bottom edge carries a vertex
// under every wall face so the strip triangulation below has no T-junctions.
export function ladderProfile() {
    const { thicknesses, gap, margin, base, height } = LADDER;
    const walls = [];
    let x = margin;
    for (const t of thicknesses) {
        walls.push([x, x + t]);
        x += t + gap;
    }
    const width = x - gap + margin;
    const xs = [0, ...walls.flat(), width];
    const profile = xs.map((v) => [v, 0]);
    profile.push([width, base]);
    for (const [x0, x1] of walls.slice().reverse()) profile.push([x1, base], [x1, height], [x0, height], [x0, base]);
    profile.push([0, base]);
    return { profile, walls, width, xs };
}

export function ladder() {
    const { profile, walls, xs } = ladderProfile();
    const { depth, base, height } = LADDER;
    const P = (x, z, y) => [x, y, z];
    const quads = [];
    for (let i = 0; i + 1 < xs.length; i++) quads.push([xs[i], 0, xs[i + 1], base]);
    for (const [x0, x1] of walls) quads.push([x0, base, x1, height]);
    const tris = [];
    // A counter-clockwise (x, z) triangle maps to a -Y normal, so the y = 0 cap keeps this order.
    for (const [x0, z0, x1, z1] of quads) {
        const cap = [[x0, z0], [x1, z0], [x1, z1], [x0, z1]];
        for (const [a, b, c] of [[0, 1, 2], [0, 2, 3]]) {
            tris.push([P(...cap[a], 0), P(...cap[b], 0), P(...cap[c], 0)]);
            tris.push([P(...cap[a], depth), P(...cap[c], depth), P(...cap[b], depth)]);
        }
    }
    const n = profile.length;
    for (let i = 0; i < n; i++) {
        const [p, q] = [profile[i], profile[(i + 1) % n]];
        tris.push([P(...p, 0), P(...q, depth), P(...q, 0)], [P(...p, 0), P(...p, depth), P(...q, depth)]);
    }
    return tris;
}

// Convex (x, z) profile, counter-clockwise, extruded along +Y.
export function chamferWall() {
    const { profile, depth } = CHAMFER;
    const P = ([x, z], y) => [x, y, z];
    const tris = [];
    for (let i = 1; i + 1 < profile.length; i++) {
        tris.push([P(profile[0], 0), P(profile[i], 0), P(profile[i + 1], 0)]);
        tris.push([P(profile[0], depth), P(profile[i + 1], depth), P(profile[i], depth)]);
    }
    const n = profile.length;
    for (let i = 0; i < n; i++) {
        const [p, q] = [profile[i], profile[(i + 1) % n]];
        tris.push([P(p, 0), P(q, depth), P(q, 0)], [P(p, 0), P(p, depth), P(q, depth)]);
    }
    return tris;
}

// Simple (x, z) polygon, counter-clockwise, extruded along +Y by ear clipping. Its stem is 6 mm wide and 10 mm
// tall. The left arm hangs 12 mm out over nothing with a flat underside (a 90 degree overhang); the right arm's
// underside rises at 45 degrees from the stem (marginal: supported only with a threshold angle above 45).
export const OVERHANG = { profile: [[12, 0], [18, 0], [18, 10], [26, 18], [0, 18], [0, 10], [12, 10]], depth: 20 };

function cross([ax, az], [bx, bz], [cx, cz]) {
    return (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
}

export function earClip(profile) {
    const ring = profile.map((_, i) => i);
    const out = [];
    const inside = (p, a, b, c) => cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0;
    while (ring.length > 3) {
        const n = ring.length;
        const at = ring.findIndex((_, k) => {
            const [a, b, c] = [ring[(k + n - 1) % n], ring[k], ring[(k + 1) % n]].map((i) => profile[i]);
            if (cross(a, b, c) <= 0) return false;
            return !ring.some((i) => ![ring[(k + n - 1) % n], ring[k], ring[(k + 1) % n]].includes(i) && inside(profile[i], a, b, c));
        });
        if (at < 0) throw new Error("profile is not a simple counter-clockwise polygon");
        out.push([ring[(at + n - 1) % n], ring[at], ring[(at + 1) % n]]);
        ring.splice(at, 1);
    }
    out.push([...ring]);
    return out;
}

export function overhangTee() {
    const { profile, depth } = OVERHANG;
    const P = ([x, z], y) => [x, y, z];
    const tris = [];
    for (const [a, b, c] of earClip(profile)) {
        tris.push([P(profile[a], 0), P(profile[b], 0), P(profile[c], 0)]);
        tris.push([P(profile[a], depth), P(profile[c], depth), P(profile[b], depth)]);
    }
    const n = profile.length;
    for (let i = 0; i < n; i++) {
        const [p, q] = [profile[i], profile[(i + 1) % n]];
        tris.push([P(p, 0), P(q, depth), P(q, 0)], [P(p, 0), P(p, depth), P(q, depth)]);
    }
    return tris;
}

export function binaryStl(triangles, name) {
    const buffer = Buffer.alloc(84 + triangles.length * 50);
    buffer.write(`print-review analytic fixture: ${name}`.slice(0, 80), 0, "latin1");
    buffer.writeUInt32LE(triangles.length, 80);
    triangles.forEach((tri, i) => {
        const base = 84 + i * 50;
        const [a, b, c] = tri;
        const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const l = Math.hypot(...n) || 1;
        n.forEach((value, k) => buffer.writeFloatLE(value / l, base + k * 4));
        tri.flat().forEach((value, k) => buffer.writeFloatLE(value, base + 12 + k * 4));
    });
    return buffer;
}

export const FIXTURES = {
    "hollow-cube.stl": hollowCube,
    "tube.stl": tube,
    "pin.stl": pin,
    "wall-ladder.stl": ladder,
    "chamfer-wall.stl": chamferWall,
    "overhang-tee.stl": overhangTee,
};

export function generate() {
    return Object.fromEntries(Object.entries(FIXTURES).map(([name, make]) => [name, binaryStl(make(), name)]));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    const dir = new URL(".", import.meta.url);
    for (const [name, data] of Object.entries(generate())) writeFileSync(new URL(name, dir), data);
}
