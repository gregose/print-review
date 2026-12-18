// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { binaryStl, boxTriangles, tempDir } from "./support/fixtures.mjs";

// Registered here too so a plain `node --test` resolves the app-provided SDK import.
await import("./support/register.mjs");
const { Review } = await import("../com.github.copilot/extensions/print-review/lib/scene.mjs");

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("topology publishes first; automatic completion updates a pending measurement in place", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "cube.stl");
    writeFileSync(file, binaryStl(boxTriangles()));
    const review = await new Review({ workspacePath: dir }).start();
    t.after(() => review.close());
    const measurement = await review.run(async () => {
        const { loaded } = await review.load({ files: [file] }, dir);
        assert.equal(loaded[0].meshIntegrity.volumeReason, "Pending");
        const m = await review.measure({ kind: "extents", material: "pla" });
        assert.equal(m.layers[0].mass, null);
        await review.workerTail;
        return m;
    });
    const [version] = (await review.run(() => review.status())).versions;
    assert.equal(version.volumeMm3, 1000);
    assert.deepEqual(version.meshIntegrity.incomplete, []);
    const [saved] = review.doc.measurements;
    assert.equal(saved.no, measurement.no);
    assert.ok(saved.result.layers[0].mass.grams > 0);
});

test("a replaced model cannot receive a previous worker's findings", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "model.stl");
    const review = await new Review({ workspacePath: dir }).start();
    t.after(() => review.close());
    await review.run(async () => {
        writeFileSync(file, binaryStl([...boxTriangles(), ...boxTriangles([5, 5, 5], [15, 15, 15])]));
        await review.load({ files: [file] }, dir);
        await review.workerTail;
        writeFileSync(file, binaryStl(boxTriangles()));
        await review.load({ files: [file] }, dir);
    });
    await review.workerTail;
    await review.queue;
    assert.equal(review.status().versions[0].volumeMm3, 1000);
    assert.deepEqual(review.doc.annotations, []);
});

test("state broadcasts name the view whose control made the change; panel renames are gone", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "cube.stl");
    writeFileSync(file, binaryStl(boxTriangles()));
    const review = await new Review({ workspacePath: dir }).start();
    t.after(() => review.close());
    await review.run(() => review.load({ files: [file] }, dir));
    // Load returns on the first topology result; let the check deliver its last update before listening.
    await review.workerTail;
    await review.queue;
    const sent = [];
    review.server.broadcast = (message) => sent.push(message);
    await review.handleUi({ kind: "rendering", translucent: true, view: "panel-a" });
    // The same change as an agent action, queued outside any view.
    await review.run(() => review.setRendering(false));
    await review.handleUi({ kind: "rendering", translucent: true });
    assert.deepEqual(sent.filter((m) => m.type === "state").map((m) => m.origin), ["panel-a", null, null]);
    for (const message of [{ kind: "rename_profile", profileId: "p", name: "Control" }, { kind: "rename_region", regionId: "r", name: "Lid" }]) {
        await assert.rejects(Promise.resolve().then(() => review.handleUi({ ...message, view: "panel-a" })), /unknown update/);
    }
});

test("a worker startup failure is interrupted, and the inspector can retry", async (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, "cube.stl");
    writeFileSync(file, binaryStl(boxTriangles()));
    const review = await new Review({ workspacePath: dir }).start();
    t.after(() => review.close());
    const make = review.makeLayer.bind(review);
    // A non-cloneable worker input deterministically fails before the first message.
    review.makeLayer = async (...args) => ({ ...await make(...args), exactPositions: () => {} });
    await review.run(() => review.load({ files: [file] }, dir));
    const [layer] = review.layers;
    assert.equal(layer.meshIntegrity.incomplete[0].status, "interrupted");
    assert.equal(layer.volume, null);
    delete layer.exactPositions;
    const result = await review.handleUi({ kind: "analyze", version: layer.id });
    assert.deepEqual(result.incomplete, []);
    assert.equal(layer.volume, 1000);
});

test("Overlay Retry waits for an interrupted source check and keeps its larger budget", async (t) => {
    const dir = tempDir(t);
    const baseline = path.join(dir, "a.stl"), candidate = path.join(dir, "b.stl");
    writeFileSync(baseline, binaryStl(boxTriangles()));
    writeFileSync(candidate, binaryStl(boxTriangles([1, 1, 1], [9, 9, 9])));
    const review = await new Review({ workspacePath: dir }).start();
    t.after(() => review.close());
    const make = review.makeLayer.bind(review);
    review.makeLayer = async (...args) => ({ ...await make(...args), ...(args[0] === baseline && { exactPositions: () => {} }) });
    const { comparisonId: id } = await review.run(() => review.diffScene({ baseline, candidate }, dir));
    const failed = await review.waitForOverlay(id);
    assert.equal(failed.status, "interrupted");
    assert.match(failed.reason, /Mesh integrity/);
    delete review.layers[0].exactPositions;
    await review.handleUi({ kind: "compare", op: "show", id, retry: true });
    const retried = await review.waitForOverlay(id);
    assert.equal(retried.status, "completed");
    assert.equal(Math.round(retried.both.volumeMm3), 512);
    await review.compare({ op: "exit" });
    await review.compare({ op: "show", id });
    const automatic = await review.waitForOverlay(id);
    assert.equal(retried.coverage.workLimit, 2 * automatic.coverage.workLimit);
});

test("Overlay can retry a failed worker and cannot publish stale geometry after a replacement", async (t) => {
    const dir = tempDir(t);
    const baseline = path.join(dir, "a.stl"), candidate = path.join(dir, "b.stl");
    writeFileSync(baseline, binaryStl(boxTriangles()));
    writeFileSync(candidate, binaryStl(boxTriangles([5, 0, 0], [15, 10, 10])));
    const review = await new Review({ workspacePath: dir }).start();
    t.after(() => review.close());
    await review.load({ files: [baseline] }, dir);
    await review.load({ files: [candidate], version: true }, dir);
    const [a, b] = review.versions();
    for (const l of [a, b]) await review.analyze({ version: l.id });
    a.exactPositions = () => {};
    const { id } = await review.handleUi({ kind: "compare", op: "add", comparisonKind: "geometry", a: a.id, b: b.id });
    const failed = await review.waitForOverlay(id);
    assert.equal(failed.status, "interrupted");
    assert.match(failed.reason, /Overlay failed/);
    assert.equal(review.server.meshes.size, 2);
    delete a.exactPositions;
    const retry = { kind: "compare", op: "show", id, retry: true };
    await review.handleUi(retry);
    const material = await review.waitForOverlay(id);
    assert.equal(material.status, "completed");
    assert.equal(Math.round(material.both.volumeMm3), 500);
    await assert.rejects(review.handleUi(retry), { code: "input_invalid" });
    await review.run(async () => {
        await review.compare({ op: "exit" });
        await review.compare({ op: "show", id });
        await review.workerTail;
        await review.load({ files: [candidate] }, dir);
    });
    await review.queue;
    assert.equal(review.server.meshes.size, 1);
    assert.equal(review.status().compare, null);
});

test("Overlay captions follow the versions' colors through edits, reversal and mode changes", async (t) => {
    const dir = tempDir(t);
    const baseline = path.join(dir, "base.stl"), candidate = path.join(dir, "wider.stl");
    writeFileSync(baseline, binaryStl(boxTriangles()));
    writeFileSync(candidate, binaryStl(boxTriangles([5, 0, 0], [15, 10, 10])));
    const review = await new Review({ workspacePath: dir }).start();
    t.after(() => review.close());
    await review.run(() => review.diffScene({ baseline, candidate }, dir));
    assert.equal((await review.waitForOverlay()).status, "completed");
    const [base, wider] = review.versions();
    const key = () => review.captionLines().find((line) => line.startsWith("Only A:"));
    await review.setModelColor({ object: base.id, color: "Coral" });
    await review.handleUi({ kind: "set_model_color", object: wider.id, color: "#0099ab" });
    assert.equal(key(), "Only A: coral. Only B: #0099AB. Both: ice blue.");
    const { id } = await review.compare({ op: "add", kind: "geometry", a: wider.id, b: base.id, show: true });
    assert.equal(key(), "Only A: #0099AB. Only B: coral. Both: ice blue.");
    for (const mode of ["flip", "side"]) {
        await review.compare({ op: "show", id, mode });
        assert.equal(key(), undefined);
    }
    await review.setModelColor({ object: base.id, color: "#0099AB" });
    await review.compare({ op: "show", id, mode: "overlay" });
    assert.equal(key(), "Only A: #0099AB. Only B: #0099AB. Both: ice blue.");
    await review.setModelColor({ object: wider.id, color: "Auto" });
    assert.equal(key(), "Only A: violet. Only B: #0099AB. Both: ice blue.");
    await review.compare({ op: "exit" });
    assert.equal(key(), undefined);
    assert.deepEqual(review.status().versions.map((v) => v.modelColor.choice), ["#0099AB", "Auto"]);
});

test("a preset screenshot renders from that preset without moving the shared or saved camera", async (t) => {
    const dir = tempDir(t);
    writeFileSync(path.join(dir, "part.stl"), binaryStl(boxTriangles()));
    const review = await new Review({ workspacePath: dir, instanceId: "shot" }).start();
    t.after(() => review.close());
    await review.load({ files: [path.join(dir, "part.stl")] }, dir);
    await review.handleUi({ kind: "camera", preset: "left" });
    await Promise.all([...review.checks.values()].map((job) => job.done));
    await review.sceneWrite;
    const record = path.join(dir, "files", "print-review", "canvases", "shot.json");
    const savedBefore = readFileSync(record, "utf8");
    const viewBefore = { ...review.view };
    const versionBefore = review.version;
    const requests = [];
    review.server.requestScreenshot = async (request) => {
        requests.push(request);
        return { png: PNG, view: { attachedViews: 2 } };
    };
    const result = await review.screenshot({ camera: "top" });
    assert.equal(requests[0].preset, "top");
    assert.match(result.textResultForLlm, /from the top preset; the shared view was not moved/);
    assert.match(result.textResultForLlm, /of 2 attached views/);
    assert.deepEqual(review.view, viewBefore, "the shared camera is unchanged");
    assert.equal(review.version, versionBefore, "no state change is broadcast to other views");
    await review.sceneWrite;
    assert.equal(readFileSync(record, "utf8"), savedBefore, "the saved camera is unchanged");
    assert.equal(JSON.parse(savedBefore).camera, "left");

    await review.screenshot({});
    assert.equal(requests[1].preset, null, "no preset renders the current view");

    // Deliberate camera moves still persist.
    await review.load({ files: [path.join(dir, "part.stl")], camera: "front" }, dir);
    assert.equal(JSON.parse(readFileSync(record, "utf8")).camera, "front");
});

test("a toolbar camera move is shared with every view, except the one that made it, and saved", async (t) => {
    const dir = tempDir(t);
    writeFileSync(path.join(dir, "part.stl"), binaryStl(boxTriangles()));
    const review = await new Review({ workspacePath: dir, instanceId: "moves" }).start();
    t.after(() => review.close());
    await review.load({ files: [path.join(dir, "part.stl")] }, dir);
    const before = review.view.version;
    await review.handleUi({ kind: "camera", preset: "front", view: "viewA" });
    assert.equal(review.view.preset, "front");
    assert.equal(review.view.version, before + 1, "other views apply the move");
    assert.equal(review.publicState().view.origin, "viewA", "the view that moved is not moved again");
    await review.sceneWrite;
    assert.equal(JSON.parse(readFileSync(path.join(dir, "files", "print-review", "canvases", "moves.json"), "utf8")).camera, "front");
});

test("screenshot refuses a relative saveTo that leaves the checkout", async (t) => {
    const parent = tempDir(t);
    const dir = path.join(parent, "repo");
    execFileSync("git", ["init", "-q", dir]);
    writeFileSync(path.join(dir, "part.stl"), binaryStl(boxTriangles()));
    const review = await new Review({ workingDirectory: dir }).start();
    t.after(() => review.close());
    await review.load({ files: ["part.stl"] }, dir);
    await assert.rejects(review.screenshot({ saveTo: "../escape.png" }, dir), { code: "path_invalid" });
    assert.equal(existsSync(path.join(parent, "escape.png")), false);
});

test("screenshot re-checks a relative saveTo after waiting for the view", async (t) => {
    const parent = tempDir(t);
    const dir = path.join(parent, "repo");
    const outside = path.join(parent, "outside");
    execFileSync("git", ["init", "-q", dir]);
    mkdirSync(path.join(dir, "shots"));
    mkdirSync(outside);
    writeFileSync(path.join(dir, "part.stl"), binaryStl(boxTriangles()));
    const review = await new Review({ workingDirectory: dir }).start();
    t.after(() => review.close());
    await review.load({ files: ["part.stl"] }, dir);
    // The folder is swapped for a symlink out of the checkout while the screenshot is pending.
    review.server.requestScreenshot = async () => {
        renameSync(path.join(dir, "shots"), path.join(dir, "shots-old"));
        symlinkSync(outside, path.join(dir, "shots"));
        return { png: PNG, view: { attachedViews: 1 } };
    };
    await assert.rejects(review.screenshot({ saveTo: "shots/view.png" }, dir), { code: "path_invalid" });
    assert.equal(existsSync(path.join(outside, "view.png")), false);
});
