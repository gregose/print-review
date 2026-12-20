// SPDX-License-Identifier: MIT
// Slicing without OrcaSlicer: preset cache reader, catalog and compatibility, condition expressions,
// argv and override guards, placement, app detection, and the runner and actions against a fake engine.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appendFileSync, constants, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { binaryStl, boxTriangles, tempDir } from "./support/fixtures.mjs";
import { fakeApp, writeOpc, writeProfiles, FIXTURE_PROFILES } from "./support/orca-fixtures.mjs";

await import("./support/register.mjs");
const lib = "../com.github.copilot/extensions/print-review/lib";
const { readOpc } = await import(`${lib}/orca/opc.mjs`);
const { readZip } = await import(`${lib}/zip.mjs`);
const { evaluateCondition } = await import(`${lib}/orca/condition.mjs`);
const { buildCatalog, queryCatalog, compatibleWithPrinter } = await import(`${lib}/orca/catalog.mjs`);
const { detectOrca, parseHelp } = await import(`${lib}/orca/app.mjs`);
const { apply, computePlacement, bedFromPrintableArea, build3mf, encodeParts, multiply, partMatrix, placementRotation, zipStore } = await import(`${lib}/orca/project.mjs`);
const runner = await import(`${lib}/orca/runner.mjs`);
const { slice, listProfiles, saveFilamentPreset, gcodeHeader } = await import(`${lib}/slicing.mjs`);
const { checkFilamentIndexes } = await import(`${lib}/typed-settings.mjs`);

async function catalogIn(t) {
    const dir = tempDir(t);
    writeProfiles(dir);
    return buildCatalog(dir);
}

test("opc reader round-trips a synthetic cache and rejects a corrupted one", () => {
    const buf = writeOpc({ vendor: "Acme", entries: FIXTURE_PROFILES.Acme, models: [{ id: "Acme One", name: "Acme One", variants: ["0.4"] }] });
    const opc = readOpc(buf);
    assert.equal(opc.vendor, "Acme");
    assert.deepEqual(opc.profile.models.map((m) => m.variants), [["0.4"]]);
    const machine = opc.machine.find((e) => e.name === "Acme Two 0.6 nozzle");
    assert.equal(machine.inherits, "fdm_machine_common");
    assert.equal(machine.config.nozzle_diameter, "0.6,0.6");
    assert.deepEqual(opc.process.find((e) => e.name === "0.20mm Acme").config.compatible_printers, ["Acme One 0.4 nozzle"]);
    const bad = Buffer.from(buf);
    bad[bad.length - 30] ^= 0xff;
    assert.throws(() => readOpc(bad), /CRC/);
    assert.throws(() => readOpc(Buffer.alloc(40)), /magic/);
});

test("zip entries carry a valid fixed DOS date, not the out-of-range zero date", () => {
    const zip = zipStore([["a.txt", Buffer.from("a")], ["b.png", Buffer.from("b")]]);
    let p = 0;
    for (const name of ["a.txt", "b.png"]) {
        assert.equal(zip.readUInt32LE(p), 0x04034b50);
        assert.equal(zip.readUInt16LE(p + 12), 0x21, `${name} local date`);
        p += 30 + zip.readUInt16LE(p + 26) + zip.readUInt32LE(p + 18);
    }
    for (let i = 0; i < 2; i++) {
        assert.equal(zip.readUInt32LE(p), 0x02014b50);
        assert.equal(zip.readUInt16LE(p + 14), 0x21);
        p += 46 + zip.readUInt16LE(p + 28);
    }
});

test("condition subset follows OrcaSlicer's placeholder semantics", () => {
    const cfg = { printer_model: "Acme Two", nozzle_diameter: "0.6,0.4", printer_notes: "x PRINTER_VENDOR_ACME y" };
    assert.equal(evaluateCondition('printer_model == "Acme Two" and nozzle_diameter[0] == 0.6', cfg), true);
    assert.equal(evaluateCondition("nozzle_diameter[1] > 0.5 || !(printer_model == \"Acme Two\")", cfg), false);
    assert.equal(evaluateCondition("printer_notes=~/.*PRINTER_VENDOR_ACME.*/", cfg), true);
    assert.equal(evaluateCondition("printer_notes!~/.*VORON.*/ and num_extruders == 2", cfg, { num_extruders: 2 }), true);
    assert.equal(evaluateCondition('missing_key == ""', cfg), true);
    assert.throws(() => evaluateCondition("printer_model ==", cfg));
});

test("catalog flattens inherits across the vendor and the filament library", async (t) => {
    const catalog = await catalogIn(t);
    assert.deepEqual(catalog.machine.map((m) => m.name).sort(), ["Acme One 0.4 nozzle", "Acme Two 0.6 nozzle"]);
    const two = catalog.index.machine.get("Acme Two 0.6 nozzle");
    assert.deepEqual([two.extruders, two.defaultProcess, two._config.printable_area], [2, "0.30mm Acme Two", "0x0,200x0,200x180,0x180"]);
    assert.equal(catalog.index.process.get("0.30mm Acme Two").layerHeight, 0.3);
    assert.equal(catalog.index.process.get("0.20mm Acme").layerHeight, 0.2);
    // Acme PLA inherits a library preset; fdm_* templates are not instantiable.
    assert.equal(catalog.index.filament.get("Acme PLA").filamentType, "PLA");
    assert.equal(catalog.index.filament.has("fdm_filament_pla"), false);
    assert.ok(catalog.keys.has("wall_loops"));
});

test("compatibility: lists, conditions, prints and library exclusion by alias", async (t) => {
    const catalog = await catalogIn(t);
    const one = catalog.index.machine.get("Acme One 0.4 nozzle");
    const two = catalog.index.machine.get("Acme Two 0.6 nozzle");
    const names = (r) => r.presets.map((p) => p.name).sort();
    assert.deepEqual(names(queryCatalog(catalog, { type: "process", machine: one.name })), ["0.20mm Acme"]);
    assert.deepEqual(names(queryCatalog(catalog, { type: "process", machine: two.name })), ["0.30mm Acme Two"]);
    // Acme PETG fits any printer but only the 0.20mm process.
    assert.deepEqual(names(queryCatalog(catalog, { type: "filament", machine: one.name, process: "0.20mm Acme" })), ["Acme PETG", "Acme PLA", "Generic PETG @System", "Generic PLA @System"]);
    assert.deepEqual(names(queryCatalog(catalog, { type: "filament", machine: two.name, process: "0.30mm Acme Two" })), ["Generic PETG @System", "Generic PLA @System"]);
    assert.deepEqual(names(queryCatalog(catalog, { type: "filament", filamentType: "petg" })), ["Acme PETG", "Generic PETG @System"]);
    assert.deepEqual(names(queryCatalog(catalog, { type: "machine", nozzle: 0.6 })), ["Acme Two 0.6 nozzle"]);
    const generic = catalog.index.filament.get("Generic PLA @System");
    assert.equal(compatibleWithPrinter({ ...generic, excludedFrom: [one.name] }, one), false);
    assert.throws(() => queryCatalog(catalog, { type: "process", machine: "Nope" }), /Unknown machine/);
});

test("library filaments are excluded where a printer has its own same-alias filament", async (t) => {
    const dir = tempDir(t);
    const profiles = structuredClone(FIXTURE_PROFILES);
    profiles.Acme.filament.push({ name: "Generic PLA @Acme One", inherits: "Generic PLA @System", config: { compatible_printers: ["Acme One 0.4 nozzle"] } });
    writeProfiles(dir, profiles);
    const catalog = await buildCatalog(dir);
    const one = catalog.index.machine.get("Acme One 0.4 nozzle");
    const two = catalog.index.machine.get("Acme Two 0.6 nozzle");
    const generic = catalog.index.filament.get("Generic PLA @System");
    assert.deepEqual(generic.excludedFrom, [one.name]);
    assert.equal(compatibleWithPrinter(generic, one), false);
    assert.equal(compatibleWithPrinter(generic, two), true);
});

test("argv guard requires --slice and refuses GUI-less or project-writing actions", () => {
    assert.throws(() => runner.validateArgv(["--datadir", "/x", "model.stl"]), /without --slice/);
    assert.throws(() => runner.validateArgv(["--slice", "0", "--export-3mf", "o.3mf"]), /--export-3mf/);
    assert.throws(() => runner.validateArgv(["--slice", "0", "--pipe", "p"]), /--pipe/);
    assert.deepEqual(runner.validateArgv(["--slice", "0", "m.3mf"]), ["--slice", "0", "m.3mf"]);
    const argv = runner.buildArgv({ datadir: "/j/d", machineFile: "/j/m.json", processFile: "/j/p.json", filamentFiles: ["/j/f1.json", "/j/f2.json"], overrides: { wall_loops: "3" }, input: "/j/in/model.3mf", out: "/j/out" });
    assert.deepEqual(argv, ["--datadir", "/j/d", "--load-settings", "/j/m.json;/j/p.json", "--load-filaments", "/j/f1.json;/j/f2.json", "--wall-loops=3",
        "--arrange", "0", "--ensure-on-bed", "--slice", "0", "--export-statistics", "--outputdir", "/j/out", "/j/in/model.3mf"]);
});

test("overrides are validated against the known keys and converted for the CLI", () => {
    const keys = new Set(["wall_loops", "layer_height", "post_process", "filename_format", "machine_start_gcode", "wall_filament"]);
    const out = runner.normalizeOverrides({ "wall-loops": 3, layer_height: 0.16, curr_bed_type: "High Temp Plate", wall_filament: [1, 2] }, keys);
    assert.deepEqual(out, { wall_loops: "3", layer_height: "0.16", curr_bed_type: "High Temp Plate", wall_filament: "1,2" });
    assert.deepEqual(runner.overrideArgs({ curr_bed_type: "High Temp Plate" }), ["--curr-bed-type=High Temp Plate"]);
    for (const [bad, pattern] of [
        [{ post_process: "/bin/sh x" }, /not allowed/],
        [{ filename_format: "x.gcode" }, /not allowed/],
        [{ no_such_key: 1 }, /unknown OrcaSlicer setting/],
        [{ "--slice": 1 }, /not a setting name/],
        [{ machine_start_gcode: "G28\\nG1 Z5" }, /not allowed/],
        [{ wall_filament: "1\n2" }, /control characters/],
        [{ layer_height: Infinity }, /finite/],
        [{ wall_loops: { a: 1 } }, /string, number/],
        [{ wall_loops: 1, "wall-loops": 2 }, /twice/],
    ]) {
        assert.throws(() => runner.normalizeOverrides(bad, keys), pattern);
    }
});

test("typed settings are checked for every override, per engine, before a slicer is spawned", () => {
    const keys = new Set(["enable_support", "support_type", "support_style", "support_threshold_angle", "support_interface_top_layers", "support_interface_bottom_layers",
        "support_interface_spacing", "support_object_xy_distance", "support_filament", "support_interface_filament", "raft_layers", "wall_loops"]);
    const orca = (o) => runner.normalizeOverrides(o, keys, "OrcaSlicer");
    const bambu = (o) => runner.normalizeOverrides(o, keys, "Bambu Studio");
    // Accepted: booleans in any form become 1 or 0, numbers keep their text.
    assert.deepEqual(orca({ enable_support: "true", support_type: "normal(auto)", support_interface_top_layers: 0, support_interface_bottom_layers: -1, support_interface_spacing: "0.2", wall_loops: 3 }),
        { enable_support: "1", support_type: "normal(auto)", support_interface_top_layers: "0", support_interface_bottom_layers: "-1", support_interface_spacing: "0.2", wall_loops: "3" });
    assert.equal(orca({ support_threshold_angle: 0 }).support_threshold_angle, "0", "OrcaSlicer takes 0");
    assert.equal(orca({ support_style: "organic" }).support_style, "organic");
    for (const [engine, bad, pattern] of [
        [bambu, { support_threshold_angle: 0 }, /support_threshold_angle must be a whole number from 1 to 90 for Bambu Studio/],
        [orca, { support_threshold_angle: 91 }, /from 0 to 90/],
        [bambu, { support_style: "organic" }, /support_style must be one of .*tree_hybrid for Bambu Studio/],
        [orca, { support_type: "tree" }, /support_type must be one of normal\(auto\), tree\(auto\)/],
        [bambu, { enable_support: "banana" }, /would read "banana" as off/],
        [orca, { support_threshold_angle: 30.5 }, /whole number/],
        [orca, { support_interface_top_layers: -1 }, /from 0 to 1000/],
        [orca, { support_object_xy_distance: "60%" }, /a percentage is not honoured/],
        [orca, { support_object_xy_distance: 11 }, /from 0 to 10/],
        [orca, { support_interface_spacing: [0.2, 0.3] }, /plain number/],
        [orca, { raft_layers: 101 }, /from 0 to 100/],
    ]) {
        assert.throws(() => engine(bad), pattern, JSON.stringify(bad));
    }
    // A support or interface filament the job does not load is refused rather than silently ignored: with one
    // filament, 0 (the object's own) and 1 are the same material and anything else would only look honoured.
    assert.doesNotThrow(() => checkFilamentIndexes({ support_filament: "0", support_interface_filament: "1" }, 1));
    assert.throws(() => checkFilamentIndexes({ support_interface_filament: "2" }, 1), /one filament is loaded.*1-based/);
    // The slicers name no setting for a range error, so the failure lists the overrides that were given.
    assert.match(runner.rangeHint("Params in command line error:", { support_foo: "9" }), /does not say which setting.*support_foo=9/);
    assert.equal(runner.rangeHint("Invalid value for option --support-type", { a: 1 }), "");
});

test("tuning overrides respect engine-specific units, numeric types and enum spellings", () => {
    const keys = new Set(["wall_loops", "layer_height", "wall_generator", "sparse_infill_density", "sparse_infill_pattern", "fan_min_speed",
        "enable_overhang_speed", "overhang_1_4_speed", "default_acceleration", "seam_position", "brim_object_gap", "skirt_distance",
        "ironing_pattern", "ironing_flow", "top_z_overrides_xy_distance", "bridge_flow", "slow_down_layer_time", "outer_wall_speed"]);
    const orca = (o) => runner.normalizeOverrides(o, keys);
    const bambu = (o) => runner.normalizeOverrides(o, keys, "Bambu Studio");
    assert.deepEqual(orca({ overhang_1_4_speed: "30%", fan_min_speed: 35.5, sparse_infill_density: 15, seam_position: "aligned_back" }),
        { overhang_1_4_speed: "30%", fan_min_speed: "35.5", sparse_infill_density: "15%", seam_position: "aligned_back" });
    assert.deepEqual(bambu({ ironing_pattern: "zig-zag", enable_overhang_speed: [true, "false"], outer_wall_speed: [55, 90] }),
        { ironing_pattern: "zig-zag", enable_overhang_speed: "1,0", outer_wall_speed: "55,90" });
    for (const [engine, bad] of [
        [orca, { wall_loops: 1.5 }], [bambu, { layer_height: 0 }], [orca, { wall_generator: "random" }],
        [bambu, { sparse_infill_density: "101%" }], [bambu, { sparse_infill_pattern: "rectilinear" }],
        [orca, { default_acceleration: -1 }], [orca, { outer_wall_speed: [20, "10%"] }], [bambu, { fan_min_speed: 35.5 }],
        [bambu, { slow_down_layer_time: true }], [bambu, { overhang_1_4_speed: "30%" }], [bambu, { seam_position: "aligned_back" }],
        [orca, { bridge_flow: 2.1 }], [orca, { brim_object_gap: 3 }], [bambu, { skirt_distance: 56 }],
        [orca, { ironing_pattern: "zig-zag" }], [orca, { ironing_flow: "5%%" }], [orca, { top_z_overrides_xy_distance: true }],
    ]) assert.throws(() => engine(bad), (e) => e.code === "invalid_input" && e.message.includes(`overrides.${Object.keys(bad)[0]}`));
});

test("profile and command inputs stay blocked even if present in the installed catalog", () => {
    for (const key of ["machine_start_gcode", "filament_end_gcode", "template_custom_gcode", "post_process", "print_settings_id",
        "default_print_profile", "load_settings", "load_filaments", "include", "plugins", "outputdir", "slice"]) {
        assert.throws(() => runner.normalizeOverrides({ [key.replaceAll("_", "-")]: "text" }, new Set([key])), /not allowed/);
    }
});

test("the selected nozzle limits absolute bridge width, but not relative width", () => {
    const set = (width) => runner.normalizeOverrides({ bridge_line_width: width }, new Set(["bridge_line_width"]), "OrcaSlicer", { nozzleDiameters: [0.6] });
    assert.equal(set("100%").bridge_line_width, "100%");
    assert.equal(set(0.6).bridge_line_width, "0.6");
    assert.throws(() => set("101%"), /bridge_line_width.*100/);
    assert.throws(() => set(0.61), /bridge_line_width.*0.6/);
});

test("placement maps the model onto the bed and back", () => {
    const bed = bedFromPrintableArea("0x0,350x0,350x320,0x320");
    assert.deepEqual(bed, { min: [0, 0], max: [350, 320] });
    const bounds = { min: [-10, -20, 5], max: [30, 20, 25] };
    const p = computePlacement(bounds, bed, { rotateZDeg: 90 });
    // Bounding-box centre (10, 0) at the bed centre, lowest point on the bed.
    assert.deepEqual(apply(p.modelToBed, [10, 0, 5]), [175, 160, 0]);
    // +X in the model points along +Y on the bed after a 90 degree turn.
    assert.deepEqual(apply(p.modelToBed, [11, 0, 5]), [175, 161, 0]);
    const identity = multiply(p.bedToModel, p.modelToBed).map((v) => Math.round(v * 1e12) / 1e12 + 0);
    assert.deepEqual(identity, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const off = computePlacement(bounds, bed, { rotateZDeg: 30, center: [100, 80] });
    const back = apply(off.bedToModel, apply(off.modelToBed, [3, -4, 7]));
    back.forEach((v, i) => assert.ok(Math.abs(v - [3, -4, 7][i]) < 1e-9));
});

test("placement rotates X then Y then Z and drops the lowest actual vertex, not an empty box corner", () => {
    const model = { bounds: { min: [0, 0, 0], max: [10, 6, 4] }, positions: [0, 0, 0, 10, 6, 0, 0, 6, 4] };
    const machine = { printable_area: "0x0,200x0,200x180,0x180", printable_height: 8 };
    const pose = { rotateXDeg: 90, rotateYDeg: 45, rotateZDeg: 90 };
    const { placement: p } = runner.planPlacement(model, machine, {}, pose);
    const onBed = (xyz) => apply(p.modelToBed, xyz);
    assert.ok(Math.abs(onBed([10, 6, 0])[2]) < 1e-9);
    assert.ok(onBed([10, 0, 0])[2] < -2);
    assert.deepEqual(onBed([5, 3, 2]).slice(0, 2), [100, 90]);
    assert.equal(onBed([0, 0, 4])[0] - onBed([0, 0, 0])[0], 4);
    apply(p.bedToModel, onBed([3, 2, 1])).forEach((v, i) => assert.ok(Math.abs(v - [3, 2, 1][i]) < 1e-9));
    assert.throws(() => runner.planPlacement(model, machine, {}, { rotateYDeg: 90 }), /build height/);
});

test("a model face normal points down even after a spin, and ambiguous or invalid tilts are refused", () => {
    const model = { bounds: { min: [0, 0, 0], max: [1, 1, 1] }, positions: [1, 0, 0, 0, 1, 0, 0, 0, 1] };
    const place = (options) => runner.planPlacement(model, { printable_area: "0x0,20x0,20x20,0x20" }, {}, options).placement;
    for (const faceNormal of [[1, 1, 1], [1, -2, 4], [0, 0, 2], [0, 0, -1], [0, 5, 0]]) {
        const { modelToBed: m } = place({ faceNormal, rotateZDeg: 37 });
        const o = apply(m, [0, 0, 0]);
        apply(m, faceNormal).forEach((v, k) => assert.ok(Math.abs(v - o[k] + (k === 2 ? Math.hypot(...faceNormal) : 0)) < 1e-9));
    }
    for (const options of [{ faceNormal: [0, 0, 0] }, { faceNormal: [1, 0] }, { faceNormal: [1, 0, 0], rotateYDeg: 1 }, { rotateXDeg: Infinity }]) {
        assert.throws(() => place(options), { code: "invalid_input" });
    }
});

test("fit respects the printable polygon, including a notch crossed only by a triangle edge", () => {
    const model = { bounds: { min: [0, 0, 0], max: [6, 6, 0] }, positions: [0, 6, 0, 6, 6, 0, 3, 0, 0] };
    const fit = (printable_area) => runner.planPlacement(model, { printable_area }, {});
    assert.throws(() => fit("0x5,5x0,10x5,5x10"), /printable_area polygon/);
    assert.throws(() => fit("0x0,10x0,10x10,6x10,6x6,4x6,4x10,0x10"), /printable_area polygon/);
    assert.doesNotThrow(() => fit("0x0,10x0,10x10,6x10,6x8,4x8,4x10,0x10"));
});

test("the input 3MF is a stored zip carrying the centred mesh and the build transform", () => {
    const tris = boxTriangles([0, 0, 0], [10, 10, 10]);
    const positions = Float32Array.from(tris.flat(2));
    const p = computePlacement({ min: [0, 0, 0], max: [10, 10, 10] }, { min: [0, 0], max: [200, 180] });
    const zip = build3mf(positions, p.modelToBed, "part");
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    const text = zip.toString("latin1");
    assert.match(text, /3D\/3dmodel\.model/);
    assert.match(text, /<item objectid="1" transform="1 0 0 0 1 0 0 0 1 100 90 5"\/>/);
    assert.equal((text.match(/<vertex /g) ?? []).length, 8);
    assert.deepEqual(new Set(text.match(/(?<= [xyz]=")[^"]+/g)), new Set(["-5", "5"]));
    assert.equal((text.match(/<triangle /g) ?? []).length, 12);
});

// Bambu Studio and OrcaSlicer recentre each part they load on its binary32 bounding box, and save transforms at
// nine significant digits. Parts written already in that form load and save unchanged, and keep their placement.
test("parts are written as the slicers reload and save them, without moving the placed model", () => {
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const soup = (n, scale, offset) => Float32Array.from({ length: n * 9 }, (_, i) => offset[i % 3] + (random() - 0.5) * scale[i % 3]);
    const meshes = [
        soup(40, [20, 20, 20], [0, 0, 0]),
        soup(40, [31.7, 12.9, 8.3], [-1234.567, 987.65, -45.3]),
        soup(40, [0.003, 400, 7], [1e-3, -250, 1e3]),
    ];
    const placements = [{ rotateZDeg: 30 }, { rotateXDeg: 33, rotateZDeg: -71 }, { faceNormal: [1, 2, 3] }];
    const clean = (v) => Number(v.toPrecision(9)) === v;
    for (const positions of meshes) {
        for (const pose of placements) {
            const modelToBed = placementRotation(pose);
            modelToBed[3] = 117.25;
            modelToBed[7] = 93.5;
            for (const parts of [[positions], [positions, soup(20, [5, 6, 7], [3, -4, 9])]]) {
                const { parts: encoded, item } = encodeParts(parts, modelToBed);
                assert.ok(item.slice(0, 12).every(clean) && encoded.every(({ shift }) => shift.every(clean)));
                let low = Infinity, drop;
                const extent = Math.max(...parts.flatMap((part) => [...part].map(Math.abs)), 1);
                encoded.forEach(({ local, shift }, p) => {
                    for (let k = 0; k < 3; k++) {
                        const axis = local.filter((_, i) => i % 3 === k);
                        assert.equal(Math.min(...axis), -Math.max(...axis), "the slicer finds the part already centred");
                    }
                    const placed = partMatrix(item, shift);
                    // Every part moves with the model: the same in XY, and by one drop onto the bed in Z.
                    let error = 0;
                    for (let i = 0; i < local.length; i += 3) {
                        const a = apply(placed, [local[i], local[i + 1], local[i + 2]]);
                        const b = apply(modelToBed, [parts[p][i], parts[p][i + 1], parts[p][i + 2]]);
                        if (p === 0) low = Math.min(low, a[2]);
                        drop ??= a[2] - b[2];
                        error = Math.max(error, Math.hypot(a[0] - b[0], a[1] - b[1]), Math.abs(a[2] - b[2] - drop));
                    }
                    assert.ok(error < extent * 2 ** -23, `placed within one binary32 step at the object's extent (${error} mm)`);
                });
                const digit = 10 ** (Math.floor(Math.log10(Math.abs(item[11]))) - 8);
                assert.ok(Math.abs(low) <= digit / 2, `the lowest model vertex is on the bed to the lift's ninth digit, as --ensure-on-bed puts it (${low} mm)`);
            }
        }
    }
});

// Discovery tools that stand in for plutil, codesign and the sandboxed `--help` probe.
function fakeTools({ version = "2.5.3", bundleId = "com.orcaslicer.OrcaSlicer", signed = true, options, probe } = {}) {
    const calls = { info: 0, verify: 0, help: 0 };
    const listed = options ?? Object.keys(runner.REQUIRED_CLI_OPTIONS);
    const tools = {
        info: async () => { calls.info++; return { bundleId, version }; },
        verify: async () => { calls.verify++; return { ok: signed, detail: signed ? "" : "a sealed resource is missing or invalid" }; },
        help: async () => {
            calls.help++;
            return probe ?? { code: 0, stdout: `OrcaSlicer-${version}:\nOPTIONS:\n${listed.map((o) => ` ${o}   does something`).join("\n")}\n` };
        },
    };
    return { tools, calls };
}

test("discovery finds any compatible version and records it, with the preset version derived from it", async (t) => {
    const { app } = fakeApp(tempDir(t));
    for (const [version, preset] of [["2.5.3", "2.5.3.0"], ["2.6.1", "2.6.1.0"], ["3.0.0-beta", "3.0.0.0"]]) {
        const found = await detectOrca({ locations: [app], env: {}, tools: fakeTools({ version }).tools, platform: "darwin" });
        assert.deepEqual([found.version, found.presetVersion, found.source, found.profiles.format, found.profiles.version], [version, preset, "standard", "opc", 2]);
        assert.deepEqual(found.candidates, [{ path: app, status: "selected" }]);
    }
});

test("discovery separates identity from compatibility and names the missing capability", async (t) => {
    const { app } = fakeApp(tempDir(t));
    const detect = (opts) => detectOrca({ locations: [app], env: {}, platform: "darwin", tools: fakeTools(opts).tools });
    await assert.rejects(detectOrca({ locations: [app], tools: fakeTools().tools, platform: "linux" }), { code: "engine_unavailable" });
    await assert.rejects(detect({ bundleId: "com.example.Other" }), (e) => e.code === "engine_untrusted" && /bundle identifier is com\.example\.Other/.test(e.message));
    await assert.rejects(detect({ signed: false }), (e) => e.code === "engine_untrusted" && /signature check for the OrcaSlicer team XQK7C38HH5/.test(e.message));
    await assert.rejects(detect({ version: "9.0.0", options: ["--slice", "--datadir"] }),
        (e) => e.code === "engine_incompatible" && /OrcaSlicer 9\.0\.0 at .* lacks command-line options --load-settings \(printer and process presets\),/.test(e.message)
            && /--export-statistics \(statistics\.json\)/.test(e.message));
    await assert.rejects(detect({ version: "nightly" }), (e) => e.code === "engine_incompatible" && /not major\.minor\.patch/.test(e.message));
    await assert.rejects(detect({ probe: { code: null, timedOut: true, stdout: "" } }), (e) => e.code === "engine_incompatible" && /--help, sandboxed\) timed out/.test(e.message));
});

test("discovery reports unsupported profile layouts precisely", async (t) => {
    const root = tempDir(t);
    const { app } = fakeApp(root);
    const profiles = path.join(app, "Contents", "Resources", "profiles");
    const detect = () => detectOrca({ locations: [app], env: {}, platform: "darwin", tools: fakeTools().tools });
    const acme = readFileSync(path.join(profiles, "Acme.opc"));
    const v3 = Buffer.from(acme);
    v3.writeUInt32LE(3, 4);
    writeFileSync(path.join(profiles, "Acme.opc"), v3);
    await assert.rejects(detect(), (e) => e.code === "engine_incompatible" && /preset caches in format 3; print-review reads format 2/.test(e.message));
    rmSync(profiles, { recursive: true });
    mkdirSync(profiles);
    writeFileSync(path.join(profiles, "Acme.json"), "{}");
    await assert.rejects(detect(), (e) => e.code === "engine_incompatible" && /JSON files without preset caches \(\.opc\)/.test(e.message));
    writeFileSync(path.join(profiles, "Acme.opc"), acme);
    await assert.rejects(detect(), (e) => e.code === "engine_incompatible" && /no OrcaFilamentLibrary\.opc/.test(e.message));
});

test("discovery tries standard locations in order and an explicit location alone", async (t) => {
    const first = fakeApp(tempDir(t)).app;
    const second = fakeApp(tempDir(t)).app;
    const missing = path.join(tempDir(t), "OrcaSlicer.app");
    const ok = fakeTools().tools;
    const both = await detectOrca({ locations: [first, second], env: {}, platform: "darwin", tools: ok });
    assert.equal(both.path, first);
    assert.deepEqual(both.candidates.map((c) => c.status), ["selected", "installed, not used: an earlier location was usable"]);
    const skip = await detectOrca({ locations: [missing, second], env: {}, platform: "darwin", tools: ok });
    assert.deepEqual([skip.path, skip.candidates[0].status], [second, "not found"]);
    await assert.rejects(detectOrca({ locations: [missing], env: {}, platform: "darwin", tools: ok }),
        (e) => e.code === "engine_unavailable" && /Install OrcaSlicer/.test(e.message) && /PRINT_REVIEW_ORCASLICER/.test(e.message));
    // An incompatible first install is reported, not silently skipped, when nothing else is usable.
    await assert.rejects(detectOrca({ locations: [first, missing], env: {}, platform: "darwin", tools: fakeTools({ options: ["--slice"] }).tools }),
        (e) => e.code === "engine_incompatible" && /lacks command-line options/.test(e.message) && /also looked at .*: not found/.test(e.message));

    const viaEnv = await detectOrca({ locations: [first], env: { PRINT_REVIEW_ORCASLICER: `${second}/` }, platform: "darwin", tools: ok });
    assert.deepEqual([viaEnv.path, viaEnv.source], [second, "environment"]);
    const viaInput = await detectOrca({ location: second, locations: [first], env: { PRINT_REVIEW_ORCASLICER: first }, platform: "darwin", tools: ok });
    assert.deepEqual([viaInput.path, viaInput.source], [second, "input"]);
    await assert.rejects(detectOrca({ location: missing, locations: [first], env: {}, platform: "darwin", tools: ok }),
        (e) => e.code === "engine_unavailable" && /given by the orcaslicer input/.test(e.message));
    await assert.rejects(detectOrca({ location: "OrcaSlicer.app", env: {}, platform: "darwin", tools: ok }), { code: "invalid_input" });
});

test("discovery is cached until the app or its preset caches change", async (t) => {
    const { app } = fakeApp(tempDir(t));
    const { tools, calls } = fakeTools();
    const detect = () => detectOrca({ locations: [app], env: {}, platform: "darwin", tools });
    const a = await detect();
    await detect();
    assert.deepEqual(calls, { info: 1, verify: 1, help: 1 });
    appendFileSync(path.join(app, "Contents", "Resources", "profiles", "Acme.opc"), "x");
    const b = await detect();
    assert.equal(calls.verify, 2);
    assert.notEqual(a.stamp, b.stamp);
    // A probe that could not run is retried rather than cached.
    const flaky = fakeTools({ probe: { code: null, error: new Error("spawn EAGAIN"), stdout: "" } });
    const { app: other } = fakeApp(tempDir(t));
    await assert.rejects(detectOrca({ locations: [other], env: {}, platform: "darwin", tools: flaky.tools }));
    await assert.rejects(detectOrca({ locations: [other], env: {}, platform: "darwin", tools: flaky.tools }));
    assert.equal(flaky.calls.help, 2);
});

test("parseHelp reads option names and every option the runner passes is required", () => {
    assert.deepEqual([...parseHelp(" --slice option      Slice\n --datadir   Load\nPrint setting priorities:\n\t1) --not-an-option\n")], ["--slice", "--datadir"]);
    const argv = runner.buildArgv({ datadir: "/d", machineFile: "/m", processFile: "/p", filamentFiles: ["/f"], overrides: {}, input: "/i", out: "/o", debugLog: "/l" });
    const used = new Set(argv.filter((a) => /^--[a-z]/.test(a)));
    assert.deepEqual([...used].filter((o) => !(o in runner.REQUIRED_CLI_OPTIONS)), []);
});

// A stand-in for sandbox-exec + OrcaSlicer: records each call and writes outputs into --outputdir.
function fakeEngine(behaviour = () => ({ code: 0 })) {
    const calls = [];
    const spawn = (file, args, options) => {
        const call = { file, args, options };
        calls.push(call);
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        setImmediate(() => {
            const argv = args.slice(args.indexOf(args.find((a) => a.endsWith("/MacOS/OrcaSlicer"))) + 1);
            const out = argv[argv.indexOf("--outputdir") + 1];
            call.datadir = readdirSync(path.join(argv[argv.indexOf("--datadir") + 1], "system")).sort();
            call.presets = argv[argv.indexOf("--load-settings") + 1].split(";").concat(argv[argv.indexOf("--load-filaments") + 1].split(";")).map((f) => JSON.parse(readFileSync(f, "utf8")));
            call.input = readFileSync(argv.at(-1));
            const { code, log, gcode } = behaviour(argv, calls.length);
            if (code === 0) {
                writeFileSync(path.join(out, "plate_1.gcode"), gcode ?? "; HEADER_BLOCK_START\n; total layer number: 50\n; max_z_height: 10.00\n; HEADER_BLOCK_END\n;LAYER_CHANGE\nG1 X1 Y1 E1\n");
                writeFileSync(path.join(out, "plate_1.statistics.json"), JSON.stringify({ version: 1, summary: { time: 600.25, weight: 3.5, layer_count: 50, filaments: [{ id: 1, length: 1000.123, weight: 3.5, volume: 2800 }], features: { "Outer wall": { time: 100, volume: 600, weight: 0.75 } } } }));
            }
            if (log && argv.includes("--logfile")) writeFileSync(argv[argv.indexOf("--logfile") + 1], log);
            child.emit("close", code, null);
        });
        return child;
    };
    return { spawn, calls };
}

async function sliceSetup(t) {
    const root = tempDir(t);
    const { engine } = fakeApp(root);
    const workspace = path.join(root, "workspace");
    const model = path.join(root, "part.stl");
    writeFileSync(model, binaryStl(boxTriangles([-5, -5, -2], [5, 5, 8])));
    return { root, engine, workspace, model, detect: async () => engine };
}

async function filamentSetup(t, folder = "default", factory = {}) {
    const tools = await sliceSetup(t);
    const presets = structuredClone(FIXTURE_PROFILES);
    Object.assign(presets.OrcaFilamentLibrary.filament[0].config, { filament_flow_ratio: "1", nozzle_temperature: "215", ...factory });
    presets.Acme.filament[0].settingId = "AcmeFactoryPLA";
    writeProfiles(tools.engine.profilesDir, presets);
    const store = path.join(tools.root, "Library", "Application Support", "OrcaSlicer");
    const dir = path.join(store, "user", folder, "filament");
    mkdirSync(path.join(dir, "base"), { recursive: true });
    if (folder !== "default") writeFileSync(path.join(store, "OrcaSlicer.conf"), JSON.stringify({ app: { preset_folder: folder, sync_user_preset: "false" } }));
    const put = (name, values, base = false) => {
        const file = path.join(dir, base ? "base" : "", `${name}.json`);
        writeFileSync(file, JSON.stringify({ name, from: "User", version: "2.5.3.0", ...values }));
        return file;
    };
    const machine = "Acme One 0.4 nozzle";
    const list = (extra) => listProfiles({ type: "filament", machine, ...extra }, tools);
    return { ...tools, dir, put, machine, list };
}

test("local Orca filaments resolve base and factory values, compatibility and content without polluting the signed catalog", async (t) => {
    const { put, list, machine } = await filamentSetup(t);
    const base = put("Base", { inherits: "Acme PLA", filament_flow_ratio: ["0.96"] }, true);
    put("Blue", { inherits: "Base", compatible_prints: ["0.20mm Acme"], filament_notes: "private" });
    const { presets } = await list({ process: "0.20mm Acme" });
    const blue = presets.find((f) => f.name === "Blue");
    assert.equal(blue.inherits, "Base");
    assert.equal(blue.filamentType, "PLA");
    assert.deepEqual(blue.compatible, { machine: true, process: true });
    assert.deepEqual(blue.values, { filament_flow_ratio: ["0.96"], nozzle_temperature: "215" });
    assert.ok(presets.some((p) => p.name === "Acme PLA"));
    assert.ok(!JSON.stringify(presets).includes("private"));
    assert.equal((await list({ search: "Blue", machine: "Acme Two 0.6 nozzle" })).total, 0);
    assert.equal((await list({ search: "Blue", machine, process: "0.30mm Acme Two" })).total, 0);
    const { settings } = await list({ type: "setting", scope: "object", filaments: [blue.presetId], search: "filament_flow_ratio" });
    assert.deepEqual(settings[0].presetValue, ["0.96"]);
    appendFileSync(base, "\n");
    const [changed] = (await list({ search: "Blue" })).presets;
    assert.equal(changed.presetId, blue.presetId);
    assert.notEqual(changed.sha256, blue.sha256);
    assert.equal(changed.fileSha256, blue.fileSha256);
});

test("only local regular user filaments can participate; duplicates, unsafe files and broken parents are reported", async (t) => {
    const { put, list, dir, root } = await filamentSetup(t);
    const parent = { inherits: "Acme PLA" };
    put("Bad", { ...parent, filament_start_gcode: ["M123"] });
    put("End", { ...parent, filament_end_gcode: ["M123"] });
    put("Path", { ...parent, output_filename_format: ["other"] });
    put("Wrong", { ...parent, type: "process" });
    put("Missing", { inherits: "Not here" });
    put("Loop", { inherits: "Loop" });
    put("Duplicate", parent, true);
    put("duplicate", parent);
    put("Acme PLA", parent);
    symlinkSync(path.join(root, "missing"), path.join(dir, "Link.json"));
    linkSync(put("Linked", parent), path.join(root, "other"));
    const { presets, skipped } = await list();
    assert.equal(skipped.length, 11);
    assert.ok(!presets.some((f) => f.origin === "local"));
    assert.equal(presets.filter((p) => p.name === "Acme PLA").length, 1);
    rmSync(path.join(dir, "base"), { recursive: true });
    symlinkSync(root, path.join(dir, "base"));
    await assert.rejects(list(), { code: "preset_store" });
});

test("local slots are isolated from trials, and saved Slice profiles pin the exact preset and parent", async (t) => {
    const { resolveProfile } = await import(`${lib}/slicing.mjs`);
    const { profileFromJob, storeProfile, readProfiles } = await import(`${lib}/slice-profiles.mjs`);
    const tools = await filamentSetup(t);
    const { workspace, machine, put, model, list, dir } = tools;
    const root = put("Root", { filament_type: ["PLA"], filament_flow_ratio: ["0.97"] }, true);
    const file = put("Green", { inherits: "Root", compatible_printers: [machine], filament_notes: "private", other: "metadata" });
    const bytes = readFileSync(file);
    put("Unselected", { inherits: "Acme PLA" });
    const [green] = (await list({ search: "Green" })).presets;
    const snapshots = [];
    const fake = fakeEngine((argv) => {
        const staged = path.join(argv[argv.indexOf("--datadir") + 1], "user", "default", "filament");
        snapshots.push([readdirSync(staged).sort(), readdirSync(path.join(staged, "base"))]);
        return { code: 0 };
    });
    tools.spawn = fake.spawn;
    const request = { files: [model], machine, filaments: [green.presetId] };
    const result = await slice(request, tools);
    const job = JSON.parse(readFileSync(path.join(result.artifact.path, "job.json")));
    assert.equal(job.profiles.filaments[0].local.fileSha256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(job.profiles.filaments[0].sha256, green.sha256);
    assert.ok(!JSON.stringify(job.profiles).includes("private"));
    const profile = profileFromJob(job);
    assert.deepEqual(profile, (await resolveProfile({ machine, filaments: ["Green"] }, tools)).resolved);
    assert.deepEqual(profile.filaments, ["Green"]);
    await storeProfile(workspace, profile);
    const saved = (await readProfiles(workspace)).profiles[0];
    const trial = await slice({ ...request, trial: true, overrides: { filament_flow_ratio: 1.02 } }, tools);
    assert.ok(trial.trial);
    assert.deepEqual(readFileSync(file), bytes);
    assert.deepEqual(snapshots, Array(2).fill([["base", "filament-1.json"], ["Root.json"]]));
    assert.notEqual(fake.calls[0].options.cwd, fake.calls[1].options.cwd);
    for (const call of fake.calls) {
        assert.ok(!call.args.join(" ").includes(dir));
        assert.equal(call.presets[2].inherits, "Root");
        assert.equal(call.presets[2].filament_notes, undefined);
        assert.equal(call.presets[2].other, undefined);
    }
    await assert.rejects(slice({ ...request, machine: "Acme Two 0.6 nozzle" }, tools), { code: "incompatible_profile" });
    appendFileSync(root, "\n");
    const replay = () => slice({ files: [model], profileId: saved.profileId }, { ...tools, profile: saved });
    await assert.rejects(replay(), { code: "profile_changed" });
    rmSync(file);
    await assert.rejects(replay(), { code: "profile_changed" });
    assert.equal(fake.calls.length, 2);
});

async function calibration(t, onSlice = () => {}, account, { factory, local } = {}) {
    const tools = await filamentSetup(t, account?.folder, factory);
    const { machine, model, list, put, dir } = tools;
    const original = { inherits: "Acme PLA", compatible_prints: ["0.20mm Acme"], filament_flow_ratio: ["0.96"],
        nozzle_temperature: ["218"], filament_settings_id: ["Matte"], filament_notes: "Batch 4", custom_metadata: { value: 37 }, ...local };
    const file = put("Matte", original);
    const info = path.join(dir, "Matte.info");
    if (account?.metadata) writeFileSync(info, account.metadata);
    const bytes = readFileSync(file);
    const { presets: [preset], storeId } = await list({ search: "Matte" });
    const { spawn, calls } = fakeEngine((argv, n) => {
        const staged = calls[n - 1].presets[2];
        const { name, inherits, filament_flow_ratio } = staged;
        const value = onSlice(n, file, staged) ?? filament_flow_ratio?.[0] ?? "1";
        return { code: 0, gcode: `; CONFIG_BLOCK_START
; printer_settings_id = print-review machine
; print_settings_id = print-review process
; filament_settings_id = "${name}"
; inherits_group = "0.20mm Acme";"${inherits}";"${machine}"
; nozzle_diameter = 0.4
; filament_diameter = 1.75
; filament_type = PLA
; layer_height = 0.2
; initial_layer_print_height = 0.2
; wall_loops = 2
; sparse_infill_density = 15%
; enable_support = 0
; filament_flow_ratio = ${value}
; CONFIG_BLOCK_END
;LAYER_CHANGE
;Z:0.2
;HEIGHT:0.2
G1 Z0.2
G1 X1 Y1 E1
G1 X10 E2
` };
    });
    const update = { op: "update", source: preset.presetId, expectedSha256: preset.sha256 };
    const save = (input) => saveFilamentPreset({ machine, storeId, settings: { filament_flow_ratio: 1.01 }, ...input },
        { ...tools, spawn, request: { files: [model] } });
    return { ...tools, file, info, bytes, calls, spawn, update, save };
}

test("filament calibration keeps the build plate in each project, not in the preset or CLI overrides", async (t) => {
    const buildPlate = "Textured PEI Plate";
    const tools = await calibration(t, (n, file, staged) => `${staged.filament_flow_ratio[0]}\n; curr_bed_type = ${buildPlate}`);
    const { update, save, calls, file, bytes, machine, model } = tools;
    const input = { machine, files: [model], filaments: [update.source], trial: true, buildPlate };
    for (const extra of [{ trial: false }, { engine: "bambu" }, { overrides: { curr_bed_type: "Cool Plate" } }, { modifiers: [] }]) {
        await assert.rejects(slice({ ...input, ...extra }, tools), { code: "invalid_input" });
    }
    await assert.rejects(save({ ...update, buildPlate: "unknown" }), { code: "invalid_input" });
    assert.equal(calls.length, 0);
    const baseline = await slice(input, tools);
    assert.equal(baseline.profileId, undefined);
    assert.equal(baseline.buildPlate, buildPlate);
    assert.deepEqual(baseline.overrides, {});
    const saved = await save({ ...update, buildPlate });
    assert.equal(saved.verification.buildPlate, buildPlate);
    assert.equal(calls.length, 4);
    for (const { input, args } of calls) {
        assert.deepEqual(JSON.parse(readZip(input).get("Metadata/project_settings.config")()), { curr_bed_type: buildPlate });
        assert.ok(!args.some((a) => a.startsWith("--curr-bed-type")));
    }
    assert.deepEqual(JSON.parse(readFileSync(file)), { ...JSON.parse(bytes), filament_flow_ratio: ["1.01"] });
});

test("a different plate on fresh replay rolls the filament back", async (t) => {
    const { save, update, file, bytes, calls } = await calibration(t, (n, file, staged) =>
        `${staged.filament_flow_ratio[0]}\n; curr_bed_type = ${n === 3 ? "Cool Plate" : "Textured PEI Plate"}`);
    await assert.rejects(save({ ...update, buildPlate: "Textured PEI Plate" }), { code: "preset_unverified", message: /rolled back.*build plate/ });
    assert.equal(calls.length, 3);
    assert.deepEqual(readFileSync(file), bytes);
});

test("native patch trials and saves follow the named nozzle and keep the other row, inheritance and metadata", async (t) => {
    const standard = "Direct Drive Standard", highFlow = "Direct Drive High Flow";
    const factory = { filament_extruder_variant: [standard, highFlow], pressure_advance: "0.02,0.039",
        enable_pressure_advance: "0,1", filament_flow_ratio: "0.98,0.95", filament_cost: "18", overhang_fan_threshold: "25%",
        filament_flush_temp_fast: "0", filament_start_gcode: [""], filament_settings_id: ["Acme PLA"], nozzle_temperature: "215,225" };
    const local = { filament_extruder_variant: [highFlow, standard], filament_flow_ratio: ["nil", "0.97"],
        pressure_advance: ["0.039", "0.021"], nozzle_temperature: ["nil"] };
    const simulate = (n, file, staged) => `0.97
; filament_extruder_variant = "${standard}"
; enable_pressure_advance = ${staged.enable_pressure_advance?.[1] ?? 0}
; pressure_advance = ${staged.pressure_advance[1]}
; filament_cost = ${staged.filament_cost?.[0] ?? 18}
; filament_vendor = "${staged.filament_vendor?.[0] ?? "Generic"}"
; overhang_fan_threshold = ${staged.overhang_fan_threshold?.[0] ?? "25%"}`;
    const tools = await calibration(t, simulate, account, { factory, local });
    const { file, bytes, info, machine, list, update, save, calls, model } = tools;
    const filaments = [update.source];
    const read = () => list({ type: "setting", scope: "filament", filaments });
    const result = await read();
    assert.deepEqual(result.variants, [highFlow, standard]);
    const fields = Object.fromEntries(result.settings.map((f) => [f.key, f]));
    assert.deepEqual(fields.enable_pressure_advance.presetValue, ["1", "0"]);
    assert.equal(fields.enable_pressure_advance.localValue, null);
    assert.deepEqual(fields.filament_flow_ratio.localValue, ["nil", "0.97"]);
    assert.deepEqual(fields.filament_flow_ratio.presetValue, ["0.95", "0.97"]);
    assert.deepEqual(fields.nozzle_temperature.presetValue, ["225", "215"]);
    assert.equal(fields.filament_cost.entries, 1);
    assert.equal(fields.filament_start_gcode, undefined);
    assert.equal(fields.filament_settings_id, undefined);
    const settings = { enable_pressure_advance: [true, true], pressure_advance: ["0.039", 0.027],
        filament_vendor: "Synthetic PLA", filament_cost: 21, overhang_fan_threshold: "25%", filament_flush_temp_fast: [230] };
    const input = { machine, filaments, files: [model], expectedSha256: result.sha256, trial: true, filamentPatch: settings };
    for (const extra of [{ trial: false }, { overrides: { pressure_advance: 0.05 } }, { filaments: [...filaments, ...filaments] },
        { expectedSha256: undefined }, { engine: "bambu" }]) {
        await assert.rejects(slice({ ...input, ...extra }, tools), { code: "invalid_input" });
    }
    await assert.rejects(slice({ ...input, expectedSha256: "0".repeat(64) }, tools), { code: "preset_conflict" });
    for (const bad of [{ enable_pressure_advance: ["1", "yes"] }, { pressure_advance: 0.027 }, { pressure_advance: [-1, 0.02] },
        { overhang_fan_threshold: "unknown" }, { filament_flush_temp_fast: -1 }, { filament_cost: [1, 2] },
        { filament_start_gcode: ["G28"] }, { filament_settings_id: ["New"] }]) {
        await assert.rejects(save({ ...update, settings: bad }), { code: "invalid_input" });
    }
    assert.equal(calls.length, 0);
    const trial = await slice(input, tools);
    assert.deepEqual(trial.overrides, {});
    assert.equal(trial.profileId, undefined);
    assert.equal(trial.profiles.filaments[0].sourceSha256, update.expectedSha256);
    assert.deepEqual(trial.profiles.filaments[0].patch.pressure_advance, ["0.039", "0.027"]);
    assert.deepEqual(readFileSync(file), bytes);
    assert.equal(readFileSync(info, "utf8"), account.metadata);
    const saved = await save({ ...update, settings });
    assert.equal(saved.sync.operation, "update");
    const { verification } = saved;
    assert.equal(verification.selected, standard);
    assert.equal(verification.fields[1].observedIndex, 1);
    assert.deepEqual(verification.changes.slice(0, 2), [
        { key: "enable_pressure_advance", before: 0, effective: 1 }, { key: "pressure_advance", before: 0.021, effective: 0.027 },
    ]);
    assert.ok(verification.fields.at(-1).unavailable);
    assert.ok(!verification.changes.some((c) => c.key === "filament_flush_temp_fast"));
    assert.deepEqual(JSON.parse(readFileSync(file)), { ...JSON.parse(bytes), ...trial.profiles.filaments[0].patch });
    assert.deepEqual((await read()).settings.find((f) => f.key === "filament_flow_ratio"), fields.filament_flow_ratio);
    assert.deepEqual(calls.at(-1).presets[2], calls[0].presets[2]);
});

test("multi-row patches cannot change hidden rows or use a partial set of nozzle labels", async (t) => {
    const factory = { filament_extruder_variant: ["Standard", "High Flow"], pressure_advance: "0.02,0.039", filament_flow_ratio: "0.98,0.95" };
    const local = { filament_flow_ratio: ["0.97", "0.94"] };
    const { list, put, update, machine, model, calls, file, bytes, ...tools } = await calibration(t, undefined, undefined, { factory, local });
    const filaments = [update.source];
    const read = (filaments) => list({ type: "setting", scope: "filament", filaments });
    const field = (await read(filaments)).settings.find((f) => f.key === "filament_flow_ratio");
    assert.deepEqual(field.localValue, ["0.97", "0.94"]);
    assert.deepEqual(field.presetValue, ["0.97", "0.97"]);
    const trial = { machine, files: [model], filaments, expectedSha256: update.expectedSha256, trial: true, filamentPatch: { pressure_advance: [0.027, 0.039] } };
    await assert.rejects(slice(trial, tools), { code: "invalid_input", message: /unlabeled filament_flow_ratio/ });
    put("Partial", { inherits: "Acme PLA", filament_extruder_variant: ["Standard"] });
    const { presets: [partial] } = await list({ search: "Partial" });
    assert.equal((await read([partial.presetId])).settings.find((f) => f.key === "pressure_advance").supported, false);
    await assert.rejects(slice({ ...trial, filaments: [partial.presetId], expectedSha256: partial.sha256, filamentPatch: { pressure_advance: 0.027 } }, tools),
        { code: "invalid_input", message: /Unsupported pressure_advance layout/ });
    assert.equal(calls.length, 0);
    assert.deepEqual(readFileSync(file), bytes);
});

test("a wrong, missing or ignored nozzle value never verifies as a successful patch", async (t) => {
    const factory = { filament_extruder_variant: ["Standard", "High Flow"], pressure_advance: "0.02,0.039" };
    const tools = await calibration(t, () => response, undefined, { factory });
    const { save, update, file, bytes } = tools;
    let response;
    for (response of ['1\n; pressure_advance = 0.027', '1\n; filament_extruder_variant = "Standard"',
        '1\n; filament_extruder_variant = "Standard"\n; pressure_advance = 0.039',
        '1\n; filament_extruder_variant = "Standard"\n; pressure_advance = 0.027']) {
        await assert.rejects(save({ ...update, settings: { pressure_advance: [0.027, 0.041] } }), { code: "preset_unverified" });
        assert.deepEqual(readFileSync(file), bytes);
    }
});

test("saving a local calibration preserves all other fields, backs up exact bytes and verifies by reloading without overrides", async (t) => {
    const { dir, file, info, bytes, calls, save, update, list } = await calibration(t);
    const saved = await save(update);
    assert.equal(saved.sync.status, "local");
    assert.ok(!existsSync(info));
    assert.deepEqual(readFileSync(path.join(dir, saved.backup.file)), bytes);
    assert.equal(saved.backup.target, "Matte.json");
    assert.equal(saved.backup.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.deepEqual(JSON.parse(readFileSync(file)), { ...JSON.parse(bytes), filament_flow_ratio: ["1.01"] });
    assert.deepEqual(saved.verification.changes, [{ key: "filament_flow_ratio", before: 0.96, effective: 1.01 }]);
    assert.ok(saved.verification.verified);
    assert.match(saved.verification.candidate, /^trial:/);
    assert.equal(saved.preset.sha256, (await list({ search: "Matte" })).presets[0].sha256);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map((c) => c.presets[2].filament_flow_ratio), [["0.96"], ["1.01"], ["1.01"]]);
    assert.ok(calls.every((c) => !c.args.some((arg) => arg.startsWith("--filament-flow-ratio"))));
    await assert.rejects(save(update), { code: "preset_conflict" });
    const derived = await save({ op: "create", name: "Matte Plus", source: saved.preset.presetId, expectedSha256: saved.preset.sha256 });
    assert.equal(derived.backup, null);
    const sibling = JSON.parse(readFileSync(path.join(dir, "Matte Plus.json")));
    assert.equal(sibling.inherits, "Acme PLA");
    assert.deepEqual(sibling.nozzle_temperature, ["218"]);
    assert.deepEqual(sibling.compatible_prints, ["0.20mm Acme"]);
    assert.deepEqual(sibling.filament_settings_id, ["Matte Plus"]);
    assert.equal(sibling.filament_notes, "Batch 4");
    assert.deepEqual(sibling.custom_metadata, { value: 37 });
    assert.ok(!JSON.stringify(calls.map((c) => c.presets)).includes("Batch 4"));
});

test("factory writes, conflicting names, paths, scripts and invalid settings fail before any calibration runs", async (t) => {
    const { file, bytes, calls, save, update } = await calibration(t);
    await assert.rejects(save({ ...update, source: "Acme PLA" }), { code: "factory_preset" });
    await assert.rejects(save({ ...update, expectedSha256: undefined }), { code: "invalid_input" });
    await assert.rejects(save({ op: "create", name: "New", storeId: undefined, source: "Acme PLA" }), { code: "invalid_input" });
    for (const name of ["Matte", "MATTE", "Acme PLA", "fdm_filament_common"]) {
        await assert.rejects(save({ op: "create", name, source: "Acme PLA" }), { code: "preset_conflict" });
    }
    for (const name of ["../escape", ".hidden", "base/Blue", "a\\b", "invalid.json"]) {
        await assert.rejects(save({ op: "create", name, source: "Acme PLA" }), { code: "invalid_input" });
    }
    for (const settings of [{}, { inherits: 1 }, { wall_loops: 3 }, { filament_start_gcode: 1 }, { post_process: "no" },
        { filament_vendor: "../other" }, { user_id: "other" }, { sync_info: "create" }, { filament_settings_id: ["Other"] },
        { filament_extruder_variant: ["Other"] }, { includes: ["Other"] }, { filament_notes: ["note"] }, { filament_type: ["PLA"] },
        { nozzle_temperature: 218.5 }, ...[true, "1.02 mm", [1, 1], [], {}, null, NaN, -1, 0, 2.1].map((filament_flow_ratio) => ({ filament_flow_ratio }))]) {
        await assert.rejects(save({ ...update, settings }), { code: "invalid_input" });
    }
    assert.equal(calls.length, 0);
    assert.deepEqual(readFileSync(file), bytes);
});

test("a silently ignored patch fails before publication or queueing", async (t) => {
    const { dir, file, bytes, info, save, update } = await calibration(t, () => "0.96", account);
    const entries = readdirSync(dir);
    await assert.rejects(save(update), { code: "preset_unverified", message: /got 0\.96/ });
    assert.deepEqual(readdirSync(dir), entries);
    assert.deepEqual(readFileSync(file), bytes);
    assert.equal(readFileSync(info, "utf8"), account.metadata);
});

const ignoreOnReplay = (n) => n % 3 === 0 ? "0.96" : undefined;

test("failed G-code verification restores an update and removes an unverified creation", async (t) => {
    const { dir, file, bytes, save, update } = await calibration(t, ignoreOnReplay);
    await assert.rejects(save(update), { code: "preset_unverified", message: /rolled back.*0\.96.*Backup/ });
    assert.deepEqual(readFileSync(file), bytes);
    const saved = readdirSync(dir).find((f) => f.startsWith(".print-review-"));
    assert.deepEqual(readFileSync(path.join(dir, saved, "previous.bak")), bytes);
    await assert.rejects(save({ op: "create", name: "New", source: "Acme PLA" }), { code: "preset_unverified" });
    assert.ok(!existsSync(path.join(dir, "New.json")));
});

test("conflicting G-code values cannot verify a calibration even when the first matches", async (t) => {
    const { file, bytes, save, update } = await calibration(t, (n) => n === 3 ? "1.01\n; filament_flow_ratio = 0.96" : undefined);
    await assert.rejects(save(update), { code: "preset_unverified", message: /rolled back.*Conflicting values/ });
    assert.deepEqual(readFileSync(file), bytes);
});

test("another editor's changes win both before publication and during rollback", async (t) => {
    for (const when of [1, 2, 3]) {
        const { file, save, update } = await calibration(t, (n, file) => {
            if (n === when) writeFileSync(file, "concurrent edit");
        });
        await assert.rejects(save(update), { code: "preset_conflict" });
        assert.equal(readFileSync(file, "utf8"), "concurrent edit");
    }
});

function mockFileOperation(t, method, handler) {
    const original = fs[method];
    const hook = t.mock.method(fs, method, (...args) => handler(original, ...args));
    syncBuiltinESMExports();
    t.after(() => {
        hook.mock.restore();
        syncBuiltinESMExports();
    });
}

test("two edits racing rollback keep both revisions and the original backup", async (t) => {
    const { dir, file, bytes, save, update } = await calibration(t, ignoreOnReplay);
    const target = await fs.realpath(file);
    let moves = 0;
    mockFileOperation(t, "rename", async (rename, from, to) => {
        if (from !== target || ++moves !== 2) return rename(from, to);
        writeFileSync(file, "edit just before rollback");
        await rename(from, to);
        writeFileSync(file, "new occupant");
    });
    await assert.rejects(save(update), (error) => {
        assert.equal(error.code, "preset_conflict");
        const recovery = readdirSync(dir).find((f) => f.startsWith(".print-review-"));
        assert.equal(readFileSync(file, "utf8"), "new occupant");
        assert.deepEqual(readFileSync(path.join(dir, recovery, "previous.bak")), bytes);
        const displaced = path.join(recovery, "unverified.bak");
        assert.equal(readFileSync(path.join(dir, displaced), "utf8"), "edit just before rollback");
        assert.ok(error.message.includes(displaced));
        return true;
    });
});

test("account changes cannot redirect creation, replay or rollback to a same-named preset", async (t) => {
    for (const when of [1, 2, 3]) {
        const { dir, file, bytes, save, update, list, calls } = await calibration(t, (n) => {
            if (n === when) writeFileSync(config, JSON.stringify({ app: { preset_folder: "account-B" } }));
        });
        const config = path.resolve(dir, "../../..", "OrcaSlicer.conf");
        const other = path.resolve(dir, "../..", "account-B", "filament");
        mkdirSync(other, { recursive: true });
        writeFileSync(path.join(other, "Matte.json"), bytes);
        const original = await list();
        assert.equal(original.store, "default");
        await assert.rejects(save(update), { code: "preset_conflict" });
        assert.equal(calls.length, when);
        assert.deepEqual(readFileSync(file), bytes);
        assert.deepEqual(readFileSync(path.join(other, "Matte.json")), bytes);
        const current = await list({ search: "Matte" });
        assert.equal(current.store, "account");
        assert.notEqual(current.presets[0].presetId, update.source);
        assert.notEqual(current.storeId, original.storeId);
        assert.ok(!JSON.stringify(current).includes("account-B"));
        await assert.rejects(save({ op: "create", source: "Acme PLA", name: "New" }), { code: "preset_conflict" });
        await assert.rejects(save({ ...update, storeId: undefined }), { code: "preset_conflict" });
        assert.ok(!existsSync(path.join(other, "New.json")));
    }
});

test("sidecar edits, orphaned names, wrong owners and unsafe account selectors fail closed", async (t) => {
    const { dir, save, update, calls, list, put, file, bytes } = await calibration(t);
    const sidecar = path.join(dir, "Matte.info");
    writeFileSync(sidecar, "sync_info = \nsetting_id = existing-id\n");
    await assert.rejects(save(update), { code: "preset_conflict" });
    const [latest] = (await list({ search: "Matte" })).presets;
    appendFileSync(sidecar, "updated_time = 72\n");
    await assert.rejects(save({ ...update, expectedSha256: latest.sha256 }), { code: "preset_conflict" });
    writeFileSync(path.join(dir, "Taken.info"), "sync_info = delete\n");
    await assert.rejects(save({ op: "create", name: "taken", source: "Acme PLA" }), { code: "preset_conflict" });
    appendFileSync(sidecar, "user_id = another-account\n");
    put("Link", { inherits: "Acme PLA" });
    symlinkSync(sidecar, path.join(dir, "Link.info"));
    const refused = await list();
    assert.equal(refused.skipped.length, 2);
    assert.ok(!JSON.stringify(refused).includes("another-account"));
    const config = path.resolve(dir, "../../..", "OrcaSlicer.conf");
    for (const preset_folder of ["../default", "/elsewhere", "a/b", "..", null, false]) {
        writeFileSync(config, JSON.stringify({ app: { preset_folder } }));
        await assert.rejects(list(), { code: "preset_store" });
    }
    writeFileSync(config, "{");
    await assert.rejects(save(update), { code: "preset_store" });
    rmSync(config);
    symlinkSync(file, config);
    await assert.rejects(list(), { code: "preset_store" });
    assert.equal(calls.length, 0);
    assert.deepEqual(readFileSync(file), bytes);
});

const account = { folder: "fixture-owner", metadata: "sync_info = \nuser_id = fixture-owner\nsetting_id = fixture-setting\nbase_id = AcmeFactoryPLA\nupdated_time = 9007199254740993\n" };

test("account saves queue updates with the original revision and no changes to sync preferences", async (t) => {
    const metadata = `${account.metadata}extra = retained\n`.replaceAll("\n", "\r\n");
    const { dir, file, info, bytes, calls, save, update, list } = await calibration(t, undefined, { ...account, metadata });
    const config = path.resolve(dir, "../../..", "OrcaSlicer.conf");
    const original = readFileSync(config);
    const saved = await save(update);
    assert.equal(saved.sync.operation, "update");
    assert.equal(saved.sync.status, "queued");
    const queued = metadata.replace("sync_info = ", "sync_info = update");
    assert.equal(readFileSync(info, "utf8"), queued);
    assert.deepEqual(readFileSync(path.join(dir, saved.backup.file)), bytes);
    assert.equal(readFileSync(path.join(dir, saved.backup.sidecar.file), "utf8"), metadata);
    assert.equal(saved.backup.sidecar.sha256, createHash("sha256").update(metadata).digest("hex"));
    assert.equal(saved.backup.sidecar.savedSha256, createHash("sha256").update(queued).digest("hex"));
    assert.equal(saved.backup.sidecar.target, "Matte.info");
    assert.doesNotMatch(JSON.stringify([saved, await list(), calls.map((c) => c.presets)]), /fixture-owner|fixture-setting|9007199254740993|extra =/);
    const again = await save({ ...update, expectedSha256: saved.preset.sha256, settings: { filament_flow_ratio: 1.02 } });
    assert.equal(again.sync.operation, "update");
    assert.equal(readFileSync(info, "utf8"), queued);
    assert.deepEqual(readFileSync(config), original);
    assert.equal(JSON.parse(readFileSync(file)).filament_flow_ratio[0], "1.02");
});

test("account creations, copies and unsynced edits keep create pending until Orca assigns an ID", async (t) => {
    const { dir, file, info, save, update } = await calibration(t, undefined, { folder: account.folder });
    const expected = "sync_info = create\nuser_id = fixture-owner\nsetting_id = \nbase_id = AcmeFactoryPLA\nupdated_time = 0\n";
    const initial = await save(update);
    assert.equal(initial.sync.operation, "create");
    assert.equal(initial.backup.sidecar.file, null);
    assert.equal(readFileSync(info, "utf8"), expected);
    const next = await save({ ...update, expectedSha256: initial.preset.sha256, settings: { filament_flow_ratio: 1.02 } });
    assert.equal(next.sync.operation, "create");
    assert.equal(readFileSync(info, "utf8"), expected);
    await save({ ...update, expectedSha256: next.preset.sha256, op: "create", name: "Copy" });
    await save({ op: "create", source: "Acme PLA", name: "From factory" });
    for (const name of ["Copy", "From factory"]) assert.equal(readFileSync(path.join(dir, `${name}.info`), "utf8"), expected);
    assert.equal(JSON.parse(readFileSync(file)).filament_flow_ratio[0], "1.02");
});

test("derived account presets use the direct local base ID or wait for it, never the grandparent ID", async (t) => {
    const { dir, put, save, list } = await calibration(t, undefined, account);
    put("Base", { inherits: "Acme PLA", filament_flow_ratio: ["0.96"] }, true);
    const derive = async (name) => {
        const [base] = (await list({ search: "Base" })).presets;
        return save({ op: "create", name, source: base.presetId, expectedSha256: base.sha256 });
    };
    assert.equal((await derive("Waiting")).sync.waitingForParent, true);
    assert.match(readFileSync(path.join(dir, "Waiting.info"), "utf8"), /^base_id = $/m);
    writeFileSync(path.join(dir, "base", "Base.info"), account.metadata.replace("fixture-setting", "local-parent"));
    assert.equal((await derive("Ready")).sync.waitingForParent, false);
    assert.match(readFileSync(path.join(dir, "Ready.info"), "utf8"), /^base_id = local-parent$/m);
});

test("held operations, inconsistent identity and invalid revisions cannot be turned into uploads", async (t) => {
    const { info, file, bytes, calls, save, update, list } = await calibration(t, undefined, account);
    for (const metadata of [
        ...["hold", "save", "will_not_sync", "create", "unknown"].map((s) => account.metadata.replace("sync_info = ", `sync_info = ${s}`)),
        ...["", "oldID", "null"].map((id) => account.metadata.replace("fixture-setting", id)),
        account.metadata.replace("fixture-owner", ""), account.metadata.replace("AcmeFactoryPLA", "fixture-setting"),
        account.metadata.replace("9007199254740993", "not-a-time"), account.metadata.replace("9007199254740993", "9223372036854775808"),
    ]) {
        writeFileSync(info, metadata);
        const [preset] = (await list({ search: "Matte" })).presets;
        await assert.rejects(save({ ...update, expectedSha256: preset.sha256 }), { code: "preset_conflict" });
        assert.equal(readFileSync(info, "utf8"), metadata);
    }
    for (const metadata of [account.metadata.replace("fixture-owner", "different"), account.metadata.replace("sync_info = ", "sync_info = delete")]) {
        writeFileSync(info, metadata);
        await assert.rejects(save(update), { code: "preset_conflict" });
        assert.equal(readFileSync(info, "utf8"), metadata);
    }
    assert.equal(calls.length, 0);
    assert.deepEqual(readFileSync(file), bytes);
});

test("failed verification restores both account files and removes only newly installed files", async (t) => {
    const { dir, info, file, bytes, save, update } = await calibration(t, ignoreOnReplay, account);
    await assert.rejects(save(update), { code: "preset_unverified", message: /previous\.info\.bak/ });
    assert.deepEqual(readFileSync(file), bytes);
    assert.equal(readFileSync(info, "utf8"), account.metadata);
    await assert.rejects(save({ op: "create", name: "New", source: "Acme PLA" }), { code: "preset_unverified" });
    assert.ok(!existsSync(path.join(dir, "New.json")));
    assert.ok(!existsSync(path.join(dir, "New.info")));
    const missing = await calibration(t, ignoreOnReplay, { folder: account.folder });
    await assert.rejects(missing.save(missing.update), { code: "preset_unverified" });
    assert.ok(!existsSync(missing.info));
    assert.deepEqual(readFileSync(missing.file), missing.bytes);
});

test("failure publishing the second file restores the JSON and sidecar before replay", async (t) => {
    const { info, file, bytes, save, update, calls } = await calibration(t, undefined, account);
    const target = await fs.realpath(info);
    mockFileOperation(t, "link", async (link, from, to) => {
        if (to === target && from.endsWith(".tmp")) throw Object.assign(new Error(), { code: "ENOSPC" });
        return link(from, to);
    });
    await assert.rejects(save(update), { code: "preset_unverified", message: /ENOSPC/ });
    assert.deepEqual(readFileSync(file), bytes);
    assert.equal(readFileSync(info, "utf8"), account.metadata);
    assert.equal(calls.length, 2);
});

test("a busy OrcaSlicer user lock blocks saves in default and account folders", { skip: process.platform !== "darwin" }, async (t) => {
    for (const store of [undefined, account]) {
        const { dir, info, file, bytes, save, update } = await calibration(t, undefined, store);
        const entries = readdirSync(dir).sort();
        const lock = await fs.open(path.resolve(dir, "../../..", "user.lock"), constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | 0x20);
        t.after(() => lock.close());
        const busy = { code: "preset_conflict", message: /changing presets/ };
        await assert.rejects(save(update), busy);
        await assert.rejects(save({ op: "create", name: "New", source: "Acme PLA" }), busy);
        assert.deepEqual(readdirSync(dir).sort(), entries);
        assert.deepEqual(readFileSync(file), bytes);
        if (store) assert.equal(readFileSync(info, "utf8"), store.metadata);
    }
});

test("a changed account or another editor during verification cannot redirect rollback or lose edits", async (t) => {
    for (const change of ["store", "json", "info", "removed"]) {
        const { dir, info, file, bytes, save, update } = await calibration(t, (n) => {
            if (n !== 3) return;
            if (change === "store") writeFileSync(path.resolve(dir, "../../..", "OrcaSlicer.conf"), '{"app":{"preset_folder":""}}');
            else if (change === "removed") rmSync(file);
            else writeFileSync(change === "json" ? file : info, change === "json" ? "edited" : account.metadata.replace("993", "994"));
        }, account);
        await assert.rejects(save(update), { code: "preset_conflict" });
        if (change === "removed") {
            assert.ok(!existsSync(file));
            assert.ok(!existsSync(info));
            continue;
        }
        assert.deepEqual(readFileSync(file), change === "json" ? Buffer.from("edited") : bytes);
        assert.equal(readFileSync(info, "utf8"), change === "info" ? account.metadata.replace("993", "994") : account.metadata);
        assert.ok(!existsSync(path.resolve(dir, "../..", "default", "filament", "Matte.info")));
    }
});

test("Orca assigns each slot's temperature to all its inherited nozzle variants, not a shared CLI list", async (t) => {
    const { workspace, model, detect, engine } = await sliceSetup(t);
    const presets = structuredClone(FIXTURE_PROFILES);
    presets.OrcaFilamentLibrary.filament[0].config.nozzle_temperature = "210,215,220";
    writeProfiles(engine.profilesDir, presets);
    const { calls, spawn } = fakeEngine();
    const job = { files: [model], machine: "Acme One 0.4 nozzle", filaments: ["Acme PLA", "Acme PETG"] };
    const run = (values) => slice({ ...job, overrides: { nozzle_temperature: values } }, { workspace, detect, spawn });
    await assert.rejects(run([220, 250, 260]), /2 filament values/);
    await run([220, 250]);
    assert.deepEqual(calls[0].presets.slice(2).map((f) => f.nozzle_temperature), [["220", "220", "220"], ["250", "250", "250"]]);
    assert.ok(!calls[0].args.some((arg) => arg.startsWith("--nozzle-temperature")));
});

test("one setup on two Versions keeps each placement and survives rename, preset drift and reopen", async (t) => {
    const { workspace, model, detect, root, engine } = await sliceSetup(t);
    const { Review } = await import(`${lib}/scene.mjs`);
    const open = async () => {
        const r = new Review({ workspacePath: workspace, workingDirectory: root });
        t.after(() => r.close());
        await r.load({ files: [model] });
        return r;
    };
    const r = await open();
    const second = path.join(root, "second.stl");
    writeFileSync(second, binaryStl(boxTriangles()));
    await r.load({ files: [second], version: true });
    const [a, b] = r.versions();
    await r.place({ version: b.id, placement: { rotateXDeg: 30 } });
    const { calls, spawn } = fakeEngine();
    const run = (scene, input, detector = detect) => {
        const { request, ...options } = scene.sliceRequest(input);
        return slice(request, { ...options, workspace, checkout: root, detect: detector, spawn });
    };
    const machine = "Acme One 0.4 nozzle";
    const first = await run(r, { files: [model], machine, overrides: { "wall-loops": 3, layer_height: "0.20" } });
    const job = path.join(first.artifact.path, "job.json");
    const legacy = JSON.parse(readFileSync(job));
    for (const p of [legacy.profiles.machine, legacy.profiles.process, ...legacy.profiles.filaments]) delete p.sha256;
    writeFileSync(job, JSON.stringify(legacy));
    const bytes = readFileSync(job);
    await r.refreshCatalogue();
    const [profile] = r.status().sliceProfiles;
    const { profileId } = profile;
    assert.equal(profileId, first.profileId);
    assert.equal(profile.machine, machine);
    assert.equal(profile.process, "0.20mm Acme");
    assert.deepEqual(profile.toolpathKeys, [first.toolpathKey]);
    assert.equal(existsSync(path.join(workspace, "files", "print-review", "slice-profiles.json")), false);
    const saved = await r.saveProfile({ toolpathKey: first.toolpathKey, name: "Original" });
    assert.equal(saved.profileId, profileId);
    const inline = await r.saveProfile({ machine, overrides: { layer_height: 0.2, wall_loops: 3 } }, { detect });
    assert.equal(inline.profileId, profileId);
    assert.equal(calls.length, 1);
    const again = await run(r, { version: a.id, profileId, placementId: a.poses.upright.id });
    const next = await run(r, { version: b.id, profileId });
    assert.equal(again.profileId, profileId);
    assert.equal(next.profileId, profileId);
    assert.equal(again.placement.rotateXDeg, undefined);
    assert.equal(next.placement.rotateXDeg, 30);
    assert.notEqual(again.toolpathKey, next.toolpathKey);
    await r.refreshCatalogue();
    assert.equal(r.status().sliceProfiles.length, 1);
    assert.deepEqual(new Set(r.status().toolpaths.map((s) => s.version)), new Set([a.id, b.id]));
    assert.throws(() => r.sliceRequest({ version: b.id, profileId, placementId: a.poses.upright.id }), /Placement/);
    await assert.rejects(run(r, { version: a.id, profileId, overrides: {} }), /inline settings/);
    await r.saveProfile({ profileId, name: "Shared" });
    const presets = structuredClone(FIXTURE_PROFILES);
    presets.Acme.process[1].config.wall_loops = "4";
    writeProfiles(engine.profilesDir, presets);
    const updated = async () => ({ ...engine, stamp: `${engine.path}:updated` });
    await assert.rejects(run(r, { version: a.id, profileId }, updated),
        { code: "profile_changed", message: /preset contents/ });
    const changed = async () => ({ ...engine, version: "2.6.0" });
    await assert.rejects(run(r, { version: a.id, profileId }, changed), { code: "profile_changed" });
    assert.equal(calls.length, 3);
    await r.saveProfile({ profileId, refresh: true }, { detect: changed });
    const reopened = await open();
    const status = reopened.status();
    assert.equal(status.sliceProfiles[0].label, "Shared");
    assert.equal(status.sliceProfiles[0].resolution.version, "2.6.0");
    const old = status.toolpaths.find((s) => s.toolpathKey === first.toolpathKey);
    assert.equal(old.resolution.version, engine.version);
    assert.deepEqual(old.resolutionChanges, ["engine version"]);
    assert.deepEqual(status.toolpaths.find((s) => s.toolpathKey === again.toolpathKey).resolutionChanges,
        ["engine version", "preset contents"]);
    assert.equal(old.loaded, false);
    assert.deepEqual(readFileSync(job), bytes);
    assert.equal((await run(reopened, { files: [model], profileId }, changed)).profileId, profileId);
});

test("profile saves preserve filament order, explicit settings and concurrent edits without slicing", async (t) => {
    const { workspace, detect, root } = await sliceSetup(t);
    const { Review } = await import(`${lib}/scene.mjs`);
    const panel = () => new Review({ workspacePath: workspace, workingDirectory: root });
    const a = panel(), b = panel();
    const machine = "Acme Two 0.6 nozzle";
    const filaments = ["Generic PLA @System", "Generic PETG @System"];
    const [one, two] = await Promise.all([a.saveProfile({ machine, filaments }, { detect }),
        b.saveProfile({ machine, filaments: filaments.toReversed() }, { detect })]);
    assert.notEqual(one.profileId, two.profileId);
    const defaultSlot = await a.saveProfile({ machine, filaments, overrides: { model_filament: 1 } }, { detect });
    assert.equal(defaultSlot.profileId, one.profileId);
    const explicit = await a.saveProfile({ machine, filaments, overrides: { wall_loops: 2 } }, { detect });
    assert.notEqual(one.profileId, explicit.profileId);
    const probe = await a.saveProfile({ machine, filaments, overrides: { ironing_speed: 20 } }, { detect });
    assert.notEqual(one.profileId, probe.profileId);
    await assert.rejects(a.saveProfile({ machine, filaments, overrides: { ironing_speed: -1 } }, { detect }), /ironing_speed/);
    await b.refreshCatalogue();
    assert.equal(b.status().sliceProfiles.length, 4);
    assert.deepEqual(b.profile(one.profileId).filaments, filaments);
    const file = path.join(workspace, "files", "print-review", "slice-profiles.json");
    writeFileSync(file, "{");
    await assert.rejects(b.saveProfile({ profileId: one.profileId, name: "Changed" }), { code: "profile_catalogue_invalid" });
    assert.equal(readFileSync(file, "utf8"), "{");
});

test("slice takes the matching source's placement snapshot unless explicitly overridden", async (t) => {
    const { workspace, model, detect, root } = await sliceSetup(t);
    const { Review } = await import(`${lib}/scene.mjs`);
    const r = new Review({ workspacePath: workspace, workingDirectory: root });
    await r.load({ files: [model] });
    await r.place({ placement: { rotateXDeg: 30 } });
    const placements = r.slicePlacements();
    await r.place({ placement: { rotateYDeg: 45 } });
    const checkout = await r.checkout();
    const run = (file, placement) => slice({ files: [file], machine: "Acme One 0.4 nozzle", placement },
        { workspace, checkout, detect, spawn: fakeEngine().spawn, placements });
    const tilt = await run(model);
    assert.equal(tilt.placement.rotateXDeg, 30);
    assert.deepEqual(tilt.placement.center, [100, 90]);
    assert.equal((await run(model, {})).placement.rotateXDeg, undefined);
    const copy = path.join(root, "unrelated.stl");
    writeFileSync(copy, readFileSync(model));
    const copied = await run(copy);
    assert.equal(copied.placement.rotateXDeg, undefined);
    writeFileSync(model, binaryStl(boxTriangles([0, 0, 0], [2, 3, 4])));
    assert.equal((await run(model)).placement.rotateXDeg, undefined);
    await r.refreshCatalogue();
    assert.equal(r.sliceStatus().length, 3);
    const other = r.sliceStatus().find((s) => s.sliceId === copied.sliceId);
    assert.equal(other.matchedSource, "unrelated.stl");
    assert.equal(other.placementId, null);
    assert.equal(r.sliceStatus().find((s) => s.sliceId === tilt.sliceId).placementId,
        r.placementStatus().placements.find((p) => p.options.rotateXDeg === 30).id);
});

// Regions: the fake engine has no local probe, so tests supply the evidence a real probe returns.
async function regionSetup(t) {
    const setup = await sliceSetup(t);
    const { workspace, root, model, detect } = setup;
    const { Review } = await import(`${lib}/scene.mjs`);
    const open = async (files = [model]) => {
        const r = new Review({ workspacePath: workspace, workingDirectory: root });
        t.after(() => r.close());
        await r.load({ files });
        return r;
    };
    const smaller = path.join(root, "smaller.stl");
    writeFileSync(smaller, binaryStl(boxTriangles([-5, -5, -2], [5, 5, 6])));
    const { spawn, calls } = fakeEngine();
    const checkLocal = async (engine, catalog, presets, m) => Object.fromEntries(Object.keys(m.requested).map((key) => [key, { supported: true }]));
    const run = async (r, input) => {
        const { request, ...options } = r.sliceRequest({ machine: "Acme One 0.4 nozzle", ...input });
        const result = await slice(request, { ...options, workspace, checkout: root, detect, spawn, checkLocal,
            resolveSource: (m, sha) => r.modifierSource(m, sha), resolveRegion: (m, sha) => r.regionModifier(m, sha) });
        await r.refreshCatalogue();
        if (result.regionId) await r.keepRegion(result.regionId);
        return { ...result, job: JSON.parse(readFileSync(path.join(result.artifact.path, "job.json"))) };
    };
    return { ...setup, open, smaller, run, calls };
}

test("trial slicing keeps a new setup and derived Region out of catalogue refresh and reopen", async (t) => {
    const { open, run, workspace } = await regionSetup(t);
    const r = await open(), other = await open();
    const before = r.status();
    const target = { shape: "height", fromMm: 2, toMm: 4 };
    const result = await run(r, { version: r.versions()[0].id, trial: true, overrides: { wall_loops: 3 },
        modifiers: [{ id: "walls", kind: "settings", target, overrides: { wall_loops: 4 } }] });
    assert.deepEqual(result.job.modifiers[0].target, target);
    const bytes = readFileSync(path.join(workspace, result.artifact.folder, "job.json"));
    assert.equal(result.toolpathKey, `trial:${result.sliceId}:${createHash("sha256").update(bytes).digest("hex")}`);
    for (const scene of [r, other, await open()]) {
        const status = scene.status();
        for (const key of ["toolpaths", "sliceProfiles", "regions"]) assert.deepEqual(status[key], before[key]);
    }
});

test("one cylinder Region takes two settings; its volume follows the pose while Print Z stays on the bed", async (t) => {
    const { open, run, workspace } = await regionSetup(t);
    const r = await open();
    // The 10 mm part sits on the bed at Print Z 0 upright; the cylinder is off-centre in +Y.
    const cylinder = { shape: "cylinder", centerMm: [0, 3, 3], axis: [0, 0, 1], radiusMm: 1.5, lengthMm: 4 };
    const hole = await r.saveRegion({ target: cylinder });
    assert.equal(hole.label, "Cylinder Ø3 × 4 mm");
    assert.equal(hole.frame, "model");
    assert.deepEqual([hole.span.fromMm, hole.span.toMm], [3, 7]);
    const band = await r.saveRegion({ target: { shape: "height", fromMm: 2, toMm: 4 } });
    assert.equal(band.label, "Print Z 2–4 mm");
    assert.equal(band.frame, "print");
    const walls = await run(r, { version: r.versions()[0].id, modifiers: [{ id: "walls", kind: "settings", regionId: hole.regionId, overrides: { wall_loops: 4 } }] });
    const infill = await run(r, { version: r.versions()[0].id, modifiers: [{ id: "thick", kind: "settings", regionId: hole.regionId, overrides: { wall_loops: 6 } }] });
    assert.deepEqual([walls.regionId, infill.regionId], [hole.regionId, hole.regionId]);
    assert.deepEqual([walls.job.modifiers[0].target, infill.job.modifiers[0].target], [cylinder, cylinder]);
    assert.deepEqual([walls.job.modifiers[0].overrides, infill.job.modifiers[0].overrides], [{ wall_loops: "4" }, { wall_loops: "6" }]);
    let status = r.status();
    const listed = status.regions.find((x) => x.regionId === hole.regionId);
    assert.deepEqual(new Set(listed.toolpathKeys), new Set([walls.toolpathKey, infill.toolpathKey]));
    assert.deepEqual(status.toolpaths.filter((s) => s.regionId === hole.regionId).length, 2);
    assert.deepEqual(walls.job.modifiers[0].heightRangeMm, [3, 7]);

    // Lying on its side, the +Y cylinder rises with the model; the Print Z band does not move.
    await r.place({ placement: { rotateXDeg: 90 } });
    status = r.status();
    const span = (id) => status.regions.find((x) => x.regionId === id).span;
    assert.deepEqual([span(hole.regionId).fromMm, span(hole.regionId).toMm], [6.5, 9.5]);
    assert.deepEqual([span(band.regionId).fromMm, span(band.regionId).toMm], [2, 4]);
    const turned = await run(r, { version: r.versions()[0].id, modifiers: [{ id: "walls", kind: "settings", regionId: hole.regionId, overrides: { wall_loops: 4 } }] });
    const level = await run(r, { version: r.versions()[0].id, modifiers: [{ id: "walls", kind: "settings", regionId: band.regionId, overrides: { wall_loops: 4 } }] });
    assert.deepEqual(turned.job.modifiers[0].heightRangeMm, [6.5, 9.5]);
    assert.deepEqual(turned.job.modifiers[0].target, cylinder);
    assert.deepEqual(level.job.modifiers[0].heightRangeMm, [2, 4]);
    assert.equal(turned.regionId, hole.regionId);
    // Toolpath names lead with the Region as the Regions group reads it.
    const named = (key) => r.status().toolpaths.find((s) => s.toolpathKey === key);
    assert.equal(named(level.toolpathKey).settingsLabel, "Print Z 2–4 mm · Walls 4");
    assert.equal(named(walls.toolpathKey).settingsLabel, "Cylinder Ø3 × 4 mm · Walls 4");
    assert.equal(named(turned.toolpathKey).label, "Cylinder Ø3 × 4 mm · Walls 4; rotated X 90°");
    // The Subject filter and Review rows use the same Toolpath name after its Version and Slice profile.
    const lead = `${r.status().versions[0].label} · ${named(level.toolpathKey).profileLabel}`;
    assert.equal(named(level.toolpathKey).name, `${lead} · Print Z 2–4 mm · Walls 4`);
    assert.equal(named(walls.toolpathKey).name, `${lead} · Cylinder Ø3 × 4 mm · Walls 4`);
    assert.ok(existsSync(path.join(workspace, "files", "print-review", "regions.json")));
});

test("one Model Region serves two Versions, keeps its name and outlives the results and Version that defined it", async (t) => {
    const { open, run, smaller, model } = await regionSetup(t);
    const r = await open();
    await r.load({ files: [smaller], version: true });
    const [original, small] = r.versions();
    // An inline target, as earlier jobs recorded it, derives the Model's Region without saving it.
    const target = { shape: "height", fromMm: 2, toMm: 4 };
    const first = await run(r, { version: small.id, modifiers: [{ id: "band", kind: "settings", target, overrides: { wall_loops: 4 } }] });
    const [derived] = r.status().regions;
    assert.equal(r.status().regions.length, 1);
    assert.equal(derived.saved, false);
    assert.equal(r.status().toolpaths[0].regionId, derived.regionId);
    const second = await run(r, { version: original.id, modifiers: [{ id: "band", kind: "settings", regionId: derived.regionId, overrides: { wall_loops: 4 } }] });
    assert.equal(second.regionId, derived.regionId);
    let [shared] = r.status().regions;
    assert.equal(r.status().regions.length, 1);
    assert.deepEqual(shared.versions, [original.id, small.id]);
    assert.deepEqual(new Set(shared.toolpathKeys), new Set([first.toolpathKey, second.toolpathKey]));
    await r.saveRegion({ regionId: shared.regionId, name: "Cavity band" });
    // The panel row leads with the name and keeps the Print Z span beside it.
    const { regionCaption, regionRow } = await import(`${lib}/../web/review.js`);
    [shared] = r.status().regions;
    const row = regionRow(shared, ["Original", "Smaller"]);
    assert.equal(row.name, "Cavity band · Print Z 2–4 mm");
    assert.equal(row.meta, "Used on Original and Smaller");
    assert.equal(row.title, "Cavity band · Print Z 2–4 mm\nPrint Z, above the bed\nUsed on Original and Smaller");
    assert.equal(regionCaption(shared), shared.title);
    assert.equal(regionRow({ ...shared, available: false, reason: "Mask unavailable" }, []).meta, "Mask unavailable");
    await r.remove({ id: small.id });
    [shared] = r.status().regions;
    assert.equal(shared.regionId, derived.regionId);
    assert.equal(shared.name, "Cavity band");
    assert.deepEqual(shared.versions, [original.id]);
    const reopened = await open([model]);
    assert.deepEqual(reopened.status().regions.map((x) => [x.regionId, x.name, x.label]), [[derived.regionId, "Cavity band", "Print Z 2–4 mm"]]);
});

test("a Print Z beyond the placement, a missing mask and another Model's Region are refused by name", async (t) => {
    const { open, run, smaller, root, workspace, calls } = await regionSetup(t);
    const r = await open();
    await r.load({ files: [smaller], version: true });
    const [original, small] = r.versions();
    const band = await r.saveRegion({ target: { shape: "height", fromMm: 5, toMm: 10 } });
    const modifier = (regionId, id = "band") => [{ id, kind: "settings", regionId, overrides: { wall_loops: 4 } }];
    assert.equal((await run(r, { version: original.id, modifiers: modifier(band.regionId) })).job.modifiers[0].heightRangeMm.join(), "5,10");
    const before = calls.length;
    await assert.rejects(run(r, { version: small.id, modifiers: modifier(band.regionId) }),
        { code: "invalid_input", message: "band: Print Z ends at 10 mm; this placement is 8 mm tall." });
    assert.equal(calls.length, before);
    r.showVersion(small);
    assert.equal(r.status().regions.find((x) => x.regionId === band.regionId).spanError, "Print Z ends at 10 mm; this placement is 8 mm tall.");

    const maskFile = path.join(root, "cavity-mask.stl");
    writeFileSync(maskFile, binaryStl(boxTriangles([-2, -2, 0], [2, 2, 4])));
    const mask = await r.saveRegion({ target: { shape: "mesh", file: maskFile } });
    assert.match(mask.label, /^STL mask · cavity-mask · 4 × 4 × 4 mm$/);
    const pinned = path.join(workspace, "files", "print-review", "masks");
    rmSync(maskFile);
    const masked = await run(r, { version: original.id, modifiers: [{ id: "cavity", kind: "settings", regionId: mask.regionId, overrides: { wall_loops: 4 } }] });
    assert.equal(masked.job.modifiers[0].meshSha256, r.status().regions.find((x) => x.regionId === mask.regionId).meshSha256);
    for (const f of readdirSync(pinned)) rmSync(path.join(pinned, f));
    rmSync(masked.artifact.path, { recursive: true });
    await r.refreshCatalogue();
    const spawned = calls.length;
    const missing = r.status().regions.find((x) => x.regionId === mask.regionId);
    assert.deepEqual([missing.available, missing.reason], [false, "Mask unavailable"]);
    await assert.rejects(run(r, { version: original.id, modifiers: modifier(mask.regionId) }), { code: "mask_unavailable", message: /^Mask unavailable/ });
    const shown = r.status().toolpaths.find((s) => s.version === original.id);
    await assert.rejects(r.analyze({ toolpathKey: shown.toolpathKey, regionId: mask.regionId }), { code: "mask_unavailable" });
    await assert.rejects(r.analyze({ toolpathKey: shown.toolpathKey, regionId: band.regionId, region: { shape: "height", fromMm: 1, toMm: 2 } }), /region or regionId/);

    const other = path.join(root, "bracket.stl");
    writeFileSync(other, binaryStl(boxTriangles([0, 0, 0], [20, 20, 20])));
    const elsewhere = await open([other]);
    assert.notEqual(elsewhere.status().model.key, r.status().model.key);
    assert.deepEqual(elsewhere.status().regions, []);
    await assert.rejects(run(elsewhere, { files: [other], modifiers: modifier(band.regionId) }),
        { code: "invalid_input", message: "Print Z 5–10 mm belongs to another Model" });
    await assert.rejects(run(r, { files: [other], modifiers: modifier(band.regionId) }), /not a Version of the Model/);
    await assert.rejects(run(r, { version: original.id, modifiers: modifier("region:unknown") }), { code: "not_found" });
    await assert.rejects(run(r, { version: original.id, modifiers: [{ ...modifier(band.regionId)[0], target: { shape: "height", fromMm: 1, toMm: 2 } }] }),
        /regionId or target/);
    assert.equal(calls.length, spawned);
});

test("save_region keeps a section's Print Z for any placement and a normalised axis as stored", async (t) => {
    const { open, run } = await regionSetup(t);
    const r = await open();
    const [version] = r.versions();
    await r.place({ placement: { rotateXDeg: 90 } });
    await r.setSection({ axis: "z", height: 3 });
    const band = await r.saveRegion({ target: { shape: "height", toMm: 6 }, source: { modelHash: version.info.source.sha256, section: "fromMm" } });
    assert.deepEqual([band.target.fromMm, band.target.toMm], [3, 6]);
    await r.place({ id: version.poses.upright.id });
    const upright = await run(r, { version: version.id, modifiers: [{ id: "band", kind: "settings", regionId: band.regionId, overrides: { wall_loops: 4 } }] });
    assert.deepEqual(upright.job.modifiers[0].heightRangeMm, [3, 6]);
    // One division leaves this axis 1.5ε from unit length; it must read back as the same Region.
    const cylinder = { shape: "cylinder", centerMm: [0, 0, 3], axis: [-0.563, -0.177, -0.954], radiusMm: 1, lengthMm: 4 };
    const hole = await r.saveRegion({ target: cylinder });
    await r.refreshCatalogue();
    assert.equal(r.status().regionError, undefined);
    const used = await run(r, { version: version.id, modifiers: [{ id: "hole", kind: "settings", regionId: hole.regionId, overrides: { wall_loops: 4 } }] });
    assert.deepEqual(used.job.modifiers[0].target.axis, hole.target.axis);
    assert.equal(r.status().toolpaths.find((s) => s.toolpathKey === used.toolpathKey).regionId, hole.regionId);
    assert.equal(r.status().regions.length, 2);
});

test("slice writes the artifact contract from a fake engine run in the sandbox", async (t) => {
    const { engine, workspace, model, detect, root } = await sliceSetup(t);
    const { spawn, calls } = fakeEngine();
    const result = await slice({ files: [model], machine: "Acme One 0.4 nozzle", filaments: ["Acme PETG"], overrides: { "wall-loops": 3 }, placement: { rotateZDeg: 90 } },
        { workspace, checkout: root, detect, spawn });
    assert.equal(calls.length, 1);
    const [{ file, args, options, datadir, presets, input }] = calls;
    assert.equal(file, "/usr/bin/sandbox-exec");
    assert.equal(args[0], "-p");
    assert.match(args[1], /\(deny network\*\)/);
    assert.match(args[1], /com\.apple\.windowserver\.active/);
    assert.ok(args.includes(`APP=${engine.path}`));
    const argv = args.slice(args.indexOf(engine.binary) + 1);
    assert.ok(argv.includes("--slice") && argv.includes("--ensure-on-bed") && argv.includes("--wall-loops=3"));
    assert.equal(argv[argv.indexOf("--arrange") + 1], "0");
    assert.equal(options.shell, false);
    assert.deepEqual(Object.keys(options.env).sort(), ["HOME", "LANG", "PATH", "TMPDIR"]);
    assert.ok(options.env.TMPDIR.startsWith(options.cwd));
    assert.deepEqual(datadir, ["Acme.opc", "OrcaFilamentLibrary.opc"]);
    assert.deepEqual(presets.map((p) => [p.type, p.from, p.inherits, p.version]), [
        ["machine", "User", "Acme One 0.4 nozzle", "2.5.3.0"], ["process", "User", "0.20mm Acme", "2.5.3.0"], ["filament", "User", "Acme PETG", "2.5.3.0"]]);
    // The part is written about its bounding-box centre, which the build item carries.
    assert.match(input.toString("latin1"), /transform="0 1 0 -1 0 0 0 0 1 100 90 5"/);

    assert.equal(result.layers, 50);
    assert.equal(result.maxZ, 10);
    assert.equal(result.engine, "OrcaSlicer 2.5.3");
    assert.deepEqual(result.filament, { lengthMm: 1000.12, weightG: 3.5, perFilament: [{ id: 1, lengthMm: 1000.12, weightG: 3.5, volumeMm3: 2800 }] });
    assert.deepEqual(result.features, { "Outer wall": { timeS: 100, weightG: 0.75 } });
    assert.match(result.artifact.folder, /^files\/print-review\/slices\/[A-Za-z0-9-]+$/);

    const dir = path.join(workspace, result.artifact.folder);
    assert.deepEqual(readdirSync(dir).sort(), ["job.json", "plate_1.gcode", "statistics.json"]);
    const job = JSON.parse(readFileSync(path.join(dir, "job.json"), "utf8"));
    assert.equal(job.schema, "print-review/slice@1");
    // The slice artifact contract shared with the viewer and settings reader: exactly these keys (artifacts,
    // engine.id, profile vendor/source and the placement rotation/centre are the additive fields).
    assert.deepEqual(Object.keys(job).sort(), ["artifacts", "createdAt", "durationMs", "encoding", "engine", "exitCode", "gcode", "inputs",
        "overrides", "placement", "profiles", "schema", "sliceId"]);
    assert.deepEqual(Object.keys(job.placement).sort(), ["autoCenter", "bedToModel", "center", "modelToBed", "rotateZDeg"]);
    assert.deepEqual([job.placement.rotateZDeg, job.placement.center], [90, [100, 90]]);
    for (const p of [job.profiles.machine, job.profiles.process, ...job.profiles.filaments]) assert.match(p.sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(job.profiles.source, { format: "orca-opc", vendor: "Acme", version: job.profiles.source.version });
    const stats = readFileSync(path.join(dir, "statistics.json"));
    assert.deepEqual(job.artifacts, [{ kind: "orca-statistics", file: "statistics.json", sha256: createHash("sha256").update(stats).digest("hex"), bytes: stats.length }]);
    assert.equal(job.sliceId, result.sliceId);
    assert.deepEqual(job.engine, { id: "orca", name: "OrcaSlicer", version: "2.5.3", path: engine.path, teamId: "XQK7C38HH5" });
    assert.deepEqual(Object.keys(job.inputs[0]).sort(), ["label", "path", "role", "sha256", "sourceKey"]);
    assert.equal(job.inputs[0].role, "model");
    assert.equal(job.profiles.machine.inherits, "Acme One 0.4 nozzle");
    assert.equal(job.profiles.process.inherits, "0.20mm Acme");
    assert.deepEqual(job.profiles.filaments.map((f) => f.inherits), ["Acme PETG"]);
    assert.deepEqual(job.overrides, { wall_loops: "3" });
    assert.equal(job.placement.modelToBed.length, 16);
    assert.deepEqual(apply(job.placement.bedToModel, [100, 90, 0]), [0, 0, -2]);
    assert.equal(job.gcode.file, "plate_1.gcode");
    assert.equal(job.gcode.bytes, readFileSync(path.join(dir, "plate_1.gcode")).length);
    assert.equal(job.exitCode, 0);
    assert.equal(job.log, undefined);
    // The per-job temp folder is gone.
    assert.equal(existsSync(options.cwd), false);
});

test("incompatible or unknown presets and bad overrides are refused before spawning", async (t) => {
    const { workspace, model, detect, root } = await sliceSetup(t);
    const { spawn, calls } = fakeEngine();
    const run = (input) => slice({ files: [model], ...input }, { workspace, checkout: root, detect, spawn });
    await assert.rejects(run({ machine: "Acme Two 0.6 nozzle", filaments: ["Acme PLA"] }), (e) => e.code === "incompatible_profile" && /Acme PLA/.test(e.message));
    await assert.rejects(run({ machine: "Acme One 0.4 nozzle", process: "0.30mm Acme Two" }), { code: "incompatible_profile" });
    await assert.rejects(run({ machine: "Acme Two 0.6 nozzle", filaments: ["Acme PETG"] }), { code: "incompatible_profile" });
    await assert.rejects(run({ machine: "Nope" }), { code: "unknown_profile" });
    await assert.rejects(run({ machine: "Acme One 0.4 nozzle", filaments: ["Acme PLA", "Acme PLA"], overrides: { filament_map: [1, 2] } }), /filament_map.*nozzle/);
    for (const [key, value] of Object.entries({ model_filament: 3, filament_colour: ["#0088FF"], flush_volumes_matrix: [0, 140],
        wipe_tower_x: 12, filament_map_mode: "Manual" })) {
        await assert.rejects(run({ machine: "Acme One 0.4 nozzle", filaments: ["Acme PLA", "Acme PLA"], overrides: { [key]: value } }),
            { code: "invalid_input", message: new RegExp(key === "filament_map_mode" ? "filament_map" : key) });
    }
    await assert.rejects(run({ machine: "Acme One 0.4 nozzle", overrides: { post_process: "x" } }), { code: "invalid_input" });
    // The 10 mm part pushed past the 200 x 180 bed edge, and a bed too small for it.
    await assert.rejects(run({ machine: "Acme One 0.4 nozzle", placement: { center: [197, 90] } }), (e) => e.code === "model_outside_bed" && /outside the 200 x 180 mm bed/.test(e.message));
    await assert.rejects(run({ machine: "Acme One 0.4 nozzle", overrides: { printable_height: 5 } }), /build height is 5 mm/);
    await assert.rejects(slice({ files: [model, model], machine: "Acme One 0.4 nozzle" }, { workspace, checkout: root, detect, spawn }), /exactly one/);
    assert.equal(calls.length, 0);
});

test("a failed slice is re-run with a debug log and reported with its reason", async (t) => {
    const { workspace, model, detect, root } = await sliceSetup(t);
    const { spawn, calls } = fakeEngine(() => ({ code: 239, log: "[info] cli mode\n[error] process not compatible with printer\n" }));
    await assert.rejects(slice({ files: [model], machine: "Acme One 0.4 nozzle" }, { workspace, checkout: root, detect, spawn }),
        (e) => e.code === "slice_failed" && /process preset is not compatible/.test(e.message) && /process not compatible with printer/.test(e.message));
    assert.equal(calls.length, 2);
    assert.ok(!calls[0].args.includes("--logfile"));
    assert.ok(calls[1].args.includes("--logfile"));
    const [id] = readdirSync(path.join(workspace, "files", "print-review", "slices"));
    const dir = path.join(workspace, "files", "print-review", "slices", id);
    const job = JSON.parse(readFileSync(path.join(dir, "job.json"), "utf8"));
    assert.deepEqual([job.exitCode, job.gcode, job.log], [239, null, "orca.log"]);
    assert.equal(job.error, undefined);
    const log = readFileSync(path.join(dir, "orca.log"), "utf8");
    assert.match(log, /^Slice failed: the process preset is not compatible with the printer\n/);
    assert.doesNotMatch(log, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("list_profiles filters the catalog of the detected app", async (t) => {
    const { detect } = await sliceSetup(t);
    const result = await listProfiles({ type: "filament", machine: "Acme Two 0.6 nozzle", limit: 1 }, { detect });
    assert.equal(result.engine.label, "OrcaSlicer 2.5.3");
    assert.equal(result.total, 3);
    assert.equal(result.presets.length, 1);
    assert.deepEqual(Object.keys(result.presets[0]).sort(), ["filamentType", "filamentVendor", "name", "vendor"]);
    await assert.rejects(listProfiles({ type: "process", machine: "Nope" }, { detect }), { code: "invalid_input" });
});

test("log summary keeps error lines, or else the last lines, with job paths replaced", () => {
    const errors = runner.summarizeLog("[info] cli mode\n[error] /tmp/job1/in/model.3mf: bad\n[info] done\n", [["/tmp/job1", "<job>"]]);
    assert.deepEqual(errors.reasons, ["<job>/in/model.3mf: bad"]);
    const plain = runner.summarizeLog("cli mode, Current OrcaSlicer Version 2.5.3\nplate 1: Nothing to be sliced\n", []);
    assert.deepEqual(plain.reasons, ["plate 1: Nothing to be sliced"]);
});

test("gcode header scan reads layer count and max Z", () => {
    assert.deepEqual(gcodeHeader(Buffer.from("; total layer number: 423\n; max_z_height: 84.60\n")), { layers: 423, maxZ: 84.6 });
    assert.deepEqual(gcodeHeader(Buffer.from("G28\n")), {});
});

test("the committed real-slice fixture matches the slice@1 contract", () => {
    const dir = path.join(import.meta.dirname, "..", "fixtures", "slices", "mk4s-cube-10mm");
    const job = JSON.parse(readFileSync(path.join(dir, "job.json"), "utf8"));
    const gcode = readFileSync(path.join(dir, job.gcode.file));
    const sha = (b) => createHash("sha256").update(b).digest("hex");
    assert.equal(job.schema, "print-review/slice@1");
    assert.deepEqual([job.gcode.bytes, job.gcode.sha256], [gcode.length, sha(gcode)]);
    assert.equal(job.inputs[0].sha256, sha(readFileSync(path.join(dir, "cube-10mm.stl"))));
    assert.deepEqual(gcodeHeader(gcode), { layers: 50, maxZ: 10 });
    const product = multiply(job.placement.bedToModel, job.placement.modelToBed);
    product.forEach((v, i) => assert.ok(Math.abs(v - (i % 5 === 0 ? 1 : 0)) < 1e-12));
    // The cube's centre (5, 5) sits at the requested bed position.
    apply(job.placement.modelToBed, [5, 5, 0]).forEach((v, i) => assert.ok(Math.abs(v - [100, 90, 0][i]) < 1e-9));
    const stats = JSON.parse(readFileSync(path.join(dir, "statistics.json"), "utf8"));
    assert.equal(stats.summary.layer_count, 50);
    assert.equal(stats.layers.length, 50);
});
