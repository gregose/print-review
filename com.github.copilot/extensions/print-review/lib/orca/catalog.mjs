// SPDX-License-Identifier: MIT
// Profile catalog for the installed OrcaSlicer: every instantiable machine, process and filament preset of
// every vendor cache in the app bundle, flattened through `inherits` and `includes` the way OrcaSlicer
// resolves them (PresetBundle::resolve_vendor_preset, read at the v2.5.3 tag: parent in the vendor, then
// OrcaFilamentLibrary), with the keys needed to choose presets and to check compatibility (Preset.cpp
// is_compatible_with_printer/_print).

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { readOpc } from "./opc.mjs";
import { evaluateCondition } from "./condition.mjs";
import { collectFilamentFields } from "./filament-settings.mjs";

export const LIBRARY = "OrcaFilamentLibrary";
const TYPES = ["machine", "process", "filament"];

const list = (v) => (Array.isArray(v) ? v : v ? String(v).split(";").filter(Boolean) : []);
const floats = (v) => (v === undefined || v === "" ? [] : String(v).split(",").map(Number));
const first = (v) => (Array.isArray(v) ? v[0] : v === undefined ? undefined : String(v).split(",")[0]);

/** Flattens one vendor's entries; `base` is the library's flattened maps for filament fallback. */
export function flattenVendor(opc, base = null) {
    const out = {};
    for (const type of TYPES) {
        const own = new Map(opc[type].map((e) => [e.name, e]));
        const done = new Map();
        const resolve = (name, stack = []) => {
            if (done.has(name)) return done.get(name);
            const entry = own.get(name);
            if (!entry) return base?.[type]?.get(name)?.config ?? null;
            if (stack.includes(name)) throw new Error(`profiles: inherits cycle at ${name}`);
            let config = {};
            if (entry.inherits) {
                const parent = resolve(entry.inherits, [...stack, name]);
                if (!parent) {
                    done.set(name, null);
                    return null;
                }
                config = { ...parent };
            }
            for (const inc of entry.includes) Object.assign(config, resolve(inc, [...stack, name]) ?? {});
            Object.assign(config, entry.config);
            done.set(name, config);
            return config;
        };
        const flat = new Map();
        for (const entry of opc[type]) {
            const config = resolve(entry.name);
            if (config) flat.set(entry.name, { entry, config });
        }
        out[type] = flat;
    }
    return out;
}

function aliasOf(name, config) {
    if (config.alias) return config.alias;
    const at = name.indexOf("@");
    return at >= 0 ? name.slice(0, at).trimEnd() : "";
}

function machineRecord(vendor, { entry, config }) {
    const nozzles = floats(config.nozzle_diameter);
    return {
        type: "machine", name: entry.name, vendor, inherits: entry.inherits || null,
        printerModel: config.printer_model ?? null, variant: config.printer_variant ?? null,
        nozzleDiameters: nozzles, extruders: nozzles.length,
        defaultProcess: config.default_print_profile || null,
        defaultFilaments: list(config.default_filament_profile),
        gcodeFlavor: config.gcode_flavor ?? null,
        // Kept for condition evaluation (compatible_printers_condition reads printer keys).
        _config: config,
    };
}

function processRecord(vendor, { entry, config }) {
    return {
        type: "process", name: entry.name, vendor, inherits: entry.inherits || null,
        layerHeight: config.layer_height === undefined ? null : Number(config.layer_height),
        compatiblePrinters: list(config.compatible_printers),
        compatiblePrintersCondition: config.compatible_printers_condition || "",
        _config: config,
    };
}

export function filamentRecord(vendor, { entry, config }) {
    return {
        type: "filament", name: entry.name, vendor, inherits: entry.inherits || null,
        filamentType: first(config.filament_type) ?? null,
        filamentVendor: first(config.filament_vendor) ?? null,
        alias: aliasOf(entry.name, config),
        compatiblePrinters: list(config.compatible_printers),
        compatiblePrintersCondition: config.compatible_printers_condition || "",
        compatiblePrints: list(config.compatible_prints),
        compatiblePrintsCondition: config.compatible_prints_condition || "",
        excludedFrom: [],
        _settingId: entry.settingId,
        _config: config,
    };
}

/**
 * Builds the catalog from a profiles directory of <Vendor>.opc files (the app bundle's
 * Contents/Resources/profiles). Only instantiable presets are listed.
 */
export async function buildCatalog(profilesDir) {
    const files = (await readdir(profilesDir)).filter((f) => f.endsWith(".opc")).sort();
    if (!files.includes(`${LIBRARY}.opc`)) throw new Error(`profiles: ${LIBRARY}.opc is missing from ${profilesDir}`);
    const parsed = new Map();
    for (const f of files) parsed.set(path.basename(f, ".opc"), readOpc(await readFile(path.join(profilesDir, f))));
    const library = flattenVendor(parsed.get(LIBRARY));
    const catalog = { vendors: {}, keys: new Set(), filamentKeys: new Set(), filamentFields: new Map(), filamentNames: new Set(), machine: [], process: [], filament: [] };
    for (const [file, opc] of parsed) {
        for (const k of opc.keys) catalog.keys.add(k);
        for (const f of opc.filament) {
            catalog.filamentNames.add(f.name);
            for (const key of Object.keys(f.config)) catalog.filamentKeys.add(key);
        }
        if (opc.vendor !== file) throw new Error(`profiles: ${file}.opc names vendor ${opc.vendor}`);
        const flat = file === LIBRARY ? library : flattenVendor(opc, library);
        collectFilamentFields(catalog.filamentFields, opc);
        catalog.vendors[file] = {
            version: opc.vendorVersion,
            file: `${file}.opc`,
            models: (opc.profile?.models ?? []).map((m) => ({ id: m.id, name: m.name, family: m.family, variants: m.variants })),
        };
        for (const v of flat.machine.values()) if (v.entry.instantiation === "true") catalog.machine.push(machineRecord(file, v));
        for (const v of flat.process.values()) if (v.entry.instantiation === "true") catalog.process.push(processRecord(file, v));
        for (const v of flat.filament.values()) if (v.entry.instantiation === "true") catalog.filament.push(filamentRecord(file, v));
    }
    markLibraryExclusions(catalog.filament);
    catalog.index = Object.fromEntries(TYPES.map((t) => [t, new Map(catalog[t].map((p) => [p.name, p]))]));
    return catalog;
}

// PresetCollection::update_library_profile_excluded_from: a library filament with no compatible_printers is
// superseded, for the printers a same-alias filament names, by that printer-specific filament.
export function markLibraryExclusions(filaments) {
    const generic = new Map();
    for (const f of filaments) if (f.vendor === LIBRARY && f.compatiblePrinters.length === 0 && f.alias) generic.set(f.alias, f);
    for (const f of filaments) {
        if (f.compatiblePrinters.length === 0) continue;
        const g = generic.get(f.alias);
        if (g) for (const p of f.compatiblePrinters) if (!g.excludedFrom.includes(p)) g.excludedFrom.push(p);
    }
}

function conditionHolds(condition, printerConfig, extra) {
    try {
        return evaluateCondition(condition, printerConfig, extra);
    } catch {
        // Orca treats a condition it cannot parse as "compatible with everything".
        return true;
    }
}

/**
 * Preset.cpp is_compatible_with_printer for a system printer (a user printer inheriting a system printer is
 * checked against that parent's name). `printer` is a catalog machine record.
 */
export function compatibleWithPrinter(preset, printer) {
    if (preset.type === "filament" && preset.vendor === LIBRARY && preset.excludedFrom.includes(printer.name)) return false;
    if (preset.compatiblePrinters.length === 0) {
        if (!preset.compatiblePrintersCondition) return true;
        return conditionHolds(preset.compatiblePrintersCondition, printer._config,
            { printer_preset: printer.name, num_extruders: printer.extruders });
    }
    return preset.compatiblePrinters.includes(printer.name);
}

/** Preset.cpp is_compatible_with_print, for a filament against a process. */
export function compatibleWithPrint(filament, process) {
    if (filament.compatiblePrints.length === 0) {
        if (!filament.compatiblePrintsCondition) return true;
        return conditionHolds(filament.compatiblePrintsCondition, process._config, {});
    }
    return filament.compatiblePrints.includes(process.name);
}

const PUBLIC_KEYS = {
    machine: ["name", "vendor", "printerModel", "variant", "nozzleDiameters", "extruders", "defaultProcess", "defaultFilaments"],
    process: ["name", "vendor", "layerHeight"],
    filament: ["name", "vendor", "filamentType", "filamentVendor"],
};

export function publicPreset(p) {
    const fields = Object.fromEntries(PUBLIC_KEYS[p.type].map((k) => [k, p[k]]));
    if (!p.local) return fields;
    return { ...fields, ...p.local, sha256: p.sha256, origin: "local", compatiblePrinters: p.compatiblePrinters,
        compatiblePrints: p.compatiblePrints, compatiblePrintersCondition: p.compatiblePrintersCondition,
        compatiblePrintsCondition: p.compatiblePrintsCondition };
}

/**
 * Filters the catalog. `type` is required. `machine` restricts processes and filaments to those compatible with
 * that printer (and `process` further restricts filaments). Text filters match case-insensitively as substrings.
 */
export function queryCatalog(catalog, { type, machine, process, vendor, search, filamentType, nozzle, limit = 100, offset = 0 } = {}) {
    if (!TYPES.includes(type)) throw new Error(`type must be one of ${TYPES.join(", ")}`);
    const printer = machine ? catalog.index.machine.get(machine) : null;
    if (machine && !printer) throw new Error(`Unknown machine preset: ${machine}`);
    const print = process ? catalog.index.process.get(process) : null;
    if (process && !print) throw new Error(`Unknown process preset: ${process}`);
    const needle = search?.toLowerCase();
    const matches = catalog[type].filter((p) => {
        if (vendor && p.vendor.toLowerCase() !== vendor.toLowerCase()) return false;
        if (needle && !p.name.toLowerCase().includes(needle)) return false;
        if (filamentType && type === "filament" && (p.filamentType ?? "").toLowerCase() !== filamentType.toLowerCase()) return false;
        if (nozzle !== undefined && type === "machine" && !p.nozzleDiameters.includes(nozzle)) return false;
        if (printer && type !== "machine" && !compatibleWithPrinter(p, printer)) return false;
        if (print && type === "filament" && !compatibleWithPrint(p, print)) return false;
        return true;
    });
    const presets = matches.slice(offset, offset + limit).map((p) => ({
        ...publicPreset(p),
        ...(p.local && { compatible: { machine: printer ? true : null, process: print ? true : null } }),
    }));
    return { total: matches.length, offset, presets,
        ...(catalog.store && { storeId: catalog.store.id, store: catalog.store.folder === "default" ? "default" : "account" }),
        ...(catalog.skipped?.length && { skipped: catalog.skipped.slice(0, 20) }) };
}
