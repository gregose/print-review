// SPDX-License-Identifier: MIT
// export_project: the Bambu Studio project export and its round-trip check, against a fake Bambu Studio process.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { inflateSync } from "node:zlib";
import { binaryStl, boxTriangles, tempDir } from "./support/fixtures.mjs";
import { BAMBU_RESULT, fakeBambuApp } from "./support/bambu-fixtures.mjs";

await import("./support/register.mjs");
const lib = path.join(import.meta.dirname, "..", "com.github.copilot", "extensions", "print-review", "lib");
const { slice, exportProject, projectName } = await import(`${lib}/slicing.mjs`);
const exporter = await import(`${lib}/bambu/export.mjs`);
const projectLib = await import(`${lib}/bambu/project.mjs`);
const { readBambuProject } = projectLib;
const { readZip } = await import(`${lib}/zip.mjs`);

const A1 = { engine: "bambu", machine: "Acme A1 0.4 nozzle", process: "0.20mm Acme @BBL A1", filaments: ["Acme PETG @BBL A1 0.4 nozzle"] };

const gcodeText = ({ objectId = 8, settings = {}, move = "G1 X1 Y1 E1" } = {}) => [
    "; HEADER_BLOCK_START", "; total layer number: 100", "; max_z_height: 20.00", "; HEADER_BLOCK_END",
    "; OBJECT_ID: " + objectId, "; FEATURE: Outer wall", move, "; OBJECT_ID: " + objectId, "G1 X2 Y2 E2",
    "; CONFIG_BLOCK_START",
    ...Object.entries({ wall_loops: "3", enable_prime_tower: "1", different_settings_to_system: ";;", filament_dev_ams_drying_time: "12", ...settings })
        .map(([k, v]) => `; ${k} = ${v}`),
    "; CONFIG_BLOCK_END", "",
].join("\n");

/**
 * A fake Bambu Studio for slice, project export (`--slice 1 --export-3mf`) and the round-trip slice. The export
 * writes the input project back as the "exported" one. `roundTrip` options shape the round-trip G-code.
 */
function fakeEngine({ exportMode = "ok", roundTrip = {} } = {}) {
    const calls = [];
    const spawn = (file, args, options) => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => setImmediate(() => child.emit("close", null, "SIGKILL"));
        const argv = args.slice(args.findIndex((a) => a.endsWith("/BambuStudio")) + 1);
        const out = argv[argv.indexOf("--outputdir") + 1];
        const kind = argv.includes("--export-3mf") ? "export" : argv.includes("--load-settings") ? "slice" : "roundtrip";
        calls.push({ kind, file, args, argv, options, input: readFileSync(argv.at(-1)), datadir: readdirSync(argv[argv.indexOf("--datadir") + 1]) });
        if (kind === "export" && exportMode === "hang") return child;
        setImmediate(() => {
            if (kind === "export" && exportMode === "fail") {
                child.stdout.end("[2026-01-01 00:00:00] [error] [BambuStudio.cpp:2545 run] invalid config file, can not find suitable filament_extruder_variant\n");
                writeFileSync(path.join(out, "result.json"), JSON.stringify({ error_string: "The input model file to the slicer can not be parsed.", return_code: -6 }));
                child.emit("close", 250, null);
                return;
            }
            if (kind === "export") writeFileSync(path.join(out, "project.3mf"), readFileSync(argv.at(-1)));
            // A project load turns the prime tower off for a single filament, as Bambu Studio does, and lists that
            // change with the edits the project already lists (in the G-code's unquoted form).
            const listed = kind === "slice" ? [] : readBambuProject(readFileSync(argv.at(-1))).settings.different_settings_to_system ?? [];
            const marked = listed.map((e, i) => (i === 0 ? [e, "enable_prime_tower"].filter(Boolean).join(";") : e));
            const project = { enable_prime_tower: "0", different_settings_to_system: (marked.length ? marked : ["enable_prime_tower", "", ""]).join(";") };
            const text = kind === "roundtrip" ? gcodeText({ objectId: 1, ...roundTrip, settings: { ...project, ...roundTrip.settings } })
                : gcodeText({ settings: kind === "export" ? project : {} });
            writeFileSync(path.join(out, "plate_1.gcode"), text);
            writeFileSync(path.join(out, "result.json"), JSON.stringify(BAMBU_RESULT));
            child.emit("close", 0, null);
        });
        return child;
    };
    return { spawn, calls };
}

async function sliced(t, overrides = { wall_loops: 3, filament_map: 2, filament_map_mode: "Manual" }, orientation = {}) {
    const root = tempDir(t);
    const { engine } = fakeBambuApp(root);
    const workspace = path.join(root, "workspace");
    const model = path.join(root, "cube.stl");
    writeFileSync(model, binaryStl(boxTriangles([0, 0, 0], [20, 20, 20])));
    const verified = [];
    const ctx = { workspace, checkout: root, detect: async () => engine, verify: async (e) => { verified.push(e.path); return { ok: true }; } };
    const { spawn } = fakeEngine();
    const result = await slice({ ...A1, files: [model], overrides, placement: { ...orientation, rotateZDeg: 30, center: [100, 90] } }, { ...ctx, spawn });
    verified.length = 0;
    return { root, engine, workspace, model, ctx, verified, sliceId: result.sliceId ?? path.basename(result.artifact.folder) };
}

const pngSize = (buf) => {
    assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    const [w, h] = [buf.readUInt32BE(16), buf.readUInt32BE(20)];
    const idat = [];
    for (let at = 8; at < buf.length;) {
        const len = buf.readUInt32BE(at);
        if (buf.toString("latin1", at + 4, at + 8) === "IDAT") idat.push(buf.subarray(at + 8, at + 8 + len));
        at += 12 + len;
    }
    assert.equal(inflateSync(Buffer.concat(idat)).length, h * (1 + w * 4));
    return [w, h];
};

test("export_project reproduces a face-down pose and rejects inconsistent orientation metadata before launch", async (t) => {
    const { workspace, ctx, sliceId } = await sliced(t, undefined, { faceNormal: [1, 2, 3] });
    const { spawn, calls } = fakeEngine();
    const file = path.join(workspace, "files", "print-review", "slices", sliceId, "job.json");
    const job = JSON.parse(readFileSync(file));
    assert.equal((await exportProject({ sliceId }, { ...ctx, spawn })).verified, true);
    assert.deepEqual(readBambuProject(calls[0].input).items[0].transform, job.placement.modelToBed);
    job.placement.faceNormal = [0, 0, -1];
    writeFileSync(file, JSON.stringify(job));
    await assert.rejects(exportProject({ sliceId }, { ...ctx, spawn }), /placement can't be reproduced/);
    assert.equal(calls.length, 2);
});

test("export_project has Bambu Studio export the reviewed slice and verifies it by slicing the project alone", async (t) => {
    const { engine, workspace, ctx, verified, sliceId } = await sliced(t);
    const { spawn, calls } = fakeEngine();
    const result = await exportProject({ sliceId }, { ...ctx, spawn });
    assert.deepEqual(calls.map((c) => c.kind), ["export", "roundtrip"]);
    assert.deepEqual(verified, [engine.path, engine.path], "identity rechecked before each launch");
    const [ex, rt] = calls;
    for (const c of calls) {
        assert.equal(c.file, "/usr/bin/sandbox-exec");
        assert.match(c.args[1], /\(deny network\*\)/);
        assert.equal(c.options.shell, false);
        assert.deepEqual(c.datadir, [], "a fresh, empty datadir");
    }
    assert.deepEqual(ex.argv.slice(ex.argv.indexOf("--arrange")), ["--arrange", "0", "--ensure-on-bed", "--slice", "1", "--export-3mf", "project.3mf",
        "--outputdir", ex.argv[ex.argv.indexOf("--outputdir") + 1], "--debug", "2", ex.argv.at(-1)]);
    assert.ok(!ex.argv.some((a) => /^--(load-|wall-|filament-map)/.test(a)), "the export takes its settings from the project, none on the command line");
    assert.ok(!rt.argv.some((a) => /^--(load-|wall-|filament-map)/.test(a)), "the round trip passes no presets or settings");
    assert.notEqual(path.dirname(rt.argv.at(-1)), path.dirname(ex.argv.at(-1)), "the round trip runs in its own folders");

    // The input Bambu Studio is given: its layout, the reviewed presets and the plate's own images.
    const input = readBambuProject(ex.input);
    assert.equal(input.generator, "BambuStudio-02.09.02.62");
    assert.deepEqual([input.settings.printer_settings_id, input.settings.print_settings_id, input.settings.filament_settings_id, input.settings.from],
        ["Acme A1 0.4 nozzle", "0.20mm Acme @BBL A1", ["Acme PETG @BBL A1 0.4 nozzle"], "project"]);
    assert.deepEqual(input.settings.filament_self_index, ["1", "1"], "one entry per filament extruder variant");
    assert.equal(input.settings.inherits, undefined);
    assert.equal(input.settings.wall_loops, "3", "the override is in the project");
    assert.deepEqual(input.settings.different_settings_to_system, ["wall_loops", "", ""], "and listed as an edit of the system process");
    assert.deepEqual([input.settings.filament_map, input.settings.filament_map_mode], [["2"], "Manual"]);
    assert.deepEqual([input.plates.length, input.plates[0].filament_maps, input.plates[0].filament_map_mode], [1, "2", "Manual"]);
    const entries = readZip(ex.input);
    for (const key of ["thumbnail_file", "thumbnail_no_light_file", "top_file", "pick_file"]) assert.deepEqual(pngSize(entries.get(input.plates[0][key])()), [256, 256]);
    assert.equal(input.triangles, 12);

    assert.equal(result.verified, true);
    assert.deepEqual(result.objectLabels, [["8", "1"]]);
    assert.deepEqual(result.explained.map((d) => d.key).sort(), ["different_settings_to_system", "enable_prime_tower"]);
    assert.ok(result.checks.every((c) => c.ok), JSON.stringify(result.checks));
    assert.ok(result.checks.some((c) => c.check === "export settings") && result.checks.some((c) => c.check === "placement"));
    const dir = path.join(workspace, path.dirname(result.project));
    assert.deepEqual(readdirSync(dir).sort(), ["cube.3mf", "export.json", "roundtrip-result.json", "roundtrip.gcode"]);
    const report = JSON.parse(readFileSync(path.join(dir, "export.json"), "utf8"));
    assert.deepEqual([report.schema, report.mode, report.verified, report.slice.sliceId], ["print-review/bambu-project@1", "sandboxed", true, sliceId]);
    assert.ok(!JSON.stringify(report).includes(engine.path), "no app path in the report");
});

test("a project whose round trip changes a setting or the toolpath is kept but not verified", async (t) => {
    const { workspace, ctx, sliceId } = await sliced(t);
    for (const [roundTrip, why] of [[{ settings: { wall_loops: "2" } }, /settings \(.*1 changed/], [{ move: "G1 X1 Y1 E1.5" }, /toolpath \(first difference/]]) {
        const { spawn } = fakeEngine({ roundTrip });
        await assert.rejects(exportProject({ sliceId }, { ...ctx, spawn }), (e) => e.code === "export_unverified" && why.test(e.message));
    }
    const projects = readdirSync(path.join(workspace, "files", "print-review", "projects"));
    assert.equal(projects.length, 2);
    for (const p of projects) {
        const report = JSON.parse(readFileSync(path.join(workspace, "files", "print-review", "projects", p, "export.json"), "utf8"));
        assert.equal(report.verified, false);
        assert.ok(report.project.file.endsWith(".3mf"));
    }
});

test("export_project refuses a changed model, app version or non-Bambu slice before launching", async (t) => {
    const { root, engine, model, ctx, sliceId } = await sliced(t);
    const { spawn, calls } = fakeEngine();
    writeFileSync(model, binaryStl(boxTriangles([0, 0, 0], [20, 20, 21])));
    await assert.rejects(exportProject({ sliceId }, { ...ctx, spawn }), (e) => e.code === "model_changed");
    writeFileSync(model, binaryStl(boxTriangles([0, 0, 0], [20, 20, 20])));
    await assert.rejects(exportProject({ sliceId }, { ...ctx, spawn, detect: async () => ({ ...engine, version: "02.10.00.01" }) }),
        (e) => e.code === "engine_changed" && /02\.09\.02\.62.*02\.10\.00\.01/.test(e.message));
    const orca = path.join(import.meta.dirname, "..", "fixtures", "slices", "mk4s-cube-10mm");
    await assert.rejects(exportProject({ sliceDir: orca }, { ...ctx, spawn }), (e) => e.code === "invalid_input" && /engine bambu/.test(e.message));
    await assert.rejects(exportProject({ sliceId }, { ...ctx, spawn, verify: async () => ({ ok: false, detail: "invalid signature" }) }), (e) => e.code === "engine_untrusted");
    assert.equal(calls.length, 0);
    assert.ok(root);
});

test("a failed or hung project export is reported with Bambu Studio's reason and nothing is round-tripped", async (t) => {
    const { workspace, ctx, sliceId } = await sliced(t);
    const failing = fakeEngine({ exportMode: "fail" });
    await assert.rejects(exportProject({ sliceId }, { ...ctx, spawn: failing.spawn }),
        (e) => e.code === "export_failed" && /can not be parsed\. \(return code -6, exit code 250\).*filament_extruder_variant/.test(e.message));
    assert.deepEqual(failing.calls.map((c) => c.kind), ["export"]);
    const hung = fakeEngine({ exportMode: "hang" });
    await assert.rejects(exportProject({ sliceId }, { ...ctx, spawn: hung.spawn, timeoutMs: 50 }), (e) => e.code === "export_failed" && /timed out/.test(e.message));
    const dirs = readdirSync(path.join(workspace, "files", "print-review", "projects"));
    const logs = dirs.map((d) => readFileSync(path.join(workspace, "files", "print-review", "projects", d, "bambu.log"), "utf8"));
    assert.ok(logs.some((l) => /<job>|filament_extruder_variant/.test(l)) && logs.every((l) => !l.includes(workspace)));
});

test("export and round-trip argv refuse anything but their one job", () => {
    const base = ["--datadir", "d", "--arrange", "0", "--slice", "1", "--export-3mf", "project.3mf", "--outputdir", "o", "in.3mf"];
    assert.equal(exporter.validateExportArgv(base), base);
    assert.throws(() => exporter.validateExportArgv(base.filter((a) => a !== "--export-3mf" && a !== "project.3mf")), /export-3mf/);
    assert.throws(() => exporter.validateExportArgv(base.map((a) => (a === "project.3mf" ? "../x.3mf" : a))), /export-3mf/);
    assert.throws(() => exporter.validateExportArgv([...base, "--min-save"]), /--min-save/);
    assert.throws(() => exporter.validateExportArgv(["--load-settings", "m;p", ...base]), /--load-settings/);
    assert.throws(() => exporter.validateExportArgv(["--wall-loops=4", ...base]), /--wall-loops/);
    assert.throws(() => exporter.validateExportArgv([...base, "--orient", "1"]), /--orient/);
    assert.throws(() => exporter.validateExportArgv(base.map((a, i) => (base[i - 1] === "--arrange" ? "1" : a))), /--arrange 0/);
    assert.throws(() => exporter.validateExportArgv(base.filter((a, i) => a !== "--slice" && base[i - 1] !== "--slice")), /--slice 1/);
    assert.deepEqual(exporter.buildRoundTripArgv({ datadir: "d", input: "p.3mf", out: "o" }), ["--datadir", "d", "--arrange", "0", "--slice", "1", "--outputdir", "o", "--debug", "2", "p.3mf"]);
    assert.throws(() => exporter.validateRoundTripArgv(["--slice", "1", "--load-settings", "m", "p.3mf"]), /--load-settings/);
    assert.throws(() => exporter.validateRoundTripArgv(["--wall-loops=2", "--slice", "1", "p.3mf"]), /--wall-loops/);
});

test("the round-trip comparison allows only consistent label renumbering and cited project handling", () => {
    const same = (a, b) => exporter.compareBodies(a.split("|"), b.split("|")).same;
    assert.equal(same("; OBJECT_ID: 8|G1 X1|; OBJECT_ID: 8", "; OBJECT_ID: 1|G1 X1|; OBJECT_ID: 1"), true);
    assert.equal(same("; OBJECT_ID: 8|; OBJECT_ID: 9", "; OBJECT_ID: 1|; OBJECT_ID: 1"), false, "two objects can't become one");
    assert.equal(same("; OBJECT_ID: 8|G1 X1", "; OBJECT_ID: 1|G1 X2"), false);
    const explain = (d, o = {}) => exporter.explainDifference(d, { filaments: 1, bodiesSame: true, ...o });
    assert.ok(explain({ key: "enable_prime_tower", reviewed: "1", roundTrip: "0" }));
    assert.equal(explain({ key: "enable_prime_tower", reviewed: "1", roundTrip: "0" }, { filaments: 2 }), null);
    assert.equal(explain({ key: "enable_prime_tower", reviewed: "1", roundTrip: "0" }, { bodiesSame: false }), null);
    assert.equal(explain({ key: "enable_prime_tower", reviewed: "0", roundTrip: "1" }), null);
    assert.ok(explain({ key: "different_settings_to_system", reviewed: ";;", roundTrip: "wall_loops;enable_prime_tower;;" }, { marked: [["wall_loops"], [], []] }));
    assert.equal(explain({ key: "different_settings_to_system", reviewed: ";;", roundTrip: "enable_prime_tower;x;" }), null);
    assert.equal(explain({ key: "different_settings_to_system", reviewed: ";;", roundTrip: "enable_prime_tower;;" }, { marked: [["wall_loops"], [], []] }), null, "a marked override missing");
    assert.ok(explain({ key: "filament_dev_ams_drying_time", reviewed: "12", roundTrip: "12,12,12" }));
    assert.equal(explain({ key: "filament_dev_ams_drying_time", reviewed: "12", roundTrip: "10,12" }), null);
    assert.equal(explain({ key: "wall_loops", reviewed: "3", roundTrip: "4" }), null);
    assert.deepEqual(exporter.stringList('"a;b";"";c'), ["a;b", "", "c"]);
    assert.deepEqual([projectName("parts/Speedster front.stl"), projectName("..stl"), projectName("x".repeat(80) + ".STL").length], ["Speedster-front", "model", 64]);
});

test("the app-load check replays Bambu Studio's reset of unlisted keys and requires each override listed in its preset", () => {
    const { projectSettings, appLoadResets } = projectLib;
    const presets = {
        machine: { name: "M", _config: { nozzle_diameter: ["0.4"], printer_model: "A1" } },
        process: { name: "P", _config: { wall_loops: "2", sparse_infill_density: "15%", enable_prime_tower: "1" } },
        filaments: [{ name: "F", _config: { nozzle_temperature: ["240", "245"] } }],
    };
    const overrides = { wall_loops: "4", sparse_infill_density: "30%", nozzle_temperature: "250", curr_bed_type: "High Temp Plate" };
    const good = projectSettings(presets, "02.09.02.62", overrides);
    assert.deepEqual(good.different_settings_to_system, ["sparse_infill_density;wall_loops", "nozzle_temperature", ""]);
    assert.deepEqual(good.nozzle_temperature, ["250", "250"], "a per-variant list gets the value in every variant");
    assert.deepEqual(appLoadResets(good, presets), []);
    assert.ok(exporter.checkAppLoad(good, presets, overrides).every((c) => c.ok));

    // What the maintainer saw: the values are in the project but not listed, so the app resets them.
    const unlisted = { ...good, different_settings_to_system: ["enable_prime_tower", "", ""], enable_prime_tower: "0" };
    assert.deepEqual(appLoadResets(unlisted, presets).map((r) => r.key).sort(), ["nozzle_temperature", "sparse_infill_density", "wall_loops"]);
    const failed = exporter.checkAppLoad(unlisted, presets, overrides).filter((c) => !c.ok).map((c) => c.check);
    assert.deepEqual(failed, ["overrides marked as edits", "app load keeps settings"]);

    // Bambu Studio's own prime-tower change may be listed; anything else unrequested may not.
    assert.ok(exporter.checkAppLoad({ ...good, enable_prime_tower: "0", different_settings_to_system: ["sparse_infill_density;wall_loops;enable_prime_tower", "nozzle_temperature", ""] }, presets, overrides).every((c) => c.ok));
    const extra = exporter.checkAppLoad({ ...good, layer_height: "0.3", different_settings_to_system: ["sparse_infill_density;wall_loops", "nozzle_temperature", "printer_model"] }, presets, overrides);
    assert.match(extra.find((c) => c.check === "overrides marked as edits").detail, /listed but not requested: printer_model \(machine\)/);
    const drifted = exporter.checkAppLoad({ ...good, printer_model: "X1" }, presets, overrides);
    assert.match(drifted.find((c) => c.check === "app load keeps settings").detail, /1 other setting.*printer_model \(machine\)/);
});

test("the app-load replay compares loaded values, skips keys a later preset sets, and reports keys the app drops", () => {
    const { appLoadReplay, projectSettings } = projectLib;
    const presets = {
        machine: { name: "M", _config: { best_object_pos: "0.3x0.5", retired_key: "1" } },
        process: { name: "P", compatiblePrinters: ["M", "M2"], _config: { top_shell_thickness: "1.0", top_surface_density: "100", pre_start_fan_time: ["0"], wall_loops: "2" } },
        filaments: [{ name: "F", _config: { pre_start_fan_time: ["2"], filament_id: "GFG02" } }],
    };
    const loaded = { best_object_pos: "0.3,0.5", top_shell_thickness: "1", top_surface_density: "100%", pre_start_fan_time: ["2"], wall_loops: "2",
        different_settings_to_system: ["", "", ""] };
    const { resets, dropped } = appLoadReplay(loaded, presets);
    assert.deepEqual(resets, [], "formatting is not a change, and the filament's pre_start_fan_time wins over the process's");
    assert.deepEqual(dropped.map((d) => d.key), ["retired_key"]);
    assert.deepEqual(appLoadReplay({ ...loaded, top_shell_thickness: "1.2" }, presets).resets.map((r) => r.key), ["top_shell_thickness"]);

    // Project-level keys come from the reviewed slice's config block, falling back to Bambu Studio's new-project defaults.
    const fallback = projectSettings(presets, "02.09.02.62");
    assert.deepEqual([fallback.filament_colour, fallback.filament_ids], [["#00AE42"], ["GFG02"]]);
    assert.deepEqual(fallback.print_compatible_printers, ["M", "M2"]);
    assert.deepEqual(fallback.filament_diameter_map, [""]);
    const fromSlice = projectSettings(presets, "02.09.02.62", {}, new Map([["filament_colour", "#FF0000"], ["flush_volumes_matrix", "0,280,280,0"],
        ["print_compatible_printers", '"M"'], ["filament_diameter_map", '""'], ["wipe_tower_rotation_angle", "0"]]));
    assert.deepEqual([fromSlice.filament_colour, fromSlice.flush_volumes_matrix, fromSlice.print_compatible_printers, fromSlice.filament_diameter_map, fromSlice.wipe_tower_rotation_angle],
        [["#FF0000"], ["0", "280", "280", "0"], ["M"], [""], "0"]);
});
