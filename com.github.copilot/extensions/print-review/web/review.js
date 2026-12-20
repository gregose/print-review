// SPDX-License-Identifier: MIT
// Shared by the scene and its renderer. Camera directions point from target to eye.
export const PRESETS = {
    iso: [1, -1, 0.85],
    top: [0, -1e-4, 1],
    bottom: [0, -1e-4, -1],
    front: [0, -1, 0],
    back: [0, 1, 0],
    left: [-1, 0, 0],
    right: [1, 0, 0],
};

// The orbit target can be outside the part. In camera space the eye looks down -Z.
export function updateCameraDepth(cam, bounds) {
    if (bounds.isEmpty()) return;
    cam.updateMatrixWorld();
    const { min, max } = bounds.clone().applyMatrix4(cam.matrixWorldInverse);
    // Toolpath bounds follow bead centres. Leave room for their width and for rounding at long distances.
    const margin = Math.max(1, -min.z * 1e-5);
    cam.far = Math.max(margin, -min.z + margin);
    // Inside the box, retain 13 bits of relative precision at the far plane with a 24-bit depth buffer.
    cam.near = Math.max(cam.far / 2048, -max.z - margin);
    cam.updateProjectionMatrix();
}

export const MODEL_COLORS = {
    Teal: "#1FE0B8", Violet: "#AE77FF", Sky: "#4BBEFF", Coral: "#FF7967", Leaf: "#8EDB64",
    Indigo: "#748BFF", Gold: "#F4C452", Rose: "#F671AC", Slate: "#7592A8", Silver: "#B8BFCC",
};

export const rgb = (hex) => hex.slice(1).match(/../g).map((v) => parseInt(v, 16) / 255);
export const SIDE_RGB = { a: rgb(MODEL_COLORS.Teal), b: rgb(MODEL_COLORS.Violet), both: rgb("#C3E2FF"), context: rgb(MODEL_COLORS.Silver) };

export const gramsText = (g) => `${g > 0 && g < 0.01 ? "<0.01" : g.toFixed(2)} g`;
export const filamentText = (mm) => `${mm > 0 && mm < 10 ? "<0.01" : (mm / 1000).toFixed(2)} m`;

// Vertices on the plane count as above. Always interpolate from the lower endpoint
// so the two faces of a shared edge meet exactly, even on a tilted placement.
export function cutSegments(positions, normal, c) {
    const out = [];
    const distance = (i) => positions[i] * normal.x + positions[i + 1] * normal.y + positions[i + 2] * normal.z - c;
    for (let t = 0; t < positions.length; t += 9) {
        const a = distance(t), b = distance(t + 3), d = distance(t + 6);
        const below = (a < 0) + (b < 0) + (d < 0);
        if (below === 0 || below === 3) continue;
        const s = [a, b, d];
        for (let i = 0; i < 3; i++) {
            const j = (i + 1) % 3;
            if ((s[i] < 0) === (s[j] < 0)) continue;
            const lo = s[i] < 0 ? i : j, hi = lo === i ? j : i;
            const f = s[lo] / (s[lo] - s[hi]);
            for (let q = 0; q < 3; q++) {
                const u = positions[t + lo * 3 + q], v = positions[t + hi * 3 + q];
                out.push(s[hi] === 0 ? v : u + (v - u) * f);
            }
        }
    }
    return new Float32Array(out);
}

// Sample real layer midpoints, including the first and last qualifying layers.
// The fixed rings survive scrubbing; only the active cut moves with the rail.
export function maskSections(positions, { layers, up, toBed }, [low, high]) {
    const normal = { x: up[0], y: up[1], z: up[2] };
    const mid = layers.map(([top, height]) => top - height / 2);
    const indices = [];
    for (let i = 0; i < mid.length; i++) if (mid[i] >= low && mid[i] < high) indices.push(i);
    const section = (i) => cutSegments(positions, normal, mid[i] - toBed[11]);
    const count = Math.min(10, indices.length);
    const rings = new Map();
    for (let n = 0; n < count; n++) {
        const index = indices[Math.round(n * (indices.length - 1) / Math.max(1, count - 1))];
        rings.set(index, section(index));
    }
    const cuts = new Map();
    function cut(i) {
        if (mid[i] < low || mid[i] >= high) return null;
        if (rings.has(i)) return rings.get(i);
        if (!cuts.has(i)) {
            if (cuts.size >= 16) cuts.delete(cuts.keys().next().value);
            cuts.set(i, section(i));
        }
        return cuts.get(i);
    }
    return { rings, cut };
}

// A click starts the controls too. Drop the shell only after movement, never
// for a saved camera, and schedule the final full view even on pointer cancel.
export function maskOrbit(controls, requestRender) {
    let active = false, moved = false;
    controls.addEventListener("start", () => { active = true; });
    controls.addEventListener("change", () => {
        moved = active;
        requestRender();
    });
    controls.addEventListener("end", () => {
        active = false;
        if (!moved) return;
        moved = false;
        requestRender();
    });
    // First sampled mesh over 100 ms per glass frame (docs/development.md).
    return (faces) => moved && faces >= 65_536;
}

// A modifier volume's outline, computed once per mask: creases where faces meet at the angle or more, and
// smooth edges that become the silhouette where one of their faces turns towards the eye and the other away.
// Corners are welded by exact coordinates, as the slicers read them.
export function maskEdges(positions, creaseDeg = 15) {
    const n = positions.length / 3, faces = n / 3;
    const bits = new Uint32Array(Float32Array.from(positions).buffer);
    for (let i = 0; i < bits.length; i++) if (bits[i] === 0x80000000) bits[i] = 0;
    let cap = 1;
    while (cap < 2 * n) cap *= 2;
    const table = new Int32Array(cap).fill(-1), id = new Int32Array(n), first = [];
    for (let i = 0; i < n; i++) {
        const a = bits[3 * i], b = bits[3 * i + 1], c = bits[3 * i + 2];
        for (let h = (Math.imul(a, 73856093) ^ Math.imul(b, 19349663) ^ Math.imul(c, 83492791)) & (cap - 1); ; h = (h + 1) & (cap - 1)) {
            const j = table[h];
            if (j < 0) { table[h] = i; id[i] = first.length; first.push(i); break; }
            if (bits[3 * j] === a && bits[3 * j + 1] === b && bits[3 * j + 2] === c) { id[i] = id[j]; break; }
        }
    }
    const normals = new Float32Array(3 * faces);
    for (let f = 0; f < faces; f++) {
        const p = 9 * f, u = [0, 1, 2].map((k) => positions[p + 3 + k] - positions[p + k]), v = [0, 1, 2].map((k) => positions[p + 6 + k] - positions[p + k]);
        const x = u[1] * v[2] - u[2] * v[1], y = u[2] * v[0] - u[0] * v[2], z = u[0] * v[1] - u[1] * v[0], l = Math.hypot(x, y, z) || 1;
        normals.set([x / l, y / l, z / l], 3 * f);
    }
    const limit = Math.cos(creaseDeg * Math.PI / 180), V = first.length;
    const open = new Map(), creases = [], smooth = [], sides = [];
    const corner = (vertex) => { const i = 3 * first[vertex]; return [positions[i], positions[i + 1], positions[i + 2]]; };
    for (let f = 0; f < faces; f++) {
        for (let k = 0; k < 3; k++) {
            const a = id[3 * f + k], b = id[3 * f + (k + 1) % 3], key = Math.min(a, b) * V + Math.max(a, b);
            const g = open.get(key);
            if (g === undefined) { open.set(key, f); continue; }
            open.delete(key);
            const ends = [...corner(a), ...corner(b)];
            const dot = normals[3 * f] * normals[3 * g] + normals[3 * f + 1] * normals[3 * g + 1] + normals[3 * f + 2] * normals[3 * g + 2];
            if (dot <= limit) creases.push(...ends);
            else { smooth.push(...ends); sides.push(...normals.subarray(3 * g, 3 * g + 3), ...normals.subarray(3 * f, 3 * f + 3)); }
        }
    }
    for (const key of open.keys()) creases.push(...corner(Math.floor(key / V)), ...corner(key % V));
    return { creases: new Float32Array(creases), smooth: { points: new Float32Array(smooth), normals: new Float32Array(sides) } };
}

/** Smooth edges on the outline as seen from the eye, in the mask's own frame. */
export function silhouette({ points, normals }, eye) {
    const out = [];
    for (let i = 0; i < points.length; i += 6) {
        const dx = eye[0] - points[i], dy = eye[1] - points[i + 1], dz = eye[2] - points[i + 2];
        const a = normals[i] * dx + normals[i + 1] * dy + normals[i + 2] * dz;
        const b = normals[i + 3] * dx + normals[i + 4] * dy + normals[i + 5] * dz;
        if ((a > 0) !== (b > 0)) for (let k = 0; k < 6; k++) out.push(points[i + k]);
    }
    return new Float32Array(out);
}

/**
 * Dashes [[a], [b]] along chains of segments joined end to end, spaced by arc length, so a smooth outline of
 * thousands of short edges keeps the rhythm of one long edge. A single segment dashes as it always has.
 */
export function dashChains(segments, period = 1.8, fill = 0.64) {
    const count = segments.length / 6, key = (s, e) => `${segments[6 * s + e]},${segments[6 * s + e + 1]},${segments[6 * s + e + 2]}`;
    const point = (s, e) => [segments[6 * s + e], segments[6 * s + e + 1], segments[6 * s + e + 2]];
    const ends = new Map();
    for (let s = 0; s < count; s++) for (const e of [0, 3]) {
        const k = key(s, e);
        if (!ends.has(k)) ends.set(k, []);
        ends.get(k).push(s);
    }
    const used = new Uint8Array(count), dashes = [];
    const walk = (s, k, out) => {
        for (;;) {
            const at = ends.get(k), t = at.length === 2 ? at.find((u) => u !== s) : undefined;
            if (t === undefined || used[t]) return;
            used[t] = 1;
            const far = key(t, 0) === k ? 3 : 0;
            out.push(point(t, far));
            k = key(t, far);
            s = t;
        }
    };
    for (let s = 0; s < count; s++) {
        if (used[s]) continue;
        used[s] = 1;
        const ahead = [point(s, 0), point(s, 3)], behind = [];
        walk(s, key(s, 3), ahead);
        walk(s, key(s, 0), behind);
        const pts = [...behind.reverse(), ...ahead], at = [0];
        for (let i = 1; i < pts.length; i++) at.push(at[i - 1] + Math.hypot(...[0, 1, 2].map((k) => pts[i][k] - pts[i - 1][k])));
        const length = at.at(-1);
        if (!length) continue;
        const n = Math.min(48 * (pts.length - 1), Math.ceil(length / period));
        let i = 1;
        const lerp = (d) => {
            while (i < pts.length - 1 && at[i] < d) i++;
            const f = at[i] > at[i - 1] ? (d - at[i - 1]) / (at[i] - at[i - 1]) : 0;
            return pts[i - 1].map((v, k) => v + (pts[i][k] - v) * f);
        };
        for (let j = 0; j < n; j++) {
            const a = j * length / n, b = (j + fill) * length / n;
            i = Math.max(1, i);
            let from = lerp(a);
            while (i < pts.length - 1 && at[i] < b) {
                dashes.push([from, pts[i]]);
                from = pts[i];
                i++;
            }
            dashes.push([from, lerp(b)]);
        }
    }
    return dashes;
}

/** Uniform cells of a triangle soup for hover hit-tests, about four faces a cell. */
export function triangleGrid(positions) {
    const faces = positions.length / 9, cells = Math.max(1, Math.min(64, Math.round(Math.cbrt(faces / 4))));
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < positions.length; i++) {
        min[i % 3] = Math.min(min[i % 3], positions[i]);
        max[i % 3] = Math.max(max[i % 3], positions[i]);
    }
    const size = min.map((v, k) => Math.max(max[k] - v, 1e-6) / cells);
    const cell = (v, k) => Math.min(cells - 1, Math.max(0, Math.floor((v - min[k]) / size[k])));
    const each = (fn) => {
        for (let f = 0; f < faces; f++) {
            const lo = [0, 1, 2].map((k) => cell(Math.min(positions[9 * f + k], positions[9 * f + 3 + k], positions[9 * f + 6 + k]), k));
            const hi = [0, 1, 2].map((k) => cell(Math.max(positions[9 * f + k], positions[9 * f + 3 + k], positions[9 * f + 6 + k]), k));
            for (let z = lo[2]; z <= hi[2]; z++) for (let y = lo[1]; y <= hi[1]; y++) for (let x = lo[0]; x <= hi[0]; x++) fn((z * cells + y) * cells + x, f);
        }
    };
    const offsets = new Int32Array(cells ** 3 + 1);
    each((c) => offsets[c + 1]++);
    for (let c = 0; c < cells ** 3; c++) offsets[c + 1] += offsets[c];
    const items = new Int32Array(offsets.at(-1)), fill = offsets.slice(0, -1);
    each((c, f) => { items[fill[c]++] = f; });
    return { min, max, size, cells, offsets, items, positions };
}

// Whether a ray from outside meets a front face (three.js FrontSide), walking only the cells it crosses.
export function rayHits(grid, origin, direction) {
    const { min, max, size, cells, offsets, items, positions: p } = grid;
    let t0 = 0, t1 = Infinity;
    for (let k = 0; k < 3; k++) {
        if (!direction[k]) {
            if (origin[k] < min[k] || origin[k] > max[k]) return false;
            continue;
        }
        const a = (min[k] - origin[k]) / direction[k], b = (max[k] - origin[k]) / direction[k];
        t0 = Math.max(t0, Math.min(a, b));
        t1 = Math.min(t1, Math.max(a, b));
    }
    if (t0 > t1) return false;
    const at = [0, 1, 2].map((k) => Math.min(cells - 1, Math.max(0, Math.floor((origin[k] + t0 * direction[k] - min[k]) / size[k]))));
    const step = direction.map(Math.sign);
    const delta = direction.map((d, k) => (d ? Math.abs(size[k] / d) : Infinity));
    const next = direction.map((d, k) => (d > 0 ? (min[k] + (at[k] + 1) * size[k] - origin[k]) / d : d < 0 ? (min[k] + at[k] * size[k] - origin[k]) / d : Infinity));
    const hit = (f) => {
        const i = 9 * f, e1 = [0, 1, 2].map((k) => p[i + 3 + k] - p[i + k]), e2 = [0, 1, 2].map((k) => p[i + 6 + k] - p[i + k]);
        const normal = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
        const facing = -(direction[0] * normal[0] + direction[1] * normal[1] + direction[2] * normal[2]);
        if (facing <= 0) return false;
        const s = [0, 1, 2].map((k) => origin[k] - p[i + k]);
        const q = [s[1] * e2[2] - s[2] * e2[1], s[2] * e2[0] - s[0] * e2[2], s[0] * e2[1] - s[1] * e2[0]];
        const r = [e1[1] * s[2] - e1[2] * s[1], e1[2] * s[0] - e1[0] * s[2], e1[0] * s[1] - e1[1] * s[0]];
        const u = -(direction[0] * q[0] + direction[1] * q[1] + direction[2] * q[2]) / facing;
        const v = -(direction[0] * r[0] + direction[1] * r[1] + direction[2] * r[2]) / facing;
        const t = (s[0] * normal[0] + s[1] * normal[1] + s[2] * normal[2]) / facing;
        return u >= 0 && v >= 0 && u + v <= 1 && t >= 0;
    };
    for (let guard = 3 * cells + 3; guard > 0; guard--) {
        const c = (at[2] * cells + at[1]) * cells + at[0];
        for (let j = offsets[c]; j < offsets[c + 1]; j++) if (hit(items[j])) return true;
        const k = next[0] < next[1] ? (next[0] < next[2] ? 0 : 2) : next[1] < next[2] ? 1 : 2;
        if (next[k] > t1) return false;
        at[k] += step[k];
        if (at[k] < 0 || at[k] >= cells) return false;
        next[k] += delta[k];
    }
    return false;
}

export const SEVERITIES = ["info", "low", "medium", "high"];
export const STATUSES = ["open", "resolved", "wontfix"];

// What a person adds in the panel is by "user"; earlier reviews said "maintainer" or "you".
export const attribution = (by) => (by === "maintainer" || by === "you" ? "user" : by);

export const UNSUPPORTED_KEYS = ["unsupportedSpan", "unanchored"];
export const INTERFACE_KEYS = ["interfaceMaterial", "interfaceLayers", "interfaceContact"];

// A Region reads as its shape and size, after any name: "Lid · Box 20 × 20 × 5 mm". A name never replaces the label.
export const regionCaption = (r) => (r.name ? `${r.name} · ${r.label}` : r.label);

const andList = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

// A Regions row: the caption over the versions whose toolpaths use it, or why it can't be used.
export function regionRow(r, versionNames) {
    const name = regionCaption(r);
    const meta = !r.available ? r.reason : versionNames.length ? `Used on ${andList(versionNames)}` : "No toolpaths";
    return { name, meta, title: [name, r.frame === "print" ? "Print Z, above the bed" : "Model coordinates", meta].join("\n") };
}

// Automated check families by rule, in the order Review lists them.
export const CHECK_FAMILIES = {
    mesh_integrity: "Mesh integrity", feature_survival: "Feature survival", unsupported_extrusion: "Unsupported extrusion",
    support_interface: "Support interface", modifiers: "Modifiers", reslice: "Re-slice",
};
export function checkFamily(rule) {
    if (typeof rule !== "string") return null;
    if (rule.startsWith("mesh.")) return "mesh_integrity";
    if (rule === "export.extrusion") return "reslice";
    if (rule === "slice.modifier") return "modifiers";
    if (INTERFACE_KEYS.some((key) => rule === `slice.${key}`)) return "support_interface";
    if (UNSUPPORTED_KEYS.some((key) => rule === `slice.${key}`)) return "unsupported_extrusion";
    return rule.startsWith("slice.") ? "feature_survival" : null;
}

// Source is who created an item, not who last edited it: user, agent or an automated check ("analysis").
export const SOURCES = { user_or_agent: "User or agent", user: "User", agent: "Agent", analysis: "Automated", ...CHECK_FAMILIES };
export function matchesSource(a, source) {
    const by = attribution(a.createdBy);
    if (source === "user_or_agent") return by === "user" || by === "agent";
    if (source === "user" || source === "agent" || source === "analysis") return by === source;
    return by === "analysis" && checkFamily(a.analysis?.rule) === source;
}
// The fixed sources, then the check families present in these items.
export function sourceChoices(items, selected) {
    const present = new Set(items.filter((a) => attribution(a.createdBy) === "analysis").map((a) => checkFamily(a.analysis?.rule)));
    return Object.entries(SOURCES).filter(([key]) => !(key in CHECK_FAMILIES) || present.has(key) || key === selected);
}

// What an item reviewed: one result or ordered pair, referenced by content hashes and catalogue keys.
// Every item stays in the one numbered Review; Model set only holds items with no single subject.
export const SUBJECT_TYPES = {
    version: "Version", toolpath: "Toolpath", geometryComparison: "Geometry comparison",
    toolpathComparison: "Toolpath comparison", modelSet: "Model set",
};
export const SUBJECT_REFS = { version: ["sha256"], toolpath: ["key"], geometryComparison: ["a", "b"], toolpathComparison: ["a", "b"], modelSet: ["reviewKey"] };

const ref = (v) => typeof v === "string" && v ? v : null;
const versionSubject = (sha256, source) => ({ type: "version", sha256, ...(ref(source) && { source }) });
export const toolpathSubject = (key, gcode) => ({ type: "toolpath", key, ...(ref(gcode) && { gcode }) });

// A comparison's ordered sides. A saved view adds the G-code each side showed.
export function comparisonSubject(c, view) {
    if (c.kind === "geometry") return { type: "geometryComparison", a: c.a, b: c.b ?? null };
    const gcode = {};
    for (const p of [view?.toolpath, view?.partner]) {
        if (!ref(p?.sha256)) continue;
        if (p.key === c.a) gcode.a = p.sha256;
        else if (p.key === c.b) gcode.b = p.sha256;
    }
    return { type: "toolpathComparison", a: c.a, b: c.b, ...(Object.keys(gcode).length && { gcode }) };
}

const visibleSource = (view, sha256) => [view?.placement, ...(view?.models ?? [])].find((m) => m?.sha256 === sha256 && ref(m.source))?.source;

// An item's subject: the stored one, else derived from what was saved with it. Automated items belong to
// the result their check analysed, even when found in a comparison. Others take the saved comparison (its
// full kind and sides, not the panel-local id), then a lone comparison id only through `comparison`, the
// linked measurement, the visible toolpath, then the measured or shown version. A hidden toolpath never
// assigns one.
export function subjectOf(entry, context = {}) {
    if (entry?.subject) return entry.subject;
    const { reviewKey = null, comparison, measurement } = context;
    const fallback = { type: "modelSet", reviewKey };
    const view = entry?.view, a = entry?.analysis;
    const owner = () => {
        const c = ref(entry.comparisonId) && comparison?.(entry.comparisonId);
        return c ? comparisonSubject(c) : fallback;
    };
    if (attribution(entry?.createdBy) === "analysis" && a) {
        const family = checkFamily(a.rule);
        if (family === "mesh_integrity") return ref(a.inputHash) ? versionSubject(a.inputHash, visibleSource(view, a.inputHash)) : fallback;
        if (family === "reslice") return view?.compare ? comparisonSubject(view.compare, view) : owner();
        if (family && ref(a.sliceKey)) return toolpathSubject(a.sliceKey, view?.toolpath?.key === a.sliceKey ? view.toolpath.sha256 : null);
        return fallback;
    }
    if (view?.compare) return comparisonSubject(view.compare, view);
    if (entry?.comparisonId) return owner();
    const linked = ref(entry?.measurementId) && measurement?.(entry.measurementId);
    if (linked) return subjectOf(linked, context);
    if (view?.toolpath?.visible && ref(view.toolpath.key)) return toolpathSubject(view.toolpath.key, view.toolpath.sha256);
    if (ref(entry?.modelHash)) return versionSubject(entry.modelHash, visibleSource(view, entry.modelHash));
    const shown = (view?.models ?? []).filter((m) => m.visible && ref(m.sha256));
    if (new Set(shown.map((m) => m.sha256)).size === 1) return versionSubject(shown[0].sha256, shown.length === 1 ? shown[0].source : null);
    if (!shown.length && ref(view?.placement?.sha256)) return versionSubject(view.placement.sha256, view.placement.source);
    return fallback;
}

const agree = (x, y) => !x || !y || x === y;
// Same result or pair. G-code bindings known on both sides must agree, so an item never moves to a replacement file.
export function sameSubject(have, want) {
    if (!have || !want || have.type !== want.type || !SUBJECT_REFS[have.type]?.every((k) => (have[k] ?? null) === (want[k] ?? null))) return false;
    if (have.type === "toolpath") return agree(have.gcode, want.gcode);
    if (have.type === "toolpathComparison") return agree(have.gcode?.a, want.gcode?.a) && agree(have.gcode?.b, want.gcode?.b);
    return true;
}

const bindings = (s) => s.type === "toolpath" ? [s.gcode ?? null] : s.type === "toolpathComparison" ? [s.gcode?.a ?? null, s.gcode?.b ?? null] : [];
export const subjectKey = (s) => JSON.stringify([s.type, ...SUBJECT_REFS[s.type].map((k) => s[k] ?? null), ...bindings(s)]);

// Panel choices by type, only types with items. An item without a recorded binding joins the bound choice
// for the same result. A selected subject stays listed with no matches.
export function subjectChoices(items, selected) {
    const choices = new Map();
    for (const s of [...items.map((item) => item.subject), selected]) {
        if (s && SUBJECT_REFS[s.type] && !choices.has(subjectKey(s))) choices.set(subjectKey(s), s);
    }
    const bound = (s) => bindings(s).every(Boolean);
    for (const [key, s] of choices) {
        if (bound(s) || (selected && key === subjectKey(selected))) continue;
        if ([...choices.values()].some((other) => other !== s && bound(other) && sameSubject(other, s))) choices.delete(key);
    }
    return Object.keys(SUBJECT_TYPES).map((type) => [type, [...choices.values()].filter((s) => s.type === type)]).filter(([, list]) => list.length);
}

// One name per Subject. `name(s)` gives { label, detail, ref }: names that collide within a type take their
// detail (a comparison's change line), then their short reference, so no two choices read the same.
export function subjectLabels(subjects, name) {
    const entries = subjects.map((s) => ({ key: subjectKey(s), type: s.type, ...name(s) }));
    const clashes = (text) => {
        const counts = new Map();
        for (const e of entries) counts.set(`${e.type}\n${text(e)}`, (counts.get(`${e.type}\n${text(e)}`) ?? 0) + 1);
        return (e) => counts.get(`${e.type}\n${text(e)}`) > 1;
    };
    const shared = clashes((e) => e.label);
    const fuller = (e) => (shared(e) && e.detail ? e.detail : e.label);
    const still = clashes(fuller);
    return new Map(entries.map((e) => [e.key, still(e) && e.ref ? `${fuller(e)} · ${e.ref}` : fuller(e)]));
}

// Earlier questions allowed several roles for the same Version or name.
export function hasAlternatives(decision) {
    const options = decision?.options ?? [];
    return options.length > 1 && new Set(options.map((o) => o.optionId)).size === options.length
        && new Set(options.map((o) => o.name.toLowerCase())).size === options.length;
}

export function discussions(annotations) {
    return annotations.filter((a) => a.status === "open" && (a.decision || !a.analysis || a.replies?.length))
        .sort((a, b) => Number(!!b.decision && !b.decision.answer) - Number(!!a.decision && !a.decision.answer) || b.no - a.no);
}

export function matchesLookup(item, query) {
    const term = query.trim().toLowerCase();
    if (!term) return true;
    if (/^#?\d+$/.test(term)) return item.no === Number(term.replace(/^#/, ""));
    const options = item.decision?.options ?? [];
    const replies = item.replies ?? [];
    return [item.text, item.label, item.summary, item.headline, item.analysis?.label, item.analysis?.rule,
        CHECK_FAMILIES[checkFamily(item.analysis?.rule)], ...options.map((o) => o.name),
        ...replies.flatMap((r) => [r.text, r.choice?.option?.name, ...(r.links ?? []).map((l) => l.label)])]
        .some((value) => typeof value === "string" && value.toLowerCase().includes(term));
}

// A saved finding identifies a witness, not a complete check. Only a live run
// can tell us that a family finished without other findings.
export function reviewChecks(runs, annotations) {
    const checks = new Map();
    function get(input, rule, subject) {
        const family = checkFamily(rule.rule);
        const region = rule.coverage?.region?.target ?? rule.coverage?.region;
        const key = JSON.stringify([input.inputHash, input.sliceKey, family, subjectKey(subject), region]);
        if (!checks.has(key)) checks.set(key, { key, family, subject, inputHash: input.inputHash, region,
            rules: new Map(), items: [], live: false });
        return checks.get(key);
    }
    for (const run of runs) {
        for (const rule of run.rules) {
            const check = get(run, rule, run.subject);
            check.live = true;
            if (!check.region) check.retry = run.retry;
            const previous = check.rules.get(rule.rule);
            if (!previous || previous.status === "completed" || rule.status === "interrupted") check.rules.set(rule.rule, rule);
        }
    }
    for (const item of annotations) {
        const a = item.analysis;
        if (!a) continue;
        const check = get(a, a, item.subject);
        if (!check.rules.has(a.rule)) check.rules.set(a.rule, { ...a, status: a.status ?? "unknown" });
        check.items.push(item);
    }
    for (const check of checks.values()) {
        check.rules = [...check.rules.values()];
        const failed = (status) => check.rules.find((r) => r.status === status);
        check.incomplete = failed("interrupted") ?? failed("pending") ?? check.rules.find((r) => r.status !== "completed");
        if (["Toolpath memory limit reached", "Mesh face limit reached"].includes(check.incomplete?.reason)) delete check.retry;
        check.open = check.items.filter((a) => a.status === "open" && !a.replies?.length && !a.decision);
        check.priority = check.incomplete?.status === "interrupted" || check.open.some((a) => a.severity === "high") ? 0
            : check.open.length ? 1 : check.incomplete ? 2 : 3;
    }
    return [...checks.values()].sort((a, b) => a.priority - b.priority);
}

// A series describes repeated measurements, not a claim about connected solids.
// Match the actual transect and all intervening planes, never neighboring bounds.
export function wallSeries(items) {
    const traces = new Map();
    for (const item of items) {
        const { rule, inputHash, sliceKey, modelHash, status, coverage, observed: o, location } = item.analysis ?? {};
        const [lo, hi] = location?.layerRange ?? [];
        const end = location?.heightRangeMm?.[1];
        if (rule !== "slice.wallWidened" || status !== "completed" || !o?.transect || !inputHash || !sliceKey || !modelHash
            || !Number.isInteger(coverage?.checked) || !Number.isInteger(coverage.excluded) || coverage.region
            || coverage.checked + coverage.excluded !== coverage.total || o.checkedLayers !== o.totalLayers
            || !Number.isInteger(lo) || !Number.isInteger(hi) || lo < 0 || hi < lo || hi >= coverage.total
            || o.totalLayers !== hi - lo + 1 || !Number.isInteger(o.supportOnlyBefore) || o.supportOnlyBefore < 0
            || !Number.isFinite(o.firstPrintZMm) || !Number.isFinite(end) || end < o.firstPrintZMm
            || !Number.isFinite(o.modelWidthMm) || !Number.isFinite(o.plannedWidthMm) || !o.roles?.length) continue;
        const key = JSON.stringify([inputHash, sliceKey, modelHash, o.transect, o.modelWidthMm, o.plannedWidthMm, o.roles,
            coverage.checked, coverage.excluded]);
        if (!traces.has(key)) traces.set(key, []);
        traces.get(key).push(item);
    }
    const series = [];
    for (const trace of traces.values()) {
        const first = (a) => a.analysis.location.layerRange[0];
        const last = (a) => a.analysis.location.layerRange[1];
        trace.sort((a, b) => first(a) - first(b));
        if (trace.some((a, i) => i && first(a) <= last(trace[i - 1]))) continue;
        let run;
        for (const a of trace) {
            const { supportOnlyBefore, firstPrintZMm, totalLayers } = a.analysis.observed;
            const end = a.analysis.location.heightRangeMm[1];
            if (!run || !supportOnlyBefore || last(run.items.at(-1)) + supportOnlyBefore + 1 !== first(a)
                || !(firstPrintZMm > run.end)) {
                run = { items: [], start: firstPrintZMm, layers: 0, support: 0 };
            } else run.support += supportOnlyBefore;
            run.items.push(a);
            run.layers += totalLayers;
            run.end = end;
            if (run.items.length === 2) series.push(run);
        }
    }
    return series.filter((s) => s.support <= s.items[0].analysis.coverage.excluded && s.layers <= s.items[0].analysis.coverage.checked);
}

// One predicate for the panel and list_findings. Measurements match directly only on Subject, Source and
// Kind: they have no status, severity, rule, category or decision.
export function matchesFinding(a, { itemId, status, severity, kind, inputHash, rule, category, source, needsDecision, subject }, measurement = false) {
    if (itemId !== undefined && a.itemId !== itemId) return false;
    if (measurement) {
        return !needsDecision && !status && !severity && !rule && !inputHash && !category && (!kind || kind === "measurement")
            && (!source || matchesSource(a, source)) && (!subject || sameSubject(a.subject, subject));
    }
    return (!needsDecision || (a.decision && !a.decision.answer && a.status === "open"))
        && (!status || a.status === status) && (!kind || a.kind === kind)
        && (!severity || SEVERITIES.indexOf(a.severity) >= SEVERITIES.indexOf(severity))
        && (!rule || a.analysis?.rule === rule) && (!inputHash || a.analysis?.inputHash === inputHash)
        && (!category || a.analysis?.category === category) && (!source || matchesSource(a, source))
        && (!subject || sameSubject(a.subject, subject));
}
