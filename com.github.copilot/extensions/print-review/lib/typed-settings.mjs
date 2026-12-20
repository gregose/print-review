// SPDX-License-Identifier: MIT
// Typed checks for common tuning settings, applied to every `overrides` value before a slicer is spawned
// (OrcaSlicer and Bambu Studio alike), so there is one validated path and no second settings input.
//
// Types and bounds follow the engines' PrintConfig.cpp and sandboxed slices. Finite limits on otherwise
// unbounded options are tuning limits, not claims about hardware. Being typed does not grant write access.

import { CanvasError } from "@microsoft/copilot-sdk/extension";

const SUPPORT_TYPES = ["normal(auto)", "tree(auto)", "normal(manual)", "tree(manual)", "hybrid(auto)"];
const SUPPORT_STYLES = ["default", "grid", "snug", "tree_slim", "tree_strong", "tree_hybrid"];
const BASE_PATTERNS = ["default", "rectilinear", "rectilinear-grid", "honeycomb", "lightning", "hollow"];
const INTERFACE_PATTERNS = ["auto", "rectilinear", "concentric", "rectilinear_interlaced", "grid"];

const bool = { type: "bool" };
const whole = (min, max, unit = "count", per = {}) => ({ type: "int", min, max, unit, per });
const decimal = (min, max, unit = "mm", per = {}) => ({ type: "number", min, max, unit, per });
const percent = (min = 0, max = 100) => ({ type: "percent", min, max, unit: "%" });
const choice = (values, per = {}) => ({ type: "enum", values, per });
const vector = (spec) => ({ ...spec, perTool: true });
const relative = (spec) => ({ ...spec, type: "numberOrPercent" });
const orcaRelative = (spec) => ({ ...spec, per: { ...spec.per, orca: { ...spec.per?.orca, type: "numberOrPercent" } } });
const group = (keys, spec) => Object.fromEntries(keys.split(" ").map((key) => [key, spec]));

const speed = decimal(1, 10000, "mm/s", { bambu: { min: 0 } });
const acceleration = vector(decimal(0, 100000, "mm/s²"));
const fan = vector(decimal(0, 100, "%", { bambu: { type: "int" } }));
const commonPatterns = ["alignedrectilinear", "concentric", "hilbertcurve", "archimedeanchords", "octagramspiral"];
const surface = ["monotonic", "monotonicline", ...commonPatterns];
const patterns = ["grid", "line", "cubic", "triangles", "tri-hexagon", "gyroid", "honeycomb", "adaptivecubic", "3dhoneycomb",
    "supportcubic", "lightning", "crosshatch", "zigzag", "crosszag", "lockedzag", ...commonPatterns];

/**
 * key -> spec. `per.<engine>` overrides the spec for one engine ("bambu" | "orca"): a different bound, or extra
 * enum values.
 */
export const TYPED_SETTINGS = {
    ...group("layer_height initial_layer_print_height", decimal(0.001, 10)),
    ...group("wall_loops top_shell_layers bottom_shell_layers", whole(0, 1000)),
    ...group("top_shell_thickness bottom_shell_thickness", decimal(0, 1000)),
    ...group("line_width inner_wall_line_width outer_wall_line_width initial_layer_line_width top_surface_line_width sparse_infill_line_width internal_solid_infill_line_width support_line_width", orcaRelative(decimal(0, 1000))),
    wall_generator: choice(["classic", "arachne"]),
    wall_sequence: choice(["inner wall/outer wall", "outer wall/inner wall", "inner-outer-inner wall"]),
    ensure_vertical_shell_thickness: choice(["none", "ensure_critical_only", "ensure_moderate", "ensure_all"],
        { bambu: { values: ["disabled", "partial", "enabled"] } }),
    wall_transition_angle: decimal(1, 59, "°"),
    wall_maximum_deviation: decimal(0.005, 0.05),
    wall_maximum_resolution: decimal(0.005, 0.5),
    wall_distribution_count: whole(1, 1000),
    ...group("wall_transition_length wall_transition_filter_deviation min_bead_width min_feature_size", percent(0, 1000)),
    ...group("only_one_wall_first_layer alternate_extra_wall", bool),
    ...group("top_surface_pattern bottom_surface_pattern internal_solid_infill_pattern", choice([...surface, "rectilinear", "spiralinset"],
        { bambu: { values: [...surface, "zig-zag", "globalmonotonicline"] } })),
    top_surface_density: percent(),
    bottom_surface_density: percent(10),
    ...group("top_layer_direction bottom_layer_direction", decimal(-1, 360, "°")),
    ...group("top_surface_fill_order bottom_surface_fill_order", choice(["default", "outward", "inward"])),
    sparse_infill_density: percent(),
    sparse_infill_pattern: choice([...patterns, "rectilinear", "quartercubic", "lateral-honeycomb", "lateral-lattice", "tpmsd", "tpmsfk"],
        { bambu: { values: [...patterns, "zig-zag", "2dlattice"] } }),
    ...group("infill_combination is_infill_first detect_narrow_internal_solid_infill infill_complete_top gyroid_optimized", bool),
    sparse_infill_smooth_factor: percent(),
    infill_direction: decimal(0, 360, "°"),
    infill_wall_overlap: percent(0, 1000),
    ...group("infill_anchor infill_anchor_max sparse_infill_anchor sparse_infill_anchor_max", relative(decimal(0, 10000))),
    print_flow_ratio: decimal(0.01, 2, "ratio"),

    ...group("outer_wall_speed inner_wall_speed sparse_infill_speed internal_solid_infill_speed top_surface_speed initial_layer_speed gap_infill_speed bridge_speed support_speed", vector(speed)),
    ...group("initial_layer_infill_speed travel_speed support_interface_speed", vector(decimal(1, 10000, "mm/s"))),
    small_perimeter_speed: vector(relative(speed)),
    small_perimeter_threshold: vector(decimal(0, 1000)),
    ...group("default_acceleration outer_wall_acceleration inner_wall_acceleration initial_layer_acceleration top_surface_acceleration travel_acceleration", acceleration),
    initial_layer_travel_acceleration: orcaRelative(acceleration),
    ...group("sparse_infill_acceleration internal_solid_infill_acceleration bridge_acceleration", relative(acceleration)),
    ...group("fan_min_speed fan_max_speed", fan),
    ...group("additional_cooling_fan_speed overhang_fan_speed", vector(whole(0, 100, "%"))),
    initial_layer_fan_speed: vector(whole(-1, 100, "%")),
    part_cooling_fan_min_pwm: whole(0, 100, "%"),
    ...group("fan_cooling_layer_time slow_down_layer_time", vector(decimal(0, 1000, "s", { bambu: { type: "int" } }))),
    ...group("close_fan_the_first_x_layers full_fan_speed_layer", vector(whole(0, 1000, "count", { bambu: { max: 100000 } }))),
    ...group("slow_down_for_layer_cooling enable_overhang_bridge_fan enable_overhang_speed", vector(bool)),
    slow_down_min_speed: vector(decimal(0, 10000, "mm/s")),
    overhang_fan_threshold: vector(choice(["0%", "10%", "25%", "50%", "75%", "95%"])),

    seam_position: choice(["nearest", "aligned", "back", "random"], { orca: { values: ["nearest", "aligned", "aligned_back", "back", "random"] } }),
    seam_gap: { ...relative(decimal(0, 1000)), per: { bambu: { type: "percent", unit: "%" } } },
    seam_slope_type: choice(["none", "external", "all"]),
    ...group("seam_slope_conditional seam_slope_entire_loop seam_slope_inner_walls", bool),
    seam_slope_steps: whole(1, 1000),
    seam_slope_min_length: decimal(0, 1000),
    seam_slope_start_height: relative(decimal(0, 1000)),
    scarf_angle_threshold: whole(0, 180, "°"),
    bridge_angle: decimal(0, 180, "°", { bambu: { max: 360 } }),
    bridge_flow: decimal(0, 2, "ratio"),
    bridge_density: percent(10, 125),
    bridge_line_width: { ...relative(decimal(0, 10)), maxPercent: 100 },
    ...group("thick_bridges bridge_no_support detect_overhang_wall", bool),
    ...group("overhang_1_4_speed overhang_2_4_speed overhang_3_4_speed overhang_4_4_speed", vector(orcaRelative(decimal(0, 10000, "mm/s")))),
    brim_type: choice(["auto_brim", "outer_only", "inner_only", "outer_and_inner", "brim_ears", "no_brim"]),
    brim_width: decimal(0, 100),
    brim_object_gap: decimal(0, 2),
    brim_flow_ratio: decimal(0, 2, "ratio"),
    ...group("brim_ears_outer_only combine_brims", bool),
    skirt_loops: whole(0, 10),
    skirt_height: whole(0, 10000),
    skirt_distance: decimal(0, 60, "mm", { bambu: { max: 55 } }),
    ironing_type: choice(["no ironing", "top", "topmost", "solid"]),
    ironing_pattern: choice(["rectilinear", "concentric"], { bambu: { values: ["zig-zag", "concentric", "ironingarchimedeanspiral"] } }),
    ironing_spacing: decimal(0.001, 1),
    ironing_inset: decimal(0, 100),
    ironing_expansion: decimal(-100, 100),
    ironing_flow: percent(),
    ironing_speed: speed,
    ironing_fan_speed: vector(whole(-1, 100, "%")),
    ironing_angle: decimal(0, 359, "°"),
    ironing_direction: decimal(0, 360, "°"),

    enable_support: bool,
    support_type: choice(SUPPORT_TYPES),
    support_style: choice(SUPPORT_STYLES, { orca: { values: [...SUPPORT_STYLES, "organic"] } }),
    support_base_pattern: choice(BASE_PATTERNS),
    support_interface_pattern: choice(INTERFACE_PATTERNS),
    support_threshold_angle: whole(0, 90, "°", { bambu: { min: 1 } }),
    support_on_build_plate_only: bool,
    support_interface_top_layers: whole(0, 1000),
    support_interface_bottom_layers: whole(-1, 1000),
    support_interface_spacing: decimal(0, 1000),
    support_top_z_distance: decimal(0, 1000),
    support_bottom_z_distance: decimal(0, 1000),
    support_object_xy_distance: decimal(0, 10),
    support_base_pattern_spacing: decimal(0, 100),
    support_filament: whole(0, 63, "tool"),
    support_interface_filament: whole(0, 63, "tool"),
    model_filament: whole(1, 63, "tool"),
    filament_map: vector(whole(1, 64, "nozzle")),
    filament_map_mode: choice(["Manual", "Auto For Flush", "Auto For Match"]),
    filament_colour: vector({ type: "color" }),
    enable_prime_tower: bool,
    ...group("wipe_tower_x wipe_tower_y", decimal(-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)),
    ...group("flush_into_support flush_into_infill flush_into_objects", bool),
    flush_volumes_matrix: vector(decimal(0, Number.MAX_SAFE_INTEGER, "mm³")),
    flush_volumes_vector: vector(decimal(0, Number.MAX_SAFE_INTEGER, "mm³")),
    flush_multiplier: vector(decimal(0, Number.MAX_SAFE_INTEGER, "ratio")),
    ...group("support_critical_regions_only support_interface_not_for_body support_remove_small_overhang", bool),
    top_z_overrides_xy_distance: { ...bool, per: { orca: { unsupported: true } } },
    support_angle: decimal(0, 359, "°"),
    enforce_support_layers: whole(0, 5000),
    support_bottom_interface_spacing: decimal(0, 1000),
    tree_support_tip_diameter: decimal(0.1, 100, "mm", { bambu: { max: 10 } }),
    raft_layers: whole(0, 100),
};

// Extra tuning limits for Orca overrides. Preset edits use the installed filament dictionary.
export const ORCA_FILAMENT_SETTINGS = {
    filament_flow_ratio: vector(decimal(0.01, 2, "ratio")),
    filament_max_volumetric_speed: vector(decimal(0.01, 1000, "mm³/s")),
    enable_pressure_advance: vector(bool),
    pressure_advance: vector(decimal(0, 2, "s")),
    ...group("nozzle_temperature nozzle_temperature_initial_layer", vector(whole(0, 500, "°C"))),
    ...group("fan_min_speed fan_max_speed", fan),
};
const ORCA_SETTINGS = { ...TYPED_SETTINGS, ...ORCA_FILAMENT_SETTINGS };
const ENGINE_IDS = { OrcaSlicer: "orca", "Bambu Studio": "bambu" };
export const engineIdOf = (engineName) => ENGINE_IDS[engineName] ?? "orca";

// A single diameter is a verified ceiling. Leave mixed-nozzle selection to the engine.
export function nozzleDiameter(machine, overrides = {}) {
    const supplied = overrides.nozzle_diameter ?? overrides["nozzle-diameter"];
    const parts = Array.isArray(supplied) ? supplied : [supplied];
    if (supplied !== undefined && !parts.every((v) => typeof v === "number" || typeof v === "string")) return null;
    const values = supplied === undefined ? machine?.nozzleDiameters : parts.join(",").split(",").map(Number);
    return values?.length && values.every((n) => Number.isFinite(n) && n > 0 && n === values[0]) ? values[0] : null;
}

const specFor = (key, engine, nozzle) => {
    const settings = engine === "orca" ? ORCA_SETTINGS : TYPED_SETTINGS;
    if (!Object.hasOwn(settings, key)) return null;
    const { per, ...base } = settings[key];
    const spec = { ...base, ...per?.[engine] };
    if (nozzle && ["layer_height", "initial_layer_print_height", "bridge_line_width"].includes(key)) spec.max = Math.min(spec.max, nozzle);
    return spec;
};

const fail = (message) => new CanvasError("invalid_input", message);

/**
 * Checks one override value (already a string) against its typed spec for `engine` and returns the text to pass
 * on, or throws invalid_input naming the setting. Untyped keys come back unchanged.
 */
export function checkTypedSetting(key, text, engine, engineName = "the slicer", { raw = text, nozzle } = {}) {
    const spec = specFor(key, engine, nozzle);
    if (!spec) return text;
    const where = `overrides.${key}`;
    if (spec.unsupported) throw fail(`${where} is not supported by ${engineName}`);
    if (spec.type !== "bool" && (Array.isArray(raw) ? raw : [raw]).some((v) => typeof v === "boolean")) throw fail(`${where} must not be a boolean`);
    const items = spec.perTool ? text.split(key === "filament_colour" ? /[,;]/ : ",") : [text];
    if (items.length > 64 && key !== "flush_volumes_matrix") throw fail(`${where} takes at most 64 values`);
    return items.map((item) => checkedScalar(spec, item, where, engineName)).join(",");
}

function checkedScalar(spec, text, where, engineName) {
    const value = text.trim();
    switch (spec.type) {
        case "color":
            if (!/^#[\da-f]{6}$/i.test(value)) throw fail(`${where} must use #RRGGBB`);
            return value.toUpperCase();
        case "bool": {
            if (value === "1" || value === "true") return "1";
            if (value === "0" || value === "false") return "0";
            throw fail(`${where} must be true or false (1 or 0); ${engineName} would read ${JSON.stringify(text)} as off`);
        }
        case "enum":
            if (!spec.values.includes(value)) throw fail(`${where} must be one of ${spec.values.join(", ")} for ${engineName} (got ${JSON.stringify(text)})`);
            return value;
        case "int":
        case "percent":
        case "numberOrPercent":
        case "number": {
            const percentage = spec.type === "percent" || (spec.type === "numberOrPercent" && value.endsWith("%"));
            const max = percentage ? spec.maxPercent ?? spec.max : spec.max;
            const range = `${spec.min} to ${max}`;
            const digits = percentage ? value.replace(/%$/, "") : value;
            const pattern = spec.type === "int" ? /^-?\d+$/ : /^-?(?:\d+\.?\d*|\.\d+)$/;
            if (!pattern.test(digits)) {
                const percent = !percentage && value.endsWith("%") ? "; a percentage is not honoured, give a plain number" : "";
                throw fail(`${where} must be ${spec.type === "int" ? "a whole number" : "a plain number"} from ${range} (got ${JSON.stringify(text)})${percent}`);
            }
            const n = Number(digits);
            if (n < spec.min || n > max) throw fail(`${where} must be ${spec.type === "int" ? "a whole number" : "a number"} from ${range} for ${engineName} (got ${value})`);
            return percentage ? `${digits}%` : value;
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
    for (const key of ["support_filament", "support_interface_filament", "model_filament"]) {
        if (overrides[key] !== undefined && Number(overrides[key]) > loaded) {
            throw fail(`overrides.${key} is ${overrides[key]} but ${loaded === 1 ? "one filament is" : `${loaded} filaments are`} loaded; it is a 1-based filament number (0 means the object's own filament)`);
        }
    }
}

/** The typed settings for one engine, for the tool schema and docs: key, type, range or values. */
export function typedSettingsFor(engine, machine) {
    const nozzle = nozzleDiameter(machine);
    return Object.keys(engine === "orca" ? ORCA_SETTINGS : TYPED_SETTINGS)
        .map((key) => ({ key, ...specFor(key, engine, nozzle) })).filter((spec) => !spec.unsupported);
}
