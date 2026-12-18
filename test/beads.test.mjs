// SPDX-License-Identifier: MIT
// Nominal extrusion beads: the geometry the viewer draws for each move, checked numerically.
import { test } from "node:test";
import assert from "node:assert/strict";
import "./support/register.mjs";

const { ToolpathLayer, SEGMENT_FLOATS } = await import("../com.github.copilot/extensions/print-review/lib/toolpath.mjs");
const beads = await import("../com.github.copilot/extensions/print-review/web/beads.js");

const near = (a, b, tol = 1e-4, what = "") => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} is not within ${tol} of ${b}`);
const grey = () => [0.5, 0.5, 0.5];
const W = 0.45;
const H = 0.2;
const TOL = 1e-3;

// Orca-style G-code: one entry per layer of [z, heightMarker | null, moves], moves as [x, y] extruding.
function gcode(layers, { width = W } = {}) {
    const out = ["M83", "G90", "G1 X0 Y0 F3000"];
    for (const [z, height, moves] of layers) {
        out.push(";LAYER_CHANGE", `;Z:${z}`);
        if (height !== null) out.push(`;HEIGHT:${height}`);
        out.push(`G1 Z${z}`, ";TYPE:Outer wall");
        if (width !== null) out.push(`;WIDTH:${width}`);
        const [first, ...rest] = moves;
        out.push(`G1 X${first[0]} Y${first[1]}`);
        for (const [x, y] of rest) out.push(`G1 X${x} Y${y} E0.5`);
    }
    return Buffer.from(out.join("\n") + "\n");
}

async function layerOf(layers, options = {}) {
    return ToolpathLayer.parse(gcode(layers, options), { label: "t", source: {}, transform: options.transform, frame: options.transform ? "model" : "bed" });
}

// Packed segments built directly: each [x0, y0, x1, y1, { w, h, z, role, kind }].
function packed(segments) {
    const out = new Float32Array(segments.length * SEGMENT_FLOATS);
    segments.forEach(([x0, y0, x1, y1, o = {}], i) => {
        const z = o.z ?? 1;
        out.set([x0, y0, z, x1, y1, z, o.w ?? W, o.h ?? H, (o.role ?? 1) + 32 * (o.kind ?? beads.EXTRUDE)], i * SEGMENT_FLOATS);
    });
    return out;
}

const path = (points, o) => points.slice(1).map((p, i) => [points[i][0], points[i][1], p[0], p[1], o]);

function extent(position, axis) {
    let lo = Infinity, hi = -Infinity;
    for (let i = axis; i < position.length; i += 3) {
        lo = Math.min(lo, position[i]);
        hi = Math.max(hi, position[i]);
    }
    return [lo, hi];
}

const vertexAt = (mesh, i) => [mesh.position[i * 3], mesh.position[i * 3 + 1], mesh.position[i * 3 + 2]];

// Non-degenerate triangles of a mesh.
function* triangles(mesh) {
    for (let t = 0; t < mesh.index.length; t += 3) {
        const ids = [mesh.index[t], mesh.index[t + 1], mesh.index[t + 2]];
        const [a, b, c] = ids.map((i) => vertexAt(mesh, i));
        const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        if (Math.hypot(...n) < 1e-9) continue;
        yield { ids, points: [a, b, c], n };
    }
}

// Every face points outward: its winding agrees with the normals its vertices carry.
function assertOutward(mesh) {
    for (const { ids, n } of triangles(mesh)) {
        const vn = [0, 0, 0];
        for (const i of ids) for (let k = 0; k < 3; k++) vn[k] += mesh.normal[i * 3 + k];
        // Faces in the plane of a join (half-faces at the turning point, inside the neighbouring bead)
        // carry side normals across them; only faces their normals actually describe are checked.
        const along = (n[0] * vn[0] + n[1] * vn[1] + n[2] * vn[2]) / (Math.hypot(...n) * (Math.hypot(...vn) || 1));
        if (Math.abs(along) < 0.2) continue;
        assert.ok(along > 0, "a face is wound against its normals");
    }
}

// Closed surface: every edge (by position) is used an even number of times, so nothing is left open.
function assertClosed(mesh) {
    const key = (p) => p.map((v) => Math.round(v / 1e-5)).join(",");
    const edges = new Map();
    for (let t = 0; t < mesh.index.length; t += 3) {
        const points = [0, 1, 2].map((k) => vertexAt(mesh, mesh.index[t + k]));
        for (let k = 0; k < 3; k++) {
            const a = key(points[k]), b = key(points[(k + 1) % 3]);
            if (a === b) continue;
            const e = a < b ? `${a}|${b}` : `${b}|${a}`;
            edges.set(e, (edges.get(e) ?? 0) + 1);
        }
    }
    const open = [...edges.values()].filter((n) => n % 2).length;
    assert.equal(open, 0, `${open} open edges`);
}

// Every vertex lies in the region the stated beads could cover: within half the width of the centre
// path (horizontally) and between the nozzle and one height below it.
function assertContained(mesh, points, { w = W, h = H, z = 1 } = {}) {
    for (let i = 0; i < mesh.position.length / 3; i++) {
        const [x, y, vz] = vertexAt(mesh, i);
        let best = Infinity;
        for (let k = 1; k < points.length; k++) {
            const [ax, ay] = points[k - 1], [bx, by] = points[k];
            const dx = bx - ax, dy = by - ay;
            const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
            best = Math.min(best, Math.hypot(x - ax - dx * t, y - ay - dy * t));
        }
        assert.ok(best <= w / 2 + TOL, `vertex ${[x, y, vz].map((v) => v.toFixed(4))} is ${best.toFixed(4)} mm from the path, past half the width`);
        assert.ok(vz <= z + TOL && vz >= z - h - TOL, `vertex z ${vz} is outside the bead's height`);
    }
}

function reachAlong(mesh, origin, dir) {
    let best = -Infinity;
    for (let i = 0; i < mesh.position.length / 3; i++) {
        const v = vertexAt(mesh, i);
        best = Math.max(best, (v[0] - origin[0]) * dir[0] + (v[1] - origin[1]) * dir[1]);
    }
    return best;
}

const build = (segments, extra = {}) => beads.buildBeads(packed(segments), { colorOf: grey, ...extra });
// The round join is a polygon with a vertex every SWEEP_STEP_RAD, so its outer edge sits at least this far out.
const ROUND_MIN = (W / 2) * Math.cos(beads.SWEEP_STEP_RAD / 2);

test("the viewer and the server agree on the packed segment layout", () => {
    assert.equal(beads.SEGMENT_FLOATS, SEGMENT_FLOATS);
});

test("the cross-section is a width x height diamond hanging from the nozzle, with radial normals", () => {
    const { points, normals } = beads.beadProfile(W, H);
    assert.deepEqual(points, [[0, 0], [W / 2, -H / 2], [0, -H], [-W / 2, -H / 2]]);
    assert.deepEqual(normals, [[0, 1], [1, 0], [0, -1], [-1, 0]]);
});

test("beads hang below the nozzle by their own layer height, so unequal layers stack without gaps or overlap", async () => {
    // A 0.3 mm first layer under a 0.2 mm layer: tops at 0.3 and 0.5.
    const tp = await layerOf([[0.3, 0.3, [[0, 0], [10, 0]]], [0.5, 0.2, [[0, 0], [10, 0]]]]);
    const first = beads.buildBeads(tp.pack(0), { up: tp.up, colorOf: grey });
    const second = beads.buildBeads(tp.pack(1), { up: tp.up, colorOf: grey });
    const [lo0, hi0] = extent(first.mesh.position, 2);
    const [lo1, hi1] = extent(second.mesh.position, 2);
    near(lo0, 0, 1e-6, "first layer bottom");
    near(hi0, 0.3, 1e-6, "first layer top");
    near(lo1, hi0, 1e-6, "second layer bottom meets the first layer's top");
    near(hi1, 0.5, 1e-6, "second layer top");
});

test("a single move keeps its stated width, with rounded ends half a width past its endpoints", () => {
    const one = build([[0, 0, 10, 0]]);
    const [xlo, xhi] = extent(one.mesh.position, 0);
    near(xlo, -W / 2, 1e-6, "rounded start");
    near(xhi, 10 + W / 2, 1e-6, "rounded end");
    assertContained(one.mesh, [[0, 0], [10, 0]]);
    const [ylo, yhi] = extent(one.mesh.position, 1);
    near(ylo, -W / 2, 1e-6, "half width");
    near(yhi, W / 2, 1e-6, "half width");
    assert.equal(one.caps, 2);
    assertOutward(one.mesh);
    assertClosed(one.mesh);
});

test("a 90 degree corner joins as one tube: nothing pokes out, and the outer corner is filled", () => {
    const pts = [[0, 0], [10, 0], [10, 10]];
    const corner = build(path(pts));
    assert.equal(corner.caps, 2, "only the free ends are capped");
    assert.equal(corner.swept, 1);
    assertContained(corner.mesh, pts);
    assert.ok(reachAlong(corner.mesh, [10, 0], [Math.SQRT1_2, -Math.SQRT1_2]) >= ROUND_MIN - TOL, "outer corner left open");
    assertOutward(corner.mesh);
    assertClosed(corner.mesh);
});

test("an acute corner and a reversal stay within the bead and fill their outside", () => {
    const a = (150 * Math.PI) / 180;
    const pts = [[0, 0], [10, 0], [10 + 5 * Math.cos(a), 5 * Math.sin(a)]];
    const acute = build(path(pts));
    assertContained(acute.mesh, pts);
    // Outward at the corner: away from both legs.
    const ox = 1 - Math.cos(a), oy = -Math.sin(a), ol = Math.hypot(ox, oy);
    assert.ok(reachAlong(acute.mesh, [10, 0], [ox / ol, oy / ol]) >= ROUND_MIN - TOL, "acute outer corner left open");
    assertOutward(acute.mesh);
    assertClosed(acute.mesh);

    const back = [[0, 0], [10, 0], [0, 0]];
    const reversal = build(path(back));
    assertContained(reversal.mesh, back);
    const reach = reachAlong(reversal.mesh, [10, 0], [1, 0]);
    assert.ok(reach >= ROUND_MIN - TOL && reach <= W / 2 + TOL, `the reversal's rounded end reaches ${reach} mm`);
    assertOutward(reversal.mesh);
    assertClosed(reversal.mesh);
});

test("gentle turns share one mitred cross-section", () => {
    const a = (10 * Math.PI) / 180;
    const pts = [[0, 0], [10, 0], [10 + 10 * Math.cos(a), 10 * Math.sin(a)]];
    const gentle = build(path(pts));
    assert.equal(gentle.mitred, 1);
    assert.equal(gentle.swept, 0);
    // The mitre point is at most 1 / cos(turn / 2) of half a width from the path.
    for (let i = 0; i < gentle.mesh.position.length / 3; i++) {
        const v = vertexAt(gentle.mesh, i);
        if (Math.abs(v[0] - 10) < 0.3 && Math.abs(v[1]) < 0.3) assert.ok(Math.hypot(v[0] - 10, v[1]) <= W / 2 / Math.cos(a / 2) + 1e-5);
    }
    assertOutward(gentle.mesh);
    assertClosed(gentle.mesh);
});

test("a closed loop has no caps, even when its seam is split by a travel", () => {
    const square = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];
    const loop = build(path(square));
    assert.equal(loop.caps, 0);
    assert.equal(loop.closedLoops, 1);
    assert.equal(loop.swept, 4);
    assertContained(loop.mesh, square);
    assertOutward(loop.mesh);
    assertClosed(loop.mesh);

    // The loop printed from its third side, with a travel before the first two sides.
    const segs = path(square);
    const split = build([segs[2], segs[3], [3, 3, 0, 0, { kind: 0 }], segs[0], segs[1]]);
    assert.equal(split.caps, 0);
    assert.equal(split.closedLoops, 1);
    assertClosed(split.mesh);

    // A different role at the meeting point is not a seam: both ends keep their caps.
    const other = build([segs[0], segs[1], segs[2], [0, 10, 0, 0, { role: 2 }]]);
    assert.equal(other.closedLoops, 0);
});

test("moves of different widths join with a closed step", () => {
    const joined = build([[0, 0, 10, 0, { w: 0.45 }], [10, 0, 20, 0, { w: 0.6 }], [20, 0, 20, 10, { w: 0.6, h: 0.3 }]]);
    assert.equal(joined.caps, 2);
    assertOutward(joined.mesh);
    assertClosed(joined.mesh);
    const [ylo] = extent(joined.mesh.position, 1);
    near(ylo, -0.3, 1e-6, "the wider move keeps its own width");
});

test("beads follow the placement, including a tilt, with height along the print-up direction", async () => {
    // Bed to model: rotate 90 degrees about X (bed +Z becomes model -Y), then translate.
    const transform = [1, 0, 0, 5, 0, 0, -1, 7, 0, 1, 0, 0, 0, 0, 0, 1];
    const tp = await layerOf([[0.2, 0.2, [[0, 0], [10, 0]]]], { transform });
    assert.deepEqual(tp.up.map((v) => Math.round(v * 1e9) / 1e9 + 0), [0, -1, 0]);
    assert.deepEqual(tp.publicState().up, tp.up);
    const b = beads.buildBeads(tp.pack(0), { up: tp.up, colorOf: grey });
    // Nozzle runs at model y = 7 - 0.2; the bead hangs to y = 7 (toward the bed, against print-up).
    const [ylo, yhi] = extent(b.mesh.position, 1);
    near(ylo, 6.8, 1e-5, "top along up");
    near(yhi, 7, 1e-5, "bottom on the bed");
    const [zlo, zhi] = extent(b.mesh.position, 2);
    near(zlo, -W / 2, 1e-5);
    near(zhi, W / 2, 1e-5);
    const [xlo, xhi] = extent(b.mesh.position, 0);
    near(xlo, 5 - W / 2, 1e-5, "rounded start");
    near(xhi, 15 + W / 2, 1e-5, "rounded end");
    assertOutward(b.mesh);
    assertClosed(b.mesh);
});

test("unknown dimensions are not drawn as confident beads", async () => {
    const noWidth = await layerOf([[0.2, 0.2, [[0, 0], [10, 0]]]], { width: null });
    const lines = beads.buildBeads(noWidth.pack(0), { colorOf: grey });
    assert.equal(lines.beads, 0);
    assert.equal(lines.lines, 1);
    assert.equal(noWidth.summary().rendering.linesOnlyWidthUnknown, 1);

    // No ;HEIGHT marker: the layer's Z step is used, and counted as such.
    const fromStep = await layerOf([[0.25, null, [[0, 0], [10, 0]]], [0.45, null, [[0, 0], [10, 0]]]]);
    const step = beads.buildBeads(fromStep.pack(1), { colorOf: grey });
    assert.equal(step.beads, 1);
    near(extent(step.mesh.position, 2)[0], 0.25, 1e-6, "Z step height");
    assert.equal(fromStep.summary().rendering.heightFromLayer, 2);

    // A Z jump too large to be a layer height leaves the height unknown: a flat ribbon at the nozzle.
    const jump = await layerOf([[5, null, [[0, 0], [10, 0]]]]);
    const flat = beads.buildBeads(jump.pack(0), { colorOf: grey });
    assert.equal(flat.beads, 0);
    assert.equal(flat.ribbons, 1);
    assert.deepEqual(extent(flat.mesh.position, 2), [5, 5]);
    assertOutward(flat.mesh);
    assert.equal(jump.summary().rendering.flatHeightUnknown, 1);
});

test("both rail entries distinguish layer numbers from Print Z, and coincidence waits for drag direction", () => {
    const layers = [[0.3], [0.7], [1], [1.075]];
    assert.equal(beads.railEntry("1", layers), 0);
    assert.equal(beads.railEntry("1 mm", layers), 2);
    assert.equal(beads.railEntry("1.075", layers), 3);
    assert.equal(beads.railEntry("1 cm", layers), null);
    assert.equal(beads.railEntry("0", layers), null);
    assert.deepEqual([-1, 0, 1].map(beads.gripDirection), ["top", null, "bottom"]);
});

test("packed filament slots split chains and intersect with role visibility without changing overlay colours", async () => {
    const source = gcode([[0.2, H, [[0, 0], [1, 0], [2, 0]]]]).toString().replace("G1 X2", "T1\nG1 X2");
    const tp = await ToolpathLayer.parse(Buffer.from(source), { frame: "bed", source: {} });
    const data = tp.pack(0);
    const colorOf = (_, slot) => slot === 1 ? [1, 0, 0] : [0, 1, 0];
    const both = beads.buildBeads(data, { colorOf });
    assert.equal(both.caps, 4);
    assert.ok(both.mesh.color.some((v, i) => i % 3 === 1 && v === 255));
    const hiddenFilaments = new Set([2]);
    const filtered = beads.buildBeads(data, { colorOf, hiddenFilaments });
    for (const face of [0, filtered.mesh.index.length / 3 - 1]) {
        const picked = tp.packedMove(0, filtered.faceMove(face));
        assert.equal(picked.slot, 1);
        assert.equal(picked.kind, "extrude");
    }
    assert.equal(filtered.beads, 1);
    assert.ok(!filtered.mesh.color.some((v, i) => i % 3 === 1 && v === 255));
    const lines = beads.buildBeads(data, { colorOf, hiddenFilaments: new Set([1]), linesOnly: true, travel: true });
    assert.equal(tp.packedMove(0, lines.lineMoves[0]).slot, 2);
    assert.equal(lines.lines, 1);
    assert.ok(lines.line.color.some((v, i) => i % 3 === 1 && v === 255));
    assert.equal(lines.travel.length, beads.buildBeads(data, { colorOf, travel: true }).travel.length);
    const role = data.at(-1) % 32;
    assert.equal(beads.buildBeads(data, { colorOf, hiddenFilaments, hidden: new Set([role]) }).beads, 0);
    const map = beads.changeMap(data, data, { slotsA: hiddenFilaments });
    assert.deepEqual([map.onlyA, map.shared, map.onlyB], [0, 1, 1]);
    assert.equal(map.b.at(-1) % 32, beads.CHANGE_ONLY_B);
    assert.equal(beads.segmentSlot(map.b.at(-1)), 2);
    const samePath = data.slice();
    samePath[samePath.length - 1] -= 128;
    assert.equal(beads.changeMap(data, samePath).shared, 2, "a material-only change is not a spatial difference");
});

test("hidden roles, travel and the lines-only fallback follow the viewer's filters", () => {
    const data = packed([[5, 5, 0, 0, { kind: 0 }], [0, 0, 10, 0], [10, 0, 10, 10]]);
    const hidden = beads.buildBeads(data, { colorOf: grey, hidden: new Set([1]), travel: true });
    assert.equal(hidden.beads, 0);
    assert.equal(hidden.mesh.index.length, 0);
    assert.ok(hidden.travel.length > 0, "travel lines are still drawn");
    assert.deepEqual([...hidden.travelMoves], [0]);
    assert.equal(beads.buildBeads(data, { colorOf: grey }).travel.length, 0);
    const lines = beads.buildBeads(data, { colorOf: grey, linesOnly: true });
    assert.equal(lines.beads, 0);
    assert.equal(lines.lines, 2);
});

test("overlayLayerGroups pairs each layer of the other slice with the nearest layer by print height", () => {
    // A prints every 0.2 mm; B adds thin layers between (support at its own layer height) and one above A's top.
    const a = [0.2, 0.4, 0.6, 0.8];
    const b = [0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 1.0];
    const all = beads.overlayLayerGroups(a, b, 0, 3);
    assert.deepEqual([...all], [[0, [0, 1]], [1, [2, 3]], [2, [4]], [3, [5, 6]]], "each B layer goes with one A layer, the lower on a tie");
    assert.equal([...all.values()].flat().length, b.length, "none is dropped or counted twice");
    // Only layers in the window are listed; B layers nearest a layer outside it are not drawn.
    const window = beads.overlayLayerGroups(a, b, 1, 2);
    assert.deepEqual([...window], [[1, [2, 3]], [2, [4]]]);
    const limited = beads.overlayLayerGroups(a, b, 0, 3, 3);
    assert.deepEqual([...limited], [[2, [4]], [3, [5, 6]]], "the finer side's limit trims complete pairs, not one side");
    // A layer with nothing at its height compares with nothing: all of it is only in A.
    assert.deepEqual([...beads.overlayLayerGroups([0.2, 5], [0.2], 0, 1)], [[0, [0]], [1, []]]);
});

test("changeMap matches two placements on the bed as printed and keeps each side's model coordinates", () => {
    const line = (y, z) => Float32Array.of(0, y, z, 10, y, z, 0.45, 0.2, 32 * beads.EXTRUDE);
    // A is upright; B is tipped 90 degrees about X (model (x, y, z) lies at bed (x, -z, y)); both centred at 100, 100.
    const upright = [1, 0, 0, 100, 0, 1, 0, 100, 0, 0, 1, 0, 0, 0, 0, 1];
    const tipped = [1, 0, 0, 100, 0, 0, -1, 100, 0, 1, 0, 0, 0, 0, 0, 1];
    // B's model path at y 5, z -1 is printed on the same bed line as A's at y 1, z 5.
    const same = beads.changeMap(line(1, 5), line(5, -1), { toBedA: upright, toBedB: tipped });
    assert.equal(same.shared, 1);
    assert.deepEqual(Array.from(same.b.slice(0, 6)), [0, 5, -1, 10, 5, -1], "drawn where B's own placement puts it");
    // The same model coordinates in two poses are different paths on the bed, not one shared path.
    const moved = beads.changeMap(line(1, 5), line(1, 5), { toBedA: upright, toBedB: tipped });
    assert.deepEqual([moved.shared, moved.onlyA, moved.onlyB], [0, 1, 1]);
    assert.equal(beads.changeMap(line(1, 5), line(1, 5)).shared, 1, "without placements both are taken as written");
});

test("the print-height rail runs through the taller print, and the shorter finishes at its top", () => {
    const layers = (n, h, first = h) => Array.from({ length: n }, (_, i) => [Number((first + i * h).toFixed(4)), i ? h : first]);
    // Upright to 18 mm and tipped to 25.4 mm, both in 0.2 mm layers.
    const upright = layers(90, 0.2);
    const tipped = layers(127, 0.2);
    assert.equal(beads.railSide(upright, tipped), "b");
    assert.equal(beads.railSide(tipped, upright), "a", "the same rail whichever is A");
    assert.equal(beads.railSide(upright, upright), "a");
    const at = (z) => tipped.findIndex((l) => Math.abs(l[0] - z) < 1e-6);
    // At 18 mm both are printing: the upright part's top layer is current.
    assert.deepEqual(beads.followRail(tipped, at(18), 0, upright), { layer: 89, below: 0, finished: false });
    // From the next layer up, the upright part is finished; at 20 mm only the tipped part is printing.
    assert.deepEqual(beads.followRail(tipped, at(18.2), 0, upright), { layer: 89, below: 0, finished: true });
    assert.deepEqual(beads.followRail(tipped, at(20), 0, upright), { layer: 89, below: 0, finished: true });
    // A window reaching below the top shows the finished part's history up to its top, not past it.
    assert.deepEqual(beads.followRail(tipped, at(20), at(20) - at(17), upright), { layer: 89, below: 5, finished: true });
    // Different schedules pair by print height, and the window stays within the limit.
    const fine = layers(180, 0.1);
    assert.deepEqual(beads.followRail(tipped, at(10), 0, fine), { layer: 99, below: 0, finished: false });
    assert.deepEqual(beads.followRail(tipped, at(10), 20, fine, 30), { layer: 99, below: 30, finished: false });
    assert.equal(beads.nearestLayer(fine, 18.04), 179);
});

test("a rail layer spanning the other print's top has no active counterpart or shared paths", () => {
    const tall = [[17.5, 0.3], [17.8, 0.3], [18.1, 0.3], [18.4, 0.3]];
    const short = [[17.6, 0.2], [17.8, 0.2], [18, 0.2]];
    assert.deepEqual(beads.followRail(tall, 1, 0, short), { layer: 1, below: 0, finished: false });
    assert.deepEqual(beads.followRail(tall, 2, 1, short), { layer: 2, below: 1, finished: true });
    const heights = (rows) => rows.map(([z]) => z);
    const window = beads.overlayLayerGroups(heights(tall), heights(short), 1, 3);
    assert.deepEqual([...window], [[1, [1, 2]], [2, []], [3, []]], "18 mm stays in history even though 18.1 is closer");
    assert.deepEqual([...beads.overlayLayerGroups(heights(tall), heights(short), 2, 2)], [[2, []]]);
    assert.deepEqual([...beads.overlayLayerGroups([0.3], [0.2], 0, 0)], [[0, []]], "no shared print height");
});

test("changeMap marks paths in both slices, only in A and only in B", () => {
    const seg = (x0, y0, x1, y1, role = 2) => [x0, y0, 0.2, x1, y1, 0.2, 0.45, 0.2, role + 32 * beads.EXTRUDE];
    // A: a 10 mm square perimeter plus one infill line; B: the same perimeter nudged 0.05 mm and a
    // different infill line.
    const a = new Float32Array([...seg(0, 0, 10, 0), ...seg(10, 0, 10, 10), ...seg(10, 10, 0, 10), ...seg(0, 10, 0, 0), ...seg(1, 1, 9, 9, 4)]);
    const b = new Float32Array([...seg(0.05, 0, 10.05, 0), ...seg(10.05, 0, 10.05, 10), ...seg(10.05, 10, 0.05, 10), ...seg(0.05, 10, 0.05, 0), ...seg(1, 9, 9, 1, 4)]);
    const map = beads.changeMap(a, b);
    const roles = (data) => Array.from({ length: data.length / beads.SEGMENT_FLOATS }, (_, j) => data[j * beads.SEGMENT_FLOATS + 8] % 32);
    assert.deepEqual(roles(map.a), [beads.CHANGE_HIDDEN, beads.CHANGE_HIDDEN, beads.CHANGE_HIDDEN, beads.CHANGE_HIDDEN, beads.CHANGE_ONLY_A]);
    assert.deepEqual(roles(map.b), [beads.CHANGE_BOTH, beads.CHANGE_BOTH, beads.CHANGE_BOTH, beads.CHANGE_BOTH, beads.CHANGE_ONLY_B]);
    assert.equal(map.shared, 4);
    assert.equal(map.onlyA, 1);
    assert.equal(map.onlyB, 1);
    // A hidden line type stays hidden on both sides.
    const hidden = beads.changeMap(a, b, { hidden: new Set([4]) });
    assert.equal(roles(hidden.b)[4], beads.CHANGE_HIDDEN);
});
