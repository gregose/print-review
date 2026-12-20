// SPDX-License-Identifier: MIT
// Reader for OrcaSlicer's per-vendor preset caches (Contents/Resources/profiles/<Vendor>.opc), format version 2.
// Discovery (app.mjs) checks the format version in each file's header before the catalog reads it.
// The layout follows src/libslic3r/PresetCacheFormat.{hpp,cpp}, Preset.hpp (VendorProfile) and Config.hpp
// (option serialization) at the v2.5.3 tag: a 20-byte header (magic "ZCRO", format version 2, body size,
// CRC-32) and one cereal binary body: format version, vendor name and version, an option dictionary, the
// vendor map, then the process, filament and machine entries in source form (each preset's own diff,
// with its inherits and includes). Values are returned as the text a JSON profile would carry.

import { crc32 } from "node:zlib";

export const OPC_MAGIC = 0x4f52435a;
export const OPC_VERSION = 2;

// ConfigOptionType (Config.hpp).
const VECTOR = 0x4000;
export const T = {
    float: 1, floats: 1 + VECTOR, int: 2, ints: 2 + VECTOR, string: 3, strings: 3 + VECTOR,
    percent: 4, percents: 4 + VECTOR, floatOrPercent: 5, floatsOrPercents: 5 + VECTOR,
    point: 6, points: 6 + VECTOR, point3: 7, bool: 8, bools: 8 + VECTOR, enum: 9, enums: 9 + VECTOR,
    pointsGroups: 10 + VECTOR, intsGroups: 11 + VECTOR,
};

class Reader {
    constructor(buf) {
        this.buf = buf;
        this.pos = 0;
    }
    need(n) {
        if (this.pos + n > this.buf.length) throw new Error(`opc: truncated at byte ${this.pos}`);
    }
    u8() { this.need(1); return this.buf[this.pos++]; }
    u16() { this.need(2); const v = this.buf.readUInt16LE(this.pos); this.pos += 2; return v; }
    i32() { this.need(4); const v = this.buf.readInt32LE(this.pos); this.pos += 4; return v; }
    u32() { this.need(4); const v = this.buf.readUInt32LE(this.pos); this.pos += 4; return v; }
    f64() { this.need(8); const v = this.buf.readDoubleLE(this.pos); this.pos += 8; return v; }
    size() {
        this.need(8);
        const v = this.buf.readBigUInt64LE(this.pos);
        this.pos += 8;
        if (v > BigInt(this.buf.length)) throw new Error(`opc: implausible length at byte ${this.pos - 8}`);
        return Number(v);
    }
    str() {
        const n = this.size();
        this.need(n);
        const s = this.buf.toString("utf8", this.pos, this.pos + n);
        this.pos += n;
        return s;
    }
    list(item) {
        const n = this.size();
        const out = [];
        for (let i = 0; i < n; i++) out.push(item());
        return out;
    }
}

const num = (v) => (Number.isFinite(v) ? String(Number(v.toPrecision(15))) : String(v));
const pct = (v) => `${num(v)}%`;
const NIL_INT = -2147483648;
const point = (r) => `${num(r.f64())}x${num(r.f64())}`;

function readValue(r, type) {
    switch (type) {
        case T.float: return num(r.f64());
        case T.floats: return r.list(() => num(r.f64())).join(",");
        case T.int: return String(r.i32());
        case T.ints: return r.list(() => { const v = r.i32(); return v === NIL_INT ? "nil" : String(v); }).join(",");
        case T.string: return r.str();
        case T.strings: return r.list(() => r.str());
        case T.percent: return pct(r.f64());
        case T.percents: return r.list(() => pct(r.f64())).join(",");
        case T.floatOrPercent: { const v = r.f64(); return r.u8() ? pct(v) : num(v); }
        case T.floatsOrPercents: return r.list(() => { const v = r.f64(); return r.u8() ? pct(v) : num(v); }).join(",");
        case T.point: return point(r);
        case T.points: return r.list(() => point(r)).join(",");
        case T.point3: return `${num(r.f64())},${num(r.f64())},${num(r.f64())}`;
        case T.bool: return r.u8() ? "1" : "0";
        case T.bools: return r.list(() => String(r.u8())).join(",");
        case T.pointsGroups: return r.list(() => r.list(() => point(r)).join(",")).join("#");
        case T.intsGroups: return r.list(() => r.list(() => String(r.i32())).join(",")).join("#");
        default: throw new Error(`opc: unknown option type ${type}`);
    }
}

function readEnum(r, dict, type) {
    const n = r.u32();
    if (type === T.enum && n !== 1) throw new Error("opc: scalar enum with more than one value");
    const out = [];
    for (let i = 0; i < n; i++) {
        const idx = r.u16();
        if (idx >= dict.enums.length) throw new Error("opc: enum index past the dictionary");
        if (idx === 0) {
            const raw = r.i32();
            out.push(raw === NIL_INT ? "nil" : String(raw));
        } else out.push(dict.enums[idx]);
    }
    return out.join(",");
}

function readConfig(r, dict) {
    const n = r.u32();
    const config = {};
    for (let i = 0; i < n; i++) {
        const idx = r.u16();
        if (idx >= dict.keys.length) throw new Error("opc: option index past the dictionary");
        const type = dict.types[idx];
        config[dict.keys[idx]] = type === T.enum || type === T.enums ? readEnum(r, dict, type) : readValue(r, type);
    }
    return config;
}

function readVendorProfile(r) {
    const name = r.str();
    const id = r.str();
    const configVersion = r.str();
    r.str(); // config_update_url
    r.str(); // changelog_url
    const models = r.list(() => {
        const model = { id: r.str(), name: r.str(), modelId: r.str(), technology: r.u8(), family: r.str() };
        model.variants = r.list(() => r.str());
        model.defaultMaterials = r.list(() => r.str());
        model.notSupportBedTypes = r.list(() => r.str());
        for (let k = 0; k < 9; k++) r.str(); // bed model and texture fields, hotend_model
        return model;
    });
    const defaultFilaments = r.list(() => r.str());
    r.list(() => r.str()); // default_sla_materials
    return { name, id, configVersion, models, defaultFilaments };
}

function readEntries(r, dict) {
    const n = r.u32();
    const out = [];
    for (let i = 0; i < n; i++) {
        const e = { name: r.str(), subPath: r.str() };
        e.config = readConfig(r, dict);
        e.inherits = r.str();
        e.includes = r.list(() => r.str());
        e.description = r.str();
        e.instantiation = r.str();
        e.settingId = r.str();
        e.filamentId = r.str();
        e.renamedFrom = r.list(() => r.str());
        out.push(e);
    }
    return out;
}

/** Parses a whole .opc file. Throws on a file this reader does not understand. */
export function readOpc(buf) {
    if (buf.length < 20) throw new Error("opc: file too short");
    if (buf.readUInt32LE(0) !== OPC_MAGIC) throw new Error("opc: not a preset cache (bad magic)");
    const version = buf.readUInt32LE(4);
    if (version !== OPC_VERSION) throw new Error(`opc: format version ${version}, expected ${OPC_VERSION}`);
    if (Number(buf.readBigUInt64LE(8)) !== buf.length - 20) throw new Error("opc: body size does not match the file");
    const body = buf.subarray(20);
    if ((crc32(body) >>> 0) !== buf.readUInt32LE(16)) throw new Error("opc: CRC mismatch");
    const r = new Reader(body);
    if (r.u32() !== OPC_VERSION) throw new Error("opc: body version mismatch");
    const vendor = r.str();
    const vendorVersion = r.str();
    const dict = { keys: r.list(() => r.str()), types: r.list(() => r.u16()), enums: r.list(() => r.str()) };
    if (dict.keys.length !== dict.types.length) throw new Error("opc: dictionary key and type tables differ");
    const vendors = {};
    for (let i = 0, n = r.size(); i < n; i++) {
        const key = r.str();
        vendors[key] = readVendorProfile(r);
    }
    const process = readEntries(r, dict);
    const filament = readEntries(r, dict);
    const machine = readEntries(r, dict);
    r.need(8); // parse_errors
    if (r.pos + 8 !== body.length) throw new Error("opc: trailing bytes after the entries");
    return { vendor, vendorVersion, keys: dict.keys, types: dict.types, profile: vendors[vendor] ?? null, process, filament, machine };
}
