// SPDX-License-Identifier: MIT
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { bedFromPrintableArea, placedBounds, fitsPolygon } from "../orca/project.mjs";
import { checkFilamentIndexes } from "../typed-settings.mjs";
import { plateTemperatureKey } from "../settings.mjs";

export const PROJECT_KEYS = new Set(["curr_bed_type", "model_filament", "filament_map", "filament_map_mode",
    "filament_colour", "wipe_tower_x", "wipe_tower_y", "flush_volumes_matrix", "flush_volumes_vector", "flush_multiplier"]);

const invalid = (message) => { throw new CanvasError("invalid_input", message); };

export function materialSizes({ machine, filaments }) {
    const count = filaments.length;
    const nozzles = machine.extruders || 1;
    return { filament_map: count, filament_colour: count, flush_multiplier: nozzles,
        flush_volumes_matrix: count * count * nozzles, flush_volumes_vector: count * 2 * nozzles };
}

export function validateMaterials({ machine, filaments }, overrides) {
    const count = filaments.length;
    const nozzles = machine.extruders || 1;
    checkFilamentIndexes(overrides, count);
    for (const [key, size] of Object.entries(materialSizes({ machine, filaments }))) {
        if (overrides[key] !== undefined && overrides[key].split(",").length !== size) invalid(`overrides.${key} requires ${size} entries`);
    }
    if (overrides.filament_map?.split(",").some((v) => Number(v) > nozzles)) {
        invalid(`overrides.filament_map must name a nozzle from 1 to ${nozzles}`);
    }
    if (overrides.filament_map_mode === "Manual" && !overrides.filament_map) invalid("Manual mapping requires filament_map");
    if (overrides.filament_map && overrides.filament_map_mode && overrides.filament_map_mode !== "Manual") {
        invalid("An explicit filament_map requires Manual mapping");
    }
    if ((overrides.wipe_tower_x === undefined) !== (overrides.wipe_tower_y === undefined)) invalid("Specify both wipe_tower_x and wipe_tower_y");
    if (count > 1) {
        const key = plateTemperatureKey(overrides.curr_bed_type ?? "");
        filaments.forEach((f, i) => {
            const temps = overrides[key]?.split(",");
            const temp = temps?.[i] ?? temps?.[0] ?? f._config[key];
            if (key && Number(temp) === 0) invalid(`Filament ${i + 1} (${f.name}) does not support ${overrides.curr_bed_type}`);
        });
        for (const [name, text] of Object.entries(overrides)) {
            if (PROJECT_KEYS.has(name) || !filaments.some((f) => Object.hasOwn(f._config, name))) continue;
            if (![1, count].includes(text.split(",").length)) invalid(`overrides.${name} requires a shared value or ${count} filament values`);
        }
    }
}

// The tower's final depth and brim are slicer outputs. Choose an interior position clear of
// the model on the common bed; the slicer must still accept the complete generated plate.
export function jobMaterials({ presets, overrides, model, placement, bed }) {
    const { machine, filaments, process } = presets;
    if (filaments.length === 1) return overrides;
    const values = { ...overrides };
    if (values.filament_map) values.filament_map_mode ??= "Manual";
    if ((values.enable_prime_tower ?? process._config.enable_prime_tower) !== "1") return values;
    const areas = [bed];
    const raw = machine._config.extruder_printable_area;
    if (raw) for (const polygon of Array.isArray(raw) ? raw : raw.split("#")) {
        if (polygon) areas.push(bedFromPrintableArea(polygon));
    }
    const [left, bottom] = [0, 1].map((i) => Math.max(...areas.map((a) => a.min[i])));
    const [right, top] = [0, 1].map((i) => Math.min(...areas.map((a) => a.max[i])));
    const width = Number(values.prime_tower_width ?? process._config.prime_tower_width);
    if (!(width > 0)) return values;
    const bounds = placedBounds(model.positions, placement.modelToBed);
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const exclusions = [machine._config.bed_exclude_area, machine._config.wrapping_exclude_area]
        .filter((v) => v?.length).map(bedFromPrintableArea);
    const explicit = values.wipe_tower_x !== undefined;
    const xs = explicit ? [Number(values.wipe_tower_x)] : [left + (right - left - width) / 4, right - (right - left - width) / 4 - width];
    const ys = explicit ? [Number(values.wipe_tower_y)] : [top - (top - bottom + width) / 4, bottom + (top - bottom - width) / 4];
    for (const y of ys) for (const x of xs) {
        if (x < left || x + width > right || y < bottom || y >= top) continue;
        const depth = explicit ? 0 : width;
        if (y + depth > top || [bounds, ...exclusions].some(({ min, max }) =>
            x + width >= min[0] && x <= max[0] && y + depth >= min[1] && y <= max[1])) continue;
        const corners = [x, y, 0, x + width, y, 0, x, y + depth, 0, x + width, y, 0, x + width, y + depth, 0, x, y + depth, 0];
        if (areas.some((a) => a.polygon && !fitsPolygon(corners, identity, a.polygon))) continue;
        return { ...values, wipe_tower_x: String(x), wipe_tower_y: String(y) };
    }
    invalid("Prime tower needs a clear position on the common printable area. Set wipe_tower_x and wipe_tower_y.");
}
