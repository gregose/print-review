// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { MAX_FACES } from "./integrity.mjs";
import { MASK_FILE, MASK_KIND, pinnedMask, positionsSha256, readMask } from "./masks.mjs";
import { MASK, maskMesh } from "./mask-geometry.mjs";
import { placedBounds } from "./orca/project.mjs";
import { checkTypedSetting, nozzleDiameter } from "./typed-settings.mjs";

// Candidates with a measurable block or tee witness. Only the installed app's probe proves support.
const regional = ["wall_loops", "sparse_infill_density"];
const scopes = { height: [...regional, "layer_height"], volume: regional };
const support = { support_enforcer: "normal(manual)", support_blocker: "normal(auto)" };
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
const HEX64 = /^[a-f0-9]{64}$/;
const invalid = (message) => { throw new CanvasError("invalid_input", message); };
const vector = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const positive = (v) => Number.isFinite(v) && v > 0;

export function localCandidate(scope, key, keys) {
    return Object.hasOwn(scopes, scope) && scopes[scope].includes(key) && keys.has(key);
}

export function supportScopes() {
    return Object.entries(support).map(([kind, support_type]) => ({ kind, support_type }));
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
    if (shape === "mesh") {
        fields(target, ["shape", "file"], id);
        return { shape, file: target.file };
    }
    if (!["box", "cylinder", "sphere"].includes(shape)) invalid(`${id}: expected a height, box, cylinder, sphere or mesh target`);
    if (!vector(centerMm)) invalid(`${id}: centerMm must be [x, y, z] in STL mm`);
    if (shape === "sphere") {
        fields(target, ["shape", "centerMm", "radiusMm"], id);
        if (!positive(radiusMm)) invalid(`${id}: radiusMm must be positive`);
        return { shape, centerMm, radiusMm };
    }
    if (shape === "box") {
        fields(target, ["shape", "centerMm", "sizeMm"], id);
        if (!vector(sizeMm) || !sizeMm.every(positive)) invalid(`${id}: sizeMm must have three positive dimensions`);
        return { shape, centerMm, sizeMm };
    }
    fields(target, ["shape", "centerMm", "axis", "radiusMm", "lengthMm"], id);
    const n = vector(axis) && Math.hypot(...axis);
    if (!positive(n) || !positive(radiusMm) || !positive(lengthMm)) invalid(`${id}: expected a nonzero axis, positive radiusMm and lengthMm`);
    // One division leaves the length within 1.5ε of 1 (docs/development.md), so a stored axis reads back unchanged.
    return { shape, centerMm, axis: Math.abs(n - 1) <= 2 * Number.EPSILON ? axis : axis.map((v) => v / n), radiusMm, lengthMm };
}

/** Validates a modifier or Region target and returns its canonical form (a cylinder axis is normalized). */
export const checkTarget = (target, id = "region") => geometry(target, id);

/** A region for `analyze` takes the modifier target forms; a mesh is read from its file, or given already pinned. */
export async function resolveRegion(region, checkout, pinned) {
    const target = geometry(region, "region");
    if (target.shape !== "mesh") return { target, positions: null };
    if (pinned) return { target, positions: pinned.positions };
    const read = await readModifierMask({ id: "region", target }, checkout);
    return { target, positions: maskPositions(read) };
}

const mm = (v) => Number(v.toFixed(3));

/**
 * The Print Z span where a target meets a placed model (`body`, its bounds on the bed). A volume is placed with the
 * model through modelToBed; a Print Z range is millimetres above the bed. Neither is clipped or moved.
 */
export function regionSpan(target, mask, body, m, prefix = "") {
    if (mask) {
        const bounds = placedBounds(mask, m);
        if (mask.some((v) => !Number.isFinite(Math.fround(v))) || bounds.min.some((v, i) => v >= body.max[i] || bounds.max[i] <= body.min[i] ||
            Math.fround(v) === Math.fround(bounds.max[i]))) invalid(`${prefix}volume is degenerate or misses the placed model`);
        if (bounds.min.some((v, i) => Math.max(Math.abs(v), Math.abs(bounds.max[i])) * 1e6 >= 2 ** 31)) {
            invalid(`${prefix}volume exceeds the slicer's scaled coordinate range`);
        }
        return [Math.max(0, bounds.min[2]), Math.min(body.max[2], bounds.max[2])];
    }
    if (target.toMm > Math.fround(body.max[2]) && target.toMm > body.max[2]) {
        invalid(`${prefix}Print Z ends at ${mm(target.toMm)} mm; this placement is ${mm(body.max[2])} mm tall.`);
    }
    return [target.fromMm, target.toMm];
}

function options(input, scope, { engine, catalog, presets, overrides }) {
    const { id, kind } = input;
    const effective = (key) => overrides[key] ?? presets.process._config[key];
    if (Number(effective("raft_layers") ?? 0) || ["spiral_mode", "spiral_vase", "adaptive_layer_height"].some((k) => String(effective(k)) === "1")) {
        invalid(`${id}: modifiers need discrete object layers without a raft or adaptive height`);
    }
    if (Object.hasOwn(support, kind)) {
        if (scope !== "volume" || input.overrides !== undefined) invalid(`${id}: a support mask takes a volume and no overrides`);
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
        if (!localCandidate(scope, key, catalog.keys)) invalid(`${id}: ${key} is not supported at ${scope} scope`);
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
    if (!Array.isArray(job.modifiers) || job.modifiers.length !== 1) invalid("Give one modifier per toolpath; overlapping or multiple targets are not supported");
    const [input] = job.modifiers;
    fields(input, ["id", "label", "kind", "target", "overrides", "source"], "modifier");
    const { id, label, kind, source } = input;
    identity(input);
    const target = geometry(input.target, id);
    const read = target.shape === "mesh" ? input[MASK] : null;
    if (target.shape === "mesh") {
        if (!read) invalid(`${id}: the mask file was not read`);
        if (source) invalid(`${id}: a mesh mask takes no source`);
        target.file = read.file;
    }
    const scope = target.shape === "height" ? "height" : "volume";
    const values = options(input, scope, job);
    const m = job.placement.modelToBed;
    // A section supplies Print Z once; the captured plane is provenance, not a lock on the orientation.
    if (source && (source.modelHash !== job.model.sha256 || (source.section && !vector(source.normal)))) {
        invalid(`${id}: source model changed`);
    }
    const body = placedBounds(job.model.positions, m);
    const mask = read ? read.positions : maskMesh(target);
    const heights = regionSpan(target, mask, body, m, `${id}: `);
    const out = { version: 1, id, ...(label && { label }), kind, target, ...values, ...(source && { source }), heightRangeMm: heights,
        frame: mask ? "model" : "print", meshSha256: mask ? (read ? positionsSha256(mask) : hash(mask)) : null, ...(read && { mask: read.summary }) };
    if (read) out[MASK] = read;
    return out;
}

/** Reads a mesh target's file before slicing; other targets pass through unchanged. */
export async function readModifierMask(input, checkout) {
    if (input?.target?.shape !== "mesh" || input[MASK]) return input;
    identity(input);
    const { id, target: { file } } = input;
    if (typeof file !== "string") {
        fields(file, ["path", "ref", "pinned", "manifest", "label"], `${id} file`);
        if (typeof file.path !== "string") invalid(`${id}: file.path must name the mask STL`);
    }
    if (!file) invalid(`${id}: file must name the mask STL, as job files do`);
    if (input.source !== undefined) invalid(`${id}: a mesh mask takes no source`);
    return { ...input, [MASK]: await readMask(file, checkout, id) };
}

export { maskMesh, maskPositions, maskRings } from "./mask-geometry.mjs";
export const withMask = (input, from) => (from?.[MASK] ? { ...input, [MASK]: from[MASK] } : input);

/** Copies a mesh mask's file bytes into the job folder, bound by job.json artifacts. */
export async function pinMask(record, modifier, artifactDir) {
    const bytes = modifier?.[MASK]?.bytes;
    if (!bytes) return;
    await writeFile(path.join(artifactDir, MASK_FILE), bytes);
    record.artifacts.push({ kind: MASK_KIND, file: MASK_FILE, sha256: sha256(bytes), bytes: bytes.length });
}

// A mesh is identified by its triangles, not by the path it was read from.
const regionKey = (m) => JSON.stringify([m.target.shape === "mesh" ? { shape: "mesh" } : m.target, m.meshSha256 ?? null]);
export const sameRegion = (a, b) => regionKey(a) === regionKey(b);
export const modifierDigest = (m) => hash([1, m.kind, m.target.shape === "mesh" ? { shape: "mesh" } : m.target, m.overrides, m.meshSha256]);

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
        throw new CanvasError("slice_mismatch", "The modifier record does not match the reviewed toolpath");
    }
    const [m] = job.modifiers;
    identity(m);
    const target = geometry(m.target, m.id);
    const mesh = target.shape === "mesh";
    const mask = maskMesh(target);
    const volume = mesh || Boolean(mask);
    const keys = scopes[volume ? "volume" : "height"];
    fields(m.requested, keys, "requested settings");
    fields(m.overrides, keys, "serialized settings");
    if (m.version !== 1 || (mesh ? !maskRecord(job, m) : m.meshSha256 !== (mask ? hash(mask) : null) || m.mask !== undefined) ||
        !Array.isArray(m.heightRangeMm) ||
        m.heightRangeMm.length !== 2 || !m.heightRangeMm.every(Number.isFinite) || m.heightRangeMm[0] >= m.heightRangeMm[1] ||
        !Object.entries(m.requested).every(([k, v]) => typeof v === "string" && m.overrides[k] === v) ||
        (m.kind === "settings" ? !Object.keys(m.requested).length : !volume || !Object.hasOwn(support, m.kind) || Object.keys(m.overrides).length)) {
        throw new CanvasError("slice_invalid", "Invalid modifier manifest or geometry");
    }
    return m;
}

// The recorded file, summary and pinned copy agree; the triangles themselves are checked when read (readRecordedModifier).
function maskRecord(job, m) {
    const { file } = m.target, s = m.mask;
    const pinned = Array.isArray(job.artifacts) ? job.artifacts.filter((a) => a?.kind === MASK_KIND) : [];
    const object = (v) => v && typeof v === "object" && !Array.isArray(v);
    return object(file) && Object.keys(file).every((k) => ["path", "kind", "ref", "commit", "manifest", "sha256", "label"].includes(k)) &&
        typeof file.path === "string" && file.path && ["file", "git", "pinned"].includes(file.kind) && HEX64.test(file.sha256 ?? "") &&
        typeof file.label === "string" && HEX64.test(m.meshSha256 ?? "") && object(s) &&
        Object.keys(s).every((k) => ["triangles", "shells", "sizeMm", "centerMm", "volumeMm3", "reversed"].includes(k)) &&
        Number.isInteger(s.triangles) && s.triangles > 0 && s.triangles <= MAX_FACES && (s.reversed === undefined || s.reversed === true) &&
        vector(s.centerMm) && vector(s.sizeMm) && pinned.length === 1 && pinned[0].file === MASK_FILE && pinned[0].sha256 === file.sha256;
}

/** recordedModifier, plus a mesh mask's pinned copy read back and checked against the recorded triangles. */
export async function readRecordedModifier(dir, job) {
    const m = recordedModifier(job);
    if (m?.target.shape !== "mesh") return m;
    let bytes;
    try {
        bytes = await readFile(path.join(dir, MASK_FILE));
    } catch {
        throw new CanvasError("slice_invalid", `${MASK_FILE} is missing from the job folder`);
    }
    if (sha256(bytes) !== m.target.file.sha256) {
        throw new CanvasError("slice_mismatch", `${MASK_FILE} does not match its sha256 in job.json; the job folder changed after slicing`);
    }
    const positions = pinnedMask(bytes, m.mask.reversed === true, m.id);
    if (positions.length / 9 !== m.mask.triangles || positionsSha256(positions) !== m.meshSha256) {
        throw new CanvasError("slice_invalid", "Invalid modifier manifest or geometry");
    }
    return { ...m, [MASK]: { bytes, positions, file: m.target.file, summary: m.mask } };
}
