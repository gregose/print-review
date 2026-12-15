// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { boxTriangles } from "./support/fixtures.mjs";
import "./support/register.mjs";

const lib = "../com.github.copilot/extensions/print-review/lib/";
const { maskMesh, modifierDigest, recordedModifier, recordModifier, resolveModifier } = await import(`${lib}modifiers.mjs`);
const { Review } = await import(`${lib}scene.mjs`);
const { listSettings } = await import(`${lib}slicer/tuning.mjs`);
const { localProbe } = await import(`${lib}slicer/local-probe.mjs`);
const { containsPoint } = await import(`${lib}modifier-paths.mjs`);
const model = { sha256: "model", positions: boxTriangles().flat(2) };
const engine = { id: "bambu", name: "Bambu Studio", version: "02.09.02.62" };
const keys = new Set(["wall_loops", "layer_height", "sparse_infill_density", "support_type"]);
const presets = { machine: { name: "M", _config: { nozzle_diameter: "0.4", min_layer_height: "0.08", max_layer_height: "0.28" } },
    process: { name: "P", compatiblePrinters: [], _config: { layer_height: "0.20" } } };
const placement = { modelToBed: [0, 0, 1, 100, 0, 1, 0, 120, -1, 0, 0, 10, 0, 0, 0, 1] };
const band = { id: "region", kind: "settings", target: { shape: "height", fromMm: 1, toMm: 3 }, overrides: { wall_loops: 5 } };
const box = { shape: "box", centerMm: [3, 5, 5], sizeMm: [4, 10, 14] };
const resolve = (input, overrides = {}) => resolveModifier({ modifiers: [input], catalog: { keys }, engine, presets, placement, model, overrides });

test("height inherits the effective layer height; labels and numeric spelling don't change local identity", () => {
    const m = resolve(band);
    assert.deepEqual(m.overrides, { wall_loops: "5", layer_height: "0.2" });
    assert.deepEqual(m.requested, { wall_loops: "5" });
    assert.equal(modifierDigest(m), modifierDigest(resolve({ ...band, id: "other", label: "Band", overrides: { wall_loops: "5", layer_height: "0.20" } })));
    const thinner = resolve(band, { layer_height: "0.16" });
    assert.equal(thinner.overrides.layer_height, "0.16");
    assert.notEqual(modifierDigest(m), modifierDigest(thinner));
    assert.throws(() => resolve({ ...band, overrides: { layer_height: 0.3 } }), /max_layer_height/);
});

test("a volume follows a tipped part; oblique cylinders reproduce the exact input mesh on replay", () => {
    const m = resolve({ ...band, target: box });
    assert.deepEqual(m.heightRangeMm, [5, 9]);
    const target = { shape: "cylinder", centerMm: box.centerMm, axis: [1, 2, 3], radiusMm: 1, lengthMm: 8 };
    const a = resolve({ ...band, target });
    const b = resolve({ ...band, target: JSON.parse(JSON.stringify(a.target)) });
    assert.deepEqual(maskMesh(a.target), maskMesh(b.target));
    assert.equal(a.meshSha256, b.meshSha256);
    assert.ok(containsPoint(a.target, [4, 7, 8], 6));
    assert.ok(!containsPoint(a.target, [6, 5, 5], 4));
});

test("reject ambiguous geometry, scope and support modes before launching", () => {
    for (const target of [{ ...band.target, toMm: 12 }, { ...box, sizeMm: [1, 0, 1] }, { ...box, centerMm: [1, Infinity, 1] },
        { ...box, centerMm: [50, 50, 50] }, { ...box, sizeMm: [1e18, 1, 1] }, { shape: "mesh" }]) {
        assert.throws(() => resolve({ ...band, target }), { code: "invalid_input" });
    }
    for (const overrides of [{ layer_height: 0.2 }, { support_type: "normal(auto)" }, { wall_loops: 2.5 }, { sparse_infill_density: "110%" }]) {
        assert.throws(() => resolve({ ...band, target: box, overrides }), { code: "invalid_input" });
    }
    assert.throws(() => resolveModifier({ modifiers: [band, band] }), /one modifier/);
    assert.throws(() => resolve(band, { raft_layers: "1" }), /raft/);
    const mask = { id: "roof", kind: "support_blocker", target: box };
    assert.throws(() => resolve(mask, { enable_support: "1", support_type: "normal(manual)" }), /normal\(auto\)/);
    const mode = { enable_support: "1", support_type: "normal(auto)" };
    assert.deepEqual(resolve(mask, mode).overrides, {});
    assert.throws(() => resolve({ ...mask, overrides: {} }, mode), /no overrides/);
});

test("binding detects changed local values, inputs and archived job fields; unmodified jobs remain readable", () => {
    const job = { engine, placement, inputs: [model], profiles: {}, overrides: {}, gcode: { sha256: "gcode" } };
    assert.equal(recordedModifier(job), null);
    recordModifier(job, resolve(band), "native project");
    assert.deepEqual(recordedModifier(structuredClone(job)), job.modifiers[0]);
    for (const change of [(j) => j.modifiers[0].target.toMm++, (j) => j.modifiers[0].overrides.wall_loops++,
        (j) => j.placement.modelToBed[3]++, (j) => j.gcode.sha256 = "other", (j) => delete j.modifiers]) {
        const copy = structuredClone(job);
        change(copy);
        assert.throws(() => recordedModifier(copy), { code: "slice_mismatch" });
    }
});

test("source selection freezes a fitted circle or a section endpoint, never depth or stale ownership", () => {
    const view = { currentVersion: () => ({ info: { source: model } }),
        section: { enabled: true, axis: "z", position: 2, plane: { normal: [-1, 0, 0] } },
        doc: { measurements: [{ id: "circle", kind: "circle", modelHash: model.sha256,
            result: { centerMm: [5, 5, 5], axis: [0, 0, 1], radiusMm: 2 } }] } };
    const from = (target, source) => Review.prototype.modifierSource.call(view, { ...band, target, source: { modelHash: model.sha256, ...source } }, model.sha256);
    const source = { measurementId: "circle" };
    const target = { shape: "cylinder", lengthMm: 6 };
    assert.deepEqual(resolve(from(target, source)).target, { ...target, ...view.doc.measurements[0].result });
    assert.throws(() => resolve(from({ shape: "cylinder" }, source)), /lengthMm/);
    assert.throws(() => from(target, { ...source, modelHash: "old" }), /matching/);
    const section = from({ shape: "height", toMm: 5 }, { section: "fromMm" });
    view.section.position = 4;
    assert.deepEqual(resolve(section).heightRangeMm, [2, 5]);
    assert.throws(() => resolve({ ...section, source: { ...section.source, normal: [0, 0, 1] } }), /orientation/);
});

test("unknown signed builds refuse local scope without launching a sentinel", async () => {
    const machine = { ...presets.machine, defaultProcess: "P", defaultFilaments: ["F"] };
    const catalog = { keys, index: { machine: new Map([["M", machine]]), process: new Map([["P", presets.process]]),
        filament: new Map([["F", { name: "F", compatiblePrinters: [], compatiblePrints: [], _config: {} }]]) } };
    const { settings } = await listSettings({ ...engine, version: "unprobed" }, catalog, { machine: "M", scope: "height", limit: 200 }, { run: assert.fail });
    assert.equal(settings.find((s) => s.key === "wall_loops").status, "unverified");
    assert.equal(settings.find((s) => s.key === "support_type").status, "unsupported");
    assert.ok(settings.every((s) => !s.supported && !s.exportEligible));
});

test("concurrent local lookups share a probe but a timed-out slice does not poison the next lookup", async () => {
    const catalog = { keys };
    const profiles = { ...presets, filaments: [{ name: "F", _config: {} }] };
    let calls = 0;
    const run = async () => {
        calls++;
        throw Object.assign(new Error("timed out"), { code: "slice_failed" });
    };
    const lookup = () => localProbe(engine, catalog, profiles, "height", "wall_loops", { run });
    const first = lookup();
    assert.equal(first, lookup());
    const result = await first;
    assert.equal(result.status, "unverified");
    assert.match(result.reason, /timed out/);
    await lookup();
    assert.equal(calls, 2);
});
