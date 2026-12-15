// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { apply, invertRigid, placedBounds, placementRotation } from "./orca/project.mjs";
import { checkTypedSetting, nozzleDiameter } from "./typed-settings.mjs";

// Discriminating block and tee runs, not the much larger set of editor keys.
// A new adapter needs both a targeted witness and an unchanged control.
const tested = { bambu: "02.09.02.62", orca: "2.5.3" };
const regional = ["wall_loops", "sparse_infill_density"];
const scopes = { height: [...regional, "layer_height"], volume: regional };
const support = { support_enforcer: "normal(manual)", support_blocker: "normal(auto)" };
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const invalid = (message) => { throw new CanvasError("invalid_input", message); };
const vector = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const positive = (v) => Number.isFinite(v) && v > 0;

export function modifierScope(engine, scope, key, keys) {
    if (!Object.hasOwn(scopes, scope) || !scopes[scope].includes(key) || !keys.has(key)) {
        return { supported: false, status: "unsupported", exportEligible: false, reason: `${key} is not supported at ${scope} scope` };
    }
    if (tested[engine.id] !== engine.version) {
        return { supported: false, status: "unverified", exportEligible: false, reason: `Local paths unverified on ${engine.name} ${engine.version}` };
    }
    return { supported: true, exportEligible: engine.id === "bambu", source: "path fixture" };
}

export function supportScopes(engine) {
    return Object.entries(support).map(([kind, support_type]) => ({
        kind, support_type, supported: tested[engine.id] === engine.version,
        ...(tested[engine.id] !== engine.version && { status: "unverified", reason: `Support masks unverified on ${engine.name} ${engine.version}` }),
        exportEligible: engine.id === "bambu" && tested.bambu === engine.version,
    }));
}

function fields(value, allowed, where) {
    if (!value || Array.isArray(value) || typeof value !== "object") invalid(`${where} must be an object`);
    for (const k of Object.keys(value)) if (!allowed.includes(k)) invalid(`${where}: unknown field ${k}`);
}

function geometry(target, id) {
    const { shape, centerMm, sizeMm, axis, radiusMm, lengthMm, fromMm, toMm } = target ?? {};
    if (shape === "height") {
        fields(target, ["shape", "fromMm", "toMm"], id);
        if (!Number.isFinite(fromMm) || fromMm < 0 || !positive(toMm) || fromMm >= toMm) invalid(`${id}: expected 0 <= fromMm < toMm`);
        return { shape, fromMm, toMm };
    }
    if (shape !== "box" && shape !== "cylinder") invalid(`${id}: expected a height, box or cylinder target`);
    if (!vector(centerMm)) invalid(`${id}: centerMm must be [x, y, z] in STL mm`);
    if (shape === "box") {
        fields(target, ["shape", "centerMm", "sizeMm"], id);
        if (!vector(sizeMm) || !sizeMm.every(positive)) invalid(`${id}: sizeMm must have three positive dimensions`);
        return { shape, centerMm, sizeMm };
    }
    fields(target, ["shape", "centerMm", "axis", "radiusMm", "lengthMm"], id);
    const n = vector(axis) && Math.hypot(...axis);
    if (!positive(n) || !positive(radiusMm) || !positive(lengthMm)) invalid(`${id}: expected a nonzero axis, positive radiusMm and lengthMm`);
    return { shape, centerMm, axis: Math.abs(n - 1) <= Number.EPSILON ? axis : axis.map((v) => v / n), radiusMm, lengthMm };
}

// Both the wire outline and the solid use these rings, in the original STL frame.
export function maskRings({ shape, centerMm, sizeMm, axis, radiusMm, lengthMm }) {
    const box = shape === "box";
    const rotation = box ? null : invertRigid(placementRotation({ faceNormal: axis.map((v) => -v) }));
    const ring = box ? [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => [x * sizeMm[0] / 2, y * sizeMm[1] / 2])
        : Array.from({ length: 64 }, (_, i) => [radiusMm * Math.cos(i * Math.PI / 32), radiusMm * Math.sin(i * Math.PI / 32)]);
    return [-1, 1].map((side) => ring.map(([x, y]) => {
        const local = [x, y, side * (box ? sizeMm[2] : lengthMm) / 2];
        return (box ? local : apply(rotation, local)).map((v, i) => v + centerMm[i]);
    }));
}

export function maskMesh(target) {
    if (target.shape === "height") return null;
    const [lo, hi] = maskRings(target);
    const out = [];
    for (let i = 1; i < lo.length - 1; i++) out.push(lo[0], lo[i + 1], lo[i], hi[0], hi[i], hi[i + 1]);
    for (let i = 0; i < lo.length; i++) {
        const j = (i + 1) % lo.length;
        out.push(lo[i], lo[j], hi[j], lo[i], hi[j], hi[i]);
    }
    return out.flat();
}

function options(input, scope, { engine, catalog, presets, overrides }) {
    const { id, kind } = input;
    const effective = (key) => overrides[key] ?? presets.process._config[key];
    if (Number(effective("raft_layers") ?? 0) || ["spiral_mode", "spiral_vase", "adaptive_layer_height"].some((k) => String(effective(k)) === "1")) {
        invalid(`${id}: modifiers need discrete object layers without a raft or adaptive height`);
    }
    if (Object.hasOwn(support, kind)) {
        if (scope !== "volume" || input.overrides !== undefined) invalid(`${id}: a support mask takes a volume and no overrides`);
        if (!supportScopes(engine).find((s) => s.kind === kind).supported) invalid(`${id}: support masks unverified on ${engine.version}`);
        if (String(effective("enable_support")) !== "1" || effective("support_type") !== support[kind]) {
            invalid(`${id}: ${kind} requires enable_support and support_type ${support[kind]}`);
        }
        return { requested: {}, overrides: {} };
    }
    if (kind !== "settings") invalid(`${id}: unsupported modifier kind ${kind}`);
    fields(input.overrides, scopes[scope], `${id} ${scope} settings`);
    const keys = Object.keys(input.overrides).sort();
    if (!keys.length) invalid(`${id}: settings require local overrides`);
    const nozzle = nozzleDiameter(presets.machine, overrides);
    const checked = (key, raw) => {
        const ability = modifierScope(engine, scope, key, catalog.keys);
        if (!ability.supported) invalid(`${id}: ${ability.reason}`);
        if (typeof raw !== "number" && typeof raw !== "string") invalid(`${id}: ${key} requires a single value`);
        const text = checkTypedSetting(key, String(raw), engine.id, engine.name, { raw, nozzle });
        const n = Number.parseFloat(text);
        if (key === "layer_height") {
            for (const [key, check] of [["min_layer_height", (v) => n < v], ["max_layer_height", (v) => n > v]]) {
                const values = String(overrides[key] ?? presets.machine._config[key]).split(",").map(Number);
                if (values.some((v) => v > 0 && check(v))) invalid(`${id}: layer_height ${n} is outside the printer's ${key} (${values})`);
            }
        }
        return String(n) + (text.endsWith("%") ? "%" : "");
    };
    const requested = Object.fromEntries(keys.map((key) => [key, checked(key, input.overrides[key])]));
    // Both engines require layer_height in every native range, even for a walls-only edit.
    const resolved = scope === "height" ? { layer_height: requested.layer_height ?? checked("layer_height", effective("layer_height")), ...requested } : requested;
    return { requested, overrides: resolved };
}

function identity({ id, label }) {
    if (typeof id !== "string" || id.length > 64 || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) invalid("Use a modifier id of 1–64 letters, numbers, underscores or hyphens");
    if (label !== undefined && (typeof label !== "string" || label.length > 120 || !label.trim() || /[\x00-\x1f]/.test(label))) invalid(`${id}: expected a one-line label up to 120 characters`);
}

export function resolveModifier(job) {
    if (job.modifiers === undefined) return null;
    if (!Array.isArray(job.modifiers) || job.modifiers.length !== 1) invalid("Give one modifier per slice; overlapping or multiple targets are not supported");
    const [input] = job.modifiers;
    fields(input, ["id", "label", "kind", "target", "overrides", "source"], "modifier");
    const { id, label, kind, source } = input;
    identity(input);
    const target = geometry(input.target, id);
    const scope = target.shape === "height" ? "height" : "volume";
    const values = options(input, scope, job);
    const m = job.placement.modelToBed;
    if (source && (source.modelHash !== job.model.sha256 || (source.section && (!vector(source.normal) || source.normal.some((v, i) => Math.abs(v - m[8 + i]) > 1e-9))))) {
        invalid(`${id}: source model or section orientation changed`);
    }
    const body = placedBounds(job.model.positions, m);
    const mask = maskMesh(target);
    let heights;
    if (mask) {
        const bounds = placedBounds(mask, m);
        if (mask.some((v) => !Number.isFinite(Math.fround(v))) || bounds.min.some((v, i) => v >= body.max[i] || bounds.max[i] <= body.min[i] ||
            Math.fround(v) === Math.fround(bounds.max[i]))) invalid(`${id}: volume is degenerate or misses the placed model`);
        if (bounds.min.some((v, i) => Math.max(Math.abs(v), Math.abs(bounds.max[i])) * 1e6 >= 2 ** 31)) {
            invalid(`${id}: volume exceeds the slicer's scaled coordinate range`);
        }
        heights = [Math.max(0, bounds.min[2]), Math.min(body.max[2], bounds.max[2])];
    } else {
        if (target.toMm > Math.fround(body.max[2]) && target.toMm > body.max[2]) invalid(`${id}: height exceeds the placed model (${body.max[2]} mm)`);
        heights = [target.fromMm, target.toMm];
    }
    return { version: 1, id, ...(label && { label }), kind, target, ...values, ...(source && { source }), heightRangeMm: heights,
        frame: mask ? "model" : "print", meshSha256: mask ? hash(mask) : null };
}

export const modifierDigest = (m) => hash([1, m.kind, m.target, m.overrides, m.meshSha256]);

export function editableModifier(job) {
    const m = job.modifiers?.[0];
    if (!m || job.engine.id !== "bambu" || !Array.isArray(job.artifacts) || !job.artifacts.some((a) => a?.kind === "bambu-result")) return false;
    const keys = m.kind === "settings" ? Object.keys(m.requested) : [m.kind];
    return keys.every((key) => m.evidence?.[key]?.exportEligible === true);
}

// Run the control and sentinel before taking the engine queue; the probes use the same queue.
export function checkedLaunch(job, modifier, launch) {
    if (!modifier || !job.checkLocal) return launch();
    return job.checkLocal(job.presets, modifier).then((evidence) => {
        modifier.evidence = evidence;
        return launch();
    });
}

const binding = (job) => hash([job.engine.id, job.engine.version, job.inputs, job.profiles, job.placement, job.overrides,
    job.modifiers, job.modifierDigest, job.projectSha256, job.gcode.sha256]);

export function recordModifier(record, modifier, project) {
    if (!modifier) return;
    record.modifiers = [modifier];
    record.modifierDigest = modifierDigest(modifier);
    record.projectSha256 = createHash("sha256").update(project).digest("hex");
    record.modifierBinding = binding(record);
}

export function recordedModifier(job) {
    if (!job || !["modifiers", "modifierBinding", "modifierDigest", "projectSha256"].some((k) => Object.hasOwn(job, k))) return null;
    if (!job.engine?.id || !job.gcode?.sha256 || !/^[a-f0-9]{64}$/.test(job.projectSha256) ||
        !Array.isArray(job.modifiers) || job.modifiers.length !== 1 || !job.modifiers[0] ||
        job.modifierBinding !== binding(job) || modifierDigest(job.modifiers[0]) !== job.modifierDigest) {
        throw new CanvasError("slice_mismatch", "The modifier record does not match the reviewed slice");
    }
    const [m] = job.modifiers;
    identity(m);
    const target = geometry(m.target, m.id);
    const mask = maskMesh(target);
    const keys = scopes[mask ? "volume" : "height"];
    fields(m.requested, keys, "requested settings");
    fields(m.overrides, keys, "serialized settings");
    if (m.version !== 1 || m.meshSha256 !== (mask ? hash(mask) : null) || !Array.isArray(m.heightRangeMm) ||
        m.heightRangeMm.length !== 2 || !m.heightRangeMm.every(Number.isFinite) || m.heightRangeMm[0] >= m.heightRangeMm[1] ||
        !Object.entries(m.requested).every(([k, v]) => typeof v === "string" && m.overrides[k] === v) ||
        (m.kind === "settings" ? !Object.keys(m.requested).length : !mask || !Object.hasOwn(support, m.kind) || Object.keys(m.overrides).length)) {
        throw new CanvasError("slice_invalid", "Invalid modifier manifest or geometry");
    }
    return m;
}
