// SPDX-License-Identifier: MIT
// One model per canvas: versions, slices and the Comparisons list the agent and the human share, through
// the real extension entry point and the panel's own messages.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { joined } from "./support/sdk-stub.mjs";
import { tempDir, binaryStl, boxTriangles } from "./support/fixtures.mjs";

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

async function automaticResult(api, ctx, version) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        const { meshIntegrity: result } = await api.act(ctx, "analyze", { version, deep: false });
        if (!result.rules.some((r) => r.status === "pending")) return result;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("Automatic mesh integrity checks did not finish");
}

test("mesh integrity shares Review numbers, preserves user choices and compares evidence by version", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "part.stl"), revision = path.join(dir, "revision.stl");
    const bytes = binaryStl(boxTriangles().toSpliced(2, 1));
    writeFileSync(file, bytes);
    writeFileSync(revision, binaryStl(boxTriangles()));
    const ctx = ctxFor(dir, "integrity", { files: [file] });
    const api = await provider(t);
    await api.open(ctx);
    const act = (name, input) => api.act(ctx, name, input);
    const inputHash = createHash("sha256").update(bytes).digest("hex");
    const [a] = (await act("list_findings", { inputHash, rule: "mesh.border", category: "defect" })).annotations;
    assert.equal(a.kind, "finding");
    assert.equal(a.no, 1);
    assert.equal(a.visible, false);
    assert.equal(a.analysis.location.edges.length, 3);
    assert.equal((await act("list_findings", { category: "process risk" })).annotations.length, 0);
    const m = await act("measure", { kind: "extents", material: "pla" });
    assert.equal(m.no, 2);
    assert.equal(m.layers[0].mass, null);
    assert.match(m.summary, /unavailable/);
    await act("measure", { kind: "clear" });
    await act("annotate", { id: a.id, status: "resolved" });
    const { version: rerunVersion, meshIntegrity: rerun } = await act("analyze");
    assert.equal(rerun.rules.find((r) => r.rule === "mesh.border").findings[0].no, 1);
    assert.equal(rerun.solid.volumeMm3, null);
    const added = await act("load", { files: [revision], version: true });
    const [before, after] = added.versions;
    assert.equal(rerunVersion, before.id);
    assert.equal(before.meshIntegrity.findings, 1);
    assert.equal(after.meshIntegrity.findings, 0);
    await automaticResult(api, ctx, after.id);
    const c = await act("compare", { op: "add", kind: "geometry", a: before.id, b: after.id });
    assert.equal(c.sides.a.sha256, inputHash);
    assert.deepEqual(c.changedInputs, ["geometry"]);
    assert.deepEqual(c.findingChanges.resolved, [{ a: a.id }]);
    assert.equal(c.volumesMm3.a, null);
    assert.equal(c.volumesMm3.b, 1000);
    assert.equal(c.volumesMm3.delta, null);
    const overlay = await act("compare", { op: "show", id: c.id });
    assert.equal(overlay.material.status, "unavailable");
    assert.match(overlay.material.reason, /border/i);
    assert.equal(overlay.material.both, undefined);
    assert.equal((await act("list_findings")).annotations[0].status, "resolved");
    await act("annotate", { remove: a.id });
    await act("load", { files: [file] });
    assert.equal((await act("analyze")).meshIntegrity.solid.volumeMm3, null);
    assert.equal((await act("list_findings")).annotations.length, 0);
    writeFileSync(revision, Buffer.alloc(0));
    await assert.rejects(act("load", { files: [revision] }), { code: "stl_invalid" });
    const status = await act("status");
    assert.equal(status.invalidInput.rules[0].findings[0].observed.bytes, 0);
    assert.equal(status.versions[0].sha256, inputHash);
    writeFileSync(revision, bytes.subarray(0, -1));
    await assert.rejects(act("load", { files: [revision] }), { code: "stl_invalid" });
    const [failure] = (await act("status")).invalidInput.rules[0].findings;
    assert.equal(failure.location.byteOffset, 80);
    assert.equal(failure.observed.completeTriangles, 10);
    assert.equal(failure.observed.declaredTriangles, 11);
});

test("switching versions never reuses the previous version's volume", async (t) => {
    const dir = tempDir(t);
    const cube = path.join(dir, "whole.stl"), open = path.join(dir, "open.stl");
    writeFileSync(cube, binaryStl(boxTriangles()));
    writeFileSync(open, binaryStl(boxTriangles().slice(1)));
    const ctx = ctxFor(dir, "extents", { files: [cube] });
    const api = await provider(t);
    const { url } = await api.open(ctx);
    const measure = () => post(url, { kind: "measure", input: { kind: "extents" } }).then((r) => r.json());
    const first = await measure();
    assert.equal((await measure()).existing, first.id);
    const { added } = await api.act(ctx, "load", { files: [open], version: true });
    assert.ok((await post(url, { kind: "show_version", id: added[0].id, visible: true })).ok);
    const second = await measure();
    assert.notEqual(second.id, first.id);
    assert.match(second.headline, /unavailable/);
});

test("automatic deep checks update existing extents and run again on reopen", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "array.stl");
    const boxes = Array.from({ length: 420 }, (_, i) => boxTriangles([12 * i, 0, 0], [12 * i + 10, 10, 10]));
    writeFileSync(file, binaryStl(boxes.flat()));
    const ctx = ctxFor(dir, "deep", { files: [file] });
    const api = await provider(t);
    await api.open(ctx);
    const m = await api.act(ctx, "measure", { kind: "extents", material: "pla" });
    assert.equal(m.no, 1);
    assert.ok(Math.abs((await automaticResult(api, ctx)).solid.volumeMm3 - 420000) < 1e-6);
    assert.equal((await api.act(ctx, "status")).versions[0].volumeMm3, 420000);
    assert.match((await api.act(ctx, "list_findings")).measurements[0].summary, /420000 mm3/);
    const reopened = await provider(t);
    await reopened.open(ctx);
    await automaticResult(reopened, ctx);
    assert.equal((await reopened.act(ctx, "status")).versions[0].volumeMm3, 420000);
});

test("an interrupted containment check retries in place and keeps the extended budget on reopen", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "tiles.stl");
    const boxes = Array.from({ length: 2237 }, (_, i) => boxTriangles([12 * i, 0, 0], [12 * i + 10, 10, 10]));
    writeFileSync(file, binaryStl(boxes.flat()));
    const ctx = ctxFor(dir, "tiles", { files: [file] });
    const api = await provider(t);
    const { url } = await api.open(ctx);
    const partial = await automaticResult(api, ctx);
    const nesting = partial.rules.find((r) => r.rule === "mesh.nesting");
    assert.equal(nesting.status, "interrupted");
    assert.ok(nesting.coverage.shellsChecked < boxes.length);
    assert.equal(partial.solid.volumeMm3, null);
    const [version] = (await api.act(ctx, "status")).versions;
    const response = await post(url, { kind: "analyze", version: version.id });
    assert.deepEqual((await response.json()).incomplete, []);
    const reopened = await provider(t);
    await reopened.open(ctx);
    const complete = await automaticResult(reopened, ctx);
    assert.equal(Math.round(complete.solid.volumeMm3), boxes.length * 1000);
});

// The 10 mm cube and two of its slices (default, and 4 walls with 30% infill) in the session's job folder.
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

test("Toolpath keys resolve the same jobs and cross-panel profile names leave the view and bindings intact", async (t) => {
    const { dir, cube } = cubeWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(dir, "profiles", { files: [cube] });
    const other = ctxFor(dir, "alternate", {});
    await api.open(ctx);
    await api.open(other);
    const act = (name, input) => api.act(ctx, name, input);
    const { toolpaths, slices, sliceProfiles } = await act("status");
    assert.equal(sliceProfiles.length, 2);
    assert.deepEqual(toolpaths, slices);
    const [a, b] = toolpaths;
    const baseline = { toolpathKey: a.toolpathKey }, candidate = { toolpathKey: b.toolpathKey };
    const loaded = await act("load_gcode", baseline);
    assert.equal(loaded.sliceKey, a.id);
    assert.equal(loaded.profileId, a.profileId);
    await act("goto_layer", { ...baseline, layer: 3 });
    const before = await act("status");
    assert.deepEqual((await act("save_slice_profile", { profileId: a.profileId, name: "Control" })).profileId, a.profileId);
    assert.equal((await api.act(other, "status")).sliceProfiles.find((p) => p.profileId === a.profileId).label, "Control");
    assert.deepEqual((await act("status")).toolpath, before.toolpath);
    assert.equal((await act("analyze", { ...baseline, deep: false })).version, a.version);
    assert.equal((await act("inspect_settings", candidate)).effective.groups.layers.wall_loops.source, "override");
    const report = await act("compare_slices", { baseline, candidate });
    const pair = await act("compare", { op: "add", kind: "toolpath", a: baseline, b: candidate });
    assert.equal(pair.id, report.comparisonId);
    assert.equal(pair.sides.a.profile, "Control");
    assert.deepEqual(pair.sides, report.sides);
    assert.deepEqual(pair.changedInputs, ["global settings"]);
    await assert.rejects(act("inspect_settings", { ...baseline, sliceId: b.sliceId }), { code: "input_invalid" });
    await assert.rejects(act("load_gcode", { toolpathKey: "absent" }), { code: "not_found" });
    const file = path.join(dir, "files", "print-review", "slices", a.sliceId, "job.json");
    writeFileSync(file, `${readFileSync(file)}\n`);
    await assert.rejects(act("save_slice_profile", baseline), { code: "slice_mismatch" });
    await assert.rejects(act("inspect_settings", baseline), { code: "slice_mismatch" });
    await assert.rejects(act("analyze", baseline), { code: "slice_mismatch" });
    const stale = await act("status");
    assert.equal(stale.toolpaths.find((s) => s.id === a.id).binding.state, "stale");
    assert.deepEqual(stale.comparisons.find((c) => c.id === pair.id).changedInputs, []);
});

test("trial reports stay out of both panels and only the selected jobs become durable on share", async (t) => {
    const { dir, cube } = cubeWorkspace(t);
    const shared = path.join(dir, "files", "print-review");
    const trials = path.join(dir, "print-review-trials", "files", "print-review");
    const makeTrial = (name) => {
        const folder = path.join(trials, "slices", name);
        cpSync(path.join(shared, "slices", "walls4"), folder, { recursive: true });
        const file = path.join(folder, "job.json");
        const bytes = JSON.stringify({ ...JSON.parse(readFileSync(file)), sliceId: name });
        writeFileSync(file, bytes);
        return { toolpathKey: `trial:${name}:${createHash("sha256").update(bytes).digest("hex")}` };
    };
    const api = await provider(t);
    const ctx = ctxFor(dir, "main", { files: [cube] });
    const other = ctxFor(dir, "other", ctx.input);
    const { url } = await api.open(ctx);
    await api.open(other);
    const act = (name, input) => api.act(ctx, name, input);
    const baseline = { toolpathKey: "slice:base" };
    await act("load_gcode", { ...baseline, layer: 3, below: 2 });
    await act("analyze", baseline);
    await automaticResult(api, other);
    const candidate = makeTrial("selected"), alternate = makeTrial("other");
    const state = async () => (await fetch(`${url}state`)).json();
    const before = await state();
    const original = await api.act(other, "status");
    const listing = readdirSync(shared);
    const settings = await act("inspect_settings", candidate);
    assert.equal(settings.effective.groups.layers.wall_loops.source, "override");
    const reports = [settings, await act("inspect_settings", { ...baseline, trial: true }),
        await act("compare_slices", { baseline, candidate, show: false }),
        await act("compare_slices", { baseline: alternate, candidate }),
        await act("compare_slices", { baseline: "base", candidate: "walls4", trial: true })];
    for (const report of reports) {
        assert.equal(report.trial, true);
        assert.equal(report.comparisonId, undefined);
        assert.equal(path.dirname(path.join(dir, report.report.path)), path.join(trials, "reports"));
        assert.ok(readFileSync(path.join(dir, report.report.path)).length);
    }
    await assert.rejects(act("compare_slices", { baseline, candidate, show: true }), { code: "input_invalid" });
    await assert.rejects(act("compare_slices", { baseline, candidate, trial: true, share: true }), { code: "input_invalid" });
    const alternateFile = path.join(trials, "slices", "other", "job.json");
    writeFileSync(alternateFile, `${readFileSync(alternateFile)}\n`);
    await assert.rejects(act("compare_slices", { baseline: candidate, candidate: alternate, share: true }), { code: "slice_mismatch" });
    await assert.rejects(act("inspect_settings", alternate), { code: "slice_mismatch" });
    await assert.rejects(act("inspect_path", { ...alternate, move: 1 }), { code: "slice_mismatch" });
    assert.deepEqual(readdirSync(path.join(shared, "slices")).sort(), ["base", "walls4"]);
    const pick = await act("inspect_path", { ...candidate, move: 1 });
    const stats = await act("layer_stats", { ...candidate, layer: 2 });
    assert.equal(pick.jobSha256, settings.slice.jobSha256);
    assert.equal(stats.gcodeSha256, settings.slice.gcode.sha256);
    assert.deepEqual(await state(), before);
    assert.deepEqual(readdirSync(shared), listing);
    const peer = await api.act(other, "status");
    for (const key of ["toolpaths", "sliceProfiles", "regions", "comparisons"]) assert.deepEqual(peer[key], original[key]);
    const reopened = await provider(t);
    await reopened.open(ctx);
    assert.deepEqual((await reopened.act(ctx, "status")).toolpaths.map((s) => s.id), before.slices.map((s) => s.id));
    const share = () => reopened.act(ctx, "compare_slices", { baseline, candidate, share: true });
    const [pair, again] = await Promise.all([share(), share()]);
    assert.ok(pair.comparisonId);
    assert.equal(again.comparisonId, pair.comparisonId);
    assert.deepEqual(again.report, pair.report);
    const chosen = path.join(shared, "slices", "selected");
    assert.deepEqual(readdirSync(path.join(shared, "slices")).sort(), ["base", "selected", "walls4"]);
    assert.equal((await reopened.act(ctx, "status")).comparisons.length, 1);
    for (const file of ["job.json", "plate_1.gcode", "statistics.json"]) {
        assert.deepEqual(readFileSync(path.join(chosen, file)), readFileSync(path.join(trials, "slices", "selected", file)));
    }
    const gcode = path.join(chosen, "plate_1.gcode");
    const bytes = readFileSync(gcode);
    writeFileSync(gcode, "changed");
    await assert.rejects(share(), { code: "slice_mismatch" });
    assert.equal(readFileSync(gcode, "utf8"), "changed");
    writeFileSync(gcode, bytes);
    renameSync(trials, path.join(dir, "archived"));
    const fresh = await provider(t);
    await fresh.open(ctx);
    const pairView = await fresh.act(ctx, "compare", { op: "show", id: pair.comparisonId });
    assert.equal(pairView.subject.gcode.b, stats.gcodeSha256);
    const published = { toolpathKey: "slice:selected" };
    await fresh.act(ctx, "load_gcode", published);
    assert.deepEqual(await fresh.act(ctx, "layer_stats", { ...published, layer: 2 }), { ...stats, ...published });
    await assert.rejects(fresh.act(ctx, "layer_stats", candidate), { code: "file_not_found" });
});

test("raw G-code retains its label and has no inferred profile or settings changes", async (t) => {
    const ws = cubeWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "raw-pair", { files: [ws.cube] });
    await api.open(ctx);
    const raw = await api.act(ctx, "load_gcode", { file: path.join(fixtures, "square-prusa.gcode"), label: "Square" });
    assert.equal(raw.profileId, null);
    await assert.rejects(api.act(ctx, "save_slice_profile", { toolpathKey: raw.toolpathKey }), /no saved job/);
    const pair = await api.act(ctx, "compare", { op: "add", kind: "toolpath", a: "slice:base", b: raw.sliceKey });
    assert.equal(pair.sides.b.label, "Square");
    assert.equal(pair.sides.b.profile, undefined);
    assert.deepEqual(pair.changedInputs, []);
    assert.deepEqual(pair.unknownInputs, ["comparison inputs"]);
});

test("unassociated paths retain line inspection and view notes without offering a substitute model", async (t) => {
    const dir = tempDir(t);
    const api = await provider(t);
    const ctx = ctxFor(dir, "path-notes", {});
    const { url } = await api.open(ctx);
    const file = path.join(fixtures, "square-prusa.gcode");
    const { sliceKey } = await api.act(ctx, "load_gcode", { file });
    const state = await (await fetch(url + "state")).json();
    const capture = { revision: state.version, camera: { target: [0, 0, 0], direction: [0, 0, 1], distance: 50 } };
    const fail = await post(url, { kind: "measure_source", key: sliceKey, capture });
    assert.equal(fail.ok, false);
    assert.match(await fail.text(), /No matching model/);
    const pick = { kind: "pick_path", id: state.toolpath.id, layer: 0, segment: 0 };
    const line = await (await post(url, pick)).json();
    assert.ok(line.gcodeLine > 0);
    assert.equal((await post(url, { ...pick, id: "missing" })).ok, false);
    const note = await (await post(url, { kind: "annotate", input: { text: "Check the first line" }, capture })).json();
    assert.ok(note.itemId, JSON.stringify(note));
    const reopened = await provider(t);
    await reopened.open(ctx);
    const { annotations } = await reopened.act(ctx, "list_findings");
    assert.equal(annotations[0].itemId, note.itemId);
    assert.equal(annotations[0].subject.type, "toolpath");
    await reopened.act(ctx, "goto_layer", { layer: 0 });
    await reopened.act(ctx, "select_review_item", { itemId: note.itemId });
    assert.equal((await reopened.act(ctx, "status")).toolpath.view.layer, state.toolpath.view.layer);
    await reopened.act(ctx, "review_back");
    assert.equal((await reopened.act(ctx, "status")).toolpath.view.layer, 0);
});

test("a user chooses an exact job independently of the displayed side and can change or withdraw it", async (t) => {
    const { dir, cube } = cubeWorkspace(t);
    const ctx = ctxFor(dir, "jobs", { files: [cube] });
    const api = await provider(t);
    const { url } = await api.open(ctx);
    const act = (name, input) => api.act(ctx, name, input);
    const pair = await act("compare", { op: "add", kind: "toolpath", a: "base", b: "walls4" });
    const options = [{ role: "Original", name: "Standard", toolpathKey: "slice:base" },
        { role: "Alternative", name: "Extra wall", toolpathKey: "slice:walls4" }];
    const { id, itemId } = await act("annotate", { text: "Which walls?", decision: { options },
        view: { compare: { id: pair.id, mode: "flip", showing: "b" } } });
    const read = async () => (await act("list_findings", { itemId })).annotations[0];
    await act("select_review_item", { itemId });
    const before = (await act("status")).view;
    assert.equal(before.compare.showing, "b");
    const { revision, options: [a, b] } = (await read()).decision;
    assert.notEqual(a.optionId, b.optionId);
    const choose = async (replyId, previous, optionId, text = "") => {
        const choice = { revision, previous, ...(optionId ? { optionId } : { withdraw: true }) };
        return (await post(url, { kind: "post_choice", itemId, replyId, choice, text })).json();
    };
    await act("annotate", { itemId, text: "Check the bridge first." });
    await act("annotate", { id, status: "resolved" });
    assert.equal((await read()).decision.answer, undefined);
    await act("annotate", { id, status: "open" });
    await assert.rejects(act("annotate", { itemId, text: "Pretend", choice: { optionId: a.optionId } }), { code: "input_invalid" });
    const first = () => choose("first", null, a.optionId, "Keep the interface.");
    assert.equal((await first()).replyId, "first");
    assert.equal((await first()).replyId, "first");
    assert.deepEqual((await act("status")).view, before);
    const answer = (await read()).decision.answer;
    assert.equal(answer.createdBy, "user");
    assert.equal(answer.text, "Keep the interface.");
    assert.equal(answer.toolpath.key, "slice:base");
    assert.equal(answer.toolpath.sha256, pair.subject.gcode.a);
    assert.ok(answer.toolpath.jobSha256);
    assert.equal((await act("list_findings", { needsDecision: true })).annotations.length, 0);
    await assert.rejects(act("annotate", { id, decision: null }), { code: "discussion_changed" });
    await act("compare", { op: "show", id: pair.id, mode: "flip", showing: "a" });
    await act("compare", { op: "show", id: pair.id, mode: "flip", showing: "b" });
    await act("annotate", { id, status: "resolved" });
    await act("annotate", { itemId, text: "Another note." });
    assert.deepEqual((await read()).decision.answer, answer);
    assert.equal((await choose("stale", null, b.optionId)).code, "discussion_changed");
    assert.equal((await choose("second", "first", b.optionId)).replyId, "second");
    assert.equal((await read()).decision.answer.toolpath.sha256, pair.subject.gcode.b);
    const folder = path.join(dir, "files", "print-review", "slices", "base");
    const job = JSON.parse(readFileSync(path.join(folder, "job.json")));
    writeFileSync(path.join(folder, job.gcode.file), "; replaced");
    assert.equal((await choose("changed", "second", a.optionId)).code, "view_unavailable");
    assert.equal((await read()).decision.answer.replyId, "second");
    assert.equal((await choose("withdraw", "second")).replyId, "withdraw");
    const saved = await read();
    assert.equal(saved.decision.answer, undefined);
    assert.deepEqual(saved.replies.filter((r) => r.choice).map((r) => r.choice.option?.name ?? "withdrawn"),
        ["Standard", "Extra wall", "withdrawn"]);
});

test("reply links require ordered jobs and actual G-code, and removing a pair preserves the discussion", async (t) => {
    const { dir, cube } = cubeWorkspace(t);
    const ctx = ctxFor(dir, "linked", { files: [cube] });
    const api = await provider(t);
    await api.open(ctx);
    const act = (name, input) => api.act(ctx, name, input);
    const pair = await act("compare", { op: "add", kind: "toolpath", a: "base", b: "walls4" });
    const note = await act("annotate", { text: "Check the walls.", comparisonId: pair.id });
    const input = { itemId: note.itemId, replyId: "walls", text: "See this pair.", links: [{ label: "Walls", comparisonId: pair.id }] };
    await act("annotate", input);
    const follow = { itemId: note.itemId, replyId: "walls", linkIndex: 0 };
    const read = async (panel = ctx) => (await api.act(panel, "list_findings", { itemId: note.itemId })).annotations[0];
    const link = (await read()).replies[0].links[0];
    assert.equal(link.subject.gcode.a, pair.subject.gcode.a);
    assert.equal(link.subject.gcode.b, pair.subject.gcode.b);
    const other = ctxFor(dir, "reversed", { files: [cube] });
    await api.open(other);
    const reverse = await api.act(other, "compare", { op: "add", kind: "toolpath", a: "walls4", b: "base" });
    assert.equal(reverse.id, pair.id);
    assert.equal((await read(other)).replies[0].links[0].issue, "Comparison changed");
    await assert.rejects(api.act(other, "select_review_item", follow), { code: "view_unavailable" });
    await act("load_gcode", { slice: "base" });
    await act("goto_layer", { layer: 12, below: 6, syncSection: true, travel: true });
    await act("set_view", { camera: { direction: [1, 0, 0], target: [5, 5, 2], distance: 31 } });
    const before = (await act("status")).view;
    await act("select_review_item", follow);
    await act("goto_layer", { layer: 15, below: 1 });
    await act("review_back");
    assert.deepEqual((await act("status")).view, before);
    const folder = path.join(dir, "files", "print-review", "slices", "walls4");
    const job = JSON.parse(readFileSync(path.join(folder, "job.json")));
    const file = path.join(folder, job.gcode.file);
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from("\n; changed\n")]));
    await assert.rejects(act("select_review_item", follow), /Toolpath changed/);
    assert.deepEqual((await act("status")).view, before);
    await act("remove", { id: pair.id });
    const stored = await read();
    assert.deepEqual(stored.subject, note.subject);
    assert.deepEqual(stored.view.compare, note.view.compare);
    assert.equal(stored.replies[0].links[0].issue, "Comparison unavailable");
    await assert.rejects(act("select_review_item", follow), { code: "view_unavailable" });
});

test("a restored comparison with a changed job header drops its old changes before opening", async (t) => {
    const { dir, cube } = cubeWorkspace(t);
    const ctx = ctxFor(dir, "changed-header", { files: [cube] });
    const api = await provider(t);
    await api.open(ctx);
    const pair = await api.act(ctx, "compare", { op: "add", kind: "toolpath", a: "base", b: "walls4" });
    assert.deepEqual(pair.changedInputs, ["global settings"]);
    const file = path.join(dir, "files", "print-review", "slices", "walls4", "job.json");
    const job = JSON.parse(readFileSync(file));
    job.overrides.wall_loops = "3";
    writeFileSync(file, JSON.stringify(job));
    const second = await provider(t);
    await second.open(ctx);
    const [restored] = (await second.act(ctx, "status")).comparisons;
    assert.match(restored.detail.unavailable, /Toolpath changed/);
    assert.deepEqual(restored.changedInputs, []);
    assert.equal(restored.changeLabel, undefined);
    assert.equal(restored.detail.controlled, undefined);
});

test("slices made from the model are listed, two compare with both toolpaths, and one slider drives both", async (t) => {
    const ws = cubeWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "two-slices", { files: [ws.cube] });
    const { url } = await api.open(ctx);
    let status = await api.act(ctx, "status");
    assert.deepEqual(status.slices.map((s) => [s.id, s.loaded, s.parent]), [["slice:base", false, status.versions[0].id], ["slice:walls4", false, status.versions[0].id]]);

    const loaded = await api.act(ctx, "load_gcode", { slice: "base" });
    assert.match(loaded.notice, /statistics come from the G-code/);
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
    assert.deepEqual(added.changedInputs, ["global settings"]);
    assert.equal(added.sides.a.profile, status.slices[0].inputs.profile);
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
    assert.deepEqual(open.layers, { a: 20, b: 20 }, "both toolpaths have the same layer schedule");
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

test("the rail follows revision changes beyond the action examples, including after a restart", async (t) => {
    const { dir } = cubeWorkspace(t);
    const baseline = path.join(dir, "files", "print-review", "slices", "base");
    const candidate = path.join(dir, "revision");
    cpSync(baseline, candidate, { recursive: true });
    const file = path.join(candidate, "job.json");
    const job = JSON.parse(readFileSync(file));
    job.inputs[0].sha256 = "c".repeat(64);
    job.inputs[0].label = "Revision";
    writeFileSync(file, JSON.stringify(job));
    const api = await provider(t);
    const ctx = ctxFor(dir, "revisions", {});
    const { url } = await api.open(ctx);
    const compare = () => api.act(ctx, "compare_slices", { baseline: { sliceDir: baseline }, candidate: { sliceDir: candidate }, show: true });
    const identical = await compare();
    const [pair] = (await api.act(ctx, "status")).comparisons;
    assert.equal(pair.id, identical.comparisonId);
    assert.deepEqual(pair.sides, identical.sides);
    assert.deepEqual(pair.changedInputs, ["geometry"]);
    assert.notEqual(pair.a, pair.b);
    assert.equal(pair.detail.designControlled, true);
    assert.equal(pair.detail.comparability, "identical output");
    assert.equal(pair.currentLayer.nextZMm, null);
    assert.equal(pair.detail.models.b.sha256, job.inputs[0].sha256);
    assert.equal(pair.detail.checks.find((c) => c.name === "placement").status, "same");

    const gcodeFile = path.join(candidate, job.gcode.file);
    const text = readFileSync(gcodeFile, "utf8").replaceAll(";TYPE:Outer wall", ";TYPE:Gap infill");
    writeFileSync(gcodeFile, text);
    job.gcode.sha256 = createHash("sha256").update(text).digest("hex");
    job.gcode.bytes = Buffer.byteLength(text);
    writeFileSync(file, JSON.stringify(job));
    const report = await compare();
    assert.equal(report.comparability.kind, "Geometry changed, settings controlled");
    assert.ok(!report.layers.largestFilamentChanges.some((r) => r.index === 48));
    await api.act(ctx, "goto_layer", { height: 9.8 });
    const open = (await api.act(ctx, "status")).comparisons.find((c) => c.open);
    assert.equal(open.detail.comparability, report.comparability.kind);
    assert.equal(open.currentLayer.index, 48);
    assert.equal(open.currentLayer.nextZMm, 10);
    assert.equal(open.currentLayer.roles.outer_wall.change, "removed");
    assert.equal(open.detail.layers.changedAmounts, 50);
    assert.ok((await post(url, { kind: "compare", op: "add", comparisonKind: "toolpath", a: open.b, b: open.a })).ok);
    const reversed = (await api.act(ctx, "status")).comparisons.find((c) => c.open);
    assert.equal(reversed.by, "user");
    assert.equal(reversed.detail.designControlled, true);
    assert.equal(reversed.currentLayer.roles.outer_wall.change, "added");
    assert.equal(reversed.currentLayer.roles.outer_wall.pathMm.delta, -open.currentLayer.roles.outer_wall.pathMm.delta);
    const second = await provider(t);
    await second.open(ctx);
    const saved = (await second.act(ctx, "status")).comparisons.find((c) => c.open);
    assert.deepEqual(saved.currentLayer, reversed.currentLayer);
    assert.deepEqual(saved.detail.models, reversed.detail.models);
    assert.deepEqual(saved.sides, reversed.sides);
    assert.equal(saved.changeLabel, reversed.changeLabel);
});

test("the inspector identifies request-only changes and the first unpaired height", async (t) => {
    const { dir } = cubeWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(dir, "requests", {});
    await api.open(ctx);
    const candidate = path.join(dir, "revision");
    cpSync(path.join(fixtures, "slices", "mk4s-cube-10mm-layer025"), candidate, { recursive: true });
    const file = path.join(candidate, "job.json");
    const job = JSON.parse(readFileSync(file));
    job.inputs[0].sha256 = "c".repeat(64);
    job.overrides.wall_loops = "2";
    delete job.engine.version;
    writeFileSync(file, JSON.stringify(job));
    const report = await api.act(ctx, "compare_slices", { baseline: "base", candidate: { sliceDir: candidate }, show: true });
    const [pair] = (await api.act(ctx, "status")).comparisons;
    assert.equal(pair.detail.designControlled, false);
    assert.match(pair.detail.checks.find((c) => c.name === "B evidence").reason, /version missing/);
    assert.deepEqual(pair.detail.changes.find((c) => c.key === "wall_loops"), { key: "wall_loops", label: "Walls", a: "Preset", b: "2", requested: true });
    assert.deepEqual(pair.detail.layers.firstMismatch, report.layers.firstMismatch);
    assert.equal(pair.currentLayer, undefined);
});

test("the rail shares role filters and colour mode but retains each side's filament selection across Flip and restart", async (t) => {
    const ws = cubeWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "slot-filters", { files: [ws.cube] });
    const { url } = await api.open(ctx);
    const { id } = await api.act(ctx, "compare", { op: "add", kind: "toolpath", a: "slice:base", b: "slice:walls4", show: true });
    await api.act(ctx, "compare", { op: "show", id, mode: "side" });
    await api.act(ctx, "set_view", { toolpath: { colorBy: "filament", hidden: ["support"], hiddenFilaments: [1] } });
    const filter = { kind: "toolpath", shown: "slice:base", partner: "slice:walls4", partnerFilaments: [] };
    assert.ok((await post(url, filter)).ok);
    await api.act(ctx, "compare", { op: "show", id, mode: "flip", showing: "b" });
    assert.equal((await post(url, filter)).ok, false, "a late panel action cannot filter the wrong side");
    const second = await provider(t);
    const restored = ctxFor(ws.dir, "slot-filters", {});
    await second.open(restored);
    for (const showing of ["b", "a"]) {
        await second.act(restored, "compare", { op: "show", id, mode: "flip", showing });
        const { toolpath } = await second.act(restored, "status");
        assert.equal(toolpath.view.colorBy, "filament");
        assert.deepEqual(toolpath.view.hidden, ["support"]);
        assert.deepEqual(toolpath.view.hiddenFilaments, showing === "a" ? [1] : []);
    }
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

// A job folder of n square layers, h mm each, placed on the model by modelToBed (row-major). The 10 mm square
// starts at `origin` in the G-code; `config` adds slicer config lines (such as an extruder_offset).
function writeLayeredSlice(dir, name, { n, h, first = h, modelToBed, modelSha, origin = [100, 100], config = [] }) {
    const lines = ["; HEADER_BLOCK_START", "; generated by Synthetic fixture 1.0", `; total layer number: ${n}`, "; HEADER_BLOCK_END",
        "; CONFIG_BLOCK_START", `; layer_height = ${h}`, "; nozzle_diameter = 0.4", ...config, "; CONFIG_BLOCK_END", "M83"];
    const [x0, y0] = origin;
    for (let i = 1; i <= n; i++) {
        const z = (first + (i - 1) * h).toFixed(3);
        lines.push("; CHANGE_LAYER", `; Z_HEIGHT: ${z}`, `; LAYER_HEIGHT: ${i === 1 ? first : h}`, `G1 Z${z} F600`, `G1 X${x0} Y${y0} F9000`, "; FEATURE: Outer wall", "; LINE_WIDTH: 0.42",
            `G1 X${x0 + 10} Y${y0} E0.5 F1800`, `G1 X${x0 + 10} Y${y0 + 10} E0.5`, `G1 X${x0} Y${y0 + 10} E0.5`, `G1 X${x0} Y${y0} E0.5`);
    }
    const gcode = `${lines.join("\n")}\n`;
    const m = modelToBed;
    // Rigid placements: the inverse is the transposed rotation and the rotated, negated translation.
    const r = [[m[0], m[4], m[8]], [m[1], m[5], m[9]], [m[2], m[6], m[10]]];
    const t = [m[3], m[7], m[11]];
    const back = r.map((row) => -(row[0] * t[0] + row[1] * t[1] + row[2] * t[2]));
    const bedToModel = [...r[0], back[0], ...r[1], back[1], ...r[2], back[2], 0, 0, 0, 1];
    const folder = path.join(dir, "files", "print-review", "slices", name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "plate_1.gcode"), gcode);
    writeFileSync(path.join(folder, "job.json"), JSON.stringify({ schema: "print-review/slice@1", sliceId: name, createdAt: "2026-01-01T00:00:00.000Z",
        engine: { name: "synthetic", version: "1.0" }, inputs: [{ label: "cube-10mm.stl", role: "model", sha256: modelSha }], profiles: {}, overrides: {},
        placement: { modelToBed, bedToModel }, gcode: { file: "plate_1.gcode", sha256: createHash("sha256").update(gcode).digest("hex") } }));
}

test("modifier evidence shares the worker, numbered Review, rail and restored selection", async (t) => {
    const { recordModifier } = await import("../com.github.copilot/extensions/print-review/lib/modifiers.mjs");
    const dir = tempDir(t);
    const file = path.join(dir, "cube.stl");
    const bytes = binaryStl(boxTriangles());
    writeFileSync(file, bytes);
    const spec = { n: 50, h: 0.2, modelSha: createHash("sha256").update(bytes).digest("hex"),
        modelToBed: [1, 0, 0, 100, 0, 1, 0, 100, 0, 0, 1, 0, 0, 0, 0, 1], config: ["; wall_loops = 1"] };
    writeLayeredSlice(dir, "band", spec);
    writeLayeredSlice(dir, "control", spec);
    const jobPath = path.join(dir, "files", "print-review", "slices", "band", "job.json");
    const job = JSON.parse(readFileSync(jobPath));
    job.engine.id = "orca";
    job.placement.center = [105, 105];
    const overrides = { layer_height: "0.1" };
    recordModifier(job, { version: 1, id: "finer", kind: "settings", frame: "print", target: { shape: "height", fromMm: 4, toMm: 8 },
        heightRangeMm: [4, 8], requested: overrides, overrides, meshSha256: null }, "fixture");
    writeFileSync(jobPath, JSON.stringify(job));
    const api = await provider(t);
    const ctx = ctxFor(dir, "modifier", { files: [file] });
    const { url } = await api.open(ctx);
    const act = (name, input) => api.act(ctx, name, input);
    const { sliceKey } = await act("load_gcode", { slice: "band", layer: 8, below: 5 });
    const { featureSurvival } = await act("analyze", { sliceKey });
    const rule = featureSurvival.rules.find((r) => r.rule === "slice.modifier");
    assert.equal(rule.observed.status, "contradicted");
    const [pin] = (await act("list_findings", { rule: rule.rule })).annotations;
    assert.deepEqual(pin.analysis.location.layerRange, [20, 39]);
    assert.equal(pin.analysis.location.at[2], 4.1);
    assert.equal(pin.analysis.location.moves[0].layer, 20);
    assert.equal(pin.no, rule.findings[0].no);
    const state = async () => (await fetch(`${url}state`)).json();
    const navigation = ({ toolpath, layerLink, section, view }) => [toolpath.view, layerLink, section, view.translucent];
    await act("goto_layer", { syncSection: true });
    await act("set_view", { translucent: true });
    const original = navigation(await state());
    await act("select_review_item", { itemId: pin.itemId });
    const focused = await state();
    assert.equal(focused.toolpath.view.layer, 20);
    assert.equal(focused.layerLink.linked, true);
    assert.equal(focused.view.translucent, true);
    assert.equal(focused.slices.find((s) => s.id === sliceKey).modifiers[0].selected, true);
    await act("review_back", {});
    assert.deepEqual(navigation(await state()), original);
    assert.equal((await state()).slices.find((s) => s.id === sliceKey).modifiers[0].selected, false);
    await act("select_review_item", { itemId: pin.itemId });
    assert.ok((await post(url, { kind: "modifier", id: null, sliceKey })).ok);
    const hidden = await state();
    assert.equal(hidden.navigation.selected, pin.id);
    assert.deepEqual(navigation(hidden), navigation(focused));
    assert.equal(hidden.slices.find((s) => s.id === sliceKey).modifiers[0].selected, false);
    await act("review_back", {});
    assert.equal((await state()).slices.find((s) => s.id === sliceKey).modifiers[0].hidden, true);
    assert.ok((await post(url, { kind: "modifier", id: "finer", sliceKey })).ok);
    assert.deepEqual(navigation(await state()), original);
    assert.equal((await state()).navigation.canGoBack, false);
    const selected = await act("status");
    assert.equal(selected.slices[0].modifiers[0].selected, true);
    assert.equal(selected.slices[0].modifiers[0].observed.schedule.mismatches, 20);
    assert.equal((await act("goto_layer", { modifier: null })).view.below, 5);
    await act("select_review_item", { itemId: pin.itemId });
    assert.equal((await state()).slices.find((s) => s.id === sliceKey).modifiers[0].selected, false);
    assert.deepEqual(navigation(await state()), navigation(focused));
    await act("review_back", {});
    assert.deepEqual(navigation(await state()), original);
    await act("goto_layer", { modifier: "finer" });
    await act("goto_layer", { layer: 28, below: 1 });
    const reselected = await act("goto_layer", { modifier: "finer" });
    assert.deepEqual([reselected.layer, reselected.view.below], [28, 1]);
    assert.equal((await act("goto_layer", { modifier: null })).layer, 28);
    await assert.rejects(act("goto_layer", { modifier: "stale" }), { code: "not_found" });
    await assert.rejects(act("goto_layer", { modifier: "finer", sliceKey: "slice:control" }), { code: "not_found" });
    await act("goto_layer", { modifier: "finer" });
    const reopened = await provider(t);
    await reopened.open(ctx);
    assert.equal((await reopened.act(ctx, "status")).slices[0].modifiers[0].selected, true);
    const cleared = await reopened.act(ctx, "goto_layer", { modifier: null });
    assert.deepEqual([cleared.layer, cleared.view.below], [28, 1]);
    const restored = await provider(t);
    await restored.open(ctx);
    await restored.act(ctx, "analyze", { sliceKey });
    await restored.act(ctx, "select_review_item", { itemId: pin.itemId });
    const target = (await restored.act(ctx, "status")).slices.find((s) => s.id === sliceKey).modifiers[0];
    assert.equal(target.hidden, true);
    assert.equal(target.selected, false);
    await act("compare", { op: "add", kind: "toolpath", a: "control", b: sliceKey, show: true });
    assert.equal((await state()).slices.find((s) => s.id === sliceKey).modifiers[0].selected, false);
    await assert.rejects(act("goto_layer", { modifier: "finer", sliceKey }), { code: "input_invalid" });
});

test("Feature survival follows a slice through Review, the linked rail, comparisons and removal", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "rib.stl");
    const bytes = binaryStl(boxTriangles([0, 0, 0], [0.2, 6, 1]));
    writeFileSync(file, bytes);
    const modelSha = createHash("sha256").update(bytes).digest("hex");
    const spec = { modelSha, modelToBed: [1, 0, 0, 100, 0, 1, 0, 100, 0, 0, 1, 0, 0, 0, 0, 1], config: ["; wall_loops = 2"] };
    writeLayeredSlice(dir, "missing", { ...spec, n: 5, h: 0.2, origin: [105, 100] });
    writeLayeredSlice(dir, "wide", { ...spec, n: 10, h: 0.1, origin: [100.1, 100] });
    const api = await provider(t);
    const ctx = ctxFor(dir, "survival", { files: [file] });
    const { url } = await api.open(ctx);
    const act = (name, input) => api.act(ctx, name, input);
    const state = async () => (await fetch(`${url}state`)).json();
    const sliceKey = "slice:missing";
    assert.equal((await act("analyze", { sliceKey, deep: false })).featureSurvival, null);
    const { meshIntegrity, featureSurvival } = await act("analyze", { sliceKey });
    assert.equal(meshIntegrity.inputHash, modelSha);
    const [lost] = featureSurvival.rules.find((r) => r.rule === "slice.wallMissing").findings;
    const query = { rule: "slice.wallMissing", inputHash: featureSurvival.inputHash, category: "process risk", includeMeasurements: false };
    const [row] = (await act("list_findings", query)).annotations;
    const listed = (await act("status")).slices.find((s) => s.id === sliceKey);
    assert.equal(listed.featureSurvival.inputHash, featureSurvival.inputHash);
    // The finding names the Toolpath as status and the Subject filter do.
    assert.equal(row.analysis.label, listed.name);
    assert.match(listed.name, /^rib\.stl · /);
    assert.equal(row.no, lost.no);
    assert.equal(row.visible, false);
    assert.equal(row.analysis.sliceKey, sliceKey);
    const report = await act("compare_slices", { baseline: "missing", candidate: "wide" });
    assert.deepEqual(report.findingChanges.resolved, [{ a: row.id }]);
    assert.equal((await state()).toolpath, null);
    const cold = await provider(t);
    const witnessContext = ctxFor(dir, "witness", ctx.input);
    const reopenedPanel = await cold.open(witnessContext);
    await cold.act(witnessContext, "select_review_item", { itemId: row.itemId });
    const witness = await (await fetch(`${reopenedPanel.url}state`)).json();
    assert.equal(witness.toolpath.key, sliceKey);
    assert.equal(witness.toolpath.view.layer, row.analysis.location.layer);
    await act("load_gcode", { slice: "missing", layer: 2, below: 2 });
    await act("section", { axis: "x", position: 0.1, measure: false });
    await act("select_review_item", { itemId: row.itemId });
    assert.equal((await state()).layerLink.linked, true);
    assert.equal((await state()).toolpath.view.layer, row.analysis.location.layer);
    assert.equal((await state()).section.position, row.analysis.location.cutHeightMm);
    assert.equal((await act("list_findings", query)).annotations[0].visible, false);
    await act("review_back", {});
    assert.equal((await state()).section.axis, "x");
    assert.equal((await state()).toolpath.view.below, 2);
    const focus = (id) => post(url, { kind: "focus_finding", id });
    assert.ok((await focus(row.id)).ok);
    const selected = await state();
    assert.equal(selected.toolpath.view.below, 0);
    assert.equal(selected.section.position, 0.5);
    assert.equal(selected.layerLink.linked, true);
    assert.ok((await focus(null)).ok);
    assert.equal((await state()).section.axis, "x");
    assert.equal((await state()).toolpath.view.below, 2);
    await focus(row.id);
    await act("goto_layer", { layer: 3, below: 1 });
    await focus(null);
    assert.equal((await state()).toolpath.view.below, 1);
    assert.equal((await state()).toolpath.view.layer, 3);
    const pair = await act("compare", { op: "add", kind: "toolpath", a: sliceKey, b: "wide", show: true });
    assert.equal(pair.id, report.comparisonId);
    assert.deepEqual(pair.findingChanges.resolved, [{ a: row.id }]);
    assert.equal(pair.findingChanges.new.length, 1);
    assert.ok((await focus(row.id)).ok);
    assert.equal((await state()).compare.showing, "a");
    assert.equal((await act("list_findings", query)).annotations[0].status, "open");
    await act("annotate", { id: row.id, status: "resolved" });
    await act("analyze", { sliceKey });
    assert.equal((await act("list_findings", { ...query, status: "resolved" })).annotations[0].no, row.no);
    const wide = pair.findingChanges.new[0].b;
    await act("annotate", { remove: wide });
    await act("analyze", { sliceKey: "slice:wide" });
    assert.ok(!(await act("list_findings")).annotations.some((a) => a.id === wide));
    await act("remove", { id: sliceKey });
    assert.equal((await focus(row.id)).status, 400);
});

// The same cube upright to 18 mm and tipped 30 degrees about X to 25.4 mm, in 0.2 mm layers.
function poseWorkspace(t) {
    const ws = cubeWorkspace(t);
    const sha = createHash("sha256").update(readFileSync(ws.cube)).digest("hex");
    const c = Math.cos(Math.PI / 6), s = Math.sin(Math.PI / 6);
    writeLayeredSlice(ws.dir, "upright", { n: 90, h: 0.2, modelSha: sha, modelToBed: [1, 0, 0, 95, 0, 1, 0, 95, 0, 0, 1, 0, 0, 0, 0, 1] });
    writeLayeredSlice(ws.dir, "tipped", { n: 127, h: 0.2, modelSha: sha, modelToBed: [1, 0, 0, 95, 0, c, -s, 95, 0, s, c, 5, 0, 0, 0, 1] });
    return ws;
}

test("targeted reads match a tilted foreground job and revalidate it even while cached", async (t) => {
    const { dir, cube } = poseWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(dir, "targets", { files: [cube] });
    await api.open(ctx);
    const act = (name, input) => api.act(ctx, name, input);
    await act("load_gcode", { slice: "upright", layer: 4 });
    const target = { toolpathKey: "slice:tipped" };
    const pick = await act("inspect_path", { ...target, at: [2, 3, 0.2] });
    const stats = await act("layer_stats", { ...target, layer: 2 });
    assert.equal(pick.frame, "model");
    assert.equal((await act("status")).toolpaths.find((s) => s.id === target.toolpathKey).featureSurvival, undefined);
    await act("load_gcode", { ...target, layer: 2 });
    const binding = { ...target, frame: "model", jobSha256: pick.jobSha256, gcodeSha256: pick.gcodeSha256 };
    assert.deepEqual(stats, { ...await act("layer_stats"), ...binding });
    assert.deepEqual(pick, { ...await act("inspect_path", { at: [2, 3, 0.2] }), ...binding });
    await act("load_gcode", { slice: "upright", layer: 4 });
    const folder = path.join(dir, "files", "print-review", "slices", "tipped");
    const job = path.join(folder, "job.json");
    writeFileSync(job, `${readFileSync(job)}\n`);
    await assert.rejects(act("layer_stats", target), { code: "slice_mismatch" });
    renameSync(folder, `${folder}-old`);
    await assert.rejects(act("inspect_path", { ...target, move: 0 }), { code: "file_not_found" });
    assert.equal((await act("layer_stats")).layer, 4);
});

test("a slice from a printer with an extruder offset overlays the model it was placed from", async (t) => {
    const ws = cubeWorkspace(t);
    const modelSha = createHash("sha256").update(readFileSync(ws.cube)).digest("hex");
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "offset", { files: [ws.cube] });
    const { url } = await api.open(ctx);
    const placed = await api.act(ctx, "place", { placement: { center: [100, 100] } });
    // The cube sits at 95..105 on the bed; the slicer wrote its G-code 2 mm lower in Y, as a profile with extruder_offset 0x2 does.
    writeLayeredSlice(ws.dir, "shifted", { n: 5, h: 0.2, modelSha, modelToBed: placed.toBed, origin: [95, 93], config: ["; extruder_offset = 0x2"] });
    writeLayeredSlice(ws.dir, "level", { n: 5, h: 0.2, modelSha, modelToBed: placed.toBed, origin: [95, 95] });
    const footprint = (box) => [box.min.slice(0, 2), box.max.slice(0, 2)].map((p) => p.map((v) => Number(v.toFixed(3))));
    for (const slice of ["shifted", "level"]) {
        await api.act(ctx, "load_gcode", { slice, layer: 2 });
        const state = await (await fetch(`${url}state`)).json();
        assert.deepEqual(footprint(state.toolpath.bounds), [[0, 0], [10, 10]], `${slice}: toolpaths cover the STL footprint`);
        assert.deepEqual(footprint(state.toolpath.bedBounds), [[95, 95], [105, 105]], `${slice}: and the bed footprint the model was placed on`);
        assert.deepEqual(state.toolpath.toBed.map((v) => v + 0), placed.toBed.map((v) => v + 0));
        const hit = await api.act(ctx, "inspect_path", { at: [5, 0, 0.6] });
        assert.ok(hit.distanceMm < 1e-3, `${slice}: the pick on the model's front edge lands on the extrusion`);
        assert.deepEqual(hit.fromBed.slice(0, 2), [95, 95]);
    }
    const loaded = await api.act(ctx, "load_gcode", { slice: "shifted", layer: 2 });
    assert.deepEqual(loaded.extruderOffsetMm, [0, 2]);
    const hit = await api.act(ctx, "inspect_path", { at: [5, 0, 0.6] });
    assert.deepEqual(hit.fromGcode.slice(0, 2), [95, 93], "the G-code coordinates stay available as written");
    assert.deepEqual(hit.extruderOffsetMm, [0, 2]);
});

test("a comparison pick uses the named job's pose, rejects changed paths and restores the linked range", async (t) => {
    const dir = tempDir(t), file = path.join(fixtures, "overhang-tee.stl");
    const modelSha = createHash("sha256").update(readFileSync(file)).digest("hex");
    const api = await provider(t);
    const ctx = ctxFor(dir, "measure-job", { files: [file] });
    const { url } = await api.open(ctx);
    const act = (name, input) => api.act(ctx, name, input);
    for (const [name, angle] of [["tilt", 30], ["level", 0]]) {
        const pose = await act("place", { placement: { rotateXDeg: angle, center: [100, 100] } });
        writeLayeredSlice(dir, name, { n: 60, h: 0.2, modelSha, modelToBed: pose.toBed });
        await act("load_gcode", { slice: name });
    }
    const pair = await act("compare", { op: "add", kind: "toolpath", a: "tilt", b: "level", show: true });
    await act("goto_layer", { height: 6, below: 4, syncSection: true });
    const state = async () => (await fetch(url + "state")).json();
    const before = await state();
    const pick = async () => post(url, { kind: "measure_source", comparisonId: pair.id, side: "a", key: pair.a,
        capture: { revision: (await state()).version, camera: { target: [0, 0, 0], direction: [1, 0, 0], distance: 100 } } });
    const pathA = path.join(dir, "files", "print-review", "slices", "tilt", "plate_1.gcode");
    const original = readFileSync(pathA);
    writeFileSync(pathA, "; changed\n");
    assert.equal((await pick()).ok, false);
    assert.deepEqual((await state()).compare, before.compare);
    writeFileSync(pathA, original);
    const response = await pick();
    assert.ok(response.ok, await response.text());
    const model = await state();
    assert.equal(model.toolpath, null);
    assert.equal(model.placement.options.rotateXDeg, 30);
    await act("review_back");
    const after = await state();
    assert.deepEqual(after.compare, before.compare);
    assert.deepEqual(after.rail, before.rail);
    assert.deepEqual(after.section, before.section);
});

test("a placed tee recalls historical slices and replaces stale tilted cuts at the same rail height", async (t) => {
    const dir = tempDir(t);
    const tee = path.join(fixtures, "overhang-tee.stl");
    const modelSha = createHash("sha256").update(readFileSync(tee)).digest("hex");
    const api = await provider(t);
    const ctx = ctxFor(dir, "tee", { files: [tee] });
    const { url } = await api.open(ctx);
    const upright = await api.act(ctx, "place", { placement: { center: [100, 100] } });
    const tilted = await api.act(ctx, "place", { placement: { rotateXDeg: 30, center: [100, 100] } });
    writeLayeredSlice(dir, "tilt", { n: 127, h: 0.2, modelSha, modelToBed: tilted.toBed });
    writeLayeredSlice(dir, "skirt", { n: 90, h: 0.2, modelSha, modelToBed: upright.toBed });
    const cut = await api.act(ctx, "section", { height: 14.57 });
    assert.equal(cut.positionMm, 14.57);
    assert.ok(Math.abs(cut.plane.normal[1] - 0.5) < 1e-8);
    await api.act(ctx, "load_gcode", { slice: "skirt", layer: 89 });
    await api.act(ctx, "load_gcode", { slice: "tilt", layer: 99 });
    const toggle = async (id, visible) => assert.ok((await post(url, { kind: "show_slice", id: `slice:${id}`, visible })).ok);
    await toggle("skirt", true);
    const check = (state) => {
        assert.equal(state.placement.id, upright.id);
        assert.equal(state.toolpath.view.layer, 89);
        assert.equal(state.toolpath.view.syncSection, true);
        assert.equal(state.section.positionMm, 17.9);
        assert.deepEqual(state.section.plane.normal, [0, 0, 1]);
        assert.equal(state.slices.find((s) => s.sliceId === "tilt").placementId, tilted.id);
    };
    check(await api.act(ctx, "status"));

    const file = path.join(dir, "files", "print-review", "canvases", "tee.json");
    const stale = JSON.parse(readFileSync(file));
    stale.section = { ...stale.section, plane: cut.plane, position: 14.57 };
    stale.toolpath.syncSection = false;
    writeFileSync(file, JSON.stringify(stale));
    const next = await provider(t);
    const restored = ctxFor(dir, "tee", {});
    await next.open(restored);
    check(await next.act(restored, "status"));

    await toggle("tilt", true);
    await toggle("tilt", false);
    assert.deepEqual((await api.act(ctx, "status")).placement.toBed, tilted.toBed);
    assert.equal((await api.act(ctx, "section", { height: 14.57 })).positionMm, 14.57);
    await toggle("tilt", true);
    assert.equal((await api.act(ctx, "status")).section.positionMm, 17.9);
    await api.act(ctx, "place", { placement: { faceNormal: [0, 1, 0] } });
    const face = await api.act(ctx, "status");
    assert.equal(face.toolpath.visible, false);
    assert.deepEqual(face.section.plane.normal, [0, -1, 0]);
    assert.equal(face.slices.length, 2);
    await api.act(ctx, "set_visibility", { objects: ["toolpath"], visible: true });
    assert.equal((await api.act(ctx, "status")).placement.id, tilted.id);
});

test("an explicit unlink keeps its bed height across placement and slice changes until it is relinked", async (t) => {
    const dir = tempDir(t);
    const tee = path.join(fixtures, "overhang-tee.stl");
    const modelSha = createHash("sha256").update(readFileSync(tee)).digest("hex");
    const api = await provider(t);
    const ctx = ctxFor(dir, "tee-unlink", { files: [tee] });
    const { url } = await api.open(ctx);
    const upright = await api.act(ctx, "place", { placement: { center: [100, 100] } });
    const tilted = await api.act(ctx, "place", { placement: { rotateXDeg: 30, center: [100, 100] } });
    writeLayeredSlice(dir, "tilt", { n: 127, h: 0.2, modelSha, modelToBed: tilted.toBed });
    writeLayeredSlice(dir, "skirt", { n: 90, h: 0.2, modelSha, modelToBed: upright.toBed });
    await api.act(ctx, "load_gcode", { slice: "tilt", layer: 99 });
    await api.act(ctx, "load_gcode", { slice: "skirt", layer: 89, syncSection: true });
    const show = async (id) => assert.ok((await post(url, { kind: "show_slice", id: `slice:${id}`, visible: true })).ok);
    assert.equal((await api.act(ctx, "status")).section.positionMm, 17.9);

    const unlinked = await api.act(ctx, "section", { layerLink: false, measure: false });
    assert.deepEqual([unlinked.enabled, unlinked.positionMm, unlinked.layerLink.linked, unlinked.layerLink.unlinked], [true, 17.9, false, true]);
    await api.act(ctx, "section", { position: 12 });
    assert.equal((await api.act(ctx, "status")).toolpath.view.layer, 89, "moving the cut leaves the layer alone");

    // The tilted slice brings its placement, but the unlinked cut keeps its bed height and a horizontal plane in it.
    await show("tilt");
    let state = await api.act(ctx, "status");
    assert.equal(state.placement.id, tilted.id);
    assert.deepEqual([state.section.positionMm, state.toolpath.view.layer, state.section.layerLink.linked], [12, 89, false]);
    assert.ok(Math.abs(state.section.plane.normal[1]) > 0.49 && state.section.plane.bedZMm === 12);
    await show("skirt");
    state = await api.act(ctx, "status");
    assert.deepEqual([state.placement.id, state.section.positionMm, state.toolpath.view.layer, state.section.layerLink.linked], [upright.id, 12, 89, false]);
    assert.deepEqual(state.section.plane.normal, [0, 0, 1]);

    // Relinking snaps to the shown layer's mid-plane and follows it again.
    const relinked = await api.act(ctx, "section", { layerLink: true });
    assert.deepEqual([relinked.positionMm, relinked.layerLink.linked, relinked.layerLink.unlinked], [17.9, true, undefined]);
    await show("tilt");
    assert.equal((await api.act(ctx, "goto_layer", { layer: 99 })).section.positionMm, 19.9);
});

test("only the job with the loaded model's source identity links to it in Inspect", async (t) => {
    const ws = poseWorkspace(t);
    const { placementSource, readSource } = await import("../com.github.copilot/extensions/print-review/lib/sources.mjs");
    const upright = path.join(ws.dir, "files", "print-review", "slices", "upright", "job.json");
    const original = JSON.parse(readFileSync(upright));
    original.inputs[0].sourceKey = placementSource((await readSource(ws.cube)).origin);
    writeFileSync(upright, JSON.stringify(original));
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "model-link", { files: [ws.cube] });
    await api.open(ctx);
    const { slices, versions } = await api.act(ctx, "status");
    assert.equal(slices.find((s) => s.sliceId === "upright").modelId, versions[0].id);
    assert.equal(slices.find((s) => s.sliceId === "tipped").modelId, null);
    await api.act(ctx, "load", { files: [ws.cube], version: true });
    const ambiguous = await api.act(ctx, "status");
    assert.equal(ambiguous.slices.find((s) => s.sliceId === "upright").modelId, null);
});

test("a matching hash with another source key does not associate a slice with this placement", async (t) => {
    const ws = poseWorkspace(t);
    const file = path.join(ws.dir, "files", "print-review", "slices", "tipped", "job.json");
    const job = JSON.parse(readFileSync(file));
    job.inputs[0].sourceKey = "a".repeat(64);
    writeFileSync(file, JSON.stringify(job));
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "scope", { files: [ws.cube] });
    await api.open(ctx);
    const before = await api.act(ctx, "status");
    assert.ok(before.slices.some((s) => s.sliceId === "upright"));
    const tipped = before.slices.find((s) => s.sliceId === "tipped");
    assert.equal(tipped.parent, before.versions[0].id);
    assert.equal(tipped.modelId, null);
    assert.equal(tipped.placementId, null);
    const loaded = await api.act(ctx, "load_gcode", { slice: "tipped", syncSection: true });
    assert.equal(loaded.slice.inputs[0].loadedAs, before.versions[0].label);
    assert.equal(loaded.slice.inputs[0].matchedBy, "content");
    assert.equal(loaded.section.applied, false);
    const after = await api.act(ctx, "status");
    assert.deepEqual(after.placement, before.placement);
    assert.equal(after.slices.find((s) => s.sliceId === "tipped").placementId, null);
    assert.match(after.section.layerLink.reason, /different source/);

    const other = path.join(ws.dir, "copy.stl");
    copyFileSync(ws.cube, other);
    await api.act(ctx, "load", { files: [other], version: true });
    for (const slice of ["tipped", "upright"]) {
        const { slice: result, warnings } = await api.act(ctx, "load_gcode", { slice });
        assert.equal(result.inputs[0].loadedAs, null);
        assert.equal(result.inputs[0].ambiguous.length, 2);
        assert.equal(warnings.length, 1);
    }
    job.inputs[0].path = (await api.act(ctx, "status")).versions[1].source.path;
    writeFileSync(file, JSON.stringify(job));
    writeFileSync(other, binaryStl(boxTriangles([0, 0, 0], [4, 5, 6])));
    await api.act(ctx, "load", { files: [other] });
    const changed = await api.act(ctx, "load_gcode", { slice: "tipped" });
    assert.equal(changed.slice.inputs[0].loadedAs, null);
    assert.match(changed.slice.inputs[0].reason, /different bytes/);
});

test("switching disjoint pairs protects both incoming slices, keeps height and rolls back on a failed read", async (t) => {
    const ws = poseWorkspace(t);
    const folders = path.join(ws.dir, "files", "print-review", "slices");
    for (const name of ["c", "d", "e", "f", "bad"]) cpSync(path.join(folders, "tipped"), path.join(folders, name), { recursive: true });
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "switch", { files: [ws.cube] });
    const { url } = await api.open(ctx);
    const add = (a, b) => api.act(ctx, "compare", { op: "add", kind: "toolpath", a, b });
    const first = await add("upright", "tipped");
    const second = await add("c", "d");
    const third = await add("e", "f");
    const broken = await add("upright", "bad");
    writeFileSync(path.join(folders, "bad", "plate_1.gcode"), "changed");
    const show = (id) => post(url, { kind: "compare", op: "show", id, mode: "side" });
    assert.ok((await show(first.id)).ok);
    await api.act(ctx, "goto_layer", { height: 20, syncSection: true });
    const check = async (pair) => {
        const state = await (await fetch(`${url}state`)).json();
        assert.equal(state.compare.id, pair.id);
        assert.deepEqual([state.toolpath.key, state.partner.key], [pair.a, pair.b]);
        assert.equal(state.rail.heightMm, 20);
        assert.equal(state.slices.filter((s) => s.loaded).length, 3);
        assert.equal(state.section.position, 19.9);
    };
    for (const pair of [second, third]) {
        assert.ok((await show(pair.id)).ok);
        await check(pair);
    }
    assert.equal((await show(broken.id)).status, 400);
    await check(third);
    assert.ok((await show(first.id)).ok);
    await api.act(ctx, "compare", { op: "exit" });
    const status = await api.act(ctx, "status");
    assert.deepEqual(status.section.plane.normal, [0, 0, 1]);
    assert.equal(status.section.positionMm, 17.9);
});

test("a pose comparison opens side by side as printed, and one print-height rail runs through the taller print in either order", async (t) => {
    const ws = poseWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "poses", { files: [ws.cube] });
    const { url } = await api.open(ctx);
    await api.act(ctx, "load_gcode", { slice: "upright", layer: 40 });
    const added = await api.act(ctx, "compare", { op: "add", kind: "toolpath", a: "slice:upright", b: "slice:tipped", show: true });
    let status = await api.act(ctx, "status");
    assert.equal(status.compare.mode, "side", "two orientations open side by side, each as printed");
    let open = status.comparisons.find((c) => c.open);
    assert.equal(open.detail.comparability, "pose comparison");
    assert.equal(open.detail.pose, "model orientation differs");
    assert.deepEqual(open.rail, { side: "b", heightMm: 8.2, finished: null }, "the comparison opens at the height that was shown");
    const state = await (await fetch(`${url}state`)).json();
    assert.equal(state.rail.key, "slice:tipped");
    assert.deepEqual(state.toolpath.toBed, [1, 0, 0, 95, 0, 1, 0, 95, 0, 0, 1, 0, 0, 0, 0, 1], "the viewer gets each slice's placement");
    assert.deepEqual(state.partner.bedBounds.max.map((v) => Number(v.toFixed(3))), [110, 110, 25.4]);

    // Print height, not layer number or progress: at 18 mm both print; from 18.2 mm the upright part is finished.
    const at = async (height) => {
        const moved = await api.act(ctx, "goto_layer", { height });
        return { rail: moved.rail, layers: (await api.act(ctx, "status")).comparisons.find((c) => c.open).layers };
    };
    assert.deepEqual(await at(18), { rail: { key: "slice:tipped", side: "b", layer: 89, below: 0, heightMm: 18, finished: null }, layers: { a: 89, b: 89 } });
    let now = await at(20);
    assert.deepEqual(now.rail.finished, { side: "a", topMm: 18, layers: 90 });
    assert.deepEqual(now.layers, { a: 89, b: 99 }, "only the tipped part is still printing at 20 mm");
    assert.equal((await at(18.2)).rail.finished.side, "a");

    // Flip shows either side as printed without moving the rail, even with the finished side on screen.
    await api.act(ctx, "goto_layer", { height: 20 });
    for (const showing of ["a", "b", "a"]) {
        await api.act(ctx, "compare", { op: "show", id: added.id, mode: "flip", showing });
        open = (await api.act(ctx, "status")).comparisons.find((c) => c.open);
        assert.deepEqual([open.rail.heightMm, open.layers], [20, { a: 89, b: 99 }]);
    }
    // A height or a step moves the rail even while the shorter print is shown.
    now = await api.act(ctx, "goto_layer", { step: 5 });
    assert.equal(now.layer, 89, "the shown upright part stays finished at its top");
    assert.equal(now.rail.heightMm, 21);
    // The panel's rail names its slice; moving the other side's own layer moves the rail to that height.
    assert.ok((await post(url, { kind: "toolpath", layer: 109, below: 2, slice: "slice:tipped" })).ok);
    assert.deepEqual((await api.act(ctx, "status")).comparisons.find((c) => c.open).rail.heightMm, 22);
    await api.act(ctx, "goto_layer", { layer: 50 });
    open = (await api.act(ctx, "status")).comparisons.find((c) => c.open);
    assert.deepEqual([open.rail, open.layers], [{ side: "b", heightMm: 10.2, finished: null }, { a: 50, b: 50 }]);

    // Overlay widens the window on the rail; the restored rail keeps a height above the shown side's top.
    await api.act(ctx, "goto_layer", { height: 20 });
    await api.act(ctx, "compare", { op: "show", id: added.id, mode: "overlay" });
    status = await api.act(ctx, "status");
    assert.equal(status.comparisons.find((c) => c.open).rail.heightMm, 20);
    await api.act(ctx, "compare", { op: "show", id: added.id, mode: "flip", showing: "a" });
    const next = await provider(t);
    const restored = ctxFor(ws.dir, "poses", {});
    await next.open(restored);
    status = await next.act(restored, "status");
    assert.equal(status.compare.mode, "flip", "a restored comparison keeps the user's mode");
    assert.equal(status.toolpath.key, "slice:upright");
    open = status.comparisons.find((c) => c.open);
    assert.deepEqual([open.rail.heightMm, open.rail.finished?.side, open.layers], [20, "a", { a: 89, b: 99 }]);

    // The reverse order runs the same rail through the same (taller) print.
    const reverse = await next.act(restored, "compare", { op: "add", kind: "toolpath", a: "slice:tipped", b: "slice:upright", show: true });
    await next.act(restored, "goto_layer", { height: 20 });
    open = (await next.act(restored, "status")).comparisons.find((c) => c.id === reverse.id);
    assert.deepEqual([open.rail.side, open.rail.heightMm, open.rail.finished.side, open.layers], ["a", 20, "b", { a: 99, b: 89 }]);
});

test("staggered comparisons keep the shared height and finish the shorter side by print Z in either order", async (t) => {
    const ws = poseWorkspace(t);
    const modelSha = createHash("sha256").update(readFileSync(ws.cube)).digest("hex");
    writeLayeredSlice(ws.dir, "staggered", { n: 85, h: 0.3, first: 0.1, modelSha, modelToBed: [1, 0, 0, 95, 0, 0, -1, 95, 0, 1, 0, 0, 0, 0, 0, 1] });
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "staggered", { files: [ws.cube] });
    const { url } = await api.open(ctx);
    await api.act(ctx, "load_gcode", { slice: "tipped" });
    await api.act(ctx, "goto_layer", { height: 19.6 });
    for (const [a, b, shorter] of [["upright", "staggered", "a"], ["staggered", "upright", "b"]]) {
        const pair = await api.act(ctx, "compare", { op: "add", kind: "toolpath", a, b, show: true });
        assert.equal(pair.rail.heightMm, 19.6, "opening on a shorter side must not truncate the rail");
        assert.equal((await api.act(ctx, "goto_layer", { height: 17.8 })).rail.finished, null);
        const { rail } = await api.act(ctx, "goto_layer", { step: 1, below: 1 });
        assert.equal(rail.heightMm, 18.1);
        assert.deepEqual(rail.finished, { side: shorter, topMm: 18, layers: 90 });
        for (const mode of ["overlay", "side", "flip"]) {
            const active = await api.act(ctx, "compare", { op: "show", id: pair.id, mode, showing: shorter });
            assert.deepEqual(active.rail.finished, rail.finished);
            const state = await (await fetch(`${url}state`)).json();
            assert.deepEqual(state.rail.finished, rail.finished);
            assert.equal(state.rail.heightMm, 18.1);
        }
        await api.act(ctx, "goto_layer", { height: 19.6 });
    }
});

test("a finer layer schedule limits both sides of the overlay window without losing its top", async (t) => {
    const ws = poseWorkspace(t);
    const modelSha = createHash("sha256").update(readFileSync(ws.cube)).digest("hex");
    writeLayeredSlice(ws.dir, "fine", { n: 360, h: 0.05, modelSha, modelToBed: [1, 0, 0, 95, 0, 1, 0, 95, 0, 0, 1, 0, 0, 0, 0, 1] });
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "fine", { files: [ws.cube] });
    await api.open(ctx);
    await api.act(ctx, "load_gcode", { slice: "tipped", layer: 99, below: 99 });
    await api.act(ctx, "compare", { op: "add", kind: "toolpath", a: "fine", b: "tipped", mode: "overlay", show: true });
    const { rail, view } = await api.act(ctx, "goto_layer", { height: 20, below: 99 });
    assert.equal(rail.heightMm, 20);
    assert.equal(rail.finished.side, "a");
    assert.equal(rail.below, 59, "the last 50 overlapping groups plus the 10 taller layers fit");
    assert.equal(view.below, 196);
});

test("placement removal checks the whole catalogue, never deletes jobs and respects dismissals on restore", async (t) => {
    const ws = poseWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "remove-pose", { files: [ws.cube] });
    const { url } = await api.open(ctx);
    const start = await api.act(ctx, "status");
    const tipped = start.slices.find((s) => s.sliceId === "tipped");
    const id = tipped.placementId;
    assert.equal(tipped.loaded, false);
    assert.equal(start.placements.find((p) => p.id === id).removable, false);
    await assert.rejects(api.act(ctx, "remove", { id }), /Remove its toolpaths first/);
    await api.act(ctx, "load_gcode", { slice: "tipped" });
    await api.act(ctx, "set_visibility", { objects: ["toolpath"], visible: false });
    assert.equal((await post(url, { kind: "remove", id })).status, 400);

    const slices = path.join(ws.dir, "files", "print-review", "slices");
    const original = readFileSync(path.join(slices, "tipped", "plate_1.gcode"));
    await api.act(ctx, "remove", { id: tipped.id });
    assert.equal((await api.act(ctx, "status")).placements.find((p) => p.id === id).removable, true);
    // A newly written folder not yet parsed or shown must also block removal.
    cpSync(path.join(slices, "tipped"), path.join(slices, "another"), { recursive: true });
    await assert.rejects(api.act(ctx, "remove", { id }), /Remove its toolpaths first/);
    await api.act(ctx, "remove", { id: "slice:another" });
    const removed = await api.act(ctx, "remove", { id });
    assert.deepEqual(removed.removed, [id]);
    assert.equal((await api.act(ctx, "status")).placement.id, start.placement.id);
    assert.deepEqual(readFileSync(path.join(slices, "tipped", "plate_1.gcode")), original);

    const next = await provider(t);
    await next.open(ctx);
    const restored = await next.act(ctx, "status");
    assert.ok(!restored.placements.some((p) => p.id === id));
    assert.deepEqual(restored.slices.map((s) => s.id), start.slices.filter((s) => s.id !== tipped.id).map((s) => s.id));
    await next.act(ctx, "load_gcode", { slice: "tipped" });
    const recalled = await next.act(ctx, "status");
    assert.equal(recalled.placement.id, id);
    assert.equal(recalled.placements.find((p) => p.id === id).removable, false);
});

test("Undo restores the selected version and both sides of a comparison when the partner was removed", async (t) => {
    const ws = poseWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "undo-scope", { files: [ws.cube] });
    const { url } = await api.open(ctx);
    await api.act(ctx, "load_gcode", { slice: "tipped", layer: 81 });
    const { added: [version] } = await api.act(ctx, "load", { files: [ws.ladder], version: true });
    const tilt = await api.act(ctx, "place", { version: version.id, placement: { rotateXDeg: 30 } });
    await api.act(ctx, "remove", { id: "slice:tipped" });
    assert.ok((await post(url, { kind: "undo" })).ok);
    const hidden = await api.act(ctx, "status");
    assert.equal(hidden.placement.id, tilt.id);
    assert.equal(hidden.toolpath.visible, false);
    assert.equal(hidden.toolpath.view.layer, 81);
    await api.act(ctx, "remove", { id: version.id });
    assert.ok((await post(url, { kind: "undo" })).ok);
    const restored = await api.act(ctx, "status");
    assert.deepEqual(restored.versions.map((v) => v.shown), [false, true]);
    assert.equal(restored.placement.id, tilt.id);

    const pair = await api.act(ctx, "compare", { op: "add", kind: "toolpath", a: "upright", b: "tipped", show: true });
    await api.act(ctx, "goto_layer", { height: 20, below: 4 });
    await api.act(ctx, "remove", { id: pair.b });
    assert.ok((await post(url, { kind: "undo" })).ok);
    const again = await api.act(ctx, "status");
    assert.equal(again.compare.id, pair.id);
    assert.equal(again.comparisons[0].rail.heightMm, 20);
    assert.equal(again.comparisons[0].rail.finished.side, "a");
    for (const id of [pair.a, pair.b]) assert.ok(again.slices.find((s) => s.id === id)?.loaded);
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

    assert.equal((await api.act(ctx, "list_findings", { subject: c.subject })).annotations.length, 1);

    const removed = await api.act(ctx, "remove", { id: c.id });
    assert.deepEqual(removed.removed, [c.id]);
    assert.equal(removed.movedFindings, 1);
    let findings = await api.act(ctx, "list_findings");
    const { review } = await api.act(ctx, "status");
    assert.equal(findings.annotations[0].comparisonId, null);
    assert.deepEqual(findings.annotations[0].subject, { type: "modelSet", reviewKey: review.key });
    assert.equal(findings.annotations[0].view.compare, null);
    await assert.rejects(api.act(ctx, "list_findings", { subject: c.subject }), { code: "not_found" });
    assert.ok((await post(url, { kind: "undo" })).ok);
    findings = await api.act(ctx, "list_findings", { subject: c.subject });
    assert.equal(findings.annotations[0].comparisonId, c.id);
    assert.deepEqual(findings.annotations[0].subject, finding.subject);
    assert.equal(findings.annotations[0].view.compare.id, c.id);
    await api.act(ctx, "select_review_item", { itemId: finding.itemId });
    assert.equal((await api.act(ctx, "status")).compare.id, c.id);
    await api.act(ctx, "review_back", {});
    assert.equal((await api.act(ctx, "status")).compare, null);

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

// An older review: no stored subjects, so they are derived on read.
function stripSubjects(dir, edit = () => {}) {
    const folder = path.join(dir, "files", "print-review");
    const file = path.join(folder, readdirSync(folder).find((f) => /^[a-f0-9]{16}\.json$/.test(f)));
    const doc = JSON.parse(readFileSync(file, "utf8"));
    for (const item of [...doc.annotations, ...doc.measurements]) delete item.subject;
    edit(doc);
    writeFileSync(file, JSON.stringify(doc));
}

test("an older review finds a comparison note by its pair, not by either side, and prefers the saved pair to a panel-local id", async (t) => {
    const ws = cubeWorkspace(t);
    const first = await provider(t);
    const ctx = ctxFor(ws.dir, "cavity", { files: [ws.cube] });
    await first.open(ctx);
    const act = (name, input) => first.act(ctx, name, input);
    const c = await act("compare", { op: "add", kind: "toolpath", a: "base", b: "walls4" });
    const pairNote = await act("annotate", { text: "Solid infill first disappears at 4 mm.", at: [0, 0, 4], comparisonId: c.id });
    const lone = await act("annotate", { text: "Older note with only an id", at: [0, 0, 5], comparisonId: c.id });
    await act("load_gcode", { toolpathKey: "slice:base" });
    const sideNote = await act("annotate", { text: "Base wall seam", at: [0, 0, 2] });
    assert.deepEqual(pairNote.subject, { ...c.subject, gcode: pairNote.subject.gcode });
    assert.equal(sideNote.subject.type, "toolpath");
    stripSubjects(ws.dir, (doc) => { doc.annotations.find((a) => a.id === lone.id).view.compare = null; });

    const second = await provider(t);
    const restored = ctxFor(ws.dir, "cavity", {});
    await second.open(restored);
    const list = async (filter, at = restored) => (await second.act(at, "list_findings", filter)).annotations.map((a) => a.text).sort();
    const status = await second.act(restored, "status");
    const [pair] = status.comparisons;
    assert.deepEqual(pair.subject.gcode && Object.keys(pair.subject.gcode).sort(), ["a", "b"]);
    assert.deepEqual(await list({ subject: pair.subject }), ["Older note with only an id", "Solid infill first disappears at 4 mm."]);
    const base = status.toolpaths.find((s) => s.id === "slice:base").subject;
    const walls = status.toolpaths.find((s) => s.id === "slice:walls4").subject;
    assert.deepEqual(await list({ subject: base }), ["Base wall seam"]);
    assert.deepEqual(await list({ subject: walls }), []);
    assert.deepEqual(await list({ subject: { type: "toolpathComparison", a: pair.subject.b, b: pair.subject.a } }).catch((e) => e.code), "not_found");

    // Another panel of the same review numbers its own reversed pair c1 too.
    const other = ctxFor(ws.dir, "reversed", { files: [ws.cube] });
    await second.open(other);
    const reversed = await second.act(other, "compare", { op: "add", kind: "toolpath", a: "walls4", b: "base" });
    assert.equal(reversed.id, c.id);
    const session = { scope: "session", subject: { type: "toolpathComparison", a: "slice:base", b: "slice:walls4" } };
    assert.deepEqual(await list(session), ["Solid infill first disappears at 4 mm."]);
    const reviewKey = status.review.key;
    assert.ok(reviewKey);
    assert.deepEqual(await list({ scope: "session", subject: { type: "modelSet", reviewKey } }), ["Older note with only an id"]);
    // Removing the other panel's c1 leaves a note saved with this pair where it was.
    await second.act(other, "remove", { id: reversed.id });
    assert.deepEqual(await list(session), ["Solid infill first disappears at 4 mm."]);
});

test("a subject keeps its G-code: notes on a replaced toolpath are found only by their own subject", async (t) => {
    const ws = cubeWorkspace(t);
    const first = await provider(t);
    const ctx = ctxFor(ws.dir, "stale", { files: [ws.cube] });
    await first.open(ctx);
    await first.act(ctx, "load_gcode", { toolpathKey: "slice:base" });
    const old = await first.act(ctx, "annotate", { text: "Seam on the old file", at: [0, 0, 2] });
    const listed = (await first.act(ctx, "status")).toolpaths.find((s) => s.id === "slice:base").subject;
    assert.deepEqual(old.subject, listed);
    assert.match(old.subject.gcode, /^[a-f0-9]{64}$/);

    // The same job folder now holds different G-code.
    const job = path.join(ws.dir, "files", "print-review", "slices", "base");
    const gcode = `${readFileSync(path.join(job, "plate_1.gcode"), "utf8")}; replaced\n`;
    writeFileSync(path.join(job, "plate_1.gcode"), gcode);
    const header = JSON.parse(readFileSync(path.join(job, "job.json"), "utf8"));
    header.gcode = { ...header.gcode, sha256: createHash("sha256").update(gcode).digest("hex"), bytes: Buffer.byteLength(gcode) };
    writeFileSync(path.join(job, "job.json"), JSON.stringify(header, null, 2));

    const second = await provider(t);
    const restored = ctxFor(ws.dir, "stale", {});
    await second.open(restored);
    const act = (name, input) => second.act(restored, name, input);
    const current = (await act("status")).toolpaths.find((s) => s.id === "slice:base").subject;
    assert.equal(current.gcode, header.gcode.sha256);
    const texts = async (filter) => (await act("list_findings", filter)).annotations.map((a) => a.text);
    assert.deepEqual(await texts({ subject: current }), []);
    assert.deepEqual(await texts({ subject: { type: "toolpath", key: "slice:base" } }), []);
    assert.deepEqual(await texts({ subject: old.subject }), ["Seam on the old file"]);
    assert.deepEqual(await texts({ scope: "session", subject: old.subject }), ["Seam on the old file"]);
    await assert.rejects(act("list_findings", { subject: { ...old.subject, gcode: "f".repeat(64) } }), { code: "slice_mismatch" });
    await assert.rejects(act("list_findings", { subject: { type: "toolpath", key: "slice:absent" } }), { code: "not_found" });
    await assert.rejects(act("list_findings", { subject: { type: "toolpath", key: "slice:base", sha256: "x" } }), { code: "input_invalid" });
    await assert.rejects(act("list_findings", { subject: { type: "placement", id: "p1" } }), { code: "input_invalid" });
});

test("measurements match Subject, Source and Kind directly; linked notes take their measurement's subject", async (t) => {
    const ws = cubeWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "measured", { files: [ws.cube] });
    const { url } = await api.open(ctx);
    const act = (name, input) => api.act(ctx, name, input);
    const { versions } = await act("status");
    const version = versions[0].subject;
    const m = await act("measure", { kind: "distance", from: [-5, -5, 0], to: [5, 5, 10] });
    assert.deepEqual(m.subject, { type: "version", sha256: version.sha256, source: m.subject.source });
    const linked = await act("annotate", { text: "Diagonal is within tolerance", measurementId: m.id });
    assert.deepEqual(linked.subject, m.subject);
    await act("load_gcode", { toolpathKey: "slice:base" });
    const onToolpath = await act("annotate", { text: "Seam", at: [0, 0, 2], severity: "low", kind: "finding" });
    assert.equal(onToolpath.subject.type, "toolpath");

    const read = async (filter) => {
        const r = await act("list_findings", filter);
        return [r.annotations.map((a) => a.text), (r.measurements ?? []).map((x) => [x.no, x.type, x.kind])];
    };
    assert.deepEqual(await read({ subject: version }), [["Diagonal is within tolerance"], [[m.no, "measurement", "distance"]]]);
    assert.deepEqual(await read({ kind: "measurement" }), [[], [[m.no, "measurement", "distance"]]]);
    assert.deepEqual(await read({ subject: version, source: "agent" }), [["Diagonal is within tolerance"], [[m.no, "measurement", "distance"]]]);
    assert.deepEqual(await read({ subject: version, source: "user" }), [[], []]);
    assert.deepEqual(await read({ subject: version, status: "open" }), [["Diagonal is within tolerance"], []]);
    assert.deepEqual(await read({ subject: version, includeMeasurements: false }), [["Diagonal is within tolerance"], []]);
    assert.deepEqual(await read({ subject: onToolpath.subject, kind: "measurement" }), [[], []]);
    // Without subject or kind: "measurement", the measurement list stays as it was.
    assert.deepEqual(await read({ severity: "high" }), [[], [[m.no, "measurement", "distance"]]]);
    const state = await (await fetch(`${url}state`)).json();
    assert.deepEqual(state.measurements[0].subject, m.subject);
    assert.deepEqual(state.annotations.map((a) => a.subject.type).sort(), ["toolpath", "version"]);
});

test("automated findings belong to the version they checked, and Subject, Source and Rule combine", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "part.stl");
    writeFileSync(file, binaryStl(boxTriangles().toSpliced(2, 1)));
    const ctx = ctxFor(dir, "integrity-subject", { files: [file] });
    const api = await provider(t);
    await api.open(ctx);
    const act = (name, input) => api.act(ctx, name, input);
    const [version] = (await act("status")).versions;
    await automaticResult(api, ctx, version.id);
    await act("annotate", { text: "Open edge on the lid", at: [0, 0, 1] });
    const kinds = async (filter) => (await act("list_findings", { ...filter, includeMeasurements: false })).annotations
        .map((a) => [a.createdBy, a.analysis?.rule ?? null]).sort();
    const subject = version.subject;
    assert.deepEqual(await kinds({ subject, source: "mesh_integrity" }), [["analysis", "mesh.border"]]);
    assert.deepEqual(await kinds({ subject, source: "user_or_agent" }), [["agent", null]]);
    assert.deepEqual(await kinds({ subject, source: "agent", rule: "mesh.border" }), []);
    assert.deepEqual(await kinds({ subject, rule: "mesh.border" }), [["analysis", "mesh.border"]]);
    assert.deepEqual(await kinds({ subject: { type: "modelSet", reviewKey: (await act("status")).review.key } }), []);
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

test("geometry Overlay keeps both depths in either order and releases the pair on exit", async (t) => {
    const dir = tempDir(t);
    const api = await provider(t);
    const ctx = ctxFor(dir, "solid-pair", {});
    const { url } = await api.open(ctx);
    const act = (name, input) => api.act(ctx, name, input);
    const state = () => fetch(`${url}state`).then((r) => r.json());
    const baseline = path.join(dir, "insert.stl"), candidate = path.join(dir, "cover.stl");
    const insert = binaryStl(boxTriangles([1, 1, 1], [9, 9, 9]));
    const cover = binaryStl(boxTriangles());
    writeFileSync(baseline, insert);
    writeFileSync(candidate, cover);
    const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
    writeFileSync(path.join(dir, "report.json"), JSON.stringify({ status: "supplied", inputs: {
        baseline: { sha256: hash(insert) }, candidate: { sha256: hash(insert) },
    } }));
    writeFileSync(path.join(dir, "removed.stl"), cover);
    const { material, diff } = await act("diff", { baseline, candidate, diffDir: dir });
    assert.equal(diff.inputHashCheck.candidate, "MISMATCH");
    assert.equal(material.status, "completed");
    assert.deepEqual([material.a, material.b, material.both].map((r) => Math.round(r.volumeMm3)), [0, 488, 512]);
    assert.equal(material.a.triangles, 0);
    assert.equal(material.b.meshUrl, undefined);
    const [c] = (await state()).comparisons;
    const mesh = c.material.b.meshUrl;
    assert.equal((await (await fetch(url + mesh)).arrayBuffer()).byteLength, material.b.triangles * 36);
    const reversed = await act("compare", { op: "add", kind: "geometry", a: c.b, b: c.a, show: true });
    assert.deepEqual(reversed.material.a, material.b);
    assert.deepEqual(reversed.material.b, material.a);
    const current = (await state()).comparisons.find((x) => x.open);
    assert.equal(current.material.a.meshUrl, mesh);
    assert.equal(current.material.both.meshUrl, c.material.both.meshUrl);
    assert.equal(current.diffReport, undefined);
    assert.equal((await act("compare", { op: "show", id: reversed.id, mode: "flip" })).material, undefined);
    await act("compare", { op: "exit" });
    assert.equal((await fetch(url + mesh)).status, 404);
    const missing = await act("diff", { baseline, diffDir: dir });
    assert.equal(missing.material.status, "unavailable");
    assert.match(missing.material.reason, /candidate not loaded/i);
    assert.equal(missing.material.both, undefined);
});

test("an identical diff restores both version roles and rebuilds its shared solid after restart", async (t) => {
    const dir = tempDir(t);
    const baseline = path.join(dir, "base.stl"), candidate = path.join(dir, "copy.stl");
    writeFileSync(baseline, binaryStl(boxTriangles()));
    copyFileSync(baseline, candidate);
    const ctx = ctxFor(dir, "identical", {});
    const api = await provider(t);
    const { url } = await api.open(ctx);
    const { comparisonId, material } = await api.act(ctx, "diff", { baseline, candidate });
    assert.equal(material.a.triangles + material.b.triangles, 0);
    assert.equal(Math.round(material.both.volumeMm3), 1000);
    const first = (await (await fetch(url + "state")).json()).comparisons[0];
    assert.notEqual(first.a, first.b);
    const next = await provider(t);
    const restored = await next.open(ctx);
    const c = await next.act(ctx, "compare", { op: "show", id: comparisonId });
    assert.deepEqual(c.material, material);
    assert.notEqual(c.a, c.b);
    const current = (await (await fetch(restored.url + "state")).json()).comparisons[0];
    assert.notEqual(current.material.both.meshUrl, first.material.both.meshUrl);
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
    await automaticResult(first, ctx, added.added[0].id);
    const g = await first.act(ctx, "compare", { op: "add", kind: "geometry", a: "wall-ladder.stl", b: "cube-10mm.stl" });
    assert.equal(g.volumesMm3.source, "computed from the STL meshes");
    assert.ok(Math.abs(g.volumesMm3.b - 1000) < 0.01, "the 10 mm cube encloses 1000 mm³");
    assert.equal(g.report, null);

    // diff replaces the scene and adds its own geometry comparison, opened as an overlay.
    const diff = await first.act(ctx, "diff", { baseline: ws.ladder, candidate: ws.tube, summary: "Swapped part" });
    assert.equal(diff.material.status, "completed");
    assert.ok(diff.material.both.volumeMm3 > 0);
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

test("section layerLink follows the shown toolpath's layer and status reports it", async (t) => {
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

test("a slice is named by its overrides, else Default, and by its pose; ids without recorded overrides stay as they are", async () => {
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
    // A turned model is named by its pose too, so two poses of the same settings read apart.
    assert.equal(sliceLabel({ sliceId: "20261214-071903Z-0a1b2c", profiles, overrides: { enable_support: 1 },
        placement: { rotateXDeg: 30, rotateYDeg: 0, rotateZDeg: 0 } }), "Supports On; rotated X 30°");
    assert.equal(sliceLabel({ sliceId: "20261214-071904Z-0a1b2d", profiles, overrides: {},
        placement: { faceNormal: [0, 1, 0], rotateZDeg: 90 } }), "Default; face (0, 1, 0) down, turned Z 90°");
    assert.equal(sliceLabel({ sliceId: "20261214-071905Z-0a1b2e", profiles, overrides: {}, placement: { rotateZDeg: 0, center: [90, 90] } }), "Default");
});

test("a local modifier is named by its Region, Print Z for a height range, and a label prefixes the shape without replacing it", async () => {
    const { sliceLabel, modifierLabel } = await import("../com.github.copilot/extensions/print-review/lib/catalogue.mjs");
    const job = (m) => ({ sliceId: "20261214-071906Z-0a1b2f", overrides: {}, modifiers: [m] });
    const band = { kind: "settings", target: { shape: "height", fromMm: 5, toMm: 10 }, requested: { wall_loops: "4" } };
    assert.equal(sliceLabel(job(band)), "Print Z 5–10 mm · Walls 4");
    assert.equal(sliceLabel(job({ ...band, label: "Cavity" })), "Cavity · Print Z 5–10 mm · Walls 4");
    const box = { kind: "settings", label: "Lid", target: { shape: "box", centerMm: [0, 0, 0], sizeMm: [20, 12, 4] }, requested: { sparse_infill_density: "30%" } };
    assert.equal(modifierLabel(box), "Lid · Box 20 × 12 × 4 mm · Infill 30%");
    assert.equal(modifierLabel({ kind: "support_blocker", target: { shape: "sphere", centerMm: [0, 0, 0], radiusMm: 3 } }), "Sphere Ø6 mm · support blocker");
    assert.equal(modifierLabel({ kind: "settings", target: { shape: "mesh", file: { path: "masks/cavity.stl", label: "cavity.stl" } }, mask: { sizeMm: [10, 10, 5] },
        requested: { wall_loops: "2" } }), "STL mask · cavity · 10 × 10 × 5 mm · Walls 2");
    // A recorded job with a partial target still reads as its shape.
    assert.equal(modifierLabel({ kind: "settings", target: { shape: "box" }, requested: { wall_loops: "2" } }), "Box · Walls 2");
});

test("listed slices carry print and filament estimates from the G-code footer without parsing the toolpath", async (t) => {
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
    assert.deepEqual(slice.estimates, {
        printTimeS: { value: 1384, source: "G-code header estimate" },
        filamentLengthMm: { value: 1087.21, source: "G-code header" },
        filamentWeightG: { value: 3.25, source: "G-code header" },
    });
});
