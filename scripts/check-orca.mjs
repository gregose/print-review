// SPDX-License-Identifier: AGPL-3.0-or-later
// Opt-in checks against the installed OrcaSlicer (macOS). Not part of CI: it runs the real slicer.
//
//   node --import ./test/support/register.mjs scripts/check-orca.mjs \
//     [--model part.stl --reference plate.gcode.3mf|plate.gcode --overrides overrides.json --machine ... \
//      --process ... --filament ... --rotate 30]
//
// Always: default discovery, a configured location (input and environment variable) using a temporary APFS
// clone of the installed app at a non-standard path, refusal of a configured path that has no app, the clone's
// change detection (a reinstalled app is checked again), catalog counts, 20 mm cubes on a Bambu H2D, a Prusa MK4S and a Voron 2.4 with their
// default presets, refusal of an incompatible filament before spawning, and placement against the G-code
// extents. With --model and --reference: slices the model twice and compares layers, max Z, filament and time
// with the reference G-code (layers and max Z equal, filament within 2 %) and the two runs with each other.
// Finally reads the unified log for sandbox denials of network or WindowServer access by OrcaSlicer.

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { inflateRawSync } from "node:zlib";
import { LOCATION_ENV, detectOrca } from "../com.github.copilot/extensions/print-review/lib/orca/app.mjs";
import { apply } from "../com.github.copilot/extensions/print-review/lib/orca/project.mjs";
import { catalogFor, slice } from "../com.github.copilot/extensions/print-review/lib/slicing.mjs";

const { values: opt } = parseArgs({
    options: {
        model: { type: "string" }, reference: { type: "string" }, overrides: { type: "string" },
        machine: { type: "string", default: "Bambu Lab H2D 0.4 nozzle" },
        process: { type: "string", default: "0.20mm Standard @BBL H2D" },
        filament: { type: "string", default: "Bambu PETG HF @BBL H2D 0.4 nozzle" },
        rotate: { type: "string", default: "0" },
    },
});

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

/** The first plate G-code inside a sliced 3MF (central directory walk, stored or deflated). */
function gcodeFrom3mf(buf) {
    const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    let p = buf.readUInt32LE(end + 16);
    for (let i = 0, n = buf.readUInt16LE(end + 10); i < n; i++) {
        const method = buf.readUInt16LE(p + 10);
        const size = buf.readUInt32LE(p + 20);
        const nameLen = buf.readUInt16LE(p + 28);
        const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
        const local = buf.readUInt32LE(p + 42);
        p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
        if (!/^Metadata\/plate_\d+\.gcode$/.test(name)) continue;
        const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const data = buf.subarray(start, start + size);
        return method === 0 ? data : inflateRawSync(data);
    }
    throw new Error("no Metadata/plate_N.gcode in the reference 3MF");
}

function gcodeTotals(gcode) {
    const text = gcode.toString("utf8");
    const num = (re) => Number(re.exec(text)?.[1]);
    const time = /total estimated time: (?:(\d+)d )?(?:(\d+)h )?(?:(\d+)m )?(\d+)s/.exec(text);
    return {
        layers: num(/^; total layer number: (\d+)/m),
        maxZ: num(/^; max_z_height: ([\d.]+)/m),
        // "filament used [mm] = a, b, ..." lists every filament slot; the total is their sum.
        filamentMm: (/^; filament used \[mm\] = ([\d., ]+)$/m.exec(text)?.[1] ?? "NaN").split(",").reduce((n, v) => n + Number(v), 0),
        timeS: time ? (Number(time[1] ?? 0) * 86400 + Number(time[2] ?? 0) * 3600 + Number(time[3] ?? 0) * 60 + Number(time[4])) : NaN,
    };
}

/** Extents of extruding moves of one feature in the G-code (first matching layer onward). */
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

const work = mkdtempSync(path.join(os.tmpdir(), "print-review-check-orca-"));
const started = new Date();
try {
    const workspace = path.join(work, "workspace");
    const cube = path.join(work, "cube.stl");
    writeFileSync(cube, cubeStl());
    let t0 = Date.now();
    const engine = await detectOrca({ env: {} });
    check("default discovery", engine.source === "standard" && engine.teamId === "XQK7C38HH5" && engine.profiles.format === "opc",
        `${engine.name} ${engine.version} (presets ${engine.presetVersion}) at ${engine.path}, team ${engine.teamId}, ${engine.profiles.vendors} preset caches format ${engine.profiles.version}, ${Date.now() - t0} ms; looked at ${engine.candidates.map((c) => `${c.path}: ${c.status}`).join("; ")}`);
    t0 = Date.now();
    await detectOrca({ env: {} });
    check("discovery is cached while the app is unchanged", Date.now() - t0 < 500, `${Date.now() - t0} ms`);

    // A clone shares the installed app's blocks (APFS copy-on-write), so it costs no space and leaves the app untouched.
    const clone = path.join(realpathSync(work), "Apps", "Orca Copy.app");
    execFileSync("/bin/mkdir", ["-p", path.dirname(clone)]);
    execFileSync("/bin/cp", ["-Rc", engine.path, clone]);
    const viaInput = await detectOrca({ location: clone, env: {} });
    check("configured location (orcaslicer input)", viaInput.path === clone && viaInput.source === "input" && viaInput.version === engine.version,
        `${viaInput.name} ${viaInput.version} at ${viaInput.path}, source ${viaInput.source}`);
    const viaLink = await detectOrca({ location: path.join(work, "Apps", "Orca Copy.app"), env: {} });
    check("a configured path through a symlink resolves to the real app", viaLink.path === clone, `${work} is a symlinked path; selected the resolved one`);
    const viaEnv = await detectOrca({ env: { [LOCATION_ENV]: clone } });
    check(`configured location (${LOCATION_ENV})`, viaEnv.path === clone && viaEnv.source === "environment", `source ${viaEnv.source}`);
    try {
        await detectOrca({ location: path.join(work, "Missing.app"), env: {} });
        check("configured location without an app is refused", false, "it was accepted");
    } catch (error) {
        check("configured location without an app is refused", error.code === "engine_unavailable", error.message.replace(work, "<tmp>"));
    }
    const fromClone = await slice({ files: [cube], machine: "Prusa MK4S 0.4 nozzle", orcaslicer: clone }, { workspace, checkout: work });
    const cloneJob = JSON.parse(readFileSync(path.join(workspace, fromClone.artifact.folder, "job.json"), "utf8"));
    check("slice with the app at the configured location", fromClone.layers === 100 && cloneJob.engine.path === clone && fromClone.slicer.source === "input",
        `${fromClone.layers} layers, job.json engine.path is the clone, version ${cloneJob.engine.version}`);
    // macOS App Management refuses writes inside an app bundle, even this copy, so a changed install is
    // simulated by reinstalling: remove the clone and clone the app again at the same path.
    let blocked = "";
    try {
        appendFileSync(path.join(clone, "Contents", "Resources", "profiles", "Custom.opc"), "x");
    } catch (error) {
        blocked = error.code;
    }
    check("macOS refuses to modify a preset cache inside the app bundle", blocked === "EPERM", blocked || "the write succeeded");
    t0 = Date.now();
    await detectOrca({ location: clone, env: {} });
    const cachedMs = Date.now() - t0;
    rmSync(clone, { recursive: true, force: true });
    execFileSync("/bin/cp", ["-Rc", engine.path, clone]);
    t0 = Date.now();
    const again = await detectOrca({ location: clone, env: {} });
    const recheckMs = Date.now() - t0;
    check("a reinstalled app is checked again", recheckMs > 10 * Math.max(cachedMs, 1) && again.stamp !== viaInput.stamp,
        `cached ${cachedMs} ms, after reinstalling ${recheckMs} ms (signature, profiles and --help re-checked)`);

    t0 = Date.now();
    const catalog = await catalogFor(engine);
    check("catalog built from the app's preset caches", catalog.machine.length > 100 && catalog.filament.length > 1000,
        `${Object.keys(catalog.vendors).length} vendors, ${catalog.machine.length} printers, ${catalog.process.length} processes, ${catalog.filament.length} filaments in ${Date.now() - t0} ms`);

    const cubes = [
        { machine: "Bambu Lab H2D 0.4 nozzle", process: "0.20mm Standard @BBL H2D", filaments: ["Bambu PETG HF @BBL H2D 0.4 nozzle"], overrides: { curr_bed_type: "High Temp Plate" } },
        { machine: "Prusa MK4S 0.4 nozzle" },
        { machine: "Voron 2.4 300 0.4 nozzle" },
    ];
    for (const job of cubes) {
        try {
            const r = await slice({ files: [cube], ...job, placement: { rotateZDeg: 45, center: [100, 80] } }, { workspace, checkout: work });
            const gcode = readFileSync(path.join(workspace, r.artifact.folder, "plate_1.gcode"));
            const box = featureExtents(gcode, "Outer wall");
            // A 20 mm cube turned 45 degrees spans ±14.14 mm around its centre; the outer wall path sits half a
            // line width inside, and corners round off slightly.
            const expected = [100 - 14.142, 80 - 14.142, 100 + 14.142, 80 + 14.142];
            const err = Math.max(...box.map((v, i) => Math.abs(v - expected[i])));
            const centre = apply(r.placement.bedToModel, [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2, 0]);
            check(`cube on ${job.machine}`, r.layers === 100 && r.maxZ === 20 && err < 0.5 && Math.hypot(centre[0] - 10, centre[1] - 10) < 0.05,
                `${r.layers} layers, max Z ${r.maxZ}, ${r.filament.lengthMm} mm, ${r.durationMs} ms, ${r.profiles.process.inherits} / ${r.profiles.filaments[0].inherits}; outer wall within ${err.toFixed(2)} mm of the placement, centre maps to STL (${centre[0].toFixed(2)}, ${centre[1].toFixed(2)})`);
        } catch (error) {
            check(`cube on ${job.machine}`, false, error.message);
        }
    }

    try {
        await slice({ files: [cube], machine: "Voron 2.4 300 0.4 nozzle", filaments: ["Generic PETG @Prusa MK4S"] }, { workspace, checkout: work });
        check("incompatible filament refused", false, "it sliced");
    } catch (error) {
        check("incompatible filament refused before spawning", error.code === "incompatible_profile", error.message);
    }

    if (opt.model && opt.reference) {
        const reference = readFileSync(opt.reference);
        const ref = gcodeTotals(/\.3mf$/i.test(opt.reference) ? gcodeFrom3mf(reference) : reference);
        const overrides = opt.overrides ? JSON.parse(readFileSync(opt.overrides, "utf8")) : undefined;
        const runs = [];
        for (let i = 0; i < 2; i++) {
            const r = await slice({ files: [path.resolve(opt.model)], machine: opt.machine, process: opt.process, filaments: [opt.filament], overrides, placement: { rotateZDeg: Number(opt.rotate) } },
                { workspace, checkout: work });
            runs.push({ r, gcode: readFileSync(path.join(workspace, r.artifact.folder, "plate_1.gcode")) });
        }
        const got = gcodeTotals(runs[0].gcode);
        const df = (got.filamentMm - ref.filamentMm) / ref.filamentMm * 100;
        const dt = (got.timeS - ref.timeS) / ref.timeS * 100;
        check("parity with the reference", got.layers === ref.layers && got.maxZ === ref.maxZ && Math.abs(df) <= 2,
            `layers ${got.layers}/${ref.layers}, max Z ${got.maxZ}/${ref.maxZ}, filament ${got.filamentMm}/${ref.filamentMm} mm (${df.toFixed(2)} %), time ${got.timeS}/${ref.timeS} s (${dt.toFixed(2)} %, reported only), slice ${runs[0].r.durationMs} ms`);
        const strip = (g) => g.toString("utf8").replace(/^; generated by .*$/m, "");
        check("re-slice is deterministic", strip(runs[0].gcode) === strip(runs[1].gcode), "G-code identical apart from the timestamp line");
    }

    const pad = (n) => String(n).padStart(2, "0");
    // log show --start takes local time.
    const since = `${started.getFullYear()}-${pad(started.getMonth() + 1)}-${pad(started.getDate())} ${pad(started.getHours())}:${pad(started.getMinutes())}:${pad(started.getSeconds())}`;
    const log = execFileSync("/usr/bin/log", ["show", "--start", since, "--style", "compact", "--predicate",
        'sender == "Sandbox" AND eventMessage CONTAINS "OrcaSlicer" AND eventMessage CONTAINS "deny"'], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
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
