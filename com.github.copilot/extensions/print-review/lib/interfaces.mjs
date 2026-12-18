// SPDX-License-Identifier: MIT
import { INTERFACE_KEYS } from "../web/review.js";
import { finding, ruleResult, unavailable } from "./analysis.mjs";
import { EXTRUDE, MODEL_ROLES, ROLES } from "./gcode.mjs";
import { moveXY } from "./extruder-offset.mjs";
import { apply } from "./mesh.mjs";
import { bedRegion, segmentDistance } from "./modifier-paths.mjs";

const precision = 0.002; // Two surfaces, each written to 0.001 mm.
const mm = (v) => Number(v.toFixed(4));
const methods = [
    "Interface material · Did the assigned filament print the interface?",
    "Interface layers · How many layers reached this face?",
    "Interface contact · Where does the interface meet the model?",
];

export function interfaceRules(inputHash, coverage) {
    return INTERFACE_KEYS.map((key, i) => ruleResult({ rule: `slice.${key}`, version: 1, inputHash,
        scope: "Support interface", category: "process risk", method: methods[i],
        tolerance: { heightMm: precision }, coverage: { ...coverage } }));
}

const touches = (a, b, gap = 0) => a.left <= b.right + gap && a.right + gap >= b.left &&
    a.low <= b.high + gap && a.high + gap >= b.low && segmentDistance(...a.xy, ...b.xy) <= a.r + b.r + gap;

// Join touching slabs only where their projected passes meet. A line spacing
// separates passes in the same layer, but must not join unrelated Z stacks.
function patches(beads, spacing, spend) {
    const roots = new Map();
    const root = (a) => {
        let p = a;
        while (roots.has(p)) p = roots.get(p);
        if (p !== a) roots.set(a, p);
        return p;
    };
    beads.sort((a, b) => a.left - b.left);
    for (let i = 0; i < beads.length; i++) {
        const a = beads[i];
        for (let j = i + 1; j < beads.length && beads[j].left <= a.right + spacing + precision; j++) {
            spend();
            const b = beads[j];
            if (a.bottom > b.top + precision || b.bottom > a.top + precision) continue;
            const first = root(a), second = root(b);
            if (first !== second && touches(a, b, precision + (a.top === b.top ? spacing : 0))) roots.set(second, first);
        }
    }
    return Map.groupBy(beads, root).values();
}

function bead(data, i, layer, xy = moveXY(data, i), fraction = 1) {
    const [x, y, u, v] = xy;
    const r = data.widths[i] / 2, top = mm(data.pts[3 * i + 5]), bottom = mm(top - data.heights[i]);
    return { xy, r, top, bottom, layer, move: i, line: data.lines[i], slot: data.tools[i] + 1, fraction,
        left: Math.min(x, u) - r, right: Math.max(x, u) + r, low: Math.min(y, v) - r, high: Math.max(y, v) + r };
}

// Find an actual facing model pass, not just the next numbered layer. An
// intervening support base means this side of the stack is not a contact.
function facing(data, stack, up, spend) {
    const face = up ? "top" : "bottom", other = up ? "bottom" : "top";
    const edge = stack.reduce((a, b) => (up ? a.top > b.top : a.bottom < b.bottom) ? a : b);
    const passes = stack.filter((m) => m[face] === edge[face]);
    const model = [];
    let nearest = Infinity, blocked = Infinity, witness;
    for (const layer of data.layers) {
        if (up ? layer.z < edge.top - precision : layer.z > edge.top + precision) continue;
        for (let i = layer.firstMove; i < layer.endMove; i++) {
            spend();
            if (data.kind[i] !== EXTRUDE) continue;
            const role = ROLES[data.roles[i]];
            const base = role === "support" || role === "support_transition";
            if (!base && !MODEL_ROLES.has(role)) continue;
            const m = bead(data, i, layer.index);
            const gap = mm((up ? 1 : -1) * (m[other] - edge[face]));
            if (!(m.r > 0 && m.top > m.bottom) || gap > nearest || gap > blocked ||
                (up ? m.top <= edge.top : m.bottom >= edge.bottom)) continue;
            const hit = passes.find((a) => { spend(); return touches(a, m); });
            if (!hit) continue;
            if (base) { blocked = gap; continue; }
            if (gap < nearest) {
                nearest = gap;
                model.length = 0;
                witness = hit;
            }
            model.push(m);
        }
    }
    if (!model.length || nearest > blocked) return null;
    return { face, passes, model, witness, gapMm: nearest, surface: model[0][other] };
}

// Only a horizontal mesh face with the matching normal establishes an area
// denominator. Keep adjacent triangles of that face, not a rectangle around it.
function targetAt(positions, inverse, { surface, face, passes }, spend) {
    const triangles = [], vertices = new Map(), selected = new Set();
    for (let i = 0; i < positions.length; i += 9) {
        spend();
        const points = [i, i + 3, i + 6].map((k) => apply(inverse, positions.subarray(k, k + 3)));
        if (points.some((p) => Math.abs(p[2] - surface) > precision)) continue;
        const [a, b, c] = points;
        const area = ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2;
        if (face === "top" ? area >= 0 : area <= 0) continue;
        const ids = points.map((p) => p.map(mm).join(","));
        const t = { points, area: Math.abs(area), keys: ids.map((id, k) => [id, ids[(k + 1) % 3]].sort().join(":")) };
        triangles.push(t);
        for (const k of t.keys) {
            if (!vertices.has(k)) vertices.set(k, []);
            vertices.get(k).push(t);
        }
        const min = [0, 1].map((k) => Math.min(a[k], b[k], c[k]));
        const max = [0, 1].map((k) => Math.max(a[k], b[k], c[k]));
        if (passes.some((p) => {
            spend();
            if (p.left >= max[0] || p.right <= min[0] || p.low >= max[1] || p.high <= min[1]) return false;
            const [x, y] = p.xy;
            const span = triangleSpan(t, y);
            return (span && span.lo <= x && x <= span.hi) || points.some(([u, v], k) => {
                const [s, w] = points[(k + 1) % 3];
                return segmentDistance(...p.xy, u, v, s, w) < p.r;
            });
        })) selected.add(t);
    }
    for (const t of selected) for (const k of t.keys) {
        for (const peer of vertices.get(k) ?? []) selected.add(peer);
        vertices.delete(k);
    }
    return triangles.filter((t) => selected.has(t));
}

function triangleSpan({ points }, y) {
    const xs = [];
    for (let i = 0; i < 3; i++) {
        const a = points[i], b = points[(i + 1) % 3];
        if ((a[1] > y) !== (b[1] > y)) xs.push(a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]));
    }
    return xs.length ? { lo: Math.min(...xs), hi: Math.max(...xs) } : null;
}

function overlapArea(contact, target, { footprint, union, interior, subtract, blocker }, spend, step) {
    const { model, passes, surface } = contact;
    let lo = passes.reduce((v, p) => Math.min(v, p.low), Infinity);
    let hi = passes.reduce((v, p) => Math.max(v, p.high), -Infinity);
    if (target.length) {
        const bottom = target.reduce((v, t) => Math.min(v, ...t.points.map((p) => p[1])), Infinity);
        const top = target.reduce((v, t) => Math.max(v, ...t.points.map((p) => p[1])), -Infinity);
        lo = blocker ? bottom : Math.max(lo, bottom);
        hi = blocker ? top : Math.min(hi, top);
    }
    if (hi <= lo) return { area: 0, targetMm2: null };
    const rows = Math.ceil((hi - lo) / step), dy = (hi - lo) / rows;
    const sets = target.length ? [target, passes, model] : [passes, model];
    let targetMm2 = blocker ? 0 : target.reduce((n, t) => n + t.area, 0);
    function at(items, axis, y) {
        spend(items.length);
        const spans = union(items.map((p) => p.points ? triangleSpan(p, y) : footprint(...p.xy, p.r, y)).filter(Boolean));
        if (!blocker || items !== target) return spans;
        const clear = spans.flatMap((s) => {
            const dx = s.hi - s.lo;
            const cuts = blocker.cuts(s.lo, y, surface, dx, 0);
            return subtract(s, cuts.map(([a, b]) => ({ lo: s.lo + a * dx, hi: s.lo + b * dx })));
        });
        for (const s of clear) targetMm2 += (s.hi - s.lo) * dy;
        return clear;
    }
    let area = 0;
    for (let i = 0; i < rows; i++) {
        for (const s of interior(sets, at, 0, lo + (i + 0.5) * dy)) area += (s.hi - s.lo) * dy;
    }
    return { area: Math.min(area, targetMm2 || Infinity), targetMm2: targetMm2 || null };
}

function location(data, stack, witness, model) {
    const [x, y, u, v] = witness.xy;
    const z = mm((witness.top + witness.bottom) / 2);
    const point = (p) => apply(data.transform, p).map(mm);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const layerRange = [Infinity, -Infinity], heightRangeMm = [Infinity, -Infinity];
    for (const p of stack) {
        layerRange[0] = Math.min(layerRange[0], p.layer);
        layerRange[1] = Math.max(layerRange[1], p.layer);
        heightRangeMm[0] = Math.min(heightRangeMm[0], p.bottom);
        heightRangeMm[1] = Math.max(heightRangeMm[1], p.top);
        for (const a of [p.left, p.right]) for (const b of [p.low, p.high]) for (const h of [p.bottom, p.top]) {
            point([a, b, h]).forEach((n, k) => { min[k] = Math.min(min[k], n); max[k] = Math.max(max[k], n); });
        }
    }
    return { at: point([(x + u) / 2, (y + v) / 2, z]), boundsMm: { min, max }, layer: witness.layer, layerRange,
        heightRangeMm, cutHeightMm: z, moves: [witness, model].filter(Boolean).map(({ move, line, slot }) => ({ move, line, slot })) };
}

function expectedLayers(config, face) {
    const count = Number(config[`support_interface_${face}_layers`]);
    return face === "bottom" && count === -1 ? Number(config.support_interface_top_layers) : count;
}

export function checkInterfaces(positions, data, rules, { region, workLimit, regionLimit, ...geometry }) {
    const [material, layers, contact] = rules;
    const { config, requested, modifier } = data;
    const slot = (value) => /^\d+$/.test(value) ? Number(value) : null;
    const effective = slot(config.support_interface_filament);
    const requestedSlot = slot(requested.support_interface_filament);
    const modelSlots = new Set();
    const coverage = { checked: 0, total: data.layers.length, excluded: 0, work: 0, ...(region && { region: region.target }) };
    const stop = new Error("Interface path limit reached");
    const spend = (n = 1) => { coverage.work += n; if (coverage.work > workLimit) throw stop; };
    const mask = region && region.target.shape !== "height" && bedRegion(region.target, data.transform, region.positions);
    if (modifier?.kind === "support_blocker") geometry.blocker = bedRegion(modifier.target, data.transform, data.maskPositions);
    const all = [];
    for (const r of rules) {
        r.coverage = coverage;
        r.observed = { patches: [] };
        r.status = "completed";
    }
    Object.assign(material.observed, { requested: requestedSlot, effective });
    try {
        for (const layer of data.layers) {
            const before = all.length;
            for (let i = layer.firstMove; i < layer.endMove; i++) {
                spend();
                if (data.kind[i] !== EXTRUDE) continue;
                const role = ROLES[data.roles[i]];
                if (MODEL_ROLES.has(role)) modelSlots.add(data.tools[i] + 1);
                if (role !== "support_interface") continue;
                const m = bead(data, i, layer.index);
                if (!(m.r > 0 && m.top > m.bottom && Number.isFinite(m.r))) {
                    for (const r of rules) unavailable(r, "skipped", "Interface bead dimensions unavailable");
                    return;
                }
                const mid = (m.top + m.bottom) / 2;
                const [x, y, u, v] = m.xy;
                if (mask) {
                    const point = (t) => [x + t * (u - x), y + t * (v - y)];
                    for (const [a, b] of mask.cuts(x, y, mid, u - x, v - y)) {
                        spend();
                        all.push(bead(data, i, layer.index, [...point(a), ...point(b)], b - a));
                    }
                } else if (!region || (mid >= region.target.fromMm && mid < region.target.toMm)) all.push(m);
            }
            if (before === all.length) coverage.excluded++;
            coverage.checked++;
        }
        if (!all.length) {
            if (data.hasSupport && !region && modifier?.kind !== "support_blocker" && config.enable_support === "1") {
                checkAbsent(positions, data, layers, contact, geometry, spend, regionLimit, stop);
            }
            return;
        }
        const model = modelSlots.size === 1 ? [...modelSlots][0] : null;
        const resolve = (n) => n === 0 ? model : n;
        const assigned = resolve(requestedSlot ?? effective);
        Object.assign(material.observed, { assigned, modelSlots: [...modelSlots] });
        if (!assigned || !resolve(effective)) unavailable(material, "skipped", "Interface filament assignment unavailable");
        const spacing = Math.max(0, Number(config.support_interface_spacing) || 0, Number(config.support_bottom_interface_spacing) || 0);
        for (const stack of patches(all, spacing, spend)) {
            if (material.observed.patches.length >= regionLimit) throw stop;
            const slots = [...new Set(stack.map((m) => m.slot))].sort((a, b) => a - b);
            const wrong = stack.find((m) => m.slot !== assigned);
            const first = wrong ?? stack[0];
            const loc = location(data, stack, first);
            const featureKey = `interface:${loc.layer}:${first.line}`;
            const observed = { requested: requestedSlot, assigned, effective, slots, nozzles: slots.map((s) => data.toolConfig.nozzle[s - 1] ?? null),
                bySlot: slots.map((slot) => ({ slot, material: data.toolConfig.type[slot - 1] ?? null,
                    lengthMm: mm(stack.reduce((n, m) => n + (m.slot === slot ? data.des[m.move] * m.fraction : 0), 0)) })),
                boundsMm: loc.boundsMm,
                line: first.line, layer: first.layer };
            material.observed.patches.push(observed);
            const changed = resolve(effective) && assigned !== resolve(effective);
            if (assigned && (wrong || changed)) finding(material, {
                text: `Interface material · Filament ${slots.join(", ")}${changed ? ` · Configured ${resolve(effective)}` : ""} · Expected ${assigned}`,
                observed, location: loc, featureKey, region: loc.boundsMm });
            for (const up of [true, false]) {
                const face = up ? "top" : "bottom";
                const match = facing(data, stack, up, spend);
                if (!match) continue;
                const { witness, model, gapMm, surface } = match;
                const where = location(data, stack, witness, model[0]);
                const name = up ? "Top" : "Bottom";
                const heights = [...new Set(stack.map((m) => m.top))].sort((a, b) => a - b);
                const expected = expectedLayers(config, face);
                const base = { face, slots, surfaceMm: surface, boundsMm: where.boundsMm, line: witness.line, layer: witness.layer, modelLine: model[0].line };
                const count = { ...base, heights, count: heights.length, expected: expected >= 0 ? expected : null };
                layers.observed.patches.push(count);
                const detail = { location: where, featureKey, region: [face, where.boundsMm], severity: "medium" };
                if (!(expected >= 0)) unavailable(layers, "skipped", `${name} interface layer setting unavailable`);
                else if (expected !== heights.length && (!region || mask || heights.length > expected)) finding(layers, { ...detail, observed: count,
                    text: `Interface layers · ${name} ${heights.length} of ${expected}` });
                const target = region ? [] : targetAt(positions, data.inverse, match, spend);
                const { area, targetMm2 } = overlapArea(match, target, geometry, spend, 0.025);
                const coarse = overlapArea(match, target, geometry, spend, 0.05).area;
                const expectedGap = Number(config[`support_${face}_z_distance`]);
                const measured = { ...base, gapMm, expectedGapMm: Number.isFinite(expectedGap) ? expectedGap : null,
                    overlapMm2: mm(area), samplingDeltaMm2: mm(Math.abs(area - coarse)), targetMm2: targetMm2 ? mm(targetMm2) : null,
                    coveragePercent: targetMm2 ? mm(100 * area / targetMm2) : null };
                contact.observed.patches.push(measured);
                if (!Number.isFinite(expectedGap)) unavailable(contact, "skipped", `${name} interface gap setting unavailable`);
                if (Math.abs(gapMm - expectedGap) > precision || (targetMm2 && !area)) finding(contact, { ...detail, observed: measured,
                    text: `Interface contact · ${name} ${targetMm2 && !area ? "no overlap" : `gap ${gapMm} mm · Expected ${expectedGap} mm`}` });
            }
        }
        if (!contact.observed.patches.length) for (const r of [contact, layers]) unavailable(r, "skipped", "Facing model passes unavailable");
    } catch (error) {
        if (error !== stop) throw error;
        for (const r of rules) unavailable(r, "interrupted", stop.message);
    }
}

// A configured count alone is not demand. A support base at the requested
// distance from a flat model face supplies a witness even without interface paths.
function checkAbsent(positions, data, layers, contact, geometry, spend, limit, stop) {
    const bases = [];
    for (const layer of data.layers) for (let i = layer.firstMove; i < layer.endMove; i++) {
        spend();
        if (data.kind[i] === EXTRUDE && ROLES[data.roles[i]] === "support") bases.push(bead(data, i, layer.index));
    }
    for (const face of ["top", "bottom"]) {
        const expected = expectedLayers(data.config, face);
        const gap = Number(data.config[`support_${face}_z_distance`]);
        if (!(expected > 0 && gap >= 0)) continue;
        const up = face === "top";
        for (const layer of data.layers) {
            const models = [];
            for (let i = layer.firstMove; i < layer.endMove; i++) {
                spend();
                if (data.kind[i] !== EXTRUDE || !MODEL_ROLES.has(ROLES[data.roles[i]])) continue;
                const p = bead(data, i, layer.index);
                if (p.r > 0 && p.top > p.bottom) models.push(p);
            }
            for (const [surface, model] of Map.groupBy(models, (p) => up ? p.bottom : p.top)) {
                spend(bases.length);
                const passes = bases.filter((b) => b.r > 0 && b.top > b.bottom && Math.abs((up ? surface - b.top : b.bottom - surface) - gap) <= precision &&
                    model.some((m) => { spend(); return touches(b, m); }));
                if (!passes.length) continue;
                const match = { surface, face, passes, model };
                const target = targetAt(positions, data.inverse, match, spend);
                if (!target.length || !overlapArea(match, target, geometry, spend, 0.025).area) continue;
                if (layers.observed.patches.length >= limit) throw stop;
                const witness = model.find((m) => touches(passes[0], m));
                const where = location(data, passes, passes[0], witness);
                const base = { face, slots: [], surfaceMm: surface, boundsMm: where.boundsMm, line: passes[0].line,
                    layer: passes[0].layer, modelLine: witness.line };
                const count = { ...base, heights: [], count: 0, expected };
                const missing = { ...base, gapMm: null, expectedGapMm: gap, overlapMm2: 0, samplingDeltaMm2: 0,
                    targetMm2: mm(target.reduce((n, t) => n + t.area, 0)), coveragePercent: 0 };
                layers.observed.patches.push(count);
                contact.observed.patches.push(missing);
                const detail = { location: where, featureKey: `interface:${base.layer}:${base.line}`, region: [face, where.boundsMm], severity: "medium" };
                const name = up ? "Top" : "Bottom";
                finding(layers, { ...detail, observed: count, text: `Interface layers · ${name} 0 of ${expected}` });
                finding(contact, { ...detail, observed: missing, text: `Interface contact · ${name} support without interface` });
            }
        }
    }
}
