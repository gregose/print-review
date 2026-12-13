// SPDX-License-Identifier: AGPL-3.0-or-later
// Nominal extrusion beads: the geometry the viewer draws for each move, checked numerically.
import { test } from "node:test";
import assert from "node:assert/strict";
import "./support/register.mjs";

const { ToolpathLayer, SEGMENT_FLOATS } = await import("../com.github.copilot/extensions/print-review/lib/toolpath.mjs");
const beads = await import("../com.github.copilot/extensions/print-review/web/beads.js");

const near = (a, b, tol = 1e-4, what = "") => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} is not within ${tol} of ${b}`);
const grey = () => [0.5, 0.5, 0.5];

// Orca-style G-code: one entry per layer of [z, heightMarker | null, moves], moves as [x, y] extruding.
function gcode(layers, { width = 0.45 } = {}) {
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

function built(tp, index, extra = {}) {
    return beads.buildBeads(tp.pack(index), { up: tp.up, colorOf: grey, ...extra });
}

function extent(position, axis) {
    let lo = Infinity, hi = -Infinity;
    for (let i = axis; i < position.length; i += 3) {
        lo = Math.min(lo, position[i]);
        hi = Math.max(hi, position[i]);
    }
    return [lo, hi];
}

test("the viewer and the server agree on the packed segment layout", () => {
    assert.equal(beads.SEGMENT_FLOATS, SEGMENT_FLOATS);
});

test("beads hang below the nozzle by their own layer height, so unequal layers stack without gaps or overlap", async () => {
    // A 0.3 mm first layer under a 0.2 mm layer: tops at 0.3 and 0.5.
    const tp = await layerOf([[0.3, 0.3, [[0, 0], [10, 0]]], [0.5, 0.2, [[0, 0], [10, 0]]]]);
    const first = built(tp, 0);
    const second = built(tp, 1);
    assert.equal(first.beads, 1);
    assert.equal(second.beads, 1);
    const [lo0, hi0] = extent(first.mesh.position, 2);
    const [lo1, hi1] = extent(second.mesh.position, 2);
    near(lo0, 0, 1e-6, "first layer bottom");
    near(hi0, 0.3, 1e-6, "first layer top");
    near(lo1, hi0, 1e-6, "second layer bottom meets the first layer's top");
    near(hi1, 0.5, 1e-6, "second layer top");
});

test("a bead keeps the stated width and the move's footprint; joined corners close and free ends are capped", async () => {
    const tp = await layerOf([[0.2, 0.2, [[0, 0], [10, 0]]]]);
    const one = built(tp, 0);
    assert.deepEqual(extent(one.mesh.position, 0), [0, 10]);
    const [ylo, yhi] = extent(one.mesh.position, 1);
    near(ylo, -0.225, 1e-6, "half width");
    near(yhi, 0.225, 1e-6, "half width");
    // 6 side quads and 2 end caps of 4 triangles.
    assert.equal(one.mesh.index.length, 36 + 24);

    const corner = built(await layerOf([[0.2, 0.2, [[0, 0], [10, 0], [10, 10]]]]), 0);
    assert.equal(corner.beads, 2);
    const [xlo, xhi] = extent(corner.mesh.position, 0);
    const [cylo, cyhi] = extent(corner.mesh.position, 1);
    near(xlo, 0, 1e-6, "free start is not extended");
    near(xhi, 10.225, 1e-6, "outer corner closed by half a width");
    near(cylo, -0.225, 1e-6, "outer corner closed by half a width");
    near(cyhi, 10, 1e-6, "free end is not extended");
    // The joined ends have no caps: 2 x 36 side indices + one cap at each free end.
    assert.equal(corner.mesh.index.length, 72 + 24);
});

test("beads follow the placement, including a tilt, with height along the print-up direction", async () => {
    // Bed to model: rotate 90 degrees about X (bed +Z becomes model -Y), then translate.
    const transform = [1, 0, 0, 5, 0, 0, -1, 7, 0, 1, 0, 0, 0, 0, 0, 1];
    const tp = await layerOf([[0.2, 0.2, [[0, 0], [10, 0]]]], { transform });
    assert.deepEqual(tp.up.map((v) => Math.round(v * 1e9) / 1e9 + 0), [0, -1, 0]);
    assert.deepEqual(tp.publicState().up, tp.up);
    const b = built(tp, 0);
    // Nozzle runs at model y = 7 - 0.2; the bead hangs to y = 7 (toward the bed, against print-up).
    const [ylo, yhi] = extent(b.mesh.position, 1);
    near(ylo, 6.8, 1e-5, "top along up");
    near(yhi, 7, 1e-5, "bottom on the bed");
    // Width runs across the move within the layer plane: model z.
    const [zlo, zhi] = extent(b.mesh.position, 2);
    near(zlo, -0.225, 1e-5);
    near(zhi, 0.225, 1e-5);
    assert.deepEqual(extent(b.mesh.position, 0), [5, 15]);
});

test("unknown dimensions are not drawn as confident beads", async () => {
    // No ;WIDTH marker: centre lines, not beads.
    const noWidth = await layerOf([[0.2, 0.2, [[0, 0], [10, 0]]]], { width: null });
    const lines = built(noWidth, 0);
    assert.equal(lines.beads, 0);
    assert.equal(lines.lines, 1);
    assert.equal(noWidth.summary().rendering.linesOnlyWidthUnknown, 1);

    // No ;HEIGHT marker: the layer's Z step is used, and counted as such.
    const fromStep = await layerOf([[0.25, null, [[0, 0], [10, 0]]], [0.45, null, [[0, 0], [10, 0]]]]);
    const step = built(fromStep, 1);
    assert.equal(step.beads, 1);
    near(extent(step.mesh.position, 2)[0], 0.25, 1e-6, "Z step height");
    assert.equal(fromStep.summary().rendering.heightFromLayer, 2);

    // A Z jump too large to be a layer height leaves the height unknown: a flat ribbon at the nozzle.
    const jump = await layerOf([[5, null, [[0, 0], [10, 0]]]]);
    const flat = built(jump, 0);
    assert.equal(flat.beads, 0);
    assert.equal(flat.ribbons, 1);
    assert.deepEqual(extent(flat.mesh.position, 2), [5, 5]);
    assert.equal(jump.summary().rendering.flatHeightUnknown, 1);
});

test("hidden roles and travel follow the viewer's filters", async () => {
    const tp = await layerOf([[0.2, 0.2, [[5, 5], [0, 0], [10, 0]]]]);
    const data = tp.pack(0);
    let role = null;
    for (let o = 0; o < data.length; o += SEGMENT_FLOATS) if (Math.floor(data[o + 8] / 32) === beads.EXTRUDE) role = data[o + 8] % 32;
    const hidden = beads.buildBeads(data, { colorOf: grey, hidden: new Set([role]), travel: true });
    assert.equal(hidden.beads, 0);
    assert.equal(hidden.mesh.index.length, 0);
    assert.ok(hidden.travel.length > 0, "travel lines are still drawn");
    assert.equal(beads.buildBeads(data, { colorOf: grey }).travel.length, 0);
    // Past the viewer's bead budget a layer is drawn as centre lines.
    const lines = beads.buildBeads(data, { colorOf: grey, linesOnly: true });
    assert.equal(lines.beads, 0);
    assert.equal(lines.lines, 2);
});
