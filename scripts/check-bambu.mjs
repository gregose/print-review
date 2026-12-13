// SPDX-License-Identifier: AGPL-3.0-or-later
// Opt-in checks against the installed Bambu Studio (macOS). Not part of CI: it runs the real slicer, sandboxed,
// slice-only (never --export-3mf).
//
//   node --import ./test/support/register.mjs scripts/check-bambu.mjs [--keep <folder>]
//
// Default discovery and its cache; a configured location (bambustudio input and environment variable) using a
// temporary APFS clone of the installed app at a non-standard path; refusal of a configured path without an app;
// a reinstalled clone is checked again; catalog counts and preset expansion (inherits, include, nozzle variants);
// a 20 mm cube on a Bambu Lab H2D with explicit presets and overrides (process, machine and filament keys)
// sliced twice: effective values in the G-code CONFIG_BLOCK, placement against the outer wall extents, the
// artifact hashes, result.json kept raw, and the two runs identical apart from timestamp lines; a cube on a
// single-extruder printer with its default presets; refusal of an incompatible filament and of two filaments
// before spawning; finally the unified log for sandbox denials of network or WindowServer access.
// --keep copies the first H2D slice folder out (for a sanitized fixture).

import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { LOCATION_ENV, detectBambu } from "../com.github.copilot/extensions/print-review/lib/bambu/app.mjs";
import { apply } from "../com.github.copilot/extensions/print-review/lib/orca/project.mjs";
import { catalogFor, slice } from "../com.github.copilot/extensions/print-review/lib/slicing.mjs";

const { values: opt } = parseArgs({ options: { keep: { type: "string" } } });

const results = [];
function check(name, ok, detail = "") {
    results.push(ok);
    process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}\n`);
}

function cubeStl(size = 20) {
    const v = (x, y, z) => [x * size, y * size, z * size];
    const faces = [[[0, 0, 0], [1, 1, 0], [1, 0, 0]], [[0, 0, 0], [0, 1, 0], [1, 1, 0]], [[0, 0, 1], [1, 0, 1], [1, 1, 1]], [[0, 0, 1], [1, 1, 1], [0, 1, 1]],
        [[0, 0, 0], [1, 0, 0], [1, 0, 1]], [[0, 0, 0], [1, 0, 1], [0, 0, 1]], [[0, 1, 0], [1, 1, 1], [1, 1, 0]], [[0, 1, 0], [0, 1, 1], [1, 1, 1]],
        [[0, 0, 0], [0, 0, 1], [0, 1, 1]], [[0, 0, 0], [0, 1, 1], [0, 1, 0]], [[1, 0, 0], [1, 1, 0], [1, 1, 1]], [[1, 0, 0], [1, 1, 1], [1, 0, 1]]];
    const buf = Buffer.alloc(84 + faces.length * 50);
    buf.writeUInt32LE(faces.length, 80);
    faces.forEach((f, i) => f.forEach((p, k) => v(...p).forEach((c, j) => buf.writeFloatLE(c, 84 + i * 50 + 12 + (k * 3 + j) * 4))));
    return buf;
}

/** `; key = value` lines between CONFIG_BLOCK_START and CONFIG_BLOCK_END. */
function configBlock(gcode) {
    const text = gcode.toString("utf8");
    const block = text.slice(text.indexOf("; CONFIG_BLOCK_START"), text.indexOf("; CONFIG_BLOCK_END"));
    return Object.fromEntries([...block.matchAll(/^; (\w+) = (.*)$/gm)].map((m) => [m[1], m[2]]));
}

/** Extents of extruding moves of one feature in the G-code. */
function featureExtents(gcode, feature) {
    let x = 0;
    let y = 0;
    let current = null;
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    for (const line of gcode.toString("utf8").split("\n")) {
        const tag = /^;\s?(?:TYPE|FEATURE): ?(.*)$/.exec(line);
        if (tag) current = tag[1].trim();
        const move = /^G[0-3] ([^;]*)/.exec(line);
        if (!move) continue;
        const word = (c) => { const m = new RegExp(`${c}(-?[\\d.]+)`).exec(move[1]); return m ? Number(m[1]) : undefined; };
        const nx = word("X") ?? x;
        const ny = word("Y") ?? y;
        if (current === feature && (word("E") ?? 0) > 0) {
            box[0] = Math.min(box[0], nx); box[1] = Math.min(box[1], ny); box[2] = Math.max(box[2], nx); box[3] = Math.max(box[3], ny);
        }
        x = nx;
        y = ny;
    }
    return box;
}

const sha = (b) => createHash("sha256").update(b).digest("hex");

async function refused(name, run, code) {
    try {
        await run();
        check(name, false, "it was accepted");
    } catch (error) {
        check(name, error.code === code, `${error.code}: ${error.message}`);
    }
}

const work = mkdtempSync(path.join(os.tmpdir(), "print-review-check-bambu-"));
const started = new Date();
try {
    const workspace = path.join(work, "workspace");
    const cube = path.join(work, "cube.stl");
    writeFileSync(cube, cubeStl());
    let t0 = Date.now();
    const engine = await detectBambu({ env: {} });
    check("default discovery", engine.source === "standard" && engine.teamId === "T3UBR9Y3B2" && engine.profiles.format === "json",
        `${engine.name} ${engine.version} at ${engine.path}, bundle ${engine.bundleId}, team ${engine.teamId}, ${engine.profiles.vendors} vendor profile sets (${JSON.stringify(engine.profiles.versions.BBL)} for BBL), ${Date.now() - t0} ms; looked at ${engine.candidates.map((c) => `${c.path}: ${c.status}`).join("; ")}`);
    t0 = Date.now();
    await detectBambu({ env: {} });
    check("discovery is cached while the app is unchanged", Date.now() - t0 < 500, `${Date.now() - t0} ms`);

    const clone = path.join(realpathSync(work), "Apps", "Bambu Copy.app");
    execFileSync("/bin/mkdir", ["-p", path.dirname(clone)]);
    execFileSync("/bin/cp", ["-Rc", engine.path, clone]);
    const viaInput = await detectBambu({ location: clone, env: {} });
    check("configured location (bambustudio input)", viaInput.path === clone && viaInput.source === "input" && viaInput.version === engine.version,
        `${viaInput.name} ${viaInput.version} at ${viaInput.path}, source ${viaInput.source}`);
    const viaEnv = await detectBambu({ env: { [LOCATION_ENV]: clone } });
    check(`configured location (${LOCATION_ENV})`, viaEnv.path === clone && viaEnv.source === "environment", `source ${viaEnv.source}`);
    await refused("configured location without an app is refused", () => detectBambu({ location: path.join(work, "Missing.app"), env: {} }), "engine_unavailable");
    t0 = Date.now();
    await detectBambu({ location: clone, env: {} });
    const cachedMs = Date.now() - t0;
    rmSync(clone, { recursive: true, force: true });
    execFileSync("/bin/cp", ["-Rc", engine.path, clone]);
    t0 = Date.now();
    const again = await detectBambu({ location: clone, env: {} });
    const recheckMs = Date.now() - t0;
    check("a reinstalled app is checked again", recheckMs > 10 * Math.max(cachedMs, 1) && again.stamp !== viaInput.stamp,
        `cached ${cachedMs} ms, after reinstalling ${recheckMs} ms (signature, profiles and --help re-checked)`);
    const fromClone = await slice({ engine: "bambu", bambustudio: clone, files: [cube], machine: "Bambu Lab X1 Carbon 0.4 nozzle" }, { workspace, checkout: work });
    check("slice with the app at the configured location", fromClone.layers === 100 && fromClone.slicer.path === clone && fromClone.slicer.source === "input",
        `${fromClone.layers} layers, slicer ${fromClone.slicer.source}`);
    rmSync(clone, { recursive: true, force: true });

    t0 = Date.now();
    const catalog = await catalogFor(engine);
    const h2d = catalog.index.machine.get("Bambu Lab H2D 0.4 nozzle");
    const petg = catalog.index.filament.get("Bambu PETG HF @BBL H2D 0.4 nozzle");
    check("catalog built from the app's JSON profiles", catalog.machine.length > 100 && catalog.filament.length > 1000 && h2d?.extruders === 2 && petg?.include?.length > 0,
        `${Object.keys(catalog.vendors).length} vendors, ${catalog.machine.length} printers, ${catalog.process.length} processes, ${catalog.filament.length} filaments, ${catalog.keys.size} settings in ${Date.now() - t0} ms; `
        + `H2D ${h2d?.settingId} ${h2d?.extruders} extruders, variants ${JSON.stringify(h2d?.extruderVariants)}; PETG HF chain ${JSON.stringify(petg?.chain)} include ${JSON.stringify(petg?.include)}`);

    const job = {
        engine: "bambu", files: [cube], machine: "Bambu Lab H2D 0.4 nozzle", process: "0.20mm Standard @BBL H2D", filaments: ["Bambu PETG HF @BBL H2D 0.4 nozzle"],
        overrides: { curr_bed_type: "High Temp Plate", filament_map: 2, filament_map_mode: "Manual", wall_loops: 3, sparse_infill_density: "25%", sparse_infill_pattern: "gyroid", nozzle_temperature: 250 },
        placement: { rotateZDeg: 45, center: [160, 160] },
    };
    const runs = [];
    for (let i = 0; i < 2; i++) {
        const r = await slice(job, { workspace, checkout: work });
        const dir = path.join(workspace, r.artifact.folder);
        runs.push({ r, dir, gcode: readFileSync(path.join(dir, "plate_1.gcode")), job: JSON.parse(readFileSync(path.join(dir, "job.json"), "utf8")) });
    }
    const [{ r, dir, gcode, job: record }] = runs;
    const cfg = configBlock(gcode);
    const keys = ["printer_settings_id", "print_settings_id", "filament_settings_id", "curr_bed_type", "filament_map", "filament_map_mode", "wall_loops",
        "sparse_infill_density", "sparse_infill_pattern", "nozzle_temperature", "nozzle_temperature_initial_layer", "inherits_group", "different_settings_to_system"];
    process.stdout.write(`      CONFIG_BLOCK: ${keys.map((k) => `${k} = ${cfg[k]}`).join("\n                    ")}\n`);
    check("H2D cube slices with its expanded system presets", r.layers === 100 && r.maxZ === 20 && cfg.printer_settings_id === "Bambu Lab H2D 0.4 nozzle"
        && cfg.print_settings_id === "0.20mm Standard @BBL H2D" && cfg.filament_settings_id === "\"Bambu PETG HF @BBL H2D 0.4 nozzle\"",
        `${r.layers} layers, max Z ${r.maxZ}, ${r.timeS} s estimated, ${r.filament.weightG} g, ${r.durationMs} ms`);
    check("process and machine overrides reach the G-code", cfg.wall_loops === "3" && cfg.sparse_infill_density === "25%" && cfg.sparse_infill_pattern === "gyroid"
        && cfg.curr_bed_type === "High Temp Plate" && cfg.filament_map === "2", "");
    check("a filament override reaches the G-code", /^250(,250)*$/.test(cfg.nozzle_temperature ?? ""), `nozzle_temperature = ${cfg.nozzle_temperature}`);
    const temps = [...gcode.toString("utf8").matchAll(/^M10[49] .*S(\d+)/gm)].map((m) => Number(m[1])).filter((s) => s > 150);
    check("the overridden nozzle temperature is used for printing", temps.includes(250), `nozzle M104/M109 targets ${JSON.stringify([...new Set(temps)])}`);
    const box = featureExtents(gcode, "Outer wall");
    const expected = [160 - 14.142, 160 - 14.142, 160 + 14.142, 160 + 14.142];
    const err = Math.max(...box.map((v, i) => Math.abs(v - expected[i])));
    const centre = apply(r.placement.bedToModel, [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2, 0]);
    check("placement: the outer wall is where the matrices say", err < 0.5 && Math.hypot(centre[0] - 10, centre[1] - 10) < 0.05,
        `outer wall within ${err.toFixed(2)} mm of the placement, centre maps to STL (${centre[0].toFixed(2)}, ${centre[1].toFixed(2)})`);
    const resultJson = readFileSync(path.join(dir, "result.json"));
    check("artifact: result.json kept raw with its hash; G-code hash; no statistics.json", record.artifacts.length === 1 && record.artifacts[0].kind === "bambu-result"
        && record.artifacts[0].sha256 === sha(resultJson) && record.gcode.sha256 === sha(gcode) && JSON.parse(resultJson).return_code === 0
        && record.engine.id === "bambu" && record.profiles.source.format === "bambu-json",
        `result.json keys ${Object.keys(JSON.parse(resultJson)).join(", ")}; profiles.source ${JSON.stringify(record.profiles.source)}`);
    const presetHashes = (j) => [j.profiles.machine, j.profiles.process, ...j.profiles.filaments].map((p) => p.sha256).join();
    check("preset hashes are stable across runs", presetHashes(runs[0].job) === presetHashes(runs[1].job), "");
    const lines = (g) => g.toString("utf8").split("\n");
    const [a, b] = runs.map((x) => lines(x.gcode));
    const differing = a.map((line, i) => [line, b[i]]).filter(([x, y]) => x !== y);
    check("re-slice is deterministic apart from timestamp lines", a.length === b.length && differing.every(([x]) => /^; (generated by|.*(date|time).*: )|^; model printing time|^; HEADER/i.test(x) && /\d{4}|\d+:\d+/.test(x)),
        `${a.length} lines, ${differing.length} differ: ${JSON.stringify(differing.map(([x]) => x.replace(/\d/g, "#")).slice(0, 5))}`);

    const x1c = await slice({ engine: "bambu", files: [cube], machine: "Bambu Lab X1 Carbon 0.4 nozzle", placement: { center: [128, 128] } }, { workspace, checkout: work });
    check("cube on a single-extruder printer with default presets", x1c.layers === 100 && x1c.maxZ === 20,
        `${x1c.profiles.process.inherits} / ${x1c.profiles.filaments[0].inherits}, ${x1c.layers} layers, ${x1c.durationMs} ms`);

    await refused("incompatible filament refused before spawning", () => slice({ ...job, filaments: ["Bambu PLA Basic @BBL X1C"] }, { workspace, checkout: work }), "incompatible_profile");
    await refused("two filaments refused (single material for now)", () => slice({ ...job, filaments: [job.filaments[0], job.filaments[0]] }, { workspace, checkout: work }), "invalid_input");

    if (opt.keep) {
        cpSync(dir, opt.keep, { recursive: true });
        writeFileSync(path.join(opt.keep, "cube.stl"), cubeStl());
        process.stdout.write(`      kept ${path.basename(dir)}\n`);
    }

    const pad = (n) => String(n).padStart(2, "0");
    // log show --start takes local time.
    const since = `${started.getFullYear()}-${pad(started.getMonth() + 1)}-${pad(started.getDate())} ${pad(started.getHours())}:${pad(started.getMinutes())}:${pad(started.getSeconds())}`;
    const log = execFileSync("/usr/bin/log", ["show", "--start", since, "--style", "compact", "--predicate",
        'sender == "Sandbox" AND eventMessage CONTAINS "BambuStudio" AND eventMessage CONTAINS "deny"'], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const ops = {};
    for (const m of log.matchAll(/deny\(\d+\) (\S+)/g)) ops[m[1]] = (ops[m[1]] ?? 0) + 1;
    const network = Object.keys(ops).filter((k) => k.startsWith("network"));
    const window = /windowserver|com\.apple\.dock|launchservicesd/i.test(log);
    check("sandbox log: no network or WindowServer attempts", network.length === 0 && !window,
        `denials by operation ${JSON.stringify(ops)} (preference reads are expected and harmless)`);
} finally {
    rmSync(work, { recursive: true, force: true });
}
const failed = results.filter((ok) => !ok).length;
process.stdout.write(`${results.length - failed}/${results.length} checks passed\n`);
process.exitCode = failed ? 1 : 0;
