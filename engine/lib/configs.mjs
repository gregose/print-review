// SPDX-License-Identifier: AGPL-3.0-or-later
// Builds the engine's { machine, process, filaments } for one filament from the profile set's flattened system
// presets, optionally overlaid with a reference project's config (a .gcode.3mf's project_settings.config).
// A reference from a newer Orca can carry more extruder variants than the engine's presets; per-variant
// values are remapped by (extruder id, variant name) onto the engine's slots.

import { flattenPreset } from "./profiles.mjs";

// Keys that define the slot layout: always the engine's own.
const LAYOUT = new Set([
    "printer_extruder_variant", "printer_extruder_id", "print_extruder_variant", "print_extruder_id",
    "extruder_variant_list", "filament_extruder_variant", "filament_self_index",
    "name", "from", "type", "inherits", "version",
    "print_settings_id", "printer_settings_id", "filament_settings_id",
    "compatible_printers", "compatible_printers_condition", "compatible_prints", "compatible_prints_condition",
]);

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function slotMap(engVariants, engIds, refVariants, refIds) {
    return engVariants.map((v, i) => {
        const j = refVariants.findIndex((rv, k) => rv === v && (engIds ? refIds[k] === engIds[i] : true));
        return j;
    });
}

function remapBlocks(ref, eng, map, refSlots, engSlots) {
    const k = ref.length / refSlots;
    if (!Number.isInteger(k) || eng.length !== k * engSlots) return null;
    const out = [...eng];
    let mapped = 0;
    map.forEach((j, i) => {
        if (j < 0) return;
        for (let b = 0; b < k; b++) out[i * k + b] = ref[j * k + b];
        mapped++;
    });
    return mapped ? out : null;
}

function overlayPerVariant(base, ref, slots, report, type) {
    const out = { ...base };
    for (const key of Object.keys(base)) {
        if (LAYOUT.has(key) || !(key in ref) || same(base[key], ref[key])) continue;
        const r = ref[key], e = base[key];
        let value = null;
        let how = "taken";
        if (typeof r === "string" && typeof e === "string") value = r;
        else if (Array.isArray(r) && Array.isArray(e)) {
            if (slots && slots.refSlots !== slots.engSlots && r.length % slots.refSlots === 0) {
                value = remapBlocks(r, e, slots.map, slots.refSlots, slots.engSlots);
                how = "remapped";
            }
            if (!value && r.length === e.length) { value = r; how = "taken"; }
            if (!value && r.length && r.every((x) => x === r[0])) { value = e.map(() => r[0]); how = "filled"; }
        } else if (Array.isArray(r) && typeof e === "string" && slots && r.length === slots.refSlots && slots.used >= 0) {
            value = r[slots.used];
            how = "collapsed";
        }
        if (value) {
            out[key] = value;
            report[how].push(`${type}.${key}`);
        } else report.unmapped.push(`${type}.${key}`);
    }
    return out;
}

function overlayFilament(base, ref, filamentIndex, report, usedVariant) {
    const refSelf = ref.filament_self_index ?? [];
    const refVariants = ref.filament_extruder_variant ?? [];
    const refSlotIdx = refSelf.map((s, i) => [s, i]).filter(([s]) => Number(s) === filamentIndex + 1).map(([, i]) => i);
    const engVariants = base.filament_extruder_variant ?? [];
    const map = engVariants.map((v) => refSlotIdx.find((i) => refVariants[i] === v) ?? -1);
    const nFilaments = (ref.filament_settings_id ?? []).length;
    const usedSlot = refSlotIdx.find((i) => refVariants[i] === usedVariant) ?? refSlotIdx[0] ?? -1;
    const out = { ...base };
    for (const key of Object.keys(base)) {
        if (LAYOUT.has(key) || !(key in ref)) continue;
        const r = ref[key], e = base[key];
        let value = null;
        let how = "taken";
        if (typeof r === "string") value = typeof e === "string" ? r : [r];
        else if (Array.isArray(r) && Array.isArray(e)) {
            if (r.length === refSelf.length && e.length === engVariants.length && map.some((j) => j >= 0)) {
                value = map.map((j, i) => (j >= 0 ? r[j] : e[i]));
                how = "remapped";
            } else if (r.length === nFilaments && e.length === 1) value = [r[filamentIndex]];
            else if (r.length === nFilaments && e.length === engVariants.length) value = e.map(() => r[filamentIndex]);
            else if (r.length === refSelf.length && e.length === 1 && usedSlot >= 0) { value = [r[usedSlot]]; how = "collapsed"; }
            else if (r.length === e.length) value = r;
        }
        if (value === null) report.unmapped.push(`filament.${key}`);
        else if (!same(value, e)) {
            out[key] = value;
            report[how].push(`filament.${key}`);
        }
    }
    return out;
}

/**
 * presets: { machine, process, filament } names in the BBL vendor (or other vendorId).
 * reference: a flat project config, or null. filamentIndex: the reference filament (0-based) to use.
 * processOverrides: keys to take from the reference even in the system mode (the project's own edits).
 */
export function buildConfigs(set, {
    vendorId = "BBL", presets, reference = null, filamentIndex = 0, mode = "reference",
    usedExtruder = "1", usedVariant = "Direct Drive Standard",
}) {
    const machine = flattenPreset(set, vendorId, "machine", presets.machine);
    const process = flattenPreset(set, vendorId, "process", presets.process);
    const filament = flattenPreset(set, vendorId, "filament", presets.filament);
    const report = { mode, taken: [], remapped: [], filled: [], collapsed: [], unmapped: [], ignored: [] };
    if (!reference) return { configs: { machine, process, filaments: [filament] }, report };

    if (mode === "system") {
        const edited = String(reference.different_settings_to_system?.[0] ?? "").split(";").filter(Boolean);
        const p = { ...process };
        for (const k of edited) {
            if (k in p) { p[k] = reference[k]; report.taken.push(`process.${k}`); } else report.ignored.push(k);
        }
        return { configs: { machine, process: p, filaments: [filament] }, report };
    }

    const machineSlots = {
        map: slotMap(machine.printer_extruder_variant, machine.printer_extruder_id, reference.printer_extruder_variant ?? [], reference.printer_extruder_id ?? []),
        refSlots: (reference.printer_extruder_variant ?? []).length || 1,
        engSlots: machine.printer_extruder_variant?.length || 1,
    };
    const processSlots = {
        map: slotMap(process.print_extruder_variant, process.print_extruder_id, reference.print_extruder_variant ?? [], reference.print_extruder_id ?? []),
        refSlots: (reference.print_extruder_variant ?? []).length || 1,
        engSlots: process.print_extruder_variant?.length || 1,
    };
    const usedSlot = (variants, ids) => (variants ?? []).findIndex((v, i) => v === usedVariant && ids?.[i] === usedExtruder);
    machineSlots.used = usedSlot(reference.printer_extruder_variant, reference.printer_extruder_id);
    processSlots.used = usedSlot(reference.print_extruder_variant, reference.print_extruder_id);
    const m = overlayPerVariant(machine, reference, machineSlots, report, "machine");
    const p = overlayPerVariant(process, reference, processSlots, report, "process");
    const f = overlayFilament(filament, reference, filamentIndex, report, usedVariant);
    const known = new Set([...Object.keys(machine), ...Object.keys(process), ...Object.keys(filament)]);
    report.ignored = Object.keys(reference).filter((k) => !known.has(k));
    return { configs: { machine: m, process: p, filaments: [f] }, report };
}
