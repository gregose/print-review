// SPDX-License-Identifier: MIT
// Effective slicer settings, read from the config block the slicer writes into its own G-code
// (`; CONFIG_BLOCK_START` ... `; CONFIG_BLOCK_END` for OrcaSlicer and Bambu Studio, `; prusaslicer_config`
// for PrusaSlicer). Raw values are kept; typed values (numbers, percentages, booleans, enums, per-tool
// lists) are derived from them. The G-code is what the printer will run, so it is the observed output;
// job.json profiles and overrides are the requested input.

const MAX_BLOCK_BYTES = 16 * 1024 * 1024;
const MAX_KEYS = 20000;
const MAX_RAW_CHARS = 64 * 1024;
const LINE = /^; ([A-Za-z0-9_][A-Za-z0-9_.\-[\]]{0,127}) = ?(.*)$/;
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const PERCENT = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))%$/;
// Longer values are text: no setting's number or enum is this long, and it keeps the regexes cheap.
const MAX_SCALAR_CHARS = 256;

// Studio's filament_dev_options: a project keeps the preset's entire device list,
// while a single-filament mesh slice writes its first entry.
const FILAMENT_DEV = new Set([
    "filament_dev_ams_drying_ams_limitations", "filament_dev_ams_drying_temperature", "filament_dev_ams_drying_time",
    "filament_dev_ams_drying_heat_distortion_temperature", "filament_dev_chamber_drying_bed_temperature", "filament_dev_chamber_drying_time",
    "filament_dev_drying_softening_temperature", "filament_dev_drying_cooling_temperature",
]);

export function sameDryingValue(key, mesh, project) {
    return FILAMENT_DEV.has(key) && mesh != null && project != null && project.split(/[;,]/, 1)[0] === mesh;
}

const BLOCKS = [
    { format: "config-block", start: "; CONFIG_BLOCK_START", end: "; CONFIG_BLOCK_END" },
    { format: "prusaslicer-config", start: "; prusaslicer_config = begin", end: "; prusaslicer_config = end" },
];

/** Finds and reads the slicer's config block. Returns null when the G-code has none. */
export function readConfigBlock(buffer) {
    for (const block of BLOCKS) {
        const start = buffer.indexOf(block.start);
        if (start < 0) continue;
        const end = buffer.indexOf(block.end, start);
        const stop = end < 0 ? buffer.length : end;
        const truncated = stop - start > MAX_BLOCK_BYTES;
        const text = buffer.subarray(start, Math.min(stop, start + MAX_BLOCK_BYTES)).toString("utf8");
        const entries = new Map();
        let skipped = 0, conflict;
        let malformed = buffer.indexOf(block.start, start + block.start.length) >= 0;
        for (const line of text.split(/\r?\n/)) {
            const m = LINE.exec(line);
            if (!m) {
                if (line.trim() && line.trim() !== block.start) malformed = true;
                continue;
            }
            if (m[1] === "prusaslicer_config") continue;
            if (entries.size >= MAX_KEYS) {
                skipped++;
                continue;
            }
            const [, key, raw] = m;
            if (raw.length > MAX_RAW_CHARS) skipped++;
            if (!entries.has(key)) entries.set(key, raw.slice(0, MAX_RAW_CHARS));
            // OrcaSlicer can write the same coordinate twice (15.000 and 15).
            else if (!sameValue(normalizeValue(key, entries.get(key)), normalizeValue(key, raw))) conflict ??= key;
        }
        return { format: block.format, entries, closed: end >= 0, truncated: truncated || skipped > 0, conflict, malformed };
    }
    return null;
}

// Important settings by group. `aliases` are the PrusaSlicer spellings of the same setting.
// `perTool` settings hold one value per extruder, nozzle or filament as a comma (or `;` for quoted) list.
const GROUPS = {
    printer: [
        { key: "printer_model", type: "text" },
        { key: "printer_variant", type: "text" },
        { key: "nozzle_diameter", unit: "mm", perTool: true },
        { key: "nozzle_type", type: "enum", perTool: true },
        { key: "printable_height", unit: "mm", aliases: ["max_print_height"] },
        { key: "printable_area", type: "text", aliases: ["bed_shape"] },
    ],
    material: [
        { key: "filament_type", type: "enum", perTool: true },
        { key: "filament_map", perTool: true },
        { key: "filament_map_mode", type: "enum" },
        { key: "filament_colour", perTool: true, type: "text" },
        { key: "flush_volumes_matrix", unit: "mm³" },
        { key: "flush_volumes_vector", unit: "mm³" },
        { key: "flush_multiplier", perTool: true },
        { key: "filament_vendor", type: "text", perTool: true },
        { key: "filament_diameter", unit: "mm", perTool: true },
        { key: "filament_density", unit: "g/cm³", perTool: true },
        { key: "filament_flow_ratio", unit: "ratio", perTool: true, aliases: ["extrusion_multiplier"] },
        { key: "filament_max_volumetric_speed", unit: "mm³/s", perTool: true },
        { key: "filament_cost", unit: "currency/kg", perTool: true },
    ],
    plate: [
        { key: "curr_bed_type", type: "enum" },
        { key: "cool_plate_temp", unit: "°C", perTool: true },
        { key: "textured_cool_plate_temp", unit: "°C", perTool: true },
        { key: "eng_plate_temp", unit: "°C", perTool: true },
        { key: "hot_plate_temp", unit: "°C", perTool: true },
        { key: "textured_plate_temp", unit: "°C", perTool: true },
        { key: "supertack_plate_temp", unit: "°C", perTool: true },
    ],
    temperatures: [
        { key: "nozzle_temperature", unit: "°C", perTool: true, aliases: ["temperature"] },
        { key: "nozzle_temperature_initial_layer", unit: "°C", perTool: true, aliases: ["first_layer_temperature"] },
        { key: "chamber_temperatures", unit: "°C", perTool: true, aliases: ["chamber_temperature"] },
    ],
    layers: [
        { key: "layer_height", unit: "mm" },
        { key: "initial_layer_print_height", unit: "mm", aliases: ["first_layer_height"] },
        { key: "wall_loops", unit: "count", aliases: ["perimeters"] },
        { key: "wall_generator", type: "enum", aliases: ["perimeter_generator"] },
        { key: "top_shell_layers", unit: "count", aliases: ["top_solid_layers"] },
        { key: "bottom_shell_layers", unit: "count", aliases: ["bottom_solid_layers"] },
        { key: "top_shell_thickness", unit: "mm", aliases: ["top_solid_min_thickness"] },
        { key: "bottom_shell_thickness", unit: "mm", aliases: ["bottom_solid_min_thickness"] },
        { key: "sparse_infill_density", unit: "%", aliases: ["fill_density"] },
        { key: "sparse_infill_pattern", type: "enum", aliases: ["fill_pattern"] },
        { key: "top_surface_pattern", type: "enum", aliases: ["top_fill_pattern"] },
        { key: "bottom_surface_pattern", type: "enum", aliases: ["bottom_fill_pattern"] },
        { key: "seam_position", type: "enum" },
        { key: "line_width", unit: "mm", aliases: ["extrusion_width"] },
        { key: "outer_wall_line_width", unit: "mm", aliases: ["external_perimeter_extrusion_width"] },
        { key: "inner_wall_line_width", unit: "mm", aliases: ["perimeter_extrusion_width"] },
        { key: "sparse_infill_line_width", unit: "mm", aliases: ["infill_extrusion_width"] },
        { key: "initial_layer_line_width", unit: "mm", aliases: ["first_layer_extrusion_width"] },
    ],
    speedFlow: [
        { key: "outer_wall_speed", unit: "mm/s", perTool: true, aliases: ["external_perimeter_speed"] },
        { key: "inner_wall_speed", unit: "mm/s", perTool: true, aliases: ["perimeter_speed"] },
        { key: "sparse_infill_speed", unit: "mm/s", perTool: true, aliases: ["infill_speed"] },
        { key: "internal_solid_infill_speed", unit: "mm/s", perTool: true, aliases: ["solid_infill_speed"] },
        { key: "top_surface_speed", unit: "mm/s", perTool: true, aliases: ["top_solid_infill_speed"] },
        { key: "initial_layer_speed", unit: "mm/s", perTool: true, aliases: ["first_layer_speed"] },
        { key: "travel_speed", unit: "mm/s", perTool: true },
        { key: "default_acceleration", unit: "mm/s²", perTool: true },
        { key: "outer_wall_acceleration", unit: "mm/s²", perTool: true, aliases: ["external_perimeter_acceleration"] },
        { key: "print_flow_ratio", unit: "ratio" },
    ],
    support: [
        { key: "enable_support", type: "bool", aliases: ["support_material"] },
        { key: "support_type", type: "enum" },
        { key: "support_style", type: "enum", aliases: ["support_material_style"] },
        { key: "support_threshold_angle", unit: "°", aliases: ["support_material_threshold"] },
        { key: "support_on_build_plate_only", type: "bool", aliases: ["support_material_buildplate_only"] },
        { key: "support_top_z_distance", unit: "mm", aliases: ["support_material_contact_distance"] },
        { key: "support_bottom_z_distance", unit: "mm" },
        { key: "support_base_pattern", type: "enum" },
        { key: "support_interface_pattern", type: "enum", aliases: ["support_material_interface_pattern"] },
        { key: "support_interface_top_layers", aliases: ["support_material_interface_layers"] },
        { key: "support_interface_bottom_layers" },
        { key: "support_interface_spacing", unit: "mm", aliases: ["support_material_interface_spacing"] },
        { key: "support_object_xy_distance", unit: "mm", aliases: ["support_material_xy_spacing"] },
        { key: "raft_layers" },
        { key: "support_filament", unit: "tool", note: "0 means the object's own filament", aliases: ["support_material_extruder"] },
        { key: "support_interface_filament", unit: "tool", note: "0 means the object's own filament", aliases: ["support_material_interface_extruder"] },
        { key: "enable_prime_tower", type: "bool", aliases: ["wipe_tower"] },
    ],
    presets: [
        { key: "printer_settings_id", type: "text" },
        { key: "print_settings_id", type: "text" },
        { key: "filament_settings_id", type: "text", perTool: true },
        { key: "inherits_group", type: "text", perTool: true },
        { key: "different_settings_to_system", type: "text", perTool: true },
    ],
};

export const SETTING_GROUPS = Object.keys(GROUPS);
const SPECS = new Map();
for (const [group, specs] of Object.entries(GROUPS)) {
    for (const spec of specs) for (const key of [spec.key, ...(spec.aliases ?? [])]) SPECS.set(key, { ...spec, group });
}
export const specOf = (key) => SPECS.get(key) ?? null;

// Which plate temperature applies for each curr_bed_type (OrcaSlicer and Bambu Studio names).
const PLATE_TEMPS = {
    "cool plate": "cool_plate_temp", "pc plate": "cool_plate_temp", "textured cool plate": "textured_cool_plate_temp",
    "engineering plate": "eng_plate_temp", "high temp plate": "hot_plate_temp", "smooth pei plate": "hot_plate_temp",
    "textured pei plate": "textured_plate_temp", "supertack plate": "supertack_plate_temp",
};
export const plateTemperatureKey = (plate) => PLATE_TEMPS[plate.toLowerCase()];

function splitQuoted(raw) {
    const out = [];
    const re = /"((?:[^"\\]|\\.)*)"\s*(?:;|$)/gy;
    let m;
    let at = 0;
    while (at < raw.length && (m = re.exec(raw))) {
        out.push(m[1]);
        at = re.lastIndex;
    }
    return at === raw.length ? out : null;
}

function scalar(text, spec) {
    const t = text.trim();
    if (t === "") return { type: "empty", value: null };
    if (spec?.type === "text" || spec?.type === "enum") return { type: spec.type, value: t };
    if (t.length > MAX_SCALAR_CHARS) return { type: "text", value: t };
    if (NUMBER.test(t)) {
        const n = Number(t);
        if (spec?.type === "bool" && (n === 0 || n === 1)) return { type: "bool", value: n === 1 };
        return { type: "number", value: n };
    }
    const pct = PERCENT.exec(t);
    if (pct) return { type: "percent", value: Number(pct[1]) };
    if (spec?.type === "bool" && /^(true|false)$/i.test(t)) return { type: "bool", value: /^true$/i.test(t) };
    return { type: /^[A-Za-z][A-Za-z0-9_ +-]{0,63}$/.test(t) ? "enum" : "text", value: t };
}

/**
 * Typed view of one raw config value: { raw, type, value, unit? }. Lists (comma separated, or `;`
 * separated quoted strings) are `type: "list"` with typed `value` items; `itemType` names their type.
 */
export function normalizeValue(key, raw) {
    const spec = specOf(key);
    const text = String(raw ?? "");
    const out = { raw: text };
    const trimmed = text.trim();
    if (key === "filament_colour") return { ...out, type: "list", itemType: "text", value: trimmed.split(/[;,]/).map((v) => v.trim().toUpperCase()) };
    let parsed;
    if (trimmed.startsWith("\"")) {
        const items = splitQuoted(trimmed);
        if (items && items.length > 1) parsed = { type: "list", itemType: "text", value: items };
        else if (items && items.length === 1) parsed = { type: spec?.type === "enum" ? "enum" : "text", value: items[0] };
    }
    if (!parsed && spec?.type !== "text" && trimmed.includes(",") && trimmed.length <= MAX_SCALAR_CHARS * 16) {
        const parts = trimmed.split(",").map((p) => scalar(p, spec));
        const types = new Set(parts.map((p) => p.type));
        if (types.size === 1 && (types.has("number") || types.has("percent") || types.has("bool") || (spec?.perTool && types.has("enum")))) {
            parsed = { type: "list", itemType: [...types][0], value: parts.map((p) => p.value) };
        }
    }
    if (!parsed) parsed = scalar(trimmed, spec);
    Object.assign(out, parsed);
    const unit = parsed.type === "percent" || parsed.itemType === "percent" ? "%" : spec?.unit;
    if (unit && ["number", "percent", "list"].includes(parsed.type) && unit !== "count") out.unit = unit;
    if (spec?.note) out.note = spec.note;
    return out;
}

const close = (a, b) => a === b || (typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)));

/** True when two normalized values mean the same thing (0.2 and 0.20; 15% and 15%). */
export function sameValue(a, b) {
    if (!a || !b) return false;
    if (a.type === "list" || b.type === "list") {
        if (((a.itemType ?? a.type) === "percent") !== ((b.itemType ?? b.type) === "percent")) return false;
        const av = a.type === "list" ? a.value : [a.value];
        const bv = b.type === "list" ? b.value : [b.value];
        // A single value given for a per-tool list applies to every tool.
        if (av.length === 1 && bv.length >= 1) return bv.every((v) => close(av[0], v));
        if (bv.length === 1 && av.length >= 1) return av.every((v) => close(bv[0], v));
        return av.length === bv.length && av.every((v, i) => close(v, bv[i]));
    }
    if (a.type === "percent" || b.type === "percent") return a.type === b.type && close(a.value, b.value);
    return close(a.value, b.value);
}

/** The requested override as text the way the slicer would read it (job.json may hold strings, numbers or lists). */
export function requestedText(value) {
    if (Array.isArray(value)) return value.map(requestedText).join(",");
    if (typeof value === "boolean") return value ? "1" : "0";
    return String(value);
}

/** inherits_group lists the system preset of the process, then each filament, then the printer. */
export function inheritsGroup(raw, filamentCount) {
    if (raw === undefined) return null;
    const items = splitQuoted(raw.trim()) ?? raw.split(";").map((s) => s.trim().replace(/^"|"$/g, ""));
    if (items.length < 2) return null;
    const n = filamentCount ?? items.length - 2;
    if (items.length !== n + 2) return { raw, process: null, filaments: null, machine: null, note: "inherits_group does not have one entry per profile" };
    return { process: items[0] || null, filaments: items.slice(1, -1).map((s) => s || null), machine: items[items.length - 1] || null };
}

export function settingSource(key, overrides, buildPlate) {
    if (key === "curr_bed_type" && buildPlate) return "project";
    return Object.hasOwn(overrides, key) ? "override" : "preset";
}

/** Effective important settings per group, the derived bed temperature and the important fields the config lacks. */
export function effectiveSettings(entries, overrides = {}, buildPlate) {
    const groups = {};
    const unavailable = [];
    for (const [group, specs] of Object.entries(GROUPS)) {
        const out = {};
        for (const spec of specs) {
            const key = [spec.key, ...(spec.aliases ?? [])].find((k) => entries.has(k));
            if (!key) {
                unavailable.push({ group, key: spec.key, reason: "not in the G-code config block" });
                continue;
            }
            const value = normalizeValue(key, entries.get(key));
            value.source = settingSource(key, overrides, buildPlate);
            out[key] = value;
        }
        groups[group] = out;
    }
    const bedType = entries.get("curr_bed_type");
    let bedTemperature;
    if (bedType === undefined) {
        bedTemperature = { status: "unavailable", reason: "the G-code config has no curr_bed_type" };
    } else {
        const plate = bedType.trim().replace(/^"|"$/g, "");
        const key = plateTemperatureKey(plate);
        if (!key) bedTemperature = { status: "unavailable", plate, reason: `no known plate temperature setting for "${plate}"` };
        else if (!entries.has(key)) bedTemperature = { status: "unavailable", plate, reason: `${key} is not in the G-code config` };
        else bedTemperature = { status: "available", plate, from: key, ...normalizeValue(key, entries.get(key)) };
    }
    return { groups, derived: { bedTemperature }, unavailable };
}

/** Requested overrides compared with the values in the G-code config. */
export function checkOverrides(entries, overrides) {
    const out = [];
    for (const [key, requested] of Object.entries(overrides ?? {})) {
        const want = normalizeValue(key, requestedText(requested));
        if (!entries.has(key)) {
            out.push({ key, requested: want.raw, status: "unavailable", reason: "the G-code config does not contain this key" });
            continue;
        }
        const got = normalizeValue(key, entries.get(key));
        out.push({ key, requested: want.raw, effective: got.raw, status: sameValue(want, got) ? "match" : "mismatch" });
    }
    return out;
}

const profileName = (p) => (p && typeof p === "object" ? { name: p.name ?? null, inherits: p.inherits ?? null,
    ...(p.local && { local: { name: p.local.name, presetId: p.local.presetId } }) } : null);

/**
 * Requested presets (job.json profiles) against those the G-code says were used. A G-code `*_settings_id`
 * names the preset passed to the slicer; inherits_group names the system preset it was derived from.
 */
export function checkPresets(entries, profiles) {
    const filaments = Array.isArray(profiles?.filaments) ? profiles.filaments : [];
    const group = inheritsGroup(entries.get("inherits_group"), filaments.length || undefined);
    const filamentIds = entries.has("filament_settings_id") ? normalizeValue("filament_settings_id", entries.get("filament_settings_id")) : null;
    const ids = filamentIds ? (filamentIds.type === "list" ? filamentIds.value : [filamentIds.value]) : [];
    const one = (requested, settingsId, inherits) => {
        const req = profileName(requested);
        const observed = { settingsId: settingsId ?? null, inherits: inherits ?? null };
        const checks = [];
        if (!req) return { requested: null, observed, status: "unavailable", reason: "job.json does not record this profile" };
        if (settingsId === undefined || settingsId === null) checks.push("unavailable");
        else checks.push(settingsId === req.name ? "match" : "mismatch");
        // The system preset is checked when the G-code names it; Bambu writes "" when the preset is a system one.
        if (inherits) checks.push(inherits === req.inherits || inherits === req.name ? "match" : "mismatch");
        const status = checks.includes("mismatch") ? "mismatch" : checks.includes("unavailable") ? "unavailable" : "match";
        return { requested: req, observed, status };
    };
    const strip = (v) => (v === undefined ? undefined : v.trim().replace(/^"|"$/g, ""));
    return {
        machine: one(profiles?.machine, strip(entries.get("printer_settings_id")), group?.machine),
        process: one(profiles?.process, strip(entries.get("print_settings_id")), group?.process),
        filaments: (filaments.length ? filaments : ids.map(() => null)).map((f, i) => one(f, ids[i], group?.filaments?.[i])),
        inheritsGroup: group,
    };
}
