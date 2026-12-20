// SPDX-License-Identifier: MIT
// Opt-in macOS integration check. Only the signed factory catalog is read from the installation.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { detectOrca } from "../com.github.copilot/extensions/print-review/lib/orca/app.mjs";
import { readOpc } from "../com.github.copilot/extensions/print-review/lib/orca/opc.mjs";
import { ENGINES, slice } from "../com.github.copilot/extensions/print-review/lib/slicing.mjs";
import { joined } from "../test/support/sdk-stub.mjs";
import { tempDir } from "../test/support/fixtures.mjs";

test("signed OrcaSlicer: calibrate and replay a disposable local filament", async (t) => {
    const engine = await detectOrca({ env: {} });
    const factoryHashes = () => readdirSync(engine.profilesDir).filter((f) => f.endsWith(".opc")).sort()
        .map((f) => createHash("sha256").update(readFileSync(path.join(engine.profilesDir, f))).digest("hex"));
    const original = factoryHashes();
    const home = tempDir(t);
    t.mock.method(ENGINES.orca, "detect", async () => ({ ...engine, home }));
    await import("../com.github.copilot/extensions/print-review/extension.mjs");
    const { open, onClose, actions } = joined[0].canvases.definitions[0];
    const ctx = (input) => ({ instanceId: "calibration", session: { workspacePath: path.join(home, "workspace") },
        workingDirectory: fileURLToPath(new URL("..", import.meta.url)), input });
    const act = (name, input) => actions.find((a) => a.name === name).handler(ctx(input));
    const rootDir = path.join(home, "Library", "Application Support", "OrcaSlicer");
    const dir = path.join(rootDir, "user", "default", "filament");
    mkdirSync(path.join(dir, "base"), { recursive: true });
    const config = path.join(rootDir, "OrcaSlicer.conf");
    writeFileSync(config, JSON.stringify({ app: { preset_folder: "" } }));
    const name = "Calibration PLA";
    const file = path.join(dir, `${name}.json`);
    const initial = JSON.stringify({ from: "User", name, inherits: "Generic PLA @Prusa MK4S", filament_settings_id: [name],
        version: engine.presetVersion, filament_flow_ratio: ["0.96"] });
    writeFileSync(file, initial);
    const machine = "Prusa MK4S 0.4 nozzle";
    const files = ["fixtures/slices/mk4s-cube-10mm/cube-10mm.stl"];
    await open(ctx({ files }));
    t.after(() => onClose(ctx({})));
    const [{ id: version }] = (await act("status", {})).versions;
    const list = (search) => act("list_presets", { type: "filament", machine, search });
    const { presets: [preset], storeId, store } = await list(name);
    assert.equal(store, "default");
    const setup = { machine, filaments: [preset.presetId] };
    const discovery = await act("list_presets", { ...setup, type: "setting", search: "filament_flow_ratio" });
    assert.deepEqual(discovery.settings[0].presetValue, ["0.96"]);
    assert.equal(discovery.settings[0].filamentPreset, true);
    const { profileId } = await act("save_slice_profile", setup);
    const baseline = await act("slice", { version, profileId });
    const keys = ["filament_flow_ratio"];
    const before = await act("inspect_settings", { toolpathKey: baseline.toolpathKey, keys });
    assert.deepEqual(before.mismatches, []);
    assert.equal(before.keys.filament_flow_ratio.value, 0.96);
    const settings = { filament_flow_ratio: 1.03 };
    const trial = await act("slice", { ...setup, version, overrides: settings, trial: true });
    const compare = (candidate) => act("compare_slices", { baseline: { toolpathKey: baseline.toolpathKey }, candidate: { toolpathKey: candidate.toolpathKey }, trial: true });
    const compared = await compare(trial);
    assert.equal(compared.settings.effect.status, "commands changed");
    assert.equal(compared.settings.changes.find((c) => c.key === keys[0]).candidate, "1.03");
    assert.equal(readFileSync(file, "utf8"), initial);
    t.diagnostic(`${engine.name} ${engine.version}: 0.96 to 1.03 changed commands`);
    const save = (input) => act("save_filament_preset", { machine, storeId, settings, version, ...input });
    const update = { op: "update", source: preset.presetId, expectedSha256: preset.sha256 };
    const saved = await save(update);
    assert.equal(saved.sync.status, "local");
    assert.ok(!existsSync(path.join(dir, `${name}.info`)));
    assert.equal(readFileSync(path.join(dir, saved.backup.file), "utf8"), initial);
    assert.deepEqual(saved.verification.changes, [{ key: keys[0], before: 0.96, effective: 1.03 }]);
    await assert.rejects(save(update), { code: "preset_conflict" });
    await assert.rejects(act("slice", { version, profileId }), { code: "profile_changed" });
    await act("save_slice_profile", { profileId, refresh: true });
    const replay = await act("slice", { version, profileId });
    const actual = await act("inspect_settings", { toolpathKey: replay.toolpathKey, keys });
    assert.deepEqual(actual.requested.overrides, {});
    assert.equal(actual.keys.filament_flow_ratio.value, 1.03);
    assert.equal(actual.keys.filament_flow_ratio.source, "preset");
    const replayed = await compare(replay);
    assert.equal(replayed.comparability.kind, "preset comparison");
    assert.equal(replayed.settings.changes.find((c) => c.key === keys[0]).candidate, "1.03");
    const create = { op: "create", source: "Generic PLA @Prusa MK4S", name: "Derived PLA",
        settings: { filament_flow_ratio: 0.98, filament_max_volumetric_speed: 12, pressure_advance: 0.03,
            nozzle_temperature: 218, nozzle_temperature_initial_layer: 220, fan_min_speed: 70, fan_max_speed: 95 } };
    const derived = await save(create);
    assert.deepEqual(Object.fromEntries(derived.verification.changes.map(({ key, effective }) => [key, effective])), create.settings);
    await assert.rejects(save(create), { code: "preset_conflict" });
    const root = "Local base";
    const baseFile = path.join(dir, "base", `${root}.json`);
    const baseBytes = JSON.stringify({ ...JSON.parse(initial), name: root, filament_settings_id: [root] });
    writeFileSync(baseFile, baseBytes);
    const [base] = (await list(root)).presets;
    const updated = await save({ op: "update", source: base.presetId, expectedSha256: base.sha256 });
    assert.equal(readFileSync(path.join(dir, updated.backup.file), "utf8"), baseBytes);
    assert.deepEqual(updated.verification.changes, saved.verification.changes);
    const child = await save({ ...create, name: "Child PLA", source: updated.preset.presetId, expectedSha256: updated.preset.sha256 });
    assert.equal(child.preset.inherits, root);
    assert.equal(child.verification.changes[0].effective, 0.98);
    const standalone = "Standalone PLA";
    writeFileSync(path.join(dir, `${standalone}.json`), JSON.stringify({ from: "User", name: standalone, inherits: "",
        version: engine.presetVersion, filament_type: ["PLA"], filament_flow_ratio: ["0.96"], filament_settings_id: [standalone] }));
    const [independent] = (await list(standalone)).presets;
    const standaloneSave = await save({ op: "update", source: independent.presetId, expectedSha256: independent.sha256 });
    assert.deepEqual(standaloneSave.verification.changes, saved.verification.changes);

    const h2d = "Bambu Lab H2D 0.8 nozzle";
    const parent = "Dual flow base";
    const material = "Dual flow PLA";
    const parentFile = path.join(dir, "base", `${parent}.json`);
    const materialFile = path.join(dir, `${material}.json`);
    const baseSettings = JSON.stringify({ name: parent, from: "User", version: engine.presetVersion, filament_settings_id: [parent],
        inherits: "Bambu PLA Basic @BBL H2D 0.8 nozzle", filament_extruder_variant: ["Direct Drive Standard", "Direct Drive High Flow"],
        enable_pressure_advance: ["0", "1"], pressure_advance: ["0.02", "0.039"], filament_flow_ratio: ["0.97", "nil"] });
    const materialSettings = { name: material, from: "User", version: engine.presetVersion, filament_settings_id: [material],
        inherits: parent, filament_density: ["1.24"], filament_notes: "Batch A" };
    writeFileSync(parentFile, baseSettings);
    writeFileSync(materialFile, JSON.stringify(materialSettings));
    const [dual] = (await act("list_presets", { type: "filament", machine: h2d, search: material })).presets;
    const selectionH2D = { machine: h2d, filaments: [dual.presetId] };
    const read = () => act("list_presets", { ...selectionH2D, type: "setting", scope: "filament", limit: 200 });
    const fields = await read();
    const field = (key) => fields.settings.find((f) => f.key === key);
    assert.deepEqual(fields.variants, ["Direct Drive Standard", "Direct Drive High Flow"]);
    assert.deepEqual(field("enable_pressure_advance").presetValue, ["0", "1"]);
    assert.equal(field("enable_pressure_advance").localValue, null);
    assert.deepEqual(field("pressure_advance").presetValue, ["0.02", "0.039"]);
    assert.deepEqual(field("filament_flow_ratio").presetValue, ["0.97", "0.98"]);
    assert.deepEqual(field("filament_density").localValue, ["1.24"]);
    const standard = fields.variants.indexOf("Direct Drive Standard");
    const patch = { enable_pressure_advance: field("enable_pressure_advance").presetValue.with(standard, "1"),
        pressure_advance: field("pressure_advance").presetValue.with(standard, "0.027") };
    const job = { ...selectionH2D, expectedSha256: fields.sha256, version, trial: true };
    for (const invalid of [{ filament_start_gcode: ["G28"] }, { pressure_advance: [0.027] }, { overhang_fan_threshold: ["unknown"] }]) {
        await assert.rejects(act("slice", { ...job, filamentPatch: invalid }), { code: "invalid_input" });
    }
    await assert.rejects(act("slice", { ...job, filamentPatch: { filament_flush_volumetric_speed: [0, 500] } }), { code: "slice_failed" });
    const candidate = await act("slice", { ...job, filamentPatch: patch });
    assert.deepEqual(JSON.parse(readFileSync(materialFile)), materialSettings);
    assert.equal(candidate.filamentPatch.selected, "Direct Drive Standard");
    // Select the other physical nozzle type only in this test's isolated CLI job.
    const highFlow = async (extra = {}) => {
        const result = await slice({ ...selectionH2D, files, trial: true, ...extra }, {
            workspace: ctx({}).session.workspacePath, checkout: ctx({}).workingDirectory, detect: ENGINES.orca.detect,
            spawn: (bin, args, options) => spawn(bin, args.toSpliced(args.indexOf("--slice"), 0, "--nozzle-volume-type=High Flow,High Flow"), options),
        });
        const gcode = readFileSync(path.join(result.artifact.path, "plate_1.gcode"), "utf8");
        assert.match(gcode, /^; filament_extruder_variant = "Direct Drive High Flow"/m);
        assert.match(gcode, /^M900 K0\.039\b/m);
        assert.doesNotMatch(gcode, /^M900 K0\.027\b/m);
    };
    await highFlow();
    await highFlow({ expectedSha256: fields.sha256, filamentPatch: patch });
    const calibrated = await save({ op: "update", machine: h2d, source: dual.presetId, expectedSha256: fields.sha256, settings: patch });
    assert.equal(calibrated.verification.commands, "changed");
    assert.deepEqual(calibrated.verification.m900K, { baseline: [], candidate: [0.027] });
    assert.deepEqual(calibrated.verification.changes, [
        { key: "enable_pressure_advance", before: 0, effective: 1 }, { key: "pressure_advance", before: 0.02, effective: 0.027 },
    ]);
    assert.deepEqual(JSON.parse(readFileSync(materialFile)), { ...materialSettings, ...patch, filament_extruder_variant: fields.variants });
    assert.equal(readFileSync(parentFile, "utf8"), baseSettings);
    await highFlow();
    const after = await read();
    assert.deepEqual(after.settings.filter((f) => !(f.key in patch)), fields.settings.filter((f) => !(f.key in patch)));
    const fresh = await act("slice", { ...selectionH2D, version, trial: true });
    assert.deepEqual(fresh.overrides, {});
    assert.ok(!fresh.profiles.filaments[0].patch);
    for (const result of [candidate, fresh]) {
        const gcode = readFileSync(path.join(result.artifact.path, "plate_1.gcode"), "utf8");
        assert.match(gcode, /^M900 K0\.027\b/m);
        assert.doesNotMatch(gcode, /^M900 K0\.039\b/m);
    }
    const extra = await save({ ...update, expectedSha256: saved.preset.sha256, settings: {
        filament_vendor: ["Synthetic PLA"], filament_cost: 23.4, overhang_fan_threshold: "25%", filament_flush_temp_fast: [220],
    } });
    assert.deepEqual(extra.verification.changes.map((c) => c.effective), ["Synthetic PLA", 23.4, 25]);
    assert.equal(extra.verification.fields.at(-1).unavailable, "Not in the G-code config block");
    assert.deepEqual(JSON.parse(readFileSync(file)).filament_flush_temp_fast, ["220"]);
    t.diagnostic("H2D Standard emitted M900 K0.027 on trial and fresh replay. High Flow emitted M900 K0.039 before, during and after. Inherited fields, parent, enum, string, numeric and persistence-only edits verified.");

    await checkPetg(t, { act, save, dir, version, files, workspace: ctx({}).session.workspacePath, checkout: ctx({}).workingDirectory });

    const account = "fixture-account";
    const originalDefault = readFileSync(file);
    const accountDir = path.join(rootDir, "user", account, "filament");
    mkdirSync(accountDir, { recursive: true });
    const accountFile = path.join(accountDir, `${name}.json`);
    const info = path.join(accountDir, `${name}.info`);
    const factory = readOpc(readFileSync(path.join(engine.profilesDir, "Prusa.opc")));
    const baseId = factory.filament.find((f) => f.name === create.source).settingId;
    assert.ok(baseId);
    const metadata = `sync_info = \nuser_id = ${account}\nsetting_id = fixture-setting\nbase_id = ${baseId}\nupdated_time = 42\n`;
    const queued = metadata.replace("sync_info = ", "sync_info = update");
    writeFileSync(accountFile, initial);
    writeFileSync(info, metadata);
    const selection = JSON.stringify({ app: { preset_folder: account, sync_user_preset: "true" } });
    writeFileSync(config, selection);
    const signedIn = await list(name);
    assert.equal(signedIn.store, "account");
    const [local] = signedIn.presets;
    assert.notEqual(local.presetId, preset.presetId);
    await assert.rejects(act("slice", { version, profileId }), { code: "profile_changed" });
    await assert.rejects(save({ ...create, name: "Stale" }), { code: "preset_conflict" });
    const edit = { op: "update", storeId: signedIn.storeId, source: local.presetId, expectedSha256: local.sha256 };
    const accountTrial = await act("slice", { machine, version, filaments: [local.presetId], overrides: settings, trial: true });
    assert.ok(accountTrial.trial);
    assert.equal(readFileSync(accountFile, "utf8"), initial);
    assert.equal(readFileSync(info, "utf8"), metadata);
    const result = await save(edit);
    assert.deepEqual(result.verification.changes, saved.verification.changes);
    assert.equal(result.sync.operation, "update");
    assert.equal(result.sync.status, "queued");
    assert.equal(readFileSync(info, "utf8"), queued);
    assert.equal(readFileSync(path.join(accountDir, result.backup.sidecar.file), "utf8"), metadata);
    assert.equal(readFileSync(path.join(accountDir, result.backup.file), "utf8"), initial);
    assert.doesNotMatch(JSON.stringify([signedIn, result, accountTrial]), /fixture-account|fixture-setting/);
    assert.equal((await list(name)).presets[0].sha256, result.preset.sha256);
    const copy = await save({ ...create, storeId: signedIn.storeId, source: local.presetId, expectedSha256: result.preset.sha256 });
    assert.equal(copy.verification.changes[0].before, 1.03);
    assert.equal(copy.verification.changes[0].effective, 0.98);
    assert.ok(existsSync(path.join(accountDir, "Derived PLA.json")));
    assert.equal(copy.sync.operation, "create");
    assert.equal(copy.sync.waitingForParent, false);
    const newInfo = `sync_info = create\nuser_id = ${account}\nsetting_id = \nbase_id = ${baseId}\nupdated_time = 0\n`;
    assert.equal(readFileSync(path.join(accountDir, "Derived PLA.info"), "utf8"), newInfo);
    assert.equal(readFileSync(info, "utf8"), queued);
    assert.equal((await list("Derived PLA")).presets[0].sha256, copy.preset.sha256);
    const verified = readFileSync(accountFile);
    const changed = metadata.replace("updated_time = 42", "updated_time = 43");
    const run = ENGINES.orca.run;
    let slices = 0;
    t.mock.method(ENGINES.orca, "run", async (job) => {
        const output = await run(job);
        if (++slices === 3) writeFileSync(info, changed);
        return output;
    });
    await assert.rejects(save({ ...edit, expectedSha256: result.preset.sha256, settings: { filament_flow_ratio: 1.01 } }),
        { code: "preset_conflict", message: /Calibration PLA\.info/ });
    assert.deepEqual(readFileSync(accountFile), verified);
    assert.equal(readFileSync(info, "utf8"), changed);
    assert.equal(readFileSync(config, "utf8"), selection);
    assert.deepEqual(readFileSync(file), originalDefault);
    assert.deepEqual(factoryHashes(), original);
    t.diagnostic("Verified local saves, account create and update markers, isolated trials, paired backups, conflict recovery, inheritance, refreshed Slice profile and unchanged factory caches");
});

async function checkPetg(t, { act, save, dir, version, files, workspace, checkout }) {
    const printer = { machine: "Bambu Lab H2D 0.4 nozzle", process: "0.20mm Standard @BBL H2D" };
    const buildPlate = "Textured PEI Plate";
    const source = "Generic PETG @BBL H2D";
    const name = "Calibration PETG";
    const read = (id) => act("list_presets", { ...printer, type: "setting", scope: "filament", filaments: [id], limit: 200 });
    const { variants } = await read(source);
    const nozzles = ["Standard", "High Flow", "E3D High Flow"];
    assert.deepEqual(variants, nozzles.map((n) => `Direct Drive ${n}`));
    const created = await save({ ...printer, buildPlate, op: "create", source, name, settings: {
        enable_pressure_advance: ["0", "1", "1"], pressure_advance: ["0.02", "0.039", "0.048"],
    } });
    const file = path.join(dir, `${name}.json`);
    const original = readFileSync(file);
    assert.equal(JSON.parse(original).inherits, source);
    const { presetId } = created.preset;
    const before = await read(presetId);
    assert.deepEqual(before.variants, variants);
    const standard = variants.indexOf("Direct Drive Standard");
    const edit = (key, value) => before.settings.find((f) => f.key === key).presetValue.with(standard, value);
    const patch = { enable_pressure_advance: edit("enable_pressure_advance", "1"), pressure_advance: edit("pressure_advance", "0.027") };
    assert.deepEqual(patch, { enable_pressure_advance: ["1", "1", "1"], pressure_advance: ["0.027", "0.039", "0.048"] });
    const job = { ...printer, buildPlate, filaments: [presetId], trial: true };
    const check = async (phase) => {
        const extra = phase === "trial" ? { expectedSha256: before.sha256, filamentPatch: patch } : {};
        for (const [i, nozzle] of nozzles.entries()) {
            const result = i === standard ? await act("slice", { ...job, version, ...extra }) :
                await slice({ ...job, files, ...extra }, { workspace, checkout, detect: ENGINES.orca.detect,
                    spawn: (bin, args, options) => spawn(bin, args.toSpliced(args.indexOf("--slice"), 0, `--nozzle-volume-type=${nozzle},${nozzle}`), options) });
            const gcode = readFileSync(path.join(result.artifact.path, "plate_1.gcode"), "utf8");
            const inspection = await act("inspect_settings", { toolpathKey: result.toolpathKey, trial: true,
                keys: ["curr_bed_type", "filament_extruder_variant", "enable_pressure_advance", "pressure_advance", "filament_flow_ratio"] });
            assert.equal(inspection.requested.buildPlate, buildPlate);
            assert.deepEqual(inspection.requested.overrides, {});
            if (phase !== "trial") assert.ok(!inspection.requested.profiles.filaments[0].patch);
            const { keys } = inspection;
            assert.equal(keys.curr_bed_type.source, "project");
            assert.equal(keys.curr_bed_type.value, buildPlate);
            assert.equal(keys.filament_extruder_variant.value, variants[i]);
            assert.equal(keys.filament_flow_ratio.value, 0.95);
            const disabled = i === standard && phase === "baseline";
            assert.equal(keys.enable_pressure_advance.value, disabled ? 0 : 1);
            assert.equal(keys.pressure_advance.value, disabled ? 0.02 : Number(patch.pressure_advance[i]));
            const commands = new Set([...gcode.matchAll(/^M900 K([\d.]+)\b/gm)].map((m) => Number(m[1])));
            assert.deepEqual([...commands], disabled ? [] : [Number(patch.pressure_advance[i])]);
        }
    };
    await check("baseline");
    await check("trial");
    assert.deepEqual(readFileSync(file), original);
    const saved = await save({ ...printer, buildPlate, op: "update", source: presetId, expectedSha256: before.sha256, settings: patch });
    assert.equal(saved.verification.selected, variants[standard]);
    assert.equal(saved.verification.commands, "changed");
    assert.deepEqual(saved.verification.m900K, { baseline: [], candidate: [0.027] });
    assert.equal(saved.verification.buildPlate, buildPlate);
    assert.deepEqual(readFileSync(path.join(dir, saved.backup.file)), original);
    assert.deepEqual(JSON.parse(readFileSync(file)), { ...JSON.parse(original), ...patch });
    const untouched = (fields) => fields.settings.filter((f) => !Object.hasOwn(patch, f.key));
    assert.deepEqual(untouched(await read(presetId)), untouched(before));
    await check("replay");
    t.diagnostic("H2D 0.4 mm Generic PETG on Textured PEI: Standard went from disabled to M900 K0.027. High Flow K0.039 and E3D High Flow K0.048 held before, during and after the edit.");
}
