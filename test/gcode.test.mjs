// SPDX-License-Identifier: MIT
// G-code parsing and toolpath layers against the committed synthetic fixtures, whose layout is exact
// (fixtures/gcode.mjs): both marker dialects, relative and absolute extrusion, .gcode.3mf and a slice
// artifact with a placement.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { generate, squareExpected, SQUARE, E_PER_MM, PURGE_E } from "../fixtures/gcode.mjs";

await import("./support/register.mjs");
const { parseGcode, roleOf, ROLES, GcodeParser, summarizeHeader } = await import("../com.github.copilot/extensions/print-review/lib/gcode.mjs");
const { ToolpathLayer, readSliceFolder, gcodeFrom3mf, parseMatrix, SEGMENT_FLOATS } = await import("../com.github.copilot/extensions/print-review/lib/toolpath.mjs");
const { segmentKind, EXTRUDE } = await import("../com.github.copilot/extensions/print-review/web/beads.js");
const { parseExtruderOffsets, gcodeBedOffset } = await import("../com.github.copilot/extensions/print-review/lib/extruder-offset.mjs");

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const read = (name) => readFileSync(path.join(fixtures, name));
const near = (a, b, tol = 0.01) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b} (tolerance ${tol})`);
const expected = squareExpected();

test("committed G-code fixtures match their generator", () => {
    for (const [name, data] of Object.entries(generate())) {
        assert.ok(read(name).equals(data), `${name} is stale; run node fixtures/gcode.mjs`);
    }
});

for (const dialect of ["bambu", "prusa"]) {
    test(`${dialect} G-code: layers, Z, per-role lengths, widths and filament match the analytic layout`, async () => {
        const tp = await parseGcode(read(`square-${dialect}.gcode`));
        assert.equal(tp.markers.dialect, dialect);
        assert.equal(tp.extrusionMode, dialect === "bambu" ? "relative" : "absolute");
        assert.equal(tp.layers.length, SQUARE.layers);
        tp.layers.forEach((layer, i) => {
            near(layer.z, SQUARE.height * (i + 1), 1e-6);
            near(layer.height, SQUARE.height, 1e-6);
        });
        for (const [role, mm] of Object.entries(expected.perLayer)) {
            near(tp.totals.roles[role].pathMm, mm * SQUARE.layers);
            near(tp.totals.roles[role].filamentMm, mm * SQUARE.layers * E_PER_MM, 0.001);
            assert.deepEqual(tp.totals.roles[role].widthMm, [SQUARE.width, SQUARE.width]);
        }
        // The purge line is before the first layer: in the totals, not in any layer.
        near(tp.totals.filamentMm, expected.headerFilamentMm, 0.001);
        near(tp.totals.beforeFirstLayer.filamentMm, PURGE_E, 1e-6);
        const stats = tp.layerStats(2);
        assert.equal(stats.extrusionMoves, expected.extrusionMovesPerLayer);
        near(stats.filamentMm, expected.filamentMm / SQUARE.layers, 0.001);
        near(stats.roles.outer_wall.pathMm, 80);
        near(tp.header.filamentMm, expected.headerFilamentMm, 0.005);
    });
}

test("Bambu header totals and M73 per-layer estimates are read", async () => {
    const tp = await parseGcode(read("square-bambu.gcode"));
    assert.equal(tp.header.layers, SQUARE.layers);
    assert.equal(tp.header.totalTimeSeconds, 90);
    assert.equal(tp.header.modelTimeSeconds, 60);
    assert.equal(tp.config.filament_diameter, "1.75");
    assert.equal(tp.layerStats(0).slicerSecondsFromM73, 60);
});

test("the load summary's layer count, filament and slicer time match the header in both dialects", async () => {
    for (const [name, headerLayers] of [["square-bambu.gcode", true], ["square-prusa.gcode", false]]) {
        const layer = await ToolpathLayer.parse(read(name), { label: name, source: {}, frame: "bed" });
        const s = layer.summary();
        assert.equal(s.layers, SQUARE.layers, name);
        // Prusa-style headers carry no layer count, so there is nothing to check against.
        if (headerLayers) assert.equal(s.checks.layers.match, true, name);
        else assert.equal(s.checks.layers, null, name);
        assert.equal(s.checks.filamentMm.match, true, name);
        assert.equal(s.slicerTimeSeconds.total, 90, name);
    }
    const slice = await readSliceFolder(path.join(fixtures, "slice-square"));
    const layer = await ToolpathLayer.parse(slice.buffer, { label: "square", source: {}, transform: slice.transform, frame: "model" });
    assert.deepEqual(layer.summary().slicerTimeSeconds, { model: 60, total: 90 });
});

test("a .gcode.3mf plate parses the same as the plain G-code", async () => {
    const picked = gcodeFrom3mf(read("square-bambu.gcode.3mf"));
    assert.equal(picked.plate, 1);
    assert.ok(picked.buffer.equals(read("square-bambu.gcode")));
    assert.throws(() => gcodeFrom3mf(read("square-bambu.gcode.3mf"), 2), /Plate 2 is not in the 3MF/);
    assert.throws(() => gcodeFrom3mf(Buffer.from("not a zip")), /Not a readable 3MF/);
});

test("roles are shared across slicers, and unknown names map to other", () => {
    assert.equal(roleOf("Outer wall"), "outer_wall");
    assert.equal(roleOf("External perimeter"), "outer_wall");
    assert.equal(roleOf("Internal infill"), "sparse_infill");
    assert.equal(roleOf("Sparse infill"), "sparse_infill");
    assert.equal(roleOf("Something new"), "other");
    assert.ok(ROLES.length < 32, "roles must fit the 5-bit role field served to the viewer");
});

test("filament counts only E pushed while moving; retracts and unretracts are reported apart", async () => {
    // Shape of OrcaSlicer output: retract, wipe while retracting, travel, unretract, extrude.
    const text = "; filament used [mm] = 3.00\nM83\n;LAYER_CHANGE\n;Z:0.2\n;HEIGHT:0.2\n;TYPE:Outer wall\n"
        + "G1 X0 Y0 Z0.2 F600\nG1 X10 Y0 E1 F1200\nG1 E-.16 F2100\nG1 X10 Y5 E-.64\nG1 X20 Y5 F9000\n"
        + "G1 E.8 F2100\nG1 X20 Y25 E2 F1200\n";
    const tp = await parseGcode(text);
    near(tp.totals.filamentMm, 3, 1e-6);
    near(tp.totals.retractedMm, 0.8, 1e-6);
    near(tp.totals.unretractedMm, 0.8, 1e-6);
    near(tp.totals.roles.outer_wall.filamentMm, 3, 1e-6);
});

test("parsing is chunk-boundary independent, handles CRLF, G91, G92 and arcs", async () => {
    const text = "M83\r\nG1 X0 Y0 Z0.2 F600\r\n;LAYER_CHANGE\r\n;Z:0.2\r\n;HEIGHT:0.2\r\n;TYPE:Outer wall\r\n"
        + "G1 X10 Y0 E1 F1200\r\nG91\r\nG1 X0 Y10 E1\r\nG90\r\nG2 X0 Y10 I-5 J0 E0.5\r\nG92 X100\r\n";
    const whole = await parseGcode(text);
    const byByte = new GcodeParser();
    for (const ch of Buffer.from(text)) byByte.push(Buffer.from([ch]));
    const split = byByte.end();
    for (const tp of [whole, split]) {
        assert.equal(tp.layers.length, 1);
        assert.deepEqual(tp.end(1), [10, 0, 0.2].map(Math.fround));
        assert.deepEqual(tp.end(2), [10, 10, 0.2].map(Math.fround));
        near(tp.totals.roles.outer_wall.pathMm, 20 + Math.PI * 5, 0.01); // semicircle of radius 5
        near(tp.totals.filamentMm, 2.5, 1e-6);
    }
});

test("hostile input fails cleanly or is ignored, never hangs", async () => {
    assert.equal((await parseGcode("")).moves, 0);
    const junk = await parseGcode("G1 X1e999 Y-- E\nG1 XNaN\nG2 X0 Y0 I1e9 J0 E1\n;FEATURE:\n".repeat(50));
    assert.ok(junk.moves > 0);
    await assert.rejects(ToolpathLayer.parse(Buffer.from("M83\nG1 X1 Y1 F100\n"), { label: "x", source: {} }), /no extruding layers/);
    // A huge arc is capped at 720 segments, so a hostile radius can't blow up memory.
    const arc = await parseGcode("M83\nG1 Z0.2\nG2 X0 Y0 I1e6 J0 E1\n");
    assert.ok(arc.moves <= 722);
});

test("a slice folder applies its placement: toolpaths land in model coordinates", async () => {
    const slice = await readSliceFolder(path.join(fixtures, "slice-square"));
    assert.equal(slice.placementCheck, "bedToModel and modelToBed are inverses");
    const layer = await ToolpathLayer.parse(slice.buffer, { label: "square", source: { sha256: slice.sha256 }, transform: slice.transform, frame: "model" });
    near(layer.bounds.min[0], 0, 1e-6);
    near(layer.bounds.max[1], SQUARE.size, 1e-6);
    const packed = layer.pack(0);
    assert.equal(packed.length % SEGMENT_FLOATS, 0);
    for (let o = 0; o < packed.length; o += SEGMENT_FLOATS) {
        if (segmentKind(packed[o + 8]) !== EXTRUDE) continue;
        for (const k of [0, 1, 3, 4]) assert.ok(packed[o + k] >= -1e-4 && packed[o + k] <= SQUARE.size + 1e-4, "extrusion outside the model square");
    }
    const z = layer.layerZ(0);
    near(z.slicePlaneZ, SQUARE.height / 2, 1e-6);
    assert.equal(layer.layerAt({ height: 0.5 }), 2);
    assert.equal(layer.layerAt({ z: 0.39 }), 1);
    const hit = layer.nearest([10, 0, 0.6], 2);
    near(hit.distanceMm, 0, 1e-4);
    assert.equal(layer.describeMove(hit.move).role, "outer_wall");
});

test("slice folders are validated: schema, file name, sha256 and placement", async (t) => {
    const { mkdtempSync, writeFileSync, copyFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const dir = mkdtempSync(path.join(os.tmpdir(), "pr-slice-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    copyFileSync(path.join(fixtures, "slice-square", "plate_1.gcode"), path.join(dir, "plate_1.gcode"));
    const job = JSON.parse(read("slice-square/job.json"));
    const write = (value) => writeFileSync(path.join(dir, "job.json"), JSON.stringify(value));
    write({ ...job, schema: "other" });
    await assert.rejects(readSliceFolder(dir), /schema/);
    writeFileSync(path.join(dir, "orca.log"), "No printable objects\nmore detail\n");
    write({ ...job, gcode: null, exitCode: 1, log: "orca.log" });
    await assert.rejects(readSliceFolder(dir), { code: "slice_failed", message: /failed and has no G-code \(exit code 1\); the slicer log says "No printable objects"\. See orca\.log/ });
    const { symlinkSync } = await import("node:fs");
    rmSync(path.join(dir, "orca.log"));
    symlinkSync(path.join(fixtures, "slice-square", "job.json"), path.join(dir, "orca.log"));
    await assert.rejects(readSliceFolder(dir), (e) => e.code === "slice_failed" && !/log says/.test(e.message));
    const { schema, ...noSchema } = job;
    write(noSchema);
    assert.equal((await readSliceFolder(dir)).placementCheck, "bedToModel and modelToBed are inverses");
    write({ ...job, gcode: { ...job.gcode, file: "../plate_1.gcode" } });
    await assert.rejects(readSliceFolder(dir), /plain .gcode/);
    write({ ...job, gcode: { ...job.gcode, sha256: "0".repeat(64) } });
    await assert.rejects(readSliceFolder(dir), /does not match the sha256/);
    write({ ...job, placement: { ...job.placement, modelToBed: job.placement.bedToModel } });
    await assert.rejects(readSliceFolder(dir), /not inverses/);
    write({ ...job, placement: { bedToModel: [[1, 0, 0], [0, 1, 0]] } });
    await assert.rejects(readSliceFolder(dir), /4x4 matrix/);
    assert.throws(() => parseMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 1], "m"), /affine/);
});

test("hostile archives and slice folders are refused: zip bombs, symlinks, huge lines, flooding statistics", async (t) => {
    const { writeZip } = await import("../fixtures/gcode.mjs");
    const { readZip } = await import("../com.github.copilot/extensions/print-review/lib/zip.mjs");
    // A 64 MB entry that claims to be 10 bytes must stop inflating at 10 bytes.
    const bomb = writeZip([{ name: "Metadata/plate_1.gcode", data: Buffer.alloc(64 * 1024 * 1024), deflate: true }]);
    const eocd = bomb.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const cd = bomb.readUInt32LE(eocd + 16);
    assert.equal(bomb.readUInt16LE(cd + 10), 8);
    bomb.writeUInt32LE(10, cd + 24);
    assert.throws(() => readZip(bomb).get("Metadata/plate_1.gcode")(), /does not inflate to its declared 10 bytes/);
    assert.throws(() => readZip(bomb, { maxEntryBytes: 5 }).get("Metadata/plate_1.gcode")(), /over the 5-byte limit/);

    await assert.rejects(parseGcode(`; ${"x".repeat(2 << 20)}`), /over 1048576 characters/);

    const { mkdtempSync, writeFileSync, copyFileSync, symlinkSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const dir = mkdtempSync(path.join(os.tmpdir(), "pr-slice-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    copyFileSync(path.join(fixtures, "slice-square", "job.json"), path.join(dir, "job.json"));
    symlinkSync(path.join(fixtures, "slice-square", "plate_1.gcode"), path.join(dir, "plate_1.gcode"));
    await assert.rejects(readSliceFolder(dir), /symlink/);
    rmSync(path.join(dir, "plate_1.gcode"));
    copyFileSync(path.join(fixtures, "slice-square", "plate_1.gcode"), path.join(dir, "plate_1.gcode"));
    writeFileSync(path.join(dir, "statistics.json"), JSON.stringify({ note: "y".repeat(5000), list: Array(500).fill(1) }));
    const { statistics } = await readSliceFolder(dir);
    assert.equal(statistics.note.length, 201);
    assert.equal(statistics.list.length, 101);
});

test("a real OrcaSlicer slice (10 mm cube on an MK4S, rotated 30°) matches its header and lines up with the cube", async () => {
    const { parseStl } = await import("../com.github.copilot/extensions/print-review/lib/stl.mjs");
    const dir = path.join(fixtures, "slices", "mk4s-cube-10mm");
    const cube = parseStl(read("slices/mk4s-cube-10mm/cube-10mm.stl")).bounds;
    const slice = await readSliceFolder(dir);
    assert.equal(slice.placementCheck, "bedToModel and modelToBed are inverses");
    const layer = await ToolpathLayer.parse(slice.buffer, { label: "cube", source: { sha256: slice.sha256 }, transform: slice.transform, frame: "model" });
    const s = layer.summary();
    // Header: 50 layers, max Z 10, 240.33 mm of filament, 10m 43s; statistics.json agrees.
    assert.deepEqual([s.layers, s.checks.layers.match, s.checks.maxZ.match, s.checks.filamentMm.match], [50, true, true, true]);
    near(s.totals.filamentMm, 240.33, 0.01);
    assert.equal(s.slicerTimeSeconds.total, 643);
    assert.equal(slice.statistics.summary.layer_count, 50);
    near(slice.statistics.summary.time, s.slicerTimeSeconds.total, 1);
    near(slice.statistics.summary.filaments[0].length, s.totals.filamentMm, 0.01);
    // Every retract but the last (0.8 mm at the end of the print) is refilled before printing resumes;
    // neither side counts as filament.
    near(layer.tp.totals.retractedMm - layer.tp.totals.unretractedMm, 0.8, 0.01);

    // Through bedToModel, every extrusion lands inside the cube, at least half a line width in.
    const half = 0.45 / 2;
    for (let i = 0; i < s.layers; i++) {
        const packed = layer.pack(i);
        for (let o = 0; o < packed.length; o += SEGMENT_FLOATS) {
            if (segmentKind(packed[o + 8]) !== EXTRUDE) continue;
            for (const k of [0, 1, 3, 4]) {
                const axis = k % 3;
                assert.ok(packed[o + k] >= cube.min[axis] + half - 1e-3 && packed[o + k] <= cube.max[axis] - half + 1e-3,
                    `layer ${i}: extrusion at ${packed[o + k]} is outside the cube`);
            }
        }
    }
    const b = s.boundsMm;
    for (const k of [0, 1]) {
        near(b.min[k], cube.min[k] + half, 0.01);
        near(b.max[k], cube.max[k] - half, 0.01);
    }
    near(b.max[2], cube.max[2], 1e-6);
    // A mid-height outer wall is a square loop on the cube's faces; the nearest move to a face point is that wall.
    const mid = layer.layerAt({ height: 5 });
    near(layer.layerStats(mid).roles.outer_wall.pathMm, 4 * (10 - 0.45), 0.1);
    const hit = layer.nearest([half, 5, layer.layerZ(mid).topZ], mid);
    near(hit.distanceMm, 0, 0.01);
    assert.equal(layer.describeMove(hit.move).role, "outer_wall");

    // Without the placement the same G-code sits where the slicer put it on the bed, centred on (100, 90).
    const bed = (await ToolpathLayer.parse(slice.buffer, { label: "cube", source: {}, frame: "bed" })).summary().boundsMm;
    near((bed.min[0] + bed.max[0]) / 2, 100, 0.01);
    near((bed.min[1] + bed.max[1]) / 2, 90, 0.01);
});

test("raft follows the contact extrusion height past interleaved supports and leaves a shared foundation separate", async () => {
    const layer = (z, height, role, x) => `; CHANGE_LAYER\n; Z_HEIGHT: ${z}\n; LAYER_HEIGHT: ${height}\nG1 Z${z}\n${role ? `; FEATURE: ${role}\n` : ""}G1 X${x} E${x}\n`;
    const text = "M83\n" + layer(0.2, 0.2, "Support", 1) + layer(0.475, 0.275, null, 2)
        + layer(0.5, 0.025, "Support interface\n; LAYER_HEIGHT: 0.3", 3)
        + layer(0.75, 0.25, "Support", 4) + layer(0.8, 0.2, "Outer wall", 5)
        + layer(1, 0.2, "Support interface", 6)
        + "; CONFIG_BLOCK_START\n; raft_layers = 2\n; raft_contact_distance = 0.1\n; enable_support = 1\n; CONFIG_BLOCK_END\n";
    const tp = await parseGcode(text, { chunkBytes: 13 });
    assert.deepEqual(tp.layers.map((l) => tp.inspect(l.endMove - 1).role),
        ["raft_or_support", "support", "raft", "support", "outer_wall", "support_interface"]);
    assert.equal(tp.totals.filamentMm, 21);
    assert.equal(tp.totals.roles.support.filamentMm, 6);
    assert.equal(tp.layerStats(2).roles.raft.filamentMm, 3);
    assert.equal(tp.featureNames["Support interface"], "support_interface", "the source vocabulary is still available");
    const broken = await parseGcode(text.replace("raft_contact_distance = 0.1", "raft_contact_distance = 0.4"));
    assert.match(broken.auxiliary.raft.reason, /complete raft/);
    assert.equal(broken.totals.roles.raft, undefined);
    assert.equal(broken.totals.roles.support_interface.filamentMm, 9);
    const truncated = await parseGcode(text.split("; CONFIG_BLOCK_END")[0]);
    assert.match(truncated.auxiliary.raft.reason, /incomplete/);
    assert.equal(truncated.totals.roles.raft, undefined);
});

test("a single-layer raft does not absorb support printed beside it; new line types can be hidden independently", async () => {
    const text = `; CONFIG_BLOCK_START
; raft_layers = 1
; enable_support = 1
; draft_shield = enabled
; CONFIG_BLOCK_END
M83
; CHANGE_LAYER
; Z_HEIGHT: 0.2
G1 Z0.2
; FEATURE: Skirt
G1 X10 E1
; FEATURE: Support interface
G1 X20 E2
; FEATURE: Support
G1 X30 E3
; CHANGE_LAYER
; Z_HEIGHT: 0.5
G1 Z0.5
; FEATURE: Outer wall
G1 X40 E4
`;
    const layer = await ToolpathLayer.parse(Buffer.from(text), { label: "raft" });
    const roles = layer.publicState().roles;
    assert.deepEqual(roles.map((r) => r.role), ["outer_wall", "support", "raft", "draft_shield"]);
    assert.equal(new Set(roles.map((r) => r.color.join())).size, 4);
    layer.setView({ hidden: ["raft", "draft_shield"] });
    assert.deepEqual(layer.publicState().view.hidden, ["raft", "draft_shield"]);
    assert.equal(layer.summary().totals.roles.support.filamentMm, 3);
});

test("a tall skirt is not evidence of a draft shield without an effective mode", async () => {
    const moves = [1, 2, 3].map((z) => `; CHANGE_LAYER\n; Z_HEIGHT: ${z}\nG1 Z${z}\n; FEATURE: Skirt\nG1 X${z} E1\n; FEATURE: Brim\nG1 X0 E1`).join("\n");
    const parse = (mode) => parseGcode(`M83\n; draft_shield = enabled\n${moves}\n; CONFIG_BLOCK_START\n; skirt_height = 2\n${mode}\n; CONFIG_BLOCK_END\n`);
    for (const mode of ["", "; draft_shield = disabled", "; draft_shield = unknown"]) {
        const tp = await parse(mode);
        assert.equal(tp.totals.roles.skirt.moves, 3);
        assert.equal(tp.totals.roles.draft_shield, undefined);
    }
    const limited = await parse("; draft_shield = limited");
    assert.equal(limited.totals.roles.draft_shield.moves, 2);
    assert.equal(limited.totals.roles.skirt.moves, 1);
    const full = await parse("; draft_shield = enabled");
    assert.equal(full.totals.roles.draft_shield.moves, 3);
    assert.equal(full.totals.roles.brim.moves, 3);
});

// Two tools in Bambu/Orca dialect: tool 1 prints the support interface inside each layer, then tool 0 resumes.
// T1001 and T65535 are firmware control codes, not materials. Per layer: outer wall 2 mm and support 3 mm on tool 0,
// interface 1.5 mm on tool 1, an unlabelled "Mystery feature" 1 mm on tool 0.
const TOOLS_GCODE = (layers = 2) => {
    const lines = ["; total filament length [mm] : 12,3", "; total filament weight [g] : 0.03,0.01", "M83", "T0 H-1", "G1 X5 Y5 F3000", "T1001 O0", "M221 S100"];
    for (let i = 1; i <= layers; i++) {
        lines.push("; CHANGE_LAYER", `; Z_HEIGHT: ${(i * 0.2).toFixed(1)}`, "; LAYER_HEIGHT: 0.2", `G1 Z${(i * 0.2).toFixed(1)} F600`,
            "; FEATURE: Outer wall", "; LINE_WIDTH: 0.42", "G1 X10 Y0 F1200", "G1 X20 Y0 E2",
            "; FEATURE: Support", "G1 X20 Y10 E3",
            "; FEATURE: Support interface", "T1 H-1", "T65535", "G1 X30 Y10 E1.5", "T1 H-1", "T0 H-1",
            "; FEATURE: Mystery feature", "G1 X30 Y20 E1", "G10", "M221 S80", "M600");
    }
    return lines.join("\n");
};

test("tool selections are tracked: per-tool roles, tool changes per layer, control codes ignored", async () => {
    const tp = await parseGcode(TOOLS_GCODE());
    assert.deepEqual(tp.usedTools, [0, 1]);
    // T0 at the start selects the tool; T1001, T65535 and a repeated T1 are not changes.
    assert.deepEqual(tp.toolChanges.map((e) => [e.from, e.to, e.layer]), [[null, 0, -1], [0, 1, 0], [1, 0, 0], [0, 1, 1], [1, 0, 1]]);
    assert.deepEqual(tp.controlTools, { 1001: 1, 65535: 2 });
    const t = tp.totals.tools;
    near(t[0].roles.support.filamentMm, 6, 1e-6);
    near(t[1].roles.support_interface.filamentMm, 3, 1e-6);
    assert.equal(t[1].roles.support, undefined, "tool 1 never printed support");
    near(t[0].filamentMm, 12, 1e-6);
    near(t[1].filamentMm, 3, 1e-6);
    // Layer stats carry the same split, and an inspected move names its tool.
    assert.deepEqual(Object.keys(tp.layerStats(1).tools).sort(), ["0", "1"]);
    const move = tp.lines.findIndex((l, i) => tp.roles[i] === ROLES.indexOf("support_interface") && tp.kind[i] === 1);
    assert.equal(tp.inspect(move).tool, 1);
    const summary = summarizeHeader(tp);
    assert.deepEqual([summary.tools.used, summary.tools.changes, summary.tools.layersWithChanges, summary.tools.maxChangesInOneLayer, summary.tools.beforeFirstLayer], [[0, 1], 4, 2, 2, 0]);
    assert.deepEqual(summary.tools.controlCodesIgnored, { 1001: 1, 65535: 2 });
    assert.deepEqual(tp.header.filamentMmByTool, [12, 3]);
    assert.equal(tp.header.filamentMm, 15, "the header total still sums the tools");
});

test("firmware control codes are listed up to a limit and then only counted", async () => {
    const codes = Array.from({ length: 70 }, (_, i) => `T${100 + i}`);
    const tp = await parseGcode(["M83", "T0", ...codes, "T100", "G1 X1 Y0 Z0.2 E1"].join("\n"));
    assert.equal(Object.keys(tp.controlTools).length, 64);
    assert.equal(tp.controlTools[100], 2, "a code already listed keeps counting");
    assert.equal(tp.controlToolsDropped, 6);
    assert.equal(tp.usedTools.length, 1, "control codes never become tools");
    assert.equal(summarizeHeader(tp).tools.controlCodesNotListed, 6);
});

test("a slice with one tool has no per-tool breakdown", async () => {
    const one = await parseGcode(TOOLS_GCODE().split("\n").filter((l) => !/^T1 |^T65535/.test(l) && l !== "T1 H-1").join("\n"));
    assert.equal(one.totals.tools, undefined);
    assert.equal(one.layerStats(0).tools, undefined);
    assert.equal(summarizeHeader(one).tools.changes, 0);
    assert.equal(summarizeHeader(await parseGcode("M83\nG1 X1 E1\n")).tools, undefined, "G-code that never names a tool reports none");
});

test("commands the parser does not apply and labels it does not know are reported, not hidden", async () => {
    const tp = await parseGcode(TOOLS_GCODE());
    const byCommand = Object.fromEntries(tp.unmodelled.map((c) => [c.command, c]));
    assert.deepEqual(Object.keys(byCommand).sort(), ["G10", "M221", "M600"]);
    assert.equal(byCommand.M221.count, 3);
    assert.deepEqual(byCommand.M221.values, [80, 100]);
    assert.match(byCommand.M221.meaning, /not scaled/);
    const summary = summarizeHeader(tp);
    assert.deepEqual(summary.unknownFeatures, ["Mystery feature"]);
    assert.ok(summary.unmodelledCommands.length === 3);
    // Unknown labels still draw and count, under other, with the slicer's name kept.
    near(tp.totals.roles.other.filamentMm, 2, 1e-6);
    assert.equal(tp.featureNames["Mystery feature"], "other");
    // Plain G-code reports neither.
    const plain = summarizeHeader(await parseGcode("M83\n;TYPE:Perimeter\nG1 X1 E1\n"));
    assert.equal(plain.unmodelledCommands, undefined);
    assert.equal(plain.unknownFeatures, undefined);
});

// A 10 mm square on the bed centred at (50, 50) and 1 mm tall, written with an extruder offset as the slicers do: G-code = bed - offset.
const offsetSquare = (offset, config = "") => {
    const [dx, dy] = offset;
    const x = (v) => v - dx, y = (v) => v - dy;
    return Buffer.from(["; CONFIG_BLOCK_START", config, "; CONFIG_BLOCK_END", "M83", "; CHANGE_LAYER", "; Z_HEIGHT: 0.2", "; LAYER_HEIGHT: 0.2",
        `G1 X${x(45)} Y${y(45)} Z0.2 F3000`, "; FEATURE: Outer wall", "; LINE_WIDTH: 0.4",
        `G1 X${x(55)} Y${y(45)} E1`, `G1 X${x(55)} Y${y(55)} E1`, `G1 X${x(45)} Y${y(55)} E1`, `G1 X${x(45)} Y${y(45)} E1`, ""].filter((l) => l !== "").join("\n"));
};
const SQUARE_TO_BED = [1, 0, 0, 50, 0, 1, 0, 50, 0, 0, 1, 0, 0, 0, 0, 1];
const SQUARE_TO_MODEL = [1, 0, 0, -50, 0, 1, 0, -50, 0, 0, 1, 0, 0, 0, 0, 1];

test("extruder offsets are read per extruder and a tool maps to its extruder through filament_map", async () => {
    assert.deepEqual(parseExtruderOffsets("0x2"), [[0, 2]]);
    assert.deepEqual(parseExtruderOffsets("0x0,-1.5x2"), [[0, 0], [-1.5, 2]]);
    for (const bad of [undefined, "", "0", "ax2", "0x0,", "1e999x0", "5000x0", `${"0x0,".repeat(64)}0x0`]) assert.equal(parseExtruderOffsets(bad), null, String(bad));
    const gcode = (config, tools) => parseGcode(Buffer.from(["; CONFIG_BLOCK_START", ...config, "; CONFIG_BLOCK_END", "M83", "; CHANGE_LAYER", "; Z_HEIGHT: 0.2",
        ...tools.flatMap((tool, i) => [`T${tool}`, `G1 X${i} Y0 Z0.2 F3000`, `G1 X${i + 1} Y0 E1`])].join("\n")));
    assert.deepEqual(gcodeBedOffset(await gcode(["; extruder_offset = 0x2"], [0])), { offset: [0, 2], differs: false });
    assert.deepEqual(gcodeBedOffset(await gcode([], [0])), { offset: [0, 0], differs: false }, "no config offset");
    // The second extruder carries the filament that prints.
    const dual = ["; extruder_offset = 0x0,0x3", "; filament_map = 1,2"];
    assert.deepEqual(gcodeBedOffset(await gcode(dual, [1])).offset, [0, 3]);
    assert.deepEqual(gcodeBedOffset(await gcode(dual, [0])).offset, [0, 0]);
    assert.deepEqual(gcodeBedOffset(await gcode(dual, [0, 1])), { offset: [0, 0], differs: true });
});

test("each move uses its own mapped offset and filament diameter on either side of a tool change", async () => {
    const buffer = Buffer.from(`${TOOLS_GCODE(1)}
; CONFIG_BLOCK_START
; extruder_offset = 2x0,0x3
; filament_map = 2,1
; filament_diameter = 1.75,2.85
; filament_type = PETG;PLA
; CONFIG_BLOCK_END
`);
    const layer = await ToolpathLayer.parse(buffer, { frame: "bed" });
    const pick = layer.nearest([31, 10, 0.2], 0);
    near(pick.distanceMm, 0);
    const move = layer.describeMove(pick.move);
    assert.deepEqual([move.slot, move.nozzle, move.material], [2, 1, "PLA"]);
    assert.deepEqual(move.fromBed, [22, 10, 0.2]);
    assert.deepEqual(move.toBed, [32, 10, 0.2]);
    assert.deepEqual(move.fromGcode, [20, 10, 0.2]);
    near(move.volumetricFlowMm3PerS, Math.PI * (2.85 / 2) ** 2 * 1.5 / 0.5);
    assert.deepEqual(layer.describeMove(pick.move - 1).toBed, [20, 13, 0.2]);
    const stats = layer.layerStats(0);
    assert.deepEqual(stats.boundsMm.max.slice(0, 2), [32, 23]);
    assert.deepEqual(stats.toolChanges.map((e) => e.to), [1, 0]);
    layer.setView({ colorBy: "filament", hiddenFilaments: [1, 1], hidden: ["support"] });
    assert.throws(() => layer.setView({ hiddenFilaments: [0] }), /filament slots/);
    assert.throws(() => layer.setView({ colorBy: "tool" }), /colorBy/);
    layer.setView({ colorBy: "role" });
    assert.deepEqual(layer.view.hiddenFilaments, [1]);
    assert.deepEqual(layer.view.hidden, ["support"]);
    const packed = layer.pack(0);
    assert.ok(packed.some((v, i) => !(i % SEGMENT_FLOATS) && v === 22 && packed[i + 3] === 32));
});

test("G-code written with an extruder offset sits on the bed where the placement put the model", async () => {
    const options = { label: "offset", source: {}, transform: SQUARE_TO_MODEL, frame: "model" };
    const offset = await ToolpathLayer.parse(offsetSquare([0, 2], "; extruder_offset = 0x2"), options);
    const plain = await ToolpathLayer.parse(offsetSquare([0, 0], "; extruder_offset = 0x0"), options);
    // Both print the same square: centred on the model and 10 mm across, with no 2 mm slide in Y.
    for (const layer of [offset, plain]) {
        assert.deepEqual(layer.bounds.min.slice(0, 2), [-5, -5]);
        assert.deepEqual(layer.bounds.max.slice(0, 2), [5, 5]);
        assert.deepEqual(layer.bedBounds.min.slice(0, 2), [45, 45]);
        assert.deepEqual(layer.publicState().toBed.map((v) => v + 0), SQUARE_TO_BED, "the viewer draws the slice with the recorded model-to-bed placement");
    }
    assert.deepEqual(offset.gcodeOffset, [0, 2]);
    assert.equal(offset.summary().extruderOffsetMm[1], 2);
    assert.equal(plain.summary().extruderOffsetMm, undefined);
    // Served segments are in model coordinates too, and a pick at the model's edge finds the extrusion there.
    const edge = offset.pack(0).subarray(SEGMENT_FLOATS, SEGMENT_FLOATS + 6);
    assert.deepEqual([edge[0], edge[1], edge[3], edge[4]], [-5, -5, 5, -5], "the first extrusion runs along the model's front edge");
    near(offset.nearest([0, -5, 0.2], 0).distanceMm, 0, 1e-6);
    const move = offset.describeMove(offset.nearest([0, -5, 0.2], 0).move);
    assert.deepEqual([move.fromBed.slice(0, 2), move.fromGcode.slice(0, 2), move.from.slice(0, 2)], [[45, 45], [45, 43], [-5, -5]]);
    // Linked sections still read the print height: this placement is level.
    assert.equal(offset.alignedZ, true);
    assert.deepEqual(offset.layerZ(0), { bedZ: 0.2, heightMm: 0.2, topZ: 0.2, slicePlaneZ: 0.1 });
});

test("a tilted placement keeps its print plane while the extruder offset moves the G-code on the bed", async () => {
    const c = Math.cos(Math.PI / 6), s = Math.sin(Math.PI / 6);
    // Model-to-bed: tipped 30 degrees about X, centred at (50, 50) and dropped 5 mm.
    const toBed = [1, 0, 0, 50, 0, c, -s, 50, 0, s, c, 5, 0, 0, 0, 1];
    const bedToModel = parseMatrix(invert(toBed), "bedToModel");
    const options = { label: "t", source: {}, transform: bedToModel, frame: "model" };
    const tilted = await ToolpathLayer.parse(offsetSquare([0, 2], "; extruder_offset = 0x2"), options);
    const reference = await ToolpathLayer.parse(offsetSquare([0, 0], "; extruder_offset = 0x0"), options);
    assert.equal(tilted.alignedZ, false);
    assert.deepEqual(tilted.printPlane.normal.map((v) => Number(v.toFixed(9))), reference.printPlane.normal.map((v) => Number(v.toFixed(9))));
    assert.ok(Math.abs(tilted.printPlane.offset - reference.printPlane.offset) < 1e-9, "the print plane does not depend on the XY offset");
    // The same bed footprint lands on the same model points whatever the printer's offset.
    for (let k = 0; k < 3; k++) {
        assert.ok(Math.abs(tilted.bounds.min[k] - reference.bounds.min[k]) < 1e-9 && Math.abs(tilted.bounds.max[k] - reference.bounds.max[k]) < 1e-9, `axis ${k}`);
    }
    assert.ok(tilted.publicState().toBed.every((v, i) => Math.abs(v - toBed[i]) < 1e-9), "the viewer draws with the recorded placement");
});

function invert(m) {
    // Rigid inverse of a row-major 4 x 4.
    const r = [[m[0], m[4], m[8]], [m[1], m[5], m[9]], [m[2], m[6], m[10]]];
    const t = [m[3], m[7], m[11]];
    const back = r.map((row) => -(row[0] * t[0] + row[1] * t[1] + row[2] * t[2]));
    return [...r[0], back[0], ...r[1], back[1], ...r[2], back[2], 0, 0, 0, 1];
}
