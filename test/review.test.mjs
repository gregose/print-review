// SPDX-License-Identifier: MIT
// Review integration: measure/annotate through the canvas model, autosave to the
// session workspace, restore on reload, and explicit save into a checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discussions, matchesLookup, reviewChecks } from "../com.github.copilot/extensions/print-review/web/review.js";
// Registered here too so a plain `node --test` resolves the app-provided SDK import.
await import("./support/register.mjs");
const { Review } = await import("../com.github.copilot/extensions/print-review/lib/scene.mjs");

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

function tempDir(t) {
    const dir = mkdtempSync(path.join(tmpdir(), "print-review-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

async function open(t, workspacePath) {
    const review = new Review({ title: "Ladder check", workspacePath });
    t.after(() => review.close());
    await review.run(() => review.load({ files: [path.join(fixtures, "wall-ladder.stl")] }));
    // These tests edit saved reviews directly, outside the canvas action queue.
    await Promise.all([...review.checks.values()].map((job) => job.done));
    return review;
}

test("min_wall, annotations and findings persist in the session workspace", async (t) => {
    const workspace = tempDir(t);
    const review = await open(t, workspace);
    const wall = await review.measure({ kind: "min_wall" });
    assert.match(wall.id, /^m-/);
    assert.ok(Math.abs(wall.minThicknessMm - 0.2) < 0.01, `minimum ${wall.minThicknessMm}`);
    assert.ok(Math.abs(wall.at.midMm[0] - 3.1) < 0.01);
    assert.equal(wall.raw, undefined);
    assert.match(wall.summary, /^sampled min wall \(ray\) 0\.2 mm .*walls within 30° only, steeper tapers and knife edges excluded$/);
    assert.equal(wall.scope.provenGlobalMinimum, false);
    const finding = await review.annotate({ text: "0.2 mm rib is below two perimeters", severity: "high", measurementId: wall.id });
    await review.annotate({ text: "seam side", at: [0, 0, 5] });
    const findings = review.listFindings({ kind: "finding" });
    assert.deepEqual(findings.annotations.map((a) => a.id), [finding.id]);
    assert.equal(review.summary().review.measurements, 1);

    const files = readdirSync(path.join(workspace, "files", "print-review"));
    assert.equal(files.length, 1);
    const saved = JSON.parse(readFileSync(path.join(workspace, "files", "print-review", files[0]), "utf8"));
    assert.equal(saved.schema, "print-review/review@1");
    assert.equal(saved.annotations.length, 2);
    for (const result of [wall, findings, saved]) assert.ok(!("notice" in result));

    const again = await open(t, workspace);
    assert.equal(again.doc.measurements.length, 1);
    assert.equal(again.listFindings({ severity: "medium" }).annotations[0].text, "0.2 mm rib is below two perimeters");
    await again.annotate({ remove: wall.id });
    assert.equal(again.doc.measurements.length, 0);
});

test("measure errors surface as canvas errors", async (t) => {
    const review = await open(t, tempDir(t));
    await assert.rejects(review.measure({ kind: "distance", from: [0, 0, 0] }), (e) => typeof e.code === "string" && e.code !== "scene_empty");
    await assert.rejects(new Review({}).measure({ kind: "extents" }), { code: "scene_empty" });
});

test("Review leads with open discussions and finds original numbers, evidence and earlier choices", () => {
    const question = { no: 1, status: "open", decision: { options: [{ name: "Taper" }] } };
    const result = { no: 2, status: "open", analysis: { rule: "slice.wallMissing" } };
    const discussed = { ...result, no: 3, replies: [{ text: "Inspect again", links: [{ label: "Show rim" }] }] };
    const linked = { no: 4, status: "open", measurementId: "m1" };
    const note = { no: 5, status: "open", text: "View note" };
    const history = { no: 6, status: "resolved", replies: [{ choice: { option: { name: "Blend" } } }, { choice: { withdraw: true } }] };
    assert.deepEqual(discussions([note, result, linked, history, question, discussed]), [question, note, linked, discussed]);
    for (const [item, query] of [[history, "#6"], [history, "blend"], [question, "Taper"], [note, "VIEW"],
        [discussed, "rim"], [discussed, "again"], [result, "Feature survival"], [{ no: 7, summary: "Distance" }, "distance"]]) {
        assert.ok(matchesLookup(item, query));
    }
    assert.ok(!matchesLookup({ no: 16, text: "#6" }, "6"));
});

test("Review separates interrupted, scoped and earlier inputs and offers only live retries", () => {
    const subject = { type: "toolpath", key: "job", gcode: "first" };
    const rule = { rule: "slice.unsupportedSpan", status: "completed", count: 0 };
    const run = { subject, inputHash: "current", sliceKey: subject.key, retry: { sliceKey: subject.key }, rules: [rule] };
    const interrupted = { ...run, rules: [{ ...rule, status: "interrupted", reason: "Stopped" }] };
    const scoped = { ...run, rules: [{ ...rule, coverage: { region: { target: { shape: "height", fromMm: 1, toMm: 2 } } } }] };
    const issue = { no: 2, subject, status: "open", severity: "high", analysis: { ...rule, sliceKey: subject.key, inputHash: "old" } };
    const other = { ...issue, no: 3, subject: { ...subject, gcode: "second" }, replies: [{ text: "Inspect" }] };
    const checks = reviewChecks([scoped, interrupted], [issue, other]);
    assert.equal(checks.length, 4);
    assert.equal(checks[0].incomplete.reason, "Stopped");
    assert.deepEqual(checks[0].retry, run.retry);
    assert.deepEqual(checks[1].open, [issue]);
    assert.ok(!checks[1].live);
    assert.equal(checks.find((c) => c.region).retry, undefined);
    assert.deepEqual(checks.find((c) => c.items.includes(other)).open, []);
});

test("an interruption with no findings can retry the exact mesh without leaving its discussion", async (t) => {
    const r = await open(t, tempDir(t));
    const note = await r.handleUi({ kind: "annotate", input: { text: "Check this section" } });
    const layer = r.layers[0];
    const rule = layer.analysis.rules.find((a) => a.rule === "mesh.intersection");
    Object.assign(rule, { status: "interrupted", reason: "Intersection limit reached" });
    const check = () => {
        const { reviewRuns, annotations } = r.publicState();
        return reviewChecks(reviewRuns, annotations).find((c) => c.inputHash === layer.info.source.sha256);
    };
    const before = check();
    assert.equal(before.incomplete.rule, rule.rule);
    assert.deepEqual(before.retry, { version: layer.id });
    await r.handleUi({ kind: "analyze", ...before.retry });
    assert.equal(check().incomplete, undefined);
    assert.equal(r.publicState().navigation.selected, note.id);
});

test("direct Inspect captures the working camera once without replaying the discussion", async (t) => {
    const r = await open(t, tempDir(t));
    const note = await r.annotate({ text: "Check height", show: false });
    await r.navigate(note.itemId);
    const camera = { target: [3, 0, 0], direction: [1, 0, 0], distance: 20, zoom: 3 };
    const panel = { tab: "review", review: { detail: note.id }, scroll: 120, expanded: [] };
    const inspect = { kind: "inspect", itemId: note.itemId, panel, capture: { revision: r.version, camera } };
    const before = r.status().view;
    await assert.rejects(r.handleUi({ ...inspect, capture: { revision: -1, camera } }), { code: "view_changed" });
    await r.handleUi(inspect);
    assert.deepEqual(r.status().view, before);
    await r.place({ placement: { rotateXDeg: 45 } });
    await r.handleUi({ ...inspect, capture: undefined });
    await r.handleUi({ kind: "review_back" });
    assert.deepEqual(r.navigation.panel, panel);
    assert.deepEqual(r.view.camera.target, camera.target);
    assert.deepEqual(r.placementStatus().placement.options, {});
    assert.equal(r.returnStep, undefined);
});

test("a linked note returns from its own measurement and a stale bulk count clears nothing", async (t) => {
    const r = await open(t, tempDir(t));
    const m = await r.measure({ kind: "extents" });
    const note = await r.handleUi({ kind: "annotate", input: { measurementId: m.id, text: "Check height" } });
    const other = await r.measure({ kind: "distance", from: [0, 0, 0], to: [1, 0, 0] });
    await assert.rejects(r.handleUi({ kind: "select_review_item", itemId: other.itemId, questionId: note.itemId }), { code: "view_unavailable" });
    await r.handleUi({ kind: "select_review_item", itemId: m.itemId, questionId: note.itemId });
    assert.equal(r.publicState().navigation.returnTo.no, note.no);
    await r.handleUi({ kind: "review_back" });
    assert.equal(r.publicState().navigation.selected, note.id);
    await assert.rejects(r.handleUi({ kind: "clear_measurements", count: 1 }), { code: "view_changed" });
    assert.equal(r.doc.measurements.length, 2);
    await r.handleUi({ kind: "clear_measurements", count: 2 });
    assert.equal(r.doc.measurements.length, 0);
    assert.equal(r.reviewItem(note.id).no, note.no);
});

test("combined Review filters retain measurement context and edits when analysis repeats", async (t) => {
    const r = await open(t, tempDir(t));
    const m = await r.measure({ kind: "extents" });
    await r.annotate({ text: "Pin", measurementId: m.id, severity: "high" });
    const layer = r.layers[0];
    const evidence = { id: "analysis", text: "Missing roof", severity: "medium", featureKey: "roof",
        location: { at: [3, 4, 5] }, observed: {} };
    const query = { rule: "slice.roofMissing", category: "process risk", inputHash: layer.info.source.sha256 };
    const result = { rules: [{ ...query, findings: [evidence] }] };
    const record = () => r.doc.recordAnalysis(result, layer.label, () => r.status().view);
    record();
    const { itemId, view } = r.reviewItem(evidence.id);
    await r.annotate({ id: evidence.id, status: "resolved" });
    const reply = await r.handleUi({ kind: "annotate", input: { itemId, text: "Check the next layer too." } });
    await r.setRendering(true);
    record();
    await r.saveReview({});
    const filter = { ...query, status: "resolved", kind: "finding", severity: "medium" };
    const { annotations, measurements } = r.listFindings(filter);
    assert.deepEqual(annotations.map((a) => a.itemId), [itemId]);
    assert.equal(annotations[0].analysis.featureKey, "roof");
    assert.deepEqual(annotations[0].view, view);
    assert.equal(annotations[0].createdBy, "analysis");
    assert.equal(annotations[0].replies[0].replyId, reply.replyId);
    assert.deepEqual(JSON.parse(readFileSync(r.doc.sessionFile)).annotations.find((a) => a.itemId === itemId).replies, annotations[0].replies);
    assert.deepEqual(measurements.map((entry) => entry.id), [m.id]);
    for (const field of [{ status: "open" }, { kind: "note" }, { severity: "high" }, { category: "defect" },
        { rule: "slice.wallMissing" }, { inputHash: query.inputHash.slice(0, 7) }]) {
        assert.deepEqual(r.listFindings({ ...filter, ...field }).annotations, []);
    }
});

test("Source filters by who created an item and by check family, through edits, restore and the session", async (t) => {
    const workspace = tempDir(t);
    const r = await open(t, workspace);
    const m = await r.measure({ kind: "extents" });
    const linked = await r.annotate({ text: "Agent pin on the extents", measurementId: m.id, severity: "high" });
    const user = await r.annotate({ text: "User note", at: [0, 0, 1] }, "user");
    const decision = await r.annotate({ text: "Keep this wall?", kind: "finding", severity: "medium",
        decision: { options: [{ role: "Current", name: "Ladder", version: "wall-ladder.stl" }] } });
    const layer = r.layers[0];
    const inputHash = layer.info.source.sha256;
    const row = (id, featureKey) => ({ id, text: id, severity: "medium", featureKey, location: { at: [1, 2, 3] }, observed: {} });
    const rules = [
        ["mesh.border", "defect", [row("f-mesh")]],
        ["slice.wallMissing", "process risk", [row("f-wall")]],
        ["slice.unsupportedSpan", "process risk", [row("f-span-a", "a"), row("f-span-b", "b")]],
        ["slice.unanchored", "process risk", [row("f-free", "a")]],
        ["slice.modifier", "process risk", [row("f-modifier")]],
        ["export.extrusion", "defect", [row("f-reslice")]],
    ].map(([rule, category, findings]) => ({ rule, category, inputHash, findings }));
    r.doc.recordAnalysis({ rules }, layer.label, () => r.status().view);
    // Edits by someone else keep the original source.
    await r.annotate({ id: linked.id, status: "resolved" }, "user");
    await r.annotate({ id: user.id, text: "User note, edited by the agent" });
    await r.annotate({ id: "f-span-b", status: "wontfix" }, "user");
    const ids = (review, filter) => review.listFindings(filter).annotations.map((a) => a.id).sort();
    const expected = {
        user: [user.id], agent: [decision.id, linked.id].sort(), user_or_agent: [decision.id, linked.id, user.id].sort(),
        analysis: ["f-free", "f-mesh", "f-modifier", "f-reslice", "f-span-a", "f-span-b", "f-wall"],
        mesh_integrity: ["f-mesh"], feature_survival: ["f-wall"], unsupported_extrusion: ["f-free", "f-span-a", "f-span-b"],
        modifiers: ["f-modifier"], reslice: ["f-reslice"],
    };
    for (const [source, list] of Object.entries(expected)) assert.deepEqual(ids(r, { source }), list, source);
    assert.equal(ids(r, {}).length, 10);
    // Source combines with the other filters; Category stays on the API.
    assert.deepEqual(ids(r, { source: "unsupported_extrusion", status: "open" }), ["f-free", "f-span-a"]);
    assert.deepEqual(ids(r, { source: "unsupported_extrusion", rule: "slice.unanchored" }), ["f-free"]);
    assert.deepEqual(ids(r, { source: "analysis", category: "defect" }), ["f-mesh", "f-reslice"]);
    assert.deepEqual(ids(r, { source: "user_or_agent", status: "resolved" }), [linked.id]);
    assert.deepEqual(ids(r, { source: "agent", rule: "slice.wallMissing" }), []);
    assert.deepEqual(r.listFindings({ source: "agent", kind: "finding", severity: "high" }).measurements.map((x) => x.id), [m.id]);
    // The menu lists the fixed sources and only the families this review has, keeping a selected one.
    const { sourceChoices } = await import("../com.github.copilot/extensions/print-review/web/review.js");
    const families = Object.keys(expected).slice(4);
    assert.deepEqual(sourceChoices(r.doc.annotations).map(([key]) => key), ["user_or_agent", "user", "agent", "analysis", ...families]);
    const people = r.doc.annotations.filter((a) => !a.analysis);
    assert.deepEqual(sourceChoices(people, "reslice").map(([, label]) => label), ["User or agent", "User", "Agent", "Automated", "Re-slice"]);

    const again = await open(t, workspace);
    for (const [source, list] of Object.entries(expected)) assert.deepEqual(ids(again, { source }), list, `restored ${source}`);
    // A saved review from an earlier panel still says "maintainer"; the session list reads it as the user's.
    const dir = path.join(workspace, "files", "print-review");
    const key = "0123456789abcdef";
    writeFileSync(path.join(dir, `${key}.json`), JSON.stringify({ schema: "print-review/review@1", key, measurements: [],
        annotations: [{ id: "n-older", itemId: "older", kind: "note", text: "Older panel note", severity: "info", status: "open",
            createdBy: "maintainer", createdAt: "2026-01-01T00:00:00.000Z" }] }));
    const session = await again.listFindings({ scope: "session", source: "user", includeMeasurements: false });
    assert.deepEqual(session.annotations.map((a) => a.id).sort(), ["n-older", user.id].sort());
});

test("Subject comes from the check's result, the saved pair, the measurement, the visible toolpath or the version, else the model set", async () => {
    const { subjectOf, subjectChoices, matchesFinding } = await import("../com.github.copilot/extensions/print-review/web/review.js");
    const pair = { id: "c1", kind: "toolpath", a: "slice:a", b: "slice:b" };
    const local = { id: "c1", kind: "toolpath", a: "slice:b", b: "slice:a" };
    const context = { reviewKey: "k", comparison: (id) => (id === "c1" ? local : null), measurement: (id) => (id === "m1" ? { modelHash: "v1" } : null) };
    const shown = (sha256, visible = true) => ({ source: `${sha256}.stl`, sha256, visible });
    const hidden = { key: "slice:a", sha256: "g1", visible: false };
    const auto = (rule, extra = {}) => ({ createdBy: "analysis", analysis: { rule, inputHash: "v1", ...extra } });
    const cases = [
        [{ ...auto("mesh.border"), view: { compare: pair } }, { type: "version", sha256: "v1" }],
        [{ ...auto("slice.wallMissing", { sliceKey: "slice:a" }), view: { compare: pair, toolpath: hidden } }, { type: "toolpath", key: "slice:a", gcode: "g1" }],
        [{ ...auto("export.extrusion"), comparisonId: "c1", view: { compare: pair, toolpath: hidden } }, { type: "toolpathComparison", a: "slice:a", b: "slice:b", gcode: { a: "g1" } }],
        [{ createdBy: "user", comparisonId: "c1", view: { compare: pair } }, { type: "toolpathComparison", a: "slice:a", b: "slice:b" }],
        [{ createdBy: "user", comparisonId: "c1", view: {} }, { type: "toolpathComparison", a: "slice:b", b: "slice:a" }],
        [{ createdBy: "agent", measurementId: "m1", view: { toolpath: { ...hidden, visible: true } } }, { type: "version", sha256: "v1" }],
        [{ createdBy: "user", view: { toolpath: hidden, models: [shown("v2"), shown("v3", false)] } }, { type: "version", sha256: "v2", source: "v2.stl" }],
        [{ createdBy: "user", view: { models: [shown("v2"), shown("v3")] } }, { type: "modelSet", reviewKey: "k" }],
        [{ createdBy: "user", comparisonId: "c9", view: {} }, { type: "modelSet", reviewKey: "k" }],
        [{ createdBy: "user", subject: { type: "toolpath", key: "slice:z" }, view: { compare: pair } }, { type: "toolpath", key: "slice:z" }],
    ];
    for (const [entry, subject] of cases) assert.deepEqual(subjectOf(entry, context), subject, JSON.stringify(entry));

    // One choice per result or pair, grouped by type; an unbound item joins the bound choice and still matches it.
    const items = [
        { subject: { type: "toolpath", key: "slice:a", gcode: "g1" } }, { subject: { type: "toolpath", key: "slice:a" } },
        { subject: { type: "toolpathComparison", a: "slice:a", b: "slice:b" } }, { subject: { type: "version", sha256: "v1" } },
    ];
    const selected = { type: "geometryComparison", a: "v1", b: "v2" };
    assert.deepEqual(subjectChoices(items, selected).map(([type, list]) => [type, list.length]),
        [["version", 1], ["toolpath", 1], ["geometryComparison", 1], ["toolpathComparison", 1]]);
    assert.deepEqual(subjectChoices(items)[1][1], [items[0].subject]);
    const filter = { subject: items[0].subject };
    assert.deepEqual(items.map((a) => matchesFinding(a, filter)), [true, true, false, false]);
    assert.equal(matchesFinding({ subject: { type: "toolpath", key: "slice:a", gcode: "g0" } }, filter), false);
    assert.equal(matchesFinding({ subject: items[2].subject, createdBy: "agent" }, { subject: items[2].subject, status: "open" }, true), false);
});

test("Subject choices never read the same: a shared comparison title takes its change line, then its sides", async () => {
    const { subjectChoices, subjectLabels } = await import("../com.github.copilot/extensions/print-review/web/review.js");
    // A note on each of two comparisons whose sides have the same names, as c1 and c4 in the cavity review.
    const pair = (a, b) => ({ type: "toolpathComparison", a: `slice:${a}`, b: `slice:${b}` });
    const notes = [{ subject: pair("836c3c", "72cf98") }, { subject: pair("8df28a", "45ba50") }, { subject: pair("8df28a", "76bc8b") },
        { subject: { type: "toolpath", key: "slice:836c3c" } }];
    const title = "Original · Walls 2 → Smaller cavity · Walls 2";
    const names = {
        "slice:836c3c": { label: title, detail: `${title} · Toolpath · Version differs`, ref: "836c3c → 72cf98" },
        "slice:8df28a": { label: title, detail: `${title} · Toolpath · Version and Local modifier differ`, ref: "8df28a → 45ba50" },
    };
    const name = (s) => s.type === "toolpath" ? { label: title, ref: "836c3c" }
        : s.b === "slice:76bc8b" ? { ...names["slice:8df28a"], ref: "8df28a → 76bc8b" } : names[s.a];
    const subjects = subjectChoices(notes).flatMap(([, list]) => list);
    const labels = [...subjectLabels(subjects, name).values()];
    assert.deepEqual(labels, [
        title,
        `${title} · Toolpath · Version differs`,
        `${title} · Toolpath · Version and Local modifier differ · 8df28a → 45ba50`,
        `${title} · Toolpath · Version and Local modifier differ · 8df28a → 76bc8b`,
    ]);
    assert.equal(new Set(labels.slice(1)).size, 3);
});

test("measuring a named side returns to the ordered pair before the discussion, including after cancellation", async (t) => {
    const dir = tempDir(t), pin = path.join(dir, "pin.stl");
    const bytes = readFileSync(path.join(fixtures, "pin.stl"));
    writeFileSync(pin, bytes);
    const r = await open(t, dir);
    await r.load({ files: [pin], version: true });
    for (const v of r.versions()) await r.analyze({ version: v.id });
    const [a, b] = r.versions();
    const q = await r.annotate({ text: "Check the pin", show: false });
    await r.navigate(q.itemId);
    const camera = { target: [3, 0, 0], direction: [1, 0, 0], distance: 20, zoom: 3 };
    await r.handleUi({ kind: "inspect", itemId: q.itemId, capture: { revision: r.version, camera } });
    const pair = await r.compare({ op: "add", kind: "geometry", a: a.id, b: b.id, show: true, mode: "side" });
    const panel = { tab: "compare", scroll: 92, expanded: [] };
    const target = (side, key) => r.handleUi({ kind: "measure_source", comparisonId: pair.id, side, key, panel,
        capture: { revision: r.version, camera: { ...camera, zoom: 2 } } });
    await assert.rejects(target(undefined, a.id), { code: "view_changed" });
    await assert.rejects(target("b", a.id), { code: "view_unavailable" });
    assert.equal(r.openComparison().id, pair.id);
    const span = { kind: "distance", from: [0, 0, 0], to: [1, 0, 0] };
    for (const [side, layer] of [["b", b], ["a", a]]) {
        await target(side, layer.id);
        assert.equal(r.currentVersion(), layer);
        assert.equal(r.openComparison(), null);
        if (side === "b") {
            writeFileSync(pin, "changed");
            await assert.rejects(r.handleUi({ kind: "measure", input: span }), { code: "view_unavailable" });
            assert.equal(r.doc.measurements.length, 0);
            writeFileSync(pin, bytes);
        }
        const result = await r.handleUi({ kind: "measure", input: span });
        const m = r.reviewItem(result.id);
        assert.equal(m.subject.type, "version");
        assert.equal(m.subject.sha256, layer.info.source.sha256);
        assert.equal(m.view.compare, null);
        assert.equal((await r.handleUi({ kind: "measure", input: span })).existing, result.id);
        await r.navigate(null);
        assert.equal(r.openComparison().id, pair.id);
        assert.deepEqual(r.navigation.panel, panel);
        assert.equal(r.view.camera.zoom, 2);
    }
    assert.equal(r.doc.measurements.length, 2);
    await r.compare({ op: "show", id: pair.id, mode: "overlay" });
    await target("a", a.id);
    assert.equal(r.status().review.returnSource, "pair");
    await r.navigate(null);
    assert.equal(r.compareView.mode, "overlay");
    await r.navigate(null);
    assert.equal(r.view.camera.zoom, 3);
    assert.equal(r.navigation.thread.itemId, q.itemId);
});

test("a prepared view measures the requested version; navigation and Back survive restart independently of edits and colors", async (t) => {
    const workspacePath = tempDir(t);
    const panel = () => {
        const r = new Review({ workspacePath, instanceId: "inspections" });
        t.after(() => r.close());
        return r;
    };
    const r = panel();
    await r.load({ files: [path.join(fixtures, "wall-ladder.stl")] });
    await r.load({ files: [path.join(fixtures, "pin.stl")], version: true });
    for (const v of r.versions()) await r.analyze({ version: v.id });
    const [a, b] = r.versions();
    const initial = r.status().view;
    const camera = { target: [3, 0, 0], direction: [1, 0, 0], distance: 20, zoom: 3 };
    const view = { visible: [b.id], camera, translucent: true, section: { axis: "x", position: 3 } };
    const m = await r.measure({ kind: "extents", view, show: false });
    assert.deepEqual(m.layers.map((l) => l.inputHash), [b.info.source.sha256]);
    const c = await r.compare({ op: "add", kind: "geometry", a: a.id, b: b.id, show: false });
    const note = await r.annotate({ text: "Inspect the pin", measurementId: m.id, view: { ...view, compare: { id: c.id, mode: "flip", showing: "b" } } });
    assert.deepEqual(r.status().view, initial);
    assert.equal(r.status().review.selected, null);
    await r.navigate(m.itemId);
    assert.equal(b.visible, true);
    assert.equal(a.visible, false);
    assert.equal(r.doc.measurements[0].visible, false);
    assert.equal(r.view.camera.zoom, 3);
    assert.equal(r.view.translucent, true);
    assert.equal(r.section.position, 3);
    await r.navigate(m.itemId);
    assert.equal(r.history.length, 1);
    const manual = { ...camera, target: [2, 1, 1] };
    await r.handleUi({ kind: "select_review_item", itemId: note.itemId, capture: { revision: r.version, camera: manual } });
    assert.equal(r.compareView.showing, "b");
    await r.annotate({ id: note.id, text: "Edited", status: "resolved" });
    await r.handleUi({ kind: "set_model_color", object: b.id, color: "#8eacF6" });
    await r.setRendering(false);
    const next = panel();
    await next.restoreScene(JSON.parse(readFileSync(r.sceneFile, "utf8")));
    assert.equal(next.status().review.selected, note.itemId);
    await next.navigate(null);
    assert.equal(next.status().review.selected, m.itemId);
    assert.deepEqual(next.view.camera.target, manual.target);
    assert.equal(next.view.translucent, true);
    assert.equal(next.compareView, null);
    assert.equal(next.doc.annotations.find((a) => a.id === note.id).status, "resolved");
    assert.equal(next.status().versions[1].modelColor.hex, "#8EACF6");
    await next.navigate(null);
    assert.deepEqual(next.status().view.models, initial.models);
    assert.equal(next.status().review.canGoBack, false);
    assert.equal(next.view.translucent, false);
    const color = await next.setModelColor({ object: b.label, color: "Auto" });
    assert.equal(color.modelColor.name, "Violet");
    await assert.rejects(next.setModelColor({ object: b.label, color: "#abc" }), { code: "input_invalid" });
    assert.equal(next.status().versions[1].modelColor.choice, "Auto");
});

test("a failed color save keeps the previous choice through later edits and allows retry", async (t) => {
    const workspace = tempDir(t);
    const r = await open(t, workspace);
    const [layer] = r.versions();
    const pick = (color) => r.handleUi({ kind: "set_model_color", object: layer.id, color });
    assert.equal((await pick("Violet")).saved, true);
    r.doc.workspacePath = r.doc.sessionFile; // A file instead of a directory makes the write fail.
    await assert.rejects(pick("Gold"), { code: "save_failed" });
    assert.equal(r.status().versions[0].modelColor.choice, "Violet");
    r.doc.workspacePath = workspace;
    await r.annotate({ text: "Wall", at: [0, 0, 1] });
    assert.equal((await open(t, workspace)).versions()[0].modelColor.choice, "Violet");
    assert.equal((await pick("Gold")).saved, true);
    assert.equal((await open(t, workspace)).versions()[0].modelColor.choice, "Gold");
});

test("a scene write failure reports that the review still saved the new color", async (t) => {
    const workspace = tempDir(t);
    const r = await open(t, workspace);
    r.sceneFile = workspace;
    await assert.rejects(r.setModelColor({ object: r.versions()[0].id, color: "Leaf" }),
        { code: "save_failed", message: /saved to the review/ });
    assert.equal(r.versions()[0].modelColor.choice, "Leaf");
    assert.equal((await open(t, workspace)).versions()[0].modelColor.choice, "Leaf");
});

test("item creation uses the accepting renderer's camera; bad references and stale captures are atomic", async (t) => {
    const r = await open(t, tempDir(t));
    const camera = { target: [0, 0, 0], direction: [0, -1, 0], distance: 18 };
    const capture = { revision: r.version, camera };
    const input = { kind: "distance", from: [0, 0, 0], to: [0, 0, 1] };
    const m = await r.handleUi({ kind: "measure", input, capture });
    await assert.rejects(r.handleUi({ kind: "annotate", input: { text: "Stale" }, capture }), { code: "view_changed" });
    const note = await r.handleUi({ kind: "annotate", input: { text: "Here", measurementId: m.id },
        capture: { revision: r.version, camera: { ...camera, distance: 14 } } });
    assert.equal(r.reviewItem(m.id).view.camera.distance, 18);
    assert.equal(r.reviewItem(note.id).view.camera.distance, 14);
    await r.load({ files: [path.join(fixtures, "pin.stl")], version: true });
    const b = r.versions()[1];
    const item = await r.annotate({ text: "Other", view: { visible: [b.id] } });
    await r.remove({ id: b.id });
    const before = r.status();
    await assert.rejects(r.navigate(item.itemId), { code: "view_unavailable" });
    await assert.rejects(r.measure({ ...input, view: { camera: { ...camera, distance: 0 } } }), { code: "input_invalid" });
    assert.deepEqual(r.status().view, before.view);
    assert.deepEqual(r.status().review, before.review);
});

test("save_review writes into the checkout only inside it", async (t) => {
    const checkout = tempDir(t);
    execFileSync("git", ["init", "-q", checkout]);
    const review = await open(t, tempDir(t));
    await review.measure({ kind: "extents" });
    const result = await review.saveReview({ to: "checkout", checkout });
    assert.match(result.path, /^\.print-review\/ladder-check-[0-9a-f]{16}\.json$/);
    assert.equal(JSON.parse(readFileSync(path.join(checkout, result.path), "utf8")).measurements.length, 1);
    await assert.rejects(review.saveReview({ to: "checkout", checkout, path: "../out.json" }), { code: "path_invalid" });
    await assert.rejects(review.saveReview({ to: "checkout", checkout, path: "/tmp/out.json" }), { code: "path_invalid" });
});

test("save_review refuses symlinks that lead out of the checkout", async (t) => {
    const checkout = tempDir(t);
    const outside = tempDir(t);
    execFileSync("git", ["init", "-q", checkout]);
    const review = await open(t, tempDir(t));
    await review.measure({ kind: "extents" });
    symlinkSync(outside, path.join(checkout, ".print-review"));
    await assert.rejects(review.saveReview({ to: "checkout", checkout }), { code: "path_invalid" });
    mkdirSync(path.join(checkout, "reviews"));
    symlinkSync(path.join(outside, "planted.json"), path.join(checkout, "reviews", "r.json"));
    await assert.rejects(review.saveReview({ to: "checkout", checkout, path: "reviews/r.json" }), { code: "path_invalid" });
    assert.deepEqual(readdirSync(outside), [], "nothing was written outside the checkout");
    const inside = await review.saveReview({ to: "checkout", checkout, path: "reviews/ok.json" });
    assert.ok(existsSync(path.join(checkout, inside.path)));
});

test("panel edits and agent actions save in turn without corrupting the review", async (t) => {
    const workspace = tempDir(t);
    const review = await open(t, workspace);
    const { id } = await review.measure({ kind: "extents" });
    const jobs = [];
    for (let i = 0; i < 20; i++) {
        jobs.push(review.handleUi({ kind: "measurement", id, visible: i % 2 === 0 }));
        jobs.push(review.annotate({ text: `note ${i}`, at: [0, 0, i] }));
    }
    const results = await Promise.all(jobs);
    assert.ok(results.filter((r) => "saved" in r).every((r) => r.saved), "every panel save succeeded");
    assert.equal(review.saveError, null);
    const dir = path.join(workspace, "files", "print-review");
    assert.deepEqual(readdirSync(dir).filter((f) => !f.endsWith(".json")), [], "no temp files left behind");
    const saved = JSON.parse(readFileSync(path.join(dir, readdirSync(dir)[0]), "utf8"));
    assert.equal(saved.annotations.length, 20);
    assert.equal(saved.measurements[0].visible, false);
});

test("an unreadable saved review is kept aside and reported, not silently dropped", async (t) => {
    const workspace = tempDir(t);
    const first = await open(t, workspace);
    await first.annotate({ text: "keep me", at: [0, 0, 1] });
    const dir = path.join(workspace, "files", "print-review");
    const file = path.join(dir, readdirSync(dir)[0]);
    writeFileSync(file, "{ truncated");
    const again = await open(t, workspace);
    assert.match(again.listFindings().restoreWarning, /not valid JSON.*kept as .*unreadable/);
    assert.match(again.summary().review.restoreWarning, /not valid JSON/);
    const backup = readdirSync(dir).find((f) => f.includes(".unreadable-"));
    assert.equal(readFileSync(path.join(dir, backup), "utf8"), "{ truncated");
});

test("reviews saved when panel items were by \"maintainer\" or \"you\" read back as by \"user\"", async (t) => {
    const workspace = tempDir(t);
    const first = await open(t, workspace);
    await first.measure({ kind: "extents" }, "maintainer");
    await first.annotate({ text: "older panel note", at: [0, 0, 1] }, "you");
    await first.annotate({ text: "agent note", at: [0, 0, 2] });
    const reopened = await open(t, workspace);
    assert.deepEqual(reopened.doc.measurements.map((m) => m.createdBy), ["user"]);
    assert.deepEqual(reopened.doc.annotations.map((a) => a.createdBy), ["user", "agent"]);
});

test("a review reopened before the session workspace is known merges the saved copy instead of replacing it", async (t) => {
    const workspace = tempDir(t);
    const first = await open(t, workspace);
    const kept = await first.annotate({ text: "earlier finding", severity: "high", at: [0, 0, 1] });
    const { id } = await first.measure({ kind: "extents" });

    const reloaded = await open(t, undefined);
    assert.equal(reloaded.doc.annotations.length, 0);
    const late = await reloaded.annotate({ text: "made before the workspace was known", at: [0, 0, 2] });
    const panel = await reloaded.measure({ kind: "extents" }, "user");
    assert.deepEqual(await reloaded.handleUi({ kind: "measurement", id: panel.id, visible: false }), { saved: false },
        "a panel edit with no workspace must not claim it was saved");

    await reloaded.attachWorkspace(workspace);
    assert.deepEqual(reloaded.doc.annotations.map((a) => a.id), [kept.id, late.id]);
    assert.deepEqual(reloaded.doc.measurements.map((m) => m.id), [id, panel.id]);
    assert.equal(reloaded.doc.measurements[1].visible, false);
    const dir = path.join(workspace, "files", "print-review");
    const saved = JSON.parse(readFileSync(path.join(dir, readdirSync(dir)[0]), "utf8"));
    assert.deepEqual(saved.annotations.map((a) => a.text), ["earlier finding", "made before the workspace was known"]);
    assert.equal(saved.measurements.length, 2);

    await reloaded.attachWorkspace(path.join(workspace, "other"));
    assert.equal(reloaded.doc.workspacePath, workspace, "the workspace is attached once");
});

test("entries made before the workspace is known are written when it has no usable saved copy", async (t) => {
    const empty = tempDir(t);
    const review = await open(t, undefined);
    const pick = await review.handleUi({ kind: "set_model_color", object: review.versions()[0].id, color: "Coral" });
    assert.equal(pick.saved, false);
    await review.annotate({ text: "made before the workspace was known", at: [0, 0, 2] });
    await review.attachWorkspace(empty);
    const dir = path.join(empty, "files", "print-review");
    const saved = JSON.parse(readFileSync(path.join(dir, readdirSync(dir)[0]), "utf8"));
    assert.deepEqual(saved.annotations.map((a) => a.text), ["made before the workspace was known"]);
    assert.equal((await open(t, empty)).versions()[0].modelColor.choice, "Coral");

    const corrupt = tempDir(t);
    const first = await open(t, corrupt);
    await first.annotate({ text: "lost to corruption", at: [0, 0, 1] });
    const corruptDir = path.join(corrupt, "files", "print-review");
    const file = path.join(corruptDir, readdirSync(corruptDir)[0]);
    writeFileSync(file, "{ truncated");
    const late = await open(t, undefined);
    await late.annotate({ text: "after the move", at: [0, 0, 2] });
    await late.attachWorkspace(corrupt);
    assert.match(late.listFindings().restoreWarning, /not valid JSON/);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).annotations.map((a) => a.text), ["after the move"]);
    assert.ok(readdirSync(corruptDir).some((f) => f.includes(".unreadable-")));

    const blocked = tempDir(t);
    const probe = await open(t, blocked);
    await probe.annotate({ text: "probe", at: [0, 0, 1] });
    const blockedDir = path.join(blocked, "files", "print-review");
    const blockedFile = path.join(blockedDir, readdirSync(blockedDir)[0]);
    rmSync(blockedFile);
    mkdirSync(blockedFile);
    const other = await open(t, undefined);
    await other.annotate({ text: "not written over an unreadable path", at: [0, 0, 2] });
    await other.attachWorkspace(blocked);
    assert.match(other.listFindings().restoreWarning, /Could not read/);
    assert.deepEqual(readdirSync(blockedFile), [], "other read errors leave the saved path alone");
});

test("a circle measure on a square edge fails with not_a_circle and records nothing", async (t) => {
    const review = await open(t, tempDir(t));
    const before = review.doc.toJSON();
    const corner = { kind: "circle", at: [0, 0.05, 10] };
    await assert.rejects(review.measure(corner), { code: "not_a_circle", message: "Not a circle" });
    await assert.rejects(review.handleUi({ kind: "measure", input: corner }), { code: "not_a_circle" });
    await assert.rejects(review.handleUi({ kind: "measure", preview: true, input: corner }), { code: "not_a_circle" });
    assert.equal(review.doc.measurements.length, 0);
    assert.equal(review.doc.toJSON().nextNo, before.nextNo);
});

test("a panel preview measures without recording, numbering or bumping the version", async (t) => {
    const review = await open(t, tempDir(t));
    const version = review.version;
    const input = { kind: "thickness", at: [0.5, 2, 5], normal: [-1, 0, 0] };
    const preview = await review.handleUi({ kind: "measure", preview: true, input });
    assert.equal(preview.preview, true);
    assert.equal(preview.kind, "thickness");
    assert.match(preview.headline, /mm thick$/);
    assert.ok(preview.overlay && preview.result);
    assert.equal(preview.id, undefined);
    assert.equal(review.doc.measurements.length, 0);
    assert.equal(review.version, version);
    assert.equal(review.doc.toJSON().nextNo, 1);
});

test("Auto on one edge waits for confirmation and preserves the resolved span and picks on Keep", async (t) => {
    const root = tempDir(t);
    const review = await open(t, root);
    const version = review.version;
    const from = { at: [1, .01, 0], snap: "auto" };
    const to = { at: [1.0042, 0, .2], snap: "auto" };
    const input = { kind: "distance", from, to };
    const preview = await review.handleUi({ kind: "measure", input });
    assert.deepEqual(await review.measure(input), preview);
    assert.equal(preview.preview, true);
    assert.equal(preview.result.sameEdge, true);
    assert.deepEqual([preview.result.from.snap, preview.result.to.snap], ["edge", "edge"]);
    assert.deepEqual(preview.overlay.points, [[1, 0, 0], [1.0042, 0, 0]]);
    assert.equal(preview.headline, "0.0042 mm");
    assert.equal(preview.overlay.text, preview.headline);
    assert.equal(review.version, version);
    assert.equal(review.doc.measurements.length, 0);
    const kept = await review.handleUi({ kind: "measure", input: { ...input, keepSameEdge: true } });
    assert.equal(kept.no, 1);
    assert.equal(kept.headline, preview.headline);
    assert.match(kept.summary, /0\.0042 mm.*Same edge/);
    const exact = await review.measure({ ...input, from: { ...from, snap: "edge" }, to: { ...to, snap: "edge" } });
    assert.equal(exact.no, 2);
    const again = await open(t, root);
    assert.deepEqual(again.doc.measurements[0].input, input);
    assert.deepEqual(again.doc.measurements[0].result, preview.result);
    assert.equal(again.publicState().measurements[0].headline, "0.0042 mm");
    const zero = await again.measure({ ...input, to: from });
    assert.equal(zero.result.distanceMm, 0);
    assert.equal(zero.headline, "0.00 mm");
});

test("a panel measure identical to a visible one selects it instead of adding a copy; the agent still adds", async (t) => {
    const review = await open(t, tempDir(t));
    const input = { kind: "distance", from: [0, 0, 0], to: [1, 2, 3] };
    const first = await review.handleUi({ kind: "measure", input });
    const again = await review.handleUi({ kind: "measure", input: { ...input, to: [1, 2, 3 + 1e-9] } });
    assert.equal(again.existing, first.id);
    assert.equal(again.id, first.id);
    assert.equal(again.no, first.no);
    assert.equal(review.doc.measurements.length, 1);
    assert.equal((await review.handleUi({ kind: "measure", preview: true, input })).existing, first.id);
    await review.measure(input);
    assert.equal(review.doc.measurements.length, 2, "the agent path is unchanged");
    await review.handleUi({ kind: "measurement", id: first.id, visible: false });
    await review.handleUi({ kind: "measurement", id: review.doc.measurements[1].id, visible: false });
    const hidden = await review.handleUi({ kind: "measure", input });
    assert.equal(hidden.existing, undefined, "hidden measurements are not reused");
    assert.equal(review.doc.measurements.length, 3);
});

test("measurements and annotations share permanent numbers that survive deletion and reloads", async (t) => {
    const workspace = tempDir(t);
    const review = await open(t, workspace);
    const a = await review.measure({ kind: "extents" });
    const b = await review.annotate({ text: "note", at: [0, 0, 1] });
    const c = await review.measure({ kind: "distance", from: [0, 0, 0], to: [1, 0, 0] });
    assert.deepEqual([a.no, b.no, c.no], [1, 2, 3]);
    await review.annotate({ remove: c.id });
    const d = await review.annotate({ text: "after delete", at: [0, 0, 2] });
    assert.equal(d.no, 4, "a deleted number is not reused");
    const listed = review.listFindings();
    assert.deepEqual(listed.measurements.map((m) => m.no), [1]);
    assert.deepEqual(listed.annotations.map((x) => x.no), [2, 4]);
    assert.equal(review.publicState().measurements[0].no, 1);

    const reopened = await open(t, workspace);
    assert.equal((await reopened.measure({ kind: "extents" })).no, 5, "the counter persists through save and load");
});

test("two panels on one review agree on numbers after each saves", async (t) => {
    const workspace = tempDir(t);
    const one = await open(t, workspace);
    const two = await open(t, workspace);
    const a = await one.measure({ kind: "extents" });
    const b = await two.measure({ kind: "distance", from: [0, 0, 0], to: [1, 0, 0] });
    assert.equal(a.no, 1);
    assert.equal(b.no, 2, "the panel saving second moves its unsaved entry");
    await one.annotate({ text: "save again", at: [0, 0, 1] });
    await two.annotate({ text: "and again", at: [0, 0, 2] });
    const numbers = (review) => Object.fromEntries([...review.doc.measurements, ...review.doc.annotations].map((e) => [e.id, e.no]));
    const shared = [a.id, b.id];
    for (const id of shared) assert.equal(numbers(one)[id], numbers(two)[id], `both panels give ${id} one number`);
    assert.equal(numbers(two)[a.id], 1);
    assert.equal(numbers(two)[b.id], 2);
    assert.doesNotMatch(two.doc.mergeNote ?? "", /changed in both/, "a number alone is not a conflict");
});

test("overlapping replies keep both authors and the linked note through a stale panel's unrelated save", async (t) => {
    const workspace = tempDir(t);
    const one = await open(t, workspace);
    const m = await one.measure({ kind: "extents" });
    const { itemId, id, no } = await one.handleUi({ kind: "annotate", input: { text: "Keep the seat.", measurementId: m.id } });
    const [two, stale] = await Promise.all([open(t, workspace), open(t, workspace)]);
    const before = structuredClone(one.reviewItem(id));
    const scene = one.publicState();
    const [agent, user] = await Promise.all([
        one.run((r) => r.annotate({ itemId, text: "Keep the rim too?" })),
        two.handleUi({ kind: "annotate", input: { itemId, text: "Keep the holes." } }),
    ]);
    assert.notEqual(agent.replyId, user.replyId);
    assert.deepEqual(one.publicState().navigation, scene.navigation);
    assert.deepEqual(one.publicState().view, scene.view);
    assert.equal(one.version, scene.version);
    const disk = () => JSON.parse(readFileSync(one.doc.sessionFile, "utf8"));
    const { replies, ...parent } = disk().annotations[0];
    assert.deepEqual(parent, JSON.parse(JSON.stringify(before)));
    assert.deepEqual(replies.map((r) => [r.replyId, r.createdBy, r.text]).sort(), [
        [agent.replyId, "agent", "Keep the rim too?"], [user.replyId, "user", "Keep the holes."],
    ].sort());
    assert.ok(replies.every((r) => Number.isFinite(Date.parse(r.createdAt))));
    await two.annotate({ id, status: "resolved" });
    await stale.handleUi({ kind: "annotation", id, visible: false });
    assert.equal((await stale.annotate({ text: "Another note" })).no, no + 1);
    const { annotations, measurements } = (await open(t, workspace)).listFindings({ itemId });
    assert.deepEqual(measurements, []);
    assert.equal(annotations.length, 1);
    assert.equal(annotations[0].visible, false);
    assert.equal(annotations[0].status, "resolved");
    assert.deepEqual(annotations[0].replies, replies);
    assert.equal(annotations[0].measurementId, m.id);
});

test("choice changes keep the previous answer on failure and serialize competing edits", async (t) => {
    const workspace = tempDir(t);
    const r = await open(t, workspace);
    const files = [path.join(fixtures, "tube.stl")];
    await r.load({ version: true, files });
    const options = [{ name: "Flat", role: "Current", version: "wall-ladder.stl" }, { name: "Round", role: "New", version: "tube.stl" }];
    const { itemId, id } = await r.annotate({ text: "Which profile?", decision: { options } });
    const other = await open(t, workspace);
    await other.load({ version: true, files });
    const read = () => r.listFindings({ itemId }).annotations[0];
    const { revision, options: [a, b] } = read().decision;
    const post = (panel, replyId, previous, optionId) => panel.handleUi({ kind: "post_choice", itemId,
        replyId, choice: { revision, previous, optionId } });
    await post(r, "first", null, a.optionId);
    const before = read();
    const checkout = tempDir(t);
    execFileSync("git", ["init", "-q", checkout]);
    const exported = await r.saveReview({ to: "checkout", checkout });
    const copy = JSON.parse(readFileSync(path.join(checkout, exported.path)));
    assert.deepEqual(copy.annotations.find((q) => q.itemId === itemId).replies, before.replies);
    assert.deepEqual(read(), before);
    r.doc.workspacePath = r.doc.sessionFile;
    await assert.rejects(post(r, "next", "first", b.optionId), { code: "save_failed" });
    r.doc.workspacePath = workspace;
    assert.deepEqual(read(), before);
    await assert.rejects(other.annotate({ id, text: "Changed?" }), { code: "discussion_changed" });
    const attempts = await Promise.allSettled([post(r, "next", "first", b.optionId), post(other, "later", "first", b.optionId)]);
    const receipts = attempts.filter((a) => a.status === "fulfilled");
    assert.equal(receipts.length, 1);
    assert.equal(attempts.find((a) => a.status === "rejected").reason.code, "discussion_changed");
    await other.annotate({ id, status: "resolved" });
    const restored = (await open(t, workspace)).listFindings({ itemId }).annotations[0];
    assert.equal(restored.decision.answer.optionId, b.optionId);
    assert.deepEqual(restored.replies.map((r) => r.replyId), ["first", receipts[0].value.replyId]);
    assert.equal(restored.text, "Which profile?");
});

test("draft snapshots belong to their renderer and discussion, not the latest attachments", async (t) => {
    const panel = await open(t, tempDir(t));
    const { itemId } = await panel.annotate({ text: "Check the base." });
    const other = await panel.annotate({ text: "Check the top." });
    const attach = async (itemId, label) => {
        const { draft } = await panel.handleUi({ view: "editor", kind: "prepare_reply_link", itemId, link: { label, view: {} } });
        return { draft };
    };
    const first = await attach(itemId, "Before the cut");
    await panel.setView({ section: { axis: "z", position: 1 } });
    for (let i = 0; i < 201; i++) await attach(other.itemId, "Discard");
    const links = [first];
    for (let i = 0; i < 8; i++) links.push(await attach(itemId, `Cut ${i}`));
    const send = (view, input) => panel.handleUi({ kind: "annotate", view, input });
    const input = { itemId, replyId: "retry", text: "See these views.", links };
    await assert.rejects(send("another", input), { code: "view_unavailable" });
    await assert.rejects(send("editor", { ...input, itemId: other.itemId }), { code: "view_unavailable" });
    const altered = structuredClone(input);
    altered.links[0].draft.link.label = "Different";
    await assert.rejects(send("editor", altered), { code: "view_unavailable" });
    await send("editor", input);
    await panel.setView({ section: { enabled: false } });
    assert.equal((await send("editor", input)).replyId, input.replyId);
    const { replies } = panel.listFindings({ itemId }).annotations[0];
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0].links.map((l) => l.view.section.enabled), [false, ...Array(8).fill(true)]);
    assert.ok(!readFileSync(panel.doc.sessionFile, "utf8").includes(first.draft.signature));
});

test("a stale panel cannot reopen or restore a deleted measurement through a reply", async (t) => {
    const workspace = tempDir(t);
    const panel = await open(t, workspace);
    const m = await panel.measure({ kind: "distance", from: [0, 0, 0], to: [0, 0, 3] });
    const { itemId } = await panel.annotate({ text: "Is there room?" });
    const { replyId } = await panel.annotate({ itemId, text: "Check the span.", links: [{ label: "Span", itemId: m.itemId }] });
    const stale = await open(t, workspace);
    await panel.annotate({ remove: m.id });
    await assert.rejects(stale.navigate(itemId, { replyId, linkIndex: 0 }), /Item unavailable/);
    await stale.annotate({ text: "Independent note" });
    const restored = await open(t, workspace);
    assert.equal(restored.doc.measurements.length, 0);
    const [link] = restored.listFindings({ itemId }).annotations[0].replies[0].links;
    assert.equal(link.issue, "Item unavailable");
    assert.equal(link.no, m.no);
});

test("deleting a discussion checks the offered reply under the shared writer lock", async (t) => {
    const workspace = tempDir(t);
    const panel = await open(t, workspace);
    const measurement = await panel.measure({ kind: "extents" });
    const { id, itemId } = await panel.annotate({ text: "Check the edge.", measurementId: measurement.id });
    const remove = (lastReplyId) => panel.handleUi({ kind: "annotate", input: { remove: id }, lastReplyId });
    const first = await panel.annotate({ itemId, text: "Keep the corner." });
    await assert.rejects(remove(), { code: "discussion_changed" });
    const other = await open(t, workspace);
    const [second] = await Promise.all([
        other.annotate({ itemId, text: "And the rim." }),
        assert.rejects(remove(first.replyId), { code: "discussion_changed" }),
    ]);
    assert.deepEqual(panel.reviewItem(id).replies.map((r) => r.replyId), [first.replyId, second.replyId]);
    assert.equal(panel.saveError, null);
    const untouched = await panel.annotate({ text: "Temporary" });
    await panel.handleUi({ kind: "annotate", input: { remove: untouched.id } });
    const restored = await open(t, workspace);
    assert.deepEqual(restored.doc.annotations, [panel.reviewItem(id)]);
    await remove(second.replyId);
    await other.annotate({ text: "Independent change" });
    const saved = await open(t, workspace);
    assert.equal(saved.listFindings({ itemId }).annotations.length, 0);
    assert.equal(saved.doc.measurements[0].id, measurement.id);
});

test("failed posts stay unpublished; retries after failure or lost acknowledgement append once", async (t) => {
    const workspace = tempDir(t);
    const r = await open(t, workspace);
    const note = { kind: "annotate", noteId: crypto.randomUUID(), input: { text: "Check this view." } };
    r.doc.workspacePath = path.join(fixtures, "pin.stl");
    await assert.rejects(r.handleUi(note), { code: "save_failed" });
    assert.equal(r.publicState().annotations.length, 0);
    r.doc.workspacePath = workspace;
    const receipt = await r.handleUi(note);
    assert.deepEqual(await r.handleUi(note), receipt);
    const { itemId, id } = receipt;
    const input = { itemId, text: "Leave it square.", replyId: "square-1" };
    const revision = r.version;
    r.doc.workspacePath = r.doc.sessionFile;
    await assert.rejects(r.handleUi({ kind: "annotate", input }), { code: "save_failed" });
    assert.equal(r.version, revision);
    assert.equal(r.reviewItem(id).replies, undefined);
    r.doc.workspacePath = workspace;
    await r.saveReview({});
    assert.equal(JSON.parse(readFileSync(r.doc.sessionFile)).annotations[0].replies, undefined);
    const second = await open(t, workspace);
    const post = (panel) => panel.handleUi({ kind: "annotate", input });
    const [a, b] = await Promise.all([post(r), post(second)]);
    assert.equal(a.replyId, input.replyId);
    assert.deepEqual(a, b);
    const restored = await open(t, workspace);
    assert.deepEqual(await post(restored), a);
    assert.equal(restored.reviewItem(id).replies.length, 1);
    assert.equal(restored.reviewItem(id).position, null);
    assert.equal(restored.reviewItem(id).no, 1);
    for (const extra of [{ status: "resolved" }, { id }, { remove: id }, { view: {} }, { createdBy: "agent" }, { text: " " }, { text: "Edited" }]) {
        await assert.rejects(r.handleUi({ kind: "annotate", input: { ...input, ...extra } }), { code: "input_invalid" });
    }
    await assert.rejects(r.annotate(input), { code: "input_invalid" });
    await r.annotate({ remove: id });
    await assert.rejects(post(second), { code: "not_found" });
    await second.annotate({ text: "Next" });
    assert.deepEqual((await open(t, workspace)).listFindings({ itemId }).annotations, []);
});

test("a review saved before numbering gets numbers in list order, measurements first", async (t) => {
    const workspace = tempDir(t);
    const first = await open(t, workspace);
    await first.annotate({ text: "older note", at: [0, 0, 1] });
    await first.measure({ kind: "extents" });
    await first.annotate({ text: "second note", at: [0, 0, 2] });
    const dir = path.join(workspace, "files", "print-review");
    const file = path.join(dir, readdirSync(dir)[0]);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    delete saved.nextNo;
    for (const e of [...saved.measurements, ...saved.annotations]) { delete e.no; delete e.visible; }
    writeFileSync(file, JSON.stringify(saved));
    const legacy = await open(t, workspace);
    assert.deepEqual(legacy.doc.measurements.map((m) => m.no), [1]);
    assert.deepEqual(legacy.doc.annotations.map((x) => [x.no, x.visible]), [[2, true], [3, true]]);
    assert.equal((await legacy.annotate({ text: "new", at: [0, 0, 3] })).no, 4);
});

test("annotations hide one at a time or all findings at once", async (t) => {
    const review = await open(t, tempDir(t));
    const m = await review.measure({ kind: "extents" });
    const hidden = await review.annotate({ text: "hidden from the start", at: [0, 0, 1], show: false });
    const note = await review.handleUi({ kind: "annotate", input: { text: "panel note", at: [0, 0, 2] } });
    assert.equal(note.no, 3);
    assert.deepEqual(review.doc.annotations.map((a) => a.visible), [false, true]);
    await review.handleUi({ kind: "annotation", id: note.id, visible: false });
    assert.equal(review.publicState().annotations[1].visible, false);
    await review.handleUi({ kind: "show_findings", visible: true });
    assert.deepEqual([...review.doc.measurements, ...review.doc.annotations].map((e) => e.visible), [true, true, true]);
    await review.handleUi({ kind: "show_findings", visible: false });
    assert.deepEqual([...review.doc.measurements, ...review.doc.annotations].map((e) => e.visible), [false, false, false]);
    await assert.rejects(review.handleUi({ kind: "annotation", id: "a-missing", visible: true }));
    assert.equal(m.no, 1);
    assert.equal(hidden.no, 2);
});
