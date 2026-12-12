// SPDX-License-Identifier: AGPL-3.0-or-later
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
    await assert.rejects(api.act(ctx, "screenshot", { camera: "top" }), (error) => error.code === "view_not_attached" && /never_loaded/.test(error.message));

    await (await fetch(url)).text();
    status = await api.act(ctx, "status");
    assert.equal(status.renderer.state, "loaded_not_connected");
    await fetch(`${url}client`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "error", message: "WebGL context creation failed" }) });
    status = await api.act(ctx, "status");
    assert.equal(status.renderer.state, "failed");
    assert.match(status.renderer.diagnosis, /WebGL context creation failed/);

    const controller = new AbortController();
    const stream = await fetch(`${url}events`, { signal: controller.signal });
    await stream.body.getReader().read();
    status = await api.act(ctx, "status");
    assert.equal(status.renderer.state, "attached");
    assert.equal(status.renderer.ready, true);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    status = await api.act(ctx, "status");
    assert.equal(status.renderer.state, "detached");
    assert.ok(!existsSync(path.join(ws.dir, "models")));
});
