// SPDX-License-Identifier: MIT
// Single-slice evidence, not an attribution of changes to a setting.
import { EXTRUDE, ROLES } from "./gcode.mjs";
import { gcodeBedOffset, parseExtruderOffsets, translationXY } from "./extruder-offset.mjs";
import { apply, invertRigid, multiply, placementRotation } from "./orca/project.mjs";

const mm = (x) => 0 + Math.round(x * 1e5) / 1e5;
const Z_TOL = 0.001;
const roles = {
    outer_wall: "wallMm", inner_wall: "wallMm", overhang_wall: "wallMm",
    sparse_infill: "sparseMm", gap_fill: "gapFillMm", bridge: "bridgeMm",
    solid_infill: "solidMm", top_surface: "solidMm", bottom_surface: "solidMm",
    support: "supportMm", support_interface: "interfaceMm", support_transition: "transitionMm",
};
const support = new Set(["supportMm", "interfaceMm", "transitionMm"]);
const totals = (value) => Object.fromEntries([...Object.values(roles), "sparseVolumeMm3"].map((k) => [k, value]));
const inBand = (target, z) => z >= target.fromMm && z < target.toMm;
const identity = translationXY([0, 0]);

// Opposing faces in pairs. Use the actual inscribed 64-gon, including its
// angular phase, rather than testing against a larger analytic cylinder.
function volume(target, toModel) {
    const box = target.shape === "box";
    const centered = toModel.slice();
    target.centerMm.forEach((v, i) => { centered[4 * i + 3] -= v; });
    const m = box ? centered : multiply(placementRotation({ faceNormal: target.axis.map((v) => -v) }), centered);
    const planes = [];
    const pair = (row, half) => {
        const [x, y, z, d] = row;
        planes.push({ x, y, z, d, half, xy: Math.hypot(x, y) });
    };
    let extent = 0;
    if (box) {
        target.sizeMm.forEach((v, i) => {
            pair(m.slice(i * 4, i * 4 + 4), v / 2);
            extent += Math.abs(m[i * 4 + 2]) * v / 2;
        });
    } else {
        pair(m.slice(8, 12), target.lengthMm / 2);
        const step = Math.PI / 32;
        for (let i = 0; i < 32; i++) {
            const a = i * step, c = Math.cos(a + step / 2), s = Math.sin(a + step / 2);
            pair([0, 1, 2, 3].map((j) => c * m[j] + s * m[j + 4]), target.radiusMm * Math.cos(step / 2));
            extent = Math.max(extent, Math.abs(m[2] * Math.cos(a) + m[6] * Math.sin(a)) * target.radiusMm);
        }
        extent += Math.abs(m[10]) * target.lengthMm / 2;
    }
    const center = apply(invertRigid(m), [0, 0, 0]);
    return { planes, center, range: [center[2] - extent, center[2] + extent] };
}

// XY centreline interval at slab mid-height. Offsetting the planes in the
// section also gives a conservative boundary strip for finite-width beads.
function clip(planes, x, y, z, dx, dy, pad = 0) {
    let lo = 0, hi = 1;
    for (const p of planes) {
        const start = p.x * x + p.y * y + p.z * z + p.d;
        const delta = p.x * dx + p.y * dy;
        const limit = p.half + pad * p.xy;
        if (limit < 0) return null;
        if (Math.abs(delta) < 1e-12) {
            if (Math.abs(start) > limit + 1e-8) return null;
        } else {
            const mid = -start / delta, half = limit / Math.abs(delta);
            lo = Math.max(lo, mid - half);
            hi = Math.min(hi, mid + half);
            if (lo >= hi) return null;
        }
    }
    return [lo, hi];
}

const regions = new WeakMap();
export function containsPoint(target, modelPoint, bedMidZ) {
    if (target.shape === "height") return inBand(target, bedMidZ);
    if (!regions.has(target)) regions.set(target, volume(target, identity));
    return !!clip(regions.get(target).planes, ...modelPoint, 0, 0);
}

function unavailable(tp, placement, differs) {
    const m = placement?.bedToModel;
    if (m?.length !== 16 || !m.every(Number.isFinite) ||
        multiply(m, invertRigid(m)).some((v, i) => Math.abs(v - identity[i]) > 1e-5)) return "Rigid placement unavailable";
    if (differs) return "Extruder offsets differ";
    if (tp.config.extruder_offset && !parseExtruderOffsets(tp.config.extruder_offset)) return "Extruder offset unavailable";
    if (!tp.markers.layerMarkers || !tp.layers.length) return "Layer schedule unavailable";
    if (!tp.markers.featureMarkers) return "Line types unavailable";
    if (tp.config.spiral_mode === "1" || tp.config.spiral_vase === "1") return "Continuous Z extrusion";
    if (Number(tp.config.raft_layers) > 0) return "Object bottom above raft unverified";
    const { layers, maxZ, filamentMm } = tp.header;
    if ((layers != null && tp.layers.length !== layers) || (maxZ != null && Math.abs(tp.layers.at(-1).z - maxZ) > Z_TOL) ||
        (filamentMm != null && Math.abs(tp.totals.filamentMm - filamentMm) > Math.max(0.01, filamentMm * 0.001))) {
        return "Incomplete G-code or header mismatch";
    }
}

// Object slabs are not the marker-to-marker distances: a support-only
// layer can intervene. Prefer a perimeter's reported height to thick bridges.
function slab(tp, layer, previousZ) {
    let model, wall, auxiliary = false;
    const { pts, kind, widths, heights } = tp;
    if (!Number.isFinite(layer.z) || layer.z <= 0) return { reason: "Print Z unavailable" };
    for (let i = layer.firstMove; i < layer.endMove; i++) {
        if (kind[i] !== EXTRUDE) continue;
        const role = ROLES[tp.roles[i]];
        if (role === "other") return { reason: "Line type unavailable" };
        const key = roles[role];
        if (!key) continue;
        if (!(widths[i] > 0 && Number.isFinite(widths[i]))) return { reason: "Line width unavailable" };
        if (!(heights[i] > 0 && Number.isFinite(heights[i]))) return { reason: "Layer height unavailable" };
        if (Math.abs(pts[3 * i + 2] - layer.z) > Z_TOL || Math.abs(pts[3 * i + 5] - layer.z) > Z_TOL) {
            return { reason: "Continuous Z extrusion or inconsistent print Z" };
        }
        if (support.has(key)) auxiliary = true;
        else {
            model ??= i;
            if (role === "outer_wall" || role === "inner_wall") wall ??= i;
        }
    }
    if (model === undefined) return auxiliary ? {} : { reason: "No classified extrusion on layer" };
    const move = wall ?? model, reported = tp.heights[move], height = layer.z - previousZ;
    if (height <= 0 || Math.abs(height - reported) > Z_TOL) {
        return { reason: "Object Z spacing and reported layer height disagree" };
    }
    return { object: { layer: layer.index, zMm: mm(layer.z), heightMm: mm(height), reportedMm: mm(reported),
        move, line: tp.lines[move] }, mid: mm(layer.z - height / 2) };
}

function witness(tp, transform, layer, i, x, y, z) {
    return { layer: layer.index, zMm: mm(layer.z), move: i, line: tp.lines[i], role: ROLES[tp.roles[i]],
        at: apply(transform, [x, y, z]).map(mm) };
}

// Only count crossings normal to straight runs, clear of seams and turns.
// A touching pair of outer walls on opposite sides is a boundary sample,
// not a single deep perimeter stack.
function wallSamples(rows, tolerance, record) {
    for (const row of rows) {
        row.sort((a, b) => a.pos - b.pos);
        let start = 0;
        for (let i = 1; i <= row.length; i++) {
            const prev = row[i - 1], next = row[i];
            if (next && next.pos - prev.pos <= (prev.width + next.width) / 2 + tolerance) continue;
            const group = row.slice(start, i);
            start = i;
            if (group.some((p, j) => !p.clear || (j && p.pos - group[j - 1].pos < (p.width + group[j - 1].width) / 4))) continue;
            const outer = group.filter((p) => p.role === "outer_wall");
            const edge = outer.length === 2 && outer[0].inside !== outer[1].inside &&
                group.indexOf(outer[1]) === group.indexOf(outer[0]) + 1;
            if (!edge && (outer.length !== 1 || (group[0] !== outer[0] && prev !== outer[0]) ||
                group.some((p) => p.inside !== prev.inside))) continue;
            const inside = group.filter((p) => p.inside).length;
            const { layer, zMm, at } = outer.find((p) => p.inside) ?? outer[0];
            record(edge ? "boundary" : inside ? "inside" : "outside", {
                layer, zMm, at, passes: group.length,
                unionWidthMm: union(group.map(({ pos, width }) => [pos - width / 2, pos + width / 2])),
                ...(edge && { insidePasses: inside, outsidePasses: group.length - inside }),
                moves: group.slice(0, 32).map(({ move, line }) => ({ move, line })),
            });
        }
    }
}

function union(spans) {
    let length = 0, end = -Infinity;
    for (const [lo, hi] of spans.sort((a, b) => a[0] - b[0])) {
        length += Math.max(0, hi - Math.max(end, lo));
        end = Math.max(end, hi);
    }
    return mm(length);
}

// A fixed window makes the denominator reproducible without pretending the
// toolpath supplies a full STL section. Discard mixed skin/core windows.
function sparseWindow(tp, transform, region, [cx, cy], sample, tolerance) {
    const layer = tp.layers[sample.layer], z = sample.midMm;
    const half = 3;
    for (const x of [cx - half, cx + half]) for (const y of [cy - half, cy + half]) {
        if (region && !clip(region.planes, x, y, z, 0, 0)) return null;
    }
    const planes = [
        { x: 1, y: 0, z: 0, d: -cx, half, xy: 1 },
        { x: 0, y: 1, z: 0, d: -cy, half, xy: 1 },
    ];
    let length = 0, normal;
    const crossings = [];
    for (let i = layer.firstMove; i < layer.endMove; i++) {
        if (tp.kind[i] !== EXTRUDE) continue;
        const k = 3 * i, x = tp.pts[k], y = tp.pts[k + 1], dx = tp.pts[k + 3] - x, dy = tp.pts[k + 4] - y;
        if (ROLES[tp.roles[i]] !== "sparse_infill") {
            if (clip(planes, x, y, z, dx, dy, tp.widths[i] / 2)) return null;
            continue;
        }
        const cut = clip(planes, x, y, z, dx, dy);
        if (!cut) continue;
        const len = Math.hypot(dx, dy);
        length += len * (cut[1] - cut[0]);
        normal ??= [-dy / len, dx / len];
        const [nx, ny] = normal, det = dx * ny - dy * nx;
        if (Math.abs(det) < 0.995 * len) continue;
        const t = ((cx - x) * ny - (cy - y) * nx) / det;
        if (t >= cut[0] && t < cut[1]) crossings.push((x + t * dx - cx) * nx + (y + t * dy - cy) * ny);
    }
    if (!length) return null;
    crossings.sort((a, b) => a - b);
    const pitch = (crossings.at(-1) - crossings[0]) / (crossings.length - 1);
    const regular = crossings.length >= 3 && pitch > tolerance &&
        crossings.every((v, i) => !i || Math.abs(v - crossings[i - 1] - pitch) <= tolerance);
    return { layer: layer.index, zMm: mm(layer.z), at: apply(transform, [cx, cy, z]).map(mm),
        areaMm2: 4 * half ** 2, pathMm: mm(length), pathPerMm2: mm(length / (4 * half ** 2)), spacingMm: regular ? mm(pitch) : null };
}

// Pick a clipped roof transect at its underside, then inspect the projected
// column down to the plate, including support *below* a shallow mask.
function roofSample(tp, region, transform) {
    let roof;
    for (const layer of tp.layers) {
        if (layer.z < region.range[0]) continue;
        for (let i = layer.firstMove; i < layer.endMove; i++) {
            if (tp.kind[i] !== EXTRUDE || ROLES[tp.roles[i]] !== "bridge") continue;
            const z = mm(layer.z - tp.heights[i]);
            if (z <= 0 || z < region.range[0] || z > region.range[1]) continue;
            const k = 3 * i, x = tp.pts[k], y = tp.pts[k + 1], dx = tp.pts[k + 3] - x, dy = tp.pts[k + 4] - y;
            const cut = clip(region.planes, x, y, z, dx, dy);
            if (!cut) continue;
            const [lo, hi] = cut, span = Math.hypot(dx, dy) * (hi - lo);
            if (roof && span <= roof.span) continue;
            const t = (lo + hi) / 2;
            roof = { x: x + dx * lo, y: y + dy * lo, dx: dx * (hi - lo), dy: dy * (hi - lo), span, z, width: tp.widths[i],
                sample: witness(tp, transform, layer, i, x + dx * t, y + dy * t, z) };
        }
    }
    return roof;
}

function roofCrossing(roof, x, y, dx, dy, width, lo, hi) {
    const det = roof.dx * dy - roof.dy * dx;
    if (!det) return null;
    const rx = x - roof.x, ry = y - roof.y;
    const t = (rx * dy - ry * dx) / det, u = (rx * roof.dy - ry * roof.dx) / det;
    if (t < 0 || t > 1 || u < lo || u > hi) return null;
    const half = width * Math.hypot(dx, dy) / (2 * Math.abs(det));
    return { x: x + u * dx, y: y + u * dy,
        span: [Math.max(0, t - half) * roof.span, Math.min(1, t + half) * roof.span] };
}

export function observeModifier(tp, placement, modifier) {
    const { offset, differs } = gcodeBedOffset(tp);
    const { target, requested = {}, overrides = {} } = modifier;
    const band = target.shape === "height", mask = modifier.kind !== "settings";
    const coverage = { checked: 0, total: tp.layers.length, excluded: 0, boundaryMoves: 0 };
    const result = { status: "unavailable", coverage, layers: null, at: null,
        heightRangeMm: modifier.heightRangeMm ?? (band ? [target.fromMm, target.toMm] : null),
        inside: totals(null), outside: totals(null), wallPasses: null, outsideWallPasses: null };
    const reason = unavailable(tp, placement, differs);
    if (reason) return { ...result, reason };
    const transform = multiply(placement.bedToModel, translationXY(offset));
    const region = !band && volume(target, transform);
    if (region) result.heightRangeMm ??= region.range.map(mm);
    const [low, high] = result.heightRangeMm, middle = (low + high) / 2;
    const center = region ? region.center : (placement.center ?? [0, 0]).map((v, i) => v - offset[i]);
    const roof = mask && roofSample(tp, region, transform);
    const contact = mask && { roof: roof?.sample ?? null, undersideMm: roof?.z ?? null, bridgeSpanMm: roof ? mm(roof.span) : null,
        interfaceZMm: [], gapMm: null, crossing: null, sampledAreaMm2: null,
        method: "Nearest projected support crossings on one clipped bridge; union of crossing strips × bridge width" };
    const tolerance = Math.max(0.001, Number(tp.config.resolution) || 0);
    const schedule = { objectLayers: 0, printZMm: null, slabRangeMm: null, before: null, after: null,
        expectedMm: overrides.layer_height ? Number(overrides.layer_height) : null, mismatches: 0 };
    const samples = {}, inside = totals(0), outside = totals(0), witnesses = {};
    let previousZ = 0, gap;
    const nearer = (p, z) => !p || Math.abs(z - middle) < Math.abs(p.zMm - middle);
    const { pts } = tp;
    for (const layer of tp.layers) {
        const slabInfo = slab(tp, layer, previousZ);
        if (slabInfo.reason) { gap = slabInfo.reason; break; }
        const { object, mid } = slabInfo;
        const selected = object && (band ? inBand(target, mid) : mid >= low && mid <= high);
        if (object) {
            previousZ = layer.z;
            if (selected) {
                schedule.objectLayers++;
                schedule.printZMm ??= [object.zMm, object.zMm];
                schedule.printZMm[1] = object.zMm;
                schedule.slabRangeMm ??= [mm(layer.z - object.heightMm), object.zMm];
                schedule.slabRangeMm[1] = object.zMm;
                if (schedule.expectedMm && Math.abs(object.heightMm - schedule.expectedMm) > Z_TOL) {
                    schedule.mismatches++;
                    if (!schedule.firstMismatch) {
                        const k = object.move * 3;
                        const point = witness(tp, transform, layer, object.move, (pts[k] + pts[k + 3]) / 2, (pts[k + 1] + pts[k + 4]) / 2, mid);
                        schedule.firstMismatch = { ...object, ...point };
                    }
                }
            } else if (mid < low) schedule.before = object;
            else schedule.after ??= object;
        }
        const rows = [[], []], contacts = [];
        let included = (band && !!selected) || (!!roof && layer.z <= roof.sample.zMm);
        for (let i = layer.firstMove; i < layer.endMove; i++) {
            if (tp.kind[i] !== EXTRUDE) continue;
            const role = ROLES[tp.roles[i]], key = roles[role];
            if (!key) continue;
            const aux = support.has(key);
            const z = aux ? mm(layer.z - tp.heights[i] / 2) : mid;
            const projected = roof && aux && layer.z <= roof.z + Z_TOL;
            const section = projected ? roof.z : z;
            const k = i * 3, x = pts[k], y = pts[k + 1], dx = pts[k + 3] - x, dy = pts[k + 4] - y;
            const length = Math.hypot(dx, dy), width = tp.widths[i];
            const eligible = band ? inBand(target, z) : section >= low && section <= high && !(roof && aux && !projected);
            const cut = eligible && (band ? [0, 1] : clip(region.planes, x, y, section, dx, dy));
            const fraction = cut ? cut[1] - cut[0] : 0;
            inside[key] += length * fraction;
            outside[key] += length * (1 - fraction);
            if (key === "sparseMm") {
                const diameter = tp.toolConfig.diameterMm[tp.tools[i]];
                if (!(diameter > 0)) inside.sparseVolumeMm3 = outside.sparseVolumeMm3 = null;
                else if (inside.sparseVolumeMm3 !== null) {
                    const volume = tp.des[i] * Math.PI * (diameter / 2) ** 2;
                    inside.sparseVolumeMm3 += volume * fraction;
                    outside.sparseVolumeMm3 += volume * (1 - fraction);
                }
            }
            if (cut) {
                included ||= !aux || mask;
                const t = (cut[0] + cut[1]) / 2;
                if (nearer(witnesses[key], layer.z)) witnesses[key] = {
                    ...witness(tp, transform, layer, i, x + dx * t, y + dy * t, z), midMm: z,
                };
                if (projected) {
                    if (key === "interfaceMm" && contact.interfaceZMm.at(-1) !== mm(layer.z)) contact.interfaceZMm.push(mm(layer.z));
                    const crossing = roofCrossing(roof, x, y, dx, dy, width, ...cut);
                    if (crossing) {
                        contacts.push(crossing.span);
                        contact.gapMm = mm(roof.z - layer.z);
                        contact.crossing = witness(tp, transform, layer, i, crossing.x, crossing.y, z);
                    }
                }
            }
            if (!band && eligible) {
                const inner = cut && clip(region.planes, x, y, section, dx, dy, -width / 2);
                if ((!inner || inner[0] > 0 || inner[1] < 1) && (cut || clip(region.planes, x, y, section, dx, dy, width / 2))) {
                    coverage.boundaryMoves++;
                }
            }
            if (key !== "wallMm" || (!band && !eligible) || mask) continue;
            for (let a = 0; a < 2; a++) {
                const delta = a ? dx : dy, t = (center[1 - a] - (a ? x : y)) / delta;
                if (!(t >= 0 && t < 1)) continue;
                const u = x + t * dx, v = y + t * dy;
                rows[a].push({ ...witness(tp, transform, layer, i, u, v, z), width, pos: a ? v : u,
                    inside: !!cut && t >= cut[0] && t <= cut[1],
                    clear: role !== "overhang_wall" && Math.abs(delta) >= 0.995 * length && Math.min(t, 1 - t) * length >= width / 2 });
            }
        }
        if (contacts.length) contact.sampledAreaMm2 = mm(union(contacts) * roof.width);
        if (included) {
            coverage.checked++;
            result.layers ??= [layer.index, layer.index];
            result.layers[1] = layer.index;
        } else coverage.excluded++;
        wallSamples(rows, tolerance, (side, sample) => {
            if (nearer(samples[side], sample.zMm)) samples[side] = sample;
        });
    }
    if (gap) return { ...result, reason: gap };
    for (const side of [inside, outside]) for (const key in side) if (side[key] !== null) side[key] = mm(side[key]);
    const wallPasses = samples.inside?.passes ?? null;
    const primary = requested.layer_height && schedule.firstMismatch ||
        (mask ? contact.roof : requested.wall_loops ? samples.inside : witnesses.sparseMm);
    Object.assign(result, { inside, outside, schedule, wallPasses, outsideWallPasses: samples.outside?.passes ?? null,
        wallSample: samples.inside ?? null, outsideWallSample: samples.outside ?? null, boundary: samples.boundary ?? null,
        sparseSample: !mask && witnesses.sparseMm ? sparseWindow(tp, transform, region, center, witnesses.sparseMm, tolerance) : null,
        at: primary?.at ?? Object.values(witnesses)[0]?.at ?? null, witnesses, ...(mask && { contact }),
        method: "Extrusion centrelines clipped at slab midpoints; orthogonal wall transects through the target or placement centre",
        tolerance: { zMm: Z_TOL, wallGapMm: tolerance } });
    if (mask) {
        if (!roof) result.reason = "No bridge underside identified in the mask";
        else if (!contact.crossing) result.reason = "No projected support crossing at the sampled roof; a supported control is needed";
        else result.status = "observed";
    } else if (!coverage.checked) result.reason = "No object extrusion in the target";
    else if (requested.layer_height && schedule.mismatches) {
        result.status = "contradicted";
        result.reason = "Observed object layer spacing differs from the requested height";
    } else if (requested.wall_loops && wallPasses === null) result.reason = "No unambiguous normal wall transect";
    else if (requested.wall_loops && wallPasses !== Number(requested.wall_loops)) {
        result.reason = "Sampled perimeter count differs; room for the requested offsets is unverified";
    } else if (requested.sparse_infill_density && !inside.sparseMm) result.reason = "No sparse core observed; opportunity unverified";
    else result.status = "observed";
    return result;
}
