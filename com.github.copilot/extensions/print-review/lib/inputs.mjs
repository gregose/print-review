// SPDX-License-Identifier: MIT
// Readable inputs for both the unparsed catalogue and the comparison report.
import { boundedData } from "./toolpath.mjs";
import { checkPresets, normalizeValue, requestedText, sameValue, specOf } from "./settings.mjs";

export const KEY_SETTINGS = [
    ["layer_height", "Layer height"], ["initial_layer_print_height", "First layer height"], ["wall_loops", "Walls"],
    ["sparse_infill_density", "Infill"], ["sparse_infill_pattern", "Infill pattern"], ["top_shell_layers", "Top layers"],
    ["bottom_shell_layers", "Bottom layers"], ["nozzle_diameter", "Nozzle"], ["nozzle_temperature", "Nozzle temperature"],
    ["curr_bed_type", "Plate"], ["enable_support", "Supports"], ["filament_type", "Material"],
];
const SETTING_LABELS = new Map(KEY_SETTINGS);
const BOOKKEEPING = new Set(["different_settings_to_system", "inherits", "inherits_group", "print_settings_id",
    "printer_settings_id", "filament_settings_id", "compatible_printers", "compatible_prints", "setting_id", "name", "version"]);
export const isBookkeeping = (key) => BOOKKEEPING.has(key) || specOf(key)?.group === "presets";

export function settingLabel(key) {
    if (SETTING_LABELS.has(key)) return SETTING_LABELS.get(key);
    const words = String(key).replace(/_/g, " ").trim();
    return words.charAt(0).toUpperCase() + words.slice(1);
}

const text = (v) => typeof v === "string" && v.trim() ? v.trim() : null;
const wrapper = (name) => typeof name === "string" && /^print-review (machine|process|filament \d+)$/.test(name);
const presetName = (name, inherits) => wrapper(name) ? text(inherits) : text(name) ?? text(inherits);

export function presetRows(job, checked) {
    if (!checked && !job.profiles) return [];
    const { machine, process, filaments } = checked ?? checkPresets(new Map(), job.profiles);
    const row = (what, { requested, observed, status }) => {
        // The runner's settings ID identifies a wrapper, not the preset selected by the user.
        const inherited = observed.inherits || (wrapper(observed.settingsId) && observed.settingsId === requested?.name ? requested.inherits : null);
        return { what, requested: presetName(requested?.name, requested?.inherits), used: presetName(observed.settingsId, inherited),
            status, requestedId: requested?.name ?? null, usedId: observed.settingsId };
    };
    return [row("Printer", machine), row("Process", process),
        ...filaments.map((p, i) => row(filaments.length > 1 ? `Filament ${i + 1}` : "Filament", p))];
}

export function slicePreset(job) {
    const proc = job?.profiles?.process;
    const preset = presetName(proc?.name, proc?.inherits);
    return preset ? preset.replace(/@.*$/, "").trim() || preset : null;
}

/** How a slice's placement turned the model, for its name: "rotated X 30°", "face (0, 1, 0) down", or null. */
export function poseLabel(placement) {
    if (!placement || typeof placement !== "object") return null;
    const n = (v) => Number(Number(v).toFixed(3));
    const parts = [];
    if (Array.isArray(placement.faceNormal) && placement.faceNormal.length === 3 && placement.faceNormal.every(Number.isFinite)) {
        parts.push(`face (${placement.faceNormal.map(n).join(", ")}) down`);
    }
    const turns = [["X", placement.rotateXDeg], ["Y", placement.rotateYDeg], ["Z", placement.rotateZDeg]]
        .filter(([, v]) => Number.isFinite(v) && n(v) !== 0).map(([axis, v]) => `${axis} ${n(v)}°`);
    if (turns.length) parts.push(`${parts.length ? "turned" : "rotated"} ${turns.join(", ")}`);
    return parts.length ? parts.join(", ") : null;
}

export function overrideLabel(overrides) {
    const entries = Object.entries(overrides);
    const shown = entries.slice(0, 3).map(([k, v]) => `${settingLabel(k)} ${typeof v === "object" ? JSON.stringify(v) : v}`);
    return shown.length ? `${shown.join(", ")}${entries.length > 3 ? ` +${entries.length - 3}` : ""}` : null;
}

const mm = (v) => Number.isFinite(v) ? String(Number(v.toFixed(3))) : "?";
const dims = (values) => values.map(mm).join(" × ");

/** A Region's label from its shape: "Print Z 5–10 mm", "Box 20 × 12 × 4 mm" or "STL mask · Rib · 18 × 7 × 5 mm". */
export function regionLabel(m) {
    const t = m?.target;
    if (!t) return null;
    if (t.shape === "height") return `Print Z ${mm(t.fromMm)}–${mm(t.toMm)} mm`;
    if (t.shape === "mesh") {
        const name = text(t.file?.label)?.split(/[\\/]/).pop().replace(/\.stl$/i, "");
        const size = Array.isArray(m.mask?.sizeMm) && `${dims(m.mask.sizeMm)} mm`;
        return ["STL mask", name, size].filter(Boolean).join(" · ");
    }
    if (t.shape === "box" && Array.isArray(t.sizeMm)) return `Box ${dims(t.sizeMm)} mm`;
    if (t.shape === "cylinder") return `Cylinder Ø${mm(2 * t.radiusMm)} × ${mm(t.lengthMm)} mm`;
    if (t.shape === "sphere") return `Sphere Ø${mm(2 * t.radiusMm)} mm`;
    return null;
}

export function sliceInputs(job, checked) {
    const model = Array.isArray(job.inputs) && job.inputs.find((m) => m && (!m.role || m.role === "model"));
    const presets = presetRows(job, checked).map((p) => p.requested ?? p.used);
    const overrides = job.overrides && typeof job.overrides === "object" && !Array.isArray(job.overrides);
    const m = job.modifiers?.[0];
    const center = job.placement?.center;
    const xy = Array.isArray(center) && center.length === 2 && center.every(Number.isFinite) ? `X${center[0]} Y${center[1]} mm` : null;
    const matrix = job.placement?.modelToBed;
    const flat = Array.isArray(matrix) ? matrix.flat() : [];
    const upright = flat.length === 16 && flat.every((v, i) => i % 4 === 3 || Math.abs(v - (i % 5 === 0 ? 1 : 0)) < 1e-6);
    const pose = poseLabel(job.placement) ?? (upright ? "Upright" : null);
    return boundedData({
        version: text(model?.label)?.split(/[\\/]/).pop() ?? null, sha256: text(model?.sha256), sliceId: text(job.sliceId),
        engine: [text(job.engine?.name), text(job.engine?.version)].filter(Boolean).join(" ") || null,
        printer: presets[0] ?? null, process: presets[1] ?? null, filaments: presets.slice(2),
        profile: (overrides && overrideLabel(job.overrides)) || slicePreset(job),
        overrides: overrides ? job.overrides : null,
        placement: [pose, xy].filter(Boolean).join(" · ") || null,
        modelToBed: flat.length === 16 && flat.every(Number.isFinite) ? flat : null,
        region: regionLabel(m), operation: text(m?.kind), localSettings: m?.requested ?? {},
        centerMm: Array.isArray(m?.target?.centerMm) ? m.target.centerMm : null,
        axis: Array.isArray(m?.target?.axis) ? m.target.axis : null,
        local: m?.kind === "settings" ? overrideLabel(m.requested ?? {}) : text(m?.kind)?.replace("_", " ") ?? null,
    });
}

const dimensions = { model: "geometry", "machine preset": "printer", "process preset": "process",
    "filament presets": "filaments", "profile source": "preset source", overrides: "global settings" };

function differentRequest({ key, baseline, candidate }) {
    return baseline == null || candidate == null ||
        !sameValue(normalizeValue(key, requestedText(baseline)), normalizeValue(key, requestedText(candidate)));
}

function requestsBetween(a = {}, b = {}) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])]
        .map((key) => ({ key, baseline: Object.hasOwn(a, key) ? a[key] : null, candidate: Object.hasOwn(b, key) ? b[key] : null }))
        .filter(differentRequest);
}

function requestLabel({ key, baseline, candidate }) {
    const value = (v) => v == null ? "Preset" : boundedData(requestedText(v));
    return `${settingLabel(key).toLowerCase()} ${value(baseline)} → ${value(candidate)}`;
}

// Check all keys before the bounded setting list is shortened for display. A modifier is
// reported in requestedChanges too, but it is never a global override.
export function comparisonInputs(sides, checks, settings, modifiers, designControlled) {
    const { a, b } = sides;
    const changed = new Set(), unknown = new Set();
    for (const { name, status } of checks) {
        const dimension = dimensions[name] ?? name;
        if (status === "different" && !["effective settings", "local settings"].includes(name)) changed.add(dimension);
        if (status === "unavailable" || status === "unverified") unknown.add(dimension);
    }
    const requests = settings.requestedChanges.filter((r) => r.key !== "modifiers" && differentRequest(r));
    const keys = new Set(requests.map((r) => r.key));
    if (!a.overrides || !b.overrides) unknown.add("global settings");
    else if (keys.size) changed.add("global settings");
    if (settings.status === "unavailable") unknown.add("effective settings");
    if (settings.changes.some(({ key, requested }) => !isBookkeeping(key) && (!keys.has(key) || unknown.has("global settings")) && requested !== true)) {
        changed.add("effective settings");
    }
    if (modifiers.some((m) => ["added", "removed"].includes(m.change))) changed.add("region");
    if ((a.operation ?? null) !== (b.operation ?? null)) changed.add("local operation");
    const local = requestsBetween(a.localSettings, b.localSettings);
    if (local.length || (a.operation === "settings" && b.operation === "settings" && modifiers.some((m) => m.change === "changed"))) {
        changed.add("local settings");
    }
    const names = [...changed].map((name) => {
        if (name === "placement") {
            const reason = checks.find((c) => c.name === "placement").reason;
            if (reason === "model orientation differs") return "orientation";
            if (reason === "model position on the bed differs") return "bed position";
        }
        if (name === "global settings" && requests.length === 1) return `global ${requestLabel(requests[0])}`;
        if (name === "local settings" && !changed.has("region") && a.region && local.length === 1) {
            return `${a.region} · Local ${requestLabel(local[0])}`;
        }
        if (name === "local operation") return `${a.operation?.replace("_", " ") ?? "None"} → ${b.operation?.replace("_", " ") ?? "None"}`;
        return name;
    });
    const summary = designControlled ? "Geometry changed, settings controlled" : names.join(" + ");
    return { sides, changedInputs: [...changed], unknownInputs: [...unknown], changeLabel: summary.charAt(0).toUpperCase() + summary.slice(1) };
}

// Older scenes keep checks and a short list of effective changes, but not the requested values.
export function restoredInputs(sides, detail) {
    const requestedChanges = requestsBetween(sides.a.overrides ?? {}, sides.b.overrides ?? {});
    const checks = detail.checks ?? [...(detail.differs ?? []).map((name) => ({ name, status: "different" })),
        ...(detail.unverified ?? []).map((name) => ({ name, status: "unverified" }))];
    return comparisonInputs(sides, checks, { requestedChanges, changes: detail.changes ?? [] },
        detail.modifiers ?? [], detail.designControlled);
}
