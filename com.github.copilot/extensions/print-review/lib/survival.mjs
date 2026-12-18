// SPDX-License-Identifier: MIT
// Work in the slicer's XY frame. The inverse placement includes the tool offset.
import { createHash } from "node:crypto";
import { ruleResult, finding, unavailable, isInterfaceRule } from "./analysis.mjs";
import { checkInterfaces, interfaceRules } from "./interfaces.mjs";
import { MeshIndex, apply, GRID_MM } from "./mesh.mjs";
import { sectionCut, sectionLoops, fitCircle2d, isRound, round } from "./measure.mjs";
import { EXTRUDE, ROLES } from "./gcode.mjs";
import { moveXY, offsetProblem } from "./extruder-offset.mjs";
import { containsPoint, observeModifier } from "./modifier-paths.mjs";
import { checkUnsupported, isUnsupportedRule, unsupportedRules } from "./unsupported.mjs";

const walls = new Set(["outer_wall", "inner_wall", "overhang_wall"]);
const material = new Set([...walls, "solid_infill", "top_surface", "bottom_surface", "bridge", "gap_fill"]);
const names = {
    wallMissing: "Missing wall", wallWidened: "Widened wall", perimeters: "Fewer perimeters",
    gapClosed: "Closed gap", holeFilled: "Filled hole", pinMissing: "Missing pin", bossMissing: "Missing boss",
    detailMissing: "Missing detail", roofMissing: "Missing roof", floorMissing: "Missing floor",
};
// The slicer's fill rule for each slicing mode: union, parity, or every contour as an outline.
const FILL = { regular: "nonzero", even_odd: "evenOdd", close_holes: "positive" };
const EXCLUDED = {
    gapClosed: ["closingDistance", "slopeSliver"], holeFilled: ["closingDistance", "slopeSliver"],
    wallMissing: ["slopeSliver"], wallWidened: ["slopeSliver"], pinMissing: ["slopeSliver"],
    bossMissing: ["slopeSliver"], detailMissing: ["slopeSliver"],
};
const mm = (x) => round(x, 4);
const xy = (axis, x, y) => axis ? [y, x] : [x, y];
const overlap = (a, b) => a.lo < b.hi && b.lo < a.hi;
const center = (a) => (a.lo + a.hi) / 2;
const width = (a) => a.hi - a.lo;
const hash = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
// Four measured worst-case jobs per automatic check; see docs/development.md.
const WORK = 4 * 179_035_414, REGIONS = 4 * 11;
const COPY_BYTES = 184 * 1024 * 1024;
// Four measured worst-case jobs for unsupported extrusion; see docs/development.md.
const UNSUPPORTED_WORK = 4 * 355_866_570, UNSUPPORTED_REGIONS = 4 * 355;

export function sliceAnalysis(t, modelHash, reason) {
    const { key: sliceKey, inverse, transform, source, tp } = t;
    const modifier = t.slice?.modifiers?.[0];
    const requested = t.slice?.overrides ?? {};
    const interfaces = Boolean(tp.totals.roles.support_interface || tp.config.support_interface_filament !== undefined ||
        requested.support_interface_filament !== undefined);
    const inputHash = hash([sliceKey, modelHash, source.sha256, source.plate, t.bedPlacement, transform, t.gcodeOffset,
        ...(interfaces ? [requested, t.jobSha256, tp.config.filament_map] : []),
        ...(modifier ? [t.slice.modifierDigest, 1] : [])]);
    const coverage = { checked: 0, total: tp.layers.length, excluded: 0 };
    const rules = Object.keys(names).map((key) => ruleResult({
        rule: `slice.${key}`, version: 1, inputHash, scope: "Placed model", category: "process risk",
        method: "Mid-layer sections with the slicer's fill rule and closing, and union of swept extrusion widths on orthogonal transects",
        tolerance: { gridMm: GRID_MM, spacing: "half a line width" }, coverage: { ...coverage },
    }));
    const result = { inputHash, modelHash, sliceKey, placement: t.bedPlacement, rules };
    if (interfaces) rules.push(...interfaceRules(inputHash, coverage));
    if (modifier) rules.push(ruleResult({ rule: "slice.modifier", version: 1, inputHash, scope: t.slice.modifierDigest,
        category: "process risk", method: "Extrusion paths in the requested region", tolerance: {}, coverage: { ...coverage } }));
    if (!reason && (!tp.markers.layerMarkers || !tp.markers.dialect || !tp.layers.length)) reason = "Cut heights unavailable";
    if (!reason && !tp.markers.featureMarkers) reason = "Line types unavailable";
    if (!reason && (t.frame !== "model" || (!t.alignedZ && !t.printPlane))) reason = "Placement unavailable";
    reason ||= offsetProblem(tp);
    if (!reason && (tp.config.spiral_mode === "1" || tp.config.spiral_vase === "1")) reason = "Continuous Z extrusion";
    if (!reason && !modelHash) reason = "Model not loaded";
    // Only the mesh sections depend on the slicing mode and closing radius.
    let sections = reason;
    if (!sections && tp.config.slicing_mode !== undefined && !FILL[tp.config.slicing_mode]) sections = "Slicing mode unsupported";
    if (!sections && tp.config.slice_closing_radius !== undefined && !(Number.isFinite(Number(tp.config.slice_closing_radius)) && Number(tp.config.slice_closing_radius) >= 0)) sections = "Closing radius unavailable";
    const planned = unsupportedRules({ inputHash, coverage });
    rules.splice(rules.length - (modifier ? 1 : 0), 0, ...planned);
    const { layers, pts, roles, kind, widths, heights, lines, config } = tp;
    const extra = { tools: tp.tools, ...((modifier || interfaces) && { des: tp.des }), ...(t.maskPositions && { maskPositions: t.maskPositions }) };
    const bytes = [pts, roles, kind, widths, heights, lines, ...Object.values(extra)].reduce((n, v) => n + v.buffer.byteLength, 0);
    if (reason || bytes > COPY_BYTES) {
        for (const r of rules) unavailable(r, reason ? "skipped" : "interrupted", reason ?? "Toolpath memory limit reached");
        return { result, data: null };
    }
    for (const r of rules) {
        if (sections && !isUnsupportedRule(r.rule) && !isInterfaceRule(r.rule) && r.rule !== "slice.modifier") unavailable(r, "skipped", sections);
        else r.status = "pending";
    }
    const { markers, header, totals, usedTools, toolConfig } = tp;
    return { result, data: { inverse, transform, layers, pts, roles, kind, widths, heights, lines, config,
        ...extra, shifts: tp.shifts, requested, toolConfig, hasSupport: Boolean(totals.roles.support),
        ...(modifier && { modifier, placement: t.modifierPlacement, markers, header, totals, usedTools }) } };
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
    let crossing, through;
    if (dy) {
        const mid = x + h * dx / dy, span = radius * length / Math.abs(dy);
        const a = dx ? x - h * dy / dx : -Infinity;
        const b = dx ? u - (row - v) * dy / dx : Infinity;
        if (dx || (row >= Math.min(y, v) && row <= Math.max(y, v))) {
            const l = Math.max(mid - span, Math.min(a, b)), r = Math.min(mid + span, Math.max(a, b));
            if (l <= r) { lo = Math.min(lo, l); hi = Math.max(hi, r); }
        }
        if (row >= Math.min(y, v) && row < Math.max(y, v)) {
            through = mid;
            if (Math.abs(dy) >= Math.abs(dx)) crossing = mid;
        }
    }
    return lo < hi ? { lo, hi, crossing, through, slope: dx / dy } : null;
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
function interior(stack, at, axis, y) {
    if (!stack.length) return null;
    let common = at(stack[0], axis, y);
    for (let i = 1; i < stack.length && common.length; i++) {
        const spans = at(stack[i], axis, y);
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

function section(index, inverse, z, circles = true) {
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
        const fit = circles && path.length >= 6 && fitCircle2d(path.map(([x, y]) => [x - center(bounds[0]), y - center(bounds[1])]));
        const circle = fit && isRound(fit.maxDev, fit.r, path.length) &&
            bounds.every((b) => Math.abs(width(b) - 2 * fit.r) <= 2 * fit.maxDev + GRID_MM);
        return { path, bounds, circle, hole: area < 0 };
    });
}

// Nearest section boundary closer than the limit, or null.
function nearest(loops, [x, y], limit, shape) {
    let best = null;
    shape.coverage.work += loops.length;
    for (const loop of loops) {
        const [bx, by] = loop.bounds;
        if (x < bx.lo - limit || x > bx.hi + limit || y < by.lo - limit || y > by.hi + limit) continue;
        shape.coverage.work += loop.path.length;
        let a = loop.path.at(-1);
        for (const b of loop.path) {
            if ((a[0] > x + limit && b[0] > x + limit) || (a[0] < x - limit && b[0] < x - limit) ||
                (a[1] > y + limit && b[1] > y + limit) || (a[1] < y - limit && b[1] < y - limit)) {
                a = b;
                continue;
            }
            const dx = b[0] - a[0], dy = b[1] - a[1];
            const length2 = dx * dx + dy * dy;
            const t = length2 && Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / length2));
            const point = [a[0] + t * dx, a[1] + t * dy];
            const distance = Math.hypot(x - point[0], y - point[1]);
            if (distance < limit) {
                limit = distance;
                best = { distance, point };
            }
            a = b;
        }
    }
    return best;
}

// The slicer closes each section by its closing radius r: an opening survives only
// where a disk of radius r fits. Try the disk through the transect midpoint that
// touches the nearest boundary.
function closes(loops, axis, y, gap, shape) {
    const r = shape.closing / 2;
    const m = xy(axis, center(gap), y);
    const near = nearest(loops, m, r, shape);
    if (!near) return false;
    if (!near.distance) return true;
    const disk = m.map((v, k) => near.point[k] + (v - near.point[k]) * r / near.distance);
    return Boolean(nearest(loops, disk, r - GRID_MM, shape));
}

// Material spans on one transect of the section the slicer prints. Openings the
// slicer closes join their neighbors and stay listed on the joined span.
function spansAt(loops, axis, y, shape = {}) {
    const hits = [];
    for (const loop of loops) {
        const b = loop.bounds[1 - axis];
        if (y <= b.lo || y >= b.hi) continue;
        const sign = (axis ? -1 : 1) * (shape.fill === "positive" && loop.hole ? -1 : 1);
        let p = loop.path.at(-1);
        for (const q of loop.path) {
            const a = p[1 - axis], b = q[1 - axis];
            if ((a > y) !== (b > y)) {
                const slope = (q[axis] - p[axis]) / (b - a);
                hits.push({ x: p[axis] + (y - a) * slope, loop, slope, direction: Math.sign(a - b) * sign });
            }
            p = q;
        }
    }
    const parity = shape.fill === "evenOdd";
    const spans = [];
    let start, winding = 0, nearby;
    for (const hit of hits.sort((a, b) => a.x - b.x)) {
        const was = parity ? winding % 2 !== 0 : winding !== 0;
        winding += hit.direction;
        if (!was) start = hit;
        else if (!(parity ? winding % 2 !== 0 : winding !== 0) && hit.x - start.x > GRID_MM) {
            const prior = spans.at(-1);
            const gap = prior && { lo: prior.hi, hi: start.x, left: prior.right, right: start };
            // Any disk that decides the opening lies within the closing distance of this transect.
            nearby ??= gap && shape.closing ? loops.filter(({ bounds }) =>
                bounds[1 - axis].lo <= y + shape.closing && bounds[1 - axis].hi >= y - shape.closing) : null;
            if (gap && (width(gap) <= GRID_MM || (nearby && closes(nearby, axis, y, gap, shape)))) {
                if (width(gap) > GRID_MM) (prior.closed ??= []).push(gap);
                Object.assign(prior, { hi: hit.x, right: hit });
            } else spans.push({ lo: start.x, hi: hit.x, left: start, right: hit, closed: null });
        }
    }
    return spans;
}

function layerMoves(data, layer) {
    const { kind, widths, roles } = data;
    const moves = [];
    let model = false, auxiliary = false, supportOnly = true;
    for (let i = layer.firstMove; i < layer.endMove; i++) {
        if (kind[i] !== EXTRUDE) continue;
        const role = ROLES[roles[i]];
        if (!role || role === "other") return { reason: "Line type unavailable" };
        if (role === "sparse_infill") model = true;
        if (!material.has(role)) {
            auxiliary = true;
            if (role !== "support" && role !== "support_interface" && role !== "support_transition") supportOnly = false;
            continue;
        }
        if (!(widths[i] > 0 && Number.isFinite(widths[i]))) return { reason: "Line width unavailable" };
        const [x, y, u, v] = moveXY(data, i);
        moves.push({ i, role, a: [x, y], b: [u, v], radius: widths[i] / 2 });
    }
    if (!model && !moves.length && auxiliary) return { excluded: true, supportOnly };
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
    return { outer, inner, count, pitch: outer / 2, resolution: Number(config.resolution) || GRID_MM, tolerance: toleranceOf(config) };
}

// Openings narrower than the slicer's closing distance do not survive slicing, so an
// unprinted width below it, or below the slicer's resolution, is not a loss.
const closingDistance = (config) => 2 * (Number(config.slice_closing_radius) || 0);
const toleranceOf = (config) => Math.max(closingDistance(config), Number(config.resolution) || GRID_MM);

function distanceToSegment([x, y], a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const length2 = dx * dx + dy * dy;
    const t = length2 && Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / length2));
    return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy);
}

// A perpendicular wall can turn away from the transect before the final perimeter.
// Check that the innermost offset fits here, clear of every section boundary.
function fits(loops, point, depth, shape) {
    return !nearest(loops, point, depth - GRID_MM, shape);
}

function inspectRow({ axis, y, loops, spans, beads, moves, adjacent, settings, config, shape, emit }) {
    const { outer, inner, count, resolution, tolerance } = settings;
    const planned = union(beads);
    const note = (key, span, actual, evidence, extra = {}, tag = {}) => {
        const { lo, hi } = span;
        const expectedRole = key === "roofMissing" ? "top_surface" : key === "floorMissing" ? "bottom_surface" : "outer_wall";
        emit({ key, axis, start: xy(axis, lo, y), end: xy(axis, hi, y), ...tag,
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
        // Openings the slicer closes by design are counted, not reported.
        const openings = span.closed?.map((gap) => ({ ...gap, excluded: "closingDistance" })) ?? [];
        if (prior) openings.push({ lo: prior.hi, hi: lo, left: prior.right, right: left });
        for (const gap of openings) {
            const side = gap.right.loop, bounds = side.bounds[1 - axis];
            const hole = gap.left.loop === side && side.hole;
            const middle = Math.abs(y - center(bounds)) <= GRID_MM;
            const clear = Math.min(y - bounds.lo, bounds.hi - y) >= Math.min(outer, width(bounds) / 2) - GRID_MM;
            if ((hole && side.circle ? middle : parallel(gap.left, gap.right) && clear) &&
                planned.some((s) => s.lo <= gap.lo && s.hi >= gap.hi)) {
                note(hole ? "holeFilled" : "gapClosed", gap, 0, beads.filter((b) => overlap(b, gap)), {}, { thin: true, excluded: gap.excluded });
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
            note(diameter ? "pinMissing" : boss ? "bossMissing" : small ? "detailMissing" : "wallMissing", span, 0, [], {}, { thin: true });
            continue;
        }
        if (strip && narrow && passes.length === 1 && passes[0].diameter > width(span) + resolution) {
            const bead = planned.find((s) => overlap(s, span));
            if (bead && bead.lo <= lo && bead.hi >= hi) note("wallWidened", span, width(bead), evidence, {}, { thin: true });
        }
        // Count passes from each exposed boundary inward, never across both sides of a loop.
        if (parallel(left, right) && !settings.singleTop &&
            !((config.only_one_wall_top === "1" || config.top_one_wall_type === "all top") && evidence.some((b) => b.role === "top_surface"))) {
            for (const edge of [left, right]) {
                if (!along(edge)) continue;
                const sample = edge === left ? lo + outer / 2 : hi - outer / 2;
                const expected = settings.localCount?.(xy(axis, sample, y)) ?? count;
                const depth = outer + (expected - 1) * inner;
                if (!(expected > 0 && inset >= depth && width(span) >= 2 * depth)) continue;
                const run = depth * Math.hypot(1, edge.slope);
                if (run * 2 > width(span) + resolution) continue;
                // A perimeter turns along an internal region edge. Don't count that turn as a missing pass.
                if (settings.localCount && [-depth, depth].some((dy) =>
                    settings.localCount(xy(axis, sample + dy * edge.slope, y + dy)) !== expected)) continue;
                const side = edge === left ? { lo, hi: lo + run } : { lo: hi - run, hi };
                if (settings.localCount && settings.localCount(xy(axis, edge === left ? side.hi : side.lo, y)) !== expected) continue;
                // An oblique wall still counts when it follows the edge it is measured from. A seam or
                // turn can break a pass at the transect, so also measure the band the walls cover.
                const banded = evidence.filter((b) => walls.has(b.role) && overlap(b, side));
                const local = banded.filter((b) => b.through >= side.lo && b.through <= side.hi &&
                    (b.crossing !== undefined || Math.abs(Math.atan(b.slope) - Math.atan(edge.slope)) <= Math.PI / 6));
                const actual = union(banded).reduce((n, s) => n + Math.min(s.hi, side.hi) - Math.max(s.lo, side.lo), 0);
                if (local.length < expected && actual + tolerance < run &&
                    fits(loops, xy(axis, edge === left ? side.hi : side.lo, y), depth, shape)) {
                    note(local.length ? "perimeters" : "wallMissing", side, actual, local, { expectedPerimeters: expected, plannedPerimeters: local.length });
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
        for (const peer of other.peers ?? []) {
            peer.peers.delete(other);
            connect(group, peer);
        }
        if (other.runs) group.runs = (group.runs ?? []).concat(other.runs);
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
    return group;
}

// Link different checks only through actual unprinted intervals on the same cut.
// Touching endpoints and overlapping bounding boxes alone don't establish a link.
function crosses(a, b) {
    const i = a.axis, j = 1 - i;
    if (i === b.axis) return a.start[j] === b.start[j] && a.start[i] < b.end[i] && b.start[i] < a.end[i];
    return a.start[i] < b.start[i] && b.start[i] < a.end[i] && b.start[j] < a.start[j] && a.start[j] < b.end[j];
}

function connect(a, b) {
    (a.peers ??= new Set()).add(b);
    (b.peers ??= new Set()).add(a);
}

function identifyFeatures(groups, inputHash) {
    const visited = new Set();
    for (const g of groups) {
        if (!g.peers || visited.has(g)) continue;
        const feature = new Set([g]);
        for (const member of feature) {
            visited.add(member);
            for (const peer of member.peers) feature.add(peer);
        }
        const members = [...feature];
        // A roof spanning two separate losses cannot identify either one.
        if (new Set(members.map((m) => m.key)).size !== members.length) continue;
        const traces = members.map(({ first, last, sample }) => [first, last, sample.start, sample.end]);
        const key = hash([inputHash, traces.sort()]);
        for (const member of members) member.featureKey = key;
    }
}

function record(group, rule, data, lastChecked, supportBefore) {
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
    // Preserve the original region, ID and raw layer range. Review can compare
    // repeated transects across known support planes without merging witnesses.
    if (key === "wallWidened") {
        observed.transect = hash([sample.axis, ...[sample.start, sample.end, min, max].map((p) => p.map(mm))]);
        observed.firstPrintZMm = mm(layers[first].z);
        observed.supportOnlyBefore = supportBefore[first];
    }
    const text = `${names[key]} · ${observed.modelWidthMm} mm`;
    finding(rule, { text, location, observed, featureKey: group.featureKey, region: boundsMm,
        severity: ["perimeters", "wallWidened"].includes(key) ? "medium" : "high" });
}

function checkModifier(rule, data) {
    const { modifier, layers } = data;
    const observed = observeModifier(data, data.placement, modifier, data.maskPositions);
    rule.observed = observed;
    rule.coverage = observed.coverage;
    rule.tolerance = observed.tolerance ?? {};
    rule.status = "completed";
    if (observed.status === "observed") return;
    if (observed.status === "unavailable") unavailable(rule, "skipped", observed.reason);
    const heightRangeMm = modifier.heightRangeMm;
    const first = layers.findIndex((l) => l.z > heightRangeMm[0]);
    if (first < 0) return;
    const layerRange = observed.layers ?? [first, Math.max(first, layers.findLastIndex((l) => l.z - l.height < heightRangeMm[1]))];
    const mismatch = observed.schedule?.firstMismatch;
    const layer = mismatch?.layer ?? observed.contact?.roof?.layer ?? observed.wallSample?.layer ?? layerRange[0];
    const cutHeightMm = layers[layer].z - layers[layer].height / 2;
    const at = observed.at ?? modifier.target.centerMm ?? modifier.mask?.centerMm ?? apply(data.placement.bedToModel, [...(data.placement.center ?? [0, 0]), cutHeightMm]);
    finding(rule, { text: `${modifier.label ?? modifier.id}: ${observed.reason}`, severity: "medium",
        location: { at, layer, layerRange, heightRangeMm, cutHeightMm, moves: mismatch ? [mismatch] : Object.values(observed.witnesses ?? {}) },
        observed: { status: observed.status, modifierId: modifier.id, checkedLayers: observed.coverage.checked, totalLayers: observed.coverage.total },
        region: modifier.target });
}

export function checkSurvival(positions, { result, data, retry = false, workLimit = WORK * (retry ? 2 : 1), region, sections }) {
    if (!data) return result;
    const { layers, inverse, config } = data;
    const rules = Object.fromEntries(result.rules.map((r) => [r.rule.slice(6), r]));
    if (rules.modifier) checkModifier(rules.modifier, data);
    const interfaces = result.rules.filter((r) => isInterfaceRule(r.rule) && r.status === "pending");
    if (interfaces.length) checkInterfaces(positions, data, interfaces,
        { region, workLimit, regionLimit: UNSUPPORTED_REGIONS * (retry ? 2 : 1), footprint, union, interior, subtract });
    const planned = result.rules.filter((r) => isUnsupportedRule(r.rule) && r.status === "pending");
    if (planned.length) {
        const found = checkUnsupported(data, planned, { workLimit: UNSUPPORTED_WORK * (retry ? 2 : 1),
            regionLimit: UNSUPPORTED_REGIONS * (retry ? 2 : 1), region, inputHash: result.inputHash });
        result.unsupportedSlabs = found.slabs;
        result.presence = found.presence;
    }
    if (sections) {
        for (const r of result.rules) if (r.status === "pending" && !isUnsupportedRule(r.rule)) unavailable(r, "interrupted", sections);
        return result;
    }
    if (!result.rules.some((r) => r.status === "pending" && r !== rules.modifier && !isUnsupportedRule(r.rule))) return result;
    const index = new MeshIndex(positions, { spatial: false });
    const groups = [], cuts = new Map(), planes = new Map(), plans = new Map();
    const closing = closingDistance(config);
    const tolerance = toleranceOf(config);
    const coverage = { checked: 0, total: layers.length, excluded: 0, transects: 0, work: 0, closingDistanceMm: mm(closing) };
    const shape = { fill: FILL[config.slicing_mode ?? "regular"], closing, coverage };
    // A cut serves the skin stacks of several layers; measure each transect once.
    const memo = new WeakMap();
    const at = (loops, axis, y) => {
        let rows = memo.get(loops);
        if (!rows) memo.set(loops, rows = [new Map(), new Map()]);
        let spans = rows[axis].get(y);
        if (!spans) rows[axis].set(y, spans = spansAt(loops, axis, y, shape));
        return spans;
    };
    const skipped = { closingDistance: [], slopeSliver: [] }, excludedRegions = {};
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
    // A cut through a rounded or sloped surface can leave a thin section that does not
    // reach the layer's bottom or top. When the adjacent layer prints over it, it is a sliver.
    function sliver({ key, axis, start, end }, i) {
        if (!planes.has(i)) {
            const { z, height } = layers[i];
            coverage.work += 2 * index.triangleCount;
            if (coverage.work > workLimit) { interrupted = "Section limit reached"; return false; }
            planes.set(i, [z - height + GRID_MM, z - GRID_MM].map((h) => section(index, inverse, h, false)));
        }
        const ends = planes.get(i);
        if (ends.some((loops) => !loops)) return false;
        const across = 1 - axis, y = start[across], span = { lo: start[axis], hi: end[axis] };
        const solid = key !== "gapClosed" && key !== "holeFilled";
        const mid = center(span);
        if (ends.every((loops) => at(loops, axis, y).some((s) => s.lo < mid && mid < s.hi) === solid)) return false;
        // The adjacent layer continues the feature and prints it wherever its own section has material.
        return [i - 1, i + 1].some((j) => {
            if (!layers[j]) return false;
            const loops = cut(j);
            if (!loops) return false;
            const material = at(loops, axis, y);
            if (!material.some((s) => s.lo < mid && mid < s.hi)) return false;
            if (!plans.has(j)) plans.set(j, layerMoves(data, layers[j]).moves ?? []);
            const beads = [];
            for (const { a, b, radius } of plans.get(j)) {
                coverage.work++;
                if (y < Math.min(a[across], b[across]) - radius || y > Math.max(a[across], b[across]) + radius) continue;
                const hit = footprint(a[axis], a[across], b[axis], b[across], radius, y);
                if (hit) beads.push(hit);
            }
            // Unprinted edges narrower than the closing distance are below the slicer's own resolution.
            const printed = union(beads);
            return printed.some((s) => s.lo <= mid && mid <= s.hi) && material.every((s) => !overlap(s, span) ||
                subtract({ lo: Math.max(s.lo, span.lo), hi: Math.min(s.hi, span.hi) }, printed).every((g) => width(g) < tolerance));
        });
    }
    // Count each excluded region once it can no longer grow.
    function settle(before) {
        for (const [reason, list] of Object.entries(skipped)) {
            for (let k = list.length; k--;) {
                if (list[k].last + 1 >= before) continue;
                const counts = excludedRegions[list[k].key] ??= {};
                counts[reason] = (counts[reason] ?? 0) + 1;
                list.splice(k, 1);
            }
        }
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
        const inside = (loops) => at(loops, sample.axis, point[1 - sample.axis])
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
    const supportBefore = new Uint32Array(layers.length + 1);
    result.slabs = [];
    scan: for (const layer of layers) {
        const i = layer.index;
        const { moves, reason, excluded, supportOnly } = layerMoves(data, layer);
        if (supportOnly) supportBefore[i + 1] = supportBefore[i] + 1;
        if (excluded) { coverage.excluded++; continue; }
        if (reason) { gap ??= reason; continue; }
        const loops = cut(i);
        if (interrupted) break;
        if (!loops) { gap ??= layer.height > 0 ? "Open model section" : "Cut height unavailable"; continue; }
        if (!loops.length) { coverage.excluded++; continue; }
        const settings = layerSettings(config, moves, i === 0);
        settings.singleTop = i === layers.length - 1 && config.top_one_wall_type === "all top" && moves.some((m) => m.role === "top_surface");
        if (data.modifier?.requested.wall_loops && !(i === 0 && config.only_one_wall_first_layer === "1")) {
            const z = layer.z - layer.height / 2;
            settings.localCount = (p) => containsPoint(data.modifier.target, apply(data.transform, [...p, z]), z, data.maskPositions)
                ? Number(data.modifier.requested.wall_loops) : settings.count;
        }
        const { pitch } = settings;
        if (!(pitch > 0 && Number.isFinite(pitch))) { gap ??= "Line width unavailable"; continue; }
        if (i && layers[i - 1].z >= layer.z) { gap ??= "Non-increasing cut heights"; continue; }
        if (!Number.isInteger(settings.count)) unavailable(rules.perimeters, "skipped", "Wall count unavailable");
        const above = skin(i, 1), below = skin(i, -1);
        if (interrupted) break;
        for (const key of cuts.keys()) if (key < i - below.length) cuts.delete(key);
        for (const key of planes.keys()) if (key < i) planes.delete(key);
        for (const key of plans.keys()) if (key < i - 1) plans.delete(key);
        settle(i);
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
                const spans = at(loops, axis, y);
                if (!spans.length) continue;
                const beads = [];
                for (const { a, b, radius, role, i } of moves) {
                    if (y < Math.min(a[across], b[across]) - radius || y > Math.max(a[across], b[across]) + radius) continue;
                    const hit = footprint(a[axis], a[across], b[axis], b[across], radius, y);
                    if (hit) beads.push({ ...hit, diameter: radius * 2, role, i });
                }
                coverage.transects++;
                const emit = (sample) => {
                    if (!sample.excluded && sample.thin && sliver(sample, i)) sample.excluded = "slopeSliver";
                    if (interrupted) return;
                    if (sample.excluded) return collect(skipped[sample.excluded], sample, layer, pitch);
                    if (groups.length >= regionLimit) { interrupted = "Region limit reached"; return; }
                    sample.central = centers.has(y);
                    const group = collect(groups, sample, layer, pitch);
                    if (["wallMissing", "roofMissing", "floorMissing"].includes(sample.key) && !sample.observed.plannedWidthMm) {
                        (group.runs ??= []).push(sample);
                    }
                };
                inspectRow({ axis, y, loops, spans, beads, moves, settings, config, shape, emit,
                    adjacent: [["roofMissing", interior(above, at, axis, y)], ["floorMissing", interior(below, at, axis, y)]] });
                if (interrupted) break scan;
            }
            if (interrupted) break scan;
        }
        const missing = groups.filter((g) => g.runs);
        for (const [n, a] of missing.entries()) {
            for (const b of missing.slice(n + 1)) {
                if (a.key === b.key || a.peers?.has(b) || a.max.some((v, k) => v < b.min[k] || b.max[k] < a.min[k])) continue;
                pairs: for (const x of a.runs) {
                    for (const y of b.runs) {
                        if (++coverage.work > workLimit) { interrupted = "Section limit reached"; break scan; }
                        if (crosses(x, y)) { connect(a, b); break pairs; }
                    }
                }
            }
            delete a.runs;
        }
        result.slabs.push([mm(layer.z - layer.height), mm(layer.z)]);
        lastChecked = i;
        coverage.checked++;
    }
    settle(Infinity);
    if (!interrupted) identifyFeatures(groups, result.inputHash);
    for (const g of groups) {
        if (!interrupted && (g.key === "roofMissing" || g.key === "floorMissing")) measureSkin(g);
        record(g, rules[g.key], data, lastChecked, supportBefore);
    }
    for (const rule of result.rules) {
        if (rule === rules.modifier || isUnsupportedRule(rule.rule) || isInterfaceRule(rule.rule)) continue;
        const reasons = EXCLUDED[rule.rule.slice(6)];
        rule.coverage = reasons ? { ...coverage, excludedRegions: Object.fromEntries(reasons.map((reason) =>
            [reason, excludedRegions[rule.rule.slice(6)]?.[reason] ?? 0])) } : { ...coverage };
        if (rule.status !== "pending") continue;
        if (interrupted) unavailable(rule, "interrupted", interrupted);
        else if (gap || !coverage.transects) unavailable(rule, "skipped", gap ?? "No model cuts");
        else rule.status = "completed";
    }
    return result;
}
