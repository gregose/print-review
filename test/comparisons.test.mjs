// SPDX-License-Identifier: MIT
// One model per canvas: versions, slices and the Comparisons list the agent and the human share, through
// the real extension entry point and the panel's own messages.
import assert from "node:assert/strict";
import { cpSync, copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { joined } from "./support/sdk-stub.mjs";
import { tempDir } from "./support/fixtures.mjs";

await import("./support/register.mjs");

const entry = new URL("../com.github.copilot/extensions/print-review/extension.mjs", import.meta.url);
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
let generation = 0;

async function provider(t) {
    await import(`${entry.href}?comparisons=${++generation}`);
    const canvas = joined.at(-1).canvases.definitions[0];
    const opened = new Set();
    const actions = Object.fromEntries(canvas.actions.map((a) => [a.name, a.handler]));
    const api = {
        open: async (ctx) => {
            opened.add(ctx.instanceId);
            return canvas.open(ctx);
        },
        act: (ctx, name, input = {}) => actions[name]({ ...ctx, input }),
    };
    t.after(async () => {
        for (const instanceId of opened) await canvas.onClose({ instanceId }).catch(() => undefined);
    });
    return api;
}

const ctxFor = (dir, instanceId, input) => ({ instanceId, input, session: { workspacePath: dir }, workingDirectory: dir });
const post = (url, body) => fetch(`${url}ui`, { method: "POST", body: JSON.stringify(body) });

// The 10 mm cube and two of its slices (default, and 4 walls with 30% infill) in the session's slice folder.
function cubeWorkspace(t) {
    const dir = tempDir(t);
    const cube = path.join(dir, "cube-10mm.stl");
    copyFileSync(path.join(fixtures, "slices", "mk4s-cube-10mm", "cube-10mm.stl"), cube);
    const slices = path.join(dir, "files", "print-review", "slices");
    mkdirSync(slices, { recursive: true });
    cpSync(path.join(fixtures, "slices", "mk4s-cube-10mm"), path.join(slices, "base"), { recursive: true });
    cpSync(path.join(fixtures, "slices", "mk4s-cube-10mm-walls4-infill30"), path.join(slices, "walls4"), { recursive: true });
    for (const name of ["wall-ladder.stl", "tube.stl"]) copyFileSync(path.join(fixtures, name), path.join(dir, name));
    return { dir, cube, ladder: path.join(dir, "wall-ladder.stl"), tube: path.join(dir, "tube.stl") };
}

test("slices made from the model are listed, two compare with both toolpaths, and one slider drives both", async (t) => {
    const ws = cubeWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "two-slices", { files: [ws.cube] });
    const { url } = await api.open(ctx);
    let status = await api.act(ctx, "status");
    assert.deepEqual(status.slices.map((s) => [s.id, s.loaded, s.parent]), [["slice:base", false, status.versions[0].id], ["slice:walls4", false, status.versions[0].id]]);

    const loaded = await api.act(ctx, "load_gcode", { slice: "base" });
    assert.equal(loaded.sliceKey, "slice:base");
    assert.equal(loaded.section.applied, false, "the section doesn't follow the layer by default");
    status = await api.act(ctx, "status");
    assert.equal(status.toolpath.view.syncSection, false);
    assert.deepEqual(status.slices.map((s) => [s.id, s.shown]), [["slice:base", true], ["slice:walls4", false]]);

    const added = await api.act(ctx, "compare", { op: "add", kind: "toolpath", a: "slice:base", b: "walls4", show: true, summary: "Four walls" });
    assert.equal(added.kind, "toolpath");
    assert.equal(added.by, "agent");
    assert.equal(added.open, true);
    assert.equal(added.summary, "Four walls");
    assert.match(added.report, /^files\/print-review\/reports\/compare-[0-9a-f]{16}\.json$/);
    assert.equal(added.detail.controlled, true);
    assert.deepEqual(added.detail.changes.find((c) => c.key === "wall_loops")?.label, "Walls", "settings carry readable labels");
    assert.ok(!added.detail.changes.some((c) => /settings_id|different_settings_to_system|inherits/.test(c.key)), "bookkeeping keys are left out");
    const again = await api.act(ctx, "compare", { op: "add", kind: "toolpath", a: "slice:base", b: "slice:walls4" });
    assert.equal(again.id, added.id);
    assert.equal(again.existing, true);
    await assert.rejects(api.act(ctx, "compare", { op: "add", kind: "toolpath", a: "slice:base", b: "base" }), { code: "invalid_input" });
    await assert.rejects(api.act(ctx, "compare", { op: "show", id: "c99" }), { code: "not_found" });

    // One slider: moving the shown side moves the other to the same print height.
    await api.act(ctx, "compare", { op: "show", id: added.id, mode: "side" });
    await api.act(ctx, "goto_layer", { layer: 20 });
    status = await api.act(ctx, "status");
    const open = status.comparisons.find((c) => c.open);
    assert.equal(status.compare.mode, "side");
    assert.deepEqual(open.layers, { a: 20, b: 20 }, "both slices have the same layer schedule");
    // The section never follows a toolpath unless linked, and status reports the link.
    assert.equal(status.section.enabled, false);

    // The human's own comparison goes through the same path, reported as by "user".
    assert.ok((await post(url, { kind: "compare", op: "add", comparisonKind: "toolpath", a: "slice:walls4", b: "slice:base" })).ok);
    status = await api.act(ctx, "status");
    assert.deepEqual(status.comparisons.map((c) => [c.by, c.open]), [["agent", false], ["user", true]]);
    assert.equal(status.compare.mode, "flip");
    assert.equal(status.toolpath.key, "slice:base", "flip shows B");
    // The solid model would cover both toolpaths, so it is hidden while they are compared and comes back on exit.
    assert.equal(status.versions[0].shown, false);
    await api.act(ctx, "compare", { op: "exit" });
    status = await api.act(ctx, "status");
    assert.equal(status.versions[0].shown, true);
});

test("a toolpath overlay opens on every layer up to the shown one, and the lower handle narrows it", async (t) => {
    const ws = cubeWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "overlay-window", { files: [ws.cube] });
    await api.open(ctx);
    await api.act(ctx, "load_gcode", { slice: "base", layer: 20 });
    const added = await api.act(ctx, "compare", { op: "add", kind: "toolpath", a: "slice:base", b: "slice:walls4" });
    const below = async () => (await api.act(ctx, "status")).toolpath.view.below;

    // Flip and Side by side keep the window the user set; Overlay opens on layers 1 to 21.
    await api.act(ctx, "compare", { op: "show", id: added.id, mode: "flip" });
    await api.act(ctx, "goto_layer", { layer: 20, below: 3 });
    await api.act(ctx, "compare", { op: "show", id: added.id, mode: "side" });
    assert.equal(await below(), 3);
    await api.act(ctx, "compare", { op: "show", id: added.id, mode: "overlay" });
    assert.equal(await below(), 20);
    const status = await api.act(ctx, "status");
    assert.deepEqual(status.comparisons.find((c) => c.open).layers, { a: 20, b: 20 }, "the other side is at the same height");

    // Showing it again, or moving within it, keeps the user's window; entering Overlay again widens it.
    await api.act(ctx, "goto_layer", { layer: 12, below: 2 });
    await api.act(ctx, "compare", { op: "show", id: added.id, mode: "overlay" });
    assert.equal(await below(), 2);
    await api.act(ctx, "compare", { op: "show", id: added.id, mode: "flip" });
    await api.act(ctx, "compare", { op: "show", id: added.id, mode: "overlay" });
    assert.equal(await below(), 12);
});

test("removing a comparison moves its findings to the model, removing a slice takes its comparisons, and undo restores", async (t) => {
    const ws = cubeWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "remove", { files: [ws.cube] });
    const { url } = await api.open(ctx);
    const c = await api.act(ctx, "compare", { op: "add", kind: "toolpath", a: "base", b: "walls4" });
    const finding = await api.act(ctx, "annotate", { text: "corner gap closes", severity: "low", at: [0, 0, 1], comparisonId: c.id });
    assert.equal(finding.comparisonId, c.id);
    await assert.rejects(api.act(ctx, "annotate", { text: "x", comparisonId: "c42" }), { code: "not_found" });

    const removed = await api.act(ctx, "remove", { id: c.id });
    assert.deepEqual(removed.removed, [c.id]);
    assert.equal(removed.movedFindings, 1);
    let findings = await api.act(ctx, "list_findings");
    assert.equal(findings.annotations[0].comparisonId, null);
    assert.ok((await post(url, { kind: "undo" })).ok);
    findings = await api.act(ctx, "list_findings");
    assert.equal(findings.annotations[0].comparisonId, c.id);

    const gone = await api.act(ctx, "remove", { id: "slice:walls4" });
    assert.deepEqual(gone.removed.sort(), [c.id, "slice:walls4"].sort());
    let status = await api.act(ctx, "status");
    assert.deepEqual(status.slices.map((s) => s.id), ["slice:base"]);
    assert.deepEqual(status.comparisons, []);
    await assert.rejects(api.act(ctx, "remove", { id: status.versions[0].id }), { code: "input_invalid" });
    await assert.rejects(api.act(ctx, "remove", { id: "nope" }), { code: "not_found" });
    assert.ok((await post(url, { kind: "undo" })).ok);
    status = await api.act(ctx, "status");
    assert.equal(status.slices.length, 2);
    assert.equal(status.comparisons.length, 1);
});

test("the comparisons list, the open comparison, its mode and what Exit restores survive a provider restart", async (t) => {
    const ws = cubeWorkspace(t);
    const first = await provider(t);
    const ctx = ctxFor(ws.dir, "restart", { files: [ws.cube] });
    await first.open(ctx);
    const c = await first.act(ctx, "compare", { op: "add", kind: "toolpath", a: "base", b: "walls4", show: true });
    await first.act(ctx, "compare", { op: "show", id: c.id, mode: "side" });

    const second = await provider(t);
    const restored = ctxFor(ws.dir, "restart", {});
    await second.open(restored);
    const status = await second.act(restored, "status");
    assert.equal(status.scene.restore.status, "restored");
    assert.deepEqual(status.comparisons.map((x) => [x.id, x.kind, x.open]), [[c.id, "toolpath", true]]);
    assert.equal(status.compare.mode, "side", "the mode comes back as it was");
    assert.equal(status.toolpath.key, "slice:base");
    // Version ids are new after a restart; the model shown before the comparison is still what Exit restores.
    assert.deepEqual(status.compare.shownBefore, [status.versions[0].id]);
    assert.equal(status.versions[0].shown, false);
});

test("one model per canvas: other files are listed apart with a warning, versions compare, and a diff is a comparison", async (t) => {
    const ws = cubeWorkspace(t);
    const first = await provider(t);
    const ctx = ctxFor(ws.dir, "versions", { files: [ws.ladder, ws.tube] });
    const { url } = await first.open(ctx);
    let status = await first.act(ctx, "status");
    assert.deepEqual(status.versions.map((v) => v.label), ["wall-ladder.stl"]);
    assert.deepEqual(status.otherModels.map((m) => m.label), ["tube.stl"]);
    assert.match(status.warnings[0], /Other models/);

    // A version of the same part: here a copy at another path, added from the panel.
    copyFileSync(ws.ladder, path.join(ws.dir, "ladder-copy.stl"));
    const sameContent = await (await post(url, { kind: "add_version", path: path.join(ws.dir, "ladder-copy.stl") })).json();
    assert.equal(sameContent.comparisonId, undefined, "two identical versions are not compared");
    await assert.rejects(first.act(ctx, "compare", { op: "add", kind: "geometry", a: "wall-ladder.stl", b: "ladder-copy.stl" }), { code: "invalid_input" });
    const added = await first.act(ctx, "load", { files: [ws.cube], version: true });
    assert.equal(added.added.length, 1);
    const g = await first.act(ctx, "compare", { op: "add", kind: "geometry", a: "wall-ladder.stl", b: "cube-10mm.stl" });
    assert.equal(g.volumesMm3.source, "computed from the STL meshes");
    assert.ok(Math.abs(g.volumesMm3.b - 1000) < 0.01, "the 10 mm cube encloses 1000 mm³");
    assert.equal(g.report, null);

    // diff replaces the scene and adds its own geometry comparison, opened as an overlay.
    const diff = await first.act(ctx, "diff", { baseline: ws.ladder, candidate: ws.tube, summary: "Swapped part" });
    status = await first.act(ctx, "status");
    assert.deepEqual(status.comparisons.map((x) => [x.id, x.kind, x.open, x.summary]), [[diff.comparisonId, "geometry", true, "Swapped part"]]);
    assert.equal(status.compare.mode, "overlay");
    // Removing it keeps both models as versions, and a restart rebuilds them without the diff.
    await first.act(ctx, "remove", { id: diff.comparisonId });
    const second = await provider(t);
    const restored = ctxFor(ws.dir, "versions", {});
    await second.open(restored);
    status = await second.act(restored, "status");
    assert.equal(status.diff, null);
    assert.deepEqual(status.versions.map((v) => v.label), ["wall-ladder.stl", "tube.stl"]);
    assert.deepEqual(status.comparisons, []);
});

test("section layerLink follows the shown slice's layer and status reports it", async (t) => {
    const ws = cubeWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "link", { files: [ws.cube] });
    await api.open(ctx);
    await api.act(ctx, "load_gcode", { slice: "base", layer: 9 });
    const linked = await api.act(ctx, "section", { axis: "x", layerLink: true, measure: false });
    assert.equal(linked.axis, "z", "linking makes the section a Z section");
    assert.equal(linked.layerLink.linked, true);
    assert.ok(Number.isFinite(linked.height));
    const moved = await api.act(ctx, "goto_layer", { layer: 20 });
    assert.equal(moved.section.sync.applied, true);
    const off = await api.act(ctx, "section", { layerLink: false, measure: false });
    assert.equal(off.layerLink.linked, false);
});

test("two panels showing the same model merge their findings instead of overwriting each other", async (t) => {
    const ws = cubeWorkspace(t);
    const api = await provider(t);
    const one = ctxFor(ws.dir, "one", { files: [ws.cube] });
    const two = ctxFor(ws.dir, "two", { files: [ws.cube] });
    await api.open(one);
    await api.open(two);
    await api.act(one, "annotate", { text: "from one", at: [0, 0, 1] });
    await api.act(two, "annotate", { text: "from two", at: [0, 0, 2] });
    await api.act(one, "annotate", { text: "one again", at: [0, 0, 3] });
    const dir = path.join(ws.dir, "files", "print-review");
    const file = readdirSync(dir).find((f) => f.endsWith(".json"));
    const saved = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
    assert.deepEqual(saved.annotations.map((a) => a.text).sort(), ["from one", "from two", "one again"]);
    assert.match((await api.act(one, "status")).review.mergeNote, /another panel/);
});

test("a slice is named by its overrides, else Default; ids without recorded overrides stay as they are", async () => {
    const { sliceLabel, slicePreset } = await import("../com.github.copilot/extensions/print-review/lib/catalogue.mjs");
    const profiles = { process: { name: "print-review process", inherits: "0.20mm SPEED @MK4S 0.4" } };
    assert.equal(sliceLabel({ sliceId: "20261214-071901Z-089f79", profiles, overrides: {} }), "Default");
    assert.equal(sliceLabel({ sliceId: "fixture-mk4s-cube-10mm", profiles, overrides: {} }), "Default");
    assert.equal(sliceLabel({ sliceId: "fixture-walls", profiles, overrides: { wall_loops: "4" } }), "Walls 4");
    assert.equal(sliceLabel({ sliceId: "20261214-071902Z-7d253b", profiles, overrides: { wall_loops: "4", sparse_infill_density: "30%" } }),
        "Walls 4, Infill 30%");
    assert.equal(slicePreset({ profiles }), "0.20mm SPEED");
    assert.equal(slicePreset({}), null);
    assert.equal(sliceLabel({ sliceId: "fixture-mk4s-cube-10mm", profiles }), "fixture-mk4s-cube-10mm");
});

test("listed slices carry print time and weight from their G-code footer without parsing the toolpath", async (t) => {
    const { findSlices } = await import("../com.github.copilot/extensions/print-review/lib/catalogue.mjs");
    const workspace = tempDir(t);
    const id = "20261214-071902Z-536632";
    const dir = path.join(workspace, "files", "print-review", "slices", id);
    mkdirSync(dir, { recursive: true });
    const sha = "a".repeat(64);
    writeFileSync(path.join(dir, "job.json"), JSON.stringify({ sliceId: id, inputs: [{ sha256: sha }], gcode: { file: "plate_1.gcode", sha256: "b".repeat(64) },
        profiles: { process: { inherits: "0.20mm Standard @BBL X1C" } }, overrides: { layer_height: "0.12" } }));
    const moves = "G1 X1 Y1 E0.1\n".repeat(20000);
    writeFileSync(path.join(dir, "plate_1.gcode"), `; HEADER_BLOCK_START\n; HEADER_BLOCK_END\n${moves}; filament used [mm] = 1087.21\n` +
        "; filament used [g] = 3.25\n; total filament used [g] = 3.25\n; estimated printing time (normal mode) = 23m 4s\n");
    const [slice] = await findSlices(workspace, new Set([sha]));
    assert.equal(slice.label, "Layer height 0.12");
    assert.equal(slice.preset, "0.20mm Standard");
    assert.deepEqual(slice.estimates, { printTimeS: 1384, filamentWeightG: 3.25 });
});
