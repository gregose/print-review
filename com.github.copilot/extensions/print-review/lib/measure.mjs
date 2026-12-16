// SPDX-License-Identifier: MIT
// Measurements over indexed meshes: snapping, distances, planes, clearance, angles, circle fits,
// mass properties, wall thickness and section loops with minimum wall width. Pure functions with
// no I/O; distances are in model (export) millimetres.

import { MeshIndex, sub, add, scale, dot, cross, length, normalize, dist2, closestOnSegment } from "./mesh.mjs";
import { sectionCoordinate } from "./stl.mjs";
import { checkIntegrity } from "./integrity.mjs";

export const AXES = { x: 0, y: 1, z: 2 };
const NAMES = ["x", "y", "z"];

// Typical filament densities in g/cm3 (manufacturer datasheet ballpark). Mass is a solid-body estimate.
export const MATERIALS = { pla: 1.24, petg: 1.27, abs: 1.04, asa: 1.07, tpu: 1.21, pc: 1.2, pa: 1.14, "pa-cf": 1.2 };

export function round(value, digits = 4) {
    if (!Number.isFinite(value)) return value;
    const f = 10 ** digits;
    return Math.round(value * f) / f;
}
const r3 = (p) => p.map((v) => round(v));

export class MeasureError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

export const buildIndex = (positions) => new MeshIndex(positions);

// ---------- Mass properties ----------

export function solidProperties({ volumeMm3, centroidMm, reason }, { material, densityGcm3 } = {}) {
    const density = densityGcm3 ?? (material ? MATERIALS[material] : undefined);
    if (material && density === undefined) {
        throw new MeasureError("material_unknown", `Unknown material ${material}; known: ${Object.keys(MATERIALS).join(", ")}, or pass densityGcm3`);
    }
    if (reason) return {
        volumeMm3: null, centroidMm: null, mass: null, volumeReason: reason, note: `Volume and mass unavailable: ${reason}`,
    };
    const result = { volumeMm3: round(volumeMm3, 3), centroidMm: r3(centroidMm) };
    if (density !== undefined) {
        result.mass = {
            grams: round((volumeMm3 / 1000) * density, 3),
            densityGcm3: density,
            material: material ?? null,
            basis: "solid body (100% infill), no supports or purge",
        };
    }
    return result;
}

export function extents(model, { material, densityGcm3 } = {}) {
    const { index } = model;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < index.V.length; i += 3) {
        for (let k = 0; k < 3; k++) {
            min[k] = Math.min(min[k], index.V[i + k]);
            max[k] = Math.max(max[k], index.V[i + k]);
        }
    }
    const analysis = model.analysis ?? checkIntegrity(index.positions, { grid: index });
    return {
        boundsMm: { min: r3(min), max: r3(max), size: r3(max.map((v, k) => v - min[k])) },
        ...solidProperties(analysis.solid, { material, densityGcm3 }),
        surfaceAreaMm2: round(index.A.reduce((a, b) => a + b, 0), 3),
        exactTopology: analysis.exact,
        triangles: index.triangleCount,
        shells: index.shellCount,
        openEdges: index.boundaryEdges,
        nonManifoldEdges: index.nonManifoldEdges,
    };
}

// ---------- Snapping ----------

// Auto snap picks a vertex or sharp edge only this close to the requested point, else the face.
export const AUTO_SNAP_TOLERANCE_MM = 0.5;

// Resolve a point spec: [x, y, z] (taken as is) or { at, snap, layer, toleranceMm }.
// snap: none | face (closest surface point) | vertex | edge (feature edge) | centroid (planar face) | auto.
export function resolvePoint(models, spec, { featureAngleDeg = 30 } = {}) {
    if (Array.isArray(spec)) return { point: spec.slice(), snap: "none" };
    if (!spec || !Array.isArray(spec.at) || spec.at.length !== 3 || !spec.at.every(Number.isFinite)) {
        throw new MeasureError("point_invalid", "A point is [x, y, z] or { at: [x, y, z], snap?, layer? }");
    }
    const snap = spec.snap ?? "face";
    if (snap === "none") return { point: spec.at.slice(), snap };
    const near = nearestSurface(pickModels(models, spec.layer), spec.at);
    if (!near) throw new MeasureError("scene_empty", "No mesh to snap to");
    const { model, hit } = near;
    const index = model.index;
    const tolerance = spec.toleranceMm ?? AUTO_SNAP_TOLERANCE_MM;
    const base = { model, tri: hit.tri, normal: index.normal(hit.tri), surfaceDistance: hit.distance };
    const vertexSnap = () => {
        let best = null;
        for (let k = 0; k < 3; k++) {
            const v = index.vertex(index.T[hit.tri * 3 + k]);
            const d = Math.sqrt(dist2(v, spec.at));
            if (!best || d < best.d) best = { d, v };
        }
        return best;
    };
    const edgeSnap = () => nearestFeatureEdge(index, spec.at, featureAngleDeg);
    if (snap === "face") return { ...base, point: hit.point, snap };
    if (snap === "vertex") return { ...base, point: vertexSnap().v, snap };
    if (snap === "edge") {
        const e = edgeSnap();
        if (!e) throw new MeasureError("no_feature_edge", `No edge sharper than ${featureAngleDeg} degrees`);
        return { ...base, point: e.point, snap, edge: e.edge };
    }
    if (snap === "centroid") {
        const region = planarRegion(index, hit.tri);
        return { ...base, point: region.centroid, snap, region: summarizeRegion(region) };
    }
    if (snap === "auto") {
        const v = vertexSnap();
        if (v.d <= tolerance) return { ...base, point: v.v, snap: "vertex" };
        const e = edgeSnap();
        if (e && e.distance <= tolerance) return { ...base, point: e.point, snap: "edge", edge: e.edge };
        return { ...base, point: hit.point, snap: "face" };
    }
    throw new MeasureError("snap_invalid", `Unknown snap ${snap}`);
}

export function pickModels(models, layer) {
    if (layer === undefined) return models.filter((m) => m.visible !== false);
    const found = models.filter((m) => m.label === layer || m.id === layer || String(m.position) === String(layer));
    if (!found.length) throw new MeasureError("layer_unknown", `No loaded layer named ${layer}`);
    return found;
}

function nearestSurface(models, p) {
    let best = null;
    for (const model of models) {
        const hit = model.index.closestPoint(p, best ? best.hit.distance : Infinity);
        if (hit && (!best || hit.distance < best.hit.distance)) best = { model, hit };
    }
    return best;
}

export function nearestFeatureEdge(index, p, angleDeg = 30) {
    let best = null;
    for (const e of index.featureEdges(angleDeg)) {
        const a = index.vertex(index.EV[e * 2]);
        const b = index.vertex(index.EV[e * 2 + 1]);
        const q = closestOnSegment(p, a, b);
        const d = dist2(p, q);
        if (!best || d < best.d) best = { d, point: q, edge: e, a, b };
    }
    if (best) best.distance = Math.sqrt(best.d);
    return best;
}

// Connected coplanar triangles around `tri` (normals within toleranceDeg and on the same plane).
export function planarRegion(index, tri, toleranceDeg = 1) {
    const n0 = index.normal(tri);
    const p0 = index.vertex(index.T[tri * 3]);
    const cosTol = Math.cos((toleranceDeg * Math.PI) / 180);
    const seen = new Set([tri]);
    const queue = [tri];
    let area = 0;
    const c = [0, 0, 0];
    let planeTol = 1e-3;
    while (queue.length) {
        const t = queue.pop();
        const a = index.A[t];
        area += a;
        for (let k = 0; k < 3; k++) c[k] += a * index.C[t * 3 + k];
        for (let e = 0; e < 3; e++) {
            const m = index.neighbor(t, e);
            if (m < 0 || seen.has(m)) continue;
            const n = index.normal(m);
            if (dot(n, n0) < cosTol) continue;
            if (Math.abs(dot(sub(index.vertex(index.T[m * 3]), p0), n0)) > planeTol + 1e-4 * Math.sqrt(area)) continue;
            seen.add(m);
            queue.push(m);
        }
        planeTol = Math.max(planeTol, 1e-3);
    }
    return { triangles: seen, area, centroid: area > 0 ? c.map((x) => x / area) : index.vertex(index.T[tri * 3]), normal: n0 };
}

const summarizeRegion = (region) => ({ areaMm2: round(region.area, 3), normal: r3(region.normal), triangles: region.triangles.size });

// ---------- Context for reports ----------

function pointReport(p, frame) {
    const out = { mm: r3(p.point) };
    if (frame) out.printHeightMm = round(p.point[2] - frame.minZ);
    if (p.snap) out.snap = p.snap;
    if (p.model) out.layer = p.model.label;
    return out;
}

// ---------- Distance and planes ----------

// A short nonzero span must stay distinguishable from coincident picks.
function span(value) {
    return round(value) || Number(value.toPrecision(4));
}

export function distanceText(mm) {
    if (!Number.isFinite(mm)) return "?";
    const short = mm.toFixed(2);
    return mm && Number(short) === 0 ? String(mm) : short;
}

export function distance(models, from, to, frame, options) {
    const a = resolvePoint(models, from, options);
    const b = resolvePoint(models, to, options);
    const d = sub(b.point, a.point);
    const distanceMm = span(length(d));
    // MeshIndex keys an edge by its unordered vertex pair. Its index is local to one model.
    const sameEdge = a.snap === "edge" && b.snap === "edge" && a.model === b.model && a.edge === b.edge;
    const first = pointReport(a, frame);
    const second = pointReport(b, frame);
    if (distanceMm && first.mm.every((value, i) => value === second.mm[i])) {
        first.mm = a.point;
        second.mm = b.point;
    }
    return {
        kind: "distance",
        distanceMm,
        sameEdge,
        deltaMm: { x: span(d[0]), y: span(d[1]), z: span(d[2]) },
        from: first,
        to: second,
        overlay: { points: [a.point, b.point], segments: [[0, 1]], anchor: scale(add(a.point, b.point), 0.5), text: `${distanceText(distanceMm)} mm` },
    };
}

export function resolvePlane(models, spec, options) {
    if (spec.axis) {
        const k = AXES[spec.axis];
        const normal = [0, 0, 0];
        normal[k] = 1;
        const point = [0, 0, 0];
        point[k] = spec.position;
        return { point, normal, source: `${spec.axis} = ${spec.position}` };
    }
    if (spec.normal) {
        const n = normalize(spec.normal);
        if (!length(n)) throw new MeasureError("plane_invalid", "Plane normal must be non-zero");
        return { point: spec.point, normal: n, source: "explicit" };
    }
    if (spec.face) {
        const p = resolvePoint(models, { snap: "face", ...(Array.isArray(spec.face) ? { at: spec.face } : spec.face) }, options);
        const region = planarRegion(p.model.index, p.tri);
        return { point: region.centroid, normal: region.normal, source: "face", region: summarizeRegion(region), layer: p.model.label };
    }
    throw new MeasureError("plane_invalid", "A plane is { axis, position }, { point, normal } or { face: point }");
}

export function pointToPlane(models, pointSpec, planeSpec, frame, options) {
    const p = resolvePoint(models, pointSpec, options);
    const plane = resolvePlane(models, planeSpec, options);
    const signed = dot(sub(p.point, plane.point), plane.normal);
    const foot = sub(p.point, scale(plane.normal, signed));
    return {
        kind: "point_plane",
        distanceMm: round(Math.abs(signed)),
        signedDistanceMm: round(signed),
        point: pointReport(p, frame),
        footMm: r3(foot),
        plane: { pointMm: r3(plane.point), normal: plane.normal.map((v) => round(v, 6)), source: plane.source, region: plane.region },
        overlay: { points: [p.point, foot], segments: [[0, 1]], anchor: scale(add(p.point, foot), 0.5), text: `${round(Math.abs(signed), 2)} mm` },
    };
}

// ---------- Clearance ----------

export function clearance(models, a, b, frame) {
    const body = (spec) => {
        const [model] = pickModels(models, spec.layer);
        if (spec.shell !== undefined && (spec.shell < 0 || spec.shell >= model.index.shellCount)) {
            throw new MeasureError("shell_unknown", `${model.label} has ${model.index.shellCount} shell(s)`);
        }
        return { model, filter: spec.shell === undefined ? () => true : (t) => model.index.shell[t] === spec.shell, shell: spec.shell };
    };
    const A = body(a);
    const B = body(b);
    if (A.model === B.model && A.shell === B.shell) {
        throw new MeasureError("clearance_same_body", "Clearance needs two different bodies (layers, or shells of one layer)");
    }
    const r = A.model.index.distanceTo(B.model.index, A.filter, B.filter);
    if (!r) throw new MeasureError("scene_empty", "A body has no triangles");
    const name = (x) => (x.shell === undefined ? x.model.label : `${x.model.label} shell ${x.shell}`);
    return {
        kind: "clearance",
        clearanceMm: round(r.distance),
        touching: r.distance < 1e-6,
        between: [name(A), name(B)],
        a: { mm: r3(r.a), printHeightMm: frame ? round(r.a[2] - frame.minZ) : undefined },
        b: { mm: r3(r.b), printHeightMm: frame ? round(r.b[2] - frame.minZ) : undefined },
        note: r.distance < 1e-6 ? "The bodies touch or intersect." : undefined,
        overlay: { points: [r.a, r.b], segments: [[0, 1]], anchor: scale(add(r.a, r.b), 0.5), text: `clearance ${round(r.distance, 2)} mm` },
    };
}

// ---------- Angles ----------

const deg = (rad) => (rad * 180) / Math.PI;
const angleOf = (u, v) => deg(Math.acos(Math.max(-1, Math.min(1, dot(normalize(u), normalize(v))))));
// Reported angles: a zero-length arm, edge or normal has no direction, so refuse rather than report 90.
function checkedAngle(u, v, what) {
    if (!(length(u) > 1e-9) || !(length(v) > 1e-9)) throw new MeasureError("degenerate_angle", `A ${what} has zero length, so the angle is undefined`);
    return angleOf(u, v);
}

export function angle(models, spec, frame, options) {
    if (spec.points) {
        const [a, b, c] = spec.points.map((p) => resolvePoint(models, p, options));
        const value = checkedAngle(sub(a.point, b.point), sub(c.point, b.point), "arm (two points coincide)");
        return {
            kind: "angle",
            mode: "points",
            angleDeg: round(value, 3),
            vertex: pointReport(b, frame),
            overlay: { points: [a.point, b.point, c.point], segments: [[0, 1], [1, 2]], anchor: b.point, text: `${round(value, 1)}°` },
        };
    }
    if (spec.faces) {
        const planes = spec.faces.map((f) => resolvePlane(models, { face: f }, options));
        const between = checkedAngle(planes[0].normal, planes[1].normal, "face normal");
        return {
            kind: "angle",
            mode: "faces",
            betweenNormalsDeg: round(between, 3),
            betweenPlanesDeg: round(Math.min(between, 180 - between), 3),
            faces: planes.map((p) => ({ centroidMm: r3(p.point), normal: p.normal.map((v) => round(v, 6)), areaMm2: p.region.areaMm2 })),
            overlay: {
                points: planes.map((p) => p.point),
                segments: [[0, 1]],
                anchor: scale(add(planes[0].point, planes[1].point), 0.5),
                text: `${round(between, 1)}°`,
            },
        };
    }
    if (spec.edges) {
        const edges = spec.edges.map((p) => {
            const at = Array.isArray(p) ? p : p.at;
            const [model] = pickModels(models, Array.isArray(p) ? undefined : p.layer).map((m) => ({ m, d: m.index.closestPoint(at)?.distance ?? Infinity }))
                .sort((x, y) => x.d - y.d).map((x) => x.m);
            const e = nearestFeatureEdge(model.index, at, options?.featureAngleDeg);
            if (!e) throw new MeasureError("no_feature_edge", "No sharp edge near the point");
            return e;
        });
        const between = checkedAngle(sub(edges[0].b, edges[0].a), sub(edges[1].b, edges[1].a), "edge");
        const mid = (e) => scale(add(e.a, e.b), 0.5);
        return {
            kind: "angle",
            mode: "edges",
            betweenLinesDeg: round(Math.min(between, 180 - between), 3),
            betweenDirectionsDeg: round(between, 3),
            edges: edges.map((e) => ({ fromMm: r3(e.a), toMm: r3(e.b) })),
            overlay: {
                points: [edges[0].a, edges[0].b, edges[1].a, edges[1].b],
                segments: [[0, 1], [2, 3]],
                anchor: scale(add(mid(edges[0]), mid(edges[1])), 0.5),
                text: `${round(Math.min(between, 180 - between), 1)}°`,
            },
        };
    }
    throw new MeasureError("angle_invalid", "Give points (3), faces (2) or edges (2)");
}

// ---------- Circle fits ----------

// Least-squares circle through 3D points: plane by covariance, then algebraic fit refined geometrically.
export function fitCircle(points) {
    if (points.length < 3) throw new MeasureError("circle_too_few_points", "A circle needs at least 3 points");
    const n = points.length;
    const c = scale(points.reduce((s, p) => add(s, p), [0, 0, 0]), 1 / n);
    let normal = [0, 0, 0];
    for (let i = 0; i < n; i++) normal = add(normal, cross(sub(points[i], c), sub(points[(i + 1) % n], c)));
    if (length(normal) < 1e-12) normal = smallestEigenvector(points, c);
    normal = normalize(normal);
    const ref = Math.abs(normal[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const u = normalize(cross(normal, ref));
    const v = cross(normal, u);
    const xy = points.map((p) => {
        const d = sub(p, c);
        return [dot(d, u), dot(d, v)];
    });
    const fit = fitCircle2d(xy);
    const center = add(c, add(scale(u, fit.cx), scale(v, fit.cy)));
    const planarity = points.reduce((max, p) => Math.max(max, Math.abs(dot(sub(p, c), normal))), 0);
    return { center, normal, radius: fit.r, rms: fit.rms, maxDeviation: fit.maxDev, planarity };
}

function smallestEigenvector(points, c) {
    // Fallback for degenerate polygons: pick the axis with the least spread.
    const spread = [0, 1, 2].map((k) => points.reduce((s, p) => s + (p[k] - c[k]) ** 2, 0));
    const k = spread.indexOf(Math.min(...spread));
    const n = [0, 0, 0];
    n[k] = 1;
    return n;
}

export function fitCircle2d(xy) {
    // Kasa fit: x^2 + y^2 + D x + E y + F = 0, solved by normal equations.
    let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sz = 0, sxz = 0, syz = 0;
    const n = xy.length;
    for (const [x, y] of xy) {
        const z = x * x + y * y;
        sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; sz += z; sxz += x * z; syz += y * z;
    }
    const M = [[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, n]];
    const rhs = [-sxz, -syz, -sz];
    const [D, E, F] = solve3(M, rhs);
    let cx = -D / 2;
    let cy = -E / 2;
    let r = Math.sqrt(Math.max(0, cx * cx + cy * cy - F));
    // Gauss-Newton on geometric distance.
    for (let it = 0; it < 20; it++) {
        let J = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
        const g = [0, 0, 0];
        for (const [x, y] of xy) {
            const dx = x - cx, dy = y - cy;
            const d = Math.hypot(dx, dy) || 1e-12;
            const res = d - r;
            const j = [-dx / d, -dy / d, -1];
            for (let a = 0; a < 3; a++) {
                g[a] += j[a] * res;
                for (let b = 0; b < 3; b++) J[a][b] += j[a] * j[b];
            }
        }
        const step = solve3(J, g.map((x) => -x));
        if (!step.every(Number.isFinite)) break;
        cx += step[0]; cy += step[1]; r += step[2];
        if (Math.hypot(...step) < 1e-12) break;
        J = null;
    }
    let sq = 0;
    let maxDev = 0;
    for (const [x, y] of xy) {
        const dev = Math.hypot(x - cx, y - cy) - r;
        sq += dev * dev;
        maxDev = Math.max(maxDev, Math.abs(dev));
    }
    return { cx, cy, r, rms: Math.sqrt(sq / n), maxDev };
}

function solve3(M, b) {
    const A = M.map((row, i) => [...row, b[i]]);
    for (let i = 0; i < 3; i++) {
        let p = i;
        for (let k = i + 1; k < 3; k++) if (Math.abs(A[k][i]) > Math.abs(A[p][i])) p = k;
        [A[i], A[p]] = [A[p], A[i]];
        if (Math.abs(A[i][i]) < 1e-300) return [NaN, NaN, NaN];
        for (let k = 0; k < 3; k++) {
            if (k === i) continue;
            const f = A[k][i] / A[i][i];
            for (let j = i; j < 4; j++) A[k][j] -= f * A[i][j];
        }
    }
    return [A[0][3] / A[0][0], A[1][3] / A[1][1], A[2][3] / A[2][2]];
}

// Closed chain of feature edges through the edge nearest `at`, following the straightest continuation.
export function featureLoop(index, at, angleDeg = 30) {
    const start = nearestFeatureEdge(index, at, angleDeg);
    if (!start) throw new MeasureError("no_feature_edge", `No edge sharper than ${angleDeg} degrees`);
    const incident = new Map();
    for (const e of index.featureEdges(angleDeg)) {
        for (const v of [index.EV[e * 2], index.EV[e * 2 + 1]]) {
            if (!incident.has(v)) incident.set(v, []);
            incident.get(v).push(e);
        }
    }
    const first = index.EV[start.edge * 2];
    let current = index.EV[start.edge * 2 + 1];
    let edge = start.edge;
    const vertices = [first, current];
    const edges = [edge];
    const used = new Set([edge]);
    let closed = false;
    for (let step = 0; step < 100000; step++) {
        const dir = normalize(sub(index.vertex(current), index.vertex(vertices[vertices.length - 2])));
        let best = null;
        for (const e of incident.get(current) ?? []) {
            if (used.has(e)) continue;
            const other = index.EV[e * 2] === current ? index.EV[e * 2 + 1] : index.EV[e * 2];
            const score = dot(dir, normalize(sub(index.vertex(other), index.vertex(current))));
            if (!best || score > best.score) best = { e, other, score };
        }
        if (!best) break;
        used.add(best.e);
        edges.push(best.e);
        if (best.other === first) {
            closed = true;
            break;
        }
        vertices.push(best.other);
        current = best.other;
    }
    return { vertices, edges, closed };
}

export function circleFromEdges(models, spec, frame, options = {}) {
    const p = resolvePoint(models, { snap: "face", ...(Array.isArray(spec) ? { at: spec } : spec) });
    const index = p.model.index;
    const loop = featureLoop(index, Array.isArray(spec) ? spec : spec.at, options.featureAngleDeg);
    const pts = loop.vertices.map((v) => index.vertex(v));
    const fit = requireRound(fitCircle(pts), pts.length);
    // Hole if the faces next to the loop face the axis, boss if they face away. Each face votes with the
    // radial part of its normal, so a flat cap adds nothing and a chamfer still counts.
    let facing = 0;
    let area = 0;
    for (const e of loop.edges) {
        for (const t of [index.ET[e * 2], index.ET[e * 2 + 1]]) {
            if (t < 0) continue;
            const n = index.normal(t);
            const radial = sub([index.C[t * 3], index.C[t * 3 + 1], index.C[t * 3 + 2]], fit.center);
            const inPlane = normalize(sub(radial, scale(fit.normal, dot(radial, fit.normal))));
            facing += dot(n, inPlane) * index.A[t];
            area += index.A[t];
        }
    }
    return circleReport({
        source: "edge loop",
        layer: p.model.label,
        fit,
        points: pts,
        closed: loop.closed,
        type: facing < -1e-6 * area ? "hole" : facing > 1e-6 * area ? "boss" : "unknown",
        frame,
    });
}

// Roundness a loop needs to count as a circle: at least 6 points, every one within this fraction of
// the radius from the fitted circle. The section report and circle measurements share it.
export const CIRCULAR_TOLERANCE = 0.02;
const MIN_CIRCLE_POINTS = 6;

export const isRound = (maxDeviation, radius, points) => points >= MIN_CIRCLE_POINTS && maxDeviation <= CIRCULAR_TOLERANCE * radius;

function requireRound(fit, points) {
    if (!isRound(fit.maxDeviation, fit.radius, points)) throw new MeasureError("not_a_circle", "Not a circle");
    return fit;
}

function circleReport({ source, layer, fit, points, closed, type, frame, perimeter }) {
    const out = {
        kind: "circle",
        source,
        layer,
        type,
        diameterMm: round(fit.radius * 2),
        radiusMm: round(fit.radius),
        centerMm: r3(fit.center),
        axis: fit.normal.map((v) => round(v, 6)),
        roundness: { rmsMm: round(fit.rms), maxDeviationMm: round(fit.maxDeviation) },
        pointCount: points.length,
        closed,
    };
    if (perimeter !== undefined) out.perimeterMm = round(perimeter);
    if (frame) out.centerPrintHeightMm = round(frame.plane ? sectionCoordinate(fit.center, 0, 2, frame.plane) : fit.center[2] - frame.minZ);
    out.overlay = {
        points: [...points, fit.center],
        segments: points.map((_, i) => [i, (i + 1) % points.length]).slice(0, closed ? points.length : points.length - 1),
        anchor: fit.center,
        text: `${type === "unknown" ? "" : `${type} `}D ${round(fit.radius * 2, 2)} mm`,
    };
    return out;
}

// ---------- Sections ----------

// Cut a mesh with the plane axis = position. Each segment is oriented with material on its left
// when viewed from the + side of the axis, so outer loops are counter-clockwise and holes clockwise.
export function sectionCut(index, axis, position, plane) {
    const a = AXES[axis];
    const { V, T } = index;
    const distance = (i) => sectionCoordinate(V, i, a, plane) - position;
    const segments = [];
    const pointOfEdge = new Map();
    const edgePoint = (e) => {
        let p = pointOfEdge.get(e);
        if (!p) {
            const i = index.EV[e * 2] * 3;
            const j = index.EV[e * 2 + 1] * 3;
            const di = distance(i);
            const dj = distance(j);
            const t = di / (di - dj);
            p = [V[i] + t * (V[j] - V[i]), V[i + 1] + t * (V[j + 1] - V[i + 1]), V[i + 2] + t * (V[j + 2] - V[i + 2])];
            if (!plane) p[a] = position;
            pointOfEdge.set(e, p);
        }
        return p;
    };
    const axisVec = plane?.normal ?? [0, 1, 2].map((k) => Number(k === a));
    for (let t = 0; t < index.triangleCount; t++) {
        const d0 = distance(T[t * 3] * 3);
        const d1 = distance(T[t * 3 + 1] * 3);
        const d2 = distance(T[t * 3 + 2] * 3);
        const above = [d0 >= 0, d1 >= 0, d2 >= 0];
        if (above[0] === above[1] && above[1] === above[2]) continue;
        const hits = [];
        for (let e = 0; e < 3; e++) if (above[e] !== above[(e + 1) % 3]) hits.push(index.triEdge[t * 3 + e]);
        if (hits.length !== 2 || hits[0] < 0 || hits[1] < 0) continue;
        let [ea, eb] = hits;
        const pa = edgePoint(ea);
        const pb = edgePoint(eb);
        const want = cross(axisVec, index.normal(t));
        if (dot(want, sub(pb, pa)) < 0) [ea, eb] = [eb, ea];
        segments.push({ tri: t, from: ea, to: eb });
    }
    return { axis, a, axisVec, position, segments, pointOfEdge };
}

export function sectionLoops(cut) {
    const { segments, pointOfEdge, axisVec } = cut;
    const byStart = new Map();
    segments.forEach((s, i) => {
        if (!byStart.has(s.from)) byStart.set(s.from, []);
        byStart.get(s.from).push(i);
    });
    const used = new Uint8Array(segments.length);
    const loops = [];
    for (let i = 0; i < segments.length; i++) {
        if (used[i]) continue;
        const chain = [i];
        used[i] = 1;
        let closed = false;
        let current = segments[i].to;
        for (;;) {
            if (current === segments[i].from) {
                closed = true;
                break;
            }
            const next = (byStart.get(current) ?? []).find((j) => !used[j]);
            if (next === undefined) break;
            used[next] = 1;
            chain.push(next);
            current = segments[next].to;
        }
        const points = chain.map((j) => pointOfEdge.get(segments[j].from));
        if (!closed) points.push(pointOfEdge.get(segments[chain[chain.length - 1]].to));
        let area = 0;
        let perimeter = 0;
        for (let k = 0; k < points.length; k++) {
            const p = points[k];
            const q = points[(k + 1) % points.length];
            if (k + 1 < points.length || closed) {
                area += dot(cross(p, q), axisVec);
                perimeter += Math.sqrt(dist2(p, q));
            }
        }
        loops.push({ segments: chain, points, closed, area: closed ? area / 2 : 0, perimeter });
    }
    return loops;
}

// Scope of a wall/width minimum: it is sampled and angle-filtered, never a proven mesh-wide minimum.
export function wallScope(method, maxOpposingAngleDeg, sampling, excludedSamples) {
    return {
        estimate: "sampled",
        provenGlobalMinimum: false,
        method,
        sampling,
        maxOpposingAngleDeg,
        excludedSamples,
        excludes: `Walls whose opposite face is tilted more than ${maxOpposingAngleDeg}° from facing (chamfers, tapers, knife edges, sharp corners) are not measured; such regions can be thinner than this result.`,
    };
}

const fmtDeg = (d) => `${round(d, 1)}°`;

// Minimum material width in the section: rays cast in the plane from boundary samples into the
// material (to the left of each oriented segment) until they leave it again.
// Hits whose wall is tilted more than maxOpposingAngleDeg from facing the ray (knife edges and sharp
// corners) and hits on another shell are not walls and are only counted.
// With taperMaxAngleDeg, an excluded hit whose walls are parallel in the plane but whose faces tilt
// out of it (a chamfer or taper, opposing angle up to taperMaxAngleDeg) is kept separately as `taper`.
// Corners that close in the plane stay excluded, so knife-edge slivers do not become tapers.
export function sectionMinWidth(index, cut, { samplesPerMm = 4, maxSamples = 6, skipBelowMm = 1e-4, maxOpposingAngleDeg = 30, taperMaxAngleDeg = null } = {}) {
    const { segments, pointOfEdge, axisVec } = cut;
    const cosLimit = Math.cos((maxOpposingAngleDeg * Math.PI) / 180);
    const cosTaper = taperMaxAngleDeg > maxOpposingAngleDeg ? Math.cos((taperMaxAngleDeg * Math.PI) / 180) : null;
    let best = null;
    let taper = null;
    let inconsistent = 0;
    let sharp = 0;
    for (const s of segments) {
        const p = pointOfEdge.get(s.from);
        const q = pointOfEdge.get(s.to);
        const d = sub(q, p);
        const len = length(d);
        if (len < 1e-9) continue;
        const dir = normalize(cross(axisVec, d));
        const k = Math.max(1, Math.min(maxSamples, Math.ceil(len * samplesPerMm)));
        for (let i = 0; i < k; i++) {
            const origin = add(p, scale(d, (i + 0.5) / k));
            const hit = wallExit(index, origin, dir, s.tri, skipBelowMm);
            if (!hit) continue;
            if (hit.buried) {
                inconsistent++;
                continue;
            }
            const n = index.normal(hit.tri);
            const inPlane = sub(n, scale(axisVec, dot(n, axisVec)));
            const inPlaneCos = dot(normalize(inPlane), dir);
            const opposingCos = -dot(n, index.normal(s.tri));
            if (cosTaper !== null && inPlaneCos >= cosLimit && opposingCos < cosLimit && opposingCos >= cosTaper && (!taper || hit.t < taper.width)) {
                taper = { width: hit.t, from: origin, to: add(origin, scale(dir, hit.t)), tri: s.tri, angle: (Math.acos(Math.min(1, opposingCos)) * 180) / Math.PI };
            }
            if (best && hit.t >= best.width) continue;
            if (inPlaneCos < cosLimit || opposingCos < cosLimit) {
                sharp++;
                continue;
            }
            best = { width: hit.t, from: origin, to: add(origin, scale(dir, hit.t)), tri: s.tri };
        }
    }
    return { ...(best ?? { width: null }), taper, inconsistent, sharp };
}

export function sectionMeasure(model, axis, position, frame, { maxLoops = 40, circularTolerance = CIRCULAR_TOLERANCE, plane } = {}) {
    const { index } = model;
    const cut = sectionCut(index, axis, position, plane);
    const loops = sectionLoops(cut);
    const described = loops.map((loop, i) => {
        const out = {
            loop: i,
            closed: loop.closed,
            role: !loop.closed ? "open" : loop.area >= 0 ? "outer" : "hole",
            perimeterMm: round(loop.perimeter),
            areaMm2: round(Math.abs(loop.area), 3),
            points: loop.points.length,
        };
        if (loop.closed && loop.points.length >= MIN_CIRCLE_POINTS) {
            const fit = fitCircle(loop.points);
            if (fit.maxDeviation <= circularTolerance * fit.radius) {
                out.circle = { diameterMm: round(fit.radius * 2), centerMm: r3(fit.center), maxDeviationMm: round(fit.maxDeviation) };
            }
        }
        return out;
    });
    const width = sectionMinWidth(index, cut, { taperMaxAngleDeg: 60 });
    const result = {
        layer: model.label,
        segments: cut.segments.length,
        loopCount: loops.length,
        outerLoops: described.filter((l) => l.role === "outer").length,
        holes: described.filter((l) => l.role === "hole").length,
        openChains: described.filter((l) => l.role === "open").length,
        totalPerimeterMm: round(loops.reduce((s, l) => s + l.perimeter, 0)),
        materialAreaMm2: round(loops.reduce((s, l) => s + (l.closed ? l.area : 0), 0), 3),
        loops: described.sort((x, y) => y.areaMm2 - x.areaMm2).slice(0, maxLoops),
        minWallWidth: width.width === null ? null : {
            widthMm: round(width.width),
            fromMm: r3(width.from),
            toMm: r3(width.to),
            midMm: r3(scale(add(width.from, width.to), 0.5)),
            scope: wallScope("section", 30, "Rays cast in this plane from samples along the section outline (up to 4 per mm).", width.sharp),
        },
    };
    if (frame && result.minWallWidth) result.minWallWidth.printHeightMm = round(plane ? position : width.from[2] - frame.minZ);
    const taper = width.taper && (width.width === null || width.taper.width < width.width) ? width.taper : null;
    const sectionTaperScope = taperScope(30, 60, "Rays cast in this plane from samples along the section outline (up to 4 per mm).");
    result.taperScope = sectionTaperScope;
    result.taperWarnings = taper ? [{
        widthMm: round(taper.width),
        fromMm: r3(taper.from),
        toMm: r3(taper.to),
        midMm: r3(scale(add(taper.from, taper.to), 0.5)),
        printHeightMm: frame ? round(plane ? position : taper.from[2] - frame.minZ) : undefined,
        opposingAngleDeg: round(taper.angle, 1),
        scope: sectionTaperScope,
    }] : [];
    if (loops.length > maxLoops) result.loopsTruncated = loops.length - maxLoops;
    if (width.inconsistent) result.inconsistentRays = width.inconsistent;
    result.raw = { loops, width };
    return result;
}

export function circleFromSection(models, spec, frame) {
    const [model] = pickModels(models, spec.layer);
    const axis = spec.axis ?? "z";
    const cut = sectionCut(model.index, axis, spec.position, spec.plane);
    const loops = sectionLoops(cut).filter((l) => l.closed && l.points.length >= 3);
    if (!loops.length) throw new MeasureError("section_empty", `No closed loops at ${axis} = ${spec.position}`);
    let chosen = loops[0];
    if (spec.at) {
        let best = Infinity;
        for (const loop of loops) {
            for (const p of loop.points) {
                const d = dist2(p, spec.at);
                if (d < best) {
                    best = d;
                    chosen = loop;
                }
            }
        }
    } else {
        chosen = loops.reduce((x, y) => (Math.abs(y.area) < Math.abs(x.area) ? y : x));
    }
    const fit = requireRound(fitCircle(chosen.points), chosen.points.length);
    fit.normal = cut.axisVec;
    return circleReport({
        source: `section ${spec.plane ? "bed z" : axis} = ${round(spec.position, 3)}`,
        layer: model.label,
        fit,
        points: chosen.points,
        closed: true,
        type: chosen.area < 0 ? "hole" : "boss",
        frame,
        perimeter: chosen.perimeter,
    });
}

// ---------- Wall thickness ----------

// Walks a ray that starts on the surface heading into material and returns where the material ends,
// using signed crossings over every shell so cavities count as walls and overlapping shells do not.
// `buried` means the origin is not on the outside of the solid (inside another shell, or flipped).
export function wallExit(index, origin, dir, skip, tmin = 1e-5) {
    const hits = index.raycastAll(origin, dir, { tmin, skip });
    let winding = 0;
    for (const h of hits) winding += h.sign;
    if (winding !== 1) return hits.length ? { buried: true } : null;
    for (const h of hits) {
        winding -= h.sign;
        if (winding === 0) return h;
    }
    return null;
}

// Thickness at a surface point: distance along the inward normal to where the ray leaves the material.
export function thicknessAt(model, point, tri) {
    const { index } = model;
    const n = index.normal(tri);
    const dir = scale(n, -1);
    const hit = wallExit(index, point, dir, tri);
    if (!hit) return null;
    if (hit.buried) return { buried: true };
    return { thickness: hit.t, from: point, to: add(point, scale(dir, hit.t)), opposingAngleDeg: angleOf(scale(index.normal(hit.tri), -1), n) };
}

export function thicknessPoint(models, spec, frame) {
    const p = resolvePoint(models, { snap: "face", ...(Array.isArray(spec) ? { at: spec } : spec) });
    const r = thicknessAt(p.model, p.point, p.tri);
    if (!r) throw new MeasureError("no_opposite_wall", "The inward ray did not hit another surface (open mesh?)");
    if (r.buried) throw new MeasureError("not_on_surface", "That point is inside another shell or on a flipped face, so it is not on the outside of the solid");
    return {
        kind: "thickness",
        thicknessMm: round(r.thickness),
        method: "inward ray along the surface normal",
        layer: p.model.label,
        fromMm: r3(r.from),
        toMm: r3(r.to),
        printHeightMm: frame ? round(r.from[2] - frame.minZ) : undefined,
        opposingAngleDeg: round(r.opposingAngleDeg, 2),
        overlay: { points: [r.from, r.to], segments: [[0, 1]], anchor: scale(add(r.from, r.to), 0.5), text: `t ${round(r.thickness, 2)} mm` },
    };
}

// Minimum wall thickness over a mesh by inward ray casting from every triangle (plus sub-samples on
// large triangles). Returns the global minimum and up to `limit` spatially separated low spots.
export function minWallRay(model, frame, { limit = 5, separationMm = 2, minAreaMm2 = 1e-6, maxOpposingAngleDeg = 30, taperMaxAngleDeg = 60, stepMm = 0.2, from, to, maxPlanes = 600 } = {}) {
    const { index } = model;
    checkRange(from, to);
    const inRange = (p) => (from === undefined || p[2] >= from - 1e-9) && (to === undefined || p[2] <= to + 1e-9);
    const samples = [];
    let rays = 0;
    let skipped = 0;
    let sharp = 0;
    for (let t = 0; t < index.triangleCount; t++) {
        if (index.A[t] < minAreaMm2) continue;
        const [a, b, c] = index.triangle(t);
        const centroid = [index.C[t * 3], index.C[t * 3 + 1], index.C[t * 3 + 2]];
        const origins = [centroid];
        if (index.A[t] > 1) for (const v of [a, b, c]) origins.push(scale(add(v, centroid), 0.5));
        for (const o of origins) {
            rays++;
            const r = thicknessAt(model, o, t);
            if (!r || r.buried) {
                skipped++;
                continue;
            }
            if (!inRange(scale(add(r.from, r.to), 0.5))) continue;
            if (r.opposingAngleDeg > maxOpposingAngleDeg) {
                sharp++;
                continue;
            }
            samples.push({ t: r.thickness, from: r.from, to: r.to, tri: t, angle: r.opposingAngleDeg });
        }
    }
    samples.sort((x, y) => x.t - y.t);
    const chosen = [];
    for (const s of samples) {
        if (chosen.length >= limit) break;
        const mid = scale(add(s.from, s.to), 0.5);
        if (chosen.every((c) => Math.sqrt(dist2(c.mid, mid)) > Math.max(separationMm, 2 * c.t))) chosen.push({ ...s, mid });
    }
    const describe = (s) => ({
        thicknessMm: round(s.t),
        midMm: r3(s.mid),
        surfaceMm: r3(s.from),
        oppositeMm: r3(s.to),
        printHeightMm: frame ? round(s.mid[2] - frame.minZ) : undefined,
        opposingAngleDeg: round(s.angle, 2),
    });
    const min = chosen[0];
    const result = {
        kind: "min_wall",
        method: "ray",
        layer: model.label,
        minThicknessMm: min ? round(min.t) : null,
        at: min ? describe(min) : null,
        lowest: chosen.map(describe),
        rays,
        skippedRays: skipped,
        sharpEdgeRays: sharp,
        maxOpposingAngleDeg,
        definition: "Distance from a surface sample, along its inward normal, to where the ray leaves the solid (signed crossings over all shells, so cavities count and overlapping shells do not). Samples whose opposite wall is tilted more than maxOpposingAngleDeg (knife edges, sharp corners) are counted in sharpEdgeRays, not reported as walls.",
        heightRangeMm: from === undefined && to === undefined ? undefined : [from, to].map((v) => (v === undefined || !frame ? v : round(v - frame.minZ))),
        scope: wallScope("ray", maxOpposingAngleDeg, `One inward ray from each triangle centroid, plus edge midpoints on triangles over 1 mm2${from === undefined && to === undefined ? "" : ", keeping walls whose midpoint is in the height range"}.`, sharp),
        overlay: min ? { points: [min.from, min.to], segments: [[0, 1]], anchor: min.mid, text: `sampled min wall ${round(min.t, 2)} mm (≤${fmtDeg(maxOpposingAngleDeg)})` } : null,
    };
    return addTaperWarnings(result, model, frame, { maxOpposingAngleDeg, taperMaxAngleDeg, limit, belowMm: min ? min.t : null, sweep: { stepMm, from, to, maxPlanes, fitToMaxPlanes: true } });
}

function checkRange(from, to) {
    if (from !== undefined && to !== undefined && from > to) throw new MeasureError("range_invalid", `Range start ${round(from)} is above its end ${round(to)}; give [low, high]`);
}

// Section planes along an axis (default: Z planes at layer-height spacing), each with its minimum
// in-plane width and, with taperMaxAngleDeg, its thinnest taper.
// fitToMaxPlanes coarsens the step to stay within maxPlanes instead of refusing.
function sweepSections(model, { axis = "z", stepMm = 0.2, from, to, maxPlanes = 600, maxOpposingAngleDeg = 30, taperMaxAngleDeg = null, fitToMaxPlanes = false } = {}) {
    checkRange(from, to);
    if (!(stepMm > 0)) throw new MeasureError("step_invalid", "stepMm must be above 0");
    const { index } = model;
    const a = AXES[axis];
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = a; i < index.V.length; i += 3) {
        lo = Math.min(lo, index.V[i]);
        hi = Math.max(hi, index.V[i]);
    }
    const start = from ?? lo + stepMm / 2;
    const end = to ?? hi;
    const requestedStepMm = stepMm;
    let count = Math.max(1, Math.floor((end - start) / stepMm) + 1);
    if (count > maxPlanes && fitToMaxPlanes) {
        stepMm = (end - start) / (maxPlanes - 1);
        count = maxPlanes;
    }
    if (count > maxPlanes) throw new MeasureError("too_many_planes", `${count} planes; raise stepMm or narrow from/to (max ${maxPlanes})`);
    const widths = [];
    const tapers = [];
    let excluded = 0;
    for (let i = 0; i < count; i++) {
        const position = start + i * stepMm;
        const cut = sectionCut(index, axis, position);
        const w = sectionMinWidth(index, cut, { samplesPerMm: 2, maxSamples: 3, maxOpposingAngleDeg, taperMaxAngleDeg });
        excluded += w.sharp;
        if (w.width !== null) widths.push({ position, ...w });
        if (w.taper) tapers.push({ position, ...w.taper });
    }
    const coarsened = stepMm !== requestedStepMm;
    const sampling = count === 1 ? `One ${axis} plane at ${round(start)}; rays from samples along its outline (up to 2 per mm).`
        : `${count} ${axis} planes every ${round(stepMm)} mm${coarsened ? ` (coarsened from ${requestedStepMm} mm to stay within ${maxPlanes} planes, so features thinner than a step in ${axis} can be missed)` : ""}; rays from samples along each outline (up to 2 per mm).`;
    return { axis, a, stepMm, requestedStepMm: coarsened ? requestedStepMm : undefined, count, widths, tapers, excluded, sampling };
}

// Lowest values first, keeping only spots well apart from those already kept.
function separatedLowest(items, limit) {
    const chosen = [];
    for (const s of [...items].sort((x, y) => x.width - y.width)) {
        if (chosen.length >= limit) break;
        const mid = scale(add(s.from, s.to), 0.5);
        if (chosen.every((c) => Math.sqrt(dist2(c.mid, mid)) > Math.max(2, 2 * c.width))) chosen.push({ ...s, mid });
    }
    return chosen;
}

function describeWidth(s, sweep, frame) {
    return {
        widthMm: round(s.width),
        [`${NAMES[sweep.a]}Mm`]: round(s.position),
        midMm: r3(s.mid),
        fromMm: r3(s.from),
        toMm: r3(s.to),
        printHeightMm: frame ? round(s.mid[2] - frame.minZ) : undefined,
    };
}

function taperScope(minDeg, maxDeg, sampling) {
    const { excludedSamples, ...scope } = wallScope("sections", maxDeg, sampling, null);
    return {
        ...scope,
        minOpposingAngleDeg: minDeg,
        excludes: `Only walls parallel in the section plane whose faces tilt ${minDeg}-${maxDeg}° out of facing each other; steeper tapers, knife edges and in-plane corners are not measured.`,
    };
}

// Thin tapers the reported minimum excludes: section widths whose walls are parallel in the plane but
// tilt out of it between maxOpposingAngleDeg and taperMaxAngleDeg, thinner than the reported minimum.
function taperReport(sweep, frame, { maxOpposingAngleDeg, taperMaxAngleDeg, belowMm, limit }) {
    const thin = sweep.tapers.filter((t) => belowMm === null || t.width < belowMm);
    const scope = { ...taperScope(maxOpposingAngleDeg, taperMaxAngleDeg, sweep.sampling), planes: sweep.count, stepMm: round(sweep.stepMm), requestedStepMm: sweep.requestedStepMm };
    const chosen = separatedLowest(thin, limit);
    return { warnings: chosen.map((s) => ({ ...describeWidth(s, sweep, frame), opposingAngleDeg: round(s.angle, 1), scope })), chosen, scope };
}

function withTaperOverlay(overlay, chosen) {
    if (!chosen.length) return overlay;
    const base = overlay ?? { points: [], segments: [], anchor: null, text: null };
    const points = [...base.points];
    const segments = [...base.segments];
    for (const t of chosen) {
        segments.push([points.length, points.length + 1]);
        points.push(t.from, t.to);
    }
    return { ...base, points, segments, labels: chosen.map((t) => ({ anchor: t.mid, text: `taper warning ${round(t.width, 2)} mm (${round(t.angle, 0)}°)` })) };
}

function addTaperWarnings(result, model, frame, opts, sweep) {
    const { maxOpposingAngleDeg, taperMaxAngleDeg, limit, belowMm } = opts;
    if (!(taperMaxAngleDeg > maxOpposingAngleDeg)) return result;
    const s = sweep ?? sweepSections(model, { ...opts.sweep, maxOpposingAngleDeg, taperMaxAngleDeg });
    const report = taperReport(s, frame, { maxOpposingAngleDeg, taperMaxAngleDeg, belowMm, limit });
    result.taperWarnings = report.warnings;
    // On the result itself, so a sweep that found nothing still says how coarse it was.
    result.taperScope = report.scope;
    result.taperWarnBelowMm = belowMm === null ? null : round(belowMm);
    result.overlay = withTaperOverlay(result.overlay, report.chosen);
    return result;
}

// Minimum in-plane wall width over a stack of sections (default: Z planes at layer-height spacing).
export function minWallSections(model, frame, { axis = "z", stepMm = 0.2, from, to, limit = 5, maxPlanes = 600, maxOpposingAngleDeg = 30, taperMaxAngleDeg = 60 } = {}) {
    const sweep = sweepSections(model, { axis, stepMm, from, to, maxPlanes, maxOpposingAngleDeg, taperMaxAngleDeg });
    const { count, excluded } = sweep;
    const chosen = separatedLowest(sweep.widths, limit);
    const describe = (s) => describeWidth(s, sweep, frame);
    const min = chosen[0];
    const result = {
        kind: "min_wall",
        method: "sections",
        layer: model.label,
        axis,
        stepMm,
        planes: count,
        minWidthMm: min ? round(min.width) : null,
        at: min ? describe(min) : null,
        lowest: chosen.map(describe),
        definition: "Smallest material width inside each section plane, from in-plane rays cast inward from the section outline to a roughly parallel wall (within maxOpposingAngleDeg).",
        maxOpposingAngleDeg,
        excludedSamples: excluded,
        scope: wallScope("sections", maxOpposingAngleDeg, sweep.sampling, excluded),
        overlay: min ? { points: [min.from, min.to], segments: [[0, 1]], anchor: min.mid, text: `${count === 1 ? "section width" : "sampled min section width"} ${round(min.width, 2)} mm (≤${fmtDeg(maxOpposingAngleDeg)})` } : null,
    };
    return addTaperWarnings(result, model, frame, { maxOpposingAngleDeg, taperMaxAngleDeg, limit, belowMm: min ? min.width : null }, sweep);
}
