// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { box, pin, tube } from "../fixtures/analytic.mjs";
import { compareAnalysis } from "../com.github.copilot/extensions/print-review/lib/analysis.mjs";
import { sliceAnalysis, checkSurvival } from "../com.github.copilot/extensions/print-review/lib/survival.mjs";
import { isUnsupportedRule } from "../com.github.copilot/extensions/print-review/lib/unsupported.mjs";
import { wallSeries } from "../com.github.copilot/extensions/print-review/web/review.js";
import "./support/register.mjs";

const { ToolpathLayer } = await import("../com.github.copilot/extensions/print-review/lib/toolpath.mjs");
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const wall = box([0, 0, 0], [0.2, 6, 1]);
const path = (x, width = 0.4, role = "Outer wall") => `;TYPE:${role}\n;WIDTH:${width}\nG0 X${x} Y0\nG1 Y6 E1`;
const away = path(8);
const findings = (result, rule) => result.rules.find((r) => r.rule === `slice.${rule}`).findings;
async function analyze(faces, paths, { heights, transform = identity, config = "", workLimit, overrides, region, modifier } = {}) {
    let z = 0;
    const blocks = paths.map((line, i) => {
        const h = heights?.[i] ?? 0.2;
        z += h;
        return `;LAYER_CHANGE\n;Z:${z}\n;HEIGHT:${h}\nG0 Z${z}\n${line}`;
    });
    const buffer = Buffer.from(`M83\n; wall_loops = 2\n; line_width = 0.4\n${config}\n${blocks.join("\n")}\n`);
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const t = await ToolpathLayer.parse(buffer, { transform, source: { sha256 }, frame: "model" });
    t.key = `slice:${sha256.slice(0, 12)}`;
    if (overrides || modifier) t.slice = { overrides, modifiers: modifier ? [modifier] : [] };
    if (modifier) t.modifierPlacement = { bedToModel: transform };
    const result = checkSurvival(Float32Array.from(faces.flat(2)), { ...sliceAnalysis(t, "fixture"), workLimit, region });
    // The extrusion coverage rules have their own tests.
    result.rules = result.rules.filter((r) => !isUnsupportedRule(r.rule));
    return result;
}

const interfaceConfig = [
    "; support_interface_filament = 2", "; support_interface_top_layers = 2", "; support_interface_bottom_layers = 1",
    "; support_top_z_distance = 0", "; support_bottom_z_distance = 0", "; filament_map = 1,1", "; filament_type = PLA;PLA",
].join("\n");
const pass = (x, slot = 2) => `T${slot - 1}\n${path(x, 0.4, "Support interface")}`;
const roof = box([0, 0, 0.4], [0.4, 6, 0.6]);
const face = `T0\n${path(0.2)}`;
const patches = (r, key) => r.rules.find((rule) => rule.rule === `slice.interface${key}`).observed.patches;

test("interface checks count physical heights per stack and retain mixed slot witnesses on a shared nozzle", async () => {
    const config = interfaceConfig;
    const mixed = await analyze(roof, [pass(0.2, 1), `${pass(0.2)}\n${pass(0.2)}\n${pass(8)}`, face], { config });
    const [f] = findings(mixed, "interfaceMaterial");
    assert.deepEqual(f.observed.slots, [1, 2]);
    assert.deepEqual(f.observed.nozzles, [1, 1]);
    assert.deepEqual(f.observed.bySlot.map((s) => s.lengthMm), [1, 2]);
    assert.equal(f.location.moves[0].slot, 1);
    assert.equal(patches(mixed, "Material").length, 2);
    assert.deepEqual(patches(mixed, "Layers").map((p) => p.heights), [[0.2, 0.4]]);
    const [c] = patches(mixed, "Contact");
    assert.deepEqual([c.face, c.gapMm, c.targetMm2, c.overlapMm2, c.coveragePercent], ["top", 0, 2.4, 2.4, 100]);
    const fewer = await analyze(roof, [away, pass(0.2), face], { config });
    assert.equal(findings(fewer, "interfaceLayers")[0].observed.count, 1);
    const none = await analyze(roof, [away, away, face], { config });
    assert.equal(patches(none, "Material").length, 0);
    assert.ok(compareAnalysis(fewer, none, true).unverified.some((p) => p.a === findings(fewer, "interfaceLayers")[0].id));
});

test("a blocker removes just its footprint from the contact target and measured overlap", async () => {
    const modifier = { id: "corner", kind: "support_blocker", requested: {}, overrides: {}, heightRangeMm: [0, 0.6],
        target: { shape: "box", centerMm: [0.1, 1, 0.3], sizeMm: [0.2, 2, 0.6] } };
    const r = await analyze(roof, [pass(0.2), pass(0.2), face], { config: interfaceConfig, modifier });
    const [c] = patches(r, "Contact");
    assert.deepEqual([c.targetMm2, c.overlapMm2, c.coveragePercent], [2, 2, 100]);
});

test("interface contact compares signed top and bottom gaps with the configured gap, not layer numbers", async () => {
    const part = [...box([0, 0, 0], [0.4, 6, 0.2]), ...box([0, 0, 0.6], [0.4, 6, 0.8])];
    const run = (config) => analyze(part, [face, pass(0.2), away, face], { config, heights: [0.2, 0.15, 0.25, 0.2] });
    const r = await run(interfaceConfig);
    assert.deepEqual(patches(r, "Contact").map((p) => [p.face, p.gapMm]), [["top", 0.25], ["bottom", 0]]);
    assert.equal(findings(r, "interfaceContact")[0].location.moves.length, 2);
    const deliberate = await run(interfaceConfig.replace("top_z_distance = 0", "top_z_distance = 0.25"));
    assert.deepEqual(findings(deliberate, "interfaceContact"), []);
    const inherited = await run(interfaceConfig.replace("bottom_layers = 1", "bottom_layers = -1"));
    assert.equal(findings(inherited, "interfaceLayers").find((f) => f.observed.face === "bottom").observed.expected, 2);
});

test("a support base directly under a requested flat interface is evidence of missing layers, not a disabled interface", async () => {
    const config = `${interfaceConfig}\n; enable_support = 1`;
    const paths = [away, path(0.2, 0.4, "Support"), face];
    const missing = await analyze(roof, paths, { config });
    assert.equal(findings(missing, "interfaceContact")[0].observed.coveragePercent, 0);
    assert.equal(findings(missing, "interfaceLayers")[0].observed.count, 0);
    const off = await analyze(roof, paths, { config: config.replace("top_layers = 2", "top_layers = 0") });
    assert.deepEqual(findings(off, "interfaceContact"), []);
});

test("default slot follows model evidence, requested and effective slots remain distinct and incomplete checks do not pass", async () => {
    const config = interfaceConfig.replace("filament = 2", "filament = 0");
    const run = (options) => analyze(roof, [pass(0.2), pass(0.2), face], { config, ...options });
    assert.equal(findings(await run(), "interfaceMaterial")[0].observed.assigned, 1);
    const explicit = await run({ overrides: { support_interface_filament: 2 } });
    assert.equal(findings(explicit, "interfaceMaterial")[0].observed.effective, 0);
    const statuses = (r) => r.rules.filter((rule) => rule.rule.startsWith("slice.interface")).map((rule) => rule.status);
    assert.deepEqual(statuses(await run({ workLimit: 1 })), ["interrupted", "interrupted", "interrupted"]);
    assert.deepEqual(statuses(await run({ config: "" })), ["skipped", "skipped", "skipped"]);
    const band = await run({ config: interfaceConfig, region: { target: { shape: "height", fromMm: 0.2, toMm: 0.4 } } });
    assert.deepEqual(findings(band, "interfaceLayers"), []);
});

test("adjacent losses share a numberable region; recovery and a later loss split the interval", async () => {
    const r = await analyze(wall, [away, away, path(0.1), away], { heights: [0.1, 0.3, 0.2, 0.4] });
    const lost = findings(r, "wallMissing");
    assert.deepEqual(lost.map((f) => f.location.layerRange), [[0, 1], [3, 3]]);
    assert.deepEqual(lost.map((f) => f.location.heightRangeMm), [[0, 0.4], [0.6, 1]]);
    const [wide] = findings(r, "wallWidened");
    assert.equal(wide.observed.modelWidthMm, 0.2);
    assert.equal(wide.observed.plannedWidthMm, 0.4);
    assert.deepEqual(wide.location.at, [0.1, 3, 0.5]);
    assert.ok(wide.location.moves[0].line > 0);
    const other = await analyze(wall, [away, path(0.1, 0.2)], { heights: [0.4, 0.6] });
    const changes = compareAnalysis(r, other, true);
    assert.deepEqual(changes.remaining, [{ a: lost[0].id, b: findings(other, "wallMissing")[0].id }]);
    assert.ok(changes.resolved.some((pair) => pair.a === lost[1].id));
    assert.equal(compareAnalysis(r, await analyze(wall, [away], { heights: [1] }), true).unverified.length, 3);
    const support = await analyze(wall, [path(0.1, 0.2), path(2, 0.4, "Support"), path(0.1, 0.2)], { heights: [0.2, 0.2, 0.6] });
    assert.deepEqual(compareAnalysis(r, support, true).unverified, [{ a: lost[0].id }]);
});

test("repeated width readings cross only proven support planes and retain their raw witnesses", async () => {
    const support = path(3, 0.4, "Support");
    const wide = path(0.1);
    const observations = async (faces, paths) => {
        const { inputHash, sliceKey, modelHash, rules } = await analyze(faces, paths);
        const { findings, ...rule } = rules.find((r) => r.rule === "slice.wallWidened");
        return findings.map(({ id, observed, location }, i) => ({
            id, no: i + 1, analysis: { ...rule, inputHash, sliceKey, modelHash, location, observed },
        }));
    };
    const items = await observations(wall, [wide, wide, support, pass(3), wide]);
    const [run] = wallSeries(items.toReversed());
    assert.deepEqual([run.start, run.end, run.layers, run.support], [0.2, 1, 3, 2]);
    assert.deepEqual(run.items.map((a) => [a.no, a.analysis.location.layerRange]), [[1, [0, 1]], [2, [4, 4]]]);
    assert.equal(new Set(run.items.map((a) => a.id)).size, 2);
    for (const gap of [away, path(0.1, 0.2), path(3, 0.4, "Skirt"), path(3, 0.4, "Unknown"), `${support}\n${away}`]) {
        assert.deepEqual(wallSeries(await observations(wall, [wide, gap, wide])), []);
    }
    for (const change of [{ sliceKey: "other" }, { modelHash: "other" }, { inputHash: "other" },
        { status: "interrupted" }, { observed: {} }, { coverage: { checked: 2, total: 5, excluded: 2 } }]) {
        assert.deepEqual(wallSeries([items[0], { analysis: { ...items[1].analysis, ...change } }]), []);
    }
    assert.deepEqual(wallSeries([...items, items[1]]), []);
    const twin = [...wall, ...box([0.7, 0, 0], [0.9, 6, 1])];
    const both = `${wide}\n${path(0.8)}`;
    const adjacent = await observations(twin, [both, support, both]);
    const separate = wallSeries(adjacent);
    assert.equal(separate.length, 2);
    for (const s of separate) assert.equal(new Set(s.items.map((a) => a.analysis.location.at[0])).size, 1);
});

test("applies the offset before placement; intentional non-model moves cannot recover a rib", async () => {
    const transform = identity.with(3, -12);
    const r = await analyze(wall, [path(10.1)], { transform, config: "; extruder_offset = 2x0" });
    assert.equal(findings(r, "wallWidened").length, 1);
    const excluded = ["Sparse infill", "Support", "Brim", "Prime tower", "Skirt"].map((role) => path(0.1, 0.4, role));
    const absent = await analyze(wall, [[away, ...excluded].join("\n")]);
    assert.equal(findings(absent, "wallMissing").length, 1);
    assert.equal(findings(absent, "wallWidened").length, 0);
});

test("wall, floor and roof share a trace through the same missing rib, not its neighbor or another slice", async () => {
    const faces = [...box([0, 0, 0], [12, 2, 1]), ...box([3, 1.5, 0], [3.4, 10, 1]), ...box([4, 1.5, 0], [4.32, 10, 1])];
    const paths = Array(5).fill(";TYPE:Outer wall\n;WIDTH:2\nG0 X0 Y1\nG1 X12 E1");
    const result = await analyze(faces, paths);
    const walls = findings(result, "wallMissing");
    const keys = walls.map((f) => f.featureKey);
    assert.equal(new Set(keys).size, 2);
    assert.ok(keys.every(Boolean));
    for (const rule of ["roofMissing", "floorMissing"]) {
        const checks = findings(result, rule);
        assert.deepEqual(checks.map((f) => f.featureKey), keys);
        assert.notEqual(checks[0].id, walls[0].id);
    }
    const rerun = await analyze(faces, paths);
    assert.deepEqual(findings(rerun, "wallMissing"), walls);
    const changed = await analyze(faces, paths, { config: "; wall_loops = 1" });
    assert.ok(findings(changed, "wallMissing").every((f) => !keys.includes(f.featureKey)));
});

test("uses the union of nominal bead footprints for a slot, including gap fill", async () => {
    const slot = [...box([-1, 0, 0], [0, 6, 1]), ...box([0.3, 0, 0], [1.3, 6, 1])];
    const r = await analyze(slot, [[path(-0.05), path(0.34, 0.4, "Gap infill")].join("\n"), [path(-0.1), path(0.4)].join("\n")]);
    const [f] = findings(r, "gapClosed");
    assert.deepEqual(f.location.layerRange, [0, 0]);
    assert.deepEqual(f.observed.roles, ["outer_wall", "gap_fill"]);
    assert.equal(f.observed.modelWidthMm, 0.3);
    assert.equal(f.observed.plannedWidthMm, 0);
    const filled = await analyze(tube(), [path(0, 6.2, "Solid infill")]);
    assert.ok(findings(filled, "holeFilled").length);
});

test("uses the slicer's fill rule and closing distance; a crack is measured across its narrow width", async () => {
    const plan = (role = "Solid infill") => path(3, 6.2, role);
    const overlap = [...box([0, 0, 0], [4, 6, 1]), ...box([2, 0, 0], [6, 6, 1])];
    const union = await analyze(overlap, [plan()]);
    assert.ok(["gapClosed", "holeFilled"].every((key) => !findings(union, key).length));
    assert.equal(findings(await analyze(overlap, [plan()], { config: "; slicing_mode = even_odd" }), "gapClosed").length, 1);
    assert.equal((await analyze(overlap, [plan()], { config: "; slicing_mode = spiral" })).rules[0].reason, "Slicing mode unsupported");
    // A 3 mm crack 0.06 mm wide: long along one transect, narrow across the other.
    const cracked = [...box([0, 0, 0], [1.5, 6, 1]), ...box([4.5, 0, 0], [6, 6, 1]),
        ...box([1.5, 0, 0], [4.5, 2.97, 1]), ...box([1.5, 3.03, 0], [4.5, 6, 1])];
    const open = await analyze(cracked, [plan()]);
    assert.ok(findings(open, "gapClosed").some((f) => f.observed.modelWidthMm === 3));
    const closed = await analyze(cracked, [plan()], { config: "; slice_closing_radius = 0.049" });
    const rule = closed.rules.find((r) => r.rule === "slice.gapClosed");
    assert.equal(rule.findings.length, 0);
    assert.ok(rule.coverage.excludedRegions.closingDistance > 0);
    assert.equal(rule.coverage.closingDistanceMm, 0.098);
});

test("a thin section cut from a slope is a sliver only when the next layer prints it", async () => {
    // A ramp rising from 0.25 mm: 0.05 mm wide at the layer 1 cut and absent at its bottom.
    const A = [0, 0, 0.25], B = [0.35, 0, 0.6], C = [0, 0, 0.6];
    const at = (p, y) => [p[0], y, p[2]];
    const ramp = [[A, C, B].map((p) => at(p, 0)), [A, B, C].map((p) => at(p, 6)),
        [at(A, 0), at(A, 6), at(C, 6)], [at(A, 0), at(C, 6), at(C, 0)],
        [at(A, 0), at(B, 0), at(B, 6)], [at(A, 0), at(B, 6), at(A, 6)],
        [at(C, 0), at(C, 6), at(B, 6)], [at(C, 0), at(B, 6), at(B, 0)]];
    const printed = await analyze(ramp, [away, away, path(0.125)]);
    assert.equal(findings(printed, "wallMissing").length, 0);
    assert.equal(printed.rules.find((r) => r.rule === "slice.wallMissing").coverage.excludedRegions.slopeSliver, 1);
    const lost = await analyze(ramp, [away, away, away]);
    assert.deepEqual(findings(lost, "wallMissing").map((f) => f.location.layerRange), [[1, 2]]);
});

test("discriminates a circular pin, hollow boss and small embossed island", async () => {
    assert.equal(findings(await analyze(pin(), [away]), "pinMissing").length, 1);
    assert.ok(findings(await analyze(tube(), [path(14)]), "bossMissing").length);
    const detail = await analyze(box([0, 0, 0], [0.3, 0.3, 1]), [away]);
    assert.equal(findings(detail, "detailMissing").length, 1);
});

test("separates wall passes from gap fill and surface losses from intentional internal voids", async () => {
    const cube = box([0, 0, 0], [6, 6, 0.6]);
    const paths = [path(0.2), path(0.6, 0.4, "Gap infill"), path(5.8)].join("\n");
    const r = await analyze(cube, [paths, paths, paths]);
    const fewer = findings(r, "perimeters").find((f) => f.observed.plannedPerimeters === 1);
    assert.equal(fewer.observed.expectedPerimeters, 2);
    assert.deepEqual(findings(r, "floorMissing")[0].location.layerRange, [0, 0]);
    assert.deepEqual(findings(r, "roofMissing")[0].location.layerRange, [2, 2]);
    const skin = await analyze(cube, [paths, paths, path(3, 6, "Top surface")], { config: "; top_shell_layers = 2" });
    const [roof] = findings(skin, "roofMissing");
    assert.deepEqual(roof.location.layerRange, [1, 1]);
    assert.equal(roof.observed.requiredDepthMm, 0.4);
    assert.equal(roof.observed.plannedDepthMm, 0.2);
    // A pass broken by its seam at the transect still covers the band.
    const seam = [path(0.2), "G0 X0.6 Y0\nG1 Y3 E1\nG0 Y3.04\nG1 Y6 E1", path(5.4), path(5.8)].join("\n");
    assert.equal(findings(await analyze(cube, [seam, seam, seam]), "perimeters").length, 0);
    const hollow = await analyze(cube, [paths], { config: "; top_shell_layers = 0\n; bottom_shell_layers = 0" });
    for (const key of ["roofMissing", "floorMissing"]) assert.equal(findings(hollow, key).length, 0);
});

test("unknown widths, roles, mixed offsets and interrupted coverage cannot resolve findings", async () => {
    const baseline = await analyze(wall, [away]);
    for (const incomplete of [
        await analyze(wall, [path(0.1, 0)]),
        await analyze(wall, [path(0.1, 0.4, "Unknown")]),
        await analyze(wall, [`${away}\nT1\n${path(0.1)}`], { config: "; extruder_offset = 0x0,1x2" }),
        await analyze(wall, [`${away}\nT1\n${path(0.1)}`], { config: "; extruder_offset = 0x0,1x2\n; filament_map = 2" }),
        await analyze(wall, [away], { workLimit: 1 }),
    ]) {
        assert.ok(incomplete.rules.every((r) => r.status !== "completed"));
        assert.equal(compareAnalysis(baseline, incomplete, true).unverified.length, 1);
    }
    const complete = await analyze(wall, [away, away]);
    const partial = await analyze(wall, [away, away], { workLimit: complete.rules[0].coverage.work - 1 });
    assert.equal(partial.rules[0].status, "interrupted");
    assert.equal(partial.rules[0].coverage.checked, 1);
    assert.equal(findings(partial, "wallMissing")[0].observed.checkedLayers, 1);
});
