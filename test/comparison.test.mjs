// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { comparisonMeta, estimateRows, findingRows, interfaceStacks, layerParts, layerPaths, profileTitles, replayOutcome, sideParts } from "../com.github.copilot/extensions/print-review/web/comparison.js";

test("layer paths report each side's extrusion, independent of the direction of the delta", () => {
    const role = (baseline, candidate, change) => ({ change, pathMm: { baseline, candidate } });
    const roles = { prime_tower: role(4, 6, "changed"), support: role(0, 28, "added"), support_interface: role(31, 0, "removed") };
    assert.deepEqual(rows(layerPaths({ roles })), [["Support interface", "31 mm | 0 mm"], ["Support", "0 mm | 28 mm"]]);
    const reversed = { support_interface: role(0, 31, "added"), support: role(28, 0, "removed") };
    assert.deepEqual(rows(layerPaths({ roles: reversed })), [["Support interface", "0 mm | 31 mm"], ["Support", "28 mm | 0 mm"]]);
    assert.deepEqual(rows(layerPaths({ roles: { bridge: role(null, null, "unavailable"), outer_wall: role(10.8, 12, "changed") } })),
        [["Bridge", "Unavailable | Unavailable"], ["Outer wall", "10.8 mm | 12 mm"]]);
    assert.deepEqual(layerPaths(null), []);
});

test("interface jumps require a shared, unambiguous contact and reachable measured layers", () => {
    const rail = [[1], [1.15], [1.3]];
    const patch = (heights) => ({ heights, count: heights.length, surfaceMm: 1.3, face: "top", boundsMm: { min: [1, 2], max: [3, 4] } });
    const job = (...patches) => ({ parent: "v", placementId: "upright",
        supportInterface: [{ rule: "slice.interfaceLayers", status: "completed", observed: { patches } }] });
    const a = job(patch([1.15, 1.3])), b = job(patch([1.3]));
    assert.deepEqual(interfaceStacks(b, a, rail), [{ face: "top", surfaceMm: 1.3, a: 1, b: 2, rows: [
        { z: 1.15, index: 1, a: false, b: true, contact: false },
        { z: 1.3, index: 2, a: true, b: true, contact: true },
    ] }]);
    const bottom = (heights) => ({ ...patch(heights), face: "bottom", surfaceMm: 0.8 });
    const stacks = interfaceStacks(job(patch([1.15, 1.3]), bottom([1])), job(patch([1.3]), bottom([1, 1.15])), rail);
    assert.deepEqual(stacks.map((s) => s.rows.map((r) => [r.index, r.a, r.b, r.contact])), [
        [[1, true, false, false], [2, true, true, true]],
        [[0, true, true, true], [1, false, true, false]],
    ]);
    assert.deepEqual(interfaceStacks(a, b, [[1.3]]), []);
    assert.deepEqual(interfaceStacks(a, b, [...rail, [1.15]]), []);
    assert.deepEqual(interfaceStacks(a, { ...b, placementId: "tilted" }, rail), []);
    assert.deepEqual(interfaceStacks(a, job(patch([1.3]), patch([1.3])), rail), []);
    assert.deepEqual(interfaceStacks(a, a, rail), []);
    b.supportInterface[0].status = "interrupted";
    assert.deepEqual(interfaceStacks(a, b, rail), []);
});

test("catalogue names distinguish requests after common settings without inferring defaults", () => {
    let id = 0;
    const profile = (overrides) => ({ profileId: `profile:${++id}`, process: "Fine @printer", engine: "orca", overrides: { curr_bed_type: "PEI", ...overrides } });
    const enabled = { enable_support: "1" };
    const walls = { ...enabled, wall_generator: "arachne" };
    const profiles = [profile({}), profile(enabled), profile(walls), profile({ ...walls, support_type: "normal(auto)" }),
        profile({ enable_support: 0, future_option: "custom" }), { ...profile(enabled), name: "Detail" }];
    const before = structuredClone(profiles);
    assert.deepEqual([...profileTitles(profiles).values()], ["Fine", "Supports On", "Wall generator Arachne",
        "Support type Normal · Auto", "Supports Off", "Detail"]);
    assert.deepEqual(profiles, before);
    assert.deepEqual([...profileTitles([profile(walls), { ...profile(walls), engine: "bambu" }]).values()], ["OrcaSlicer", "Bambu Studio"]);
});

// The cavity review's sides, as `status.comparisons[].sides` reports them.
const side = (over = {}) => ({
    version: "Original", sha256: "fa8c9e5677dd9c8e", engine: "OrcaSlicer 2.5.3", printer: "Prusa MK4S 0.4 nozzle",
    process: "0.20mm SPEED @MK4S 0.4", filaments: ["Generic PETG @Prusa MK4S"], profile: "Walls 2", overrides: { wall_loops: "2" },
    placement: "Upright · X100 Y90 mm", region: null, operation: null, localSettings: {}, centerMm: null, axis: null, local: null, ...over,
});
const smaller = { version: "Smaller cavity", sha256: "1aec239d5af8b2c1" };
// The server's input checks; `unverified` maps a check name to its reason.
const checks = (different = [], unverified = {}) => ["model", "placement", "engine", "machine preset", "process preset", "filament presets",
    "preset contents", "profile source", "A evidence", "B evidence", "overrides", "effective settings", "local settings"].map((name) => ({ name,
    status: different.includes(name) ? "different" : name in unverified ? "unverified" : "same", ...(name in unverified && { reason: unverified[name] }) }));
const toolpath = (a, b, inputs, detail = {}) => ({ kind: "toolpath", sides: { a, b }, changedInputs: inputs, unknownInputs: [], detail });
const rows = (parts) => parts.map(({ label, a, b, span, sub, changed }) =>
    [sub ? `  ${label}` : label, span ?? (changed ? `${a} | ${b}` : a === b ? `${a} (both)` : `${a} | ${b} (unchanged)`)]);

test("the list meta names the parts that differ, without the kind", () => {
    assert.equal(comparisonMeta(toolpath(side(), side(smaller), ["geometry"])), "Model differs");
    assert.equal(comparisonMeta(toolpath(side(), side(smaller), ["geometry", "global settings"])), "Model and Slice profile differ");
    assert.equal(comparisonMeta(toolpath(side(), side(smaller), ["geometry", "local settings"])), "Model and Local modifier differ");
    assert.equal(comparisonMeta({ ...toolpath(side(), side(), ["bed position", "engine", "printer", "process", "filaments", "preset source",
        "global settings", "effective settings"]), unknownInputs: ["preset contents"] }), "Placement and Slice profile differ · Unverified: preset contents");
    assert.equal(comparisonMeta(toolpath(side(), side(), [])), "Same inputs");
    assert.equal(comparisonMeta({ kind: "geometry", b: "v-smaller" }), "Two versions");
});

test("shared parts show once; a changed Slice profile lists the settings that differ inside it", () => {
    const c3 = toolpath(side(), side({ ...smaller, profile: "Walls 4", overrides: { wall_loops: "4" } }), ["geometry", "global settings"],
        { checks: checks(["model", "overrides", "effective settings"]), changes: [{ key: "wall_loops", a: "2", b: "4", label: "Walls" }] });
    assert.deepEqual(rows(sideParts(c3)), [
        ["Model", "Original | Smaller cavity"],
        ["Placement", "Upright · X100 Y90 mm (both)"],
        ["Slice profile", "Walls 2 | Walls 4"],
        ["  Walls", "2 | 4"],
    ]);
    assert.equal(sideParts(c3).at(-1).title, "wall_loops");
});

test("the Model row uses the displayed names, falling back to recorded inputs for unmatched toolpaths", () => {
    assert.deepEqual(rows(sideParts({ kind: "geometry", b: "b" }, { a: "Original", b: "Extended" })), [["Version", "Original | Extended"]]);
    const tee = side({ version: "tee.stl" });
    const pair = toolpath(tee, side({ ...tee, engine: "Bambu Studio" }), ["engine"]);
    assert.deepEqual(rows(sideParts(pair, { a: "Original", b: "Original" }))[0], ["Model", "Original (both)"]);
    const revision = toolpath(tee, side(smaller), ["geometry"]);
    assert.deepEqual(rows(sideParts(revision, { a: "Original" }))[0], ["Model", "Original | Smaller cavity"]);
    assert.deepEqual(rows(sideParts(revision, { a: "Lid", b: "Lid" }))[0], ["Model", "Lid · fa8c9e5 | Lid · 1aec239"]);
    const replay = toolpath(tee, {}, [], { origin: "re-slice" });
    assert.deepEqual(rows(sideParts(replay, { a: "Original" }))[0], ["Model", "Original (both)"]);
});

test("a Local modifier both sides share shows once, then the local settings that differ", () => {
    const local = (walls, over = {}) => ({ region: "Print Z 5–10 mm", operation: "settings", localSettings: { wall_loops: walls }, local: `Walls ${walls}`, ...over });
    const c4 = toolpath(side(local("3")), side({ ...smaller, ...local("4") }), ["geometry", "local settings"], { checks: checks(["model", "local settings"]) });
    assert.deepEqual(rows(sideParts(c4)).slice(2), [
        ["Slice profile", "Walls 2 (both)"],
        ["Local modifier", "Print Z 5–10 mm (both)"],
        ["  Walls", "3 | 4"],
    ]);
    const moved = toolpath(side(local("3", { region: "Box", centerMm: [10, 10, 4] })), side(local("3", { region: "Box", operation: "support_blocker",
        localSettings: {}, centerMm: [10, 12, 4] })), ["region", "local operation", "local settings"], { checks: checks() });
    assert.deepEqual(rows(sideParts(moved)).slice(3), [
        ["Local modifier", "Box · at 10, 10, 4 mm | Box · at 10, 12, 4 mm"],
        ["  Kind", "Settings | Support blocker"],
        ["  Walls", "3 | –"],
    ]);
});

test("when the presets differ, only the profiles' own overrides are listed, and unverified checks close the table", () => {
    const h2d = side({ engine: "Bambu Studio 02.09.02.62", printer: "Bambu Lab H2D 0.4 nozzle", process: "0.20mm Standard @BBL H2D",
        filaments: ["Generic PETG @BBL H2D"], profile: "H2D PETG", placement: "Upright · X175 Y160 mm",
        overrides: { wall_loops: "2", curr_bed_type: "Textured PEI Plate", filament_map: [1] } });
    const changes = [{ key: "curr_bed_type", a: "Cool Plate", b: "Textured PEI Plate", label: "Plate" },
        ...Array.from({ length: 11 }, (_, i) => ({ key: `preset_${i}`, a: i, b: i + 1, label: `Preset value ${i}` }))];
    const c6 = toolpath(side(), h2d, ["bed position", "engine", "printer", "process", "filaments", "preset source"],
        { checks: checks(["placement", "engine", "machine preset", "process preset", "filament presets", "profile source"],
            { "B evidence": "process preset unverified" }), changes });
    const parts = sideParts(c6);
    assert.deepEqual(rows(parts), [
        ["Model", "Original (both)"],
        ["Placement", "Upright · X100 Y90 mm | Upright · X175 Y160 mm"],
        ["Slice profile", "Walls 2 | H2D PETG"],
        ["  Engine", "OrcaSlicer 2.5.3 | Bambu Studio 02.09.02.62"],
        ["  Printer", "Prusa MK4S 0.4 nozzle | Bambu Lab H2D 0.4 nozzle"],
        ["  Process", "0.20mm SPEED @MK4S 0.4 | 0.20mm Standard @BBL H2D"],
        ["  Filament", "Generic PETG @Prusa MK4S | Generic PETG @BBL H2D"],
        ["  Preset source", "Differs"],
        ["  Plate", "Preset | Textured PEI Plate"],
        ["  Filament map", "Preset | 1"],
        ["Unverified", "B evidence"],
    ]);
    assert.equal(parts.at(-1).title, "B evidence: process preset unverified");
});

test("same-named presets with different contents show the preset change and only differing overrides", () => {
    const changes = [{ key: "sparse_infill_pattern", a: "grid", b: "gyroid", label: "Infill pattern" }];
    const c = toolpath(side(), side({ overrides: { wall_loops: "2", enable_support: true } }),
        ["preset contents", "global settings", "effective settings"],
        { checks: checks(["preset contents", "overrides", "effective settings"]), changes });
    assert.deepEqual(rows(sideParts(c)).slice(2), [
        ["Slice profile", "Walls 2 | Walls 2"],
        ["  Preset contents", "Differ"],
        ["  Supports", "Preset | On"],
    ]);
    const restored = toolpath(side(), side(), ["preset contents"], { differs: ["preset contents"] });
    assert.deepEqual(rows(sideParts(restored)).slice(2), [
        ["Slice profile", "Walls 2 | Walls 2"],
        ["  Preset contents", "Differ"],
    ]);
});

test("unverified preset contents do not hide effective changes", () => {
    const parts = sideParts(toolpath(side(), side(), ["effective settings"], {
        checks: checks(["effective settings"], { "preset contents": "only one toolpath records expanded preset hashes" }),
        changes: [{ key: "sparse_infill_pattern", a: "grid", b: "gyroid", label: "Infill pattern" }],
    }));
    assert.deepEqual(rows(parts).slice(3), [
        ["  Infill pattern", "grid | gyroid"],
        ["Unverified", "Preset contents"],
    ]);
});

test("only changed filament slots appear inside the Slice profile, including a removed slot", () => {
    const a = side({ filaments: ["Body", "Interface", "Interface"] });
    const b = side({ filaments: ["Body", "Soluble"] });
    const parts = sideParts(toolpath(a, b, ["filaments"], { changes: [{ key: "preset_setting", a: 1, b: 2 }] }));
    assert.deepEqual(rows(parts).slice(3), [["  Filament 2", "Interface | Soluble"], ["  Filament 3", "Interface | –"]]);
});

test("job and pair estimates use the same metric order and units without adding slot amounts to totals", () => {
    const totals = { filamentLengthMm: {}, estimatedPrintS: {}, filamentWeightG: { a: 2, b: 1.5, delta: -0.5 } };
    const filaments = [{ index: 1, material: "PLA", a: 2, b: 1.5, delta: -0.5 },
        { index: 2, material: "PLA", a: 0, b: null, delta: null, reason: "Slot only in A" }];
    const rows = estimateRows({ totals, filaments });
    const job = estimateRows({ estimates: { printTimeS: { value: 72 }, filamentWeightG: { value: 0 }, filamentLengthMm: { value: 110 } } });
    const metrics = (items) => items.map((r) => [r.label, r.unit]);
    assert.deepEqual(metrics(rows), [["Print time", "s"], ["Filament mass", "g"], ["Length", "mm"]]);
    assert.deepEqual(metrics(job), metrics(rows));
    assert.deepEqual(job.map((r) => r.values.value), [72, 0, 110]);
    assert.equal(rows[1].values, totals.filamentWeightG);
    assert.deepEqual(estimateRows({ unavailable: "Changed toolpath" }), []);
});

test("with the same presets, a different engine still lists every setting that differs", () => {
    const changes = [{ key: "sparse_infill_pattern", a: "grid", b: "gyroid", label: "Infill pattern" },
        { key: "wall_loops", a: "2", b: "4", label: "Walls", requested: true }];
    const parts = sideParts(toolpath(side(), side({ engine: "OrcaSlicer 2.5.2" }), ["engine", "effective settings"], { checks: checks(["engine"]), changes }));
    assert.deepEqual(rows(parts).slice(2), [
        ["Slice profile", "Walls 2 | Walls 2"],
        ["  Engine", "OrcaSlicer 2.5.3 | OrcaSlicer 2.5.2"],
        ["  Infill pattern", "grid | gyroid"],
        ["  Walls", "2 | 4"],
    ]);
    assert.deepEqual(parts.slice(-2).map((p) => p.group), ["Effective · G-code", "Requested"]);
});

test("a preset request is not the effective support type in the printed commands", () => {
    const a = side(), b = side({ overrides: { ...a.overrides, support_type: "normal(auto)" } });
    const changes = [{ key: "support_type", label: "Support type", a: "tree(auto)", b: "normal(auto)" }];
    const settings = sideParts(toolpath(a, b, ["global settings"], { changes })).filter((p) => p.title === "support_type");
    assert.deepEqual(settings.map((p) => [p.group, p.a, p.b]), [
        ["Requested", "Preset", "Normal · Auto"], ["Effective · G-code", "Tree · Auto", "Normal · Auto"],
    ]);
});

test("a re-slice keeps the reviewed inputs and lists the settings the exported project changed", () => {
    const reviewed = side({ engine: "Bambu Studio 02.09.02.62", printer: "Bambu Lab H2D 0.4 nozzle", profile: "H2D PETG" });
    // The re-sliced G-code has no job, so its side carries only what the reviewed side lends it.
    const c = { ...toolpath(reviewed, { version: "Original", sha256: reviewed.sha256, label: "Re-slice" }, ["effective settings"],
        { origin: "re-slice", changes: [{ key: "wipe_tower_x", a: "165", b: "15", label: "Wipe tower X" }] }) };
    assert.deepEqual(rows(sideParts(c)), [
        ["Model", "Original (both)"],
        ["Placement", "Upright · X100 Y90 mm (both)"],
        ["Slice profile", "H2D PETG | Exported project"],
        ["  Wipe tower X", "165 | 15"],
    ]);
});

test("a standalone extrusion match does not clear a failed export or mask another stage", () => {
    const detail = { origin: "re-slice", differences: { status: "unchanged" } };
    assert.equal(replayOutcome(detail)[0][1], "Verification unavailable");
    detail.verification = { verified: false, embedded: "unavailable", export: "differs" };
    assert.deepEqual(replayOutcome(detail).map(([k, v]) => [k, v]), [
        ["Export", "Verification failed"], ["Standalone", "Extrusion unchanged"],
        ["Export slice", "Extrusion differs"], ["Embedded", "Extrusion unavailable"],
    ]);
    assert.deepEqual(replayOutcome({ ...detail, origin: undefined }), []);
    detail.differences.status = "not_established";
    assert.equal(replayOutcome(detail)[1][1], "Extrusion not established");
});

test("re-slice acceleration settings keep distinct limits and the original drying list", () => {
    const changes = [
        { key: "filament_dev_ams_drying_time", a: "6", b: "6;6;9" },
        { key: "machine_max_acceleration_travel", a: "5000,5000", b: "7000,4000" },
        { key: "machine_max_acceleration_y", a: "4000,4000", b: "8000,8000" },
    ];
    const parts = sideParts(toolpath(side(), {}, ["effective settings"], { origin: "re-slice", changes }));
    assert.deepEqual(parts.filter((p) => p.group).map(({ group, label, a, b }) => [group, label, a, b]), [
        ["Acceleration limits · mm/s²", "Y axis", "4000", "8000"],
        ["Acceleration limits · mm/s²", "Travel", "5000", "7000,4000"],
        ["Effective · G-code", changes[0].key, "6", "6;6;9"],
    ]);
});

test("a value only one side recorded is shown as not recorded, never as a difference", () => {
    const unrecorded = { version: "Smaller cavity", sha256: "1aec239d5af8b2c1", label: "Walls 2" };
    assert.deepEqual(rows(sideParts({ ...toolpath(side(), unrecorded, []), unknownInputs: ["comparison inputs"] })), [
        ["Model", "Original | Smaller cavity"],
        ["Placement", "Upright · X100 Y90 mm | Not recorded (unchanged)"],
        ["Slice profile", "Walls 2 | Not recorded (unchanged)"],
    ]);
    // Plain G-code has no model either.
    const gcode = { ...toolpath(side(), { label: "part.gcode" }, []), unknownInputs: ["comparison inputs"],
        detail: { unavailable: "One of the two is plain G-code" } };
    assert.deepEqual(rows(sideParts(gcode)), [
        ["Model", "Original | Not recorded (unchanged)"],
        ["Placement", "Upright · X100 Y90 mm | Not recorded (unchanged)"],
        ["Slice profile", "Walls 2 | Not recorded (unchanged)"],
        ["Unavailable", "One of the two is plain G-code"],
    ]);
});

test("a Placement whose label differs counts as changed even without its check", () => {
    const parts = sideParts(toolpath(side(), side({ placement: "On side · X100 Y90 mm" }), ["orientation"]));
    assert.deepEqual(rows(parts)[1], ["Placement", "Upright · X100 Y90 mm | On side · X100 Y90 mm"]);
});

test("finding changes list only the kinds that have any, then the checks not compared", () => {
    const none = { resolved: [], remaining: [], new: [], unverified: [], incomplete: [] };
    assert.deepEqual(findingRows(none), [["Changes", "None", null]]);
    assert.deepEqual(findingRows({ ...none, remaining: [{}], incomplete: ["slice.feature_survival"] }),
        [["Remaining", "1", null], ["Not compared", "Feature survival", null]]);
    assert.deepEqual(findingRows({ ...none, unverified: Array(13).fill({ reason: "region absent in B" }),
        incomplete: ["slice.feature_survival", "slice.unsupportedSpan", "slice.unanchored", "slice.modifier"] }),
    [["Unverified", "13", "Region absent in B"], ["Not compared", "Feature survival, Unsupported extrusion, Modifiers", null]]);
});

test("layer facts span both sides; a schedule mismatch shows each side's layer", () => {
    assert.deepEqual(rows(layerParts({ changedAmounts: 59, firstChange: { index: 10 } }, { index: 75, nextZMm: 15.4 })),
        [["Changed", "59 layers"], ["Next change", "15.4 mm"]]);
    assert.deepEqual(rows(layerParts({ firstMismatch: { index: 100, baseline: null, candidate: { zMm: 20.2, heightMm: 0.2 } } }, null)),
        [["Schedules differ", "From layer 101"], ["Layer 101", "Finished | 20.2 mm"]]);
});
