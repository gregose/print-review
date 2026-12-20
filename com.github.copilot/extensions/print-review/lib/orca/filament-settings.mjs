// SPDX-License-Identifier: MIT
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { normalizeValue, readConfigBlock, sameValue } from "../settings.mjs";
import { checkTypedSetting, typedSettingsFor } from "../typed-settings.mjs";
import { T } from "./opc.mjs";

const types = new Map([[T.floats, "number"], [T.ints, "int"], [T.bools, "bool"], [T.percents, "percent"],
    [T.floatsOrPercents, "numberOrPercent"], [T.enums, "enum"], [T.strings, "string"]]);
const tuning = new Map(typedSettingsFor("orca").map((spec) => [spec.key, spec]));
const protectedKey = /(?:^|_)(?:ids?|profiles?|metadata|notes|sync|compatible|compatibility|variant|condition|inherits|name|version|from|user|owner|account|type|updated_time)(?:_|$)|^filament_dev_/i;
export const executable = /(?:^|_)(?:gcodes?|scripts?|commands?|plugins?|post_process|includes?|filename|paths?|datadir|outputdir)(?:_|$)|^(?:load|export|import)_/i;
const textFields = new Set(["filament_vendor", "default_filament_colour"]);
const invalid = (reason) => { throw new CanvasError("invalid_input", reason); };
const unverified = (reason) => { throw new CanvasError("preset_unverified", reason); };

// Orca's filament_options_with_variant defines the row layout, not the
// vector length in any one cache. Some factory profiles only specify one row.
const variantKeys = new Set([
    "enable_pressure_advance", "pressure_advance", "adaptive_pressure_advance", "adaptive_pressure_advance_bridges",
    "adaptive_pressure_advance_overhangs", "nozzle_temperature", "nozzle_temperature_initial_layer",
    "nozzle_temperature_range_low", "nozzle_temperature_range_high", "fan_min_speed", "fan_max_speed",
    "additional_cooling_fan_speed", "activate_air_filtration", "activate_air_filtration_during_print",
    "activate_air_filtration_on_completion", "during_print_exhaust_fan_speed", "complete_print_exhaust_fan_speed",
    "long_retractions_when_ec", "retraction_distances_when_ec", "filament_flow_ratio", "filament_max_volumetric_speed",
    "filament_adaptive_volumetric_speed", "filament_cooling_before_tower", "filament_flush_temp", "filament_flush_volumetric_speed",
    "filament_minimal_purge_on_wipe_tower", "filament_multitool_ramming", "filament_multitool_ramming_flow",
    "filament_multitool_ramming_volume", "filament_pre_cooling_temperature", "filament_pre_cooling_temperature_nc",
    "filament_preheat_temperature_delta", "filament_ramming_volumetric_speed", "filament_ramming_volumetric_speed_nc",
    "filament_ramming_travel_time", "filament_ramming_travel_time_nc", "adaptive_pressure_advance_model", "volumetric_speed_coefficients",
]);
const disabledByNil = /^filament_(?:retract|deretract|z_hop|wipe|long_retractions|ironing_)/;

// OPC numeric and enum vectors are comma-separated, while preset JSON uses string arrays.
function vector(value, type) {
    if (value == null) return null;
    const items = Array.isArray(value) ? value : type === "string" ? [value] : value.split(",");
    return items.map((v) => (v === "NaN" || v === "NaN%" || (type === "bool" && v === "255") ||
        (type === "enum" && v === "2147483647")) ? "nil" : v);
}

// Only options actually used in signed filament records qualify. A vector is
// not necessarily per-nozzle: cost, for example, is one value per filament.
export function collectFilamentFields(fields, opc) {
    const dictionary = new Map(opc.keys.map((key, i) => [key, types.get(opc.types[i])]));
    for (const entry of opc.filament) {
        for (const [key, value] of Object.entries(entry.config)) {
            const type = dictionary.get(key);
            if (!type || !/^[a-z][a-zA-Z0-9_]*$/.test(key) || protectedKey.test(key) || executable.test(key) ||
                (type === "string" && !textFields.has(key)) || key === "filament_printable") continue;
            const field = fields.get(key) ?? { key, type, perVariant: variantKeys.has(key) || disabledByNil.test(key) };
            if (field.type !== type) throw new Error(`profiles: conflicting types for ${key}`);
            if (type === "enum") {
                field.values ??= [];
                for (const item of vector(value, type)) if (item !== "nil" && !field.values.includes(item)) field.values.push(item);
            }
            fields.set(key, field);
        }
    }
}

function variantsOf(preset) {
    return preset._config.filament_extruder_variant ?? [];
}

function matchingVariants(preset) {
    const variants = variantsOf(preset);
    if (new Set(variants).size !== variants.length) return false;
    if (!preset._parent) return true;
    const parent = variantsOf(preset._parent);
    return variants.length === parent.length && parent.every((v) => variants.includes(v)) && matchingVariants(preset._parent);
}

function fieldOf(field, preset) {
    const { key, type, perVariant } = field;
    const variants = variantsOf(preset);
    const entries = perVariant && variants.length ? variants.length : 1;
    const raw = vector(preset._config[key], type);
    const localValue = preset._snapshot?.[key] ?? null;
    // Some vendor caches repeat a shared value for every nozzle.
    const presetValue = raw?.length && (raw.length === 1 || (!perVariant && raw.every((v) => v === raw[0]))) ? Array(entries).fill(raw[0]) : raw;
    const supported = (!presetValue || presetValue.length === entries) && entries <= 64 &&
        (!Array.isArray(localValue) || localValue.length <= entries) &&
        (!perVariant || matchingVariants(preset)) && (type !== "enum" || field.values.length > 0);
    const { min, max, unit } = key === "filament_flush_temp_fast" ? { min: 0, max: 1500, unit: "°C" } : tuning.get(key) ?? {};
    return { ...field, entries, localValue, presetValue, supported, filamentPreset: true, min, max, unit };
}

// A nil override disables that override. Other nullable rows inherit from
// the same named parent variant, which need not be at the same index.
export function resolveFilamentValues(fields, parent, edits) {
    const config = { ...parent?._config, ...edits };
    const variants = config.filament_extruder_variant ?? [];
    if (!Array.isArray(variants) || variants.some((v) => !v.trim()) || new Set(variants).size !== variants.length) {
        throw new CanvasError("invalid_filament", "Expected distinct filament variant names");
    }
    if (!parent) return config;
    const prior = variantsOf(parent);
    for (const [key, field] of fields) {
        if (!field.perVariant) continue;
        // Orca sizes each local vector before merging with the parent. Without
        // local labels only the first value survives, even for a multi-row base.
        const local = edits[key];
        if (variants.length > 1 && Array.isArray(local) && local.length && (!edits.filament_extruder_variant || local.length === 1)) {
            config[key] = Array(variants.length).fill(local[0]);
        }
        if (parent._config[key] == null) continue;
        const values = vector(parent._config[key], field.type);
        const inherited = (i) => values[prior.indexOf(variants[i])] ?? values[0];
        if (Array.isArray(local) && config[key].includes("nil") && !disabledByNil.test(key)) {
            config[key] = config[key].map((v, i) => v === "nil" ? inherited(i) : v);
        } else if (!Object.hasOwn(edits, key) && edits.filament_extruder_variant && values.length > 1) {
            config[key] = variants.map((_, i) => inherited(i));
        }
    }
    return config;
}

export function listFilamentFields(catalog, preset, { search = "", offset = 0, limit = 100 }) {
    const needle = search.toLowerCase().replaceAll("-", "_");
    const fields = [...catalog.filamentFields.values()].filter(({ key }) => key.toLowerCase().includes(needle));
    return { scope: "filament", name: preset.name, presetId: preset.local?.presetId, sha256: preset.sha256,
        variants: variantsOf(preset), total: fields.length, offset,
        settings: fields.slice(offset, offset + limit).map((field) => fieldOf(field, preset)) };
}

function scalar(field, value) {
    const { key, type } = field;
    const fail = () => invalid(`Expected ${type} for filament setting ${key}`);
    if (type === "bool") {
        if (![true, false, 0, 1, "0", "1"].includes(value)) fail();
        return value === true || Number(value) === 1 ? "1" : "0";
    }
    if (type === "enum") {
        if (!field.values.includes(value)) invalid(`${key} must be one of ${field.values.join(", ")}`);
        return value;
    }
    if (type === "string") {
        if (typeof value !== "string" || !value || value.length > 128 || value.trim() !== value ||
            /[\u0000-\u001f\u007f"\\/:;{}[\]]/.test(value)) fail();
        if (key === "default_filament_colour" && !/^#[a-f0-9]{6}$/i.test(value)) invalid(`${key} must use #RRGGBB`);
        return value;
    }
    if (!Number.isFinite(value) && typeof value !== "string") fail();
    const text = String(value);
    if (text.length > 128 || !/^-?\d+(?:\.\d+)?%?$/.test(text)) fail();
    const percent = text.endsWith("%");
    const n = Number.parseFloat(text);
    if ((percent && type !== "percent" && type !== "numberOrPercent") || !Number.isFinite(n) ||
        (type === "int" && (!/^-?\d+$/.test(text) || n < -2147483647 || n > 2147483647))) fail();
    if (key === "filament_flush_temp_fast" && (n < field.min || n > field.max)) invalid(`${key} must be between ${field.min} and ${field.max}`);
    return checkTypedSetting(key, type === "percent" && !percent ? `${text}%` : text, "orca", "OrcaSlicer");
}

export function filamentPatch(settings, source, catalog) {
    if (!settings || typeof settings !== "object" || Array.isArray(settings) || !Object.keys(settings).length || Object.keys(settings).length > 49) {
        invalid("Give 1 to 49 filament settings");
    }
    const edits = {};
    for (const [key, value] of Object.entries(settings)) {
        const spec = catalog.filamentFields.get(key);
        if (!spec) invalid(`Not an editable OrcaSlicer filament setting: ${key}`);
        const field = fieldOf(spec, source);
        const items = Array.isArray(value) ? value : [value];
        if (!field.supported) invalid(`Unsupported ${key} layout in this filament`);
        if (items.length !== field.entries) invalid(`Expected ${field.entries} values for ${key}. Read list_presets with scope filament.`);
        edits[key] = items.map((item, i) => item === "nil" && (field.localValue?.[i] === "nil" ||
            field.presetValue?.[i] === "nil") ? item : scalar(field, item));
    }
    return edits;
}

// The row names are structural, never agent input. Use the identical binding
// for a staged wrapper and the on-disk preset so Orca reads every column.
export function bindFilamentRows(preset, edits) {
    if (!Object.values(edits).some((v) => v.length > 1)) return edits;
    if (preset._snapshot && !preset._snapshot.filament_extruder_variant) {
        for (const [key, value] of Object.entries(preset._snapshot)) {
            if ((variantKeys.has(key) || disabledByNil.test(key)) && !Object.hasOwn(edits, key) &&
                Array.isArray(value) && new Set(value).size > 1) {
                invalid(`Adding nozzle rows would also change unlabeled ${key} values`);
            }
        }
    }
    return { ...edits, filament_extruder_variant: variantsOf(preset) };
}

export function checkFilamentPatch(catalog, source, edits, inspection, loaded) {
    const variants = variantsOf(source);
    const selected = inspection.keys.filament_extruder_variant?.value;
    const fields = [];
    for (const [key, patch] of Object.entries(edits)) {
        const spec = catalog.filamentFields.get(key);
        const before = fieldOf(spec, source);
        const expected = patch.map((v, i) => v === "nil" ? before.presetValue?.[i] ?? v : v);
        if (loaded) {
            const after = fieldOf(spec, loaded);
            if (!isDeepStrictEqual(after.localValue, patch) || !isDeepStrictEqual(after.presetValue, expected)) {
                unverified(`Reloaded ${key} differs from the filament patch`);
            }
        }
        const row = spec.perVariant && variants.length ? variants.indexOf(selected) : 0;
        if (row < 0) unverified(`Cannot identify the active nozzle variant for ${key}`);
        const actual = inspection.keys[key];
        const field = { key, localBefore: before.localValue, before: before.presetValue, patch, resolved: expected };
        if (actual.source === "preset") {
            if (!sameValue(normalizeValue(key, expected[row]), actual)) {
                unverified(`Expected ${key} ${expected[row]}, got ${actual.raw} in G-code`);
            }
            field.observedIndex = row;
            field.effective = actual.value;
        } else if (key === "filament_flush_temp_fast" || expected[row] === "nil") {
            field.unavailable = "Not in the G-code config block";
        } else unverified(`Missing preset value for ${key} in G-code`);
        fields.push(field);
    }
    return { variants, selected, fields };
}

// Only the active row is observable in the config block. Exercise changed
// inactive values there too, without reporting a slice of another nozzle.
export async function validateInactiveRows(job, run, { variants, selected, fields }) {
    const active = variants.indexOf(selected);
    for (const [row, variant] of variants.entries()) {
        if (row === active) continue;
        const changed = fields.filter((f) => f.patch.length > 1 && f.patch[row] !== "nil" &&
            f.patch[row] !== f.before?.[row] && f.patch[row] !== f.patch[active]);
        if (!changed.length) continue;
        const projected = { ...job.filamentPatch };
        for (const { key, patch } of changed) projected[key] = patch.with(active, patch[row]);
        const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "print-review-filament-"));
        try {
            const { gcode } = await run({ ...job, artifactRoot, filamentPatch: projected });
            const config = readConfigBlock(gcode);
            if (!config?.closed || config.truncated || config.malformed || config.conflict ||
                normalizeValue("filament_extruder_variant", config.entries.get("filament_extruder_variant")).value !== selected) {
                unverified(`Cannot verify the values for ${variant}`);
            }
            for (const { key, patch } of changed) {
                if (!sameValue(normalizeValue(key, patch[row]), normalizeValue(key, config.entries.get(key)))) {
                    unverified(`OrcaSlicer did not accept ${key} for ${variant}`);
                }
            }
        } catch (error) {
            if (error.code !== "slice_failed") throw error;
            throw new CanvasError("slice_failed", `Validating ${variant}: ${error.message.split(". Details:")[0]}`);
        } finally {
            await rm(artifactRoot, { recursive: true, force: true });
        }
    }
}
