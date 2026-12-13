// SPDX-License-Identifier: AGPL-3.0-or-later
// inspect_settings and compare_slices on real OrcaSlicer slices of one cube (baseline; 4 walls and 30 %
// infill; 0.25 mm layers) plus edited copies for mismatches, changed inputs and missing evidence.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

await import("./support/register.mjs");
const { inspectSettings, compareSlices, metricsOf, readSliceArtifact } = await import("../com.github.copilot/extensions/print-review/lib/evidence.mjs");
const { normalizeValue, sameValue, inheritsGroup } = await import("../com.github.copilot/extensions/print-review/lib/settings.mjs");

const checkout = fileURLToPath(new URL("..", import.meta.url));
const SLICES = path.join(checkout, "fixtures", "slices");
const BASE = "fixtures/slices/mk4s-cube-10mm";
const WALLS = "fixtures/slices/mk4s-cube-10mm-walls4-infill30";
const LAYERS = "fixtures/slices/mk4s-cube-10mm-layer025";
const sha = (b) => createHash("sha256").update(b).digest("hex");

function setup(t) {
    const root = mkdtempSync(path.join(os.tmpdir(), "evidence-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const workspace = path.join(root, "workspace");
    // A writable copy of a fixture slice; `edit` changes its job.json.
    const copy = (fixture, name, edit) => {
        const dir = path.join(root, name);
        cpSync(path.join(SLICES, path.basename(fixture)), dir, { recursive: true });
        if (edit) {
            const job = JSON.parse(readFileSync(path.join(dir, "job.json"), "utf8"));
            edit(job, dir);
            writeFileSync(path.join(dir, "job.json"), JSON.stringify(job, null, 2));
        }
        return dir;
    };
    return { root, workspace, copy, ctx: { workspace, checkout } };
}

test("config values keep their raw text and get types, units and per-tool lists", () => {
    assert.deepEqual(normalizeValue("sparse_infill_density", "15%"), { raw: "15%", type: "percent", value: 15, unit: "%" });
    assert.deepEqual(normalizeValue("outer_wall_speed", "200,200"), { raw: "200,200", type: "list", itemType: "number", value: [200, 200], unit: "mm/s" });
    assert.deepEqual(normalizeValue("filament_settings_id", "\"Bambu PETG HF @BBL H2D 0.4 nozzle\";\"x\"").value, ["Bambu PETG HF @BBL H2D 0.4 nozzle", "x"]);
    assert.deepEqual(normalizeValue("enable_support", "0"), { raw: "0", type: "bool", value: false });
    assert.equal(normalizeValue("sparse_infill_pattern", "gyroid").type, "enum");
    assert.equal(normalizeValue("x", "").type, "empty");
    assert.ok(sameValue(normalizeValue("layer_height", "0.20"), normalizeValue("layer_height", "0.2")));
    assert.ok(sameValue(normalizeValue("nozzle_temperature", "255"), normalizeValue("nozzle_temperature", "255,255")));
    assert.ok(!sameValue(normalizeValue("sparse_infill_density", "15%"), normalizeValue("sparse_infill_density", "15")));
    // A long digit run that fails to match must not backtrack quadratically.
    const started = Date.now();
    assert.equal(normalizeValue("x", `${"9".repeat(60000)}x`).type, "text");
    assert.equal(normalizeValue("x", `${"1,".repeat(30000)}x`).type, "text");
    assert.ok(Date.now() - started < 500);
    assert.deepEqual(inheritsGroup("\"P\";\"F1\";\"F2\";\"M\"", 2), { process: "P", filaments: ["F1", "F2"], machine: "M" });
});

test("inspect_settings separates preset defaults from explicit overrides", async (t) => {
    const { ctx, workspace } = setup(t);
    const base = await inspectSettings({ sliceDir: BASE, keys: ["wall_loops", "not_a_key"] }, ctx);
    assert.equal(base.engine.id, "orca");
    assert.equal(base.effective.groups.layers.wall_loops.value, 2);
    assert.equal(base.effective.groups.layers.wall_loops.source, "preset");
    assert.equal(base.effective.groups.layers.sparse_infill_density.value, 15);
    assert.equal(base.effective.groups.material.filament_type.value, "PETG");
    assert.deepEqual(base.effective.derived.bedTemperature.value, 60);
    assert.equal(base.effective.derived.bedTemperature.from, "cool_plate_temp");
    assert.equal(base.presets.process.observed.inherits, "0.20mm SPEED @MK4S 0.4");
    assert.equal(base.presets.process.status, "match");
    assert.deepEqual(base.overrides, []);
    assert.deepEqual(base.mismatches, []);
    assert.equal(base.keys.not_a_key.status, "unavailable");
    assert.deepEqual(base.time.estimatedPrintS, { value: 643.554, source: "statistics.json summary.time" });
    assert.equal(base.time.measuredPrintS.value, null);

    const walls = await inspectSettings({ sliceDir: WALLS }, ctx);
    assert.equal(walls.effective.groups.layers.wall_loops.value, 4);
    assert.equal(walls.effective.groups.layers.wall_loops.source, "override");
    assert.equal(walls.effective.groups.layers.sparse_infill_density.source, "override");
    assert.equal(walls.effective.groups.layers.layer_height.source, "preset");
    assert.deepEqual(walls.overrides.map((o) => [o.key, o.status]), [["wall_loops", "match"], ["sparse_infill_density", "match"]]);

    // The detailed report holds every config key and names the exact files it was read from.
    const saved = path.join(workspace, base.report.path);
    const text = readFileSync(saved);
    assert.equal(sha(text), base.report.sha256);
    const report = JSON.parse(text);
    assert.equal(report.schema, "print-review/settings-report@1");
    assert.equal(report.slice.gcode.sha256, sha(readFileSync(path.join(SLICES, "mk4s-cube-10mm", "plate_1.gcode"))));
    assert.equal(report.slice.jobSha256, sha(readFileSync(path.join(SLICES, "mk4s-cube-10mm", "job.json"))));
    assert.ok(Object.keys(report.config.settings).length > 700);
});

test("inspect_settings reports requested values the G-code does not carry", async (t) => {
    const { copy, ctx } = setup(t);
    const dir = copy(WALLS, "mismatch", (job) => {
        job.overrides.wall_loops = "6";
        job.overrides.made_up_key = "1";
        job.profiles.process.inherits = "0.12mm DETAIL @MK4S 0.4";
    });
    const r = await inspectSettings({ sliceDir: dir }, ctx);
    assert.deepEqual(r.mismatches.map((m) => m.kind === "override" ? [m.key, m.requested, m.effective] : [m.what, m.requested.inherits, m.observed.inherits]), [
        ["process", "0.12mm DETAIL @MK4S 0.4", "0.20mm SPEED @MK4S 0.4"],
        ["wall_loops", "6", "4"],
    ]);
    assert.ok(r.unavailable.some((u) => u.kind === "override" && u.key === "made_up_key"));
});

test("compare_slices of a slice with itself is identical output with zero deltas", async (t) => {
    const { ctx } = setup(t);
    const r = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: BASE } }, ctx);
    assert.equal(r.comparability.kind, "identical output");
    assert.equal(r.settings.count, 0);
    for (const [name, m] of Object.entries(r.totals)) assert.equal(m.delta, 0, name);
    assert.equal(r.totals.filamentChanges.percent, null, "a zero baseline has no percentage change");
    assert.match(r.totals.filamentChanges.percentNote, /baseline is zero/);
    assert.equal(r.layers.compared, true);
    assert.equal(r.layers.changedLayers, 0);
});

test("compare_slices shows a wall and infill change as setting and output deltas", async (t) => {
    const { ctx, workspace } = setup(t);
    const r = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: WALLS } }, ctx);
    assert.equal(r.comparability.kind, "controlled settings comparison");
    assert.deepEqual(r.comparability.reasons, []);
    const change = (key) => r.settings.changes.find((c) => c.key === key);
    assert.deepEqual([change("wall_loops").baseline, change("wall_loops").candidate, change("wall_loops").delta], ["2", "4", 2]);
    assert.deepEqual(change("wall_loops").requested, { baseline: null, candidate: "4" });
    assert.deepEqual([change("sparse_infill_density").baseline, change("sparse_infill_density").candidate], ["15%", "30%"]);
    assert.deepEqual(r.settings.requestedChanges.map((c) => c.key).sort(), ["sparse_infill_density", "wall_loops"]);
    // Header totals of the two G-code files: 240.33 and 330.39 mm.
    assert.deepEqual([r.totals.filamentLengthMm.baseline, r.totals.filamentLengthMm.candidate, r.totals.filamentLengthMm.delta], [240.33, 330.39, 90.06]);
    assert.equal(r.totals.filamentLengthMm.percent, 37.47);
    assert.equal(r.totals.estimatedPrintS.source, "statistics.json summary.time");
    assert.ok(r.roles.inner_wall.pathMm.delta > 0);
    assert.equal(r.roles.outer_wall.pathMm.delta, 0);
    assert.ok(r.features["Sparse infill"].weightG.delta > 0);
    assert.equal(r.layers.compared, true);
    assert.ok(r.layers.changedLayers > 0 && r.layers.largestFilamentChanges.length <= 20);
    assert.equal(r.accounting.primeTowerWeightG.delta, 0, "OrcaSlicer reports a prime tower split of 0");
    assert.equal(r.accounting.wasteWeightG.status, "unavailable");
    assert.equal(r.accounting.supportInterfaceWeightG.status, "unavailable");
    const report = JSON.parse(readFileSync(path.join(workspace, r.report.path), "utf8"));
    assert.equal(report.layers.all.length, 50);
    assert.equal(report.candidate.gcode.sha256, sha(readFileSync(path.join(SLICES, "mk4s-cube-10mm-walls4-infill30", "plate_1.gcode"))));
});

test("compare_slices suppresses per-layer deltas when layer schedules differ", async (t) => {
    const { ctx } = setup(t);
    const r = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: LAYERS } }, ctx);
    assert.equal(r.comparability.kind, "controlled settings comparison");
    assert.equal(r.settings.changes[0].key, "layer_height");
    assert.equal(r.layers.compared, false);
    assert.match(r.layers.reason, /baseline 50 layers.*candidate 40 layers.*first difference at layer 1: z 0\.4 mm vs z 0\.45 mm/);
    assert.equal(r.layers.largestFilamentChanges, undefined);
    assert.equal(r.totals.layers.delta, -10);
});

test("compare_slices does not call a different placement or unknown model a controlled comparison", async (t) => {
    const { copy, ctx } = setup(t);
    const moved = copy(WALLS, "moved", (job) => {
        // 5 mm further along bed X; the inverse moves by the rotated offset.
        const m = job.placement.modelToBed;
        m[3] += 5;
        for (let i = 0; i < 3; i++) job.placement.bedToModel[i * 4 + 3] -= 5 * m[i];
    });
    const r = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: moved } }, ctx);
    assert.equal(r.comparability.kind, "uncontrolled");
    assert.equal(r.comparability.controlled, false);
    assert.equal(r.comparability.checks.find((c) => c.name === "placement").status, "different");

    const anonymous = copy(WALLS, "anonymous", (job) => { delete job.inputs[0].sha256; });
    const u = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: anonymous } }, ctx);
    assert.equal(u.comparability.kind, "uncontrolled");
    assert.ok(u.comparability.reasons.some((x) => x.startsWith("model: unavailable")));

    const unverified = copy(WALLS, "unverified", (job) => { delete job.gcode.sha256; });
    const v = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: unverified } }, ctx);
    assert.equal(v.comparability.kind, "uncontrolled");
    assert.equal(v.comparability.checks.find((c) => c.name === "G-code hashes").status, "unverified");
});

test("missing engine metrics stay unavailable instead of becoming zero", async (t) => {
    const { copy, ctx } = setup(t);
    const bare = copy(WALLS, "no-statistics", (job, dir) => unlinkSync(path.join(dir, "statistics.json")));
    const r = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: bare } }, ctx);
    assert.equal(r.totals.estimatedPrintS.status, "unavailable");
    assert.match(r.totals.estimatedPrintS.reason, /different sources \(statistics\.json summary\.time vs G-code header estimate\)/);
    assert.equal(r.totals.estimatedPrintS.candidate, 647);
    assert.equal(r.accounting.primeTowerWeightG.status, "unavailable");
    assert.equal(r.accounting.primeTowerWeightG.candidate, null);
    assert.equal(r.features["Sparse infill"].weightG.status, "unavailable");
    assert.equal(r.totals.filamentLengthMm.delta, 90.06, "the G-code header still reports filament");
});

test("changed or malformed slice files are rejected", async (t) => {
    const { copy, ctx } = setup(t);
    const stale = copy(WALLS, "stale");
    const file = path.join(stale, "plate_1.gcode");
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from("; edited\n")]));
    await assert.rejects(compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: stale } }, ctx), { code: "slice_mismatch" });

    const statsHash = sha(readFileSync(path.join(SLICES, "mk4s-cube-10mm-walls4-infill30", "statistics.json")));
    const described = copy(WALLS, "described", (job) => { job.artifacts = [{ kind: "orca-statistics", file: "statistics.json", sha256: statsHash }]; });
    const ok = await inspectSettings({ sliceDir: described }, ctx);
    assert.equal(ok.slice.artifacts[0].bound, "job.json artifacts descriptor");
    const wrong = copy(WALLS, "wrong-descriptor", (job) => { job.artifacts = [{ kind: "orca-statistics", file: "statistics.json", sha256: "0".repeat(64) }]; });
    await assert.rejects(inspectSettings({ sliceDir: wrong }, ctx), { code: "slice_mismatch" });
    const escape = copy(WALLS, "escape", (job) => { job.artifacts = [{ kind: "orca-statistics", file: "../job.json", sha256: statsHash }]; });
    await assert.rejects(inspectSettings({ sliceDir: escape }, ctx), { code: "slice_invalid" });
    const broken = copy(WALLS, "broken-statistics");
    writeFileSync(path.join(broken, "statistics.json"), "{\"not\": \"statistics\"}");
    await assert.rejects(compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: broken } }, ctx), { code: "slice_invalid" });
    const linked = copy(WALLS, "linked-statistics", (job, dir) => {
        unlinkSync(path.join(dir, "statistics.json"));
        symlinkSync(path.join(SLICES, "mk4s-cube-10mm-walls4-infill30", "statistics.json"), path.join(dir, "statistics.json"));
    });
    await assert.rejects(inspectSettings({ sliceDir: linked }, ctx), { code: "slice_invalid", message: /symlink/ });
    const failed = copy(WALLS, "failed", (job) => { job.gcode = null; job.exitCode = 239; });
    await assert.rejects(inspectSettings({ sliceDir: failed }, ctx), { code: "slice_failed" });
    await assert.rejects(inspectSettings({ sliceDir: BASE, sliceId: "x" }, ctx), { code: "input_invalid" });
    await assert.rejects(inspectSettings({ sliceId: "x" }, { workspace: null, checkout }), { code: "workspace_unavailable" });
});

test("the Bambu Studio volume header's unit is checked against filament length, not trusted from its cm^3 label", async (t) => {
    const { root } = setup(t);
    // Bambu Studio 02.09.02.62 writes 248.84 mm of 1.75 mm filament as "total filament volume [cm^3] : 598.52" (mm^3).
    const volumeOf = async (name, written) => {
        const dir = path.join(root, name);
        cpSync(path.join(checkout, "fixtures", "slice-square"), dir, { recursive: true });
        const gcode = Buffer.from(readFileSync(path.join(checkout, "fixtures", "square-bambu.gcode"), "utf8")
            .replace("; total filament length [mm] : 54.05", `; total filament length [mm] : 248.84\n; total filament volume [cm^3] : ${written}`));
        writeFileSync(path.join(dir, "plate_1.gcode"), gcode);
        const job = JSON.parse(readFileSync(path.join(dir, "job.json"), "utf8"));
        job.gcode = { file: "plate_1.gcode", sha256: sha(gcode), bytes: gcode.length };
        writeFileSync(path.join(dir, "job.json"), JSON.stringify(job));
        return metricsOf(await readSliceArtifact(dir)).totals.filamentVolumeMm3;
    };
    const asWritten = await volumeOf("mm3", "598.52");
    assert.equal(asWritten.value, 598.52, "not multiplied into 598520 mm^3 for a 10 mm cube");
    assert.match(asWritten.source, /labelled cm\^3, but the value is mm\^3/);
    assert.deepEqual(await volumeOf("cm3", "0.6"), { value: 600, source: "G-code header total filament volume" });
    const neither = await volumeOf("neither", "42");
    assert.equal(neither.value, null);
    assert.match(neither.reason, /matches neither cm\^3 nor mm\^3/);
});

test("a Bambu Studio result.json is normalized without inventing length, flush or waste", async (t) => {
    const { root } = setup(t);
    const dir = path.join(root, "bambu");
    cpSync(path.join(checkout, "fixtures", "slice-square"), dir, { recursive: true });
    const gcode = readFileSync(path.join(checkout, "fixtures", "square-bambu.gcode"));
    writeFileSync(path.join(dir, "plate_1.gcode"), gcode);
    const result = Buffer.from(JSON.stringify({
        return_code: 0, error_string: "", plate_index: 1,
        sliced_plates: [{
            total_predication: 95.5, main_predication: 90,
            feature_type_times: { "Outer wall": 40.25, "Sparse infill": 30, Flush: 0, Travel: 5 },
            filaments: [{ id: 1, filament_id: "GG002", main_used_g: 0.8, total_used_g: 0.9 }],
            filament_change_times: 0,
        }],
    }));
    writeFileSync(path.join(dir, "result.json"), result);
    const job = JSON.parse(readFileSync(path.join(dir, "job.json"), "utf8"));
    job.engine = { id: "bambu", name: "Bambu Studio", version: "02.09.02.62" };
    job.gcode = { file: "plate_1.gcode", sha256: sha(gcode), bytes: gcode.length };
    job.artifacts = [{ kind: "bambu-result", file: "result.json", sha256: sha(result), bytes: result.length }];
    writeFileSync(path.join(dir, "job.json"), JSON.stringify(job));

    const m = metricsOf(await readSliceArtifact(dir));
    assert.deepEqual(m.totals.estimatedPrintS, { value: 95.5, source: "result.json total_predication" });
    assert.deepEqual(m.totals.filamentLengthMm, { value: 54.05, source: "G-code header" });
    assert.deepEqual(m.totals.filamentChanges, { value: 0, source: "result.json filament_change_times" });
    assert.match(m.accounting.flushWeightG.reason, /flush time only/);
    assert.equal(m.accounting.flushWeightG.value, null);
    assert.equal(m.accounting.wasteWeightG.value, null);
    assert.equal(m.accounting.supportWeightG.value, null);
    assert.deepEqual(m.materials[0], { index: 1, filamentId: "GG002", mainUsedG: 0.8, totalUsedG: 0.9, lengthMm: null, volumeMm3: null,
        source: "result.json", note: "main_used_g and total_used_g are as reported; their difference is not labelled waste" });
    assert.deepEqual(m.features["Outer wall"], { timeS: 40.25, volumeMm3: null, weightG: null, source: "result.json feature_type_times" });
});
