// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { binaryStl, boxTriangles, tempDir } from "./support/fixtures.mjs";
import "./support/register.mjs";

const lib = "../com.github.copilot/extensions/print-review/lib/";
const { maskMesh, maskPositions, modifierDigest, pinMask, readModifierMask, readRecordedModifier, recordedModifier, recordModifier, resolveModifier } =
    await import(`${lib}modifiers.mjs`);
const { dashChains, maskEdges, maskOrbit, maskSections, rayHits, silhouette, triangleGrid } = await import(`${lib}../web/review.js`);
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

test("rings sample actual layer midpoints in the placed frame, including a one-layer volume", () => {
    const positions = Float32Array.from(boxTriangles().flat(2));
    const tp = { layers: [[1, 1], [1.5, 0.5], [3, 1.5], [4, 1]], up: [-1, 0, 0], toBed: placement.modelToBed };
    const { rings, cut } = maskSections(positions, tp, [1.25, 3.5]);
    assert.deepEqual([...rings.keys()], [1, 2]);
    assert.equal(cut(0), null);
    assert.equal(cut(3), null);
    for (const [i, x] of [[1, 8.75], [2, 7.75]]) {
        assert.equal(cut(i), rings.get(i));
        assert.ok(cut(i).length);
        assert.ok(cut(i).every((v, j) => j % 3 || v === x));
    }
    assert.deepEqual([...maskSections(positions, tp, [2, 3]).rings.keys()], [2]);
    assert.equal(maskSections(positions, tp, [3, 3.5]).rings.size, 0);
});

test("scrubbing keeps the first and last rings and cuts a closed contour between samples", () => {
    const positions = Float32Array.from(maskMesh({ shape: "cylinder", centerMm: [5, 5, 5], axis: [1, 2, 3], radiusMm: 3, lengthMm: 8 }));
    const tp = { layers: Array.from({ length: 50 }, (_, i) => [(i + 1) / 5, 0.2]), up: [-1, 0, 0], toBed: placement.modelToBed };
    const { rings, cut } = maskSections(positions, tp, [1, 9]);
    assert.equal(rings.size, 10);
    assert.deepEqual([[...rings.keys()][0], [...rings.keys()].at(-1)], [5, 44]);
    for (let i = 5; i <= 44; i++) {
        const points = cut(i);
        assert.ok(points.length > 0);
        const ends = new Map();
        for (let j = 0; j < points.length; j += 3) {
            const key = points.subarray(j, j + 3).join();
            ends.set(key, (ends.get(key) ?? 0) + 1);
        }
        assert.ok([...ends.values()].every((n) => n === 2));
    }
    assert.equal(cut(5), rings.get(5));
    assert.equal(cut(43), cut(43));
});

test("only a moving dense mask drops to rings and ending the gesture renders the shell again", () => {
    const controls = new EventTarget();
    const frames = [];
    const ringsOnly = maskOrbit(controls, () => frames.push([ringsOnly(3968), ringsOnly(65536)]));
    const emit = (name) => controls.dispatchEvent(new Event(name));
    emit("change"); // restore a saved view
    emit("start");
    emit("end"); // click without moving
    assert.deepEqual(frames, [[false, false]]);
    emit("start");
    emit("change");
    assert.equal(ringsOnly(65535), false);
    assert.equal(ringsOnly(1048576), true);
    emit("end");
    assert.deepEqual(frames.slice(1), [[false, true], [false, false]]);
});

test("outlines keep creases and follow the eye's silhouette on curved masks; hover hits match three.js", async () => {
    const { BufferGeometry, Float32BufferAttribute, Mesh, MeshBasicMaterial, Raycaster, Vector3 } = await import("three");
    const center = new Vector3(4, 2, 8);
    const axis = new Vector3(1, 2, 3).normalize();
    const mesh = Float32Array.from(maskMesh({ shape: "cylinder", centerMm: center.toArray(), axis: axis.toArray(), radiusMm: 3, lengthMm: 8 }));
    const edges = maskEdges(mesh);
    const rim = edges.creases;
    assert.equal(rim.length / 6, 128);
    assert.equal(silhouette(edges.smooth, center.clone().addScaledVector(axis, 20).toArray()).length, 0);
    for (const eye of [new Vector3(-6, 4, 2), new Vector3(16, 4, 15)]) {
        const sides = silhouette(edges.smooth, eye.toArray());
        assert.equal(sides.length / 6, 2);
        for (let s = 0; s < sides.length; s += 6) {
            // A plane through the eye and a silhouette edge touches both rims without cutting either.
            const edge = new Vector3().fromArray(sides, s);
            assert.ok(Math.abs(new Vector3().fromArray(sides, s + 3).sub(edge).normalize().dot(axis)) > 1 - 1e-6);
            const normal = eye.clone().sub(edge).cross(axis).normalize();
            const distances = [];
            for (let i = 0; i < rim.length; i += 3) distances.push(new Vector3().fromArray(rim, i).sub(edge).dot(normal));
            assert.ok(Math.min(...distances) > -1e-5 || Math.max(...distances) < 1e-5);
            assert.ok(distances.filter((d) => Math.abs(d) < 1e-5).length >= 4);
        }
    }
    const box = maskEdges(Float32Array.from(maskMesh({ shape: "box", centerMm: [0, 0, 0], sizeMm: [18, 4, 2] })));
    assert.equal(box.creases.length / 6, 12);
    assert.equal(silhouette(box.smooth, [30, -20, 25]).length, 0);
    // A single edge dashes as it always has; a ring of short edges keeps the same rhythm along its length.
    assert.equal(dashChains(Float32Array.of(0, 0, 0, 18, 0, 0)).length, 10);
    const sphere = Float32Array.from(maskMesh({ shape: "sphere", centerMm: [1, 2, 3], radiusMm: 7 }));
    const round = maskEdges(sphere);
    assert.equal(round.creases.length, 0);
    const ring = silhouette(round.smooth, [1, 2, 33]);
    let length = 0;
    for (let i = 0; i < ring.length; i += 6) length += Math.hypot(ring[i + 3] - ring[i], ring[i + 4] - ring[i + 1], ring[i + 5] - ring[i + 2]);
    assert.ok(Math.abs(length - 2 * Math.PI * 7 * Math.sqrt(1 - (7 / 30) ** 2)) < 1);
    // Dashes split at joints; a piece that starts where the last one ended continues the same dash.
    const pieces = dashChains(ring);
    const dashes = pieces.filter(([a], i) => !i || a.join() !== pieces[i - 1][1].join()).length;
    assert.equal(dashes, Math.ceil(length / 1.8));
    for (const positions of [sphere, mesh]) {
        const grid = triangleGrid(positions), ray = new Raycaster();
        const object = new Mesh(new BufferGeometry().setAttribute("position", new Float32BufferAttribute(positions, 3)), new MeshBasicMaterial());
        let seed = 7;
        const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647 * 40 - 20;
        for (let i = 0; i < 400; i++) {
            const origin = new Vector3(random(), random(), random()).multiplyScalar(2);
            const direction = new Vector3(random(), random(), random()).multiplyScalar(0.4).add(center).sub(origin).normalize();
            ray.set(origin, direction);
            assert.equal(rayHits(grid, origin.toArray(), direction.toArray()), ray.intersectObject(object).length > 0);
        }
    }
});

test("STL masks read like job files, normalise when wholly inside out and refuse what can't bound one region", async (t) => {
    const dir = tempDir(t);
    const flip = (tris) => tris.map(([a, b, c]) => [a, c, b]);
    const files = {
        "boss.stl": boxTriangles([2, 2, 2], [6, 8, 8]),
        "inside-out.stl": flip(boxTriangles([2, 2, 2], [6, 8, 8])),
        "two.stl": [...boxTriangles([1, 1, 1], [3, 3, 3]), ...boxTriangles([6, 6, 6], [9, 9, 9])],
        "open.stl": boxTriangles([2, 2, 2], [6, 8, 8]).slice(1),
        "mixed.stl": [...boxTriangles([1, 1, 1], [3, 3, 3]), ...flip(boxTriangles([6, 6, 6], [9, 9, 9]))],
        "nested.stl": [...boxTriangles([1, 1, 1], [9, 9, 9]), ...boxTriangles([3, 3, 3], [6, 6, 6])],
        "crossing.stl": [...boxTriangles([1, 1, 1], [5, 5, 5]), ...boxTriangles([3, 3, 3], [8, 8, 8])],
    };
    for (const [name, tris] of Object.entries(files)) writeFileSync(path.join(dir, name), binaryStl(tris));
    const input = (file, extra) => ({ id: "boss", kind: "settings", target: { shape: "mesh", file }, overrides: { wall_loops: 4 }, ...extra });
    const read = async (file) => resolve(await readModifierMask(input(file), dir));
    const boss = await read("boss.stl");
    assert.equal(boss.target.file.label, "boss.stl");
    assert.equal(boss.target.file.kind, "file");
    assert.deepEqual(boss.mask, { triangles: 12, shells: 1, sizeMm: [4, 6, 6], centerMm: [4, 5, 5], volumeMm3: 144 });
    assert.deepEqual(boss.heightRangeMm, [4, 8]);
    // Both slicers turn an inside-out part around, so it slices the same region as the outward copy.
    const inverted = await read("inside-out.stl");
    assert.equal(inverted.mask.reversed, true);
    assert.equal(inverted.meshSha256, boss.meshSha256);
    assert.equal(modifierDigest(inverted), modifierDigest(boss));
    assert.notEqual(inverted.target.file.sha256, boss.target.file.sha256);
    assert.equal((await read("two.stl")).mask.shells, 2);
    for (const [file, problem] of [["open.stl", /mask is open \(3 open edges\)/], ["mixed.stl", /some mask shells are inside out/],
        ["nested.stl", /nested shell/], ["crossing.stl", /intersects itself/], ["missing.stl", /missing\.stl/]]) {
        await assert.rejects(read(file), problem, file);
    }
    await assert.rejects(readModifierMask(input("boss.stl", { source: { measurementId: "m" } }), dir), /takes no source/);
    assert.throws(() => resolve(input("boss.stl")), /mask file was not read/);
});

test("a pinned mask binds the job folder: changed or missing bytes and mismatched records are refused", async (t) => {
    const dir = tempDir(t);
    writeFileSync(path.join(dir, "boss.stl"), binaryStl(boxTriangles([2, 2, 2], [6, 8, 8]).map(([a, b, c]) => [a, c, b])));
    const m = resolve(await readModifierMask({ id: "boss", kind: "settings", target: { shape: "mesh", file: "boss.stl" }, overrides: { wall_loops: 4 } }, dir));
    const folder = path.join(dir, "slice");
    mkdirSync(folder);
    const job = { engine, placement, inputs: [model], profiles: {}, overrides: {}, gcode: { sha256: "gcode" }, artifacts: [] };
    await pinMask(job, m, folder);
    recordModifier(job, m, "native project");
    const saved = JSON.parse(JSON.stringify(job));
    const back = await readRecordedModifier(folder, saved);
    assert.deepEqual(maskPositions(back), maskPositions(m));
    assert.equal(back.mask.reversed, true);
    const stl = path.join(folder, "mask.stl");
    const bytes = readFileSync(stl);
    writeFileSync(stl, Buffer.concat([bytes.subarray(0, 80), Buffer.from(bytes.subarray(80)).fill(1, 100, 104)]));
    await assert.rejects(readRecordedModifier(folder, saved), { code: "slice_mismatch" });
    rmSync(stl);
    await assert.rejects(readRecordedModifier(folder, saved), /missing from the job folder/);
    writeFileSync(stl, bytes);
    for (const change of [(j) => j.artifacts[0].sha256 = "0".repeat(64), (j) => j.artifacts.push({ ...j.artifacts[0] }),
        (j) => delete j.modifiers[0].mask, (j) => j.modifiers[0].mask.triangles = 2 ** 21, (j) => j.modifiers[0].target.file.kind = "url"]) {
        const copy = structuredClone(saved);
        change(copy);
        recordModifier(copy, copy.modifiers[0], "native project");
        assert.throws(() => recordedModifier(copy), { code: "slice_invalid" });
    }
    // The pinned copy is checked against the recorded triangles, not only its file hash.
    const other = structuredClone(saved);
    delete other.modifiers[0].mask.reversed;
    recordModifier(other, other.modifiers[0], "native project");
    await assert.rejects(readRecordedModifier(folder, other), { code: "slice_invalid" });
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
    // A captured endpoint is Print Z, so the same range applies in another orientation.
    assert.deepEqual(resolve({ ...section, source: { ...section.source, normal: [0, 0, 1] } }).heightRangeMm, [2, 5]);
});

function probeCatalog() {
    const machine = { ...presets.machine, defaultProcess: "P", defaultFilaments: ["F"] };
    return { keys, index: { machine: new Map([["M", machine]]), process: new Map([["P", presets.process]]),
        filament: new Map([["F", { name: "F", compatiblePrinters: [], compatiblePrints: [], _config: {} }]]) } };
}

function sparseProbe({ modifiers }, changed) {
    const line = (x) => `G0 X${x} Y-5\nG1 Y5 E1`;
    const paths = [line(-10), line(10)];
    if (modifiers && changed) paths.push(line(12));
    return {
        record: { placement: { bedToModel: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }, modifiers },
        gcode: Buffer.from(`M83\n;WIDTH:0.4\n;LAYER_CHANGE\n;Z:0.2\n;HEIGHT:0.2\nG0 Z0.2\n;TYPE:Sparse infill\n${paths.join("\n")}\n`),
    };
}

test("an unlisted build earns local support from paths and an update must prove it again", async () => {
    const catalog = probeCatalog();
    const input = { machine: "M", scope: "volume", search: "sparse_infill_density" };
    const lookup = async (version, run) => (await listSettings({ id: "orca", version }, catalog, input, { run })).settings[0];
    const proved = await lookup("3.1.0", (job) => sparseProbe(job, true));
    assert.equal(proved.supported, true);
    assert.equal(proved.exportEligible, false);
    assert.deepEqual(await lookup("3.1.0", assert.fail), proved);
    const ignored = await lookup("3.1.1", (job) => sparseProbe(job, false));
    assert.equal(ignored.status, "unverified");
    assert.equal(ignored.supported, false);
    assert.match(ignored.reason, /No discriminating volume witness for sparse_infill_density/);
});

test("an unlisted Studio build probes support masks but never promotes missing roof evidence", async () => {
    const calls = [];
    const run = (job) => {
        calls.push(job.modifiers?.[0].kind);
        return sparseProbe(job, false);
    };
    const { supportMasks, settings } = await listSettings({ ...engine, version: "03.01.00.01" }, probeCatalog(),
        { machine: "M", scope: "volume", search: "support" }, { run });
    assert.deepEqual(calls, [undefined, "support_enforcer", undefined, "support_blocker"]);
    assert.ok(supportMasks.every((m) => m.status === "unverified" && !m.supported && !m.exportEligible && /bridge underside/.test(m.reason)));
    assert.equal(settings.find((s) => s.key === "support_type").status, "unsupported");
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
