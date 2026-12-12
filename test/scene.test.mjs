// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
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
