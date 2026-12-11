#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Spike runner: slices one plate with the Muon3D Slicer Engine (OrcaSlicer in WebAssembly) in a Node worker
// thread, and reports against a reference slice. Only model and preset bytes go to the engine, which keeps them
// in its in-memory filesystem (MEMFS). Writes nothing: the JSON report (or, with --emit gcode, the G-code)
// goes to stdout. Meant to run under Node's permission model, for example:
//
//   node --permission --allow-worker --allow-fs-read=<repo>/engine --allow-fs-read=<inputs> \
//     engine/runner/slice.mjs --model plate.3mf --plate 3 --reference plate3.gcode.3mf

import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";

import { buildConfigs } from "../lib/configs.mjs";
import { analyzeGcode, compareAnalyses } from "../lib/gcode.mjs";
import { bounds, box, parse3mf, parseStl, translate } from "../lib/mesh.mjs";
import { loadProfileSet } from "../lib/profiles.mjs";
import { engineDir, pins, profilesDir, verifyVendor } from "../lib/vendor.mjs";
import { readZip } from "../lib/zip.mjs";

const { values: args } = parseArgs({
    options: {
        engine: { type: "string", default: engineDir },
        profiles: { type: "string", default: profilesDir },
        model: { type: "string" },
        plate: { type: "string", default: "1" },
        cube: { type: "boolean", default: false },
        reference: { type: "string" },
        config: { type: "string", default: "reference" },
        "filament-index": { type: "string" },
        extruder: { type: "string" },
        machine: { type: "string", default: pins.target.machine },
        process: { type: "string", default: pins.target.process },
        filament: { type: "string", default: pins.target.filament },
        variant: { type: "string", default: "st" },
        threads: { type: "string" },
        emit: { type: "string", default: "report" },
        definitions: { type: "boolean", default: false },
        "trace-memory": { type: "boolean", default: false },
    },
});

const log = (msg) => process.stderr.write(`${msg}\n`);

// --- Memory sampling (the engine runs in this process's worker threads, so RSS covers it) ---
let peakRss = process.memoryUsage.rss();
const memoryTrace = [];
const sampler = setInterval(() => {
    const rss = process.memoryUsage.rss();
    peakRss = Math.max(peakRss, rss);
    if (args["trace-memory"] && memoryTrace.length < 4000) memoryTrace.push([Math.round(performance.now()), Math.round(rss / 2 ** 20)]);
}, 50);
sampler.unref();

// --- Reference (.gcode.3mf from OrcaSlicer or Bambu Studio, or a plain .gcode) ---
function readReference(file, plate) {
    if (!file) return null;
    const bytes = readFileSync(file);
    if (!file.endsWith(".3mf")) return { gcode: () => bytes.toString("utf8"), settings: null, plateJson: null, sliceInfo: null };
    const zip = readZip(bytes);
    const gcodeName = [...zip.keys()].find((n) => /^Metadata\/plate_\d+\.gcode$/.test(n));
    if (!gcodeName) throw new Error("reference: no plate G-code in the 3MF");
    const n = gcodeName.match(/plate_(\d+)/)[1];
    if (String(plate) !== n) log(`reference holds plate ${n}; comparing it with --plate ${plate}`);
    const text = (name) => zip.get(name)?.().toString("utf8") ?? null;
    return {
        gcode: () => text(gcodeName),   // read after the slice, so it does not count towards the engine's memory
        settings: JSON.parse(text("Metadata/project_settings.config") ?? "null"),
        plateJson: JSON.parse(text(`Metadata/plate_${n}.json`) ?? "null"),
        sliceInfo: text("Metadata/slice_info.config"),
    };
}

// --- Objects on the plate, in bed coordinates, resting on z = 0 ---
function plateObjects(ref) {
    if (args.cube) return { objects: [{ name: "cube20.stl", mesh: box(165, 150, 20, 20, 20) }], placement: { source: "synthetic 20 mm cube" } };
    if (!args.model) throw new Error("--model or --cube is required");
    const bytes = readFileSync(args.model);
    let objs;
    if (args.model.toLowerCase().endsWith(".stl")) {
        objs = [{ name: path.basename(args.model), mesh: parseStl(bytes) }];
    } else {
        objs = parse3mf(bytes).objects.filter((o) => String(o.plate) === String(args.plate));
    }
    if (!objs.length) throw new Error(`no objects on plate ${args.plate}`);
    const all = bounds(Float32Array.from(objs.flatMap((o) => [...bounds(o.mesh).min, ...bounds(o.mesh).max])));
    const placement = { source: "model coordinates" };
    let dx = 0, dy = 0;
    const refObjects = ref?.plateJson?.bbox_objects ?? [];
    const center = (b) => [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2];
    const anchor = objs.find((o) => refObjects.some((r) => r.name === o.name));
    if (anchor) {
        // A plate's objects keep their 3MF placement; the plate's own offset (Bambu lays plates out in a grid)
        // is found from the reference's bounding box of one object and checked against the others.
        const r = refObjects.find((x) => x.name === anchor.name).bbox;
        const [cx, cy] = center(bounds(anchor.mesh));
        dx = (r[0] + r[2]) / 2 - cx;
        dy = (r[1] + r[3]) / 2 - cy;
        const residuals = objs.map((o) => {
            const rb = refObjects.find((x) => x.name === o.name)?.bbox;
            if (!rb) return null;
            const [ox, oy] = center(bounds(o.mesh));
            return Math.hypot((rb[0] + rb[2]) / 2 - (ox + dx), (rb[1] + rb[3]) / 2 - (oy + dy));
        }).filter((v) => v !== null);
        placement.source = "reference plate bounding boxes";
        placement.offset = [round3(dx), round3(dy)];
        placement.maxResidualMm = round3(Math.max(...residuals));
    } else if (args.model.toLowerCase().endsWith(".stl")) {
        // An STL alone: centre it on the bed.
        dx = 175 - (all.min[0] + all.max[0]) / 2;
        dy = 160 - (all.min[1] + all.max[1]) / 2;
        placement.source = "centred on the bed";
    }
    const dz = -all.min[2];
    return {
        objects: objs.map((o) => ({ name: o.name, mesh: translate(o.mesh, dx, dy, dz) })),
        placement,
    };
}

const round3 = (v) => Math.round(v * 1000) / 1000;

// --- A minimal protocol v2 client over worker_threads ---
function startHost(engineDir) {
    const manifest = JSON.parse(readFileSync(path.join(engineDir, "manifest.json"), "utf8"));
    if (manifest.version !== pins.engine.version) throw new Error(`engine ${manifest.version} is not the pinned ${pins.engine.version}`);
    const worker = new Worker(pathToFileURL(path.join(engineDir, manifest.host.file)), { name: "muon3d-slicer-engine" });
    let next = 1;
    const pending = new Map();
    const warnings = [];
    worker.on("message", (msg) => {
        if (!msg || msg.v !== 2) return;
        if (msg.kind === "state") return;
        if (msg.kind === "progress") return;
        if (msg.kind === "warning") { warnings.push(msg.warning); return; }
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        if (msg.kind === "result") p.resolve(msg.result);
        else p.reject(Object.assign(new Error(`${msg.error?.code}: ${msg.error?.message}`), { engineError: msg.error }));
    });
    worker.on("error", (err) => { for (const p of pending.values()) p.reject(err); pending.clear(); });
    const call = (op, params = {}, transfer = []) => new Promise((resolve, reject) => {
        const id = next++;
        pending.set(id, { resolve, reject });
        worker.postMessage({ v: 2, id, op, params }, transfer);
    });
    return { call, warnings, manifest, close: () => worker.terminate() };
}

async function main() {
    if (!pins.engine.variants.includes(args.variant)) {
        throw new Error(`--variant must be one of ${pins.engine.variants.join(", ")}; only these are bundled in engine/vendor`);
    }
    // The bundled engine is the default; a different --engine or --profiles directory is the caller's to vouch for.
    if (args.engine === engineDir || args.profiles === profilesDir) verifyVendor();
    const ref = readReference(args.reference, args.plate);
    const set = loadProfileSet(args.profiles);
    const filamentIndex = args["filament-index"] !== undefined
        ? Number(args["filament-index"])
        : ref?.settings ? usedFilamentIndex(ref) : 0;
    const extruder = args.extruder ?? usedExtruder(ref) ?? pins.target.extruder;
    const { configs, report: configReport } = buildConfigs(set, {
        presets: { machine: args.machine, process: args.process, filament: args.filament },
        reference: ref?.settings ?? null,
        filamentIndex,
        mode: args.config,
        usedExtruder: extruder,
    });
    // Plate-level settings Orca keeps in the project, not in a preset. The engine merges every config it is given,
    // so they travel with the process. Single nozzle: the one filament prints on the extruder the reference used.
    const project = {
        curr_bed_type: ref?.settings?.curr_bed_type ?? pins.target.bedType,
        nozzle_volume_type: ref?.settings?.nozzle_volume_type ?? configs.machine.printer_extruder_id?.filter((v, i, a) => a.indexOf(v) === i).map(() => "Standard"),
        filament_map: [extruder],
        filament_map_mode: "Manual",
    };
    Object.assign(configs.process, project);

    const host = startHost(args.engine);
    const t0 = performance.now();
    try {
        const hello = await host.call("hello", { protocol: { major: 2 }, client: { name: "print-review-engine-spike", version: "0.1.0" } });
        if (args.definitions) {
            const defs = await host.call("config.definitions", {});
            process.stdout.write(`${JSON.stringify(summarizeDefinitions(defs), null, 2)}\n`);
            return;
        }
        const loaded = await host.call("load", { variant: args.variant, ...(args.threads ? { threads: Number(args.threads) } : {}) });
        const { objects, placement } = plateObjects(ref);
        const rssBeforeSlice = process.memoryUsage.rss();
        const triangles = objects.map((o) => ({ name: o.name, triangles: o.mesh.length / 9 }));
        const transfer = objects.map((o) => o.mesh.buffer);
        const result = await host.call("slice", {
            configs,
            objects: objects.map((o) => ({ name: o.name, mesh: { positions: o.mesh } })),
            output: { toolpaths: false, toolpathExtras: false },
        }, transfer);
        const wallMs = performance.now() - t0;
        peakRss = Math.max(peakRss, process.memoryUsage.rss());
        // High-water marks at the end of the slice, before this process parses any G-code.
        const maxRssAtSlice = process.resourceUsage().maxRSS * 1024;
        const gcodeText = Buffer.from(result.gcode).toString("utf8");
        if (args.emit === "gcode") {
            process.stdout.write(gcodeText);
            log(JSON.stringify({ stats: result.stats, heapBytes: result.heapBytes }));
            return;
        }
        const engine = analyzeGcode(gcodeText);
        const report = {
            engine: {
                version: hello.engine?.version, orca: hello.engine?.orca, variant: loaded.variant, initMs: Math.round(loaded.initMs),
                capabilities: hello.capabilities, variants: hello.variants, limits: hello.limits,
            },
            node: process.version,
            permissionModel: typeof process.permission?.has === "function",
            input: {
                model: args.cube ? "synthetic cube" : path.basename(args.model),
                plate: Number(args.plate), objects: triangles,
                placement,
                presets: { machine: args.machine, process: args.process, filament: args.filament },
                extruder, filamentIndex, project,
                config: summarizeConfigReport(configReport),
            },
            reference: null,
            stats: result.stats,
            timings: result.timings,
            wallMs: Math.round(wallMs),
            memory: {
                heapBytes: result.heapBytes ?? null,   // the wasm memory; reported where the build exposes it (mt)
                rssBeforeSliceBytes: rssBeforeSlice,
                sampledPeakRssBytes: peakRss,
                maxRssAtSliceEndBytes: maxRssAtSlice,
                maxRssAtExitBytes: process.resourceUsage().maxRSS * 1024,
            },
            gcodeBytes: result.gcode.byteLength,
            warnings: result.warnings,
            engineGcode: { ...engine, features: engine.features },
            toolpathRoles: result.toolpaths?.roles ?? null,
            ...(args["trace-memory"] ? { memoryTraceMiB: memoryTrace } : {}),
        };
        if (ref) {
            const refAnalysis = analyzeGcode(ref.gcode());
            report.reference = { generator: refAnalysis.header.generator };
            report.comparison = compareAnalyses(engine, refAnalysis);
            report.comparison.gates.completes = { pass: true };
            report.comparison.gates.memory = { pass: maxRssAtSlice < 2 * 1024 ** 3, maxRssAtSliceEndBytes: maxRssAtSlice };
            report.pass = Object.values(report.comparison.gates).every((g) => g.pass);
        }
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } finally {
        clearInterval(sampler);
        await host.close();
    }
}

function usedFilamentIndex(ref) {
    const m = ref.sliceInfo?.match(/<filament id="(\d+)"/);
    return m ? Number(m[1]) - 1 : 0;
}

function usedExtruder(ref) {
    return ref?.sliceInfo?.match(/<nozzle id="\d+" extruder_id="(\d+)"/)?.[1] ?? null;
}

function summarizeConfigReport(r) {
    const out = { mode: r.mode };
    for (const k of ["taken", "remapped", "filled", "collapsed", "unmapped", "ignored"]) out[k] = r[k].length;
    out.unmappedKeys = r.unmapped;
    return out;
}

function summarizeDefinitions(defs) {
    const out = { format: defs.format, keys: Object.keys(defs) };
    for (const [k, v] of Object.entries(defs)) {
        if (k === "options") out.optionCount = Object.keys(v).length;
        else if (Array.isArray(v)) out[k] = v.length > 50 ? { count: v.length, sample: v.slice(0, 20) } : v;
        else if (v && typeof v === "object") out[k] = Object.fromEntries(Object.entries(v).map(([a, b]) => [a, Array.isArray(b) ? { count: b.length, sample: b.slice(0, 10) } : b]));
        else out[k] = v;
    }
    const lookup = (key) => Object.entries(defs.presetKeys ?? {}).filter(([, ks]) => Array.isArray(ks) && ks.includes(key)).map(([t]) => t);
    out.whereIs = Object.fromEntries(["filament_map", "filament_map_mode", "curr_bed_type", "nozzle_volume_type", "filament_nozzle_map"]
        .map((k) => [k, { preset: lookup(k), option: defs.options?.[k] ? { type: defs.options[k].type, default: defs.options[k].default } : null }]));
    return out;
}

main().catch((err) => {
    log(err.stack ?? String(err));
    if (err.engineError) log(JSON.stringify({ ...err.engineError, log: undefined }));
    process.exitCode = 1;
});
