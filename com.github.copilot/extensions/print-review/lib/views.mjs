// SPDX-License-Identifier: MIT
// A review view contains references, not meshes, toolpaths, model colors or markup.
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { isDeepStrictEqual } from "node:util";
import { MODEL_COLORS, PRESETS } from "../web/review.js";
import { isInterfaceRule } from "./analysis.mjs";
import { AXES } from "./stl.mjs";
import { MAX_WINDOW_LAYERS } from "./toolpath.mjs";
import { identifiedOption } from "./review.mjs";

const invalid = (message) => { throw new CanvasError("input_invalid", message); };
const missing = (message) => { throw new CanvasError("view_unavailable", message); };
const names = Object.keys(MODEL_COLORS);

export function modelColor(input, automatic) {
    const name = typeof input === "string" && [...names, "Auto"].find((n) => n.toLowerCase() === input.toLowerCase());
    if (!name && (typeof input !== "string" || !/^#[\da-f]{6}$/i.test(input))) invalid("Choose a color, Auto or #RRGGBB.");
    const choice = name || input.toUpperCase();
    const resolved = choice === "Auto" ? automatic : choice;
    return { choice, automatic, name: MODEL_COLORS[resolved] ? resolved : "Custom", hex: MODEL_COLORS[resolved] ?? resolved };
}

export function assignColor(layer, slot, saved) {
    if (layer.group === "diff") return;
    const automatic = names.includes(saved?.automatic) ? saved.automatic : names[slot % names.length];
    layer.modelColor = modelColor(saved?.choice ?? "Auto", automatic);
}

function vector(value) {
    return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
}

export function cameraPose(pose) {
    const { target, direction, distance, zoom = 1, up = [0, 0, 1] } = pose ?? {};
    const length = vector(direction) && Math.hypot(...direction);
    if (!vector(target) || !length || !Number.isFinite(length) || !Number.isFinite(distance) || distance <= 0
        || !Number.isFinite(zoom) || zoom <= 0 || !vector(up) || up[0] || up[1] || up[2] !== 1) {
        invalid("Give a camera target, nonzero direction, positive distance and zoom, with Z up.");
    }
    return { target, direction: direction.map((x) => x / length), up, distance, zoom };
}

// Projecting a target to the bed and back and OrbitControls' spherical
// conversion introduce rounding at the last few binary digits.
export function sameView({ camera: a, ...before }, { camera: b, ...after }) {
    const numbers = (c) => [c.distance, c.zoom, ...c.direction, ...c.target];
    const left = numbers(a);
    if (!numbers(b).every((n, i) => Math.abs(n - left[i]) <= 1e-10 * Math.max(1, Math.abs(n)))) return false;
    const visible = (v) => v.models.filter((l) => l.visible);
    return isDeepStrictEqual({ ...before, models: visible(before) }, { ...after, models: visible(after) });
}

// Analysis and actions before a renderer attaches use a fit in the model frame.
function fit(bounds, preset = "iso", at) {
    const { min, max } = bounds;
    const target = at ?? min.map((v, i) => (v + max[i]) / 2);
    const span = Math.hypot(...max.map((v, i) => v - min[i]));
    return cameraPose({ target, direction: PRESETS[preset], distance: (span || 1) * 0.54 / Math.sin(17.5 * Math.PI / 180) });
}

const ref = (l) => ({ source: l.sourceKey, sha256: l.info.source.sha256, label: l.label });
const model = (l) => ({ ...ref(l), visible: l.visible, cut: l.cut });
const placement = (l) => l ? { ...ref(l), id: l.poses.active.id, center: l.poses.transform.center } : null;
const same = (l, m) => l.sourceKey === m.source && l.info.source.sha256 === m.sha256;
const lookup = (scene, m) => scene.layers.find((l) => same(l, m));

export function bindDecision(scene, decision, view, editing) {
    if (decision === null) return null;
    const { options, evidence = [] } = decision ?? {};
    if (!view || !Array.isArray(options) || !options.length) invalid("A decision needs a saved view and named options.");
    const items = [...scene.doc.measurements, ...scene.doc.annotations];
    if (!Array.isArray(evidence) || new Set(evidence).size !== evidence.length ||
        !evidence.every((id) => items.some((item) => item.itemId === id && item.id !== editing))) {
        invalid("Choose related Review items from this canvas.");
    }
    const roles = new Set(), names = new Set();
    const bound = options.map((option) => {
        const { version, toolpathKey, role, name } = option ?? {};
        if (typeof name !== "string" || !name.trim() || typeof role !== "string" || !role.trim()) invalid("Name the option and its role.");
        const key = role.trim().toLowerCase();
        if (roles.has(key)) invalid("Give each option a distinct role.");
        roles.add(key);
        const label = name.trim().toLowerCase();
        if (names.has(label)) invalid("Give each option a distinct name.");
        names.add(label);
        const optionName = { role: role.trim(), name: name.trim() };
        if (toolpathKey !== undefined) {
            const path = [view.toolpath, view.partner].find((p) => p && p.key === toolpathKey);
            if (version !== undefined || !path?.sha256 || view.compare?.kind !== "toolpath") invalid("Choose a Toolpath in the saved comparison.");
            const { key, sha256, jobSha256, plateHash } = path;
            return identifiedOption({ ...optionName, toolpath: { key, sha256, ...(jobSha256 && { jobSha256 }), ...(plateHash && { plateHash }) } });
        }
        const matches = scene.versions().filter((l) => l.id === version || l.label === version);
        const [layer] = matches;
        if (matches.length !== 1 || !view.models.some((m) => same(layer, m)) ||
            (view.compare?.kind === "geometry" && ![view.compare.a, view.compare.b].includes(layer.info.source.sha256))) {
            invalid("Choose a version in the decision view by ID or unique label.");
        }
        return identifiedOption({ ...optionName, version: ref(layer) });
    });
    if (new Set(bound.map((o) => o.optionId)).size !== bound.length || bound.some((o) => Boolean(o.version) !== Boolean(bound[0].version))) {
        invalid("Choose distinct Versions or distinct Toolpaths.");
    }
    return { options: bound, evidence };
}

const paths = (t, view = t.view) => ({ key: t.key, sha256: t.source.sha256, transform: [...t.transform], layer: view.layer, below: view.below,
    ...(t.jobSha256 && { jobSha256: t.jobSha256 }), ...(t.plateHash && { plateHash: t.plateHash }),
    visible: view.visible, travel: view.travel, hidden: view.hidden, colorBy: view.colorBy ?? "role", hiddenFilaments: view.hiddenFilaments ?? [] });

function comparison(scene, c, { mode, showing, shownBefore }) {
    const before = scene.versions().filter((l) => shownBefore ? shownBefore.includes(l.id) : l.visible);
    return { id: c.id, kind: c.kind, a: c.a, b: c.b, mode, showing, shownBefore: before.map(ref) };
}

export function captureView(scene, camera) {
    if (!scene.layers.length && !scene.toolpath) throw new CanvasError("scene_empty", "Load a mesh or G-code before saving a view.");
    const { enabled, axis, keep, position } = scene.section;
    const c = scene.openComparison(), pair = scene.comparePair();
    return {
        camera: camera ? cameraPose(camera) : scene.view.camera ?? fit(scene.currentVersion()?.bounds ?? scene.sceneBounds() ?? scene.toolpath.bounds, scene.view.preset),
        translucent: scene.view.translucent,
        section: { enabled, axis, keep, position, layerLink: !scene.layerUnlinked },
        models: scene.layers.map(model),
        placement: placement(scene.currentVersion()),
        compare: c ? comparison(scene, c, scene.compareView) : null,
        toolpath: scene.toolpath ? paths(scene.toolpath) : null,
        partner: pair ? paths(scene.partnerToolpath()) : null,
    };
}

export function replayView(scene, c, a, b, { location }) {
    const view = captureView(scene);
    const showing = location.sides.b ? "b" : "a";
    view.compare = comparison(scene, c, { mode: "flip", showing, shownBefore: scene.compareView?.shownBefore });
    for (const m of view.models) m.visible = false;
    view.section.enabled = false;
    view.camera = fit(scene.sceneBounds(), "top", location.at);
    view.camera.distance *= 0.6;
    const path = (t) => paths(t, { layer: location.layer, below: 0, hidden: [], visible: true, travel: false });
    view.toolpath = path(showing === "a" ? a : b);
    view.partner = path(showing === "a" ? b : a);
    return view;
}

export function analysisView(scene, layer, { location, rule }, t) {
    const { boundsMm, at } = location;
    const bounds = boundsMm ?? layer.bounds;
    const slice = t && scene.slices.get(t.key);
    const pose = slice && layer.poses.items.get(slice.placementId);
    const target = fit(bounds, "iso", boundsMm ? null : at);
    const size = Math.hypot(...layer.bounds.max.map((x, k) => x - layer.bounds.min[k]));
    // Keep enough of the surrounding surface in frame for point and edge findings.
    target.distance = Math.max(target.distance, size * 0.32, 1);
    const index = t && location.layer;
    const z = t && t.layerZ(index);
    return {
        camera: target, translucent: false,
        models: [{ ...ref(layer), visible: true, cut: true }],
        placement: pose ? { ...ref(layer), id: pose.id, center: slice.placement.center ?? pose.options.center }
            : layer.poses ? { ...ref(layer), id: layer.poses.upright.id, center: [0, 0] } : null,
        section: { enabled: Boolean(t), axis: "z", position: t ? z.bedZ - z.heightMm / 2 : null, keep: "below", layerLink: true },
        toolpath: t ? paths(t, { layer: index, below: Math.min(location.below ?? 0, MAX_WINDOW_LAYERS), hidden: [], travel: false, visible: true,
            colorBy: isInterfaceRule(rule) && t.overview?.materials?.length > 1 ? "filament" : "role" }) : null,
        compare: null, partner: null,
    };
}

function overrideView(scene, input, camera) {
    const v = captureView(scene, camera);
    if (input === undefined) return v;
    if (!input || typeof input !== "object" || Array.isArray(input)) invalid("Give a view object.");
    for (const key of Object.keys(input)) {
        if (!["camera", "translucent", "visible", "placement", "section", "compare", "toolpath"].includes(key)) invalid(`Unknown view field ${key}`);
    }
    for (const [key, fields] of Object.entries({
        section: ["axis", "enabled", "keep", "position", "layerLink", "objects"],
        camera: ["target", "direction", "up", "distance", "zoom"], compare: ["id", "mode", "showing"],
        toolpath: ["key", "layer", "below", "hidden", "colorBy", "hiddenFilaments", "travel", "visible"],
    })) {
        const value = input[key];
        if (value === undefined || (value === null && ["compare", "toolpath"].includes(key))) continue;
        if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((k) => !fields.includes(k))) {
            invalid(`Invalid view.${key}.`);
        }
    }
    if (input.camera !== undefined) v.camera = cameraPose(input.camera);
    if (input.translucent !== undefined) v.translucent = input.translucent;
    if (input.section !== undefined) {
        const { axis = input.section.layerLink ? "z" : v.section.axis, enabled = true, keep, position, layerLink } = input.section;
        if (position !== undefined && !Number.isFinite(position)) invalid("Give a section position in mm.");
        if (axis && axis !== v.section.axis) v.section.position = null;
        v.section = { enabled, axis, keep: keep ?? v.section.keep,
            position: position ?? v.section.position, layerLink: layerLink ?? v.section.layerLink };
        if (input.section.objects !== undefined) {
            const cut = scene.resolveModels(input.section.objects);
            v.models.forEach((m, i) => { m.cut = cut.has(scene.layers[i].id); });
        }
    }
    if (input.visible !== undefined) {
        const visible = input.visible?.length === 0 && Array.isArray(input.visible) ? new Set() : scene.resolveModels(input.visible);
        v.models.forEach((m, i) => { m.visible = visible.has(scene.layers[i].id); });
        const version = scene.versions().find((l) => visible.has(l.id));
        if (version) v.placement = placement(version);
    }
    if (input.placement !== undefined) {
        const l = scene.versions().find((l) => l.poses.items.has(input.placement));
        if (!l) missing("The requested placement is unavailable.");
        v.placement = { ...ref(l), id: input.placement };
        if (input.visible === undefined) for (const [i, item] of scene.layers.entries()) if (item.poses) v.models[i].visible = item === l;
    }
    if (input.compare !== undefined) {
        const c = input.compare && scene.comparisons.find((x) => x.id === input.compare.id);
        if (!c && input.compare !== null) missing("The requested comparison is unavailable.");
        if (v.compare && !c && !input.visible) {
            for (const [i, l] of scene.layers.entries()) if (l.poses) v.models[i].visible = v.compare.shownBefore.some((m) => same(l, m));
        }
        v.compare = c ? comparison(scene, c, { mode: input.compare.mode ?? (c.kind === "geometry" ? "overlay" : "flip"),
            showing: input.compare.showing ?? "b", shownBefore: scene.compareView?.shownBefore }) : null;
        v.partner = null;
        if (c) for (const m of v.models) {
            if (lookup(scene, m)?.poses) m.visible = c.kind === "geometry" && [c.a, c.b].includes(m.sha256);
        }
    }
    if (input.toolpath === null || (input.compare?.id && v.compare.kind === "geometry")
        || ((input.placement || input.visible) && !input.toolpath && !v.compare)) v.toolpath = null;
    return v;
}

// Hydrate and validate before changing the active pose, rail, comparison, camera or history.
// Resolving a staged view may fill the toolpath cache, but never shows a slice.
export async function prepareView(scene, { saved, input, camera } = {}) {
    const view = saved ? structuredClone(saved) : overrideView(scene, input, camera);
    const { compare, section, models } = view;
    view.camera = cameraPose(view.camera);
    if (typeof view.translucent !== "boolean" || typeof section.enabled !== "boolean" || typeof section.layerLink !== "boolean"
        || !Object.hasOwn(AXES, section.axis) || !["below", "above"].includes(section.keep)
        || !(section.position === null || Number.isFinite(section.position))) invalid("Invalid rendering mode or section.");
    for (const m of models) {
        if ((m.visible || m.sha256 === compare?.a || m.sha256 === compare?.b) && !lookup(scene, m)) {
            missing(`Version unavailable: ${m.label} (${m.sha256.slice(0, 7)})`);
        }
    }
    const c = compare && scene.comparisons.find((x) => x.kind === compare.kind && x.a === compare.a && x.b === compare.b);
    if (compare) {
        if (!c) missing("The saved comparison is unavailable.");
        if (!["flip", "side", "overlay"].includes(compare.mode) || !["a", "b"].includes(compare.showing)) invalid("Invalid comparison mode or side.");
        compare.id = c.id;
    }
    const pair = c?.kind === "toolpath";
    const key = pair ? c[compare.mode === "flip" ? compare.showing : "a"] : input?.toolpath?.key ?? view.toolpath?.key;
    const keys = pair ? [key, key === c.a ? c.b : c.a] : key ? [key] : [];
    const slices = [];
    for (const k of keys) {
        if (!scene.slices.has(k)) missing(`Toolpath unavailable: ${k}`);
        const t = await scene.ensureSlice(k, keys);
        const previous = [view.toolpath, view.partner].find((p) => p?.key === k);
        if (saved && (previous?.sha256 !== t.source.sha256 || !isDeepStrictEqual(previous.transform, [...t.transform])
            || (previous.jobSha256 && previous.jobSha256 !== t.jobSha256) || (previous.plateHash && previous.plateHash !== t.plateHash))) {
            missing(`Toolpath or placement changed: ${t.label}`);
        }
        slices.push({ t, view: t.viewFor(previous ? { colorBy: "role", hiddenFilaments: [], ...previous } : {}) });
    }
    const [shown, partner] = slices;
    if (input?.toolpath && !shown) invalid("Select a toolpath before setting a layer.");
    if (shown) {
        const driver = pair ? slices.find((p) => p.t === scene.comparePair(c).rail) : shown;
        if (input?.toolpath || (pair && input?.compare)) {
            const { layer, below, hidden, colorBy, hiddenFilaments, travel, visible = true } = input.toolpath ?? {};
            if (input?.toolpath?.key && input.toolpath.key !== driver.t.key) invalid("Use the comparison rail toolpath.");
            driver.view = driver.t.viewFor({ layer, below, hidden, colorBy, hiddenFilaments, travel, visible });
            if (pair && hiddenFilaments) for (const side of slices) side.view.hiddenFilaments = driver.view.hiddenFilaments;
            shown.view.visible = visible;
            const parent = scene.sliceParent(scene.slices.get(shown.t.key));
            if (!pair && parent && visible) {
                const e = scene.slices.get(shown.t.key);
                view.placement = { ...ref(parent), id: e.placementId ?? parent.poses.active.id, center: e.placement?.center };
                if (!input.visible) for (const m of models) if (lookup(scene, m)?.poses) m.visible = same(parent, m);
            }
        }
        if (section.enabled && section.axis === "z" && section.layerLink && shown.view.visible && compare?.kind !== "geometry" &&
            driver.t.frame === "model" && scene.matchesModel(driver.t) && (driver.t.alignedZ || driver.t.printPlane)) {
            if (input?.section?.position !== undefined && input?.toolpath?.layer === undefined) {
                driver.view.layer = driver.t.layerAt({ height: input.section.position });
            }
            const z = driver.t.layerZ(driver.view.layer);
            section.position = z.bedZ - z.heightMm / 2;
        } else if (input?.section?.layerLink === true) invalid("This section cannot follow the layer.");
        view.toolpath = paths(shown.t, shown.view);
        view.partner = partner ? paths(partner.t, partner.view) : null;
    } else if (input?.section?.layerLink === true) invalid("A linked section needs a placed toolpath.");
    const version = view.placement && lookup(scene, view.placement);
    const item = version?.poses?.items.get(view.placement?.id);
    if (view.placement && !item) missing(`Placement unavailable: ${view.placement.label}`);
    const placed = shown?.view.visible && shown.t.frame === "model" && scene.matchesModel(shown.t);
    const transform = version && (version.poses.active === item && isDeepStrictEqual(view.placement.center, version.poses.transform.center)
        ? version.poses.transform : version.poses.preview(item, view.placement.center));
    if (view.placement) view.placement.center = transform.center;
    const plane = section.axis === "z" && version && compare?.kind !== "geometry" ?
        scene.planeFor(version, placed ? shown.t.inverse : transform.modelToBed) : null;
    if (section.enabled) {
        const bounds = scene.sceneBounds(), i = AXES[section.axis];
        if (!bounds) invalid("A section needs a model.");
        const [lo, hi] = plane?.range ?? [bounds.min[i], bounds.max[i]];
        section.position ??= (lo + hi) / 2;
        if ((input?.section?.position !== undefined || !section.layerLink || section.axis !== "z" || !shown?.view.visible) &&
            (section.position < lo - 1e-6 || section.position > hi + 1e-6)) invalid("The section is outside the model.");
    }
    return { view, version, item, plane, transform, slices };
}

export function applyView(scene, { view, version, item, transform, slices }) {
    const { models, compare, section, placement } = view;
    const { layerLink, ...cut } = section;
    for (const l of scene.layers) {
        const saved = models.find((m) => same(l, m));
        l.visible = saved?.visible ?? false;
        if (saved) l.cut = saved.cut;
    }
    if (version) {
        scene.placedVersion = version.id;
        version.poses.select(item, placement.center, transform);
    }
    scene.compareView = compare && { id: compare.id, mode: compare.mode, showing: compare.showing,
        shownBefore: compare.shownBefore.map((m) => lookup(scene, m)?.id).filter(Boolean) };
    for (const entry of slices) entry.t.view = entry.view;
    scene.shownSlice = view.toolpath?.key ?? null;
    scene.sceneSpec.gcode = scene.slices.get(scene.shownSlice)?.spec ?? null;
    if (slices.length > 1) scene.syncPartner(scene.comparePair().rail);
    scene.evictToolpaths();
    scene.section = cut;
    scene.layerUnlinked = !layerLink;
    scene.view = { preset: scene.view.preset, version: scene.view.version + 1, camera: view.camera, translucent: view.translucent };
}
