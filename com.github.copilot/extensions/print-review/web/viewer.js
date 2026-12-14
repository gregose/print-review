// SPDX-License-Identifier: AGPL-3.0-or-later
// Print review canvas viewer. Renders the scene described by the extension's state
// stream, mirrors panel controls back to the extension, and answers screenshot requests.

import * as THREE from "three";
import { OrbitControls } from "./vendor/three/OrbitControls.js";
import { buildBeads, SEGMENT_FLOATS } from "./beads.js";

const AXIS_INDEX = { x: 0, y: 1, z: 2 };
const AXIS_VECTORS = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)];
// Direction from the target toward the camera. Z is up, as in a slicer.
const PRESETS = {
    iso: [1, -1, 0.85],
    top: [0, -1e-4, 1],
    bottom: [0, -1e-4, -1],
    front: [0, -1, 0],
    back: [0, 1, 0],
    left: [-1, 0, 0],
    right: [1, 0, 0],
};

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
const renderer = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: true, alpha: true, stencil: true });
renderer.setPixelRatio(window.devicePixelRatio || 1);
renderer.localClippingEnabled = true;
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
controls.addEventListener("change", () => requestRender());
let lastUsedReport = 0;
controls.addEventListener("end", () => {
    const now = Date.now();
    if (now - lastUsedReport < 300) return;
    lastUsedReport = now;
    postJson("client", { kind: "used", view: viewId }).catch(() => undefined);
});

const content = new THREE.Group();
scene.add(content);
// Measurement overlays draw on top of the model so they stay readable through walls.
const overlayGroup = new THREE.Group();
const pendingGroup = new THREE.Group();
scene.add(overlayGroup, pendingGroup);
let labelItems = []; // { position: Vector3, text, cls, node }
let grid = null;

const clipPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0);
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
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
}

function themeColor(name, fallback) {
    const probe = $("probe");
    probe.style.color = cssVar(name, fallback);
    return getComputedStyle(probe).color;
}

function applyTheme() {
    if (grid) {
        grid.material.color.setStyle(themeColor("--text-color-muted", "#59636e"));
        requestRender();
    }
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
    renderer.render(scene, camera);
    drawTriad();
    placeLabels();
}

function resize() {
    const { clientWidth: w, clientHeight: h } = glCanvas;
    if (!w || !h) return;
    const size = renderer.getSize(new THREE.Vector2());
    if (size.x !== w || size.y !== h) {
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
    }
}

new ResizeObserver(() => requestRender()).observe($("viewport"));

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

function visibleBounds() {
    const box = new THREE.Box3();
    for (const layer of state?.layers ?? []) {
        if (!layer.visible) continue;
        const { min, max } = layer.info.boundsMm;
        box.expandByPoint(new THREE.Vector3(...min));
        box.expandByPoint(new THREE.Vector3(...max));
    }
    if (state?.toolpath?.view.visible) {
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
    const radius = box.getSize(new THREE.Vector3()).length() / 2;
    cam.position.copy(center).addScaledVector(d, distance);
    cam.near = Math.max(distance - radius * 2, radius / 500, 0.01);
    cam.far = distance + radius * 4;
    cam.aspect = aspect;
    cam.lookAt(center);
    cam.updateProjectionMatrix();
    return center;
}

function setView(preset, { refitOnly = false } = {}) {
    const direction = refitOnly
        ? camera.position.clone().sub(controls.target)
        : new THREE.Vector3(...PRESETS[preset]);
    if (!refitOnly) currentPreset = preset;
    resize();
    const center = frame(camera, direction, visibleBounds(), camera.aspect || 1);
    if (center) controls.target.copy(center);
    controls.update();
    requestRender();
}

controls.addEventListener("change", () => {
    const radius = visibleBounds().getSize(new THREE.Vector3()).length() / 2 || 100;
    const distance = camera.position.distanceTo(controls.target);
    camera.near = Math.max(distance - radius * 2, radius / 500, 0.01);
    camera.far = distance + radius * 4;
    camera.updateProjectionMatrix();
});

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
        clippingPlanes: [clipPlane],
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.renderOrder = order;
    return mesh;
}

async function buildLayer(layer, order) {
    const response = await fetch(layer.meshUrl);
    if (!response.ok) throw new Error(`Could not fetch ${layer.label} (${response.status})`);
    const positions = new Float32Array(await response.arrayBuffer());
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    const material = makeMaterial(layer);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.renderOrder = 10;
    const group = new THREE.Group();
    group.add(mesh);

    // Stencil cap fills the cut face of opaque, closed meshes (three.js clipping-stencil technique).
    const stencil = new THREE.Group();
    stencil.add(stencilPass(geometry, THREE.BackSide, THREE.IncrementWrapStencilOp, order));
    stencil.add(stencilPass(geometry, THREE.FrontSide, THREE.DecrementWrapStencilOp, order));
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
    content.remove(entry.group);
    entry.mesh.geometry.dispose();
    entry.material.dispose();
    for (const child of entry.stencil.children) child.material.dispose();
    entry.cap.geometry.dispose();
    entry.cap.material.dispose();
    entry.outline.geometry.dispose();
    entry.outline.material.dispose();
}

// Segments where triangles cross the plane coordinate[k] = c (vertices on the plane count as above).
function cutSegments(positions, k, c) {
    const out = [];
    const p = [0, 0, 0];
    for (let t = 0; t < positions.length; t += 9) {
        const a = positions[t + k] - c;
        const b = positions[t + 3 + k] - c;
        const d = positions[t + 6 + k] - c;
        const below = (a < 0) + (b < 0) + (d < 0);
        if (below === 0 || below === 3) continue;
        let n = 0;
        const s = [a, b, d];
        for (let i = 0; i < 3; i++) {
            const j = (i + 1) % 3;
            if ((s[i] < 0) !== (s[j] < 0)) {
                const f = s[i] / (s[i] - s[j]);
                for (let q = 0; q < 3; q++) {
                    const u = positions[t + i * 3 + q];
                    p[q] = u + (positions[t + j * 3 + q] - u) * f;
                }
                out.push(p[0], p[1], p[2]);
                n++;
            }
        }
        if (n !== 2) out.length -= n * 3;
    }
    return new Float32Array(out);
}

function effectiveSection() {
    return localSection ?? state?.section;
}

function applySection() {
    const section = effectiveSection();
    const enabled = Boolean(section?.enabled && section.position !== null && state?.layers.length);
    const wasCutting = sectionCutting;
    const before = clipPlane.constant;
    sectionCutting = enabled;
    const box = visibleBounds();
    const size = box.isEmpty() ? 100 : box.getSize(new THREE.Vector3()).length() * 2;
    const center = box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
    if (enabled) {
        const k = AXIS_INDEX[section.axis];
        const sign = section.keep === "above" ? 1 : -1;
        clipPlane.normal.copy(AXIS_VECTORS[k]).multiplyScalar(sign);
        clipPlane.constant = -sign * section.position;
    }
    if (enabled !== wasCutting || (enabled && before !== clipPlane.constant)) renderOverlays();
    for (const entry of layers.values()) {
        const { layer } = entry;
        entry.group.visible = layer.visible;
        const cutting = enabled && layer.cut !== false;
        entry.material.clippingPlanes = cutting ? [clipPlane] : [];
        entry.material.needsUpdate = true;
        const capped = cutting && layer.visible && !layer.wireframe && layer.opacity >= 1;
        entry.stencil.visible = capped;
        entry.cap.visible = capped;
        if (capped) {
            const k = AXIS_INDEX[section.axis];
            const position = center.clone();
            position.setComponent(k, section.position);
            entry.cap.position.copy(position);
            entry.cap.scale.set(size, size, 1);
            entry.cap.lookAt(position.clone().add(AXIS_VECTORS[k]));
        }
        const key = cutting ? `${section.axis}:${section.position}` : "";
        if (entry.outlineKey !== key) {
            entry.outlineKey = key;
            entry.outline.geometry.dispose();
            const geometry = new THREE.BufferGeometry();
            if (cutting) geometry.setAttribute("position", new THREE.BufferAttribute(cutSegments(entry.positions, AXIS_INDEX[section.axis], section.position), 3));
            entry.outline.geometry = geometry;
        }
        entry.outline.visible = cutting && layer.visible;
    }
    requestRender();
}

function updateGrid() {
    if (grid) {
        scene.remove(grid);
        grid.geometry.dispose();
        grid.material.dispose();
        grid = null;
    }
    const bounds = state?.viewBounds ?? state?.bounds;
    if (!bounds) return;
    const [minX, minY, minZ] = bounds.min;
    const [maxX, maxY] = bounds.max;
    const span = Math.max(maxX - minX, maxY - minY);
    const step = span > 400 ? 50 : 10;
    const size = Math.ceil((span * 1.4) / step) * step;
    grid = new THREE.GridHelper(size, size / step);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(Math.round((minX + maxX) / 2 / step) * step, Math.round((minY + maxY) / 2 / step) * step, minZ - 0.05);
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
const toolpathGroup = new THREE.Group();
scene.add(toolpathGroup);
const toolpathData = new Map(); // `${id}:${layer}` -> Float32Array, least recently used first
let toolpathCacheFloats = 0;
const toolpathShown = new Map(); // layer index -> { key, group }
// Beads cost about 220 bytes per segment, so a deep window keeps beads for the current layer and the
// nearest layers below up to this many segments; layers past it are drawn as centre lines.
const WINDOW_BEAD_SEGMENTS = 400e3;
let toolpathLinesOnlyLayers = 0;
let toolpathId = null;
let localToolpathLayer = null;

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

function dropToolpathCache(keepId) {
    for (const [k, d] of toolpathData) {
        if (k.startsWith(`${keepId}:`)) continue;
        toolpathData.delete(k);
        toolpathCacheFloats -= d.length;
    }
}

function disposeToolpathLayer(entry) {
    toolpathGroup.remove(entry.group);
    for (const child of entry.group.children) {
        child.geometry.dispose();
        child.material.dispose();
    }
}

// Extrusions are nominal 3D beads (see beads.js), lit with smooth normals so they read as rounded
// tubes and neighbouring lines stay distinct in a top view. Layers below the current one are dimmed.
// Travel is a thin line.
function buildToolpathLayer(data, tp, { current, hidden, travel, linesOnly }) {
    const colors = new Map(tp.roles.map((r) => [r.index, srgb(r.color).multiplyScalar(current ? 1 : 0.45)]));
    const fallback = srgb([0.6, 0.6, 0.6]).multiplyScalar(current ? 1 : 0.45);
    const built = buildBeads(data, {
        up: tp.up ?? [0, 0, 1], hidden, travel, linesOnly,
        colorOf: (role) => (colors.get(role) ?? fallback).toArray(),
    });
    const group = new THREE.Group();
    if (built.mesh.index.length) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(built.mesh.position, 3));
        geometry.setAttribute("normal", new THREE.BufferAttribute(built.mesh.normal, 3, true));
        geometry.setAttribute("color", new THREE.BufferAttribute(built.mesh.color, 3, true));
        geometry.setIndex(new THREE.BufferAttribute(built.mesh.index, 1));
        const beads = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({
            vertexColors: true, side: THREE.DoubleSide,
            polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
        }));
        beads.renderOrder = 30;
        group.add(beads);
    }
    if (built.line.position.length) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(built.line.position, 3));
        geometry.setAttribute("color", new THREE.BufferAttribute(built.line.color, 3, true));
        const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ vertexColors: true }));
        lines.renderOrder = 31;
        group.add(lines);
    }
    if (built.travel.length) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(built.travel, 3));
        const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: TRAVEL_COLOR, transparent: true, opacity: 0.7 }));
        lines.renderOrder = 32;
        group.add(lines);
    }
    return group;
}

// Builds only the layers in the window (current layer and `below` under it); others are released.
async function applyToolpath(tp) {
    if (!tp || tp.id !== toolpathId) {
        for (const entry of toolpathShown.values()) disposeToolpathLayer(entry);
        toolpathShown.clear();
        toolpathId = tp?.id ?? null;
        dropToolpathCache(toolpathId);
        if (!tp) {
            requestRender();
            return;
        }
    }
    const layer = localToolpathLayer ?? tp.view.layer;
    const hidden = new Set(tp.roles.filter((r) => tp.view.hidden.includes(r.role)).map((r) => r.index));
    const from = Math.max(0, layer - (localBelow ?? tp.view.below));
    // Segment counts decide which layers fit the bead budget, nearest the current layer first.
    const datas = new Map();
    for (let top = layer; top >= from; top -= 8) {
        const batch = [];
        for (let i = top; i > top - 8 && i >= from; i--) batch.push(i);
        const fetched = await Promise.all(batch.map((i) => fetchToolpathLayer(tp, i)));
        if (tp.id !== toolpathId) return;
        batch.forEach((i, n) => datas.set(i, fetched[n]));
    }
    const wanted = new Map();
    let segments = 0;
    let linesOnlyLayers = 0;
    for (let i = layer; i >= from; i--) {
        segments += datas.get(i).length / SEGMENT_FLOATS;
        const linesOnly = i !== layer && segments > WINDOW_BEAD_SEGMENTS;
        if (linesOnly) linesOnlyLayers++;
        // Travel only on the current layer, so a window stays readable.
        wanted.set(i, { key: `${i === layer}|${tp.view.hidden.join()}|${tp.view.travel && i === layer}|${linesOnly}`, linesOnly });
    }
    for (const [i, entry] of toolpathShown) {
        if (wanted.get(i)?.key !== entry.key) {
            disposeToolpathLayer(entry);
            toolpathShown.delete(i);
        }
    }
    for (const [i, { key, linesOnly }] of wanted) {
        if (toolpathShown.has(i)) continue;
        const group = buildToolpathLayer(datas.get(i), tp, { current: i === layer, hidden, travel: tp.view.travel && i === layer, linesOnly });
        toolpathGroup.add(group);
        toolpathShown.set(i, { key, group });
    }
    if (linesOnlyLayers !== toolpathLinesOnlyLayers) {
        toolpathLinesOnlyLayers = linesOnlyLayers;
        renderToolpathPanel();
    }
    requestRender();
}

// ---------- State ----------

async function applyState(next) {
    const previous = state;
    state = next;
    localSection = null;
    const wanted = new Set(next.layers.map((layer) => layer.id));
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
    localToolpathLayer = null;
    localBelow = null;
    toolpathGroup.visible = Boolean(next.toolpath?.view.visible);
    await applyToolpath(next.toolpath);
    const box = (s) => [...(s?.viewBounds?.min ?? []), ...(s?.viewBounds?.max ?? [])].join();
    if (added || !previous || box(previous) !== box(next)) updateGrid();
    applySection();
    renderOverlays();
    if ((next.layers.length || next.toolpath) && (next.view.version !== appliedViewVersion || appliedVersion < 0)) {
        appliedViewVersion = next.view.version;
        // A move made in this view was applied when it was clicked.
        if (next.view.origin !== viewId || appliedVersion < 0) setView(next.view.preset);
        else currentPreset = next.view.preset;
    }
    appliedVersion = next.version;
    renderPanels();
    showMessage(next.error, Boolean(next.error));
}

function showMessage(text, isError = false) {
    const box = $("message");
    box.hidden = !text;
    box.textContent = text || "";
    box.classList.toggle("error", isError);
}

function fmt(value, digits = 2) {
    return Number.isFinite(value) ? Number(value.toFixed(digits)).toString() : String(value);
}

// ---------- Icons ----------

const SVG_NS = "http://www.w3.org/2000/svg";
const ICONS = {
    menu: "M2.5 4h11M2.5 8h11M2.5 12h11",
    close: "M4 4l8 8M12 4l-8 8",
    fit: "M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4",
    view: "M8 1.5l5.5 3v7L8 14.5l-5.5-3v-7zM2.5 4.5L8 7.5l5.5-3M8 7.5v7",
    distance: "M1.5 11.5l10-10 3 3-10 10zM4.5 8.5l1.5 1.5M6.5 6.5l1 1M8.5 4.5l1.5 1.5",
    angle: "M2 13.5h12M2 13.5L10.5 3M7 13.5a5 5 0 0 0-1.7-3.8",
    circle: "M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11zM8 6.8v2.4M6.8 8h2.4",
    thickness: "M3 2v12M13 2v12M5.5 8h5M5.5 8L7 6.5M5.5 8L7 9.5M10.5 8L9 6.5M10.5 8L9 9.5",
    cut: "M1.5 9.5h13M3.5 9.5V5L8 2.5 12.5 5v4.5",
    note: "M8 14.5s4.5-4.2 4.5-8a4.5 4.5 0 0 0-9 0c0 3.8 4.5 8 4.5 8zM8 5v3",
    eye: "M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z",
    eyeOff: "M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM2.5 2.5l11 11",
    up: "M4 10l4-4 4 4",
    down: "M4 6l4 4 4-4",
    focus: "M8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5z",
    trash: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9",
    check: "M3 8.5l3 3 7-7",
    addNote: "M2.5 3h11v7.5H7l-3 2.5v-2.5H2.5zM8 5v3.5M6.25 6.75h3.5",
    link: "M6.5 9.5l3-3M7 4.5l1.2-1.2a2.8 2.8 0 0 1 4 4L11 8.5M9 11.5l-1.2 1.2a2.8 2.8 0 0 1-4-4L5 7.5",
    unlink: "M7 4.5l1.2-1.2a2.8 2.8 0 0 1 4 4L11 8.5M9 11.5l-1.2 1.2a2.8 2.8 0 0 1-4-4L5 7.5M2 2l12 12",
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
for (const button of document.querySelectorAll(".toolbar [data-tool]")) decorate(button, button.dataset.tool);
decorate($("cut-toggle"), "cut");
for (const id of ["layer-up", "layer-down"]) $(id).append(icon(id === "layer-up" ? "up" : "down"));

// ---------- Panel state ----------

let selectedId = null;
const expanded = new Set();
const analysisResults = new Map(); // mesh id -> { text, error }
let localBelow = null;

const titleCase = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const roleName = (role) => titleCase(role.replaceAll("_", " "));
const KIND_NAMES = { mesh: "Mesh", baseline: "Baseline", candidate: "Candidate", toolpath: "Toolpath", diff: "Diff" };
const MAX_MODELS = 8;

function colorCss(color) {
    return `#${srgb(color).getHexString(THREE.SRGBColorSpace)}`;
}

function sceneObjects() {
    const objects = [...(state?.objects ?? [])];
    if (state?.diff) objects.unshift({ id: "diff", kind: "diff", label: state.diff.mode === "report" ? "Diff report" : "Visual overlay", visible: true });
    return objects;
}

function formatSeconds(s) {
    if (!Number.isFinite(s)) return String(s);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = Math.round(s % 60);
    return h ? `${h} h ${m} min` : m ? `${m} min ${sec} s` : `${sec} s`;
}

// An estimate entry is { value, source } or { value: null, reason }: unavailable values say so.
function estimate(entry, format) {
    if (!entry || entry.value === null || entry.value === undefined) {
        return { text: "Unavailable", cls: "na", title: entry?.reason ?? "Not reported by this slice" };
    }
    return { text: format(entry.value), title: entry.source ? `From ${entry.source}` : "" };
}

function facts(rows) {
    const dl = el("dl", { class: "facts" });
    for (const row of rows) {
        if (!row) continue;
        const [term, value, extra = {}] = row;
        const dd = el("dd", { text: value });
        if (extra.cls) dd.className = extra.cls;
        if (extra.title) dd.title = extra.title;
        dl.append(el("dt", { text: term }), dd);
    }
    return dl;
}

function selectObject(id) {
    selectedId = id;
    renderObjects();
    renderInspector();
}

function setObjectVisible(object, visible) {
    postUi({ kind: "visibility", object: object.id, visible });
}

// ---------- Top bar and panels ----------

function renderChip() {
    const chip = $("chip");
    chip.classList.remove("warn");
    const overview = state.toolpath?.overview;
    const count = state.layers.length + (state.toolpath ? 1 : 0);
    const objects = [state.layers.length ? `${state.layers.length} model${state.layers.length === 1 ? "" : "s"}` : "", state.toolpath ? "toolpath" : ""].filter(Boolean).join(" + ");
    if (state.diff?.mode === "report") {
        const status = state.diff.report.status ?? "(none)";
        chip.textContent = `Diff report: ${status}`;
        chip.title = "Status reported by the diff tool; this canvas does not judge it";
    } else if (state.diff?.mode === "visual") {
        chip.textContent = "Visual overlay, not a verdict";
        chip.title = "";
    } else if (overview?.engine?.name) {
        const engine = [overview.engine.name, overview.engine.version].filter(Boolean).join(" ");
        chip.textContent = [engine, overview.printer, overview.filament].filter(Boolean).join(" · ");
        chip.title = `${chip.textContent}\n${objects} in the scene`;
        if (overview.mismatches) chip.classList.add("warn");
    } else {
        chip.textContent = count ? objects : "Empty scene";
        chip.title = "";
    }
}

function renderPanels() {
    $("title").textContent = state.title;
    document.title = state.title;
    renderChip();
    const objects = sceneObjects();
    if (!objects.some((o) => o.id === selectedId)) selectedId = objects.find((o) => o.kind !== "diff")?.id ?? objects[0]?.id ?? null;
    renderObjects();
    // Don't rebuild the inspector under a field the maintainer is editing.
    const active = document.activeElement;
    if (!(active && $("inspector").contains(active) && /^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName))) renderInspector();
    renderReview();
    renderToolbar();
    renderToolpathOverlays();
}

function renderToolbar() {
    const hasMesh = Boolean(state?.layers.length);
    for (const button of document.querySelectorAll(".toolbar [data-tool]")) button.disabled = !hasMesh;
    if (!hasMesh && tool) setTool(null);
    const cut = $("cut-toggle");
    cut.disabled = !hasMesh;
    const section = effectiveSection();
    cut.setAttribute("aria-pressed", String(Boolean(section?.enabled && hasMesh)));
    for (const item of document.querySelectorAll("#view-menu [data-camera]")) item.setAttribute("aria-current", String(item.dataset.camera === currentPreset));
}

// Models first, each followed by the toolpath sliced from it; a toolpath with an unknown source last.
function orderedObjects() {
    const objects = sceneObjects();
    const toolpath = objects.find((o) => o.kind === "toolpath");
    const out = [];
    for (const object of objects) {
        if (object.kind === "toolpath") continue;
        out.push({ object, depth: 0 });
        if (toolpath && toolpath.parent === object.id) out.push({ object: toolpath, depth: 1 });
    }
    if (toolpath && !out.some((o) => o.object === toolpath)) out.push({ object: toolpath, depth: 0 });
    return out;
}

function cutButton(layer) {
    const section = effectiveSection();
    const on = Boolean(section?.enabled && layer.cut !== false);
    const label = on ? `Don't cut ${layer.label}` : `Cut ${layer.label}`;
    const button = iconButton("cut", label, (event) => {
        event.stopPropagation();
        postUi({ kind: "cut", object: layer.id, cut: !on });
    }, { class: "icon cut-icon", "aria-pressed": String(on) });
    return button;
}

function renderObjects() {
    const list = $("objects");
    const n = state?.layers.length ?? 0;
    $("models-head").textContent = n ? `Models (${n} of ${MAX_MODELS})` : "Models";
    list.replaceChildren(...orderedObjects().map(({ object, depth }) => {
        const selected = object.id === selectedId;
        const swatch = el("span", { class: "swatch" });
        const layer = state.layers.find((l) => l.id === object.id);
        if (object.kind === "toolpath") {
            const colors = (state.toolpath?.roles ?? []).slice(0, 3).map((r) => colorCss(r.color));
            swatch.style.background = colors.length > 1 ? `linear-gradient(135deg, ${colors.join(", ")})` : (colors[0] ?? "transparent");
        } else if (object.kind === "diff") {
            swatch.style.background = "transparent";
        } else if (layer) {
            swatch.style.background = colorCss(layer.color);
            if (layer.opacity < 1 || layer.wireframe) swatch.style.opacity = "0.5";
        }
        const kindText = KIND_NAMES[object.kind] ?? titleCase(object.kind);
        const title = object.kind === "toolpath" ? `${object.label} · ${state.toolpath.layers.length} layers` : object.label;
        const select = el("button", { type: "button", class: "select", "aria-current": String(selected), title },
            swatch, el("span", { class: "name", text: object.label }), el("span", { class: "kind", text: kindText }));
        select.addEventListener("click", () => selectObject(object.id));
        const row = el("li", { class: `object${object.visible ? "" : " hidden-object"}${depth ? " child" : ""}` });
        if (object.kind === "diff") row.append(el("span", { class: "icon-space" }));
        else {
            row.append(iconButton(object.visible ? "eye" : "eyeOff", `${object.visible ? "Hide" : "Show"} ${object.label}`,
                () => setObjectVisible(object, !object.visible), { class: "icon" }));
        }
        row.append(select);
        if (layer) row.append(cutButton(layer));
        row.addEventListener("click", () => selectObject(object.id));
        return row;
    }));
}

function renderInspector() {
    const host = $("inspector");
    const object = sceneObjects().find((o) => o.id === selectedId);
    if (!object) {
        host.replaceChildren(el("div", { class: "empty" },
            el("h2", { text: "Nothing loaded" }),
            el("p", { text: "Ask the agent to open an STL, compare two STLs or show a slice. Up to 8 models can load; each appears in this list with its toolpath under it, where you can show, hide, cut and inspect it." })));
        return;
    }
    if (object.kind === "toolpath") host.replaceChildren(...toolpathInspector());
    else if (object.kind === "diff") host.replaceChildren(...diffInspector());
    else host.replaceChildren(...meshInspector(state.layers.find((l) => l.id === object.id)));
}

// ---------- Mesh inspector ----------

const MATERIALS = [["pla", "PLA"], ["petg", "PETG"], ["abs", "ABS"], ["asa", "ASA"], ["tpu", "TPU"], ["pc", "PC"], ["pa", "PA"], ["pa-cf", "PA-CF"], ["custom", "Custom density"]];
let material = "pla";
let customDensity = 1.24;

function meshInspector(layer) {
    if (!layer) return [];
    const { size, min } = layer.info.boundsMm;
    const source = layer.info.source;
    const rows = [
        ["Size", `${size.map((v) => fmt(v)).join(" × ")} mm`],
        ["Lowest point", `z ${fmt(min[2])} mm`],
        ["Triangles", layer.info.triangles.toLocaleString()],
        source.path ? ["Source", source.path, { cls: "mono" }] : null,
        source.commit ? ["Commit", source.commit.slice(0, 12), { cls: "mono" }] : null,
        source.sha256Match !== undefined ? ["Pinned hash", source.sha256Match ? "Matches the pin manifest" : "Does not match the pin manifest", { cls: source.sha256Match ? "" : "bad" }] : null,
    ];
    const minWall = el("button", { type: "button", text: "Thinnest wall" });
    minWall.addEventListener("click", () => analyze(layer, { kind: "min_wall", layer: layer.id }));
    const materialSelect = el("select", { "aria-label": "Material" });
    for (const [value, label] of MATERIALS) materialSelect.append(el("option", { value, text: label }));
    materialSelect.value = material;
    const density = el("input", { type: "number", min: "0.1", max: "25", step: "0.01", "aria-label": "Density (g/cm³)" });
    density.value = String(customDensity);
    const densityField = el("label", { class: "field" }, el("span", { text: "Density (g/cm³)" }), density);
    densityField.hidden = material !== "custom";
    materialSelect.addEventListener("change", () => {
        material = materialSelect.value;
        densityField.hidden = material !== "custom";
    });
    density.addEventListener("change", () => {
        customDensity = Number(density.value);
    });
    const extents = el("button", { type: "button", text: "Size, volume and mass" });
    extents.addEventListener("click", () => {
        const input = { kind: "extents", layer: layer.id };
        if (material === "custom") input.densityGcm3 = customDensity;
        else input.material = material;
        analyze(layer, input);
    });
    const result = analysisResults.get(layer.id);
    return [
        el("h2", { text: layer.label }),
        el("p", { class: "sub", text: `${KIND_NAMES[layer.role] ?? titleCase(layer.role)} · ${titleCase(layer.info.format)} STL${layer.visible ? "" : " · hidden"}` }),
        facts(rows),
        el("h3", { text: "Analyze" }),
        el("div", { class: "actions" }, minWall),
        el("p", { class: "hint", text: "Sampled minimum over walls the model faces; the result says where it is and what was excluded." }),
        el("div", { class: "field-row" }, el("label", { class: "field" }, el("span", { text: "Material" }), materialSelect), densityField),
        el("div", { class: "actions" }, extents),
        result ? el("p", { class: `result${result.error ? " error" : ""}`, role: "status", text: result.text }) : el("p", { class: "hint", text: "Results are added to the Review tab." }),
    ];
}

async function analyze(layer, input) {
    analysisResults.set(layer.id, { text: `Running ${input.kind === "min_wall" ? "thinnest wall" : "size, volume and mass"}…` });
    renderInspector();
    try {
        const result = await postAction({ kind: "measure", input });
        analysisResults.set(layer.id, { text: result?.headline ?? result?.summary ?? "Done" });
        if (result?.id) expanded.add(result.id);
    } catch (error) {
        analysisResults.set(layer.id, { text: String(error.message ?? error), error: true });
    }
    if (selectedId === layer.id) renderInspector();
}

// ---------- Toolpath inspector ----------

function toolpathInspector() {
    const tp = state.toolpath;
    const ov = tp.overview ?? {};
    const out = [
        el("h2", { text: tp.label }),
        el("p", { class: "sub", text: [tp.frame === "model" ? "Placed on the model" : "Bed coordinates; no placement",
            tp.parent ? `sliced from ${state.layers.find((l) => l.id === tp.parent)?.label ?? "a loaded model"}` : ""].filter(Boolean).join(", ") }),
    ];

    out.push(el("h3", { text: "Slice" }));
    if (ov.error) out.push(el("p", { class: "result error", text: `Slice details unavailable: ${ov.error}` }));
    const engine = ov.engine?.name ? [ov.engine.name, ov.engine.version].filter(Boolean).join(" ") : null;
    const presetText = (p) => (p.used && p.requested && p.used !== p.requested ? `${p.used} (asked for ${p.requested})` : p.used ?? p.requested ?? "Unavailable");
    out.push(facts([
        ["Engine", engine ?? "Unavailable", engine ? {} : { cls: "na", title: "Not recorded with this G-code" }],
        ...(ov.presets ?? []).map((p) => [p.what, presetText(p), p.status === "mismatch" ? { cls: "bad", title: "The slice used a different preset than requested" } : {}]),
        ov.sliceId ? ["Slice", ov.sliceId, { cls: "mono" }] : null,
    ]));
    if (ov.settings?.length) {
        out.push(facts(ov.settings.map((s) => [s.label, `${typeof s.value === "boolean" ? (s.value ? "On" : "Off") : s.value}${s.unit && s.unit !== "count" && !String(s.value).endsWith("%") ? ` ${s.unit}` : ""}${s.source === "override" ? " · override" : ""}`])));
    } else if (ov.settingsUnavailable) {
        out.push(el("p", { class: "hint", text: ov.settingsUnavailable }));
    }
    if (ov.overrides?.length) {
        out.push(el("h3", { text: "Overrides" }));
        out.push(facts(ov.overrides.map((o) => {
            if (o.status === "match") return [o.key, `${o.effective} ✓`, { title: `Requested ${o.requested}; the G-code has ${o.effective}` }];
            if (o.status === "mismatch") return [o.key, `asked ${o.requested}, got ${o.effective}`, { cls: "bad" }];
            return [o.key, `asked ${o.requested}; unavailable`, { cls: "na", title: o.reason ?? "" }];
        })));
    }

    out.push(el("h3", { text: "Estimates" }));
    const est = ov.estimates ?? {};
    const time = estimate(est.printTimeS, formatSeconds);
    const weight = estimate(est.filamentWeightG, (v) => `${fmt(v)} g`);
    const length = estimate(est.filamentLengthMm, (v) => `${fmt(v / 1000)} m`);
    const volume = estimate(est.filamentVolumeMm3, (v) => `${fmt(v / 1000)} cm³`);
    out.push(facts([
        ["Print time", time.text, time],
        ["Filament", weight.text, weight],
        ["Length", length.text, length],
        ["Volume", volume.text, volume],
        ["Measured", "No physical print recorded", { cls: "na" }],
    ]));
    out.push(el("p", { class: "hint", text: "Slicer estimates, not measurements of a print." }));
    if (ov.featureTimes?.length) {
        out.push(el("h3", { text: "Time by line type" }));
        out.push(facts(ov.featureTimes.slice(0, 8).map((f) => [f.name, formatSeconds(f.seconds)])));
    }

    if (tp.compares?.length) {
        out.push(el("h3", { text: "Comparison" }));
        for (const c of tp.compares) out.push(compareCard(c));
    }
    return out;
}

function compareCard(c) {
    const other = c.other?.sliceId ?? c.other?.folder ?? "another slice";
    const totals = Object.entries(c.totals ?? {}).map(([key, t]) => {
        const label = { estimatedPrintS: "Print time", filamentWeightG: "Filament", filamentLengthMm: "Length" }[key] ?? key;
        const f = key === "estimatedPrintS" ? formatSeconds : key === "filamentLengthMm" ? (v) => `${fmt(v / 1000)} m` : (v) => `${fmt(v)} g`;
        if (!Number.isFinite(t.baseline) || !Number.isFinite(t.candidate)) return [label, "Unavailable", { cls: "na", title: t.reason ?? "" }];
        const sign = t.delta > 0 ? "+" : t.delta < 0 ? "−" : "±";
        const change = Number.isFinite(t.delta) ? ` (${sign}${Number.isFinite(t.percent) ? `${fmt(Math.abs(t.percent), 1)}%` : f(Math.abs(t.delta))})` : "";
        return [label, `${f(t.baseline)} → ${f(t.candidate)}${change}`];
    });
    return el("div", { class: "compare" },
        el("p", {}, el("strong", { text: `This slice is the ${c.role}` }), ` vs ${other}`),
        el("p", { class: "hint", text: `${c.controlled ? "Controlled comparison" : (c.kind ?? "Comparison")}: ${c.settingChanges} setting${c.settingChanges === 1 ? "" : "s"} changed` }),
        c.changes?.length ? facts(c.changes.map((ch) => [ch.key, `${ch.baseline} → ${ch.candidate}`])) : "",
        totals.length ? facts(totals) : "",
        el("p", { class: "hint", text: "Baseline → candidate, slicer estimates." }),
        el("p", { class: "hint mono", text: c.report }));
}

// ---------- Diff inspector ----------

function diffInspector() {
    const diff = state.diff;
    const rows = [];
    if (diff.mode === "report") {
        const report = diff.report;
        rows.push(["Status", String(report.status ?? "(missing)")]);
        if (report.reason !== undefined) rows.push(["Reason", String(report.reason)]);
        for (const [key, value] of Object.entries(report.volumes_mm3 ?? {})) rows.push([`${key} (mm³)`, fmt(value, 4)]);
        for (const key of ["tolerance_mm3", "byte_identical", "net_boolean_volume_delta_mm3", "raw_signed_volume_delta_mm3", "delta_disagreement_mm3", "surface_area_delta_mm2"]) {
            if (report[key] !== undefined) rows.push([key, typeof report[key] === "number" ? fmt(report[key], 4) : String(report[key])]);
        }
        if (report.diagnostic_bounds_mm) rows.push(["diagnostic_bounds_mm", JSON.stringify(report.diagnostic_bounds_mm), { cls: "mono" }]);
        if (report.topology_note) rows.push(["topology_note", String(report.topology_note)]);
        rows.push(["Difference files", diff.differenceFiles.length ? diff.differenceFiles.join(", ") : "(none written)"]);
        for (const role of ["baseline", "candidate"]) {
            const hash = diff.inputHashCheck[role];
            rows.push([`${titleCase(role)} sha256 vs report`, hash, hash === "MISMATCH" ? { cls: "bad" } : {}]);
        }
    }
    return [
        el("h2", { text: diff.mode === "report" ? "Diff report" : "Visual overlay" }),
        el("p", { class: "notice", text: diff.notice }),
        rows.length ? facts(rows) : "",
    ];
}

function postJson(route, body) {
    return fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

function postUi(message) {
    postJson("ui", { ...message, view: viewId }).catch(() => showMessage("Lost connection to the extension", true));
}

// ---------- Toolbar ----------

$("fit").addEventListener("click", () => setView(currentPreset, { refitOnly: true }));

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
    const items = [...$("view-menu").querySelectorAll("button")];
    const i = items.indexOf(document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        items[(i + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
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
        postUi({ kind: "camera", preset });
        closeViewMenu(true);
        renderToolbar();
    });
}

$("cut-toggle").addEventListener("click", () => {
    const on = $("cut-toggle").getAttribute("aria-pressed") !== "true";
    postUi({ kind: "visibility", object: "section", visible: on });
});

// ---------- Drawer and tabs ----------

const narrow = window.matchMedia("(max-width: 720px)");
$("drawer-toggle").append(icon("menu"));
function setDrawer(open) {
    document.body.classList.toggle("drawer-open", open);
    const toggle = $("drawer-toggle");
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "Hide panel" : "Show panel");
    toggle.title = open ? "Hide panel" : "Show panel";
    toggle.replaceChildren(icon(open ? "close" : "menu"));
}
$("drawer-toggle").addEventListener("click", () => setDrawer(!document.body.classList.contains("drawer-open")));
narrow.addEventListener("change", () => setDrawer(false));

function showTab(name) {
    for (const [tab, panel] of [["tab-scene", "panel-scene"], ["tab-review", "panel-review"]]) {
        const on = tab === `tab-${name}`;
        $(tab).setAttribute("aria-selected", String(on));
        $(tab).tabIndex = on ? 0 : -1;
        $(panel).hidden = !on;
    }
}
for (const name of ["scene", "review"]) $(`tab-${name}`).addEventListener("click", () => showTab(name));
for (const tab of ["tab-scene", "tab-review"]) {
    $(tab).addEventListener("keydown", (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        const next = tab === "tab-scene" ? "review" : "scene";
        showTab(next);
        $(`tab-${next}`).focus();
    });
}

// ---------- Toolpath layer rail and legend ----------

const MAX_BELOW = 200;

function shownLayer() {
    return localToolpathLayer ?? state?.toolpath?.view.layer ?? 0;
}

function shownBelow() {
    return localBelow ?? state?.toolpath?.view.below ?? 0;
}

// Called when the bead budget changes how many window layers are lines.
function renderToolpathPanel() {
    renderToolpathOverlays();
}

function renderToolpathOverlays() {
    const tp = state?.toolpath;
    const shown = Boolean(tp?.view.visible);
    $("viewport").classList.toggle("has-toolpath", shown);
    $("layer-rail").hidden = !shown;
    $("legend").hidden = !shown;
    if (shown) {
        renderRail();
        renderLegend();
    }
    renderCut();
}

function railLabel(node, index) {
    const tp = state.toolpath;
    const [bedZ] = tp.layers[index];
    node.replaceChildren(el("strong", { text: String(index + 1) }), el("span", { text: `${fmt(bedZ, 2)} mm` }));
}

// The model-coordinate plane the slicer cut a layer at: mid-layer when the placement keeps Z vertical.
function slicePlane(index) {
    const tp = state.toolpath;
    const [, height, top] = tp.layers[index];
    return top - (tp.alignedZ ? height / 2 : 0);
}

function renderRail() {
    const tp = state.toolpath;
    const n = tp.layers.length;
    const layer = shownLayer();
    const low = Math.max(0, layer - shownBelow());
    const at = (i) => (n > 1 ? (1 - i / (n - 1)) * 100 : 50);
    const top = $("layer-handle-top");
    const bottom = $("layer-handle-bottom");
    top.style.top = `${at(layer)}%`;
    bottom.style.top = `${at(low)}%`;
    $("layer-fill").style.top = `${at(layer)}%`;
    $("layer-fill").style.bottom = `${100 - at(low)}%`;
    const z = (i) => fmt(tp.layers[i][0], 2);
    top.setAttribute("aria-valuemin", "1");
    top.setAttribute("aria-valuemax", String(n));
    top.setAttribute("aria-valuenow", String(layer + 1));
    top.setAttribute("aria-valuetext", `Layer ${layer + 1} of ${n}, Z ${z(layer)} mm`);
    bottom.setAttribute("aria-valuemin", String(Math.max(1, layer + 1 - MAX_BELOW)));
    bottom.setAttribute("aria-valuemax", String(layer + 1));
    bottom.setAttribute("aria-valuenow", String(low + 1));
    bottom.setAttribute("aria-valuetext", `Lowest shown layer ${low + 1}, Z ${z(low)} mm`);
    top.title = `Layer ${layer + 1} of ${n}, print Z ${z(layer)} mm, ${fmt(tp.layers[layer][1], 3)} mm tall`;
    bottom.title = `Lowest shown layer ${low + 1}`;
    railLabel($("layer-top"), layer);
    $("layer-top").title = `Layer ${layer + 1} of ${n}. Click to type a layer number.`;
    $("layer-top").setAttribute("aria-label", `Layer ${layer + 1} of ${n}, Z ${z(layer)} mm. Type a layer number`);
    railLabel($("layer-bottom"), low);
    $("layer-up").disabled = layer >= n - 1;
    $("layer-down").disabled = layer <= 0;
}

// Moves the current layer (keeping the lowest shown layer where it is) or the lowest shown layer.
function railMove(handle, index, { commit = true } = {}) {
    const tp = state?.toolpath;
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
    if (handle === "top" && cutLinked()) {
        const section = effectiveSection();
        const k = AXIS_INDEX.z;
        const [lo, hi] = [state.bounds.min[k], state.bounds.max[k]];
        localSection = { enabled: true, axis: "z", keep: section?.keep ?? "below", position: Math.min(hi, Math.max(lo, slicePlane(layer))) };
        applySection();
        renderCut();
    }
    renderRail();
    enqueue(() => applyToolpath(state.toolpath));
    if (commit) commitRail();
}

let railTimer;
function commitRail() {
    clearTimeout(railTimer);
    railTimer = setTimeout(() => {
        if (!state?.toolpath) return;
        postUi({ kind: "toolpath", layer: shownLayer(), below: shownBelow() });
    }, 120);
}

function railKey(handle) {
    return (event) => {
        const tp = state?.toolpath;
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
    const n = state.toolpath.layers.length;
    const f = 1 - Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
    return Math.round(f * (n - 1));
}
$("layer-track").addEventListener("pointerdown", (event) => {
    if (!state?.toolpath) return;
    event.preventDefault();
    const index = railIndexAt(event);
    let handle = event.target.id === "layer-handle-bottom" ? "bottom" : event.target.id === "layer-handle-top" ? "top" : null;
    if (!handle) {
        const low = shownLayer() - shownBelow();
        handle = Math.abs(index - low) < Math.abs(index - shownLayer()) && index < shownLayer() ? "bottom" : "top";
    }
    railDrag = handle;
    $("layer-track").setPointerCapture(event.pointerId);
    $(`layer-handle-${handle}`).focus();
    railMove(handle, index, { commit: false });
});
$("layer-track").addEventListener("pointermove", (event) => {
    if (railDrag) railMove(railDrag, railIndexAt(event), { commit: false });
});
for (const type of ["pointerup", "pointercancel"]) {
    $("layer-track").addEventListener(type, () => {
        if (!railDrag) return;
        railDrag = null;
        commitRail();
    });
}
$("layer-rail").addEventListener("wheel", (event) => {
    if (!state?.toolpath) return;
    event.preventDefault();
    railMove("top", shownLayer() + (event.deltaY < 0 ? 1 : -1));
}, { passive: false });

// ---------- Section cut control ----------
// A Z cut gets a vertical rail beside the layer rail, joined by a link toggle; an X or Y cut gets a
// bar along the bottom edge. The value reads as print height (above the lowest loaded point) for Z.

const KEEP_LABELS = { z: ["Keep below the cut", "Keep above the cut"], x: ["Keep the −X side", "Keep the +X side"], y: ["Keep the −Y side", "Keep the +Y side"] };

function cutRange(axis) {
    const k = AXIS_INDEX[axis];
    return state?.bounds ? [state.bounds.min[k], state.bounds.max[k]] : [0, 1];
}

function cutLinked() {
    const link = state?.layerLink;
    return Boolean(link?.available && link.linked && state.toolpath?.view.visible);
}

function cutValueText(axis, position) {
    const [lo] = cutRange(axis);
    if (axis === "z") return { main: `${fmt(position - lo, 2)} mm`, export: Math.abs(lo) > 1e-6 ? `Z ${fmt(position, 2)} in the STL` : "" };
    return { main: `${axis.toUpperCase()} ${fmt(position, 2)} mm`, export: "" };
}

function renderCut() {
    const box = $("cut-control");
    const section = effectiveSection();
    const on = Boolean(section?.enabled && section.position !== null && state?.layers.length);
    const viewport = $("viewport");
    box.hidden = !on;
    viewport.classList.toggle("cut-z", on && section.axis === "z");
    viewport.classList.toggle("cut-xy", on && section.axis !== "z");
    const link = state?.layerLink;
    const showLink = on && section.axis === "z" && Boolean(state?.toolpath?.view.visible);
    $("cut-link").hidden = !showLink;
    if (!on) return;
    const { axis, keep, position } = section;
    const vertical = axis === "z";
    box.classList.toggle("vertical", vertical);
    box.classList.toggle("horizontal", !vertical);
    $("cut-axis").value = axis;
    const keepIndex = keep === "above" ? 1 : 0;
    const keepButton = $("cut-keep");
    const keepIcon = vertical ? (keepIndex ? "keepAbove" : "keepBelow") : (keepIndex ? "keepPlus" : "keepMinus");
    keepButton.replaceChildren(icon(keepIcon));
    keepButton.setAttribute("aria-label", `${KEEP_LABELS[axis][keepIndex]}. Switch side`);
    keepButton.title = `${KEEP_LABELS[axis][keepIndex]} (click to switch)`;
    const [lo, hi] = cutRange(axis);
    const f = hi > lo ? (position - lo) / (hi - lo) : 0.5;
    const handle = $("cut-handle");
    const fill = $("cut-fill");
    for (const prop of ["top", "bottom", "left", "right"]) {
        handle.style[prop] = "";
        fill.style[prop] = "";
    }
    if (vertical) {
        handle.style.top = `${(1 - f) * 100}%`;
        if (keepIndex) [fill.style.top, fill.style.bottom] = ["0%", `${f * 100}%`];
        else [fill.style.top, fill.style.bottom] = [`${(1 - f) * 100}%`, "0%"];
    } else {
        handle.style.left = `${f * 100}%`;
        if (keepIndex) [fill.style.left, fill.style.right] = [`${f * 100}%`, "0%"];
        else [fill.style.left, fill.style.right] = ["0%", `${(1 - f) * 100}%`];
    }
    const text = cutValueText(axis, position);
    const value = $("cut-value");
    value.replaceChildren(el("strong", { text: text.main }), text.export ? el("span", { text: text.export }) : "");
    value.title = `${vertical ? "Print height of the cut" : "Cut position"}${text.export ? ` (${text.export})` : ""}. Click to type a value.`;
    value.setAttribute("aria-label", `${vertical ? "Cut print height" : "Cut position"} ${text.main}. Type a value`);
    handle.setAttribute("aria-orientation", vertical ? "vertical" : "horizontal");
    handle.setAttribute("aria-label", `Section cut, ${axis.toUpperCase()} axis`);
    handle.setAttribute("aria-valuemin", fmt(vertical ? 0 : lo, 2));
    handle.setAttribute("aria-valuemax", fmt(vertical ? hi - lo : hi, 2));
    handle.setAttribute("aria-valuenow", fmt(vertical ? position - lo : position, 2));
    handle.setAttribute("aria-valuetext", vertical ? `${fmt(position - lo, 2)} mm print height` : `${axis.toUpperCase()} ${fmt(position, 2)} mm`);
    const note = $("cut-note");
    note.textContent = !vertical && state.toolpath?.view.visible ? "Only a Z cut can follow the layer" : "";
    note.hidden = !note.textContent;
    if (showLink) {
        const linkButton = $("cut-link");
        const linked = Boolean(link?.available && link.linked);
        linkButton.disabled = !link?.available;
        linkButton.setAttribute("aria-pressed", String(linked));
        linkButton.replaceChildren(icon(linked ? "link" : "unlink"));
        const label = !link?.available ? `Can't link the cut to the layer: ${link?.reason ?? "unavailable"}`
            : linked ? "Cut follows the layer. Click to unlink" : "Cut moves on its own. Click to link it to the layer";
        linkButton.setAttribute("aria-label", label);
        linkButton.title = label;
    }
}

function cutMessage(overrides = {}) {
    const section = effectiveSection();
    return { kind: "section", enabled: true, axis: section.axis, keep: section.keep, position: section.position, ...overrides };
}

// Moves the cut: while linked, by moving the layer whose slicing plane is nearest, so both stay together.
function cutMove(position, { commit = true } = {}) {
    const section = effectiveSection();
    if (!section) return;
    const [lo, hi] = cutRange(section.axis);
    const p = Math.min(hi, Math.max(lo, position));
    if (section.axis === "z" && cutLinked()) {
        const tp = state.toolpath;
        let best = 0;
        for (let i = 1; i < tp.layers.length; i++) if (Math.abs(slicePlane(i) - p) < Math.abs(slicePlane(best) - p)) best = i;
        railMove("top", best, { commit });
        return;
    }
    localSection = { ...section, enabled: true, position: p };
    applySection();
    renderCut();
    if (commit) postUi(cutMessage({ position: p }));
}

let cutDrag = false;
function cutPositionAt(event) {
    const rect = $("cut-track").getBoundingClientRect();
    const section = effectiveSection();
    const [lo, hi] = cutRange(section.axis);
    const f = section.axis === "z" ? 1 - (event.clientY - rect.top) / rect.height : (event.clientX - rect.left) / rect.width;
    return lo + Math.min(1, Math.max(0, f)) * (hi - lo);
}
$("cut-track").addEventListener("pointerdown", (event) => {
    if (!effectiveSection()?.enabled) return;
    event.preventDefault();
    cutDrag = true;
    $("cut-track").setPointerCapture(event.pointerId);
    $("cut-handle").focus();
    cutMove(cutPositionAt(event), { commit: false });
});
$("cut-track").addEventListener("pointermove", (event) => {
    if (cutDrag) cutMove(cutPositionAt(event), { commit: false });
});
for (const type of ["pointerup", "pointercancel"]) {
    $("cut-track").addEventListener(type, () => {
        if (!cutDrag) return;
        cutDrag = false;
        const section = effectiveSection();
        if (section.axis === "z" && cutLinked()) commitRail();
        else postUi(cutMessage());
    });
}
$("cut-handle").addEventListener("keydown", (event) => {
    const section = effectiveSection();
    if (!section?.enabled) return;
    const [lo, hi] = cutRange(section.axis);
    if (section.axis === "z" && cutLinked() && !["Home", "End"].includes(event.key)) {
        const steps = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10 };
        if (!(event.key in steps)) return;
        event.preventDefault();
        railMove("top", shownLayer() + steps[event.key]);
        return;
    }
    const step = event.shiftKey ? 1 : Math.max((hi - lo) / 200, 0.01);
    const moves = { ArrowUp: step, ArrowRight: step, ArrowDown: -step, ArrowLeft: -step, PageUp: step * 10, PageDown: -step * 10 };
    let next;
    if (event.key in moves) next = section.position + moves[event.key];
    else if (event.key === "Home") next = lo;
    else if (event.key === "End") next = hi;
    else return;
    event.preventDefault();
    cutMove(next);
});
$("cut-axis").addEventListener("change", () => {
    const axis = $("cut-axis").value;
    const [lo, hi] = cutRange(axis);
    postUi(cutMessage({ axis, position: (lo + hi) / 2 }));
});
$("cut-keep").addEventListener("click", () => {
    const section = effectiveSection();
    postUi(cutMessage({ keep: section.keep === "above" ? "below" : "above" }));
});
$("cut-link").addEventListener("click", () => {
    const linked = $("cut-link").getAttribute("aria-pressed") === "true";
    postUi({ kind: "toolpath", syncSection: !linked });
});

// A rail value turns into a number field on click; Enter applies, Esc or leaving the field cancels.
function editValue(button, input, { value, apply }) {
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
            if (input.value.trim() !== "" && Number.isFinite(n)) apply(n);
        } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
            button.focus();
        }
    });
    input.addEventListener("blur", close);
}
editValue($("cut-value"), $("cut-input"), {
    value: () => {
        const section = effectiveSection();
        const [lo] = cutRange(section.axis);
        return fmt(section.axis === "z" ? section.position - lo : section.position, 3);
    },
    apply: (n) => {
        const section = effectiveSection();
        const [lo] = cutRange(section.axis);
        cutMove(section.axis === "z" ? lo + n : n);
    },
});
editValue($("layer-top"), $("layer-input"), {
    value: () => String(shownLayer() + 1),
    apply: (n) => railMove("top", Math.round(n) - 1),
});

// The legend starts folded where it would cover much of a small view.
let legendOpen = !window.matchMedia("(max-width: 720px), (max-height: 560px)").matches;
$("legend-toggle").prepend(icon("down"));
$("legend-toggle").addEventListener("click", () => {
    legendOpen = !legendOpen;
    renderLegend();
});

function renderLegend() {
    $("legend-toggle").setAttribute("aria-expanded", String(legendOpen));
    $("legend-body").hidden = !legendOpen;
    const tp = state.toolpath;
    const rows = tp.roles.map((r) => {
        const on = !tp.view.hidden.includes(r.role);
        const swatch = el("span", { class: "swatch" });
        swatch.style.background = colorCss(r.color);
        const button = el("button", { type: "button", "aria-pressed": String(on), title: `${on ? "Hide" : "Show"} ${roleName(r.role)}` },
            swatch, el("span", { text: roleName(r.role) }));
        button.addEventListener("click", () => {
            const hidden = new Set(state.toolpath.view.hidden);
            if (on) hidden.add(r.role);
            else hidden.delete(r.role);
            postUi({ kind: "toolpath", hidden: [...hidden] });
        });
        return el("li", {}, button);
    });
    const travelSwatch = el("span", { class: "swatch" });
    travelSwatch.style.background = `#${TRAVEL_COLOR.toString(16).padStart(6, "0")}`;
    travelSwatch.style.height = "3px";
    const travel = el("button", { type: "button", "aria-pressed": String(tp.view.travel), title: `${tp.view.travel ? "Hide" : "Show"} travel moves on the current layer` },
        travelSwatch, el("span", { text: "Travel" }));
    travel.addEventListener("click", () => postUi({ kind: "toolpath", travel: !state.toolpath.view.travel }));
    $("legend-list").replaceChildren(...rows, el("li", {}, travel));
    const notes = [];
    if (toolpathLinesOnlyLayers) notes.push(`Lowest ${toolpathLinesOnlyLayers} layer${toolpathLinesOnlyLayers === 1 ? "" : "s"} drawn as lines to bound memory.`);
    $("legend-note").textContent = notes.join(" ");
    $("legend-note").hidden = !notes.length;
}

// ---------- Measurement ----------

const MEASURE_COLOR = 0xd4580a;
const SEVERITY_COLORS = { info: 0x0969da, low: 0x0969da, medium: 0xcf222e, high: 0xcf222e };
const TOOL_PICKS = { distance: 2, angle: 3, circle: 1, thickness: 1, note: 1 };
const raycaster = new THREE.Raycaster();
let tool = null;
let picks = [];
let busy = false;

function clearGroup(group) {
    for (const child of [...group.children]) {
        group.remove(child);
        child.geometry.dispose();
        child.material.dispose();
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

// Overlays anchored in the part the section removes are hidden with it, so a view shows only what is
// measured at or below (or above) the cut.
const cutAway = (position) => sectionCutting && clipPlane.distanceToPoint(new THREE.Vector3(...position)) < -1e-3;

function renderOverlays() {
    clearGroup(overlayGroup);
    const items = [];
    for (const m of state?.measurements ?? []) {
        if (!m.visible || !m.overlay) continue;
        const { points, segments, anchor, text, labels = [] } = m.overlay;
        const shownLabels = labels.filter((l) => !cutAway(l.anchor));
        if (anchor ? cutAway(anchor) && !shownLabels.length : labels.length && !shownLabels.length) continue;
        if (segments?.length) overlayGroup.add(segmentsObject(points, segments, MEASURE_COLOR));
        // Endpoints only for short polylines; long loops would be a cloud of dots.
        if (points.length <= 8) overlayGroup.add(pointsObject(points, MEASURE_COLOR));
        if (anchor && !cutAway(anchor)) items.push({ position: new THREE.Vector3(...anchor), text: `${m.label ? `${m.label}: ` : ""}${text ?? m.summary}`, cls: "label" });
        for (const l of shownLabels) items.push({ position: new THREE.Vector3(...l.anchor), text: l.text, cls: "label" });
    }
    for (const a of state?.annotations ?? []) {
        if (!a.position || a.status !== "open" || cutAway(a.position)) continue;
        overlayGroup.add(pointsObject([a.position], SEVERITY_COLORS[a.severity] ?? 0x0969da, 11));
        const tag = a.kind === "finding" ? `${a.severity}: ` : "";
        items.push({ position: new THREE.Vector3(...a.position), text: `${tag}${a.text}`, cls: `label pin ${a.kind === "finding" ? a.severity : ""}` });
    }
    const host = $("labels");
    labelItems = items.map((item) => ({ ...item, node: el("div", { class: item.cls, text: item.text }) }));
    host.replaceChildren(...labelItems.map((item) => item.node));
    requestRender();
}

function project(position, cam, width, height) {
    const v = position.clone().project(cam);
    if (v.z < -1 || v.z > 1) return null;
    return [(v.x + 1) / 2 * width, (1 - v.y) / 2 * height];
}

// Moves a label box away from boxes already placed: pins downwards, measurement labels upwards.
function unstack(box, placed, down) {
    const hits = (b) => placed.some((p) => b.x < p.x + p.w && p.x < b.x + b.w && b.y < p.y + p.h && p.y < b.y + b.h);
    let dy = 0;
    for (let i = 0; hits({ ...box, y: box.y + dy }) && i < 20; i++) dy += (down ? 1 : -1) * (box.h + 2);
    placed.push({ ...box, y: box.y + dy });
    return dy;
}

function placeLabels() {
    const { clientWidth: w, clientHeight: h } = glCanvas;
    const placed = [];
    for (const item of labelItems) {
        const xy = overlayGroup.visible ? project(item.position, camera, w, h) : null;
        item.node.hidden = !xy;
        if (xy) {
            const { offsetWidth: bw, offsetHeight: bh } = item.node;
            const pin = item.cls.includes("pin");
            const dy = unstack({ x: xy[0] - bw / 2, y: xy[1] + (pin ? 0.4 : -1.3) * bh, w: bw, h: bh }, placed, pin);
            item.node.style.left = `${xy[0]}px`;
            item.node.style.top = `${xy[1] + dy}px`;
        }
    }
}

// First visible surface under the pointer, ignoring material removed by the section cut.
function pickSurface(event) {
    const rect = glCanvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const targets = [...layers.values()].filter((entry) => entry.layer.visible).map((entry) => entry.mesh);
    const section = effectiveSection();
    for (const hit of raycaster.intersectObjects(targets, false)) {
        if (section?.enabled && clipPlane.distanceToPoint(hit.point) < -1e-6) continue;
        const entry = [...layers.values()].find((e) => e.mesh === hit.object);
        let point = hit.point;
        // Hitting a face from inside means the ray entered material through the cut: the visible
        // surface is the section cap, so pick on the cut plane.
        if (section?.enabled && hit.face && hit.face.normal.dot(raycaster.ray.direction) > 0) {
            const onPlane = raycaster.ray.intersectPlane(clipPlane, new THREE.Vector3());
            if (onPlane) point = onPlane;
        }
        return { at: point.toArray().map((v) => Number(v.toFixed(4))), layer: entry.id };
    }
    return null;
}

function pointSpec(pick, snap = $("measure-snap").value) {
    return snap === "none" ? pick.at : { at: pick.at, snap, layer: pick.layer };
}

async function postAction(message) {
    const response = await postJson("ui", message);
    const body = response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) throw new Error(body?.error ?? `Request failed (${response.status})`);
    return body;
}

const TOOL_INFO = {
    distance: { name: "Distance", hint: ["Click the first point", "Click the second point"], snap: true },
    angle: { name: "Angle", hint: ["Click the first point", "Click the corner", "Click the third point"], snap: true },
    circle: { name: "Circle", hint: ["Click a hole or boss rim"], snap: false },
    thickness: { name: "Thickness", hint: ["Click a surface; the wall behind it is measured"], snap: true },
    note: { name: "Note", hint: ["Click where the note belongs"], snap: false },
};

function renderToolStrip() {
    const strip = $("tool-strip");
    strip.hidden = !tool;
    $("viewport").classList.toggle("tool-active", Boolean(tool));
    if (!tool) return;
    const info = TOOL_INFO[tool];
    $("tool-name").textContent = info.name;
    let hint = info.hint[Math.min(picks.length, info.hint.length - 1)];
    if (tool === "circle" && effectiveSection()?.enabled) hint += " on the cut";
    $("tool-hint").textContent = `${hint}.`;
    $("snap-field").hidden = !info.snap;
}

function setTool(next) {
    tool = tool === next ? null : next;
    picks = [];
    clearGroup(pendingGroup);
    closeComposer();
    for (const button of document.querySelectorAll("[data-tool]")) button.setAttribute("aria-pressed", String(button.dataset.tool === tool));
    $("viewport").classList.toggle("picking", Boolean(tool));
    renderToolStrip();
    requestRender();
}

$("tool-cancel").addEventListener("click", () => setTool(null));

let toastTimer;
function showToast(text, isError = false) {
    const toast = $("toast");
    clearTimeout(toastTimer);
    toast.hidden = !text;
    toast.textContent = text || "";
    toast.classList.toggle("error", isError);
    if (text) toastTimer = setTimeout(() => { toast.hidden = true; }, isError ? 10000 : 5000);
}

async function submit(message, done) {
    if (busy) return;
    busy = true;
    if (message.kind === "measure") showToast(`Measuring ${TOOL_INFO[message.input.kind]?.name.toLowerCase() ?? message.input.kind}…`);
    try {
        const result = await postAction(message);
        showToast(result?.headline ?? result?.summary ?? "");
        if (message.kind === "measure" && result?.id) expanded.add(result.id);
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
        const section = effectiveSection();
        input = { kind: "circle", at: { at: picks[0].at, layer: picks[0].layer } };
        if (section?.enabled) input.section = { axis: section.axis, position: section.position };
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

// ---------- Note composer ----------

let composing = null; // { at } or { measurementId }

function openComposer(target) {
    composing = target;
    const box = $("composer");
    const measurement = target.measurementId ? state.measurements.find((m) => m.id === target.measurementId) : null;
    $("composer-title").textContent = measurement
        ? `Note on ${measurement.label || measurement.headline}`
        : `Note at ${target.at.map((v) => fmt(v, 1)).join(", ")}`;
    $("note-text").value = "";
    $("note-severity").value = "";
    box.hidden = false;
    // Place it beside the pin (or the measurement's label), inside the view.
    const view = $("viewport").getBoundingClientRect();
    let xy = target.screen;
    const anchor = measurement?.overlay?.anchor;
    if (!xy && anchor) xy = project(new THREE.Vector3(...anchor), camera, glCanvas.clientWidth, glCanvas.clientHeight);
    if (!xy) xy = [view.width / 2, 60];
    const w = box.offsetWidth;
    const h = box.offsetHeight;
    box.style.left = `${Math.min(view.width - w - 76, Math.max(10, xy[0] + 14))}px`;
    box.style.top = `${Math.min(view.height - h - 10, Math.max(10, xy[1] - h / 2))}px`;
    $("note-text").focus();
}

function closeComposer() {
    if ($("composer").hidden) return;
    $("composer").hidden = true;
    composing = null;
    clearGroup(pendingGroup);
    requestRender();
}

$("composer-cancel").addEventListener("click", () => closeComposer());
$("composer").addEventListener("submit", (event) => {
    event.preventDefault();
    const text = $("note-text").value.trim();
    if (!text) {
        $("note-text").focus();
        showToast("Write the note first", true);
        return;
    }
    const severity = $("note-severity").value;
    const input = { text, ...(severity ? { severity } : {}) };
    if (composing?.measurementId) input.measurementId = composing.measurementId;
    else input.at = composing.at;
    const target = composing;
    submit({ kind: "annotate", input }, () => {
        if (target.measurementId) expanded.add(target.measurementId);
        closeComposer();
        showToast(severity ? `${titleCase(severity)} finding added` : "Note added");
    });
});
$("note-text").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) $("composer").requestSubmit();
});

// ---------- Picking ----------

let pointerDown = null;
glCanvas.addEventListener("pointerdown", (event) => {
    pointerDown = { x: event.clientX, y: event.clientY };
});
glCanvas.addEventListener("pointerup", (event) => {
    // A click, not an orbit drag.
    if (!tool || !pointerDown || event.button !== 0 || Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y) > 4) return;
    const pick = pickSurface(event);
    if (!pick) return;
    const rect = glCanvas.getBoundingClientRect();
    pick.screen = [event.clientX - rect.left, event.clientY - rect.top];
    picks.push(pick);
    clearGroup(pendingGroup);
    pendingGroup.add(pointsObject(picks.map((p) => p.at), MEASURE_COLOR, 9));
    if (picks.length > 1) pendingGroup.add(segmentsObject(picks.map((p) => p.at), picks.slice(1).map((_, i) => [i, i + 1]), MEASURE_COLOR));
    requestRender();
    renderToolStrip();
    if (picks.length >= TOOL_PICKS[tool]) finishPicks();
});

const typing = (target) => /^(INPUT|SELECT|TEXTAREA)$/.test(target?.tagName ?? "") || target?.isContentEditable;
window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
        if (!$("composer").hidden) closeComposer();
        else if (tool) setTool(null);
        else if (document.body.classList.contains("drawer-open")) setDrawer(false);
        return;
    }
    if (typing(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "f" || event.key === "F") setView(currentPreset, { refitOnly: true });
    else if (state?.toolpath?.view.visible && (event.key === "PageUp" || event.key === "PageDown") && !event.target.closest?.("[role=slider]")) {
        event.preventDefault();
        railMove("top", shownLayer() + (event.key === "PageUp" ? 1 : -1));
    }
});
for (const button of document.querySelectorAll("[data-tool]")) button.addEventListener("click", () => setTool(button.dataset.tool));

// ---------- Review list ----------

const MEASURE_NAMES = { distance: "Distance", point_plane: "Point to plane", clearance: "Clearance", angle: "Angle", circle: "Circle", extents: "Size, volume and mass", thickness: "Thickness", min_wall: "Thinnest wall" };

// Frames the camera on a measurement's overlay or a pin, keeping the current viewing direction.
function focusOn(points) {
    if (!points?.length) return;
    const box = new THREE.Box3();
    for (const p of points) box.expandByPoint(new THREE.Vector3(...p));
    const size = box.getSize(new THREE.Vector3()).length();
    const scene = visibleBounds().getSize(new THREE.Vector3()).length() || 50;
    box.expandByScalar(Math.max(size * 0.6, scene * 0.08, 1));
    const direction = camera.position.clone().sub(controls.target);
    const center = frame(camera, direction, box, camera.aspect || 1);
    if (center) controls.target.copy(center);
    controls.update();
    requestRender();
}

function noteLine(a) {
    const sev = a.kind === "finding" ? a.severity : "note";
    const actions = el("span", { class: "row-actions" });
    if (a.kind === "finding" && a.status === "open") {
        actions.append(iconButton("check", "Mark resolved", () => submit({ kind: "annotate", input: { id: a.id, status: "resolved" } })));
    }
    actions.append(iconButton("trash", "Delete note", () => submit({ kind: "annotate", input: { remove: a.id } })));
    return el("div", { class: "note-line", title: `${a.id}, ${a.createdBy}` },
        el("span", { class: `sev ${sev}${a.status !== "open" ? " resolved" : ""}`, text: a.status === "open" ? sev : `${sev}, ${a.status}` }),
        el("span", { class: "note-text", text: a.text, style: "flex:1;min-width:0;word-break:break-word" }), actions);
}

function renderReview() {
    const measurements = state?.measurements ?? [];
    const annotations = state?.annotations ?? [];
    const total = measurements.length + annotations.length;
    $("review-count").textContent = total ? String(total) : "";
    const byMeasurement = new Map();
    const loose = [];
    for (const a of annotations) {
        if (a.measurementId && measurements.some((m) => m.id === a.measurementId)) {
            if (!byMeasurement.has(a.measurementId)) byMeasurement.set(a.measurementId, []);
            byMeasurement.get(a.measurementId).push(a);
        } else loose.push(a);
    }
    const hasMesh = Boolean(state?.layers.length);
    $("review-empty").hidden = total > 0;
    if (!total) {
        $("review-empty").replaceChildren(
            el("h2", { text: hasMesh ? "No measurements yet" : "Nothing to review yet" }),
            el("p", { text: hasMesh ? "Measure the model, then note what needs attention:" : "Load a model, then:" }),
            el("ol", {},
                el("li", { text: "Pick Distance, Angle, Circle or Thickness in the toolbar and click the model. Snap picks vertices, edges or faces." }),
                el("li", { text: "Select a mesh under Scene to find its thinnest wall or its size, volume and mass." }),
                el("li", { text: "Use Note to pin a finding, or Add note on a measurement here." })));
    }
    const rows = measurements.map((m) => {
        const open = expanded.has(m.id);
        const what = el("button", { type: "button", class: "what", "aria-expanded": String(open), title: open ? "Hide details" : "Show details" },
            el("span", { class: "value", text: m.headline ?? m.summary }),
            el("span", { class: "kind", text: [m.label, MEASURE_NAMES[m.kind] ?? m.kind].filter(Boolean).join(" · ") }));
        what.addEventListener("click", () => {
            if (expanded.has(m.id)) expanded.delete(m.id);
            else expanded.add(m.id);
            renderReview();
        });
        const actions = el("span", { class: "row-actions" },
            iconButton("focus", "Focus the view on this", () => focusOn(m.overlay?.points?.length ? m.overlay.points : m.overlay?.anchor ? [m.overlay.anchor] : null), m.overlay ? {} : { disabled: "" }),
            iconButton(m.visible ? "eye" : "eyeOff", m.visible ? "Hide in the view" : "Show in the view", () => submit({ kind: "measurement", id: m.id, visible: !m.visible })),
            iconButton("addNote", "Add note", () => {
                if (narrow.matches) setDrawer(false);
                openComposer({ measurementId: m.id });
            }),
            iconButton("trash", "Delete measurement", () => submit({ kind: "annotate", input: { remove: m.id } })));
        const notes = byMeasurement.get(m.id) ?? [];
        return el("li", { class: `review-row${m.visible ? "" : " dim"}` },
            el("div", { class: "review-main" }, what, actions),
            notes.length ? el("div", { class: "linked" }, ...notes.map(noteLine)) : "",
            open ? el("p", { class: "details", text: `${m.summary} (${m.id}, ${m.createdBy})` }) : "");
    });
    for (const a of loose) {
        const actions = el("span", { class: "row-actions" });
        if (a.position) actions.append(iconButton("focus", "Focus the view on this", () => focusOn([a.position])));
        const line = noteLine(a);
        line.querySelector(".row-actions").prepend(...actions.childNodes);
        rows.push(el("li", { class: "review-row" }, line));
    }
    $("review-list").replaceChildren(...rows);
    $("save-review").disabled = !hasMesh;
    $("measure-clear").hidden = !measurements.length;
}

// Clearing removes every measurement, so the first click asks and a second click within a few seconds clears.
let clearTimer;
function disarmClear() {
    clearTimeout(clearTimer);
    const button = $("measure-clear");
    button.classList.remove("armed");
    button.textContent = "Clear measurements…";
}
$("measure-clear").addEventListener("click", () => {
    const button = $("measure-clear");
    if (!button.classList.contains("armed")) {
        const n = state?.measurements?.length ?? 0;
        button.classList.add("armed");
        button.textContent = `Clear all ${n} measurement${n === 1 ? "" : "s"}?`;
        clearTimer = setTimeout(disarmClear, 4000);
        return;
    }
    disarmClear();
    submit({ kind: "clear_measurements" });
});
$("measure-clear").addEventListener("blur", disarmClear);
$("save-review").addEventListener("click", async () => {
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
    ctx.font = `${fontSize}px ${cssVar("--font-mono", "ui-monospace, SFMono-Regular, monospace")}`;
    ctx.textBaseline = "middle";
    const placed = [];
    for (const item of labelItems) {
        const xy = project(item.position, cam, width, height);
        if (!xy) continue;
        const text = item.text.length > 60 ? `${item.text.slice(0, 57)}...` : item.text;
        const w = ctx.measureText(text).width + 10;
        const h = fontSize + 6;
        const x = Math.min(width - w - 2, Math.max(2, xy[0] - w / 2));
        // Pins label below their point, measurements above, so a finding on a measurement doesn't hide it.
        const pin = item.cls.includes("pin");
        const y0 = pin ? Math.min(height - h - 2, xy[1] + 8) : Math.max(2, xy[1] - h - 6);
        const y = y0 + unstack({ x, y: y0, w, h }, placed, pin);
        ctx.fillStyle = themeColor("--background-color-default", "#ffffff");
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = item.cls.includes("pin") ? "#0969da" : "#d4580a";
        ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
        ctx.fillStyle = themeColor("--text-color-default", "#1f2328");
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
    const viewAspect = camera.aspect || 1;
    const aspect = width / height;
    shotCamera.aspect = aspect;
    if (request.preset && Object.hasOwn(PRESETS, request.preset)) {
        // A preset capture uses its own camera, framed for the screenshot's aspect ratio; the view the
        // maintainer sees is not moved.
        frame(shotCamera, new THREE.Vector3(...PRESETS[request.preset]), visibleBounds(), aspect);
    } else if (aspect < viewAspect) {
        // Keep the horizontal extent the maintainer sees by backing away from the target.
        const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
        const factor = (tanV * viewAspect) / (tanV * aspect);
        const offset = shotCamera.position.clone().sub(controls.target).multiplyScalar(factor);
        shotCamera.position.copy(controls.target).add(offset);
        shotCamera.far = camera.far + offset.length();
    }
    shotCamera.updateProjectionMatrix();

    const savedRatio = renderer.getPixelRatio();
    const savedSize = renderer.getSize(new THREE.Vector2());
    const output = document.createElement("canvas");
    output.width = width;
    output.height = height;
    const ctx = output.getContext("2d");
    if (!ctx) throw new Error(`This view could not create a 2D canvas (${width}x${height}) to compose the capture`);
    ctx.fillStyle = themeColor("--background-color-default", "#ffffff");
    ctx.fillRect(0, 0, width, height);
    const overlays = request.overlays !== false;
    try {
        overlayGroup.visible = overlays;
        pendingGroup.visible = false;
        renderer.setPixelRatio(1);
        renderer.setSize(width, height, false);
        renderer.render(scene, shotCamera);
        ctx.drawImage(glCanvas, 0, 0, width, height);
    } finally {
        overlayGroup.visible = true;
        pendingGroup.visible = true;
        renderer.setPixelRatio(savedRatio);
        renderer.setSize(savedSize.x, savedSize.y, false);
        render();
    }
    if (overlays) drawLabels(ctx, shotCamera, width, height);

    if (request.caption?.length) {
        const fontSize = Math.max(12, Math.round(width / 85));
        const lineHeight = Math.round(fontSize * 1.35);
        ctx.font = `${fontSize}px ${cssVar("--font-sans", "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif")}`;
        const lines = request.caption.flatMap((text) => wrap(ctx, text, width - 24));
        const band = lines.length * lineHeight + 14;
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = themeColor("--background-color-default", "#ffffff");
        ctx.fillRect(0, height - band, width, band);
        ctx.globalAlpha = 1;
        ctx.fillStyle = themeColor("--text-color-default", "#1f2328");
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
            enqueue(() => (latestState === message.state ? applyState(message.state) : undefined));
        }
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
const themeObserver = new MutationObserver(() => {
    clearTimeout(themeTimer);
    themeTimer = setTimeout(() => {
        applyTheme();
        reportClient();
    }, 100);
});
themeObserver.observe(document.documentElement, { attributes: true });
themeObserver.observe(document.body, { attributes: true });
themeObserver.observe(document.head, { childList: true });
document.addEventListener("visibilitychange", reportClient);

connect();
reportClient();
setTimeout(reportClient, 1500);
requestRender();
