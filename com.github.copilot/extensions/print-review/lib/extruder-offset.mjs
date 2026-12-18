// SPDX-License-Identifier: MIT
// A slicer writes G-code coordinates as the bed position minus the extruder's XY offset (the printer profile's
// extruder_offset, listed per extruder in the G-code's own config block). The G-code is on the bed where the
// placement put the model, shifted by that offset, so bed = G-code + offset.

const ENTRY = /^\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*x\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*$/i;

const MAX_EXTRUDERS = 64;
const MAX_OFFSET_MM = 1000;

/** The per-extruder [x, y] offsets of a config block's extruder_offset ("0x2" or "0x0,0x0"), or null when absent or unreadable. */
export function parseExtruderOffsets(text) {
    if (typeof text !== "string" || !text.trim() || text.length > 4096) return null;
    const parts = text.split(/[,;]/);
    if (parts.length > MAX_EXTRUDERS) return null;
    const out = [];
    for (const part of parts) {
        const m = ENTRY.exec(part);
        if (!m) return null;
        const offset = [Number(m[1]), Number(m[2])];
        if (!offset.every((v) => Number.isFinite(v) && Math.abs(v) <= MAX_OFFSET_MM)) return null;
        out.push(offset);
    }
    return out;
}

/** The extruder a tool prints with: the profile's filament_map (1-based extruder per filament), else the tool itself. */
export function extruderOf(tool, count, filamentMap) {
    if (count === 1) return 0;
    const mapped = filamentMap?.[tool];
    if (Number.isInteger(mapped) && mapped >= 1 && mapped <= count) return mapped - 1;
    return tool < count ? tool : 0;
}

export function offsetProblem(tp) {
    if (!tp.config.extruder_offset) return;
    const offsets = parseExtruderOffsets(tp.config.extruder_offset);
    if (!offsets) return "Extruder offset unavailable";
    if (offsets.every(([x, y]) => x === offsets[0][0] && y === offsets[0][1])) return;
    if (!tp.config.filament_map && tp.usedTools.length === 1 && tp.usedTools[0] < offsets.length) return;
    const map = String(tp.config.filament_map ?? "").split(/[,;]/).map(Number);
    if (tp.usedTools.some((i) => !Number.isInteger(map[i]) || map[i] < 1 || map[i] > offsets.length)) {
        return "Extruder offsets differ and the filament map is missing or incomplete";
    }
}

/**
 * The XY offset between the G-code and the bed for a parsed toolpath: [0, 0] when the config has none, and
 * `differs` when a single translation cannot represent the offsets of all extruding tools.
 */
export function gcodeBedOffset(tp) {
    const offsets = parseExtruderOffsets(tp.config?.extruder_offset);
    if (!offsets) return { offset: [0, 0], differs: false };
    const map = String(tp.config.filament_map ?? "").split(/[,;]/).map((v) => (v.trim() === "" ? NaN : Number(v)));
    const used = tp.usedTools?.length ? tp.usedTools : [0];
    const each = used.map((tool) => offsets[extruderOf(tool, offsets.length, map)]);
    const differs = each.some((o) => o[0] !== each[0][0] || o[1] !== each[0][1]);
    return { offset: [each[0][0], each[0][1]], differs };
}

// Adjacent moves share a point in the packed G-code. Translate both ends with
// the move's own offset, never the next tool's, even at a tool change.
export function toolOffsets(tp) {
    const offsets = parseExtruderOffsets(tp.config.extruder_offset);
    if (!offsets) return null;
    const map = String(tp.config.filament_map ?? "").split(/[,;]/).map(Number);
    return Array.from({ length: Math.max(...tp.usedTools, 0) + 1 }, (_, i) => offsets[extruderOf(i, offsets.length, map)]);
}

export function moveXY(tp, i) {
    const k = 3 * i, p = tp.pts;
    const shift = tp.shifts?.[tp.tools[i]];
    const x = shift?.[0] ?? 0, y = shift?.[1] ?? 0;
    return [p[k] + x, p[k + 1] + y, p[k + 3] + x, p[k + 4] + y];
}

/** The row-major 4 x 4 translation by [x, y] in the XY plane. */
export const translationXY = ([x, y]) => [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, 0, 0, 0, 0, 1];
