// SPDX-License-Identifier: MIT
// Unsupported extrusion across design revisions, through paired slice reports: two model versions, one slice each, and the
// saved comparison that decides whether the planned-plastic frame is shared.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { joined } from "./support/sdk-stub.mjs";
import { tempDir } from "./support/fixtures.mjs";

await import("./support/register.mjs");

const entry = new URL("../com.github.copilot/extensions/print-review/extension.mjs", import.meta.url);
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "slices", "mk4s-cube-10mm");
let generation = 0;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function provider(t, dir, input) {
    await import(`${entry.href}?revision=${++generation}`);
    const canvas = joined.at(-1).canvases.definitions[0];
    const actions = Object.fromEntries(canvas.actions.map((a) => [a.name, a.handler]));
    const ctx = { instanceId: "revision", input, session: { workspacePath: dir }, workingDirectory: dir };
    await canvas.open(ctx);
    t.after(() => canvas.onClose({ instanceId: ctx.instanceId }).catch(() => undefined));
    return (name, args = {}) => actions[name]({ ...ctx, input: args });
}

// Two real slice folders of one cube, saved as two versions of a design. The original's layers 10-12 are printed as
// skirt, which is not cover, so the walls of layer 13 close over air there; the revision is the slice as made.
function hollow(file) {
    const [start, ...layers] = readFileSync(file, "utf8").split(";LAYER_CHANGE\n");
    return [start, ...layers.map((layer, i) => (i >= 9 && i <= 11 ? layer.replace(/^;TYPE:.*$/gm, ";TYPE:Skirt/Brim") : layer))].join(";LAYER_CHANGE\n");
}

async function workspace(t, { original = true } = {}) {
    const dir = tempDir(t);
    const model = readFileSync(path.join(fixture, "cube-10mm.stl"));
    const revised = Buffer.from(model);
    revised.write("revision", 0, "latin1");
    writeFileSync(path.join(dir, "cube-10mm.stl"), model);
    writeFileSync(path.join(dir, "revision.stl"), revised);
    const slices = path.join(dir, "files", "print-review", "slices");
    for (const name of ["original", "revised"]) cpSync(fixture, path.join(slices, name), { recursive: true });
    const jobPath = (name) => path.join(slices, name, "job.json");
    const gcode = path.join(slices, original ? "original" : "revised", "plate_1.gcode");
    const text = hollow(gcode);
    writeFileSync(gcode, text);
    const edit = (name, change) => {
        const job = JSON.parse(readFileSync(jobPath(name)));
        change(job);
        writeFileSync(jobPath(name), JSON.stringify(job));
    };
    edit(original ? "original" : "revised", (job) => {
        job.gcode.sha256 = sha(text);
        job.gcode.bytes = Buffer.byteLength(text);
    });
    edit("revised", (job) => {
        job.inputs[0].sha256 = sha(revised);
        job.inputs[0].label = "revision.stl";
    });
    const act = await provider(t, dir, { files: [path.join(dir, "cube-10mm.stl")] });
    await act("load", { files: [path.join(dir, "revision.stl")], version: true });
    return { dir, act, edit };
}

const planned = (r) => r.rule === "slice.unsupportedSpan" || r.rule === "slice.unanchored";
const compare = async (act, baseline, candidate) => {
    for (const sliceKey of [`slice:${baseline}`, `slice:${candidate}`]) await act("analyze", { sliceKey });
    const report = await act("compare_slices", { baseline, candidate, show: false });
    return { report, pair: (await act("status")).comparisons.find((c) => c.id === report.comparisonId) };
};

test("a controlled design revision matches findings by bed position and reads resolved with plastic over the path", async (t) => {
    const { act } = await workspace(t);
    const { report, pair } = await compare(act, "original", "revised");
    assert.equal(pair.detail.designControlled, true);
    assert.equal(pair.detail.checks.find((c) => c.name === "placement").status, "same");
    assert.notEqual(pair.detail.models.a.sha256, pair.detail.models.b.sha256);
    const { unsupportedExtrusion } = await act("analyze", { sliceKey: "slice:original" });
    const ids = unsupportedExtrusion.rules.flatMap((r) => r.findings.map((f) => f.id));
    assert.ok(ids.length >= 2);
    assert.deepEqual(report.findingChanges.resolved.map((c) => c.a).sort(), ids.sort());
    assert.ok(!report.findingChanges.incomplete.some((rule) => rule.startsWith("slice.unsupported") || rule === "slice.unanchored"));
    const reverse = await compare(act, "revised", "original");
    assert.deepEqual(reverse.report.findingChanges.new.map((c) => c.b).sort(), ids.sort());
});

test("a revision whose output was not controlled compares no unsupported extrusion", async (t) => {
    const { act, edit } = await workspace(t);
    edit("revised", (job) => { delete job.engine.version; });
    const { report, pair } = await compare(act, "original", "revised");
    assert.equal(pair.detail.designControlled, false);
    assert.ok(report.findingChanges.incomplete.includes("slice.unsupportedSpan"));
    assert.ok(report.findingChanges.incomplete.includes("slice.unanchored"));
    const { unsupportedExtrusion } = await act("analyze", { sliceKey: "slice:original" });
    const ids = unsupportedExtrusion.rules.flatMap((r) => r.findings.map((f) => f.id));
    assert.deepEqual(report.findingChanges.resolved.filter((c) => ids.includes(c.a)), []);
    assert.deepEqual(report.findingChanges.unverified.map((c) => c.a).filter(Boolean).sort(), ids.sort());
});
