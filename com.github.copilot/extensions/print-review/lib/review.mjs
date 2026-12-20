// SPDX-License-Identifier: MIT
// Measurements, annotations and the review file for one canvas instance.
// The review file is plain JSON keyed by the loaded models' sha256s. It autosaves into the session
// workspace; writing it into a checkout only happens through an explicit save_review.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import * as M from "./measure.mjs";
import { matchesFinding, attribution, subjectOf, SEVERITIES, hasAlternatives } from "../web/review.js";
export { SEVERITIES, STATUSES, attribution } from "../web/review.js";

export const REVIEW_SCHEMA = "print-review/review@1";
const MAX_MEASUREMENTS = 200;
const withUser = (entry) => (entry && typeof entry === "object"
    ? { ...entry, createdBy: attribution(entry.createdBy), ...(entry.updatedBy ? { updatedBy: attribution(entry.updatedBy) } : {}) }
    : entry);
const MAX_OVERLAY_POINTS = 400;

// Different panels have separate scene queues but can write the same review.
const writers = new Map();
async function writeReview(file, update) {
    const pending = (writers.get(file) ?? Promise.resolve()).then(update, update);
    writers.set(file, pending);
    try {
        return await pending;
    } finally {
        if (writers.get(file) === pending) writers.delete(file);
    }
}

// A panel only knows its own versions. Retain choices for the other panels sharing this review.
function mergePlacements(local, saved) {
    const ids = new Set(local.map((p) => p.id));
    const selected = new Set(local.filter((p) => p.active).map((p) => p.source));
    const merged = [...local];
    for (const p of saved) {
        if (!p?.id || ids.has(p.id) || !p.source || !p.options || typeof p.options !== "object" || Array.isArray(p.options)) continue;
        ids.add(p.id);
        merged.push(selected.has(p.source) ? { id: p.id, source: p.source, options: p.options } : p);
    }
    return merged;
}

const shortId = (prefix) => `${prefix}-${randomBytes(4).toString("hex")}`;
const now = () => new Date().toISOString();
const r4 = (p) => p.map((v) => Math.round(v * 1e4) / 1e4);
const isNo = (v) => Number.isInteger(v) && v > 0;

// Retry identity is the request, not its resolution against a later camera or catalogue.
export function digest(value) {
    const json = JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v);
    return createHash("sha256").update(json).digest("hex");
}

// Names, roles, and the displayed side can change without changing the source.
export function identifiedOption(option) {
    const { version, toolpath } = option;
    const optionId = digest(version ? ["version", version.source, version.sha256] : ["toolpath", toolpath]);
    return { ...option, optionId };
}

// The answer is a projection of the append-only conversation, never an editable field.
export function decisionOf(entry) {
    if (!entry.decision) return;
    const options = entry.decision.options.map(identifiedOption);
    const evidence = entry.decision.evidence ?? [];
    const revision = digest({ text: entry.text, options, evidence });
    const latest = entry.replies?.findLast((r) => r.choice);
    const decision = { options, evidence, revision, lastChoiceId: latest?.replyId ?? null };
    if (latest && !latest.choice.withdraw) {
        const { replyId, createdBy, createdAt, text, choice } = latest;
        decision.answer = { replyId, createdBy, createdAt, text, ...choice.option };
    }
    return decision;
}

function bindChoice(parent, request) {
    const question = decisionOf(parent);
    if (!hasAlternatives(question) || request.revision !== question.revision || request.previous !== question.lastChoiceId) {
        throw new M.MeasureError("discussion_changed", "The question or choice changed. Review it before posting.");
    }
    const { revision, previous, optionId, withdraw } = request;
    if (withdraw === true && optionId === undefined && question.answer) return { revision, previous, withdraw: true };
    const option = question.options.find((o) => o.optionId === optionId);
    if (!option || withdraw !== undefined) throw new M.MeasureError("input_invalid", "Choose a named option.");
    return { revision, previous, option };
}

// Same measurement request: equal apart from label and show, numbers within 1e-6 (mm).
const SAME_IGNORES = new Set(["label", "show"]);
function sameValue(a, b) {
    if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 1e-6;
    if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
    if (a && b && typeof a === "object" && typeof b === "object") {
        const keys = new Set([...Object.keys(a), ...Object.keys(b)].filter((k) => !SAME_IGNORES.has(k) && (a[k] !== undefined || b[k] !== undefined)));
        return [...keys].every((k) => sameValue(a[k], b[k]));
    }
    return a === b;
}
export const sameMeasurementInput = (a, b) => sameValue(JSON.parse(JSON.stringify(a ?? {})), JSON.parse(JSON.stringify(b ?? {})));

export function reviewKey(models) {
    const hashes = models.map((m) => m.sha256 ?? "").sort();
    return createHash("sha256").update(hashes.join("\n")).digest("hex").slice(0, 16);
}

// Remove internal fields and the overlay so results serialize as compact JSON for the model.
export function publicResult(result) {
    return JSON.parse(JSON.stringify(result, (key, value) => (key === "raw" || key === "overlay" ? undefined : value)));
}

export function compactOverlay(overlay) {
    if (!overlay) return null;
    let { points, segments } = overlay;
    if (points.length > MAX_OVERLAY_POINTS) {
        // Keep loops readable: subsample evenly, keep the last point (often a centre), rebuild a ring.
        const last = points[points.length - 1];
        const ring = points.slice(0, -1);
        const step = Math.ceil(ring.length / (MAX_OVERLAY_POINTS - 1));
        points = ring.filter((_, i) => i % step === 0);
        segments = points.map((_, i) => [i, (i + 1) % points.length]);
        points.push(last);
    }
    const out = { points: points.map(r4), segments, anchor: overlay.anchor ? r4(overlay.anchor) : null, text: overlay.text };
    if (points.length === 2 && out.points[0].every((value, i) => value === out.points[1][i])) out.points = points;
    if (overlay.labels?.length) out.labels = overlay.labels.map(({ anchor, text }) => ({ anchor: r4(anchor), text }));
    return out;
}

export function lineFor(result) {
    switch (result.kind) {
        case "distance": return `distance ${result.distanceMm} mm (dx ${result.deltaMm.x}, dy ${result.deltaMm.y}, dz ${result.deltaMm.z})${result.sameEdge ? " · Same edge" : ""}`;
        case "point_plane": return `point to plane ${result.distanceMm} mm`;
        case "clearance": return `clearance ${result.clearanceMm} mm between ${result.between.join(" and ")}`;
        case "angle": return `angle ${result.angleDeg ?? result.betweenPlanesDeg ?? result.betweenLinesDeg}° (${result.mode})`;
        case "circle": return `${result.type} D ${result.diameterMm} mm at [${result.centerMm.join(", ")}]`;
        case "extents": return result.layers.map((l) => `${l.layer}: ${l.boundsMm.size.join(" x ")} mm, ${l.volumeReason ? l.note : `${l.volumeMm3} mm3`}`).join("; ");
        case "thickness": return `thickness ${result.thicknessMm} mm at [${result.fromMm.join(", ")}]`;
        case "min_wall": {
            const v = result.minThicknessMm ?? result.minWidthMm;
            const deg = result.maxOpposingAngleDeg;
            const what = result.method === "ray" ? "sampled min wall (ray)" : result.planes === 1 ? `section width at ${result.axis} ${result.at?.[`${result.axis}Mm`] ?? ""}:` : "sampled min section width";
            const tapers = result.taperWarnings ?? [];
            const t = tapers[0];
            const warn = !tapers.length ? "" : `; ${tapers.length} taper warning${tapers.length === 1 ? "" : "s"} (${t.scope.minOpposingAngleDeg}-${t.scope.maxOpposingAngleDeg}°, sampled), thinnest ${t.widthMm} mm at [${t.midMm.join(", ")}], ${t.printHeightMm} mm print height`;
            if (v === null) return `${what}: none found within ${deg}°${warn}`;
            return `${what} ${v} mm at [${result.at.midMm.join(", ")}], ${result.at.printHeightMm} mm print height; walls within ${deg}° only, steeper tapers and knife edges excluded${warn}`;
        }
        default: return result.kind;
    }
}

// Short panel line, 2 decimals; the full summary (4 decimals, caveats) stays in `summary` and the result.
const f2 = (v) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(2) : "?");
export function headlineFor(kind, result) {
    if (!result) return null;
    switch (kind) {
        case "distance": return `${M.distanceText(result.distanceMm)} mm`;
        case "point_plane": return `${f2(result.distanceMm)} mm to plane`;
        case "clearance": return `${f2(result.clearanceMm)} mm clearance`;
        case "angle": return `${f2(result.angleDeg ?? result.betweenPlanesDeg ?? result.betweenLinesDeg)}°`;
        case "circle": return `${result.type === "boss" ? "Boss" : "Hole"} Ø ${f2(result.diameterMm)} mm`;
        case "thickness": return `${f2(result.thicknessMm)} mm thick`;
        case "extents": {
            const l = result.layers?.[0];
            if (!l) return null;
            const mass = l.mass ? `, ${f2(l.mass.grams)} g` : "";
            const volume = l.volumeReason ? `Volume unavailable · ${l.volumeReason}` : `${f2(l.volumeMm3 / 1000)} cm³`;
            return `${l.boundsMm.size.map(f2).join(" × ")} mm, ${volume}${mass}${result.layers.length > 1 ? ` (+${result.layers.length - 1})` : ""}`;
        }
        case "min_wall": {
            const v = result.minThicknessMm ?? result.minWidthMm;
            return v === null || v === undefined ? "No wall found" : `${f2(v)} mm thinnest (sampled)`;
        }
        default: return null;
    }
}

function need(input, keys) {
    const missing = keys.filter((k) => input[k] === undefined);
    if (missing.length) throw new M.MeasureError("input_invalid", `${input.kind} needs ${missing.join(", ")}`);
}

function boxOverlay(bounds, text) {
    const [x0, y0, z0] = bounds.min;
    const [x1, y1, z1] = bounds.max;
    const points = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
    const segments = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
    return { points, segments, anchor: points[6], text };
}

function singleModel(models, layer, kind) {
    const candidates = M.pickModels(models, layer);
    if (candidates.length !== 1) {
        throw new M.MeasureError("layer_required", `${kind} works on one layer; ${candidates.length} are visible. Pass layer (label or id).`);
    }
    return candidates[0];
}

// Run one measurement. `frame.minZ` is the lowest loaded point; `frame.bounds` the scene bounds.
export function runMeasurement(models, input, frame) {
    const options = { featureAngleDeg: input.featureAngleDeg ?? 30 };
    switch (input.kind) {
        case "distance":
            need(input, ["from", "to"]);
            return M.distance(models, input.from, input.to, frame, options);
        case "point_plane":
            need(input, ["point", "plane"]);
            return M.pointToPlane(models, input.point, input.plane, frame, options);
        case "clearance": {
            let { a, b } = input;
            if (!a || !b) {
                const visible = M.pickModels(models);
                if (visible.length !== 2) throw new M.MeasureError("input_invalid", "clearance needs a and b unless exactly two layers are visible");
                a = { layer: visible[0].id };
                b = { layer: visible[1].id };
            }
            return M.clearance(models, a, b, frame);
        }
        case "angle":
            return M.angle(models, input, frame, options);
        case "circle": {
            need(input, ["at"]);
            if (!input.section) return M.circleFromEdges(models, Array.isArray(input.at) ? { at: input.at, layer: input.layer } : input.at, frame, options);
            const at = Array.isArray(input.at) ? input.at : input.at.at;
            const axis = input.section.axis ?? "z";
            const k = M.AXES[axis];
            const position = input.section.position ?? (input.section.height !== undefined ? frame.bounds.min[k] + input.section.height : at[k]);
            const model = M.pickModels(models, Array.isArray(input.at) ? input.layer : input.at.layer ?? input.layer)
                .map((m) => ({ m, d: m.index.closestPoint(at)?.distance ?? Infinity })).sort((x, y) => x.d - y.d)[0].m;
            return M.circleFromSection([model], { layer: model.id, axis, position, at, plane: frame.plane }, frame);
        }
        case "extents": {
            const targets = M.pickModels(models, input.layer);
            const layers = targets.map((m) => ({ layer: m.label, inputHash: m.sha256, ...M.extents(m, { material: input.material, densityGcm3: input.densityGcm3 }) }));
            const min = [0, 1, 2].map((k) => Math.min(...layers.map((l) => l.boundsMm.min[k])));
            const max = [0, 1, 2].map((k) => Math.max(...layers.map((l) => l.boundsMm.max[k])));
            const size = max.map((v, k) => M.round(v - min[k]));
            return { kind: "extents", layers, overlay: boxOverlay({ min, max }, `${size.join(" x ")} mm`) };
        }
        case "thickness":
            need(input, ["at"]);
            return M.thicknessPoint(models, input.at, frame);
        case "min_wall": {
            const model = singleModel(models, input.layer, "min_wall");
            const common = { limit: input.limit ?? 5, maxOpposingAngleDeg: input.maxOpposingAngleDeg ?? 30, taperMaxAngleDeg: input.taperMaxAngleDeg ?? 60, stepMm: input.stepMm ?? 0.2 };
            const ray = (input.method ?? "ray") === "ray";
            const axis = ray ? "z" : input.axis ?? "z";
            const k = M.AXES[axis];
            const range = input.heightRangeMm;
            if (range !== undefined && (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isFinite))) {
                throw new M.MeasureError("range_invalid", "heightRangeMm is [low, high] in mm above the lowest point");
            }
            if (range && range[0] > range[1]) throw new M.MeasureError("range_invalid", `heightRangeMm [${range.join(", ")}] is reversed; give [low, high]`);
            const [from, to] = range ? range.map((h) => frame.bounds.min[k] + h) : [];
            if (ray) return M.minWallRay(model, frame, { ...common, from, to });
            return M.minWallSections(model, frame, { ...common, axis, from, to });
        }
        default:
            throw new M.MeasureError("kind_unknown", `Unknown measurement kind ${input.kind}`);
    }
}

export class ReviewDocument {
    constructor({ title, workspacePath }) {
        this.title = title;
        this.workspacePath = workspacePath;
        this.reset([]);
    }

    reset(models) {
        this.models = models.map((m) => ({ label: m.label, role: m.role, source: m.source, sha256: m.sha256 }));
        this.key = models.length ? reviewKey(models) : null;
        this.measurements = [];
        this.annotations = [];
        // Shared counter for the permanent `no` of measurements and annotations; never reused.
        this.nextNo = 1;
        this.createdAt = now();
        this.updatedAt = this.createdAt;
        this.restoredFrom = null;
        this.restoreWarning = null;
        // Ids removed here, so a merge with a copy another panel saved doesn't bring them back.
        this.removedIds = new Set();
        this.dismissedFindings = new Set();
        this.deepChecks = new Set();
        // Revision of the saved copy this document last read or wrote; another value means another writer.
        // A random token rather than the time, so two writes in the same millisecond still differ.
        this.syncedAt = null;
        this.savedAnnotations = new Map();
        this.savedMeasurements = new Set();
        this.revision = null;
        this.mergeNote = null;
        this.comparisons = undefined;
        this.placements = [];
        this.removedPlacements = new Set();
        this.placementEdits = new Set();
        this.modelColors = new Map();
        this.colorEdits = new Set();
    }

    get sessionFile() {
        return this.workspacePath && this.key ? path.join(this.workspacePath, "files", "print-review", `${this.key}.json`) : null;
    }

    // Start a document for a new model set, restoring the session copy when the models match.
    async open(models) {
        this.reset(models);
        const saved = await this.readSaved();
        if (!saved) return false;
        this.measurements = saved.measurements;
        this.annotations = saved.annotations;
        this.mergeAnalysis(saved);
        this.mergePlacementRecords(saved);
        this.nextNo = saved.nextNo;
        this.numberEntries();
        this.createdAt = saved.createdAt ?? this.createdAt;
        this.rememberSaved(saved.revision);
        this.restoredFrom = "session";
        if (saved.migrated || saved.unnumbered) await this.persist();
        return true;
    }

    // Annotation edits replace top-level fields. Remember their previous values so
    // a later visibility edit, for example, doesn't undo a resolution in another panel.
    rememberSaved(revision, annotations = this.annotations, measurements = this.measurements) {
        this.syncedAt = revision;
        this.savedAnnotations = new Map(annotations.map((a) => [a.id, { ...a }]));
        this.savedMeasurements = new Set(measurements.map((m) => m.id));
    }

    // Gives every entry a unique `no`. Entries are walked measurements first, then annotations, each in
    // list order; the first entry holding a number keeps it, and entries without one (reviews saved before
    // numbers existed) or with a number already taken get the next free one. `keep` lists entries walked
    // first, so they keep their numbers on a clash.
    numberEntries(keep = []) {
        const all = [...keep, ...this.measurements.filter((m) => !keep.includes(m)), ...this.annotations.filter((a) => !keep.includes(a))];
        const taken = new Set();
        let max = 0;
        for (const entry of all) if (isNo(entry.no)) max = Math.max(max, entry.no);
        this.nextNo = Math.max(isNo(this.nextNo) ? this.nextNo : 1, max + 1);
        for (const entry of all) {
            if (isNo(entry.no) && !taken.has(entry.no)) taken.add(entry.no);
            else entry.no = this.nextNo++;
            taken.add(entry.no);
        }
        for (const a of this.annotations) if (typeof a.visible !== "boolean") a.visible = true;
    }

    takeNo() {
        return this.nextNo++;
    }

    mergeAnalysis(saved) {
        for (const id of saved.dismissedFindings) this.dismissedFindings.add(id);
        for (const hash of saved.deepChecks) this.deepChecks.add(hash);
        this.annotations = this.annotations.filter((a) => !this.dismissedFindings.has(a.id));
    }

    recordAnalysis(result, label, viewFor) {
        const existing = new Map(this.annotations.map((a) => [a.id, a]));
        let added = false;
        for (const { findings, observed: totals, ...rule } of result.rules) {
            for (const { id, text, severity, location, observed, featureKey } of findings) {
                if (this.dismissedFindings.has(id)) continue;
                let entry = existing.get(id);
                const created = !entry;
                if (created) {
                    entry = this.annotate({ text, severity, show: false }, "analysis");
                    entry.id = id;
                    entry.position = location.at ?? null;
                    existing.set(id, entry);
                    added = true;
                }
                const source = result.sliceKey ? { sliceKey: result.sliceKey, modelHash: result.modelHash } : {};
                if (result.comparisonId) entry.comparisonId = result.comparisonId;
                if (entry.analysis?.featureKey !== featureKey || entry.analysis?.observed?.transect !== observed?.transect
                    || entry.analysis?.status !== rule.status) added = true;
                entry.analysis = { ...rule, ...source, label, location, observed, ...(featureKey && { featureKey }) };
                if (!entry.view && viewFor) {
                    entry.view = viewFor(entry.analysis);
                    added = true;
                }
                if (created) {
                    // A fallback is left to be derived on read, where the scene can resolve more.
                    const subject = subjectOf(entry, { reviewKey: this.key });
                    if (subject.type !== "modelSet") entry.subject = subject;
                }
            }
        }
        return added;
    }

    // Older reviews stored unchecked volumes. Refresh those and pending measurements in place.
    refreshExtents({ analysis, label }) {
        let changed = false;
        for (const entry of this.measurements) {
            if (entry.kind !== "extents") continue;
            for (const layer of entry.result.layers) {
                if (layer.inputHash ? layer.inputHash !== analysis.inputHash : layer.layer !== label) continue;
                const values = M.solidProperties(analysis.solid, entry.input);
                if (layer.inputHash && layer.volumeReason === values.volumeReason && layer.volumeMm3 === values.volumeMm3) continue;
                delete layer.note;
                delete layer.volumeReason;
                delete layer.mass;
                Object.assign(layer, values, { inputHash: analysis.inputHash, exactTopology: analysis.exact });
                entry.summary = lineFor(entry.result);
                changed = true;
            }
        }
        return changed;
    }

    // The session workspace can become known after the document was opened (a canvas reopened while the
    // extension is still joining its session). Merge the saved copy in before anything is written, so the
    // next save can't replace earlier work with only the entries made since. Entries already in memory win.
    async attachWorkspace(workspacePath) {
        if (this.workspacePath || !workspacePath) return false;
        this.workspacePath = workspacePath;
        const saved = await this.readSaved();
        const unsaved = this.measurements.length + this.annotations.length + this.placements.length + this.colorEdits.size;
        if (!saved) {
            // Nothing to merge. Write the entries made so far when there was no saved copy or it was moved
            // aside; on other read errors leave the file alone rather than risk replacing it.
            if (unsaved && (this.savedStatus === "missing" || this.savedStatus === "moved")) await this.persist();
            return false;
        }
        const merge = (older, newer) => {
            const ids = new Set(newer.map((entry) => entry.id));
            return [...older.filter((entry) => !ids.has(entry.id)), ...newer];
        };
        const local = [...this.measurements, ...this.annotations];
        this.measurements = merge(saved.measurements, this.measurements).slice(-MAX_MEASUREMENTS);
        const restored = new Set(saved.annotations.map((a) => a.id));
        this.annotations = merge(saved.annotations, this.annotations.filter((a) => !a.analysis || a.updatedAt || !restored.has(a.id)));
        this.mergeAnalysis(saved);
        this.mergePlacementRecords(saved);
        // Saved entries came first, so they keep their numbers; entries made here move on a clash.
        this.nextNo = Math.max(this.nextNo, saved.nextNo);
        this.numberEntries([...this.measurements, ...this.annotations].filter((e) => !local.includes(e)));
        this.createdAt = saved.createdAt ?? this.createdAt;
        this.rememberSaved(saved.revision, saved.annotations, saved.measurements);
        this.restoredFrom = "session";
        if (unsaved || saved.migrated || saved.unnumbered) await this.persist();
        return true;
    }

    // Placement ids are deterministic. Only an explicit edit (including Undo) can supersede
    // a removal, not a stale panel's copy of the same placement or removal.
    setPlacementRemoved(id, removed) {
        this.placementEdits.add(id);
        if (removed) this.removedPlacements.add(id);
        else this.removedPlacements.delete(id);
    }

    mergePlacementRecords(saved) {
        for (const [key, color] of Object.entries(saved.modelColors)) {
            if (!this.colorEdits.has(key)) this.modelColors.set(key, color);
        }
        const removed = new Set(saved.removedPlacements);
        for (const id of this.placementEdits) {
            if (this.removedPlacements.has(id)) removed.add(id);
            else removed.delete(id);
        }
        this.removedPlacements = removed;
        this.placements = mergePlacements(this.placements, saved.placements).filter((p) => !removed.has(p.id));
    }

    // The saved session copy for this key, or null. An unreadable copy is kept aside, never overwritten.
    // savedStatus says why: "loaded", "missing", "moved" (invalid JSON kept aside), "error" or "foreign".
    async readSaved() {
        this.savedStatus = null;
        const file = this.sessionFile;
        if (!file) return null;
        let text;
        try {
            text = await readFile(file, "utf8");
        } catch (error) {
            this.savedStatus = error.code === "ENOENT" ? "missing" : "error";
            if (error.code !== "ENOENT") this.restoreWarning = `Could not read the saved review: ${error.message}`;
            return null;
        }
        let saved;
        try {
            saved = JSON.parse(text);
        } catch (error) {
            const backup = `${file}.unreadable-${Date.now()}`;
            const moved = await rename(file, backup).then(() => true, () => false);
            this.savedStatus = moved ? "moved" : "error";
            this.restoreWarning = `The saved review was not valid JSON (${error.message}); it was kept as ${path.basename(backup)} and a new review was started`;
            return null;
        }
        if (saved?.schema !== REVIEW_SCHEMA || saved.key !== this.key) {
            this.savedStatus = "foreign";
            return null;
        }
        this.savedStatus = "loaded";
        let migrated = false, unnumbered = false;
        const entries = (items) => !Array.isArray(items) ? [] : items.map((item) => {
            const entry = withUser(item);
            if (!isNo(entry.no)) unnumbered = true;
            if (!entry.itemId) {
                entry.itemId = randomUUID();
                migrated = true;
            }
            return entry;
        });
        return {
            raw: saved,
            measurements: entries(saved.measurements),
            annotations: entries(saved.annotations),
            migrated,
            unnumbered,
            modelColors: saved.modelColors ?? {},
            dismissedFindings: Array.isArray(saved.dismissedFindings) ? saved.dismissedFindings : [],
            deepChecks: Array.isArray(saved.deepChecks) ? saved.deepChecks : [],
            placements: Array.isArray(saved.placements) ? saved.placements : [],
            removedPlacements: Array.isArray(saved.removedPlacements) ? saved.removedPlacements.filter((id) => typeof id === "string") : [],
            nextNo: isNo(saved.nextNo) ? saved.nextNo : 1,
            createdAt: saved.createdAt,
            updatedAt: saved.updatedAt,
            revision: saved.revision ?? saved.updatedAt ?? null,
        };
    }

    toJSON() {
        return {
            schema: REVIEW_SCHEMA,
            title: this.title,
            key: this.key,
            models: this.models,
            units: "mm",
            coordinates: "model (export) coordinates; printHeightMm is measured from the lowest loaded point",
            createdAt: this.createdAt,
            updatedAt: this.updatedAt,
            revision: this.revision,
            nextNo: this.nextNo,
            measurements: this.measurements,
            annotations: this.annotations,
            ...(this.modelColors.size ? { modelColors: Object.fromEntries(this.modelColors) } : {}),
            ...(this.dismissedFindings.size ? { dismissedFindings: [...this.dismissedFindings] } : {}),
            ...(this.deepChecks.size ? { deepChecks: [...this.deepChecks] } : {}),
            ...(this.placements.length ? { placements: this.placements } : {}),
            ...(this.removedPlacements.size ? { removedPlacements: [...this.removedPlacements] } : {}),
            ...(this.comparisons ? { comparisons: this.comparisons } : {}),
        };
    }

    // Append to the stored parent, never to a panel's possibly stale copy. No reply
    // is visible in memory (or eligible for a later autosave) until replace succeeds.
    async reply({ itemId, text, replyId = randomUUID(), links }, createdBy, { bindLinks, choice, verifyChoice }) {
        if (typeof itemId !== "string" || !itemId || typeof text !== "string" || (!choice && !text.trim()) || text.length > 2000 ||
            typeof replyId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(replyId)) {
            throw new M.MeasureError("input_invalid", "A reply needs an itemId, text and a valid reply ID.");
        }
        if (choice && (createdBy !== "user" || links !== undefined)) throw new M.MeasureError("input_invalid", "Post choices from Review.");
        const file = this.sessionFile;
        if (!file) throw new M.MeasureError("workspace_unavailable", "Saving a reply requires a session workspace.");
        return writeReview(file, async () => {
            const saved = await this.readSaved();
            if (!saved) throw new Error("Could not read the saved review.");
            const parent = saved.raw.annotations.find((a) => a.itemId === itemId);
            if (!parent) throw new M.MeasureError("not_found", "This note or finding is unavailable.");
            const replies = parent.replies ?? [];
            const existing = replies.find((r) => r.replyId === replyId);
            const linkRequest = links === undefined ? undefined : digest(links);
            const recorded = existing?.choice;
            const sameChoice = !recorded && !choice || (recorded && choice && recorded.revision === choice.revision
                && recorded.previous === choice.previous && recorded.withdraw === choice.withdraw && recorded.option?.optionId === choice.optionId);
            if (existing && (!sameChoice || existing.createdBy !== createdBy || existing.text !== text.trim() || existing.linkRequest !== linkRequest)) {
                throw new M.MeasureError("input_invalid", "That reply ID already belongs to a different message.");
            }
            if (!existing) {
                const evidence = links === undefined ? {} : { links: await bindLinks(links, saved), linkRequest };
                if (choice) {
                    evidence.choice = bindChoice(parent, choice);
                    if (!choice.withdraw) await verifyChoice(parent, saved);
                }
                const createdAt = now();
                replies.push({ replyId, createdBy, createdAt, text: text.trim(), ...evidence });
                parent.replies = replies;
                await writeJson(file, { ...saved.raw, updatedAt: createdAt, revision: randomUUID() });
            }
            return { itemId, id: parent.id, no: parent.no, replyId, replies };
        });
    }

    async persist(removal, edit) {
        const file = this.sessionFile;
        if (!file) return null;
        return writeReview(file, () => this.persistLocked(file, removal, edit));
    }

    async persistLocked(file, removal, edit) {
        const saved = await this.readSaved();
        if (!saved && ["error", "foreign"].includes(this.savedStatus)) throw new Error("Could not read the saved review.");
        const current = edit && saved?.annotations.find((a) => a.itemId === edit.itemId);
        if (edit && (edit.decision || current?.decision || this.annotations.find((a) => a.id === edit.id)?.decision)) {
            const question = current && decisionOf(current);
            if (!current || current.text !== edit.text || question?.revision !== decisionOf(edit)?.revision) {
                throw new M.MeasureError("discussion_changed", "The question changed. Review it before editing.");
            }
            if (question?.answer) throw new M.MeasureError("discussion_changed", "This question has a choice. Ask a new question.");
        }
        // Replies are append-only. Check the offered tail under the same lock as the deletion.
        if (removal) {
            const { entry, lastReplyId } = removal;
            const current = saved?.annotations.find((a) => a.id === entry.id);
            if (current && current.itemId !== entry.itemId) throw new M.MeasureError("discussion_changed", "This item changed. Reopen the review.");
            if (current?.replies) entry.replies = current.replies;
            if (entry.replies?.at(-1)?.replyId !== lastReplyId) {
                throw new M.MeasureError("discussion_changed", "Replies changed. Review them before deleting.");
            }
        }
        this.updatedAt = now();
        if (saved) this.mergePlacementRecords(saved);
        if (saved && saved.revision && saved.revision !== this.syncedAt) {
            let added = 0;
            let clashes = 0;
            const inFile = new Set();
            const unnumbered = ({ no: _no, ...rest }) => JSON.stringify(rest);
            const merge = (local, other) => {
                const mine = new Map(local.map((entry) => [entry.id, entry]));
                const extra = [];
                for (const entry of other) {
                    if (!entry?.id || this.removedIds.has(entry.id)) continue;
                    inFile.add(entry.id);
                    const own = mine.get(entry.id);
                    if (!own) {
                        extra.push(entry);
                        added++;
                        continue;
                    }
                    // A saved entry's number is the one every panel uses, so this panel adopts it.
                    if (isNo(entry.no)) own.no = entry.no;
                    if (!saved.migrated && entry.itemId) own.itemId = entry.itemId;
                    const base = this.savedAnnotations.get(entry.id);
                    if (base) {
                        for (const key of new Set([...Object.keys(base), ...Object.keys(entry)])) {
                            if (own[key] !== base[key]) continue;
                            if (Object.hasOwn(entry, key)) own[key] = entry[key];
                            else delete own[key];
                        }
                    } else if (entry.view) own.view = entry.view;
                    if (entry.replies) own.replies = entry.replies;
                    if ((entry.replies?.length || entry.decision) && entry.view?.compare && !own.view?.compare) {
                        own.view = entry.view;
                        own.subject = entry.subject;
                    }
                    if (unnumbered(own) !== unnumbered(entry)) clashes++;
                }
                return [...extra, ...local];
            };
            this.measurements = merge(this.measurements, saved.measurements)
                .filter((m) => !this.savedMeasurements.has(m.id) || inFile.has(m.id)).slice(-MAX_MEASUREMENTS);
            this.annotations = merge(this.annotations, saved.annotations)
                .filter((a) => !this.savedAnnotations.has(a.id) || inFile.has(a.id));
            this.mergeAnalysis(saved);
            // Saved entries keep their numbers; an entry not saved yet whose number another panel took moves.
            this.nextNo = Math.max(this.nextNo, saved.nextNo);
            this.numberEntries([...this.measurements, ...this.annotations].filter((e) => inFile.has(e.id)));
            if (added || clashes) {
                this.mergeNote = `Merged ${added} entr${added === 1 ? "y" : "ies"} saved by another panel showing these models`
                    + (clashes ? `; ${clashes} entr${clashes === 1 ? "y was" : "ies were"} changed in both and this panel's version was kept` : "");
            }
        }
        this.revision = randomUUID();
        await writeJson(file, this.toJSON());
        this.placementEdits.clear();
        this.colorEdits.clear();
        this.rememberSaved(this.revision);
        return file;
    }

    addMeasurement(input, result, createdBy, view) {
        const entry = {
            id: shortId("m"),
            itemId: randomUUID(),
            view,
            no: this.takeNo(),
            label: input.label ?? null,
            kind: result.kind,
            summary: lineFor(result),
            input: publicResult(input),
            result: publicResult(result),
            overlay: compactOverlay(result.overlay),
            visible: input.show !== false,
            createdBy,
            createdAt: now(),
        };
        this.measurements.push(entry);
        if (this.measurements.length > MAX_MEASUREMENTS) this.measurements.shift();
        return entry;
    }

    // A shown measurement made from the same request, if any.
    findSameMeasurement(input, hashes, placement) {
        return this.measurements.find((m) => m.visible && m.kind === input?.kind && sameMeasurementInput(m.input, input)
            && (!placement || (m.subject?.type === "version" && sameValue(m.view?.placement, placement)))
            && (!hashes || sameValue(m.result.layers.map((l) => l.inputHash), hashes))) ?? null;
    }

    // Shows or hides every measurement and annotation.
    setAllVisible(visible) {
        for (const entry of [...this.measurements, ...this.annotations]) entry.visible = visible;
        return this.measurements.length + this.annotations.length;
    }

    removeMeasurements(ids) {
        const before = this.measurements.length;
        for (const m of this.measurements) if (ids === "all" || ids.includes(m.id)) this.removedIds.add(m.id);
        this.measurements = ids === "all" ? [] : this.measurements.filter((m) => !ids.includes(m.id));
        return before - this.measurements.length;
    }

    annotate(input, createdBy, view) {
        if (input.remove) {
            if (this.annotations.some((a) => a.id === input.remove && a.analysis)) this.dismissedFindings.add(input.remove);
            const before = this.annotations.length + this.measurements.length;
            this.removedIds.add(input.remove);
            this.annotations = this.annotations.filter((a) => a.id !== input.remove);
            this.measurements = this.measurements.filter((m) => m.id !== input.remove);
            if (before === this.annotations.length + this.measurements.length) throw new M.MeasureError("id_unknown", `No annotation or measurement ${input.remove}`);
            return { removed: input.remove };
        }
        if (input.measurementId && !this.measurements.some((m) => m.id === input.measurementId)) {
            throw new M.MeasureError("id_unknown", `No measurement ${input.measurementId}`);
        }
        if (input.id) {
            const existing = this.annotations.find((a) => a.id === input.id);
            if (!existing) throw new M.MeasureError("id_unknown", `No annotation ${input.id}`);
            for (const key of ["text", "severity", "status", "kind", "measurementId", "comparisonId"]) if (input[key] !== undefined) existing[key] = input[key];
            if (input.decision === null) delete existing.decision;
            else if (input.decision) existing.decision = input.decision;
            if (input.at !== undefined) existing.position = input.at ? r4(input.at) : null;
            if (typeof input.show === "boolean") existing.visible = input.show;
            existing.updatedAt = now();
            existing.updatedBy = createdBy;
            return existing;
        }
        if (typeof input.text !== "string" || !input.text.trim()) throw new M.MeasureError("input_invalid", "A new annotation needs text");
        const measurement = input.measurementId ? this.measurements.find((m) => m.id === input.measurementId) : null;
        const position = input.at ?? measurement?.overlay?.anchor ?? null;
        const kind = input.kind ?? (input.severity ? "finding" : "note");
        const entry = {
            id: shortId(kind === "finding" ? "f" : "n"),
            itemId: randomUUID(),
            view,
            no: this.takeNo(),
            kind,
            text: input.text,
            position: position ? r4(position) : null,
            severity: input.severity ?? (kind === "finding" ? "medium" : "info"),
            status: input.status ?? "open",
            measurementId: input.measurementId ?? null,
            ...(input.decision && { decision: input.decision }),
            ...(input.comparisonId ? { comparisonId: input.comparisonId } : {}),
            visible: input.show !== false,
            createdBy,
            createdAt: now(),
        };
        this.annotations.push(entry);
        return entry;
    }

    findings(filter = {}, context = {}) {
        const counts = {};
        for (const a of this.annotations) counts[a.status] = (counts[a.status] ?? 0) + 1;
        const subjects = { reviewKey: this.key, measurement: (id) => this.measurements.find((m) => m.id === id), ...context };
        const items = { annotations: this.annotations, measurements: this.measurements };
        return {
            key: this.key,
            models: this.models,
            counts,
            ...findingList(withSubjects(items, subjects), filter),
            sessionFile: this.sessionFile ? "session workspace" : "not available (no session workspace)",
            restoreWarning: this.restoreWarning ?? undefined,
        };
    }
}

// Copies with each item's subject, derived for older items without rewriting them.
export function withSubjects({ annotations, measurements }, context) {
    const add = (entry) => ({ ...entry, subject: subjectOf(entry, context), ...(entry.decision && { decision: decisionOf(entry) }) });
    return { annotations: annotations.map(add), measurements: measurements.map(add) };
}

// An item ID, Subject or measurement Kind targets the separate measurement list too.
export function findingList(items, { includeMeasurements = true, ...filter }) {
    const rank = (s) => SEVERITIES.indexOf(s);
    const direct = filter.itemId !== undefined || filter.subject !== undefined || filter.kind === "measurement";
    return {
        annotations: items.annotations.filter((a) => matchesFinding(a, filter))
            .sort((a, b) => rank(b.severity) - rank(a.severity) || a.createdAt.localeCompare(b.createdAt)),
        measurements: includeMeasurements ? items.measurements.filter((m) => !direct || matchesFinding(m, filter, true))
            .map(({ id, itemId, no, label, kind, summary, subject, createdBy, visible, view, canvas }) =>
                ({ id, itemId, no, type: "measurement", label, kind, summary, subject, createdBy, visible, view, ...(canvas && { canvas }) })) : undefined,
    };
}

// Atomic replace through a fresh temp file: the random name and exclusive create mean concurrent
// writers never share a temp file and a pre-planted file or symlink at that name is refused.
export async function writeJson(file, data) {
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
    try {
        await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx" });
        await rename(temp, file);
    } catch (error) {
        await unlink(temp).catch(() => undefined);
        throw error;
    }
}

export function slug(text) {
    return String(text || "review").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "review";
}
