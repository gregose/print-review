// SPDX-License-Identifier: MIT
// Bambu Studio backend: discovery, profile expansion, the runner and the slice artifact, all without Bambu Studio
// (a fake app and a fake engine process).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { binaryStl, boxTriangles, tempDir } from "./support/fixtures.mjs";
import { BAMBU_RESULT, fakeBambuApp, fakeBambuEngine, writeBambuProfiles } from "./support/bambu-fixtures.mjs";

await import("./support/register.mjs");
const lib = path.join(import.meta.dirname, "..", "com.github.copilot", "extensions", "print-review", "lib");
const { detectBambu, REQUIRED_CLI_OPTIONS, presetVersion } = await import(`${lib}/bambu/app.mjs`);
const { buildBambuCatalog, profileLayout } = await import(`${lib}/bambu/profiles.mjs`);
const bambuRunner = await import(`${lib}/bambu/runner.mjs`);
const { queryCatalog } = await import(`${lib}/orca/catalog.mjs`);
const { multiply } = await import(`${lib}/orca/project.mjs`);
const { gcodeHeader, slice, listProfiles } = await import(`${lib}/slicing.mjs`);

const sha = (b) => createHash("sha256").update(b).digest("hex");

function bambuTools({ version = "02.09.02.62", bundleId = "com.bambulab.bambu-studio", signed = true, options, probe } = {}) {
    const calls = { info: 0, verify: 0, help: 0 };
    const listed = options ?? Object.keys(REQUIRED_CLI_OPTIONS);
    const tools = {
        info: async () => { calls.info++; return { bundleId, version }; },
        verify: async () => { calls.verify++; return { ok: signed, detail: signed ? "" : "code object is not signed at all" }; },
        help: async () => { calls.help++; return probe ?? { code: 0, stdout: `Usage: BambuStudio [ OPTIONS ]\n${listed.map((o) => ` ${o} x   does something`).join("\n")}\n` }; },
    };
    return { tools, calls };
}

test("Bambu profiles expand inherits then include then own keys, keep variant arrays and hide blacklisted presets", async (t) => {
    const { profilesDir } = fakeBambuApp(tempDir(t));
    const catalog = await buildBambuCatalog(profilesDir);
    assert.deepEqual(catalog.machine.map((p) => p.name).sort(), ["Acme A1 0.4 nozzle", "Acme B2 0.6 nozzle"]);
    assert.deepEqual(catalog.process.map((p) => p.name).sort(), ["0.20mm Acme @BBL A1", "0.30mm Acme @BBL B2"], "templates and blacklisted GP999 are not listed");
    assert.ok(!catalog.index.filament.has("Orphan @BBL A1"), "a preset whose parent is missing is not offered");

    const a1 = catalog.index.machine.get("Acme A1 0.4 nozzle");
    assert.equal(a1._config.machine_start_gcode, "G28 ; A1 template", "include overrides the parent");
    assert.deepEqual([a1.settingId, a1.extruders, a1.defaultProcess, a1.vendor], ["GM900", 1, "0.20mm Acme @BBL A1", "BBL"]);
    assert.deepEqual(a1.chain, ["Acme A1 0.4 nozzle", "fdm_machine_common"]);
    assert.deepEqual(a1.include, ["Acme A1 0.4 nozzle template machine_start_gcode"]);
    assert.deepEqual(a1.extruderVariants, ["Direct Drive Standard", "Direct Drive High Flow"]);

    const petg = catalog.index.filament.get("Acme PETG @BBL A1 0.4 nozzle");
    assert.deepEqual(petg._config.nozzle_temperature, ["240", "245"], "the include template's per-variant values replace the parent's");
    assert.deepEqual(petg._config.filament_extruder_variant, ["Direct Drive Standard", "Direct Drive High Flow"]);
    assert.deepEqual(petg._config.filament_flow_ratio, ["0.95"], "own keys win");
    assert.deepEqual([petg._config.filament_type, petg._config.filament_id, petg.settingId], [["PETG"], "GFG90", "GFSG90_01"]);
    assert.equal(petg._config.name, "Acme PETG @BBL A1 0.4 nozzle");
    assert.ok(!("inherits" in petg._config) && !("include" in petg._config));
    assert.deepEqual(petg.chain, ["Acme PETG @BBL A1 0.4 nozzle", "Acme PETG @base", "fdm_filament_common"]);

    const proc = catalog.index.process.get("0.20mm Acme @BBL A1");
    assert.deepEqual(proc._config.outer_wall_speed, ["200", "250"]);
    assert.ok(catalog.keys.has("outer_wall_speed") && catalog.keys.has("filament_flow_ratio") && !catalog.keys.has("setting_id") && !catalog.keys.has("name"));
    assert.deepEqual(catalog.vendors.BBL, { version: "02.09.00.89", file: "BBL.json", missing: [] });

    assert.deepEqual(queryCatalog(catalog, { type: "filament", machine: "Acme A1 0.4 nozzle" }).presets.map((p) => p.name), ["Acme PETG @BBL A1 0.4 nozzle"]);
    assert.deepEqual(queryCatalog(catalog, { type: "process", machine: "Acme B2 0.6 nozzle" }).presets.map((p) => p.name), ["0.30mm Acme @BBL B2"]);
});

test("Bambu profile layout: JSON profiles are read, preset caches or nothing are refused by name", async (t) => {
    const root = tempDir(t);
    const dir = path.join(root, "profiles");
    mkdirSync(dir);
    assert.match((await profileLayout(dir)).problem, /no JSON printer profiles/);
    writeFileSync(path.join(dir, "Acme.opc"), "ZCRO");
    assert.match((await profileLayout(dir)).problem, /preset caches \(\.opc\), not the JSON profiles/);
    writeBambuProfiles(dir);
    const layout = await profileLayout(dir);
    assert.deepEqual([layout.format, layout.vendors, layout.versions], ["json", 1, { BBL: "02.09.00.89" }]);
    writeFileSync(path.join(dir, "BBL.json"), "{not json");
    assert.match((await profileLayout(dir)).problem, /BBL\.json that is not valid JSON/);
    assert.match((await profileLayout(path.join(root, "missing"))).problem, /no profiles folder/);
});

test("Bambu discovery checks identity and capabilities, not the release number", async (t) => {
    const { app } = fakeBambuApp(tempDir(t));
    const detect = (opts, extra = {}) => detectBambu({ locations: [app], env: {}, platform: "darwin", tools: bambuTools(opts).tools, ...extra });
    for (const version of ["02.09.02.62", "02.10.00.10", "3.0.0"]) {
        const found = await detect({ version });
        assert.deepEqual([found.id, found.name, found.version, found.teamId, found.profiles.format], ["bambu", "Bambu Studio", version, "T3UBR9Y3B2", "json"]);
    }
    assert.equal(presetVersion("02.09.02.62"), "02.09.02.62");
    await assert.rejects(detect({}, { platform: "linux" }), { code: "engine_unavailable" });
    await assert.rejects(detect({ bundleId: "com.orcaslicer.OrcaSlicer" }), (e) => e.code === "engine_untrusted" && /is not Bambu Studio/.test(e.message));
    await assert.rejects(detect({ signed: false }), (e) => e.code === "engine_untrusted" && /signature check for the Bambu Studio team T3UBR9Y3B2/.test(e.message));
    await assert.rejects(detect({ options: ["--slice", "--datadir", "--outputdir"] }),
        (e) => e.code === "engine_incompatible" && /lacks command-line options --load-settings \(printer and process presets\)/.test(e.message) && /--ensure-on-bed/.test(e.message));
    await assert.rejects(detect({ version: "beta" }), (e) => e.code === "engine_incompatible" && /not major\.minor\.patch/.test(e.message));
    await assert.rejects(detect({ probe: { code: null, timedOut: true, stdout: "" } }), (e) => e.code === "engine_incompatible" && /timed out/.test(e.message));
});

test("Bambu discovery honours the bambustudio input and environment variable, and rechecks a changed install", async (t) => {
    const { app, profilesDir } = fakeBambuApp(tempDir(t), "Bambu Copy.app");
    const missing = path.join(tempDir(t), "BambuStudio.app");
    const { tools, calls } = bambuTools();
    const viaInput = await detectBambu({ location: app, env: {}, platform: "darwin", tools });
    assert.deepEqual([viaInput.source, viaInput.path], ["input", app]);
    const viaEnv = await detectBambu({ env: { PRINT_REVIEW_BAMBUSTUDIO: app }, locations: [missing], platform: "darwin", tools });
    assert.equal(viaEnv.source, "environment");
    await assert.rejects(detectBambu({ location: "BambuStudio.app", env: {}, platform: "darwin", tools }), { code: "invalid_input" });
    await assert.rejects(detectBambu({ location: missing, env: {}, platform: "darwin", tools }),
        (e) => e.code === "engine_unavailable" && /given by the bambustudio input/.test(e.message));
    await assert.rejects(detectBambu({ env: {}, locations: [missing], platform: "darwin", tools }), (e) => /PRINT_REVIEW_BAMBUSTUDIO/.test(e.message));

    assert.equal(calls.help, 1, "unchanged app: cached");
    writeFileSync(path.join(profilesDir, "BBL", "filament", "Acme New @BBL A1.json"), JSON.stringify({ name: "Acme New @BBL A1" }));
    const again = await detectBambu({ location: app, env: {}, platform: "darwin", tools });
    assert.equal(calls.help, 2, "a changed profile folder is checked again");
    assert.notEqual(again.stamp, viaInput.stamp);
    const preset = path.join(profilesDir, "BBL", "process", "fdm_process_common.json");
    writeFileSync(preset, `${readFileSync(preset, "utf8")}\n`);
    const edited = await detectBambu({ location: app, env: {}, platform: "darwin", tools });
    assert.notEqual(edited.stamp, again.stamp, "editing a preset in place invalidates the catalog");
});

async function setup(t) {
    const root = tempDir(t);
    const { engine } = fakeBambuApp(root);
    const workspace = path.join(root, "workspace");
    const model = path.join(root, "cube.stl");
    writeFileSync(model, binaryStl(boxTriangles([0, 0, 0], [20, 20, 20])));
    const verified = [];
    return { root, engine, workspace, model, detect: async () => engine, verify: async (e) => { verified.push(e.path); return { ok: true }; }, verified };
}

const A1 = { engine: "bambu", machine: "Acme A1 0.4 nozzle", process: "0.20mm Acme @BBL A1", filaments: ["Acme PETG @BBL A1 0.4 nozzle"] };

test("a Bambu slice passes expanded system presets and overrides, and writes the artifact with raw result.json", async (t) => {
    const { root, engine, workspace, model, detect, verify, verified } = await setup(t);
    const { spawn, calls } = fakeBambuEngine();
    const result = await slice({ ...A1, files: [model], overrides: { wall_loops: 3, "filament-flow-ratio": 0.93, curr_bed_type: "High Temp Plate", filament_map: 1 },
        placement: { rotateZDeg: 30, center: [100, 90] } }, { workspace, checkout: root, detect, spawn, verify });
    assert.deepEqual(verified, [engine.path], "identity rechecked once, before the launch");
    assert.equal(calls.length, 1);
    const [{ file, args, argv, options, presets, presetBytes, datadir }] = calls;
    assert.equal(file, "/usr/bin/sandbox-exec");
    assert.match(args[1], /\(deny network\*\)/);
    assert.ok(args.includes(`APP=${engine.path}`) && args.includes(engine.binary));
    assert.deepEqual(argv.slice(argv.indexOf("--arrange")), ["--arrange", "0", "--ensure-on-bed", "--slice", "1", "--outputdir", argv[argv.indexOf("--outputdir") + 1], "--debug", "2", argv.at(-1)]);
    assert.ok(argv.includes("--wall-loops=3") && argv.includes("--filament-flow-ratio=0.93") && argv.includes("--curr-bed-type=High Temp Plate") && argv.includes("--filament-map=1"));
    assert.ok(!argv.some((a) => /export-3mf|min-save|uptodate/.test(a)));
    assert.deepEqual(datadir, [], "a fresh, empty datadir: nothing from the maintainer's profiles");
    assert.equal(options.shell, false);
    assert.deepEqual(Object.keys(options.env).sort(), ["HOME", "LANG", "PATH", "TMPDIR"]);
    assert.deepEqual(presets.map((p) => [p.name, p.from, p.inherits, p.include]), [
        ["Acme A1 0.4 nozzle", "system", undefined, undefined], ["0.20mm Acme @BBL A1", "system", undefined, undefined],
        ["Acme PETG @BBL A1 0.4 nozzle", "system", undefined, undefined]]);
    assert.equal(presets[0].machine_start_gcode, "G28 ; A1 template", "Bambu's own machine G-code, expanded");
    assert.deepEqual(presets[2].nozzle_temperature, ["240", "245"]);

    assert.equal(result.engine, "Bambu Studio 02.09.02.62");
    assert.equal(result.note, `Sliced by ${result.engine} from the command line (no GUI).`);
    assert.deepEqual([result.layers, result.maxZ, result.timeS, result.estimated], [100, 20, 1468.1, true]);
    assert.deepEqual(result.filament, { lengthMm: null, weightG: 4.621, perFilament: [{ id: 1, filamentId: "GFG90", lengthMm: null, weightG: 4.621, volumeMm3: null }] });
    assert.deepEqual(result.features["Outer wall"], { timeS: 190.5, weightG: null });
    assert.deepEqual(result.warnings, []);
    assert.equal(result.slicer.id, "bambu");

    const dir = path.join(workspace, result.artifact.folder);
    assert.deepEqual(readdirSync(dir).sort(), ["job.json", "plate_1.gcode", "result.json"]);
    const job = JSON.parse(readFileSync(path.join(dir, "job.json"), "utf8"));
    const { profileFromJob } = await import(`${lib}/slice-profiles.mjs`);
    assert.equal(profileFromJob(job).profileId, result.profileId);
    assert.equal(profileFromJob({ ...job, profiles: { ...job.profiles, process: {} } }), null);
    assert.deepEqual(Object.keys(job).sort(), ["artifacts", "createdAt", "durationMs", "encoding", "engine", "exitCode", "gcode", "inputs",
        "overrides", "placement", "profiles", "schema", "sliceId"]);
    assert.deepEqual(job.engine, { id: "bambu", name: "Bambu Studio", version: "02.09.02.62", path: engine.path, teamId: "T3UBR9Y3B2" });
    assert.deepEqual(job.profiles.machine, { name: "Acme A1 0.4 nozzle", inherits: "Acme A1 0.4 nozzle", vendor: "BBL", settingId: "GM900",
        chain: ["Acme A1 0.4 nozzle", "fdm_machine_common"], include: ["Acme A1 0.4 nozzle template machine_start_gcode"], sha256: sha(presetBytes[0]) });
    assert.equal(job.profiles.filaments[0].sha256, sha(presetBytes[2]), "the recorded hash is of the preset file the slicer read");
    assert.deepEqual(job.profiles.source, { format: "bambu-json", vendor: "BBL", version: "02.09.00.89" });
    assert.deepEqual(job.overrides, { wall_loops: "3", filament_flow_ratio: "0.93", curr_bed_type: "High Temp Plate", filament_map: "1" });
    const raw = readFileSync(path.join(dir, "result.json"));
    assert.deepEqual(JSON.parse(raw), BAMBU_RESULT, "result.json kept unchanged");
    assert.deepEqual(job.artifacts, [{ kind: "bambu-result", file: "result.json", sha256: sha(raw), bytes: raw.length }]);
    const gcode = readFileSync(path.join(dir, "plate_1.gcode"));
    assert.deepEqual(job.gcode, { file: "plate_1.gcode", sha256: sha(gcode), bytes: gcode.length });
    assert.deepEqual([job.placement.rotateZDeg, job.placement.center], [30, [100, 90]]);
    const product = multiply(job.placement.bedToModel, job.placement.modelToBed);
    product.forEach((v, i) => assert.ok(Math.abs(v - (i % 5 === 0 ? 1 : 0)) < 1e-9));
    assert.equal(job.inputs[0].sha256, sha(readFileSync(model)));
});

test("Bambu slices refuse bad requests before anything is launched", async (t) => {
    const { root, workspace, model, detect, verify } = await setup(t);
    const { spawn, calls } = fakeBambuEngine();
    const run = (input) => slice({ ...A1, files: [model], ...input }, { workspace, checkout: root, detect, spawn, verify });
    await assert.rejects(run({ filaments: ["Acme PETG @BBL A1 0.4 nozzle", "Acme PETG @BBL A1 0.4 nozzle"] }), (e) => e.code === "invalid_input" && /exactly one filament/.test(e.message));
    await assert.rejects(run({ filaments: ["Acme PLA @BBL B2"] }), { code: "incompatible_profile" });
    await assert.rejects(run({ process: "0.20mm Hidden @BBL A1" }), { code: "unknown_profile" });
    await assert.rejects(run({ overrides: { wall_count: 3 } }), (e) => e.code === "invalid_input" && /unknown Bambu Studio setting: wall_count/.test(e.message));
    await assert.rejects(run({ overrides: { post_process: "/bin/sh" } }), (e) => e.code === "invalid_input" && /not allowed/.test(e.message));
    await assert.rejects(run({ overrides: { setting_id: "GP000" } }), (e) => /unknown Bambu Studio setting: setting_id/.test(e.message));
    await assert.rejects(run({ placement: { center: [500, 500] } }), { code: "model_outside_bed" });
    await assert.rejects(run({ orcaslicer: "/Applications/OrcaSlicer.app" }), (e) => e.code === "invalid_input" && /orcaslicer applies to engine orca/.test(e.message));
    await assert.rejects(run({ engine: "cura" }), { code: "invalid_input" });
    assert.equal(calls.length, 0);
    assert.throws(() => bambuRunner.validateArgv(["--slice", "1", "--export-3mf", "x.3mf"]), /--export-3mf/);
    assert.throws(() => bambuRunner.validateArgv(["--datadir", "d"]), /without --slice/);
});

test("Bambu slices refuse an app that no longer passes its signature check, without launching it", async (t) => {
    const { root, workspace, model, detect } = await setup(t);
    const { spawn, calls } = fakeBambuEngine();
    await assert.rejects(slice({ ...A1, files: [model] }, { workspace, checkout: root, detect, spawn, verify: async () => ({ ok: false, detail: "a sealed resource is missing or invalid" }) }),
        (e) => e.code === "engine_untrusted" && /no longer passes its code signature check.*sealed resource/.test(e.message));
    assert.equal(calls.length, 0);
});

test("a failed Bambu slice keeps result.json and a log and reports Bambu Studio's reason", async (t) => {
    const { root, workspace, model, detect, verify } = await setup(t);
    const { spawn } = fakeBambuEngine("fail");
    await assert.rejects(slice({ ...A1, files: [model] }, { workspace, checkout: root, detect, spawn, verify }),
        (e) => e.code === "slice_failed" && /Bambu Studio failed \(The selected printer is not compatible with the process preset in the 3mf\. \(return code -17, exit code 239\)\)/.test(e.message) && /process not compatible with printer/.test(e.message));
    const [id] = readdirSync(path.join(workspace, "files", "print-review", "slices"));
    const dir = path.join(workspace, "files", "print-review", "slices", id);
    assert.deepEqual(readdirSync(dir).sort(), ["bambu.log", "job.json", "result.json"]);
    const job = JSON.parse(readFileSync(path.join(dir, "job.json"), "utf8"));
    assert.deepEqual([job.gcode, job.exitCode, job.log, job.artifacts[0].kind], [null, 239, "bambu.log", "bambu-result"]);
    assert.match(readFileSync(path.join(dir, "bambu.log"), "utf8"), /not compatible with the process preset/);
});

test("a Bambu slice that hangs is killed at the timeout and reported", async (t) => {
    const { root, workspace, model, detect, verify } = await setup(t);
    const { spawn } = fakeBambuEngine("hang");
    await assert.rejects(slice({ ...A1, files: [model] }, { workspace, checkout: root, detect, spawn, verify, timeoutMs: 50 }),
        (e) => e.code === "slice_failed" && /timed out after 0 s/.test(e.message));
});

test("a Bambu slice without result.json reports its metrics as unavailable, not zero", async (t) => {
    const { root, workspace, model, detect, verify } = await setup(t);
    const { spawn } = fakeBambuEngine("noresult");
    const result = await slice({ ...A1, files: [model] }, { workspace, checkout: root, detect, spawn, verify });
    assert.deepEqual([result.timeS, result.filament.weightG, result.features, result.raw], [null, null, {}, []]);
    assert.match(result.warnings[0], /no result\.json/);
    assert.equal(result.layers, 100);
});

test("list_profiles selects the engine and keeps OrcaSlicer the default", async (t) => {
    const { engine } = fakeBambuApp(tempDir(t));
    const listed = await listProfiles({ engine: "bambu", type: "filament", machine: "Acme A1 0.4 nozzle" }, { detect: async () => engine });
    assert.deepEqual([listed.engine.id, listed.engine.name, listed.total, listed.presets[0].name], ["bambu", "Bambu Studio", 1, "Acme PETG @BBL A1 0.4 nozzle"]);
    await assert.rejects(listProfiles({ type: "machine", bambustudio: engine.path }), (e) => e.code === "invalid_input" && /bambustudio applies to engine bambu/.test(e.message));
    rmSync(engine.path, { recursive: true });
});

test("settings discovery uses only verified probe keys, caches per app state and shares authorization with slice", async (t) => {
    const { engine, workspace, model, detect, verify } = await setup(t);
    const { spawn, calls } = fakeBambuEngine("settings");
    const ctx = { workspace, detect, spawn, verify };
    const list = (extra) => listProfiles({ ...A1, type: "setting", ...extra }, ctx);
    const run = (overrides) => slice({ ...A1, files: [model], overrides }, ctx);
    await assert.rejects(run({ support_angle: 360 }), /support_angle/);
    await assert.rejects(run({ layer_height: 0.5, support_angle: 1 }), /layer_height.*0.4/);
    await assert.rejects(run({ initial_layer_print_height: 0.41 }), /initial_layer_print_height.*0.4/);
    await assert.rejects(run({ support_angle: 5, machine_start_gcode: "text" }), /not allowed/);
    assert.equal(calls.length, 0);
    const [first, second] = await Promise.all([list({ search: "SUPPORT-ANGLE" }), list({ limit: 500 })]);
    assert.equal(calls.length, 2, "one shared baseline and one batch of changed settings");
    assert.ok(calls.every(({ argv }) => argv.includes("--curr-bed-type=Textured PEI Plate")));
    assert.equal(first.total, 1);
    assert.deepEqual(first.settings[0], { key: "support_angle", type: "number", min: 0, max: 359, unit: "°", source: "probe", supported: true, presetValue: null });
    const byKey = (key) => second.settings.find((s) => s.key === key);
    assert.deepEqual(byKey("outer_wall_speed").presetValue, ["200", "250"]);
    assert.equal(byKey("wall_loops").presetValue, "2");
    assert.equal(byKey("layer_height").max, 0.4);
    assert.deepEqual(byKey("fan_max_speed").presetValue, ["80"]);
    assert.equal(byKey("enforce_support_layers").supported, false, "ignored probe value");
    for (const key of ["machine_start_gcode", "post_process", "unverified_option"]) {
        assert.equal(byKey(key), undefined);
        assert.ok(!calls[1].argv.some((arg) => arg.startsWith(`--${key.replaceAll("_", "-")}=`)));
    }
    await assert.rejects(run({ enforce_support_layers: 2 }), /unknown Bambu Studio setting: enforce_support_layers/);
    await assert.rejects(run({ unverified_option: 1 }), /unknown Bambu Studio setting/);
    await run({ "support-angle": 45 });
    assert.equal(calls.length, 3);
    assert.ok(calls[2].argv.includes("--support-angle=45"));
    assert.ok(!calls[2].argv.some((arg) => arg.startsWith("--curr-bed-type=")));
    engine.stamp += "-changed";
    await list({ search: "support" });
    assert.equal(calls.length, 5);
});

test("the committed real Bambu slice fixture matches the contract and the viewer reads it", async () => {
    const { readSliceFolder } = await import(`${lib}/toolpath.mjs`);
    const { apply } = await import(`${lib}/orca/project.mjs`);
    const dir = path.join(import.meta.dirname, "..", "fixtures", "slices", "h2d-cube-10mm-bambu");
    const { job, buffer, placementCheck, statistics } = await readSliceFolder(dir);
    assert.deepEqual([job.schema, job.engine.id, job.engine.name, job.profiles.source.format], ["print-review/slice@1", "bambu", "Bambu Studio", "bambu-json"]);
    assert.equal(placementCheck, "bedToModel and modelToBed are inverses");
    assert.equal(statistics, undefined, "Bambu's raw result.json is not presented as statistics.json");
    assert.equal(job.inputs[0].sha256, sha(readFileSync(path.join(dir, "cube-10mm.stl"))));
    assert.deepEqual(gcodeHeader(buffer), { layers: 50, maxZ: 10 });
    const raw = readFileSync(path.join(dir, "result.json"));
    assert.deepEqual(job.artifacts, [{ kind: "bambu-result", file: "result.json", sha256: sha(raw), bytes: raw.length }]);
    assert.equal(JSON.parse(raw).return_code, 0);
    apply(job.placement.modelToBed, [5, 5, 0]).forEach((v, i) => assert.ok(Math.abs(v - [160, 160, 0][i]) < 1e-9));
    const text = buffer.toString("utf8");
    for (const [key, value] of [["printer_settings_id", "Bambu Lab H2D 0.4 nozzle"], ["print_settings_id", "0.20mm Standard @BBL H2D"], ["wall_loops", "3"],
        ["curr_bed_type", "High Temp Plate"], ["filament_map", "2"]]) assert.ok(text.includes(`; ${key} = ${value}\n`), key);
    assert.ok(text.includes("; FEATURE: Outer wall"));
});
