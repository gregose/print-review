// SPDX-License-Identifier: AGPL-3.0-or-later
// Review integration: measure/annotate through the canvas model, autosave to the
// session workspace, restore on reload, and explicit save into a checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Review } from "../com.github.copilot/extensions/print-review/lib/scene.mjs";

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
