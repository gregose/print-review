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

const content = new THREE.Group();
scene.add(content);
let grid = null;

const clipPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0);
const layers = new Map(); // layer id -> render objects
let state = null;
let appliedVersion = -1;
let appliedViewVersion = -1;
let currentPreset = "iso";
let chain = Promise.resolve();
let renderQueued = false;
let localSection = null;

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

function drawTriad() {
    const canvas = $("triad");
    const ctx = canvas.getContext("2d");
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
    if (box.isEmpty() && state?.bounds) {
        box.expandByPoint(new THREE.Vector3(...state.bounds.min));
        box.expandByPoint(new THREE.Vector3(...state.bounds.max));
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
    const box = visibleBounds();
    const size = box.isEmpty() ? 100 : box.getSize(new THREE.Vector3()).length() * 2;
    const center = box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
    if (enabled) {
        const k = AXIS_INDEX[section.axis];
        const sign = section.keep === "above" ? 1 : -1;
        clipPlane.normal.copy(AXIS_VECTORS[k]).multiplyScalar(sign);
        clipPlane.constant = -sign * section.position;
    }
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
    if (!state?.bounds) return;
    const [minX, minY, minZ] = state.bounds.min;
    const [maxX, maxY] = state.bounds.max;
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
    if (added || !previous || previous.bounds?.min.join() !== next.bounds?.min.join()) updateGrid();
    applySection();
    if (next.layers.length && (next.view.version !== appliedViewVersion || appliedVersion < 0)) {
        appliedViewVersion = next.view.version;
        setView(next.view.preset);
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
        $("scene-bounds").textContent = state.layers.length ? "" : "No meshes loaded. Use the load or diff action.";
    }
    renderDiff();
    renderSectionControls();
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
    postJson("ui", message).catch(() => showMessage("Lost connection to the extension", true));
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

// ---------- Screenshots ----------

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
    if (request.fit) {
        // An explicit preset is framed for the screenshot's own aspect ratio.
        frame(shotCamera, camera.position.clone().sub(controls.target), visibleBounds(), aspect);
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
    ctx.fillStyle = themeColor("--background-color-default", "#ffffff");
    ctx.fillRect(0, 0, width, height);
    try {
        renderer.setPixelRatio(1);
        renderer.setSize(width, height, false);
        renderer.render(scene, shotCamera);
        ctx.drawImage(glCanvas, 0, 0, width, height);
    } finally {
        renderer.setPixelRatio(savedRatio);
        renderer.setSize(savedSize.x, savedSize.y, false);
        render();
    }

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
    const events = new EventSource("events");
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
