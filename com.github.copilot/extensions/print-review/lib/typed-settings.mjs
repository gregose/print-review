// SPDX-License-Identifier: MIT
// Typed checks for the settings agents change most, applied to every `overrides` value before a slicer is spawned
// (OrcaSlicer and Bambu Studio alike), so there is one validated path and no second settings input.
//
// Ranges and enum values were measured against the installed slicers (OrcaSlicer 2.5.3, Bambu Studio 02.09.02.62) by
// slicing with each value: a value the slicer rejects is refused here with the setting named (the slicers print no
// key for a range error), a value it silently truncates or reinterprets (a fraction for a whole number, "60%" for a
// distance) is refused instead of being quietly changed, and a value it accepts is passed on unchanged. Where a
// slicer accepts any large value, `cap` is this plugin's sanity limit, not the slicer's. Anything not listed here
// still goes through the existing key check and the slicer's own validation; being listed is not a claim that the
// slicer applies the setting (it may be a no-op for the model), which the slice's effective-value and toolpath
// checks report separately.

import { CanvasError } from "@microsoft/copilot-sdk/extension";

const SUPPORT_TYPES = ["normal(auto)", "tree(auto)", "normal(manual)", "tree(manual)", "hybrid(auto)"];
const SUPPORT_STYLES = ["default", "grid", "snug", "tree_slim", "tree_strong", "tree_hybrid"];
const BASE_PATTERNS = ["default", "rectilinear", "rectilinear-grid", "honeycomb", "lightning", "hollow"];
const INTERFACE_PATTERNS = ["auto", "rectilinear", "concentric", "rectilinear_interlaced", "grid"];

const bool = { type: "bool" };
const whole = (min, max, per = {}) => ({ type: "int", min, max, per });
const decimal = (min, max, per = {}) => ({ type: "number", min, max, per });
const choice = (values, per = {}) => ({ type: "enum", values, per });

/**
 * key -> spec. `per.<engine>` overrides the spec for one engine ("bambu" | "orca"): a different bound, or extra
 * enum values.
 */
export const TYPED_SETTINGS = {
    enable_support: bool,
    support_type: choice(SUPPORT_TYPES),
    support_style: choice(SUPPORT_STYLES, { orca: { values: [...SUPPORT_STYLES, "organic"] } }),
    support_base_pattern: choice(BASE_PATTERNS),
    support_interface_pattern: choice(INTERFACE_PATTERNS),
    support_threshold_angle: whole(0, 90, { bambu: { min: 1 } }),
    support_on_build_plate_only: bool,
    support_interface_top_layers: whole(0, 1000),
    support_interface_bottom_layers: whole(-1, 1000),
    support_interface_spacing: decimal(0, 1000),
    support_top_z_distance: decimal(0, 1000),
    support_bottom_z_distance: decimal(0, 1000),
    support_object_xy_distance: decimal(0, 10),
    support_base_pattern_spacing: decimal(0, 100),
    support_filament: whole(0, 63),
    support_interface_filament: whole(0, 63),
    raft_layers: whole(0, 100),
    enable_prime_tower: bool,
    // Prime tower position on the bed in mm; the slicer checks that it fits the printer.
    wipe_tower_x: decimal(-1000, 1000),
    wipe_tower_y: decimal(-1000, 1000),
};

const ENGINE_IDS = { OrcaSlicer: "orca", "Bambu Studio": "bambu" };
export const engineIdOf = (engineName) => ENGINE_IDS[engineName] ?? "orca";

const specFor = (key, engine) => {
    const base = TYPED_SETTINGS[key];
    return base ? { ...base, ...(base.per?.[engine] ?? {}) } : null;
};

const fail = (message) => new CanvasError("invalid_input", message);

/**
 * Checks one override value (already a string) against its typed spec for `engine` and returns the text to pass
 * on, or throws invalid_input naming the setting. Untyped keys come back unchanged.
 */
export function checkTypedSetting(key, text, engine, engineName = "the slicer") {
    const spec = specFor(key, engine);
    if (!spec) return text;
    const value = text.trim();
    const where = `overrides.${key}`;
    const range = `${spec.min} to ${spec.max}`;
    switch (spec.type) {
        case "bool": {
            if (value === "1" || value === "true") return "1";
            if (value === "0" || value === "false") return "0";
            throw fail(`${where} must be true or false (1 or 0); ${engineName} would read ${JSON.stringify(text)} as off`);
        }
        case "enum":
            if (!spec.values.includes(value)) throw fail(`${where} must be one of ${spec.values.join(", ")} for ${engineName} (got ${JSON.stringify(text)})`);
            return value;
        case "int":
        case "number": {
            const pattern = spec.type === "int" ? /^-?\d+$/ : /^-?(?:\d+\.?\d*|\.\d+)$/;
            if (!pattern.test(value)) {
                const percent = /%$/.test(value) ? "; a percentage is not honoured, give a plain number" : "";
                throw fail(`${where} must be ${spec.type === "int" ? "a whole number" : "a plain number"} from ${range} (got ${JSON.stringify(text)})${percent}`);
            }
            const n = Number(value);
            if (n < spec.min || n > spec.max) throw fail(`${where} must be ${spec.type === "int" ? "a whole number" : "a number"} from ${range} for ${engineName} (got ${value})`);
            return value;
        }
        default:
            return text;
    }
}

/**
 * Support and interface filaments are 1-based indexes into the loaded filaments (0 = the object's own). An index the
 * job does not load is accepted by the slicers and ignored, so it is refused here instead of looking honoured.
 */
export function checkFilamentIndexes(overrides, loaded) {
    for (const key of ["support_filament", "support_interface_filament"]) {
        if (overrides[key] !== undefined && Number(overrides[key]) > loaded) {
            throw fail(`overrides.${key} is ${overrides[key]} but ${loaded === 1 ? "one filament is" : `${loaded} filaments are`} loaded; it is a 1-based filament number (0 means the object's own filament)`);
        }
    }
}

/** The typed settings for one engine, for the tool schema and docs: key, type, range or values. */
export function typedSettingsFor(engine) {
    return Object.keys(TYPED_SETTINGS).map((key) => {
        const spec = specFor(key, engine);
        return { key, type: spec.type, ...(spec.values ? { values: spec.values } : {}), ...(spec.min !== undefined ? { min: spec.min, max: spec.max } : {}) };
    });
}
