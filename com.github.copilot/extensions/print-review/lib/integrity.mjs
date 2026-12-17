// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { MeshIndex, GRID_MM, add, sub, dot, cross, length, scale } from "./mesh.mjs";
import { ruleResult, finding, unavailable } from "./analysis.mjs";
import { intersections, nesting } from "./solid.mjs";

const MIN_AREA = 1e-8;
// Worker and review payload measurements: docs/development.md, Mesh integrity.
export const MAX_FACES = 2 ** 20;
const PAIRS = 20_000_000, HITS = 50_000, CONTAINMENT = 5_000_000;
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const unique = (values) => [...new Set(values)];
const corners = (m, t) => [m.T[3 * t], m.T[3 * t + 1], m.T[3 * t + 2]];
const ends = (m, e) => [m.EV[2 * e], m.EV[2 * e + 1]];

function sets(n) {
    const parent = Int32Array.from({ length: n }, (_, i) => i);
    function root(i) {
        while (i !== parent[i]) {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        return i;
    }
    return { root, join: (a, b) => { parent[root(a)] = root(b); } };
}

// Join only the offending elements, not the entire connected surface.
function groups(m, items, vertices) {
    const { root, join } = sets(items.length);
    const owner = new Map(), parts = new Map();
    items.forEach((item, i) => {
        for (const v of vertices(item)) {
            if (owner.has(v)) join(i, owner.get(v));
            else owner.set(v, i);
        }
    });
    items.forEach((item, i) => {
        const key = root(i);
        if (!parts.has(key)) parts.set(key, []);
        parts.get(key).push(item);
    });
    if (parts.size <= 2048) return parts.values();
    // When only some patches fit, keep the same ones after a face reorder.
    const anchors = new Map();
    for (const [v, i] of owner) {
        const patch = parts.get(root(i));
        const point = m.vertex(v);
        if (!anchors.has(patch) || cmp(point, anchors.get(patch)) < 0) anchors.set(patch, point);
    }
    return [...parts.values()].sort((a, b) => cmp(anchors.get(a), anchors.get(b)));
}

function locate(m, rule, text, faces, observed, { edges, at, severity } = {}) {
    if (rule.status === "interrupted") return;
    const references = (rule.coverage.references ?? 0) + faces.length + (edges?.length ?? 0);
    if (rule.findings.length >= rule.coverage.regionLimit) {
        unavailable(rule, "interrupted", "Region limit reached");
        return;
    }
    const truncated = references > rule.coverage.referenceLimit;
    if (truncated) {
        const remaining = rule.coverage.referenceLimit - (rule.coverage.references ?? 0);
        if (remaining < 2) return unavailable(rule, "interrupted", "Reference limit reached");
        faces = faces.slice(0, edges ? Math.floor(remaining / 2) : remaining);
        edges = edges?.slice(0, remaining - faces.length);
        observed = { ...observed, partialLocation: true };
    }
    rule.coverage.references = (rule.coverage.references ?? 0) + faces.length + (edges?.length ?? 0);
    const points = unique(edges ? edges.flat() : faces.flatMap((t) => corners(m, t))).map((v) => m.vertex(v)).sort(cmp);
    const min = [...points[0]], max = [...min];
    for (const p of points) for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], p[k]);
        max[k] = Math.max(max[k], p[k]);
    }
    const lines = edges?.map((edge) => edge.map((v) => m.vertex(v)).sort(cmp)).sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
    const location = { at: at ?? points[0], boundsMm: { min, max }, faces: unique(faces).sort((a, b) => a - b), edges: lines };
    if (!edges) location.sampleTriangles = location.faces.slice(0, 16).map((t) => m.triangle(t));
    finding(rule, { text, severity, location, observed, region: lines ?? [at, points] });
    if (truncated) unavailable(rule, "interrupted", "Reference limit reached");
}

function triangles(m, exact, small, duplicate) {
    const collapsed = [], near = [], seen = new Map(), copies = new Map();
    for (let t = 0; t < m.triangleCount; t++) {
        if (!m.A[t]) collapsed.push(t);
        else if (m.A[t] < MIN_AREA) near.push(t);
        const [a, b, c] = corners(m, t);
        const key = [a, b, c].sort((x, y) => x - y).join(",");
        if (!seen.has(key)) seen.set(key, t);
        else {
            if (!copies.has(key)) copies.set(key, [seen.get(key)]);
            copies.get(key).push(t);
        }
    }
    exact.observed = { zeroAreaFaces: collapsed.length };
    small.observed = { nonzeroFacesBelowThreshold: near.length };
    for (const faces of groups(m, collapsed, (t) => corners(m, t))) {
        const repeated = faces.filter((t) => unique(corners(m, t)).length < 3).length;
        locate(m, exact, "Zero-area triangles", faces, { repeatedCorners: repeated, collinear: faces.length - repeated, areaMm2: 0 });
    }
    for (const faces of groups(m, near, (t) => corners(m, t))) {
        locate(m, small, "Small triangles", faces, { faces: faces.length, minAreaMm2: faces.reduce((v, t) => Math.min(v, m.A[t]), Infinity) }, { severity: "low" });
    }
    for (const patch of groups(m, [...copies.values()], (fs) => corners(m, fs[0]))) {
        let same = 0, reversed = 0;
        for (const fs of patch) {
            const forward = fs.filter((t) => {
                const [a, b, c] = corners(m, t);
                return (a - b) * (b - c) * (c - a) > 0;
            }).length;
            const mixed = forward > 0 && forward < fs.length;
            if (mixed) reversed++;
            same += fs.length - (mixed ? 2 : 1);
        }
        locate(m, duplicate, reversed ? "Reversed duplicate triangles" : "Duplicate triangles", patch.flat(), { same, reversed });
    }
}

function borders(m, rule, open, splits) {
    for (const ids of groups(m, open, (e) => ends(m, e))) {
        if (rule.status === "interrupted") break;
        const edges = ids.map((e) => ends(m, e));
        const degree = new Map();
        for (const v of edges.flat()) degree.set(v, (degree.get(v) ?? 0) + 1);
        const loop = [...degree.values()].every((d) => d === 2);
        const points = [...degree.keys()].map((v) => m.vertex(v)).sort(cmp);
        const lengths = edges.map(([a, b]) => length(sub(m.vertex(a), m.vertex(b)))).sort((x, y) => x - y);
        const perimeterMm = lengths.reduce((a, b) => a + b, 0);
        let spanMm = 0;
        // Bound the quadratic diameter calculation on very long contours.
        const step = Math.ceil(points.length / 1024);
        for (let i = 0; i < points.length; i += step) {
            for (let j = 0; j < i; j += step) spanMm = Math.max(spanMm, length(sub(points[i], points[j])));
        }
        const at = scale(points.reduce(add), 1 / points.length);
        locate(m, rule, `Open border · ${edges.length} edges`, ids.map((e) => m.ET[e * 2]),
            { loop, edges: edges.length, perimeterMm, spanMm, spanSampleStep: step }, { edges, at });
        // A split corner leaves two copies of the same two edges. Only contacts
        // between the two vertex fans belong to that border, not nearby crossings.
        if (loop && edges.length === 4 && rule.status === "completed") {
            for (const a of degree.keys()) {
                const b = [...degree.keys()].find((v) => v !== a && !edges.some((e) => e.includes(a) && e.includes(v)));
                if (b === undefined || a >= b) continue;
                const p = m.vertex(a), q = m.vertex(b);
                const gap = length(sub(p, q));
                const rounding = Math.max(...p.map((x, k) => Math.abs(x) * Number(x !== q[k]))) * 2 ** -24;
                if (gap <= 1e-4 + rounding && gap < lengths[0]) {
                    const f = rule.findings.at(-1);
                    f.observed.cornerGapMm = gap;
                    splits.set(a, { other: b, border: f });
                    splits.set(b, { other: a, border: f });
                }
            }
        }
    }
}

function topology(m, border, junction, pinch, winding, splits) {
    const open = [], multiple = [], inconsistent = [];
    // A corner belongs to one fan. Link corners at the same endpoint across every incident edge.
    const fans = sets(m.T.length);
    const corner = (t, v) => 3 * t + (m.T[3 * t] === v ? 0 : m.T[3 * t + 1] === v ? 1 : 2);
    for (let e = 0; e < m.edgeCount; e++) {
        if (m.edgeUse[e] === 1) {
            open.push(e);
            continue;
        }
        const [a, b] = ends(m, e);
        const faces = m.incident(e);
        const direction = (t) => m.T[t * 3 + (corner(t, a) + 1) % 3] === b;
        if (faces.length > 2) multiple.push(e);
        else if (direction(faces[0]) === direction(faces[1])) inconsistent.push(e);
        for (let i = 1; i < faces.length; i++) {
            fans.join(corner(faces[0], a), corner(faces[i], a));
            fans.join(corner(faces[0], b), corner(faces[i], b));
        }
    }
    borders(m, border, open, splits);
    for (const [ids, rule, label] of [[multiple, junction, "Non-manifold edge"], [inconsistent, winding, "Inconsistent winding"]]) {
        for (const patch of groups(m, ids, (e) => ends(m, e))) {
            const faces = unique(patch.flatMap((e) => m.incident(e)));
            locate(m, rule, label, faces, { edges: patch.length, faces: faces.length }, { edges: patch.map((e) => ends(m, e)) });
        }
    }
    const first = new Int32Array(m.vertexCount).fill(-1), split = new Map();
    for (let i = 0; i < m.T.length; i++) {
        if (!m.A[Math.floor(i / 3)]) continue;
        const v = m.T[i];
        if (first[v] < 0) first[v] = fans.root(i);
        else if (first[v] !== fans.root(i)) split.set(v, []);
    }
    if (split.size) {
        for (let i = 0; i < m.T.length; i++) split.get(m.T[i])?.push(i);
        for (const [v, indices] of [...split].sort(([a], [b]) => cmp(m.vertex(a), m.vertex(b)))) {
            locate(m, pinch, "Pinched vertex", indices.map((i) => Math.floor(i / 3)), { fans: unique(indices.map(fans.root)).length }, { at: m.vertex(v) });
        }
    }
}

function components(m) {
    const shells = Array.from({ length: m.shellCount }, () => ({
        faces: [], min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity], signedVolumeMm3: 0, areaMm2: 0,
    }));
    for (let t = 0; t < m.triangleCount; t++) {
        const s = shells[m.shell[t]];
        s.faces.push(t);
        s.areaMm2 += m.A[t];
        for (const v of corners(m, t)) for (let k = 0; k < 3; k++) {
            s.min[k] = Math.min(s.min[k], m.V[3 * v + k]);
            s.max[k] = Math.max(s.max[k], m.V[3 * v + k]);
        }
    }
    let moment = [0, 0, 0], volume = 0;
    for (const s of shells) {
        for (const t of s.faces) {
            const [a, b, c] = m.triangle(t).map((p) => sub(p, s.min));
            const v = dot(a, cross(b, c)) / 6;
            s.signedVolumeMm3 += v;
            moment = add(moment, scale(add(s.min, scale(add(a, add(b, c)), 0.25)), v));
        }
        volume += s.signedVolumeMm3;
    }
    shells.sort((a, b) => cmp(a.min, b.min) || cmp(a.max, b.max));
    return { shells, volume, centroid: volume ? scale(moment, 1 / volume) : null };
}

const counts = (m) => ({ vertices: m.vertexCount, shells: m.shellCount, openEdges: m.boundaryEdges, nonManifoldEdges: m.nonManifoldEdges });

export function checkIntegrity(positions, { inputHash, exactPositions, grid, trailingBytes = 0, failure, deep = true,
    retry = false, onTopology, queued = false } = {}) {
    const total = positions.length / 9;
    inputHash ??= createHash("sha256").update(positions).digest("hex");
    const rules = [];
    const budget = retry ? 2 : 1;
    function check(name, method, tolerance = { mm: 0 }, category = "defect") {
        const coverage = { triangles: total, regionLimit: 2048 * budget, referenceLimit: 100_000 * budget };
        const r = ruleResult({ rule: `mesh.${name}`, version: 1, inputHash, scope: "STL", method, tolerance, category, coverage });
        rules.push(r);
        return r;
    }
    const file = check("file", "STL structure and finite values", { bytes: 0 });
    if (trailingBytes) {
        const byteOffset = 84 + total * 50;
        finding(file, { text: `Trailing data · ${trailingBytes} bytes`, location: { byteOffset }, observed: { trailingBytes }, region: byteOffset });
    }
    const exact = check("degenerate", "Triangle cross product", { mm2: 0 });
    const small = check("small", "Nonzero area below threshold", { mm2: MIN_AREA }, "process risk");
    const duplicate = check("duplicate", "Corner permutation and parity");
    const border = check("border", "Connected single-use edges");
    const junction = check("junction", "Edge incidence above two");
    const pinch = check("pinch", "Disconnected vertex fans");
    const winding = check("winding", "Directed shared edges");
    const component = check("components", "All edge incidences");
    const crossing = check("intersection", "BVH face pairs, plane intervals and coplanar overlap");
    const nested = check("nesting", "Containment by solid angle and alternating shell orientation");
    const solid = { volumeMm3: null, centroidMm: null, reason: null };
    const result = { inputHash, rules, solid };
    if (failure || queued || total > MAX_FACES) {
        if (failure) finding(file, { text: failure.message, observed: failure.observed, location: { file: inputHash, ...failure.location }, region: "file" });
        const waiting = queued && total <= MAX_FACES;
        solid.reason = failure?.message ?? (waiting ? "Queued" : `Mesh integrity limit exceeded (${MAX_FACES.toLocaleString("en-US")} faces)`);
        for (const r of rules.slice(1)) unavailable(r, failure ? "skipped" : waiting ? "pending" : "interrupted", solid.reason);
        return result;
    }
    grid ??= new MeshIndex(positions, { spatial: false });
    const m = exactPositions || grid.gridMerged ? new MeshIndex(exactPositions ?? positions, { exact: true, spatial: false }) : grid;
    result.exact = counts(m);
    result.grid = { ...counts(grid), gridMm: GRID_MM };
    component.observed = { exact: result.exact, grid: result.grid };
    triangles(m, exact, small, duplicate);
    const splits = new Map();
    topology(m, border, junction, pinch, winding, splits);
    if (result.grid.openEdges !== result.exact.openEdges) {
        for (const f of border.findings) Object.assign(f.observed, { exactOpenEdges: result.exact.openEdges, gridOpenEdges: result.grid.openEdges, gridMm: GRID_MM });
    }
    const { shells, volume, centroid } = components(m);
    function finish() {
        component.observed.components = shells.slice(0, 500).map(({ faces, signedVolumeMm3, ...s }) => ({ ...s, triangles: faces.length }));
        component.coverage.componentsShown = component.observed.components.length;
        // Every shell, not only the listed ones, once nesting assigned all of them a role.
        if (shells.length && shells.every((s) => s.role)) {
            component.observed.roles = {};
            for (const { role } of shells) component.observed.roles[role] = (component.observed.roles[role] ?? 0) + 1;
        }
        for (const r of rules) r.findings.sort((a, b) => a.key.localeCompare(b.key));
        const defect = rules.find((r) => r !== small && r.findings.length);
        solid.reason = defect?.findings[0].text.split(" · ")[0] ?? rules.find((r) => r.status !== "completed")?.reason ?? null;
        if (!solid.reason && volume > 0) Object.assign(solid, { volumeMm3: volume, centroidMm: centroid });
        else solid.reason ??= "No enclosed volume";
        return result;
    }
    if (!deep || onTopology) {
        for (const r of [crossing, nested]) Object.assign(r, { status: "pending", reason: "Pending" });
        if (!deep) return finish();
        onTopology(finish());
        for (const r of [crossing, nested]) {
            r.status = "completed";
            delete r.reason;
        }
    }
    if (!m.bvh) m.buildBvh();
    const { tested, pairs, reason } = intersections(m, PAIRS * budget, HITS * budget);
    Object.assign(crossing.coverage, { candidatePairs: tested, intersectingPairs: pairs.length });
    const separate = !splits.size ? pairs : pairs.filter(([a, b]) => {
        for (const v of corners(m, a)) {
            const split = splits.get(v);
            if (!split || !corners(m, b).includes(split.other)) continue;
            const { observed } = split.border;
            observed.intersectingPairs = (observed.intersectingPairs ?? 0) + 1;
            return false;
        }
        return true;
    });
    for (const patch of groups(m, separate, ([a, b]) => [...corners(m, a), ...corners(m, b)])) {
        locate(m, crossing, "Intersecting faces", unique(patch.flat()), { pairs: patch.length, facePairs: patch.slice(0, 32) });
    }
    if (reason) unavailable(crossing, "interrupted", reason);
    if ([exact, duplicate, border, junction, pinch, winding, crossing].some((r) => r.findings.length || r.status !== "completed")) {
        unavailable(nested, "skipped", "Requires closed, consistent, disjoint shells");
    } else {
        const complete = nesting(m, shells, CONTAINMENT * budget, nested.coverage);
        for (const s of shells) {
            if (s.depth === undefined) break;
            const voidShell = s.depth % 2 === 1;
            s.role = voidShell ? "cavity" : s.depth ? "island" : "solid";
            if (!s.signedVolumeMm3 || (s.signedVolumeMm3 < 0) !== voidShell) {
                s.role = !s.signedVolumeMm3 ? "zero volume" : voidShell ? "embedded" : "reversed";
                locate(m, nested, voidShell ? "Embedded outward shell" : "Reversed component", s.faces, { depth: s.depth, role: s.role });
            }
        }
        if (!complete) unavailable(nested, "interrupted", "Containment limit reached");
    }
    return finish();
}
