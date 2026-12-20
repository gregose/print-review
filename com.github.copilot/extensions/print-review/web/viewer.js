// SPDX-License-Identifier: MIT
// Print review canvas viewer. Renders the scene described by the extension's state
// stream, mirrors panel controls back to the extension, and answers screenshot requests.

import * as THREE from "three";
import { OrbitControls } from "./vendor/three/OrbitControls.js";
import { MODEL_COLORS, PRESETS, rgb, SEVERITIES, SIDE_RGB, STATUSES, matchesFinding, sourceChoices, checkFamily, CHECK_FAMILIES, gramsText, filamentText,
    SUBJECT_TYPES, subjectChoices, subjectKey, subjectLabels, updateCameraDepth, hasAlternatives, discussions, matchesLookup, reviewChecks, wallSeries,
    cutSegments, maskSections, maskOrbit, maskEdges, silhouette, dashChains, triangleGrid, rayHits, regionCaption, regionRow } from "./review.js";
import { translucentModel, translucentMask } from "./translucent.js";
import { PANEL_TABS, COLLECTIONS, collectionOf, comparisonInputs, modifierStatus, pathsByPlacement, pruneSelection, restorePanel, tabTarget, visibleSubject } from "./panel.js";
import { CHANGE_TYPES, LOCAL_SETTINGS, checkName, comparisonMeta, estimateRows, findingRows, layerParts, localValue, shortHash, sideParts,
    interfaceStacks, layerPaths, replayOutcome, settingName, settingValue } from "./comparison.js";
import { materialOverlay, maskContact } from "./overlay.js";
import { gripMotion, gripPosition } from "./grip.js";
import { buildBeads, changeMap, followRail, gripDirection, railEntry, nearestLayer, overlayWindow, segmentKind, segmentSlot, SEGMENT_FLOATS, EXTRUDE, SWEEP_STEP_RAD, CHANGE_HIDDEN, CHANGE_BOTH, CHANGE_ONLY_A, CHANGE_ONLY_B } from "./beads.js";

const AXIS_INDEX = { x: 0, y: 1, z: 2 };
const AXIS_VECTORS = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)];

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (key === "class") node.className = value;
        else if (key === "text") node.textContent = value;
        else node.setAttribute(key, value);
    }
    node.append(...children);
    return node;
};

const glCanvas = $("gl");
const RAIL_INSET = parseFloat(getComputedStyle($("viewport")).getPropertyValue("--rail-inset"));
const renderer = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: true, alpha: true, stencil: true });
renderer.setClearColor(0x000000, 0);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 10000);
camera.up.set(0, 0, 1);
scene.add(camera);
const headlight = new THREE.DirectionalLight(0xffffff, 1.6);
headlight.position.set(0, 0, 0);
camera.add(headlight);
headlight.target.position.set(0, 0, -1);
camera.add(headlight.target);
scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8a8a, 1.1));

const controls = new OrbitControls(camera, glCanvas);
controls.enableDamping = false;
const denseOrbit = maskOrbit(controls, requestRender);
let autoFrame = false, orbitStart;
controls.addEventListener("start", () => { orbitStart = captureCamera(); });
let lastUsedReport = 0;
controls.addEventListener("end", () => {
    if (orbitStart && JSON.stringify(orbitStart) !== JSON.stringify(captureCamera())) autoFrame = false;
    checkpoint();
    const now = Date.now();
    if (now - lastUsedReport < 300) return;
    lastUsedReport = now;
    postJson("client", { kind: "used", view: viewId }).catch(() => undefined);
});

// Models, sections, measurements and pins stay in STL coordinates, drawn through the selected
// placement on a level bed. Each slice uses its own recorded transform.
// Only the drawing moves; picks are mapped back, so everything recorded stays in model coordinates.
const modelSpace = new THREE.Group();
modelSpace.matrixAutoUpdate = false;
scene.add(modelSpace);
const content = new THREE.Group();
modelSpace.add(content);
// Measurement overlays draw on top of the model so they stay readable through walls.
const overlayGroup = new THREE.Group();
const pendingGroup = new THREE.Group();
// What the active tool would use under the pointer (snap target, candidate circle, wall ray).
const hoverGroup = new THREE.Group();
modelSpace.add(overlayGroup, pendingGroup, hoverGroup);
let labelItems = []; // { position: Vector3 (model), text, cls, node }
let grid = null;

// Clip before placement, but intersect pointer rays in the displayed frame.
const modelPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0);
const sectionEquation = new THREE.Vector4();
const clipPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0);
const IDENTITY = new THREE.Matrix4();
const frameMatrix = new THREE.Matrix4(); // model to world for what modelSpace holds now
const frameInverse = new THREE.Matrix4();
let sectionCutting = false;
const layers = new Map(); // layer id -> render objects
let state = null;
let appliedVersion = -1;
let appliedViewVersion = -1;
let currentPreset = "iso";
let chain = Promise.resolve();
let renderQueued = false;
let localSection = null;
// Identifies this view to the extension, so screenshots render from the view a person last used and a
// camera move made here isn't applied twice.
const viewId = crypto.randomUUID().replace(/-/g, "");

// ---------- Theme ----------

function cssVar(name, fallback) {
    const value = getComputedStyle(document.body).getPropertyValue(name).trim();
    return value || fallback;
}

function themeColor(name, fallback) {
    const probe = $("probe");
    probe.style.color = cssVar(name, fallback);
    return getComputedStyle(probe).color;
}

const colorScheme = matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
    const root = document.documentElement;
    const hostMode = document.body.dataset.colorMode ?? root.dataset.colorMode;
    const mode = hostMode === "light" || hostMode === "dark" ? hostMode : colorScheme.matches ? "dark" : "light";
    if (root.dataset.reviewColorMode !== mode) {
        root.dataset.reviewColorMode = mode;
        if (state) renderOverlays();
    }
    if (grid) {
        grid.material.color.setStyle(themeColor("--muted", "#59636e"));
    }
    requestRender();
}

// ---------- Rendering ----------

function requestRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
        renderQueued = false;
        render();
    });
}

function render() {
    resize();
    const { clientWidth: w, clientHeight: h } = glCanvas;
    drawScene(camera, w, h);
    $("viewport").style.setProperty("--half", `${halfWidth(w)}px`);
    drawTriad();
    placeLabels();
    placePlaneHandle();
}

// ---------- Comparisons on screen ----------

// The open comparison, with its kind and sides: { id, mode, showing, kind, a, b, c }.
function comparePlan() {
    const view = state?.compare;
    const c = view ? state.comparisons?.find((x) => x.id === view.id) : null;
    return c ? { ...view, kind: c.kind, a: c.a, b: c.b, c } : null;
}

const splitView = () => comparePlan()?.mode === "side";

// ---------- Frames: one bed, source-space geometry ----------

// A model or toolpath's model-to-bed placement (row-major from the extension).
function placementOf(tp) {
    const m = tp?.toBed;
    return Array.isArray(m) && m.length === 16 ? new THREE.Matrix4().set(...m) : null;
}

// What model coordinates are drawn through. In side by side each half shows its own slice as printed.
function modelMatrix(half = null) {
    const plan = comparePlan();
    if (plan?.kind === "geometry") return IDENTITY;
    const tp = half === 1 && plan?.kind === "toolpath" && plan.mode === "side" && state.partner ? state.partner : state?.toolpath;
    const asPrinted = toolpathOnScreen() && tp?.toBed && (plan?.kind === "toolpath" || tp.matchesModel);
    return (asPrinted ? placementOf(tp) : placementOf(state?.placement)) ?? IDENTITY;
}

// Sets modelSpace and the picking plane to a frame.
// Each call replaces the frame, so switching views never compounds placements.
function setFrame(m) {
    frameMatrix.copy(m);
    frameInverse.copy(m).invert();
    modelSpace.matrix.copy(m);
    modelSpace.matrixWorldNeedsUpdate = true;
    modelSpace.updateMatrixWorld(true);
    clipPlane.copy(modelPlane).applyMatrix4(m);
}

const toWorld = (p, matrix = frameMatrix) => (p.isVector3 ? p.clone() : new THREE.Vector3(...p)).applyMatrix4(matrix);
const toModel = (v) => v.clone().applyMatrix4(frameInverse);

function captureCamera() {
    const offset = camera.position.clone().sub(controls.target);
    return { target: toModel(controls.target).toArray(), distance: offset.length(), direction: offset.normalize().toArray(),
        up: camera.up.toArray(), zoom: camera.zoom };
}

function checkpoint() {
    if (!state || !(state.layers.length || state.toolpath)) return;
    postUi({ kind: "checkpoint", version: state.view.version, camera: captureCamera() });
}

function restoreCamera(pose) {
    autoFrame = false;
    controls.target.copy(toWorld(pose.target));
    camera.position.copy(controls.target).addScaledVector(new THREE.Vector3(...pose.direction), pose.distance);
    camera.up.fromArray(pose.up);
    camera.zoom = pose.zoom;
    camera.updateProjectionMatrix();
    controls.update();
    requestRender();
}

// Whether a model layer is drawn; half is 0 (left, A) or 1 (right, B) in side by side.
function layerShown(layer, half = null) {
    const plan = comparePlan();
    if (layer.group === "other") return layer.visible;
    if (plan?.kind === "geometry") {
        if (layer.group === "diff") {
            if (!layer.visible || !reportMatches(plan)) return false;
            if (plan.mode === "side") return half !== 0;
            return plan.mode === "overlay" && (layer.wireframe || plan.c.material.status !== "completed");
        }
        const side = layer.id === plan.a ? "a" : layer.id === plan.b ? "b" : null;
        if (!side) return false;
        if (plan.mode === "flip") return side === plan.showing;
        if (plan.mode === "side" && half !== null) return side === (half === 0 ? "a" : "b");
        return true;
    }
    return layer.group !== "diff" && layer.visible;
}

const sideCss = (side) => `rgb(${SIDE_RGB[side].map((v) => Math.round(v * 255)).join(", ")})`;
for (const node of [document.documentElement, document.body]) {
    for (const side of ["a", "b"]) node.style.setProperty(`--side-${side}`, sideCss(side));
}

function reportMatches(plan) {
    const checks = plan.c.diffReport?.inputHashCheck;
    return checks?.baseline === "match" && (!plan.b || checks.candidate === "match");
}

function geometryRgb(c, side, region) {
    const version = layers.get(c[side])?.layer;
    // A report can supply an added region without loading the candidate.
    return version ? modelRgb(version) : region?.color;
}

function layerRgb(layer) {
    if (layer.group === "diff") {
        const plan = comparePlan();
        if (plan?.kind === "geometry") {
            if (layer.role.startsWith("added")) return geometryRgb(plan, "b", layer);
            if (layer.role.startsWith("removed")) return geometryRgb(plan, "a", layer);
        }
    }
    return modelRgb(layer);
}

let overlay = null;

function overlayInputs(plan) {
    const m = plan.c.material;
    if (m.status === "completed") return [m.a, m.b, m.both].map((r) => r.triangles ? r : null);
    const a = layers.get(plan.a)?.layer, b = layers.get(plan.b)?.layer;
    // A matched report can still show supplied differences without a second
    // solid. Label its context by name, never as an inferred intersection.
    if (reportMatches(plan)) {
        const region = (role) => state.layers.find((l) => l.role === role && l.visible);
        const removed = region("removed"), added = region("added");
        if (removed && (added || !b)) return [removed, added, a];
        if (removed || added) return [removed ?? a, added ?? b, null];
    }
    return [a, b, null];
}

async function prepareOverlay() {
    const plan = comparePlan();
    const sources = plan?.c.material ? overlayInputs(plan) : null;
    const key = sources?.map((r) => r?.meshUrl).join("|");
    if (key === overlay?.key) return;
    if (sources && overlay && [sources[1], sources[0], sources[2]].map((r) => r?.meshUrl).join("|") === overlay.key) {
        overlay.swap();
        overlay.key = key;
        return;
    }
    overlay?.dispose();
    overlay = null;
    if (!sources) return;
    const results = await Promise.allSettled(sources.map(async (r) => {
        if (!r) return null;
        if (r.id) return { geometry: layers.get(r.id).mesh.geometry };
        return { geometry: await fetchGeometry(r.meshUrl, "material region"), owned: true };
    }));
    const failed = results.find((r) => r.status === "rejected");
    if (failed) {
        for (const { value } of results) if (value?.owned) value.geometry.dispose();
        // Exiting or replacing the comparison unregisters the old URLs.
        if (latestState !== state) return;
        throw failed.reason;
    }
    const inputs = results.map((r) => r.value);
    overlay = materialOverlay(renderer, scene, inputs, sectionEquation, makeStencil);
    overlay.key = key;
}

function applyVisibility(half = null) {
    for (const { group, layer } of layers.values()) {
        group.visible = layerShown(layer, half) && (!overlay || layer.group === "other" || layer.wireframe);
    }
    for (const child of overlayGroup.children) {
        child.visible = half === null || child.userData.half === undefined || child.userData.half === half;
    }
    const plan = comparePlan();
    const on = toolpathOnScreen();
    const tpCompare = plan?.kind === "toolpath";
    slots.main.group.visible = on && !(tpCompare && plan.mode === "side" && half === 1);
    slots.partner.group.visible = on && tpCompare && plan.mode !== "flip" && !(plan.mode === "side" && half === 0);
}

// On screen the layer rail covers the right edge, so side by side splits the space left of it.
// Screenshots have no rail and split the full width.
// Where the layer rail starts, measured, so narrow layouts that resize the rail stay clear of it.
function railLeft(width = glCanvas.clientWidth) {
    const rail = $("layer-rail");
    if (!rail || rail.hidden || !rail.offsetParent) return width;
    return Math.min(width, rail.getBoundingClientRect().left - glCanvas.getBoundingClientRect().left - 6);
}

function splitInset(width = glCanvas.clientWidth) {
    return $("viewport").classList.contains("has-toolpath") ? Math.min(RAIL_INSET, width * 0.3) : 0;
}

function halfWidth(width = glCanvas.clientWidth, inset = splitInset(width)) {
    return splitView() ? Math.max(1, (width - inset) / 2) : width;
}

// The camera a half of the view is drawn with: same position, half the width.
function viewCamera(cam = camera, width = glCanvas.clientWidth, height = glCanvas.clientHeight, inset = splitInset(width)) {
    if (!splitView()) return cam;
    const half = cam.clone(false);
    const w = halfWidth(width, inset);
    if (cam === camera) half.setViewOffset(w, height, 0, camera.view?.offsetY ?? 0, w, height);
    else half.aspect = w / (height || 1);
    half.updateProjectionMatrix();
    return half;
}

function modelSurfaces() {
    if (!state || state.compare) return [];
    return [...layers.values()].filter(({ layer }) => layerShown(layer) && layer.modelColor && !layer.wireframe);
}

function drawModels(cam, width, height, mask = null) {
    if (overlay) {
        const plan = comparePlan();
        const plane = (id) => sectionCutting && layers.get(id)?.layer.cut !== false ? planeGroup : null;
        const a = plane(plan.a), b = plane(plan.b);
        const inputs = overlayInputs(plan);
        const cuts = plan.c.material.status === "completed" ? [a, b, a && b] : inputs.map((r) => r && plane(r.id));
        overlay.draw(cam, modelBounds(), cuts, geometryRgb(plan, "a", inputs[0]), geometryRgb(plan, "b", inputs[1]));
        return renderer.render(scene, cam);
    }
    const shown = state?.view.translucent ? modelSurfaces() : [];
    if (!shown.length && !mask) return renderer.render(scene, cam);
    const saved = renderer.getRenderTarget();
    const light = document.documentElement.dataset.reviewColorMode === "light";
    cam.updateMatrixWorld();
    try {
        if (mask) {
            mask.shell ??= translucentMask(renderer, scene, mask.geometry);
            mask.shell.draw(cam, frameMatrix, modelPlane, light ? [0.09, 0.37, 0.87] : [0.24, 0.64, 1], light, modifierHover ? 1.05 : 0.84);
            mask.shell.quad.visible = true;
            if (modifierHover && mask.parent.group.visible) {
                mask.contact ??= maskContact(renderer, scene, mask.parent, mask.geometry);
                mask.contact.draw(cam, frameMatrix, light, state.view.translucent);
                mask.contact.quad.visible = true;
            }
        }
        for (const entry of shown) {
            entry.shell ??= translucentModel(renderer, scene, entry, sectionEquation);
            entry.shell.draw(cam, frameMatrix, modelPlane, modelRgb(entry.layer), light);
            entry.group.visible = false;
            entry.shell.quad.visible = true;
        }
        renderer.setRenderTarget(saved);
        renderer.setViewport(0, 0, width, height);
        renderer.render(scene, cam);
    } finally {
        if (mask?.shell) mask.shell.quad.visible = false;
        if (mask?.contact) mask.contact.quad.visible = false;
        for (const entry of shown) {
            if (entry.shell) entry.shell.quad.visible = false;
            entry.group.visible = true;
        }
        renderer.setRenderTarget(saved);
    }
}

// Side by side is two viewports of one scene with one camera, so orbiting moves both.
function drawScene(cam, width, height, inset = splitInset(width)) {
    // Visibility can change without a camera event. Include guides and travel in depth, not Fit.
    const bounds = visibleBounds({ plate: true });
    if (grid) bounds.expandByObject(grid);
    if (planeGroup.visible) bounds.expandByObject(planeGroup);
    if (overlayGroup.visible) bounds.expandByObject(overlayGroup);
    if (state?.toolpath?.view.travel) {
        for (const { group } of Object.values(slots)) if (group.visible) bounds.expandByObject(group);
    }
    updateCameraDepth(cam, bounds);
    if (!splitView()) {
        applyVisibility();
        setFrame(modelMatrix());
        const mask = overlayGroup.visible && modifierOutline === maskView ? maskView : null;
        const ringsOnly = mask && cam === camera && denseOrbit(mask.geometry.attributes.position.count / 3);
        if (ringsOnly) {
            for (const line of [mask.creases, mask.hidden, ...mask.sides]) line.visible = false;
        } else if (overlayGroup.visible) updateSilhouette(toModel(cam.position));
        if (overlayGroup.visible && regionOutline) updateSilhouette(toModel(cam.position), regionOutline);
        renderer.setScissorTest(false);
        renderer.setViewport(0, 0, width, height);
        drawModels(cam, width, height, ringsOnly ? null : mask);
        return;
    }
    const half = viewCamera(cam, width, height, inset);
    const hw = halfWidth(width, inset);
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, width, height);
    renderer.clear();
    renderer.setScissorTest(true);
    for (const i of [0, 1]) {
        applyVisibility(i);
        setFrame(modelMatrix(i));
        const x = i * hw;
        renderer.setViewport(x, 0, hw, height);
        renderer.setScissor(x, 0, hw, height);
        renderer.render(scene, half);
    }
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, width, height);
    applyVisibility();
    setFrame(modelMatrix());
}

// Keep the projection, label positions and picking rays in the same canvas coordinates.
function clearFrame() {
    const rect = glCanvas.getBoundingClientRect();
    const top = Math.max(0, ...["compare-bar", "side-labels", "tool-strip"].map((id) => $(id).getBoundingClientRect().bottom - rect.top));
    const bottom = Math.max(0, ...["section-card", "section-body", "legend-toggle", "triad"].map((id) =>
        $(id).offsetHeight ? rect.bottom - $(id).getBoundingClientRect().top : 0));
    return { top, bottom, height: Math.max(1, rect.height - top - bottom) };
}

let viewKey = "";
function resize() {
    const { clientWidth: w, clientHeight: h } = glCanvas;
    if (!w || !h) return;
    const size = renderer.getSize(new THREE.Vector2());
    const ratio = window.devicePixelRatio || 1;
    if (size.x !== w || size.y !== h || renderer.getPixelRatio() !== ratio) renderer.setDrawingBufferSize(w, h, ratio);
    // A single view frames the space left of the layer rail and draws on under it.
    const inset = splitView() ? 0 : splitInset(w);
    const { top, bottom } = clearFrame();
    const key = `${w}x${h}-${inset}-${top}-${bottom}`;
    if (key === viewKey) return;
    viewKey = key;
    camera.setViewOffset(w - inset, h, 0, (bottom - top) / 2, w, h);
}

new ResizeObserver(() => {
    if (autoFrame) setView(currentPreset, { refitOnly: true, plate: autoFrame === "plate" });
    requestRender();
}).observe($("viewport"));

let triadFailureReported = false;

function drawTriad() {
    const canvas = $("triad");
    const ctx = canvas.getContext("2d");
    if (!ctx) {
        // The browser gave this canvas no 2D context. Hide the triad and report it once, rather than
        // throwing from every frame, which also left measurement labels unplaced.
        canvas.style.visibility = "hidden";
        if (!triadFailureReported) {
            triadFailureReported = true;
            window.printReviewReport?.({ kind: "error", fatal: false, message: `Axis triad not drawn: the browser returned no 2D context for its canvas (${canvas.width}x${canvas.height}, in document: ${canvas.isConnected}). The 3D view still renders.` });
        }
        return;
    }
    canvas.style.visibility = "";
    const ratio = window.devicePixelRatio || 1;
    if (canvas.width !== 88 * ratio) {
        canvas.width = 88 * ratio;
        canvas.height = 88 * ratio;
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, 88, 88);
    const inverse = camera.quaternion.clone().invert();
    const axes = [["X", "#d1242f"], ["Y", "#1a7f37"], ["Z", "#0969da"]].map(([name, color], k) => {
        const v = AXIS_VECTORS[k].clone().applyQuaternion(inverse);
        return { name, color, x: v.x, y: v.y, z: v.z };
    }).sort((a, b) => a.z - b.z);
    ctx.font = "bold 11px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const axis of axes) {
        const x = 44 + axis.x * 28;
        const y = 44 - axis.y * 28;
        ctx.strokeStyle = axis.color;
        ctx.fillStyle = axis.color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(44, 44);
        ctx.lineTo(x, y);
        ctx.stroke();
        ctx.fillText(axis.name, 44 + axis.x * 38, 44 - axis.y * 38);
    }
}

// ---------- Camera ----------

// A model's bounds as drawn through a frame, from its vertices (a rotated bounding box would be loose).
function placedBox(entry, m) {
    const key = m.elements.join();
    if (entry.placedKey !== key) {
        const box = new THREE.Box3();
        if (m === IDENTITY || m.equals(IDENTITY)) {
            box.set(new THREE.Vector3(...entry.layer.info.boundsMm.min), new THREE.Vector3(...entry.layer.info.boundsMm.max));
        } else {
            const p = entry.positions;
            const v = new THREE.Vector3();
            for (let i = 0; i < p.length; i += 3) box.expandByPoint(v.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(m));
        }
        entry.placedKey = key;
        entry.placedBox = box;
    }
    return entry.placedBox;
}

// Toolpath extrusion as drawn, including loose files already in bed coordinates.
const toolpathBox = (tp) => {
    const b = tp.bedBounds ?? tp.bounds;
    return new THREE.Box3(new THREE.Vector3(...b.min), new THREE.Vector3(...b.max));
};

// What is on screen, in world coordinates. `all` includes hidden models when sizing the grid.
function visibleBounds({ all = false, plate = false } = {}) {
    const box = new THREE.Box3();
    const m = modelMatrix();
    const pair = comparePlan();
    const models = all && comparePlan()?.kind !== "toolpath";
    for (const entry of layers.values()) {
        if (models || layerShown(entry.layer) || (pair?.kind === "geometry" && [pair.a, pair.b].includes(entry.layer.id))) box.union(placedBox(entry, m));
    }
    if (toolpathOnScreen()) {
        for (const tp of [state.toolpath, state.partner].filter(Boolean)) {
            const slice = sliceById(tp.key);
            const part = slice?.placementId && layers.get(slice.parent);
            box.union(!all && !plate && part && tp.toBed ? placedBox(part, placementOf(tp)) : toolpathBox(tp));
        }
    }
    const fallback = state?.viewBounds ?? state?.bounds;
    if (box.isEmpty() && fallback) box.set(new THREE.Vector3(...fallback.min), new THREE.Vector3(...fallback.max)).applyMatrix4(m);
    return box;
}

// The shown models and toolpath in model coordinates (section caps and the plane are drawn there).
function modelBounds() {
    const box = new THREE.Box3();
    for (const layer of state?.layers ?? []) {
        if (!layerShown(layer)) continue;
        box.expandByPoint(new THREE.Vector3(...layer.info.boundsMm.min));
        box.expandByPoint(new THREE.Vector3(...layer.info.boundsMm.max));
    }
    if (toolpathOnScreen()) {
        box.expandByPoint(new THREE.Vector3(...state.toolpath.bounds.min));
        box.expandByPoint(new THREE.Vector3(...state.toolpath.bounds.max));
    }
    const fallback = state?.viewBounds ?? state?.bounds;
    if (box.isEmpty() && fallback) {
        box.expandByPoint(new THREE.Vector3(...fallback.min));
        box.expandByPoint(new THREE.Vector3(...fallback.max));
    }
    return box;
}

// Place cam so the box fits, looking along -direction at the box center.
function frame(cam, direction, box, aspect) {
    if (box.isEmpty()) return;
    cam.zoom = 1;
    const center = box.getCenter(new THREE.Vector3());
    const d = direction.clone().normalize();
    cam.position.copy(center).addScaledVector(d, 1);
    cam.up.set(0, 0, 1);
    cam.lookAt(center);
    cam.updateMatrixWorld();
    const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
    const tanV = Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2);
    const tanH = tanV * aspect;
    let distance = 0;
    const corner = new THREE.Vector3();
    for (let i = 0; i < 8; i++) {
        corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(center);
        const depth = corner.dot(d);
        distance = Math.max(distance, depth + Math.abs(corner.dot(right)) / tanH, depth + Math.abs(corner.dot(up)) / tanV);
    }
    distance *= 1.08;
    cam.position.copy(center).addScaledVector(d, distance);
    cam.aspect = aspect;
    cam.lookAt(center);
    cam.updateProjectionMatrix();
    return center;
}

function setView(preset, { refitOnly = false, plate = false } = {}) {
    const direction = refitOnly
        ? camera.position.clone().sub(controls.target)
        : new THREE.Vector3(...PRESETS[preset]);
    if (!refitOnly) currentPreset = preset;
    frameView(direction, visibleBounds({ plate }), plate);
}

function frameView(direction, box, plate = false) {
    resize();
    autoFrame = plate ? "plate" : "part";
    const aspect = camera.aspect || 1;
    const height = clearFrame().height;
    const width = splitView() ? halfWidth() : glCanvas.clientWidth - splitInset();
    const center = frame(camera, direction, box, width / height);
    if (center) camera.position.sub(center).multiplyScalar(glCanvas.clientHeight / height).add(center);
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    if (center) controls.target.copy(center);
    controls.update();
    requestRender();
}

// ---------- Layers ----------

function srgb([r, g, b]) {
    return new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);
}

function makeMaterial(layer) {
    if (layer.wireframe) {
        return new THREE.MeshBasicMaterial({ color: srgb(layer.color), wireframe: true, transparent: true, opacity: 0.35, depthWrite: false });
    }
    const transparent = layer.opacity < 1;
    return new THREE.MeshLambertMaterial({
        color: srgb(layer.color),
        side: THREE.DoubleSide,
        transparent,
        opacity: layer.opacity,
        depthWrite: !transparent,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
    });
}

// Interpolate signed distance, not camera-space position: rounding a position per fragment
// can put alternating pixels of one flat face on opposite sides of the plane. Mesh, stencil
// and face highlights must agree. A coincident face belongs to the half containing its solid.
function clipSection(shader) {
    shader.uniforms.sectionEquation = { value: sectionEquation };
    shader.vertexShader = shader.vertexShader
        .replace("#include <clipping_planes_pars_vertex>", "uniform vec4 sectionEquation; varying vec2 vSection;")
        .replace("#include <clipping_planes_vertex>", `
            vSection.x = dot(vec4(position, 1.0), sectionEquation);
            vSection.y = dot(normal, sectionEquation.xyz);
        `);
    shader.fragmentShader = shader.fragmentShader
        .replace("#include <clipping_planes_pars_fragment>", "varying vec2 vSection;")
        .replace("#include <clipping_planes_fragment>", `
            if (vSection.x < 0.0 || (vSection.x == 0.0 && vSection.y > 0.0)) discard;
        `);
}

function stencilPass(geometry, side, op, order) {
    const material = new THREE.MeshBasicMaterial({
        side,
        depthWrite: false,
        depthTest: false,
        colorWrite: false,
        stencilWrite: true,
        stencilFunc: THREE.AlwaysStencilFunc,
        stencilFail: op,
        stencilZFail: op,
        stencilZPass: op,
    });
    material.onBeforeCompile = clipSection;
    const mesh = new THREE.Mesh(geometry, material);
    mesh.renderOrder = order;
    return mesh;
}

function makeStencil(geometry, order = 1) {
    const stencil = new THREE.Group();
    stencil.add(stencilPass(geometry, THREE.BackSide, THREE.IncrementWrapStencilOp, order));
    stencil.add(stencilPass(geometry, THREE.FrontSide, THREE.DecrementWrapStencilOp, order));
    return stencil;
}

async function fetchGeometry(url, label) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Could not fetch ${label} (${response.status})`);
    const positions = new Float32Array(await response.arrayBuffer());
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    return geometry;
}

async function buildLayer(layer, order) {
    const geometry = await fetchGeometry(layer.meshUrl, layer.label);
    const positions = geometry.attributes.position.array;
    const material = makeMaterial(layer);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.renderOrder = 10;
    const group = new THREE.Group();
    group.add(mesh);

    // Stencil cap fills the cut face of opaque, closed meshes (three.js clipping-stencil technique).
    const stencil = makeStencil(geometry, order);
    const capColor = srgb(layer.color).multiplyScalar(0.3);
    const cap = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({
        color: capColor,
        side: THREE.DoubleSide,
        stencilWrite: true,
        stencilRef: 0,
        stencilFunc: THREE.NotEqualStencilFunc,
        stencilFail: THREE.ReplaceStencilOp,
        stencilZFail: THREE.ReplaceStencilOp,
        stencilZPass: THREE.ReplaceStencilOp,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
    }));
    cap.renderOrder = order + 0.1;
    cap.onAfterRender = (r) => r.clearStencil();
    group.add(stencil, cap);

    const outline = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({
        color: srgb(layer.color),
    }));
    outline.renderOrder = 20;
    group.add(outline);
    content.add(group);
    return { id: layer.id, group, mesh, material, stencil, cap, outline, positions, layer };
}

function disposeLayer(entry) {
    entry.shell?.dispose();
    content.remove(entry.group);
    entry.mesh.geometry.dispose();
    entry.material.dispose();
    for (const child of entry.stencil.children) child.material.dispose();
    entry.cap.geometry.dispose();
    entry.cap.material.dispose();
    entry.outline.geometry.dispose();
    entry.outline.material.dispose();
}

function effectiveSection() {
    return localSection ?? state?.section;
}

function sectionNormal(section) {
    return section.plane ? new THREE.Vector3(...section.plane.normal) : AXIS_VECTORS[AXIS_INDEX[section.axis]];
}

function applySection() {
    const section = effectiveSection();
    const enabled = Boolean(section?.enabled && section.position !== null && state?.layers.length);
    const wasCutting = sectionCutting;
    const before = modelPlane.clone();
    const normal = enabled ? sectionNormal(section) : null;
    const distance = enabled ? section.position - (section.plane?.offset ?? 0) : null;
    sectionCutting = enabled;
    const box = modelBounds();
    const size = box.isEmpty() ? 100 : box.getSize(new THREE.Vector3()).length() * 2;
    const center = box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
    if (enabled) {
        const sign = section.keep === "above" ? 1 : -1;
        modelPlane.normal.copy(normal).multiplyScalar(sign);
        modelPlane.constant = -sign * distance;
        sectionEquation.set(...modelPlane.normal, modelPlane.constant);
    }
    setFrame(modelMatrix());
    if (enabled !== wasCutting || (enabled && !before.equals(modelPlane))) renderOverlays();
    for (const entry of layers.values()) {
        const { layer } = entry;
        const shown = layerShown(layer);
        const color = layerRgb(layer);
        const tint = srgb(color);
        const pigment = layer.modelColor && !state.compare;
        // Retain lit surfaces and a distinct cut even for custom black.
        if (pigment) tint.lerp(WHITE, 0.05 * (1 - Math.max(...color)) ** 4);
        entry.material.color.copy(tint);
        entry.outline.material.color.copy(tint);
        if (pigment) entry.outline.material.color.lerp(WHITE, 0.4);
        entry.cap.material.color.copy(tint).multiplyScalar(0.3);
        entry.group.visible = shown;
        const cutting = enabled && layer.cut !== false && layer.group !== "other" && (!overlay || layer.wireframe);
        entry.material.onBeforeCompile = cutting ? clipSection : THREE.Material.prototype.onBeforeCompile;
        entry.material.needsUpdate = true;
        const capped = cutting && shown && !layer.wireframe && layer.opacity >= 1;
        entry.stencil.visible = capped;
        entry.cap.visible = capped;
        if (capped) {
            const position = modelPlane.projectPoint(center, new THREE.Vector3());
            entry.cap.position.copy(position);
            entry.cap.scale.set(size, size, 1);
            entry.cap.quaternion.setFromUnitVectors(AXIS_VECTORS[2], normal);
        }
        const key = cutting ? `${normal.toArray()}:${distance}` : "";
        if (entry.outlineKey !== key) {
            entry.outlineKey = key;
            entry.outline.geometry.dispose();
            const geometry = new THREE.BufferGeometry();
            if (cutting) geometry.setAttribute("position", new THREE.BufferAttribute(cutSegments(entry.positions, normal, distance), 3));
            entry.outline.geometry = geometry;
        }
        entry.outline.visible = cutting && shown;
    }
    // The section cuts models only, so its plane shows only while a model it cuts is on screen.
    const cutsShown = [...layers.values()].some(({ layer }) => layer.group !== "other" && layer.cut !== false && layerShown(layer));
    planeMesh.visible = !overlay;
    updatePlane(enabled && cutsShown && modelOnScreen() ? section : null);
    requestRender();
}

// The section plane: a faint sheet with an outline, sized to the models, and its drag handle.
const planeMaterial = new THREE.MeshBasicMaterial({
    color: 0xd4580a, transparent: true, opacity: 0.07, side: THREE.DoubleSide, depthWrite: false,
    // Resolve depth ties with the coplanar cap without moving the section or its handle.
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2,
});
const planeMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), planeMaterial);
const planeEdge = new THREE.LineLoop(new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3)),
    new THREE.LineBasicMaterial({ color: 0xd4580a, transparent: true, opacity: 0.55 }));
const planeGroup = new THREE.Group();
planeGroup.add(planeMesh, planeEdge);
planeGroup.renderOrder = 50;
planeGroup.visible = false;
modelSpace.add(planeGroup);
function updatePlane(section) {
    const bounds = state?.bounds;
    if (!section || !bounds) {
        planeGroup.visible = false;
        return;
    }
    const k = AXIS_INDEX[section.axis];
    const min = new THREE.Vector3(...bounds.min);
    const max = new THREE.Vector3(...bounds.max);
    const pad = Math.max(1, min.distanceTo(max) * 0.06);
    const center = min.clone().add(max).multiplyScalar(0.5);
    if (section.plane) {
        const normal = sectionNormal(section);
        modelPlane.projectPoint(center, planeGroup.position);
        planeGroup.quaternion.setFromUnitVectors(AXIS_VECTORS[2], normal);
        const size = max.clone().sub(min);
        const span = (axis) => {
            const v = axis.clone().applyQuaternion(planeGroup.quaternion);
            return Math.abs(v.x) * size.x + Math.abs(v.y) * size.y + Math.abs(v.z) * size.z + 2 * pad;
        };
        planeGroup.scale.set(span(AXIS_VECTORS[0]), span(AXIS_VECTORS[1]), 1);
        planeGroup.visible = true;
        return;
    }
    center.setComponent(k, section.position);
    const [u, v] = [0, 1, 2].filter((i) => i !== k);
    const size = max.clone().sub(min);
    planeGroup.position.copy(center);
    planeGroup.rotation.set(0, 0, 0);
    if (k === 0) planeGroup.rotation.y = Math.PI / 2;
    else if (k === 1) planeGroup.rotation.x = Math.PI / 2;
    // The sheet's local x and y map to the two other axes after the rotation above.
    const sx = k === 0 ? size.getComponent(2) : size.getComponent(u);
    const sy = k === 0 ? size.getComponent(1) : k === 1 ? size.getComponent(2) : size.getComponent(v);
    planeGroup.scale.set(sx + 2 * pad, sy + 2 * pad, 1);
    planeGroup.visible = true;
}

function updateGrid() {
    if (grid) {
        scene.remove(grid);
        grid.geometry.dispose();
        grid.material.dispose();
        grid = null;
    }
    // Under everything loaded, as drawn: the bed itself while slices are shown as printed.
    const box = visibleBounds({ all: true });
    if (box.isEmpty()) return;
    const [minX, minY, minZ] = box.min.toArray();
    const [maxX, maxY] = box.max.toArray();
    const span = Math.max(maxX - minX, maxY - minY);
    const step = span > 400 ? 50 : 10;
    const size = Math.ceil((span * 1.4) / step) * step;
    grid = new THREE.GridHelper(size, size / step);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(Math.round((minX + maxX) / 2 / step) * step, Math.round((minY + maxY) / 2 / step) * step, comparePlan()?.kind === "geometry" ? minZ - 0.05 : 0);
    grid.material.transparent = true;
    grid.material.opacity = 0.3;
    grid.material.depthWrite = false;
    scene.add(grid);
    applyTheme();
}

// ---------- Toolpaths ----------

// Served per layer: see beads.js for the packing and how beads are built.
const TRAVEL_COLOR = 0x3b6fd8;
// Layer data kept for quick stepping back and forth; older layers are dropped first.
const TOOLPATH_CACHE_FLOATS = 32e6;
const toolpathData = new Map(); // `${id}:${layer}` -> Float32Array, least recently used first
let toolpathCacheFloats = 0;
// Beads cost about 220 bytes per segment, so a deep window keeps beads for the current layer and the
// nearest layers below up to this many segments; layers past it are drawn as centre lines. Two toolpaths
// drawn side by side share it.
const WINDOW_BEAD_SEGMENTS = 400e3;
// A toolpath overlay is a change map of every layer shown, in the geometry diff's colours: paths in
// both toolpaths neutral, only in B added, only in A removed.
const CHANGE_COLORS = { [CHANGE_BOTH]: [0.55, 0.57, 0.6], [CHANGE_ONLY_A]: SIDE_RGB.a, [CHANGE_ONLY_B]: SIDE_RGB.b };
const changeCss = (role) => `rgb(${CHANGE_COLORS[role].map((v) => Math.round(v * 255)).join(", ")})`;
const CHANGE_CACHE_FLOATS = 16e6;
const changeCache = new Map(); // layer key -> changeMap result, least recently used first
let changeCacheFloats = 0;
let localToolpathLayer = null;

// The shown toolpath (main) and, in an open toolpath comparison, the other side (partner).
function makeSlot() {
    const group = new THREE.Group();
    group.matrixAutoUpdate = false;
    scene.add(group);
    return { group, shown: new Map(), id: null, linesOnlyLayers: 0 };
}
const slots = { main: makeSlot(), partner: makeSlot() };

// A slot draws its slice as printed: served segments are in model coordinates, placed on the bed here.
function placeSlot(slot, tp) {
    slot.group.matrix.copy(placementOf(tp) ?? IDENTITY);
    slot.group.matrixWorldNeedsUpdate = true;
}

async function fetchToolpathLayer(tp, index) {
    const key = `${tp.id}:${index}`;
    let data = toolpathData.get(key);
    if (data) {
        toolpathData.delete(key);
        toolpathData.set(key, data);
        return data;
    }
    const response = await fetch(`toolpath/${tp.id}/${index}`);
    if (!response.ok) throw new Error(`Could not fetch toolpath layer ${index} (${response.status})`);
    data = new Float32Array(await response.arrayBuffer());
    toolpathData.set(key, data);
    toolpathCacheFloats += data.length;
    for (const [k, d] of toolpathData) {
        if (toolpathCacheFloats <= TOOLPATH_CACHE_FLOATS) break;
        if (k === key) continue;
        toolpathData.delete(k);
        toolpathCacheFloats -= d.length;
    }
    return data;
}

function dropToolpathCache(keepIds) {
    for (const [k, d] of toolpathData) {
        if (keepIds.some((id) => id && k.startsWith(`${id}:`))) continue;
        toolpathData.delete(k);
        toolpathCacheFloats -= d.length;
    }
}

function disposeToolpathLayer(slot, entry) {
    slot.group.remove(entry.group);
    for (const child of entry.group.children) {
        child.geometry.dispose();
        child.material.dispose();
    }
}

// Extrusions are nominal 3D beads (see beads.js), lit with smooth normals so they read as rounded
// tubes and neighbouring lines stay distinct in a top view. Layers below the current one are dimmed.
// Travel is a thin line.
function buildToolpathLayer(data, tp, { current, hidden, travel, linesOnly }) {
    const bySlot = tp.view.colorBy === "filament" && !hidden.has(CHANGE_HIDDEN);
    const palette = bySlot ? displayMaterials(tp).map((m) => [m.index, rgb(slotColor(m))]) : tp.roles.map((r) => [r.index, r.color]);
    const colors = new Map(palette.map(([key, color]) => [key, srgb(color).multiplyScalar(current ? 1 : 0.45)]));
    if (!bySlot) for (const [role, color] of Object.entries(CHANGE_COLORS)) colors.set(Number(role), srgb(color));
    const fallback = srgb([0.6, 0.6, 0.6]).multiplyScalar(current ? 1 : 0.45);
    const built = buildBeads(data, {
        up: tp.up ?? [0, 0, 1], hidden, travel, linesOnly,
        hiddenFilaments: new Set(tp.view.hiddenFilaments),
        colorOf: (role, slot) => (colors.get(bySlot ? slot : role) ?? fallback).toArray(),
    });
    const group = new THREE.Group();
    if (built.mesh.index.length) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(built.mesh.position, 3));
        geometry.setAttribute("normal", new THREE.BufferAttribute(built.mesh.normal, 3, true));
        geometry.setAttribute("color", new THREE.BufferAttribute(built.mesh.color, 3, true));
        geometry.setIndex(new THREE.BufferAttribute(built.mesh.index, 1));
        // Draw after the translucent shell (order 2), still depth-tested against solid
        // surfaces and each other. The extrusion colors themselves remain opaque.
        const beads = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({
            vertexColors: true, side: THREE.DoubleSide, transparent: true, forceSinglePass: true, blending: THREE.NoBlending,
            polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
        }));
        beads.renderOrder = 30;
        beads.userData.faceMove = built.faceMove;
        group.add(beads);
    }
    if (built.line.position.length) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(built.line.position, 3));
        geometry.setAttribute("color", new THREE.BufferAttribute(built.line.color, 3, true));
        const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
            vertexColors: true, transparent: true, blending: THREE.NoBlending,
        }));
        lines.renderOrder = 31;
        lines.userData.moves = built.lineMoves;
        group.add(lines);
    }
    if (built.travel.length) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(built.travel, 3));
        const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: TRAVEL_COLOR, transparent: true, opacity: 0.7 }));
        lines.renderOrder = 32;
        lines.userData.moves = built.travelMoves;
        group.add(lines);
    }
    return group;
}

// ---------- The layer rail ----------
// One rail drives what is shown. In a toolpath comparison it runs through the taller print by print
// height, whatever the A/B order (the extension names it in state.rail), and the other side follows.

const comparingToolpaths = () => comparePlan()?.kind === "toolpath" && Boolean(state?.toolpath && state.partner);

function railTp() {
    const key = comparingToolpaths() ? state.rail?.key : null;
    return key && state.partner.key === key ? state.partner : state?.toolpath ?? null;
}

// A toolpath's layer and window at the rail's position: { layer, below, finished }.
function windowOf(tp) {
    const rail = railTp();
    const layer = Math.min(shownLayer(), (rail?.layers.length ?? 1) - 1);
    if (!tp || tp === rail) return { layer, below: shownBelow(), finished: false };
    return followRail(rail.layers, layer, shownBelow(), tp.layers, MAX_BELOW);
}

// Each side of an open toolpath comparison at the rail: layer, print Z, and whether it has finished.
function railSides() {
    if (!comparingToolpaths()) return [];
    const plan = comparePlan();
    return ["a", "b"].map((side) => {
        const tp = state.toolpath.key === plan[side] ? state.toolpath : state.partner;
        const w = windowOf(tp);
        return { side, tp, ...w, z: tp.layers[w.layer][0], top: tp.layers.at(-1)[0] };
    });
}

const sideText = (s) => (s.finished ? `${s.side.toUpperCase()} finished at ${fmt(s.top, 4)} mm`
    : `${s.side.toUpperCase()} layer ${s.layer + 1} of ${s.tp.layers.length}, ${fmt(s.z, 4)} mm`);

// Builds only the layers in a slot's window (current layer and `below` under it); others are released.
// `changes` (layer index -> { key, data }) replaces each layer's data with its change map and names it for the cache.
async function applySlot(slot, tp, { layer, below, finished = false, budget = WINDOW_BEAD_SEGMENTS, changes = null }) {
    if (!tp || tp.id !== slot.id) {
        for (const entry of slot.shown.values()) disposeToolpathLayer(slot, entry);
        slot.shown.clear();
        slot.id = tp?.id ?? null;
        if (!tp) return;
    }
    const from = Math.max(0, layer - below);
    // Segment counts decide which layers fit the bead budget, nearest the current layer first.
    const datas = new Map();
    if (changes) {
        for (let i = from; i <= layer; i++) datas.set(i, changes.get(i).data);
    } else {
        for (let top = layer; top >= from; top -= 8) {
            const batch = [];
            for (let i = top; i > top - 8 && i >= from; i--) batch.push(i);
            const fetched = await Promise.all(batch.map((i) => fetchToolpathLayer(tp, i)));
            if (tp.id !== slot.id) return;
            batch.forEach((i, n) => datas.set(i, fetched[n]));
        }
    }
    const wanted = new Map();
    let segments = 0;
    let linesOnlyLayers = 0;
    const view = state.toolpath?.view ?? tp.view;
    for (let i = layer; i >= from; i--) {
        segments += datas.get(i).length / SEGMENT_FLOATS;
        const linesOnly = i !== layer && segments > budget;
        if (linesOnly) linesOnlyLayers++;
        const changed = changes ? changes.get(i).key : "";
        // A finished print has no current layer: its window is history, dimmed and without travel.
        const current = i === layer && !finished;
        // Travel only on the current layer, so a window stays readable; not in a change map.
        wanted.set(i, { key: `${current}|${view.hidden.join()}|${tp.view.colorBy}|${tp.view.hiddenFilaments.join()}|${view.travel && current && !changed}|${linesOnly}|${changed}`, linesOnly, current });
    }
    for (const [i, entry] of slot.shown) {
        if (wanted.get(i)?.key !== entry.key) {
            disposeToolpathLayer(slot, entry);
            slot.shown.delete(i);
        }
    }
    // Hidden line types are shared by both sides of a comparison.
    const hidden = new Set(tp.roles.filter((r) => view.hidden.includes(r.role)).map((r) => r.index));
    for (const [i, { key, linesOnly, current }] of wanted) {
        if (slot.shown.has(i)) continue;
        const group = buildToolpathLayer(datas.get(i), tp, {
            current, hidden: changes ? new Set([CHANGE_HIDDEN]) : hidden, travel: view.travel && current && !changes, linesOnly });
        slot.group.add(group);
        slot.shown.set(i, { key, group, members: changes?.get(i).members });
    }
    slot.linesOnlyLayers = linesOnlyLayers;
}

// The change map of every layer shown, for each side, cached for stepping back and forth. The window is
// on the rail (the taller print); each of its layers is compared with the other slice's layers at its
// print height (see overlayLayerGroups), so the slices may have different layer schedules, and the rail's
// layers above the other's top compare with nothing. Both are matched on the bed as printed.
async function overlayMaps(rail, other, layer, below) {
    const view = state.toolpath?.view ?? rail.view;
    const hiddenOf = (t) => new Set(t.roles.filter((r) => view.hidden.includes(r.role)).map((r) => r.index));
    const railIsA = rail.key === comparePlan()?.a;
    const groups = overlayWindow(rail.layers, layer, below, other.layers, MAX_BELOW);
    const from = layer + 1 - groups.size;
    const railMaps = new Map();
    const otherMaps = new Map();
    for (let top = layer; top >= from; top -= 8) {
        const batch = [];
        for (let i = top; i > top - 8 && i >= from; i--) batch.push(i);
        await Promise.all(batch.map(async (i) => {
            const members = groups.get(i);
            const key = `${rail.id}:${i}|${other.id}:${members.join(",")}|${view.hidden.join()}|${rail.view.hiddenFilaments.join()}|${other.view.hiddenFilaments.join()}|${railIsA}`;
            let map = changeCache.get(key);
            if (map) {
                changeCache.delete(key);
            } else {
                const [dr, ...dp] = await Promise.all([fetchToolpathLayer(rail, i), ...members.map((p) => fetchToolpathLayer(other, p))]);
                const dother = new Float32Array(dp.reduce((n, d) => n + d.length, 0));
                let at = 0;
                for (const d of dp) {
                    dother.set(d, at);
                    at += d.length;
                }
                const [a, b] = railIsA ? [rail, other] : [other, rail];
                map = changeMap(railIsA ? dr : dother, railIsA ? dother : dr, {
                    hiddenA: hiddenOf(a), hiddenB: hiddenOf(b), toBedA: a.toBed, toBedB: b.toBed,
                    slotsA: new Set(a.view.hiddenFilaments), slotsB: new Set(b.view.hiddenFilaments),
                });
                map.members = dp.map((d, j) => ({ layer: members[j], count: d.length / SEGMENT_FLOATS }));
                changeCacheFloats += map.a.length + map.b.length;
            }
            changeCache.set(key, map);
            railMaps.set(i, { key, data: railIsA ? map.a : map.b });
            otherMaps.set(i, { key, data: railIsA ? map.b : map.a, members: map.members });
        }));
    }
    for (const [k, m] of changeCache) {
        if (changeCacheFloats <= CHANGE_CACHE_FLOATS || changeCache.size <= 1) break;
        changeCache.delete(k);
        changeCacheFloats -= m.a.length + m.b.length;
    }
    return { rail: railMaps, other: otherMaps };
}

async function applyToolpath() {
    const tp = state?.toolpath ?? null;
    const plan = comparePlan();
    const partner = plan?.kind === "toolpath" && plan.mode !== "flip" ? state.partner : null;
    dropToolpathCache([tp?.id, state?.partner?.id]);
    const before = slots.main.linesOnlyLayers;
    placeSlot(slots.main, tp);
    placeSlot(slots.partner, partner);
    // Side by side and Overlay draw two windows, so each gets half the bead budget.
    const budget = partner ? WINDOW_BEAD_SEGMENTS / 2 : WINDOW_BEAD_SEGMENTS;
    if (partner && plan.mode === "overlay") {
        // Both are drawn on the rail's window, each layer with the rail layer it was compared with.
        const rail = railTp();
        const other = rail === tp ? partner : tp;
        const layer = Math.min(shownLayer(), rail.layers.length - 1);
        const maps = await overlayMaps(rail, other, layer, shownBelow());
        if (tp.id !== state?.toolpath?.id) return;
        const changes = (t) => (t === rail ? maps.rail : maps.other);
        const below = maps.rail.size - 1;
        await applySlot(slots.main, tp, { layer, below, budget, changes: changes(tp) });
        await applySlot(slots.partner, partner, { layer, below, budget, changes: changes(partner) });
    } else {
        await applySlot(slots.main, tp, { ...windowOf(tp), budget });
        if (partner) await applySlot(slots.partner, partner, { ...windowOf(partner), budget });
        else await applySlot(slots.partner, null, { layer: 0, below: 0 });
    }
    applyVisibility();
    if (slots.main.linesOnlyLayers !== before) renderToolpathPanel();
    requestRender();
}

// ---------- State ----------

let frameKind = null;
let gridKey = "";

async function applyState(next, local = false) {
    const previous = state;
    const navigate = next.navigation.version !== previous?.navigation.version;
    const linked = navigate && next.navigation.linked;
    const returning = navigate && next.navigation.thread;
    if (linked && previous) rememberThread(next.navigation.returnTo);
    const resume = returning && threadReturns.get(threadKey(returning));
    const focusedColor = document.activeElement.closest(".color-trigger")?.dataset.layer;
    state = next;
    if (next.compare?.id !== previous?.compare?.id || inspectionTrail.some(({ id, target }) =>
        !collectionOf(id, next) || !collectionOf(target, next))) inspectionTrail = [];
    nameCatalogue();
    const measuring = previous && navigate && next.navigation.measuring;
    if (measuring || (navigate && next.navigation.measured)) {
        setTool(null, { keepComposer: true });
        if (measuring && pendingMeasure?.version === measuring) setTool(pendingMeasure.name);
    }
    if (navigate) pendingMeasure = null;
    selectedFinding = next.navigation.selected;
    const panel = navigate && (resume?.panel ?? next.navigation.panel);
    const incomingCreation = previous && !local && next.navigation.created;
    if (navigate && !incomingCreation) {
        if (panel?.review) {
            reviewDetail = panel.review.detail;
            browseAll = panel.review.all;
        } else if (linked && !selectedFinding) {
            reviewDetail = next.annotations.find((a) => a.itemId === next.navigation.returnTo?.itemId)?.id;
        } else {
            if (!reviewDetail && previous) rememberList();
            reviewDetail = selectedFinding;
        }
        openThread = returning?.itemId ?? next.annotations.find((a) => a.id === reviewDetail)?.itemId;
    }
    if (resume) {
        threadReturns.delete(threadKey(returning));
        for (const key of Object.keys(filters)) delete filters[key];
        Object.assign(filters, resume.filters);
        $("review-query").value = resume.query;
        listPosition = resume.listPosition;
        expandedChecks.clear();
        for (const key of resume.checks) expandedChecks.add(key);
        showFilters(resume.filterOpen);
        collapsedFeatures.clear();
        for (const key of resume.collapsed) collapsedFeatures.add(key);
        if (tool !== resume.tool) setTool(resume.tool, { keepComposer: true });
    }
    // Open new links once. Later redraws and filters respect a closed group.
    if (!panel && next.annotations.some((a) => a.measurementId)) {
        const known = new Set(previous?.annotations.map((a) => a.id));
        for (const a of next.annotations) if (a.measurementId && !known.has(a.id)) expanded.add(a.measurementId);
    }
    if (measuring || (navigate && next.navigation.measured && panel?.tab === "review" && next.navigation.returnTo)) {
        inspectVisible(false);
        if (narrow.matches) setDrawer(false);
    } else if (panel) {
        inspectionTrail = [];
        expanded.clear();
        for (const id of panel.expanded) expanded.add(id);
        const restored = restorePanel(panel, next);
        Object.assign(selected, restored.selected);
        showTab(restored.tab, false);
        if (narrow.matches) setDrawer(panel.drawer);
    } else if (linked && !selectedFinding) {
        inspectVisible(false);
        if (narrow.matches) setDrawer(true);
    } else if (returning || (navigate && selectedFinding && !next.navigation.created && !next.navigation.back)) {
        const parent = next.annotations.find((a) => a.id === selectedFinding)?.measurementId;
        if (parent) expanded.add(parent);
        showTab("review", false);
        if (narrow.matches) setDrawer(Boolean(previous && (returning || openThread)));
    } else if (!previous || (activeTab !== "review" && (local || !visibleSubject(previous)) && selected[activeTab] === visibleSubject(previous)
        && visibleSubject(next) !== visibleSubject(previous) && !incomingCreation)) {
        inspectVisible(false);
    }
    if (next.placement && (next.placement.version !== previous?.placement?.version || next.placement.id !== previous?.placement?.id)) {
        expandedVersions.add(next.placement.version);
    }
    const switched = next.placement?.id !== previous?.placement?.id || next.toolpath?.key !== previous?.toolpath?.key || next.compare?.id !== previous?.compare?.id;
    if (previous && (switched || navigate && !next.navigation.created || JSON.stringify(next.placement?.toBed) !== JSON.stringify(previous.placement?.toBed))
        && !measuring && measureOpen) setTool(null);
    if (switched || navigate || !next.toolpath?.view.visible || sliceById(next.toolpath.key)?.modifiers?.[0]?.hidden) {
        modifierHover = false;
        glCanvas.style.cursor = "";
    }
    if (switched || navigate || !next.section?.enabled || next.section.axis !== previous?.section?.axis ||
        next.section.keep !== previous?.section?.keep || next.layerLink?.linked) {
        stopPlaneDrag();
        localSection = null;
    } else if (!planeDrag && !slider.matches(":active")) localSection = null;
    const wanted = new Set(next.layers.map((layer) => layer.id));
    if (snapCheck && (navigate || switched || !wanted.has(snapCheck.input.from.layer))) clearSnapCheck();
    if (overlay && (!comparePlan()?.c.material || next.layers.some((l) => !layers.has(l.id)))) {
        overlay.dispose();
        overlay = null;
    }
    for (const [id, entry] of layers) {
        if (!wanted.has(id)) {
            disposeLayer(entry);
            layers.delete(id);
        }
    }
    let added = false;
    for (const [index, layer] of next.layers.entries()) {
        const existing = layers.get(layer.id);
        if (existing) {
            existing.layer = layer;
            continue;
        }
        showMessage(`Loading ${layer.label}...`);
        try {
            layers.set(layer.id, await buildLayer(layer, index + 1));
        } catch (error) {
            showMessage(error.message, true);
            throw error;
        }
        added = true;
    }
    await prepareOverlay();
    localToolpathLayer = null;
    localBelow = null;
    await applyToolpath();
    // Switching the order of a geometry pair keeps the same camera and cut.
    const plan = comparePlan();
    const kind = plan?.kind === "geometry" ? [plan.a, plan.b].sort().join(":")
        : next.compare?.id ?? modelMatrix().elements.map((v) => v.toFixed(7)).join();
    const reframe = frameKind !== null && (kind !== frameKind || (next.compare?.mode === "side") !== (previous?.compare?.mode === "side"));
    frameKind = kind;
    setFrame(modelMatrix());
    const box = visibleBounds({ all: true });
    const key = box.isEmpty() ? "" : [...box.min.toArray(), ...box.max.toArray()].map((v) => v.toFixed(3)).join();
    if (added || !previous || reframe || key !== gridKey) updateGrid();
    gridKey = key;
    applySection();
    renderOverlays();
    renderPanels();
    if (pendingSelect && collectionOf(pendingSelect, next)) selectObject(pendingSelect);
    placeColor();
    if (focusedColor && document.activeElement === document.body) colorButton(focusedColor)?.focus({ preventScroll: true });
    if (panel) {
        currentPanel().scrollTop = activeTab === panel.tab ? panel.scroll : 0;
        scrollPending = false;
    } else if (navigate && selectedFinding && !next.navigation.created) {
        $("panel-review").scrollTop = 0;
        if (previous && !linked && activeTab === "review") $(`finding-${selectedFinding}`)?.focus({ preventScroll: true });
    }
    if (resume) {
        const field = $(`reply-${returning.itemId}`);
        ($(resume.focus) ?? field)?.focus({ preventScroll: true });
        if (field && resume.selection) {
            field.setSelectionRange(...resume.selection);
            field.scrollTop = resume.scroll;
        }
    } else if (measuring || (linked && previous)) $("review-back").focus({ preventScroll: true });
    else if (navigate && next.navigation.measured) $("measure").focus({ preventScroll: true });
    let fitted = false;
    if ((next.layers.length || next.toolpath) && (next.view.version !== appliedViewVersion || appliedVersion < 0)) {
        appliedViewVersion = next.view.version;
        currentPreset = next.view.preset;
        // A move made in this view was applied when it was clicked.
        if (next.view.origin !== viewId || appliedVersion < 0) {
            if (measuring) {
                frameView(new THREE.Vector3(...next.view.camera.direction), visibleBounds());
                fitted = true;
            } else if (next.view.camera) {
                restoreCamera(next.view.camera);
                // Adapt an initial whole-part overview to the available panes. Never re-fit a
                // working camera on updates, or an explicit close-up or Back within this viewer.
                if (!previous && plan && !next.navigation.measuring) {
                    const box = visibleBounds();
                    const span = box.getSize(new THREE.Vector3()).length();
                    const extent = 2 * next.view.camera.distance * Math.tan(THREE.MathUtils.degToRad(camera.getEffectiveFOV() / 2));
                    if (extent >= span && box.containsPoint(controls.target)) {
                        setView(currentPreset, { refitOnly: true });
                        fitted = true;
                    }
                }
            } else {
                setView(next.view.preset);
                fitted = true;
            }
        }
    } else if (reframe) {
        setView(currentPreset, { refitOnly: true });
        fitted = true;
    }
    appliedVersion = next.version;
    if (fitted) checkpoint();
    showMessage(next.error, Boolean(next.error));
}

function showMessage(text, isError = false) {
    const box = $("message");
    box.hidden = !text;
    box.textContent = text || "";
    box.classList.toggle("error", isError);
}

// Angles read "49.6°"; reviews saved earlier wrote "49.6 deg".
const degrees = (text) => String(text ?? "").replace(/(\d) deg\b/g, "$1°");

function fmt(value, digits = 2) {
    return Number.isFinite(value) ? Number(value.toFixed(digits)).toString() : String(value);
}

const pathLength = (mm) => `${mm >= 1000 ? Math.round(mm).toLocaleString() : fmt(mm)} mm`;

// ---------- Icons ----------

const SVG_NS = "http://www.w3.org/2000/svg";
const ICONS = {
    back: "M7 3 2 8l5 5M2 8h12",
    menu: "M2.5 4h11M2.5 8h11M2.5 12h11",
    close: "M4 4l8 8M12 4l-8 8",
    fit: "M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4",
    view: "M8 1.5l5.5 3v7L8 14.5l-5.5-3v-7zM2.5 4.5L8 7.5l5.5-3M8 7.5v7",
    distance: "M1.5 11.5l10-10 3 3-10 10zM4.5 8.5l1.5 1.5M6.5 6.5l1 1M8.5 4.5l1.5 1.5",
    angle: "M2 13.5h12M2 13.5L10.5 3M7 13.5a5 5 0 0 0-1.7-3.8",
    circle: "M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11zM8 6.8v2.4M6.8 8h2.4",
    thickness: "M3 2v12M13 2v12M5.5 8h5M5.5 8L7 6.5M5.5 8L7 9.5M10.5 8L9 6.5M10.5 8L9 9.5",
    section: "M2.5 5.5L8 2.5l5.5 3v5L8 13.5l-5.5-3zM1 8.5h14M2.5 8.5l5.5 3 5.5-3",
    kindToolpath: "M2 3.5h12L2 8h12L2 12.5h12",
    profile: "M2 4h3m3 0h6M2 12h6m3 0h3M5 2v4h3V2zM8 10v4h3v-4z",
    heightRange: "M1.5 4L8 1.5 14.5 4 8 6.5ZM1.5 12L8 9.5 14.5 12 8 14.5Z",
    sphere: "M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11zM2.5 8c1.6 2.1 9.4 2.1 11 0",
    mesh: "M2.5 5.5L7.5 1.5l6 3-1 7.5-6.5 2.5-4-4.5zM7.5 1.5L7 8.5l6.5-4M7 8.5l5.5 3.5M7 8.5l-.5 5.5M7 8.5L2.5 5.5M7 8.5l-5 1.5",
    kindGeometry: "M2.5 6.5h7v7h-7zM6.5 2.5h7v7h-7z",
    note: "M8 14.5s4.5-4.2 4.5-8a4.5 4.5 0 0 0-9 0c0 3.8 4.5 8 4.5 8zM8 5v3",
    reply: "M6 3 1.5 7.5 6 12M2 7.5h6c4 0 6 2 6 6",
    finding: "M8 1.5l7 12H1zM8 5.8v3.1M8 11v.1",
    decision: "M8 1l7 7-7 7-7-7zM6.4 6.4a1.6 1.6 0 1 1 2.3 1.4c-.5.25-.7.5-.7 1M8 11v.1",
    eye: "M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z",
    eyeOff: "M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM2.5 2.5l11 11",
    up: "M4 10l4-4 4 4",
    down: "M4 6l4 4 4-4",
    right: "M6 4l4 4-4 4",
    trash: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9",
    check: "M3 8.5l3 3 7-7",
    link: "M6.5 9.5l3-3M7 4.5l1.2-1.2a2.8 2.8 0 0 1 4 4L11 8.5M9 11.5l-1.2 1.2a2.8 2.8 0 0 1-4-4L5 7.5",
    unlink: "M8 3.5l1.2-1.2a2.8 2.8 0 0 1 4 4L12 7.5M8 12.5l-1.2 1.2a2.8 2.8 0 0 1-4-4L4 8.5",
    keepBelow: "M2.5 3.5h11M8 6v7M5 10l3 3 3-3",
    keepAbove: "M2.5 12.5h11M8 10V3M5 6l3-3 3 3",
    keepMinus: "M12.5 2.5v11M10 8H3M6 5L3 8l3 3",
    keepPlus: "M3.5 2.5v11M6 8h7M10 5l3 3-3 3",
};

function icon(name) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("class", "i");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", ICONS[name]);
    svg.append(path);
    return svg;
}

function iconButton(name, label, onClick, props = {}) {
    const button = el("button", { type: "button", "aria-label": label, title: label, ...props });
    button.append(icon(name));
    button.addEventListener("click", (event) => {
        event.stopPropagation();
        onClick(event);
    });
    return button;
}

// Toolbar buttons get an icon; their text stays as the accessible name and hides on narrow panels.
function decorate(button, name) {
    const text = button.textContent.trim();
    button.setAttribute("aria-label", text);
    button.replaceChildren(icon(name), el("span", { class: "btn-label", text }));
}
decorate($("fit"), "fit");
decorate($("view-button"), "view");
decorate($("measure"), "distance");
for (const button of document.querySelectorAll(".toolbar [data-tool]")) decorate(button, button.dataset.tool);
for (const id of ["layer-up", "layer-down"]) $(id).append(icon(id === "layer-up" ? "up" : "down"));

// View menu items show a small cube (oblique, front face toward you) with the face you'll look at filled.
const CUBE_FACES = {
    top: "M2 5L5 2H14L11 5Z",
    front: "M2 5H11V14H2Z",
    back: "M5 2H14V11H5Z",
    left: "M2 5L5 2V11L2 14Z",
    right: "M11 5L14 2V11L11 14Z",
};
function faceIcon(face) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("class", "i cube");
    svg.setAttribute("aria-hidden", "true");
    const path = (d, cls) => {
        const p = document.createElementNS(SVG_NS, "path");
        p.setAttribute("d", d);
        if (cls) p.setAttribute("class", cls);
        svg.append(p);
    };
    if (CUBE_FACES[face]) path(CUBE_FACES[face], "face");
    path("M5 11L2 14M5 11H14M5 11V2", "hidden");
    path("M2 5H11V14H2ZM2 5L5 2H14L11 5M14 2V11L11 14");
    return svg;
}
for (const item of document.querySelectorAll("#view-menu [data-camera]")) item.prepend(faceIcon(item.dataset.camera));

// The section's keep-side buttons show the kept half filled: below/above for Z, − (left) / + (right) for X and Y.
const KEEP_HALVES = {
    z: { below: "M2.5 8H13.5V13.5H2.5Z", above: "M2.5 2.5H13.5V8H2.5Z", cut: "M1 8H15" },
    side: { below: "M2.5 2.5H8V13.5H2.5Z", above: "M8 2.5H13.5V13.5H8Z", cut: "M8 1V15" },
};
function keepIcon(axis, keep) {
    const shape = KEEP_HALVES[axis === "z" ? "z" : "side"];
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("class", "i keep");
    svg.setAttribute("aria-hidden", "true");
    for (const [d, cls] of [[shape[keep], "face"], ["M2.5 2.5H13.5V13.5H2.5Z", "hidden"], [shape.cut, "cut"]]) {
        const p = document.createElementNS(SVG_NS, "path");
        p.setAttribute("d", d);
        p.setAttribute("class", cls);
        svg.append(p);
    }
    return svg;
}
const keepName = (axis, keep) => (axis === "z" ? `Keep ${keep}` : `Keep ${keep === "below" ? "−" : "+"}${axis.toUpperCase()} side`);

// ---------- Panel state ----------

// The route is Review or one of Inspect's collections, using the saved panel keys.
const selected = { scene: null, profiles: null, compare: null };
let activeTab = "scene";
const destination = (route) => route === "review" ? "review" : "inspect";
const currentPanel = () => $(activeTab === "review" ? "panel-review" : "inspect-content");
const listScroll = {}, drillScroll = {};
let scrollPending = false;
const expandedVersions = new Set();
const expanded = new Set();
let localBelow = null;

const titleCase = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const roleName = (role) => titleCase(role.replaceAll("_", " "));
const KIND_NAMES = { toolpath: "Toolpath", geometry: "Geometry" };

function colorCss(color) {
    return `#${srgb(color).getHexString(THREE.SRGBColorSpace)}`;
}

function shortDuration(seconds) {
    if (seconds > 0 && seconds < 1) return "<1s";
    const s = Math.round(seconds);
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
    if (h) return `${h}h ${m}m`;
    return m ? `${m}m ${s % 60}s` : `${s}s`;
}

const estimateFormat = { s: shortDuration, g: gramsText, mm: filamentText };

function figure([cls, label, entry, format, unit]) {
    const present = Number.isFinite(entry?.value);
    const source = present ? `${entry.value} ${unit} · ${entry.source}` : entry?.reason ?? "Unavailable";
    return { class: cls, title: `${label}: ${source}`, text: present ? format(entry.value) : "" };
}

function distinctNames(items, labelFor, fields, id) {
    const names = new Map();
    for (const [label, group] of Map.groupBy(items, labelFor)) {
        const field = [...fields, id].find((get) => group.every(get) && new Set(group.map(get)).size === group.length);
        for (const item of group) names.set(item, group.length === 1 ? label : `${label} · ${field ? field(item) : item.id ?? item.profileId}`);
    }
    return names;
}

const profileById = (id) => state.sliceProfiles.find((p) => p.profileId === id);
const regionsOf = () => state?.regions ?? [];
const regionById = (id) => regionsOf().find((r) => r.regionId === id) ?? null;
const engineName = (p) => p.engine === "orca" ? "OrcaSlicer" : "Bambu Studio";
const profileCaption = (p) => [p.machine.replace(/ nozzle$/, ""), p.process, ...p.filaments]
    .map((name) => name.split("@")[0].trim() || name).join(" · ");
const recipeFields = [(p) => p.machine, (p) => p.process, (p) => p.filaments?.join(", "), engineName];
let profileNames, sliceNames;
function nameCatalogue() {
    profileNames = distinctNames(state.sliceProfiles, (p) => p.label, recipeFields, (p) => p.profileId.slice(8, 15));
    const name = (s) => {
        if (s.origin === "re-slice") return "Re-slice";
        const profile = profileNames.get(profileById(s.profileId));
        if (!profile) return s.settingsLabel === "Default" ? s.inputs?.process ?? "Preset not recorded" : s.settingsLabel ?? s.label;
        return [profile, s.inputs?.region, s.inputs?.local].filter(Boolean).join(" · ");
    };
    sliceNames = distinctNames(state.slices, name, [(s) => inputVersion(s, s.inputs), (s) => slicePlacement(s)?.label ?? s.inputs?.placement,
        (s) => s.engine, (s) => s.inputs?.printer, (s) => s.inputs?.process, (s) => s.inputs?.filaments?.join(", "), (s) => s.mask], (s) => s.id.slice(-7));
}

function facts(rows) {
    const dl = el("dl", { class: "facts" });
    for (const row of rows) {
        if (!row) continue;
        const [term, value, extra = {}] = row;
        const dd = value instanceof Node ? el("dd", {}, value) : el("dd", { text: value });
        if (extra.cls) dd.className = extra.cls;
        if (extra.title) dd.title = extra.title;
        if (extra.describe) dd.setAttribute("aria-description", extra.title);
        dl.append(el("dt", {}, term), dd);
    }
    return dl;
}

// A section heading with the one source its facts come from.
const SOURCES = {
    stl: ["STL", "Computed from the mesh"], gcode: ["G-code", "Read from the toolpath's G-code"], estimate: ["Slicer estimate", "Reported by the slicer"],
    report: ["Report", "Quoted from the saved report"], diff: ["Diff report", "Quoted verbatim from the diff tool"],
};
function heading(text, source) {
    if (!source) return el("h3", { text });
    const [label, title] = SOURCES[source];
    return el("div", { class: "sec-head" }, el("h3", { text }), el("span", { class: "src", title, text: label }));
}

const versionsOf = () => state?.layers.filter((l) => l.group === "version") ?? [];
const baseModel = () => versionsOf()[0] ?? null;
const otherModels = () => state?.layers.filter((l) => l.group === "other") ?? [];
const sliceById = (id) => state?.slices?.find((s) => s.id === id) ?? null;
const comparisonById = (id) => state?.comparisons?.find((c) => c.id === id) ?? null;

// How a version reads in lists: its git ref, the pinned baseline, the working tree, or its file name.
function versionLabel(layer) {
    if (!layer) return "?";
    if (layer.versionName) return layer.versionName;
    const src = layer.info.source;
    if (src.kind === "git") return `${src.ref}${src.commit ? ` (${src.commit.slice(0, 7)})` : ""}`;
    if (src.kind === "pinned") return "Pinned baseline";
    const base = baseModel();
    if (base && base !== layer && src.path !== base.info.source.path) return String(src.path).split("/").pop();
    if (layer.role === "baseline" || layer.role === "candidate") return titleCase(layer.role);
    return "Working tree";
}

function versionName(layer) {
    const label = versionLabel(layer);
    const peers = versionsOf().filter((v) => versionLabel(v) === label);
    if (!layer || peers.length < 2) return label;
    const source = layer.info.source;
    const same = peers.filter((v) => v.info.source.sha256 === source.sha256);
    const suffix = same.length > 1 ? ` · ${same.indexOf(layer) + 1}` : "";
    const length = Math.max(...peers.map((v) => shortHash(source, v.info.source).length));
    return `${label} · ${source.sha256.slice(0, length)}${suffix}`;
}

const slicePlacement = (sl) => state.placements?.find((p) => p.id === sl.placementId && p.version === sl.parent);

function inputVersion(sl, inputs) {
    const version = versionsOf().find((v) => v.id === sl?.modelId && v.info.source.sha256 === inputs?.sha256);
    return version ? versionName(version) : inputs?.version;
}

function sliceSource(sl) {
    const i = sl.inputs;
    return [sliceNames.get(sl), inputVersion(sl, i), slicePlacement(sl)?.label ?? i?.placement, i?.engine ?? sl.engine].filter(Boolean).join(" · ");
}

function geometryVersion(c, side) {
    const layer = layers.get(c[side])?.layer;
    return layer ? versionName(layer) : c.labels?.[side] ?? "?";
}

function sideOption(c, side) {
    if (c.id !== state.compare?.id) return;
    const layer = layers.get(c[side])?.layer;
    const binding = sliceById(c[side])?.binding;
    const question = state.annotations.find((a) => a.id === selectedFinding && a.comparisonId === c.id);
    return question?.decision?.options.find((o) => o.version
        ? o.version.source === layer?.sourceKey && o.version.sha256 === layer.info.source.sha256
        : o.toolpath.key === c[side] && o.toolpath.sha256 === binding?.gcode
            && (!o.toolpath.jobSha256 || o.toolpath.jobSha256 === binding.job));
}

function sideName(c, side) {
    const option = sideOption(c, side);
    if (option) return option.role.toLowerCase() === side ? option.name : `${option.role}: ${option.name}`;
    if (c.detail?.origin === "re-slice" && side === "b") return "Re-slice";
    if (c.kind === "geometry") {
        const name = geometryVersion(c, side), other = side === "a" ? "b" : "a";
        return name === geometryVersion(c, other) ? `${name} · ${shortHash(c.sides[side], c.sides[other])}` : name;
    }
    return sliceNames.get(sliceById(c[side])) ?? c.labels[side];
}
const comparisonName = (c) => `${sideName(c, "a")} → ${sideName(c, "b")}`;

// Two masks named alike are told apart by their short SHA-256, as in the toolpath names.
function modifierTitle(c, slice) {
    const m = slice?.modifiers?.[0];
    if (!m) return null;
    const other = sliceById(slice.id === c.a ? c.b : c.a);
    return other?.modifiers?.[0]?.title === m.title && slice.mask && other.mask && other.mask !== slice.mask ? `${m.title} · ${slice.mask}` : m.title;
}
const comparisonTitle = (c) => `${comparisonName(c)} · ${KIND_NAMES[c.kind]} · ${comparisonMeta(c)}`;

// Measurements and notes keep the number they were given when made, in the list and on screen.
function pinNo(id) {
    const all = [...(state?.measurements ?? []), ...(state?.annotations ?? [])];
    const item = all.find((x) => x.id === id);
    return item?.no ?? all.indexOf(item) + 1;
}
// A note made in a comparison pins only while that comparison is open.
// During a comparison only its own findings pin; the model's measurements and notes wait until it closes.
function analysisLayer(a) {
    if (a.analysis.sliceKey) {
        const parent = sliceById(a.analysis.sliceKey)?.parent;
        return state.layers.find((l) => l.id === parent && l.info.source.sha256 === a.analysis.modelHash);
    }
    const matching = state.layers.filter((l) => l.group !== "diff" && l.info.source.sha256 === a.analysis.inputHash);
    return matching.find((l) => layerShown(l)) ?? matching[0];
}

function findingPath(a) {
    if (a?.analysis?.rule === "export.extrusion") return replayPaths(a)[0]?.tp;
    const key = a?.analysis?.sliceKey;
    if (!key || !toolpathOnScreen() || sliceById(key)?.featureSurvival?.inputHash !== a.analysis.inputHash) return null;
    if (state.toolpath.key === key) return state.toolpath;
    return comparePlan()?.mode !== "flip" && state.partner?.key === key ? state.partner : null;
}

function replayPaths(a) {
    const plan = comparePlan();
    if (!toolpathOnScreen() || a.comparisonId !== plan?.id || plan?.c.detail?.inputHash !== a.analysis.inputHash) return [];
    const paths = [];
    for (const tp of [state.toolpath, plan.mode !== "flip" && state.partner]) {
        if (!tp) continue;
        const side = tp.key === plan.a ? "a" : "b";
        const witness = a.analysis.location.sides[side];
        if (!witness || (plan.mode === "overlay" && paths.some((p) => p.witness.at.every((v, i) => v === witness.at[i])))) continue;
        paths.push({ tp, witness, half: splitView() ? Number(side === "b") : undefined });
    }
    return paths;
}

function selectedPair() {
    return comparePlan()?.c.findingChanges?.remaining.find((p) => p.a === selectedFinding || p.b === selectedFinding);
}

function pinShown(a) {
    if (!a.position || (!revealed(a) && (a.status !== "open" || a.visible === false))) return false;
    if (a.analysis?.rule === "export.extrusion") return Boolean(findingPath(a));
    if (a.analysis?.sliceKey) {
        const tp = findingPath(a);
        if (!tp) return false;
        const { layer, finished } = windowOf(tp);
        const [lo, hi] = a.analysis.location.layerRange;
        if (finished || layer < lo || layer > hi) return false;
        if (!state.compare) return true;
        const pair = selectedPair();
        return a.id === selectedFinding || (splitView() && (pair?.a === a.id || pair?.b === a.id));
    }
    if (!a.analysis) {
        if ((a.comparisonId ?? null) !== (state.compare?.id ?? null)) return false;
        return !a.measurementId || !state.compare || onFlipSide(a.view);
    }
    const layer = analysisLayer(a);
    const plan = comparePlan();
    if (!plan) return layer?.visible;
    return a.id === selectedFinding && plan.kind === "geometry" && layer && [plan.a, plan.b].includes(layer.id)
        && (plan.mode !== "flip" || plan[plan.showing] === layer.id);
}
// The finding picked in the Review list or on screen: its pin shows its text and its features stay lit.
let selectedFinding = null;
const revealed = (item) => state.navigation.reveal && item.id === selectedFinding;
function onFlipSide(view) {
    const plan = comparePlan();
    if (plan?.mode !== "flip" || plan.kind !== "geometry" || !view) return false;
    const side = state.layers.find((l) => l.id === plan[plan.showing]);
    if (!side) return false;
    return view.compare ? view.compare[view.compare.showing] === side.info.source.sha256
        : view.models.some((l) => l.visible && l.source === side.sourceKey);
}

function panelPosition() {
    return { tab: activeTab, drawer: document.body.classList.contains("drawer-open"),
        review: { detail: reviewDetail, all: browseAll },
        scroll: currentPanel().scrollTop, expanded: [...expanded], selected: { ...selected } };
}

function selectFinding(id) {
    const entry = state.annotations.find((a) => a.id === id) ?? state.measurements.find((m) => m.id === id);
    if (!entry) return showToast("This Review item is unavailable.", true);
    const panel = panelPosition();
    // Re-selecting the same pin at the same camera causes no scene update.
    if (id === selectedFinding) {
        if (!reviewDetail) rememberList();
        reviewDetail = id;
        openThread = state.annotations.find((a) => a.id === id)?.itemId;
        if (entry.measurementId) expanded.add(entry.measurementId);
        showTab("review");
        renderReview();
        $("panel-review").scrollTop = 0;
        $(`finding-${id}`)?.focus({ preventScroll: true });
    }
    postAction({ kind: "select_review_item", itemId: entry.itemId, panel }).catch((error) => showToast(error.message, true));
}

// An object this view just made is selected once the state that lists it arrives.
let pendingSelect = null;
// Local links preserve the inspector, independently of the viewer's Review and measurement history.
let inspectionTrail = [];
const expandedSections = () => [...$("inspector").querySelectorAll("details[open][data-section]")].map((d) => d.dataset.section);

function inspectVisible(render) {
    inspectionTrail = [];
    const id = visibleSubject(state);
    const key = collectionOf(id, state) ?? "scene";
    if (id !== selected[key]) drillScroll[key] = 0;
    selected[key] = id;
    showTab(key, render);
    if (!render) scrollPending = true;
}

function selectObject(id, trail = []) {
    const pair = comparisonById(trail.at(-1)?.id);
    const tab = pair ? "compare" : collectionOf(id, state);
    pendingSelect = tab ? null : id;
    if (!tab) return;
    inspectionTrail = trail;
    const region = regionById(id) ?? regionById(selected.scene);
    if (activeTab === tab && !selected[tab]) listScroll[tab] = currentPanel().scrollTop;
    selected[tab] = pair?.id ?? id;
    drillScroll[tab] = 0;
    showTab(tab, false);
    renderObjects();
    renderSectionCard();
    if (region) renderOverlays();
    currentPanel().scrollTop = 0;
    $("inspector-title").focus({ preventScroll: true });
    scrollPending = false;
}

function backToInspector(index) {
    const { id, focus, scroll, sections } = inspectionTrail[index];
    selectObject(id, inspectionTrail.slice(0, index));
    for (const detail of $("inspector").querySelectorAll("details[data-section]")) detail.open = sections.includes(detail.dataset.section);
    currentPanel().scrollTop = scroll;
    const link = [...$("inspector").querySelectorAll("[data-inspector-action]")].find((b) => b.dataset.inspectorAction === focus);
    link?.focus({ preventScroll: true });
}

decorate($("collection-back"), "back");
$("collection-back").addEventListener("click", () => {
    if (inspectionTrail.length) backToInspector(inspectionTrail.length - 1);
    else browseCollection(activeTab, true);
});

function browseCollection(tab, returnToRow = false) {
    pendingSelect = null;
    inspectionTrail = [];
    if (tab === activeTab && !selected[tab]) return;
    const id = selected[tab];
    const region = tab === "scene" && regionById(id);
    const slice = sliceById(id);
    if (returnToRow && slice?.parent && slice.placementId) expandedVersions.add(slice.parent);
    if (returnToRow && region) regionsCollapsed = false;
    showTab(tab, false);
    selected[tab] = null;
    renderObjects();
    renderSectionCard();
    if (region) renderOverlays();
    currentPanel().scrollTop = listScroll[tab] ?? 0;
    scrollPending = false;
    if (!returnToRow) return;
    const row = [...$("tree").querySelectorAll(".row-item")].find((row) => row.dataset.id === id);
    const target = row?.querySelector(".select") ?? $("tree");
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest" });
}

// ---------- Top bar and panels ----------

function renderPanels() {
    $("title").textContent = state.title;
    document.title = state.title;
    Object.assign(selected, pruneSelection(selected, state));
    renderObjects();
    if (scrollPending) restoreScroll(activeTab);
    renderReview();
    renderToolbar();
    renderToolpathOverlays();
    renderCompareBar();
    renderSectionCard();
    renderPop();
}

const MEASURE_TOOLS = new Set(["distance", "angle", "circle", "thickness"]);

function renderToolbar() {
    const available = Boolean(state.layers.length || state.toolpath);
    const back = $("review-back");
    back.hidden = !state.navigation.canGoBack;
    const no = state.navigation.returnTo?.no;
    const source = state.navigation.returnSource;
    const label = source ? `Back to ${source}` : no ? `Back to #${no}` : "Previous view";
    back.title = label;
    back.setAttribute("aria-label", label);
    back.querySelector(".btn-label").textContent = label;
    back.querySelector(".back-number").textContent = source || (no ? `#${no}` : "");
    $("fit-plate").hidden = !toolpathOnScreen();
    $("render-style").hidden = !modelSurfaces().length;
    for (const [i, button] of [...$("render-style").children].entries()) {
        const checked = i === Number(state.view.translucent);
        button.setAttribute("aria-checked", String(checked));
        button.tabIndex = checked ? 0 : -1;
    }
    $("measure").disabled = !available;
    document.querySelector('[data-tool="note"]').disabled = !available;
    if (tool && !available) setTool(null);
    renderSheet();
    for (const item of document.querySelectorAll("#view-menu [data-camera]")) item.setAttribute("aria-current", String(item.dataset.camera === currentPreset));
}

// ---------- Scene lists ----------

function eyeButton(label, on, onClick) {
    return iconButton(on ? "eye" : "eyeOff", `${on ? "Hide" : "Show"} ${label}`, onClick, { class: "icon eye", "aria-pressed": String(on) });
}

function rowItem({ id, off = false, lead, swatch, name, meta, disclosure, onOpen, title }) {
    const tab = collectionOf(id, state);
    const isSelected = Boolean(tab) && selected[tab] === id;
    const row = el(disclosure ? "div" : "li", { class: `row-item${off ? " off" : ""}${isSelected ? " selected" : ""}` });
    row.dataset.id = id;
    const select = el("button", { type: "button", class: "select", "aria-current": String(isSelected), title: title ?? name });
    const slot = el("span", { class: "slot" }, swatch ?? "");
    const layer = !comparingToolpaths() && state.layers.find((l) => l.id === id && l.modelColor && (!state.compare || l.group === "version"));
    if (!layer) select.append(slot);
    select.append(el("span", { class: "body" }, el("span", { class: "name", text: name }), meta ? el("span", { class: "meta", text: meta }) : ""));
    select.addEventListener("click", () => {
        if (onOpen?.() === false) return;
        selectObject(id);
    });
    if (disclosure) row.append(disclosure);
    if (lead) row.append(lead);
    if (layer) row.append(colorTrigger(layer, slot));
    row.append(select);
    return row;
}

function listHead(title) {
    return el("li", { class: "group-head" }, el("span", { text: title }));
}

function swatchOf(color, faded = false) {
    const swatch = el("span", { class: "swatch" });
    swatch.style.background = color;
    if (faded) swatch.style.opacity = "0.5";
    return swatch;
}

const WHITE = new THREE.Color(0xffffff);
let editingColor = null;
// Keep the most recent pick visible while earlier saves reach the scene, even after dismissal.
const pendingColors = new Map();
const modelRgb = (layer) => pendingColors.get(layer.id)?.rgb ?? layer.color;
const colorButton = (id) => [...$("tree").querySelectorAll(".color-trigger")].find((b) => b.dataset.layer === id);

function colorTrigger(layer, slot) {
    const { choice, name, hex } = layer.modelColor;
    const active = editingColor?.id === layer.id;
    const button = el("button", { type: "button", class: "color-trigger", "data-layer": layer.id, title: `${layer.label} color · ${hex}`,
        "aria-label": `${layer.label} color: ${choice === "Auto" ? "Auto · " : ""}${name} ${hex}`,
        "aria-haspopup": "dialog", "aria-expanded": String(active), "aria-controls": "model-color" }, slot);
    const pending = pendingColors.get(layer.id);
    if (pending) slot.querySelector(".swatch").style.background = pending.hex;
    else if (active && choice !== editingColor.choice) showColor(choice);
    button.addEventListener("click", () => {
        if (editingColor?.id === layer.id) return dismissColor();
        dismissColor(false);
        editingColor = { id: layer.id, automatic: layer.modelColor.automatic };
        button.setAttribute("aria-expanded", "true");
        $("model-color").setAttribute("aria-label", `${layer.label} color`);
        $("model-color").hidden = false;
        $("auto-color").setAttribute("aria-label", `Auto · ${editingColor.automatic}`);
        const selected = pendingColors.get(layer.id)?.choice ?? choice;
        showColor(selected);
        const target = selected === "Auto" ? $("auto-color") : selected.startsWith("#") ? $("color-hex") : $("color-grid").querySelector('[aria-checked="true"]');
        target.focus({ preventScroll: true });
    });
    return button;
}

function dismissColor(restore = true) {
    if (!editingColor) return;
    const { id } = editingColor;
    editingColor = null;
    $("model-color").hidden = true;
    const anchor = colorButton(id);
    if (anchor) {
        anchor.setAttribute("aria-expanded", "false");
        if (restore) anchor.focus({ preventScroll: true });
    }
}

function placeColor() {
    if (!editingColor) return;
    const anchor = colorButton(editingColor.id);
    if (!anchor?.getClientRects().length || getComputedStyle(anchor).visibility === "hidden") return dismissColor(false);
    const box = $("model-color");
    const r = anchor.getBoundingClientRect(), side = $("side").getBoundingClientRect();
    if (r.bottom < side.top || r.top > side.bottom) return dismissColor(false);
    const x = Math.min(innerWidth - box.offsetWidth - 6, Math.max(6, side.left + (side.width - box.offsetWidth) / 2));
    const below = r.bottom + 5, above = r.top - box.offsetHeight - 5;
    const y = below + box.offsetHeight < innerHeight - 6 ? below : above > 6 ? above : innerHeight - box.offsetHeight - 6;
    box.style.left = `${x}px`;
    box.style.top = `${Math.max(6, y)}px`;
}

function colorError(message) {
    $("color-error").hidden = !message;
    $("color-error").textContent = message;
    placeColor();
}

function showColor(choice, typing = false) {
    const color = choice === "Auto" ? editingColor.automatic : choice;
    const hex = MODEL_COLORS[color] ?? color;
    editingColor.choice = choice;
    const custom = choice.startsWith("#");
    $("auto-color").setAttribute("aria-pressed", String(choice === "Auto"));
    $("custom-choice").classList.toggle("chosen", custom);
    for (const button of $("color-grid").children) {
        button.setAttribute("aria-checked", String(choice === button.dataset.name));
        button.tabIndex = button.dataset.name === (custom ? editingColor.automatic : color) ? 0 : -1;
    }
    $("color-well").value = hex;
    if (!typing) $("color-hex").value = hex;
    $("color-hex").setAttribute("aria-invalid", "false");
    colorError("");
    return hex;
}

function updateModelColor(id, hex) {
    const anchor = colorButton(id);
    if (anchor) anchor.querySelector(".swatch").style.background = hex;
    applySection();
    if (comparePlan()?.kind === "geometry") renderCompareBar();
}

function chooseColor(choice, typing = false) {
    const { id } = editingColor;
    const hex = showColor(choice, typing);
    const pick = { choice, hex, rgb: rgb(hex) };
    pendingColors.set(id, pick);
    updateModelColor(id, hex);
    // Native color wells can send many inputs during a drag. Skip superseded writes in the view queue.
    pendingView = pendingView.then(async () => {
        if (pendingColors.get(id) !== pick) return;
        try {
            const { saved } = await postAction({ kind: "set_model_color", object: id, color: choice });
            if (!saved) showToast("Color not saved. No session workspace.", true);
        } finally {
            if (pendingColors.get(id) === pick) pendingColors.delete(id);
        }
    }).catch((error) => {
        const layer = state.layers.find((l) => l.id === id);
        if (pendingColors.has(id) || !layer) return showToast(error.message, true);
        updateModelColor(id, layer.modelColor.hex);
        if (editingColor?.id !== id) return showToast(error.message, true);
        showColor(layer.modelColor.choice);
        colorError(error.message);
    });
}

for (const [name, hex] of Object.entries(MODEL_COLORS)) {
    const chip = el("span", { class: "chip" }, icon("check"));
    chip.style.background = hex;
    const button = el("button", { type: "button", role: "radio", "aria-label": name, "data-name": name, title: hex }, chip);
    button.addEventListener("click", () => chooseColor(name));
    $("color-grid").append(button);
}
for (const id of ["auto-color", "custom-choice"]) $(id).prepend(icon("check"));
$("auto-color").addEventListener("click", () => chooseColor("Auto"));
$("color-well").addEventListener("input", (event) => chooseColor(event.target.value.toUpperCase()));
$("color-hex").addEventListener("input", ({ target }) => {
    const text = target.value.toUpperCase();
    if (/^#[\dA-F]{6}$/.test(text)) return chooseColor(text, true);
    target.setAttribute("aria-invalid", "true");
    colorError("Use #RRGGBB.");
});
$("model-color").addEventListener("keydown", (event) => {
    event.stopPropagation();
    const cells = [...$("color-grid").children], i = cells.indexOf(event.target);
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowUp: -5, ArrowDown: 5 }[event.key];
    if (event.key === "Escape") dismissColor();
    else if (event.key === "Enter" && event.target === $("color-hex")) {
        if (event.target.getAttribute("aria-invalid") !== "true") dismissColor();
    } else if (i >= 0 && (step || event.key === "Home" || event.key === "End")) {
        const j = step ? (i + step + cells.length) % cells.length : event.key === "Home" ? 0 : cells.length - 1;
        cells[j].focus();
        cells[j].click();
    } else if (event.key === "Tab") {
        const targets = [...$("model-color").querySelectorAll("button:not(:disabled),input")].filter((n) => !n.tabIndex);
        const j = targets.indexOf(event.target) + (event.shiftKey ? -1 : 1);
        targets[(j + targets.length) % targets.length].focus();
    } else return;
    event.preventDefault();
});
document.addEventListener("pointerdown", (event) => {
    if (editingColor && !event.target.closest("#model-color,.color-trigger")) dismissColor(false);
}, true);
window.addEventListener("resize", placeColor);
$("panel-inspect").addEventListener("scroll", placeColor, true);

// Slices carry the toolpath glyph, the same one toolpath comparisons use.
function sliceSwatch() {
    return el("span", { class: "kind-icon toolpath", role: "img", "aria-label": "Toolpath", title: "Toolpath" }, icon("kindToolpath"));
}

function sliceSideTag(plan, id) {
    const side = plan.a === id ? "a" : plan.b === id ? "b" : null;
    if (!side) return null;
    const flip = plan.mode === "flip";
    const tag = el("button", { type: "button", class: `tag-ab ${side}`, text: side.toUpperCase(), "aria-pressed": String(!flip || plan.showing === side),
        title: flip ? `Show ${side.toUpperCase()}` : `${side.toUpperCase()} in this comparison` });
    tag.addEventListener("click", (event) => {
        event.stopPropagation();
        if (flip && plan.showing !== side) postUi({ kind: "compare", op: "show", id: plan.id, showing: side });
    });
    return tag;
}

function versionBranch(v, plan, paths) {
    const name = versionName(v);
    const placements = state.placements.filter((p) => p.version === v.id);
    const choices = el("ul", { id: `placements-${v.id}`, "aria-label": `Placements for ${name}` });
    const disclosure = iconButton("down", "", () => {
        if (choices.hidden) expandedVersions.add(v.id);
        else expandedVersions.delete(v.id);
        reflectDisclosure();
    }, { class: "icon disclosure", "aria-controls": choices.id });
    function reflectDisclosure() {
        choices.hidden = !expandedVersions.has(v.id);
        disclosure.title = `${choices.hidden ? "Expand" : "Collapse"} placements for ${name}`;
        disclosure.setAttribute("aria-label", disclosure.title);
        disclosure.setAttribute("aria-expanded", String(!choices.hidden));
    }
    reflectDisclosure();
    const show = (visible, then) => submit({ kind: "show_version", id: v.id, visible }, then);
    const row = rowItem({ id: v.id, disclosure, off: !plan && !v.visible,
        lead: plan ? null : eyeButton(`version ${name}`, v.visible, () => show(!v.visible)),
        swatch: swatchOf(colorCss(v.color)),
        name, meta: `${placements.length} ${placements.length === 1 ? "placement" : "placements"}`,
        onOpen: () => {
            if (plan?.kind === "geometry" && [plan.a, plan.b].includes(v.id)) return;
            if (!plan && v.visible && state.placement.version === v.id && !toolpathOnScreen()) return;
            const placement = placements.find((p) => p.selected);
            if (!placement) return;
            submit({ kind: "place", version: v.id, id: placement.id }, () => selectObject(v.id));
            return false;
        } });
    for (const p of placements) {
        const active = !plan && !toolpathOnScreen() && state.placement.version === v.id && state.placement.id === p.id;
        const title = `Show ${name} in ${p.label} without toolpaths`;
        const button = el("button", { type: "button", class: "placement", "data-pose": `${v.id}:${p.id}`, "aria-pressed": String(active), "aria-label": title, title },
            el("span", { class: "slot" }, active ? icon("check") : ""), el("span", { text: p.label }));
        button.addEventListener("click", () => submit({ kind: "place", version: v.id, id: p.id }));
        const jobs = paths.get(p) ?? [];
        choices.append(el("li", { class: "pose-row" }, button,
            jobs.length ? el("ul", { "aria-label": `Toolpaths · ${p.label}` }, ...jobs.map((s) => sliceRow(s, plan)))
                : el("span", { class: "muted no-paths", text: "No toolpaths" })));
    }
    return el("li", { class: "version-branch" }, row, choices);
}

let regionsCollapsed = false;

function regionRows() {
    const regions = regionsOf();
    if (!regions.length) return [listHead(state.regionError ? "Regions" : "Regions (0)")];
    const rows = regions.map((r) => {
        const { name, meta, title } = regionRow(r, r.versions.map((id) => versionsOf().find((v) => v.id === id)).filter(Boolean).map(versionName));
        const row = rowItem({ id: r.regionId, swatch: icon(SHAPE_ICONS[r.target.shape]), name, meta, title });
        row.classList.add("region-entry");
        row.querySelector(".select").setAttribute("aria-description", title);
        row.hidden = regionsCollapsed;
        return row;
    });
    const disclosure = iconButton("down", "Regions", () => {
        regionsCollapsed = !regionsCollapsed;
        disclosure.setAttribute("aria-expanded", String(!regionsCollapsed));
        for (const row of rows) row.hidden = regionsCollapsed;
    }, { class: "icon disclosure", "aria-expanded": String(!regionsCollapsed) });
    return [el("li", { class: "group-head" }, disclosure, el("span", { text: `Regions (${regions.length})` })), ...rows];
}

function profileRows() {
    const rows = [];
    if (state.profileError) rows.push(el("li", { class: "result error", text: state.profileError }));
    else if (!state.sliceProfiles.length) rows.push(el("li", { class: "none muted", text: "No saved profiles" }));
    for (const p of state.sliceProfiles) {
        const title = [p.label, engineName(p), p.machine, p.process, ...p.filaments].join("\n");
        const row = rowItem({ id: p.profileId, swatch: icon("profile"), name: profileNames.get(p), meta: profileCaption(p), title });
        row.classList.add("profile-entry");
        row.querySelector(".select").setAttribute("aria-description", title);
        rows.push(row);
    }
    return rows;
}

const COMPARE_NEEDS = "Requires two different versions or two toolpaths.";

function comparisonRows() {
    const comparisons = state.comparisons ?? [];
    const { geometry, toolpath } = comparisonInputs(state);
    const rows = [];
    if (geometry.length > 1 || toolpath.length > 1) {
        const add = el("button", { type: "button", id: "new-comparison", "aria-haspopup": "dialog", text: "Compare…" });
        add.addEventListener("click", openPop);
        rows.push(el("li", {}, add));
        if (!comparisons.length) rows.push(el("li", { class: "none muted", text: "No comparisons" }));
    } else rows.push(el("li", { class: "none muted", text: COMPARE_NEEDS }));
    for (const c of comparisons) {
        const open = state.compare?.id === c.id;
        const row = rowItem({ id: c.id, swatch: kindIcon(c.kind), name: comparisonName(c), title: comparisonTitle(c),
            meta: comparisonMeta(c),
            onOpen: () => {
                if (open) return;
                submit({ kind: "compare", op: "show", id: c.id }, () => selectObject(c.id));
                return false;
            } });
        row.classList.add("comparison-entry");
        rows.push(row);
    }
    return rows;
}

function inspectSlice(slice) {
    const plan = comparePlan();
    if ((plan?.kind === "toolpath" && [plan.a, plan.b].includes(slice.id)) || (!plan && slice.shown)) {
        selectObject(slice.id);
    } else {
        submit({ kind: "show_slice", id: slice.id, visible: true }, () => selectObject(slice.id));
    }
}

function sliceRow(sl, plan) {
    const comparing = plan?.kind === "toolpath";
    const title = [sl.placementError, sliceSource(sl), sl.preset, sl.sliceId].filter(Boolean).join("\n");
    const name = sliceNames.get(sl);
    const row = rowItem({ id: sl.id, off: !comparing && !sl.shown,
        lead: comparing ? sliceSideTag(plan, sl.id) : eyeButton(`toolpath ${name}`, sl.shown, () =>
            submit({ kind: "show_slice", id: sl.id, visible: !sl.shown })),
        swatch: sliceSwatch(), name, meta: sl.matchedSource && `From ${sl.matchedSource}`, title,
        onOpen: () => { inspectSlice(sl); return false; } });
    row.classList.add("slice-entry");
    row.querySelector(".select").setAttribute("aria-description", title);
    return row;
}

function modelRows() {
    const plan = comparePlan();
    const paths = pathsByPlacement(state);
    const rows = versionsOf().map((v) => versionBranch(v, plan, paths));
    if (!rows.length) rows.push(el("li", { class: "none muted", text: "No versions" }));
    if (paths.has(null)) rows.push(listHead("No matching placement"), ...paths.get(null).map((s) => sliceRow(s, plan)));

    rows.push(...regionRows());
    if (state.regionError) rows.push(el("li", { class: "result error", text: state.regionError }));

    const others = otherModels();
    rows.push(listHead(`Other models (${others.length})`));
    for (const m of others) {
        rows.push(rowItem({ id: m.id, off: !m.visible, lead: eyeButton(m.label, m.visible, () => postUi({ kind: "visibility", object: m.id, visible: !m.visible })),
            swatch: swatchOf(colorCss(m.color)), name: m.label }));
    }
    return rows;
}

const LIST_LABELS = { scene: "Model, versions, placements, toolpaths and regions", profiles: "Slice profiles", compare: "Comparisons" };

// Keep a keyboard user's place through analysis updates and layer changes. A new
// selection intentionally focuses its heading instead of the previous control.
function inspectFocus(node) {
    const row = node.closest("[data-id]");
    return node.id || node.dataset.inspectorAction || node.dataset.modifier || node.dataset.pose ||
        (row ? `${row.dataset.id}:${node.className}` : node.getAttribute("aria-controls") || node.textContent);
}

const uniqueRegionName = (region) => region.name && !regionsOf().some((r) => r !== region && r.name === region.name);

function inspectorName(id) {
    if (comparisonById(id)) return inspectorFor(id).kind;
    const region = regionById(id);
    if (region) return uniqueRegionName(region) ? region.name : regionCaption(region);
    const layer = state.layers.find((l) => l.id === id);
    if (layer) return layer.group === "other" ? layer.label : versionName(layer);
    return profileNames.get(profileById(id)) ?? sliceNames.get(sliceById(id));
}

function renderObjects() {
    if (!state || activeTab === "review") return;
    const list = $("tree");
    const tab = activeTab;
    const previous = inspectionTrail.at(-1);
    const id = previous?.target ?? selected[tab];
    const host = $("inspector");
    const active = document.activeElement;
    const same = host.dataset.object === (id ?? tab);
    const focus = same && (host.contains(active) || list.contains(active)) && inspectFocus(active);
    const top = focus && active.getBoundingClientRect().top;
    const scroll = currentPanel().scrollTop;
    const open = same ? expandedSections() : [];
    host.dataset.object = id ?? tab;
    list.setAttribute("aria-label", LIST_LABELS[tab]);
    list.tabIndex = -1;
    list.hidden = Boolean(id);
    host.hidden = !id;
    host.classList.toggle("comparison", Boolean(comparisonById(id)));
    const back = $("collection-back");
    back.hidden = !id;
    if (!id) {
        host.replaceChildren();
        list.replaceChildren(...(tab === "profiles" ? profileRows() : tab === "compare" ? comparisonRows() : modelRows()));
    } else {
        list.replaceChildren();
        const { kind, render } = inspectorFor(id);
        const comparison = comparisonById(id);
        const title = el("h2", { id: "inspector-title", tabindex: "-1", text: inspectorName(id) });
        const destination = previous ? inspectorName(previous.id) : $(`tab-${tab}`).textContent;
        back.title = `Back to ${destination}${previous && sliceById(previous.id) ? " (Toolpath)" : ""}`;
        back.setAttribute("aria-label", back.title);
        const heading = el("div", { class: "object-title" }, title, el("span", { class: "muted", text: comparison
            ? comparison.by === "agent" ? "Agent" : "User" : kind }));
        const plan = comparePlan();
        if (plan?.kind === "toolpath" && [plan.a, plan.b].includes(id)) heading.prepend(sideMark(plan.c, id === plan.a ? "a" : "b"));
        host.replaceChildren(heading, ...render());
        if (comparison?.by === "user" && !comparison.diff) {
            const remove = el("button", { type: "button", text: "Remove comparison" });
            const count = state.annotations.filter((a) => a.comparisonId === id).length;
            remove.addEventListener("click", () => removeItem(id, comparisonName(comparison)));
            host.append(el("details", { "data-section": "actions" }, el("summary", { text: "Comparison actions" }),
                count ? el("p", { text: `${count} Review ${count === 1 ? "item moves" : "items move"} to the model on removal.` }) : "", remove));
        }
        for (const details of host.querySelectorAll("details[data-section]")) details.open = open.includes(details.dataset.section);
    }
    currentPanel().scrollTop = same ? scroll : 0;
    if (focus) {
        const root = id ? host : list;
        const target = [root, ...root.querySelectorAll("button, summary, [tabindex]")].find((node) => inspectFocus(node) === focus);
        target?.focus({ preventScroll: true });
        if (target) currentPanel().scrollTop += target.getBoundingClientRect().top - top;
    }
}

// Removes a list item; the toast offers Undo.
async function removeItem(id, name) {
    try {
        const result = await postAction({ kind: "remove", id });
        const more = result.removed.length - 1;
        let text = `Removed “${name}”${more > 0 ? ` and ${more} comparison${more === 1 ? "" : "s"}` : ""}`;
        if (result.movedFindings) text += `; ${result.movedFindings} finding${result.movedFindings === 1 ? "" : "s"} moved to the model`;
        showToast(text, false, { label: "Undo", fn: () => submit({ kind: "undo" }) });
    } catch (error) {
        showToast(String(error.message ?? error), true);
    }
}

// ---------- Inspectors ----------

function inspectorFor(id) {
    const comparison = comparisonById(id);
    if (comparison) return { kind: `${KIND_NAMES[comparison.kind]} comparison`,
        render: () => comparisonInspector(comparison) };
    const profile = profileById(id);
    if (profile) return { kind: "Slice profile", render: () => profileInspector(profile) };
    const region = regionById(id);
    if (region) return { kind: "Region", render: () => regionInspector(region) };
    const slice = sliceById(id);
    if (slice) return { kind: "Toolpath", render: () => sliceInspector(slice) };
    const layer = state.layers.find((l) => l.id === id);
    return { kind: layer.group === "other" ? "Other model" : "Version", render: () => modelInspector(layer) };
}

function retryCheck(input) {
    const run = el("button", { type: "button", class: "retry", text: "Retry" });
    run.addEventListener("click", async () => {
        run.disabled = true;
        run.textContent = "Checking…";
        try {
            await postAction({ kind: "analyze", ...input });
        } catch (error) {
            run.disabled = false;
            run.textContent = "Retry";
            showToast(error.message, true);
        }
    });
    return run;
}

function analysisFact(summary, inputHash, input) {
    if (!summary) return "Not checked";
    const { findings, incomplete, coverage } = summary;
    const slot = el("div", { class: "integrity", role: "status" });
    if (findings) slot.append(el("span", { text: `${findings} finding${findings === 1 ? "" : "s"}` }));
    if (!incomplete.length && !findings) slot.append("No findings");
    const pending = incomplete.some((r) => r.status === "pending");
    const interrupted = incomplete.find((r) => r.status === "interrupted");
    if (pending) slot.append(el("span", { text: "Checking…" }));
    if (interrupted || (!pending && incomplete.length && (!findings || coverage))) {
        const label = interrupted ? "Interrupted" : "Skipped";
        slot.append(el("span", { class: "muted", text: `${label} · ${(interrupted ?? incomplete[0]).reason}` }));
        if (coverage?.checked) slot.append(el("span", { class: "muted", text: `${coverage.checked}/${coverage.total} layers checked` }));
    }
    if (interrupted && !pending) slot.append(retryCheck(input));
    return slot;
}

const volumeText = (v, reason) => Number.isFinite(v) ? `${fmt(v)} mm³` : `Unavailable · ${reason}`;

function modelInspector(layer) {
    const { size, min } = layer.info.boundsMm;
    const source = layer.info.source;
    const placement = state.placements.find((p) => p.version === layer.id && p.selected);
    const jobs = [state.toolpath, state.partner].filter((tp) => tp && (comparingToolpaths() || tp.view.visible))
        .map((tp) => sliceById(tp.key)).filter((slice) => slice?.modelId === layer.id);
    const path = el("div", { class: "source-path" }, el("span", { text: source.path }));
    if (layer.canReveal) {
        const reveal = el("button", { type: "button", class: "review-link", text: "Show in Finder", "data-inspector-action": "reveal" });
        reveal.addEventListener("click", () => postUi({ kind: "reveal_model", id: layer.id }));
        path.append(reveal);
    }
    return [
        heading("Geometry", "stl"),
        facts([
            ["Size", `${size.map((v) => fmt(v)).join(" × ")} mm`],
            ["Lowest point", `z ${fmt(min[2])} mm`],
            layer.meshIntegrity ? ["Volume", volumeText(layer.volume, layer.meshIntegrity.volumeReason)] : null,
            ["Triangles", layer.info.triangles.toLocaleString()],
            layer.meshIntegrity ? ["Integrity", analysisFact(layer.meshIntegrity, layer.info.source.sha256, { version: layer.id })] : null,
        ]),
        placement ? facts([["Placement", placement.label], ...jobs.map((slice) =>
            ["Toolpath", relatedLink(sliceNames.get(slice), slice.id)])]) : "",
        heading("Source"),
        facts([
            source.path ? ["Path", path, { cls: "mono" }] : null,
            source.ref ? ["Ref", source.ref] : null,
            source.commit ? ["Commit", source.commit.slice(0, 12), { cls: "mono" }] : null,
            ["sha256", source.sha256.slice(0, 16), { cls: "mono", title: source.sha256 }],
            source.sha256Match !== undefined ? ["Pin", source.sha256Match ? "Matches the pin manifest" : "Changed since pinned", { cls: source.sha256Match ? "" : "bad" }] : null,
        ]),
    ];
}

// The toolpath checks share one row; extrusion coverage adds its own interruptions and retries to it.
function survivalFact(slice) {
    const { featureSurvival: survival, unsupportedExtrusion: coverage } = slice;
    const result = survival && coverage ? { ...survival, incomplete: [...survival.incomplete, ...coverage.incomplete] } : survival;
    return ["Feature survival", analysisFact(result, result?.inputHash, { sliceKey: slice.id })];
}

const regionName = (m) => regionCaption({ name: m.label,
    label: m.target.shape === "height" ? "Print Z" : m.target.shape === "mesh" ? m.target.file?.label ?? "Mask" : titleCase(m.target.shape) });
const SHAPE_ICONS = { height: "heightRange", box: "view", cylinder: "circle", sphere: "sphere", mesh: "mesh" };
const regionExtent = (m) => `${m.heightRangeMm.map((v) => fmt(v)).join("–")} mm`;
const modifierCaption = (m) => m.target.shape === "height" ? regionCaption({ name: m.label, label: `Print Z ${regionExtent(m)}` })
    : `${regionName(m)} · Print Z ${regionExtent(m)}`;

function chooseRegion(slice, m, toggle = false) {
    highlightModifier(false);
    // A click can pin a temporary Review reveal. Re-selecting a pinned target is a no-op.
    if (toggle || !m.selected || state.navigation.reveal) {
        postAction({ kind: "modifier", sliceKey: slice.id, id: toggle && m.selected ? null : m.id }).catch((e) => showToast(e.message, true));
    }
    if (narrow.matches && !toggle) setDrawer(false);
}

// Where a mask came from, for its title: the checkout path, ref and commit or pin manifest, and SHA-256.
const maskSource = (file) => file ? [file.path, file.ref && `@ ${file.ref}`, file.commit?.slice(0, 12), file.manifest && `pinned in ${file.manifest}`,
    `sha256 ${file.sha256}`].filter(Boolean).join(" · ") : "";

function modifierControl(slice, m, summary) {
    const name = regionName(m);
    const id = `${slice.id}:modifier:${m.id}`;
    const eye = eyeButton(name, m.selected, () => chooseRegion(slice, m, true));
    const row = rowItem({
        id, lead: eye, swatch: icon(SHAPE_ICONS[m.target.shape]),
        name: modifierCaption(m), meta: summary,
        onOpen: () => { chooseRegion(slice, m); return false; },
    });
    // A single target always owns the detail area. Its eye controls only the 3D overlay.
    const button = row.querySelector(".select");
    row.classList.add("selected");
    row.classList.toggle("lit", modifierHover);
    button.setAttribute("aria-current", "true");
    button.dataset.modifier = id;
    eye.dataset.modifier = `eye-${id}`;
    if (!slice.parent || !slice.placementId || !state.toolpath.toBed) {
        eye.disabled = button.disabled = true;
        eye.title = button.title = !slice.parent ? "Load the sliced model to show its modifier" : "Toolpath placement unavailable";
    }
    button.addEventListener("pointerenter", (event) => {
        if (event.pointerType !== "touch" && !button.disabled && !m.hidden) highlightModifier(true);
    });
    button.addEventListener("pointerleave", () => highlightModifier(button.matches(":focus-visible") && !m.hidden));
    button.addEventListener("focusin", () => { if (!m.hidden && button.matches(":focus-visible")) highlightModifier(true); });
    button.addEventListener("focusout", () => highlightModifier(false));
    return el("ul", { class: "region-list", "aria-label": "Modifiers" }, row);
}

function modifierFacts(slice, settings) {
    const m = slice.modifiers?.[0];
    if (!m || slice.binding.state === "stale") return [];
    const { target, observed, requested } = m;
    const name = regionName(m);
    const changes = [], summary = [];
    for (const [key, [label, unit]] of Object.entries(LOCAL_SETTINGS)) {
        const value = requested[key];
        if (value == null) continue;
        const base = settings?.find((s) => s.key === key)?.value;
        changes.push([label, base == null ? "–" : localValue(base, unit), localValue(value, unit)]);
        summary.push(`${localValue(value, unit)} ${key === "layer_height" ? "layers" : label.toLowerCase()}`);
    }
    const description = m.kind === "settings" ? summary.join(" · ") : titleCase(m.kind.replace("_", " "));
    const control = !state.compare && toolpathOnScreen() && state.toolpath.key === slice.id
        ? modifierControl(slice, m, description)
        : el("p", { class: "modifier-label", text: [modifierCaption(m), description].filter(Boolean).join(" · ") });
    const mask = target.shape === "mesh" && m.mask;
    const shape = {
        height: ["Print Z", regionExtent(m)],
        box: ["Box", `${target.sizeMm?.join(" × ")} mm`],
        cylinder: ["Cylinder", `Ø${fmt(2 * target.radiusMm)} × ${fmt(target.lengthMm)} mm`],
        sphere: ["Sphere", `Ø${fmt(2 * target.radiusMm)} mm`],
        mesh: ["Mask", target.file?.label ?? "Mask", { title: maskSource(target.file), describe: true }],
    }[target.shape];
    const centre = mask ? mask.centerMm : target.centerMm;
    const details = el("div", { class: "region-detail", role: "group", "aria-label": name }, facts([
        shape,
        mask && ["Size", `${mask.sizeMm.map((v) => fmt(v)).join(" × ")} mm`],
        centre && ["Centre (STL)", `${centre.map((v) => fmt(v)).join(", ")} mm`],
        mask && ["Triangles", `${mask.triangles.toLocaleString("en-US")}${mask.shells > 1 ? ` · ${mask.shells} parts` : ""}`],
        observed?.layers && ["Layers", `${observed.layers[0] + 1}–${observed.layers[1] + 1}`],
    ]));
    if (changes.length) details.append(deltaTable(["Setting", "Global", "Local"], changes));
    if (observed?.status !== "observed") {
        const statuses = { pending: "Checking toolpaths…", interrupted: "Toolpath check interrupted",
            contradicted: "Toolpath mismatch", skipped: "Toolpaths unavailable", unavailable: "Toolpaths unavailable" };
        const status = statuses[observed?.status] ?? "Toolpaths unverified";
        details.append(el("p", { role: "status", text: observed?.reason ? `${status}: ${observed.reason}` : status }));
    }
    return [el("section", { class: "modifier-section" }, heading(`Modifiers (${slice.modifiers.length})`),
        el("div", { class: "region-group" }, control, details))];
}

// Opens a related object in place.
function inspectorLink(text, open) {
    const button = el("button", { type: "button", class: "review-link", text: `${text} ›` });
    button.addEventListener("click", open);
    return button;
}

function relatedLink(text, target, focus = target) {
    const button = inspectorLink(text, () => {
        const index = inspectionTrail.findIndex((entry) => entry.id === target);
        if (index >= 0) return backToInspector(index);
        const entry = { id: $("inspector").dataset.object, target, focus, scroll: currentPanel().scrollTop, sections: expandedSections() };
        selectObject(target, [...inspectionTrail, entry]);
    });
    button.dataset.inspectorAction = focus;
    return button;
}

const slotPalette = Object.values(MODEL_COLORS);
function slotColor({ index, colour }) {
    if (/^#[\da-f]{6}$/i.test(colour) && Math.max(...rgb(colour)) > 0.22) return colour;
    return slotPalette[(index - 1) % slotPalette.length];
}

const slotNumber = (text) => el("span", { class: "slot-number", text });
const slotLabel = (number, name) => el("span", { class: "slot-label" }, slotNumber(number), el("span", { text: name }));

function profileSlots(p) {
    const o = p.overrides;
    const model = Number(o.model_filament ?? 1);
    const nozzle = String(o.filament_map ?? "").split(",");
    const colours = String(o.filament_colour ?? "").split(",");
    return el("ol", { class: "profile-slots" }, ...p.filaments.map((name, i) => {
        const index = i + 1;
        const roles = [];
        if (index === model) roles.push("Model");
        if (Number(o.enable_support) !== 0) {
            if ((Number(o.support_filament) || model) === index && o.support_filament != null) roles.push("Support");
            if ((Number(o.support_interface_filament) || model) === index && o.support_interface_filament != null) roles.push("Support interface");
        }
        return el("li", { title: name }, swatchOf(slotColor({ index, colour: colours[i] })), slotNumber(index),
            el("span", {}, name.split(" @")[0], roles.length ? el("span", { class: "muted", text: roles.join(", ") }) : ""),
            el("span", { class: "muted", text: nozzle[i] ? `Nozzle ${nozzle[i]}` : "Auto" }));
    }));
}

function overrideFacts(entries) {
    return facts(entries.map(([key, value]) => [settingName(key), settingValue(key, value), { title: key }]));
}

function profileOverrides(o) {
    const rest = { ...o };
    for (const key of ["model_filament", "filament_map", "filament_colour"]) delete rest[key];
    if (Number(o.enable_support) !== 0) {
        delete rest.support_filament;
        delete rest.support_interface_filament;
    }
    if (o.filament_map) delete rest.filament_map_mode;
    const rows = [];
    const take = (key) => { delete rest[key]; return o[key]; };
    const pair = (a, b) => [take(a) ?? "Preset", take(b) ?? "Preset"];
    if (o.support_top_z_distance != null || o.support_bottom_z_distance != null) {
        rows.push(["Top / bottom gap", `${pair("support_top_z_distance", "support_bottom_z_distance").join(" / ")} mm`]);
    }
    if (o.support_interface_top_layers != null || o.support_interface_bottom_layers != null) {
        const [top, bottom] = pair("support_interface_top_layers", "support_interface_bottom_layers");
        rows.push(["Interface layers", `${top} top · ${Number(bottom) === -1 ? top : bottom} bottom`]);
    }
    if (o.support_interface_spacing != null) rows.push(["Interface spacing", `${take("support_interface_spacing")} mm`]);
    if (o.enable_prime_tower != null || o.wipe_tower_x != null) {
        const tower = take("enable_prime_tower");
        const at = o.wipe_tower_x != null ? ` · X ${take("wipe_tower_x")} · Y ${take("wipe_tower_y")} mm` : "";
        rows.push(["Prime tower", `${tower == null ? "Preset" : Number(tower) === 1 ? "On" : "Off"}${at}`]);
    }
    for (const [key, label] of [["flush_multiplier", "Flush multiplier"], ["flush_volumes_matrix", "Flush matrix"], ["flush_volumes_vector", "Flush volumes"]]) {
        if (key in o) rows.push([label, take(key)]);
    }
    const more = Object.entries(rest);
    if (!rows.length && !more.length) return [el("p", { class: "muted", text: "None beyond filament assignments" })];
    return [rows.length ? facts(rows) : "", more.length ? el("details", { "data-section": "overrides" },
        el("summary", { "data-inspector-action": "overrides", text: `Other overrides (${more.length})` }), overrideFacts(more)) : ""];
}

function profileInspector(p) {
    const links = p.toolpathKeys.map(sliceById).filter(Boolean);
    const overrides = Object.entries(p.overrides);
    const multi = p.filaments.length > 1;
    return [
        facts([
            ["Engine", [engineName(p), p.resolution.version].filter(Boolean).join(" ")],
            ["Printer", p.machine], ["Process", p.process],
            ...(!multi ? p.filaments.map((name, i) => [`Filament ${i + 1}`, name]) : []),
            p.resolution.vendor && ["Preset source", [p.resolution.vendor, p.resolution.sourceVersion].filter(Boolean).join(" ")],
        ]),
        ...(multi ? [heading("Filaments"), profileSlots(p)] : []),
        heading("Requested overrides"),
        ...(!overrides.length ? [el("p", { class: "muted", text: "None" })] : multi ? profileOverrides(p.overrides) : [overrideFacts(overrides)]),
        overrides.length ? el("details", { "data-section": "raw" }, el("summary", { text: "Raw settings" }),
            facts(overrides.map(([k, v]) => [k, JSON.stringify(v)]))) : "",
        heading(`Toolpaths (${links.length})`),
        ...links.map((s) => el("p", {}, relatedLink(sliceNames.get(s), s.id),
        s.resolutionChanges?.length ? el("span", { class: "muted", text: ` Different ${s.resolutionChanges.join(", ")}` }) : "")),
    ];
}

// Where a Region is, in its own frame, and where it meets the selected Version and Placement in Print Z.
function regionFacts(r) {
    const { target } = r;
    const mask = target.shape === "mesh" && r.mask;
    const range = (a, b) => `${fmt(a)}–${fmt(b)} mm`;
    return [
        ["Frame", r.frame === "print" ? "Print Z, above the bed" : "Model coordinates"],
        {
            height: uniqueRegionName(r) && ["Print Z", range(target.fromMm, target.toMm)],
            box: ["Box", `${target.sizeMm?.map((v) => fmt(v)).join(" × ")} mm`],
            cylinder: ["Cylinder", `Ø${fmt(2 * target.radiusMm)} × ${fmt(target.lengthMm)} mm`],
            sphere: ["Sphere", `Ø${fmt(2 * target.radiusMm)} mm`],
            mesh: ["STL mask", target.file?.label ?? "Mask", { title: maskSource(target.file), describe: true }],
        }[target.shape],
        mask && ["Size", `${mask.sizeMm.map((v) => fmt(v)).join(" × ")} mm`],
        (mask?.centerMm ?? target.centerMm) && ["Centre (STL)", `${(mask?.centerMm ?? target.centerMm).map((v) => fmt(v)).join(", ")} mm`],
        target.axis && ["Axis", target.axis.map((v) => fmt(v)).join(", ")],
        mask && ["Triangles", `${mask.triangles.toLocaleString("en-US")}${mask.shells > 1 ? ` · ${mask.shells} parts` : ""}`],
        r.source?.section && ["Captured from", "Z section"],
        !r.available && ["Mask", r.reason, { cls: "na" }],
    ];
}

function regionInspector(r) {
    const version = versionsOf().find((v) => v.id === state.placement?.version);
    const scope = version && `${versionName(version)} › ${state.placement.label}`;
    const links = r.toolpathKeys.map(sliceById).filter(Boolean);
    const fixed = r.target.shape === "height";
    return [
        facts([...regionFacts(r), scope && ["Placement", scope],
            scope && r.span && !fixed && ["Print Z", `${fmt(r.span.fromMm)}–${fmt(r.span.toMm)} mm`]]),
        scope && !r.span && el("p", { class: "result error", text: r.spanError ?? "Print Z unavailable" }),
        heading(`Toolpaths (${links.length})`),
        ...links.map((s) => el("p", {}, relatedLink(sliceNames.get(s), s.id))),
    ].filter(Boolean);
}

function sliceInspector(slice) {
    const tp = state.toolpath?.key === slice.id ? state.toolpath : state.partner?.key === slice.id ? state.partner : null;
    const note = slice.placementError ? el("p", { class: "muted", text: slice.placementError }) : "";
    const version = versionsOf().find((v) => v.id === slice.modelId);
    const profile = profileById(slice.profileId);
    const inputs = slice.inputs;
    const modifiers = modifierStatus(slice);
    const region = regionById(slice.regionId);
    const placement = slicePlacement(slice);
    const center = placement?.options.center;
    const pose = center && !inputs?.placement?.includes(" mm") ? placement.label : inputs?.placement ?? placement?.label;
    const header = [facts([
        ["Model", version ? relatedLink(versionName(version), version.id) : inputs?.version ?? "Not recorded"],
        ["Placement", pose ?? "Not recorded"],
        ["Slice profile", profile ? relatedLink(profileNames.get(profile), profile.profileId) : state.profileError ? "Unavailable" : "Not recorded"],
        slice.resolutionChanges?.length && ["Different", slice.resolutionChanges.join(", ")],
        slice.binding.state === "stale" && ["Job", "Changed since listing"],
        region && ["Region", relatedLink(regionCaption(region), region.regionId)],
        (modifiers || !tp || !slice.modifiers?.length) && ["Modifiers", modifiers ??
            ([inputs?.region, inputs?.local].filter(Boolean).join(" · ") || "Details unavailable")],
    ]), note];
    if (tp) return [...header, ...toolpathInspector(tp)];
    return [
        ...header,
        slice.preset || slice.engine ? el("p", { class: "sub", text: [slice.preset, slice.engine].filter(Boolean).join(" · ") }) : "",
        facts([
            slice.createdAt ? ["Sliced", new Date(slice.createdAt).toLocaleString()] : null,
            slice.sliceId ? ["Folder", `slices/${slice.sliceId}`, { cls: "mono" }] : null,
            ["G-code", "Read when shown", { cls: "na" }],
            survivalFact(slice),
        ]),
    ];
}

const isUnsupported = (rule) => checkFamily(rule) === "unsupported_extrusion";

function findingsFor(id) {
    const items = (state.annotations ?? []).filter((a) => a.comparisonId === id);
    const changes = comparisonById(id)?.findingChanges;
    const rows = changes ? findingRows(changes).map(([label, value, title]) => [label, value, title ? { title, describe: true } : {}])
        : items.length ? [["Review items", String(items.length)]] : [];
    return rows.length ? [heading("Findings"), facts(rows)] : [];
}

function deltaTable(columns, rows) {
    const table = el("table", { class: "delta" }, el("tr", {}, ...columns.map((c) => el("th", { scope: "col" }, c))));
    for (const row of rows) table.append(el("tr", {}, ...row.map((cell) => (cell instanceof Node ? el("td", {}, cell) : el("td", { text: cell })))));
    return table;
}

function signed(delta, format) {
    if (!Number.isFinite(delta)) return "";
    const value = format(Math.abs(delta));
    return `${value === format(0) ? "±" : delta > 0 ? "+" : "−"}${value}`;
}

function comparisonFigures({ a, b, delta, reason, source }, format, unit) {
    const value = (v) => Number.isFinite(v) ? el("span", { text: format(v), title: [`${v} ${unit}`, source].filter(Boolean).join(" · ") }) : "–";
    const text = Number.isFinite(a) && Number.isFinite(b) ? signed(delta, format) : "";
    return [value(a), value(b), el("span", { text: text || "–", title: text ? `${delta} ${unit}` : reason ?? "" })];
}

function replayDifferences(c, lead) {
    const diff = c.detail.differences;
    if (!diff.reasons.length && !Object.values(diff.counts).some(Boolean)) return [];
    const out = [];
    for (const reason of diff.reasons) lead.push(el("p", { class: "muted", text: reason }));
    const describe = (move) => {
        if (!move) return "–";
        const layer = move.layer == null ? "" : `Layer ${move.layer + 1} · `;
        const path = move.arc ? ` · ${move.arc[0] ? "G2" : "G3"} I${move.arc[1]} J${move.arc[2]}` : "";
        const text = move.text ?? `T${move.tool} · ${move.from.join(", ")} → ${move.to.join(", ")}${path} · E${move.de}${move.diameter ? ` · Ø${move.diameter}` : ""}`;
        return `${layer}line ${move.line} · ${text}`;
    };
    for (const [key, label] of [["extrusion", "Extrusion"], ["travel", "Travel and other commands"], ["progress", "Progress"], ["annotations", "Annotations"]]) {
        if (!diff.counts[key]) continue;
        const command = key === "travel" && c.detail.verification?.command;
        const details = el("details", { class: "replay-details" }, el("summary", { text: command ? `${command} changed` : `${label} · ${diff.counts[key]}` }));
        const render = async () => {
            if (!details.open || details.childElementCount > 1) return;
            const pending = el("p", { role: "status", text: "Loading…" });
            details.append(pending);
            try {
                const rows = await postAction({ kind: "replay_rows", inputHash: c.detail.inputHash, field: key });
                if (!details.isConnected) return;
                pending.replaceWith(deltaTable([toolpathMark("a"), toolpathMark("b")], rows.map(({ a, b, rounding, change }) =>
                    [describe(a), `${describe(b)}${rounding ? " · rounding" : change ? ` · ${change}` : ""}`])));
            } catch (error) {
                pending.textContent = `Details unavailable: ${error.message}`;
            }
        };
        const id = `${c.id}:${key}`;
        details.open = expanded.has(id);
        render();
        details.addEventListener("toggle", () => {
            if (details.open) expanded.add(id);
            else expanded.delete(id);
            render();
        });
        if (command || key === "extrusion") lead.push(details);
        else out.push(details);
    }
    return out.length ? [heading("Differences", "gcode"), ...out] : [];
}

function geometryText(name) {
    const label = el("span", { class: "nm" });
    for (const piece of name.split(/(?<=[_/])/)) {
        if (label.hasChildNodes()) label.append(el("wbr"));
        label.append(piece);
    }
    return label;
}

const volumeAmount = (n) => !Number.isFinite(n) ? "Unavailable" : n > 0 && n < 0.005 ? "<0.01" : fmt(n);

function geometryVolumes(c) {
    const totals = c.volumesMm3;
    const material = c.material?.status === "completed" ? c.material : null;
    if (!totals && !material) return [];
    const head = heading("Volumes (mm³)", "stl");
    const rows = [];
    if (totals) rows.push(["Total", volumeAmount(totals.a), volumeAmount(totals.b), signed(totals.delta, (n) => fmt(n, n < 0.005 ? 3 : 2)) || "–"]);
    if (material) rows.push(["Only here", volumeAmount(material.a?.volumeMm3), volumeAmount(material.b?.volumeMm3), ""]);
    const table = deltaTable(["", sideMark(c, "a"), sideMark(c, "b"), "Δ"], rows);
    table.classList.add("numeric");
    if (material) table.append(el("tr", {}, el("td", { text: "Both" }), el("td", { colspan: "2", text: volumeAmount(material.both?.volumeMm3) }), el("td")));
    const reasons = ["a", "b"].flatMap((side) => {
        const letter = side.toUpperCase(), reason = totals?.[`reason${letter}`];
        return totals && !Number.isFinite(totals[side]) && reason ? [[`${letter} volume`, reason]] : [];
    });
    return [head, table, ...(reasons.length ? [facts(reasons)] : [])];
}

function comparisonInspector(c) {
    const version = (side) => c.kind === "geometry" ? geometryVersion(c, side) : inputVersion(sliceById(c[side]), c.sides[side]);
    const parts = sideParts(c, { a: version("a"), b: c.b && version("b") });
    const profile = parts.find((p) => p.label === "Slice profile");
    if (profile && !c.detail?.unavailable && c.detail?.origin !== "re-slice") {
        for (const side of ["a", "b"]) {
            const p = profileById(c.sides[side].profileId);
            if (p) profile[side] = profileNames.get(p);
        }
        profile.changed = profile.a !== profile.b;
    }
    const link = (side) => {
        const button = relatedLink(sideName(c, side), c[side], side);
        return el("div", { class: "side-link" }, sideMark(c, side), button);
    };
    const jobs = c.kind === "toolpath" && !c.detail?.unavailable;
    const namedByProfile = jobs && profile?.changed && ["a", "b"].every((k) => profile[k] === sideName(c, k));
    const outcome = replayOutcome(c.detail);
    const out = [];
    if (outcome.length) {
        out.push(facts(outcome));
        const { project = [], standalone = [] } = c.detail.verification ?? {};
        if (project.length || standalone.length) {
            out.push(el("details", { "data-section": "verification" },
                el("summary", { text: `Failed checks · ${project.length + standalone.length}` }),
                facts([project.length && ["Project", project.join(", ")], standalone.length && ["Standalone", standalone.join(", ")]])));
        }
    }
    if (jobs) out.push(link("a"), link("b"));
    if (!outcome.length && c.summary) out.push(el("p", { class: "description", text: c.summary }));
    const differences = c.detail?.differences ? replayDifferences(c, out) : [];
    if (jobs && c.open && c.layers && state.toolpath && state.partner) {
        const rail = railTp().layers;
        const stacks = interfaceStacks(sliceById(c.a), sliceById(c.b), rail);
        if (stacks.length) out.push(heading("Support interface", "gcode"), ...stacks.map((s) => interfaceTable(c, s, stacks.length > 1)));
        const linked = stacks.some((s) => s.rows.some((r) => r.z === c.currentLayer?.zMm));
        const rows = [...(linked ? [] : layerPaths(c.currentLayer)), ...layerParts(c.detail.layers, c.currentLayer)];
        if (rows.length || c.currentLayer) out.push(heading("Layers", "gcode"));
        if (rows.length) out.push(rows.every((row) => row.span) ? facts(rows.map((row) => [row.label, row.span])) : abTable(c, rows));
        if (c.currentLayer) out.push(layerAmounts(c));
    }
    const drying = outcome.length ? new Set(c.detail.verification?.drying) : new Set();
    const lists = parts.filter((p) => drying.has(p.title));
    out.push(abTable(c, parts.filter((p) => (!namedByProfile || p !== profile) && !drying.has(p.title))));
    if (c.kind === "toolpath") {
        const d = c.detail ?? {};
        const common = Object.entries(c.sides.a.overrides ?? {}).filter(([key, v]) =>
            JSON.stringify(v) === JSON.stringify(c.sides.b.overrides?.[key]));
        if (common.length && !d.unavailable && d.origin !== "re-slice") {
            out.push(el("details", { "data-section": "common" }, el("summary", { text: "Shared requests" }), overrideFacts(common)));
        }
        const sideColumns = () => [toolpathMark("a"), toolpathMark("b")];
        const measured = (d.modifiers ?? []).filter((r) => r.inside);
        if (measured.length) {
            out.push(heading("Local modifier", "gcode"));
            for (const r of measured) {
                const key = r.change === "removed" ? c.a : c.b;
                const slice = sliceById(key);
                const before = r.change === "changed" && sliceById(c.a);
                const titles = [before && modifierTitle(c, before), modifierTitle(c, slice) ?? slice?.settingsLabel ?? r.id];
                if (measured.length > 1) out.push(el("p", { text: titles.filter(Boolean).join(" → ") }));
                const rows = [];
                const add = (name, a, b, format = fmt) => {
                    const text = (v) => Number.isFinite(v) ? format(v) : "–";
                    if (Number.isFinite(a) || Number.isFinite(b)) rows.push([name, text(a), text(b)]);
                };
                add("Wall passes", ...r.passes);
                if (r.outsidePasses) add("Outside passes", ...r.outsidePasses);
                if (r.boundary) add("Boundary passes", ...r.boundary);
                if (r.layers[0] !== r.layers[1]) add("Object layers", ...r.layers);
                for (const [field, name] of [["sparseMm", "Sparse path"], ["wallMm", "Wall path"], ["supportMm", "Support"], ["transitionMm", "Transition"], ["interfaceMm", "Interface"]]) {
                    for (const [region, suffix] of [[r.inside, ""], [r.outside, " outside"]]) {
                        const d = region[field];
                        if (d?.baseline || d?.candidate) add(name + suffix, d.baseline, d.candidate, pathLength);
                    }
                }
                if (rows.length) out.push(deltaTable(["", ...sideColumns()], rows));
            }
        }
        const estimates = (rows) => {
            const content = [deltaTable(["", ...sideColumns(), "Δ"], rows.map(({ label, index, unit, values }) =>
                [index ? slotLabel(index, label) : label, ...comparisonFigures(values, estimateFormat[unit], unit)]))];
            for (const { label, values } of rows) {
                if (!values.reason) continue;
                const text = label === "Print time" && values.reason.includes("different sources") ? "Different time sources" : `${label}: ${values.reason}`;
                content.push(el("p", { class: "muted", title: values.reason, text }));
            }
            return content;
        };
        const totals = estimateRows(d);
        if (totals.length) out.push(heading("Estimates", "estimate"), ...estimates(totals));
        for (const [label, block] of [["Support material", d.support], ["Raft and draft shield", d.auxiliary]]) {
            if (!block) continue;
            const row = (s) => [s.role === "total" ? "Total" : roleName(s.role), ...comparisonFigures(s, gramsText, "g")];
            const rows = block.total && block.rows.length > 1 ? [...block.rows, block.total] : block.rows;
            out.push(heading(label, "gcode"), deltaTable(["", ...sideColumns(), "Δ"], rows.map(row)));
        }
        if (d.filaments?.length) out.push(filamentDetails(d.filaments.length, ...estimates(
            d.filaments.map((slot) => ({ label: slot.material, index: slot.index, unit: "g", values: slot })))));
        if (d.resets?.length) {
            out.push(heading("Reset on open", "report"), deltaTable(["Setting", "Project", "On open"], d.resets.map((r) =>
                [el("span", { title: r.key, text: r.label }), String(r.project), String(r.system)])));
        }
        out.push(...differences);
        if (lists.length) out.push(el("details", { "data-section": "drying" },
            el("summary", { text: `Filament drying lists · ${lists.length}` }), abTable(c, lists)));
        out.push(...findingsFor(c.id));
        return out;
    }
    out.push(...geometryVolumes(c));
    const diff = c.diffReport;
    if (diff?.mode === "report") {
        const report = diff.report;
        const rows = [["Status", report.status ?? "Missing"]];
        if (report.reason !== undefined) rows.push(["Reason", String(report.reason)]);
        for (const key of ["net_boolean_volume_delta_mm3", "surface_area_delta_mm2", "tolerance_mm3", "byte_identical"]) {
            if (report[key] !== undefined) rows.push([key, typeof report[key] === "number" ? fmt(report[key], 4) : String(report[key])]);
        }
        if (report.topology_note) rows.push(["topology_note", String(report.topology_note)]);
        for (const role of ["baseline", "candidate"]) {
            const hash = diff.inputHashCheck[role];
            if (hash !== "match") rows.push([`${titleCase(role)} hash`, hash, hash === "MISMATCH" ? { cls: "bad" } : {}]);
        }
        out.push(heading("Result", "diff"), facts(rows));
    }
    return [...out, ...findingsFor(c.id)];
}

function interfaceTable(c, stack, multiple) {
    const count = (side) => el("th", { scope: "col" }, sideMark(c, side), ` ${stack[side]} layer${stack[side] === 1 ? "" : "s"}`);
    const table = el("table", { class: "sides interface" });
    const surface = `${titleCase(stack.face)} · ${stack.surfaceMm} mm`;
    if (multiple) table.append(el("caption", { text: surface }));
    table.append(el("tr", {}, el("th", { scope: "col", text: "Print Z" }), count("a"), count("b")));
    for (const { z, index, contact, a, b } of stack.rows) {
        const height = `${Number.isInteger(z) ? z.toFixed(1) : z} mm`;
        const jump = el("button", { type: "button", class: "review-link", text: height, "aria-label": `Show Print Z ${height}`,
            "aria-current": String(index === shownLayer()), "data-inspector-action": `interface-${surface}-${index}` });
        jump.addEventListener("click", () => railMove("top", index));
        const cell = (present) => el("td", { text: contact ? "Contact" : present ? "Interface" : "None" });
        table.append(el("tr", {}, el("th", { scope: "row" }, jump), cell(a), cell(b)));
    }
    return table;
}

function layerAmounts(c) {
    const current = c.currentLayer;
    const details = el("details", { "data-section": "layer-amounts" },
        el("summary", { "data-inspector-action": "layer-amounts", text: `Path and filament by role · ${current.zMm} mm` }));
    const roles = Object.entries(current.roles);
    const reasons = new Set();
    for (const [key, label] of [["pathMm", "Path"], ["filamentMm", "Filament"]]) {
        const rows = [...roles, ["total", current]].map(([role, amounts]) => {
            const { baseline, candidate, delta, reason } = amounts[key];
            if (reason) reasons.add(`${roleName(role)}: ${reason}`);
            const value = (v) => Number.isFinite(v) ? String(v) : "Unavailable";
            return [roleName(role), value(baseline), value(candidate), signed(delta, String) || "Unavailable"];
        });
        details.append(deltaTable([`${label} (mm)`, sideMark(c, "a"), sideMark(c, "b"), "B − A"], rows));
    }
    for (const reason of reasons) details.append(el("p", { class: "muted", text: reason }));
    return details;
}

function sideTitle(c, side) {
    if (c.kind === "geometry") {
        const layer = layers.get(c[side])?.layer;
        return [geometryVersion(c, side), layer?.info.source.sha256].filter(Boolean).join("\n");
    }
    const slice = sliceById(c[side]);
    return slice ? [sliceSource(slice), slice.preset, c.sides[side].sha256, slice.sliceId].filter(Boolean).join("\n") : sideName(c, side);
}

function sideMark(c, side) {
    const mark = toolpathMark(side);
    mark.title = sideTitle(c, side);
    return mark;
}

// One table for anything shown per side: a value both sides share spans both columns, muted.
function abTable(c, parts) {
    const table = el("table", { class: "sides" }, el("tr", {}, el("th", {}), el("th", { scope: "col" }, sideMark(c, "a")), el("th", { scope: "col" }, sideMark(c, "b"))));
    let group;
    for (const p of parts) {
        if (p.group && group !== p.group) table.append(el("tr", {}, el("th", { class: "setting-group", colspan: "3", text: p.group })));
        group = p.group;
        const changed = p.changed ?? p.a !== p.b;
        const row = el("tr", { class: [p.sub && !p.group && "sub", p.note && "note"].filter(Boolean).join(" "), ...(p.title ? { title: p.title } : {}) },
            el("th", { scope: "row", text: p.label }));
        // A value only one side recorded splits the row without counting as a change.
        const muted = changed ? "" : "same";
        if (p.span || (!changed && p.a === p.b)) row.append(el("td", { colspan: "2", class: muted, text: p.span ?? p.a }));
        else row.append(el("td", { class: muted, text: p.a }), el("td", { class: muted, text: p.b }));
        table.append(row);
    }
    return table;
}

// ---------- Toolpath inspector ----------

const materialName = (m) => m.material ?? m.preset?.split(" @")[0] ?? "Filament";
const routedName = (m) => `${materialName(m)}${m.nozzle ? ` · Nozzle ${m.nozzle}` : ""}`;
const routedSlot = (m) => `${m.index} ${routedName(m)}`;

// A single-filament job keeps the slicer's original total rather than a separate slot breakdown.
function displayMaterials(tp) {
    const { materials, filament, estimates } = tp.overview ?? {};
    if (materials?.length > 1) return materials;
    return [{ index: 1, preset: filament, lengthMm: estimates?.filamentLengthMm?.value, lengthSource: estimates?.filamentLengthMm?.source,
        weightG: estimates?.filamentWeightG?.value, weightSource: estimates?.filamentWeightG?.source }];
}

function toolSwitches(tp, tools) {
    if (!tools) return "0";
    const events = tools.events.filter((e) => e.layer >= 0);
    const layers = [...new Set(events.map((e) => e.layer))];
    if (!layers.length) return tools.beforeFirstLayer ? `${tools.changes} · ${tools.beforeFirstLayer} before layer 1` : String(tools.changes);
    const label = `${tools.changes} · ${layers.length > 1 ? "Layers" : "Layer"} ${layers.slice(0, 3).map((l) => l + 1).join(", ")}${layers.length > 3 || tools.more ? "…" : ""}`;
    const jump = (next) => {
        const index = railTp() === tp ? next : nearestLayer(railTp().layers, tp.layers[next][0]);
        postUi({ kind: "toolpath", slice: railTp().key, layer: index, visible: true });
        if (narrow.matches) setDrawer(false);
    };
    const link = inspectorLink(label, () => jump(layers[(layers.indexOf(tp.view.layer) + 1) % layers.length]));
    link.dataset.inspectorAction = "switch";
    const command = (e) => `${e.layer < 0 ? "Start" : `Layer ${e.layer + 1}`} · T${e.from} → T${e.to} · Line ${e.line}`;
    link.title = tools.events.map(command).join("\n");
    if (tools.changes <= 3 && tools.changes === layers.length) return link;
    const details = el("details", { "data-section": "commands" }, el("summary", { "data-inspector-action": "commands", text: "By command" }));
    for (const e of tools.events) {
        const text = command(e);
        const row = e.layer < 0 ? el("span", { text }) : inspectorLink(text, () => jump(e.layer));
        row.dataset.inspectorAction = `command-${e.line}`;
        details.append(el("p", {}, row));
    }
    const more = (tools.more ?? 0) + (tools.recordsDropped ?? 0);
    if (more) details.append(el("p", { class: "muted", text: `${more} more changes` }));
    return el("div", {}, link, details);
}

function filamentDetails(count, ...content) {
    return el("details", { "data-section": "filaments" }, el("summary", { text: `Filament estimates (${count})` }), ...content);
}

function filamentTable(materials) {
    const table = deltaTable(["Filament", "Length", "Weight"], []);
    table.classList.add("filament-table");
    const amount = (value, unit, format, source) => el("td", { text: Number.isFinite(value) ? format(value) : "–",
        title: Number.isFinite(value) ? [`${value} ${unit}`, source].filter(Boolean).join(" · ") : "Not reported" });
    for (const m of materials) {
        const label = el("span", { class: "slot-label", title: [m.preset, routedSlot(m)].filter(Boolean).join(" · ") },
            swatchOf(slotColor(m)), slotNumber(m.index), materialName(m));
        table.append(el("tr", {}, el("td", {}, label), amount(m.lengthMm, "mm", filamentText, m.lengthSource),
            amount(m.weightG, "g", gramsText, m.weightSource)));
        const parts = [["Model", m.modelWeightG], ["Support", m.supportWeightG], ["Prime tower", m.primeTowerWeightG],
            ["Flush", m.flushWeightG], ["Purge", m.purgeWeightG]];
        for (const [name, weight] of parts) {
            if (!Number.isFinite(weight)) continue;
            table.append(el("tr", { class: "slot-part" }, el("td", { text: name, colspan: "2" }), amount(weight, "g", gramsText, m.source)));
        }
    }
    return table;
}

function interfaceFacts(slice, materials) {
    const checks = slice.supportInterface ?? [];
    const incomplete = checks.filter((r) => r.status !== "completed");
    const patches = (name) => checks.find((r) => r.rule === `slice.interface${name}`)?.observed?.patches?.filter((p) => typeof p === "object") ?? [];
    const assignment = patches("Material"), layers = patches("Layers"), contact = patches("Contact");
    if (!incomplete.length && !assignment.length && !layers.length && !contact.length) return [];
    const rows = [];
    const slots = new Set(assignment.flatMap((p) => p.slots));
    if (slots.size) rows.push(["Filament", el("div", {}, ...[...slots].map((index) =>
        slotLabel(index, routedName(materials.find((m) => m.index === index) ?? { index }))))]);
    const assigned = assignment[0]?.assigned;
    if (assigned && (slots.size !== 1 || !slots.has(assigned))) rows.push(["Expected", `Filament ${assigned}`, { cls: "bad" }]);
    for (const [i, count] of layers.entries()) {
        const label = `${titleCase(count.face)}${layers.filter((p) => p.face === count.face).length > 1 ? ` Z ${count.surfaceMm}` : ""}`;
        const area = contact[i];
        if (area?.gapMm != null) rows.push([`${label} gap`, `${area.gapMm} mm${area.expectedGapMm != null && area.expectedGapMm !== area.gapMm ? ` · Expected ${area.expectedGapMm} mm` : ""}`]);
        rows.push([`${label} layers`, `${count.count} emitted${count.expected == null ? "" : ` · ${count.expected} configured`}`]);
        if (count.heights?.length) rows.push(["Print Z", `${count.heights.join(", ")} mm`]);
        if (area) rows.push([`${label} overlap`, `${fmt(area.overlapMm2, 2)}${area.targetMm2 != null ? ` of ${fmt(area.targetMm2, 2)}` : ""} mm²`,
            { title: `Sampling difference ${area.samplingDeltaMm2} mm²` }]);
    }
    const remaining = checks.find((r) => r.rule === "slice.interfaceLayers")?.observed?.patches?.at(-1);
    if (typeof remaining === "string") rows.push(["Contacts", remaining]);
    if (incomplete.length) rows.push(["Analysis", analysisFact({ incomplete, coverage: incomplete[0].coverage }, null, { sliceKey: slice.id })]);
    return [heading("Support interface", "gcode"), facts(rows)];
}

function toolpathInspector(tp) {
    const ov = tp.overview ?? {};
    const slice = sliceById(tp.key);
    const exportEligible = slice?.modifiers?.[0]?.exportEligible;
    const out = [
        tp.frame !== "model" ? el("p", { class: "sub", text: "Bed coordinates" }) : "",
        heading("Estimates", "estimate"),
        facts(estimateRows({ estimates: ov.estimates ?? {} }).map(({ label, unit, values }) => {
            const f = figure(["", label, values, estimateFormat[unit], unit]);
            return [label, f.text || "Not recorded", { title: f.title, describe: true }];
        })),
        ...materialFacts(ov),
        ...interfaceFacts(slice, displayMaterials(tp)),
    ];

    const multi = ov.materials?.length > 1;
    if (multi) {
        out.push(filamentDetails(ov.materials.length, filamentTable(ov.materials)),
            facts([["Tool changes", toolSwitches(tp, ov.tools)],
                ["Filament changes", ov.filamentChanges?.value == null ? "Not reported" : `${ov.filamentChanges.value} reported`]]));
    }
    const amounts = lineAmounts(tp);
    if (amounts.length) out.push(el("details", { "data-section": "amounts" }, el("summary", { text: "By line type" }), facts(amounts)));
    out.push(heading("Job details", "gcode"));
    if (ov.error) out.push(el("p", { class: "result error", text: `Toolpath details unavailable: ${ov.error}` }));
    const engine = ov.engine?.name ? [ov.engine.name, ov.engine.version].filter(Boolean).join(" ") : null;
    const presetText = (p) => (p.used && p.requested && p.used !== p.requested ? `${p.used} (asked for ${p.requested})` : p.used ?? p.requested ?? "Unavailable");
    out.push(facts([
        ["Engine", engine ?? "Unavailable", engine ? {} : { cls: "na", title: "Not recorded with this G-code" }],
        ...(ov.presets ?? []).map((p) => [p.what, presetText(p), p.status === "mismatch" ? { cls: "bad", title: "The toolpath used a different preset than requested" } : {}]),
        ov.sliceId ? ["Job", ov.sliceId, { cls: "mono" }] : null,
        ["Layers", String(tp.layers.length)],
        survivalFact(slice),
        typeof exportEligible === "boolean" ? ["Editable 3MF", exportEligible ? "Settings supported" : "Not supported",
            exportEligible ? { title: "Bambu Studio retained these settings on a test model." } : {}] : null,
    ]));
    const settings = [];
    if (ov.settings?.length) {
        settings.push(facts(ov.settings.filter((s) => !ov.overrides?.some((o) => o.key === s.key)).map((s) => [s.label,
            `${settingValue(s.key, s.value)}${s.unit && s.unit !== "count" && !String(s.value).endsWith("%") ? ` ${s.unit}` : ""}`])));
    } else if (ov.settingsUnavailable) {
        out.push(el("p", { class: "muted", text: ov.settingsUnavailable }));
    }
    if (ov.overrides?.length) {
        settings.push(facts(ov.overrides.map((o) => {
            const label = settingName(o.key), requested = settingValue(o.key, o.requested), effective = settingValue(o.key, o.effective);
            if (o.status === "match") return [label, effective, { title: `${o.key} · Requested ${o.requested}` }];
            if (o.status === "mismatch") return [label, `${effective} · Requested ${requested}`, { cls: "bad" }];
            return [label, `Not recorded · Requested ${requested}`, { cls: "na", title: o.reason ?? "" }];
        })));
    }

    if (multi && settings.length) out.push(el("details", { "data-section": "settings" },
        el("summary", { "data-inspector-action": "settings", text: `Effective settings${ov.mismatches ? ` · ${ov.mismatches} different` : ""}` }), ...settings));
    else if (settings.length) out.push(heading("Effective settings", "gcode"), ...settings);
    out.push(...modifierFacts(slice, ov.settings));
    return out;
}

function materialFacts(ov) {
    const out = [];
    for (const [label, block] of [["Support material", ov.support], ["Raft and draft shield", ov.auxiliary]]) {
        if (!block) continue;
        out.push(heading(label, "gcode"));
        const mass = (label, value, reason) => Number.isFinite(value) ? [label, gramsText(value), { title: `${value} g` }]
            : [label, "Unavailable", { cls: "na", title: reason }];
        if (!block.rows.length) {
            out.push(el("p", { class: "muted", text: block.reason ?? "Supports are on, but the G-code has no support lines." }));
        } else {
            out.push(facts([...block.rows.map((r) => mass(roleName(r.role), r.weightG, r.reason)),
                block.rows.length > 1 && block.totalWeightG !== undefined ? mass("Total", block.totalWeightG, block.reason) : null]));
        }
    }
    return out;
}

// ---------- Compare bar ----------

function flipSwitch(plan) {
    const geometry = plan.kind === "geometry";
    const group = el("div", { class: "seg showing", role: "radiogroup", "aria-label": "On screen (Space flips)" });
    const show = (showing) => {
        if (!geometry || showing !== plan.showing) postUi({ kind: "compare", op: "show", id: plan.id, showing });
    };
    for (const side of ["a", "b"]) {
        const checked = plan.showing === side;
        const button = el("button", { type: "button", role: "radio", "aria-checked": String(checked) });
        if (geometry) {
            const label = sideLabel(plan.c, side);
            button.setAttribute("aria-label", label.textContent);
            button.tabIndex = checked ? 0 : -1;
            button.append(label);
        } else {
            button.title = sideName(plan.c, side);
            button.setAttribute("aria-label", `${side.toUpperCase()}: ${button.title}`);
            button.append(toolpathMark(side));
        }
        button.addEventListener("click", () => show(side));
        group.append(button);
    }
    if (geometry) {
        group.setAttribute("aria-keyshortcuts", "Space");
        group.addEventListener("keydown", (event) => {
            if (event.altKey || event.metaKey || event.ctrlKey) return;
            if (![" ", "ArrowUp", "ArrowLeft", "ArrowRight", "ArrowDown", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.key === "Home") show("a");
            else if (event.key === "End") show("b");
            else if (!event.repeat) flipSides();
        });
    }
    return group;
}

function renderCompareBar() {
    const bar = $("compare-bar");
    const plan = comparePlan();
    $("viewport").classList.toggle("comparing", Boolean(plan));
    const split = plan?.mode === "side";
    $("viewport").classList.toggle("split", split);
    bar.hidden = !plan;
    const geometry = plan?.kind === "geometry";
    const focused = bar.contains(document.activeElement) ? document.activeElement : null;
    bar.classList.toggle("geometry-bar", geometry);
    const sides = $("side-labels");
    sides.hidden = !split && (geometry || plan?.mode !== "flip");
    sides.setAttribute("aria-hidden", String(sides.hidden));
    if (sides.hidden) sides.replaceChildren();
    if (!plan) return;
    const c = plan.c;
    const modes = el("div", { class: "seg", role: "group", "aria-label": "Compare view" });
    for (const [mode, label] of [["flip", "Flip"], ["overlay", "Overlay"], ["side", "Side by side"]]) {
        const b = el("button", { type: "button", "aria-pressed": String(plan.mode === mode), text: label });
        b.addEventListener("click", () => postUi({ kind: "compare", op: "show", id: c.id, mode }));
        modes.append(b);
    }
    let onScreen;
    if (plan.mode === "flip") onScreen = flipSwitch(plan);
    else if (plan.mode === "overlay") {
        onScreen = el("span", { class: "on-screen key", role: "list", "aria-label": "Key" }, ...overlayKey(plan).map(([swatch, label, title]) =>
            el("span", { class: "key-item", role: "listitem", title }, swatch, geometry ? geometryText(label) : el("span", { text: label }))));
        const m = c.material;
        if (m && m.status !== "completed") {
            const message = m.status === "pending" ? "Classifying…" : `${m.status === "interrupted" ? "Interrupted" : "Classification unavailable"} · ${m.reason}`;
            onScreen.append(el("span", { class: "material-status", role: "status", text: message }));
            if (m.status === "interrupted") {
                const retry = el("button", { type: "button", text: "Retry" });
                retry.addEventListener("click", () => postUi({ kind: "compare", op: "show", id: c.id, retry: true }));
                onScreen.append(retry);
            }
        }
    }
    const exit = el("button", { type: "button", text: "Exit", class: "exit-comparison", title: "Exit comparison" });
    decorate(exit, "close");
    exit.setAttribute("aria-label", "Exit comparison");
    exit.addEventListener("click", () => postUi({ kind: "compare", op: "exit" }));
    const finished = el("span", { class: "finished-note muted", role: "status", title: "The rail is above this toolpath's last layer" });
    bar.replaceChildren(kindIcon(c.kind), modes, onScreen ?? "", finished, exit);
    renderFinished();
    if (split) sides.replaceChildren(el("span", {}, sideLabel(c, "a")), el("span", {}, sideLabel(c, "b")));
    else if (!sides.hidden) sides.replaceChildren(el("span", {}, sideLabel(c, plan.showing)));
    if (focused?.classList.contains("exit-comparison")) exit.focus({ preventScroll: true });
    else if (focused?.closest(".seg")) {
        const next = onScreen?.querySelector('[aria-checked="true"]') ?? modes.querySelector('[aria-pressed="true"]');
        next.focus({ preventScroll: true });
    }
}

function geometryName(c, side, suffix = "") {
    const version = geometryVersion(c, side);
    const option = sideOption(c, side);
    const name = version + suffix;
    if (!option || (option.name === version && option.role.toLowerCase() === side)) return name;
    return `${name} · ${option.role}${option.name === version ? "" : `: ${option.name}`}`;
}

// Flip, Overlay and the two panes share the mark. Only the letter ink adapts to the model color.
function geometrySide(c, side, suffix) {
    const letter = side.toUpperCase();
    const mark = el("span", { class: "swatch side-mark", text: letter });
    const color = geometryRgb(c, side);
    if (color) {
        const { r, g, b } = srgb(color);
        mark.style.background = colorCss(color);
        mark.style.color = 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? "#000" : "#fff";
    }
    const name = geometryName(c, side, suffix);
    return [el("span", { class: "side-prefix" }, mark, " - "), name, `${letter} - ${name}`];
}

function toolpathMark(side) {
    return el("span", { class: `tag-ab ${side}`, text: side.toUpperCase() });
}

function sideLabel(c, side) {
    if (c.kind === "geometry") {
        const [mark, name] = geometrySide(c, side);
        return el("span", { class: "ab geometry-id" }, mark, geometryText(name));
    }
    const name = sideName(c, side);
    const slice = sliceById(c[side]);
    const hash = c.sides[side].sha256;
    const title = slice ? [sliceSource(slice), slice.preset, hash, slice.sliceId].filter(Boolean).join("\n") : name;
    return el("span", { class: "ab", title, "aria-description": title },
        el("span", { class: "side-prefix" }, toolpathMark(side), " - "), el("span", { class: "nm", text: name }));
}

function overlayKey(plan) {
    const c = plan.c;
    if (plan.kind === "toolpath") return [
        [swatchOf(sideCss("a")), "Only A", `Only in A: ${sideName(c, "a")}`],
        [swatchOf(sideCss("b")), "Only B", `Only in B: ${sideName(c, "b")}`],
        [swatchOf(changeCss(CHANGE_BOTH)), "Both", "Matching paths in both toolpaths"],
    ];
    const inputs = overlayInputs(plan);
    return ["a", "b", "both"].map((side, i) => {
        if (c.material.status === "completed") {
            const n = c.material[side].volumeMm3;
            const [mark, text, name] = side === "both" ? [swatchOf(sideCss("both")), "Both", "Both"] : geometrySide(c, side, " only");
            const amount = Number.isFinite(n) ? `${volumeAmount(n)} mm³` : "Unavailable";
            return [mark, n === 0 || !Number.isFinite(n) ? `${text} · ${amount}` : text, `${name}: ${amount}`];
        }
        const input = inputs[i];
        if (!input) return null;
        if (side === "both") {
            const name = geometryVersion(c, input.id === plan.a ? "a" : "b");
            return [swatchOf(sideCss("context")), name, name];
        }
        if (input.group !== "diff") return geometrySide(c, side);
        const role = titleCase(input.role);
        return c[side] ? geometrySide(c, side, ` · ${role}`) : [swatchOf(colorCss(input.color)), role, role];
    }).filter(Boolean);
}

function kindIcon(kind) {
    const name = `${KIND_NAMES[kind]} comparison`;
    return el("span", { class: `kind-icon ${kind}`, role: "img", "aria-label": name, title: name }, icon(kind === "geometry" ? "kindGeometry" : "kindToolpath"));
}

function flipSides() {
    const plan = comparePlan();
    if (plan?.mode !== "flip") return false;
    postUi({ kind: "compare", op: "show", id: plan.id, showing: plan.showing === "a" ? "b" : "a" });
    return true;
}

// ---------- Popovers ----------

let pop = null;

function openPop() {
    pop = { draft: {} };
    renderPop();
    $("pop").querySelector("button[aria-pressed=true], select, input")?.focus();
}

function closePop() {
    pop = null;
    renderPop();
    const add = $("new-comparison");
    (activeTab === "compare" && add ? add : $(`tab-${activeTab}`)).focus();
}

function popFoot(label, fn, disabled) {
    const cancel = el("button", { type: "button", text: "Cancel" });
    cancel.addEventListener("click", closePop);
    const ok = el("button", { type: "button", text: label, ...(disabled ? { disabled: "" } : {}) });
    ok.addEventListener("click", fn);
    return el("div", { class: "foot" }, cancel, ok);
}

function comparePop(d) {
    const { toolpath: slices, geometry: versions } = comparisonInputs(state);
    const can = { toolpath: slices.length > 1, geometry: versions.length > 1 };
    d.kind ??= can.toolpath ? "toolpath" : "geometry";
    const items = d.kind === "toolpath" ? slices.map((s) => [s.id, sliceNames.get(s)]) : versions.map((v) => [v.id, versionName(v)]);
    if (!can[d.kind] || [d.a, d.b].some((chosen) => chosen && !items.some(([id]) => id === chosen))) {
        const close = el("button", { type: "button", text: "Close" });
        close.addEventListener("click", closePop);
        return [el("h3", { text: "Compare" }), el("p", { text: "Selected input unavailable." }), close];
    }
    d.a ??= items[0][0];
    d.b ??= items[1][0];
    const both = can.geometry && can.toolpath;
    const kinds = el("div", { class: "seg", role: "group", "aria-label": "Kind" });
    for (const kind of both ? ["toolpath", "geometry"] : []) {
        const b = el("button", { type: "button", "aria-pressed": String(d.kind === kind), text: KIND_NAMES[kind] });
        b.addEventListener("click", () => {
            pop.draft = { kind };
            renderPop();
        });
        kinds.append(b);
    }
    const pick = (side) => {
        const select = el("select", { "aria-label": side.toUpperCase() });
        for (const [id, label] of items) {
            const duplicate = items.some(([other, name]) => id !== other && name === label);
            select.append(el("option", { value: id, text: duplicate ? `${label} · ${id}` : label }));
        }
        select.value = d[side];
        select.title = select.selectedOptions[0]?.textContent ?? "";
        select.addEventListener("change", () => {
            d[side] = select.value;
            renderPop();
        });
        return select;
    };
    const same = d.a === d.b;
    const existing = (state.comparisons ?? []).find((c) => c.kind === d.kind && c.a === d.a && c.b === d.b);
    const add = () => {
        closePop();
        if (existing) {
            if (existing.id === state.compare?.id) return selectObject(existing.id);
            submit({ kind: "compare", op: "show", id: existing.id }, () => selectObject(existing.id));
            return;
        }
        submit({ kind: "compare", op: "add", comparisonKind: d.kind, a: d.a, b: d.b }, (result) => {
            if (result?.id) selectObject(result.id);
            showToast("Added to Comparisons");
        });
    };
    return [
        el("h3", { text: both ? "Compare" : can.toolpath ? "Compare toolpaths" : "Compare versions" }),
        both ? el("div", { class: "row" }, el("span", { text: "Kind" }), kinds) : "",
        el("div", { class: "row" }, el("span", { class: "tag-ab a", text: "A" }), pick("a")),
        el("div", { class: "row" }, el("span", { class: "tag-ab b", text: "B" }), pick("b")),
        same ? el("p", { class: "hint", text: "Pick two different items." }) : "",
        popFoot(existing ? "Open comparison" : "Add comparison", add, same),
    ];
}

function renderPop() {
    const host = $("pop");
    host.hidden = !pop;
    if (!pop) return;
    const focus = host.contains(document.activeElement) && document.activeElement;
    const rows = comparePop(pop.draft);
    host.setAttribute("aria-label", rows[0].textContent);
    host.replaceChildren(...rows);
    if (focus) {
        const controls = [...host.querySelectorAll("button:enabled, select")];
        const target = controls.find((b) => b.tagName === focus.tagName &&
            (b.getAttribute("aria-label") ?? b.textContent) === (focus.getAttribute("aria-label") ?? focus.textContent));
        (target ?? controls[0]).focus();
    }
}

function postJson(route, body) {
    return fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

let pendingView = Promise.resolve();
function postUi(message) {
    const send = () => postAction(message).catch((error) => showToast(error.message, true));
    if (message.kind === "checkpoint") return send();
    pendingView = pendingView.then(send);
    return pendingView;
}

// ---------- Toolbar ----------

function fitView() {
    setView(currentPreset, { refitOnly: true });
    checkpoint();
}
$("fit").addEventListener("click", fitView);
$("fit-plate").addEventListener("click", () => {
    closeViewMenu(true);
    setView(currentPreset, { refitOnly: true, plate: true });
    checkpoint();
});
decorate($("review-back"), "back");
$("review-back").append(el("span", { class: "back-number", "aria-hidden": "true" }));
$("review-back").addEventListener("click", () => {
    flushRail();
    postUi({ kind: "review_back" });
});
for (const [i, button] of [...$("render-style").children].entries()) {
    button.addEventListener("click", () => {
        if (state.view.translucent !== Boolean(i)) postUi({ kind: "rendering", translucent: Boolean(i) });
        closeViewMenu(true);
    });
}

function closeViewMenu(focusButton = false) {
    $("view-menu").hidden = true;
    $("view-button").setAttribute("aria-expanded", "false");
    if (focusButton) $("view-button").focus();
}

$("view-button").addEventListener("click", (event) => {
    event.stopPropagation();
    const menu = $("view-menu");
    if (!menu.hidden) return closeViewMenu();
    menu.hidden = false;
    $("view-button").setAttribute("aria-expanded", "true");
    (menu.querySelector("[aria-current=\"true\"]") ?? menu.querySelector("button")).focus();
});
$("view-menu").addEventListener("keydown", (event) => {
    const items = [...$("view-menu").querySelectorAll("button")].filter((b) => b.offsetWidth);
    const i = items.indexOf(document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        items[(i + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
    } else if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        items.at(event.key === "Home" ? 0 : -1)?.focus();
    } else if (event.key === "Escape") {
        event.stopPropagation();
        closeViewMenu(true);
    } else if (event.key === "Tab") closeViewMenu();
});
document.addEventListener("click", (event) => {
    if (!$("view-menu").hidden && !event.target.closest(".menu")) closeViewMenu();
});
for (const button of document.querySelectorAll("#view-menu [data-camera]")) {
    button.addEventListener("click", () => {
        const preset = button.dataset.camera;
        setView(preset);
        postUi({ kind: "camera", preset, camera: captureCamera() });
        closeViewMenu(true);
        renderToolbar();
    });
}

// ---------- Drawer and tabs ----------

const narrow = window.matchMedia("(max-width: 720px)");
$("drawer-toggle").append(icon("menu"));
function renderSheet() {
    const question = state?.annotations.find((a) => a.itemId === (state.navigation.returnTo?.itemId ?? openThread));
    const sheet = $("sheet");
    sheet.textContent = question ? `#${question.no} · ${question.text}` : destination(activeTab) === "review" ? "Review" : "Inspect";
    sheet.title = sheet.textContent;
}
$("sheet").addEventListener("click", () => {
    setDrawer(true);
    $(`tab-${destination(activeTab)}`).focus();
});
function setDrawer(open) {
    if (!open) highlightModifier(false);
    document.body.classList.toggle("drawer-open", open);
    requestRender();
    const toggle = $("drawer-toggle");
    toggle.setAttribute("aria-expanded", String(open));
    $("sheet").setAttribute("aria-expanded", String(open));
    if (state) renderSheet();
    toggle.setAttribute("aria-label", open ? "Hide panel" : "Show panel");
    toggle.title = open ? "Hide panel" : "Show panel";
    toggle.replaceChildren(icon(open ? "close" : "menu"));
}
$("drawer-toggle").addEventListener("click", () => setDrawer(!document.body.classList.contains("drawer-open")));
narrow.addEventListener("change", () => setDrawer(false));

function rememberScroll(tab) {
    if (tab !== "review") (selected[tab] ? drillScroll : listScroll)[tab] = currentPanel().scrollTop;
}

function restoreScroll(tab) {
    if (tab !== "review") currentPanel().scrollTop = (selected[tab] ? drillScroll : listScroll)[tab] ?? 0;
    scrollPending = false;
}

function showTab(name, render = true) {
    const changed = name !== activeTab;
    if (changed) rememberScroll(activeTab);
    if (name !== "scene") highlightModifier(false);
    activeTab = name;
    if (state) renderSheet();
    for (const tab of PANEL_TABS) {
        const on = tab === destination(name);
        $(`tab-${tab}`).setAttribute("aria-selected", String(on));
        $(`tab-${tab}`).tabIndex = on ? 0 : -1;
        $(`panel-${tab}`).hidden = !on;
    }
    if (name !== "review") {
        $("inspect-content").setAttribute("aria-labelledby", `tab-${name}`);
        for (const tab of COLLECTIONS) {
            $(`tab-${tab}`).setAttribute("aria-selected", String(tab === name));
            $(`tab-${tab}`).tabIndex = tab === name ? 0 : -1;
        }
    }
    if (render && state && changed) {
        renderObjects();
        renderSectionCard();
        restoreScroll(name);
    } else if (changed) scrollPending = true;
}
async function activateTab(name) {
    pendingSelect = null;
    if (!state || destination(activeTab) === name) return;
    if (name === "review") return showTab(name);
    const origin = state.navigation.returnTo;
    if (origin && openThread === origin.itemId) rememberThread(origin);
    if (openThread && !origin && !state.navigation.returnSource) {
        const thread = { itemId: openThread, inspect: true };
        rememberThread(thread);
        try {
            await postAction({ kind: "inspect", itemId: openThread, panel: panelPosition() });
        } catch (error) {
            threadReturns.delete(threadKey(thread));
            showToast(error.message, true);
            return;
        }
        if (openThread !== thread.itemId) return;
    }
    inspectVisible(true);
}
function bindTabs(tabs, activate) {
    for (const name of tabs) {
        const tab = $(`tab-${name}`);
        if (tabs === COLLECTIONS) tab.dataset.label = tab.textContent;
        tab.addEventListener("click", () => activate(name));
        tab.addEventListener("keydown", (event) => {
            if (event.altKey || event.metaKey || event.ctrlKey) return;
            const next = tabTarget(tabs, name, event.key);
            if (!next) return;
            event.preventDefault();
            if (next !== name) activate(next);
            $(`tab-${next}`).focus();
        });
    }
}
bindTabs(PANEL_TABS, activateTab);
bindTabs(COLLECTIONS, browseCollection);

// ---------- Toolpath layer rail and legend ----------

const MAX_BELOW = 200;

// The rail's current layer and how many below it are shown, in the rail slice's layers (see railTp).
function shownLayer() {
    return localToolpathLayer ?? railTp()?.view.layer ?? 0;
}

function shownBelow() {
    return localBelow ?? railTp()?.view.below ?? 0;
}

// Called when the bead budget changes how many window layers are lines.
function renderToolpathPanel() {
    renderToolpathOverlays();
}

// A geometry comparison is about the model, so toolpaths stay off screen while it is open.
function toolpathOnScreen() {
    return Boolean(state?.toolpath?.view.visible) && comparePlan()?.kind !== "geometry";
}

function renderToolpathOverlays() {
    const shown = toolpathOnScreen();
    const plan = comparePlan();
    // Line types only: a comparison's overlay explains its colours in the compare bar.
    const lineTypes = shown && plan?.kind !== "geometry" && !(plan?.kind === "toolpath" && plan.mode === "overlay");
    $("viewport").classList.toggle("has-toolpath", shown);
    $("layer-rail").hidden = !shown;
    $("legend").hidden = !lineTypes;
    if (shown) renderRail();
    if (lineTypes) renderLegend();
    renderSectionCard();
}

function railLabel(node, index) {
    const tp = railTp();
    const [bedZ] = tp.layers[index];
    const top = node.id === "layer-top";
    node.replaceChildren(el("span", { text: top ? "Print Z" : "From" }), el("strong", { text: `${fmt(bedZ, 4)} mm` }));
    const sides = railSides();
    const where = sides.map((s) => {
        const i = top ? s.layer : Math.max(0, s.layer - s.below);
        return `${s.side.toUpperCase()} ${top && s.finished ? "done" : i + 1} · ${fmt(s.tp.layers[i][0], 4)}`;
    });
    const separate = sides.some((s) => top ? s.finished || s.layer !== index || s.z !== bedZ : s.layer - s.below !== index || s.tp.layers[s.layer - s.below]?.[0] !== bedZ);
    for (const text of separate ? where : [`Layer ${index + 1}`]) node.append(el("span", { text }));
    const positions = separate ? ` ${where.join(", ")} mm.` : "";
    const label = `${top ? "Current" : "Lowest shown"} layer ${index + 1}, Print Z ${fmt(bedZ, 4)} mm.${positions} Enter a layer or height in mm.`;
    node.title = label;
    node.setAttribute("aria-label", label);
}

// A tilted section's position is in bed Z, not model Z.
function renderRail() {
    const tp = railTp();
    const n = tp.layers.length;
    const layer = Math.min(shownLayer(), n - 1);
    const low = Math.max(0, layer - shownBelow());
    const at = (i) => (n > 1 ? (1 - i / (n - 1)) * 100 : 50);
    const top = $("layer-handle-top");
    const bottom = $("layer-handle-bottom");
    top.style.top = `${at(layer)}%`;
    bottom.style.top = `${at(low)}%`;
    $("layer-fill").style.top = `${at(layer)}%`;
    $("layer-fill").style.bottom = `${100 - at(low)}%`;
    const bracket = $("finding-span");
    const selected = state.annotations.find((a) => a.id === selectedFinding);
    const source = findingPath(selected);
    bracket.hidden = !source;
    bracket.className = source ? selected.severity ?? "" : "";
    if (source) {
        const [start, end] = selected.analysis.location.layerRange.map((i) => source === tp ? i : nearestLayer(tp.layers, source.layers[i][0]));
        bracket.style.top = `${at(end)}%`;
        bracket.style.bottom = `${100 - at(start)}%`;
    }
    const z = (i) => fmt(tp.layers[i][0], 4);
    const sides = railSides();
    if (sides.length) {
        // Print height on both: each side's own layer there, or that it has finished below it.
        const where = sides.map(sideText).join(", ");
        top.setAttribute("aria-valuemin", "1");
        top.setAttribute("aria-valuemax", String(n));
        top.setAttribute("aria-valuenow", String(layer + 1));
        top.setAttribute("aria-valuetext", `Print Z ${z(layer)} mm: ${where}`);
        top.title = `Print Z ${z(layer)} mm on both: ${where}`;
        bottom.setAttribute("aria-valuetext", `Lowest shown print Z ${z(low)} mm`);
        bottom.title = `Lowest shown print Z ${z(low)} mm`;
    } else {
        top.setAttribute("aria-valuemin", "1");
        top.setAttribute("aria-valuemax", String(n));
        top.setAttribute("aria-valuenow", String(layer + 1));
        top.setAttribute("aria-valuetext", `Layer ${layer + 1} of ${n}, Z ${z(layer)} mm`);
        top.title = `Layer ${layer + 1} of ${n}, print Z ${z(layer)} mm, ${fmt(tp.layers[layer][1], 3)} mm tall`;
        bottom.setAttribute("aria-valuetext", `Lowest shown layer ${low + 1}, Z ${z(low)} mm`);
        bottom.title = `Lowest shown layer ${low + 1}`;
    }
    bottom.setAttribute("aria-valuemin", String(Math.max(1, layer + 1 - MAX_BELOW)));
    bottom.setAttribute("aria-valuemax", String(layer + 1));
    bottom.setAttribute("aria-valuenow", String(low + 1));
    railLabel($("layer-top"), layer);
    railLabel($("layer-bottom"), low);
    $("layer-up").disabled = layer >= n - 1;
    $("layer-down").disabled = layer <= 0;
    renderFinished(sides);
}

// The compare bar says when a side has finished printing below the rail.
function renderFinished(sides = railSides()) {
    const note = $("compare-bar").querySelector(".finished-note");
    if (!note) return;
    const done = sides.filter((s) => s.finished);
    note.textContent = done.map(sideText).join(", ");
    note.hidden = !done.length;
}

// Moves the current layer (keeping the lowest shown layer where it is) or the lowest shown layer.
function railMove(handle, index, { commit = true } = {}) {
    const tp = railTp();
    if (!tp) return;
    const n = tp.layers.length;
    let layer = shownLayer();
    let low = Math.max(0, layer - shownBelow());
    if (handle === "top") {
        layer = Math.max(0, Math.min(n - 1, index));
        low = Math.max(Math.min(low, layer), layer - MAX_BELOW);
    } else {
        low = Math.max(layer - MAX_BELOW, Math.min(layer, Math.max(0, index)));
    }
    localToolpathLayer = layer;
    localBelow = layer - low;
    if (handle === "top" && sectionLinked()) {
        const section = effectiveSection();
        const [bedZ, height] = tp.layers[layer];
        localSection = { ...section, position: bedZ - height / 2 };
        applySection();
        renderSectionCard();
    }
    renderRail();
    enqueue(async () => {
        await applyToolpath();
        if (modifierOutline || state.annotations.some((a) => a.analysis?.location.layerRange && (a.visible || a.id === selectedFinding))) renderOverlays();
    });
    if (commit) commitRail();
}

let railTimer;
let pendingRail;
function flushRail() {
    clearTimeout(railTimer);
    const message = pendingRail;
    pendingRail = null;
    if (message && railTp()?.key === message.slice && toolpathOnScreen()) postUi(message);
}
function commitRail() {
    clearTimeout(railTimer);
    const tp = railTp();
    pendingRail = { kind: "toolpath", layer: shownLayer(), below: shownBelow(), slice: tp.key };
    railTimer = setTimeout(flushRail, 120);
}

function railKey(handle) {
    return (event) => {
        const tp = railTp();
        if (!tp) return;
        const current = handle === "top" ? shownLayer() : Math.max(0, shownLayer() - shownBelow());
        const steps = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10 };
        let next;
        if (event.key in steps) next = current + steps[event.key];
        else if (event.key === "Home") next = handle === "top" ? 0 : shownLayer() - MAX_BELOW;
        else if (event.key === "End") next = handle === "top" ? tp.layers.length - 1 : shownLayer();
        else return;
        event.preventDefault();
        railMove(handle, next);
    };
}
$("layer-handle-top").addEventListener("keydown", railKey("top"));
$("layer-handle-bottom").addEventListener("keydown", railKey("bottom"));
$("layer-up").addEventListener("click", () => railMove("top", shownLayer() + 1));
$("layer-down").addEventListener("click", () => railMove("top", shownLayer() - 1));

let railDrag = null;
function railIndexAt(event) {
    const rect = $("layer-track").getBoundingClientRect();
    const n = railTp().layers.length;
    const f = 1 - Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
    return Math.round(f * (n - 1));
}
$("layer-track").addEventListener("pointerdown", (event) => {
    if (!state?.toolpath || railDrag || event.button !== 0) return;
    event.preventDefault();
    const index = railIndexAt(event);
    let handle = event.target.id === "layer-handle-bottom" ? "bottom" : event.target.id === "layer-handle-top" ? "top" : null;
    const grip = Boolean(handle);
    if (!handle) {
        const low = shownLayer() - shownBelow();
        handle = Math.abs(index - low) < Math.abs(index - shownLayer()) && index < shownLayer() ? "bottom" : "top";
    }
    railDrag = { pointer: event.pointerId, y: event.clientY, index, start: handle === "top" ? shownLayer() : shownLayer() - shownBelow(),
        handle: grip && !shownBelow() ? null : handle, grip };
    $("layer-track").setPointerCapture(event.pointerId);
    $(`layer-handle-${handle}`).focus();
    if (!grip) railMove(handle, index, { commit: false });
});
$("layer-track").addEventListener("pointermove", (event) => {
    if (event.pointerId !== railDrag?.pointer) return;
    if (!railDrag.handle) {
        railDrag.handle = gripDirection(event.clientY - railDrag.y);
        if (!railDrag.handle) return;
        $(`layer-handle-${railDrag.handle}`).focus();
    }
    const index = railIndexAt(event);
    railMove(railDrag.handle, railDrag.grip ? railDrag.start + index - railDrag.index : index, { commit: false });
});
for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    $("layer-track").addEventListener(type, (event) => {
        if (event.pointerId !== railDrag?.pointer) return;
        railDrag = null;
        commitRail();
    });
}
$("layer-rail").addEventListener("wheel", (event) => {
    if (!state?.toolpath) return;
    event.preventDefault();
    railMove("top", shownLayer() + (event.deltaY < 0 ? 1 : -1));
}, { passive: false });

// ---------- Section ----------
// The section cuts the model only. With a placed toolpath, the layer rail owns Z.

function sectionRange(axis, plane) {
    if (plane) return plane.range;
    const k = AXIS_INDEX[axis];
    return state?.bounds ? [state.bounds.min[k], state.bounds.max[k]] : [0, 1];
}

// A Z cut can follow the layer of a visible, placed toolpath that matches the model.
function linkAvailable() {
    return Boolean(state?.layerLink?.available && toolpathOnScreen());
}

function sectionLinked() {
    return linkAvailable() && state.layerLink.linked;
}

// Position as shown: print height for Z, model coordinate for X and Y.
function shownPosition(section) {
    if (section.plane) return section.position;
    const [lo] = sectionRange(section.axis);
    return section.axis === "z" ? section.position - lo : section.position;
}

function sectionMessage(overrides = {}) {
    const section = effectiveSection();
    return { kind: "section", enabled: Boolean(section?.enabled), axis: section?.axis ?? "z", keep: section?.keep ?? "below", ...overrides };
}

// Moves the section locally while dragging and, on commit, tells the extension.
function sectionMove(position, { commit = true } = {}) {
    const section = effectiveSection();
    if (!section?.enabled || sectionLinked()) return;
    const [lo, hi] = sectionRange(section.axis, section.plane);
    const p = Math.min(hi, Math.max(lo, position));
    localSection = { ...section, position: p };
    applySection();
    renderSectionCard();
    if (commit) postUi(sectionMessage({ position: p }));
}

// A model version is drawn (not only a toolpath).
const modelOnScreen = () => versionsOf().some((v) => layerShown(v)) && comparePlan()?.kind !== "toolpath";

$("section-toggle").prepend(icon("section"));
$("section-toggle").addEventListener("click", () => postUi(sectionMessage({ enabled: !effectiveSection()?.enabled })));

const slider = el("input", { id: "section-range", type: "range", step: "any" });
const handle = $("plane-handle");
const mmPerPixel = () => 2 * camera.position.distanceTo(controls.target) / (glCanvas.clientHeight * camera.projectionMatrix.elements[5]);
slider.addEventListener("input", () => sectionMove(slider.valueAsNumber, { commit: false }));
slider.addEventListener("change", () => sectionMove(slider.valueAsNumber));
function stepSection(event) {
    const s = effectiveSection();
    if (!s?.enabled || sectionLinked()) return;
    const [lo, hi] = sectionRange(s.axis, s.plane);
    const moves = { ArrowLeft: -1, ArrowDown: -1, ArrowUp: 1, ArrowRight: 1, PageUp: 10, PageDown: -10 };
    const end = event.key === "Home" ? lo : event.key === "End" ? hi : null;
    if (end === null && !moves[event.key]) return;
    event.preventDefault();
    event.stopPropagation();
    sectionMove(end ?? s.position + moves[event.key] * (event.shiftKey ? 1 : mmPerPixel()));
}
slider.addEventListener("keydown", stepSection);
handle.addEventListener("keydown", stepSection);

function showSectionPosition(section) {
    const axis = section.axis.toUpperCase();
    const value = fmt(shownPosition(section), 4);
    if (sectionLinked()) {
        $("section-body").querySelector(".linked-pos").textContent = `Cut Z ${value} mm`;
        return;
    }
    const [lo, hi] = sectionRange(section.axis, section.plane);
    const input = $("section-body").querySelector(".pos input");
    if (document.activeElement !== input) input.value = value;
    slider.min = lo;
    slider.max = hi;
    slider.value = section.position;
    slider.dataset.axis = section.axis;
    slider.setAttribute("aria-label", `Section ${axis}`);
    slider.setAttribute("aria-valuetext", `${axis} ${value} mm`);
    slider.style.setProperty("--fraction", `${100 * (section.position - lo) / (hi - lo || 1)}%`);
}

function renderSectionCard() {
    const card = $("section-card");
    if (!state) return;
    const section = effectiveSection();
    const on = Boolean(section?.enabled && section.position !== null);
    card.hidden = !modelOnScreen();
    $("viewport").classList.toggle("has-section", !card.hidden);
    $("section-toggle").setAttribute("aria-pressed", String(on));
    $("section-body").hidden = !on;
    $("section-toggle").title = on ? "Turn the section off" : "Section the model";
    if (card.hidden || !on) return;
    const axis = section?.axis ?? "z";
    const A = axis.toUpperCase();
    const linked = sectionLinked();
    // Keep the native range thumb, focus and any unfinished number entry across redraws.
    const key = `${axis}:${linked}:${linkAvailable()}:${section.keep}`;
    if (card.dataset.controls === key) return showSectionPosition(section);
    card.dataset.controls = key;
    const axes = el("div", { class: "seg", role: "group", "aria-label": "Section axis" });
    for (const a of ["z", "x", "y"]) {
        const b = el("button", { type: "button", "aria-pressed": String(axis === a), text: a.toUpperCase() });
        b.addEventListener("click", () => {
            if (a !== axis) postUi(sectionMessage({ axis: a }));
        });
        axes.append(b);
    }
    let where;
    if (linked) {
        where = el("strong", { class: "linked-pos" });
    } else {
        const input = el("input", { type: "number", step: "any", "aria-label": `Section position, ${A} mm`, title: `${A} (mm)` });
        input.addEventListener("change", () => {
            const s = effectiveSection();
            const [lo, hi] = sectionRange(axis, s.plane);
            const offset = axis === "z" && !s.plane ? lo : 0;
            const value = input.valueAsNumber + offset;
            if (!Number.isFinite(value) || value < lo || value > hi) {
                input.value = fmt(shownPosition(s), 4);
                showToast(`Enter ${A} from ${fmt(lo - offset, 4)} to ${fmt(hi - offset, 4)} mm.`, true);
                return;
            }
            sectionMove(value);
        });
        input.addEventListener("keydown", (event) => {
            if (event.key === "Enter") input.blur();
            else if (event.key === "Escape") {
                event.stopPropagation();
                input.value = fmt(shownPosition(effectiveSection()), 4);
                input.blur();
                $("section-toggle").focus();
            } else if (["ArrowUp", "ArrowDown", "PageUp", "PageDown"].includes(event.key)) {
                stepSection(event);
                input.value = fmt(shownPosition(effectiveSection()), 4);
            }
        });
        where = el("label", { class: "pos" }, input, el("span", { class: "muted", text: "mm" }));
    }
    const keep = el("div", { class: "seg keep-side", role: "group", "aria-label": "Side to keep" });
    for (const k of ["below", "above"]) {
        const name = keepName(axis, k);
        const b = el("button", { type: "button", "aria-pressed": String(section.keep === k), "aria-label": name, title: name }, keepIcon(axis, k));
        b.addEventListener("click", () => postUi(sectionMessage({ keep: k })));
        keep.append(b);
    }
    // The only link control and status: the chain follows the layer, the broken chain moves on its own.
    let follow = "";
    if (linkAvailable()) {
        follow = el("button", { type: "button", class: "link-toggle", "aria-pressed": String(linked), "aria-label": "Link to layer",
            title: linked ? "Unlink from layer" : "Link to layer" },
        icon(linked ? "link" : "unlink"));
        follow.addEventListener("click", () => postUi(sectionMessage({ layerLink: !linked })));
    }
    const controls = $("section-body");
    const focusIndex = [...controls.querySelectorAll("button")].indexOf(document.activeElement);
    controls.replaceChildren(el("div", { class: "cut-side" }, axes, keep), ...(linked ? [] : [slider]), el("span", { class: "z-pos" }, where, follow));
    showSectionPosition(section);
    if (focusIndex >= 0) controls.querySelectorAll("button")[focusIndex]?.focus({ preventScroll: true });
}

const gripRay = new THREE.Raycaster();
const corners = [[1, 1], [-1, 1], [-1, -1], [1, -1]];
let grip, preferredCorner, planeDrag;

function visibleCorner() {
    const section = effectiveSection();
    if (!planeGroup.visible || !section?.enabled || sectionLinked()) return null;
    const origin = glCanvas.getBoundingClientRect();
    const width = halfWidth(origin.width), height = origin.height, cam = viewCamera();
    const radius = parseFloat(getComputedStyle(handle).width) / 2;
    const obstacles = [...document.querySelectorAll("#viewport .overlay, #section-body, #labels .label, #snap-leaders rect, #triad, #side-labels .ab, #view-menu, #model-color")]
        .map((n) => n.getBoundingClientRect()).filter((r) => r.width && r.height);
    const limit = railLeft();
    cam.updateMatrixWorld();
    planeGroup.updateMatrix();
    const normal = sectionNormal(section).clone().transformDirection(frameMatrix);
    const ids = splitView() ? [0, 1, 2, 3, 4, 5, 6, 7] : [0, 1, 2, 3];
    // Try the last usable corner first, even when an earlier one comes back into view.
    if (preferredCorner?.axis === section.axis && ids.includes(preferredCorner.id)) {
        ids.unshift(...ids.splice(ids.indexOf(preferredCorner.id), 1));
    }
    for (const id of ids) {
        if (planeDrag && planeDrag.id !== id) continue;
        const half = Math.floor(id / 4);
        const [u, v] = corners[id % 4];
        const world = toWorld(new THREE.Vector3(u / 2, v / 2, 0).applyMatrix4(planeGroup.matrix));
        const p = project(world, cam, width, height);
        if (!p || p[0] < radius || p[0] > width - radius || p[1] < radius || p[1] > height - radius) continue;
        const x = p[0] + half * width, y = p[1];
        const cx = origin.left + x, cy = origin.top + y;
        if (x + radius > limit || obstacles.some((r) => cx + radius >= r.left && cx - radius <= r.right &&
            cy + radius >= r.top && cy - radius <= r.bottom)) continue;
        const ray = world.clone().sub(cam.position);
        gripRay.far = ray.length();
        gripRay.set(cam.position, ray.normalize());
        if ([...layers.values()].some((e) => layerShown(e.layer, half) && gripRay.intersectObject(e.mesh, false)
            .some((hit) => e.layer.cut === false || e.layer.group === "other" || clipPlane.distanceToPoint(hit.point) >= 0))) continue;
        const motion = gripMotion(cam, world, normal, height, preferredCorner?.axis === section.axis && grip?.id === id && grip.endOn, planeDrag);
        return { id, x, y, ...motion };
    }
    return null;
}

function placePlaneHandle() {
    const section = effectiveSection();
    if (planeDrag && (!section?.enabled || sectionLinked() || planeDrag.axis !== section.axis)) stopPlaneDrag();
    grip = visibleCorner();
    handle.hidden = !grip;
    if (!grip) {
        delete handle.dataset.corner;
        return;
    }
    preferredCorner = { axis: section.axis, id: grip.id };
    handle.dataset.corner = `${section.axis}-${grip.id}`;
    handle.style.left = `${grip.x}px`;
    handle.style.top = `${grip.y}px`;
    $("plane-direction").setAttribute("transform", `rotate(${grip.angleDeg})`);
    const [lo, hi] = sectionRange(section.axis, section.plane);
    handle.setAttribute("aria-valuemin", lo);
    handle.setAttribute("aria-valuemax", hi);
    handle.setAttribute("aria-valuenow", section.position);
    handle.setAttribute("aria-valuetext", `${section.axis.toUpperCase()} ${fmt(shownPosition(section), 4)} mm`);
}

const gripLayout = new ResizeObserver(requestRender);
for (const element of document.querySelectorAll("#viewport .overlay, #side, #view-menu, #model-color")) gripLayout.observe(element);
handle.addEventListener("pointerdown", (event) => {
    const section = effectiveSection();
    if (event.button !== 0 || !section?.enabled || !grip || planeDrag || sectionLinked()) return;
    event.preventDefault();
    planeDrag = { ...grip, pointer: event.pointerId, axis: section.axis, start: section.position, x: event.clientX, y: event.clientY };
    handle.classList.add("dragging");
    handle.focus({ preventScroll: true });
    $("viewport").setPointerCapture(event.pointerId);
    requestRender();
});
$("viewport").addEventListener("pointermove", (event) => {
    if (event.pointerId !== planeDrag?.pointer) return;
    const d = planeDrag;
    // Invert the projected motion along the original direction, even beyond the visible sheet.
    sectionMove(gripPosition(d, event.clientX, event.clientY, sectionRange(d.axis, effectiveSection().plane)), { commit: false });
});
function stopPlaneDrag() {
    planeDrag = null;
    handle.classList.remove("dragging");
}
for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    $("viewport").addEventListener(type, (event) => {
        if (event.pointerId !== planeDrag?.pointer) return;
        const position = type === "pointercancel" ? planeDrag.start : effectiveSection().position;
        stopPlaneDrag();
        sectionMove(position);
    });
}

// A rail value turns into a number field on click; Enter applies, Esc or leaving the field cancels.
function editValue(button, input, { value, apply, raw = false }) {
    button.addEventListener("click", () => {
        if (!state) return;
        input.value = value();
        button.hidden = true;
        input.hidden = false;
        input.focus();
        input.select();
    });
    const close = () => {
        input.hidden = true;
        button.hidden = false;
    };
    input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            const n = Number(input.value);
            close();
            button.focus();
            if (raw) apply(input.value);
            else if (input.value.trim() !== "" && Number.isFinite(n)) apply(n);
        } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
            button.focus();
        }
    });
    input.addEventListener("blur", close);
}
for (const handle of ["top", "bottom"]) editValue($(`layer-${handle}`), $(handle === "top" ? "layer-input" : "layer-low-input"), {
    value: () => String(shownLayer() + 1 - (handle === "top" ? 0 : shownBelow())),
    apply: (text) => {
        const i = railEntry(text, railTp().layers);
        if (i === null || (handle === "bottom" && (i > shownLayer() || i < shownLayer() - MAX_BELOW))) {
            return showToast("Enter a layer or Print Z in the available range.", true);
        }
        railMove(handle, i);
    },
    raw: true,
});

let legendOpen = false;
$("legend-toggle").addEventListener("click", () => {
    legendOpen = !legendOpen;
    renderLegend();
});

function legendSwatch(color, { dashed = false, line = false } = {}) {
    const swatch = el("span", { class: `swatch${dashed ? " dashed" : ""}` });
    if (dashed) swatch.style.borderColor = color;
    else swatch.style.background = color;
    if (line) swatch.style.height = "3px";
    return swatch;
}

function lineAmounts(tp) {
    const times = tp.overview?.featureTimes ?? [];
    const rows = new Map();
    const add = (name, value) => {
        if (!value.text) return;
        if (!rows.has(name)) rows.set(name, []);
        rows.get(name).push(value);
    };
    for (const f of times) add(f.name, figure(["duration", "Estimated print time",
        { value: f.seconds, source: tp.overview.featureTimesSource }, shortDuration, "s"]));
    for (const [key, m] of Object.entries(tp.overview?.lineMaterial ?? {})) {
        const features = times.filter((f) => f.role === key);
        const name = features.length === 1 ? features[0].name : roleName(key);
        add(name, figure(["filament", "Filament length", m.filamentMm, filamentText, "mm"]));
        add(name, figure(["mass", "Filament weight", m.weightG, gramsText, "g"]));
    }
    return [...rows].map(([name, cells]) => [name, cells.map((c) => c.text).join(" · "), { title: cells.map((c) => c.title).join("\n"), describe: true }]);
}

for (const button of $("line-mode").querySelectorAll("[data-color-by]")) {
    button.addEventListener("click", () => postUi({ kind: "toolpath", colorBy: button.dataset.colorBy }));
}
$("line-reset").addEventListener("click", () => postUi({ kind: "toolpath", hidden: [], hiddenFilaments: [],
    ...(comparePlan()?.mode === "side" && { partnerFilaments: [] }) }));

function filamentRows(sides) {
    const rows = [];
    const paired = sides.length === 2;
    const [a, b] = sides.map(({ tp }) => displayMaterials(tp));
    const profiles = sides.map(({ tp }) => profileById(sliceById(tp.key)?.profileId));
    const slots = new Set([...a, ...(b ?? [])].map((m) => m.index));
    for (const index of slots) {
        const left = a.find((m) => m.index === index), right = b?.find((m) => m.index === index);
        const hashes = profiles.map((p) => p?.resolution.hashes[index + 1]);
        const match = hashes[0] && hashes[0] === hashes[1] && left?.preset && left.preset === right?.preset && left.material === right.material &&
            left.nozzle === right.nozzle && slotColor(left) === slotColor(right);
        const groups = match ? [[0, 1]] : [left && [0], right && [1]].filter(Boolean);
        for (const group of groups) {
            const m = group[0] ? right : left;
            const prefix = paired && !match ? `${sides[group[0]].side} · ` : "";
            const visible = group.filter((i) => !sides[i].tp.view.hiddenFilaments.includes(index));
            const on = visible.length === group.length;
            const label = `${prefix}${routedSlot(m)}`;
            const button = el("button", { type: "button", "data-role": `slot-${prefix}${index}`, "aria-label": label, "aria-pressed": !on && visible.length ? "mixed" : String(on),
                title: [label, m.preset, `T${index - 1}`].filter(Boolean).join(" · ") },
            legendSwatch(slotColor(m)), slotLabel(index, prefix + routedName(m)));
            button.addEventListener("click", () => {
                const message = { kind: "toolpath", shown: sides[0].tp.key, partner: state.partner?.key };
                for (const i of group) {
                    const hidden = new Set(sides[i].tp.view.hiddenFilaments);
                    if (on) hidden.add(index);
                    else hidden.delete(index);
                    message[i ? "partnerFilaments" : "hiddenFilaments"] = [...hidden];
                }
                postUi(message);
            });
            rows.push(el("li", {}, button));
        }
    }
    return rows;
}

function renderLegend() {
    $("legend-toggle").setAttribute("aria-expanded", String(legendOpen));
    $("legend-body").hidden = !legendOpen;
    const tp = toolpathOnScreen() ? state.toolpath : null;
    if (!tp) return;
    // Side by side draws both toolpaths, so a line type that only the other half has is listed too and
    // hides on both halves; Flip and Overlay list what the main slice has.
    const plan = comparePlan();
    const partner = plan?.mode === "side" ? state.partner : null;
    const sides = partner ? [{ tp, side: "A" }, { tp: partner, side: "B" }] :
        [{ tp, side: plan?.mode === "flip" ? plan.showing.toUpperCase() : "" }];
    const filament = tp.view.colorBy === "filament";
    const multi = filament || sides.some((s) => s.tp.overview?.materials?.length > 1);
    const hidden = sides.map((s) => s.tp.view.hiddenFilaments.length);
    const filtered = hidden.some(Boolean) || tp.view.hidden.length > 0;
    $("line-mode").hidden = !multi && !filtered;
    $("line-mode").querySelector(".seg").hidden = !multi;
    for (const button of $("line-mode").querySelectorAll("[data-color-by]")) {
        button.setAttribute("aria-pressed", String(button.dataset.colorBy === tp.view.colorBy));
    }
    const count = filament ? tp.view.hidden.length : hidden[0];
    $("line-hidden").textContent = !filament && partner && hidden.some(Boolean) ? `Hidden slots: A ${hidden[0]} · B ${hidden[1]}`
        : count ? `${count} ${filament ? "role" : "slot"}${count === 1 ? "" : "s"} hidden` : "";
    $("line-reset").hidden = !filtered;
    $("legend-toggle").querySelector("span").textContent = `${filament ? "Filament" : "Role"}${filtered ? " •" : ""}`;
    $("legend-toggle").setAttribute("aria-label", `${filament ? "Filament" : "Role"} visibility${filtered ? ", filtered" : ""}`);
    const list = $("legend-list");
    const active = list.contains(document.activeElement) ? document.activeElement.dataset.role : null;
    const scroll = $("legend-body").scrollTop;
    const lineLabel = (name, numbers = "") => multi ? slotLabel(numbers, name) : el("span", { text: name });
    const shown = [...tp.roles, ...(partner?.roles ?? []).filter((r) => !tp.roles.some((x) => x.role === r.role))].sort((a, b) => a.index - b.index);
    const rows = filament ? filamentRows(sides) : shown.map((r) => {
        const on = !tp.view.hidden.includes(r.role);
        const parts = multi ? sides.flatMap(({ tp, side }) => (tp.overview?.materials ?? []).filter((m) => m.observed?.[r.role])
            .map((m) => ({ m, side, amount: m.observed[r.role] }))) : [];
        const slots = [...new Set(parts.map(({ m }) => m.index))].sort((a, b) => a - b);
        const name = roleName(r.role);
        const detail = parts.map(({ m, side, amount }) => [side, routedSlot(m), filamentText(amount.filamentMm),
            amount.weightG == null ? "—" : gramsText(amount.weightG)].filter(Boolean).join(" · "));
        const button = el("button", { type: "button", "data-role": r.role, "aria-pressed": String(on), "aria-label": name,
            title: [`${on ? "Hide" : "Show"} ${name}`, ...detail].join("\n") },
            legendSwatch(colorCss(r.color)), lineLabel(name, slots.join(", ")));
        if (detail.length) button.setAttribute("aria-description", detail.join("; "));
        button.addEventListener("click", () => {
            const hidden = new Set(state.toolpath.view.hidden);
            if (on) hidden.add(r.role);
            else hidden.delete(r.role);
            postUi({ kind: "toolpath", hidden: [...hidden] });
        });
        return el("li", {}, button);
    });
    const travelSwatch = legendSwatch(`#${TRAVEL_COLOR.toString(16).padStart(6, "0")}`, { line: true });
    const travel = el("button", { type: "button", "data-role": "travel", "aria-pressed": String(tp.view.travel), title: `${tp.view.travel ? "Hide" : "Show"} travel moves on the current layer` },
        travelSwatch, lineLabel("Travel"));
    travel.addEventListener("click", () => postUi({ kind: "toolpath", travel: !state.toolpath.view.travel }));
    rows.push(el("li", {}, travel));
    list.replaceChildren(...rows);
    if (active) [...list.querySelectorAll("button")].find((b) => b.dataset.role === active)?.focus({ preventScroll: true });
    $("legend-body").scrollTop = scroll;
    const notes = [];
    const n = slots.main.linesOnlyLayers;
    if (n) notes.push(`Lowest ${n} layer${n === 1 ? "" : "s"} drawn as lines to bound memory.`);
    $("legend-note").textContent = notes.join(" ");
    $("legend-note").hidden = !notes.length;
}

// ---------- Measurement ----------

const MEASURE_COLOR = 0xd4580a;
const SELECTED_COLOR = 0x0969da;
const SEVERITY_COLORS = { info: 0x0969da, low: 0x0969da, medium: 0xcf222e, high: 0xcf222e };
const TOOL_PICKS = { distance: 2, angle: 3, circle: 1, thickness: 1, note: 1 };
const raycaster = new THREE.Raycaster();
let tool = null;
let picks = [];
let busy = false;
let snapCheck = null;

function clearGroup(group) {
    for (const child of [...group.children]) {
        group.remove(child);
        if (child.userData.keep) continue;
        child.geometry.dispose();
        if (child.material !== snapMaterial && child.material !== hiddenStroke) child.material.dispose();
    }
}

function pointsObject(points, color, size = 7) {
    const geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(points.flat(), 3));
    const object = new THREE.Points(geometry, new THREE.PointsMaterial({ color, size, sizeAttenuation: false, depthTest: false, transparent: true }));
    object.renderOrder = 1000;
    return object;
}

function segmentsObject(points, segments, color) {
    const flat = segments.flatMap(([a, b]) => [...points[a], ...points[b]]);
    const geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(flat, 3));
    const object = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true }));
    object.renderOrder = 1000;
    return object;
}

// Stretch a disc between the projected ends for a round-capped stroke. Coincident
// ends give a point. Offsets are in viewport pixels, independent of zoom and DPI.
const snapDisc = new THREE.CircleGeometry(1, 24, Math.PI / 24);
const snapMaterial = new THREE.ShaderMaterial({
    depthTest: false, depthWrite: false, transparent: true,
    uniforms: { viewport: { value: new THREE.Vector4() } },
    vertexShader: `
        uniform vec4 viewport;
        attribute vec3 startPoint, endPoint;
        attribute vec4 stroke;
        varying vec3 ink;
        void main() {
            ink = stroke.rgb;
            vec4 a = projectionMatrix * modelViewMatrix * vec4(startPoint, 1.);
            vec4 b = projectionMatrix * modelViewMatrix * vec4(endPoint, 1.);
            // Clip at the near plane before dividing by w.
            float da = a.z + a.w, db = b.z + b.w;
            if (max(da, db) < 0.) { gl_Position = vec4(0., 0., 2., 1.); return; }
            if (da < 0.) a = mix(a, b, da / (da - db));
            else if (db < 0.) b = mix(b, a, db / (db - da));
            vec2 axis = (b.xy / b.w - a.xy / a.w) * viewport.zw;
            vec2 u = length(axis) > .0001 ? normalize(axis) : vec2(1., 0.);
            vec2 offset = position.x * u + position.y * vec2(-u.y, u.x);
            gl_Position = position.x < 0. ? a : b;
            gl_Position.xy += offset * stroke.w * gl_Position.w / viewport.zw;
        }`,
    fragmentShader: `
        varying vec3 ink;
        void main() {
            gl_FragColor = vec4(ink, 1.);
            #include <colorspace_fragment>
        }`,
});

const hiddenStroke = snapMaterial.clone();
hiddenStroke.depthTest = true;
hiddenStroke.depthFunc = THREE.GreaterDepth;

function snapMarks(color, points, lines = [], { width = 3, outline = 3, material = snapMaterial } = {}) {
    const ink = new THREE.Color(color).toArray();
    const strokes = [];
    // Outline the whole path first so a rim has uninterrupted ink at every join.
    for (const border of [outline, 0]) {
        const rgb = border ? [1, 1, 1] : ink;
        for (const [a, b] of lines) strokes.push(...a, ...b, ...rgb, width + border);
        for (const p of points) strokes.push(...p, ...p, ...rgb, 9 + border);
    }
    const data = new THREE.InstancedInterleavedBuffer(new Float32Array(strokes), 10);
    const geometry = new THREE.InstancedBufferGeometry().copy(snapDisc);
    geometry.setAttribute("startPoint", new THREE.InterleavedBufferAttribute(data, 3, 0));
    geometry.setAttribute("endPoint", new THREE.InterleavedBufferAttribute(data, 3, 3));
    geometry.setAttribute("stroke", new THREE.InterleavedBufferAttribute(data, 4, 6));
    geometry.instanceCount = data.count;
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false;
    mesh.renderOrder = lines.length ? 1001 : 1002;
    mesh.onBeforeRender = (r) => r.getViewport(material.uniforms.viewport.value);
    return mesh;
}

const overlayLines = ({ points, segments = [] }) => segments.map(([a, b]) => [points[a], points[b]]);

// Rebuild only the selected cut, from the same mesh and packed moves as the scene.
// Keep the role colours underneath the two outlines.
function sliceMarkup(a, layer, tp, add, color, lit) {
    const { location, observed } = a.analysis;
    const index = windowOf(tp).layer;
    const [top, height] = tp.layers[index];
    const z = top - height / 2;
    const up = new THREE.Vector3(...tp.up);
    const anchor = new THREE.Vector3(...location.at).addScaledVector(up, z - location.cutHeightMm);
    if (!lit) return anchor.toArray();
    const bounds = new THREE.Box3(new THREE.Vector3(...location.boundsMm.min), new THREE.Vector3(...location.boundsMm.max));
    // A span's bounds are its centreline: half a bead keeps the neighbouring beads out.
    const contact = checkFamily(a.analysis.rule) === "support_interface";
    const radius = contact ? 0 : observed.widthMm !== undefined ? observed.widthMm / 4 : Math.max(observed.modelWidthMm, observed.plannedWidthMm) / 2;
    bounds.expandByScalar(radius);
    const draw = (points, dashed) => {
        if (!points.length) return;
        // A single move or triangle edge can span the entire part.
        const clipped = [];
        for (let i = 0; i < points.length; i += 2) {
            const p = points[i], q = points[i + 1];
            let lo = 0, hi = 1;
            for (const k of ["x", "y", "z"]) {
                const step = q[k] - p[k];
                if (!step) {
                    if (p[k] < bounds.min[k] || p[k] > bounds.max[k]) hi = -1;
                    continue;
                }
                const x = (bounds.min[k] - p[k]) / step, y = (bounds.max[k] - p[k]) / step;
                lo = Math.max(lo, Math.min(x, y));
                hi = Math.min(hi, Math.max(x, y));
            }
            if (lo < hi) clipped.push(p.clone().lerp(q, lo), p.clone().lerp(q, hi));
        }
        if (!clipped.length) return;
        const geometry = new THREE.BufferGeometry().setFromPoints(clipped);
        const options = { color, depthTest: false, transparent: true };
        const material = dashed ? new THREE.LineDashedMaterial({ ...options, dashSize: height, gapSize: height }) : new THREE.LineBasicMaterial(options);
        const object = new THREE.LineSegments(geometry, material);
        if (dashed) object.computeLineDistances();
        object.renderOrder = 1000;
        add(object);
    };
    const surface = contact && observed.surfaceMm != null ? observed.surfaceMm + (observed.face === "top" ? 0.001 : -0.001) : z;
    const section = cutSegments(layers.get(layer.id).positions, up, surface - tp.toBed[11]);
    const outline = [];
    for (let i = 0; i < section.length; i += 6) {
        const p = new THREE.Vector3().fromArray(section, i), q = new THREE.Vector3().fromArray(section, i + 3);
        if (contact) {
            p.addScaledVector(up, z - surface);
            q.addScaledVector(up, z - surface);
        }
        if (bounds.intersectsBox(new THREE.Box3().setFromPoints([p, q]))) outline.push(p, q);
    }
    draw(outline, true);
    const data = toolpathData.get(`${tp.id}:${index}`);
    if (data) {
        const selected = contact ? [observed.slots.length ? "support_interface" : "support"] : observed.roles;
        const roles = new Set(tp.roles.filter(({ role }) => selected.includes(role) && !state.toolpath.view.hidden.includes(role)).map((r) => r.index));
        const edges = [];
        for (let i = 0; i < data.length; i += SEGMENT_FLOATS) {
            const code = data[i + 8];
            if (segmentKind(code) !== EXTRUDE || !roles.has(code % 32) || tp.view.hiddenFilaments.includes(segmentSlot(code))) continue;
            const p = new THREE.Vector3().fromArray(data, i).addScaledVector(up, -height / 2);
            const q = new THREE.Vector3().fromArray(data, i + 3).addScaledVector(up, -height / 2);
            const r = data[i + 6] / 2;
            if (!bounds.intersectsBox(new THREE.Box3().setFromPoints([p, q]).expandByScalar(r))) continue;
            const offset = q.clone().sub(p).cross(up).normalize().multiplyScalar(r);
            edges.push(p.clone().add(offset), q.clone().add(offset), q.clone().sub(offset), p.clone().sub(offset));
            for (const end of [q, p]) {
                for (let angle = 0; angle < Math.PI; angle += SWEEP_STEP_RAD) {
                    edges.push(end.clone().add(offset));
                    offset.applyAxisAngle(up, SWEEP_STEP_RAD);
                    edges.push(end.clone().add(offset));
                }
            }
        }
        draw(edges, false);
    }
    return anchor.toArray();
}

// Overlays anchored in the part the section removes are hidden with it, so a view shows only what is
// measured at or below (or above) the cut.
const cutAway = (position) => sectionCutting && modelPlane.distanceToPoint(new THREE.Vector3(...position)) < -1e-3;

let modifierHover = false;
let modifierOutline = null;
let maskView = null;

const keep = (object) => { object.userData.keep = true; return object; };

// Creases and the eye-dependent silhouette of one target, drawn solid where visible and
// in long outlined dashes behind a solid face, even when its pigment matches the target.
// Keep these distinct from the short dashes at the active layer.
function outlineOf(positions, cached) {
    const edges = maskEdges(positions);
    const lines = (points) => new THREE.LineSegments(new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(points, 3)),
        new THREE.LineBasicMaterial({ transparent: true, depthWrite: false }));
    const creases = lines(edges.creases);
    creases.renderOrder = 902;
    const hidden = snapMarks(SELECTED_COLOR, [], dashChains(edges.creases), { width: 1.2, outline: 1.3, material: hiddenStroke });
    hidden.renderOrder = 903;
    if (cached) [creases, hidden].forEach(keep);
    return { edges, creases, hidden, cached, eye: null, sides: [], labels: null };
}

// A volume's triangles arrive once per mask and stay with it across overlay redraws.
function volumeMask(outline) {
    const key = `${outline.url}#${outline.digest}`;
    if (maskView?.key === key) return maskView.geometry ? maskView : null;
    disposeMask();
    const view = maskView = { key };
    fetchGeometry(outline.url, "modifier volume").then((geometry) => {
        if (maskView !== view) return geometry.dispose();
        prepareMask(view, geometry);
        renderOverlays();
    }, (e) => { if (maskView === view) showToast(e.message, true); });
    return null;
}

function prepareMask(view, geometry) {
    const positions = geometry.attributes.position.array;
    view.geometry = geometry;
    view.grid = triangleGrid(positions);
    view.rings = new Map();
    Object.assign(view, outlineOf(positions, true));
}

function disposeLines(lines) {
    for (const object of lines) {
        object.removeFromParent();
        object.geometry.dispose();
        if (object.material !== hiddenStroke) object.material.dispose();
    }
}

function disposeMask() {
    if (!maskView) return;
    if (maskView.geometry) {
        maskView.shell?.dispose();
        maskView.contact?.dispose();
        maskView.geometry.dispose();
        disposeLines([maskView.creases, maskView.hidden, ...maskView.sides, ...maskView.rings.values()]);
    }
    maskView = null;
}

// Redraw the silhouette only when the eye moves.
function updateSilhouette(eye, o = modifierOutline) {
    if (!o?.edges.smooth.points.length || o.eye?.equals(eye)) return;
    o.eye = eye.clone();
    disposeLines(o.sides);
    const points = silhouette(o.edges.smooth, eye.toArray());
    o.labels = null;
    o.sides = [];
    if (!points.length) return;
    const lines = new THREE.LineSegments(new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(points, 3)), o.creases.material.clone());
    lines.renderOrder = 902;
    const hidden = snapMarks(SELECTED_COLOR, [], dashChains(points), { width: 1.2, outline: 1.3, material: hiddenStroke });
    hidden.renderOrder = 903;
    o.sides = o.cached ? [keep(lines), keep(hidden)] : [lines, hidden];
    o.silhouette = points;
    overlayGroup.add(lines, hidden);
}

// The highest point on screen lies on a crease or the silhouette; sample at most 4,096 of them.
function outlinePoints(o) {
    if (o.labels) return o.labels;
    const all = [o.edges.creases, o.sides.length ? o.silhouette : new Float32Array()];
    const count = all.reduce((n, a) => n + a.length / 3, 0), stride = Math.max(1, Math.ceil(count / 4096));
    const out = [];
    let i = 0;
    for (const a of all) for (let j = 0; j < a.length; j += 3, i++) if (i % stride === 0) out.push(a[j], a[j + 1], a[j + 2]);
    return (o.labels = new Float32Array(out));
}

function highlightModifier(on, viewport = false) {
    if (on && (tool || snapCheck || composing || state.compare || !toolpathOnScreen())) return;
    glCanvas.style.cursor = on && viewport ? "pointer" : "";
    if (modifierHover === on) return;
    modifierHover = on;
    $("inspector").querySelector(".region-list .row-item")?.classList.toggle("lit", on);
    renderOverlays();
}

function hitModifier(event) {
    if (!modifierOutline || tool || snapCheck || composing || state.compare || !overlayGroup.visible) return false;
    const rect = glCanvas.getBoundingClientRect();
    raycaster.setFromCamera(new THREE.Vector2(
        2 * (event.clientX - rect.left) / rect.width - 1,
        1 - 2 * (event.clientY - rect.top) / rect.height), camera);
    const { slab, grid } = modifierOutline;
    if (slab) {
        slab.updateWorldMatrix(true, false);
        return raycaster.intersectObject(slab, false).length > 0;
    }
    const local = raycaster.ray.clone().applyMatrix4(frameInverse);
    return rayHits(grid, local.origin.toArray(), local.direction.toArray());
}

// Bound the slab in bed coordinates, then bring it into the same STL frame as the volume masks.
function heightSlab(tp, entry, m) {
    const placement = placementOf(tp);
    const box = placedBox(entry, placement);
    const [lo, hi] = m.heightRangeMm;
    const center = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3());
    const geometry = new THREE.BoxGeometry(size.x, size.y, hi - lo).translate(center.x, center.y, (lo + hi) / 2).applyMatrix4(placement.invert()).toNonIndexed();
    geometry.computeVertexNormals();
    return geometry;
}

function drawRings(view, tp, range, current, light) {
    if (!view.sections) {
        view.sections = maskSections(view.geometry.attributes.position.array, tp, range);
        for (const [index, points] of view.sections.rings) {
            if (!points.length) continue;
            const geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(points, 3));
            const line = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ transparent: true, depthTest: false, depthWrite: false }));
            line.renderOrder = 25; // Behind the beads, above the glass and contact tint.
            view.rings.set(index, keep(line));
        }
    }
    for (const [index, line] of view.rings) {
        if (index === current) continue;
        line.material.color.setHex(light ? 0x0754ac : 0x85c5ff);
        line.material.opacity = index < current ? 0.67 : 0.41;
        overlayGroup.add(line);
    }
    const cut = view.sections.cut(current);
    if (!cut?.length) return;
    const height = tp.layers[current][1];
    const active = snapMarks(light ? 0x005d79 : 0x0088b8, [], dashChains(cut, height * 4, 0.68), { width: 1.9, outline: 1.2 });
    active.renderOrder = 905;
    overlayGroup.add(active);
}

function drawModifier(items) {
    const tp = state?.toolpath;
    const m = toolpathOnScreen() && !state.compare && tp.toBed ? sliceById(tp.key)?.modifiers?.[0] : null;
    const parent = m && layers.get(tp.parent);
    const band = m?.target.shape === "height";
    modifierOutline = null;
    // The mask follows the shown toolpath, drawn or not, so a hover doesn't wait for it.
    const view = !band && state?.modifierOutline ? volumeMask(state.modifierOutline) : null;
    if (!state?.modifierOutline) disposeMask();
    if (!parent || !(m.selected || (modifierHover && !m.hidden)) || (!band && !view)) return;
    const light = document.documentElement.dataset.reviewColorMode === "light";
    const color = light ? 0x0959b5 : 0x58a6ff;
    let o;
    if (band) {
        const slab = heightSlab(tp, parent, m);
        o = outlineOf(slab.attributes.position.array, false);
        o.slab = new THREE.Mesh(slab, new THREE.MeshLambertMaterial({
            color: SELECTED_COLOR, emissive: 0x002b68, transparent: true, side: THREE.FrontSide, depthWrite: false, depthTest: false,
            opacity: modifierHover ? 0.16 : 0.085,
        }));
        o.slab.renderOrder = 901;
        overlayGroup.add(o.slab);
    } else {
        o = view;
        if (o.parent !== parent) {
            o.contact?.dispose();
            o.contact = null;
            o.parent = parent;
        }
    }
    o.creases.material.color.setHex(color);
    o.creases.material.opacity = modifierHover ? 1 : 0.86;
    for (const side of o.sides) if (side.material !== hiddenStroke) side.material.copy(o.creases.material);
    overlayGroup.add(o.creases, o.hidden, ...o.sides);
    modifierOutline = o;
    const text = band ? modifierCaption(m) : regionName(m);
    items.push({ text, cls: "label region", regionPoints: () => outlinePoints(o) });

    const current = windowOf(tp).layer;
    if (!band) return drawRings(view, tp, m.heightRangeMm, current, light);
    const [top, height] = tp.layers[current], z = top - height / 2;
    if (z < m.heightRangeMm[0] || z >= m.heightRangeMm[1]) return;
    const cut = cutSegments(parent.positions, new THREE.Vector3(...tp.up), z - tp.toBed[11]);
    if (!cut.length) return;
    const geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(cut, 3));
    const lines = new THREE.LineSegments(geometry, new THREE.LineDashedMaterial({
        color: light ? 0x006978 : 0x65e5ff, dashSize: height * 2, gapSize: height, transparent: true, depthTest: false, depthWrite: false,
    }));
    lines.computeLineDistances();
    lines.renderOrder = 905;
    overlayGroup.add(lines);
}

// The selected Region, outside comparisons: a volume in STL coordinates follows the shown placement;
// a Print Z range is a slab above the bed across the shown model.
let regionOutline = null;
let regionView = null;

function regionVolume(mesh) {
    const key = `${mesh.url}#${mesh.digest}`;
    if (regionView?.key === key) return regionView.outline ?? null;
    disposeRegion();
    const view = regionView = { key };
    fetchGeometry(mesh.url, "region").then((geometry) => {
        if (regionView !== view) return geometry.dispose();
        view.geometry = geometry;
        view.outline = outlineOf(geometry.attributes.position.array, true);
        renderOverlays();
    }, (e) => { if (regionView === view) showToast(e.message, true); });
    return null;
}

function disposeRegion() {
    if (regionView?.outline) {
        regionView.geometry.dispose();
        disposeLines([regionView.outline.creases, regionView.outline.hidden, ...regionView.outline.sides]);
    }
    regionView = null;
}

function drawRegion(items) {
    regionOutline = null;
    const r = regionById(selected.scene);
    if (!r?.mesh) disposeRegion();
    const parent = layers.get(toolpathOnScreen() ? state.toolpath.parent : state?.placement?.version);
    if (!r || !r.available || state.compare || !parent) return;
    const light = document.documentElement.dataset.reviewColorMode === "light";
    let o;
    if (r.frame === "print") {
        const m = modelMatrix();
        if (m === IDENTITY) return;
        const box = placedBox(parent, m);
        const { fromMm: lo, toMm: hi } = r.target;
        const center = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3());
        const slab = new THREE.BoxGeometry(size.x, size.y, hi - lo).translate(center.x, center.y, (lo + hi) / 2).applyMatrix4(m.clone().invert()).toNonIndexed();
        slab.computeVertexNormals();
        o = outlineOf(slab.attributes.position.array, false);
        const mesh = new THREE.Mesh(slab, new THREE.MeshLambertMaterial({
            color: SELECTED_COLOR, emissive: 0x002b68, transparent: true, side: THREE.FrontSide, depthWrite: false, depthTest: false, opacity: 0.085,
        }));
        mesh.renderOrder = 901;
        overlayGroup.add(mesh);
    } else {
        o = r.mesh && regionVolume(r.mesh);
        if (!o) return;
    }
    o.creases.material.color.setHex(light ? 0x0959b5 : 0x58a6ff);
    o.creases.material.opacity = 0.86;
    for (const side of o.sides) if (side.material !== hiddenStroke) side.material.copy(o.creases.material);
    overlayGroup.add(o.creases, o.hidden, ...o.sides);
    regionOutline = o;
    items.push({ text: regionCaption(r), cls: "label region", regionPoints: () => outlinePoints(o) });
}

function renderOverlays() {
    clearGroup(overlayGroup);
    const items = [];
    drawModifier(items);
    drawRegion(items);
    const linked = state?.annotations.find((a) => a.id === selectedFinding)?.measurementId;
    for (const m of state?.measurements ?? []) {
        const related = linked === m.id && state.navigation.reveal;
        if ((!m.visible && !revealed(m) && !related) || !m.overlay) continue;
        if (state.compare && (!(related || selectedFinding === m.id) || !onFlipSide(m.view))) continue;
        const { points, segments, anchor, labels = [] } = m.overlay;
        const shownLabels = labels.filter((l) => !cutAway(l.anchor));
        if (anchor ? cutAway(anchor) && !shownLabels.length : labels.length && !shownLabels.length) continue;
        const lit = m.id === selectedFinding || related;
        const endpoints = m.kind !== "circle" && points.length <= 8;
        if (lit) overlayGroup.add(snapMarks(SELECTED_COLOR, endpoints ? points : [], overlayLines(m.overlay)));
        else {
            if (segments?.length) overlayGroup.add(segmentsObject(points, segments, MEASURE_COLOR));
            if (endpoints) overlayGroup.add(pointsObject(points, MEASURE_COLOR));
        }
        const no = pinNo(m.id);
        // Same words as the Review list. Part labels (ΔX, radii) show live only while selected.
        if (anchor && !cutAway(anchor)) items.push({ id: m.id, measurement: m, position: new THREE.Vector3(...anchor), no, rim: lit && m.kind === "circle",
            text: measureText(m), cls: `label numbered${lit ? " lit open" : ""}` });
        for (const l of shownLabels) items.push({ position: new THREE.Vector3(...l.anchor), text: degrees(l.text), cls: "label", liveHidden: Boolean(anchor) && !cutAway(anchor) && !lit });
    }
    for (const a of state?.annotations ?? []) {
        if (!pinShown(a)) continue;
        if (a.analysis?.rule === "export.extrusion") {
            for (const { tp, witness, half } of replayPaths(a)) {
                const window = windowOf(tp);
                if (window.finished || window.layer !== witness.layer) continue;
                const lit = a.id === selectedFinding;
                const point = pointsObject([witness.at], SEVERITY_COLORS[a.severity], lit ? 14 : 11);
                point.userData.half = half;
                overlayGroup.add(point);
                items.push({ id: a.id, annotation: a, half, position: new THREE.Vector3(...witness.at), no: pinNo(a.id), text: a.text,
                    cls: `label numbered pin ${a.severity}${lit ? " open" : ""}` });
            }
            continue;
        }
        const tp = findingPath(a);
        const lit = a.id === selectedFinding || Boolean(tp && splitView() && state.compare);
        const layer = a.analysis && analysisLayer(a);
        const half = layer && splitView() ? Number((tp?.key ?? layer.id) === comparePlan().b) : undefined;
        const add = (object) => {
            object.userData.half = half;
            overlayGroup.add(object);
        };
        const color = SEVERITY_COLORS[a.severity] ?? 0x0969da;
        const clipped = !layer || (layer.cut !== false && layer.group !== "other");
        if (lit && layer && !tp) {
            const { faces, edges } = a.analysis.location;
            if (edges?.length) {
                const lines = segmentsObject(edges.flat(), edges.map((_, i) => [2 * i, 2 * i + 1]), color);
                if (sectionCutting && clipped) lines.material.onBeforeCompile = clipSection;
                add(lines);
            }
            if ((!edges?.length || a.analysis.rule === "mesh.junction") && faces?.length && layers.has(layer.id)) {
                const region = regionObject(layers.get(layer.id), faces, clipped);
                region.material.color.setHex(color);
                region.material.depthTest = false;
                add(region);
            }
        }
        const position = tp && layer && a.analysis.rule !== "slice.modifier" ? sliceMarkup(a, layer, tp, add, color, lit) : a.position;
        if (clipped && !tp && cutAway(position)) continue;
        add(pointsObject([position], color, lit ? 14 : 11));
        const tag = !a.decision && a.kind === "finding" ? `${a.severity}: ` : "";
        items.push({ id: a.id, annotation: a, half, position: new THREE.Vector3(...position), no: pinNo(a.id), text: `${tag}${a.text}`,
            cls: `label numbered pin ${a.kind === "finding" ? a.severity : ""}${lit ? " open" : ""}` });
    }
    const host = $("labels");
    // Pins and measurements keep their number and type when collapsed. Screenshots draw the full text.
    labelItems = items.map((item) => {
        const badge = item.cls.includes("numbered") && item.no;
        const node = el("div", { class: badge ? item.cls : item.cls.replace(" numbered", "") });
        if (badge) {
            const mark = item.measurement ? measurementMark(item.measurement) : annotationMark(item.annotation);
            const select = el("button", { type: "button", title: item.text, "aria-label": `${item.no} · ${mark.title} · ${item.text}` },
                el("span", { class: "no", text: String(item.no) }), mark, el("span", { class: "full", text: item.text }));
            select.addEventListener("click", () => selectFinding(item.id));
            node.append(select);
            if (item.measurement && item.id === selectedFinding) {
                node.append(iconButton("note", "Add note", () => openComposer({ measurementId: item.id }), { class: "add-note" }));
            }
            for (const event of ["mouseenter", "mouseleave", "focusin", "focusout"]) node.addEventListener(event, requestRender);
        } else node.textContent = item.text;
        return { ...item, text: item.no ? `${item.no}. ${item.text}` : item.text, node };
    });
    host.replaceChildren(...labelItems.map((item) => item.node));
    requestRender();
}

function project(position, cam, width, height) {
    const v = position.clone().project(cam);
    if (v.z < -1 || v.z > 1) return null;
    return [(v.x + 1) / 2 * width, (1 - v.y) / 2 * height];
}

// Moves a label box away from boxes already placed: pins downwards, measurement labels upwards.
// Moves a label box up or down until it overlaps nothing placed; the other way if that leaves the view.
function unstack(box, placed, down, height = Infinity) {
    const hits = (b) => placed.some((p) => b.x < p.x + p.w && p.x < b.x + b.w && b.y < p.y + p.h && p.y < b.y + b.h);
    const shift = (dir) => {
        let dy = 0;
        for (let i = 0; hits({ ...box, y: box.y + dy }) && i < 40; i++) dy += dir * 4;
        return dy;
    };
    let dy = shift(down ? 1 : -1);
    const y = box.y + dy;
    if (y < 0 || y + box.h > height || hits({ ...box, y })) dy = shift(down ? -1 : 1);
    placed.push({ ...box, y: box.y + dy });
    return dy;
}

function labelPoint(item, cam, width, height) {
    if (item.regionPoints) {
        let highest = null;
        const point = new THREE.Vector3(), points = item.regionPoints();
        for (let i = 0; i < points.length; i += 3) {
            const xy = project(point.fromArray(points, i).applyMatrix4(frameMatrix), cam, width, height);
            if (xy && (!highest || xy[1] < highest[1])) highest = xy;
        }
        return highest;
    }
    const p = toWorld(item.position, item.half === 1 ? modelMatrix(1) : frameMatrix);
    const xy = project(p, cam, width, height);
    if (splitView() && xy && (xy[0] < 0 || xy[0] > width)) return null;
    return xy;
}

// Keep labels off a selected rim without reserving the empty space inside a large hole.
function reserveRim(placed, cam, width, height) {
    const circle = labelItems.find((item) => item.rim);
    if (!circle) return;
    const { points, segments = [] } = circle.measurement.overlay;
    const projected = points.map((p) => project(toWorld(p), cam, width, height));
    for (const [i, j] of segments) {
        const a = projected[i], b = projected[j];
        if (!a || !b) continue;
        placed.push({ x: Math.min(a[0], b[0]) - 5, y: Math.min(a[1], b[1]) - 5,
            w: Math.abs(a[0] - b[0]) + 10, h: Math.abs(a[1] - b[1]) + 10 });
    }
}

function placeLabels() {
    const { clientWidth: fullW, clientHeight: h } = glCanvas;
    const w = halfWidth(fullW);
    const cam = viewCamera();
    const available = splitView() ? w : railLeft(fullW);
    // Labels move off the view's own controls rather than under them.
    const origin = glCanvas.getBoundingClientRect();
    const placed = ["legend-toggle", "legend-body", "section-toggle", "section-body", "layer-rail", "compare-bar", "tool-strip"].map((id) => $(id)).filter((n) => !n.hidden && n.offsetParent)
        .map((n) => {
            const r = n.getBoundingClientRect();
            return { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height };
        });
    if (snapCheck) placeSnaps(placed, available, h);
    reserveRim(placed, cam, w, h);
    for (const item of labelItems) {
        const xy = overlayGroup.visible ? labelPoint(item, cam, w, h) : null;
        item.node.hidden = !xy || Boolean(item.liveHidden) || xy[0] < 0 || xy[0] > w || xy[1] < 0 || xy[1] > h;
        if (!item.node.hidden) {
            const { offsetWidth: bw, offsetHeight: bh } = item.node;
            xy[0] = (item.half === 1 ? w : 0) + Math.max(bw / 2, Math.min(available - bw / 2, xy[0]));
            const pin = item.cls.includes("pin");
            const offset = (pin ? 0.4 : -1.3) * bh;
            xy[1] = Math.max(-offset, Math.min(h - bh - offset, xy[1]));
            const dy = unstack({ x: xy[0] - bw / 2, y: xy[1] + offset, w: bw, h: bh }, placed, pin, h);
            item.node.style.left = `${xy[0]}px`;
            item.node.style.top = `${xy[1] + dy}px`;
        }
    }
}

// Draw each leader from its own resolved point, even when both project to one pixel.
function placeSnaps(placed, width, height) {
    const host = $("snap-leaders");
    host.replaceChildren();
    const add = (tag, attrs) => {
        const node = document.createElementNS(SVG_NS, tag);
        for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
        host.append(node);
        return node;
    };
    const top = $("tool-strip").getBoundingClientRect().bottom - glCanvas.getBoundingClientRect().top;
    const projected = [snapCheck.result.from, snapCheck.result.to].map((p) =>
        project(toWorld(p.mm), camera, glCanvas.clientWidth, height));
    for (const [i, point] of projected.entries()) {
        if (!point) continue;
        const [x, y] = point;
        const left = projected[1 - i] && x !== projected[1 - i][0] ? x < projected[1 - i][0] : i === 0;
        const cx = Math.min(width - 36, Math.max(36, x + (left ? -100 : 100)));
        const above = y > top + 110;
        const cy = Math.max(top + 18, Math.min(height - 18, y + (above ? -1 : 1) * (i ? 60 : 90)));
        const dy = unstack({ x: cx - 34, y: cy - 14, w: 68, h: 28 }, placed, !above, height);
        add("path", { d: `M${x} ${y}L${cx} ${cy + dy}` });
        add("rect", { x: cx - 32, y: cy + dy - 12, width: 64, height: 24, rx: 5 });
        const target = i ? snapCheck.result.to : snapCheck.result.from;
        add("text", { x: cx, y: cy + dy + 4 }).textContent = `${i + 1} · ${titleCase(target.snap)}`;
    }
    for (const point of projected) if (point) add("circle", { cx: point[0], cy: point[1], r: 6 });
}

function pointRay(event) {
    const rect = glCanvas.getBoundingClientRect();
    const split = splitView();
    const halfW = halfWidth(rect.width);
    const half = split ? (event.clientX - rect.left >= halfW ? 1 : 0) : null;
    const x = event.clientX - rect.left - (half === 1 ? halfW : 0);
    const ndc = new THREE.Vector2((x / halfW) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, viewCamera());
    return half;
}

async function pickPath(event) {
    const half = pointRay(event);
    const plan = comparePlan(), snapshot = state;
    const sources = new Map();
    for (const [i, slot] of [slots.main, slots.partner].entries()) {
        if (half !== null ? half !== i : i && plan?.mode !== "overlay") continue;
        for (const [layer, entry] of slot.shown) {
            for (const child of entry.group.children) sources.set(child, { slot, layer, entry });
        }
    }
    raycaster.params.Line.threshold = 6 * camera.position.distanceTo(controls.target) * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / (camera.zoom * glCanvas.clientHeight);
    const hit = raycaster.intersectObjects([...sources.keys()], false)[0];
    if (!hit) return;
    const { slot, layer, entry } = sources.get(hit.object);
    const { faceMove, moves } = hit.object.userData;
    let segment = faceMove ? faceMove(hit.faceIndex) : moves[hit.index / 2];
    let index = layer;
    for (const member of entry.members ?? []) {
        if (segment < member.count) {
            index = member.layer;
            break;
        }
        segment -= member.count;
    }
    const move = await postAction({ kind: "pick_path", id: slot.id, layer: index, segment });
    if (snapshot !== state || slot.shown.get(layer) !== entry) return;
    const tp = slot === slots.main ? state.toolpath : state.partner;
    const side = plan ? `${tp.key === plan.a ? "A" : "B"} · ` : "";
    const name = move.kind === "extrude" ? roleName(move.role) : titleCase(move.kind);
    showToast(`${side}${name} · Filament ${move.slot} · Layer ${move.layer + 1} · Line ${move.gcodeLine} · ${move.speedMmPerS} mm/s${move.widthMm ? ` · ${move.widthMm} mm wide` : ""}`);
}

// First visible model surface under the pointer, ignoring material removed by the section cut.
function pickSurface(event) {
    const half = pointRay(event);
    const targets = [...layers.values()].filter((entry) => layerShown(entry.layer, half)).map((entry) => entry.mesh);
    for (const hit of raycaster.intersectObjects(targets, false)) {
        const entry = [...layers.values()].find((e) => e.mesh === hit.object);
        const cut = sectionCutting && entry.layer.cut !== false && entry.layer.group !== "other";
        if (cut) {
            const distance = clipPlane.distanceToPoint(hit.point);
            // Match the shader's boundary rule, including the discarded side of a ledge.
            if (distance < -1e-6 || (Math.abs(distance) <= 1e-6 && hit.face?.normal.dot(modelPlane.normal) > 0)) continue;
        }
        let point = hit.point;
        // Hitting a face from inside means the ray entered material through the cut: the visible
        // surface is the section cap, so pick on the cut plane.
        if (cut && hit.face && hit.face.normal.clone().transformDirection(frameMatrix).dot(raycaster.ray.direction) > 0) {
            const onPlane = raycaster.ray.intersectPlane(clipPlane, new THREE.Vector3());
            if (onPlane) point = onPlane;
        }
        // Picks are recorded in model coordinates, whatever frame the model is drawn in.
        return { at: toModel(point).toArray().map((v) => Number(v.toFixed(4))), layer: entry.id, entry, tri: hit.faceIndex, onCut: point !== hit.point, hit: toModel(hit.point) };
    }
    return null;
}

function pointSpec(pick, snap = $("measure-snap").value) {
    return snap === "none" ? pick.at : { at: pick.at, snap, layer: pick.layer };
}

async function postAction(message) {
    const create = message.kind === "measure" && !message.preview ||
        message.kind === "annotate" && !message.input.id && !message.input.remove && !message.input.itemId;
    if (create || message.kind === "select_review_item" || message.kind === "prepare_reply_link" || message.kind === "inspect" || message.kind === "measure_source") {
        const source = state;
        flushRail();
        await pendingView;
        await chain;
        if ((message.kind === "measure" || message.kind === "measure_source") && source !== state &&
            (source.compare?.id !== state.compare?.id || source.toolpath?.id !== state.toolpath?.id ||
                source.placement?.version !== state.placement?.version || source.placement?.id !== state.placement?.id ||
                JSON.stringify(source.placement?.toBed) !== JSON.stringify(state.placement?.toBed))) {
            throw new Error("The view changed. Try again.");
        }
        message = { ...message, capture: { revision: appliedVersion, camera: captureCamera() } };
    }
    const response = await postJson("ui", { ...message, view: viewId });
    const body = response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) throw new Error(body?.error ?? `Request failed (${response.status})`);
    return body;
}

const TOOL_INFO = {
    distance: { name: "Distance", hint: ["Click the first point", "Click the second point"], snap: true },
    angle: { name: "Angle", hint: ["Click the first point", "Click the corner", "Click the third point"], snap: true },
    circle: { name: "Circle", hint: ["Click a round edge"], snap: false },
    thickness: { name: "Thickness", hint: ["Click a surface; the wall behind it is measured"], snap: true },
    note: { name: "Note", hint: ["Pick a point"], snap: false },
};

let measureOpen = false, pendingMeasure = null;
function renderToolStrip() {
    const strip = $("tool-strip");
    strip.hidden = !tool && !measureOpen;
    $("measure").setAttribute("aria-expanded", String(measureOpen));
    $("measure-tools").hidden = !measureOpen;
    $("tool-name").hidden = tool !== "note" && !state?.navigation.returnSource;
    $("tool-hint").hidden = !tool;
    $("snap-options").hidden = !snapCheck;
    $("viewport").classList.toggle("tool-active", !strip.hidden);
    if (!tool) {
        $("tool-name").hidden = $("snap-field").hidden = $("thinnest").hidden = $("note-view").hidden = true;
        return;
    }
    const info = TOOL_INFO[tool];
    $("tool-name").textContent = tool === "note" ? info.name : versionName(state.layers.find((l) => l.id === state.placement?.version) ?? baseModel());
    const hint = info.hint[Math.min(picks.length, info.hint.length - 1)];
    $("tool-hint").textContent = tool === "note" && !modelOnScreen() ? "" :
        snapCheck ? `Both points snapped to the same edge · ${snapCheck.headline}` : hoverText ?? `${hint}.`;
    $("snap-field").hidden = !info.snap;
    $("thinnest").hidden = tool !== "thickness";
    $("note-view").hidden = tool !== "note";
}

function clearSnapCheck() {
    snapCheck = null;
    $("snap-leaders").replaceChildren();
    clearGroup(pendingGroup);
    renderToolStrip();
    requestRender();
}

$("snap-again").addEventListener("click", () => {
    clearSnapCheck();
    $("measure-snap").focus();
});
$("snap-keep").addEventListener("click", () => {
    if (!snapCheck) return;
    const pending = snapCheck;
    submit({ kind: "measure", input: { ...pending.input, keepSameEdge: true } }, () => {
        if (pending === snapCheck) clearSnapCheck();
        showTab("review");
    });
});
$("measure-snap").addEventListener("change", () => {
    if (snapCheck) clearSnapCheck();
    if (picks.length) drawPicks();
});

function setTool(next, { keepComposer = false } = {}) {
    $("measure-targets").hidden = true;
    highlightModifier(false);
    tool = tool === next ? null : next;
    measureOpen = MEASURE_TOOLS.has(tool);
    picks = [];
    clearHover();
    clearSnapCheck();
    if (!keepComposer) closeComposer();
    for (const button of document.querySelectorAll("[data-tool]")) button.setAttribute("aria-pressed", String(button.dataset.tool === tool));
    $("viewport").classList.toggle("picking", Boolean(tool));
}

function cancelTool() {
    const returning = MEASURE_TOOLS.has(tool) && state.navigation.returnSource;
    const button = tool === "note" ? document.querySelector('[data-tool="note"]') : $("measure");
    setTool(null);
    if (returning) $("review-back").click();
    else button.focus();
}
$("tool-cancel").addEventListener("click", cancelTool);
$("measure").addEventListener("click", () => {
    if (measureOpen) return cancelTool();
    setTool(null);
    measureOpen = true;
    renderToolStrip();
    $("measure-tools").querySelector("button").focus();
});

async function measureOn(name, key, plan, side) {
    if (pendingMeasure) return;
    const itemId = activeTab === "review" ? openThread : null;
    if (itemId) rememberThread(state.navigation.returnTo?.itemId === itemId ? state.navigation.returnTo : { itemId, inspect: true });
    pendingMeasure = { name, version: plan?.kind === "geometry" ? key : sliceById(key).parent };
    try {
        await postAction({ kind: "measure_source", comparisonId: plan?.id, side, key, panel: panelPosition(), itemId });
    } catch (error) {
        pendingMeasure = null;
        showToast(error.message, true);
    }
}

function chooseTool(name) {
    const plan = comparePlan();
    if (name === "note" || (!plan && !toolpathOnScreen())) return setTool(name);
    const targets = $("measure-targets");
    targets.hidden = false;
    targets.replaceChildren();
    for (const side of plan ? ["a", "b"] : [null]) {
        const key = plan ? plan[side] : state.toolpath.key;
        const slice = sliceById(key);
        const available = plan?.kind === "geometry" ? key : slice?.placementId && !slice.origin;
        const label = plan ? `${side.toUpperCase()} · ${key ? sideName(plan.c, side) : "Diff report"}` : "";
        if (!available) {
            targets.append(el("span", { text: `${label ? `${label}: ` : ""}No matching model` }));
        } else if (!plan) return measureOn(name, key);
        else {
            const button = el("button", { type: "button", text: label });
            button.addEventListener("click", () => measureOn(name, key, plan, side));
            targets.append(button);
        }
    }
    targets.dataset.toolName = name;
    if (targets.querySelector("button")) targets.prepend(el("strong", { text: `${TOOL_INFO[name].name} on` }));
    targets.querySelector("button")?.focus();
}
$("thinnest").addEventListener("click", () => {
    const layer = versionsOf().find((v) => layerShown(v)) ?? baseModel();
    if (!layer) return;
    setTool(null);
    submit({ kind: "measure", input: { kind: "min_wall", layer: layer.id } }, () => showTab("review"));
});

let toastTimer;
function showToast(text, isError = false, action = null, announceOnly = false) {
    const toast = $("toast");
    clearTimeout(toastTimer);
    toast.hidden = !text;
    toast.textContent = text || "";
    if (text && action) {
        const button = el("button", { type: "button", class: "quiet", text: action.label });
        button.addEventListener("click", () => {
            toast.hidden = true;
            action.fn();
        });
        toast.append(" ", button);
    }
    toast.classList.toggle("error", isError);
    toast.classList.toggle("announce-only", announceOnly);
    if (text) toastTimer = setTimeout(() => { toast.hidden = true; }, isError ? 10000 : 5000);
}

async function submit(message, done) {
    if (busy) return;
    busy = true;
    if (message.kind === "measure") showToast(`Measuring ${(TOOL_INFO[message.input.kind]?.name ?? MEASURE_NAMES[message.input.kind] ?? message.input.kind).toLowerCase()}…`);
    try {
        const result = await postAction(message);
        if (result?.preview) {
            if (tool !== "distance") return;
            clearHover();
            snapCheck = { ...result, input: message.input };
            clearGroup(pendingGroup);
            pendingGroup.add(snapMarks(MEASURE_COLOR, [], overlayLines(result.overlay)));
            renderToolStrip();
            showToast($("tool-hint").textContent, false, null, true);
            $("snap-again").focus({ preventScroll: true });
            requestRender();
            return;
        }
        if (result?.existing) {
            // Already measured: select that one rather than adding a copy.
            showToast(`Already measured: ${pinNo(result.existing)}`);
            if (selectedFinding !== result.existing) selectFinding(result.existing);
        } else {
            // The selected value is visible already; retain completion in the status live region.
            const announceOnly = message.kind === "measure" && Boolean(result?.id);
            showToast(result?.headline ?? result?.summary ?? "", false, null, announceOnly);
        }
        if (message.kind === "measure" && result?.id) {
            // A new measurement is selected, so its value stays open until it's clicked or another is picked.
            // Set, not toggled: the scene update may have drawn it already.
            expanded.add(result.id);
            selectedFinding = result.id;
            reviewDetail = result.id;
            openThread = null;
            renderOverlays();
            renderReview();
        }
        done?.(result);
    } catch (error) {
        showToast(String(error.message ?? error), true);
    } finally {
        busy = false;
    }
}

function finishPicks() {
    const current = tool;
    const snap = $("measure-snap").value;
    let input;
    if (current === "distance") input = { kind: "distance", from: pointSpec(picks[0]), to: pointSpec(picks[1]) };
    else if (current === "angle") input = { kind: "angle", points: picks.map((p) => pointSpec(p)) };
    else if (current === "thickness") input = { kind: "thickness", at: pointSpec(picks[0], snap === "auto" || snap === "none" ? "face" : snap) };
    else if (current === "circle") {
        input = circleInput(picks[0]);
    } else if (current === "note") {
        openComposer({ at: picks[0].at, screen: picks[0].screen });
        picks = [];
        renderToolStrip();
        return;
    }
    picks = [];
    renderToolStrip();
    submit({ kind: "measure", input }, () => {
        clearGroup(pendingGroup);
        requestRender();
    });
}


// The circle a click measures: the round edge clicked, or the cut's loop when the click is on the cut face.
function circleInput(pick) {
    const input = { kind: "circle", at: { at: pick.at, layer: pick.layer } };
    const section = effectiveSection();
    if (pick.onCut && section?.enabled) input.section = { axis: section.axis, position: section.position, printPlane: Boolean(section.plane) };
    return input;
}

// ---------- Hover feedback ----------
// While a tool is active the pointer shows what a click would use: the snapped vertex, feature edge or
// planar face (an approximation of the extension's snap, from the triangle under the pointer), the
// circle a click would measure, or the wall a thickness click would cross.

const HOVER_COLOR = 0x0969da;
const AUTO_SNAP_MM = 0.5; // the extension's auto snap tolerance
const FEATURE_EDGE_DEG = 30;
let hoverText = null;
let hoverFrame = 0;
let hoverEvent = null;
let triInfo = null; // { entry, tri, neighbours: [t|-1 x3], region: [t...] }
let previewKey = "";
let previewShown = null; // { key, overlay, text } of the last circle preview
let previewTimer;

function clearHover() {
    clearGroup(hoverGroup);
    hoverText = null;
    previewKey = "";
    clearTimeout(previewTimer);
}

const triVertex = (positions, t, k) => new THREE.Vector3(positions[t * 9 + k * 3], positions[t * 9 + k * 3 + 1], positions[t * 9 + k * 3 + 2]);
function triNormal(positions, t) {
    const [a, b, c] = [0, 1, 2].map((k) => triVertex(positions, t, k));
    return b.sub(a).cross(c.sub(a)).normalize();
}

// Neighbours across each edge and the connected coplanar region, by one scan of the triangle soup.
function analyseTri(entry, tri) {
    if (triInfo?.entry === entry && triInfo.tri === tri) return triInfo;
    const pos = entry.positions;
    const count = pos.length / 9;
    const n0 = triNormal(pos, tri);
    const d0 = n0.dot(triVertex(pos, tri, 0));
    const eps = 1e-4;
    // Corners are compared exactly enough to weld the soup's duplicated vertices.
    const same = (t, k, v) => Math.abs(pos[t * 9 + k * 3] - v.x) < eps && Math.abs(pos[t * 9 + k * 3 + 1] - v.y) < eps && Math.abs(pos[t * 9 + k * 3 + 2] - v.z) < eps;
    const corners = [0, 1, 2].map((k) => triVertex(pos, tri, k));
    const neighbours = [-1, -1, -1];
    const coplanar = [];
    for (let t = 0; t < count; t++) {
        if (t === tri) continue;
        for (let e = 0; e < 3; e++) {
            if (neighbours[e] >= 0) continue;
            const o = t * 9;
            const a0 = corners[e];
            // Quick reject: no corner of t within reach of this edge's first end.
            if (Math.abs(pos[o] - a0.x) > eps && Math.abs(pos[o + 3] - a0.x) > eps && Math.abs(pos[o + 6] - a0.x) > eps) continue;
            const a = corners[e], b = corners[(e + 1) % 3];
            let hasA = false, hasB = false;
            for (let k = 0; k < 3; k++) {
                if (same(t, k, a)) hasA = true;
                else if (same(t, k, b)) hasB = true;
            }
            if (hasA && hasB) neighbours[e] = t;
        }
        // Coplanar: every corner on this triangle's plane and the same facing (no allocations in this loop).
        const o = t * 9;
        if (Math.abs(n0.x * pos[o] + n0.y * pos[o + 1] + n0.z * pos[o + 2] - d0) > 1e-3) continue;
        if (Math.abs(n0.x * pos[o + 3] + n0.y * pos[o + 4] + n0.z * pos[o + 5] - d0) > 1e-3) continue;
        if (Math.abs(n0.x * pos[o + 6] + n0.y * pos[o + 7] + n0.z * pos[o + 8] - d0) > 1e-3) continue;
        const ux = pos[o + 3] - pos[o], uy = pos[o + 4] - pos[o + 1], uz = pos[o + 5] - pos[o + 2];
        const vx = pos[o + 6] - pos[o], vy = pos[o + 7] - pos[o + 1], vz = pos[o + 8] - pos[o + 2];
        if (n0.x * (uy * vz - uz * vy) + n0.y * (uz * vx - ux * vz) + n0.z * (ux * vy - uy * vx) > 0 && coplanar.length < 20000) coplanar.push(t);
    }
    // Keep the coplanar triangles connected to this one (sharing a vertex).
    const key = (v) => `${v.x.toFixed(4)},${v.y.toFixed(4)},${v.z.toFixed(4)}`;
    const reached = new Set([0, 1, 2].map((k) => key(triVertex(pos, tri, k))));
    const region = [tri];
    let left = coplanar;
    for (let grew = true; grew;) {
        grew = false;
        const rest = [];
        for (const t of left) {
            const keys = [0, 1, 2].map((k) => key(triVertex(pos, t, k)));
            if (keys.some((k) => reached.has(k))) {
                region.push(t);
                keys.forEach((k) => reached.add(k));
                grew = true;
            } else rest.push(t);
        }
        left = rest;
    }
    triInfo = { entry, tri, neighbours, region };
    return triInfo;
}

function closestOnSegment(p, a, b) {
    const ab = b.clone().sub(a);
    const t = Math.max(0, Math.min(1, p.clone().sub(a).dot(ab) / (ab.lengthSq() || 1)));
    return a.clone().addScaledVector(ab, t);
}

// What a click here snaps to: { kind: vertex|edge|face|centroid|none, point, edge?, region? }.
function snapTarget(pick, snap) {
    const p = new THREE.Vector3(...pick.at);
    if (snap === "none" || pick.onCut) return { kind: "none", point: p };
    const pos = pick.entry.positions;
    const corners = [0, 1, 2].map((k) => triVertex(pos, pick.tri, k));
    const vertex = corners.reduce((best, v) => (v.distanceTo(p) < best.distanceTo(p) ? v : best));
    if (snap === "vertex" || (snap === "auto" && vertex.distanceTo(p) <= AUTO_SNAP_MM)) return { kind: "vertex", point: vertex };
    if (snap === "edge" || snap === "auto") {
        const info = analyseTri(pick.entry, pick.tri);
        const n0 = triNormal(pos, pick.tri);
        let best = null;
        for (let e = 0; e < 3; e++) {
            const t = info.neighbours[e];
            const sharp = t < 0 || THREE.MathUtils.radToDeg(n0.angleTo(triNormal(pos, t))) > FEATURE_EDGE_DEG;
            if (!sharp) continue;
            const q = closestOnSegment(p, corners[e], corners[(e + 1) % 3]);
            if (!best || q.distanceTo(p) < best.point.distanceTo(p)) best = { kind: "edge", point: q, edge: [corners[e], corners[(e + 1) % 3]] };
        }
        if (best && (snap === "edge" || best.point.distanceTo(p) <= AUTO_SNAP_MM)) return best;
    }
    const region = analyseTri(pick.entry, pick.tri).region;
    if (snap === "centroid") {
        let area = 0;
        const c = new THREE.Vector3();
        for (const t of region) {
            const [a, b, d] = [0, 1, 2].map((k) => triVertex(pos, t, k));
            const w = b.clone().sub(a).cross(d.clone().sub(a)).length() / 2;
            c.addScaledVector(a.add(b).add(d).multiplyScalar(1 / 3), w);
            area += w;
        }
        return { kind: "centroid", point: area ? c.multiplyScalar(1 / area) : p, region };
    }
    return { kind: "face", point: p, region };
}

function regionObject(entry, region, clipped = true) {
    const flat = new Float32Array(region.length * 9);
    region.forEach((t, i) => flat.set(entry.positions.subarray(t * 9, t * 9 + 9), i * 9));
    const geometry = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(flat, 3));
    const object = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: HOVER_COLOR, transparent: true, opacity: 0.25, side: THREE.DoubleSide, depthWrite: false,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    if (sectionCutting && clipped) {
        geometry.computeVertexNormals();
        object.material.onBeforeCompile = clipSection;
    }
    object.renderOrder = 999;
    return object;
}

// Where a thickness click's ray crosses the wall: the first surface behind the clicked face.
function wallBehind(pick) {
    const normal = triNormal(pick.entry.positions, pick.tri);
    const ray = new THREE.Raycaster(toWorld(pick.hit.clone().addScaledVector(normal, -1e-3)), normal.clone().negate().transformDirection(frameMatrix));
    const hit = ray.intersectObject(pick.entry.mesh, false).find((h) => h.distance > 1e-3);
    return hit ? toModel(hit.point) : null;
}

function showHover() {
    hoverFrame = 0;
    if (snapCheck) return;
    const event = hoverEvent;
    clearGroup(hoverGroup);
    const before = hoverText;
    hoverText = null;
    const pick = tool && event ? pickSurface(event) : null;
    if (pick) {
        if (tool === "thickness") {
            const far = pick.onCut ? null : wallBehind(pick);
            const points = far ? [pick.at, far.toArray()] : [pick.at];
            hoverGroup.add(snapMarks(HOVER_COLOR, points, far ? [points] : []));
            if (far) hoverText = `${fmt(far.distanceTo(new THREE.Vector3(...pick.at)))} mm along the surface normal here.`;
        } else if (tool === "circle") {
            hoverGroup.add(snapMarks(HOVER_COLOR, [pick.at]));
            previewCircle(pick);
        } else if (tool === "note") {
            hoverGroup.add(pointsObject([pick.at], HOVER_COLOR, 10));
        } else {
            const snap = $("measure-snap").value;
            const target = snapTarget(pick, snap);
            if (target.region) hoverGroup.add(regionObject(pick.entry, target.region));
            const point = target.point.toArray();
            const lines = target.edge ? [target.edge.map((v) => v.toArray())] : [];
            const last = picks.at(-1);
            if (last) lines.push([last.marker, point]);
            hoverGroup.add(snapMarks(HOVER_COLOR, [point], lines));
            if (snap !== "none") hoverText = `Snaps to ${target.kind === "centroid" ? "the face centre" : target.kind === "none" ? "this point" : `this ${target.kind}`}.`;
        }
    } else clearHover();
    if (hoverText !== before) renderToolStrip();
    requestRender();
}

// A circle a click would measure, from the extension without recording it.
function drawCirclePreview(overlay) {
    if (overlay?.segments?.length) hoverGroup.add(snapMarks(HOVER_COLOR, [], overlayLines(overlay)));
}

function previewCircle(pick) {
    const input = circleInput(pick);
    const key = JSON.stringify(input);
    if (previewShown?.key === key) {
        clearTimeout(previewTimer);
        previewKey = key;
        drawCirclePreview(previewShown.overlay);
        hoverText = previewShown.text;
        return;
    }
    if (key === previewKey) return;
    previewKey = key;
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
        let result = null;
        try {
            result = await postAction({ kind: "measure", input, preview: true });
        } catch (error) {
            result = { error: String(error.message ?? error) };
        }
        if (previewKey !== key || tool !== "circle") return;
        const overlay = result?.overlay ?? result?.result?.overlay;
        drawCirclePreview(overlay);
        hoverText = result?.error ? `${result.error}.` : `${result?.headline ?? overlay?.text ?? result?.summary ?? ""}`.trim() || null;
        previewShown = { key, overlay, text: hoverText };
        renderToolStrip();
        requestRender();
    }, 120);
}

glCanvas.addEventListener("pointermove", (event) => {
    if (!tool && !event.buttons && event.pointerType !== "touch" && modifierOutline) highlightModifier(hitModifier(event), true);
    if (!tool || snapCheck || event.buttons) return;
    hoverEvent = event;
    if (!hoverFrame) hoverFrame = requestAnimationFrame(showHover);
});
glCanvas.addEventListener("pointerleave", () => {
    highlightModifier(false);
    hoverEvent = null;
    if (tool) {
        clearHover();
        renderToolStrip();
        requestRender();
    }
});

// ---------- Note composer ----------

let composing = null;

function decisionFields() {
    const plan = comparePlan();
    const jobs = plan?.kind === "toolpath";
    const targets = plan ? [plan.a, plan.b].map((id) => jobs ? sliceById(id) : state.layers.find((l) => l.id === id)).filter(Boolean)
        : versionsOf().filter(layerShown);
    if (!jobs && !targets.length && baseModel()) targets.push(baseModel());
    const rows = targets.map((model, i) => {
        const label = jobs ? sliceNames.get(model) : model.versionName ?? model.label;
        const role = i === 0 ? "Current" : i === 1 ? "Alternative" : "";
        const row = el("div", { class: "option", [jobs ? "data-toolpath" : "data-version"]: model.id },
            el("span", { text: jobs ? `${label} · ${model.binding.gcode?.slice(0, 7) ?? model.id}` : `${versionName(model)} · ${model.info.source.sha256.slice(0, 7)}` }),
            el("input", { type: "text", placeholder: "Role", value: role, "aria-label": `Role for ${label}` }),
            el("input", { type: "text", placeholder: "Option", value: label, "aria-label": `Option for ${label}` }));
        return row;
    });
    const related = [...state.measurements, ...state.annotations].filter((a) => a.id !== composing.measurementId);
    if (related.length) rows.push(el("details", {}, el("summary", { text: "Evidence" }),
        ...related.map((a) => el("label", { class: "check-line" }, el("input", { type: "checkbox", value: a.itemId }),
            `${a.no} · ${a.text ?? measureText(a)}`))));
    $("decision-fields").replaceChildren(...rows);
}

function placeComposer() {
    if (!composing) return;
    const box = $("composer");
    const view = $("viewport").getBoundingClientRect();
    let [x, y] = composing.screen;
    const right = $("layer-rail").hidden ? 10 : $("layer-rail").offsetWidth + 20;
    const badge = composing.measurementId && $("labels").querySelector(".add-note")?.parentElement.getBoundingClientRect();
    if (badge?.width) {
        if (badge.right - view.left + 14 + box.offsetWidth <= view.width - right) x = badge.right - view.left;
        else if (badge.left - view.left >= box.offsetWidth + 22) x = badge.left - view.left - box.offsetWidth - 22;
        else y = badge.top - view.top - 8 - box.offsetHeight / 2;
    }
    box.style.left = `${Math.max(8, Math.min(view.width - box.offsetWidth - right, x + 14))}px`;
    box.style.top = `${Math.max(8, Math.min(view.height - box.offsetHeight - 8, y - box.offsetHeight / 2))}px`;
}
new ResizeObserver(placeComposer).observe($("composer"));
$("note-decision").addEventListener("change", () => {
    $("decision-fields").hidden = !$("note-decision").checked;
    if (!$("decision-fields").hidden && !$("decision-fields").childElementCount) decisionFields();
    placeComposer();
});

function openComposer(target) {
    if (composing) {
        $("note-text").focus();
        return;
    }
    composing = { ...target, noteId: crypto.randomUUID() };
    const box = $("composer");
    const measurement = target.measurementId ? state.measurements.find((m) => m.id === target.measurementId) : null;
    $("composer-title").textContent = measurement
        ? `Note on ${measurement.label || measurement.headline}`
        : target.at ? `Note at ${target.at.map((v) => fmt(v, 1)).join(", ")}` : "Note on current view";
    $("note-text").value = "";
    $("note-options").open = false;
    $("note-error").textContent = "";
    $("note-severity").value = "";
    $("note-decision").checked = false;
    $("decision-fields").hidden = true;
    $("decision-fields").replaceChildren();
    box.hidden = false;
    // Place it beside the pin (or the measurement's label), inside the view.
    const view = $("viewport").getBoundingClientRect();
    let xy = target.screen;
    const anchor = measurement?.overlay?.anchor;
    if (!xy && anchor) xy = project(toWorld(anchor), camera, glCanvas.clientWidth, glCanvas.clientHeight);
    if (!xy) xy = [view.width / 2, 60];
    composing.screen = xy;
    placeComposer();
    $("note-text").focus();
}

function closeComposer() {
    if ($("composer").hidden || composing?.posting) return;
    $("composer").hidden = true;
    if (composing?.measurementId) $("labels").querySelector(".add-note")?.focus({ preventScroll: true });
    else clearGroup(pendingGroup);
    composing = null;
    requestRender();
}

$("note-view").addEventListener("click", () => openComposer({}));
$("composer-cancel").addEventListener("click", () => closeComposer());
$("composer").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!composing || composing.posting) return;
    const text = $("note-text").value.trim();
    if (!text) {
        $("note-text").focus();
        $("note-error").textContent = "Write the note first.";
        return;
    }
    const severity = $("note-severity").value;
    const input = { text, ...(severity ? { severity } : {}) };
    if ($("note-decision").checked) {
        const options = [...$("decision-fields").querySelectorAll(".option")].map((row) => {
            const [role, name] = row.querySelectorAll("input");
            const target = row.dataset.toolpath ? { toolpathKey: row.dataset.toolpath } : { version: row.dataset.version };
            return { role: role.value, name: name.value, ...target };
        });
        const evidence = [...$("decision-fields").querySelectorAll("input:checked")].map((item) => item.value);
        input.decision = { options, evidence };
    }
    // A note made while a comparison is open is one of its findings.
    if (state?.compare?.id && !composing?.measurementId) input.comparisonId = state.compare.id;
    if (composing?.measurementId) input.measurementId = composing.measurementId;
    else if (composing.at) input.at = composing.at;
    composing.posting = true;
    $("note-error").textContent = "";
    $("composer-save").textContent = "Posting…";
    for (const control of $("composer").elements) control.disabled = true;
    let result;
    try {
        result = await postAction({ kind: "annotate", input, noteId: composing.noteId });
        if (result?.itemId !== composing.noteId || !result.no) throw new Error("Could not confirm the note. Try again.");
    } catch (error) {
        $("note-error").textContent = error.message;
        return;
    } finally {
        composing.posting = false;
        $("composer-save").textContent = "Post note";
        for (const control of $("composer").elements) control.disabled = false;
    }
    setTool(null);
    showTab("review");
    if (narrow.matches) setDrawer(true);
    await chain;
    $(`finding-${result.id}`)?.focus();
    showToast(`${severity ? "Finding" : "Note"} ${result.no} posted`, false, null, true);
});
$("note-text").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) $("composer").requestSubmit();
});

// ---------- Picking ----------

function drawPicks() {
    clearGroup(pendingGroup);
    if (tool === "note") pendingGroup.add(pointsObject([picks[0].at], MEASURE_COLOR, 9));
    else {
        const lines = [];
        const snap = tool === "circle" || tool === "thickness" ? "none" : $("measure-snap").value;
        for (const [i, pick] of picks.entries()) {
            const target = snapTarget(pick, snap);
            // Keep the raw hit for the measurement request and its resolved marker for the preview.
            pick.marker = target.point.toArray();
            if (target.edge) lines.push(target.edge.map((v) => v.toArray()));
            if (i) lines.push([picks[i - 1].marker, pick.marker]);
        }
        if (tool === "circle" && previewShown?.overlay && previewShown.key === JSON.stringify(circleInput(picks[0]))) {
            lines.push(...overlayLines(previewShown.overlay));
        }
        if (lines.length) pendingGroup.add(snapMarks(MEASURE_COLOR, [], lines));
        pendingGroup.add(snapMarks(MEASURE_COLOR, picks.map((p) => p.marker)));
    }
    requestRender();
}

let pointerDown = null;
glCanvas.addEventListener("pointerdown", (event) => {
    pointerDown = { x: event.clientX, y: event.clientY };
});
glCanvas.addEventListener("pointerup", (event) => {
    // A click, not an orbit drag.
    if (busy || composing || snapCheck || !pointerDown || event.button !== 0 || Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y) > 4) return;
    if (!tool) {
        if (hitModifier(event)) {
            const slice = sliceById(state.toolpath.key);
            chooseRegion(slice, slice.modifiers[0]);
            selectObject(slice.id);
            if (narrow.matches) setDrawer(true);
            $("inspector").querySelector(".modifier-section")?.scrollIntoView({ block: "nearest" });
        } else if (toolpathOnScreen()) pickPath(event).catch((error) => showToast(error.message, true));
        return;
    }
    const pick = pickSurface(event);
    if (!pick) return;
    const rect = glCanvas.getBoundingClientRect();
    pick.screen = [event.clientX - rect.left, event.clientY - rect.top];
    picks.push(pick);
    clearHover();
    drawPicks();
    renderToolStrip();
    if (picks.length >= TOOL_PICKS[tool]) finishPicks();
});

const typing = (target) => /^(INPUT|SELECT|TEXTAREA)$/.test(target?.tagName ?? "") || target?.isContentEditable;
window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
        if (document.querySelector(":popover-open")) return;
        if (pop) closePop();
        else if (!$("composer").hidden) closeComposer();
        else if (!$("measure-targets").hidden) {
            $("measure-targets").hidden = true;
            document.querySelector(`[data-tool="${$("measure-targets").dataset.toolName}"]`)?.focus();
        } else if (snapCheck) clearSnapCheck();
        else if (picks.length) {
            picks = [];
            clearHover();
            clearSnapCheck();
        } else if (tool || measureOpen) cancelTool();
        else if (document.body.classList.contains("drawer-open")) setDrawer(false);
        return;
    }
    if (typing(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "f" || event.key === "F") fitView();
    else if (event.key === " " && !event.target.closest?.("button, summary, a, [role=slider]") && flipSides()) event.preventDefault();
    else if (toolpathOnScreen() && (event.key === "PageUp" || event.key === "PageDown") && !event.target.closest?.("[role=slider]")) {
        event.preventDefault();
        railMove("top", shownLayer() + (event.key === "PageUp" ? 1 : -1));
    }
});
for (const button of document.querySelectorAll("[data-tool]")) button.addEventListener("click", () => chooseTool(button.dataset.tool));

// ---------- Review list ----------

const MEASURE_NAMES = { distance: "Distance", point_plane: "Point to plane", clearance: "Clearance", angle: "Angle", circle: "Circle", extents: "Size and volume", thickness: "Thickness", min_wall: "Thinnest wall" };

const MEASURE_ICONS = { distance: "distance", point_plane: "distance", clearance: "distance", angle: "angle", circle: "circle", extents: "fit", thickness: "thickness", min_wall: "thickness" };
const kindMark = (name, label) => el("span", { class: "kind-mark", role: "img", "aria-label": label, title: label }, icon(name));
const measurementMark = (m) => kindMark(MEASURE_ICONS[m.kind] ?? "distance", MEASURE_NAMES[m.kind] ?? m.kind);
const annotationMark = (a) => a.decision ? kindMark("decision", "Decision") : kindMark(a.kind, titleCase(a.kind));

function measureText(m) {
    return degrees([m.label, m.headline ?? m.summary].filter(Boolean).join(": "));
}

function analysisDetails(a, text, grouped) {
    const { inputHash, observed } = a.analysis;
    const changes = comparePlan()?.c.findingChanges;
    const { sliceKey, location } = a.analysis;
    if (a.analysis.rule === "export.extrusion") {
        const lines = Object.entries(location.sides).filter(([, w]) => w).map(([side, w]) => `${side.toUpperCase()} line ${w.line}`);
        if (observed.count > 1) lines.push(`${observed.count} moves`);
        text.append(el("span", { class: "in-compare", text: lines.join(" · ") }));
        return;
    }
    let source = `${sliceKey ? checkName(a.analysis.rule) : "Mesh integrity"} · ${analysisName(a)}`;
    if (changes) {
        for (const type of CHANGE_TYPES) {
            const link = changes[type].find((x) => x.a === a.id || x.b === a.id);
            if (!link) continue;
            const side = link.a === a.id ? "A" : "B";
            const other = link.a === a.id ? link.b : link.a;
            source += ` · ${side} · ${titleCase(type)}`;
            if (other && pinNo(other)) source += ` #${pinNo(other)}`;
        }
    }
    if (!grouped || changes) text.append(el("span", { class: "in-compare", text: source, title: inputHash }));
    if (a.id !== selectedFinding && !grouped) return;
    const values = [];
    if (sliceKey) {
        const slice = sliceById(sliceKey);
        const [lo, hi] = location.layerRange;
        if (!slice?.parent || (slice.featureSurvival && slice.featureSurvival.inputHash !== inputHash)) values.push("Toolpath unavailable");
        values.push(lo === hi ? `Layer ${lo + 1}` : `Layers ${lo + 1}–${hi + 1}`);
        if (checkFamily(a.analysis.rule) === "support_interface") {
            if (observed.slots.length) values.push(`Filament ${observed.slots.join(", ")}`);
            if (observed.surfaceMm != null) values.push(`Face Z ${observed.surfaceMm} mm`);
            if (observed.overlapMm2 != null) values.push(`Overlap ${fmt(observed.overlapMm2, 2)}${observed.targetMm2 ? ` of ${fmt(observed.targetMm2, 2)}` : ""} mm²`);
            if (location.moves.length) values.push(`Line ${location.moves[0].line}`);
            text.append(el("span", { class: "in-compare", text: values.join(" · ") }));
            return;
        }
        const coverage = isUnsupported(a.analysis.rule);
        if (a.id !== selectedFinding) {
            values.push(coverage ? roleName(observed.role) : `Planned ${fmt(observed.plannedWidthMm, 4)} mm`);
            text.append(el("span", { class: "in-compare", text: values.join(" · ") }));
            return;
        }
        values.push(`${location.heightRangeMm.map((h) => fmt(h, 3)).join("–")} mm`);
        if (coverage) {
            const end = (kind) => kind === "free" ? "free" : `on ${kind === "unclassified" ? "other plastic" : kind}`;
            const near = (name, n) => n && `${name} ${fmt(n.distanceMm, 1)} mm away, ${fmt(n.zGapMm, 2)} mm below`;
            values.push(`${roleName(observed.role)}${findingPath(a) && state.toolpath.view.hidden.includes(observed.role) ? " hidden" : ""}`,
                `Span ${fmt(observed.spanMm, 1)} mm`, `Start ${end(observed.ends[0])}`, `End ${end(observed.ends[1])}`);
            for (const detail of [near("Support", observed.nearest?.support), near("Interface", observed.nearest?.interface)]) if (detail) values.push(detail);
            if (observed.lateral) values.push("Neighbour covered");
            values.push(`${observed.checkedLayers}/${observed.totalLayers} layers checked`);
            text.append(el("span", { class: "in-compare", text: values.join(" · ") }));
            return;
        }
        if (a.analysis.rule === "slice.modifier") {
            values.push(`${observed.checkedLayers}/${observed.totalLayers} layers checked`);
            text.append(el("span", { class: "in-compare", text: values.join(" · ") }));
            return;
        }
        const roles = observed.roles.length ? observed.roles : [observed.expectedRole];
        for (const role of roles) values.push(`${roleName(role)}${findingPath(a) && state.toolpath.view.hidden.includes(role) ? " hidden" : ""}`);
        values.push(`Model ${fmt(observed.modelWidthMm, 4)} mm`, `Planned ${fmt(observed.plannedWidthMm, 4)} mm`);
        if (observed.expectedPerimeters !== undefined) values.push(`${observed.plannedPerimeters}/${observed.expectedPerimeters} perimeters`);
        if (observed.requiredDepthMm !== undefined) values.push(`Depth ${fmt(observed.plannedDepthMm, 3)}/${fmt(observed.requiredDepthMm, 3)} mm`);
        values.push(`${observed.checkedLayers}/${observed.totalLayers} layers checked`);
        text.append(el("span", { class: "in-compare", text: values.join(" · ") }));
        return;
    }
    for (const [key, value] of Object.entries(observed)) {
        if (key === "spanSampleStep" || Array.isArray(value) || (key === "edges" && observed.loop !== undefined)) continue;
        const name = key.replace(/Mm2?$/, "").replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`);
        const unit = key.endsWith("Mm2") ? " mm²" : key.endsWith("Mm") ? " mm" : "";
        const number = typeof value === "number" ? Number(value.toPrecision(4)) : value;
        if (key === "loop") values.push(value ? "Loop" : "Branched border");
        else values.push(`${key === "spanMm" && observed.spanSampleStep > 1 ? "Sampled " : ""}${name} ${number}${unit.replace(" ", "\u00a0")}`);
    }
    const layer = analysisLayer(a);
    if (a.position && layer?.cut && layer.group !== "other" && cutAway(a.position)) values.push("Pin outside section");
    text.append(el("span", { class: "in-compare", text: values.join(" · ") }));
}

let openThread;
let reviewDetail = null;
let browseAll = false;
let listPosition;
const expandedChecks = new Set();
const expandedMethods = new Set();

function rememberList() {
    listPosition = { scroll: $("panel-review").scrollTop, focus: document.activeElement.id };
}

function showDiscussion(a) {
    if (!reviewDetail) rememberList();
    reviewDetail = a.id;
    openThread = a.itemId;
    renderReview();
    $("panel-review").scrollTop = 0;
    $(`reply-${a.itemId}`)?.focus();
}
const replyDrafts = new Map();
const threadReturns = new Map();
const threadKey = ({ itemId, replyId, linkIndex, evidenceId, inspect }) => inspect ? `inspect-${itemId}`
    : evidenceId ? `${itemId}-${evidenceId}` : `${itemId}-${replyId}-${linkIndex}`;
const hasDraft = (draft) => draft?.choice || draft?.text || draft?.links.length || draft?.preparing;

// Keep editing state in this renderer. A reply arriving while away must not
// replace the draft or send its text, selection or focus to other panels.
function rememberThread(thread) {
    const field = $(`reply-${thread.itemId}`);
    if (!field || activeTab !== "review" || openThread !== thread.itemId) return;
    const focus = hasDraft(replyDrafts.get(thread.itemId)) ? field.id : document.activeElement.id;
    threadReturns.set(threadKey(thread), {
        panel: panelPosition(), filters: { ...filters }, filterOpen: $("filter-toggle").getAttribute("aria-expanded") === "true",
        collapsed: [...collapsedFeatures], query: $("review-query").value, checks: [...expandedChecks], listPosition,
        tool, focus, selection: [field.selectionStart, field.selectionEnd, field.selectionDirection], scroll: field.scrollTop,
    });
}
const authorName = (by) => by === "user" ? "You" : by ? titleCase(by) : "Unknown";
const replyCount = (n) => n ? `${n} ${n === 1 ? "reply" : "replies"}` : "Reply";

function deleteLabel(a) {
    if (a.replies?.length || hasDraft(replyDrafts.get(a.itemId))) return "Delete discussion…";
    return a.kind === "finding" ? "Delete finding" : "Delete note";
}

function refreshDelete(a) {
    const button = $(`delete-${a.itemId}`);
    if (!button) return;
    button.title = deleteLabel(a);
    button.setAttribute("aria-label", button.title);
    button.disabled = Boolean(replyDrafts.get(a.itemId)?.pending);
}

function offerDelete(a, button) {
    const { itemId, replies = [] } = a;
    const lastReplyId = replies.at(-1)?.replyId;
    const remove = () => submit({ kind: "annotate", input: { remove: a.id }, lastReplyId }, () => replyDrafts.delete(itemId));
    const draft = hasDraft(replyDrafts.get(itemId));
    if (!replies.length && !draft) return remove();

    const kind = a.kind === "finding" ? "finding" : "note";
    const extras = replies.length && draft ? `, ${replyCount(replies.length)} and your draft`
        : ` and ${draft ? "your draft" : replyCount(replies.length)}`;
    const question = el("p", { id: `question-${itemId}`, text: `Delete this ${kind}${extras}?` });
    const cancel = el("button", { type: "button", text: "Cancel" });
    const confirm = el("button", { type: "button", class: "armed", text: "Delete" });
    const prompt = el("div", { class: "conversation delete-question", id: `delete-question-${itemId}`, role: "group", "aria-labelledby": question.id },
        question, el("div", { class: "composer-row" }, el("span", { class: "spacer" }), cancel, confirm));
    const close = () => {
        prompt.remove();
        button.focus();
    };
    cancel.addEventListener("click", close);
    prompt.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        close();
    });
    confirm.addEventListener("click", () => {
        close();
        if (a.replies?.at(-1)?.replyId !== lastReplyId) return showToast("Replies changed. Review them before deleting.", true);
        remove();
    });
    document.querySelector(".delete-question")?.remove();
    button.closest(".note-line").after(prompt);
    cancel.focus();
}

function appendReplies(list, itemId, replies) {
    for (const reply of replies.slice(list.childElementCount)) {
        const date = new Date(reply.createdAt);
        const row = el("li", {},
            el("strong", { text: authorName(reply.createdBy) }), " ",
            el("time", { class: "muted", datetime: reply.createdAt, title: date.toLocaleString(),
                text: date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) }),
            reply.choice ? el("p", { class: "choice-record" }, el("strong", {
                text: reply.choice.withdraw ? "Choice withdrawn" : `Chose ${reply.choice.option.name}`,
                ...(reply.choice.option && { title: optionSource(reply.choice.option) }),
            })) : "",
            reply.text ? el("p", { text: reply.text }) : "");
        list.append(row);
        if (!reply.links) continue;
        const links = el("div", { class: "reply-links" });
        row.append(links);
        reply.links.forEach(({ label, detail, issue, retryable }, linkIndex) => {
            const target = { itemId, replyId: reply.replyId, linkIndex };
            const link = el("button", { type: "button", class: "review-link", text: label, title: detail,
                id: `link-${threadKey(target)}`, "aria-description": detail });
            const error = el("span", { role: "alert", class: "muted" });
            if (issue) {
                link.disabled = !retryable;
                error.textContent = ` · ${issue}`;
            }
            link.addEventListener("click", async () => {
                if (link.getAttribute("aria-busy") === "true") return;
                link.setAttribute("aria-busy", "true");
                try {
                    await postAction({ kind: "select_review_item", ...target, panel: panelPosition() });
                } catch (failure) {
                    error.textContent = ` · ${failure.message}`;
                } finally {
                    link.removeAttribute("aria-busy");
                }
            });
            links.append(el("span", {}, link, error,
                detail === label ? "" : el("span", { class: "muted link-detail", text: detail })));
        });
    }
}

function updateReplies({ itemId, replies, decision }) {
    const a = state.annotations.find((item) => item.itemId === itemId);
    if (!a) return;
    a.replies = replies;
    if (decision || !reviewDetail || a.analysis) {
        if (decision) a.decision = decision;
        renderReview();
        return;
    }
    refreshDelete(a);
    const list = $(`replies-${itemId}`);
    if (list) {
        const field = $(`reply-${itemId}`);
        const top = field === document.activeElement ? field.getBoundingClientRect().top : null;
        appendReplies(list, itemId, replies);
        if (top !== null) $("panel-review").scrollTop += field.getBoundingClientRect().top - top;
    }
    const count = $(`reply-count-${itemId}`);
    if (count) count.textContent = replyCount(replies.length);
}

function attachmentPicker(itemId, add) {
    const select = el("select", { id: `attach-${itemId}`, "aria-label": "Attach a link" },
        el("option", { value: "", text: "Attach…" }));
    const choices = [];
    const option = (parent, label, target) => {
        choices.push({ label: label.length > 80 ? `${label.slice(0, 79)}…` : label, ...target });
        parent.append(el("option", { value: choices.length, text: label }));
    };
    const group = (name, entries, make) => {
        if (!entries.length) return;
        const parent = el("optgroup", { label: name });
        for (const entry of entries) make(parent, entry);
        select.append(parent);
    };
    option(select, "Current view", { view: {} });
    group("Versions", versionsOf(), (parent, v) => option(parent, versionName(v), { version: v.id }));
    group("Comparisons", state.comparisons, (parent, c) => option(parent, comparisonName(c), { comparisonId: c.id }));
    group("Review", [...state.measurements, ...state.annotations].filter((e) => e.view).sort((a, b) => a.no - b.no),
        (parent, e) => option(parent, `#${e.no} · ${e.text ?? measureText(e)}`, { itemId: e.itemId }));
    select.addEventListener("change", () => {
        const link = choices[Number(select.value) - 1];
        select.value = "";
        if (link) add(link);
    });
    return select;
}

function optionSource(option) {
    const { version, toolpath } = option;
    return version ? `${version.label} · ${version.sha256}` : `${toolpath.key} · ${toolpath.plateHash ?? toolpath.sha256}`;
}

function choiceForm(a, draft, list) {
    const { itemId, no } = a;
    const choice = draft.choice;
    const group = el("div", { class: "choice-options", role: "radiogroup", "aria-label": `Choose for item ${no}` });
    const field = el("textarea", { id: `reply-${itemId}`, rows: 2, maxlength: 2000,
        placeholder: "Condition or note (optional)", "aria-label": `Condition or note for item ${no}` });
    field.value = choice.text;
    field.readOnly = Boolean(draft.pending);
    const stale = choice.revision !== a.decision?.revision || (choice.previous !== a.decision.lastChoiceId
        && choice.attempt?.replyId !== a.decision.lastChoiceId);
    const error = el("p", { role: "alert", text: stale ? "The question or choice changed. Cancel to review it." : choice.error ?? "" });
    const cancel = el("button", { type: "button", id: `cancel-choice-${itemId}`, class: "review-link", text: "Cancel choice" });
    const post = el("button", { type: "button", class: "primary", id: `post-choice-${itemId}` });
    const form = el("form", { class: "conversation", id: `conversation-${itemId}` }, list, group, field, error,
        el("div", { class: "composer-row" }, cancel, el("span", { class: "spacer" }), post));
    const refresh = () => {
        cancel.disabled = Boolean(draft.pending);
        post.disabled = Boolean(draft.pending || stale || !choice.selected);
        post.textContent = draft.pending ? "Posting…" : choice.selected === "withdraw" ? "Withdraw choice" : "Post choice";
    };
    const radio = (value, name, title, role) => {
        const input = el("input", { type: "radio", name: "option", value, id: `option-${itemId}-${value}`, "aria-description": title });
        input.checked = choice.selected === value;
        input.disabled = Boolean(draft.pending || stale);
        input.addEventListener("change", () => {
            choice.selected = value;
            choice.error = error.textContent = "";
            refresh();
        });
        group.append(el("label", { class: "check-line", title }, input,
            role ? el("span", { class: "choice-role", text: role }) : "", el("strong", { text: name })));
    };
    for (const option of choice.options) radio(option.optionId, option.name, optionSource(option), option.role);
    if (choice.canWithdraw) radio("withdraw", "Withdraw my choice", "Keep the choice history");
    field.addEventListener("input", () => { choice.text = field.value; });
    const close = () => {
        delete draft.choice;
        renderReview();
        $(`reply-${itemId}`)?.focus();
    };
    cancel.addEventListener("click", close);
    form.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || draft.pending) return;
        event.stopPropagation();
        close();
    });
    form.addEventListener("submit", (event) => event.preventDefault());
    post.addEventListener("click", async () => {
        if (!choice.selected || draft.pending) return;
        const { revision, previous, selected } = choice;
        const text = choice.text.trim();
        if (choice.attempt?.selected !== selected || choice.attempt.text !== text) {
            choice.attempt = { selected, text, replyId: crypto.randomUUID() };
        }
        const { replyId } = choice.attempt;
        const target = selected === "withdraw" ? { withdraw: true } : { optionId: selected };
        draft.pending = true;
        choice.error = "";
        renderReview();
        try {
            const result = await postAction({ kind: "post_choice", itemId, replyId, text, choice: { revision, previous, ...target } });
            if (result?.replyId !== replyId) throw new Error("Could not confirm the choice. Try again.");
            delete draft.choice;
        } catch (failure) {
            choice.error = failure.message;
        } finally {
            draft.pending = false;
            renderReview();
            if (openThread === itemId && activeTab === "review") $(`reply-${itemId}`)?.focus({ preventScroll: true });
        }
    });
    refresh();
    return form;
}

function conversation(a) {
    const { itemId, no, replies = [] } = a;
    if (openThread !== itemId) {
        const toggle = el("button", { type: "button", id: `thread-${itemId}`, class: "review-link",
            "aria-label": `Reply to item ${no}` }, icon("reply"),
            el("span", { id: `reply-count-${itemId}`, text: replyCount(replies.length) }));
        toggle.addEventListener("click", () => showDiscussion(a));
        return el("div", { class: "conversation" }, toggle);
    }

    const list = el("ul", { id: `replies-${itemId}`, role: "log", "aria-label": `Replies to item ${no}` });
    appendReplies(list, itemId, replies);
    const draft = replyDrafts.get(itemId) ?? { text: "", links: [] };
    if (draft.choice) return choiceForm(a, draft, list);
    const field = el("textarea", { id: `reply-${itemId}`, rows: 2, maxlength: 2000, placeholder: "Write a reply…",
        "aria-label": `Reply to item ${no}`, "aria-keyshortcuts": "Meta+Enter Control+Enter" });
    const send = el("button", { type: "submit", id: `send-${itemId}`, class: "primary" });
    const error = el("p", { role: "alert" });
    const picker = attachmentPicker(itemId, async (link) => {
        if (draft.pending || draft.preparing) return;
        draft.preparing = true;
        draft.error = "";
        replyDrafts.set(itemId, draft);
        $(`delete-question-${itemId}`)?.remove();
        refresh();
        try {
            draft.links.push(await postAction({ kind: "prepare_reply_link", itemId, link }));
        } catch (failure) {
            draft.error = failure.message;
        } finally {
            draft.preparing = false;
            refresh($(`conversation-${itemId}`) ?? form);
        }
    });
    const actions = el("div", { class: "composer-row" }, picker, el("span", { class: "spacer" }), send);
    if (hasAlternatives(a.decision)) {
        const choose = el("button", { type: "button", id: `choose-${itemId}`, class: "review-link", text: a.decision.answer ? "Change choice…" : "Choose…" });
        choose.addEventListener("click", () => {
            if (draft.pending || draft.preparing) return;
            const { options, revision, lastChoiceId, answer } = a.decision;
            draft.choice = { options, revision, previous: lastChoiceId, canWithdraw: Boolean(answer), text: "" };
            replyDrafts.set(itemId, draft);
            $(`delete-question-${itemId}`)?.remove();
            renderReview();
            $(`conversation-${itemId}`).querySelector("input[type=radio]").focus();
        });
        actions.insertBefore(choose, send);
    }
    const form = el("form", { class: "conversation", id: `conversation-${itemId}` }, list, field,
        el("div", { class: "draft-links" }), error, actions);
    function refresh(current = form) {
        const submit = current.querySelector("button[type=submit]");
        const input = current.querySelector("textarea");
        if (input.value !== draft.text) input.value = draft.text;
        current.querySelector(":scope > [role=alert]").textContent = draft.error ?? "";
        submit.textContent = draft.pending ? "Posting…" : "Reply";
        submit.setAttribute("aria-disabled", String(Boolean(draft.pending || draft.preparing) || !draft.text.trim()));
        const select = current.querySelector("select");
        select.disabled = Boolean(draft.pending || draft.preparing);
        const choose = current.querySelector(".composer-row > .review-link");
        if (choose) choose.disabled = select.disabled;
        select.options[0].textContent = draft.preparing ? "Attaching…" : "Attach…";
        current.querySelector(".draft-links").replaceChildren(...draft.links.map(({ label, detail }, i) => {
            const remove = iconButton("close", `Remove ${label}`, () => {
                draft.links.splice(i, 1);
                draft.error = "";
                refresh(current);
                select.focus({ preventScroll: true });
            });
            remove.id = `detach-${itemId}-${i}`;
            remove.disabled = Boolean(draft.pending);
            return el("div", { title: detail }, el("span", { text: label }), remove);
        }));
        refreshDelete(a);
    }
    field.addEventListener("input", () => {
        draft.text = field.value;
        draft.error = "";
        replyDrafts.set(itemId, draft);
        $(`delete-question-${itemId}`)?.remove();
        refresh();
    });
    field.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            form.requestSubmit();
        }
    });
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const text = draft.text.trim();
        if (!text || draft.pending || draft.preparing) return;
        $(`delete-question-${itemId}`)?.remove();
        const links = draft.links.map(({ draft }) => ({ draft }));
        const signatures = links.map(({ draft }) => draft.signature).join(".");
        if (draft.attempt?.text !== text || draft.attempt.signatures !== signatures) {
            draft.attempt = { text, signatures, replyId: crypto.randomUUID() };
        }
        draft.pending = true;
        draft.error = "";
        refresh();
        try {
            const input = { itemId, text, replyId: draft.attempt.replyId, ...(links.length && { links }) };
            const receipt = await postAction({ kind: "annotate", input });
            if (receipt?.replyId !== draft.attempt.replyId) throw new Error("Could not confirm the reply. Try again.");
            if (draft.text.trim() === text) draft.text = "";
            draft.links = [];
            draft.attempt = null;
            showToast(`Reply posted on item ${no}`, false, null, true);
        } catch (error) {
            draft.error = error.message;
        } finally {
            draft.pending = false;
            refresh($(`conversation-${itemId}`) ?? form);
        }
    });
    refresh();
    return form;
}

function noteLine(a, grouped = false) {
    const sev = a.kind === "finding" ? a.severity : "note";
    // Every row's eye sits in the same column (third from the right), so slots without a button are kept.
    const actions = el("span", { class: "row-actions" });
    if (a.position) {
        const shown = a.visible !== false;
        actions.append(iconButton(shown ? "eye" : "eyeOff", shown ? "Hide in the view" : "Show in the view", () =>
            submit({ kind: "annotation", id: a.id, visible: !shown }), { id: `visible-${a.itemId}` }));
    } else actions.append(el("span", { class: "icon-space" }));
    const open = a.status === "open";
    actions.append(iconButton(open ? "check" : "back", open ? "Resolve" : "Reopen", () =>
        submit({ kind: "annotate", input: { id: a.id, status: open ? "resolved" : "open" } }), { id: `resolve-${a.itemId}` }));
    actions.append(iconButton("trash", deleteLabel(a), (event) => offerDelete(a, event.currentTarget),
        { id: `delete-${a.itemId}`, ...(replyDrafts.get(a.itemId)?.pending ? { disabled: "" } : {}) }));
    const no = pinNo(a.id);
    const c = a.comparisonId ? comparisonById(a.comparisonId) : null;
    // Severity is a dot in the pin's colour and a word, not a pill, so nothing reads as a control.
    const text = el("button", { type: "button", class: "note-text", title: a.position ? "Show on the model" : a.text },
        el("span", { class: `sev-line${a.status !== "open" ? " resolved" : ""}` }, el("strong", { text: authorName(a.createdBy) }),
            el("span", { class: `sev-dot ${sev}`, "aria-hidden": "true" }),
            el("span", { text: a.decision && a.status === "open" ? (a.decision.answer ? "Question" : "Needs decision")
                : a.status === "open" && !grouped ? titleCase(sev) : `${titleCase(sev)} · ${statusName(a.status)}` })),
        el("span", { class: "opening", text: a.text }),
        c && !a.decision && !(grouped && a.analysis?.rule === "export.extrusion")
            ? el("span", { class: "in-compare", title: comparisonTitle(c) }, kindIcon(c.kind), el("span", { text: comparisonTitle(c) })) : "");
    const choosing = openThread === a.itemId && replyDrafts.get(a.itemId)?.choice;
    for (const option of choosing ? [] : a.decision?.options ?? []) {
        text.append(el("span", { class: "option", title: optionSource(option) },
            `${option.role}: `, el("strong", { text: option.name })));
    }
    if (a.decision?.answer) text.append(el("strong", { class: "choice-record", title: optionSource(a.decision.answer),
        text: `Your choice: ${a.decision.answer.name}` }));
    text.id = `finding-${a.id}`;
    if (a.analysis) analysisDetails(a, text, grouped);
    text.addEventListener("click", () => selectFinding(a.id));
    const line = el("div", { class: `note-line${a.id === selectedFinding ? " lit" : ""}`, title: `${a.id}, ${a.createdBy}` },
        no ? el("span", { class: "pin-no", text: String(no) }) : "",
        annotationMark(a), text, actions);
    const detail = el("div", { class: a.decision ? "decision" : "annotation" }, line);
    if (openThread === a.itemId && (a.decision || a.measurementId)) detail.append(evidenceLinks(a));
    detail.append(conversation(a));
    return detail;
}

function evidenceLinks(a) {
    const links = el("div", { class: "evidence" });
    const targets = new Set(a.decision?.evidence);
    const measurement = state.measurements.find((m) => m.id === a.measurementId);
    if (measurement) targets.add(measurement.itemId);
    else if (a.measurementId) links.append(el("span", { class: "muted", text: "Measurement unavailable" }));
    for (const id of targets) {
        const entry = [...state.measurements, ...state.annotations].find((item) => item.itemId === id);
        if (!entry) {
            links.append(el("span", { class: "muted", text: "Evidence unavailable" }));
            continue;
        }
        const link = el("button", { type: "button", class: "review-link", id: `evidence-${a.itemId}-${id}`, text: `${entry.no} · ${entry.text ?? measureText(entry)}` });
        link.addEventListener("click", () => postAction({ kind: "select_review_item", itemId: id, questionId: a.itemId,
            panel: panelPosition() }).catch((error) => showToast(error.message, true)));
        links.append(link);
    }
    return links;
}

const filters = {};
$("filter-decisions").addEventListener("change", (event) => {
    if (event.target.checked) filters.needsDecision = true;
    else delete filters.needsDecision;
    renderReview();
});
const collapsedFeatures = new Set();
const featureOf = (a) => a?.analysis?.featureKey && `${a.analysis.inputHash}:${a.analysis.featureKey}`;
const statusName = (value) => value === "wontfix" ? "Won’t fix" : titleCase(value);
const filterFields = [
    ["subject", "Subject"], ["source", "Source"], ["rule", "Rule"], ["kind", "Kind", ["note", "finding", "measurement"]],
    ["status", "Status", STATUSES], ["severity", "Minimum severity", SEVERITIES],
];
// Subject options carry stable references; the select's value is only their key.
const subjectsByKey = new Map();
for (const [key, label] of filterFields) {
    const select = el("select", { id: `filter-${key}` });
    select.addEventListener("change", () => {
        const value = key === "subject" ? subjectsByKey.get(select.value) : select.value;
        if (value) filters[key] = value;
        else delete filters[key];
        renderReview();
    });
    // A long Subject wraps on its own full-width line; the select over it opens the choices.
    $("filter-panel").append(key === "subject"
        ? el("div", { class: "filter-subject" }, el("label", { for: "filter-subject", text: label }),
            el("div", { class: "subject-box" }, el("span", { id: "filter-subject-name" }), icon("down"), select))
        : el("label", {}, label, select));
}

// Subject names: each Toolpath's name from status, Version names and comparison titles. Review rows use
// the same names; an analysis whose Subject is no longer listed keeps the label it was stored with.
const earlierGcode = (bound, current) => bound && current && bound !== current ? `Earlier G-code ${bound.slice(0, 7)}` : null;
const keyRef = (key) => String(key).replace(/^slice:/, "").split("-").pop();
let subjectNaming = new Map();
function nameSubjects(subjects) {
    const toolpath = (key, gcode) => {
        const sl = sliceById(key);
        if (!sl) return { label: `Toolpath unavailable · ${keyRef(key)}`, resolved: false };
        return { label: [sliceNames.get(sl), earlierGcode(gcode, sl.binding?.gcode)].filter(Boolean).join(" · "), resolved: true };
    };
    const version = (sha) => {
        const layer = [...versionsOf(), ...otherModels()].find((l) => l.info.source.sha256 === sha);
        return layer ? { label: versionName(layer), resolved: true } : { label: `Version unavailable · ${String(sha).slice(0, 7)}`, resolved: false };
    };
    const pair = (s) => state.comparisons?.find((c) => c.subject?.type === s.type && c.subject.a === s.a && (c.subject.b ?? null) === (s.b ?? null));
    const info = new Map();
    for (const s of subjects) {
        let n;
        if (s.type === "version") n = { ...version(s.sha256), ref: String(s.sha256).slice(0, 7) };
        else if (s.type === "toolpath") n = { ...toolpath(s.key, s.gcode), ref: keyRef(s.key) };
        else if (s.type === "modelSet") n = { label: state.title || SUBJECT_TYPES.modelSet, resolved: true };
        else {
            const c = pair(s);
            const geometry = s.type === "geometryComparison";
            const ref = [s.a, s.b].filter(Boolean).map((k) => geometry ? String(k).slice(0, 7) : keyRef(k)).join(" → ");
            const changed = c && ["a", "b"].map((k) => earlierGcode(s.gcode?.[k], c.subject.gcode?.[k])).find(Boolean);
            if (c && !changed) n = { label: comparisonName(c), detail: comparisonTitle(c), resolved: true, ref };
            else {
                const [a, b] = [s.a, s.b].map((k) => k && (geometry ? version(k) : toolpath(k, s.gcode?.[k === s.a ? "a" : "b"])));
                n = { label: b ? `${a.label} → ${b.label}` : a.label, resolved: a.resolved && (!b || b.resolved), ref };
            }
        }
        info.set(subjectKey(s), n);
    }
    const labels = subjectLabels(subjects, (s) => info.get(subjectKey(s)));
    subjectNaming = new Map([...info].map(([key, n]) => [key, { label: labels.get(key), resolved: n.resolved }]));
}
const analysisName = (a) => {
    const n = a.subject && subjectNaming.get(subjectKey(a.subject));
    return n?.resolved ? n.label : a.analysis.label;
};

function showSubject(select, groups) {
    const names = new Map(groups.flatMap(([, list]) => list).map((s) => [subjectKey(s), subjectNaming.get(subjectKey(s))?.label]));
    subjectsByKey.clear();
    const signature = JSON.stringify(groups.map(([type, list]) => [type, list.map((s) => [subjectKey(s), names.get(subjectKey(s))])]));
    if (signature !== select.dataset.choices) {
        select.replaceChildren(el("option", { value: "", text: "Any" }), ...groups.map(([type, list]) => {
            const group = el("optgroup", { label: SUBJECT_TYPES[type] });
            group.append(...list.map((s) => el("option", { value: subjectKey(s), text: names.get(subjectKey(s)) })));
            return group;
        }));
        select.dataset.choices = signature;
    }
    for (const [, list] of groups) for (const s of list) subjectsByKey.set(subjectKey(s), s);
    const chosen = filters.subject ? subjectKey(filters.subject) : "";
    select.value = chosen;
    const label = names.get(chosen);
    $("filter-subject-name").replaceChildren(...(label
        ? [el("span", { class: "muted", text: SUBJECT_TYPES[filters.subject.type] }), ...label.split(" → ").map((part, i) => el("span", { text: i ? `→ ${part}` : part }))]
        : [el("span", { text: "Any" })]));
    select.title = label ? `${SUBJECT_TYPES[filters.subject.type]} · ${label}` : "Any";
}

function showFilters(show) {
    $("filter-toggle").setAttribute("aria-expanded", String(show));
    $("filter-panel").hidden = !show;
}
$("review-home").addEventListener("click", () => {
    const back = reviewDetail && listPosition;
    if (!reviewDetail) browseAll = false;
    reviewDetail = openThread = null;
    renderReview();
    $("panel-review").scrollTop = back?.scroll ?? 0;
    ($(back?.focus) ?? (browseAll ? $("review-query") : $("review-all"))).focus({ preventScroll: true });
});
$("review-all").addEventListener("click", () => {
    reviewDetail = openThread = null;
    browseAll = true;
    renderReview();
    $("panel-review").scrollTop = 0;
    $("review-query").focus();
});
$("review-query").addEventListener("input", renderReview);
$("review-query").addEventListener("keydown", (event) => {
    if (event.key === "Escape") event.stopPropagation();
    if (event.key !== "Enter") return;
    const results = $("review-list").querySelectorAll('[id^="finding-"]');
    if (results.length === 1) results[0].click();
    else results[0]?.focus();
});
$("filter-toggle").addEventListener("click", () => showFilters($("filter-panel").hidden));
$("filter-clear").addEventListener("click", () => {
    for (const key of Object.keys(filters)) delete filters[key];
    showFilters(false);
    renderReview();
    $("filter-toggle").focus();
});

// Notes and findings that match, plus the measurements that match directly. A measurement has no status,
// severity, rule or decision, so only Subject, Source and Kind can match it.
function applyFilters(annotations, measurements) {
    const active = Object.keys(filters).length;
    $("filter-toggle").hidden = !annotations.length && !measurements.length && !active;
    if ($("filter-toggle").hidden) showFilters(false);
    $("filter-toggle").textContent = active ? `Filter ${active}` : "Filter";
    $("filter-decisions").checked = Boolean(filters.needsDecision);
    for (const [key, , options] of filterFields) {
        const select = $(`filter-${key}`);
        if (key === "subject") {
            showSubject(select, subjectChoices([...annotations, ...measurements], filters.subject));
            continue;
        }
        const choices = new Map([["", "Any"]]);
        if (key === "source") for (const [value, text] of sourceChoices(annotations, filters.source)) choices.set(value, text);
        else if (options) for (const value of options) choices.set(value, statusName(value));
        else {
            for (const { analysis } of annotations) {
                const value = analysis?.[key];
                if (value) choices.set(value, value);
            }
            if (filters[key] && !choices.has(filters[key])) choices.set(filters[key], filters[key]);
        }
        const signature = JSON.stringify([...choices]);
        if (signature !== select.dataset.choices) {
            select.replaceChildren(...[...choices].map(([value, text]) => el("option", { value, text, title: key === "source" ? text : value })));
            select.dataset.choices = signature;
        }
        select.value = filters[key] ?? "";
        select.title = key === "source" ? choices.get(select.value) : select.value;
    }
    const query = $("review-query").value;
    const matched = annotations.filter((a) => matchesFinding(a, filters) && matchesLookup(a, query));
    const direct = new Set(measurements.filter((m) => matchesFinding(m, filters, true) && matchesLookup(m, query)).map((m) => m.id));
    const count = matched.length + direct.size;
    $("filter-count").hidden = !active;
    $("filter-count").firstElementChild.textContent = `${filters.needsDecision ? "Needs decision · " : ""}${count} ${count === 1 ? "match" : "matches"}`;
    return { annotations: matched, direct };
}

function featureGroup(key, members) {
    const open = !collapsedFeatures.has(key);
    const { inputHash, location } = members[0].analysis;
    const label = analysisName(members[0]);
    const [x, y] = location.at;
    const head = el("button", { type: "button", id: `feature-${key}`, class: "feature-head", "aria-expanded": String(open) },
        icon(open ? "down" : "right"), el("strong", { text: members[0].analysis.rule === "export.extrusion" ? "Re-slice" : `X ${fmt(x, 2)} · Y ${fmt(y, 2)}` }),
        el("span", { class: "muted source", text: label, title: `${label} · ${inputHash}` }),
        el("span", { class: "muted", text: String(members.length) }));
    const children = el("ul", {}, ...members.map((a) => el("li", { class: "review-row" }, noteLine(a, true))));
    children.hidden = !open;
    head.addEventListener("click", () => {
        if (children.hidden) collapsedFeatures.delete(key);
        else collapsedFeatures.add(key);
        children.hidden = !children.hidden;
        head.setAttribute("aria-expanded", String(!children.hidden));
        head.firstChild.replaceWith(icon(children.hidden ? "right" : "down"));
    });
    return el("li", { class: "feature-group" }, head, children);
}

function measurementRow(m, notes = []) {
    const no = pinNo(m.id);
    const kind = el("span", { class: "kind" });
    const what = el("button", { type: "button", class: "what", title: "Show on the model", id: `finding-${m.id}` },
        el("span", { class: "value", text: degrees(m.headline ?? m.summary) }), kind);
    what.addEventListener("click", () => selectFinding(m.id));
    const details = el("div", { id: `details-${m.id}` },
        notes.length ? el("div", { class: "linked" }, ...notes.map((a) => noteLine(a))) : "",
        el("p", { class: "details", text: `${m.summary} (${m.id}, ${m.createdBy})` }));
    const toggle = iconButton("down", "Show details", () => {
        if (expanded.has(m.id)) expanded.delete(m.id);
        else expanded.add(m.id);
        reflectDetails();
    }, { id: `toggle-${m.id}`, "aria-controls": details.id });
    function reflectDetails() {
        const open = expanded.has(m.id);
        details.hidden = !open;
        toggle.title = open ? "Hide details" : "Show details";
        toggle.setAttribute("aria-label", toggle.title);
        toggle.setAttribute("aria-expanded", String(open));
        toggle.replaceChildren(icon(open ? "up" : "down"));
        kind.textContent = [!open && notes.length && `${notes.length} linked`, m.label, MEASURE_NAMES[m.kind] ?? m.kind].filter(Boolean).join(" · ");
    }
    reflectDetails();
    const actions = el("span", { class: "row-actions" },
        iconButton(m.visible ? "eye" : "eyeOff", m.visible ? "Hide in the view" : "Show in the view", () => submit({ kind: "measurement", id: m.id, visible: !m.visible })),
        toggle,
        iconButton("trash", "Delete measurement", () => submit({ kind: "annotate", input: { remove: m.id } })));
    return el("li", { class: `review-row${m.visible ? "" : " dim"}${m.id === selectedFinding ? " lit" : ""}` },
        el("div", { class: "review-main" }, no ? el("span", { class: "pin-no", text: String(no) }) : "", measurementMark(m), what, actions),
        details);
}

function allItems(annotations, measurements) {
    const shown = applyFilters(annotations, measurements);
    const rows = [];
    const features = new Map();
    for (const a of shown.annotations) {
        const key = featureOf(a);
        if (!key) continue;
        if (!features.has(key)) features.set(key, []);
        features.get(key).push(a);
    }
    const items = [...shown.annotations, ...measurements.filter((m) => shown.direct.has(m.id))].sort((a, b) => a.no - b.no);
    for (const a of items) {
        const key = featureOf(a);
        const members = features.get(key);
        if (members?.length > 1) {
            if (a === members[0]) rows.push(featureGroup(key, members));
        } else if (shown.direct.has(a.id)) rows.push(measurementRow(a));
        else rows.push(el("li", { class: "review-row" }, noteLine(a)));
    }
    if (!rows.length) rows.push(el("li", { class: "empty muted", text: "No matching items" }));
    return rows;
}

const checkPurpose = {
    mesh_integrity: "Open edges, reversed faces and intersecting shells can change the solid the slicer sees.",
    feature_survival: "Compares model sections with planned lines. Missing or widened material can change the fit.",
    unsupported_extrusion: "Checks for plastic beneath each line. A free end can start over open space.",
    support_interface: "Checks contact, layer count and filament against the requested support interface.",
    modifiers: "Checks whether the requested change reached the target region.",
    reslice: "Checks whether the editable project reproduces the reviewed extrusion paths.",
};

function coverageText({ family, rules, incomplete }) {
    const c = (incomplete ?? rules[0]).coverage;
    if (c?.triangles !== undefined) return `${c.triangles.toLocaleString()} triangles in scope`;
    if (!Number.isInteger(c?.checked) || !Number.isInteger(c.total)) return "Coverage not recorded";
    const excluded = family === "support_interface" ? "without interface paths" : "excluded";
    return `${c.checked} of ${c.total} layers checked${c.excluded ? ` · ${c.excluded} ${excluded}` : ""}`;
}

function witness(a, repeated = false) {
    const range = a.analysis.location?.layerRange;
    const layer = range && (range[0] === range[1] ? `Layer ${range[0] + 1}` : `Layers ${range[0] + 1}–${range[1] + 1}`);
    const button = el("button", { type: "button", class: "witness", id: `witness-${a.itemId}` },
        el("span", { class: "pin-no", text: a.no }),
        el("span", { text: [!repeated && a.text, layer, a.status !== "open" && statusName(a.status), a.replies?.length && replyCount(a.replies.length)].filter(Boolean).join(" · ") }));
    button.addEventListener("click", () => selectFinding(a.id));
    return button;
}

function checkMethod(check) {
    const methods = el("details", {}, el("summary", { id: `method-${encodeURIComponent(check.key)}`, text: "Method and scope" }));
    if (check.inputHash) methods.append(el("p", { text: `Input ${check.inputHash.slice(0, 12)}`, title: check.inputHash }));
    methods.open = expandedMethods.has(check.key);
    methods.addEventListener("toggle", () => {
        if (methods.open) expandedMethods.add(check.key);
        else expandedMethods.delete(check.key);
    });
    const region = check.region;
    if (region?.centerMm) methods.append(el("p", { text: `Centre ${region.centerMm.join(", ")} mm` }));
    if (region?.sha256) methods.append(el("p", { text: `Mask ${region.sha256.slice(0, 12)}`, title: region.sha256 }));
    for (const method of new Set(check.rules.map((r) => r.method).filter(Boolean))) methods.append(el("p", { text: method }));
    const excluded = new Set();
    for (const rule of check.rules) {
        if (rule.status !== "completed") methods.append(el("p", { text: `${rule.rule}: ${rule.reason ?? rule.status}` }));
        for (const [name, value] of Object.entries(rule.coverage?.excludedRegions ?? {})) {
            const count = value?.count ?? value;
            if (count > 0) excluded.add(`${name.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`)}: ${count}`);
        }
    }
    if (excluded.size) methods.append(el("p", { text: `Excluded · ${[...excluded].join(" · ")}` }));
    return methods;
}

function checkRow(check) {
    const { key, family, rules, subject, incomplete, items, live } = check;
    const shown = expandedChecks.has(key);
    const label = subjectNaming.get(subjectKey(subject))?.label ?? items[0]?.analysis.label;
    const region = check.region?.shape === "height" ? `Print Z ${check.region.fromMm}–${check.region.toMm} mm`
        : check.region?.shape ? `${titleCase(check.region.shape)} region` : check.region && "Region";
    const copy = el("span", { class: "check-copy" }, el("strong", { text: CHECK_FAMILIES[family] ?? rules[0].rule }),
        el("span", { class: "muted", text: [label, region, !live && "Saved"].filter(Boolean).join(" · ") }));
    const toggle = el("button", { type: "button", class: "check-toggle", id: `check-${encodeURIComponent(key)}`, "aria-expanded": String(shown) },
        icon(shown ? "down" : "right"), copy);
    const row = el("li", { class: "check-summary" }, toggle);
    const body = shown && el("div", { class: "check-body" }, el("p", { text: checkPurpose[family] }));
    if (incomplete) {
        const status = incomplete.status === "pending" ? "Checking…" : titleCase(incomplete.status);
        copy.append(el("strong", { class: incomplete.status === "interrupted" ? "problem" : "",
            text: [status, incomplete.status !== "pending" && incomplete.reason].filter(Boolean).join(" · ") }));
        if (incomplete.status === "interrupted" && check.retry && !rules.some((r) => r.status === "pending")) {
            row.append(retryCheck(check.retry));
        }
    }
    const series = incomplete ? [] : wallSeries(items);
    const repeated = new Set(series.flatMap((s) => s.items));
    for (const run of series) {
        const { modelWidthMm, plannedWidthMm } = run.items[0].analysis.observed;
        const summary = `Wall · ${modelWidthMm} mm planned at ${plannedWidthMm} mm`;
        const extent = `${run.layers} model layers · Print Z ${run.start}–${run.end} mm`;
        const parent = run.items.some((a) => check.open.includes(a)) ? copy : body;
        if (!parent) continue;
        parent.append(el("strong", { text: summary }), el("span", { text: extent }));
        if (shown) body.append(el("p", { text: `${run.support} support-only ${run.support === 1 ? "layer separates" : "layers separate"} readings at the same cross-section.` }),
            ...run.items.map((a) => witness(a, true)));
    }
    const issues = new Map();
    for (const a of check.open) {
        if (repeated.has(a)) continue;
        const title = a.text.split(" · ")[0];
        const group = issues.get(title) ?? [];
        group.push(a);
        issues.set(title, group);
    }
    for (const [title, group] of issues) {
        const text = group.length === 1 ? group[0].text : `${title} · ${group.length} observations`;
        const high = group.some((a) => a.severity === "high");
        copy.append(el("span", { class: high ? "problem" : "", text: high ? `High · ${text}` : text }));
    }
    if (!check.open.length && !incomplete) {
        const count = rules.reduce((sum, r) => sum + (r.count ?? 0), 0);
        copy.append(el("span", { text: items.length ? "See discussion or history" : count ? "Findings not listed" : "No findings" }));
    }
    copy.append(el("span", { class: "muted", text: coverageText(check) }));
    if (shown) {
        for (const a of items) if (!repeated.has(a)) body.append(witness(a));
        body.append(checkMethod(check));
        row.append(body);
    }
    toggle.addEventListener("click", () => {
        if (shown) expandedChecks.delete(key);
        else expandedChecks.add(key);
        row.replaceWith(checkRow(check));
        $(toggle.id).focus({ preventScroll: true });
    });
    return row;
}

function reviewOverview(threads, checks) {
    const rows = [];
    const heading = el("li", { class: "review-heading" }, el("h3", { text: "Conversations" }));
    if (threads.length) rows.push(heading);
    if (threads.length && checks[0]?.priority === 0) {
        const high = checks.some((c) => c.open.some((a) => a.severity === "high"));
        const stopped = checks.some((c) => c.incomplete?.status === "interrupted");
        const jump = el("button", { type: "button", class: "review-link", id: "review-priority",
            text: `Checks: ${[high && "high severity", stopped && "interrupted"].filter(Boolean).join(" · ")}` });
        jump.addEventListener("click", () => $("review-list").querySelector(".check-toggle").focus());
        rows.unshift(el("li", { class: "check-alert" }, jump));
    }
    for (const a of threads) rows.push(el("li", { class: "review-row" }, noteLine(a)));
    if (checks.length) rows.push(el("li", {}, el("h3", { text: "Checks" })));
    for (const check of checks) rows.push(checkRow(check));
    return rows;
}

function renderReview() {
    renderSheet();
    const { annotations = [], measurements = [], reviewRuns = [] } = state ?? {};
    const items = [...annotations, ...measurements];
    const subjects = new Map([...items, ...reviewRuns, { subject: filters.subject }].filter((x) => x.subject).map((x) => [subjectKey(x.subject), x.subject]));
    nameSubjects([...subjects.values()]);
    const threads = discussions(annotations);
    $("review-count").textContent = threads.length || "";
    $("tab-review").title = `${threads.length} open ${threads.length === 1 ? "conversation" : "conversations"}`;
    const current = items.find((a) => a.id === reviewDetail);
    if (!current) reviewDetail = openThread = null;
    const searching = browseAll && !current;
    $("review-search").hidden = !searching;
    $("review-home").hidden = !current && !browseAll;
    $("review-home").textContent = current && browseAll ? "← All items" : "← Review";
    $("review-all").hidden = browseAll;
    $("filter-panel").hidden = !searching || $("filter-toggle").getAttribute("aria-expanded") !== "true";
    $("filter-count").hidden = true;
    let rows;
    if (current) {
        if (current.text !== undefined) rows = [el("li", { class: "review-row current-item" }, noteLine(current))];
        else rows = [measurementRow(current, annotations.filter((a) => a.measurementId === current.id))];
    } else if (searching) rows = allItems(annotations, measurements);
    else rows = reviewOverview(threads, reviewChecks(reviewRuns, annotations));
    const hasMesh = Boolean(state?.layers.length);
    $("review-empty").hidden = rows.length > 0;
    if (!rows.length) $("review-empty").replaceChildren(
        el("h2", { text: hasMesh ? "No open discussions" : "Nothing to review yet" }),
        hasMesh ? el("p", { text: items.length ? "Find measurements and history in All items." : "Measure or pin a note from the toolbar." }) : "");
    const list = $("review-list");
    const active = document.activeElement;
    const focus = list.contains(active) && active.id;
    const panel = $("panel-review");
    const scroll = panel.scrollTop;
    const top = focus && active.getBoundingClientRect().top;
    const field = list.querySelector("form.conversation textarea");
    const fieldScroll = field?.scrollTop;
    list.replaceChildren(...rows);
    panel.scrollTop = scroll;
    if (focus) {
        const next = $(focus);
        next?.focus({ preventScroll: true });
        if (next) panel.scrollTop += next.getBoundingClientRect().top - top;
    }
    if (field) {
        const next = $(field.id);
        if (next && next.value === field.value) {
            next.setSelectionRange(field.selectionStart, field.selectionEnd, field.selectionDirection);
            next.scrollTop = fieldScroll;
        }
    }
    // Hide all / Show all covers every measurement and pinned note.
    const hideable = [...measurements, ...annotations.filter((a) => a.position)];
    const anyShown = hideable.some((x) => x.visible !== false);
    const all = $("findings-visible");
    all.hidden = !hideable.length;
    all.replaceChildren(icon(anyShown ? "eyeOff" : "eye"), el("span", { text: anyShown ? "Hide all" : "Show all" }));
    all.dataset.visible = String(!anyShown);
    $("save-review").disabled = !hasMesh;
    $("measure-clear").hidden = !measurements.length;
    if (clearCount !== measurements.length) disarmClear();
}

$("findings-visible").addEventListener("click", () => submit({ kind: "show_findings", visible: $("findings-visible").dataset.visible === "true" }));

// Clearing removes every measurement, so the first click asks and a second click within a few seconds clears.
let clearTimer, clearCount;
$("review-actions").addEventListener("beforetoggle", (event) => {
    if (event.newState === "closed") return disarmClear();
    const anchor = $("review-menu").getBoundingClientRect();
    const menu = $("review-actions");
    menu.style.top = `${anchor.bottom + 4}px`;
    menu.style.left = "auto";
    menu.style.right = `${innerWidth - anchor.right}px`;
});
function disarmClear() {
    clearTimeout(clearTimer);
    clearCount = null;
    const button = $("measure-clear");
    button.classList.remove("armed");
    button.textContent = "Clear measurements…";
}
$("measure-clear").addEventListener("click", () => {
    const button = $("measure-clear");
    if (!button.classList.contains("armed")) {
        const n = state?.measurements?.length ?? 0;
        button.classList.add("armed");
        clearCount = n;
        button.textContent = `Clear all ${n} measurement${n === 1 ? "" : "s"}?`;
        clearTimer = setTimeout(disarmClear, 4000);
        return;
    }
    const count = clearCount;
    disarmClear();
    $("review-actions").hidePopover();
    submit({ kind: "clear_measurements", count });
});
$("measure-clear").addEventListener("blur", disarmClear);
$("save-review").addEventListener("click", async () => {
    $("review-actions").hidePopover();
    const out = $("save-result");
    out.classList.remove("error");
    out.textContent = "Saving…";
    try {
        const result = await postAction({ kind: "save_review" });
        out.textContent = `Saved to ${result.path} in the working tree. Nothing was committed.`;
    } catch (error) {
        out.textContent = String(error.message ?? error);
        out.classList.add("error");
    }
});

// ---------- Screenshots ----------

function drawLabels(ctx, cam, width, height) {
    const fontSize = Math.max(11, Math.round(width / 100));
    ctx.font = `${fontSize}px ${cssVar("--font-sans", "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif")}`;
    ctx.textBaseline = "middle";
    const placed = [];
    reserveRim(placed, cam, width, height);
    for (const item of labelItems) {
        const xy = labelPoint(item, cam, width, height);
        if (!xy) continue;
        const text = item.text.length > 60 ? `${item.text.slice(0, 57)}...` : item.text;
        const w = ctx.measureText(text).width + 10;
        const h = fontSize + 6;
        const x = (item.half === 1 ? width : 0) + Math.min(width - w - 2, Math.max(2, xy[0] - w / 2));
        // Pins label below their point, measurements above, so a finding on a measurement doesn't hide it.
        const pin = item.cls.includes("pin");
        const y0 = pin ? Math.min(height - h - 2, xy[1] + 8) : Math.max(2, xy[1] - h - 6);
        const y = y0 + unstack({ x, y: y0, w, h }, placed, pin);
        ctx.fillStyle = themeColor("--bg", "#ffffff");
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = item.cls.includes("pin") ? "#0969da" : "#d4580a";
        ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
        ctx.fillStyle = themeColor("--fg", "#1f2328");
        ctx.fillText(text, x + 5, y + h / 2);
    }
}

function wrap(ctx, text, width) {
    const lines = [];
    let line = "";
    for (const word of text.split(" ")) {
        const next = line ? `${line} ${word}` : word;
        if (line && ctx.measureText(next).width > width) {
            lines.push(line);
            line = word;
        } else {
            line = next;
        }
    }
    if (line) lines.push(line);
    return lines;
}

async function screenshot(request) {
    if (appliedVersion < request.version) throw new Error("The view has not finished loading the requested scene");
    const { width, height } = request;
    const shotCamera = camera.clone(false);
    shotCamera.clearViewOffset();
    const viewAspect = camera.aspect || 1;
    const aspect = width / height;
    shotCamera.aspect = aspect;
    if (request.preset && Object.hasOwn(PRESETS, request.preset)) {
        // A preset capture uses its own camera, framed for the screenshot's aspect ratio; the view the
        // user sees is not moved.
        frame(shotCamera, new THREE.Vector3(...PRESETS[request.preset]), visibleBounds(), splitView() ? aspect / 2 : aspect);
    } else if (aspect < viewAspect) {
        // Keep the horizontal extent the user sees by backing away from the target.
        const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
        const factor = (tanV * viewAspect) / (tanV * aspect);
        const offset = shotCamera.position.clone().sub(controls.target).multiplyScalar(factor);
        shotCamera.position.copy(controls.target).add(offset);
    }
    shotCamera.updateProjectionMatrix();

    const savedRatio = renderer.getPixelRatio();
    const savedSize = renderer.getSize(new THREE.Vector2());
    const output = document.createElement("canvas");
    output.width = width;
    output.height = height;
    const ctx = output.getContext("2d");
    if (!ctx) throw new Error(`This view could not create a 2D canvas (${width}x${height}) to compose the capture`);
    ctx.fillStyle = themeColor("--bg", "#ffffff");
    ctx.fillRect(0, 0, width, height);
    const overlays = request.overlays !== false;
    try {
        overlayGroup.visible = overlays;
        pendingGroup.visible = false;
        hoverGroup.visible = false;
        renderer.setPixelRatio(1);
        renderer.setSize(width, height, false);
        drawScene(shotCamera, width, height, 0);
        ctx.drawImage(glCanvas, 0, 0, width, height);
    } finally {
        overlayGroup.visible = true;
        pendingGroup.visible = true;
        hoverGroup.visible = true;
        renderer.setPixelRatio(savedRatio);
        renderer.setSize(savedSize.x, savedSize.y, false);
        render();
    }
    if (overlays) drawLabels(ctx, viewCamera(shotCamera, width, height, 0), halfWidth(width, 0), height);
    const plan = comparePlan();
    if (plan?.mode === "side") {
        // Two views in one image: a divider and which side is which.
        const fontSize = Math.max(12, Math.round(width / 80));
        ctx.font = `600 ${fontSize}px ${cssVar("--font-sans", "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif")}`;
        ctx.fillStyle = themeColor("--line", "#d1d9e0");
        ctx.fillRect(Math.round(width / 2), 0, 1, height);
        ctx.fillStyle = themeColor("--fg", "#1f2328");
        ctx.textBaseline = "top";
        for (const [i, side] of ["a", "b"].entries()) {
            const x = i * width / 2 + 12, letter = side.toUpperCase();
            const name = plan.kind === "geometry" ? geometryName(plan.c, side) : sideName(plan.c, side);
            ctx.fillText(`${letter} - ${name}`, x, 10, width / 2 - 24);
        }
    }

    if (request.caption?.length) {
        const fontSize = Math.max(12, Math.round(width / 85));
        const lineHeight = Math.round(fontSize * 1.35);
        ctx.font = `${fontSize}px ${cssVar("--font-sans", "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif")}`;
        const lines = request.caption.flatMap((text) => wrap(ctx, text, width - 24));
        const band = lines.length * lineHeight + 14;
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = themeColor("--bg", "#ffffff");
        ctx.fillRect(0, height - band, width, band);
        ctx.globalAlpha = 1;
        ctx.fillStyle = themeColor("--fg", "#1f2328");
        ctx.textBaseline = "top";
        lines.forEach((text, i) => ctx.fillText(text, 12, height - band + 7 + i * lineHeight));
    }
    return new Promise((resolve, reject) => output.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("PNG encoding failed"))), "image/png"));
}

async function answerScreenshot(request) {
    try {
        const blob = await screenshot(request);
        await fetch(`shot/${request.id}`, { method: "POST", headers: { "Content-Type": "image/png" }, body: blob });
    } catch (error) {
        await postJson(`shot/${request.id}`, { error: String(error?.message ?? error) }).catch(() => undefined);
    }
}

// ---------- Wiring ----------

function enqueue(task) {
    chain = chain.then(task).catch((error) => showMessage(String(error?.message ?? error), true));
}

let latestState = null;

function connect() {
    const events = new EventSource(`events?view=${viewId}`);
    events.onopen = () => {
        window.printReviewReady = true;
        window.printReviewReport?.({ kind: "ready" });
    };
    events.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.type === "state") {
            // Skip states superseded while a large mesh was still loading.
            latestState = message.state;
            enqueue(() => (latestState === message.state ? applyState(message.state, message.origin === viewId) : undefined));
        }
        else if (message.type === "replies") enqueue(() => updateReplies(message));
        else if (message.type === "question") enqueue(() => {
            const item = state.annotations.find((a) => a.itemId === message.itemId);
            if (!item) return;
            item.text = message.text;
            item.decision = message.decision;
            renderReview();
        });
        else if (message.type === "screenshot") enqueue(() => answerScreenshot(message));
    };
    events.onerror = () => {
        if (events.readyState === EventSource.CLOSED) {
            showMessage("Disconnected from the extension. Reopen the canvas to reconnect.", true);
        }
    };
}

function reportClient() {
    const gl = renderer.getContext();
    const root = document.documentElement;
    postJson("client", {
        webgl2: renderer.capabilities.isWebGL2 !== false,
        maxTextureSize: renderer.capabilities.maxTextureSize,
        stencilBits: gl.getParameter(gl.STENCIL_BITS),
        viewport: { width: glCanvas.clientWidth, height: glCanvas.clientHeight, devicePixelRatio: window.devicePixelRatio },
        visibility: document.visibilityState,
        theme: {
            colorMode: root.dataset.colorMode ?? document.body.dataset.colorMode ?? null,
            themeSource: root.dataset.themeSource ?? null,
            backgroundColorDefault: cssVar("--background-color-default", "") || null,
            fontSans: cssVar("--font-sans", "") ? "set" : null,
        },
    }).catch(() => undefined);
}

let themeTimer;
function themeChanged() {
    clearTimeout(themeTimer);
    themeTimer = setTimeout(() => {
        applyTheme();
        reportClient();
    }, 100);
}
const themeObserver = new MutationObserver(themeChanged);
themeObserver.observe(document.documentElement, { attributes: true });
themeObserver.observe(document.body, { attributes: true });
themeObserver.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true });
colorScheme.addEventListener("change", themeChanged);
document.addEventListener("visibilitychange", reportClient);

applyTheme();
connect();
reportClient();
setTimeout(reportClient, 1500);
requestRender();
