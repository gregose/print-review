// SPDX-License-Identifier: AGPL-3.0-or-later
// Print review canvas viewer. Renders the scene described by the extension's state
// stream, mirrors panel controls back to the extension, and answers screenshot requests.

import * as THREE from "three";
import { OrbitControls } from "./vendor/three/OrbitControls.js";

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
    if (state?.toolpath) {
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
        entry.material.clippingPlanes = enabled ? [clipPlane] : [];
        entry.material.needsUpdate = true;
        const capped = enabled && layer.visible && !layer.wireframe && layer.opacity >= 1;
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
        const key = enabled ? `${section.axis}:${section.position}` : "";
        if (entry.outlineKey !== key) {
            entry.outlineKey = key;
            entry.outline.geometry.dispose();
            const geometry = new THREE.BufferGeometry();
            if (enabled) geometry.setAttribute("position", new THREE.BufferAttribute(cutSegments(entry.positions, AXIS_INDEX[section.axis], section.position), 3));
            entry.outline.geometry = geometry;
        }
        entry.outline.visible = enabled && layer.visible;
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

// Served per layer: x0 y0 z0 x1 y1 z1 (model coordinates), width, role + 32 * kind.
const SEGMENT_FLOATS = 8;
const EXTRUDE = 1;
const TRAVEL_COLOR = 0x3b6fd8;
// Layer data kept for quick stepping back and forth; older layers are dropped first.
const TOOLPATH_CACHE_FLOATS = 32e6;
const toolpathGroup = new THREE.Group();
scene.add(toolpathGroup);
const toolpathData = new Map(); // `${id}:${layer}` -> Float32Array, least recently used first
let toolpathCacheFloats = 0;
const toolpathShown = new Map(); // layer index -> { key, group }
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

// Extrusions are flat ribbons of the line width at the nozzle height (top of the bead), plus a centre
// line so they stay visible edge-on. Layers below the current one are dimmed. Travel is a thin line.
function buildToolpathLayer(data, tp, { current, hidden, travel }) {
    const colors = new Map(tp.roles.map((r) => [r.index, srgb(r.color).multiplyScalar(current ? 1 : 0.45)]));
    const fallback = srgb([0.6, 0.6, 0.6]);
    let quads = 0;
    let travels = 0;
    for (let o = 0; o < data.length; o += SEGMENT_FLOATS) {
        const code = data[o + 7];
        const kind = Math.floor(code / 32);
        if (kind === EXTRUDE) {
            if (!hidden.has(code % 32)) quads++;
        } else if (travel) travels++;
    }
    const pos = new Float32Array(quads * 12);
    const col = new Float32Array(quads * 12);
    const index = new Uint32Array(quads * 6);
    const linePos = new Float32Array(quads * 6);
    const lineCol = new Float32Array(quads * 6);
    const travelPos = new Float32Array(travels * 6);
    let q = 0;
    let t = 0;
    for (let o = 0; o < data.length; o += SEGMENT_FLOATS) {
        const code = data[o + 7];
        const kind = Math.floor(code / 32);
        const role = code % 32;
        const x0 = data[o], y0 = data[o + 1], z0 = data[o + 2], x1 = data[o + 3], y1 = data[o + 4], z1 = data[o + 5];
        if (kind !== EXTRUDE) {
            if (travel) {
                travelPos.set([x0, y0, z0, x1, y1, z1], t * 6);
                t++;
            }
            continue;
        }
        if (hidden.has(role)) continue;
        const w = (data[o + 6] || 0.4) / 2;
        const dx = x1 - x0, dy = y1 - y0;
        const len = Math.hypot(dx, dy) || 1;
        const nx = (-dy / len) * w, ny = (dx / len) * w;
        const v = q * 12;
        pos.set([x0 + nx, y0 + ny, z0, x0 - nx, y0 - ny, z0, x1 - nx, y1 - ny, z1, x1 + nx, y1 + ny, z1], v);
        const c = colors.get(role) ?? fallback;
        for (let k = 0; k < 4; k++) col.set([c.r, c.g, c.b], v + k * 3);
        const base = q * 4;
        index.set([base, base + 1, base + 2, base, base + 2, base + 3], q * 6);
        linePos.set([x0, y0, z0, x1, y1, z1], q * 6);
        lineCol.set([c.r, c.g, c.b, c.r, c.g, c.b], q * 6);
        q++;
    }
    const group = new THREE.Group();
    if (quads) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(pos, 3));
        geometry.setAttribute("color", new THREE.BufferAttribute(col, 3));
        geometry.setIndex(new THREE.BufferAttribute(index, 1));
        const ribbons = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
            vertexColors: true, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
        }));
        ribbons.renderOrder = 30;
        const lineGeometry = new THREE.BufferGeometry();
        lineGeometry.setAttribute("position", new THREE.BufferAttribute(linePos, 3));
        lineGeometry.setAttribute("color", new THREE.BufferAttribute(lineCol, 3));
        const lines = new THREE.LineSegments(lineGeometry, new THREE.LineBasicMaterial({ vertexColors: true }));
        lines.renderOrder = 31;
        group.add(ribbons, lines);
    }
    if (travels) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(travelPos, 3));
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
    const from = Math.max(0, layer - tp.view.below);
    const wanted = new Map();
    // Travel only on the current layer, so a window stays readable.
    for (let i = from; i <= layer; i++) wanted.set(i, `${i === layer}|${tp.view.hidden.join()}|${tp.view.travel && i === layer}`);
    for (const [i, entry] of toolpathShown) {
        if (wanted.get(i) !== entry.key) {
            disposeToolpathLayer(entry);
            toolpathShown.delete(i);
        }
    }
    const missing = [...wanted.keys()].filter((i) => !toolpathShown.has(i));
    for (let b = 0; b < missing.length; b += 8) {
        const batch = missing.slice(b, b + 8);
        const datas = await Promise.all(batch.map((i) => fetchToolpathLayer(tp, i)));
        if (tp.id !== toolpathId) return;
        batch.forEach((i, n) => {
            const group = buildToolpathLayer(datas[n], tp, { current: i === layer, hidden, travel: tp.view.travel && i === layer });
            toolpathGroup.add(group);
            toolpathShown.set(i, { key: wanted.get(i), group });
        });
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

function renderPanels() {
    $("title").textContent = state.title;
    const badge = $("badge");
    if (state.diff?.mode === "report") badge.textContent = `Diff report status: ${state.diff.report.status ?? "(none)"}`;
    else if (state.diff?.mode === "visual") badge.textContent = "Visual overlay - not a verdict";
    else badge.textContent = `${state.layers.length} layer${state.layers.length === 1 ? "" : "s"}`;

    const list = $("layers");
    list.replaceChildren(...state.layers.map((layer) => {
        const box = el("input", { type: "checkbox" });
        box.checked = layer.visible;
        box.addEventListener("change", () => postUi({ kind: "layer", id: layer.id, visible: box.checked }));
        const swatch = el("span", { class: "swatch" });
        swatch.style.background = `#${srgb(layer.color).getHexString(THREE.SRGBColorSpace)}`;
        if (layer.opacity < 1 || layer.wireframe) swatch.style.opacity = "0.5";
        const { size } = layer.info.boundsMm;
        const source = layer.info.source;
        const details = [
            `${layer.role}, ${layer.info.format}, ${layer.info.triangles.toLocaleString()} triangles`,
            `size ${size.map((v) => fmt(v)).join(" x ")} mm`,
            `min ${layer.info.boundsMm.min.map((v) => fmt(v)).join(", ")}`,
        ];
        if (source.commit) details.push(`git ${source.commit.slice(0, 12)}`);
        if (source.sha256Match !== undefined) details.push(source.sha256Match ? "sha256 matches the pin manifest" : "sha256 DOES NOT match the pin manifest");
        return el("li", {},
            el("label", {}, box, swatch, el("span", { text: layer.label })),
            ...details.map((line) => el("div", { class: "meta muted", text: line })));
    }));
    if (state.bounds) {
        const size = state.bounds.max.map((v, k) => v - state.bounds.min[k]);
        $("scene-bounds").textContent = `Scene ${size.map((v) => fmt(v)).join(" x ")} mm, `
            + `z ${fmt(state.bounds.min[2])} to ${fmt(state.bounds.max[2])}`;
    } else {
        $("scene-bounds").textContent = state.layers.length || state.toolpath ? "" : "No meshes loaded. Use the load or diff action.";
    }
    renderToolpathPanel();
    renderDiff();
    renderSectionControls();
    renderMeasurePanel();
}

function renderDiff() {
    const panel = $("diff");
    const diff = state.diff;
    panel.hidden = !diff;
    if (!diff) return;
    $("diff-title").textContent = diff.mode === "report" ? "Diff report" : "Visual overlay";
    $("diff-notice").textContent = diff.notice;
    const rows = [];
    const add = (term, value, cls) => rows.push(el("dt", { text: term }), el("dd", cls ? { class: cls, text: value } : { text: value }));
    if (diff.mode === "report") {
        const report = diff.report;
        add("status", String(report.status ?? "(missing)"), "status");
        if (report.reason !== undefined) add("reason", String(report.reason));
        for (const [key, value] of Object.entries(report.volumes_mm3 ?? {})) add(`${key} (mm3)`, fmt(value, 4));
        for (const key of ["tolerance_mm3", "byte_identical", "net_boolean_volume_delta_mm3", "raw_signed_volume_delta_mm3", "delta_disagreement_mm3", "surface_area_delta_mm2"]) {
            if (report[key] !== undefined) add(key, typeof report[key] === "number" ? fmt(report[key], 4) : String(report[key]));
        }
        if (report.diagnostic_bounds_mm) add("diagnostic_bounds_mm", JSON.stringify(report.diagnostic_bounds_mm));
        if (report.topology_note) add("topology_note", String(report.topology_note));
        add("difference files", diff.differenceFiles.length ? diff.differenceFiles.join(", ") : "(none written)");
        for (const role of ["baseline", "candidate"]) {
            const check = diff.inputHashCheck[role];
            add(`${role} sha256 vs report`, check, check === "MISMATCH" ? "mismatch" : undefined);
        }
    }
    $("diff-report").replaceChildren(...rows);
}

function sectionRange(axis) {
    const k = AXIS_INDEX[axis];
    return state?.bounds ? [state.bounds.min[k], state.bounds.max[k]] : [0, 1];
}

function renderSectionControls() {
    const section = effectiveSection() ?? { enabled: false, axis: "z", keep: "below", position: null };
    const [lo, hi] = sectionRange(section.axis);
    const position = section.position ?? (lo + hi) / 2;
    const disabled = !state?.layers.length;
    for (const id of ["section-enabled", "section-axis", "section-keep", "section-slider", "section-position", "section-height"]) $(id).disabled = disabled;
    $("section-enabled").checked = Boolean(section.enabled);
    $("section-axis").value = section.axis;
    $("section-keep").value = section.keep;
    const slider = $("section-slider");
    slider.min = String(lo);
    slider.max = String(hi);
    slider.step = String(Math.max((hi - lo) / 2000, 0.001));
    if (document.activeElement !== slider) slider.value = String(position);
    $("position-label").textContent = `${section.axis.toUpperCase()} export (mm)`;
    if (document.activeElement !== $("section-position")) $("section-position").value = fmt(position, 3);
    if (document.activeElement !== $("section-height")) $("section-height").value = fmt(position - lo, 3);
}

function postJson(route, body) {
    return fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

function postUi(message) {
    postJson("ui", { ...message, view: viewId }).catch(() => showMessage("Lost connection to the extension", true));
}

function sectionFromControls(overrides = {}) {
    const axis = overrides.axis ?? $("section-axis").value;
    const [lo, hi] = sectionRange(axis);
    let position = overrides.position ?? Number($("section-slider").value);
    if (!Number.isFinite(position)) position = (lo + hi) / 2;
    return {
        kind: "section",
        enabled: overrides.enabled ?? $("section-enabled").checked,
        axis,
        keep: $("section-keep").value,
        position: Math.min(hi, Math.max(lo, position)),
    };
}

function previewSection(message) {
    localSection = { enabled: message.enabled, axis: message.axis, keep: message.keep, position: message.position };
    applySection();
    renderSectionControls();
}

$("section-slider").addEventListener("input", () => previewSection(sectionFromControls({ enabled: true })));
$("section-slider").addEventListener("change", () => postUi(sectionFromControls({ enabled: true })));
$("section-enabled").addEventListener("change", () => postUi(sectionFromControls()));
$("section-keep").addEventListener("change", () => postUi(sectionFromControls()));
$("section-axis").addEventListener("change", () => {
    const [lo, hi] = sectionRange($("section-axis").value);
    postUi(sectionFromControls({ position: (lo + hi) / 2 }));
});
$("section-position").addEventListener("change", (event) => {
    postUi(sectionFromControls({ enabled: true, position: Number(event.target.value) }));
});
$("section-height").addEventListener("change", (event) => {
    const [lo] = sectionRange($("section-axis").value);
    postUi(sectionFromControls({ enabled: true, position: lo + Number(event.target.value) }));
});

for (const button of document.querySelectorAll("[data-camera]")) {
    button.addEventListener("click", () => {
        const preset = button.dataset.camera;
        if (preset === "fit") {
            setView(currentPreset, { refitOnly: true });
            return;
        }
        setView(preset);
        postUi({ kind: "camera", preset });
    });
}

// ---------- Toolpath panel ----------

function shownLayer() {
    return localToolpathLayer ?? state?.toolpath?.view.layer ?? 0;
}

function renderToolpathPanel() {
    const tp = state?.toolpath;
    $("toolpath-panel").hidden = !tp;
    if (!tp) return;
    const n = tp.layers.length;
    const layer = shownLayer();
    const [bedZ, height, topZ, moves] = tp.layers[layer];
    $("tp-label").textContent = `${tp.label}${tp.frame === "bed" ? " (bed coordinates; no placement)" : ""}`;
    const slider = $("tp-slider");
    slider.max = String(n - 1);
    if (document.activeElement !== slider) slider.value = String(layer);
    if (document.activeElement !== $("tp-layer")) $("tp-layer").value = String(layer + 1);
    $("tp-layer").max = String(n);
    if (document.activeElement !== $("tp-z")) $("tp-z").value = fmt(bedZ, 3);
    if (document.activeElement !== $("tp-below")) $("tp-below").value = String(tp.view.below);
    $("tp-travel").checked = tp.view.travel;
    $("tp-sync").checked = tp.view.syncSection;
    $("tp-info").textContent = `Layer ${layer + 1} of ${n}, print Z ${fmt(bedZ, 3)} mm, height ${fmt(height, 3)} mm`
        + `${tp.frame === "model" && Math.abs(topZ - bedZ) > 1e-6 ? `, model z ${fmt(topZ, 3)} mm` : ""}, ${moves.toLocaleString()} extrusion moves`;
    $("tp-roles").replaceChildren(...tp.roles.map((r) => {
        const box = el("input", { type: "checkbox" });
        box.checked = !tp.view.hidden.includes(r.role);
        box.addEventListener("change", () => {
            const hidden = new Set(state.toolpath.view.hidden);
            if (box.checked) hidden.delete(r.role);
            else hidden.add(r.role);
            postUi({ kind: "toolpath", hidden: [...hidden] });
        });
        const swatch = el("span", { class: "swatch" });
        swatch.style.background = `#${srgb(r.color).getHexString(THREE.SRGBColorSpace)}`;
        return el("li", {}, el("label", {}, box, swatch, el("span", { text: r.role.replaceAll("_", " ") })));
    }));
}

function gotoToolpathLayer(layer) {
    const tp = state?.toolpath;
    if (!tp) return;
    const next = Math.max(0, Math.min(tp.layers.length - 1, layer));
    postUi({ kind: "toolpath", layer: next });
}

$("tp-slider").addEventListener("input", (event) => {
    if (!state?.toolpath) return;
    localToolpathLayer = Number(event.target.value);
    renderToolpathPanel();
    enqueue(() => applyToolpath(state.toolpath));
});
$("tp-slider").addEventListener("change", (event) => gotoToolpathLayer(Number(event.target.value)));
$("tp-prev").addEventListener("click", () => gotoToolpathLayer(shownLayer() - 1));
$("tp-next").addEventListener("click", () => gotoToolpathLayer(shownLayer() + 1));
$("tp-layer").addEventListener("change", (event) => gotoToolpathLayer(Number(event.target.value) - 1));
$("tp-z").addEventListener("change", (event) => {
    const tp = state?.toolpath;
    const z = Number(event.target.value);
    if (!tp || !Number.isFinite(z)) return;
    const index = tp.layers.findIndex(([bedZ]) => bedZ >= z - 1e-6);
    gotoToolpathLayer(index < 0 ? tp.layers.length - 1 : index);
});
$("tp-below").addEventListener("change", (event) => {
    const below = Math.max(0, Math.min(200, Math.round(Number(event.target.value)) || 0));
    postUi({ kind: "toolpath", below });
});
$("tp-travel").addEventListener("change", (event) => postUi({ kind: "toolpath", travel: event.target.checked }));
$("tp-sync").addEventListener("change", (event) => postUi({ kind: "toolpath", syncSection: event.target.checked }));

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

function setTool(next) {
    tool = tool === next ? null : next;
    picks = [];
    clearGroup(pendingGroup);
    for (const button of document.querySelectorAll("[data-tool]")) button.setAttribute("aria-pressed", String(button.dataset.tool === tool));
    $("viewport").classList.toggle("picking", Boolean(tool));
    $("measure-hint").textContent = tool
        ? `${tool}: click ${TOOL_PICKS[tool]} point${TOOL_PICKS[tool] === 1 ? "" : "s"} on the model. Esc cancels.`
        : "Pick a tool, then click the model. Esc cancels. Values are in mm, export coordinates.";
    requestRender();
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

async function submit(message, done) {
    if (busy) return;
    busy = true;
    const out = $("measure-result");
    out.classList.remove("error");
    out.textContent = message.kind === "measure" ? `Measuring ${message.input.kind}...` : "";
    try {
        const result = await postAction(message);
        out.textContent = result?.summary ?? "";
        done?.();
    } catch (error) {
        out.textContent = String(error.message ?? error);
        out.classList.add("error");
    } finally {
        busy = false;
    }
}

function finishPicks() {
    const current = tool;
    const snap = $("measure-snap").value;
    let message;
    if (current === "distance") message = { kind: "measure", input: { kind: "distance", from: pointSpec(picks[0]), to: pointSpec(picks[1]) } };
    else if (current === "angle") message = { kind: "measure", input: { kind: "angle", points: picks.map((p) => pointSpec(p)) } };
    else if (current === "thickness") message = { kind: "measure", input: { kind: "thickness", at: pointSpec(picks[0], snap === "auto" || snap === "none" ? "face" : snap) } };
    else if (current === "circle") {
        const section = effectiveSection();
        const input = { kind: "circle", at: { at: picks[0].at, layer: picks[0].layer } };
        if (section?.enabled) input.section = { axis: section.axis, position: section.position };
        message = { kind: "measure", input };
    } else if (current === "note") {
        const text = $("note-text").value.trim();
        if (!text) {
            $("measure-result").textContent = "Type the note text first";
            $("measure-result").classList.add("error");
            picks = [];
            clearGroup(pendingGroup);
            return;
        }
        const severity = $("note-severity").value;
        message = { kind: "annotate", input: { text, at: picks[0].at, ...(severity ? { severity } : {}) } };
    }
    picks = [];
    submit(message, () => {
        clearGroup(pendingGroup);
        if (current === "note") $("note-text").value = "";
        requestRender();
    });
}

let pointerDown = null;
glCanvas.addEventListener("pointerdown", (event) => {
    pointerDown = { x: event.clientX, y: event.clientY };
});
glCanvas.addEventListener("pointerup", (event) => {
    // A click, not an orbit drag.
    if (!tool || !pointerDown || event.button !== 0 || Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y) > 4) return;
    const pick = pickSurface(event);
    if (!pick) return;
    picks.push(pick);
    clearGroup(pendingGroup);
    pendingGroup.add(pointsObject(picks.map((p) => p.at), MEASURE_COLOR, 9));
    if (picks.length > 1) pendingGroup.add(segmentsObject(picks.map((p) => p.at), picks.slice(1).map((_, i) => [i, i + 1]), MEASURE_COLOR));
    requestRender();
    if (picks.length >= TOOL_PICKS[tool]) finishPicks();
});
window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && tool) setTool(null);
});
for (const button of document.querySelectorAll("[data-tool]")) button.addEventListener("click", () => setTool(button.dataset.tool));
$("measure-minwall").addEventListener("click", () => {
    const visible = state?.layers.filter((l) => l.visible) ?? [];
    if (visible.length !== 1) {
        $("measure-result").textContent = "Min wall needs exactly one visible layer";
        $("measure-result").classList.add("error");
        return;
    }
    submit({ kind: "measure", input: { kind: "min_wall", layer: visible[0].id } });
});
$("measure-extents").addEventListener("click", () => submit({ kind: "measure", input: { kind: "extents" } }));
$("measure-clear").addEventListener("click", () => submit({ kind: "clear_measurements" }));

function renderMeasurePanel() {
    const disabled = !state?.layers.length;
    for (const node of document.querySelectorAll("#measure-panel button, #measure-panel select, #measure-panel input")) node.disabled = disabled;
    if (disabled && tool) setTool(null);
    $("measurements").replaceChildren(...(state?.measurements ?? []).map((m) => {
        const box = el("input", { type: "checkbox", "aria-label": `Show ${m.id}` });
        box.checked = m.visible;
        box.addEventListener("change", () => submit({ kind: "measurement", id: m.id, visible: box.checked }));
        const remove = el("button", { type: "button", title: "Delete", "aria-label": `Delete ${m.id}`, text: "x" });
        remove.addEventListener("click", () => submit({ kind: "annotate", input: { remove: m.id } }));
        return el("li", { title: `${m.id}, ${m.createdBy}` }, box, el("span", { text: `${m.label ? `${m.label}: ` : ""}${m.summary}` }), remove);
    }));
    $("annotations").replaceChildren(...(state?.annotations ?? []).map((a) => {
        const tag = a.kind === "finding" ? `${a.severity}${a.status === "open" ? "" : `, ${a.status}`}` : "note";
        const buttons = [];
        if (a.kind === "finding" && a.status === "open") {
            const resolve = el("button", { type: "button", title: "Mark resolved", text: "resolve" });
            resolve.addEventListener("click", () => submit({ kind: "annotate", input: { id: a.id, status: "resolved" } }));
            buttons.push(resolve);
        }
        const remove = el("button", { type: "button", title: "Delete", "aria-label": `Delete ${a.id}`, text: "x" });
        remove.addEventListener("click", () => submit({ kind: "annotate", input: { remove: a.id } }));
        buttons.push(remove);
        return el("li", { title: `${a.id}, ${a.createdBy}` }, el("span", {}, el("span", { class: "sev", text: `${tag}: ` }), a.text), ...buttons);
    }));
    $("measure-clear").hidden = !state?.measurements?.length;
}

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
