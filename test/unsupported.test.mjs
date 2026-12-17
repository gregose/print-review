// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { box } from "../fixtures/analytic.mjs";
import { compareAnalysis } from "../com.github.copilot/extensions/print-review/lib/analysis.mjs";
import { sliceAnalysis, checkSurvival } from "../com.github.copilot/extensions/print-review/lib/survival.mjs";
import "./support/register.mjs";

const { ToolpathLayer } = await import("../com.github.copilot/extensions/print-review/lib/toolpath.mjs");
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const mesh = Float32Array.from(box([0, 0, 0], [1, 1, 1]).flat(2));

// A layer is [z, height, ...lines]; a line is [role, width, points]. The model is a recess between two rims
// that a strand closes at z 1.0; a support column rises under it to the stated top.
const line = ([role, width, points]) => `;TYPE:${role}\n;WIDTH:${width}\n` +
    points.map(([x, y], i) => `${i ? "G1" : "G0"} X${x} Y${y}${i ? " E1" : ""}`).join("\n");
const layer = ([z, h, ...lines]) => `;LAYER_CHANGE\n;Z:${z}\n;HEIGHT:${h}\nG0 Z${z}\n${lines.map(line).join("\n")}`;
const rim = (x) => ["Outer wall", 0.4, [[x, 0], [x, 20]]];
const strand = (role = "Outer wall", from = [0, 10], to = [10, 10], width = 0.4) => [role, width, [from, to]];
const column = (x0, x1, role = "Support", width = 0.4) => [role, width, [[x0, 10], [x1, 10]]];

async function run(layers, { config = "; support_top_z_distance = 0.2", workLimit, region } = {}) {
    const buffer = Buffer.from(`M83\n; line_width = 0.4\n${config}\n${layers.map(layer).join("\n")}\n`);
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const t = await ToolpathLayer.parse(buffer, { transform: identity, source: { sha256 }, frame: "model" });
    t.key = `slice:${sha256.slice(0, 12)}`;
    const { result, data } = sliceAnalysis(t, "fixture");
    return checkSurvival(mesh, { result, data, workLimit, region });
}
const rule = (result, key) => result.rules.find((r) => r.rule === `slice.${key}`);
const found = (result, key) => rule(result, key).findings;
const rims = [0.2, 0.4, 0.6, 0.8].map((z) => [z, 0.2, rim(0), rim(10)]);
// Layers sorted by Z; lines of layers at the same Z share one layer.
const merge = (...sets) => {
    const byZ = new Map();
    for (const [z, h, ...lines] of sets.flat()) {
        const key = +z.toFixed(4);
        if (byZ.has(key)) byZ.get(key).push(...lines);
        else byZ.set(key, [z, h, ...lines]);
    }
    return [...byZ.values()].sort((x, y) => x[0] - y[0]);
};
const top = [[1, 0.2, rim(0), rim(10), strand()]];
const recess = (...below) => run(merge(rims, below, top));
const supportTo = (z, h = 0.2, role = "Support", x = [2, 3.5]) => {
    const out = [];
    for (let at = z; at > 0.001; at -= h) out.push([+at.toFixed(3), h, column(...x, role)]);
    return out;
};

test("a wall closing a recess over air is one unsupported span with its length and anchors", async () => {
    const r = await recess();
    assert.equal(rule(r, "unsupportedSpan").status, "completed");
    const [span] = found(r, "unsupportedSpan");
    assert.equal(found(r, "unsupportedSpan").length, 1);
    assert.equal(found(r, "unanchored").length, 0);
    assert.equal(span.text, "Unsupported span · 9.2 mm");
    assert.equal(span.observed.spanMm, 9.2);
    assert.equal(span.observed.role, "outer_wall");
    assert.deepEqual(span.observed.ends, ["model", "model"]);
    assert.equal(span.observed.anchor, "both");
    assert.equal(span.location.layer, 4);
    assert.deepEqual(span.location.heightRangeMm, [0.8, 1]);
    assert.ok(span.location.moves[0].line > 0);
    assert.equal(span.observed.lateral, false);
    assert.equal(span.severity, "medium");
});

test("support under a deeper landing does not hold the strand; one that lands at the gap does", async () => {
    const deep = await recess(...supportTo(0.2));
    const [span] = found(deep, "unsupportedSpan");
    assert.equal(span.observed.spanMm, 9.2);
    assert.equal(span.observed.nearest.support.zGapMm, 0.6);
    assert.equal(span.observed.nearest.support.distanceMm, 1.3);
    const landed = await recess(...supportTo(0.6));
    const parts = found(landed, "unsupportedSpan");
    assert.deepEqual(parts.map((f) => f.observed.spanMm), [1.2, 5.7]);
    assert.ok(parts.every((f) => f.observed.ends.every((end) => ["model", "support"].includes(end))));
    const full = await recess(...supportTo(0.6, 0.2, "Support", [0, 10]));
    assert.equal(found(full, "unsupportedSpan").length, 0);
    assert.equal(rule(full, "unsupportedSpan").status, "completed");
});

test("partial coverage reports only the uncovered run, with the end that rests on support", async () => {
    const r = await recess(...supportTo(0.6, 0.2, "Support", [0, 5]));
    const [span] = found(r, "unsupportedSpan");
    assert.equal(found(r, "unsupportedSpan").length, 1);
    assert.equal(span.observed.spanMm, 4.2);
    assert.deepEqual(span.observed.ends, ["support", "model"]);
    assert.deepEqual(span.observed.fromBed.map(Math.round), [5, 10]);
});

test("support and interface count at their layer height and the measured gap", async () => {
    // Thick support layers may end a layer below the gap; thin ones may not.
    const thick = await recess([0.3, 0.3, column(0, 10)], [0.5, 0.3, column(0, 10)]);
    assert.equal(found(thick, "unsupportedSpan").length, 0);
    const interleaved = await recess([0.3, 0.3, column(0, 10)], [0.6, 0.3, column(0, 10)]);
    assert.equal(found(interleaved, "unsupportedSpan").length, 0);
    const thin = await recess([0.35, 0.1, column(0, 10)], [0.45, 0.1, column(0, 10)]);
    assert.equal(found(thin, "unsupportedSpan").length, 1);
    const face = await recess([0.4, 0.2, column(0, 10)], [0.6, 0.2, column(0, 10, "Support interface")]);
    assert.equal(found(face, "unsupportedSpan").length, 0);
    const wide = await run(merge(rims, [[0.55, 0.1, column(0, 10)], [0.65, 0.1, column(0, 10)]], top), { config: "; support_top_z_distance = 0" });
    assert.equal(found(wide, "unsupportedSpan").length, 1);
    assert.equal(found(wide, "unsupportedSpan")[0].observed.nearest.support.zGapMm, 0.15);
});

test("an end that starts in the air is an unanchored start, not a span", async () => {
    const r = await run([...rims, [1, 0.2, rim(0), rim(10), strand("Outer wall", [4, 10], [10, 10])]]);
    assert.equal(found(r, "unsupportedSpan").length, 0);
    const [start] = found(r, "unanchored");
    assert.equal(start.text, "Unanchored start · 5.6 mm");
    assert.equal(start.observed.anchor, "start");
    assert.deepEqual(start.observed.ends, ["free", "model"]);
    assert.equal(start.severity, "high");
    const both = await run([...rims, [1, 0.2, rim(0), rim(10), strand("Outer wall", [4, 10], [6, 10])]]);
    assert.equal(found(both, "unanchored")[0].observed.anchor, "none");
    assert.equal(found(both, "unanchored")[0].text, "Unanchored extrusion · 2 mm");
});

test("a two-ended bridge is counted rather than listed; an unanchored bridge is a finding", async () => {
    const r = await run([...rims, [1, 0.2, rim(0), rim(10), strand("Bridge")]]);
    assert.equal(found(r, "unsupportedSpan").length, 0);
    assert.deepEqual(rule(r, "unsupportedSpan").coverage.excludedRegions.plannedBridge, { count: 1, longestMm: 9.2 });
    const free = await run([...rims, [1, 0.2, rim(0), rim(10), strand("Bridge", [4, 10], [10, 10])]]);
    assert.equal(found(free, "unanchored").length, 1);
});

test("first-layer beads rest on the bed; skirts and ironing are not plastic to rest on", async () => {
    const first = await run([[0.2, 0.2, strand()]]);
    assert.equal(found(first, "unsupportedSpan").length + found(first, "unanchored").length, 0);
    const skirt = await run([...rims.slice(0, 2), [0.6, 0.2, ["Skirt", 0.4, [[0, 10], [10, 10]]]], [0.8, 0.2, strand()]]);
    assert.equal(found(skirt, "unanchored").length + found(skirt, "unsupportedSpan").length, 1);
});

test("plastic of an unknown role holds a bead and is named at the span end", async () => {
    const r = await run([...rims.slice(0, 3), [0.8, 0.2, rim(0), rim(10), ["Unknown", 0.4, [[0, 9.8], [5, 9.8]]]], [1, 0.2, rim(0), rim(10), strand()]]);
    const [span] = found(r, "unsupportedSpan");
    assert.equal(span.observed.ends[0], "unclassified");
});

test("support lines closer than the measured pitch close a gap narrower than the pitch", async () => {
    const lines = Array.from({ length: 12 }, (_, n) => [0, 9 + n * 0.7]).map(([x, y]) => [[x, y], [10, y]]);
    const under = (z) => [z, 0.2, ["Support", 0.4, lines.flatMap((p, n) => (n % 2 ? [...p].reverse() : p))]];
    const slim = ["Outer wall", 0.2, [[1, 9.35], [9, 9.35]]];
    const r = await run([...rims.slice(0, 2), under(0.6), [0.8, 0.2, slim]]);
    assert.equal(found(r, "unanchored").length + found(r, "unsupportedSpan").length, 0);
    assert.ok(rule(r, "unsupportedSpan").coverage.excludedRegions.pitch > 0);
    assert.ok(rule(r, "unsupportedSpan").coverage.pitchMm.support.max > 0.6);
});

test("a covered neighbour on the same layer is recorded beside the span and does not hide it", async () => {
    const neighbour = ["Outer wall", 0.4, [[0, 10.4], [10, 10.4]]];
    const bare = await run(merge(rims, [[1, 0.2, neighbour]], top));
    assert.equal(found(bare, "unsupportedSpan")[0].observed.lateral, false);
    const side = await run(merge(rims, [[0.6, 0.2, ["Support", 0.4, [[0, 10.6], [10, 10.6]]]], [1, 0.2, neighbour]], top));
    const [span] = found(side, "unsupportedSpan");
    assert.equal(span.observed.lateral, true);
    assert.equal(span.observed.spanMm, 9.2);
});

test("interrupted and unreadable coverage cannot read as clean", async () => {
    const r = await run([...rims, [1, 0.2, rim(0), rim(10), strand()]], { config: "; support_top_z_distance = 0.2" });
    assert.equal(rule(r, "unsupportedSpan").coverage.checked, 5);
    const bad = await run([[0.2, 0.2, ["Outer wall", 0, [[0, 0], [10, 0]]]]]);
    assert.equal(rule(bad, "unsupportedSpan").status, "skipped");
    assert.equal(rule(bad, "unsupportedSpan").reason, "Line width unavailable");
});

test("the rules still run when the mesh sections cannot", async () => {
    const r = await run([...rims, [1, 0.2, rim(0), rim(10), strand()]], { config: "; slicing_mode = unknown\n; support_top_z_distance = 0.2" });
    assert.equal(rule(r, "wallMissing").status, "skipped");
    assert.equal(rule(r, "unsupportedSpan").status, "completed");
    assert.equal(found(r, "unsupportedSpan").length, 1);
});

test("revisions compare in the bed frame: fixed needs plastic printed over the footprint, a removed region does not count", async () => {
    const open = await recess();
    const [span] = found(open, "unsupportedSpan");
    const bed = { parent: false, bed: true };
    const planned = (list) => list.filter((rule) => /unsupportedSpan|unanchored/.test(rule));
    // The revision lands support across the span and prints the same strand covered.
    const held = await recess(...supportTo(0.6, 0.2, "Support", [0, 10]));
    const fixed = compareAnalysis(open, held, bed);
    assert.deepEqual(fixed.resolved, [{ a: span.id }]);
    assert.deepEqual(planned(fixed.incomplete), []);
    assert.ok(fixed.incomplete.includes("slice.wallMissing"));
    // The revision removed the strand: nothing is printed over the footprint.
    const gone = await run(merge(rims, [[1, 0.2, rim(0), rim(10)]]));
    const reasons = (a, b) => compareAnalysis(a, b, bed).unverified.filter((c) => c.reason);
    assert.deepEqual(reasons(open, gone), [{ a: span.id, reason: "region absent in B" }]);
    assert.deepEqual(compareAnalysis(open, gone, bed).resolved, []);
    // The same span in both revisions remains, and a new one in B is new only where A printed.
    assert.equal(compareAnalysis(open, await recess(), bed).remaining.length, 1);
    const added = compareAnalysis(held, open, bed);
    assert.deepEqual(added.new, [{ b: span.id }]);
    assert.deepEqual(reasons(gone, open), [{ b: span.id, reason: "region absent in A" }]);
    // Without a validated bed frame nothing is claimed, and survival rules keep their own guard.
    const blocked = compareAnalysis(open, held, { parent: true, bed: false });
    assert.deepEqual(planned(blocked.incomplete), ["slice.unsupportedSpan", "slice.unanchored"]);
    assert.deepEqual(blocked.resolved, []);
});

test("a path on the edge of the other revision's footprint record is printed over", async () => {
    // Bead coordinates are float32 and finding paths are rounded to 0.1 µm, so 159.21 falls just below the
    // revision's record origin at 159.2100067.
    const beamAt = (y) => {
        const side = (x) => ["Outer wall", 0.4, [[x, y], [x, y + 20]]];
        return [[0.2, 0.4, 0.6, 0.8].map((z) => [z, 0.2, side(0), side(10)]), [[1, 0.2, side(0), side(10), strand("Outer wall", [0, y], [10, y])]]];
    };
    const y = 159.21;
    const [walls, beam] = beamAt(y);
    const open = await run(merge(walls, beam));
    const held = await run(merge(walls, [0.2, 0.4, 0.6].map((z) => [z, 0.2, ["Support", 0.4, [[0, y], [10, y]]]]), beam));
    const [span] = found(open, "unsupportedSpan");
    assert.ok(span.observed.pathBed.every(([, py]) => py === y));
    assert.ok(held.presence.origin[1] > y);
    const bed = { parent: false, bed: true };
    assert.deepEqual(compareAnalysis(open, held, bed).resolved, [{ a: span.id }]);
    // A beam 0.01 mm outside the record is still outside it.
    const outside = await run(merge(...beamAt(y - 0.01)));
    const [moved] = found(outside, "unsupportedSpan");
    assert.deepEqual(compareAnalysis(outside, held, bed).unverified.filter((c) => c.reason), [{ a: moved.id, reason: "region absent in B" }]);
});

test("a revision whose footprint record was not kept leaves the finding unverified", async () => {
    const open = await recess();
    const held = await recess(...supportTo(0.6, 0.2, "Support", [0, 10]));
    held.presence = null;
    const change = compareAnalysis(open, held, { parent: false, bed: true }).unverified.find((c) => c.reason);
    assert.equal(change.reason, "footprint record unavailable in B");
});

const inBox = (centerMm, sizeMm) => ({ target: { shape: "box", centerMm, sizeMm }, positions: null });

test("a region keeps a span that crosses it with its midpoint outside, and one that only clips its edge", async () => {
    const layers = merge(rims, top);
    const crossing = await run(layers, { region: inBox([1, 10, 0.9], [2, 2, 0.4]) });
    const [span] = found(crossing, "unsupportedSpan");
    assert.equal(found(crossing, "unsupportedSpan").length, 1);
    assert.equal(span.observed.spanMm, 9.2);
    assert.equal(span.observed.anchor, "both");
    assert.ok(rule(crossing, "unsupportedSpan").coverage.region.moves > 0);
    // The strand is 0.4 mm wide at y 10: a face at 10.1 meets its edge, a face at 10.3 clears it.
    const clipping = await run(layers, { region: inBox([5, 11.1, 0.9], [2, 2, 0.4]) });
    assert.deepEqual(found(clipping, "unsupportedSpan").map((f) => f.observed.spanMm), [9.2]);
    const clear = await run(layers, { region: inBox([5, 11.3, 0.9], [2, 2, 0.4]) });
    assert.equal(rule(clear, "unsupportedSpan").status, "completed");
    assert.equal(found(clear, "unsupportedSpan").length, 0);
    const band = await run(layers, { region: { target: { shape: "height", fromMm: 0.9, toMm: 1.1 }, positions: null } });
    assert.equal(found(band, "unsupportedSpan").length, 1);
});

test("a region run is not compared as a whole slice", async () => {
    const open = await recess();
    const [span] = found(open, "unsupportedSpan");
    const elsewhere = await run(merge(rims, top), { region: inBox([5, 18, 0.9], [14, 3, 0.6]) });
    assert.equal(rule(elsewhere, "unsupportedSpan").status, "completed");
    assert.equal(found(elsewhere, "unsupportedSpan").length, 0);
    const bed = { parent: false, bed: true };
    for (const [a, b] of [[open, elsewhere], [elsewhere, open]]) {
        const changes = compareAnalysis(a, b, bed);
        assert.deepEqual([changes.resolved, changes.new, changes.remaining], [[], [], []]);
        assert.deepEqual(changes.incomplete.filter((r) => /unsupportedSpan|unanchored/.test(r)), ["slice.unsupportedSpan", "slice.unanchored"]);
    }
    assert.ok(compareAnalysis(open, elsewhere, bed).unverified.some((c) => c.a === span.id));
});
