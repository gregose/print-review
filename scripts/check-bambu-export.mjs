// SPDX-License-Identifier: AGPL-3.0-or-later
// Opt-in check of export_project against the installed Bambu Studio (macOS). Not part of CI: it runs the real
// slicer, sandboxed (slice, project export, round-trip slice; no GUI, no network).
//
//   node --import ./test/support/register.mjs scripts/check-bambu-export.mjs
//
// Slices a 20 mm cube on a Bambu Lab H2D with explicit presets and overrides, exports the slice as a Bambu
// Studio project twice and requires each export to be verified (the project sliced on its own matches the
// reviewed slice), the project to hold the model, presets, overrides and plate images, the overrides to be
// marked as edits of the system presets (so Bambu Studio keeps them when it opens the project), and the two
// exports to differ only in Bambu Studio's random part UUIDs and dates.

import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readBambuProject } from "../com.github.copilot/extensions/print-review/lib/bambu/project.mjs";
import { exportProject, slice } from "../com.github.copilot/extensions/print-review/lib/slicing.mjs";
import { readZip } from "../com.github.copilot/extensions/print-review/lib/zip.mjs";

const results = [];
function check(name, ok, detail = "") {
    results.push(ok);
    process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}\n`);
}

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "print-review-check-export-")));
try {
    const faces = [[[0, 0, 0], [1, 1, 0], [1, 0, 0]], [[0, 0, 0], [0, 1, 0], [1, 1, 0]], [[0, 0, 1], [1, 0, 1], [1, 1, 1]], [[0, 0, 1], [1, 1, 1], [0, 1, 1]],
        [[0, 0, 0], [1, 0, 0], [1, 0, 1]], [[0, 0, 0], [1, 0, 1], [0, 0, 1]], [[0, 1, 0], [1, 1, 1], [1, 1, 0]], [[0, 1, 0], [0, 1, 1], [1, 1, 1]],
        [[0, 0, 0], [0, 0, 1], [0, 1, 1]], [[0, 0, 0], [0, 1, 1], [0, 1, 0]], [[1, 0, 0], [1, 1, 0], [1, 1, 1]], [[1, 0, 0], [1, 1, 1], [1, 0, 1]]];
    const stl = Buffer.alloc(84 + faces.length * 50);
    stl.writeUInt32LE(faces.length, 80);
    faces.forEach((f, i) => f.forEach((p, k) => p.forEach((c, j) => stl.writeFloatLE(c * 20, 84 + i * 50 + 12 + (k * 3 + j) * 4))));
    const model = path.join(root, "cube-20mm.stl");
    writeFileSync(model, stl);
    const workspace = path.join(root, "workspace");
    const overrides = { wall_loops: 4, sparse_infill_density: "30%", curr_bed_type: "High Temp Plate", filament_map: 2, filament_map_mode: "Manual" };
    const sliced = await slice({ engine: "bambu", files: [model], machine: "Bambu Lab H2D 0.4 nozzle", process: "0.20mm Standard @BBL H2D",
        filaments: ["Bambu PETG HF @BBL H2D 0.4 nozzle"], overrides, placement: { rotateZDeg: 30, center: [175, 160] } }, { workspace, checkout: root });
    check("reviewed slice", Boolean(sliced.sliceId), `${sliced.engine}, ${sliced.layers} layers`);

    const exports = [];
    for (const run of [1, 2]) {
        try {
            const r = await exportProject({ sliceId: sliced.sliceId }, { workspace, checkout: root });
            exports.push(r);
            check(`export ${run} verified`, r.verified === true, r.checks.map((c) => `${c.check} ${c.ok ? "ok" : "FAILED"}`).join(", "));
            check(`export ${run} explained differences`, r.explained.every((d) => d.why), r.explained.map((d) => d.key).join(", ") || "none");
        } catch (error) {
            check(`export ${run}`, false, `${error.code}: ${error.message.split(root).join("<tmp>")}`);
        }
    }
    if (exports.length === 2) {
        const buffers = exports.map((r) => readFileSync(path.join(workspace, r.project)));
        const p = readBambuProject(buffers[0]);
        const s = p.settings;
        check("project settings", s.wall_loops === "4" && s.sparse_infill_density === "30%" && s.curr_bed_type === "High Temp Plate" && s.printer_settings_id === "Bambu Lab H2D 0.4 nozzle",
            `${s.printer_settings_id} / ${s.print_settings_id}, wall_loops ${s.wall_loops}, infill ${s.sparse_infill_density}`);
        const diff = s.different_settings_to_system ?? [];
        const listed = (slot) => (diff[slot] ?? "").split(";").filter((k) => k && k !== "enable_prime_tower").sort();
        check("overrides marked as edits of the system presets", JSON.stringify(listed(0)) === JSON.stringify(["sparse_infill_density", "wall_loops"])
            && diff.slice(1).every((v) => v === ""), JSON.stringify(diff));
        const appLoad = exports[0].checks.filter((c) => /overrides|app load/.test(c.check));
        check("app-load checks ran and passed", appLoad.length === 3 && appLoad.every((c) => c.ok), appLoad.map((c) => c.check).join(", "));
        const dates = [];
        for (let i = buffers[0].indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); i >= 0; i = buffers[0].indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), i + 4)) dates.push(buffers[0].readUInt16LE(i + 14));
        check("zip entry dates in range", dates.length > 0 && dates.every((d) => (d >> 9) + 1980 < 2100 && d !== 0), `${dates.length} entries`);
        check("project plate", p.plates.length === 1 && p.plates[0].filament_maps === "2" && p.triangles === 12, `filament_maps ${p.plates[0]?.filament_maps}, ${p.triangles} triangles`);
        const [a, b] = buffers.map((buf) => readZip(buf));
        const strip = (t) => t.replace(/uuid="[^"]*"/g, 'uuid=""').replace(/(Date">)[^<]*/g, "$1");
        const differing = [...a.keys()].filter((k) => !b.has(k) || strip(a.get(k)().toString("latin1")) !== strip(b.get(k)().toString("latin1")));
        check("repeat exports identical apart from UUIDs and dates", differing.length === 0 && a.size === b.size, differing.join(", ") || `${a.size} entries`);
        const rt = exports.map((r) => readFileSync(path.join(workspace, r.roundTripGcode)));
        check("round-trip G-code identical across exports", rt[0].equals(rt[1]));
    }
} finally {
    rmSync(root, { recursive: true, force: true });
}
const failed = results.filter((ok) => !ok).length;
process.stdout.write(`\n${results.length - failed}/${results.length} checks passed\n`);
process.exit(failed ? 1 : 0);
