// SPDX-License-Identifier: MIT
// Streamed G-code parser for Bambu Studio / OrcaSlicer ("; CHANGE_LAYER", "; FEATURE:") and
// PrusaSlicer-style (";LAYER_CHANGE", ";TYPE:") output. It keeps every move in compact typed arrays
// (bed coordinates, as written) so layers can be served and inspected without re-reading the file.
// Feature roles are mapped to one shared vocabulary; the slicer's own name is kept too.

import { StringDecoder } from "node:string_decoder";
import { gcodeBedOffset, toolOffsets } from "./extruder-offset.mjs";

export const ROLES = [
    "other", "outer_wall", "inner_wall", "overhang_wall", "sparse_infill", "solid_infill", "top_surface",
    "bottom_surface", "bridge", "gap_fill", "skirt", "brim", "support", "support_interface",
    "support_transition", "ironing", "prime_tower", "custom", "raft", "raft_or_support", "draft_shield",
];
export const ROLE_COLORS = {
    other: [0.6, 0.6, 0.6], outer_wall: [1.0, 0.5, 0.0], inner_wall: [1.0, 0.85, 0.2], overhang_wall: [0.15, 0.25, 1.0],
    sparse_infill: [0.7, 0.1, 0.1], solid_infill: [0.6, 0.2, 0.85], top_surface: [1.0, 0.3, 0.3],
    bottom_surface: [0.45, 0.65, 0.3], bridge: [0.3, 0.55, 0.85], gap_fill: [1.0, 1.0, 1.0], skirt: [0.0, 0.55, 0.55],
    brim: [0.0, 0.55, 0.55], support: [0.2, 0.8, 0.2], support_interface: [0.1, 0.55, 0.1],
    support_transition: [0.4, 0.7, 0.4], ironing: [1.0, 0.6, 0.7], prime_tower: [0.7, 0.9, 0.95], custom: [0.4, 0.4, 0.4],
    raft: [0.95, 0.35, 0.78], raft_or_support: [0.78, 0.64, 0.86], draft_shield: [0.1, 0.8, 1.0],
};
const ROLE_NAMES = new Map(Object.entries({
    "outer wall": "outer_wall", "external perimeter": "outer_wall", perimeter: "inner_wall", "inner wall": "inner_wall",
    "overhang wall": "overhang_wall", "overhang perimeter": "overhang_wall", "sparse infill": "sparse_infill",
    "internal infill": "sparse_infill", infill: "sparse_infill", "internal solid infill": "solid_infill",
    "floating vertical shell": "solid_infill",
    "solid infill": "solid_infill", "top surface": "top_surface", "top solid infill": "top_surface",
    "bottom surface": "bottom_surface", "bottom solid infill": "bottom_surface", bridge: "bridge",
    "bridge infill": "bridge", "internal bridge": "bridge", "internal bridge infill": "bridge", "gap infill": "gap_fill",
    "gap fill": "gap_fill", skirt: "skirt", "skirt/brim": "skirt", brim: "brim", support: "support",
    "support material": "support", "support interface": "support_interface",
    "support material interface": "support_interface", "support transition": "support_transition",
    raft: "raft", "raft interface": "raft", "draft shield": "draft_shield",
    ironing: "ironing", "prime tower": "prime_tower", "wipe tower": "prime_tower", custom: "custom",
}));

export function roleOf(name) {
    if (!name) return "other";
    return ROLE_NAMES.get(name.trim().toLowerCase()) ?? "other";
}

// Move kinds.
export const TRAVEL = 0;
export const EXTRUDE = 1;
export const WIPE = 2; // moves while retracting (negative E with XY motion)
export const NO_XY = 3; // Z-only or E-only moves

export function parseDuration(text) {
    if (!text) return null;
    let s = 0;
    let matched = false;
    for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/g)) {
        matched = true;
        s += Number(m[1]) * { d: 86400, h: 3600, m: 60, s: 1 }[m[2]];
    }
    return matched ? s : null;
}

const numberList = (text) => text.split(",").map((v) => v.trim() ? Number(v) : NaN);
const sumList = (text) => toolList(text)?.reduce((a, b) => a + b, 0) ?? null;
// A per-filament list (one value per tool, in order) when every value is a number; otherwise null.
const toolList = (text) => {
    const list = numberList(text);
    return list.every(Number.isFinite) ? list : null;
};

// Slicer settings worth reporting, from Bambu's config block or Prusa/Orca's trailing config.
const CONFIG_KEYS = new Set(["filament_diameter", "layer_height", "initial_layer_print_height", "first_layer_height",
    "nozzle_diameter", "printer_model", "printer_settings_id", "print_settings_id", "filament_settings_id",
    "filament_type", "filament_density", "line_width", "outer_wall_line_width", "wall_loops", "perimeters",
    "inner_wall_line_width", "initial_layer_line_width", "only_one_wall_top", "top_one_wall_type", "only_one_wall_first_layer",
    "external_perimeter_extrusion_width", "perimeter_extrusion_width", "resolution", "spiral_mode", "spiral_vase",
    "top_shell_layers", "bottom_shell_layers", "top_solid_layers", "bottom_solid_layers",
    "top_shell_thickness", "bottom_shell_thickness", "top_solid_min_thickness", "bottom_solid_min_thickness",
    "sparse_infill_density", "fill_density", "enable_support", "support_material", "extruder_offset", "filament_map",
    "slice_closing_radius", "slicing_mode", "support_top_z_distance", "support_material_contact_distance", "raft_contact_distance",
    "filament_colour", "filament_ids", "filament_map_mode", "support_filament", "support_interface_filament",
    "support_interface_top_layers", "support_interface_bottom_layers", "support_bottom_z_distance", "support_interface_spacing",
    "support_bottom_interface_spacing", "raft_layers"]);
const AUX_KEYS = new Set(["raft_layers", "raft_contact_distance", "enable_support", "draft_shield", "skirt_height"]);

// `T<n>` selects tool n (a virtual filament, 0-based). Slicers also emit large `T` values as firmware control
// codes (T1001, T65279, T65535); those are not materials, so anything from MAX_TOOL up is reported, not selected.
export const MAX_TOOL = 64;
const MAX_TOOL_EVENTS = 100_000;
const MAX_CONTROL_CODES = 64;
// Commands that change what E, speed or material mean but that this parser does not apply. They are counted and
// reported so a review does not silently trust numbers they could have changed.
const UNMODELLED = new Map(Object.entries({
    M221: "flow rate override: extruded lengths are as written, not scaled",
    M220: "feedrate override: times are at the written feedrate",
    G10: "firmware retract: its E is not counted",
    G11: "firmware unretract: its E is not counted",
    M600: "filament change pause: no material or tool is tracked from it",
}));

// About 34 bytes per move: 30 M moves is about 1 GB of typed arrays. Real prints are a few million.
export const MAX_MOVES = 30_000_000;
const MAX_LINE_CHARS = 1 << 20;

class Grow {
    constructor(Type, capacity = 1 << 16) {
        this.Type = Type;
        this.data = new Type(capacity);
        this.length = 0;
    }

    reserve(n) {
        if (this.length + n <= this.data.length) return;
        let size = this.data.length * 2;
        while (size < this.length + n) size *= 2;
        const next = new this.Type(size);
        next.set(this.data.subarray(0, this.length));
        this.data = next;
    }

    push(v) {
        if (this.length === this.data.length) this.reserve(1);
        this.data[this.length++] = v;
    }

    final() {
        return this.data.slice(0, this.length);
    }
}

function header() {
    return {
        generator: null, layers: null, maxZ: null, modelTimeSeconds: null, totalTimeSeconds: null,
        filamentMm: null, filamentCm3: null, filamentVolumeLabelledCm3: null, filamentG: null,
        // The same totals per tool, when the slicer wrote a per-filament list of numbers.
        filamentMmByTool: null, filamentGByTool: null,
    };
}

// Parses one comment's header field, if it is one. Both slicers' spellings are accepted.
function headerField(h, text) {
    let m;
    if ((m = /^generated by (.+?)(?: on \d{4}-|$)/i.exec(text))) h.generator ??= m[1].trim();
    else if ((m = /^total layer number: (\d+)/.exec(text)) || (m = /^total layers count = (\d+)/.exec(text))) h.layers = Number(m[1]);
    else if ((m = /^max_z_height: ([\d.]+)/.exec(text))) h.maxZ = Number(m[1]);
    else if ((m = /^model printing time: ([^;]+); total estimated time: (.+)$/.exec(text))) {
        h.modelTimeSeconds = parseDuration(m[1]);
        h.totalTimeSeconds = parseDuration(m[2]);
    } else if ((m = /^estimated printing time \(normal mode\) = (.+)$/.exec(text))) h.totalTimeSeconds ??= parseDuration(m[1]);
    else if ((m = /^total estimated time: (.+)$/.exec(text))) h.totalTimeSeconds ??= parseDuration(m[1]);
    else if ((m = /^filament: (.+)$/.exec(text))) {
        const slots = toolList(m[1]);
        if (slots?.every((s) => Number.isInteger(s) && s > 0 && s <= 64) && new Set(slots).size === slots.length) h.filamentSlots = slots;
    }
    else if ((m = /^filament used \[mm\] = (.+)$/.exec(text))) { h.filamentMm = sumList(m[1]); h.filamentMmByTool = toolList(m[1]); }
    else if ((m = /^total filament length \[mm\] : (.+)$/.exec(text))) { h.filamentMm ??= sumList(m[1]); h.filamentMmByTool ??= toolList(m[1]); }
    else if ((m = /^filament used \[cm3\] = (.+)$/.exec(text))) h.filamentCm3 = sumList(m[1]);
    // Bambu Studio labels this cm^3 but writes mm^3 (02.09: 248.84 mm of 1.75 mm filament is "598.52"), so it is
    // kept as written; readers confirm the unit against length and filament diameter before using it.
    else if ((m = /^total filament volume \[cm\^3\] : (.+)$/.exec(text))) h.filamentVolumeLabelledCm3 = sumList(m[1]);
    else if ((m = /^filament used \[g\] = (.+)$/.exec(text))) { h.filamentG = sumList(m[1]); h.filamentGByTool = toolList(m[1]); }
    else if ((m = /^total filament (?:used|weight) \[g\] [:=] (.+)$/.exec(text))) { h.filamentG ??= sumList(m[1]); h.filamentGByTool ??= toolList(m[1]); }
    else return false;
    return true;
}

// Studio omits unused slots from the header totals; Orca can include explicit zeroes.
export function headerAmount(header, amounts, slot, count) {
    if (!amounts) return null;
    if (header.filamentSlots?.length === amounts.length) return amounts[header.filamentSlots.indexOf(slot)] ?? null;
    return amounts.length === count ? amounts[slot - 1] ?? null : null;
}

/** Header fields from the comment lines of a G-code excerpt (its first and last few KB hold them). */
export function headerTotals(text) {
    const h = header();
    for (const line of String(text).split(/\r?\n/)) {
        const i = line.indexOf(";");
        if (i >= 0 && !line.slice(0, i).trim()) headerField(h, line.slice(i + 1).trim());
    }
    return h;
}

// Value of a G-code word (letter followed by a number) or NaN. `line` is uppercase-insensitive.
function word(line, letter, from) {
    const lower = letter.toLowerCase();
    for (let i = from; i < line.length; i++) {
        const c = line[i];
        if (c === ";") break;
        if ((c === letter || c === lower) && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
            let j = i + 1;
            while (j < line.length && line[j] !== " " && line[j] !== "\t" && line[j] !== ";") j++;
            return Number(line.slice(i + 1, j));
        }
    }
    return NaN;
}

const ARC_SEGMENT_MM = 0.5;
const sum = (a, b) => a + b;

export class GcodeParser {
    constructor(onCommand, motion = null) {
        this.onCommand = onCommand;
        this.motion = motion;
        this.decoder = new StringDecoder("utf8");
        this.rest = "";
        this.lineNo = 0;
        // Machine state.
        this.x = 0; this.y = 0; this.z = 0; this.e = 0; this.f = 0;
        this.relE = false; this.relXYZ = false;
        this.featureName = null; this.role = 0; this.width = 0; this.height = 0;
        this.tool = 0; this.toolSelected = false;
        this.inConfig = false; this.inPrusaConfig = false;
        // Moves: endpoint (bed coordinates) and the start of each move is the previous endpoint.
        this.pts = new Grow(Float32Array, 3 << 16);
        this.kind = new Grow(Uint8Array);
        this.roles = new Grow(Uint8Array);
        this.tools = new Grow(Uint8Array);
        this.widths = new Grow(Float32Array);
        this.heights = new Grow(Float32Array);
        this.feeds = new Grow(Float32Array);
        this.des = new Grow(Float32Array);
        this.lines = new Grow(Uint32Array);
        this.pts.reserve(3);
        this.pts.data.set([0, 0, 0], 0);
        this.pts.length = 3; // point 0 is the origin; move i runs from point i to point i + 1
        this.layers = [];
        this.layer = null;
        this.markers = { dialect: null, layerMarkers: 0, featureMarkers: 0 };
        this.featureNames = new Map(); // slicer name -> role
        this.toolEvents = []; // { move, line, from, to }: tool selections that change the tool
        this.toolEventsDropped = 0;
        this.controlTools = new Map(); // refused T values (firmware control codes) -> count, up to MAX_CONTROL_CODES kinds
        this.controlToolsDropped = 0;
        this.unmodelled = new Map(); // command -> { count, firstLine, values }
        this.h = header();
        this.config = {};
        this.m73 = null;
        this.positioning = { absoluteE: 0, relativeE: 0 };
    }

    push(chunk) {
        const text = this.rest + (typeof chunk === "string" ? chunk : this.decoder.write(chunk));
        let start = 0;
        for (;;) {
            const nl = text.indexOf("\n", start);
            if (nl < 0) break;
            let end = nl;
            if (end > start && text.charCodeAt(end - 1) === 13) end--;
            this.line(text.slice(start, end));
            start = nl + 1;
        }
        this.rest = text.slice(start);
        if (this.rest.length > MAX_LINE_CHARS) throw new Error(`G-code line ${this.lineNo + 1} is over ${MAX_LINE_CHARS} characters; this is not G-code`);
    }

    startLayer(z, line) {
        this.closeLayer();
        this.layer = {
            index: this.layers.length, z, height: null, firstMove: this.kind.length, endMove: this.kind.length,
            line, m73RemainingMin: null, maxExtrudeZ: null,
        };
        this.layers.push(this.layer);
    }

    closeLayer() {
        if (this.layer) this.layer.endMove = this.kind.length;
    }

    comment(text) {
        const body = text.trimStart();
        if (this.inConfig) {
            if (body.startsWith("CONFIG_BLOCK_END")) {
                this.inConfig = false;
                if (!this.configClosed) Object.assign(this.config, this.auxConfig);
                this.configClosed = true;
            } else this.configLine(body);
            return;
        }
        if (body.startsWith("CONFIG_BLOCK_START")) {
            this.inConfig = true;
            this.auxConfig = {};
            return;
        }
        if (body.startsWith("CHANGE_LAYER") || body.startsWith("LAYER_CHANGE")) {
            this.markers.layerMarkers++;
            this.markers.dialect ??= body.startsWith("CHANGE_LAYER") ? "bambu" : "prusa";
            // Layers guessed from Z before the first marker were start G-code (a purge line).
            if (this.markers.layerMarkers === 1 && this.layers.length) {
                this.layers = [];
                this.layer = null;
            }
            this.startLayer(null, this.lineNo);
            return;
        }
        let value;
        if ((value = after(body, "Z_HEIGHT:")) !== null || (value = after(body, "Z:")) !== null) {
            if (this.layer && this.layer.z === null) this.layer.z = Number(value);
            return;
        }
        if ((value = after(body, "LAYER_HEIGHT:")) !== null || (value = after(body, "HEIGHT:")) !== null) {
            this.height = Number(value);
            if (this.layer && this.layer.height === null) this.layer.height = this.height;
            return;
        }
        if ((value = after(body, "FEATURE:")) !== null || (value = after(body, "TYPE:")) !== null) {
            this.markers.featureMarkers++;
            this.featureName = value.trim();
            const role = roleOf(this.featureName);
            this.featureNames.set(this.featureName, role);
            this.role = ROLES.indexOf(role);
            return;
        }
        if ((value = after(body, "LINE_WIDTH:")) !== null || (value = after(body, "WIDTH:")) !== null) {
            this.width = Number(value);
            return;
        }
        if (body.startsWith("prusaslicer_config = begin")) {
            this.inPrusaConfig = true;
            return;
        }
        if (headerField(this.h, body)) return;
        this.configLine(body);
    }

    configLine(body) {
        const eq = body.indexOf(" = ");
        if (eq < 0) return;
        const key = body.slice(0, eq).trim();
        if (CONFIG_KEYS.has(key)) this.config[key] ??= body.slice(eq + 3).trim();
        if (this.inConfig && AUX_KEYS.has(key)) this.auxConfig[key] ??= body.slice(eq + 3).trim();
    }

    line(raw) {
        this.lineNo++;
        if (!raw) return;
        const c0 = raw.charCodeAt(0);
        if (c0 === 59 /* ; */) {
            this.comment(raw.slice(1));
            return;
        }
        let s = 0;
        while (s < raw.length && (raw[s] === " " || raw[s] === "\t")) s++;
        const c = raw[s];
        if (this.onCommand && c && c !== ";") {
            const comment = raw.indexOf(";", s);
            this.onCommand(raw.slice(s, comment < 0 ? raw.length : comment).trimEnd());
        }
        if (c === "G" || c === "g") {
            let j = s + 1;
            while (j < raw.length && raw.charCodeAt(j) >= 48 && raw.charCodeAt(j) <= 57) j++;
            const code = Number(raw.slice(s + 1, j));
            if (code === 0 || code === 1) this.move(raw, j, false, null);
            else if (code === 2 || code === 3) this.move(raw, j, true, code === 2);
            else if (code === 90) this.relXYZ = false;
            else if (code === 91) this.relXYZ = true;
            else if (code === 92) {
                const e = word(raw, "E", j);
                if (Number.isFinite(e)) this.e = e;
                const x = word(raw, "X", j), y = word(raw, "Y", j), z = word(raw, "Z", j);
                if (Number.isFinite(x)) this.x = x;
                if (Number.isFinite(y)) this.y = y;
                if (Number.isFinite(z)) this.z = z;
            } else if (code === 28) {
                // Homing: position is machine-defined; keep the last known XY and reset Z like firmware does.
                this.z = 0;
            } else if (code === 10 || code === 11) this.note(`G${code}`, raw, j);
        } else if (c === "T" || c === "t") {
            this.selectTool(raw, s + 1);
        } else if (c === "M" || c === "m") {
            let j = s + 1;
            while (j < raw.length && raw.charCodeAt(j) >= 48 && raw.charCodeAt(j) <= 57) j++;
            const code = Number(raw.slice(s + 1, j));
            if (code === 82) { this.relE = false; this.positioning.absoluteE++; }
            else if (code === 83) { this.relE = true; this.positioning.relativeE++; }
            else if (code === 221 || code === 220 || code === 600) this.note(`M${code}`, raw, j);
            else if (code === 73) {
                const r = word(raw, "R", j);
                if (Number.isFinite(r)) {
                    this.m73 = { remainingMin: r };
                    // Slicers write M73 just after the layer marker; the first one belongs to the layer.
                    if (this.layer && this.layer.m73RemainingMin === null) this.layer.m73RemainingMin = r;
                }
            }
        }
    }

    // Counts a command that is read but not applied (UNMODELLED), keeping its first line and a few distinct S values.
    note(command, raw, from) {
        const entry = this.unmodelled.get(command) ?? { count: 0, firstLine: this.lineNo, values: new Set() };
        entry.count++;
        const v = word(raw, "S", from);
        if (Number.isFinite(v) && entry.values.size < 8) entry.values.add(v);
        this.unmodelled.set(command, entry);
    }

    // `T<n>`. The first selection starts the tool; later ones are recorded only when the tool changes.
    selectTool(raw, from) {
        let j = from;
        while (j < raw.length && raw.charCodeAt(j) >= 48 && raw.charCodeAt(j) <= 57) j++;
        if (j === from || (j < raw.length && raw[j] !== " " && raw[j] !== "\t" && raw[j] !== ";")) return;
        const code = Number(raw.slice(from, j));
        if (code >= MAX_TOOL) {
            if (this.controlTools.has(code) || this.controlTools.size < MAX_CONTROL_CODES) this.controlTools.set(code, (this.controlTools.get(code) ?? 0) + 1);
            else this.controlToolsDropped++;
            return;
        }
        if (this.toolSelected && code === this.tool) return;
        if (this.toolEvents.length >= MAX_TOOL_EVENTS) this.toolEventsDropped++;
        else {
            this.toolEvents.push({ move: this.kind.length, line: this.lineNo, from: this.toolSelected ? this.tool : null, to: code });
        }
        this.tool = code;
        this.toolSelected = true;
    }

    emit(x, y, z, de, kind) {
        if (this.kind.length >= MAX_MOVES) throw new Error(`The G-code has more than ${MAX_MOVES} moves, over the viewer's limit`);
        this.pts.reserve(3);
        const d = this.pts.data;
        const n = this.pts.length;
        d[n] = x; d[n + 1] = y; d[n + 2] = z;
        this.pts.length = n + 3;
        this.kind.push(kind);
        this.roles.push(this.role);
        this.tools.push(this.tool);
        this.widths.push(this.width);
        this.heights.push(this.height);
        this.feeds.push(this.f);
        this.des.push(de);
        this.lines.push(this.lineNo);
    }

    move(raw, from, arc, clockwise) {
        const X = word(raw, "X", from), Y = word(raw, "Y", from), Z = word(raw, "Z", from);
        const E = word(raw, "E", from), F = word(raw, "F", from);
        if (Number.isFinite(F)) this.f = F;
        const rel = this.relXYZ;
        const add = this.motion?.add ?? sum;
        const nx = Number.isFinite(X) ? (rel ? add(this.x, X, "X") : X) : this.x;
        const ny = Number.isFinite(Y) ? (rel ? add(this.y, Y, "Y") : Y) : this.y;
        const nz = Number.isFinite(Z) ? (rel ? add(this.z, Z, "Z") : Z) : this.z;
        let de = 0;
        if (Number.isFinite(E)) {
            de = this.relE ? E : add(E, -this.e);
            this.e = this.relE ? add(this.e, E, "E") : E;
        }
        const xy = nx !== this.x || ny !== this.y;
        const kind = !xy && !arc ? NO_XY : de > 0 ? EXTRUDE : de < 0 ? WIPE : TRAVEL;
        // Without layer markers, a new layer starts where extrusion first happens at a new height.
        if (kind === EXTRUDE && !this.markers.layerMarkers && (!this.layer || Math.abs(this.layer.z - nz) > 1e-4)) {
            this.startLayer(nz, this.lineNo);
        }
        // Export evidence needs the original arc and resolved decimals, before tessellation and Float32 storage.
        if (this.motion) {
            this.motion.move({ kind, tool: this.tool, from: [this.x, this.y, this.z], to: [nx, ny, nz], de, feed: F,
                ...(arc && { arc: [clockwise, word(raw, "I", from) || 0, word(raw, "J", from) || 0] }) });
        } else if (arc) {
            const I = word(raw, "I", from), J = word(raw, "J", from);
            const cx = this.x + (Number.isFinite(I) ? I : 0), cy = this.y + (Number.isFinite(J) ? J : 0);
            const r = Math.hypot(this.x - cx, this.y - cy);
            const a0 = Math.atan2(this.y - cy, this.x - cx);
            const a1 = Math.atan2(ny - cy, nx - cx);
            let sweep = clockwise ? a0 - a1 : a1 - a0;
            if (sweep <= 1e-9) sweep += 2 * Math.PI;
            const n = Math.max(1, Math.min(720, Math.ceil((r * sweep) / ARC_SEGMENT_MM)));
            const z0 = this.z;
            for (let i = 1; i <= n; i++) {
                const t = i / n;
                const a = a0 + (clockwise ? -sweep : sweep) * t;
                const px = i === n ? nx : cx + r * Math.cos(a);
                const py = i === n ? ny : cy + r * Math.sin(a);
                this.emit(px, py, z0 + (nz - z0) * t, de / n, kind === NO_XY ? (de > 0 ? EXTRUDE : TRAVEL) : kind);
            }
        } else {
            this.emit(nx, ny, nz, de, kind);
        }
        if ((kind === EXTRUDE) && this.layer) {
            if (this.layer.maxExtrudeZ === null || nz > this.layer.maxExtrudeZ) this.layer.maxExtrudeZ = nz;
        }
        this.x = nx; this.y = ny; this.z = nz;
    }

    end() {
        const tail = this.rest + this.decoder.end();
        if (tail) this.line(tail);
        this.rest = "";
        this.closeLayer();
        for (const layer of this.layers) {
            layer.z ??= layer.maxExtrudeZ;
            layer.endMove ??= this.kind.length;
        }
        return new Toolpath(this);
    }
}

function after(body, key) {
    return body.startsWith(key) ? body.slice(key.length).trim() : null;
}

/** Parses G-code from a Buffer, string or (async) iterable of chunks. */
export async function parseGcode(source, { chunkBytes = 1 << 20, onCommand } = {}) {
    const parser = new GcodeParser(onCommand);
    if (typeof source === "string" || Buffer.isBuffer(source) || source instanceof Uint8Array) {
        const buf = typeof source === "string" ? Buffer.from(source) : Buffer.from(source.buffer, source.byteOffset, source.byteLength);
        for (let i = 0; i < buf.length; i += chunkBytes) parser.push(buf.subarray(i, i + chunkBytes));
    } else {
        for await (const chunk of source) parser.push(chunk);
    }
    return parser.end();
}

function configList(text, separator) {
    if (text === undefined) return [];
    return String(text).split(separator).map((v) => (v.trim() === "" ? null : Number(v)))
        .map((v) => (Number.isFinite(v) ? v : null));
}

// Tools that extruded, in order. A single tool is the common case and is reported without a per-tool breakdown.
function usedTools(tp) {
    const seen = new Uint8Array(MAX_TOOL);
    for (let i = 0; i < tp.moves; i++) if (tp.kind[i] === EXTRUDE) seen[tp.tools[i]] = 1;
    return [...seen.keys()].filter((t) => seen[t]);
}

const round = (v, d = 3) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

export const MODEL_ROLES = new Set(["outer_wall", "inner_wall", "overhang_wall", "sparse_infill", "solid_infill",
    "top_surface", "bottom_surface", "bridge", "gap_fill", "ironing"]);

// Both engines can interleave independent support layers below the first model extrusion.
// Follow the contact interface back by bead height, not by layer index or a Z cutoff.
function classifyRaft(tp, count) {
    const base = ROLES.indexOf("support"), face = ROLES.indexOf("support_interface");
    const raft = ROLES.indexOf("raft"), shared = ROLES.indexOf("raft_or_support");
    const before = [];
    let model = null;
    for (const layer of tp.layers) {
        let hasBase = false, hasFace = false;
        for (let i = layer.firstMove; i < layer.endMove; i++) {
            if (tp.kind[i] !== EXTRUDE) continue;
            const role = tp.roles[i];
            if (MODEL_ROLES.has(ROLES[role])) {
                model = { z: layer.z, height: tp.heights[i] };
                break;
            }
            if (role === base) hasBase = true;
            if (role === face) hasFace = true;
        }
        if (model) break;
        if (hasBase || hasFace) before.push({ layer, hasFace });
    }
    const unknown = "The G-code does not identify a complete raft stack below the first model layer.";
    if (!model || !Number.isFinite(model.z) || before.length < count) return { reason: unknown };
    const gap = tp.config.raft_contact_distance;
    if (gap !== undefined && (!gap || !Number.isFinite(Number(gap)) || Number(gap) < 0)) return { reason: unknown };
    let z = gap !== undefined && model.height > 0 ? model.z - model.height - Number(gap) : null;
    const stack = [];
    for (let j = before.length - 1; j >= 0 && stack.length < count; j--) {
        const { layer, hasFace } = before[j];
        if (!Number.isFinite(layer.z) || layer.z >= model.z) return { reason: unknown };
        if (z !== null && Math.abs(layer.z - z) > 0.001) continue;
        if (!stack.length && !hasFace) return { reason: unknown };
        const role = hasFace ? face : base;
        stack.push({ layer, role });
        if (stack.length === count) break;
        // LAYER_HEIGHT at the marker may be the gap from an interleaved support layer;
        // the slicer writes the actual height again at the extrusion.
        let height = 0;
        for (let i = layer.firstMove; i < layer.endMove; i++) {
            if (tp.kind[i] !== EXTRUDE || tp.roles[i] !== role) continue;
            if (height && height !== tp.heights[i]) return { reason: unknown };
            height = tp.heights[i];
        }
        if (!(height > 0) && before.length !== count) return { reason: unknown };
        z = height > 0 ? layer.z - height : null;
    }
    if (stack.length !== count || stack.at(-1).layer !== before[0].layer) return { reason: unknown };
    // A common foundation for the model and its supports has just one feature label.
    // No boundary in that extrusion tells us how much belongs to either.
    const mixed = !/^(0|false)$/i.test(tp.config.enable_support);
    for (const { layer, role } of stack) {
        for (let i = layer.firstMove; i < layer.endMove; i++) {
            if (tp.kind[i] === EXTRUDE && tp.roles[i] === role) tp.roles[i] = mixed && role === base ? shared : raft;
        }
    }
    return { firstModelZMm: model.z, contactZMm: stack[0].layer.z, layers: stack.length };
}

function classifyAuxiliary(tp, parser) {
    if (parser.inConfig && !parser.configClosed) {
        const reason = "The G-code config block is incomplete.";
        return { raft: { reason }, draftShield: { reason } };
    }
    const { raft_layers: layers, draft_shield: mode, skirt_height: height } = tp.config;
    const result = {};
    if (layers !== undefined && layers !== "0") {
        result.raft = /^\d+$/.test(layers) && Number(layers) > 0 && tp.markers.layerMarkers
            ? classifyRaft(tp, Number(layers)) : { reason: "Raft layer count or layer markers unavailable." };
    }
    if (mode !== undefined && mode !== "disabled") {
        const limited = mode === "limited" && /^\d+$/.test(height) && Number(height) > 0;
        const skirt = ROLES.indexOf("skirt"), shield = ROLES.indexOf("draft_shield");
        if ((mode !== "enabled" && !limited) || !tp.markers.layerMarkers || Object.keys(tp.featureNames).some((name) => name.toLowerCase() === "skirt/brim")) {
            result.draftShield = { reason: "Draft shield mode, skirt height or separate skirt markers unavailable." };
        } else {
            let printed = 0;
            for (const layer of tp.layers) {
                let found = false;
                for (let i = layer.firstMove; i < layer.endMove; i++) {
                    if (tp.kind[i] !== EXTRUDE || tp.roles[i] !== skirt) continue;
                    found = true;
                    tp.roles[i] = shield;
                }
                if (found) printed++;
                if (limited && printed >= Number(height)) break;
            }
            result.draftShield = { layers: printed };
        }
    }
    return result;
}

/** Parsed toolpath: typed move arrays plus layers, header totals and settings. Coordinates are bed coordinates. */
export class Toolpath {
    constructor(p) {
        this.pts = p.pts.final();
        this.kind = p.kind.final();
        this.roles = p.roles.final();
        this.tools = p.tools.final();
        this.widths = p.widths.final();
        this.heights = p.heights.final();
        this.feeds = p.feeds.final();
        this.des = p.des.final();
        this.lines = p.lines.final();
        this.layers = p.layers;
        this.header = p.h;
        this.config = p.config;
        this.markers = p.markers;
        this.lineCount = p.lineNo;
        this.extrusionMode = p.positioning.relativeE && !p.positioning.absoluteE ? "relative"
            : p.positioning.absoluteE && !p.positioning.relativeE ? "absolute"
                : p.positioning.absoluteE || p.positioning.relativeE ? "mixed" : "default (absolute)";
        this.featureNames = Object.fromEntries(p.featureNames);
        this.filamentDiameter = Number(String(this.config.filament_diameter ?? "1.75").split(",")[0]) || 1.75;
        this.moves = this.kind.length;
        // Per-tool config lists from the slicer's config block; an entry is null when it is missing or not a number.
        this.toolConfig = {
            diameterMm: configList(this.config.filament_diameter, /,/),
            densityGPerCm3: configList(this.config.filament_density, /,/),
            type: this.config.filament_type?.split(/[;,]/).map((v) => v.trim() || null) ?? [],
            nozzle: configList(this.config.filament_map, /[,;]/),
            colour: this.config.filament_colour?.split(/[;,]/).map((v) => /^#[\da-f]{6}$/i.test(v) ? v : null) ?? [],
        };
        this.usedTools = usedTools(this);
        this.offsets = toolOffsets(this);
        this.shifts = gcodeBedOffset(this).differs ? this.offsets : null;
        this.toolChanges = p.toolEvents.map((event) => ({ ...event, layer: this.layerOf(event.move) }));
        this.toolChangesDropped = p.toolEventsDropped;
        this.controlTools = Object.fromEntries([...p.controlTools].sort((a, b) => a[0] - b[0]));
        this.controlToolsDropped = p.controlToolsDropped;
        this.unmodelled = [...p.unmodelled].map(([command, e]) => ({
            command, count: e.count, firstLine: e.firstLine, meaning: UNMODELLED.get(command), ...(e.values.size ? { values: [...e.values].sort((a, b) => a - b) } : {}),
        }));
        this.auxiliary = classifyAuxiliary(this, p);
        this.totals = this.computeTotals();
    }

    start(i) {
        return [this.pts[i * 3], this.pts[i * 3 + 1], this.pts[i * 3 + 2]];
    }

    end(i) {
        return [this.pts[i * 3 + 3], this.pts[i * 3 + 4], this.pts[i * 3 + 5]];
    }

    length(i) {
        const p = this.pts;
        const k = i * 3;
        return Math.hypot(p[k + 3] - p[k], p[k + 4] - p[k + 1], p[k + 5] - p[k + 2]);
    }

    // Time at the commanded feedrate, without acceleration. Slicer estimates are longer.
    moveSeconds(i) {
        const f = this.feeds[i];
        if (!(f > 0)) return 0;
        const len = this.kind[i] === NO_XY ? Math.abs(this.pts[i * 3 + 5] - this.pts[i * 3 + 2]) : this.length(i);
        return len / (f / 60);
    }

    rangeStats(from, to) {
        const roles = {};
        const tools = this.usedTools.length > 1 ? {} : null;
        let extrusions = 0, travels = 0, filament = 0, retract = 0, unretract = 0, travelMm = 0, seconds = 0;
        const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
        for (let i = from; i < to; i++) {
            seconds += this.moveSeconds(i);
            const kind = this.kind[i];
            const de = this.des[i];
            // Slicers report filament as the E pushed while the nozzle moves. E with no X/Y motion is
            // a retract or the unretract/prime that refills it, so it is counted separately.
            if (de > 0 && kind === EXTRUDE) filament += de;
            else if (de > 0) unretract += de;
            else retract -= de;
            if (kind === EXTRUDE) {
                extrusions++;
                const len = this.length(i);
                const name = ROLES[this.roles[i]];
                const r = roles[name] ??= { moves: 0, pathMm: 0, filamentMm: 0, widthMm: [Infinity, -Infinity] };
                r.moves++;
                r.pathMm += len;
                r.filamentMm += de;
                if (tools) {
                    const t = tools[this.tools[i]] ??= { moves: 0, pathMm: 0, filamentMm: 0, roles: {} };
                    t.moves++;
                    t.pathMm += len;
                    t.filamentMm += de;
                    const tr = t.roles[name] ??= { moves: 0, pathMm: 0, filamentMm: 0 };
                    tr.moves++;
                    tr.pathMm += len;
                    tr.filamentMm += de;
                }
                const w = this.widths[i];
                if (w > 0) {
                    if (w < r.widthMm[0]) r.widthMm[0] = w;
                    if (w > r.widthMm[1]) r.widthMm[1] = w;
                }
                for (let k = 0; k < 3; k++) {
                    const shift = this.offsets?.[this.tools[i]]?.[k] ?? 0;
                    const a = this.pts[i * 3 + k] + shift, b = this.pts[i * 3 + 3 + k] + shift;
                    bounds.min[k] = Math.min(bounds.min[k], a, b);
                    bounds.max[k] = Math.max(bounds.max[k], a, b);
                }
            } else if (kind === TRAVEL) {
                travels++;
                travelMm += this.length(i);
            }
        }
        for (const r of Object.values(roles)) {
            r.pathMm = round(r.pathMm);
            r.filamentMm = round(r.filamentMm, 4);
            r.widthMm = r.widthMm[0] === Infinity ? null : [round(r.widthMm[0]), round(r.widthMm[1])];
        }
        for (const t of Object.values(tools ?? {})) {
            t.pathMm = round(t.pathMm);
            t.filamentMm = round(t.filamentMm, 4);
            for (const r of Object.values(t.roles)) {
                r.pathMm = round(r.pathMm);
                r.filamentMm = round(r.filamentMm, 4);
            }
        }
        return {
            extrusionMoves: extrusions, travelMoves: travels, travelMm: round(travelMm), filamentMm: round(filament, 4),
            retractedMm: round(retract, 4), unretractedMm: round(unretract, 4), secondsNoAccel: round(seconds, 1),
            boundsMm: bounds.min[0] === Infinity ? null : { min: bounds.min.map((v) => round(v, 4)), max: bounds.max.map((v) => round(v, 4)) }, roles,
            ...(tools ? { tools } : {}),
        };
    }

    computeTotals() {
        const all = this.rangeStats(0, this.moves);
        const first = this.layers[0]?.firstMove ?? this.moves;
        const prelude = this.rangeStats(0, first);
        let maxLayerMoves = 0;
        for (const layer of this.layers) {
            let n = 0;
            for (let i = layer.firstMove; i < layer.endMove; i++) if (this.kind[i] === EXTRUDE) n++;
            layer.extrusionMoves = n;
            maxLayerMoves = Math.max(maxLayerMoves, n);
        }
        return { ...all, beforeFirstLayer: { extrusionMoves: prelude.extrusionMoves, filamentMm: prelude.filamentMm }, maxLayerExtrusionMoves: maxLayerMoves };
    }

    layerStats(index) {
        const layer = this.layers[index];
        if (!layer) return null;
        const stats = this.rangeStats(layer.firstMove, layer.endMove);
        const next = this.layers[index + 1];
        const m73 = layer.m73RemainingMin !== null && next?.m73RemainingMin !== null && next
            ? (layer.m73RemainingMin - next.m73RemainingMin) * 60 : null;
        return {
            layer: index, zMm: round(layer.z), heightMm: round(layer.height), gcodeLine: layer.line, moves: layer.endMove - layer.firstMove,
            ...stats, slicerSecondsFromM73: m73,
        };
    }

    // Volumetric flow and the filament a move should use for its width and height (rounded-rectangle
    // bead model used by Slic3r-family slicers).
    inspect(i) {
        const len = this.length(i);
        const de = this.des[i];
        const w = this.widths[i], h = this.heights[i];
        const tool = this.tools[i];
        const diameter = this.toolConfig.diameterMm[tool] ?? (tool === 0 ? this.filamentDiameter : null);
        const area = diameter > 0 ? Math.PI * (diameter / 2) ** 2 : null;
        const seconds = this.moveSeconds(i);
        const bead = w > 0 && h > 0 ? (w - h) * h + Math.PI * (h / 2) ** 2 : null;
        const expected = area && bead && len > 0 ? (bead * len) / area : null;
        return {
            move: i, gcodeLine: this.lines[i], kind: ["travel", "extrude", "wipe", "no_xy"][this.kind[i]],
            role: ROLES[this.roles[i]], tool: this.tools[i], widthMm: round(w), heightMm: round(h), feedrateMmPerMin: round(this.feeds[i], 1),
            speedMmPerS: round(this.feeds[i] / 60, 2), lengthMm: round(len, 4), filamentMm: round(de, 5),
            slot: tool + 1, nozzle: this.toolConfig.nozzle[tool] ?? null, material: this.toolConfig.type[tool] ?? null,
            volumetricFlowMm3PerS: area && seconds > 0 && de > 0 ? round((de * area) / seconds, 3) : null,
            flowRatio: expected && de > 0 ? round(de / expected, 3) : null,
            fromBed: this.start(i).map((v) => round(v, 4)), toBed: this.end(i).map((v) => round(v, 4)),
        };
    }

    layerOf(move) {
        let lo = 0, hi = this.layers.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const layer = this.layers[mid];
            if (move < layer.firstMove) hi = mid - 1;
            else if (move >= layer.endMove) lo = mid + 1;
            else return mid;
        }
        return -1;
    }
}

/**
 * Tool (virtual filament) use: which tools extruded, and how many tool changes happened and in how many layers.
 * Changes inside one layer's Z are counted per layer, not as layers. Null when the G-code never selects a tool.
 */
export function toolSummary(tp) {
    const changes = tp.toolChanges.filter((e) => e.from !== null);
    if (!tp.toolChanges.length && !tp.toolChangesDropped) return null;
    const perLayer = new Map();
    for (const e of changes) perLayer.set(e.layer, (perLayer.get(e.layer) ?? 0) + 1);
    return {
        used: tp.usedTools,
        changes: changes.length + tp.toolChangesDropped,
        events: changes.slice(0, 50),
        ...(changes.length > 50 && { more: changes.length - 50 }),
        layersWithChanges: [...perLayer.keys()].filter((l) => l >= 0).length,
        maxChangesInOneLayer: Math.max(0, ...[...perLayer].filter(([l]) => l >= 0).map(([, n]) => n)),
        beforeFirstLayer: perLayer.get(-1) ?? 0,
        ...(tp.toolChangesDropped ? { recordsDropped: tp.toolChangesDropped } : {}),
        ...(Object.keys(tp.controlTools).length ? { controlCodesIgnored: tp.controlTools } : {}),
        ...(tp.controlToolsDropped ? { controlCodesNotListed: tp.controlToolsDropped } : {}),
    };
}

/** Slicer labels this parser does not know. Their moves are drawn and counted under the role "other". */
export function unknownFeatures(tp) {
    return Object.entries(tp.featureNames).filter(([, role]) => role === "other").map(([name]) => name);
}

export function summarizeHeader(tp) {
    const tools = toolSummary(tp);
    const unknown = unknownFeatures(tp);
    return {
        generator: tp.header.generator,
        dialect: tp.markers.dialect ?? (tp.markers.featureMarkers ? "unknown" : "no markers"),
        extrusion: tp.extrusionMode,
        header: tp.header,
        settings: tp.config,
        featureNames: tp.featureNames,
        ...(Object.keys(tp.auxiliary).length ? { auxiliary: tp.auxiliary } : {}),
        ...(tools ? { tools } : {}),
        ...(tp.unmodelled.length ? { unmodelledCommands: tp.unmodelled } : {}),
        ...(unknown.length ? { unknownFeatures: unknown } : {}),
    };
}
