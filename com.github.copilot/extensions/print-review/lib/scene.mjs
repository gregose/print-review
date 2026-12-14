// SPDX-License-Identifier: AGPL-3.0-or-later
// Scene state for one canvas instance: layers, diff report, section and camera.
// The canvas only displays diff reports (format in docs/development.md); it never decides acceptance itself.

import { readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { parseStl, describeBounds, sectionStats, round, AXES } from "./stl.mjs";
import { resolveCheckout, readSource, readDiffFolder, resolveWriteTarget, resolveFile } from "./sources.mjs";
import { ToolpathLayer, readSliceFolder, gcodeFrom3mf, parseMatrix, boundedData } from "./toolpath.mjs";
import { InstanceServer, newId } from "./server.mjs";
import { BUILD } from "./build.mjs";
import { buildIndex, MeasureError, sectionMeasure } from "./measure.mjs";
import { ReviewDocument, runMeasurement, publicResult, writeJson, slug, SEVERITIES, STATUSES, headlineFor } from "./review.mjs";
import { readSliceOverview, compareSummaries } from "./evidence.mjs";

// Grey baseline, green added and red removed material, matching common diff overlays.
const BASELINE = { color: [0.65, 0.65, 0.7], opacity: 0.18 };
const ADDED = [0.1, 0.8, 0.2];
const REMOVED = [0.95, 0.15, 0.1];
const CANDIDATE = [0.33, 0.55, 0.95];
const PALETTE = [[0.72, 0.75, 0.8], [0.33, 0.55, 0.95], [0.95, 0.6, 0.2], [0.65, 0.4, 0.9], [0.2, 0.75, 0.75]];
const CAMERAS = ["iso", "top", "bottom", "front", "back", "left", "right"];
const VISUAL_NOTICE = "Visual overlay only - not an acceptance result. Use a geometric diff report for a verdict.";
const MEASURE_NOTICE = "Measurements are evidence for review, not an acceptance result.";
const ANNOTATION_KINDS = ["note", "finding"];
const TOOLPATH_NOTICE = "Toolpaths are shown as written in the G-code; statistics are parsed from it. Evidence for review, not an acceptance result.";
const SLICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REPORT_NOTICE = "Overlay is a visual aid. The status shown is the diff report's, quoted verbatim.";
const REPORT_KEYS = ["status", "reason", "tolerance_mm3", "volumes_mm3", "byte_identical", "net_boolean_volume_delta_mm3",
    "raw_signed_volume_delta_mm3", "delta_disagreement_mm3", "surface_area_delta_mm2", "diagnostic_bounds_mm", "topology_note"];

export const CANVAS_SCHEMA = "print-review/canvas@1";

// Where a panel's scene record lives in the session workspace. The panel ID only points at what
// to show; review data stays keyed by the model set (see ReviewDocument).
export function canvasRecordPath(workspacePath, instanceId) {
    if (!workspacePath || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(instanceId ?? "")) return null;
    return path.join(workspacePath, "files", "print-review", "canvases", `${instanceId}.json`);
}

// The panel's saved scene record, or null when there is none. A record that exists but can't be used
// (unreadable, invalid JSON, another schema) throws, so callers keep it instead of starting over.
export async function readCanvasRecord(file) {
    if (!file) return null;
    let text;
    try {
        text = await readFile(file, "utf8");
    } catch (error) {
        if (error.code === "ENOENT") return null;
        throw new Error(`the saved scene record could not be read (${error.message})`);
    }
    let record;
    try {
        record = JSON.parse(text);
    } catch (error) {
        throw new Error(`the saved scene record is not valid JSON (${error.message})`);
    }
    if (record?.schema !== CANVAS_SCHEMA) {
        throw new Error(`the saved scene record has schema ${JSON.stringify(record?.schema ?? null)}, not ${CANVAS_SCHEMA}`);
    }
    return record;
}

export class Review {
    constructor({ title, checkout, workingDirectory, workspacePath, instanceId, openInput }) {
        this.title = title || "Print review";
        this.defaultCheckout = checkout;
        this.workingDirectory = workingDirectory;
        this.version = 0;
        this.layers = [];
        this.positions = new Map();
        this.indexes = new Map();
        this.doc = new ReviewDocument({ title: this.title, workspacePath });
        this.diff = null;
        this.section = { enabled: false, axis: "z", position: null, keep: "below" };
        this.view = { preset: "iso", version: 0 };
        this.error = null;
        this.instanceId = instanceId ?? null;
        this.workspacePath = workspacePath ?? null;
        this.toolpath = null;
        this.sceneFile = canvasRecordPath(workspacePath, instanceId);
        this.restoring = false;
        this.openInput = openInput ?? {};
        this.sceneSpec = { loads: [], diff: null, gcode: null };
        this.restore = null;
        // While set, the saved record is not rewritten: a failed restore or an unusable record is kept
        // until a deliberate load or diff replaces the scene. { reason, setAside } where setAside moves an
        // unusable record out of the way before it is replaced.
        this.sceneHold = null;
        this.sceneWrite = Promise.resolve();
        this.queue = Promise.resolve();
        this.server = new InstanceServer(() => this.publicState(), (message) => this.handleUi(message));
    }

    // Changes made with the panel's own controls, so status and screenshots match what the maintainer sees.
    // Returns a JSON-able result for measure/annotate so the page can show errors and results.
    handleUi(message) {
        if (message.kind === "measure") {
            return this.run((r) => r.measure(message.input ?? {}, "maintainer")).then((result) => ({ id: result.id, summary: result.summary, headline: headlineFor(result.kind, result) ?? result.summary }));
        }
        if (message.kind === "annotate") {
            return this.run((r) => r.annotate(message.input ?? {}, "maintainer")).then((result) => ({ id: result.id ?? result.removed }));
        }
        // Queued with agent actions so saves never interleave.
        if (message.kind === "measurement") {
            return this.run(async () => {
                const entry = this.doc.measurements.find((m) => m.id === message.id);
                if (!entry || typeof message.visible !== "boolean") throw new Error("bad measurement update");
                entry.visible = message.visible;
                this.changed();
                return this.saveSession();
            });
        }
        if (message.kind === "clear_measurements") {
            return this.run(async () => {
                this.doc.removeMeasurements("all");
                this.changed();
                return this.saveSession();
            });
        }
        // The panel's "Save review to repo": an explicit click, to the default path in the checkout.
        if (message.kind === "save_review") {
            return this.run((r) => r.saveReview({ to: "checkout" }));
        }
        if (message.kind === "cut") {
            return this.run(async () => {
                const layer = this.layers.find((l) => l.id === message.object);
                if (!layer || typeof message.cut !== "boolean") throw new Error("bad cut update");
                layer.cut = message.cut;
                // A model's cut icon is the cut for that model: turning it on with the cut off cuts only
                // this model; turning off the last cut model turns the cut off and resets the choice.
                if (message.cut && !this.section.enabled) {
                    for (const other of this.layers) other.cut = other === layer;
                    this.setCutEnabled(true);
                } else if (!message.cut && this.section.enabled && !this.layers.some((l) => l.cut)) {
                    this.setCutEnabled(false);
                    for (const other of this.layers) other.cut = true;
                }
                this.changed();
                await this.persistScene();
                return undefined;
            });
        }
        if (message.kind === "visibility") {
            return this.run(async () => {
                if (typeof message.object !== "string" || typeof message.visible !== "boolean") throw new Error("bad visibility update");
                await this.setVisibility({ objects: [message.object], visible: message.visible });
                return undefined;
            });
        }
        if (message.kind === "toolpath") {
            return this.run(async () => {
                if (!this.toolpath) throw new Error("no toolpath");
                const { layer, below, hidden, travel, syncSection, visible } = message;
                this.applyToolpathView({ layer, below, hidden, travel, syncSection, visible });
                this.changed();
                await this.persistScene();
                return undefined;
            });
        }
        if (message.kind === "layer") {
            const layer = this.layers.find((l) => l.id === message.id);
            if (!layer || typeof message.visible !== "boolean") throw new Error("bad layer update");
            layer.visible = message.visible;
        } else if (message.kind === "section") {
            const bounds = this.sceneBounds();
            const { enabled, axis, position, keep } = message;
            if (!bounds || typeof enabled !== "boolean" || !Object.hasOwn(AXES, axis)
                || !["below", "above"].includes(keep) || !Number.isFinite(position)) throw new Error("bad section update");
            const k = AXES[axis];
            const next = { enabled, axis, keep, position: Math.min(bounds.max[k], Math.max(bounds.min[k], position)) };
            this.unlinkSectionIfMoved(next);
            this.section = next;
        } else if (message.kind === "camera") {
            if (!CAMERAS.includes(message.preset)) throw new Error("bad camera update");
            // A deliberate move is shared: every attached view applies it, except the view it came from,
            // which already moved. It is saved with the scene.
            this.view = { preset: message.preset, version: this.view.version + 1,
                origin: typeof message.view === "string" ? message.view : null };
        } else {
            throw new Error("unknown update");
        }
        this.changed();
        this.persistScene();
    }

    async start() {
        await this.server.start();
        return this;
    }

    async close() {
        await this.sceneWrite;
        if (this.toolpath) this.server.unregisterToolpath(this.toolpath.id);
        return this.server.close();
    }

    // Serialize actions so a screenshot always sees the scene from the preceding load/diff.
    run(task) {
        const call = () => task(this);
        const result = this.queue.then(call, call);
        this.queue = result.catch(() => undefined);
        return result;
    }

    checkout(explicit, workingDirectory) {
        return resolveCheckout(explicit ?? this.defaultCheckout, [workingDirectory ?? this.workingDirectory, process.cwd()]);
    }

    changed({ fit = false, camera } = {}) {
        this.version++;
        if (fit || camera) this.view = { preset: camera ?? this.view.preset, version: this.view.version + 1 };
        this.server.broadcast({ type: "state", state: this.publicState() });
    }

    async makeLayer(source, checkout, role, style) {
        const { buffer, label, origin } = await readSource(source, checkout);
        let mesh;
        try {
            mesh = parseStl(buffer);
        } catch (error) {
            throw new CanvasError("stl_invalid", `${label}: ${error.message}`);
        }
        return {
            id: newId(),
            label,
            role,
            visible: true,
            // Whether the section cut applies to this model (the cut itself is on or off for the scene).
            cut: true,
            wireframe: false,
            opacity: 1,
            ...style,
            info: { format: mesh.format, triangles: mesh.triangles, boundsMm: describeBounds(mesh.bounds), source: origin },
            bounds: mesh.bounds,
            mesh: mesh.positions,
        };
    }

    replaceLayers(layers, append = false) {
        if (!append) {
            for (const layer of this.layers) this.server.unregisterMesh(layer.meshId);
            this.layers = [];
        }
        for (const layer of layers) {
            const { mesh, ...rest } = layer;
            rest.meshId = this.server.registerMesh(mesh);
            this.positions.set(rest.id, mesh);
            this.layers.push(rest);
        }
        const live = new Set(this.layers.map((layer) => layer.id));
        for (const id of this.positions.keys()) if (!live.has(id)) this.positions.delete(id);
        for (const id of this.indexes.keys()) if (!live.has(id)) this.indexes.delete(id);
        this.clampSection();
        this.error = null;
    }

    async load({ files, replace = true, checkout, camera }, workingDirectory) {
        const root = await this.checkout(checkout, workingDirectory);
        const offset = replace || this.diff ? 0 : this.layers.length;
        const layers = [];
        for (const [i, source] of files.entries()) {
            layers.push(await this.makeLayer(source, root, "mesh", { color: PALETTE[(offset + i) % PALETTE.length] }));
        }
        const append = !replace && !this.diff;
        this.diff = null;
        this.replaceLayers(layers, append);
        await this.releaseSceneHold();
        const spec = { files, checkout: root ?? undefined };
        const gcode = this.sceneSpec.gcode ?? null;
        this.sceneSpec = append ? { loads: [...this.sceneSpec.loads, spec], diff: null, gcode } : { loads: [spec], diff: null, gcode };
        const restored = await this.openReview();
        this.changed({ fit: true, camera });
        await this.persistScene();
        return { review: restored, loaded: layers.map(summarizeLayer), layerCount: this.layers.length, sceneBoundsMm: describeBounds(this.sceneBounds()) };
    }

    async diffScene({ baseline, candidate, diffDir, checkout, camera }, workingDirectory) {
        const root = await this.checkout(checkout, workingDirectory);
        const layers = [await this.makeLayer(baseline, root, "baseline", { ...BASELINE })];
        let diff;
        if (diffDir) {
            const folder = await readDiffFolder(diffDir, root);
            if (candidate) layers.push(await this.makeLayer(candidate, root, "candidate", { color: CANDIDATE, visible: false }));
            for (const file of folder.files) {
                const outside = file.role.endsWith("-outside");
                layers.push(await this.makeLayer(file.path, root, file.role, {
                    label: `${file.role}.stl`,
                    color: file.role.startsWith("added") ? ADDED : REMOVED,
                    visible: !outside,
                    wireframe: outside,
                }));
            }
            const report = {};
            for (const key of REPORT_KEYS) if (folder.report[key] !== undefined) report[key] = folder.report[key];
            const inputs = folder.report.inputs ?? {};
            const check = (role) => {
                const layer = layers.find((l) => l.role === role);
                if (!layer) return "not loaded";
                const expected = inputs[role]?.sha256;
                if (!expected) return "report has no hash";
                return expected === layer.info.source.sha256 ? "match" : "MISMATCH";
            };
            diff = {
                mode: "report",
                folder: folder.folder,
                report,
                differenceFiles: folder.files.map((f) => f.role),
                inputHashCheck: { baseline: check("baseline"), candidate: check("candidate") },
                notice: REPORT_NOTICE,
            };
        } else {
            layers.push(await this.makeLayer(candidate, root, "candidate", { color: CANDIDATE }));
            diff = { mode: "visual", notice: VISUAL_NOTICE };
        }
        this.diff = diff;
        this.replaceLayers(layers);
        await this.releaseSceneHold();
        this.sceneSpec = { loads: [], diff: { baseline, candidate, diffDir, checkout: root ?? undefined }, gcode: this.sceneSpec.gcode ?? null };
        const restored = await this.openReview();
        this.changed({ fit: true, camera });
        await this.persistScene();
        return { review: restored, diff, layers: this.layers.map(summarizeLayer), sceneBoundsMm: describeBounds(this.sceneBounds()) };
    }

    sceneBounds() {
        if (!this.layers.length) return null;
        const min = [Infinity, Infinity, Infinity];
        const max = [-Infinity, -Infinity, -Infinity];
        for (const layer of this.layers) {
            for (let k = 0; k < 3; k++) {
                min[k] = Math.min(min[k], layer.bounds.min[k]);
                max[k] = Math.max(max[k], layer.bounds.max[k]);
            }
        }
        return { min, max };
    }

    clampSection() {
        const bounds = this.sceneBounds();
        if (!bounds || this.section.position === null) return;
        const k = AXES[this.section.axis];
        this.section.position = Math.min(bounds.max[k], Math.max(bounds.min[k], this.section.position));
    }

    async setSection(input) {
        const bounds = this.sceneBounds();
        if (!bounds) throw new CanvasError("scene_empty", "Load a mesh before setting a section");
        const axis = input.axis ?? this.section.axis;
        const k = AXES[axis];
        const lo = bounds.min[k];
        const hi = bounds.max[k];
        let position;
        if (input.position !== undefined) position = input.position;
        else if (input.height !== undefined) position = lo + input.height;
        else if (input.fraction !== undefined) position = lo + input.fraction * (hi - lo);
        else if (this.section.position !== null && axis === this.section.axis) position = this.section.position;
        else position = (lo + hi) / 2;
        if (position < lo || position > hi) {
            throw new CanvasError("section_out_of_range",
                `${axis} = ${round(position)} mm is outside the loaded range ${round(lo)} to ${round(hi)} mm`);
        }
        const cutModels = input.objects === undefined ? null : this.resolveModels(input.objects);
        const next = {
            enabled: input.enabled ?? true,
            axis,
            position,
            keep: input.keep ?? this.section.keep,
        };
        const unlinked = this.unlinkSectionIfMoved(next);
        this.section = next;
        if (cutModels) for (const layer of this.layers) layer.cut = cutModels.has(layer.id);
        this.changed();
        await this.persistScene();
        const report = this.sectionReport(input.measure ?? true);
        return unlinked ? { ...report, layerLink: { ...report.layerLink, unlinked: true,
            note: "The cut no longer follows the toolpath layer; goto_layer with syncSection: true links it again" } } : report;
    }

    // A cut moved or turned off by hand no longer follows the toolpath layer, so the link is cleared
    // rather than left on and overridden at the next layer change. Returns true when it was cleared.
    unlinkSectionIfMoved(next) {
        const t = this.toolpath;
        if (!t?.view.syncSection) return false;
        const cur = this.section;
        const moved = !next.enabled || next.axis !== cur.axis || next.keep !== cur.keep
            || cur.position === null || Math.abs(next.position - cur.position) > 1e-6;
        if (!moved) return false;
        t.setView({ syncSection: false });
        return true;
    }

    // ---------- Scene objects ----------

    // Model ids for a list of model ids or labels ("all" for every model).
    resolveModels(names) {
        if (!Array.isArray(names) || !names.length || !names.every((n) => typeof n === "string" && n.length)) {
            throw new CanvasError("input_invalid", "objects must list model ids or labels");
        }
        const ids = new Set();
        for (const name of names) {
            const found = name === "all" ? this.layers : this.layers.filter((l) => l.id === name || l.label === name);
            if (!found.length) {
                throw new CanvasError("not_found", `No model ${JSON.stringify(name)}. Models: ${this.layers.map((l) => `${l.label} (id ${l.id})`).join("; ") || "none loaded"}`);
            }
            if (found.length > 1 && name !== "all") throw new CanvasError("ambiguous", `${JSON.stringify(name)} names ${found.length} models; use an id`);
            for (const l of found) ids.add(l.id);
        }
        return ids;
    }

    // The loaded model a placed toolpath was sliced from, matched by the slice job's input hashes.
    toolpathParent() {
        const inputs = this.toolpath?.slice?.inputs ?? [];
        const hashes = new Set(inputs.map((i) => i?.sha256).filter(Boolean));
        return this.layers.find((l) => hashes.has(l.info.source.sha256))?.id ?? null;
    }

    // Whether the cut follows the toolpath layer, and if it can't, why.
    layerLink() {
        const t = this.toolpath;
        if (!t) return { available: false, linked: false, reason: "no toolpath loaded" };
        if (t.frame !== "model") return { available: false, linked: false, reason: "the toolpath has no placement on the model" };
        if (!this.layers.length) return { available: false, linked: false, reason: "no model loaded" };
        if (!t.alignedZ) return { available: false, linked: false, reason: "the placement tilts Z, so no horizontal cut matches a layer" };
        if (this.section.axis !== "z") return { available: false, linked: false, reason: "only a Z cut can follow the layer" };
        return { available: true, linked: Boolean(t.view.syncSection) };
    }

    // Every object the panel lists: models (by role, with whether the cut applies) and the toolpath (with its source model).
    sceneObjects() {
        const objects = this.layers.map((layer) => ({ id: layer.id, kind: layer.role, label: layer.label, visible: layer.visible, cut: layer.cut }));
        if (this.toolpath) objects.push({ id: this.toolpath.id, kind: "toolpath", label: this.toolpath.label, visible: this.toolpath.view.visible, parent: this.toolpathParent() });
        return objects;
    }

    // Turns the cut on (mid-range if it has no position yet) or off; off unlinks it from the layer.
    setCutEnabled(on) {
        if (on && this.section.position === null) {
            const bounds = this.sceneBounds();
            const k = AXES[this.section.axis];
            this.section.position = (bounds.min[k] + bounds.max[k]) / 2;
        }
        if (!on) this.unlinkSectionIfMoved({ ...this.section, enabled: false });
        this.section.enabled = on;
    }

    // Shows or hides objects by id or label; "toolpath" and "section" name those objects, "all" every one.
    async setVisibility({ objects, visible }) {
        if (!Array.isArray(objects) || !objects.length || !objects.every((o) => typeof o === "string" && o.length)) {
            throw new CanvasError("input_invalid", "objects must list object ids or labels");
        }
        if (typeof visible !== "boolean") throw new CanvasError("input_invalid", "visible must be true or false");
        const listed = this.sceneObjects();
        // The cut is a modifier on the models, not a listed object, but "section" (or "cut") still toggles it.
        const cutObject = { id: "section", kind: "section", label: "Section cut" };
        const all = this.layers.length ? [...listed, cutObject] : listed;
        const picked = new Map();
        for (const name of objects) {
            const matches = name === "all" ? all
                : all.filter((o) => o.id === name || o.label === name || (name === "toolpath" && o.kind === "toolpath") || (name === "cut" && o.kind === "section"));
            if (!matches.length) {
                throw new CanvasError("not_found", `No scene object ${JSON.stringify(name)}. Objects: ${all.map((o) => `${o.label} (${o.kind}, id ${o.id})`).join("; ") || "none loaded"}`);
            }
            if (matches.length > 1 && name !== "all") {
                throw new CanvasError("ambiguous", `${JSON.stringify(name)} names ${matches.length} objects; use an id: ${matches.map((o) => `${o.label} (id ${o.id})`).join("; ")}`);
            }
            for (const o of matches) picked.set(o.id, o);
        }
        for (const o of picked.values()) {
            if (o.kind === "toolpath") this.toolpath.setView({ visible });
            else if (o.kind === "section") this.setCutEnabled(visible);
            else this.layers.find((l) => l.id === o.id).visible = visible;
        }
        this.changed();
        await this.persistScene();
        return { changed: [...picked.values()].map((o) => ({ id: o.id, label: o.label, kind: o.kind, visible })), objects: this.sceneObjects(), section: { enabled: this.section.enabled } };
    }

    sectionReport(detail = false) {
        const bounds = this.sceneBounds();
        const { enabled, axis, position, keep } = this.section;
        if (!bounds || position === null) return { enabled: false };
        const k = AXES[axis];
        const models = detail ? this.measureModels() : null;
        return {
            enabled,
            axis,
            keep,
            positionMm: round(position),
            heightAboveLowestPointMm: round(position - bounds.min[k]),
            fraction: round((position - bounds.min[k]) / (bounds.max[k] - bounds.min[k] || 1), 4),
            loadedRangeMm: [round(bounds.min[k]), round(bounds.max[k])],
            layerLink: this.layerLink(),
            layers: this.layers.map((layer) => ({
                label: layer.label,
                role: layer.role,
                visible: layer.visible,
                cut: layer.cut,
                ...sectionStats(this.positions.get(layer.id), axis, position),
                ...(models ? { measurement: sectionDetail(models.find((m) => m.id === layer.id), axis, position, this.frame()) } : {}),
            })),
        };
    }

    // ---------- Panel scene record ----------

    // What this panel shows (title, the latest load or diff, section, camera, layer visibility), so a
    // reopen without input, a provider reload or a session resume can rebuild it. Writes are ordered.
    sceneRecord() {
        return {
            schema: CANVAS_SCHEMA,
            title: this.title,
            checkout: this.defaultCheckout,
            openInput: this.openInput,
            scene: this.sceneSpec,
            section: this.section,
            camera: this.view.preset,
            layers: this.layers.map((layer) => ({ label: layer.label, role: layer.role, visible: layer.visible, cut: layer.cut, sha256: layer.info.source.sha256 })),
            toolpath: this.toolpath ? { ...this.toolpath.view, sha256: this.toolpath.source.sha256 } : undefined,
            reviewKey: this.doc.key ?? undefined,
            updatedAt: new Date().toISOString(),
        };
    }

    holdScene(reason, { setAside = false } = {}) {
        this.sceneHold = { reason, setAside };
    }

    // A deliberate load or diff (not one replayed by a restore) replaces the scene, so the held record
    // can be written again. An unusable record is first kept beside it, never overwritten.
    async releaseSceneHold() {
        if (!this.sceneHold || this.restoring) return;
        const { setAside } = this.sceneHold;
        if (setAside && this.sceneFile) {
            await this.sceneWrite;
            const kept = `${this.sceneFile}.unusable-${Date.now()}`;
            try {
                await rename(this.sceneFile, kept);
                if (this.restore) this.restore.keptAs = path.basename(kept);
            } catch (error) {
                // Still held, and the next deliberate load tries to set it aside again.
                if (error.code !== "ENOENT") {
                    this.holdScene(`the unusable scene record could not be set aside (${error.message})`, { setAside: true });
                    return;
                }
            }
        }
        this.sceneHold = null;
        if (this.restore && ["failed", "unusable"].includes(this.restore.status)) this.restore.status = `${this.restore.status}; replaced by a new load`;
    }

    persistScene() {
        if (!this.sceneFile || this.restoring || this.sceneHold) return this.sceneWrite;
        const record = this.sceneRecord();
        this.sceneWrite = this.sceneWrite.then(() => writeJson(this.sceneFile, record)).then(() => {
            this.sceneSaveError = null;
        }, (error) => {
            this.sceneSaveError = error.message;
        });
        return this.sceneWrite;
    }

    // Rebuild the scene from a saved record. Models are read again from their sources; a model whose
    // content changed since is reported, and its review is the one for the new content.
    async restoreScene(record, workingDirectory) {
        const scene = record.scene ?? {};
        const steps = (scene.diff ? 1 : (scene.loads?.length ?? 0)) + (scene.gcode ? 1 : 0);
        this.restore = { from: "canvas record", savedAt: record.updatedAt ?? null, status: "restoring" };
        if (!steps) {
            this.restore.status = "no models were loaded";
            return this.restore;
        }
        // The record is only rewritten once the whole scene is back, so a failed restore keeps it.
        this.restoring = true;
        try {
            if (scene.diff) {
                await this.diffScene(scene.diff, workingDirectory);
            } else {
                for (const [i, load] of (scene.loads ?? []).entries()) {
                    await this.load({ files: load.files, checkout: load.checkout, replace: i === 0 }, workingDirectory);
                }
            }
            if (scene.gcode) await this.loadGcode(scene.gcode, workingDirectory);
        } catch (error) {
            this.restore.status = "failed";
            this.restore.error = error.message;
            this.holdScene(`the last restore failed (${error.message}); the saved record is kept until a model is loaded`);
            throw error;
        } finally {
            this.restoring = false;
        }
        const saved = new Map((record.layers ?? []).map((layer) => [`${layer.role}:${layer.label}`, layer]));
        const changedModels = [];
        for (const layer of this.layers) {
            const before = saved.get(`${layer.role}:${layer.label}`);
            if (!before) continue;
            if (typeof before.visible === "boolean") layer.visible = before.visible;
            if (typeof before.cut === "boolean") layer.cut = before.cut;
            if (before.sha256 && before.sha256 !== layer.info.source.sha256) changedModels.push(layer.label);
        }
        const bounds = this.sceneBounds();
        const section = record.section;
        if (bounds && section && Object.hasOwn(AXES, section.axis) && ["below", "above"].includes(section.keep)
            && (section.position === null || Number.isFinite(section.position))) {
            this.section = { enabled: Boolean(section.enabled), axis: section.axis, keep: section.keep, position: section.position };
            this.clampSection();
        }
        if (CAMERAS.includes(record.camera)) this.view = { preset: record.camera, version: this.view.version + 1 };
        if (this.toolpath && record.toolpath && typeof record.toolpath === "object") {
            const { layer, below, hidden, travel, syncSection, visible } = record.toolpath;
            try {
                this.toolpath.setView({ layer, below, hidden, travel, syncSection, visible });
            } catch {
                // A view the restored G-code can't show (fewer layers now) keeps the defaults.
            }
            if (record.toolpath.sha256 && record.toolpath.sha256 !== this.toolpath.source.sha256) changedModels.push(this.toolpath.label);
        }
        this.changed();
        await this.persistScene();
        this.restore.status = changedModels.length ? "restored; some models changed since" : "restored";
        if (changedModels.length) this.restore.changedModels = changedModels;
        return this.restore;
    }

    // ---------- Measurement and review ----------

    measureModels() {
        return this.layers.map((layer, position) => {
            let index = this.indexes.get(layer.id);
            if (!index) {
                index = buildIndex(this.positions.get(layer.id));
                this.indexes.set(layer.id, index);
            }
            return { id: layer.id, label: layer.label, role: layer.role, sha256: layer.info.source.sha256, visible: layer.visible, position, index };
        });
    }

    frame() {
        const bounds = this.sceneBounds();
        return { minZ: bounds.min[2], bounds };
    }

    async openReview() {
        const models = this.layers.map((layer) => {
            const source = layer.info.source;
            const shown = source.path && path.isAbsolute(source.path) ? path.basename(source.path) : source.path;
            return { label: layer.label, role: layer.role, sha256: source.sha256, source: { kind: source.kind, path: shown, commit: source.commit } };
        });
        const restored = await this.doc.open(models);
        return {
            restored,
            measurements: this.doc.measurements.length,
            annotations: this.doc.annotations.length,
            sessionFile: this.doc.sessionFile ? "session workspace" : "not available",
        };
    }

    async saveSession() {
        try {
            await this.doc.persist();
            this.saveError = null;
        } catch (error) {
            this.saveError = error.message;
        }
        return { saved: Boolean(this.doc.sessionFile) && !this.saveError };
    }

    // Called once the session workspace is known; see ReviewDocument.attachWorkspace.
    attachWorkspace(workspacePath) {
        return this.run(async () => {
            this.workspacePath ??= workspacePath;
            if (!this.sceneFile) {
                this.sceneFile = canvasRecordPath(workspacePath, this.instanceId);
                // A record saved by an earlier provider must not be replaced by a scene that never read it.
                try {
                    const record = await readCanvasRecord(this.sceneFile);
                    if (record && !this.layers.length) {
                        this.holdScene("a saved scene exists but this panel opened before the session workspace was known; open the panel again to restore it");
                    }
                } catch (error) {
                    this.holdScene(error.message, { setAside: true });
                }
                this.persistScene();
            }
            try {
                if (await this.doc.attachWorkspace(workspacePath)) this.changed();
            } catch (error) {
                this.saveError = error.message;
            }
        });
    }

    async measure(input, createdBy = "agent") {
        if (!this.layers.length) throw new CanvasError("scene_empty", "Load a mesh before measuring");
        if (input.kind === "clear") {
            const removed = this.doc.removeMeasurements(input.ids ?? "all");
            this.changed();
            await this.saveSession();
            return { removed };
        }
        let result;
        try {
            result = runMeasurement(this.measureModels(), input, this.frame());
        } catch (error) {
            if (error instanceof MeasureError) throw new CanvasError(error.code, error.message);
            throw error;
        }
        const entry = this.doc.addMeasurement(input, result, createdBy);
        this.changed();
        await this.saveSession();
        return {
            id: entry.id,
            summary: entry.summary,
            units: "mm",
            coordinates: "model (export) coordinates; printHeightMm is above the lowest loaded point",
            shown: entry.visible,
            ...entry.result,
            models: this.doc.models.map((m) => ({ label: m.label, sha256: m.sha256 })),
            notice: MEASURE_NOTICE,
        };
    }

    async annotate(input, createdBy = "agent") {
        if (!this.layers.length) throw new CanvasError("scene_empty", "Load a mesh before annotating");
        if (input.severity && !SEVERITIES.includes(input.severity)) throw new CanvasError("input_invalid", "bad severity");
        if (input.status && !STATUSES.includes(input.status)) throw new CanvasError("input_invalid", "bad status");
        if (input.kind && !ANNOTATION_KINDS.includes(input.kind)) throw new CanvasError("input_invalid", "bad kind");
        let result;
        try {
            result = this.doc.annotate(input, createdBy);
        } catch (error) {
            if (error instanceof MeasureError) throw new CanvasError(error.code, error.message);
            throw error;
        }
        this.changed();
        await this.saveSession();
        return result;
    }

    listFindings(filter = {}) {
        return { ...this.doc.findings(filter), saveError: this.saveError ?? undefined, notice: MEASURE_NOTICE };
    }

    async saveReview({ to = "session", path: rel, checkout }, workingDirectory) {
        if (!this.doc.key) throw new CanvasError("scene_empty", "Load a mesh before saving a review");
        if (to === "session") {
            if (!this.doc.sessionFile) throw new CanvasError("workspace_unavailable", "This session has no workspace folder; save to the checkout instead");
            await this.doc.persist();
            return { saved: "session workspace", key: this.doc.key, measurements: this.doc.measurements.length, annotations: this.doc.annotations.length };
        }
        const root = await this.checkout(checkout, workingDirectory);
        if (!root) throw new CanvasError("checkout_required", "Saving into the repository needs a git checkout");
        const relative = rel ?? path.posix.join(".print-review", `${slug(this.title)}-${this.doc.key}.json`);
        if (!relative.endsWith(".json")) throw new CanvasError("path_invalid", "path must end in .json");
        // Realpath-checked, so a symlinked folder or file in the checkout can't redirect the write outside it.
        const target = await resolveWriteTarget(root, relative);
        this.doc.updatedAt = new Date().toISOString();
        await writeJson(target, this.doc.toJSON());
        return { saved: "checkout", path: path.relative(root, target).split(path.sep).join("/"), key: this.doc.key,
            measurements: this.doc.measurements.length, annotations: this.doc.annotations.length,
            note: "Written into the working tree only; nothing was committed." };
    }

    captionLines() {
        const lines = [this.layers.filter((l) => l.visible).map((l) => `${l.label} (${l.role})`).join(" | ") || "(empty)"];
        const bounds = this.sceneBounds();
        if (this.section.enabled && bounds && this.section.position !== null) {
            const k = AXES[this.section.axis];
            lines.push(`Section ${this.section.axis} = ${round(this.section.position, 2)} mm export coordinates, `
                + `${round(this.section.position - bounds.min[k], 2)} mm above lowest point, keeping ${this.section.keep}`);
        }
        if (this.toolpath) lines.push(this.toolpath.view.visible ? this.toolpathCaption() : `Toolpath ${this.toolpath.label}: hidden`);
        const shown = this.doc.measurements.filter((m) => m.visible);
        for (const m of shown.slice(-4)) lines.push(`${m.label ? `${m.label}: ` : ""}${m.summary}`);
        if (shown.length > 4) lines.push(`(+${shown.length - 4} more measurements)`);
        const open = this.doc.annotations.filter((a) => a.kind === "finding" && a.status === "open").length;
        if (open) lines.push(`${open} open finding${open === 1 ? "" : "s"}`);
        if (this.diff?.mode === "report") {
            lines.push(`Diff report status: ${this.diff.report.status ?? "(none)"} - ${this.diff.report.reason ?? ""}`);
        } else if (this.diff?.mode === "visual") {
            lines.push(VISUAL_NOTICE);
        }
        return lines;
    }

    async screenshot({ camera, width = 1200, height = 800, caption = true, overlays = true, saveTo, timeoutMs = 30000 }, workingDirectory) {
        if (!this.layers.length && !this.toolpath) throw new CanvasError("scene_empty", "Load a mesh or G-code before taking a screenshot");
        let target;
        let root;
        if (saveTo) {
            if (path.isAbsolute(saveTo)) target = path.resolve(saveTo);
            else {
                root = await this.checkout(undefined, workingDirectory);
                if (!root) throw new CanvasError("checkout_required", "Relative saveTo needs a git checkout; use an absolute path");
                target = await resolveWriteTarget(root, saveTo);
            }
            try {
                if (!(await stat(path.dirname(target))).isDirectory()) throw new Error();
            } catch {
                throw new CanvasError("path_invalid", `saveTo folder does not exist: ${path.dirname(saveTo)}`);
            }
        }
        if (camera && !CAMERAS.includes(camera)) throw new CanvasError("input_invalid", `Unknown camera preset: ${camera}`);
        // A preset is used for this capture only; the shared view and the saved scene keep their camera.
        const { png, view } = await this.server.requestScreenshot({
            version: this.version,
            preset: camera ?? null,
            width,
            height,
            caption: caption ? this.captionLines() : null,
            overlays,
        }, timeoutMs);
        if (png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) {
            throw new CanvasError("screenshot_failed", "The view returned data that is not a PNG");
        }
        // Checked again after the wait for the view, so a folder swapped for a symlink meanwhile can't
        // move the write outside the checkout.
        if (root) target = await resolveWriteTarget(root, saveTo);
        if (target) await writeFile(target, png);
        const lines = [
            camera
                ? `Rendered ${width}x${height} PNG (${png.length} bytes) from the ${camera} preset; the shared view was not moved.`
                : `Rendered ${width}x${height} PNG (${png.length} bytes) from the current view.`,
            `View used: the ${view.rendered ?? "most recently connected view"}, of ${view.attachedViews} attached view${view.attachedViews === 1 ? "" : "s"}.`,
            ...this.captionLines(),
        ];
        if (this.diff && !lines.includes(this.diff.notice)) lines.push(this.diff.notice);
        if (target) lines.push(`Saved to ${saveTo}`);
        return {
            textResultForLlm: lines.join("\n"),
            binaryResultsForLlm: [{ data: png.toString("base64"), mimeType: "image/png", type: "image", description: "Print review canvas render" }],
            resultType: "success",
        };
    }

    summary() {
        const bounds = this.sceneBounds();
        return {
            title: this.title,
            layers: this.layers.map(summarizeLayer),
            boundsMm: bounds ? describeBounds(bounds) : null,
            diff: this.diff,
            section: this.sectionReport(),
            camera: this.view.preset,
            toolpath: this.toolpath ? this.toolpathStatus() : null,
            objects: this.sceneObjects(),
            review: {
                key: this.doc.key,
                measurements: this.doc.measurements.length,
                annotations: this.doc.annotations.length,
                openFindings: this.doc.annotations.filter((a) => a.kind === "finding" && a.status === "open").length,
                restoredFrom: this.doc.restoredFrom,
                sessionFile: this.doc.sessionFile ? "session workspace" : "not available",
                saveError: this.saveError ?? undefined,
                restoreWarning: this.doc.restoreWarning ?? undefined,
            },
        };
    }

    // Provider, scene and renderer readiness are reported separately: a provider can be running with a
    // loaded scene while no view is attached, and a past client report is not a live attachment.
    status() {
        const renderer = this.server.renderer();
        return {
            ...this.summary(),
            error: this.error,
            provider: { build: BUILD, instanceId: this.instanceId },
            scene: {
                ready: (this.layers.length > 0 || Boolean(this.toolpath)) && !this.error,
                layers: this.layers.length,
                toolpath: Boolean(this.toolpath),
                restore: this.restore ?? undefined,
                record: this.sceneFile ? "session workspace" : "not available",
                recordError: this.sceneSaveError ?? undefined,
                recordKept: this.sceneHold?.reason,
            },
            renderer,
            attachedViews: renderer.attachedViews,
        };
    }

    statusText() {
        if (this.error) return `Error: ${this.error}`;
        if (this.diff?.mode === "report") return `Diff report: ${this.diff.report.status ?? "no status"}`;
        if (this.diff?.mode === "visual") return "Visual overlay (not a verdict)";
        const models = `${this.layers.length} model${this.layers.length === 1 ? "" : "s"}`;
        return this.toolpath ? `${models}, toolpath layer ${this.toolpath.view.layer + 1}/${this.toolpath.tp.layers.length}` : models;
    }

    publicState() {
        const bounds = this.sceneBounds();
        return {
            title: this.title,
            version: this.version,
            layers: this.layers.map((layer) => ({
                id: layer.id,
                label: layer.label,
                role: layer.role,
                color: layer.color,
                opacity: layer.opacity,
                visible: layer.visible,
                cut: layer.cut,
                wireframe: layer.wireframe,
                meshUrl: `mesh/${layer.meshId}`,
                info: { ...layer.info, source: { kind: layer.info.source.kind, path: layer.info.source.path,
                    commit: layer.info.source.commit, sha256: layer.info.source.sha256, sha256Match: layer.info.source.sha256Match } },
            })),
            bounds,
            diff: this.diff,
            section: this.section,
            view: this.view,
            error: this.error,
            measurements: this.doc.measurements.map(({ id, label, kind, summary, overlay, visible, createdBy, result }) => ({
                id, label, kind, summary, headline: headlineFor(kind, result) ?? summary, overlay, visible, createdBy })),
            annotations: this.doc.annotations,
            toolpath: this.toolpath ? { ...this.toolpath.publicState(), parent: this.toolpathParent() } : null,
            layerLink: this.layerLink(),
            objects: this.sceneObjects(),
            // Models plus toolpath extrusion, for framing and the grid; bounds stays the models' (sections).
            viewBounds: unionBounds(bounds, this.toolpath?.bounds),
        };
    }

    // ---------- Toolpaths ----------

    // Loads G-code from a file (.gcode or .gcode.3mf), a slice artifact in the session workspace
    // (slice) or a slice folder elsewhere (sliceDir). Replaces any loaded toolpath; models stay.
    async loadGcode(input, workingDirectory) {
        const given = ["file", "slice", "sliceDir"].filter((key) => input[key] !== undefined);
        if (given.length !== 1) throw new CanvasError("input_invalid", "Give exactly one of file, slice or sliceDir");
        if (input.transform !== undefined && input.file === undefined) {
            throw new CanvasError("input_invalid", "transform only applies to file; a slice uses the placement in its job.json");
        }
        const root = await this.checkout(input.checkout, workingDirectory);
        let buffer;
        let source;
        let label;
        let transform = null;
        let slice = null;
        let fileName;
        let sliceDir = null;
        let job = {};
        if (input.file !== undefined) {
            const read = await readSource(input.file, root, "gcode");
            ({ buffer } = read);
            source = read.origin;
            label = read.label;
            fileName = source.path;
        } else {
            let dir;
            let shown;
            if (input.slice !== undefined) {
                if (typeof input.slice !== "string" || !SLICE_ID.test(input.slice)) throw new CanvasError("input_invalid", "slice must be a slice ID");
                if (!this.workspacePath) throw new CanvasError("workspace_unavailable", "This session has no workspace folder; pass sliceDir instead");
                dir = path.join(this.workspacePath, "files", "print-review", "slices", input.slice);
                shown = `session workspace slices/${input.slice}`;
            } else {
                const { full, info } = await resolveFile(input.sliceDir, root, "Slice folder");
                if (!info.isDirectory()) throw new CanvasError("path_invalid", `Not a folder: ${input.sliceDir}`);
                dir = full;
                shown = input.sliceDir;
            }
            const read = await readSliceFolder(dir);
            ({ buffer, transform } = read);
            sliceDir = dir;
            job = read.job && typeof read.job === "object" && !Array.isArray(read.job) ? read.job : {};
            const sliceId = typeof read.job.sliceId === "string" ? boundedData(read.job.sliceId) : (input.slice ?? path.basename(dir));
            source = { kind: "slice", path: `${shown}/${read.file}`, sliceId, sha256: read.sha256 };
            label = `${sliceId} ${read.file}`;
            fileName = read.file;
            const inputs = Array.isArray(read.job.inputs) ? read.job.inputs : [];
            const loaded = new Map(this.layers.map((layer) => [layer.info.source.sha256, layer.label]));
            slice = boundedData({
                sliceId,
                createdAt: read.job.createdAt,
                engine: read.job.engine ? { name: read.job.engine.name, version: read.job.engine.version } : undefined,
                placement: read.placementCheck,
                inputs: inputs.map((entry) => ({ label: entry?.label, role: entry?.role, sha256: entry?.sha256,
                    loadedAs: loaded.get(entry?.sha256) ?? null })),
            });
            slice.statistics = read.statistics;
        }
        if (/\.3mf$/i.test(fileName)) {
            const picked = gcodeFrom3mf(buffer, input.plate);
            buffer = picked.buffer;
            source = { ...source, plate: picked.plate, plates: picked.plates };
        } else if (input.plate !== undefined) {
            throw new CanvasError("input_invalid", "plate only applies to a .gcode.3mf");
        }
        if (input.transform !== undefined) transform = parseMatrix(input.transform, "transform");
        const layer = await ToolpathLayer.parse(buffer, { label: input.label || label, source, transform, frame: transform ? "model" : "bed", slice });
        layer.setView({ layer: input.layer ?? (this.restoring ? undefined : 0), below: input.below });
        try {
            layer.overview = await readSliceOverview({ dir: sliceDir, job, sha256: source.sha256, gcode: buffer, tp: layer.tp });
        } catch (error) {
            layer.overview = { error: boundedData(String(error?.message ?? error)) };
        }
        layer.compares = await compareSummaries(this.workspacePath, source.sha256);
        if (this.toolpath) this.server.unregisterToolpath(this.toolpath.id);
        this.toolpath = layer;
        this.server.registerToolpath(layer.id, (index) => layer.pack(index));
        const spec = {};
        for (const key of ["file", "slice", "sliceDir", "plate", "transform", "label"]) if (input[key] !== undefined) spec[key] = input[key];
        if (root) spec.checkout = root;
        this.sceneSpec = { ...this.sceneSpec, gcode: spec };
        const section = this.syncSectionToLayer();
        this.changed({ fit: !this.layers.length, camera: input.camera });
        await this.persistScene();
        return { ...layer.summary(), section, notice: TOOLPATH_NOTICE };
    }

    // Re-reads the compare reports that include the loaded slice, after compare_slices writes one.
    async refreshCompares() {
        if (!this.toolpath) return;
        this.toolpath.compares = await compareSummaries(this.workspacePath, this.toolpath.source?.sha256);
        this.changed();
    }

    requireToolpath() {
        if (!this.toolpath) throw new CanvasError("toolpath_empty", "Load G-code first (load_gcode)");
        return this.toolpath;
    }

    // Moves the model section to the plane the slicer cut this layer at, when that is meaningful.
    syncSectionToLayer() {
        const t = this.toolpath;
        if (!t?.view.syncSection) return { applied: false, reason: "section sync is off" };
        const bounds = this.sceneBounds();
        if (!bounds) return { applied: false, reason: "no model is loaded" };
        if (t.frame !== "model") {
            return { applied: false, reason: "the G-code has no placement (no job.json or transform), so it is in bed coordinates and not aligned with the model" };
        }
        if (!t.alignedZ) return { applied: false, reason: "the placement tilts Z, so no horizontal model section matches a print layer" };
        const { slicePlaneZ } = t.layerZ(t.view.layer);
        if (slicePlaneZ < bounds.min[2] - 1e-6 || slicePlaneZ > bounds.max[2] + 1e-6) {
            return { applied: false, reason: `the layer's slicing plane z ${round(slicePlaneZ)} mm is outside the model's z range` };
        }
        this.section = { enabled: true, axis: "z", keep: "below", position: Math.min(bounds.max[2], Math.max(bounds.min[2], slicePlaneZ)) };
        return { applied: true, positionMm: round(this.section.position), plane: "mid-layer slicing plane" };
    }

    applyToolpathView(input) {
        const t = this.requireToolpath();
        const before = t.view.layer;
        t.setView(input);
        return t.view.layer !== before || input.syncSection === true ? this.syncSectionToLayer() : null;
    }

    async gotoLayer(input) {
        const t = this.requireToolpath();
        const picks = ["layer", "height", "z", "step"].filter((key) => input[key] !== undefined);
        if (picks.length > 1) throw new CanvasError("input_invalid", "Give one of layer, height, z or step");
        const view = { below: input.below, hidden: input.hidden, travel: input.travel, syncSection: input.syncSection };
        if (input.layer !== undefined) view.layer = input.layer;
        else if (input.height !== undefined) view.layer = t.layerAt({ height: input.height });
        else if (input.z !== undefined) {
            if (t.frame !== "model") throw new CanvasError("input_invalid", "z is a model coordinate; this toolpath has no placement, so use height");
            view.layer = t.layerAt({ z: input.z });
        } else if (input.step !== undefined) {
            if (!Number.isInteger(input.step)) throw new CanvasError("input_invalid", "step must be an integer");
            view.layer = Math.max(0, Math.min(t.tp.layers.length - 1, t.view.layer + input.step));
        }
        const section = this.applyToolpathView(view) ?? { applied: false, reason: "the layer did not change" };
        this.changed({ camera: input.camera });
        await this.persistScene();
        return {
            layer: t.view.layer,
            layers: t.tp.layers.length,
            view: t.view,
            stats: t.layerStats(t.view.layer),
            section: { sync: section, ...(this.layers.length ? this.sectionReport(input.measure === true) : {}) },
            notice: TOOLPATH_NOTICE,
        };
    }

    layerStats(input = {}) {
        const t = this.requireToolpath();
        const index = input.layer ?? t.view.layer;
        if (!Number.isInteger(index) || index < 0 || index >= t.tp.layers.length) {
            throw new CanvasError("layer_out_of_range", `layer must be an integer from 0 to ${t.tp.layers.length - 1}`);
        }
        return { ...t.layerStats(index), layers: t.tp.layers.length, notice: TOOLPATH_NOTICE };
    }

    inspectPath(input) {
        const t = this.requireToolpath();
        const picks = ["at", "line", "move"].filter((key) => input[key] !== undefined);
        if (picks.length !== 1) throw new CanvasError("input_invalid", "Give one of at, line or move");
        let move;
        let distanceMm;
        if (input.move !== undefined) {
            if (!Number.isInteger(input.move) || input.move < 0 || input.move >= t.tp.moves) {
                throw new CanvasError("input_invalid", `move must be an integer from 0 to ${t.tp.moves - 1}`);
            }
            move = input.move;
        } else if (input.line !== undefined) {
            if (!Number.isInteger(input.line) || input.line < 1) throw new CanvasError("input_invalid", "line must be a G-code line number (1-based)");
            move = t.moveAtLine(input.line);
            if (move === null) throw new CanvasError("not_found", `G-code line ${input.line} is not a move`);
        } else {
            const at = input.at;
            if (!Array.isArray(at) || at.length !== 3 || !at.every(Number.isFinite)) throw new CanvasError("input_invalid", "at must be [x, y, z]");
            const index = input.layer ?? (input.nearestLayer === false ? t.view.layer : this.layerForPoint(t, at));
            if (!Number.isInteger(index) || index < 0 || index >= t.tp.layers.length) {
                throw new CanvasError("layer_out_of_range", `layer must be an integer from 0 to ${t.tp.layers.length - 1}`);
            }
            const hit = t.nearest(at, index, { includeTravel: input.includeTravel === true });
            if (!hit) throw new CanvasError("not_found", `Layer ${index} has no ${input.includeTravel ? "moves" : "extrusion"}`);
            ({ move, distanceMm } = hit);
        }
        return {
            ...t.describeMove(move),
            distanceMm: distanceMm === undefined ? undefined : round(distanceMm, 4),
            coordinates: t.frame === "model" ? "from/to in model coordinates; fromBed/toBed as written" : "bed coordinates as written",
            notice: TOOLPATH_NOTICE,
        };
    }

    // The layer whose top is nearest above the point's z (the layer printed at that height).
    layerForPoint(t, at) {
        const z = at[2];
        const layers = t.tp.layers;
        let best = 0;
        let bestD = Infinity;
        for (let i = 0; i < layers.length; i++) {
            const { topZ, heightMm } = t.layerZ(i);
            const d = z > topZ ? z - topZ : Math.max(0, topZ - heightMm - z);
            if (d < bestD) {
                bestD = d;
                best = i;
            }
        }
        return best;
    }

    toolpathStatus() {
        const t = this.toolpath;
        const summary = t.summary();
        return {
            id: t.id, label: summary.label, source: summary.source, frame: summary.frame, layers: summary.layers,
            extrusionMoves: summary.extrusionMoves, visible: t.view.visible, parent: this.toolpathParent(), view: t.view, currentLayerZMm: round(t.layerZ(t.view.layer).bedZ),
            checks: summary.checks, sectionAlignment: summary.sectionAlignment,
        };
    }

    toolpathCaption() {
        const t = this.toolpath;
        const n = t.tp.layers.length;
        const { bedZ, heightMm, topZ } = t.layerZ(t.view.layer);
        const parts = [`Toolpath ${t.label}: layer ${t.view.layer + 1} of ${n}, print Z ${round(bedZ, 3)} mm (height ${round(heightMm, 3)} mm)`];
        if (t.frame === "model" && Math.abs(topZ - bedZ) > 1e-6) parts.push(`model z ${round(topZ, 3)} mm`);
        if (t.frame === "bed") parts.push("bed coordinates");
        if (t.view.below) parts.push(`${t.view.below} layer${t.view.below === 1 ? "" : "s"} below shown`);
        if (t.view.hidden.length) parts.push(`hidden: ${t.view.hidden.join(", ")}`);
        if (t.view.travel) parts.push("travel shown");
        return parts.join(", ");
    }
}

function unionBounds(a, b) {
    if (!a) return b ?? null;
    if (!b) return a;
    return { min: a.min.map((v, k) => Math.min(v, b.min[k])), max: a.max.map((v, k) => Math.max(v, b.max[k])) };
}

// Section measurement for one layer: loops, hole fits and minimum in-plane wall width.
function sectionDetail(model, axis, position, frame) {
    if (!model) return undefined;
    try {
        return publicResult(sectionMeasure(model, axis, position, frame));
    } catch (error) {
        return { error: error.message };
    }
}

function summarizeLayer(layer) {
    return {
        id: layer.id,
        label: layer.label,
        role: layer.role,
        visible: layer.visible,
        cut: layer.cut,
        format: layer.info.format,
        triangles: layer.info.triangles,
        boundsMm: layer.info.boundsMm,
        source: layer.info.source,
    };
}
