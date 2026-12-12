// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { binaryStl, boxTriangles, tempDir } from "./support/fixtures.mjs";

// Registered here too so a plain `node --test` resolves the app-provided SDK import.
await import("./support/register.mjs");
const { Review } = await import("../com.github.copilot/extensions/print-review/lib/scene.mjs");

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
        return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    };
    await assert.rejects(review.screenshot({ saveTo: "shots/view.png" }, dir), { code: "path_invalid" });
    assert.equal(existsSync(path.join(outside, "view.png")), false);
});
