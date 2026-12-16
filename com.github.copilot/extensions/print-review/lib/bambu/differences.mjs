// SPDX-License-Identifier: MIT
// Descriptive evidence only. None of these results participates in Studio verification.
import { GcodeParser, EXTRUDE } from "../gcode.mjs";
import { extruderOf, parseExtruderOffsets } from "../extruder-offset.mjs";
import { readConfigBlock } from "../settings.mjs";
import { boundedData } from "../toolpath.mjs";

const BLOCK = /^; (HEADER|CONFIG|EXECUTABLE)_BLOCK_(START|END)\b/;

export function* bodyLines(buffer) {
    if (typeof buffer === "string") buffer = Buffer.from(buffer);
    let skip = false, line = 0, bodyLine = 0;
    for (let start = 0; start <= buffer.length;) {
        const nl = buffer.indexOf(10, start);
        const end = nl < 0 ? buffer.length : nl;
        const raw = buffer.toString("utf8", start, nl >= 0 && buffer[end - 1] === 13 ? end - 1 : end);
        start = end + 1;
        line++;
        const m = BLOCK.exec(raw);
        if (m && m[1] !== "EXECUTABLE") skip = m[2] === "START";
        else if (!skip) yield { raw, line, bodyLine: ++bodyLine };
    }
}

// Add decimal coordinates in integer units of the *finest* input. In particular a
// delta of 0.3 - 0.2 in absolute mode must equal a relative E0.1.
function places(n) {
    const [digits, exponent = 0] = String(n).split("e");
    return Math.max(0, (digits.split(".")[1]?.length ?? 0) - Number(exponent));
}

function decimalSum(a, b) {
    const scale = 10 ** Math.max(places(a), places(b));
    const x = Math.round(a * scale), y = Math.round(b * scale);
    const value = (x + y) / scale;
    if (![x, y, x + y].every(Number.isSafeInteger) || x / scale !== a || y / scale !== b || Math.round(value * scale) !== x + y) {
        return null;
    }
    return value;
}

function config(buffer) {
    const block = readConfigBlock(buffer);
    const get = (key) => block?.entries.get(key);
    const offsets = parseExtruderOffsets(get("extruder_offset"));
    return {
        complete: block?.closed && !block.truncated,
        offsets, invalidOffset: get("extruder_offset") !== undefined && !offsets,
        map: get("filament_map")?.split(/[,;]/).map(Number),
        diameters: get("filament_diameter")?.split(/[,;]/).map(Number),
    };
}

// Keep the digits, including those beyond Number's precision, when comparing
// operands of commands whose effects the parser cannot apply.
function canonicalEffect(command) {
    return command.toUpperCase().replace(/\s+/g, " ").replace(/([A-Z])([+-]?)(\d*)(?:\.(\d*))?(?=\s|$)/g,
        (raw, letter, sign, whole, fraction = "") => {
            if (!whole && !fraction) return raw;
            const decimal = fraction.replace(/0+$/, "");
            const value = (whole.replace(/^0+/, "") || "0") + (decimal ? `.${decimal}` : "");
            return letter + (sign === "-" && value !== "0" ? "-" : "") + value;
        });
}

function* layers(buffer, settings) {
    let motion, imprecise;
    const unknown = new Set();
    const add = (a, b, axis) => {
        const v = decimalSum(a, b);
        if (v !== null) return v;
        if (axis) unknown.add(axis);
        // A relative E move gives the delta directly. Only a future absolute
        // move depends on the running E register.
        if (axis === "E") return a + b;
        imprecise = true;
        return a + b;
    };
    const parser = new GcodeParser(null, { add, move: (m) => { motion = m; } });
    const group = (index) => ({ index, extrusion: [], travel: [], progress: [], annotations: [], effects: [], reasons: [] });
    let block = group(null), custom = false, deposits = 0;
    for (const { raw, line, bodyLine } of bodyLines(buffer)) {
        if (/^;\s*(?:CHANGE_LAYER|LAYER_CHANGE)\b/.test(raw)) {
            yield block;
            block = group(parser.markers.layerMarkers);
            custom = false;
        }
        const semicolon = raw.indexOf(";");
        const command = (semicolon < 0 ? raw : raw.slice(0, semicolon)).trim();
        const annotation = semicolon < 0 ? "" : raw.slice(semicolon).trimEnd();
        if (/^;\s*(?:FEATURE|TYPE):/i.test(annotation)) custom = /:\s*Custom\b/i.test(annotation);
        if (/^;\s*(?:EXECUTABLE_BLOCK_END|(?:machine|filament)[ _]end[ _]gcode|stop printing object)/i.test(annotation)) custom = true;
        const where = { line, bodyLine, layer: custom ? null : block.index };
        if (annotation) block.annotations.push({ ...where, text: annotation });
        imprecise = unknown.size > (parser.relE && unknown.has("E") ? 1 : 0);
        if (/^G0*(?:0|1|2|3|92)[A-Z]/i.test(command)) {
            for (const axis of command.toUpperCase().match(/[XYZE]/g) ?? []) unknown.add(axis);
            imprecise = true;
            block.reasons.push(`Unsupported motion format at line ${line}`);
        } else if (/^G0*(?:0|1|2|3|92)\b/i.test(command)) {
            const reset = /^G0*92\b/i.test(command);
            for (const [, letter, value] of command.matchAll(/\s([XYZIJE])([^\s]*)/gi)) {
                const axis = letter.toUpperCase();
                if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value) || value.replace(/[.+-]/g, "").replace(/^0+|0+$/g, "").length > 15 ||
                    !Number.isFinite(Number(value)) || (Number(value) === 0 && /[1-9]/.test(value))) {
                    imprecise = true;
                    if ("XYZE".includes(axis)) unknown.add(axis);
                    block.reasons.push(`Unresolved decimal precision at line ${line}`);
                } else if (reset || !(axis === "E" ? parser.relE : parser.relXYZ)) {
                    unknown.delete(axis);
                }
            }
        }
        motion = null;
        parser.lineNo = line - 1;
        parser.line(raw);
        if (block.index !== null) {
            block.z = parser.layer.z ?? parser.layer.maxExtrudeZ;
            block.height = parser.layer.height;
        }
        if (!command) continue;
        if (/^M0*73\b/i.test(command)) {
            block.progress.push({ ...where, text: command });
            continue;
        }
        if (/^(?:M0*(?:221|600)|G0*1[01])\b/i.test(command)) {
            block.effects.push({ ...where, text: command, value: canonicalEffect(command), deposits });
        }
        if (!motion) {
            block.travel.push({ ...where, text: command });
            continue;
        }
        const { kind, tool, from, to, de, arc, feed } = motion;
        block.hasMotion = true;
        const offset = settings.offsets?.[extruderOf(tool, settings.offsets.length, settings.map)];
        if (offset) for (const p of [from, to]) for (const k of [0, 1]) p[k] = add(p[k], offset[k]);
        const move = { ...where, tool, from, to, de, arc };
        if (kind !== EXTRUDE) {
            // A word the parser couldn't resolve is not evidence of a missing pass.
            if (imprecise && /E/i.test(command)) block.extrusion.push({ ...move, unresolved: true });
            block.travel.push({ ...move, text: command });
            continue;
        }
        if (Number.isFinite(feed)) block.travel.push({ ...where, text: `F${feed}` });
        if (arc && ((!arc[1] && !arc[2]) || /\s[RP]/i.test(command))) {
            block.reasons.push(`Unsupported arc at line ${line}`);
            move.unresolved = true;
        }
        if (imprecise) {
            block.reasons.push(`Unresolved decimal precision at line ${line}`);
            move.unresolved = true;
        }
        move.diameter = settings.diameters?.[tool] ?? settings.diameters?.[0];
        block.extrusion.push(move);
        deposits++;
    }
    yield block;
}

const pathKey = (m) => JSON.stringify([m.tool, m.from, m.to, m.arc]);
const textKey = (m) => m.to ? JSON.stringify([m.text, m.tool, m.to, m.arc, m.de]) : m.text;

function changeOf(a, b, amounts) {
    if (a?.unresolved || b?.unresolved) return null;
    if (!a) return "added";
    if (!b) return "missing";
    if (a.tool !== b.tool) return "tool";
    if (pathKey(a) !== pathKey(b)) return "path";
    if (amounts && (a.de !== b.de || a.diameter !== b.diameter)) return "amount";
    return null;
}

// Rejoin at the next common command/path after an insertion or deletion, rather
// than charging every subsequent move to the first unmatched line.
function* pairs(a, b, key) {
    let i = 0, j = 0, nextA, nextB;
    const index = (rows) => {
        const map = new Map();
        for (let n = rows.length - 1; n >= 0; n--) {
            const k = key(rows[n]);
            if (!map.has(k)) map.set(k, []);
            map.get(k).push(n);
        }
        return map;
    };
    const next = (map, row, at) => {
        const list = map.get(key(row));
        while (list?.at(-1) < at) list.pop();
        return list?.at(-1) - at;
    };
    while (i < a.length && j < b.length) {
        if (key(a[i]) !== key(b[j])) {
            const da = next(nextA ??= index(a), b[j], i);
            const db = next(nextB ??= index(b), a[i], j);
            if (da && (!db || da <= db)) {
                yield [a[i++], null];
                continue;
            }
            if (db) {
                yield [null, b[j++]];
                continue;
            }
        }
        yield [a[i++], b[j++]];
    }
    while (i < a.length) yield [a[i++], null];
    while (j < b.length) yield [null, b[j++]];
}

function rounding(a, b) {
    const match = (s) => /^(;\s*[\w ]+: ?)(-?\d+\.\d+)$/.exec(s);
    const x = match(a), y = match(b);
    if (!x || !y || x[1] !== y[1]) return false;
    const delta = decimalSum(Number(x[2]), -Number(y[2]));
    return delta !== null && Math.abs(delta) <= 10 ** -Math.max(places(x[2]), places(y[2]));
}

function estimates(a, b) {
    const metric = (x, y) => ({ a: x ?? null, b: y ?? null,
        delta: Number.isFinite(x) && Number.isFinite(y) ? decimalSum(y, -x) ?? y - x : null });
    const weight = (p) => Array.isArray(p?.filaments) && p.filaments.length && p.filaments.every((f) => Number.isFinite(f?.total_used_g))
        ? p.filaments.reduce((n, f) => n + f.total_used_g, 0) : null;
    return { estimatedPrintS: metric(a?.total_predication, b?.total_predication), filamentWeightG: metric(weight(a), weight(b)) };
}

export function explainStage(a, b, settings, reviewedResult, result) {
    if (!b?.length) return { status: "unavailable", reason: "No G-code" };
    const out = { settings, estimates: estimates(reviewedResult?.sliced_plates?.[0], result?.sliced_plates?.[0]),
        annotations: [], progress: [], travel: [], extrusion: [], reasons: [] };
    let untilA = Infinity, untilB = Infinity;
    let deposits = 0, motionA = false, motionB = false;
    try {
        const ca = config(a), cb = config(b);
        if (!ca.complete || !cb.complete) out.reasons.push("Incomplete settings block");
        if (ca.invalidOffset || cb.invalidOffset) {
            out.unplaced = true;
            out.reasons.push("Unreadable extruder offset");
        }
        const invalidDiameter = (c) => c.diameters?.some((d) => !Number.isFinite(d) || d <= 0);
        if (invalidDiameter(ca) || invalidDiameter(cb) || Boolean(ca.diameters) !== Boolean(cb.diameters)) {
            untilA = untilB = 0;
            out.reasons.push("Filament diameter unavailable; amounts not established");
        }
        const left = layers(a, ca), right = layers(b, cb);
        for (;;) {
            const x = left.next().value, y = right.next().value;
            if (!x && !y) break;
            motionA ||= x?.hasMotion;
            motionB ||= y?.hasMotion;
            for (const msg of new Set(x?.reasons)) out.reasons.push(`A: ${msg}`);
            for (const msg of new Set(y?.reasons)) out.reasons.push(`B: ${msg}`);
            for (const name of ["annotations", "progress", "travel"]) {
                for (const [a, b] of pairs(x?.[name] ?? [], y?.[name] ?? [], textKey)) {
                    if (!a || !b || textKey(a) !== textKey(b)) out[name].push({ a, b });
                }
            }
            const schedule = x && y && x.z === y.z && x.height === y.height;
            if (!schedule && !out.schedule) {
                const at = (group) => group ? { z: group.z, height: group.height } : null;
                const describe = (group) => group ? `Z ${group.z ?? "?"}, height ${group.height ?? "?"} mm` : "no layer";
                out.schedule = { layer: (x ?? y).index, a: at(x), b: at(y) };
                out.reasons.push(`Layer schedules differ from layer ${out.schedule.layer + 1}: A ${describe(x)}, B ${describe(y)}`);
            }
            // A one-sided pass advances only its own file. Bound amount evidence
            // by each move's source line, not its position in the paired output.
            for (const [i, effect] of (x?.effects ?? []).entries()) {
                const other = y?.effects[i];
                if (effect.value === other?.value && effect.deposits === other.deposits) continue;
                untilA = Math.min(untilA, effect.line);
                if (other) untilB = Math.min(untilB, other.line);
                out.reasons.push(`Unmodelled ${effect.text} at A line ${effect.line}${other ? ` vs ${other.text} at B line ${other.line}` : ""}; subsequent amounts not established`);
            }
            for (const effect of y?.effects.slice(x?.effects.length ?? 0) ?? []) {
                untilB = Math.min(untilB, effect.line);
                out.reasons.push(`Unmodelled ${effect.text} at B line ${effect.line}; subsequent amounts not established`);
            }
            if (schedule && !out.unplaced) {
                for (const [a, b] of pairs(x.extrusion, y.extrusion, pathKey)) {
                    const change = changeOf(a, b, a?.line < untilA && b?.line < untilB);
                    if (change) out.extrusion.push({ change, a, b });
                }
            }
            deposits += x?.extrusion.length ?? 0;
        }
        out.parsed = Boolean(motionA && motionB);
        if (!out.parsed) {
            out.extrusion = [];
            out.reasons.push(`No readable motion on ${motionA ? "B" : "A"}`);
        } else if (!deposits && !out.extrusion.length) out.reasons.push("No resolved extrusion moves");
        if (!out.extrusion.length && !out.reasons.length) {
            for (const row of out.annotations) if (rounding(row.a?.text, row.b?.text)) row.rounding = true;
        }
    } catch (error) {
        out.reasons.push(error.message);
    }
    out.status = out.extrusion.length ? "differs" : out.reasons.length ? "not_established" : "unchanged";
    return out;
}

export function describeStage(stage) {
    if (stage.status === "unavailable") return `Unavailable (${stage.reason})`;
    const rows = [`Extrusion ${stage.status.replace("_", " ")}`];
    const first = stage.extrusion[0];
    const layer = (first?.a ?? first?.b)?.layer;
    if (first) {
        const n = stage.extrusion.length;
        const at = [first.a && `A line ${first.a.line}`, first.b && `B line ${first.b.line}`].filter(Boolean).join(", ");
        rows.push(`${n} changed move${n === 1 ? "" : "s"}${layer != null ? ` from layer ${layer + 1}` : ""} (${first.change}, ${at})`);
    }
    for (const [name, label] of [["annotations", "annotations"], ["progress", "progress"], ["travel", "travel/other commands"]]) {
        if (!stage[name].length) continue;
        const { a, b, rounding } = stage[name].find((r) => r.rounding) ?? stage[name][0];
        rows.push(`${label} ${stage[name].length}${rounding ? " (rounding)" : ""} at body line ${(a ?? b).bodyLine}: ${boundedData(a?.text ?? "–")} → ${boundedData(b?.text ?? "–")}`);
    }
    if (stage.settings.length) {
        const keys = stage.settings.map((d) => d.key === "different_settings_to_system" ? "preset edit marker" : d.key);
        rows.push(`settings: ${boundedData(keys.join(", "))}`);
    }
    const { estimatedPrintS: time, filamentWeightG: weight } = stage.estimates;
    const delta = (v, unit) => v === null ? "unavailable" : `${v > 0 ? "+" : ""}${v} ${unit}`;
    rows.push(`estimates: time ${delta(time.delta, "s")}, filament ${delta(weight.delta, "g")}`);
    if (stage.reasons.length) rows.push(stage.reasons[0], ...(stage.reasons.length > 1 ? [`${stage.reasons.length - 1} more in export.json`] : []));
    return rows.join("; ");
}
