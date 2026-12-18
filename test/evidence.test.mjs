// SPDX-License-Identifier: MIT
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
const { inspectSettings, compareSlices, metricsOf, readSliceArtifact, sliceOverview } = await import("../com.github.copilot/extensions/print-review/lib/evidence.mjs");
const { compareDetail } = await import("../com.github.copilot/extensions/print-review/lib/catalogue.mjs");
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

function revision(job, dir, edit = (text) => `${text}\n; revised\n`) {
    job.inputs[0].sha256 = "1".repeat(64);
    const file = path.join(dir, job.gcode.file);
    const text = edit(readFileSync(file, "utf8"));
    writeFileSync(file, text);
    job.gcode.sha256 = sha(text);
    job.gcode.bytes = Buffer.byteLength(text);
}

test("a design comparison verifies requests and the complete effective config independently of output identity", async (t) => {
    const { copy, ctx, workspace } = setup(t);
    for (const sliceDir of [BASE, "fixtures/slices/h2d-cube-10mm-bambu"]) {
        const candidate = copy(sliceDir, path.basename(sliceDir), (job, dir) =>
            revision(job, dir, (s) => s.replace("; layer_height = 0.2\n", "; layer_height = 0.20\n") + "\n"));
        const result = await compareSlices({ baseline: { sliceDir }, candidate: { sliceDir: candidate } }, ctx);
        assert.equal(result.comparability.kind, "Geometry changed, settings controlled", result.comparability.reasons.join("; "));
        assert.equal(result.comparability.designControlled, true);
        assert.deepEqual(result.changedInputs, ["geometry"]);
        assert.equal(result.changeLabel, "Geometry changed, settings controlled");
        assert.deepEqual(result.unknownInputs, []);
        const names = sliceDir === BASE
            ? ["Prusa MK4S 0.4 nozzle", "0.20mm SPEED @MK4S 0.4", "Generic PETG @Prusa MK4S"]
            : ["Bambu Lab H2D 0.4 nozzle", "0.20mm Standard @BBL H2D", "Bambu PETG HF @BBL H2D 0.4 nozzle"];
        const { printer, process, filaments } = result.sides.a;
        assert.deepEqual([printer, process, ...filaments], names);
        const art = await readSliceArtifact(candidate);
        assert.deepEqual(sliceOverview(art).presets.map((p) => p.used), names);
        const missing = sliceOverview({ ...art, config: null });
        assert.deepEqual(missing.presets.map((p) => p.requested), names);
        assert.ok(missing.presets.every((p) => !p.used));
        assert.equal(result.comparability.controlled, false);
        assert.equal(result.settings.effect.status, "unavailable");
        const saved = JSON.parse(readFileSync(path.join(workspace, result.report.path)));
        assert.deepEqual(saved.comparability, result.comparability);
        assert.notEqual(saved.baseline.models[0].sha256, saved.candidate.models[0].sha256);
    }
});

test("preset captions preserve custom names and filament slot order without inventing missing parents", async () => {
    const { sliceInputs } = await import("../com.github.copilot/extensions/print-review/lib/inputs.mjs");
    const inputs = sliceInputs({ profiles: {
        machine: { name: "print-review machine" },
        process: { name: "Slow first layer", inherits: "Standard" },
        filaments: [{ name: "print-review filament 1", inherits: "PETG" }, { name: "print-review filament 2", inherits: "PLA" }],
    } });
    assert.equal(inputs.printer, null);
    assert.equal(inputs.process, "Slow first layer");
    assert.deepEqual(inputs.filaments, ["PETG", "PLA"]);
});

test("different models with mixed, missing or contradictory inputs identify the failing check", async (t) => {
    const { copy, ctx } = setup(t);
    const cases = [
        [/overrides: wall_loops/, (j) => { j.overrides.wall_loops = "2"; }],
        [/version missing/, (j) => { delete j.engine.version; }],
        [/G-code hash missing/, (j) => { delete j.gcode.sha256; }],
        [/Placement missing/, (j) => { delete j.placement.bedToModel; }],
        [/Overrides not recorded/, (j) => { delete j.overrides; }],
        [/position on the bed differs/, (j) => {
            j.placement.modelToBed[3] += 1;
            for (let i = 0; i < 3; i++) j.placement.bedToModel[i * 4 + 3] -= j.placement.bedToModel[i * 4];
        }],
        [/preset hashes incomplete/i, (j) => { j.profiles.machine.sha256 = "b".repeat(64); }],
        [/process preset mismatch/i, (j) => { j.profiles.process.name = "Wrong"; }],
        [/settings block incomplete/i, null, (s) => s.replace("; CONFIG_BLOCK_END", "")],
        [/settings block incomplete/i, null, (s) => s.replace("; CONFIG_BLOCK_END", "; wall_loops =\n; incomplete\n; CONFIG_BLOCK_END")],
        [/conflicting values for wall_loops/i, null, (s) => s.replace("; CONFIG_BLOCK_END", "; wall_loops = 5\n; CONFIG_BLOCK_END")],
        [/effective settings: extra_key/, null, (s) => s.replace("; CONFIG_BLOCK_END", "; extra_key = 3\n; CONFIG_BLOCK_END")],
    ];
    for (const [index, [reason, edit, transform]] of cases.entries()) {
        const dir = copy(BASE, `revision-${index}`, (job, dir) => {
            revision(job, dir, transform);
            edit?.(job);
        });
        const r = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: dir } }, ctx);
        assert.equal(r.comparability.kind, "uncontrolled", reason.source);
        assert.match(r.comparability.reasons.join("; "), reason);
        assert.equal(r.settings.effect.status, "unavailable");
    }
});

test("local design controls compare verified targets and requests, not modifier names or global config alone", async (t) => {
    const { copy, ctx } = setup(t);
    const { recordModifier } = await import("../com.github.copilot/extensions/print-review/lib/modifiers.mjs");
    const band = (id, fromMm, requested, verified = true) => ({ sliceDir: copy(BASE, id, (job, dir) => {
        if (!id.startsWith("original")) revision(job, dir);
        job.engine.id = "orca";
        const evidence = Object.fromEntries(Object.keys(requested).map((key) => [key, { supported: true, status: "supported" }]));
        recordModifier(job, { version: 1, id, kind: "settings", frame: "print", target: { shape: "height", fromMm, toMm: 8 },
            heightRangeMm: [fromMm, 8], requested, overrides: { layer_height: "0.2", ...requested }, meshSha256: null,
            evidence: verified ? evidence : {} }, "fixture");
    }) });
    const walls = { wall_loops: "2" };
    const baseline = band("original", 4, walls);
    const matched = await compareSlices({ baseline, candidate: band("renamed", 4, walls) }, ctx);
    assert.equal(matched.comparability.designControlled, true);
    assert.deepEqual(matched.changedInputs, ["geometry"]);
    const local = await compareSlices({ baseline: band("original-three", 5, { wall_loops: "3" }),
        candidate: band("four", 5, { wall_loops: "4" }) }, ctx);
    assert.deepEqual(local.changedInputs, ["geometry", "local settings"]);
    assert.equal(local.changeLabel, "Geometry + Print Z 5–8 mm · Local walls 3 → 4");
    assert.equal(local.sides.a.profile, local.sides.b.profile);
    const moved = await compareSlices({ baseline, candidate: band("shifted", 5, walls) }, ctx);
    assert.deepEqual(moved.changedInputs, ["geometry", "region"]);
    for (const candidate of [band("moved", 5, walls), band("changed", 4, { wall_loops: "3" }),
        band("explicit", 4, { ...walls, layer_height: "0.2" }), band("missing", 4, walls, false), { sliceDir: copy(BASE, "removed", revision) }]) {
        const result = await compareSlices({ baseline, candidate }, ctx);
        assert.equal(result.comparability.kind, "uncontrolled");
        assert.match(result.comparability.reasons.join(), /local settings/i);
    }
    const wrongHeight = { layer_height: "0.1" };
    const contradicted = await compareSlices({ baseline: band("original-short", 4, wrongHeight), candidate: band("short", 4, wrongHeight) }, ctx);
    assert.equal(contradicted.comparability.designControlled, false);
    assert.match(contradicted.comparability.reasons.join(), /Local layer height mismatch/);
});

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
    assert.ok(!sameValue(normalizeValue("small_perimeter_speed", "30%"), normalizeValue("small_perimeter_speed", "30,30")));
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
    const process = sliceOverview(await readSliceArtifact(dir)).presets[1];
    assert.deepEqual([process.requested, process.used, process.status], ["0.12mm DETAIL @MK4S 0.4", "0.20mm SPEED @MK4S 0.4", "mismatch"]);
    assert.equal(process.usedId, "print-review process");
});

test("a global wall change keeps both version names and the independent geometry change", async (t) => {
    const { copy, ctx } = setup(t);
    const baseline = copy(BASE, "original", (job) => {
        job.inputs[0].label = "Original";
        job.overrides.wall_loops = "2";
    });
    const candidate = copy(BASE, "smaller", (job, dir) => {
        job.inputs[0].label = "Smaller cavity";
        job.overrides.wall_loops = "4";
        revision(job, dir, (s) => s.replace("; wall_loops = 2", "; wall_loops = 4"));
    });
    const r = await compareSlices({ baseline: { sliceDir: baseline }, candidate: { sliceDir: candidate } }, ctx);
    assert.deepEqual(Object.values(r.sides).map((s) => [s.version, s.profile]), [["Original", "Walls 2"], ["Smaller cavity", "Walls 4"]]);
    assert.deepEqual(r.changedInputs, ["geometry", "global settings"]);
    assert.equal(r.changeLabel, "Geometry + global walls 2 → 4");
});

test("compare_slices of a slice with itself is identical output with zero deltas", async (t) => {
    const { ctx } = setup(t);
    const r = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: BASE } }, ctx);
    assert.equal(r.comparability.kind, "identical output");
    assert.equal(r.settings.effect.status, "unavailable");
    assert.equal(r.settings.count, 0);
    for (const [name, m] of Object.entries(r.totals)) assert.equal(m.delta, 0, name);
    assert.equal(r.totals.filamentChanges.percent, null, "a zero baseline has no percentage change");
    assert.match(r.totals.filamentChanges.percentNote, /baseline is zero/);
    assert.equal(r.layers.compared, true);
    assert.equal(r.layers.changedLayers, 0);
});

test("Studio mesh vs modifier compares the active filament without hiding real changes", async (t) => {
    const { copy, ctx } = setup(t);
    const { recordModifier } = await import("../com.github.copilot/extensions/print-review/lib/modifiers.mjs");
    const sliceDir = "fixtures/slices/h2d-cube-10mm-bambu";
    const project = (name, changed = false) => copy(sliceDir, name, (job, dir) => {
        const file = path.join(dir, job.gcode.file);
        const gcode = readFileSync(file, "utf8")
            .replace("; filament_dev_ams_drying_ams_limitations = 1", "; filament_dev_ams_drying_ams_limitations = 1;0;2;3")
            .replace("; filament_dev_ams_drying_temperature = 65", `; filament_dev_ams_drying_temperature = ${changed ? 60 : 65},65,55,55`)
            .replace("; flush_multiplier = 1", `; flush_multiplier = 1,${changed ? 2 : 1}`)
            .replace("; flush_multiplier_fast = 1.2", "; flush_multiplier_fast = 1.2,1.2")
            .replace(/; flush_volumes_matrix = .*/, "; flush_volumes_matrix = 0,0");
        writeFileSync(file, gcode);
        job.gcode.sha256 = sha(gcode);
        job.gcode.bytes = Buffer.byteLength(gcode);
        if (changed) job.overrides.flush_volumes_matrix = "0,0";
        const overrides = { layer_height: "0.1" };
        recordModifier(job, { version: 1, id: "band", kind: "settings", frame: "print", target: { shape: "height", fromMm: 4, toMm: 8 },
            heightRangeMm: [4, 8], requested: overrides, overrides, meshSha256: null }, "fixture");
    });
    const mesh = { sliceDir }, native = { sliceDir: project("native") };
    for (const [baseline, candidate] of [[mesh, native], [native, mesh]]) {
        const result = await compareSlices({ baseline, candidate }, ctx);
        assert.deepEqual(result.settings.changes, []);
        assert.equal(result.settings.requestedChanges[0].key, "modifiers");
    }
    const edits = await compareSlices({ baseline: mesh, candidate: { sliceDir: project("edited", true) } }, ctx);
    assert.deepEqual(edits.settings.changes.map((c) => c.key).sort(),
        ["filament_dev_ams_drying_temperature", "flush_multiplier", "flush_volumes_matrix"]);
});

test("an accepted override can leave commands unchanged; a fan command still counts even with identical moves", async (t) => {
    const { copy, ctx } = setup(t);
    const compare = (name, command, request = "3") => {
        const dir = copy(BASE, name, (job, folder) => {
            job.overrides = { wall_loops: request };
            const file = path.join(folder, "plate_1.gcode");
            const gcode = readFileSync(file, "utf8").replace("; wall_loops = 2", "; wall_loops = 3") + `\n${command} ; comment\n`;
            writeFileSync(file, gcode);
            job.gcode.sha256 = sha(gcode);
            job.gcode.bytes = Buffer.byteLength(gcode);
        });
        return compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: dir } }, ctx);
    };
    const unchanged = await compare("comment", "");
    assert.equal(unchanged.settings.effect.status, "commands unchanged");
    assert.match(unchanged.settings.effect.note, /excluding comments and blank lines/);
    assert.equal((await compare("fan", "M106 S140")).settings.effect.status, "commands changed");
    assert.equal((await compare("mismatch", "", "4")).settings.effect.status, "unavailable");
});

test("compare_slices shows a wall and infill change as setting and output deltas", async (t) => {
    const { ctx, workspace } = setup(t);
    const r = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: WALLS } }, ctx);
    assert.equal(r.comparability.kind, "controlled settings comparison");
    assert.deepEqual(r.changedInputs, ["global settings"]);
    assert.deepEqual(r.comparability.reasons, []);
    assert.equal(r.settings.effect.status, "commands changed");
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
    // The slice has no support: statistics.json lists no support feature and the G-code has no such extrusion, so zero.
    assert.equal(r.accounting.supportBaseWeightG.delta, 0);
    assert.equal(r.accounting.supportInterfaceWeightG.delta, 0);
    assert.equal(r.accounting.supportInterfaceWeightG.source, "statistics.json features (support interface)");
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
    assert.deepEqual(r.layers.firstMismatch, { index: 1, baseline: { zMm: 0.4, heightMm: 0.2 }, candidate: { zMm: 0.45, heightMm: 0.25 } });
    assert.match(r.layers.reason, /baseline 50 layers.*candidate 40 layers.*first difference at layer 1: z 0\.4 mm vs z 0\.45 mm/);
    assert.equal(r.layers.largestFilamentChanges, undefined);
    assert.equal(r.totals.layers.delta, -10);
});

test("changed line types still count when the layer totals cancel", async (t) => {
    const { copy, ctx, workspace } = setup(t);
    const dir = copy(BASE, "role-only", (job, dir) => revision(job, dir, (s) => s.replaceAll(";TYPE:Outer wall", ";TYPE:Gap infill")));
    const baseline = { sliceDir: BASE }, candidate = { sliceDir: dir };
    const r = await compareSlices({ baseline, candidate }, ctx);
    assert.equal(r.roles.outer_wall.change, "removed");
    assert.equal(r.roles.gap_fill.change, "added");
    assert.equal(r.roles.gap_fill.filamentMm.delta, -r.roles.outer_wall.filamentMm.delta);
    assert.equal(r.layers.changedAmounts, 50);
    assert.equal(r.layers.firstChange.index, 0);
    assert.equal(r.layers.firstChange.pathMm.delta, 0);
    assert.equal(r.layers.firstChange.filamentMm.delta, 0);
    assert.equal(r.layers.all, undefined);
    const { layers } = JSON.parse(readFileSync(path.join(workspace, r.report.path)));
    const last = layers.all.at(-1);
    const stats = (await readSliceArtifact(dir)).tp.layerStats(last.index);
    assert.equal(last.roles.gap_fill.pathMm.delta, stats.roles.gap_fill.pathMm);
    assert.equal(last.roles.outer_wall.filamentMm.delta, -stats.roles.gap_fill.filamentMm);
    const reverse = await compareSlices({ baseline: candidate, candidate: baseline }, ctx);
    assert.equal(reverse.layers.firstChange.roles.gap_fill.change, "removed");
    assert.equal(reverse.layers.firstChange.roles.outer_wall.change, "added");
});

test("the first thickness or length mismatch suppresses pairing independently of design control", async (t) => {
    const { copy, ctx } = setup(t);
    const thicker = copy(BASE, "thicker", (job, dir) => revision(job, dir, (s) => s.replace(";HEIGHT:0.2", ";HEIGHT:0.3")));
    const shorter = copy(BASE, "shorter", (job, dir) => revision(job, dir, (s) =>
        s.replace("total layer number: 50", "total layer number: 49").replace("total layers count = 50", "total layers count = 49")
            .replace(/;LAYER_CHANGE\n;Z:10\n[\s\S]*?; CONFIG_BLOCK_START/, "; CONFIG_BLOCK_START")));
    for (const sliceDir of [thicker, shorter]) {
        const r = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir } }, ctx);
        assert.equal(r.comparability.designControlled, true, r.comparability.reasons.join());
        assert.equal(r.layers.compared, false);
        assert.equal(r.layers.firstChange, undefined);
        assert.equal(r.layers.firstMismatch.index, sliceDir === thicker ? 0 : 49);
        assert.deepEqual(r.layers.firstMismatch.candidate, sliceDir === thicker ? { zMm: 0.2, heightMm: 0.3 } : null);
        assert.ok(Number.isFinite(r.roles.outer_wall.pathMm.delta));
    }
});

test("compare_slices does not call a different placement or unknown model a controlled comparison", async (t) => {
    const { copy, ctx } = setup(t);
    const moved = copy(WALLS, "moved", (job) => {
        job.profiles.process.inherits = "0.12mm DETAIL @MK4S 0.4";
        // 5 mm further along bed X; the inverse moves by the rotated offset.
        const m = job.placement.modelToBed;
        m[3] += 5;
        for (let i = 0; i < 3; i++) job.placement.bedToModel[i * 4 + 3] -= 5 * m[i];
    });
    const r = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: moved } }, ctx);
    assert.equal(r.comparability.kind, "pose comparison");
    assert.deepEqual(r.changedInputs, ["placement", "process", "global settings"]);
    assert.equal(r.changeLabel, "Bed position + process + global settings");
    assert.match(r.comparability.reasons.join(), /position on the bed differs/);
    assert.equal(r.settings.effect.status, "unavailable");
    assert.equal(r.comparability.controlled, false);
    assert.equal(r.comparability.checks.find((c) => c.name === "placement").status, "different");

    const tilted = copy(BASE, "tilted", (job) => {
        job.placement.modelToBed = [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1];
        job.placement.bedToModel = [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1];
    });
    const sameOutput = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: tilted } }, ctx);
    assert.equal(sameOutput.comparability.kind, "pose comparison");
    assert.match(sameOutput.comparability.reasons.join(), /orientation differs/);

    const otherModel = copy(BASE, "other-model", (job) => { job.inputs[0].sha256 = "1".repeat(64); });
    const identical = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: otherModel } }, ctx);
    assert.equal(identical.comparability.kind, "identical output");
    assert.equal(identical.comparability.designControlled, true);
    assert.deepEqual(identical.changedInputs, ["geometry"]);
    assert.equal(identical.comparability.controlled, false, "identical paths do not prove that the geometry was held constant");

    const anonymous = copy(WALLS, "anonymous", (job) => { delete job.inputs[0].sha256; });
    const u = await compareSlices({ baseline: { sliceDir: BASE }, candidate: { sliceDir: anonymous } }, ctx);
    assert.equal(u.comparability.kind, "uncontrolled");
    assert.ok(u.unknownInputs.includes("geometry"));
    assert.ok(!u.changedInputs.includes("geometry"));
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
            feature_type_times: { "Outer wall": 40.25, "Sparse infill": 30, Flush: 4, Travel: 5, "Internal solid infill": 10, "Skirt/brim": 8 },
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

    const art = await readSliceArtifact(dir);
    const overview = sliceOverview(art);
    assert.deepEqual(Object.fromEntries(overview.featureTimes.map((f) => [f.name, f.role])), {
        "Outer wall": "outer_wall", "Sparse infill": "sparse_infill", Flush: null, Travel: "travel", "Internal solid infill": "solid_infill", "Skirt/brim": null,
    });
    assert.equal(overview.estimates.printTimeS.value, 95.5);
    const m = metricsOf(art);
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

// ---------- Support accounting on synthetic slices ----------
// Two layers; per layer 2 mm of outer wall and, with support, 3 mm of Support and 1.5 mm of Support interface (on
// tool 2 when two tools are loaded), each 10 mm of path. Filament is 1.75 mm; PLA 1.24 and PETG 1.27 g/cm3.

const AREA = Math.PI * (1.75 / 2) ** 2;
const mm3 = (mm) => Math.round(mm * AREA * 1e4) / 1e4;
const grams = (mm, density) => Math.round(((mm * AREA) / 1000) * density * 1e5) / 1e5;

function supportGcode({ tools = 1, support = true, interfaceLayers = true, enabled = support, density = true, diameter = true } = {}) {
    const lines = ["; generated by OrcaSlicer 2.5.3 on 2026-01-01", "M83", "G1 X5 Y5 F3000"];
    if (tools > 1) lines.push("T0 H-1");
    for (let i = 1; i <= 2; i++) {
        lines.push("; CHANGE_LAYER", `; Z_HEIGHT: ${(i * 0.2).toFixed(1)}`, "; LAYER_HEIGHT: 0.2", `G1 Z${(i * 0.2).toFixed(1)} F600`,
            "; FEATURE: Outer wall", "; LINE_WIDTH: 0.42", "G1 X10 Y0 F1200", "G1 X20 Y0 E2");
        if (support) lines.push("; FEATURE: Support", "G1 X20 Y10 E3");
        if (support && interfaceLayers) {
            lines.push("; FEATURE: Support interface");
            if (tools > 1) lines.push("T1 H-1");
            lines.push("G1 X30 Y10 E1.5");
            if (tools > 1) lines.push("T0 H-1");
        }
    }
    lines.push("; CONFIG_BLOCK_START", `; enable_support = ${enabled ? 1 : 0}`, "; support_type = normal(auto)", "; raft_layers = 0",
        "; support_interface_top_layers = 2", "; support_interface_bottom_layers = 0", "; support_filament = 0", `; support_interface_filament = ${tools > 1 ? 2 : 0}`,
        tools > 1 ? "; filament_type = PLA;PETG" : "; filament_type = PLA");
    if (diameter) lines.push(tools > 1 ? "; filament_diameter = 1.75,1.75" : "; filament_diameter = 1.75");
    if (density) lines.push(tools > 1 ? "; filament_density = 1.24,1.27" : "; filament_density = 1.24");
    lines.push("; CONFIG_BLOCK_END", "");
    return lines.join("\n");
}

const ORCA_FEATURES = {
    "Outer wall": { time: 20, volume: mm3(4), weight: 0.01 },
    Support: { time: 10, volume: 14.43, weight: 0.0179 },
    "Support interface": { time: 5, volume: 7.22, weight: 0.0092 },
};

// Replaces the cube slice's G-code and engine output; `engine` is "orca" (statistics.json), "bambu" (result.json) or "none".
function synthetic(copy, name, { engine = "orca", text, ...options } = {}) {
    const features = options.support === false ? { "Outer wall": ORCA_FEATURES["Outer wall"] } : ORCA_FEATURES;
    return copy("mk4s-cube-10mm", name, (job, dir) => {
        const gcode = Buffer.from(text ?? supportGcode(options));
        writeFileSync(path.join(dir, "plate_1.gcode"), gcode);
        job.gcode = { ...job.gcode, sha256: sha(gcode), bytes: gcode.length };
        unlinkSync(path.join(dir, "statistics.json"));
        if (engine === "orca") {
            writeFileSync(path.join(dir, "statistics.json"), JSON.stringify({ version: 1, summary: { time: 100, layer_count: 2, features, filament_changes: 0 } }));
        } else if (engine === "bambu") {
            const result = Buffer.from(JSON.stringify({ sliced_plates: [{ total_predication: 100, feature_type_times: { "Outer wall": 20, ...(options.support === false ? {} : { Support: 7.5, "Support interface": 2.5 }) } }] }));
            writeFileSync(path.join(dir, "result.json"), result);
            job.artifacts = [{ kind: "bambu-result", file: "result.json", sha256: sha(result), bytes: result.length }];
            job.engine = { ...job.engine, id: "bambu", name: "Bambu Studio" };
        }
    });
}

test("raft and draft shield are separate in settings, saved reports, comparisons and panel rows", async (t) => {
    const { copy, ctx, workspace } = setup(t);
    const plain = supportGcode({ support: false }).replace("; raft_layers = 0", "; raft_layers = 0\n; draft_shield = disabled");
    const text = plain.replace("; CHANGE_LAYER", `; CHANGE_LAYER
; Z_HEIGHT: 0.05
; LAYER_HEIGHT: 0.05
G1 Z0.05
; FEATURE: Skirt
G1 X10 E1
; FEATURE: Support
G1 X20 E2
; CHANGE_LAYER
; Z_HEIGHT: 0.1
; LAYER_HEIGHT: 0.05
G1 Z0.1
; FEATURE: Support interface
G1 X30 E3
; CHANGE_LAYER`).replace("raft_layers = 0", "raft_layers = 2").replace("draft_shield = disabled", "draft_shield = enabled");
    const baseline = { sliceDir: synthetic(copy, "plain", { text: plain, support: false }) };
    for (const engine of ["orca", "bambu"]) {
        const candidate = { sliceDir: synthetic(copy, engine, { text, engine }) };
        const result = await inspectSettings(candidate, ctx);
        assert.equal(result.support.total.moves, 0);
        assert.equal(result.support.observation.status, "consistent");
        assert.match(result.support.observation.note, /raft lines are counted separately/);
        assert.equal(result.support.roles.support.estimate.timeS.value, null);
        const roles = result.auxiliary.roles;
        assert.equal(roles.raft.observed.filamentMm.value, 5);
        assert.equal(roles.raft.observed.weightG.value, grams(5, 1.24));
        assert.equal(roles.draft_shield.observed.filamentMm.value, 1);
        assert.equal(roles.draft_shield.estimate.weightG.value, null);
        assert.equal(roles.raft.estimate.weightG.value, null);
        assert.deepEqual(JSON.parse(readFileSync(path.join(workspace, result.report.path))).auxiliary, result.auxiliary);
        const comparison = await compareSlices({ baseline, candidate }, ctx);
        assert.equal(comparison.support.total.observed.filamentMm.delta, 0);
        assert.equal(comparison.accounting.supportBaseWeightG.status, "unavailable");
        assert.equal(comparison.accounting.supportInterfaceWeightG.status, "unavailable");
        assert.equal(comparison.auxiliary.roles.raft.observed.filamentMm.delta, 5);
        assert.equal(comparison.auxiliary.roles.draft_shield.observed.filamentMm.delta, 1);
        assert.deepEqual(JSON.parse(readFileSync(path.join(workspace, comparison.report.path))).auxiliary, comparison.auxiliary);
        const overview = sliceOverview(await readSliceArtifact(candidate.sliceDir));
        assert.ok(!("measured" in overview));
        assert.equal(overview.support, undefined);
        assert.deepEqual(overview.auxiliary.rows.map((r) => r.role), ["raft", "draft_shield"]);
        assert.deepEqual(compareDetail(comparison).auxiliary.rows.map((r) => [r.role, r.a, r.b]),
            [["raft", 0, grams(5, 1.24)], ["draft_shield", 0, grams(1, 1.24)]]);
    }
    const uncertain = { sliceDir: synthetic(copy, "uncertain", { text: text.replace("raft_layers = 2", "raft_layers = 3").replace("draft_shield = enabled", "draft_shield = unknown") }) };
    const r = await compareSlices({ baseline, candidate: uncertain }, ctx);
    assert.equal(r.support.observation.candidate.status, "unknown");
    assert.equal(r.support.total.observed.weightG.status, "unavailable");
    assert.equal(r.support.roles.support.moves.delta, null);
    assert.equal(r.roles.support.filamentMm.status, "unavailable");
    assert.equal(r.auxiliary.roles.raft.observed.weightG.status, "unavailable");
    assert.equal(r.auxiliary.roles.draft_shield.observed.filamentMm.status, "unavailable");
});

test("slot evidence combines estimates by ID with observed roles and keeps zero, absent and unreported amounts distinct", async (t) => {
    const { copy } = setup(t);
    const text = `; total filament length [mm] : 11,4\n${supportGcode({ tools: 2 }).replace("; CONFIG_BLOCK_END",
        "; filament_map = 1,1\n; filament_settings_id = \"Body\";\"Face\"\n; CONFIG_BLOCK_END")}`;
    const art = await readSliceArtifact(synthetic(copy, "shared", { text }));
    art.job.profiles.filaments = [{ name: "Body" }, { name: "Face" }];
    const stats = { summary: { filament_changes: 0, filaments: [{ id: 2, weight: 0.02, length: 5, flush: { weight: 0 } }, { id: 1, weight: 0.04, length: 12 }] } };
    const result = { sliced_plates: [{ filaments: [{ id: 1, total_used_g: 0.04 }, { id: 2, total_used_g: 0.02 }] }] };
    for (const raw of [{ statistics: stats }, { bambuResult: result }, {}]) {
        const { materials, totals, tools } = metricsOf({ ...art, raw });
        const [body, face] = materials;
        assert.deepEqual(materials.map((m) => [m.index, m.preset, m.nozzle]), [[1, "Body", 1], [2, "Face", 1]]);
        assert.equal(body.observed.support.filamentMm, 6);
        assert.equal(face.observed.support_interface.weightG, grams(3, 1.27));
        assert.equal(face.lengthMm, raw.statistics ? 5 : 4);
        assert.equal(face.weightG, raw.statistics || raw.bambuResult ? 0.02 : null);
        assert.equal(face.flushWeightG, raw.statistics ? 0 : null);
        assert.equal(face.purgeWeightG, null);
        assert.equal(totals.filamentChanges.value, raw.statistics ? 0 : null);
        assert.deepEqual(tools.events.map((e) => e.to), [1, 0, 1, 0]);
    }
    const sparse = await readSliceArtifact(synthetic(copy, "sparse", {
        text: text.replace("length [mm] : 11,4", "length [mm] : 4\n; filament: 2"),
    }));
    const { materials } = metricsOf({ ...sparse, job: art.job, raw: {} });
    assert.deepEqual(materials.map((m) => m.lengthMm), [null, 4]);
    const imported = await readSliceArtifact(synthetic(copy, "high-tool", { text: supportGcode({ tools: 2 }).replaceAll("T1 H-1", "T63 H-1") }));
    const high = metricsOf({ ...imported, raw: {} }).materials.at(-1);
    assert.equal(high.index, 64);
    assert.equal(high.observed.support_interface.filamentMm, 3);
});

test("compatible cross-engine slot weights use both headers without matching distinct preset hashes", async (t) => {
    const { copy, ctx } = setup(t);
    const job = (name, engine, weights, face = "Face") => {
        const text = `; filament used [g] = ${weights}\n${supportGcode({ tools: 2 }).replace("; CONFIG_BLOCK_END",
            `; filament_settings_id = "Body";"${face}"\n; CONFIG_BLOCK_END`)}`;
        const sliceDir = synthetic(copy, name, { engine, text });
        const file = path.join(sliceDir, "job.json");
        const job = JSON.parse(readFileSync(file, "utf8"));
        job.profiles.filaments = ["Body", face].map(name => ({ name, sha256: sha(engine + name) }));
        writeFileSync(file, JSON.stringify(job));
        return { sliceDir };
    };
    const baseline = job("a", "bambu", "6.18,0.27");
    const candidate = job("b", "orca", "6.16,0.19");
    const report = await compareSlices({ baseline, candidate }, ctx);
    assert.deepEqual(report.materials.map(r => r.status), ["unmatched", "unmatched"]);
    const weights = compareDetail(report).filaments;
    assert.deepEqual(weights.map(r => [r.index, r.a, r.b, r.delta, r.source]), [
        [1, 6.18, 6.16, -0.02, "G-code header"], [2, 0.27, 0.19, -0.08, "G-code header"],
    ]);
    const changed = job("changed", "orca", "6.16,0", "Other");
    const row = compareDetail(await compareSlices({ baseline, candidate: changed }, ctx)).filaments[1];
    assert.deepEqual([row.a, row.b, row.delta], [0.27, 0, null]);
    assert.match(row.reason, /presets differ/);
    const sparse = job("sparse-a", "bambu", "0.27\n; filament: 2");
    const partial = compareDetail(await compareSlices({ baseline: sparse, candidate }, ctx)).filaments;
    assert.deepEqual(partial.map(r => [r.a, r.b, r.delta]), [[null, 6.16, null], [0.27, 0.19, -0.08]]);
    assert.match(partial[0].reason, /baseline: G-code header/);
    const same = compareDetail(await compareSlices({ baseline: candidate, candidate }, ctx)).filaments;
    assert.deepEqual(same.map(r => r.delta), [0, 0]);
});

test("support accounting: support and interface are counted from the toolpath per tool and kept apart from the slicer's estimate", async (t) => {
    const { copy, ctx } = setup(t);
    const r = await inspectSettings({ sliceDir: synthetic(copy, "two-tools", { tools: 2 }) }, ctx);
    const s = r.support;
    assert.deepEqual([s.settings.enabled, s.settings.type, s.settings.interfaceFilament, s.settings.raftLayers], [true, "normal(auto)", 2, 0]);
    assert.equal(s.observation.status, "consistent");
    const base = s.roles.support, face = s.roles.support_interface;
    assert.deepEqual([base.observed.moves, base.observed.filamentMm.value, face.observed.moves, face.observed.filamentMm.value], [2, 6, 2, 3]);
    assert.equal(base.observed.volumeMm3.value, mm3(6));
    assert.equal(base.observed.weightG.value, grams(6, 1.24), "support is on tool 1 (PLA)");
    assert.equal(face.observed.weightG.value, grams(3, 1.27), "the interface is on tool 2 (PETG)");
    assert.deepEqual(face.byTool.map((x) => [x.tool, x.material, x.filamentMm]), [[1, "PETG", 3]]);
    assert.deepEqual(base.byTool.map((x) => [x.tool, x.material]), [[0, "PLA"]]);
    // The total adds the observed roles only, never the slicer's figures on top.
    assert.equal(s.total.filamentMm.value, 9);
    assert.equal(s.total.weightG.value, Math.round((grams(6, 1.24) + grams(3, 1.27)) * 1e5) / 1e5);
    assert.equal(s.roles.support_transition.observed.filamentMm.value, 0);
    // The estimate is the slicer's own figure, labelled as such, and the derived volume is checked against it.
    assert.deepEqual([base.estimate.timeS.value, base.estimate.weightG.value, face.estimate.timeS.value], [10, 0.0179, 5]);
    assert.equal(base.estimate.weightG.source, "statistics.json features (support)");
    assert.ok(Math.abs(base.volumeCrossCheck.relativeDifference) < 0.001);
    // Zero is only claimed when the statistics list no such feature and the toolpath has no such extrusion.
    assert.equal(s.roles.support_transition.estimate.weightG.value, 0);
    assert.equal(r.support.roles.support.observed.filamentMm.source, "counted from G-code extrusion moves");
});

test("support accounting: no support is a counted zero, an unlisted engine figure is unavailable, a missing config value is unavailable", async (t) => {
    const { copy, ctx } = setup(t);
    const off = (await inspectSettings({ sliceDir: synthetic(copy, "off", { support: false }) }, ctx)).support;
    assert.equal(off.observation.status, "consistent");
    assert.equal(off.roles.support.observed.filamentMm.value, 0);
    assert.equal(off.roles.support.observed.weightG.value, 0);
    assert.equal(off.roles.support.estimate.weightG.value, 0);

    // Bambu Studio reports time per feature type only: time is a reported value, material is unavailable.
    const bambu = (await inspectSettings({ sliceDir: synthetic(copy, "bambu", { engine: "bambu" }) }, ctx)).support;
    assert.equal(bambu.roles.support.estimate.timeS.value, 7.5);
    assert.equal(bambu.roles.support.estimate.weightG.value, null);
    assert.match(bambu.roles.support.estimate.weightG.reason, /time per feature type, not material/);
    assert.equal(bambu.roles.support.observed.weightG.value, grams(6, 1.24), "the G-code still gives the mass");

    const plain = (await inspectSettings({ sliceDir: synthetic(copy, "plain", { engine: "none" }) }, ctx)).support;
    assert.equal(plain.roles.support.estimate.timeS.value, null);
    assert.match(plain.roles.support.estimate.timeS.reason, /no engine output/);
    assert.equal(plain.roles.support.observed.filamentMm.value, 6);

    const noDensity = (await inspectSettings({ sliceDir: synthetic(copy, "no-density", { density: false }) }, ctx)).support;
    assert.equal(noDensity.roles.support.observed.volumeMm3.value, mm3(6));
    assert.equal(noDensity.roles.support.observed.weightG.value, null);
    assert.match(noDensity.roles.support.observed.weightG.reason, /no filament_density for tool 0/);
    const noDiameter = (await inspectSettings({ sliceDir: synthetic(copy, "no-diameter", { diameter: false }) }, ctx)).support;
    assert.equal(noDiameter.roles.support.observed.volumeMm3.value, null);
    assert.equal(noDiameter.roles.support.observed.filamentMm.value, 6, "length needs no config");
});

test("support observation reports what the toolpath shows next to the setting, without calling absence a failure", async (t) => {
    const { copy, ctx } = setup(t);
    const view = async (name, options) => (await inspectSettings({ sliceDir: synthetic(copy, name, options) }, ctx)).support;
    const none = await view("enabled-none", { support: false, enabled: true });
    assert.equal(none.observation.status, "none observed");
    assert.match(none.observation.note, /may need none/);
    const extra = await view("off-but-present", { support: true, enabled: false });
    assert.equal(extra.observation.status, "present although off");
    const noInterface = await view("no-interface", { interfaceLayers: false });
    assert.equal(noInterface.observation.status, "consistent");
    assert.match(noInterface.observation.interface, /requested but none were found/);
});

test("compare_slices reports support deltas by role from the toolpath and, separately, from the engine's estimate", async (t) => {
    const { copy, ctx } = setup(t);
    const off = synthetic(copy, "cmp-off", { support: false });
    const on = synthetic(copy, "cmp-on", { support: true });
    const r = await compareSlices({ baseline: { sliceDir: off }, candidate: { sliceDir: on } }, ctx);
    const base = r.support.roles.support;
    assert.deepEqual([base.moves.delta, base.observed.filamentMm.delta, base.observed.weightG.delta], [2, 6, grams(6, 1.24)]);
    assert.equal(base.observed.filamentMm.percent, null);
    assert.match(base.observed.filamentMm.percentNote, /baseline is zero/);
    assert.deepEqual([base.estimate.timeS.baseline, base.estimate.timeS.candidate, base.estimate.timeS.delta], [0, 10, 10], "a zero and a listed value are the same metric");
    assert.equal(r.support.roles.support_interface.observed.filamentMm.delta, 3);
    assert.equal(r.support.total.observed.filamentMm.delta, 9);
    assert.equal(r.support.settings.baseline.enabled, false);
    assert.equal(r.support.settings.candidate.enabled, true);
    assert.equal(r.accounting.supportBaseWeightG.delta, 0.0179);
    assert.equal(r.accounting.supportInterfaceWeightG.delta, 0.0092);
    assert.equal(r.layers.compared, true);

    // Across engines the estimates come from different sources, so they are unavailable; the toolpath deltas are not.
    const bambu = synthetic(copy, "cmp-bambu", { engine: "bambu" });
    const x = await compareSlices({ baseline: { sliceDir: on }, candidate: { sliceDir: bambu } }, ctx);
    assert.equal(x.support.roles.support.observed.filamentMm.delta, 0);
    assert.equal(x.support.roles.support.estimate.timeS.status, "unavailable");
    assert.match(x.support.roles.support.estimate.timeS.reason, /different sources/);
    // Bambu Studio on both sides: the estimated time compares, the material the engine does not report stays unavailable.
    const bambuOff = synthetic(copy, "cmp-bambu-off", { engine: "bambu", support: false });
    const y = await compareSlices({ baseline: { sliceDir: bambuOff }, candidate: { sliceDir: bambu } }, ctx);
    assert.equal(y.support.roles.support.estimate.timeS.delta, 7.5);
    assert.equal(y.support.roles.support.estimate.weightG.status, "unavailable");
});

test("the panel's support rows list the line types either side extrudes, in grams counted from the G-code", async (t) => {
    const { copy, ctx } = setup(t);
    const off = synthetic(copy, "ui-off", { support: false });
    const on = synthetic(copy, "ui-on", { support: true });
    const noInterface = synthetic(copy, "ui-no-interface", { support: true, interfaceLayers: false });
    const detail = async (a, b) => compareDetail(await compareSlices({ baseline: { sliceDir: a }, candidate: { sliceDir: b } }, ctx));

    const d = (await detail(off, on)).support;
    assert.deepEqual(d.rows.map((r) => r.role), ["support", "support_interface"], "transition has no lines on either side, so it is not listed");
    assert.deepEqual([d.rows[0].a, d.rows[0].b, d.rows[0].delta], [0, grams(6, 1.24), grams(6, 1.24)]);
    assert.equal(d.total.b, grams(9, 1.24));
    // A line type present only on the other side is still a row, and reversing A and B reverses the sign.
    const r = (await detail(on, off)).support;
    assert.deepEqual(r.rows.map((x) => [x.role, x.a, x.b]), [["support", grams(6, 1.24), 0], ["support_interface", grams(3, 1.24), 0]]);
    assert.ok(Math.abs(r.rows[1].delta + grams(3, 1.24)) < 1e-4 && r.rows[1].delta < 0);
    assert.deepEqual((await detail(noInterface, on)).support.rows.map((x) => x.role), ["support", "support_interface"]);
    assert.equal((await detail(noInterface, on)).support.rows[1].a, 0);

    assert.equal((await detail(off, off)).support, undefined, "no support lines on either side: no block");
    // Without the filament's diameter and density the grams are unavailable and say why; the rows stay.
    const bare = synthetic(copy, "ui-bare", { support: true, density: false });
    const u = (await detail(off, bare)).support;
    assert.equal(u.rows[0].b, null);
    assert.match(u.rows[0].reason, /density/);
});

test("print columns distinguish tiny nonzero amounts from zero without switching units", async () => {
    const { gramsText, filamentText } = await import("../com.github.copilot/extensions/print-review/web/review.js");
    assert.deepEqual([0, 7.4, 10, 100].map(filamentText), ["0.00 m", "<0.01 m", "0.01 m", "0.10 m"]);
    assert.deepEqual([0, 0.001, 0.29, 0.3].map(gramsText), ["0.00 g", "<0.01 g", "0.29 g", "0.30 g"]);
});

test("line material uses extrusion, not path distance, and each tool's own diameter and density", async (t) => {
    const { copy } = setup(t);
    const text = supportGcode({ tools: 2 }).replace("1.75,1.75", "1.75,2.85");
    const { lineMaterial } = sliceOverview(await readSliceArtifact(synthetic(copy, "ov-tools", { text })));
    assert.equal(lineMaterial.outer_wall.filamentMm.value, 4);
    assert.equal(lineMaterial.outer_wall.weightG.value, grams(4, 1.24));
    assert.equal(lineMaterial.support_interface.filamentMm.value, 3);
    assert.equal(lineMaterial.support_interface.weightG.value, +(3 * Math.PI * (2.85 / 2) ** 2 * 1.27 / 1000).toFixed(5));
    const bare = sliceOverview(await readSliceArtifact(synthetic(copy, "ov-unknown", { density: false })));
    assert.equal(bare.lineMaterial.outer_wall.filamentMm.value, 4);
    assert.equal(bare.lineMaterial.outer_wall.weightG.value, null);
    assert.match(bare.lineMaterial.outer_wall.weightG.reason, /density/);
});

test("the slice overview lists support grams per line type, and nothing when supports are off with no support lines", async (t) => {
    const { copy } = setup(t);
    const overview = async (dir) => sliceOverview(await readSliceArtifact(dir));
    const on = (await overview(synthetic(copy, "ov-on", { support: true }))).support;
    assert.deepEqual(on.rows.map((r) => [r.role, r.weightG]), [["support", grams(6, 1.24)], ["support_interface", grams(3, 1.24)]]);
    assert.equal(on.totalWeightG, grams(9, 1.24));
    assert.equal((await overview(synthetic(copy, "ov-off", { support: false }))).support, undefined);
    // Asked for but absent from the G-code is shown as such, not as zero grams.
    const asked = (await overview(synthetic(copy, "ov-asked", { support: false, enabled: true }))).support;
    assert.deepEqual([asked.enabled, asked.rows.length], [true, 0]);
});
