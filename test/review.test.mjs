// SPDX-License-Identifier: AGPL-3.0-or-later
// Review integration: measure/annotate through the canvas model, autosave to the
// session workspace, restore on reload, and explicit save into a checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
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
    await review.load({ files: [path.join(fixtures, "wall-ladder.stl")] });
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
    assert.match(wall.summary, /^sampled min wall \(ray\) 0\.2 mm .*walls within 30 deg only, steeper tapers and knife edges excluded; not a proven global minimum$/);
    assert.equal(wall.scope.provenGlobalMinimum, false);
    const finding = await review.annotate({ text: "0.2 mm rib is below two perimeters", severity: "high", measurementId: wall.id });
    await review.annotate({ text: "seam side", at: [0, 0, 5] });
    assert.deepEqual(review.listFindings({ kind: "finding" }).annotations.map((a) => a.id), [finding.id]);
    assert.equal(review.summary().review.measurements, 1);

    const files = readdirSync(path.join(workspace, "files", "print-review"));
    assert.equal(files.length, 1);
    const saved = JSON.parse(readFileSync(path.join(workspace, "files", "print-review", files[0]), "utf8"));
    assert.equal(saved.schema, "print-review/review@1");
    assert.equal(saved.annotations.length, 2);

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
    await review.annotate({ text: "made before the workspace was known", at: [0, 0, 2] });
    await review.attachWorkspace(empty);
    const dir = path.join(empty, "files", "print-review");
    const saved = JSON.parse(readFileSync(path.join(dir, readdirSync(dir)[0]), "utf8"));
    assert.deepEqual(saved.annotations.map((a) => a.text), ["made before the workspace was known"]);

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
