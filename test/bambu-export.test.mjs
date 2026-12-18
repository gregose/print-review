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
const { placedBounds, zipStore } = await import(`${lib}/orca/project.mjs`);
const { explainStage } = await import(`${lib}/bambu/differences.mjs`);
const { replayDetail, restoreVerification } = await import(`${lib}/bambu/replay.mjs`);
const { Review, readCanvasRecord } = await import(`${lib}/scene.mjs`);
const { sameView } = await import(`${lib}/views.mjs`);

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
function fakeEngine({ exportMode = "ok", roundTrip = {}, body } = {}) {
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
            if (kind === "export") {
                let project = readFileSync(argv.at(-1));
                if (exportMode === "nudged") {
                    // Studio moves one vertex by one binary32 step when it saves.
                    const files = new Map([...readZip(project)].map(([name, read]) => [name, read()]));
                    const root = "3D/3dmodel.model";
                    const text = files.get(root).toString();
                    const x = Number(text.match(/<vertex x="([^"]+)"/)[1]);
                    const step = new Float32Array([x]);
                    new Int32Array(step.buffer)[0] += 1;
                    files.set(root, Buffer.from(text.replace(`<vertex x="${x}"`, `<vertex x="${step[0]}"`)));
                    project = zipStore([...files]);
                }
                if (exportMode === "misplaced" || exportMode === "missingReplay") {
                    const files = new Map([...readZip(project)].map(([name, read]) => [name, read()]));
                    files.set("Metadata/plate_1.gcode", Buffer.from(gcodeText({ move: "G1 X3 Y1 E1" })));
                    if (exportMode === "misplaced") {
                        const root = "3D/3dmodel.model";
                        files.set(root, Buffer.from(files.get(root).toString().replace(/transform="[^"]+"/, 'transform="1 0 0 0 1 0 0 0 1 0 0 0"')));
                    }
                    project = zipStore([...files]);
                }
                writeFileSync(path.join(out, "project.3mf"), project);
            }
            if (kind === "roundtrip" && exportMode === "missingReplay") {
                child.emit("close", 250, null);
                return;
            }
            // A project load turns the prime tower off for a single filament, as Bambu Studio does, and lists that
            // change with the edits the project already lists (in the G-code's unquoted form).
            const listed = kind === "slice" ? [] : readBambuProject(readFileSync(argv.at(-1))).settings.different_settings_to_system ?? [];
            const marked = listed.map((e, i) => (i === 0 ? [e, "enable_prime_tower"].filter(Boolean).join(";") : e));
            const project = { enable_prime_tower: "0", different_settings_to_system: (marked.length ? marked : ["enable_prime_tower", "", ""]).join(";") };
            const text = kind === "roundtrip" ? gcodeText({ objectId: 1, ...roundTrip, settings: { ...project, ...roundTrip.settings } })
                : gcodeText({ settings: kind === "export" ? project : {} });
            writeFileSync(path.join(out, "plate_1.gcode"), body ? body(kind, text) : text);
            writeFileSync(path.join(out, "result.json"), JSON.stringify(BAMBU_RESULT));
            child.emit("close", 0, null);
        });
        return child;
    };
    return { spawn, calls };
}

async function sliced(t, overrides = { wall_loops: 3, filament_map: 1, filament_map_mode: "Manual" }, orientation = {}, body) {
    const root = tempDir(t);
    const { engine } = fakeBambuApp(root);
    const workspace = path.join(root, "workspace");
    const model = path.join(root, "cube.stl");
    writeFileSync(model, binaryStl(boxTriangles([0, 0, 0], [20, 20, 20])));
    const verified = [];
    const ctx = { workspace, checkout: root, detect: async () => engine, verify: async (e) => { verified.push(e.path); return { ok: true }; } };
    const { spawn } = fakeEngine({ body });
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
    const placed = placedBounds(boxTriangles([0, 0, 0], [20, 20, 20]).flat(2), job.placement.modelToBed);
    const sent = readBambuProject(calls[0].input).worldVertices;
    for (let k = 0; k < 3; k++) {
        assert.ok(Math.abs(Math.min(...sent.map((v) => v[k])) - placed.min[k]) < 1e-6 && Math.abs(Math.max(...sent.map((v) => v[k])) - placed.max[k]) < 1e-6);
    }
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
    assert.deepEqual([input.settings.filament_map, input.settings.filament_map_mode], [["1"], "Manual"]);
    assert.deepEqual([input.plates.length, input.plates[0].filament_maps, input.plates[0].filament_map_mode], [1, "1", "Manual"]);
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
    assert.deepEqual(report.encoding, { version: 1, saved: [{ part: "normal_part", exact: true, detail: "saved as sent" }] });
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

const layer = (z) => `; CHANGE_LAYER\n; Z_HEIGHT: ${z}\n; LAYER_HEIGHT: 0.2\nG0 Z${z}`;
const sample = (body, settings) => Buffer.from(gcodeText({ move: `M83\n${layer(0.2)}\n${body}`, settings }));
const explain = (a, b, result = BAMBU_RESULT) => explainStage(a, b, exporter.configDifferences(a, b).diffs, BAMBU_RESULT, result);

test("Front, Rear and A1 failures separate reported differences from deposited moves", () => {
    const move = "G1 X10 E.04";
    const a = sample(`; LINE_WIDTH: 0.575476\n${move}`);
    const b = sample(`; LINE_WIDTH: 0.575477\n${move}`, { different_settings_to_system: "wall_loops;;" });
    const front = explain(a, b);
    assert.equal(front.status, "unchanged");
    assert.equal(front.annotations[0].rounding, true);
    assert.equal(front.settings[0].key, "different_settings_to_system");
    assert.equal(front.estimates.estimatedPrintS.delta, 0);
    const estimates = structuredClone(BAMBU_RESULT);
    estimates.sliced_plates[0].total_predication += 55;
    estimates.sliced_plates[0].filaments[0].total_used_g += 0.005;
    const rear = explain(...[1431, 1430].map((r) => Buffer.from(gcodeText({ move: `M83\nM73 P0 R${r}\n${layer(0.2)}\n${move}` }))), estimates);
    assert.equal(rear.progress[0].b.bodyLine, 4);
    assert.equal(rear.estimates.estimatedPrintS.delta, 55);
    assert.equal(rear.estimates.filamentWeightG.delta, 0.005);
    assert.equal(rear.status, "unchanged");
    const a1 = explain(...["1.001", "1.002"].map((v) => sample(move, { default_wipe_tower_pos: v })));
    assert.equal(a1.settings[0].key, "default_wipe_tower_pos");
    assert.deepEqual(a1.annotations, []);
    assert.equal(a1.status, "unchanged");
});

test("the replay compares resolved paths, tools and decimals independently of travel, feed and unsupported effects", () => {
    const a = sample("G0 X8\nG0 X1\nG1 X10 E.1 F300");
    const b = sample("G0 X9\nG0 X1\nM82\nG92 E.2\nG0 X10.0 E.3 F400\nM83");
    assert.equal(explain(a, b).status, "unchanged");
    assert.ok(explain(a, b).travel.length);
    for (const [first, second, change] of [
        ["G1 X10 E0.04", "G1 X10 E0.044", "amount"],
        ["G1 X10 E1", "G1 X10.4 E1", "path"],
        ["G1 X10 E1", "G1 X10.0000001 E1", "path"],
        ["G0 X1\nG1 X10 E1", "G0 X2\nG1 X10 E1", "path"],
        ["G92 E0\nM82\nG1 X10 E1", "G92 E.3\nM82\nG1 X10 E1", "amount"],
        ["T0\nG1 X10 E1", "T1\nG1 X10 E1", "tool"],
        ["G2 X10 I5 J2 E1", "G2 X10 I5 J3 E1", "path"],
    ]) assert.equal(explain(sample(first), sample(second)).extrusion[0].change, change);
    const uncertain = explain(sample("G1 X10 E1"), sample("M221 S80\nG1 X10 E.9"));
    assert.equal(uncertain.status, "not_established");
    assert.match(uncertain.reasons[0], /M221 S80/);
    assert.equal(explain(sample("M221 S100\nG1 X10 E1"), sample("M221 S100.00\nG1 X10 E1.0")).status, "unchanged");
    const later = explain(sample("G1 X10 E1"), sample("; metadata\nM221 S80\nG1 X12 E1"));
    assert.equal(later.status, "differs");
    assert.equal(later.extrusion[0].change, "path");
    assert.match(later.reasons[0], /M221/);
    assert.equal(explain(sample(`${layer(0.4)}\nG1 X1 E.1`), sample(`${layer(0.44)}\nG1 X1 E.1`)).status, "not_established");
    assert.equal(explain(sample("G1 X1 E1"), sample("G1 X1 E1.0000000000000001")).status, "not_established");
    for (const unsupported of ["G1X1E1", "G1 X1 Eoops", "G2 X1 R1 E1"]) {
        const tail = (e) => `\nG0 X3 Y3\nG1 X4 E${e}`;
        const plain = sample(`G1 X1 E1${tail(1)}`);
        assert.equal(explain(plain, sample(unsupported + tail(1))).status, "not_established");
        const later = explain(plain, sample(unsupported + tail(2)));
        assert.deepEqual(later.extrusion.map((m) => m.change), ["amount"]);
    }
    assert.equal(explain(sample("G1 X1 E1"), Buffer.alloc(0)).status, "unavailable");
    const unreadable = explain(Buffer.from(gcodeText()), Buffer.from("No G-code"));
    assert.equal(unreadable.parsed, false);
    assert.equal(unreadable.status, "not_established");
    const precision = explain(sample("G1 X1 E1\nG1 X2 E.4"), sample("G1 X1 E1.0000000000000001\nG1 X2 E.44"));
    assert.equal(precision.extrusion[0].b.de, 0.44);
    assert.match(precision.reasons[0], /precision/);
    const diameter = explain(...["1.75", "1.76"].map((v) => sample("G1 X1 E.1", { filament_diameter: v })));
    assert.equal(diameter.extrusion[0].change, "amount");
    const badDiameter = sample("G1 X1 E.1", { filament_diameter: "unknown" });
    assert.equal(explain(badDiameter, badDiameter).status, "not_established");
    const before = "G0 X1 Y2\nG1 X3 E.1";
    const offset = sample("G0 X0 Y2\nG1 X2 E.1", { extruder_offset: "0x0,1x0", filament_map: "2" });
    assert.equal(explain(sample(before), Buffer.from(offset.toString().replace("G1 X2 Y2 E2", "G1 X1 Y2 E2"))).status, "unchanged");
});

test("a one-sided pass preserves an amount change immediately before the other side's flow command", () => {
    for (const boundary of ["", `${layer(0.4)}\n`]) {
        const extra = sample(`G1 X1 E.1\nG0 X0\n${boundary}G1 X10 E.04\nG1 X11 E.2`);
        const flow = sample(`${boundary}G1 X10 E.044\nM221 S80\nG1 X11 E.3`);
        for (const [a, b, change] of [[extra, flow, "missing"], [flow, extra, "added"]]) {
            const stage = explain(a, b);
            assert.deepEqual(stage.extrusion.map((row) => row.change), [change, "amount"]);
            assert.equal(stage.extrusion[1].a.to[0], 10);
            assert.equal(stage.extrusion[1].b.to[0], 10);
        }
    }
});

test("an extra pass before a layer break cannot make subsequent unmodelled flow comparable", () => {
    const plain = sample(`G1 X1 E.1\n${layer(0.4)}\nG0 X0\nG1 X3 E.1\nG1 X4 E.1\nG0 X5\nG1 X6 E.1`);
    const extra = sample(`G1 X1 E.1\nG1 X2 E.1\n${layer(0.4)}\nG0 X0\nM221 S50\nG1 X3 E.2\nG1 X4.5 E.1\nG0 X5\nT1\nG1 X6 E.1\nT0`);
    for (const [a, b, change] of [[plain, extra, "added"], [extra, plain, "missing"]]) {
        const stage = explain(a, b);
        assert.match(stage.reasons[0], /M221 S50/);
        assert.deepEqual(stage.extrusion.map((row) => [row.change, (row.a ?? row.b).layer]),
            [[change, 0], ["path", 1], ["tool", 1]]);
    }
});

test("a missing replay keeps independent export evidence without a listing", async (t) => {
    const { ctx, workspace, sliceId } = await sliced(t);
    const { spawn } = fakeEngine({ exportMode: "missingReplay", body: (_, text) => text.replace("X1 Y1 E1", "X1 Y1 E1.5") });
    let listed = false;
    await assert.rejects(exportProject({ sliceId }, { ...ctx, spawn, onUnverified: () => { listed = true; } }),
        (e) => e.code === "export_unverified" && /Standalone re-slice: Unavailable/.test(e.message) && /Export slice: Extrusion differs/.test(e.message));
    assert.equal(listed, false);
    const dir = path.join(workspace, "files", "print-review", "projects");
    const report = JSON.parse(readFileSync(path.join(dir, readdirSync(dir)[0], "export.json")));
    assert.equal(report.differences.standalone.status, "unavailable");
    assert.equal(report.differences.export.extrusion[0].a.layer, null);
    assert.equal(report.differences.export.extrusion[0].change, "amount");
    assert.equal(report.differences.embedded.extrusion[0].change, "path");
    assert.ok(report.project && !report.verified);
});

test("an unverified export reports a part Studio saved differently from the one print-review wrote", async (t) => {
    const { ctx, sliceId, workspace } = await sliced(t);
    const { spawn } = fakeEngine({ exportMode: "nudged", roundTrip: { move: "G1 X1 Y1 E1.5" } });
    await assert.rejects(exportProject({ sliceId }, { ...ctx, spawn }),
        (e) => e.code === "export_unverified" && /\nSaved geometry: normal_part moved on save: 1 of 8 vertices \(sent 8\)\n/.test(e.message));
    const dir = path.join(workspace, "files", "print-review", "projects");
    const report = JSON.parse(readFileSync(path.join(dir, readdirSync(dir)[0], "export.json")));
    assert.equal(report.encoding.saved[0].exact, false);
    assert.ok(["mesh", "placement"].every((name) => report.checks.find((c) => c.check === name).ok), "within placement tolerance");
});

test("unverified placement keeps stage evidence but does not offer a comparison", async (t) => {
    const { ctx, sliceId, workspace } = await sliced(t);
    const { spawn } = fakeEngine({ exportMode: "misplaced", roundTrip: { move: "G1 X1 Y1 E1.5" } });
    let listed = false;
    await assert.rejects(exportProject({ sliceId }, { ...ctx, spawn, onUnverified: () => { listed = true; } }),
        (e) => e.code === "export_unverified" && /placement \(/.test(e.message) && /Comparison unavailable/.test(e.message));
    const dir = path.join(workspace, "files", "print-review", "projects");
    const report = JSON.parse(readFileSync(path.join(dir, readdirSync(dir)[0], "export.json")));
    assert.equal(report.aligned, false);
    assert.equal(report.differences.standalone.status, "differs");
    assert.equal(listed, false);
});

test("a command-only failure keeps the export verdict separate from extrusion and explained lists", async (t) => {
    const body = (kind, text) => text.replace("G1 X1", `M201 X${kind === "slice" ? 4000 : 8000}\nG1 X1`);
    const { ctx, sliceId } = await sliced(t, undefined, {}, body);
    const { spawn } = fakeEngine({ body, roundTrip: { settings: { filament_dev_ams_drying_time: "12,12,6" } } });
    let report;
    await assert.rejects(exportProject({ sliceId }, { ...ctx, spawn, onUnverified: (data) => { report = data.report; } }), { code: "export_unverified" });
    const { verification, differences } = replayDetail(report);
    assert.equal(verification.verified, false);
    assert.equal(differences.status, "unchanged");
    assert.equal(verification.command, "M201");
    assert.deepEqual(verification.drying, ["filament_dev_ams_drying_time"]);
    assert.ok(verification.standalone.includes("toolpath"));
    assert.equal(replayDetail({ ...report, verified: true }).verification.verified, null);
});

test("unverified export stages a reusable comparison and side-specific findings without moving the review", async (t) => {
    const body = (kind, text) => {
        const replay = kind === "roundtrip";
        const pass = (n) => `G1 X${n} Y90 E.04`;
        const start = "G0 X98 Y90";
        return text.replace("G1 X1 Y1 E1", [
            "M83", `; LINE_WIDTH: 0.57547${replay ? 7 : 6}`, layer(0.2), start, pass(102),
            layer(0.4), start, pass(102).replace(".04", replay ? ".044" : ".04"),
            layer(0.6), start, pass(102), ...(replay ? [pass(104)] : []), start,
            layer(0.8), start, pass(102), ...(replay ? [] : [pass(104)]), start,
        ].join("\n"));
    };
    const { root, model, workspace, ctx, sliceId } = await sliced(t, undefined, {}, body);
    const open = async () => {
        const scene = await new Review({ workspacePath: workspace, workingDirectory: root, instanceId: "reinforced" }).start();
        t.after(() => scene.close());
        return scene;
    };
    const scene = await open();
    await scene.load({ files: [model] }, root);
    await scene.loadGcode({ slice: sliceId, layer: 2 }, root);
    const before = scene.status().view;
    let evidence;
    const run = async (engine) => exportProject({ sliceId }, { ...ctx, spawn: engine.spawn, onUnverified: (data) => {
        evidence = data;
        return scene.run((r) => r.registerReplay(data));
    } });
    assert.ok((await run(fakeEngine({ body: (_, text) => body("slice", text) }))).verified);
    assert.equal(scene.status().comparisons.length, 0);
    for (let i = 0; i < 2; i++) {
        await assert.rejects(run(fakeEngine({ body })), (e) => {
            assert.equal(e.code, "export_unverified");
            assert.match(e.message, /Comparisons: .*Re-slice/);
            return true;
        });
    }
    const status = scene.status();
    assert.deepEqual(status.view, before);
    assert.equal(status.comparisons.length, 1);
    assert.equal(status.comparisons[0].open, false);
    assert.equal(status.comparisons[0].detail.differences.counts.extrusion, 3);
    assert.equal(status.comparisons[0].detail.verification.verified, false);
    assert.equal(status.comparisons[0].detail.differences.status, "differs");
    assert.equal(status.comparisons[0].sides.b.label, "Re-slice");
    assert.match(status.comparisons[0].changeLabel, /^Re-slice/);
    const request = { kind: "replay_rows", inputHash: status.comparisons[0].detail.inputHash, field: "extrusion" };
    const moves = await scene.handleUi(request);
    assert.deepEqual(moves.map(({ change }) => change), ["amount", "added", "missing"]);
    assert.equal(moves[0].b.de, 0.044);
    const { annotations } = scene.doc.findings({ rule: "export.extrusion" });
    assert.equal(annotations.length, 3);
    for (const [index, item] of annotations.entries()) {
        const { a, b } = item.analysis.location.sides;
        assert.deepEqual([!!a, !!b], [[true, true], [false, true], [true, false]][index]);
        await scene.navigate(item.itemId);
        assert.equal(scene.status().compare.showing, b ? "b" : "a");
        assert.equal(scene.status().view.toolpath.layer, index + 1);
        await scene.navigate(null);
        assert.ok(sameView(scene.status().view, before));
    }
    const closed = scene.sceneRecord();
    await scene.navigate(annotations[1].itemId);
    const restored = await open();
    const legacy = await readCanvasRecord(scene.sceneFile);
    delete legacy.comparisons[0].detail.verification;
    await restored.restoreScene(legacy, root);
    assert.deepEqual(restored.status().comparisons[0].detail.verification, status.comparisons[0].detail.verification);
    assert.equal(restored.status().review.selected, annotations[1].itemId);
    assert.equal(restored.status().view.toolpath.layer, 2);
    assert.ok(restored.status().comparisons[0].detail.changes.some((d) => d.key === "different_settings_to_system"));
    await restored.navigate(null);
    assert.ok(sameView(restored.status().view, before));
    assert.deepEqual(await restored.handleUi(request), moves);
    await restored.annotate({ id: annotations[0].id, status: "resolved" }, "user");
    await restored.annotate({ remove: annotations[2].id }, "user");
    await restored.registerReplay(evidence);
    const after = restored.doc.findings({ rule: "export.extrusion" }).annotations;
    assert.deepEqual(after.map((a) => [a.no, a.status]), [[annotations[0].no, "resolved"], [annotations[1].no, "open"]]);
    await restored.remove({ id: status.comparisons[0].id }, "user");
    await restored.registerReplay(evidence);
    assert.equal(restored.status().comparisons.length, 0);
    const file = path.join(evidence.outDir, "export.json");
    const altered = JSON.parse(readFileSync(file));
    altered.differences.standalone.extrusion = [];
    writeFileSync(file, JSON.stringify(altered));
    await assert.rejects(scene.handleUi(request), { code: "slice_mismatch" });
    const pair = legacy.comparisons[0];
    await restoreVerification(workspace, pair);
    assert.equal(pair.detail.verification.unavailable, "Export report changed");
    pair.report = "files/print-review/projects/missing/export.json";
    await restoreVerification(workspace, pair);
    assert.equal(pair.detail.verification.unavailable, "Export report unavailable");
    evidence.report.aligned = false;
    assert.equal(await restored.registerReplay(evidence), undefined);

    // Keep the exact G-code, but change the reviewed job's source after the scene was saved.
    const jobFile = path.join(evidence.dir, "job.json");
    const job = JSON.parse(readFileSync(jobFile));
    job.inputs[0].sourceKey = "b".repeat(64);
    writeFileSync(jobFile, JSON.stringify(job));
    const stale = await open();
    await stale.restoreScene(closed, root);
    await assert.rejects(stale.compare({ op: "show", id: status.comparisons[0].id }), { code: "slice_mismatch" });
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
    const file = path.join(ctx.workspace, "files", "print-review", "slices", sliceId, "job.json");
    const { encoding, ...earlier } = JSON.parse(readFileSync(file));
    assert.equal(encoding, 1);
    writeFileSync(file, JSON.stringify(earlier));
    await assert.rejects(exportProject({ sliceId }, { ...ctx, spawn }), (e) => e.code === "slice_outdated" && /slice again/.test(e.message));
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
    assert.deepEqual(exporter.buildRoundTripArgv({ datadir: "d", input: "p.3mf", out: "o" }), ["--datadir", "d", "--arrange", "0", "--ensure-on-bed", "--slice", "1", "--outputdir", "o", "--debug", "2", "p.3mf"]);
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

test("Studio keeps slot-specific variant values, including a repeated preset and missing optional temperature", () => {
    const petg = { name: "PETG", _config: { filament_extruder_variant: ["a", "b"], nozzle_temperature: ["250", "255"], filament_density: ["1.27"] } };
    const pla = { name: "PLA", _config: { filament_extruder_variant: ["a"], nozzle_temperature: ["210"], filament_density: ["1.24"],
        fins_extrude_safe_temp: ["57"] } };
    const presets = { machine: { name: "M", extruders: 2, _config: {} }, process: { name: "P", _config: {} }, filaments: [petg, pla, petg] };
    const overrides = { nozzle_temperature: "245,220,260", filament_map: "1,2,1", flush_volumes_matrix: Array(18).fill("0").join(",") };
    const settings = projectLib.projectSettings(presets, "1", overrides);
    assert.deepEqual(settings.filament_self_index, ["1", "1", "2", "3", "3"]);
    assert.deepEqual(settings.nozzle_temperature, ["245", "245", "220", "260", "260"]);
    assert.deepEqual(settings.fins_extrude_safe_temp, ["0", "57", "0"]);
    assert.deepEqual(settings.flush_multiplier, ["1", "1"]);
    assert.deepEqual(settings.different_settings_to_system, ["", "nozzle_temperature", "nozzle_temperature", "nozzle_temperature", ""]);
    assert.ok(exporter.checkAppLoad(settings, presets, overrides).every((r) => r.ok));
    settings.filament_density[2] = "1.24";
    assert.deepEqual(projectLib.appLoadResets(settings, presets).map((r) => [r.key, r.preset]), [["filament_density", "PETG"]]);
    settings.nozzle_temperature[2] = "245";
    assert.equal(exporter.checkAppLoad(settings, presets, overrides).find((r) => r.check === "overrides in project").ok, false);
});

test("the app-load replay compares loaded values, skips keys a later preset sets, and reports keys the app drops", () => {
    const { appLoadReplay, projectSettings } = projectLib;
    const presets = {
        machine: { name: "M", _config: { best_object_pos: "0.3x0.5", default_wipe_tower_pos: "0.0x1.0", retired_key: "1" } },
        process: { name: "P", compatiblePrinters: ["M", "M2"], _config: { top_shell_thickness: "1.0", top_surface_density: "100", pre_start_fan_time: ["0"], wall_loops: "2" } },
        filaments: [{ name: "F", _config: { pre_start_fan_time: ["2"], filament_id: "GFG02" } }],
    };
    const loaded = { best_object_pos: "0.3,0.5", default_wipe_tower_pos: "0,1", top_shell_thickness: "1", top_surface_density: "100%", pre_start_fan_time: ["2"], wall_loops: "2",
        different_settings_to_system: ["", "", ""] };
    const { resets, dropped } = appLoadReplay(loaded, presets);
    assert.deepEqual(resets, [], "formatting is not a change, and the filament's pre_start_fan_time wins over the process's");
    assert.deepEqual(dropped.map((d) => d.key), ["retired_key"]);
    assert.deepEqual(appLoadReplay({ ...loaded, top_shell_thickness: "1.2" }, presets).resets.map((r) => r.key), ["top_shell_thickness"]);
    assert.deepEqual(appLoadReplay({ ...loaded, default_wipe_tower_pos: "0,0.9" }, presets).resets.map((r) => r.key), ["default_wipe_tower_pos"]);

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
