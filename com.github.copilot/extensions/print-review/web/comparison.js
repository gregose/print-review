// SPDX-License-Identifier: MIT
// What the Compare list and a comparison's inspector say about its two sides, in the parts a Toolpath is
// made of: Version, Placement, Slice profile and Local modifier. Kept free of the DOM so the rules can be
// tested on their own.
import { CHECK_FAMILIES, checkFamily, regionCaption } from "./review.js";

const titleCase = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const fmt = (value, digits = 2) => Number.isFinite(value) ? Number(value.toFixed(digits)).toString() : String(value);
export const KEY_SETTINGS = [
    ["layer_height", "Layer height"], ["initial_layer_print_height", "First layer height"], ["wall_loops", "Walls"],
    ["sparse_infill_density", "Infill"], ["sparse_infill_pattern", "Infill pattern"], ["top_shell_layers", "Top layers"],
    ["bottom_shell_layers", "Bottom layers"], ["nozzle_diameter", "Nozzle"], ["nozzle_temperature", "Nozzle temperature"],
    ["curr_bed_type", "Plate"], ["enable_support", "Supports"], ["filament_type", "Material"],
    ["wall_generator", "Wall generator"], ["support_type", "Support type"],
];
const labels = new Map(KEY_SETTINGS);
export const settingName = (key) => labels.get(key) ?? titleCase(key.replaceAll("_", " ").trim());

export function settingValue(key, value) {
    if (value == null) return "Not recorded";
    if (Array.isArray(value)) return value.map((v) => settingValue(key, v)).join(", ");
    if (typeof value === "object") return JSON.stringify(value);
    const text = String(value);
    if (key === "enable_support" || key === "enable_prime_tower") {
        if (/^(1|true|on)$/i.test(text)) return "On";
        if (/^(0|false|off)$/i.test(text)) return "Off";
    }
    if (key === "support_type") {
        const mode = /^(normal|tree)\s*\((auto|manual)\)$/i.exec(text);
        if (mode) return `${titleCase(mode[1])} · ${titleCase(mode[2])}`;
    }
    if (key === "wall_generator") return titleCase(text);
    return text;
}

const priority = ["support_type", "wall_generator", "enable_support", "wall_loops", "layer_height", "sparse_infill_density"];
const rank = (key) => priority.includes(key) ? priority.indexOf(key) : priority.length + Number(key === "curr_bed_type");
export function overrideLabel(overrides) {
    return Object.entries(overrides).sort(([a], [b]) => rank(a) - rank(b))
        .map(([key, value]) => `${settingName(key)} ${settingValue(key, value)}`).join(", ") || null;
}

// Compare requests across the entire catalogue, never just the filtered rows. Absence
// of an override doesn't tell us which value the preset or the engine supplied.
export function profileTitles(profiles) {
    const engines = new Set(profiles.map((p) => p.engine));
    const names = new Map();
    for (const group of Map.groupBy(profiles, (p) => p.engine).values()) {
        const keys = [...new Set(group.flatMap((p) => Object.keys(p.overrides)))].sort((a, b) => rank(a) - rank(b));
        const labels = new Map(group.map((p) => [p, ""]));
        for (const key of keys) {
            const values = new Set(group.map((p) => JSON.stringify(p.overrides[key])));
            if (values.size === 1) continue;
            for (const peers of Map.groupBy(group, (p) => labels.get(p)).values()) {
                if (peers.length < 2 || peers.every((p) => JSON.stringify(p.overrides[key]) === JSON.stringify(peers[0].overrides[key]))) continue;
                for (const p of peers) if (Object.hasOwn(p.overrides, key)) {
                    labels.set(p, [labels.get(p), `${settingName(key)} ${settingValue(key, p.overrides[key])}`].filter(Boolean).join(", "));
                }
            }
        }
        for (const p of group) {
            const engine = engines.size > 1 && (p.engine === "orca" ? "OrcaSlicer" : "Bambu Studio");
            const label = [engine, labels.get(p)].filter(Boolean).join(" · ");
            names.set(p.profileId, p.name || label || p.process.split("@")[0].trim() || p.label);
        }
    }
    return names;
}

// A setting value with its unit, unless the slicer already wrote one ("15%").
export const withUnit = (value, unit) => (unit && /^-?\d+(\.\d+)?$/.test(String(value)) ? `${value} ${unit}` : String(value));

// The local settings a Region's modifier can set, with their labels and units.
export const LOCAL_SETTINGS = { wall_loops: ["Walls", ""], sparse_infill_density: ["Infill", "%"], layer_height: ["Layer height", " mm"] };
export const localValue = (v, unit) => String(v).endsWith(unit) ? String(v) : `${v}${unit}`;

// Two Versions named alike are told apart by the shortest SHA-256 prefix (at least 7) that differs.
export function shortHash(side, other) {
    const hash = side.sha256;
    if (!hash) return null;
    const length = Math.max(7, 1 + [...hash].findIndex((ch, i) => ch !== other.sha256?.[i]));
    return hash.slice(0, length);
}

export const CHANGE_TYPES = ["resolved", "remaining", "new", "unverified"];
export const checkName = (rule) => rule.startsWith("mesh.") ? rule.slice(5) : CHECK_FAMILIES[checkFamily(rule)] ?? rule;

const PART_OF = { geometry: "Version", placement: "Placement", orientation: "Placement", "bed position": "Placement",
    engine: "Slice profile", printer: "Slice profile", process: "Slice profile", filaments: "Slice profile", "preset source": "Slice profile",
    "preset contents": "Slice profile", "global settings": "Slice profile", "effective settings": "Slice profile", region: "Local modifier", "local operation": "Local modifier", "local settings": "Local modifier" };
const PART_ORDER = ["Version", "Placement", "Slice profile", "Local modifier"];
// What differs between the two sides, in the parts a Toolpath is made of. The list row's icon gives the kind.
export function comparisonMeta(c) {
    if (c.kind === "geometry") return c.b ? "Two versions" : "Diff report";
    const parts = [...new Set(c.changedInputs.map((n) => PART_OF[n] ?? titleCase(n)))].sort((x, y) => PART_ORDER.indexOf(x) - PART_ORDER.indexOf(y));
    const differ = parts.length ? `${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]} differ${parts.length > 1 ? "" : "s"}` : "";
    const missing = c.unknownInputs.length ? `Unverified: ${c.unknownInputs.join(", ")}` : "";
    return [differ || (!missing && "Same inputs"), missing].filter(Boolean).join(" · ");
}

export function replayOutcome(detail) {
    if (detail?.origin !== "re-slice") return [];
    const v = detail.verification;
    const verdict = v?.verified === false ? "Verification failed" : v?.verified === true ? "Verified"
        : v?.unavailable ?? "Verification unavailable";
    const rows = [["Export", verdict, { cls: v?.verified === false ? "bad" : "" }]];
    const result = { unchanged: "Extrusion unchanged", differs: "Extrusion differs", not_established: "Extrusion not established" };
    for (const [label, status] of [["Standalone", detail.differences?.status], ["Export slice", v?.export], ["Embedded", v?.embedded]]) {
        if (label !== "Standalone" && (!status || status === "unchanged")) continue;
        rows.push([label, result[status] ?? "Extrusion unavailable"]);
    }
    return rows;
}

const accelerationLabels = new Map([["machine_max_acceleration_x", "X axis"], ["machine_max_acceleration_y", "Y axis"],
    ["machine_max_acceleration_z", "Z axis"], ["machine_max_acceleration_e", "Extruder"], ["machine_max_acceleration_travel", "Travel"]]);

// Studio can record separate normal and silent limits. Collapse only identical values.
function acceleration(value) {
    if (value == null) return "Not recorded";
    const values = String(value).split(",");
    return values.every((v) => v === values[0]) ? values[0] : String(value);
}

// The comparison's two sides, one part per row: Version, Placement, Slice profile and any Local modifier.
// A part both sides share has the same value on both. A part that differs is followed by what differs
// inside it. A value one side didn't record never counts as a difference. Checks that couldn't be
// verified close the list. A Geometry comparison names its Versions.
export function sideParts(c, versions = {}) {
    const parts = [];
    const part = (label, a, b, { sub = false, changed } = {}) => {
        if (a == null && b == null) return;
        parts.push({ label, a: a ?? "None", b: b ?? "None", sub, changed: changed ?? (a !== b) });
    };
    if (c.kind === "geometry") {
        part("Version", versions.a ?? c.labels?.a, c.b ? versions.b ?? c.labels?.b : "Diff report", { changed: true });
        return parts;
    }
    // A re-slice is the exported project sliced again at the reviewed placement: A's inputs, its own settings.
    const reslice = c.detail?.origin === "re-slice";
    const a = { ...c.sides.a, version: versions.a ?? c.sides.a.version };
    const b = reslice ? { ...a, label: c.sides.b.label, profile: "Exported project" }
        : { ...c.sides.b, version: versions.b ?? c.sides.b.version };
    const recorded = (x, y) => x == null && y == null ? [x, y] : [x ?? "Not recorded", y ?? "Not recorded"];
    const checks = Object.fromEntries((c.detail?.checks ?? []).map((k) => [k.name, k]));
    const version = (s, o) => s.version && s.version === o.version && s.sha256 !== o.sha256 ? `${s.version} · ${shortHash(s, o)}` : s.version;
    part("Version", ...recorded(version(a, b), version(b, a)), { changed: a.sha256 != null && b.sha256 != null && a.sha256 !== b.sha256 });
    part("Placement", ...recorded(a.placement, b.placement), { changed: (a.placement != null && b.placement != null && a.placement !== b.placement)
        || checks.placement?.status === "different" });
    if (a.placement === b.placement && checks.placement?.status === "different" && a.modelToBed && b.modelToBed) {
        const origin = (s) => [3, 7, 11].map((i) => fmt(s.modelToBed[i], 3)).join(", ") + " mm";
        part("Model origin", origin(a), origin(b), { sub: true });
    }
    const inside = [];
    const add = (label, x, y, key, group) => {
        if (x !== y) inside.push({ label, a: x ?? "–", b: y ?? "–", sub: true, changed: true, ...(key && { title: key, group }) });
    };
    const known = (label, x, y) => { if (x != null && y != null) add(label, x, y); };
    known("Engine", a.engine, b.engine);
    known("Printer", a.printer, b.printer);
    known("Process", a.process, b.process);
    if (a.filaments && b.filaments) {
        const count = Math.max(a.filaments.length, b.filaments.length);
        for (let i = 0; i < count; i++) add(count === 1 ? "Filament" : `Filament ${i + 1}`, a.filaments[i], b.filaments[i]);
    }
    const differs = (check, input) => checks[check] ? checks[check].status === "different" : c.changedInputs.includes(input);
    const sourceDiffers = differs("profile source", "preset source");
    const contentsDiffer = differs("preset contents", "preset contents");
    const namesDiffer = inside.some((r) => r.label === "Printer" || r.label === "Process" || r.label.startsWith("Filament"));
    if (sourceDiffers) inside.push({ label: "Preset source", sub: true, changed: true, span: checks["profile source"]?.reason ?? "Differs" });
    if (contentsDiffer && !namesDiffer && !sourceDiffers) inside.push({ label: "Preset contents", sub: true, changed: true, span: "Differ" });
    // Different presets make most settings differ, so list the overrides that differ. Same presets: every difference.
    const presetsDiffer = namesDiffer || sourceDiffers || contentsDiffer;
    const changes = c.detail?.changes ?? [];
    const value = (v, unit) => v == null ? "–" : withUnit(v, unit);
    if (!reslice) {
        const label = (key) => changes.find((ch) => ch.key === key)?.label ?? settingName(key);
        const own = (s, key) => s.overrides[key] == null ? "Preset" : settingValue(key, s.overrides[key]);
        if (a.overrides && b.overrides) {
            for (const key of new Set([...Object.keys(a.overrides), ...Object.keys(b.overrides)])) {
                if (!presetsDiffer && changes.some((ch) => ch.key === key && (ch.requested ||
                    (own(a, key) === settingValue(key, ch.a) && own(b, key) === settingValue(key, ch.b))))) continue;
                add(label(key), own(a, key), own(b, key), key, "Requested");
            }
        }
    }
    if (!presetsDiffer) {
        if (reslice) {
            for (const [key, label] of accelerationLabels) {
                const limit = changes.find((ch) => ch.key === key);
                if (!limit) continue;
                const a = acceleration(limit.a), b = acceleration(limit.b);
                add(label, a === b ? limit.a : a, a === b ? limit.b : b, key, "Acceleration limits · mm/s²");
            }
        }
        // A requested change is what the jobs asked for where the G-code shows no difference.
        for (const ch of changes) {
            if (reslice && accelerationLabels.has(ch.key)) continue;
            const display = (v) => v == null ? "Not recorded" : value(settingValue(ch.key, v), ch.unit);
            add(ch.label ?? ch.key, display(ch.a), display(ch.b), ch.key, ch.requested ? "Requested" : "Effective · G-code");
        }
    }
    part("Slice profile", a.profile ?? "Not recorded", b.profile ?? "Not recorded",
        { changed: (a.profile != null && b.profile != null && a.profile !== b.profile) || inside.length > 0 });
    parts.push(...inside);
    if (a.region || b.region || a.local || b.local) {
        // A Region that kept its name but moved shows where each side's is.
        const moved = a.region === b.region && c.changedInputs.includes("region");
        const caption = (s) => s.region && [regionCaption({ name: s.regionName, label: s.region }),
            moved && s.centerMm && `at ${s.centerMm.join(", ")} mm`, moved && s.axis && `axis ${s.axis.join(", ")}`].filter(Boolean).join(" · ");
        part("Local modifier", caption(a), caption(b), { changed: caption(a) !== caption(b) || c.changedInputs.includes("region") });
        const operation = (s) => titleCase(String(s.operation ?? "none").replace("_", " "));
        if (operation(a) !== operation(b)) parts.push({ label: "Kind", a: operation(a), b: operation(b), sub: true, changed: true });
        for (const key of new Set([...Object.keys(a.localSettings ?? {}), ...Object.keys(b.localSettings ?? {})])) {
            const [label, unit] = LOCAL_SETTINGS[key] ?? [settingName(key), ""];
            const v = (s) => s.localSettings?.[key] == null ? "–" : localValue(s.localSettings[key], unit);
            if (v(a) !== v(b)) parts.push({ label, a: v(a), b: v(b), sub: true, changed: true, title: key });
        }
    }
    const unverified = (c.detail?.checks ?? []).filter((k) => k.status === "unverified" || k.status === "unavailable");
    if (unverified.length) parts.push({ label: "Unverified", span: unverified.map((k) => titleCase(k.name)).join(", "), changed: true, note: true,
        title: unverified.map((k) => `${titleCase(k.name)}${k.reason ? `: ${k.reason}` : ""}`).join("\n") });
    if (c.detail?.unavailable) parts.push({ label: "Unavailable", span: c.detail.unavailable, changed: true, note: true });
    return parts;
}

export function estimateRows({ totals, filaments }) {
    const rows = [];
    if (totals?.estimatedPrintS) rows.push({ label: "Print time", unit: "s", values: totals.estimatedPrintS });
    if (totals?.filamentWeightG) {
        rows.push({ label: "Filament", unit: "g", values: totals.filamentWeightG });
        for (const slot of filaments ?? []) rows.push({ label: slot.material, index: slot.index, unit: "g", values: slot });
    }
    if (totals?.filamentLengthMm) rows.push({ label: "Length", unit: "mm", values: totals.filamentLengthMm });
    return rows;
}

// Finding changes between the sides: a row for each kind that has any, then the checks whose findings
// couldn't be matched across the sides. The reasons a finding is unverified go in that row's title.
export function findingRows(changes) {
    const rows = [];
    const reasons = [...new Set(changes.unverified.flatMap(({ reason }) => reason ? [reason[0].toUpperCase() + reason.slice(1)] : []))];
    for (const k of CHANGE_TYPES) {
        if (changes[k].length) rows.push([titleCase(k), String(changes[k].length), k === "unverified" && reasons.length ? reasons.join("\n") : null]);
    }
    if (!rows.length) rows.push(["Changes", "None", null]);
    if (changes.incomplete.length) rows.push(["Not compared", [...new Set(changes.incomplete.map(checkName))].join(", "), null]);
    return rows;
}

// A stack and its contact must be unambiguous on both jobs, not merely at a similar height.
export function interfaceStops(a, b, rail) {
    if (!a?.placementId || a.placementId !== b?.placementId || !a.parent || a.parent !== b.parent) return [];
    const patches = (s) => s.supportInterface?.find((r) => r.rule === "slice.interfaceLayers" && r.status === "completed")?.observed?.patches;
    const left = patches(a), right = patches(b);
    if (!left?.length || !right?.length || [...left, ...right].some((p) => !Array.isArray(p?.heights) || !p.heights.length ||
        p.count !== p.heights.length || !Number.isFinite(p.surfaceMm) || !["top", "bottom"].includes(p.face))) return [];
    const available = new Set(rail.map(([z]) => z));
    const stops = new Map();
    for (const p of left) {
        const same = (q) => q.face === p.face && q.surfaceMm === p.surfaceMm;
        const peers = right.filter(same);
        if (peers.length !== 1 || left.filter(same).length !== 1) continue;
        const [q] = peers;
        if (![0, 1].every((i) => p.boundsMm?.min?.[i] < q.boundsMm?.max?.[i] && q.boundsMm?.min?.[i] < p.boundsMm?.max?.[i])) continue;
        const contact = (x) => x.face === "top" ? Math.max(...x.heights) : Math.min(...x.heights);
        const z = contact(p);
        if (z !== contact(q) || !available.has(z)) continue;
        const changes = [...p.heights, ...q.heights].filter((v) => p.heights.includes(v) !== q.heights.includes(v) && available.has(v));
        if (!changes.length) continue;
        for (const v of changes) stops.set(v, "Difference");
        stops.set(z, "Contact");
    }
    return [...stops].sort(([a], [b]) => a - b);
}

// Keep the role on each side separate from the operation that takes A to B.
export function layerPaths(current, stop) {
    if (!current?.roles) return [];
    const roles = Object.entries(current.roles);
    const contact = current.roles.support_interface;
    if (stop === "Contact" && contact?.pathMm.baseline > 0 && contact.pathMm.candidate > 0) {
        return [{ label: "Contact", a: "Support interface", b: "Support interface", changed: true }];
    }
    const oneSided = roles.filter(([, r]) => r.change === "removed" || r.change === "added");
    const priority = (name) => name === "support_interface" ? 0 : name === "support" ? 1 : 2;
    const focus = stop ? roles.filter(([name]) => priority(name) < 2)
        : oneSided.length ? oneSided : roles.filter(([, r]) => r.change !== "same");
    const amount = (value) => Number.isFinite(value) ? `${value} mm` : "Unavailable";
    return focus.sort(([a], [b]) => priority(a) - priority(b)).slice(0, 2).map(([role, { pathMm }]) => ({
        label: titleCase(role.replaceAll("_", " ")), a: amount(pathMm.baseline), b: amount(pathMm.candidate), changed: true,
    }));
}

// The pair's layer facts span both columns; a layer where the schedules part shows each side.
export function layerParts(layers, current) {
    const mismatch = layers?.firstMismatch;
    if (mismatch) {
        const { index, baseline, candidate } = mismatch;
        const thickness = baseline && candidate && baseline.zMm === candidate.zMm;
        const at = (l) => {
            if (!l) return "Finished";
            const mm = thickness ? l.heightMm : l.zMm;
            return Number.isFinite(mm) ? `${fmt(mm, 4)} mm` : "Unknown";
        };
        return [{ label: thickness ? "Thickness differs" : "Schedules differ", span: `From layer ${index + 1}`, changed: true },
            { label: `Layer ${index + 1}`, a: at(baseline), b: at(candidate), changed: true }];
    }
    if (!current) return [];
    const count = layers.changedAmounts;
    const first = current.index < layers.firstChange?.index;
    return [{ label: "Changed", span: count ? `${count} layers` : "None", changed: true },
        current.nextZMm !== null && { label: first ? "First change" : "Next change", span: `${fmt(current.nextZMm, 4)} mm`, changed: true }].filter(Boolean);
}
