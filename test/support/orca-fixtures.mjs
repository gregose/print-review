// SPDX-License-Identifier: MIT
// Writes small synthetic OrcaSlicer preset caches (.opc, format 2) and a fake app bundle, so the profile
// catalog, runner and actions can be tested without OrcaSlicer.

import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { crc32 } from "node:zlib";

const STRING = 3;
const STRINGS = 3 + 0x4000;
const FLOATS = 1 + 0x4000;
const INTS = 2 + 0x4000;
const BOOLS = 8 + 0x4000;
const ENUMS = 9 + 0x4000;
const vectors = new Map([
    ["nozzle_diameter", FLOATS], ["filament_flow_ratio", FLOATS], ["pressure_advance", FLOATS],
    ["filament_cost", FLOATS], ["fan_min_speed", FLOATS], ["nozzle_temperature", INTS],
    ["filament_flush_temp_fast", INTS], ["enable_pressure_advance", BOOLS], ["overhang_fan_threshold", ENUMS],
]);
const typeOf = (key, value) => vectors.get(key) ?? (Array.isArray(value) ? STRINGS : STRING);

class Writer {
    constructor() {
        this.parts = [];
    }
    u8(v) { this.parts.push(Buffer.from([v])); }
    u16(v) { const b = Buffer.alloc(2); b.writeUInt16LE(v); this.parts.push(b); }
    u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v); this.parts.push(b); }
    f64(v) { const b = Buffer.alloc(8); b.writeDoubleLE(v); this.parts.push(b); }
    size(v) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); this.parts.push(b); }
    str(s) { const b = Buffer.from(s, "utf8"); this.size(b.length); this.parts.push(b); }
    list(items, fn) { this.size(items.length); items.forEach(fn); }
    buffer() { return Buffer.concat(this.parts); }
}

/**
 * vendor: name; entries: { process: [...], filament: [...], machine: [...] } where each entry is
 * { name, inherits?, includes?, instantiation?, config }; models: [{ id, name, variants }].
 */
export function writeOpc({ vendor, version = "1.0.0", entries, models = [] }) {
    const keys = [];
    const types = [];
    const index = new Map();
    for (const type of ["process", "filament", "machine"]) {
        for (const e of entries[type] ?? []) {
            for (const [k, v] of Object.entries(e.config ?? {})) {
                if (!index.has(k)) {
                    index.set(k, keys.length);
                    keys.push(k);
                    types.push(typeOf(k, v));
                }
            }
        }
    }
    const w = new Writer();
    w.u32(2);
    w.str(vendor);
    w.str(version);
    w.list(keys, (k) => w.str(k));
    w.list(types, (t) => w.u16(t));
    const enums = ["", "25%", "50%"];
    w.list(enums, (s) => w.str(s));
    w.size(1);
    w.str(vendor);
    w.str(vendor);
    w.str(vendor);
    w.str(version);
    w.str("");
    w.str("");
    w.list(models, (m) => {
        w.str(m.id);
        w.str(m.name);
        w.str("");
        w.u8(0);
        w.str("");
        w.list(m.variants ?? [], (v) => w.str(v));
        w.list([], () => {});
        w.list([], () => {});
        for (let k = 0; k < 9; k++) w.str("");
    });
    w.list([], () => {});
    w.list([], () => {});
    for (const type of ["process", "filament", "machine"]) {
        const list = entries[type] ?? [];
        w.u32(list.length);
        for (const e of list) {
            w.str(e.name);
            w.str(`${type}/${e.name}.json`);
            const config = Object.entries(e.config ?? {});
            w.u32(config.length);
            for (const [k, v] of config) {
                w.u16(index.get(k));
                const kind = types[index.get(k)];
                const values = String(v).split(",");
                if (kind === FLOATS) w.list(values, (x) => w.f64(Number(x)));
                else if (kind === INTS) w.list(values, (x) => w.u32(Number(x)));
                else if (kind === BOOLS) w.list(values, (x) => w.u8(Number(x)));
                else if (kind === ENUMS) {
                    w.u32(values.length);
                    for (const value of values) w.u16(enums.indexOf(value));
                }
                else if (Array.isArray(v)) w.list(v, (x) => w.str(x));
                else w.str(String(v));
            }
            w.str(e.inherits ?? "");
            w.list(e.includes ?? [], (x) => w.str(x));
            w.str("");
            w.str(e.instantiation ?? "true");
            w.str(e.settingId ?? "");
            w.str("");
            w.list([], () => {});
        }
    }
    w.size(0);
    const body = w.buffer();
    const header = Buffer.alloc(20);
    header.writeUInt32LE(0x4f52435a, 0);
    header.writeUInt32LE(2, 4);
    header.writeBigUInt64LE(BigInt(body.length), 8);
    header.writeUInt32LE(crc32(body) >>> 0, 16);
    return Buffer.concat([header, body]);
}

/** A small two-vendor profile set: "Acme" printers and the filament library. */
export const FIXTURE_PROFILES = {
    Acme: {
        machine: [
            { name: "fdm_machine_common", instantiation: "false", config: { printable_area: "0x0,200x0,200x180,0x180", printable_height: "250", gcode_flavor: "marlin2" } },
            { name: "Acme One 0.4 nozzle", inherits: "fdm_machine_common", config: { printer_model: "Acme One", printer_variant: "0.4", nozzle_diameter: "0.4", default_print_profile: "0.20mm Acme", default_filament_profile: ["Acme PLA"] } },
            { name: "Acme Two 0.6 nozzle", inherits: "fdm_machine_common", config: { printer_model: "Acme Two", printer_variant: "0.6", nozzle_diameter: "0.6,0.6", default_print_profile: "0.30mm Acme Two" } },
        ],
        process: [
            { name: "fdm_process_common", instantiation: "false", config: { layer_height: "0.2", wall_loops: "2" } },
            { name: "0.20mm Acme", inherits: "fdm_process_common", config: { compatible_printers: ["Acme One 0.4 nozzle"] } },
            { name: "0.30mm Acme Two", inherits: "fdm_process_common", config: { layer_height: "0.3", compatible_printers_condition: "printer_model == \"Acme Two\" and nozzle_diameter[0] == 0.6" } },
        ],
        filament: [
            { name: "Acme PLA", inherits: "Generic PLA @System", config: { compatible_printers: ["Acme One 0.4 nozzle"] } },
            { name: "Acme PETG", inherits: "fdm_filament_petg", config: { filament_type: ["PETG"], compatible_prints: ["0.20mm Acme"] } },
        ],
    },
    OrcaFilamentLibrary: {
        filament: [
            { name: "fdm_filament_common", instantiation: "false", config: { filament_vendor: ["Generic"] } },
            { name: "fdm_filament_pla", inherits: "fdm_filament_common", instantiation: "false", config: { filament_type: ["PLA"] } },
            { name: "fdm_filament_petg", inherits: "fdm_filament_common", instantiation: "false", config: { filament_type: ["PETG"] } },
            { name: "Generic PLA @System", inherits: "fdm_filament_pla", config: {} },
            { name: "Generic PETG @System", inherits: "fdm_filament_petg", config: {} },
        ],
    },
};

/** Writes the fixture profiles as .opc files into `dir`. */
export function writeProfiles(dir, profiles = FIXTURE_PROFILES) {
    mkdirSync(dir, { recursive: true });
    for (const [vendor, entries] of Object.entries(profiles)) writeFileSync(path.join(dir, `${vendor}.opc`), writeOpc({ vendor, entries }));
}

/** A fake OrcaSlicer.app (Info.plist, binary placeholder, profiles) for detection and the runner. */
export function fakeApp(root) {
    const app = path.join(realpathSync(root), "OrcaSlicer.app");
    mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
    writeFileSync(path.join(app, "Contents", "Info.plist"), "<plist/>");
    writeFileSync(path.join(app, "Contents", "MacOS", "OrcaSlicer"), "");
    const profilesDir = path.join(app, "Contents", "Resources", "profiles");
    writeProfiles(profilesDir);
    return {
        app,
        engine: {
            name: "OrcaSlicer", version: "2.5.3", presetVersion: "2.5.3.0", path: app, binary: path.join(app, "Contents", "MacOS", "OrcaSlicer"), profilesDir, home: root,
            teamId: "XQK7C38HH5", source: "standard", profiles: { format: "opc", version: 2, vendors: Object.keys(FIXTURE_PROFILES).length },
            candidates: [{ path: app, status: "selected" }],
        },
    };
}
