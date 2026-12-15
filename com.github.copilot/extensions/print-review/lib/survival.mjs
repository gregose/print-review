// SPDX-License-Identifier: MIT
// Work in the slicer's XY frame. The inverse placement includes the tool offset.
import { createHash } from "node:crypto";
import { ruleResult, finding, unavailable } from "./analysis.mjs";
import { MeshIndex, apply, GRID_MM } from "./mesh.mjs";
import { sectionCut, sectionLoops, fitCircle2d, isRound, round } from "./measure.mjs";
import { EXTRUDE, ROLES } from "./gcode.mjs";
import { parseExtruderOffsets } from "./extruder-offset.mjs";

const walls = new Set(["outer_wall", "inner_wall", "overhang_wall"]);
const material = new Set([...walls, "solid_infill", "top_surface", "bottom_surface", "bridge", "gap_fill"]);
const names = {
    wallMissing: "Missing wall", wallWidened: "Widened wall", perimeters: "Fewer perimeters",
    gapClosed: "Closed gap", holeFilled: "Filled hole", pinMissing: "Missing pin", bossMissing: "Missing boss",
    detailMissing: "Missing detail", roofMissing: "Missing roof", floorMissing: "Missing floor",
};
const mm = (x) => round(x, 4);
const xy = (axis, x, y) => axis ? [y, x] : [x, y];
const overlap = (a, b) => a.lo < b.hi && b.lo < a.hi;
const center = (a) => (a.lo + a.hi) / 2;
const width = (a) => a.hi - a.lo;
const hash = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
// Four measured worst-case jobs per automatic check; see docs/development.md.
const WORK = 4 * 178_172_572, REGIONS = 4 * 50;
const COPY_BYTES = 147 * 1024 * 1024;

export function sliceAnalysis(t, modelHash, reason) {
    const { key: sliceKey, inverse, transform, source, tp } = t;
    const inputHash = hash([sliceKey, modelHash, source.sha256, source.plate, t.bedPlacement, transform, t.gcodeOffset]);
    const coverage = { checked: 0, total: tp.layers.length, excluded: 0 };
    const rules = Object.keys(names).map((key) => ruleResult({
        rule: `slice.${key}`, version: 1, inputHash, scope: "Placed model", category: "process risk",
        method: "Mid-layer sections and union of swept extrusion widths on orthogonal transects",
        tolerance: { gridMm: GRID_MM, spacing: "half a line width" }, coverage: { ...coverage },
    }));
    const result = { inputHash, modelHash, sliceKey, placement: t.bedPlacement, rules };
    if (!reason && (!tp.markers.layerMarkers || !tp.markers.dialect || !tp.layers.length)) reason = "Cut heights unavailable";
    if (!reason && !tp.markers.featureMarkers) reason = "Line types unavailable";
    if (!reason && (t.frame !== "model" || (!t.alignedZ && !t.printPlane))) reason = "Placement unavailable";
    if (!reason && t.offsetsDiffer) reason = "Extruder offsets differ";
    if (!reason && tp.config.extruder_offset && !parseExtruderOffsets(tp.config.extruder_offset)) reason = "Extruder offset unavailable";
    if (!reason && (tp.config.spiral_mode === "1" || tp.config.spiral_vase === "1")) reason = "Continuous Z extrusion";
    if (!reason && !modelHash) reason = "Model not loaded";
    const { layers, pts, roles, kind, widths, lines, config } = tp;
    const bytes = [pts, roles, kind, widths, lines].reduce((n, v) => n + v.buffer.byteLength, 0);
    if (reason || bytes > COPY_BYTES) {
        for (const r of rules) unavailable(r, reason ? "skipped" : "interrupted", reason ?? "Toolpath memory limit reached");
        return { result, data: null };
    }
    for (const r of rules) r.status = "pending";
    return { result, data: { inverse, transform, layers, pts, roles, kind, widths, lines, config } };
}

// Intersect a round-ended bead with one scan line. Clip the inclined strip to the
// segment at both ends; at a turn the two end disks overlap and count only once.
function footprint(x, y, u, v, radius, row) {
    const dx = u - x, dy = v - y, h = row - y;
    const length = Math.hypot(dx, dy);
    let lo = Infinity, hi = -Infinity;
    const cap = (a, b) => {
        const w = Math.sqrt(radius * radius - (row - b) ** 2);
        if (w >= 0) { lo = Math.min(lo, a - w); hi = Math.max(hi, a + w); }
    };
    cap(x, y);
    cap(u, v);
    let crossing;
    if (dy) {
        const mid = x + h * dx / dy, span = radius * length / Math.abs(dy);
        const a = dx ? x - h * dy / dx : -Infinity;
        const b = dx ? u - (row - v) * dy / dx : Infinity;
        if (dx || (row >= Math.min(y, v) && row <= Math.max(y, v))) {
            const l = Math.max(mid - span, Math.min(a, b)), r = Math.min(mid + span, Math.max(a, b));
            if (l <= r) { lo = Math.min(lo, l); hi = Math.max(hi, r); }
        }
        if (row >= Math.min(y, v) && row < Math.max(y, v) && Math.abs(dy) >= Math.abs(dx)) crossing = mid;
    }
    return lo < hi ? { lo, hi, crossing } : null;
}

function union(spans) {
    const out = [];
    for (const s of spans.sort((a, b) => a.lo - b.lo)) {
        const last = out.at(-1);
        if (last && last.hi >= s.lo) last.hi = Math.max(last.hi, s.hi);
        else out.push({ lo: s.lo, hi: s.hi });
    }
    return out;
}

function subtract({ lo, hi }, occupied) {
    const out = [];
    for (const span of occupied) {
        if (span.hi <= lo) continue;
        if (span.lo >= hi) break;
        if (span.lo > lo) out.push({ lo, hi: span.lo });
        lo = Math.max(lo, span.hi);
    }
    if (hi > lo) out.push({ lo, hi });
    return out;
}

// Material shared by every cut out to the requested skin depth is internal.
// A break in that stack exposes the current cut to a roof or floor.
function interior(stack, axis, y) {
    if (!stack.length) return null;
    let common = spansAt(stack[0], axis, y);
    for (let i = 1; i < stack.length && common.length; i++) {
        const spans = spansAt(stack[i], axis, y);
        const next = [];
        let j = 0;
        for (const a of common) {
            while (j < spans.length && spans[j].hi <= a.lo) j++;
            for (let k = j; k < spans.length && spans[k].lo < a.hi; k++) {
                next.push({ lo: Math.max(a.lo, spans[k].lo), hi: Math.min(a.hi, spans[k].hi) });
            }
        }
        common = next;
    }
    return common;
}

function section(index, inverse, z) {
    const plane = { normal: inverse.slice(8, 11), offset: inverse[11] };
    const cut = sectionCut(index, "z", z, plane);
    // A plane through an STL vertex can cross several incident edges at
    // that exact vertex. Drop the zero-length links, not the whole contour.
    const vertices = new Map();
    const endpoint = (e) => {
        const p = cut.pointOfEdge.get(e);
        for (const v of [index.EV[e * 2], index.EV[e * 2 + 1]]) {
            if (p.every((x, k) => x === index.V[v * 3 + k])) {
                if (!vertices.has(v)) vertices.set(v, e);
                return vertices.get(v);
            }
        }
        return e;
    };
    cut.segments = cut.segments.filter((s) => {
        s.from = endpoint(s.from);
        s.to = endpoint(s.to);
        return s.from !== s.to;
    });
    const loops = sectionLoops(cut);
    if (loops.some((l) => !l.closed)) return null;
    return loops.filter((l) => l.area).map(({ points, area }) => {
        const path = points.map((p) => apply(inverse, p));
        const bounds = [0, 1].map((k) => path.reduce(({ lo, hi }, p) =>
            ({ lo: Math.min(lo, p[k]), hi: Math.max(hi, p[k]) }), { lo: Infinity, hi: -Infinity }));
        const fit = path.length >= 6 && fitCircle2d(path.map(([x, y]) => [x - center(bounds[0]), y - center(bounds[1])]));
        const circle = fit && isRound(fit.maxDev, fit.r, path.length) &&
            bounds.every((b) => Math.abs(width(b) - 2 * fit.r) <= 2 * fit.maxDev + GRID_MM);
        return { path, bounds, circle, hole: area < 0 };
    });
}

function spansAt(loops, axis, y) {
    const hits = [];
    for (const loop of loops) {
        const b = loop.bounds[1 - axis];
        if (y <= b.lo || y >= b.hi) continue;
        let p = loop.path.at(-1);
        for (const q of loop.path) {
            const a = p[1 - axis], b = q[1 - axis];
            if ((a > y) !== (b > y)) {
                const slope = (q[axis] - p[axis]) / (b - a);
                hits.push({ x: p[axis] + (y - a) * slope, loop, slope, direction: Math.sign(a - b) * (axis ? -1 : 1) });
            }
            p = q;
        }
    }
    const spans = [];
    let start, winding = 0;
    for (const hit of hits.sort((a, b) => a.x - b.x)) {
        if (!winding) start = hit;
        winding += hit.direction;
        if (!winding && hit.x - start.x > GRID_MM) spans.push({ lo: start.x, hi: hit.x, left: start, right: hit });
    }
    return spans;
}

function layerMoves(data, layer) {
    const { pts, kind, widths, roles } = data;
    const moves = [];
    let model = false, auxiliary = false;
    for (let i = layer.firstMove; i < layer.endMove; i++) {
        if (kind[i] !== EXTRUDE) continue;
        const role = ROLES[roles[i]];
        if (!role || role === "other") return { reason: "Line type unavailable" };
        if (role === "sparse_infill") model = true;
        if (!material.has(role)) { auxiliary = true; continue; }
        if (!(widths[i] > 0 && Number.isFinite(widths[i]))) return { reason: "Line width unavailable" };
        const k = i * 3;
        moves.push({ i, role, a: [pts[k], pts[k + 1]], b: [pts[k + 3], pts[k + 4]], radius: widths[i] / 2 });
    }
    if (!model && !moves.length && auxiliary) return { excluded: true };
    return { moves };
}

function layerSettings(config, moves, first) {
    const nozzle = Number(config.nozzle_diameter);
    const size = (v) => String(v).endsWith("%") ? parseFloat(v) * nozzle / 100 : Number(v);
    const initial = first && size(config.initial_layer_line_width);
    const outer = initial || size(config.outer_wall_line_width ?? config.external_perimeter_extrusion_width) ||
        size(config.line_width) || nozzle || moves.find((m) => walls.has(m.role))?.radius * 2 || moves[0]?.radius * 2;
    const inner = initial || size(config.inner_wall_line_width ?? config.perimeter_extrusion_width) || size(config.line_width) || outer;
    const count = first && config.only_one_wall_first_layer === "1" ? 1 : Number(config.wall_loops ?? config.perimeters);
    return { outer, inner, count, pitch: outer / 2, resolution: Number(config.resolution) || GRID_MM };
}

// A perpendicular wall can turn away from the transect before the final
// perimeter. Check that the innermost offset actually fits at this position.
function distanceToSegment([x, y], a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const length2 = dx * dx + dy * dy;
    const t = length2 && Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / length2));
    return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy);
}

function fits(loop, point, depth) {
    let a = loop.path.at(-1);
    for (const b of loop.path) {
        if (distanceToSegment(point, a, b) + GRID_MM < depth) return false;
        a = b;
    }
    return true;
}

function inspectRow({ axis, y, spans, beads, moves, adjacent, settings, config, emit }) {
    const { outer, inner, count, resolution } = settings;
    const planned = union(beads);
    const note = (key, span, actual, evidence, extra = {}) => {
        const { lo, hi } = span;
        const expectedRole = key === "roofMissing" ? "top_surface" : key === "floorMissing" ? "bottom_surface" : "outer_wall";
        emit({ key, axis, start: xy(axis, lo, y), end: xy(axis, hi, y),
            moves: evidence.map((m) => m.i), observed: {
                modelWidthMm: mm(width(span)), plannedWidthMm: mm(actual), expectedRole,
                roles: [...new Set(evidence.map((m) => m.role))], ...extra,
            } });
    };
    let prior;
    for (const span of spans) {
        const { left, right, lo, hi } = span;
        const loop = left.loop;
        const cross = loop.bounds[1 - axis];
        const inset = Math.min(y - cross.lo, cross.hi - y);
        const along = (edge) => Math.abs(edge.slope) <= 1;
        const parallel = (a, b) => along(a) && along(b) && Math.abs(Math.atan(a.slope) - Math.atan(b.slope)) <= Math.PI / 6;
        if (prior && lo - prior.hi > GRID_MM) {
            const gap = { lo: prior.hi, hi: lo };
            const hole = prior.right.loop === loop && loop.hole;
            const middle = Math.abs(y - center(loop.bounds[1 - axis])) <= GRID_MM;
            if ((hole && loop.circle ? middle : parallel(prior.right, left) && inset >= Math.min(outer, width(cross) / 2) - GRID_MM) &&
                planned.some((s) => s.lo <= gap.lo && s.hi >= gap.hi)) {
                note(hole ? "holeFilled" : "gapClosed", gap, 0, beads.filter((b) => overlap(b, gap)));
            }
        }
        prior = span;
        // A cut along a rib, or through a perimeter turn, does not measure
        // the rib's thickness or the number of passes down its sides.
        const whole = loop === right.loop && !loop.hole;
        if (whole && (width(span) > width(cross) + GRID_MM || inset + GRID_MM < Math.min(outer, width(cross) / 2))) continue;
        const evidence = beads.filter((b) => overlap(b, span));
        const passes = evidence.filter((b) => walls.has(b.role) && b.crossing >= lo && b.crossing <= hi);
        const diameter = whole && loop.circle && Math.abs(y - center(cross)) <= GRID_MM;
        if (whole && loop.circle && !diameter) continue;
        const strip = parallel(left, right) && !loop.circle;
        const narrow = width(span) <= 2 * (outer + (Math.max(1, count || 1) - 1) * inner);
        if (!evidence.length && (diameter || strip && narrow || parallel(left, right) && loop.hole !== right.loop.hole)) {
            const boss = loop.hole !== right.loop.hole && loop.circle && right.loop.circle;
            const small = whole && width(cross) <= outer;
            note(diameter ? "pinMissing" : boss ? "bossMissing" : small ? "detailMissing" : "wallMissing", span, 0, []);
            continue;
        }
        if (strip && narrow && passes.length === 1 && passes[0].diameter > width(span) + resolution) {
            const bead = planned.find((s) => overlap(s, span));
            if (bead && bead.lo <= lo && bead.hi >= hi) note("wallWidened", span, width(bead), evidence);
        }
        // Count passes from each exposed boundary inward, never across both sides of a loop.
        const depth = outer + (count - 1) * inner;
        if (count > 0 && parallel(left, right) && inset >= depth && width(span) >= 2 * depth &&
            !(config.only_one_wall_top === "1" && evidence.some((b) => b.role === "top_surface"))) {
            for (const edge of [left, right]) {
                if (!along(edge)) continue;
                const run = depth * Math.hypot(1, edge.slope);
                if (run * 2 > width(span) + resolution) continue;
                const side = edge === left ? { lo, hi: lo + run } : { lo: hi - run, hi };
                const local = passes.filter((p) => p.crossing >= side.lo && p.crossing <= side.hi);
                const actual = union(local).reduce((n, s) => n + width(s), 0);
                if (local.length < count && actual + resolution < run &&
                    fits(edge.loop, xy(axis, edge === left ? side.hi : side.lo, y), depth)) {
                    note(local.length ? "perimeters" : "wallMissing", side, actual, local, { expectedPerimeters: count, plannedPerimeters: local.length });
                }
            }
        }
        for (const [key, neighbor] of adjacent) {
            if (!neighbor) continue;
            for (const surface of subtract(span, neighbor)) {
                for (const gap of subtract(surface, planned)) {
                    // Reject slivers between diagonal skin passes and at turns:
                    // the unfilled patch must fit a bead in both dimensions.
                    if (width(gap) < outer) continue;
                    const point = xy(axis, center(gap), y);
                    if (moves.every((m) => distanceToSegment(point, m.a, m.b) >= m.radius + outer / 2)) {
                        note(key, gap, 0, [], { uncoveredMm: mm(width(gap)) });
                    }
                }
            }
        }
    }
}

// Merge neighboring transects, then track only through consecutive model cuts.
// Keep the widest witness and its own move references; never sum overlapping widths.
function collect(groups, sample, layer, pitch) {
    const { key, start, end } = sample;
    const matched = groups.filter((g) => g.key === key && g.last + 1 >= layer.index &&
        start.every((v, k) => v <= g.max[k] + pitch + GRID_MM && end[k] >= g.min[k] - pitch - GRID_MM));
    let group = matched[0];
    if (!group) {
        group = { key, min: [...start], max: [...end], first: layer.index, last: layer.index, sample, layer };
        groups.push(group);
    }
    for (const other of matched.slice(1)) {
        group.first = Math.min(group.first, other.first);
        for (let k = 0; k < 2; k++) {
            group.min[k] = Math.min(group.min[k], other.min[k]);
            group.max[k] = Math.max(group.max[k], other.max[k]);
        }
        groups.splice(groups.indexOf(other), 1);
    }
    group.last = layer.index;
    for (let k = 0; k < 2; k++) {
        group.min[k] = Math.min(group.min[k], start[k]);
        group.max[k] = Math.max(group.max[k], end[k]);
    }
    if (sample.observed.modelWidthMm > group.sample.observed.modelWidthMm ||
        (sample.observed.modelWidthMm === group.sample.observed.modelWidthMm && sample.central && !group.sample.central)) {
        Object.assign(group, { sample, layer });
    }
}

function record(group, rule, data, lastChecked) {
    const { first, last, sample, layer, min, max, key } = group;
    const { layers, transform, lines } = data;
    const cutHeightMm = mm(layer.z - layer.height / 2);
    const heightRangeMm = [mm(layers[first].z - layers[first].height), mm(layers[last].z)];
    const point = (x, y, z) => apply(transform, [x, y, z]).map(mm);
    const at = point(...sample.start.map((v, k) => (v + sample.end[k]) / 2), cutHeightMm);
    const corners = heightRangeMm.flatMap((z) => [min[0], max[0]].flatMap((x) => [min[1], max[1]].map((y) => point(x, y, z))));
    const boundsMm = { min: at.map((_, k) => Math.min(...corners.map((p) => p[k]))), max: at.map((_, k) => Math.max(...corners.map((p) => p[k]))) };
    const moves = sample.moves.map((move) => ({ move, line: lines[move] }));
    const location = { at, boundsMm, layer: layer.index, layerRange: [first, last], heightRangeMm, cutHeightMm, moves };
    const observed = { ...sample.observed, checkedLayers: Math.max(0, Math.min(last, lastChecked) - first + 1), totalLayers: last - first + 1 };
    const text = `${names[key]} · ${observed.modelWidthMm} mm`;
    finding(rule, { text, location, observed, region: boundsMm, severity: ["perimeters", "wallWidened"].includes(key) ? "medium" : "high" });
}

export function checkSurvival(positions, { result, data, retry = false, workLimit = WORK * (retry ? 2 : 1) }) {
    if (!data) return result;
    const { layers, inverse, config } = data;
    const rules = Object.fromEntries(result.rules.map((r) => [r.rule.slice(6), r]));
    const index = new MeshIndex(positions, { spatial: false });
    const groups = [], cuts = new Map();
    const coverage = { checked: 0, total: layers.length, excluded: 0, transects: 0, work: 0 };
    let gap, interrupted, lastChecked = -1;
    function cut(i) {
        if (!layers[i]) return [];
        const { z, height } = layers[i];
        if (!Number.isFinite(z) || !(height > 0 && Number.isFinite(height))) return null;
        if (!cuts.has(i)) {
            coverage.work += index.triangleCount;
            if (coverage.work > workLimit) { interrupted = "Section limit reached"; return null; }
            cuts.set(i, section(index, inverse, z - height / 2));
        }
        return cuts.get(i);
    }
    const regionLimit = REGIONS * (retry ? 2 : 1);
    function shell(direction) {
        const side = direction > 0 ? "top" : "bottom";
        const count = Number(config[`${side}_shell_layers`] ?? config[`${side}_solid_layers`] ?? 1);
        const depth = Number(config[`${side}_shell_thickness`] ?? config[`${side}_solid_min_thickness`] ?? 0);
        return { count, depth };
    }
    function skin(i, direction) {
        const { count, depth } = shell(direction);
        const stack = [];
        if (count === 0) return stack;
        let distance = 0;
        while (stack.length < count || distance + GRID_MM < depth) {
            distance += layers[i].height;
            i += direction;
            if (!layers[i]) return [[]];
            const loops = cut(i);
            if (!loops) { gap ??= "Adjacent cut unavailable"; return []; }
            stack.push(loops);
        }
        return stack;
    }
    // Measure the full skin column at the witness, not just its missing layers.
    function measureSkin({ sample, layer, key }) {
        const direction = key === "roofMissing" ? 1 : -1;
        const { count, depth } = shell(direction);
        const point = sample.start.map((v, k) => (v + sample.end[k]) / 2);
        const inside = (loops) => spansAt(loops, sample.axis, point[1 - sample.axis])
            .some(({ lo, hi }) => lo < point[sample.axis] && point[sample.axis] < hi);
        let i = layer.index;
        let required = 0, planned = 0;
        while (layers[i + direction]) {
            const loops = cut(i + direction);
            if (!loops) return;
            if (!inside(loops)) break;
            i += direction;
        }
        for (let n = 0; layers[i] && (n < count || required + GRID_MM < depth); n++, i -= direction) {
            const loops = cut(i);
            if (!loops) return;
            if (!inside(loops)) break;
            const { moves } = layerMoves(data, layers[i]);
            if (!moves) return;
            required += layers[i].height;
            if (moves.some((m) => distanceToSegment(point, m.a, m.b) <= m.radius)) planned += layers[i].height;
        }
        Object.assign(sample.observed, { requiredDepthMm: mm(required), plannedDepthMm: mm(planned) });
    }
    result.slabs = [];
    scan: for (const layer of layers) {
        const i = layer.index;
        const { moves, reason, excluded } = layerMoves(data, layer);
        if (excluded) { coverage.excluded++; continue; }
        if (reason) { gap ??= reason; continue; }
        const loops = cut(i);
        if (interrupted) break;
        if (!loops) { gap ??= layer.height > 0 ? "Open model section" : "Cut height unavailable"; continue; }
        if (!loops.length) { coverage.excluded++; continue; }
        const settings = layerSettings(config, moves, i === 0);
        const { pitch } = settings;
        if (!(pitch > 0 && Number.isFinite(pitch))) { gap ??= "Line width unavailable"; continue; }
        if (i && layers[i - 1].z >= layer.z) { gap ??= "Non-increasing cut heights"; continue; }
        if (!Number.isInteger(settings.count)) unavailable(rules.perimeters, "skipped", "Wall count unavailable");
        const above = skin(i, 1), below = skin(i, -1);
        if (interrupted) break;
        for (const key of cuts.keys()) if (key < i - below.length) cuts.delete(key);
        const rowCost = [loops, ...above, ...below].flat().reduce((n, loop) => n + loop.path.length, moves.length);
        for (const axis of [0, 1]) {
            const across = 1 - axis;
            const ranges = loops.map((loop) => loop.bounds[across]);
            const centers = new Set(ranges.map(center));
            // Stream the grid: a very small pitch must not allocate the entire scan.
            function* rows() {
                yield* centers;
                for (const { lo, hi } of union(ranges)) {
                    const first = Math.ceil(lo / pitch), end = Math.ceil(hi / pitch);
                    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(end) || (end - first) * rowCost > workLimit) {
                        interrupted = "Section limit reached";
                        return;
                    }
                    for (let k = first; k < end; k++) if (!centers.has(k * pitch)) yield k * pitch;
                }
            }
            for (const y of rows()) {
                coverage.work += rowCost;
                if (coverage.work > workLimit) { interrupted = "Section limit reached"; break scan; }
                const spans = spansAt(loops, axis, y);
                if (!spans.length) continue;
                const beads = [];
                for (const { a, b, radius, role, i } of moves) {
                    if (y < Math.min(a[across], b[across]) - radius || y > Math.max(a[across], b[across]) + radius) continue;
                    const hit = footprint(a[axis], a[across], b[axis], b[across], radius, y);
                    if (hit) beads.push({ ...hit, diameter: radius * 2, role, i });
                }
                coverage.transects++;
                const emit = (sample) => {
                    if (groups.length >= regionLimit) { interrupted = "Region limit reached"; return; }
                    sample.central = centers.has(y);
                    collect(groups, sample, layer, pitch);
                };
                inspectRow({ axis, y, spans, beads, moves, settings, config, emit,
                    adjacent: [["roofMissing", interior(above, axis, y)], ["floorMissing", interior(below, axis, y)]] });
                if (interrupted) break scan;
            }
            if (interrupted) break scan;
        }
        result.slabs.push([mm(layer.z - layer.height), mm(layer.z)]);
        lastChecked = i;
        coverage.checked++;
    }
    for (const g of groups) {
        if (!interrupted && (g.key === "roofMissing" || g.key === "floorMissing")) measureSkin(g);
        record(g, rules[g.key], data, lastChecked);
    }
    for (const rule of result.rules) {
        rule.coverage = coverage;
        if (rule.status !== "pending") continue;
        if (interrupted) unavailable(rule, "interrupted", interrupted);
        else if (gap || !coverage.transects) unavailable(rule, "skipped", gap ?? "No model cuts");
        else rule.status = "completed";
    }
    return result;
}
