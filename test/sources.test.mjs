// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { binaryStl, boxTriangles, tempDir } from "./support/fixtures.mjs";

// Registered here too so a plain `node --test` resolves the app-provided SDK import.
await import("./support/register.mjs");
const { placementSource, readDiffFolder, readSource, resolveCheckout, resolveWriteTarget, revealModel } = await import("../com.github.copilot/extensions/print-review/lib/sources.mjs");

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

function makeRepo(t) {
    const dir = tempDir(t);
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "test@example.invalid");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "commit.gpgsign", "false");
    mkdirSync(path.join(dir, "models"));
    const v1 = binaryStl(boxTriangles([0, 0, 0], [10, 10, 10]));
    writeFileSync(path.join(dir, "models", "part.stl"), v1);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "v1");
    const commit = git(dir, "rev-parse", "HEAD");
    writeFileSync(path.join(dir, "models", "part.stl"), binaryStl(boxTriangles([0, 0, 0], [12, 10, 10])));
    return { dir, commit, v1 };
}

test("resolveCheckout requires an absolute git checkout and falls back", async (t) => {
    const { dir } = makeRepo(t);
    const root = git(dir, "rev-parse", "--show-toplevel");
    assert.equal(await resolveCheckout(dir, []), root);
    await assert.rejects(resolveCheckout("relative/dir", []), { code: "checkout_invalid" });
    await assert.rejects(resolveCheckout(tempDir(t), []), { code: "checkout_invalid" });
    assert.equal(await resolveCheckout(undefined, [undefined, "relative", dir]), root);
    assert.equal(await resolveCheckout(undefined, [tempDir(t)]), null);
});

test("reads working-tree files and keeps relative paths inside the checkout", async (t) => {
    const { dir } = makeRepo(t);
    const read = await readSource("models/part.stl", dir);
    assert.equal(read.origin.kind, "file");
    assert.equal(read.origin.path, "models/part.stl");
    assert.equal(read.label, "part.stl");
    assert.match(read.origin.sha256, /^[0-9a-f]{64}$/);
    await assert.rejects(readSource("../outside.stl", dir), { code: "path_invalid" });
    await assert.rejects(readSource("models/part.obj", dir), { code: "path_invalid" });
    await assert.rejects(readSource("models/missing.stl", dir), { code: "file_not_found" });
    await assert.rejects(readSource("models/part.stl", null), { code: "checkout_required" });
});

test("Finder reveals only the unchanged loaded local STL as one absolute argument", async (t) => {
    const root = tempDir(t);
    const spec = { path: "part 1 (left).stl" };
    const file = path.join(root, spec.path);
    writeFileSync(file, binaryStl(boxTriangles()));
    const { origin } = await readSource(spec, root);
    const layer = { spec, root, info: { source: origin }, sourceKey: placementSource(origin, root) };
    const calls = [];
    const launch = (program, args, options, done) => { calls.push([program, args]); done(null); };
    await revealModel(layer, "darwin", launch);
    assert.deepEqual(calls, [["/usr/bin/open", ["-R", file]]]);
    await assert.rejects(revealModel(layer, "darwin", (p, a, o, done) => done(new Error("failed"))), { code: "reveal_failed" });
    await assert.rejects(revealModel(layer, "linux", launch), { code: "unsupported" });
    await assert.rejects(revealModel(undefined, "darwin", launch), { code: "source_unavailable" });
    await assert.rejects(revealModel({ ...layer, group: "diff" }, "darwin", launch), { code: "source_unavailable" });
    for (const kind of ["git", "pinned"]) {
        await assert.rejects(revealModel({ ...layer, info: { source: { ...origin, kind } } }, "darwin", launch), { code: "source_unavailable" });
    }
    renameSync(file, `${file}.moved`);
    await assert.rejects(revealModel(layer, "darwin", launch), { code: "file_not_found" });
    writeFileSync(file, binaryStl(boxTriangles([0, 0, 0], [2, 2, 2])));
    await assert.rejects(revealModel(layer, "darwin", launch), { code: "model_changed" });
    assert.equal(calls.length, 1);
});

test("reads a file at a git ref and rejects unsafe refs", async (t) => {
    const { dir, commit, v1 } = makeRepo(t);
    const read = await readSource({ path: "models/part.stl", ref: "HEAD" }, dir);
    assert.deepEqual(read.buffer, v1);
    assert.equal(read.origin.commit, commit);
    assert.equal(read.label, "part.stl @ HEAD");
    await assert.rejects(readSource({ path: "models/part.stl", ref: "--output=x" }, dir), { code: "ref_invalid" });
    await assert.rejects(readSource({ path: "models/part.stl", ref: "nope" }, dir), { code: "ref_invalid" });
    await assert.rejects(readSource({ path: "/etc/part.stl", ref: "HEAD" }, dir), { code: "path_invalid" });
});

test("pinned baseline uses the default or a named pin manifest", async (t) => {
    const { dir, commit, v1 } = makeRepo(t);
    const sha = (await readSource({ path: "models/part.stl", ref: "HEAD" }, dir)).origin.sha256;
    writeFileSync(path.join(dir, "stl-baseline.json"), JSON.stringify({ commit, sha256: { "models/part.stl": sha } }));
    const pinned = await readSource({ path: "models/part.stl", pinned: true }, dir);
    assert.deepEqual(pinned.buffer, v1);
    assert.equal(pinned.origin.manifest, "stl-baseline.json");
    assert.equal(pinned.origin.sha256Match, true);

    writeFileSync(path.join(dir, "pins.json"), JSON.stringify({ commit, sha256: { "models/part.stl": "0".repeat(64) } }));
    const mismatch = await readSource({ path: "models/part.stl", pinned: true, manifest: "pins.json" }, dir);
    assert.equal(mismatch.origin.sha256Match, false);

    await assert.rejects(readSource({ path: "models/part.stl", manifest: "pins.json" }, dir), { code: "source_invalid" });
    await assert.rejects(readSource({ path: "models/part.stl", pinned: true, ref: "HEAD" }, dir), { code: "source_invalid" });
    await assert.rejects(readSource({ path: "models/part.stl", pinned: true, manifest: "pins.txt" }, dir), { code: "path_invalid" });
    await assert.rejects(readSource({ path: "models/other.stl", pinned: true }, dir), { code: "baseline_unavailable" });
    await assert.rejects(readSource({ path: "models/part.stl", pinned: true, manifest: "none.json" }, dir), { code: "baseline_unavailable" });
});

test("reads a diff report folder and lists the meshes present", async (t) => {
    const { dir } = makeRepo(t);
    const out = path.join(dir, "diff-out");
    mkdirSync(out);
    writeFileSync(path.join(out, "report.json"), JSON.stringify({ status: "accepted" }));
    writeFileSync(path.join(out, "added.stl"), binaryStl(boxTriangles([10, 0, 0], [12, 10, 10])));
    const folder = await readDiffFolder("diff-out", dir);
    assert.equal(folder.folder, "diff-out");
    assert.equal(folder.report.status, "accepted");
    assert.deepEqual(folder.files.map((f) => f.role), ["added"]);
    await assert.rejects(readDiffFolder("models", dir), { code: "report_unavailable" });
});

test("a report.json that is not a JSON object is report_unavailable", async (t) => {
    const { dir } = makeRepo(t);
    for (const [name, body] of [["null-report", "null"], ["array-report", "[]"], ["number-report", "3"]]) {
        mkdirSync(path.join(dir, name));
        writeFileSync(path.join(dir, name, "report.json"), body);
        await assert.rejects(readDiffFolder(name, dir), { code: "report_unavailable" }, name);
    }
});

test("resolveWriteTarget keeps relative write targets inside the checkout", async (t) => {
    const root = tempDir(t);
    const outside = tempDir(t);
    mkdirSync(path.join(root, "shots"));
    symlinkSync(outside, path.join(root, "linked-dir"));
    symlinkSync(path.join(outside, "x.png"), path.join(root, "linked-file.png"));
    assert.equal(await resolveWriteTarget(root, "shots/a.png"), path.join(root, "shots", "a.png"));
    assert.equal(await resolveWriteTarget(root, "new/deeper/a.png"), path.join(root, "new", "deeper", "a.png"));
    for (const bad of ["../x.png", "../../x.png", "shots/../../x.png", "linked-dir/x.png", "linked-dir/new/x.png",
        "linked-file.png", path.join(outside, "x.png"), "", "."]) {
        await assert.rejects(resolveWriteTarget(root, bad), { code: "path_invalid" }, bad);
    }
});
