// SPDX-License-Identifier: MIT
// A fake Bambu Studio app for tests: the bundle layout discovery reads and a small JSON profile set shaped like
// the real one (vendor index, inherits chains, include templates, per-variant arrays, a blacklist), plus a fake
// engine process that stands in for a sandboxed slice.

import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

const common = { from: "system", instantiation: "false" };

export const BAMBU_PROFILES = {
    machine: [
        { ...common, type: "machine", name: "fdm_machine_common", printable_area: ["0x0", "200x0", "200x180", "0x180"], printable_height: "150",
            nozzle_diameter: ["0.4"], machine_start_gcode: "G28 ; common", gcode_flavor: "marlin" },
        { ...common, type: "machine", name: "Acme A1 0.4 nozzle template machine_start_gcode", machine_start_gcode: "G28 ; A1 template" },
        { type: "machine", from: "system", instantiation: "true", name: "Acme A1 0.4 nozzle", inherits: "fdm_machine_common",
            include: ["Acme A1 0.4 nozzle template machine_start_gcode"], setting_id: "GM900", printer_model: "Acme A1", printer_variant: "0.4",
            default_print_profile: "0.20mm Acme @BBL A1", default_filament_profile: ["Acme PETG @BBL A1 0.4 nozzle"],
            printer_extruder_variant: ["Direct Drive Standard", "Direct Drive High Flow"] },
        { type: "machine", from: "system", instantiation: "true", name: "Acme B2 0.6 nozzle", inherits: "fdm_machine_common", setting_id: "GM901",
            nozzle_diameter: ["0.6"], printer_model: "Acme B2", default_print_profile: "0.30mm Acme @BBL B2", default_filament_profile: ["Acme PLA @BBL B2"] },
    ],
    process: [
        { ...common, type: "process", name: "fdm_process_common", layer_height: "0.2", wall_loops: "2", sparse_infill_density: "15%",
            print_extruder_variant: ["Direct Drive Standard", "Direct Drive High Flow"], outer_wall_speed: ["200", "200"] },
        { type: "process", from: "system", instantiation: "true", name: "0.20mm Acme @BBL A1", inherits: "fdm_process_common", setting_id: "GP900",
            compatible_printers: ["Acme A1 0.4 nozzle"], outer_wall_speed: ["200", "250"] },
        { type: "process", from: "system", instantiation: "true", name: "0.30mm Acme @BBL B2", inherits: "fdm_process_common", setting_id: "GP901",
            compatible_printers: ["Acme B2 0.6 nozzle"], layer_height: "0.3" },
        { type: "process", from: "system", instantiation: "true", name: "0.20mm Hidden @BBL A1", inherits: "fdm_process_common", setting_id: "GP999",
            compatible_printers: ["Acme A1 0.4 nozzle"] },
    ],
    filament: [
        { ...common, type: "filament", name: "fdm_filament_common", nozzle_temperature: ["220"], filament_type: ["PLA"], filament_flow_ratio: ["0.98"] },
        { ...common, type: "filament", name: "fdm_filament_template_direct_dual", filament_extruder_variant: ["Direct Drive Standard", "Direct Drive High Flow"],
            nozzle_temperature: ["240", "245"] },
        { ...common, type: "filament", name: "Acme PETG @base", inherits: "fdm_filament_common", filament_type: ["PETG"], filament_id: "GFG90",
            cool_plate_temp: ["0"], textured_plate_temp: ["70"], fan_max_speed: ["80"] },
        { type: "filament", from: "system", instantiation: "true", name: "Acme PETG @BBL A1 0.4 nozzle", inherits: "Acme PETG @base",
            include: ["fdm_filament_template_direct_dual"], setting_id: "GFSG90_01", compatible_printers: ["Acme A1 0.4 nozzle"], filament_flow_ratio: ["0.95"] },
        { type: "filament", from: "system", instantiation: "true", name: "Acme PLA @BBL B2", inherits: "fdm_filament_common", setting_id: "GFSA90",
            compatible_printers: ["Acme B2 0.6 nozzle"] },
        { type: "filament", from: "system", instantiation: "true", name: "Orphan @BBL A1", inherits: "Missing parent", setting_id: "GFSX",
            compatible_printers: ["Acme A1 0.4 nozzle"] },
    ],
};

/** Writes a JSON profile set (<vendor>.json index plus <vendor>/<type>/<name>.json) into `dir`. */
export function writeBambuProfiles(dir, profiles = BAMBU_PROFILES, { vendor = "BBL", version = "02.09.00.89", blacklist = { process: ["GP999"] } } = {}) {
    const index = { name: vendor, version, machine_model_list: [], machine_list: [], process_list: [], filament_list: [] };
    for (const type of ["machine", "process", "filament"]) {
        mkdirSync(path.join(dir, vendor, type), { recursive: true });
        for (const p of profiles[type]) {
            const sub = `${type}/${p.name}.json`;
            writeFileSync(path.join(dir, vendor, sub), JSON.stringify(p, null, 4));
            index[`${type}_list`].push({ name: p.name, sub_path: sub });
        }
    }
    writeFileSync(path.join(dir, `${vendor}.json`), JSON.stringify(index, null, 4));
    if (blacklist) writeFileSync(path.join(dir, "blacklist.json"), JSON.stringify(blacklist));
}

/** A fake BambuStudio.app under `root`, plus the engine object discovery would return for it. */
export function fakeBambuApp(root, name = "BambuStudio.app") {
    const app = path.join(realpathSync(root), name);
    const profilesDir = path.join(app, "Contents", "Resources", "profiles");
    mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
    mkdirSync(profilesDir, { recursive: true });
    writeFileSync(path.join(app, "Contents", "Info.plist"), "<plist/>");
    writeFileSync(path.join(app, "Contents", "MacOS", "BambuStudio"), "");
    writeBambuProfiles(profilesDir);
    const engine = {
        id: "bambu", name: "Bambu Studio", version: "02.09.02.62", presetVersion: "02.09.02.62", path: app,
        binary: path.join(app, "Contents", "MacOS", "BambuStudio"), profilesDir,
        profiles: { format: "json", vendors: 1, versions: { BBL: "02.09.00.89" } }, bundleId: "com.bambulab.bambu-studio", teamId: "T3UBR9Y3B2",
        stamp: `${app}|${Math.random()}`, source: "standard", candidates: [{ path: app, status: "selected" }],
    };
    return { app, profilesDir, engine };
}

export const BAMBU_RESULT = {
    error_string: "Success.", return_code: 0, plate_index: 1, layer_height: 0.2, peak_rss_mb: 92.2,
    sliced_plates: [{ id: 1, total_predication: 1468.0543, main_predication: 1124.35, warning_message: "",
        feature_type_times: { "Outer wall": 190.5297, "Sparse infill": 450.413, Flush: 26 },
        filaments: [{ id: 1, filament_id: "GFG90", main_used_g: 4.5796, total_used_g: 4.6211 }] }],
};

/**
 * A fake Bambu Studio process. `mode`: "ok" writes plate_1.gcode and result.json; "fail" writes a failing
 * result.json and exits 239; "noresult" writes only the G-code; "hang" never exits (for timeouts).
 */
export function fakeBambuEngine(mode = "ok") {
    const calls = [];
    const spawn = (file, args, options) => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => setImmediate(() => child.emit("close", null, "SIGKILL"));
        const argv = args.slice(args.findIndex((a) => a.endsWith("/BambuStudio")) + 1);
        const out = argv[argv.indexOf("--outputdir") + 1];
        const presetFiles = [...argv[argv.indexOf("--load-settings") + 1].split(";"), ...argv[argv.indexOf("--load-filaments") + 1].split(";")];
        const input = argv.at(-1);
        calls.push({ file, args, argv, options, presets: presetFiles.map((f) => JSON.parse(readFileSync(f, "utf8"))),
            presetBytes: presetFiles.map((f) => readFileSync(f)), datadir: readdirSync(argv[argv.indexOf("--datadir") + 1]), input: readFileSync(input) });
        if (mode === "hang") return child;
        setImmediate(() => {
            if (mode === "fail") {
                child.stdout.end("[2026-01-01 00:00:00] [error] [BambuStudio.cpp:3451 run] process not compatible with printer.\n");
                writeFileSync(path.join(out, "result.json"), JSON.stringify({ error_string: "The selected printer is not compatible with the process preset in the 3mf.", return_code: -17 }));
                child.emit("close", 239, null);
                return;
            }
            const config = mode === "settings" ? `; CONFIG_BLOCK_START
; support_angle = ${argv.find((a) => a.startsWith("--support-angle="))?.split("=")[1] ?? 0}
; enforce_support_layers = 0
; machine_start_gcode = example
; post_process = example
; unverified_option = 1
; CONFIG_BLOCK_END
` : "";
            writeFileSync(path.join(out, "plate_1.gcode"), `; HEADER_BLOCK_START\n; total layer number: 100\n; max_z_height: 20.00\n; HEADER_BLOCK_END\n${config}; FEATURE: Outer wall\nG1 X1 Y1 E1\n`);
            if (mode !== "noresult") writeFileSync(path.join(out, "result.json"), JSON.stringify(BAMBU_RESULT));
            child.emit("close", 0, null);
        });
        return child;
    };
    return { spawn, calls };
}
