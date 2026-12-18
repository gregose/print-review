// SPDX-License-Identifier: MIT
// Canvas lifecycle through the real extension entry point: a panel the app restores after a provider
// restart, session resume or input-free focus gets its latest scene and findings back.
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { joined } from "./support/sdk-stub.mjs";
import { tempDir } from "./support/fixtures.mjs";

await import("./support/register.mjs");

const entry = new URL("../com.github.copilot/extensions/print-review/extension.mjs", import.meta.url);
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
let generation = 0;

// Each import is a fresh provider process as far as the extension can tell: new module state, no
// live panels.
async function provider(t) {
    await import(`${entry.href}?provider=${++generation}`);
    const canvas = joined.at(-1).canvases.definitions[0];
    const opened = new Set();
    const actions = Object.fromEntries(canvas.actions.map((a) => [a.name, a.handler]));
    const api = {
        open: async (ctx) => {
            opened.add(ctx.instanceId);
            return canvas.open(ctx);
        },
        act: (ctx, name, input = {}) => actions[name]({ ...ctx, input }),
        close: (ctx) => canvas.onClose(ctx),
    };
    t.after(async () => {
        for (const instanceId of opened) await canvas.onClose({ instanceId }).catch(() => undefined);
    });
    return api;
}

function workspace(t) {
    const dir = tempDir(t);
    const models = path.join(dir, "models");
    for (const name of ["wall-ladder.stl", "tube.stl"]) {
        rmSync(path.join(models, name), { force: true });
        copyFileSync(path.join(fixtures, name), path.join(dir, name));
    }
    return { dir, ladder: path.join(dir, "wall-ladder.stl"), tube: path.join(dir, "tube.stl") };
}

const ctxFor = (dir, instanceId, input) => ({ instanceId, input, session: { workspacePath: dir }, workingDirectory: dir });

test("reply links keep one discussion, its original evidence and a single return across inspections and reopen", async (t) => {
    const ws = workspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "revisions", { files: [ws.ladder] });
    const { url } = await api.open(ctx);
    const act = (name, input) => api.act(ctx, name, input);
    const ui = async (message) => {
        const res = await fetch(`${url}ui`, { method: "POST", body: JSON.stringify(message) });
        assert.equal(res.status, 200);
        return res.json();
    };
    const m = await act("measure", { kind: "distance", from: [0, 0, 0], to: [0, 0, 3] });
    const { itemId } = await ui({ kind: "annotate", input: { text: "Keep this step?", at: [1, 1, 2] } });
    const read = async () => (await act("list_findings", { itemId })).annotations[0];
    const parent = await read();
    const { versions: [a, b] } = await act("load", { files: [ws.tube], version: true });
    const pair = await act("compare", { op: "add", kind: "geometry", a: a.id, b: b.id, show: false });
    const f = await act("annotate", { text: "Edge", severity: "low", comparisonId: pair.id });
    const camera = { direction: [1, 0, 0], target: [1, 1, 2], distance: 40 };
    const { version } = await (await fetch(`${url}state`)).json();
    const { draft } = await ui({ kind: "prepare_reply_link", view: "editor", itemId, link: { label: "Here", view: {} }, capture: { revision: version, camera } });
    await act("set_view", { section: { axis: "x", position: 1 } });
    const before = await act("status");
    const input = { itemId, text: "Compare the rims.", replyId: "pair", links: [
        { label: "Rims", view: { compare: { id: pair.id, mode: "side" }, camera } },
        { label: "Revision", version: b.id }, { label: "Span", itemId: m.itemId }, { label: "Edge", itemId: f.itemId },
    ] };
    const user = { kind: "annotate", view: "editor", input: { itemId, text: "From here.", replyId: "point", links: [{ draft }] } };
    await Promise.all([act("annotate", input), ui(user)]);
    assert.equal((await ui(user)).replyId, "point");
    assert.deepEqual((await act("status")).view, before.view);
    assert.deepEqual((await act("status")).review, before.review);
    const { replies, ...opening } = await read();
    assert.deepEqual(opening, parent);
    assert.deepEqual(replies.map((r) => r.createdBy).sort(), ["agent", "user"]);
    assert.equal(replies.find((r) => r.replyId === "point").links[0].view.camera.distance, 40);
    assert.equal(replies.find((r) => r.replyId === "point").links[0].view.section.enabled, false);
    const links = replies.find((r) => r.replyId === "pair").links;
    assert.deepEqual(links[0].subject, pair.subject);
    assert.equal(links[1].subject.sha256, b.sha256);
    assert.deepEqual(links.slice(2).map((l) => l.no), [m.no, f.no]);
    await api.close(ctx);
    const directory = ctxFor(ws.dir, "directory", { files: [ws.ladder] });
    await api.open(directory);
    const session = await api.act(directory, "list_findings", { scope: "session", itemId });
    assert.equal(session.annotations[0].canvas.instanceId, ctx.instanceId);
    assert.deepEqual(session.annotations[0].replies, replies);
    const reopened = await api.open(ctxFor(ws.dir, "revisions", {}));
    assert.deepEqual((await read()).replies, replies);
    const follow = (linkIndex) => act("select_review_item", { itemId, replyId: "pair", linkIndex });
    await follow(0);
    assert.equal((await act("status")).compare.mode, "side");
    await act("select_review_item", { itemId: m.itemId });
    await act("set_view", { translucent: true });
    assert.equal((await act("review_back")).no, parent.no);
    assert.deepEqual((await act("status")).view, before.view);
    assert.equal((await act("status")).review.selected, itemId);
    for (const i of [1, 2, 3]) {
        await follow(i);
        const s = await act("status");
        if (i === 1) assert.deepEqual(s.view.models.filter((v) => v.visible).map((v) => v.sha256), [b.sha256]);
        else assert.equal(s.review.selected, links[i].itemId);
        await act("review_back");
    }
    await act("annotate", { remove: m.id });
    await act("annotate", { id: f.id, text: "Different edge" });
    assert.deepEqual((await read()).replies.find((r) => r.replyId === "pair").links.slice(2).map((l) => l.issue),
        ["Item unavailable", "Item changed"]);
    for (const i of [2, 3]) await assert.rejects(follow(i), { code: "view_unavailable" });
    const original = readFileSync(ws.tube);
    copyFileSync(ws.ladder, ws.tube);
    await assert.rejects(follow(1), /Version changed/);
    assert.equal((await read()).replies.find((r) => r.replyId === "pair").links[1].issue, "Version changed");
    rmSync(ws.tube);
    await assert.rejects(follow(0), /Version unavailable/);
    const failed = (await (await fetch(`${reopened.url}state`)).json()).annotations.find((a) => a.itemId === itemId);
    assert.equal(failed.replies.find((r) => r.replyId === "pair").links[0].retryable, true);
    assert.deepEqual((await act("status")).view, before.view);
    assert.equal((await act("status")).review.canGoBack, false);
    assert.equal((await act("annotate", input)).replyId, "pair");
    writeFileSync(ws.tube, original);
    await follow(0);
    assert.equal((await act("status")).compare.mode, "side");
    assert.equal((await read()).replies.find((r) => r.replyId === "pair").links[0].issue, undefined);
    await act("review_back");
    await assert.rejects(act("annotate", { ...input, links: input.links.slice(1) }), { code: "input_invalid" });
    await assert.rejects(act("annotate", { ...input, replyId: "invalid", links: [{ label: "Both", version: a.id, view: {} }] }), { code: "input_invalid" });
    assert.equal((await read()).replies.length, 2);
});

test("session decisions locate closed panels by permanent item ID and bind their roles to exact versions", async (t) => {
    const ws = workspace(t);
    const first = await provider(t);
    const front = ctxFor(ws.dir, "front", { title: "Front", files: [ws.ladder] });
    const rear = ctxFor(ws.dir, "rear", { title: "Rear", files: [ws.tube] });
    await first.open(rear);
    await first.open(front);
    const ask = (version) => ({ options: [{ role: "Current", name: "Floor", version }] });
    await first.act(front, "annotate", { text: "Other open finding", severity: "high" });
    const floor = await first.act(front, "annotate", { text: "Keep this wall?", decision: ask("wall-ladder.stl") });
    const old = await first.act(rear, "annotate", { text: "Discarded trial", decision: ask("tube.stl") });
    await first.act(rear, "annotate", { id: old.id, decision: null });
    const tip = await first.act(rear, "annotate", { text: "Other side", at: [0, 0, 1] });
    const before = await first.act(rear, "status");
    const { versions: [a, b] } = await first.act(rear, "load", { files: [ws.ladder], version: true });
    const pair = await first.act(rear, "compare", { op: "add", kind: "geometry", a: a.id, b: b.id, show: false });
    const view = { compare: { id: pair.id, mode: "flip", showing: "b" }, section: { axis: "x", position: 0 } };
    const options = [{ role: "Current", name: "Round", version: a.id }, { role: "Alternative", name: "Flat", version: b.id }];
    const input = { text: "Which shape?", view, show: false };
    await assert.rejects(first.act(rear, "annotate", { ...input, decision: { options, evidence: [floor.itemId] } }), { code: "input_invalid" });
    await assert.rejects(first.act(rear, "annotate", { ...input, decision: ask("missing") }), { code: "input_invalid" });
    const shape = await first.act(rear, "annotate", { ...input, decision: { options, evidence: [tip.itemId] } });
    assert.equal(shape.no, tip.no + 1);
    assert.deepEqual(shape.decision.options.map((o) => o.version.sha256), [a.sha256, b.sha256]);
    assert.deepEqual((await first.act(rear, "status")).view.camera, before.view.camera);
    assert.equal((await first.act(rear, "status")).review.selected, null);
    assert.deepEqual((await first.act(rear, "list_findings", { needsDecision: true })).annotations.map((a) => a.id), [shape.id]);

    const second = await provider(t);
    const directory = ctxFor(ws.dir, "empty", {});
    await second.open(directory);
    const query = { scope: "session", needsDecision: true, includeMeasurements: false };
    const listed = await second.act(directory, "list_findings", query);
    assert.deepEqual(listed.annotations.map((a) => a.canvas.title).sort(), ["Front", "Rear"]);
    const item = listed.annotations.find((a) => a.itemId === shape.itemId);
    assert.equal(item.no, shape.no);
    assert.equal(item.canvas.instanceId, rear.instanceId);
    const reopen = ctxFor(ws.dir, item.canvas.instanceId, {});
    await second.open(reopen);
    await second.act(reopen, "select_review_item", { itemId: item.itemId });
    const current = await second.act(reopen, "status");
    assert.equal(current.view.compare.showing, "b");
    assert.equal(current.view.section.position, 0);
    assert.equal(current.review.selected, shape.itemId);
    await second.act(reopen, "review_back");
    assert.equal((await second.act(reopen, "status")).view.compare, null);
    await second.act(reopen, "annotate", { id: shape.id, status: "resolved" });
    assert.deepEqual((await second.act(directory, "list_findings", query)).annotations.map((a) => a.itemId), [floor.itemId]);
});

test("geometry choices reject edited questions and retain the posted binding across close and reopen", async (t) => {
    const ws = workspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "shape", { files: [ws.ladder] });
    const { url } = await api.open(ctx);
    const act = (name, input) => api.act(ctx, name, input);
    const { versions: [a, b] } = await act("load", { files: [ws.tube], version: true });
    const pair = await act("compare", { op: "add", kind: "geometry", a: a.id, b: b.id });
    const options = [{ role: "Current", name: "Flat", version: a.id }, { role: "Alternative", name: "Round", version: b.id }];
    const { itemId, id } = await act("annotate", { text: "Which shape?", comparisonId: pair.id, decision: { options } });
    const read = async () => (await act("list_findings", { itemId })).annotations[0].decision;
    const original = await read();
    const optionId = original.options[1].optionId;
    const choose = async (revision) => (await fetch(`${url}ui`, { method: "POST", body: JSON.stringify({
        kind: "post_choice", replyId: "shape", itemId, choice: { optionId, revision, previous: null },
    }) })).json();
    await act("annotate", { id, decision: { options: [{ ...options[1], name: "Cylinder" }, options[0]] } });
    const current = await read();
    assert.equal(current.options[0].optionId, optionId);
    assert.equal((await choose(original.revision)).code, "discussion_changed");
    const originalBytes = readFileSync(ws.tube);
    copyFileSync(ws.ladder, ws.tube);
    assert.equal((await choose(current.revision)).code, "view_unavailable");
    writeFileSync(ws.tube, originalBytes);
    assert.equal((await read()).answer, undefined);
    assert.equal((await choose(current.revision)).replyId, "shape");
    await api.close(ctx);
    const directory = ctxFor(ws.dir, "reader", {});
    await api.open(directory);
    const { annotations: [saved] } = await api.act(directory, "list_findings", { scope: "session", itemId });
    assert.equal(saved.decision.answer.name, "Cylinder");
    assert.equal(saved.decision.answer.version.sha256, b.sha256);
    assert.equal(saved.replies[0].choice.option.optionId, optionId);
    await api.open(ctxFor(ws.dir, "shape", {}));
    assert.deepEqual((await read()).answer, saved.decision.answer);
});

test("session read finds a closed panel's note; a reply on resume preserves a resolved question without an answer", async (t) => {
    const ws = workspace(t);
    const api = await provider(t);
    const original = ctxFor(ws.dir, "seat", { title: "Seat", files: [ws.tube] });
    const { url } = await api.open(original);
    const response = await fetch(new URL("ui", url), {
        method: "POST", headers: { Origin: new URL(url).origin, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "annotate", input: { text: "Keep the bore?", at: [1, 2, 3] } }),
    });
    assert.equal(response.ok, true);
    const { itemId, id, no } = await response.json();
    await api.act(original, "annotate", { id, decision: { options: [{ role: "Current", name: "Bore", version: "tube.stl" }] }, status: "resolved" });
    await api.act(original, "annotate", { text: "Other item" });
    await api.close(original);
    await assert.rejects(api.act(original, "status"), { code: "instance_unknown" });
    const directory = ctxFor(ws.dir, "directory", {});
    await api.open(directory);
    const read = () => api.act(directory, "list_findings", { itemId, scope: "session" });
    const { annotations: [saved, other] } = await read();
    assert.equal(other, undefined);
    assert.equal(saved.createdBy, "user");
    assert.equal(saved.canvas.instanceId, original.instanceId);
    assert.equal(saved.replies, undefined);
    const resumed = ctxFor(ws.dir, saved.canvas.instanceId, {});
    await api.open(resumed);
    const before = await api.act(resumed, "status");
    const reply = await api.act(resumed, "annotate", { itemId, text: "The bore is unchanged." });
    assert.equal(reply.no, no);
    const after = await api.act(resumed, "status");
    assert.deepEqual(after.view, before.view);
    assert.equal(after.review.selected, before.review.selected);
    await api.close(resumed);
    const { replies, ...parent } = (await read()).annotations[0];
    assert.deepEqual(parent, saved);
    assert.equal(parent.status, "resolved");
    assert.equal(parent.decision.answer, undefined);
    assert.equal(replies[0].replyId, reply.replyId);
    assert.equal(replies[0].createdBy, "agent");
});

test("a panel restored without input rebuilds its latest scene, view and findings after a provider restart", async (t) => {
    const ws = workspace(t);
    const first = await provider(t);
    const base = ctxFor(ws.dir, "speedster", { title: "Two models", files: [ws.ladder] });
    await first.open(base);
    await first.act(base, "load", { files: [ws.tube], replace: false });
    await first.act(base, "section", { height: 2.5, measure: false });
    const finding = await first.act(base, "annotate", { text: "check this wall", severity: "medium", at: [0, 0, 1] });
    await first.act(base, "measure", { kind: "extents" });

    // The app stores {} after an input-free focus and replays it on the next provider start.
    const second = await provider(t);
    const restored = ctxFor(ws.dir, "speedster", {});
    const opened = await second.open(restored);
    assert.equal(opened.title, "Two models");
    const status = await second.act(restored, "status");
    assert.deepEqual(status.layers.map((l) => l.label), ["wall-ladder.stl", "tube.stl"]);
    assert.equal(status.scene.ready, true);
    assert.equal(status.scene.restore.status, "restored");
    assert.equal(status.section.heightAboveLowestPointMm, 2.5);
    assert.equal(status.review.annotations, 1);
    assert.equal(status.review.measurements, 1);
    assert.equal(status.review.restoredFrom, "session");
    const findings = await second.act(restored, "list_findings");
    assert.equal(findings.annotations[0].id, finding.id);

    // Replaying the original open input also restores the latest state, not just the first file.
    const third = await provider(t);
    await third.open(base);
    assert.equal((await third.act(base, "status")).layers.length, 2);

    // The saved review was merged, not replaced.
    const reviews = path.join(ws.dir, "files", "print-review");
    const file = readdirSync(reviews).find((f) => f.endsWith(".json"));
    assert.equal(JSON.parse(readFileSync(path.join(reviews, file), "utf8")).annotations.length, 1);
});

test("new open input starts a new scene, and a failed restore keeps the saved record", async (t) => {
    const ws = workspace(t);
    const first = await provider(t);
    const ctx = ctxFor(ws.dir, "panel", { files: [ws.ladder, ws.tube] });
    await first.open(ctx);

    const second = await provider(t);
    const fresh = ctxFor(ws.dir, "panel", { files: [ws.tube] });
    await second.open(fresh);
    assert.deepEqual((await second.act(fresh, "status")).layers.map((l) => l.label), ["tube.stl"]);

    const record = path.join(ws.dir, "files", "print-review", "canvases", "panel.json");
    const saved = readFileSync(record, "utf8");
    rmSync(ws.tube);
    const third = await provider(t);
    const empty = ctxFor(ws.dir, "panel", {});
    await third.open(empty);
    const status = await third.act(empty, "status");
    assert.match(status.error, /Could not restore the saved scene/);
    assert.equal(status.scene.restore.status, "failed");
    assert.equal(readFileSync(record, "utf8"), saved, "a failed restore must not rewrite the record");
});

test("an unusable scene record is reported and kept, and set aside only when new input replaces it", async (t) => {
    const ws = workspace(t);
    const record = path.join(ws.dir, "files", "print-review", "canvases", "panel.json");
    const first = await provider(t);
    await first.open(ctxFor(ws.dir, "panel", { files: [ws.ladder] }));
    const saved = JSON.parse(readFileSync(record, "utf8"));

    for (const [content, pattern] of [["{ truncated", /not valid JSON/],
        [JSON.stringify({ ...saved, schema: "print-review/canvas@99" }), /schema "print-review\/canvas@99"/]]) {
        writeFileSync(record, content);
        const next = await provider(t);
        const empty = ctxFor(ws.dir, "panel", {});
        await next.open(empty);
        const status = await next.act(empty, "status");
        assert.match(status.error, pattern);
        assert.equal(status.scene.restore.status, "unusable");
        assert.match(status.scene.recordKept, pattern);
        await next.act(empty, "status");
        assert.equal(readFileSync(record, "utf8"), content, "an unusable record must not be replaced by an empty scene");
    }

    mkdirSync(path.dirname(record), { recursive: true });
    rmSync(record);
    mkdirSync(record);
    const blocked = await provider(t);
    const empty = ctxFor(ws.dir, "panel", {});
    await blocked.open(empty);
    assert.match((await blocked.act(empty, "status")).scene.recordKept, /could not be read/);
    rmSync(record, { recursive: true });

    writeFileSync(record, "{ truncated");
    const replacing = await provider(t);
    const fresh = ctxFor(ws.dir, "panel", { files: [ws.tube] });
    await replacing.open(fresh);
    const status = await replacing.act(fresh, "status");
    assert.equal(status.scene.ready, true);
    assert.equal(status.scene.recordKept, undefined);
    assert.match(status.scene.restore.keptAs, /^panel\.json\.unusable-/);
    const dir = path.dirname(record);
    assert.equal(readFileSync(path.join(dir, status.scene.restore.keptAs), "utf8"), "{ truncated");
    assert.deepEqual(JSON.parse(readFileSync(record, "utf8")).scene.loads[0].files, [ws.tube]);
});

test("an unusable record that can't be set aside stays held, and a later load retries the set-aside", { skip: process.getuid?.() === 0 }, async (t) => {
    const ws = workspace(t);
    const record = path.join(ws.dir, "files", "print-review", "canvases", "panel.json");
    const dir = path.dirname(record);
    const first = await provider(t);
    await first.open(ctxFor(ws.dir, "panel", { files: [ws.ladder] }));
    writeFileSync(record, "{ truncated");

    const next = await provider(t);
    const empty = ctxFor(ws.dir, "panel", {});
    await next.open(empty);
    chmodSync(dir, 0o555);
    t.after(() => {
        if (existsSync(dir)) chmodSync(dir, 0o755);
    });
    await next.act(empty, "load", { files: [ws.tube] });
    let status = await next.act(empty, "status");
    assert.match(status.scene.recordKept, /could not be set aside/);
    assert.equal(status.scene.restore.status, "unusable");
    assert.equal(readFileSync(record, "utf8"), "{ truncated");

    chmodSync(dir, 0o755);
    await next.act(empty, "load", { files: [ws.tube] });
    status = await next.act(empty, "status");
    assert.equal(status.scene.recordKept, undefined);
    assert.match(status.scene.restore.keptAs, /^panel\.json\.unusable-/);
    assert.equal(readFileSync(path.join(dir, status.scene.restore.keptAs), "utf8"), "{ truncated");
    assert.deepEqual(JSON.parse(readFileSync(record, "utf8")).scene.loads[0].files, [ws.tube]);
});

test("after a partial restore, view changes keep the last complete record until a deliberate load", async (t) => {
    const ws = workspace(t);
    const first = await provider(t);
    const base = ctxFor(ws.dir, "panel", { files: [ws.ladder] });
    await first.open(base);
    await first.act(base, "load", { files: [ws.tube], replace: false });
    const record = path.join(ws.dir, "files", "print-review", "canvases", "panel.json");
    const complete = readFileSync(record, "utf8");

    rmSync(ws.tube);
    const second = await provider(t);
    const empty = ctxFor(ws.dir, "panel", {});
    await second.open(empty);
    let status = await second.act(empty, "status");
    assert.equal(status.scene.restore.status, "failed");
    assert.deepEqual(status.layers.map((l) => l.label), ["wall-ladder.stl"], "the first source loaded");
    await second.act(empty, "section", { height: 1, measure: false });
    await second.act(empty, "screenshot", {}).catch(() => undefined);
    assert.equal(readFileSync(record, "utf8"), complete, "a partial scene must not replace the complete record");
    assert.match((await second.act(empty, "status")).scene.recordKept, /restore failed/);

    copyFileSync(path.join(fixtures, "tube.stl"), ws.tube);
    await second.act(empty, "load", { files: [ws.ladder, ws.tube] });
    status = await second.act(empty, "status");
    assert.equal(status.error, null);
    assert.equal(status.scene.ready, true);
    assert.equal(status.scene.recordKept, undefined);
    assert.match(status.scene.restore.status, /replaced by a new load/);
    const section = await second.act(empty, "section", { height: 1.5, measure: false });
    await second.act(empty, "status");
    const after = JSON.parse(readFileSync(record, "utf8"));
    assert.deepEqual(after.scene.loads[0].files, [ws.ladder, ws.tube]);
    assert.equal(after.section.position, section.positionMm);
});

test("build provenance belongs to this plugin installation, not the model checkout", async (t) => {
    const ws = workspace(t);
    const revision = "deadbeef".repeat(5);
    const rootPath = path.join(import.meta.dirname, "..");
    for (const [root, commit, expected] of [[rootPath, revision, revision], [ws.dir, revision, null], [rootPath, "deadbee", null]]) {
        const api = await provider(t);
        const ctx = ctxFor(ws.dir, "build", {});
        ctx.session.rpc = { plugins: { list: async () => ({ plugins: [{ name: "print-review", rootPath: root, verifiedSource: { revision: commit } }] }) } };
        await api.open(ctx);
        const { build } = (await api.act(ctx, "status")).provider;
        assert.equal(build.commit, expected);
        assert.ok(build.label.includes(expected ? "commit deadbee" : "commit Unknown"));
        assert.ok(build.label.includes(build.contentSha256));
    }
});

test("status separates provider, scene and renderer readiness and explains a missing view", async (t) => {
    const ws = workspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "view", { files: [ws.ladder] });
    const { url } = await api.open(ctx);
    let status = await api.act(ctx, "status");
    assert.match(status.provider.build.contentSha256, /^[0-9a-f]{16}$/);
    assert.equal(status.provider.build.version, JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")).version);
    assert.equal(status.scene.ready, true);
    assert.equal(status.renderer.state, "never_loaded");
    assert.ok(status.renderer.since);
    assert.deepEqual(status.renderer.recovery.agent, { action: "open_canvas", canvasId: "print-review", instanceId: "view" });
    assert.equal((await api.open({ ...ctx, input: { files: ["not-loaded.stl"] } })).url, url);
    assert.equal((await api.act(ctx, "status")).versions[0].sha256, status.versions[0].sha256);
    await assert.rejects(api.act(ctx, "screenshot", { camera: "top" }), (error) => error.code === "view_not_attached" && /never_loaded/.test(error.message));

    await (await fetch(url)).text();
    status = await api.act(ctx, "status");
    assert.equal(status.renderer.state, "loaded_not_connected");
    await fetch(`${url}client`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "error", message: "WebGL context creation failed" }) });
    status = await api.act(ctx, "status");
    assert.equal(status.renderer.state, "failed");
    assert.equal(status.renderer.failedAt, status.renderer.page.errors.at(-1).at);
    assert.match(status.renderer.diagnosis, /WebGL context creation failed/);

    const controller = new AbortController();
    const stream = await fetch(`${url}events`, { signal: controller.signal });
    await stream.body.getReader().read();
    status = await api.act(ctx, "status");
    assert.equal(status.renderer.state, "attached");
    assert.equal(status.renderer.attachedAt, status.renderer.page.lastStreamOpenedAt);
    assert.equal(status.renderer.recovery, undefined);
    assert.equal(status.renderer.ready, true);
    assert.equal(status.renderer.diagnosis, "A view is connected and can render.");
    // A connected view that later reports an error (for example no 2D context for an overlay canvas) is
    // shown as degraded, not as a clean attachment.
    const post = (body) => fetch(`${url}client`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    await post({ kind: "ready" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await post({ kind: "error", fatal: false, message: "Axis triad not drawn: the browser returned no 2D context for its canvas" });
    status = await api.act(ctx, "status");
    assert.equal(status.renderer.state, "attached");
    assert.match(status.renderer.diagnosis, /can render\. A view reported an error since it started: Axis triad not drawn/);
    assert.equal(status.renderer.page.errors.at(-1).fatal, false);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    status = await api.act(ctx, "status");
    assert.equal(status.renderer.state, "detached");
    assert.ok(!existsSync(path.join(ws.dir, "models")));
});

// A slice artifact in the session workspace: the square print over the hollow cube's footprint.
function sliceWorkspace(t) {
    const ws = workspace(t);
    const cube = path.join(ws.dir, "hollow-cube.stl");
    copyFileSync(path.join(fixtures, "hollow-cube.stl"), cube);
    const slice = path.join(ws.dir, "files", "print-review", "slices", "square");
    mkdirSync(slice, { recursive: true });
    for (const name of ["job.json", "plate_1.gcode"]) copyFileSync(path.join(fixtures, "slice-square", name), path.join(slice, name));
    return { ...ws, cube, slice };
}

test("a toolpath, its current layer and the synced section are restored after a provider restart", async (t) => {
    const ws = sliceWorkspace(t);
    const first = await provider(t);
    const base = ctxFor(ws.dir, "slice", { title: "Sliced cube", files: [ws.cube] });
    await first.open(base);
    // The section is off until enabled.
    const loaded = await first.act(base, "load_gcode", { slice: "square", syncSection: true });
    assert.equal(loaded.frame, "model");
    assert.equal(loaded.layers, 5);
    assert.equal(loaded.checks.layers.match, true);
    assert.equal(loaded.checks.filamentMm.match, true);
    const moved = await first.act(base, "goto_layer", { layer: 3, below: 1, hidden: ["sparse_infill"], colorBy: "filament", hiddenFilaments: [1] });
    assert.equal(moved.section.sync.applied, true);
    assert.equal(moved.section.positionMm, 0.7, "the section is at layer 3's mid-layer slicing plane");

    const second = await provider(t);
    const restored = ctxFor(ws.dir, "slice", {});
    const { url } = await second.open(restored);
    const status = await second.act(restored, "status");
    assert.equal(status.scene.restore.status, "restored");
    assert.equal(status.scene.toolpath, true);
    assert.deepEqual(status.layers.map((l) => l.label), ["hollow-cube.stl"]);
    assert.equal(status.toolpath.view.layer, 3);
    assert.equal(status.toolpath.view.below, 1);
    assert.deepEqual(status.toolpath.view.hidden, ["sparse_infill"]);
    assert.equal(status.toolpath.view.colorBy, "filament");
    assert.deepEqual(status.toolpath.view.hiddenFilaments, [1]);
    assert.equal(status.section.positionMm, 0.7);
    const stats = await second.act(restored, "layer_stats");
    assert.equal(stats.layer, 3);
    assert.equal(stats.slicePlaneZMm, 0.7);
    const hit = await second.act(restored, "inspect_path", { at: [20, 10, 0.8] });
    assert.equal(hit.role, "outer_wall");
    assert.equal(hit.layer, 3);
    assert.deepEqual(hit.to, [20, 20, 0.8]);
    // The restored provider serves the layer geometry to the viewer.
    const served = await fetch(`${url}toolpath/${status.toolpath.id}/3`);
    assert.equal(served.status, 200);
    assert.equal((await served.arrayBuffer()).byteLength % (9 * 4), 0, "9 floats per segment");
    assert.equal((await fetch(`${url}toolpath/${status.toolpath.id}/99`)).status, 404);
});

test("a slice that changed after it was loaded fails to restore and keeps the saved record", async (t) => {
    const ws = sliceWorkspace(t);
    const first = await provider(t);
    const base = ctxFor(ws.dir, "changed", { files: [ws.cube] });
    await first.open(base);
    await first.act(base, "load_gcode", { slice: "square" });
    const record = path.join(ws.dir, "files", "print-review", "canvases", "changed.json");
    const saved = readFileSync(record, "utf8");
    writeFileSync(path.join(ws.slice, "plate_1.gcode"), "; edited\n", { flag: "a" });

    const second = await provider(t);
    const restored = ctxFor(ws.dir, "changed", {});
    await second.open(restored);
    const status = await second.act(restored, "status");
    assert.equal(status.scene.restore.status, "failed");
    assert.match(status.scene.restore.error, /does not match the sha256/);
    assert.equal(status.toolpath, null);
    await second.act(restored, "section", { height: 2, measure: false });
    assert.equal(readFileSync(record, "utf8"), saved);
});

test("a tipped slice links the section, measurements and path picks in the STL frame across restore", async (t) => {
    const ws = sliceWorkspace(t);
    const file = path.join(ws.slice, "job.json");
    const job = JSON.parse(readFileSync(file));
    job.placement = {
        modelToBed: [1, 0, 0, 100, 0, 0, 1, 100, 0, -1, 0, 20, 0, 0, 0, 1],
        bedToModel: [1, 0, 0, -100, 0, 0, -1, 20, 0, 1, 0, -100, 0, 0, 0, 1],
    };
    writeFileSync(file, JSON.stringify(job));
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "tipped", { files: [ws.cube] });
    await api.open(ctx);
    await api.act(ctx, "load_gcode", { slice: "square" });
    await api.act(ctx, "section", { layerLink: true });
    const { section, stats } = await api.act(ctx, "goto_layer", { height: 0.75, measure: true });
    assert.equal(section.sync.applied, true);
    assert.equal(section.frame, "bed");
    assert.deepEqual(section.plane, { normal: [0, -1, 0], offset: 20, bedZMm: 0.7 });
    assert.equal(stats.modelTopZMm, undefined);
    assert.deepEqual(section.layers[0].outlineBoundsMm, { x: [0, 20], y: [19.3, 19.3], z: [0, 20] });
    assert.equal(section.layers[0].measurement.materialAreaMm2, 400);
    const hit = await api.act(ctx, "inspect_path", { at: [20, 19.3, 10] });
    assert.equal(hit.layer, 3);
    assert.equal(hit.role, "outer_wall");
    await assert.rejects(api.act(ctx, "goto_layer", { z: 0.2 }), /use height/);
    const next = await provider(t);
    const restored = ctxFor(ws.dir, "tipped", {});
    await next.open(restored);
    assert.deepEqual((await next.act(restored, "status")).section.plane, section.plane);
    const manual = await next.act(restored, "section", { axis: "z", position: 0.7 });
    assert.equal(manual.layerLink.linked, true);
    assert.deepEqual(manual.plane, section.plane);
});

test("load_gcode reads plain files in bed coordinates and rejects ambiguous or unsafe input", async (t) => {
    const ws = sliceWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "plain", { files: [ws.cube] });
    await api.open(ctx);
    const plain = await api.act(ctx, "load_gcode", { file: path.join(fixtures, "square-prusa.gcode"), syncSection: true });
    assert.equal(plain.frame, "bed");
    assert.match(plain.section.reason, /bed coordinates/);
    const placed = await api.act(ctx, "load_gcode", { file: path.join(fixtures, "square-bambu.gcode.3mf"), syncSection: true,
        transform: [[1, 0, 0, -100], [0, 1, 0, -100], [0, 0, 1, 0], [0, 0, 0, 1]] });
    assert.equal(placed.frame, "model");
    assert.equal(placed.source.plate, 1);
    assert.equal(placed.section.applied, true);
    await assert.rejects(api.act(ctx, "load_gcode", { slice: "square", file: "x.gcode" }), /exactly one/);
    await assert.rejects(api.act(ctx, "load_gcode", { slice: "../square" }), /job ID/);
    await assert.rejects(api.act(ctx, "load_gcode", { file: path.join(fixtures, "tube.stl") }), /Only .gcode/);
    await assert.rejects(api.act(ctx, "load_gcode", { slice: "square", transform: [1] }), /transform only applies to file/);
    await assert.rejects(api.act(ctx, "goto_layer", { layer: 5 }), (error) => error.code === "layer_out_of_range");
});

test("set_visibility shows and hides models, the toolpath and the cut, and a restart restores it", async (t) => {
    const ws = sliceWorkspace(t);
    const first = await provider(t);
    const base = ctxFor(ws.dir, "visibility", { files: [ws.cube] });
    await first.open(base);
    await first.act(base, "load_gcode", { slice: "square", layer: 2 });
    let status = await first.act(base, "status");
    const tp = status.objects.find((o) => o.kind === "toolpath");
    assert.deepEqual(status.objects.map((o) => [o.kind, o.visible]), [["mesh", true], ["toolpath", true]]);
    assert.equal(status.objects[1].parent, null, "the square fixture slice doesn't name the hollow cube as its input");
    assert.equal(status.layers[0].id, status.objects[0].id, "layer summaries carry the id set_visibility takes");

    const hidden = await first.act(base, "set_visibility", { objects: ["toolpath", "hollow-cube.stl"], visible: false });
    assert.deepEqual(hidden.changed.map((o) => o.kind).sort(), ["mesh", "toolpath"]);
    status = await first.act(base, "status");
    assert.equal(status.toolpath.visible, false);
    assert.equal(status.layers[0].visible, false);
    await assert.rejects(first.act(base, "set_visibility", { objects: ["nope"], visible: true }), { code: "not_found" });
    await first.act(base, "set_visibility", { objects: [tp.id], visible: true });

    // Hiding the cut turns the section off and unlinks it from the layer, so the next layer change leaves it alone.
    await first.act(base, "set_visibility", { objects: ["section"], visible: false });
    status = await first.act(base, "status");
    assert.equal(status.section.enabled, false);
    assert.equal(status.toolpath.view.syncSection, false);
    await first.act(base, "goto_layer", { layer: 3 });
    assert.equal((await first.act(base, "status")).section.enabled, false);

    const second = await provider(t);
    const restored = ctxFor(ws.dir, "visibility", {});
    await second.open(restored);
    status = await second.act(restored, "status");
    assert.equal(status.scene.restore.status, "restored");
    assert.deepEqual(status.objects.map((o) => [o.kind, o.visible]), [["mesh", false], ["toolpath", true]]);
    assert.equal(status.section.enabled, false);
    assert.equal(status.toolpath.view.syncSection, false, "an unlinked cut stays unlinked after a restart");
});

test("Z has one control while a placed slice is shown; native X and Y stay independent", async (t) => {
    const ws = sliceWorkspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "unlink", { files: [ws.cube] });
    const { url } = await api.open(ctx);
    await api.act(ctx, "load_gcode", { slice: "square", layer: 3, syncSection: true });
    assert.equal((await api.act(ctx, "status")).section.positionMm, 0.7);

    // A stale drag from an older view must not create a second Z control.
    const posted = await fetch(`${url}ui`, { method: "POST", body: JSON.stringify({ kind: "section", enabled: true, axis: "z", keep: "below", position: 3.6 }) });
    assert.ok(posted.ok);
    let status = await api.act(ctx, "status");
    assert.equal(status.toolpath.view.syncSection, true);
    await api.act(ctx, "goto_layer", { layer: 1 });
    status = await api.act(ctx, "status");
    assert.equal(status.section.positionMm, 0.3);
    const moved = await api.act(ctx, "section", { position: 0.45, keep: "above" });
    assert.equal(moved.positionMm, 0.5);
    assert.equal(moved.keep, "above");
    assert.equal((await api.act(ctx, "status")).toolpath.view.layer, 2);
    await assert.rejects(api.act(ctx, "section", { position: 2 }), { code: "layer_out_of_range" });
    for (const axis of ["x", "y"]) {
        await api.act(ctx, "section", { axis, position: 3.6 });
        const next = await api.act(ctx, "goto_layer", { layer: 4 });
        assert.equal(next.section.positionMm, 3.6);
        assert.equal(next.section.plane, undefined);
        assert.equal(next.view.syncSection, false);
    }
    const relinked = await api.act(ctx, "section", { axis: "z" });
    assert.equal(relinked.layerLink.linked, true);
    assert.equal(relinked.positionMm, 0.9);
    assert.equal(relinked.keep, "above");
    const unlinked = await api.act(ctx, "goto_layer", { syncSection: false });
    assert.equal(unlinked.section.enabled, true, "unlinking keeps the cut on");
    assert.equal(unlinked.section.positionMm, 0.9);
});

test("the Z cut follows the layer until it is unlinked, then moves on its own and relinks at the layer", async (t) => {
    const ws = sliceWorkspace(t);
    const first = await provider(t);
    const ctx = ctxFor(ws.dir, "linkstate", { files: [ws.cube] });
    const { url } = await first.open(ctx);
    const state = async (api = first, c = ctx) => api.act(c, "status");
    const ui = async (body) => assert.ok((await fetch(`${url}ui`, { method: "POST", body: JSON.stringify(body) })).ok);
    await first.act(ctx, "load_gcode", { slice: "square", layer: 3, syncSection: true });
    let status = await state();
    assert.deepEqual([status.section.enabled, status.section.positionMm, status.section.layerLink.linked, status.section.layerLink.unlinked], [true, 0.7, true, undefined]);

    // Unlink: the cut stays on at its plane and the toolpath stays visible.
    await ui({ kind: "section", layerLink: false });
    status = await state();
    assert.deepEqual([status.section.enabled, status.section.positionMm, status.section.layerLink.available, status.section.layerLink.linked, status.section.layerLink.unlinked], [true, 0.7, true, false, true]);
    assert.deepEqual([status.toolpath.visible, status.toolpath.view.layer, status.toolpath.view.syncSection], [true, 3, false]);

    // Independent movement: neither control moves the other, and nothing relinks.
    await ui({ kind: "section", enabled: true, axis: "z", keep: "below", position: 1.25 });
    status = await state();
    assert.deepEqual([status.section.positionMm, status.toolpath.view.layer, status.section.layerLink.linked], [1.25, 3, false]);
    await first.act(ctx, "goto_layer", { layer: 1 });
    status = await state();
    assert.deepEqual([status.section.positionMm, status.toolpath.view.layer, status.section.layerLink.linked], [1.25, 1, false]);
    assert.equal((await first.act(ctx, "section", { position: 1.5 })).positionMm, 1.5);
    assert.equal((await state()).toolpath.view.layer, 1);

    // Turning the cut off and on again is separate from the link.
    await first.act(ctx, "set_visibility", { objects: ["section"], visible: false });
    await first.act(ctx, "set_visibility", { objects: ["section"], visible: true });
    status = await state();
    assert.deepEqual([status.section.enabled, status.section.layerLink.linked, status.section.layerLink.unlinked], [true, false, true]);

    // The explicit choice survives hiding and showing the toolpath and a restart.
    await first.act(ctx, "set_visibility", { objects: ["toolpath"], visible: false });
    assert.equal((await state()).section.layerLink.available, false);
    await first.act(ctx, "set_visibility", { objects: ["toolpath"], visible: true });
    assert.deepEqual([(await state()).section.layerLink.linked, (await state()).section.positionMm], [false, 1.5]);
    await first.act(ctx, "save_review", {});
    const second = await provider(t);
    const restored = ctxFor(ws.dir, "linkstate", {});
    await second.open(restored);
    status = await state(second, restored);
    assert.deepEqual([status.section.enabled, status.section.positionMm, status.section.layerLink.linked, status.section.layerLink.unlinked], [true, 1.5, false, true]);

    // X and Y have nothing to link to, and leave the choice alone.
    const x = await second.act(restored, "section", { axis: "x", position: 3.6 });
    assert.equal(x.layerLink.available, false);
    assert.equal((await state(second, restored)).section.position, 3.6);
    assert.equal((await second.act(restored, "section", { axis: "z", position: 1.5 })).layerLink.unlinked, true);

    // Relinking follows the current layer at once; an unplaced request can't change it.
    const relinked = await second.act(restored, "section", { layerLink: true });
    assert.deepEqual([relinked.axis, relinked.positionMm, relinked.layerLink.linked, relinked.layerLink.unlinked], ["z", 0.3, true, undefined]);
    await second.act(restored, "goto_layer", { layer: 4 });
    assert.equal((await state(second, restored)).section.positionMm, 0.9);
});

test("unsliced placements survive model and panel restore, but never migrate to another source", async (t) => {
    const ws = workspace(t);
    const first = await provider(t);
    const ctx = ctxFor(ws.dir, "placements", { files: [ws.ladder] });
    const { url } = await first.open(ctx);
    const upright = (await first.act(ctx, "status")).placement;
    const face = await first.act(ctx, "place", { placement: { faceNormal: [0, 1, 0], center: [40, 50] } });
    const section = await first.act(ctx, "section", { fraction: 0.5 });
    assert.deepEqual(section.plane.normal, [0, -1, 0]);
    assert.equal(section.loadedRangeMm[0], 0);
    assert.equal(section.layerLink.linked, false);
    assert.equal((await first.act(ctx, "place", { placement: face.options })).id, face.id);
    await assert.rejects(first.act(ctx, "place", { placement: { faceNormal: [0, 1, 0], rotateXDeg: 0 } }), /instead of/);
    const saved = await first.act(ctx, "save_review", {});
    assert.ok(saved.key);
    const second = await provider(t);
    const next = ctxFor(ws.dir, "placements", {});
    await second.open(next);
    const state = await second.act(next, "status");
    assert.equal(state.placements.length, 2);
    assert.deepEqual(state.placement.toBed, face.toBed);
    assert.deepEqual(state.section.plane, section.plane);
    const reopened = ctxFor(ws.dir, "new-panel", ctx.input);
    await second.open(reopened);
    assert.equal((await second.act(reopened, "status")).placement.id, face.id);

    const copy = path.join(ws.dir, "copy.stl");
    copyFileSync(ws.ladder, copy);
    const { added } = await first.act(ctx, "load", { files: [copy], version: true });
    await assert.rejects(first.act(ctx, "place", { version: added[0].id, id: face.id }), { code: "not_found" });
    const switched = await fetch(`${url}ui`, { method: "POST", body: JSON.stringify({ kind: "show_version", id: added[0].id, visible: true }) });
    assert.ok(switched.ok);
    assert.deepEqual((await first.act(ctx, "status")).placement.options, {});
    await first.act(ctx, "place", { id: upright.id });
    assert.deepEqual((await first.act(ctx, "status")).section.plane.normal, [0, 0, 1]);
    await first.act(ctx, "load", { files: [copy] });
    assert.deepEqual((await first.act(ctx, "status")).placements.map((p) => p.options), [{}]);
    copyFileSync(ws.tube, ws.ladder);
    await first.act(ctx, "load", { files: [ws.ladder] });
    assert.deepEqual((await first.act(ctx, "status")).placement.options, {});
});

test("removing a placement falls back on its own version, supports Undo and rejects stale records until explicitly re-added", async (t) => {
    const ws = workspace(t);
    const api = await provider(t);
    const ctx = ctxFor(ws.dir, "choices", { files: [ws.ladder] });
    const { url } = await api.open(ctx);
    const post = (body) => fetch(`${url}ui`, { method: "POST", body: JSON.stringify(body) });
    const status = () => api.act(ctx, "status");
    const { added: [version] } = await api.act(ctx, "load", { files: [ws.tube], version: true });
    const { versions, placements } = await status();
    await assert.rejects(api.act(ctx, "remove", { id: versions[0].id }), /base version/);
    for (const p of placements) {
        assert.ok(p.default && !p.removable);
        await assert.rejects(api.act(ctx, "remove", { id: p.id }), /Upright/);
    }
    const request = { version: version.id, placement: { rotateXDeg: 30 } };
    const tilt = await api.act(ctx, "place", request);
    const face = await api.act(ctx, "place", { placement: { faceNormal: [0, 1, 0] } });
    await api.act(ctx, "remove", { id: tilt.id });
    assert.equal((await status()).placement.id, face.id);
    assert.ok((await post({ kind: "undo" })).ok);
    assert.equal((await status()).placement.id, face.id);
    assert.ok((await post({ kind: "remove", id: face.id })).ok);
    assert.equal((await status()).placement.id, placements[1].id);
    assert.ok((await post({ kind: "undo" })).ok);
    assert.deepEqual((await status()).placement, face);

    const stale = ctxFor(ws.dir, "stale", ctx.input);
    await api.open(stale);
    await api.act(stale, "load", { files: [ws.tube], version: true });
    assert.ok((await api.act(stale, "status")).placements.some((p) => p.id === tilt.id));
    await api.act(ctx, "remove", { id: tilt.id });
    await api.act(stale, "save_review");
    await api.act(stale, "save_review");
    const next = await provider(t);
    await next.open(stale);
    const restored = await next.act(stale, "status");
    assert.ok(!restored.placements.some((p) => p.id === tilt.id));
    assert.ok(restored.placements.some((p) => p.id === face.id));
    assert.equal((await api.act(ctx, "place", request)).id, tilt.id);
    await next.act(stale, "save_review");
    const fresh = ctxFor(ws.dir, "new", ctx.input);
    await next.open(fresh);
    await next.act(fresh, "load", { files: [ws.tube], version: true });
    assert.equal((await next.act(fresh, "status")).placements.filter((p) => p.id === tilt.id).length, 1);
});

test("shared placement choices survive repeated saves from a second panel and late workspace attachment", async (t) => {
    const ws = workspace(t);
    const api = await provider(t);
    const panel = (name) => ctxFor(ws.dir, name, { files: [ws.ladder] });
    const first = panel("first"), second = panel("second"), late = panel("late");
    await api.open(first);
    await api.open(second);
    await api.open({ ...late, session: {} });
    const tilt = await api.act(first, "place", { placement: { rotateXDeg: 30 } });
    const face = await api.act(second, "place", { placement: { faceNormal: [0, 1, 0] } });
    await api.act(second, "save_review");
    const saved = await api.act(late, "status");
    assert.equal(saved.placement.id, face.id);
    assert.ok(saved.placements.some((p) => p.id === tilt.id));
    assert.equal(saved.placements.filter((p) => p.selected).length, 1);
    assert.equal((await api.act(first, "status")).placement.id, tilt.id);
});

test("the cut applies per model, a toolpath names the model it was sliced from, and both survive a restart", async (t) => {
    const ws = sliceWorkspace(t);
    // Name the hollow cube as the slice's input, as a real slice job does.
    const jobPath = path.join(ws.slice, "job.json");
    const job = JSON.parse(readFileSync(jobPath, "utf8"));
    job.inputs = [{ label: "hollow-cube.stl", role: "model", sha256: "47a9211e3e24b9da8d7b43a129b953cfefef3a27b6878e26a96688de286c394e" }];
    writeFileSync(jobPath, JSON.stringify(job));
    const first = await provider(t);
    const base = ctxFor(ws.dir, "percut", { files: [ws.cube, ws.ladder] });
    const { url } = await first.open(base);
    await first.act(base, "load_gcode", { slice: "square", layer: 2 });
    let status = await first.act(base, "status");
    const [cube, ladder] = status.layers;
    assert.equal(status.toolpath.parent, cube.id);
    assert.equal(status.objects.find((o) => o.kind === "toolpath").parent, cube.id);
    assert.deepEqual(status.layers.map((l) => l.cut), [true, true]);

    const cutOne = await first.act(base, "section", { height: 1, objects: ["wall-ladder.stl"] });
    assert.deepEqual(cutOne.layers.map((l) => [l.label, l.cut]), [["hollow-cube.stl", false], ["wall-ladder.stl", true]]);
    assert.equal(cutOne.layerLink.available, true);
    await assert.rejects(first.act(base, "section", { objects: ["nope"] }), { code: "not_found" });
    // The panel's per-model cut icon.
    const posted = await fetch(`${url}ui`, { method: "POST", body: JSON.stringify({ kind: "cut", object: cube.id, cut: true }) });
    assert.ok(posted.ok);
    status = await first.act(base, "status");
    assert.deepEqual(status.layers.map((l) => l.cut), [true, true]);
    await first.act(base, "section", { objects: [ladder.id] });
    const xCut = await first.act(base, "section", { axis: "x" });
    assert.deepEqual(xCut.layerLink, { available: false, linked: false, reason: "only a Z section can follow the layer" });

    const second = await provider(t);
    const restored = ctxFor(ws.dir, "percut", {});
    await second.open(restored);
    status = await second.act(restored, "status");
    assert.equal(status.scene.restore.status, "restored");
    assert.deepEqual(status.layers.map((l) => [l.label, l.cut]), [["hollow-cube.stl", false], ["wall-ladder.stl", true]]);
    assert.equal(status.toolpath.parent, status.layers[0].id);
});

test("a model's cut icon cuts only that model when the cut is off, and the last one off turns the cut off", async (t) => {
    const ws = sliceWorkspace(t);
    const p = await provider(t);
    const ctx = ctxFor(ws.dir, "cuticon", { files: [ws.cube, ws.ladder] });
    const { url } = await p.open(ctx);
    let status = await p.act(ctx, "status");
    const [, ladder] = status.layers;
    const post = (body) => fetch(`${url}ui`, { method: "POST", body: JSON.stringify(body) });
    assert.ok((await post({ kind: "cut", object: ladder.id, cut: true })).ok);
    status = await p.act(ctx, "status");
    assert.equal(status.section.enabled, true);
    assert.deepEqual(status.layers.map((l) => l.cut), [false, true]);
    assert.ok((await post({ kind: "cut", object: ladder.id, cut: false })).ok);
    status = await p.act(ctx, "status");
    assert.equal(status.section.enabled, false);
    assert.deepEqual(status.layers.map((l) => l.cut), [true, true]);
});
