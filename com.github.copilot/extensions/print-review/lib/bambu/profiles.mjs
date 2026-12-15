// SPDX-License-Identifier: MIT
// Bambu Studio's bundled printer profiles: Contents/Resources/profiles/<Vendor>.json indexes (machine_list,
// process_list, filament_list of { name, sub_path }) and the JSON presets under <Vendor>/. Each preset is
// expanded the way Bambu Studio resolves system presets: its `inherits` parent first, then every `include`
// template, then its own keys. The command line does not resolve `inherits` in presets it is given (observed
// with 02.09.02.62: "can not load parent filament … fill nil values with defaults"), so the runner passes these
// expanded presets, keeping each system preset's own name.
// Nozzle variants: Bambu keeps one filament and process preset per printer/nozzle (by name and
// compatible_printers), and values that differ per extruder variant as arrays alongside
// print/filament_extruder_variant. Those arrays are passed unchanged; the slicer picks the entry for the
// printer's extruder variant.
// Presets whose setting_id is in blacklist.json are hidden, as in Bambu Studio. The catalog has the shape of the
// OrcaSlicer catalog, so the same queries and compatibility checks apply.

import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { flattenVendor } from "../orca/catalog.mjs";
import { fileStamp } from "../slicer/discovery.mjs";

const TYPES = ["machine", "process", "filament"];
const LISTS = { machine: "machine_list", process: "process_list", filament: "filament_list" };
// Structural keys: resolved here, never passed on as settings.
const STRUCTURAL = new Set(["inherits", "include"]);
// Identity and bookkeeping keys of a preset file, not settings an override may change.
export const PRESET_META_KEYS = new Set(["name", "from", "type", "instantiation", "setting_id", "filament_id", "version", "description",
    "renamed_from", "is_custom_defined"]);

async function vendorIndexes(dir) {
    let names;
    try {
        names = (await readdir(dir)).sort();
    } catch {
        return { problem: `has no profiles folder at ${dir}` };
    }
    const vendors = [];
    for (const n of names) {
        if (!n.endsWith(".json") || n === "blacklist.json") continue;
        const vendor = n.slice(0, -5);
        if (!names.includes(vendor)) continue;
        let index;
        try {
            index = JSON.parse(await readFile(path.join(dir, n), "utf8"));
        } catch (error) {
            return { problem: `has a profile index ${n} that is not valid JSON (${error.message})` };
        }
        if (!TYPES.some((t) => Array.isArray(index?.[LISTS[t]]))) continue;
        vendors.push({ vendor, index });
    }
    if (!vendors.length) {
        return names.some((n) => n.endsWith(".opc"))
            ? { problem: "bundles its printer profiles as preset caches (.opc), not the JSON profiles print-review reads for Bambu Studio" }
            : { problem: `has no JSON printer profiles (<Vendor>.json with machine_list) in ${dir}` };
    }
    return { names, vendors };
}

/**
 * Inspects the bundled profiles. Returns { format: "json", vendors, versions: { vendor: version }, stamp } when
 * they are Bambu Studio JSON profiles; otherwise { problem }. The stamp covers every index file and every preset
 * folder and indexed preset, including files edited in place (which leave the folder stamp unchanged).
 */
export async function profileLayout(dir) {
    const found = await vendorIndexes(dir);
    if (found.problem) return found;
    const stamp = [];
    const versions = {};
    for (const { vendor, index } of found.vendors) {
        versions[vendor] = typeof index.version === "string" ? index.version : null;
        stamp.push(`${vendor}.json:${fileStamp(await stat(path.join(dir, `${vendor}.json`)))}`);
        for (const t of TYPES) {
            const s = await stat(path.join(dir, vendor, t)).catch(() => null);
            stamp.push(`${vendor}/${t}:${s ? fileStamp(s) : "-"}`);
            const files = await Promise.all((index[LISTS[t]] ?? []).map(async (item) => {
                const file = presetPath(dir, vendor, item);
                try {
                    return fileStamp(await stat(file));
                } catch (error) {
                    if (error.code === "ENOENT") return "-";
                    throw error;
                }
            }));
            stamp.push(createHash("sha256").update(files.join("|")).digest("hex"));
        }
    }

    if (found.names.includes("blacklist.json")) stamp.push(`blacklist:${fileStamp(await stat(path.join(dir, "blacklist.json")))}`);
    return { format: "json", vendors: found.vendors.length, versions, stamp: stamp.join("|") };
}

function presetPath(dir, vendor, item) {
    const file = path.resolve(dir, vendor, String(item.sub_path ?? ""));
    if (!file.startsWith(path.resolve(dir, vendor) + path.sep)) throw new Error(`profiles: ${vendor}.json lists ${item.sub_path} outside its folder`);
    return file;
}

const list = (v) => (Array.isArray(v) ? v : v ? String(v).split(";").filter(Boolean) : []);
const floats = (v) => (v === undefined || v === "" ? [] : (Array.isArray(v) ? v : String(v).split(",")).map(Number));
const first = (v) => (Array.isArray(v) ? v[0] : v === undefined ? undefined : String(v).split(",")[0]);

/** The names a preset resolves through: its inherits chain (preset first) and the templates it includes. */
function provenance(own, name) {
    const chain = [];
    const include = [];
    let at = own.get(name);
    while (at && !chain.includes(at.name)) {
        chain.push(at.name);
        for (const i of at.includes) if (!include.includes(i)) include.push(i);
        at = at.inherits ? own.get(at.inherits) : null;
    }
    return { chain, include };
}

/** The expanded preset written for the CLI: every resolved setting, the system name, no inherits/include. */
export function expandedPreset(config) {
    return Object.fromEntries(Object.entries(config).filter(([k]) => !STRUCTURAL.has(k)));
}

export const presetJson = (config) => JSON.stringify(expandedPreset(config), null, 1) + "\n";

/**
 * Builds the catalog: every instantiable, non-blacklisted machine, process and filament preset of every vendor,
 * expanded through inherits and include. Each record has the OrcaSlicer catalog fields plus settingId, chain,
 * include, sha256 (of the expanded preset JSON) and _config (the expanded settings).
 */
export async function buildBambuCatalog(profilesDir) {
    const found = await vendorIndexes(profilesDir);
    if (found.problem) throw new Error(`profiles: ${found.problem}`);
    let blacklist = { filament: [], process: [], machine: [] };
    if (found.names.includes("blacklist.json")) blacklist = { ...blacklist, ...JSON.parse(await readFile(path.join(profilesDir, "blacklist.json"), "utf8")) };
    const catalog = { format: "bambu-json", vendors: {}, keys: new Set(), machine: [], process: [], filament: [] };
    for (const { vendor, index } of found.vendors) {
        const entries = { machine: [], process: [], filament: [] };
        const missing = [];
        for (const type of TYPES) {
            for (const item of index[LISTS[type]] ?? []) {
                const file = presetPath(profilesDir, vendor, item);
                let raw;
                try {
                    raw = JSON.parse(await readFile(file, "utf8"));
                } catch {
                    missing.push(item.sub_path);
                    continue;
                }
                const name = typeof raw.name === "string" ? raw.name : item.name;
                const config = Object.fromEntries(Object.entries(raw).filter(([k]) => !STRUCTURAL.has(k)));
                for (const k of Object.keys(config)) if (!PRESET_META_KEYS.has(k)) catalog.keys.add(k);
                entries[type].push({ name, inherits: raw.inherits || "", includes: list(raw.include), instantiation: String(raw.instantiation ?? ""), config });
            }
        }
        const flat = flattenVendor(entries);
        const own = Object.fromEntries(TYPES.map((t) => [t, new Map(entries[t].map((e) => [e.name, e]))]));
        catalog.vendors[vendor] = { version: typeof index.version === "string" ? index.version : null, file: `${vendor}.json`, missing };
        for (const type of TYPES) {
            const hidden = new Set(blacklist[type] ?? []);
            for (const { entry, config } of flat[type].values()) {
                if (entry.instantiation !== "true" || hidden.has(entry.config.setting_id)) continue;
                catalog[type].push(record(type, vendor, entry, config, provenance(own[type], entry.name)));
            }
        }
    }
    catalog.index = Object.fromEntries(TYPES.map((t) => [t, new Map(catalog[t].map((p) => [p.name, p]))]));
    return catalog;
}

function record(type, vendor, entry, config, { chain, include }) {
    const base = {
        type, name: entry.name, vendor, inherits: entry.inherits || null,
        settingId: typeof entry.config.setting_id === "string" ? entry.config.setting_id : null,
        chain, include,
        sha256: createHash("sha256").update(presetJson(config)).digest("hex"),
        _config: config,
    };
    if (type === "machine") {
        const nozzles = floats(config.nozzle_diameter);
        return {
            ...base,
            printerModel: config.printer_model ?? null, variant: config.printer_variant ?? null,
            nozzleDiameters: nozzles, extruders: nozzles.length,
            extruderVariants: list(config.printer_extruder_variant ?? config.extruder_variant_list),
            defaultProcess: config.default_print_profile || null,
            defaultFilaments: list(config.default_filament_profile),
            gcodeFlavor: config.gcode_flavor ?? null,
        };
    }
    if (type === "process") {
        return {
            ...base,
            layerHeight: config.layer_height === undefined ? null : Number(config.layer_height),
            compatiblePrinters: list(config.compatible_printers),
            compatiblePrintersCondition: first(config.compatible_printers_condition) || "",
        };
    }
    return {
        ...base,
        filamentType: first(config.filament_type) ?? null,
        filamentVendor: first(config.filament_vendor) ?? null,
        alias: "",
        compatiblePrinters: list(config.compatible_printers),
        compatiblePrintersCondition: first(config.compatible_printers_condition) || "",
        compatiblePrints: list(config.compatible_prints),
        compatiblePrintsCondition: first(config.compatible_prints_condition) || "",
        excludedFrom: [],
    };
}
