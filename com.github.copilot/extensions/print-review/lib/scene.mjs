// SPDX-License-Identifier: MIT
// Scene state for one canvas instance: layers, diff report, section and camera.
// External diff report format: docs/development.md.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { parseStl, describeBounds, sectionCoordinate, sectionStats, round, AXES } from "./stl.mjs";
import { resolveCheckout, readSource, readDiffFolder, resolveWriteTarget, resolveFile, placementSource, revealModel } from "./sources.mjs";
import { Placements } from "./placements.mjs";
import { ToolpathLayer, MAX_WINDOW_LAYERS, readSliceFolder, gcodeFrom3mf, parseMatrix, boundedData, apply } from "./toolpath.mjs";
import { InstanceServer, newId } from "./server.mjs";
import { BUILD } from "./build.mjs";
import { replayDetail, replayFindings, replayIdentity, replayRows, restoreVerification } from "./bambu/replay.mjs";
import { buildIndex, MeasureError, sectionMeasure } from "./measure.mjs";
import { ReviewDocument, REVIEW_SCHEMA, decisionOf, findingList, withSubjects, runMeasurement, publicResult, compactOverlay, lineFor, writeJson, slug, SEVERITIES, STATUSES, headlineFor, attribution } from "./review.mjs";
import { readSliceOverview, compareSummaries, compareSlices, currentLayerDelta } from "./evidence.mjs";
import { findSlices, jobHeader, compareDetail, tidyChanges, sliceLabel, slicePreset, modifierLabel } from "./catalogue.mjs";
import { regionLabel, restoredInputs, sliceInputs } from "./inputs.mjs";
import { profileFromJob, profileLabel, readProfiles, resolutionChanges, storeProfile, watchProfiles } from "./slice-profiles.mjs";
import { resolveProfile, setupFields } from "./slicing.mjs";
import { checkJobTarget, isTrial, trialTarget } from "./trials.mjs";
import { checkTarget, editableModifier, maskMesh, maskPositions, readModifierMask, readRecordedModifier, regionSpan, resolveRegion } from "./modifiers.mjs";
import { MASK } from "./mask-geometry.mjs";
import { MASK_FILE, positionsSha256 } from "./masks.mjs";
import { placedBounds } from "./orca/project.mjs";
import { MODEL_KEY, makeRegion, maskCopy, modelKey, readRegionMask, readRegions, regionTitle, storeRegion, watchRegions } from "./regions.mjs";
import { analysisSummary, compareAnalysis, isInterfaceRule, unavailable } from "./analysis.mjs";
import { MAX_FACES, checkIntegrity } from "./integrity.mjs";
import { sliceAnalysis } from "./survival.mjs";
import { isUnsupportedRule } from "./unsupported.mjs";
import { followRail, overlayWindow, railSide } from "../web/beads.js";
import { profileTitles } from "../web/comparison.js";
import { PRESETS, SIDE_RGB, SUBJECT_REFS, comparisonSubject, rgb, sameSubject, subjectKey, subjectOf, toolpathSubject } from "../web/review.js";
import { analysisView, applyView, assignColor, bindDecision, cameraPose, captureView, modelColor, prepareView, replayView, sameView } from "./views.mjs";
import { bindReplyLink, describeReplies, draftLink, linkIssue, prepareReplyView, readDraftLink } from "./reply-links.mjs";

const CAMERAS = Object.keys(PRESETS);
// The view whose own control made a change. State broadcasts carry it as `origin`, so that view keeps its
// tab while other views follow an agent's change. Agent actions run outside it.
const uiOrigin = new AsyncLocalStorage();
const reviewPanels = new Set();
const mm4 = (v) => Math.round(v * 1e4) / 1e4;
const reviewRun = ({ inputHash, sliceKey, rules }) => ({
    inputHash, sliceKey,
    rules: rules.map(({ rule, status, reason, coverage, method, findings }) =>
        ({ rule, status, reason, coverage, method, count: findings.length })),
});
const inputSummary = ({ sides, changedInputs, unknownInputs, changeLabel }) => ({ sides, changedInputs, unknownInputs, changeLabel });
const VISUAL_NOTICE = "Overlay compares the two STL solids in model coordinates.";
const ANNOTATION_KINDS = ["note", "finding"];
const TOOLPATH_NOTICE = "Toolpaths and statistics come from the G-code.";
const SLICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REPORT_NOTICE = "Any status shown comes directly from the supplied diff report.";
// Parsed toolpaths kept in memory; others stay listed and are read again when shown.
const MAX_TOOLPATHS = 3;
const COMPARE_MODES = ["flip", "overlay", "side"];
const COMPARE_KINDS = ["toolpath", "geometry"];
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

function runWorker(job, script, positions, options, onTopology) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL(script, import.meta.url), {
            workerData: { positions, options }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 768 },
        });
        job.worker = worker;
        let result;
        worker.on("message", (message) => {
            if (onTopology && message.rules.some((r) => r.status === "pending")) onTopology(message);
            else result = message;
        });
        worker.once("error", reject);
        worker.once("exit", (code) => {
            if (code || !result) reject(new Error(`Worker stopped (exit ${code})`));
            else resolve(result);
        });
    });
}

export class Review {
    constructor({ title, checkout, workingDirectory, workspacePath, instanceId, openInput, build = BUILD }) {
        this.build = build;
        this.title = title || "Print review";
        this.defaultCheckout = checkout;
        this.workingDirectory = workingDirectory;
        this.version = 0;
        this.layers = [];
        this.positions = new Map();
        this.indexes = new Map();
        this.checks = new Map();
        this.workerTail = Promise.resolve();
        this.doc = new ReviewDocument({ title: this.title, workspacePath });
        this.diff = null;
        this.section = { enabled: false, axis: "z", position: null, keep: "below" };
        // The Z cut follows the layer rail unless it was explicitly unlinked. One scene setting, never per slice.
        this.layerUnlinked = false;
        this.view = { preset: "iso", version: 0, translucent: false };
        this.history = [];
        this.draftKey = newId(32);
        this.linkFailures = new WeakMap();
        this.navigation = { version: 0, selected: null };
        this.error = null;
        this.instanceId = instanceId ?? null;
        this.workspacePath = workspacePath ?? null;
        // Slices this panel knows by key (loaded G-code, or a job folder made from a loaded version), the
        // parsed ones (a bounded cache) and the one shown. Keys are "slice:<folder>" or "gcode:<sha256 prefix>".
        this.slices = new Map();
        this.jobProfiles = new Map();
        this.savedProfiles = new Map();
        // The Model owns one Regions list for all its Versions. Saved Regions of every Model in the workspace are
        // kept so a reference to another Model's Region fails explicitly; jobs found for loaded Versions derive more.
        this.modelKey = null;
        this.savedRegions = new Map();
        this.regionError = null;
        this.foundJobs = [];
        this.maskCache = new Map();
        this.regionMeshes = new Map();
        this.spanCache = new Map();
        this.placedBody = null;
        this.toolpaths = new Map();
        this.shownSlice = null;
        this.placedVersion = null;
        this.dismissedSlices = new Set();
        // Comparisons of two versions (geometry) or two slices (toolpath); compareView is the open one.
        this.comparisons = [];
        this.compareView = null;
        this.overlay = null;
        this.comparisonSeq = 0;
        this.warnings = [];
        this.lastRemoved = null;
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

    // The toolpath that goto_layer, layer_stats and inspect_path act on.
    get toolpath() {
        return this.shownSlice ? this.toolpaths.get(this.shownSlice) ?? null : null;
    }

    // Changes made with the panel's own controls, so status and screenshots match what the user sees.
    // Returns a JSON-able result for measure/annotate so the page can show errors and results.
    handleUi(message) {
        return uiOrigin.run(typeof message.view === "string" ? message.view : null, () => this.applyUi(message));
    }

    applyUi(message) {
        if (message.kind === "reveal_model") {
            return this.run(() => revealModel(this.layers.find((layer) => layer.id === message.id)));
        }
        if (message.kind === "replay_rows") {
            return replayRows(this.workspacePath, this.comparisons.find((c) => c.detail?.inputHash === message.inputHash), message.field);
        }
        if (message.kind === "checkpoint") {
            return this.run(async () => {
                if (message.version !== this.view.version) return;
                this.view.camera = cameraPose(message.camera);
                await this.persistScene();
            });
        }
        if (message.kind === "rendering") {
            return this.run(() => this.setRendering(message.translucent));
        }
        if (message.kind === "set_model_color") {
            return this.run(() => this.setModelColor(message));
        }
        if (message.kind === "select_review_item" || message.kind === "review_back") {
            return this.run(() => this.navigate(message.kind === "review_back" ? null : message.itemId, message));
        }
        if (message.kind === "pick_path") {
            const path = [this.toolpath, this.partnerToolpath()].find((t) => t && t.id === message.id);
            if (!path) throw new CanvasError("view_changed", "Toolpath changed");
            return path.packedMove(message.layer, message.segment);
        }
        if (message.kind === "measure_source") return this.run(() => this.measureSource(message));
        if (message.kind === "inspect") {
            return this.run(async () => {
                const entry = this.doc.annotations.find((a) => a.itemId === message.itemId);
                if (!message.itemId || !entry) throw new CanvasError("not_found", "Discussion unavailable.");
                if (this.returnStep?.thread?.itemId === entry.itemId) return;
                const view = captureView(this, this.captureCamera(message.capture));
                this.history.push({ view, selected: this.navigation.selected, reveal: this.navigation.reveal, panel: message.panel,
                    thread: { itemId: entry.itemId, no: entry.no, inspect: true } });
                this.changed();
                await this.persistScene();
            });
        }
        if (message.kind === "prepare_reply_link") {
            return this.run(async () => {
                if (!message.view || !message.itemId || !this.doc.annotations.some((a) => a.itemId === message.itemId)) {
                    throw new CanvasError("input_invalid", "Choose a discussion for the link.");
                }
                const link = await bindReplyLink(this, message.link, this.captureCamera(message.capture), this.doc);
                const draft = draftLink(this.draftKey, message.view, message.itemId, link);
                return { draft, label: link.label, detail: link.detail };
            });
        }
        if (message.kind === "analyze") {
            return this.analyze({ version: message.version, sliceKey: message.sliceKey }, true)
                .then((r) => analysisSummary(message.sliceKey ? r.featureSurvival : r.meshIntegrity));
        }
        if (message.kind === "focus_finding") return this.run(() => this.focusFinding(message.id));
        if (message.kind === "modifier") {
            return this.run(() => this.gotoLayer({ modifier: message.id, sliceKey: message.sliceKey }));
        }
        if (message.kind === "measure" && message.preview === true) {
            return Promise.resolve().then(() => this.previewMeasure(message.input ?? {}));
        }
        if (message.kind === "measure") {
            return this.run((r) => r.measure(message.input ?? {}, "user", { reuse: true, capture: message.capture }))
                .then((result) => result.preview ? result : ({ id: result.id, no: result.no, summary: result.summary, headline: headlineFor(result.kind, result) ?? result.summary,
                    ...(result.existing ? { existing: result.existing } : {}) }));
        }
        if (message.kind === "annotate") {
            const { noteId, lastReplyId } = message;
            return this.run((r) => r.annotate(message.input ?? {}, "user", message.capture, { noteId, lastReplyId }))
                .then(({ id, removed, no, itemId, replyId }) => ({ id: id ?? removed, no, itemId, replyId }));
        }
        if (message.kind === "post_choice") {
            const { itemId, replyId, text = "", choice } = message;
            if (!itemId || !replyId || !choice || typeof choice !== "object") throw new CanvasError("input_invalid", "Choose a named option.");
            return this.run((r) => r.annotate({ itemId, replyId, text }, "user", undefined, { choice }));
        }
        if (message.kind === "annotation") {
            return this.run(async () => {
                const entry = this.doc.annotations.find((a) => a.id === message.id);
                if (!entry || typeof message.visible !== "boolean") throw new Error("bad annotation update");
                entry.visible = message.visible;
                this.dismissHighlight(entry.id);
                this.changed();
                return this.saveSession();
            });
        }
        // The panel's Hide all / Show all: every measurement and annotation at once.
        if (message.kind === "show_findings") {
            return this.run(async () => {
                if (typeof message.visible !== "boolean") throw new Error("bad findings update");
                this.doc.setAllVisible(message.visible);
                this.dismissHighlight();
                this.changed();
                return this.saveSession();
            });
        }
        // Queued with agent actions so saves never interleave.
        if (message.kind === "measurement") {
            return this.run(async () => {
                const entry = this.doc.measurements.find((m) => m.id === message.id);
                if (!entry || typeof message.visible !== "boolean") throw new Error("bad measurement update");
                entry.visible = message.visible;
                this.dismissHighlight(entry.id);
                this.changed();
                return this.saveSession();
            });
        }
        if (message.kind === "clear_measurements") {
            return this.run(async () => {
                if (message.count !== this.doc.measurements.length) {
                    throw new CanvasError("view_changed", "Measurements changed. Review the count before clearing.");
                }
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
                const { layer, below, hidden, colorBy, hiddenFilaments, travel, syncSection, visible } = message;
                // The panel's layer rail names the toolpath it runs through (in a comparison, the taller one).
                const pair = this.comparePair();
                if (message.slice !== undefined && message.slice !== (pair?.rail ?? this.toolpath).key) throw new Error("That layer rail is no longer shown");
                const other = this.partnerToolpath();
                if (message.shown !== undefined && (message.shown !== this.shownSlice || message.partner !== other?.key)) {
                    throw new Error("Those toolpaths are no longer shown");
                }
                const partner = message.partnerFilaments !== undefined && other?.viewFor({ hiddenFilaments: message.partnerFilaments });
                this.applyToolpathView({ layer, below, hidden, colorBy, hiddenFilaments, travel, syncSection, visible }, message.slice === undefined ? null : pair?.rail);
                if (partner) other.view.hiddenFilaments = partner.hiddenFilaments;
                this.changed();
                await this.persistScene();
                return undefined;
            });
        }
        // Lists and comparisons: the same server paths the agent's actions use, recorded as made by "user".
        if (message.kind === "compare") {
            const { kind: _kind, view: _view, comparisonKind, ...input } = message;
            return this.run((r) => r.compare({ ...input, kind: comparisonKind, show: input.show ?? true }, "user"));
        }
        if (message.kind === "remove") {
            return this.run((r) => r.remove({ id: message.id }, "user"));
        }
        if (message.kind === "undo") {
            return this.run((r) => r.undoRemove());
        }
        if (message.kind === "add_version") {
            return this.run((r) => r.addVersionFromPanel(message));
        }
        if (message.kind === "place") {
            const { version, placement, id } = message;
            return this.run((r) => r.place({ version, placement, id }));
        }
        if (message.kind === "show_version") {
            return this.run(async () => {
                const layer = this.versions().find((l) => l.id === message.id);
                if (!layer || typeof message.visible !== "boolean") throw new Error("bad version update");
                // One version at a time: showing one hides the others.
                if (message.visible) this.showVersion(layer);
                else layer.visible = false;
                this.changed();
                await this.persistScene();
                return undefined;
            });
        }
        if (message.kind === "show_slice") {
            return this.run(async () => {
                if (typeof message.id !== "string" || typeof message.visible !== "boolean") throw new Error("bad toolpath update");
                if (!message.visible) {
                    if (this.shownSlice === message.id && this.toolpath) this.toolpath.setView({ visible: false });
                } else {
                    await this.showSlice(message.id);
                }
                this.changed();
                await this.persistScene();
                return undefined;
            });
        }
        if (message.kind === "section") {
            const { enabled, axis, position, keep, layerLink } = message;
            const shortcut = typeof layerLink === "boolean";
            if ((!shortcut && layerLink !== undefined) || ((!shortcut || enabled !== undefined) && typeof enabled !== "boolean")
                || ((!shortcut || axis !== undefined) && !Object.hasOwn(AXES, axis))
                || ((!shortcut || keep !== undefined) && !["below", "above"].includes(keep))
                || (position !== undefined && !Number.isFinite(position))) throw new Error("bad section update");
            // Older views posted a position with every toggle. While the rail owns Z, never use that stale value.
            return this.run((r) => {
                const follows = r.layerLink("z").available && (layerLink ?? !r.layerUnlinked);
                return r.setSection({ enabled, axis, keep, layerLink, measure: false, position: axis === "z" && follows ? undefined : position });
            });
        }
        if (message.kind === "layer") {
            const layer = this.layers.find((l) => l.id === message.id);
            if (!layer || typeof message.visible !== "boolean") throw new Error("bad layer update");
            layer.visible = message.visible;
        } else if (message.kind === "camera") {
            if (!CAMERAS.includes(message.preset)) throw new Error("bad camera update");
            // A deliberate move is shared: every attached view applies it, except the view it came from,
            // which already moved. It is saved with the scene.
            this.view = { preset: message.preset, version: this.view.version + 1, translucent: this.view.translucent,
                ...(message.camera && { camera: cameraPose(message.camera) }),
                origin: typeof message.view === "string" ? message.view : null };
        } else {
            throw new Error("unknown update");
        }
        this.changed();
        this.persistScene();
    }

    async start() {
        await this.refreshCatalogue();
        await this.server.start();
        this.stopWatchingProfiles = watchProfiles(this);
        this.stopWatchingRegions = watchRegions(this);
        reviewPanels.add(this);
        return this;
    }

    async close() {
        this.closed = true;
        reviewPanels.delete(this);
        this.stopWatchingProfiles?.();
        this.stopWatchingRegions?.();
        this.dropOverlay();
        for (const e of this.slices.values()) e.check?.worker?.terminate();
        for (const layer of this.checks.keys()) this.cancelCheck(layer);
        await this.workerTail;
        await this.queue;
        await this.sceneWrite;
        for (const t of this.toolpaths.values()) this.server.unregisterToolpath(t.id);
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
        const sync = this.syncSectionToLayer();
        this.syncOverlay();
        this.version++;
        if (fit || camera) this.view = { preset: camera ?? this.view.preset, version: this.view.version + 1, translucent: this.view.translucent };
        if (this.navigation.selected && !this.reviewItem(this.navigation.selected)) this.navigation.selected = null;
        this.server.broadcast({ type: "state", state: this.publicState(), origin: uiOrigin.getStore() ?? null });
        return sync;
    }

    async makeLayer(source, checkout, role, style) {
        const { buffer, label, origin } = await readSource(source, checkout);
        let mesh;
        try {
            mesh = parseStl(buffer);
        } catch (error) {
            const failure = { message: error.message, location: error.location, observed: { bytes: buffer.length, ...error.observed } };
            this.invalidInput = checkIntegrity([], { inputHash: origin.sha256, failure });
            throw new CanvasError("stl_invalid", `${label}: ${error.message}`);
        }
        return {
            id: newId(),
            label,
            role,
            // "version" (the base model and versions of it), "other" (an unrelated model) or "diff" (a diff report's regions).
            group: "version",
            spec: normalizeSpec(source),
            root: checkout ?? undefined,
            exactPositions: mesh.exactPositions,
            trailingBytes: mesh.trailingBytes,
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
            this.dropOverlay();
            for (const layer of this.checks.keys()) this.cancelCheck(layer);
            for (const layer of this.layers) this.server.unregisterMesh(layer.meshId);
            for (const t of this.toolpaths.values()) this.server.unregisterToolpath(t.id);
            this.toolpaths.clear();
            for (const e of this.slices.values()) e.check?.worker?.terminate();
            this.slices.clear();
            this.history = [];
            this.navigation = { version: this.navigation.version + 1, selected: null };
            this.shownSlice = null;
            this.placedVersion = null;
            this.compareView = null;
            this.lastRemoved = null;
            this.sceneSpec.gcode = null;
            this.layers = [];
            this.modelKey = null;
        }
        for (const layer of layers) {
            const { mesh, ...rest } = layer;
            rest.meshId = this.server.registerMesh(mesh);
            rest.sourceKey = placementSource(rest.info.source, rest.root);
            assignColor(rest, this.layers.filter((l) => l.modelColor).length);
            if (rest.group === "version") {
                rest.poses = new Placements(rest.sourceKey, rest.bounds, mesh);
                this.placedVersion ??= rest.id;
                this.modelKey ??= modelKey(path.resolve(rest.root ?? ".", rest.info.source.path ?? rest.label));
            }
            this.positions.set(rest.id, mesh);
            this.layers.push(rest);
        }
        const live = new Set(this.layers.map((layer) => layer.id));
        for (const id of this.positions.keys()) if (!live.has(id)) this.positions.delete(id);
        for (const id of this.indexes.keys()) if (!live.has(id)) this.indexes.delete(id);
        this.error = null;
        this.invalidInput = undefined;
    }

    async load({ files, replace = true, checkout, camera, version = false }, workingDirectory) {
        const root = await this.checkout(checkout, workingDirectory);
        if (version) return this.addVersions(files, root, camera);
        const offset = replace || this.diff ? 0 : this.layers.length;
        const layers = [];
        for (const source of files) layers.push(await this.makeLayer(source, root, "mesh"));
        const append = !replace && !this.diff;
        // One base model per canvas: the first file. The same file at other refs is a version of it; any
        // other file is listed under "Other models" with a warning.
        const base = append ? this.versions()[0] ?? layers[0] : layers[0];
        const warnings = [];
        for (const layer of layers) {
            if (layer === base) continue;
            if (samePath(layer, base)) {
                const note = frameWarning(base, layer);
                if (note) warnings.push(note);
            } else {
                layer.group = "other";
                warnings.push(`${layer.label} is a different file from ${base.label}, so it is listed under Other models. Open an unrelated model in its own canvas.`);
            }
        }
        this.diff = null;
        this.replaceLayers(layers, append);
        await this.releaseSceneHold();
        const spec = { files, checkout: root ?? undefined };
        const gcode = this.sceneSpec.gcode ?? null;
        this.sceneSpec = append ? { loads: [...this.sceneSpec.loads, spec], diff: null, gcode } : { loads: [spec], diff: null, gcode };
        this.warnings = warnings;
        this.pruneComparisons();
        const restored = await this.openReview();
        await this.refreshCatalogue();
        this.changed({ fit: true, camera });
        await this.persistScene();
        return { review: restored, loaded: this.layers.slice(offset).map(summarizeLayer), layerCount: this.layers.length, sceneBoundsMm: describeBounds(this.sceneBounds()),
            ...(warnings.length ? { warnings } : {}) };
    }

    // load { version: true }: the files are versions of the base model (the same part, in the same frame).
    // The review stays the base model's.
    async addVersions(files, root, camera) {
        const base = this.versions()[0];
        if (!base) throw new CanvasError("scene_empty", "Load the base model before adding versions of it");
        const layers = [];
        const warnings = [];
        for (const source of files) {
            const layer = await this.makeLayer(source, root, "mesh", { visible: false });
            const note = frameWarning(base, layer);
            if (note) warnings.push(note);
            layers.push(layer);
        }
        this.replaceLayers(layers, true);
        this.restoreColors();
        this.restorePlacements(this.doc.placements, layers.map((l) => l.id));
        await this.checkLayers(this.layers.slice(-layers.length));
        this.sceneSpec = { ...this.sceneSpec, loads: [...this.sceneSpec.loads, { files, checkout: root ?? undefined, version: true }] };
        this.warnings = warnings;
        await this.refreshCatalogue();
        this.changed({ camera });
        await this.persistScene();
        return { added: this.layers.slice(-layers.length).map(summarizeLayer), versions: this.versionStatus(), ...(warnings.length ? { warnings } : {}) };
    }

    // The panel's "Add version": the base model's file at a git ref, or another file in the checkout.
    async addVersionFromPanel({ ref, path: file, compare = true }) {
        const base = this.versions()[0];
        if (!base) throw new Error("Load a model first");
        let source;
        if (typeof ref === "string" && ref.trim()) {
            if (base.info.source.kind === "file" && path.isAbsolute(base.info.source.path)) throw new Error("The model is outside the checkout, so it has no git history here");
            source = { path: base.info.source.path, ref: ref.trim() };
        } else if (typeof file === "string" && file.trim()) source = { path: file.trim() };
        else throw new Error("Give a git ref or a file path");
        const shown = this.versions().find((v) => v.visible) ?? base;
        const result = await this.addVersions([source], base.root ?? null);
        const added = result.added[0];
        let comparisonId;
        if (compare && added && added.source.sha256 !== shown.info.source.sha256) {
            const c = await this.compare({ op: "add", kind: "geometry", a: shown.id, b: added.id, show: true }, "user");
            comparisonId = c.id;
        }
        return { id: added?.id, label: added?.label, comparisonId, warnings: result.warnings };
    }

    async diffScene({ baseline, candidate, diffDir, checkout, camera, summary }, workingDirectory) {
        const root = await this.checkout(checkout, workingDirectory);
        const layers = [await this.makeLayer(baseline, root, "baseline")];
        if (candidate) layers.push(await this.makeLayer(candidate, root, "candidate"));
        let diff;
        if (diffDir) {
            const folder = await readDiffFolder(diffDir, root);
            for (const file of folder.files) {
                const outside = file.role.endsWith("-outside");
                layers.push(await this.makeLayer(file.path, root, file.role, {
                    group: "diff",
                    label: `${file.role}.stl`,
                    color: file.role.startsWith("added") ? SIDE_RGB.b : SIDE_RGB.a,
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
            if (!candidate) throw new CanvasError("input_invalid", "Give a candidate or a diff report.");
            diff = { mode: "visual", notice: VISUAL_NOTICE };
        }
        this.diff = diff;
        this.replaceLayers(layers);
        await this.releaseSceneHold();
        this.sceneSpec = { loads: [], diff: { baseline, candidate, diffDir, checkout: root ?? undefined }, gcode: this.sceneSpec.gcode ?? null };
        this.warnings = [];
        this.pruneComparisons();
        // The diff is a geometry comparison of baseline (A) and candidate (B), opened as an overlay.
        const [a, b] = layers;
        const comparison = this.addComparison({ kind: "geometry", a: a.info.source.sha256, b: b?.role === "candidate" ? b.info.source.sha256 : null,
            by: "agent", report: diff.mode === "report" ? diff.folder : null, diff: true, summary: cleanSummary(summary) });
        this.compareView = { id: comparison.id, mode: "overlay", showing: "b" };
        const restored = await this.openReview();
        await this.refreshCatalogue();
        this.changed({ fit: true, camera });
        await this.persistScene();
        return { review: restored, diff, comparisonId: comparison.id, layers: this.layers.map(summarizeLayer), sceneBoundsMm: describeBounds(this.sceneBounds()) };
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

    // Rebuild from the current placement, never a normal saved by a previous view.
    printPlane() {
        const version = this.currentVersion();
        if (!version || this.openComparison()?.kind === "geometry") return null;
        const t = this.comparePair()?.rail ?? this.toolpath;
        const placed = t?.frame === "model" && this.toolpath?.view.visible && this.matchesModel(t);
        if (placed && !t.alignedZ && !t.printPlane) return null;
        const m = placed ? t.inverse : version.poses.transform.modelToBed;
        const layer = (placed && this.sliceParent(this.slices.get(t.key))) || version;
        return this.planeFor(layer, m);
    }

    planeFor(layer, m) {
        const cached = this.cachedPlane;
        if (cached?.matrix === m && cached.layer === layer.id) return cached.plane;
        const plane = { normal: m.slice(8, 11), offset: m[11] };
        let lo = Infinity, hi = -Infinity;
        const p = this.positions.get(layer.id);
        for (let i = 0; i < p.length; i += 3) {
            const z = sectionCoordinate(p, i, 2, plane);
            lo = Math.min(lo, z);
            hi = Math.max(hi, z);
        }
        plane.range = [Math.abs(lo) < 1e-8 ? 0 : lo, hi];
        this.cachedPlane = { matrix: m, layer: layer.id, plane };
        return plane;
    }

    async setSection(input) {
        const bounds = this.sceneBounds();
        if (!bounds) throw new CanvasError("scene_empty", "Load a mesh before setting a section");
        const axis = input.layerLink === true ? "z" : input.axis ?? this.section.axis;
        const k = AXES[axis];
        const plane = axis === "z" ? this.printPlane() : null;
        const link = this.layerLink(axis);
        if (input.layerLink === true && !link.available) throw new CanvasError("link_unavailable", `The section can't follow the layer: ${link.reason}`);
        const [lo, hi] = plane?.range ?? [bounds.min[k], bounds.max[k]];
        const given = input.position !== undefined || input.height !== undefined || input.fraction !== undefined;
        let position;
        if (input.position !== undefined) position = input.position;
        else if (input.height !== undefined) position = lo + input.height;
        else if (input.fraction !== undefined) position = lo + input.fraction * (hi - lo);
        else if (this.section.position !== null && axis === this.section.axis && Boolean(plane) === Boolean(this.section.plane)) position = this.section.position;
        else position = (lo + hi) / 2;
        if (given && (!Number.isFinite(position) || position < lo - 1e-6 || position > hi + 1e-6)) {
            throw new CanvasError("section_out_of_range",
                `${axis} = ${round(position)} mm is outside the loaded range ${round(lo)} to ${round(hi)} mm`);
        }
        const cutModels = input.objects === undefined ? null : this.resolveModels(input.objects);
        // Linking follows the rail; unlinking keeps the cut where it is and lets Z move on its own. Only an
        // available link can be changed, so a request with nothing to follow never leaves a stale choice.
        const unlinked = input.layerLink === undefined || !link.available ? this.layerUnlinked : !input.layerLink;
        const enabled = input.enabled ?? true;
        if (link.available && given && enabled && !unlinked) {
            const rail = this.comparePair()?.rail ?? this.toolpath;
            this.applyToolpathView({ layer: rail.layerAt({ height: position }) }, rail);
        }
        this.layerUnlinked = unlinked;
        this.section = {
            enabled,
            axis,
            position,
            keep: input.keep ?? this.section.keep,
            ...(plane ? { plane } : {}),
        };
        const warnings = [];
        if (cutModels) {
            for (const layer of this.layers) layer.cut = cutModels.has(layer.id);
            if (this.versions().some((l) => l.cut) && this.versions().some((l) => !l.cut)) {
                warnings.push("objects names only some versions of the model; the panel shows one section for all versions");
            }
        }
        this.changed();
        await this.persistScene();
        return { ...this.sectionReport(input.measure ?? true), ...(warnings.length ? { warnings } : {}) };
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

    // The loaded model a placed toolpath was sliced from, matched by the toolpath job's input hashes.
    toolpathParent() {
        return this.sliceParent(this.slices.get(this.shownSlice))?.id ?? null;
    }

    matchesModel(t) {
        const entry = this.slices.get(t.key);
        return !entry?.spec?.replay && (!entry?.parentSha || Boolean(this.sliceParent(entry)));
    }

    // Whether the cut follows the toolpath layer, and if it can't, why.
    layerLink(axis = this.section.axis) {
        const t = this.comparePair()?.rail ?? this.toolpath;
        if (!t) return { available: false, linked: false, reason: "no toolpath loaded" };
        if (!this.toolpath?.view.visible || this.openComparison()?.kind === "geometry") return { available: false, linked: false, reason: "the toolpath is hidden" };
        if (t.frame !== "model") return { available: false, linked: false, reason: "the toolpath has no placement and is in bed coordinates" };
        if (!this.layers.length) return { available: false, linked: false, reason: "no model loaded" };
        if (!this.matchesModel(t)) return { available: false, linked: false, reason: this.slices.get(t.key)?.placementError ?? "the sliced model is not loaded" };
        if (!t.alignedZ && !t.printPlane) return { available: false, linked: false, reason: "the transform does not preserve print height in mm" };
        if (axis !== "z") return { available: false, linked: false, reason: "only a Z section can follow the layer" };
        const on = this.section.enabled && this.section.axis === "z";
        return { available: true, linked: on && !this.layerUnlinked, ...(this.layerUnlinked ? { unlinked: true } : {}) };
    }

    // Every object the panel lists: models (by role, with whether the cut applies) and the toolpath (with its source model).
    sceneObjects() {
        const objects = this.layers.map((layer) => ({ id: layer.id, kind: layer.role, label: layer.label, visible: layer.visible, cut: layer.cut }));
        if (this.toolpath) objects.push({ id: this.toolpath.id, kind: "toolpath", label: this.toolpath.label, visible: this.toolpath.view.visible, parent: this.toolpathParent() });
        return objects;
    }

    // Turns the cut on (mid-range if it has no position yet) or off. Whether Z follows the layer is separate.
    setCutEnabled(on) {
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
        if (visible && !this.compareView) {
            if (this.toolpath && picked.has(this.toolpath.id)) this.recallPlacement();
            else if (picked.size === 1) {
                const version = this.versions().find((v) => picked.has(v.id));
                if (version && version !== this.currentVersion()) this.showVersion(version);
            }
        }
        this.changed();
        await this.persistScene();
        return { changed: [...picked.values()].map((o) => ({ id: o.id, label: o.label, kind: o.kind, visible })), objects: this.sceneObjects(), section: { enabled: this.section.enabled } };
    }

    // ---------- Versions, slices and comparisons ----------

    // The base model (first) and versions of it; "Other models" and diff regions are not versions.
    versions() {
        return this.layers.filter((l) => l.group === "version");
    }

    currentVersion() {
        const versions = this.versions();
        return versions.find((v) => v.id === this.placedVersion) ?? versions.find((v) => v.visible) ?? versions[0];
    }

    showVersion(layer) {
        const switching = layer !== this.currentVersion();
        this.placedVersion = layer.id;
        for (const v of this.versions()) v.visible = v === layer;
        if (switching && this.toolpath && this.toolpathParent() !== layer.id) this.toolpath.setView({ visible: false });
    }

    slicePlacements() {
        const placements = new Map(this.versions().map(({ poses }) => [poses.source, poses.active.options]));
        const current = this.currentVersion()?.poses;
        if (current) placements.set(current.source, current.active.options);
        return placements;
    }

    sliceRequest(input) {
        if ((input.files !== undefined) === (input.version !== undefined)) throw new CanvasError("invalid_input", "Give files or version");
        if ((input.machine !== undefined) === (input.profileId !== undefined)) throw new CanvasError("invalid_input", "Give machine or profileId");
        if (input.placementId !== undefined && input.placement !== undefined) throw new CanvasError("invalid_input", "Give placement or placementId");
        const version = this.versions().find((v) => v.id === input.version);
        if (input.version !== undefined && !version) throw new CanvasError("not_found", "Unknown Version");
        const request = { ...input };
        if (version) {
            request.files = [version.spec];
            request.checkout = version.root;
        }
        let expectedSource = version?.poses.source;
        if (input.placementId !== undefined) {
            const owners = (version ? [version] : this.versions()).filter((v) => v.poses.items.has(input.placementId));
            if (owners.length !== 1) throw new CanvasError("invalid_input", "Placement must belong to one matching Version");
            expectedSource = owners[0].poses.source;
            request.placement = owners[0].poses.items.get(input.placementId).options;
        }
        return { request, expectedSource, placements: this.slicePlacements(),
            profile: input.profileId === undefined ? undefined : this.profile(input.profileId) };
    }

    async saveProfile(input, tools) {
        const { profileId, name, refresh, toolpathKey } = input;
        const inline = setupFields.some((key) => input[key] !== undefined);
        if ([inline, profileId !== undefined, toolpathKey !== undefined].filter(Boolean).length !== 1 ||
            (refresh && profileId === undefined) || (profileId !== undefined && !refresh && name === undefined)) {
            throw new CanvasError("invalid_input", "Give inline settings, toolpathKey, or profileId with name or refresh");
        }
        let profile;
        if (toolpathKey !== undefined) {
            const entry = await this.boundToolpath(toolpathKey, true);
            profile = entry.profile;
            if (!profile) throw new CanvasError("invalid_input", "Preset not recorded");
        } else if (profileId !== undefined) {
            profile = this.profile(profileId);
        }
        if (inline || refresh) profile = (await resolveProfile(input, { ...tools, profile, refresh })).resolved;
        const stored = await storeProfile(this.workspacePath, profile, { name, refresh });
        this.savedProfiles.set(stored.profileId, stored);
        return { profileId: stored.profileId, label: profileLabel(stored), resolution: stored.resolution };
    }

    modifierSource(input, sha) {
        const { source, target } = input;
        const current = this.currentVersion();
        const fail = (why) => { throw new CanvasError("invalid_input", `${input.id}: ${why}`); };
        if (!source || source.modelHash !== sha || current?.info.source.sha256 !== sha) fail("select the matching loaded version and give its modelHash");
        const { findingId, measurementId, section, inputHash } = source;
        const allowed = findingId ? ["findingId", "inputHash"] : measurementId ? ["measurementId"] : ["section"];
        if (Object.keys(source).some((key) => key !== "modelHash" && !allowed.includes(key))) fail("unexpected source field");
        if ([findingId, measurementId, section].filter(Boolean).length !== 1) fail("give one findingId, measurementId or section endpoint");
        if (section) {
            const { enabled, plane, position } = this.section;
            if (!enabled || !plane || this.section.axis !== "z" || target?.shape !== "height" ||
                !["fromMm", "toMm"].includes(section) || target[section] !== undefined) fail("use an active print Z section for one missing height endpoint");
            return { ...input, target: { ...target, [section]: position }, source: { modelHash: sha, section, normal: plane.normal } };
        }
        if (target?.centerMm !== undefined || !["box", "cylinder", "sphere"].includes(target?.shape)) fail("a finding or measurement supplies the volume centre");
        if (findingId) {
            const a = this.doc.annotations.find((v) => v.id === findingId)?.analysis;
            const hash = a?.sliceKey ? this.slices.get(a.sliceKey)?.analysis?.inputHash : current.analysis?.inputHash;
            if (!a?.location.at || !inputHash || hash !== inputHash || a.inputHash !== inputHash || (a.sliceKey && a.modelHash !== sha)) fail("finding or input hash is stale");
            const bounds = a.location.boundsMm;
            const centerMm = bounds ? bounds.min.map((v, i) => (v + bounds.max[i]) / 2) : a.location.at;
            return { ...input, target: { ...target, centerMm }, source: { modelHash: sha, findingId, inputHash } };
        }
        const measurement = this.doc.measurements.find((v) => v.id === measurementId);
        if (!measurement || measurement.modelHash !== sha) fail("measure again on the selected model");
        const { centerMm, radiusMm, axis } = measurement.result;
        const anchor = centerMm ?? measurement.overlay?.anchor;
        if (!anchor) fail("measurement has no location");
        const fit = target.shape === "cylinder" && measurement.kind === "circle";
        if (fit && (target.axis || target.radiusMm !== undefined)) fail("the circle supplies axis and radiusMm; give lengthMm");
        return { ...input, target: { ...target, centerMm: anchor, ...(fit && { radiusMm, axis }) }, source: { modelHash: sha, measurementId } };
    }

    placementStatus() {
        const version = this.currentVersion();
        const attached = new Set([...this.slices.values()].map((s) => s.placementId));
        const placements = this.versions().flatMap((v) => [...v.poses.items.values()].map((p) => ({
            ...p, version: v.id, selected: v.poses.active === p,
            default: p === v.poses.upright, removable: p !== v.poses.upright && !attached.has(p.id),
        })));
        const placement = version ? { ...version.poses.active, version: version.id, toBed: version.poses.transform.modelToBed } : null;
        return { placement, placements };
    }

    placementRecords() {
        return this.versions().flatMap((v) => v.poses.records());
    }

    restorePlacements(records, ids) {
        if (!Array.isArray(records)) return;
        for (const v of this.versions()) {
            if (ids && !ids.includes(v.id)) continue;
            for (const p of records) {
                if (p?.source !== v.poses.source || this.doc.removedPlacements.has(p.id)) continue;
                try {
                    const item = v.poses.add(p.options);
                    if (p.active === true) v.poses.select(item, p.center);
                } catch (error) {
                    if (!(error instanceof CanvasError)) throw error;
                    this.warnings.push(`Skipped a saved placement for ${v.label}: ${error.message}`);
                }
            }
        }
    }

    async place({ version, placement, id }) {
        if ((id === undefined) === (placement === undefined)) throw new CanvasError("input_invalid", "Give a placement or a placement id, not both");
        const layer = version !== undefined ? this.versions().find((v) => v.id === version)
            : id !== undefined ? this.versions().find((v) => v.poses.items.has(id)) : this.currentVersion();
        if (!layer) throw new CanvasError("not_found", "No matching model version or placement; load a model and check status.placements");
        const item = id === undefined ? layer.poses.add(placement) : layer.poses.items.get(id);
        if (!item) throw new CanvasError("not_found", "That placement does not belong to this version");
        if (placement !== undefined) this.doc.setPlacementRemoved(item.id, false);
        this.closeCompare();
        this.showVersion(layer);
        for (const other of this.layers) if (other.group === "other") other.visible = false;
        this.toolpath?.setView({ visible: false });
        layer.poses.select(item);
        this.changed();
        await this.persistScene();
        await this.saveSession();
        return this.placementStatus().placement;
    }

    // Identical geometry can be recognised without granting ownership of the recorded pose.
    sliceMatch(entry) {
        if (!entry?.parentSha) return {};
        const versions = this.versions();
        const candidates = versions.filter((v) => v.info.source.sha256 === entry.parentSha);
        const exact = entry.sourceKey && candidates.find((v) => v.poses.source === entry.sourceKey);
        if (exact) return { layer: exact, owns: true };
        const sourcePath = typeof entry.sourcePath === "string" && entry.sourcePath;
        if (sourcePath && versions.some((v) => v.info.source.path === sourcePath && v.info.source.sha256 !== entry.parentSha)) {
            return { reason: "The recorded path now holds different bytes" };
        }
        if (candidates.length > 1) return { ambiguous: candidates.map((v) => v.label), reason: "Multiple versions match the sliced model" };
        if (!candidates.length) return {};
        if (!entry.sourceKey) return { layer: candidates[0], owns: true };
        const from = sourcePath ? (path.isAbsolute(sourcePath) ? path.basename(sourcePath) : sourcePath) : undefined;
        return { layer: candidates[0], from, reason: `Same model, different source. The placement${from ? ` from ${from}` : ""} is not applied.` };
    }

    sliceParent(entry) {
        const match = this.sliceMatch(entry);
        return match.owns ? match.layer : null;
    }

    associatePlacement(entry) {
        const { layer, owns, reason } = this.sliceMatch(entry);
        entry.placementId = undefined;
        entry.placementError = reason;
        if (!owns || !entry.placement) return;
        try {
            entry.placementId = layer.poses.fromJob(entry.placement)?.id;
        } catch (error) {
            if (!(error instanceof CanvasError)) throw error;
            entry.placementError = error.message;
        }
    }

    recallPlacement() {
        const entry = this.slices.get(this.shownSlice);
        const layer = this.sliceParent(entry);
        if (!layer) return;
        if (layer !== this.currentVersion()) this.showVersion(layer);
        const item = layer.poses.items.get(entry.placementId);
        if (item) layer.poses.select(item, entry.placement.center);
    }

    versionStatus() {
        return this.versions().map((l, i) => ({ id: l.id, label: l.label, source: publicSource(l.info.source), sha256: l.info.source.sha256,
            subject: { type: "version", sha256: l.info.source.sha256 }, shown: l.visible, base: i === 0, volumeMm3: l.volume, meshIntegrity: l.meshIntegrity, modelColor: l.modelColor }));
    }

    restoreColors() {
        for (const layer of this.layers) {
            const saved = this.doc.modelColors.get(layer.sourceKey);
            if (saved) assignColor(layer, 0, saved);
            else if (layer.modelColor) this.doc.modelColors.set(layer.sourceKey, layer.modelColor);
        }
    }

    async setModelColor({ object, color }) {
        const matches = this.layers.filter((l) => l.modelColor && (l.id === object || l.label === object));
        if (matches.length !== 1) throw new CanvasError("input_invalid", "Choose a model by ID or unique label.");
        const layer = matches[0];
        const key = layer.sourceKey;
        const next = modelColor(color, layer.modelColor.automatic);
        const previous = this.doc.modelColors.get(key);
        const edited = this.doc.colorEdits.has(key);
        this.doc.modelColors.set(key, next);
        this.doc.colorEdits.add(key);
        const { saved } = await this.saveSession();
        if (this.saveError) {
            if (previous) this.doc.modelColors.set(key, previous);
            else this.doc.modelColors.delete(key);
            if (!edited) this.doc.colorEdits.delete(key);
            throw new CanvasError("save_failed", `Could not save the color for ${layer.label}.`);
        }
        layer.modelColor = next;
        this.changed();
        await this.persistScene();
        if (this.sceneSaveError) throw new CanvasError("save_failed", "Color saved to the review. Could not save the scene.");
        return { id: layer.id, label: layer.label, modelColor: layer.modelColor, saved };
    }

    async setRendering(translucent) {
        if (typeof translucent !== "boolean") throw new CanvasError("input_invalid", "translucent must be true or false");
        this.view = { ...this.view, translucent };
        this.changed();
        await this.persistScene();
        return { translucent };
    }

    profiles() {
        const profiles = new Map(this.jobProfiles);
        for (const { profile } of this.slices.values()) {
            if (profile && !profiles.has(profile.profileId)) profiles.set(profile.profileId, profile);
        }
        return new Map([...profiles, ...this.savedProfiles]);
    }

    profile(id) {
        if (this.profileError) throw this.profileError;
        const profile = this.profiles().get(id);
        if (!profile) throw new CanvasError("not_found", "Unknown Slice profile");
        return profile;
    }

    async savedToolpath(key) {
        let entry = this.slices.get(key);
        if (!entry && typeof key === "string" && key.startsWith("slice:") && SLICE_ID.test(key.slice(6)) && this.workspacePath) {
            const slice = key.slice(6);
            const dir = path.join(this.workspacePath, "files", "print-review", "slices", slice);
            const header = await jobHeader(dir);
            if (header) entry = { key, dir, spec: { slice }, profile: profileFromJob(header.job), jobSha256: header.jobSha256 };
        }
        if (!entry) throw new CanvasError("not_found", "Unknown Toolpath key");
        return entry;
    }

    async boundToolpath(key, requireJob = false) {
        const entry = await this.savedToolpath(key);
        const mismatch = () => {
            entry.stale = true;
            throw new CanvasError("slice_mismatch", "Toolpath changed since it was listed");
        };
        if (entry.dir && !entry.spec.replay) {
            const read = await readSliceFolder(entry.dir);
            if ((entry.jobSha256 && read.jobSha256 !== entry.jobSha256) ||
                (entry.gcodeSha256 && read.sha256 !== entry.gcodeSha256)) mismatch();
        } else if (requireJob) {
            throw new CanvasError("input_invalid", "This Toolpath has no saved job");
        } else if (entry.spec.file && entry.gcodeSha256) {
            const { origin } = await readSource(entry.spec.file, entry.spec.checkout, "gcode");
            if (origin.sha256 !== entry.gcodeSha256) mismatch();
        }
        entry.stale = false;
        return entry;
    }

    async jobTarget(ref) {
        if (ref.sliceId !== undefined || ref.sliceDir !== undefined) throw new CanvasError("input_invalid", "Give only one Toolpath reference");
        const key = ref.toolpathKey;
        if (isTrial(ref)) return trialTarget(this.workspacePath, key);
        const entry = await this.savedToolpath(key);
        if (!entry.dir || entry.spec.replay) throw new CanvasError("input_invalid", "This Toolpath has no saved job");
        return { key, dir: entry.dir, folder: entry.spec.slice ? `slices/${entry.spec.slice}` : entry.dir, sliceId: entry.spec.slice, plate: entry.spec.plate,
            jobSha256: entry.jobSha256, gcodeSha256: entry.gcodeSha256 };
    }

    async jobReference(ref) {
        if (ref?.toolpathKey === undefined) return ref;
        const { toolpathKey, ...rest } = ref;
        if (rest.sliceId !== undefined || rest.sliceDir !== undefined) throw new CanvasError("input_invalid", "Give only one Toolpath reference");
        const entry = await this.boundToolpath(toolpathKey, true);
        return entry.spec.slice ? { ...rest, sliceId: entry.spec.slice } : { ...rest, sliceDir: entry.dir };
    }

    async comparisonRequest({ baseline, candidate, trial, share, show, checkout }) {
        const hasTrial = isTrial(baseline) || isTrial(candidate);
        if (share && (!hasTrial || trial)) throw new CanvasError("input_invalid", "Share a trial pair without trial: true");
        if (!hasTrial && !trial) {
            return { input: { baseline: await this.jobReference(baseline), candidate: await this.jobReference(candidate), checkout } };
        }
        if (!share && show) throw new CanvasError("input_invalid", "Share the trial before opening it");
        const target = (ref) => ref?.toolpathKey === undefined ? undefined : this.jobTarget(ref);
        const a = await target(baseline), b = await target(candidate);
        const targets = { baseline: a, candidate: b };
        if (!share) return { input: { baseline, candidate, trial: true }, targets };
        if (!a?.sliceId || !b?.sliceId || a.sliceId === b.sliceId) {
            throw new CanvasError("input_invalid", "Share two distinct session jobs by toolpathKey");
        }
        if (this.sceneHold) throw new CanvasError("scene_unavailable", this.sceneHold.reason);
        const pair = this.comparisons.find((c) => c.kind === "toolpath" && c.a === `slice:${a.sliceId}` && c.b === `slice:${b.sliceId}`);
        for (const [side, job] of [["a", a], ["b", b]]) {
            const key = `slice:${job.sliceId}`;
            const known = this.slices.get(key);
            const binding = pair?.detail?.bindings?.[side];
            if (this.dismissedSlices.has(key)) throw new CanvasError("not_found", "The selected job was removed");
            if ((known?.jobSha256 && known.jobSha256 !== job.jobSha256) || (binding?.job && binding.job !== job.jobSha256)) {
                throw new CanvasError("slice_mismatch", "Job ID already in use");
            }
        }
        return { input: { baseline: { sliceId: a.sliceId }, candidate: { sliceId: b.sliceId }, share: true }, targets };
    }

    catalogueStatus(renderer = false) {
        const profiles = this.profiles();
        const labels = profileTitles([...profiles.values()]);
        const slices = this.sliceStatus(profiles, this.regionIndex().byKey, labels);
        const sliceProfiles = [...profiles.values()].map((p) => {
            const toolpathKeys = slices.filter((s) => s.profileId === p.profileId).map((s) => s.id);
            return { ...p, label: labels.get(p.profileId), toolpathKeys, usageCount: toolpathKeys.length };
        });
        return { slices, ...(!renderer && { toolpaths: slices }), sliceProfiles, profileError: this.profileError?.message };
    }

    // Re-reads the session's job folders made from a loaded version. Folders that are gone drop out of the list.
    async refreshCatalogue() {
        const hashes = new Set(this.versions().map((l) => l.info.source.sha256));
        const profiles = new Map();
        const found = await findSlices(this.workspacePath, hashes, profiles);
        this.jobProfiles = profiles;
        this.foundJobs = found;
        try {
            const saved = await readProfiles(this.workspacePath);
            this.savedProfiles = new Map(saved.profiles.map((p) => [p.profileId, p]));
            this.profileError = null;
        } catch (error) {
            this.profileError = error;
        }
        try {
            const saved = await readRegions(this.workspacePath);
            this.savedRegions = new Map(saved.regions.map((r) => [r.regionId, r]));
            this.regionError = null;
        } catch (error) {
            this.regionError = error;
        }
        const keys = new Set(found.map((f) => f.key));
        for (const [key, entry] of this.slices) {
            if (entry.found && !keys.has(key) && !this.toolpaths.has(key)) this.slices.delete(key);
        }
        for (const f of found) {
            if (this.dismissedSlices.has(f.key)) continue;
            const known = this.slices.get(f.key);
            if (!this.sliceMatch(f).layer && !known) continue;
            // A label given to load_gcode stays; otherwise the catalogue's readable name wins over a bare id.
            const entry = known ? { ...f, ...known, label: known.spec?.label ?? f.label, found: true } : { ...f, found: true };
            entry.stale = entry.jobSha256 !== f.jobSha256 || (entry.gcodeSha256 && f.gcodeSha256 && entry.gcodeSha256 !== f.gcodeSha256);
            this.associatePlacement(entry);
            this.slices.set(f.key, entry);
        }
        await this.refreshMasks();
    }

    // ---------- Regions ----------

    // The Model's Regions: saved ones, then those derived from jobs of its Versions (listed or removed results
    // alike), one per identity. byKey maps each Toolpath with a local modifier to its Region.
    regionIndex() {
        const key = this.modelKey;
        const list = new Map(), byKey = new Map();
        if (!key) return { list: [], byKey };
        for (const r of this.savedRegions.values()) if (r.model === key) list.set(r.regionId, { ...r, saved: true, jobs: [] });
        for (const e of [...this.foundJobs, ...[...this.slices.values()].filter((s) => !s.found)]) {
            const m = e.localModifier;
            if (!m?.target || byKey.has(e.key) || !this.sliceMatch(e).layer) continue;
            let r;
            try {
                r = makeRegion(key, m.target, m);
            } catch (error) {
                if (error instanceof CanvasError) continue;
                throw error;
            }
            if (!list.has(r.regionId)) list.set(r.regionId, { ...r, saved: false, jobs: [] });
            list.get(r.regionId).jobs.push(e);
            byKey.set(e.key, r.regionId);
        }
        return { list: [...list.values()], byKey };
    }

    region(id) {
        if (typeof id !== "string" || !id) throw new CanvasError("invalid_input", "regionId must name a Region from status.regions");
        const r = this.regionIndex().list.find((x) => x.regionId === id);
        if (r) return r;
        const other = this.savedRegions.get(id);
        if (other) throw new CanvasError("invalid_input", `${regionTitle(other)} belongs to another Model`);
        if (this.regionError) throw this.regionError;
        throw new CanvasError("not_found", "Unknown Region");
    }

    // A mesh Region's triangles, from its pinned copy or a job that used it; both are checked against meshSha256.
    async regionMask(r) {
        if (r.target.shape !== "mesh") return null;
        let reason = "no pinned copy";
        if (r.saved) {
            try {
                const read = await readRegionMask(this.workspacePath, r);
                return { ...read, from: maskCopy(this.workspacePath, r.target.file.sha256) };
            } catch (error) {
                if (error.code !== "mask_unavailable") throw error;
                reason = error.message.replace(/^Mask unavailable: /, "");
            }
        }
        for (const e of r.jobs) {
            if (!e.dir) continue;
            try {
                const header = await jobHeader(e.dir);
                const m = header && await readRecordedModifier(e.dir, header.job);
                if (m?.meshSha256 === r.meshSha256) return { ...m[MASK], record: m, from: path.join(e.dir, MASK_FILE) };
            } catch (error) {
                if (!(error instanceof CanvasError)) throw error;
                reason = error.message;
            }
        }
        throw new CanvasError("mask_unavailable", `Mask unavailable: ${reason}`);
    }

    // Listed mesh Regions keep their checked triangles while the file they came from is unchanged.
    async refreshMasks() {
        const live = new Set();
        for (const r of this.regionIndex().list) {
            if (r.target.shape !== "mesh") continue;
            live.add(r.meshSha256);
            const cached = this.maskCache.get(r.meshSha256);
            if (cached?.positions) {
                const info = await lstat(cached.from).catch(() => null);
                if (info?.size === cached.size && info.mtimeMs === cached.mtimeMs) continue;
            }
            try {
                const read = await this.regionMask(r);
                const info = await lstat(read.from);
                this.maskCache.set(r.meshSha256, { positions: read.positions, from: read.from, size: info.size, mtimeMs: info.mtimeMs });
            } catch (error) {
                if (error.code !== "mask_unavailable" && error.code !== "ENOENT") throw error;
                this.maskCache.set(r.meshSha256, { reason: "Mask unavailable" });
            }
        }
        for (const sha of this.maskCache.keys()) if (!live.has(sha)) this.maskCache.delete(sha);
    }

    // The bed-space bounds of a Version in one pose, computed once per pose.
    bodyOf(version, m) {
        const key = `${version.id}|${version.info.source.sha256}|${m.join(",")}`;
        if (this.placedBody?.key !== key) this.placedBody = { key, body: placedBounds(this.positions.get(version.id), m) };
        return this.placedBody.body;
    }

    // Where a Region meets the selected Version and Placement, in Print Z. Never stored as the Region; kept per pose.
    regionSpanOn(r, version = this.currentVersion()) {
        if (!version) return {};
        const m = version.poses.transform.modelToBed;
        const pinned = r.target.shape === "mesh" ? this.maskCache.get(r.meshSha256)?.positions : null;
        if (r.target.shape === "mesh" && !pinned) return { spanError: "Mask unavailable" };
        const key = `${version.id}|${version.info.source.sha256}|${version.poses.active.id}|${m.join(",")}`;
        const cached = this.spanCache.get(r.regionId);
        if (cached?.key === key) return cached.value;
        let value;
        try {
            const [fromMm, toMm] = regionSpan(r.target, pinned ?? maskMesh(r.target), this.bodyOf(version, m), m);
            value = { span: { version: version.id, placementId: version.poses.active.id, fromMm: mm4(fromMm), toMm: mm4(toMm) } };
        } catch (error) {
            if (!(error instanceof CanvasError)) throw error;
            value = { spanError: error.message.charAt(0).toUpperCase() + error.message.slice(1) };
        }
        this.spanCache.set(r.regionId, { key, value });
        return value;
    }

    // A volume's triangles are served once per Region for the view's highlight.
    regionMesh(r) {
        if (r.frame !== "model") return null;
        let entry = this.regionMeshes.get(r.regionId);
        if (!entry) {
            const raw = r.target.shape === "mesh" ? this.maskCache.get(r.meshSha256)?.positions : maskMesh(r.target);
            if (!raw) return null;
            const positions = raw instanceof Float32Array ? raw : Float32Array.from(raw);
            entry = { meshId: this.server.registerMesh(positions), triangles: positions.length / 9 };
            this.regionMeshes.set(r.regionId, entry);
        }
        return { url: `mesh/${entry.meshId}`, digest: r.regionId.slice(7, 23), triangles: entry.triangles };
    }

    regionStatus(renderer = false) {
        const { list } = this.regionIndex();
        const versions = this.versions();
        const regions = list.map((r) => {
            const listed = r.jobs.filter((e) => this.slices.has(e.key));
            const cached = r.target.shape === "mesh" ? this.maskCache.get(r.meshSha256) : null;
            const mesh = renderer && this.regionMesh(r);
            return {
                regionId: r.regionId, model: r.model, label: regionLabel(r), title: regionTitle(r), ...(r.name && { name: r.name }),
                kind: r.frame === "print" ? "printZ" : "volume", frame: r.frame, target: r.target,
                ...(r.meshSha256 && { meshSha256: r.meshSha256, mask: r.mask }), ...(r.source && { source: r.source }),
                saved: r.saved, available: !cached?.reason, ...(cached?.reason && { reason: cached.reason }),
                ...this.regionSpanOn(r),
                toolpathKeys: listed.map((e) => e.key), usageCount: listed.length,
                versions: versions.filter((v) => listed.some((e) => this.sliceMatch(e).layer === v)).map((v) => v.id),
                ...(mesh && { mesh }),
            };
        });
        if (renderer) {
            for (const [id, { meshId }] of this.regionMeshes) {
                if (list.some((r) => r.regionId === id)) continue;
                this.server.unregisterMesh(meshId);
                this.regionMeshes.delete(id);
            }
        }
        const base = versions[0];
        return { model: this.modelKey && base ? { key: this.modelKey, label: base.label } : null, regions, regionError: this.regionError?.message };
    }

    // A slice modifier given as { regionId }: the Region's target and pinned triangles, on a Version of its Model.
    async regionModifier(input, sha) {
        const { regionId: id, ...rest } = input;
        if (rest.target !== undefined || rest.source !== undefined) throw new CanvasError("invalid_input", `${rest.id}: give regionId or target, not both`);
        const r = this.region(id);
        if (!this.versions().some((v) => v.info.source.sha256 === sha)) {
            throw new CanvasError("invalid_input", `${rest.id}: the STL is not a Version of the Model that owns ${regionTitle(r)}`);
        }
        const read = await this.regionMask(r);
        return { ...rest, target: structuredClone(read?.record?.target ?? r.target), ...(read && { [MASK]: read }) };
    }

    // Reused or named Regions are kept on the Model independently of the jobs they came from.
    async keepRegion(id, name) {
        const r = this.region(id);
        if (r.saved && name === undefined) return r;
        let read = null;
        if (!r.saved && r.target.shape === "mesh") {
            read = await this.regionMask(r).catch((error) => {
                if (error.code === "mask_unavailable") return null;
                throw error;
            });
        }
        const record = read?.record ? { ...r, target: read.record.target } : r;
        const stored = await storeRegion(this.workspacePath, record, { name, bytes: read?.bytes });
        this.savedRegions.set(stored.regionId, stored);
        return stored;
    }

    async saveRegion(input, workingDirectory) {
        const { model, target, source, toolpathKey, regionId: id, name, checkout } = input;
        if ([target, toolpathKey, id].filter((v) => v !== undefined).length !== 1 || (id !== undefined && name === undefined) ||
            (source !== undefined && target === undefined) || (checkout !== undefined && target?.shape !== "mesh")) {
            throw new CanvasError("invalid_input", "Give target (with optional source), toolpathKey, or regionId with name");
        }
        if (name !== undefined && typeof name !== "string") throw new CanvasError("invalid_input", "Expected a Region name");
        if (!this.modelKey) throw new CanvasError("scene_empty", "Load a model before saving a Region");
        if (model !== undefined && model !== this.modelKey) throw new CanvasError("not_found", "Unknown Model; use status.model.key");
        if (this.regionError) throw this.regionError;
        let stored;
        if (id !== undefined) {
            stored = await this.keepRegion(id, name);
        } else {
            let record, bytes;
            if (toolpathKey !== undefined) {
                const entry = await this.boundToolpath(toolpathKey, true);
                if (!this.sliceMatch(entry).layer) throw new CanvasError("invalid_input", "The Toolpath is not from a Version of this Model");
                const header = await jobHeader(entry.dir);
                const m = header && await readRecordedModifier(entry.dir, header.job);
                if (!m) throw new CanvasError("invalid_input", "The Toolpath has no local modifier");
                record = makeRegion(this.modelKey, m.target, m);
                bytes = m[MASK]?.bytes;
            } else if (target?.shape === "mesh") {
                const root = await this.checkout(checkout, workingDirectory);
                const read = (await readModifierMask({ id: "region", target }, root))[MASK];
                record = makeRegion(this.modelKey, { shape: "mesh", file: read.file }, { meshSha256: positionsSha256(read.positions), mask: read.summary });
                bytes = read.bytes;
            } else {
                const version = this.currentVersion();
                let captured = { id: "region", target, source };
                if (source !== undefined) {
                    captured = this.modifierSource(captured, version?.info.source.sha256);
                    // A source is checked once, on the Version and Placement it was captured from.
                    const mask = maskMesh(checkTarget(captured.target));
                    const m = version.poses.transform.modelToBed;
                    regionSpan(captured.target, mask, this.bodyOf(version, m), m, "region: ");
                }
                record = makeRegion(this.modelKey, captured.target, { source: captured.source });
            }
            stored = await storeRegion(this.workspacePath, record, { name, bytes });
            this.savedRegions.set(stored.regionId, stored);
        }
        await this.refreshMasks();
        this.changed();
        const r = this.regionStatus().regions.find((x) => x.regionId === stored.regionId);
        return { regionId: r.regionId, model: r.model, frame: r.frame, kind: r.kind, label: r.label, ...(r.name && { name: r.name }),
            target: r.target, ...(r.span && { span: r.span }), ...(r.spanError && { spanError: r.spanError }) };
    }

    // analyze { regionId }: the Region's target and pinned triangles, checked against the Toolpath's own placement.
    async toolpathRegion(id, entry) {
        const r = this.region(id);
        const parent = this.sliceParent(entry);
        if (!parent || !entry.placement?.modelToBed) throw new CanvasError("input_invalid", "The Toolpath has no placement on a Version of this Model");
        const read = await this.regionMask(r);
        const m = parseMatrix(entry.placement.modelToBed, "placement.modelToBed");
        regionSpan(r.target, read?.positions ?? maskMesh(r.target), placedBounds(this.positions.get(parent.id), m), m, `${regionTitle(r)}: `);
        return resolveRegion(r.target, this.defaultCheckout, read);
    }

    // Status and analysis use the same distinguishing requests as the catalogue.
    toolpathName(e, layer = this.sliceMatch(e).layer, labels = profileTitles([...this.profiles().values()])) {
        const i = e.inputs ?? {};
        const version = layer && layer.info.source.sha256 === i.sha256 ? layer.label : i.version ?? i.sha256?.slice(0, 7) ?? e.label;
        const input = e.spec?.replay ? "Re-slice" : `${version} · ${labels.get(e.profile?.profileId) ?? i.profile ?? "Profile not recorded"}`;
        return [input, i.region, i.local].filter(Boolean).join(" · ");
    }

    // Slices in list order, with the version each was sliced from (by input hash) when it is loaded.
    sliceStatus(profiles = this.profiles(), regionIds = this.regionIndex().byKey, labels = profileTitles([...profiles.values()])) {
        const models = Map.groupBy(this.versions(), (v) => v.sourceKey);
        return [...this.slices.values()].map((e) => {
            const t = this.toolpaths.get(e.key);
            const est = t?.overview?.estimates ?? e.estimates;
            const modifier = t?.slice?.modifiers?.[0];
            const rule = e.analysis?.rules.find((r) => r.rule === "slice.modifier");
            const match = this.sliceMatch(e);
            const profile = profiles.get(e.profile?.profileId);
            return {
                id: e.key,
                toolpathKey: e.key,
                name: this.toolpathName(e, match.layer, labels),
                subject: toolpathSubject(e.key, e.gcodeSha256),
                version: match.layer?.id ?? null,
                profileId: profile?.profileId ?? null,
                profileLabel: labels.get(profile?.profileId),
                resolution: e.profile?.resolution,
                resolutionChanges: profile && resolutionChanges(e.profile.resolution, profile.resolution),
                localModifier: e.localModifier,
                ...(regionIds.has(e.key) && { regionId: regionIds.get(e.key) }),
                binding: { job: e.jobSha256 ?? null, gcode: e.gcodeSha256 ?? null,
                    state: e.stale ? "stale" : e.jobSha256 && e.gcodeSha256 ? "bound" : "unverified" },
                label: e.label,
                origin: e.spec?.replay ? "re-slice" : undefined,
                settingsLabel: e.settingsLabel,
                inputs: profile?.name && e.inputs ? { ...e.inputs, profile: profile.name } : e.inputs,
                // Names two slices whose masks share a label but not their bytes.
                ...(typeof e.maskSha256 === "string" && { mask: e.maskSha256.slice(0, 7) }),
                sliceId: e.sliceId ?? null,
                engine: e.engine ?? null,
                createdAt: e.createdAt ?? null,
                parent: match.layer?.id ?? null,
                // A content match alone can group a job, but cannot identify the file it used.
                modelId: !e.stale && e.sourceKey && match.owns && models.get(e.sourceKey)?.length === 1 ? match.layer.id : null,
                matchedSource: match.from,
                ambiguous: match.ambiguous,
                placementId: match.owns ? e.placementId ?? null : null,
                placementError: match.reason ?? e.placementError,
                loaded: Boolean(t),
                ...(t?.overview?.materials && { materials: t.overview.materials, tools: t.overview.tools, filamentChanges: t.overview.filamentChanges }),
                toolpathId: t?.id ?? null,
                shown: this.shownSlice === e.key && Boolean(t?.view.visible),
                layers: t ? t.tp.layers.length : null,
                ...(modifier && { modifiers: [{ ...modifier, title: modifierLabel(modifier),
                    observed: boundedData(rule?.observed && !["pending", "interrupted"].includes(rule.status)
                        ? rule.observed : { status: rule?.status, reason: rule?.reason }),
                    exportEligible: t.slice.exportEligible, selected: this.selectedModifier()?.sliceKey === e.key,
                    hidden: this.modifierChoice(t)?.visible === false,
                }] }),
                ...(e.analysis && this.sliceParent(e)?.info.source.sha256 === e.analysis.modelHash && {
                    featureSurvival: analysisSummary({ ...e.analysis, rules: e.analysis.rules.filter((r) => r !== rule && !isUnsupportedRule(r.rule) && !isInterfaceRule(r.rule)) }),
                    supportInterface: e.analysis.rules.filter((r) => isInterfaceRule(r.rule)).map(({ rule, status, reason, observed, coverage }) =>
                        ({ rule, status, reason, coverage, observed: boundedData(observed) })),
                    unsupportedExtrusion: analysisSummary({ ...e.analysis, rules: e.analysis.rules.filter((r) => isUnsupportedRule(r.rule)) }),
                }),
                preset: e.preset ?? null,
                // From the parsed toolpath's overview, else what the job folder records (slices not parsed now).
                printTimeS: est?.printTimeS?.value ?? null,
                filamentWeightG: est?.filamentWeightG?.value ?? null,
                estimates: est,
            };
        });
    }

    // A slice key from a key, a loaded toolpath id, a job folder name, or { sliceId } / { sliceDir }.
    // A slice the panel doesn't know yet is loaded (not shown) to learn its key.
    async resolveSlice(ref, workingDirectory) {
        if (typeof ref === "string") {
            if (this.slices.has(ref)) return ref;
            for (const [key, t] of this.toolpaths) if (t.id === ref) return key;
            if (this.slices.has(`slice:${ref}`)) return `slice:${ref}`;
            if (SLICE_ID.test(ref)) return (await this.loadGcode({ slice: ref }, workingDirectory, { activate: false })).sliceKey;
        } else if (ref && typeof ref === "object" && !Array.isArray(ref)) {
            if (ref.toolpathKey !== undefined) {
                if (ref.sliceId !== undefined || ref.sliceDir !== undefined) throw new CanvasError("input_invalid", "Give only one Toolpath reference");
                const entry = await this.boundToolpath(ref.toolpathKey);
                if (!this.slices.has(entry.key)) await this.loadGcode(entry.spec, workingDirectory, { activate: false, expectedKey: entry.key });
                return entry.key;
            }
            if (typeof ref.sliceId === "string") return this.resolveSlice(ref.sliceId, workingDirectory);
            if (typeof ref.sliceDir === "string") {
                return (await this.loadGcode({ sliceDir: ref.sliceDir, ...(ref.checkout ? { checkout: ref.checkout } : {}) }, workingDirectory, { activate: false })).sliceKey;
            }
        }
        throw new CanvasError("not_found", `No toolpath ${JSON.stringify(ref)}. Toolpaths: ${[...this.slices.keys()].join(", ") || "none"}`);
    }

    // Parse without selecting the toolpath or changing the current placement.
    async ensureSlice(key, incoming = [key], { legacyAnalysis = false } = {}) {
        const entry = this.slices.get(key);
        if (!entry) throw new CanvasError("not_found", `No toolpath ${key}`);
        const cached = this.toolpaths.has(key);
        if (!cached) await this.loadGcode(entry.spec, this.workingDirectory, { activate: false, incoming, expectedKey: key, legacyAnalysis });
        else if (!legacyAnalysis) await this.boundToolpath(key);
        const t = this.toolpaths.get(key);
        if (!t) throw new CanvasError("slice_mismatch", `Toolpath ${key} changed since it was listed`);
        const pair = incoming.length === 2 && this.comparisons.find((c) => c.a === key && incoming.includes(c.b) && c.detail?.origin === "re-slice");
        const parent = this.sliceParent(this.slices.get(key));
        if (pair && (!parent || pair.detail.reviewedJob !== t.jobSha256)) {
            throw new CanvasError("slice_mismatch", "The reviewed job or model no longer matches this re-slice");
        }
        if (cached && (!entry.analysis || entry.analysis.modelHash !== parent?.info.source.sha256)) this.startSurvival(t);
        return t;
    }

    async showSlice(key) {
        const before = this.comparePair()?.rail ?? this.toolpath;
        const t = await this.ensureSlice(key);
        this.closeCompare();
        this.shownSlice = key;
        t.setView({ visible: true });
        if (before && before !== t) this.followHeight(before, t);
        this.sceneSpec = { ...this.sceneSpec, gcode: this.slices.get(key).spec };
        this.recallPlacement();
        this.evictToolpaths();
        await this.saveSession();
    }

    // Keep the eye on the catalogue entry, not the parsed path (which can be evicted)
    // or the Review view (whose temporary highlight must not overwrite an explicit hide).
    modifierChoice(t) {
        const choice = this.slices.get(t.key)?.modifierChoice;
        return choice && choice.sha256 === t.source.sha256 && choice.digest === t.slice?.modifierDigest &&
            choice.id === t.slice?.modifiers?.[0]?.id ? choice : null;
    }

    selectedModifier() {
        const t = this.toolpath;
        const m = t?.slice?.modifiers?.[0];
        if (this.compareView || !m || !t.view.visible || t.frame !== "model" || !this.toolpathParent()) return null;
        const a = this.navigation.reveal && this.reviewItem(this.navigation.selected)?.analysis;
        const preview = a?.rule === "slice.modifier" && a.sliceKey === t.key && a.observed?.modifierId === m.id &&
            this.slices.get(t.key).analysis?.inputHash === a.inputHash;
        if (!(this.modifierChoice(t)?.visible ?? preview)) return null;
        return { sliceKey: t.key, id: m.id, digest: t.slice.modifierDigest };
    }

    reviewItem(id) {
        return this.doc.measurements.find((m) => m.id === id) ?? this.doc.annotations.find((a) => a.id === id);
    }

    dismissHighlight(id) {
        for (const step of [this.navigation, ...this.history]) {
            if (!id || step.selected === id || this.reviewItem(step.selected)?.measurementId === id) step.reveal = false;
        }
    }

    captureCamera(capture) {
        if (!capture) return;
        if (capture.revision !== this.version) throw new CanvasError("view_changed", "The view changed. Try again.");
        return cameraPose(capture.camera);
    }

    async setView(input) {
        if (!this.layers.length && !this.toolpath) throw new CanvasError("scene_empty", "Load a mesh or G-code before setting a view.");
        if (Object.keys(input).length === 1 && input.translucent !== undefined) {
            await this.setRendering(input.translucent);
            return captureView(this);
        }
        const prepared = await prepareView(this, { input });
        applyView(this, prepared);
        this.changed();
        await this.persistScene();
        return captureView(this);
    }

    get returnStep() {
        return this.history.findLast((step) => step.thread || step.measureSource);
    }

    async measureSource({ comparisonId, side, key, capture, panel, itemId }) {
        const camera = this.captureCamera(capture);
        const c = this.openComparison();
        if (!camera || comparisonId !== c?.id || (c && !["a", "b"].includes(side))) {
            throw new CanvasError("view_changed", "Choose a model in the current view.");
        }
        const geometry = c?.kind === "geometry";
        const job = geometry ? null : this.slices.get(c ? c[side] : this.shownSlice);
        const layer = geometry ? this.comparisonVersions(c)[side === "a" ? 0 : 1] : this.sliceParent(job);
        if (!layer || (geometry ? key !== layer.id : key !== job.key || !job.placementId || !this.toolpath?.view.visible
            || this.toolpaths.get(key)?.frame !== "model" || job.spec?.replay)) {
            throw new CanvasError("view_unavailable", "No matching model");
        }
        const before = captureView(this, camera);
        await prepareReplyView(this, { view: before }, this.doc);
        const target = await prepareView(this, { input: { visible: [layer.id], compare: null, toolpath: null, section: { enabled: false } }, camera });
        if (job) Object.assign(target.view.placement, { id: job.placementId, center: job.placement.center });
        const { prepared } = await prepareReplyView(this, { view: target.view }, this.doc);
        const step = { view: before, selected: this.navigation.selected, reveal: this.navigation.reveal, panel };
        const question = itemId && this.doc.annotations.find((a) => a.itemId === itemId);
        if (question && this.returnStep?.thread?.itemId !== itemId) {
            this.history.push({ ...step, thread: { itemId, no: question.no, inspect: true } });
        }
        this.history.push({ ...step, measureSource: c ? "pair" : "toolpath" });
        applyView(this, prepared);
        this.navigation = { version: this.navigation.version + 1, selected: null, measuring: layer.id };
        this.changed();
        await this.persistScene();
        return { version: layer.id };
    }

    async navigate(itemId, { capture, panel, contextual = false, replyId, linkIndex, questionId } = {}) {
        const back = itemId === null;
        const linked = replyId !== undefined || linkIndex !== undefined;
        if (linked && (back || typeof replyId !== "string" || !Number.isInteger(linkIndex) || linkIndex < 0)) {
            throw new CanvasError("input_invalid", "Give a replyId and linkIndex.");
        }
        const last = this.returnStep ?? this.history.at(-1);
        if (back && !last) throw new CanvasError("not_found", "No previous view.");
        let entry = back ? this.reviewItem(last.selected) : [...this.doc.measurements, ...this.doc.annotations].find((e) => e.itemId === itemId);
        if (!back && (!itemId || !entry)) throw new CanvasError("not_found", "This Review item is unavailable.");
        const before = captureView(this, this.captureCamera(capture));
        const previous = { view: before, selected: this.navigation.selected, reveal: this.navigation.reveal, panel };
        if (questionId && !back) {
            const question = this.doc.annotations.find((a) => a.itemId === questionId);
            if (!question || !(question.decision?.evidence.includes(itemId) || question.measurementId === entry.id && this.doc.measurements.includes(entry))) {
                throw new CanvasError("view_unavailable", "Evidence unavailable");
            }
            previous.thread = { itemId: questionId, no: question.no, evidenceId: itemId };
        }
        let prepared;
        if (linked) {
            const doc = await this.doc.readSaved();
            const parent = doc?.annotations.find((a) => a.itemId === itemId);
            const reply = (item) => item?.replies?.find((r) => r.replyId === replyId);
            const link = reply(entry)?.links?.[linkIndex];
            if (!link || parent?.id !== entry.id || reply(parent)?.linkRequest !== reply(entry).linkRequest) {
                throw new CanvasError("view_unavailable", "Reply link unavailable");
            }
            previous.thread = { itemId, no: parent.no, replyId, linkIndex };
            try {
                ({ prepared, entry } = await prepareReplyView(this, link, doc));
                this.linkFailures.delete(link);
            } catch (error) {
                if (error.code === "view_unavailable") this.linkFailures.set(link, error.message);
                throw error;
            }
        }
        let saved = back ? last.view : prepared?.view ?? entry.view;
        const legacy = !saved;
        if (!back && !linked && entry.decision) {
            for (const { version, name } of entry.decision.options) {
                if (!version) continue;
                if (!this.versions().some((l) => l.sourceKey === version.source && l.info.source.sha256 === version.sha256)) {
                    throw new CanvasError("view_unavailable", `Version unavailable: ${name} (${version.sha256.slice(0, 7)})`);
                }
            }
        }
        if (!back && !linked && entry.analysis?.sliceKey) {
            const e = this.slices.get(entry.analysis.sliceKey);
            if (!e || !this.sliceParent(e)) throw new CanvasError("not_found", "Toolpath unavailable");
            const t = await this.ensureSlice(e.key);
            // A cold load replaces the catalogue entry with the parsed job and its analysis identity.
            if (this.slices.get(t.key).analysis?.inputHash !== entry.analysis.inputHash) throw new CanvasError("slice_mismatch", "Toolpath changed");
            // Generated modifier views locate the witness, not a user-chosen material.
            if (saved && entry.analysis.rule === "slice.modifier") saved = { ...saved, translucent: before.translucent };
            const pair = this.comparePair();
            if (saved && pair && [pair.c.a, pair.c.b].includes(e.key) && contextual) {
                const { mode } = this.compareView;
                const layer = pair.rail.layerAt({ height: t.layerZ(saved.toolpath.layer).bedZ });
                const compare = { id: pair.c.id, mode, showing: e.key === pair.c.a ? "a" : "b" };
                const toolpath = { layer, below: 0 };
                if (isInterfaceRule(entry.analysis.rule)) Object.assign(toolpath, { colorBy: "filament", hidden: [], hiddenFilaments: [] });
                saved = (await prepareView(this, { input: { camera: saved.camera, compare, toolpath } })).view;
            } else if (saved && contextual && this.shownSlice === t.key && entry.analysis.rule !== "slice.modifier") {
                const [lo, hi] = entry.analysis.location.layerRange;
                saved = { ...saved, toolpath: { ...saved.toolpath, layer: Math.max(lo, Math.min(hi, t.view.layer)) } };
            }
        }
        if (!back && !saved) {
            const target = entry.position ?? entry.overlay?.anchor;
            const compare = entry.comparisonId ? { id: entry.comparisonId } : null;
            const camera = target ? { ...before.camera, target, distance: before.camera.distance * 0.25 } : before.camera;
            saved = (await prepareView(this, { input: { compare, camera } })).view;
        }
        if (back && last.measureSource) ({ prepared } = await prepareReplyView(this, { view: saved }, this.doc));
        prepared ??= await prepareView(this, { saved });
        if (!back && !previous.thread && this.navigation.selected === entry.id && sameView(before, prepared.view)) return { itemId, no: entry.no };
        applyView(this, prepared);
        if (back) this.history.splice(this.history.indexOf(last));
        else this.history.push(previous);
        this.navigation = { version: this.navigation.version + 1, selected: entry?.id ?? null,
            ...(previous.thread && { linked: true }), ...(back && last.thread && { thread: last.thread }),
            ...(back && last.measureSource && { measured: true }),
            reveal: back ? last.reveal : true, panel: back ? last.panel : undefined, back };
        if (legacy) {
            // The framed view is made now, so it doesn't say what the item reviewed.
            entry.subject ??= subjectOf(entry, this.subjectContext());
            entry.view = prepared.view;
        }
        this.changed();
        await this.persistScene();
        if (legacy) await this.saveSession();
        return (back ? last.thread : previous.thread) ?? { itemId: entry?.itemId ?? null, no: entry?.no };
    }

    // Older renderers send a second focus_finding with null on deselection. Keep a
    // manually adjusted rail intact; explicit Back always restores the complete view.
    async focusFinding(id) {
        if (id !== null) return this.navigate(this.reviewItem(id)?.itemId, { contextual: true });
        const rail = this.comparePair()?.rail ?? this.toolpath;
        if (rail?.view.below === 0 && this.history.length) return this.navigate(null);
    }

    // Moves `to` to the layer printed at the height `from` is at (and the same depth below), so a switch
    // or a second toolpath stays at the same print height.
    followHeight(from, to) {
        const { layer, below } = followRail(from.railLayers(), from.view.layer, from.view.below, to.railLayers(), MAX_WINDOW_LAYERS);
        to.setView({ layer, below, hidden: from.view.hidden, colorBy: from.view.colorBy, travel: from.view.travel });
    }

    // An open toolpath comparison's two toolpaths: the one the print-height rail runs through (the taller
    // print, whatever the A/B order) and the other.
    comparePair(c = this.openComparison()) {
        if (c?.kind !== "toolpath") return null;
        const a = this.toolpaths.get(c.a);
        const b = this.toolpaths.get(c.b);
        if (!a || !b) return null;
        return railSide(a.railLayers(), b.railLayers()) === "a"
            ? { c, rail: a, other: b, railSide: "a", otherSide: "b" } : { c, rail: b, other: a, railSide: "b", otherSide: "a" };
    }

    // In an open toolpath comparison one rail drives both: the other side is at the rail's print height,
    // and finished once the rail is above its top. Line types and travel follow `source`; moving the other
    // side's own layer (`moved`) first moves the rail to its height.
    syncPartner(source = this.toolpath, { moved = false } = {}) {
        const pair = this.comparePair();
        if (!pair) return;
        const { rail, other } = pair;
        for (const t of [rail, other]) if (source && t !== source) t.setView({ hidden: source.view.hidden, colorBy: source.view.colorBy, travel: source.view.travel });
        if (moved && source === other) this.followHeight(other, rail);
        if (this.compareView.mode === "overlay" && other.tp.layers.length > MAX_WINDOW_LAYERS + 1) {
            const groups = overlayWindow(rail.railLayers(), rail.view.layer, rail.view.below, other.railLayers(), MAX_WINDOW_LAYERS);
            rail.setView({ below: groups.size - 1 });
        }
        const follow = followRail(rail.railLayers(), rail.view.layer, rail.view.below, other.railLayers(), MAX_WINDOW_LAYERS);
        other.setView({ layer: follow.layer, below: follow.below });
    }

    // Where the rail is, and which side has finished printing below it.
    railStatus() {
        const pair = this.comparePair();
        if (!pair) return null;
        const { rail, other, railSide: side, otherSide } = pair;
        const rows = rail.railLayers();
        const follow = followRail(rows, rail.view.layer, rail.view.below, other.railLayers(), MAX_WINDOW_LAYERS);
        const top = other.railLayers().at(-1)[0];
        return { key: rail.key, side, layer: rail.view.layer, below: rail.view.below, heightMm: round(rows[rail.view.layer][0], 4),
            finished: follow.finished ? { side: otherSide, topMm: round(top, 4), layers: other.railLayers().length } : null };
    }

    shasOf(ids) {
        return Array.isArray(ids) ? this.versions().filter((v) => ids.includes(v.id)).map((v) => v.info.source.sha256) : undefined;
    }

    openComparison() {
        return this.compareView ? this.comparisons.find((c) => c.id === this.compareView.id) ?? null : null;
    }

    // Closes the open comparison and shows the versions that were shown before it opened.
    closeCompare() {
        const before = this.compareView?.shownBefore;
        this.compareView = null;
        if (!before) return;
        const versions = this.versions();
        for (const v of versions) v.visible = before.includes(v.id);
        if (!versions.some((v) => v.visible) && versions[0]) versions[0].visible = true;
        if (this.toolpath?.view.visible) this.recallPlacement();
    }

    pruneComparisons() {
        const shas = new Set(this.versions().map((l) => l.info.source.sha256));
        this.comparisons = this.comparisons.filter((c) => (c.kind === "geometry"
            ? shas.has(c.a) && (c.b === null || shas.has(c.b))
            : this.slices.has(c.a) && this.slices.has(c.b)));
        // A replaced diff can keep the reversed ordered pair in the list,
        // but the report only describes the baseline and candidate it came with.
        for (const c of this.comparisons) {
            if (!c.diff) continue;
            const [a, b] = this.comparisonVersions(c);
            if (!this.diff || a?.role !== "baseline" || (c.b && b?.role !== "candidate")) {
                c.diff = false;
                c.report = null;
            }
        }
        if (this.compareView && !this.openComparison()) this.closeCompare();
    }

    // Adds a comparison, or returns the existing one for the same kind, A and B (summary updated).
    addComparison({ kind, a, b, by, report = null, detail = null, diff = false, summary, inputs }) {
        const existing = this.comparisons.find((c) => c.kind === kind && c.a === a && c.b === b);
        if (existing) {
            if (summary) existing.summary = summary;
            if (diff || report) existing.report = report;
            if (detail) {
                existing.detail = detail;
                existing.inputs = inputs;
            }
            if (diff) existing.diff = true;
            existing.existing = true;
            return existing;
        }
        const c = { id: `c${++this.comparisonSeq}`, kind, a, b, by, report, detail, inputs, diff, summary: summary ?? null, createdAt: new Date().toISOString() };
        this.comparisons.push(c);
        return c;
    }

    comparisonVersions(c) {
        const versions = this.versions();
        const first = versions.find((l) => l.info.source.sha256 === c.a);
        const second = versions.find((l) => l.info.source.sha256 === c.b && l !== first);
        return [first, second];
    }

    dropOverlay() {
        this.overlay?.worker?.terminate();
        for (const r of Object.values(this.overlay?.regions ?? {})) if (r.meshId) this.server.unregisterMesh(r.meshId);
        this.overlay = null;
    }

    // One pair in memory, never in the review file. Reversing the roles reuses
    // the actual regions; changing the pair discards even a late worker result.
    syncOverlay(retry = false) {
        const c = this.openComparison();
        const pair = c?.kind === "geometry" ? this.comparisonVersions(c) : [];
        if (this.overlay && (retry || !pair.includes(this.overlay.a) || !pair.includes(this.overlay.b))) this.dropOverlay();
        if (!pair[0] || !pair[1] || this.compareView.mode !== "overlay" || this.closed || this.restoring || this.overlay?.done) return;
        if (retry) {
            for (const l of pair) {
                if (l.meshIntegrity?.incomplete.some((r) => r.status === "interrupted") && !this.checks.has(l)) this.startCheck(l, true);
            }
        }
        const [a, b] = pair.sort((x, y) => x.info.source.sha256.localeCompare(y.info.source.sha256));
        const job = this.overlay ??= { a, b, status: "pending", retry };
        if (!pair.every((l) => l.analysis?.solid.volumeMm3 > 0 && !this.checks.has(l))) return;
        this.workerTail = this.workerTail.then(async () => {
            if (this.overlay !== job) return;
            const sources = [a, b].map((l) => l.exactPositions ?? this.positions.get(l.id));
            try {
                return await runWorker(job, "./overlay-worker.mjs", sources, { retry: job.retry });
            } catch (error) {
                if (this.overlay !== job) return;
                const reason = error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "Worker memory limit reached" : `Overlay failed: ${error.message}`;
                return { status: "interrupted", reason };
            }
        });
        job.done = this.workerTail.then((result) => {
            if (!result) return;
            const { status, reason, coverage, regions } = result;
            delete result.regions;
            return this.run(() => {
                if (this.overlay !== job) return;
                Object.assign(job, { status, reason, coverage });
                if (regions) {
                    job.regions = {};
                    for (const [role, { positions, volumeMm3 }] of Object.entries(regions)) {
                        const meshId = positions.length ? this.server.registerMesh(positions) : null;
                        job.regions[role] = { meshId, triangles: positions.length / 9, volumeMm3 };
                    }
                }
                this.changed();
            });
        });
    }

    materialStatus(c, meshes = false) {
        const pair = this.comparisonVersions(c);
        if (!pair[1]) return { status: "unavailable", reason: "Candidate not loaded" };
        for (const l of pair) {
            if (!l?.meshIntegrity || this.checks.has(l) || l.meshIntegrity.incomplete.some((r) => r.status === "pending")) return { status: "pending" };
            const stopped = l.meshIntegrity.incomplete.find((r) => r.status === "interrupted");
            if (stopped) return { status: "interrupted", reason: `${l.label}: ${stopped.reason}` };
            if (!l.analysis.solid.volumeMm3) return { status: "unavailable", reason: `${l.label}: ${l.meshIntegrity.volumeReason}` };
        }
        const job = this.overlay;
        if (!job) return { status: "pending" };
        const { status, reason, coverage } = job;
        if (!job.regions) return { status, reason, coverage };
        const region = ({ meshId, triangles, volumeMm3 }) => ({
            triangles, volumeMm3, ...(meshes && meshId && { meshUrl: `mesh/${meshId}` }),
        });
        const { a, b, both } = job.regions;
        const reversed = job.a !== pair[0];
        return { status, coverage, a: region(reversed ? b : a), b: region(reversed ? a : b), both: region(both) };
    }

    // Worker results join the scene queue, so callers wait outside it.
    async waitForOverlay(id) {
        const c = await this.run(() => this.openComparison());
        if (c?.kind !== "geometry" || this.compareView?.mode !== "overlay" || (id && c.id !== id)) return;
        await Promise.all(this.comparisonVersions(c).map((l) => this.checks.get(l)?.done));
        if (c !== this.openComparison()) return;
        await this.overlay?.done;
        if (c === this.openComparison() && this.compareView.mode === "overlay") return this.materialStatus(c);
    }

    // What status and the panel see: A and B as version ids (geometry) or slice keys (toolpath).
    publicComparison(c, meshes = false) {
        const [first, second] = c.kind === "geometry" ? this.comparisonVersions(c) : [];
        const side = (ref, v) => {
            if (ref === null) return { id: null, label: "diff report" };
            if (c.kind === "geometry") {
                return { id: v?.id ?? null, label: v?.label ?? ref.slice(0, 12), volumeMm3: v?.volume ?? null };
            }
            return { id: ref, label: this.slices.get(ref)?.label ?? ref };
        };
        const a = side(c.a, first);
        const b = side(c.b, second);
        const out = { id: c.id, kind: c.kind, a: a.id, b: b.id, labels: { a: a.label, b: b.label }, subject: this.comparisonRef(c), by: c.by, report: c.report,
            summary: c.summary ?? undefined, open: this.compareView?.id === c.id, diff: c.diff || undefined };
        if (first?.analysis && second?.analysis) {
            const valid = Number.isFinite(a.volumeMm3) && Number.isFinite(b.volumeMm3);
            out.volumesMm3 = { a: a.volumeMm3, b: b.volumeMm3, delta: valid ? round(b.volumeMm3 - a.volumeMm3, 3) : null,
                reasonA: first.meshIntegrity.volumeReason, reasonB: second.meshIntegrity.volumeReason, source: "computed from the STL meshes" };
            out.findingChanges = compareAnalysis(first.analysis, second.analysis, !frameWarning(first, second));
        }
        if (c.kind === "geometry") {
            out.sides = { a: { version: a.label, sha256: c.a }, b: { version: b.label, sha256: c.b } };
            out.changedInputs = c.b ? ["geometry"] : [];
            out.unknownInputs = c.b ? [] : ["geometry"];
            if (out.open && this.compareView.mode === "overlay") out.material = this.materialStatus(c, meshes);
        }
        if (c.detail) out.detail = c.detail;
        if (c.kind === "toolpath") {
            const stale = ["a", "b"].some((side) => {
                const binding = c.detail?.bindings?.[side], t = this.toolpaths.get(c[side]);
                const entry = this.slices.get(c[side]);
                const job = t?.jobSha256 ?? entry?.jobSha256;
                return entry?.stale || (binding && ((job && binding.job !== job) || (t && binding.gcode !== t.source.sha256)));
            });
            if (stale) out.detail = { unavailable: "Toolpath changed since comparison. Compare the saved toolpaths again." };
            const x = this.slices.get(c.a), y = this.slices.get(c.b);
            const fallback = (entry, label, model) => entry?.inputs ?? { version: model?.label?.split(/[\\/]/).pop(), sha256: model?.sha256, label };
            const sides = { a: fallback(x, a.label, out.detail?.models?.a), b: fallback(y, b.label, out.detail?.models?.b) };
            if (out.detail?.origin === "re-slice") {
                out.sides = { a: sides.a, b: { ...sides.b, version: sides.a.version, sha256: sides.a.sha256, label: "Re-slice" } };
                out.changedInputs = out.detail.changes.length ? ["effective settings"] : [];
                out.unknownInputs = [];
                out.changeLabel = out.changedInputs.length ? "Re-slice · Effective settings" : "Re-slice";
            } else if (out.detail?.comparability) {
                Object.assign(out, c.inputs ?? restoredInputs(sides, out.detail));
            } else {
                Object.assign(out, { sides, changedInputs: [], unknownInputs: ["comparison inputs"] });
            }
            if (out.sides && !stale) {
                const regionIds = this.regionIndex().byKey;
                const named = (side, entry) => {
                    const profileId = entry?.profile?.profileId;
                    const name = this.savedProfiles.get(profileId)?.name;
                    const regionId = entry && regionIds.get(entry.key);
                    const regionName = regionId && this.savedRegions.get(regionId)?.name;
                    return { ...side, ...(profileId && { profileId, ...(name && { profile: name }) }),
                        ...(regionId && { regionId, ...(regionName && { regionName }) }) };
                };
                out.sides = { a: named(out.sides.a, x), b: named(out.sides.b, y) };
            }
            if (!stale && x?.analysis && y?.analysis) {
                const placed = JSON.stringify(x.analysis.placement) === JSON.stringify(y.analysis.placement);
                const parent = Boolean(this.sliceParent(x) && this.sliceParent(x) === this.sliceParent(y) && placed);
                // Extrusion coverage also matches across revisions the comparison itself marks design-controlled.
                const { detail } = out;
                const revision = placed && detail?.designControlled === true && detail.checks?.find((k) => k.name === "placement")?.status === "same" &&
                    detail.models?.a?.sha256 === x.analysis.modelHash && detail.models?.b?.sha256 === y.analysis.modelHash;
                out.findingChanges = compareAnalysis(x.analysis, y.analysis, { parent, bed: parent || Boolean(revision) });
            }
        }
        if (out.open && c.kind === "toolpath") {
            const at = (key) => this.toolpaths.get(key)?.view.layer ?? null;
            out.layers = { a: at(c.a), b: at(c.b) };
            const rail = this.railStatus();
            if (rail) out.rail = { side: rail.side, heightMm: rail.heightMm, finished: rail.finished };
            if (out.detail?.layers?.compared && Number.isInteger(out.layers.a) && out.layers.a === out.layers.b) {
                out.currentLayer = currentLayerDelta(this.toolpaths.get(c.a).tp, this.toolpaths.get(c.b).tp, out.layers.a, out.detail.layers);
            }
        }
        if (c.diff && this.diff) out.diffReport = this.diff;
        return out;
    }

    // compare { op: add | remove | show | exit }.
    async compare(input, by = "agent", workingDirectory) {
        const op = input.op;
        if (op === "remove") return this.remove({ id: input.id }, by);
        if (op === "exit") {
            this.closeCompare();
            this.changed();
            await this.persistScene();
            return { open: null };
        }
        if (op === "show") {
            const c = this.comparisons.find((x) => x.id === input.id);
            if (!c) throw new CanvasError("not_found", `No comparison ${JSON.stringify(input.id)}. Comparisons: ${this.comparisons.map((x) => x.id).join(", ") || "none"}`);
            if (input.retry) {
                if (c !== this.openComparison() || this.publicComparison(c).material?.status !== "interrupted") {
                    throw new CanvasError("input_invalid", "Select an interrupted geometry Overlay to retry.");
                }
                this.syncOverlay(true);
                this.changed();
                return this.publicComparison(c);
            }
            await this.openCompare(c, input);
            return this.publicComparison(c);
        }
        if (op !== "add") throw new CanvasError("input_invalid", "op must be add, remove, show or exit");
        if (!COMPARE_KINDS.includes(input.kind)) throw new CanvasError("input_invalid", "kind must be toolpath or geometry");
        if (input.a === undefined || input.b === undefined) throw new CanvasError("input_invalid", "Give a and b");
        const summary = cleanSummary(input.summary);
        let c;
        if (input.kind === "geometry") {
            const pick = (ref) => {
                const found = this.versions().filter((l) => l.id === ref || l.label === ref);
                if (found.length !== 1) {
                    throw new CanvasError(found.length ? "ambiguous" : "not_found",
                        `${JSON.stringify(ref)} is not ${found.length ? "a unique" : "a"} version. Versions: ${this.versions().map((l) => `${l.label} (id ${l.id})`).join("; ") || "none"}`);
                }
                return found[0].info.source.sha256;
            };
            const [a, b] = [pick(input.a), pick(input.b)];
            if (a === b) throw new CanvasError("invalid_input", "A and B are the same model content; pick two different versions");
            c = this.addComparison({ kind: "geometry", a, b, by, summary });
        } else {
            const a = await this.resolveSlice(input.a, workingDirectory);
            const b = await this.resolveSlice(input.b, workingDirectory);
            if (a === b) throw new CanvasError("invalid_input", "A and B are the same toolpath");
            const existing = this.comparisons.find((x) => x.kind === "toolpath" && x.a === a && x.b === b);
            let report = existing?.report ?? null;
            let detail = existing?.detail ?? null;
            let inputs = existing?.inputs;
            if (!existing || (detail?.bindings && this.publicComparison(existing).detail.unavailable)) {
                ({ report, detail, inputs } = await this.runSliceCompare(a, b));
            }
            c = this.addComparison({ kind: "toolpath", a, b, by, report, detail, summary, inputs });
        }
        if (input.show) await this.openCompare(c, input);
        else {
            if (c.kind === "toolpath") await this.checkPair(c);
            this.changed();
            await this.persistScene();
        }
        const out = this.publicComparison(c);
        return c.existing ? { ...out, existing: true } : out;
    }

    // The compare_slices computation for two listed slices. A slice without a job folder (plain G-code)
    // has no settings or estimates to compare, so the comparison is visual only.
    async runSliceCompare(a, b) {
        const dir = (key) => this.slices.get(key)?.dir ?? null;
        if (!dir(a) || !dir(b)) return { report: null, detail: { unavailable: "One of the two is plain G-code without a job folder, so only the toolpaths can be compared" } };
        try {
            const result = await compareSlices({ baseline: { sliceDir: dir(a) }, candidate: { sliceDir: dir(b) } }, { workspace: this.workspacePath, checkout: null });
            return { report: result.report?.path ?? null, detail: compareDetail(result), inputs: inputSummary(result) };
        } catch (error) {
            return { report: null, detail: { unavailable: boundedData(String(error?.message ?? error)) } };
        }
    }

    // Register evidence without changing the visible pair, rail, camera or selection.
    async registerReplay({ report, dir, outDir, sliceId, transform }) {
        if (this.closed || !report.aligned || !report.differences?.standalone.parsed || !report.roundTrip?.gcode) return;
        if (!transform) throw new CanvasError("view_unavailable", "No verified bed-to-model transform");
        const reviewed = await readSliceFolder(dir);
        if (reviewed.jobSha256 !== report.slice.jobSha256 || reviewed.sha256 !== report.slice.gcodeSha256) {
            throw new CanvasError("slice_mismatch", "The reviewed toolpath changed during export");
        }
        const input = reviewed.job.inputs.find((i) => i.role === "model");
        if (!this.sliceParent({ parentSha: input.sha256, sourceKey: input.sourceKey, sourcePath: input.path })) {
            throw new CanvasError("view_unavailable", "The reviewed model and placement are not loaded");
        }
        const known = [...this.slices.values()].find((e) => e.dir === dir);
        const a = known?.key ?? (sliceId ? `slice:${sliceId}` : `reviewed:${reviewed.jobSha256}`);
        const inputHash = replayIdentity(report, a, transform);
        const b = `replay:${inputHash}`;
        if (this.dismissedSlices.has(a) || this.dismissedSlices.has(b)) return;
        // Removing the pair leaves B in Slices. Don't recreate a comparison the user dismissed.
        if (this.slices.has(b) && !this.comparisons.some((c) => c.a === a && c.b === b)) return;
        const label = "Re-slice";
        const incoming = [a, b];
        try {
            if (!this.slices.has(a)) {
                await this.loadGcode(sliceId ? { slice: sliceId } : { sliceDir: dir, reviewedJob: reviewed.jobSha256 },
                    this.workingDirectory, { activate: false, incoming, expectedKey: a });
            }
            const left = await this.ensureSlice(a, incoming);
            if (left.jobSha256 !== reviewed.jobSha256 || left.source.sha256 !== reviewed.sha256) {
                throw new CanvasError("slice_mismatch", "The loaded toolpath is not the reviewed job");
            }
            const detail = replayDetail(report, inputHash, transform);
            const spec = { file: path.join(outDir, report.roundTrip.gcode.file), label, transform,
                replay: { inputHash, sha256: report.roundTrip.gcode.sha256, totals: detail.totals } };
            if (!this.toolpaths.has(b)) await this.loadGcode(spec, this.workingDirectory, { activate: false, incoming, expectedKey: b });
            else this.slices.get(b).spec = spec;
            const right = await this.ensureSlice(b, incoming);
            const c = this.addComparison({ kind: "toolpath", a, b, by: "agent", detail,
                report: path.relative(this.workspacePath, path.join(outDir, "export.json")),
                summary: `Standalone re-slice · Extrusion ${detail.differences.status.replace("_", " ")}` });
            const result = replayFindings(c, left, right, report.differences.standalone.extrusion);
            this.doc.recordAnalysis(result, this.toolpathName(this.slices.get(a)), (item) => replayView(this, c, left, right, item));
            await this.saveSession();
            this.changed();
            await this.persistScene();
            if (this.saveError || this.sceneSaveError) throw new CanvasError("save_failed", this.saveError ?? this.sceneSaveError);
            return { id: c.id, label: `${left.label} vs ${label}` };
        } finally {
            this.evictToolpaths();
        }
    }

    // Two revisions can produce byte-identical G-code. Keep folder jobs distinct but
    // reuse a pre-existing scene's shorter key when it already identifies this folder.
    gcodeKey(sha, digest, jobSha256, dir) {
        const key = `gcode:${sha.slice(0, 12)}` + (digest ? `:${digest.slice(0, 12)}` : "");
        return !jobSha256 || this.slices.get(key)?.dir === dir ? key : `${key}:${jobSha256.slice(0, 12)}`;
    }

    // compare_slices registers its result as a toolpath comparison (de-duplicated by A and B).
    async registerSliceCompare(input, result, workingDirectory, { show = false, summary } = {}) {
        const key = async (ref, side) => {
            const spec = typeof ref === "string" ? { sliceId: ref } : ref;
            if (typeof spec?.sliceId === "string" && this.workspacePath) {
                const k = `slice:${spec.sliceId}`;
                if (!this.slices.has(k)) this.slices.set(k, { key: k, sliceId: spec.sliceId, label: side.sliceId ?? spec.sliceId,
                    dir: path.join(this.workspacePath, "files", "print-review", "slices", spec.sliceId), spec: { slice: spec.sliceId },
                    parentSha: side.models?.[0]?.sha256 ?? null });
                return k;
            }
            const sha = side.gcode?.sha256;
            if (typeof sha !== "string") return null;
            const root = await this.checkout(input.checkout, workingDirectory);
            const { full } = await resolveFile(spec.sliceDir, root, "Job folder");
            const k = this.gcodeKey(sha, side.modifierDigest, side.jobSha256, full);
            if (!this.slices.has(k)) {
                this.slices.set(k, { key: k, sliceId: side.sliceId ?? null, label: side.sliceId ?? spec.sliceDir, dir: full,
                    spec: { sliceDir: spec.sliceDir, ...(root ? { checkout: root } : {}) }, parentSha: side.models?.[0]?.sha256 ?? null });
            }
            return k;
        };
        const a = await key(input.baseline, result.baseline ?? {});
        const b = await key(input.candidate, result.candidate ?? {});
        if (!a || !b || a === b) return null;
        for (const [key, side] of [[a, result.baseline], [b, result.candidate]]) {
            const entry = this.slices.get(key);
            const header = await jobHeader(entry.dir);
            if (input.share && (header?.jobSha256 !== side.jobSha256 || entry.stale ||
                (entry.jobSha256 && entry.jobSha256 !== side.jobSha256))) {
                throw new CanvasError("slice_mismatch", "The selected job changed before sharing");
            }
            if (header && header.jobSha256 === side.jobSha256) {
                Object.assign(entry, { profile: profileFromJob(header.job), jobSha256: header.jobSha256,
                    gcodeSha256: side.gcode?.sha256, localModifier: boundedData(header.job.modifiers?.[0]) });
            }
        }
        this.slices.get(a).inputs = result.sides.a;
        this.slices.get(b).inputs = result.sides.b;
        const existing = input.share && this.comparisons.find((c) => c.kind === "toolpath" && c.a === a && c.b === b);
        const c = this.addComparison({ kind: "toolpath", a, b, by: "agent", report: result.report?.path ?? null, detail: compareDetail(result),
            inputs: inputSummary(result), summary: existing ? undefined : cleanSummary(summary) });
        if (show) await this.openCompare(c, {});
        else {
            await this.checkPair(c);
            this.changed();
            await this.persistScene();
        }
        return c.id;
    }

    async checkPair(c) {
        for (const key of [c.a, c.b]) {
            if (this.sliceParent(this.slices.get(key))) await this.ensureSlice(key);
        }
    }

    async sliceChanges(id) {
        const c = this.comparisons.find((item) => item.id === id);
        if (!c) return;
        await Promise.all([c.a, c.b].map((key) => this.slices.get(key)?.check?.done));
        return this.publicComparison(c).findingChanges;
    }

    async openCompare(c, { mode, showing } = {}) {
        if (mode !== undefined && !COMPARE_MODES.includes(mode)) throw new CanvasError("input_invalid", "mode must be flip, overlay or side");
        if (showing !== undefined && !["a", "b"].includes(showing)) throw new CanvasError("input_invalid", "showing must be a or b");
        const same = this.compareView?.id === c.id ? this.compareView : null;
        const view = { id: c.id, mode: mode ?? same?.mode ?? (c.kind === "geometry" ? "overlay" : "flip"), showing: showing ?? same?.showing ?? "b",
            // Which versions were shown before the comparison opened; closing it shows them again.
            shownBefore: this.compareView ? this.compareView.shownBefore : this.versions().filter((v) => v.visible).map((v) => v.id) };
        if (c.kind === "toolpath") {
            const before = this.comparePair()?.rail ?? this.toolpath;
            // Protect both pairs until the new one is complete. A failed read leaves the old driver intact.
            const incoming = [c.a, c.b];
            let ta, tb;
            try {
                ta = await this.ensureSlice(c.a, incoming);
                tb = await this.ensureSlice(c.b, incoming);
            } catch (error) {
                this.evictToolpaths();
                throw error;
            }
            // Each side is drawn as printed, so two orientations open side by side rather than flipping in place.
            if (mode === undefined && !same && orientationDiffers(ta, tb)) view.mode = "side";
            // Flip shows the chosen side; A is the main viewport in the other modes.
            this.shownSlice = view.mode === "flip" ? c[view.showing] : c.a;
            const driver = this.toolpath;
            driver.setView({ visible: true });
            // The solid model would hide both toolpaths, so opening one hides it until the comparison closes.
            if (!same) for (const v of this.versions()) v.visible = false;
            this.compareView = view;
            if (same) {
                // Switching the mode or the side on screen keeps the rail where it is.
                this.syncPartner(null);
            } else {
                // Transfer the height directly to the rail, never through a shorter displayed side.
                const { rail } = this.comparePair();
                if (before && before !== rail) this.followHeight(before, rail);
                this.syncPartner(rail);
            }
            // Like a geometry overlay, a toolpath overlay opens on everything up to the current height;
            // the lower handle narrows it, and a restored review keeps its saved window.
            if (view.mode === "overlay" && same?.mode !== "overlay" && !this.restoring) {
                const { rail } = this.comparePair();
                rail.setView({ below: Math.min(rail.view.layer, MAX_WINDOW_LAYERS) });
                this.syncPartner(null);
            }
            this.sceneSpec = { ...this.sceneSpec, gcode: this.slices.get(this.shownSlice).spec };
        } else {
            for (const v of this.versions()) if (v.info.source.sha256 === c.a || v.info.source.sha256 === c.b) v.visible = true;
        }
        this.compareView = view;
        this.evictToolpaths();
        this.changed();
        await this.persistScene();
    }

    // remove { id }: a version, placement, other model, toolpath or comparison. Comparisons that use a removed
    // version or slice go with it; findings on a removed comparison move to the model.
    async remove({ id }, by = "agent") {
        if (typeof id !== "string" || !id) throw new CanvasError("input_invalid", "id must be a version, placement, model, toolpath or comparison id");
        const removed = [];
        const undo = { layers: [], slices: [], comparisons: [], findings: [], compareView: this.compareView, shownSlice: this.shownSlice, diff: this.diff, sceneSpec: this.sceneSpec,
            placedVersion: this.placedVersion, shownVersions: this.versions().filter((v) => v.visible).map((v) => v.id),
            toolpathView: this.toolpath?.view, rail: this.railRecord() };
        const dropComparisons = (test) => {
            for (const c of this.comparisons.filter(test)) {
                undo.comparisons.push(c);
                removed.push(c.id);
                // Keep the opening evidence of discussions and any other pair with the same local ID.
                const pair = comparisonSubject(c);
                for (const a of this.doc.annotations.filter((x) => x.comparisonId === c.id)) {
                    const own = sameSubject(subjectOf(a, this.subjectContext()), pair);
                    undo.findings.push({ id: a.id, comparisonId: c.id, subject: a.subject, view: a.view });
                    a.comparisonId = null;
                    if (!own || a.replies?.length || a.decision) continue;
                    a.subject = { type: "modelSet", reviewKey: this.doc.key };
                    if (a.view?.compare) {
                        const toolpath = a.view.toolpath && this.slices.has(a.view.toolpath.key) ? a.view.toolpath : null;
                        a.view = { ...a.view, compare: null, partner: null, toolpath };
                    }
                }
                if (c.diff) {
                    for (const l of this.layers.filter((x) => x.group === "diff")) undo.layers.push(this.takeLayer(l));
                    this.diff = null;
                    // Baseline and candidate stay as versions, so the scene is rebuilt from them, not the diff.
                    const d = this.sceneSpec.diff;
                    if (d) {
                        this.sceneSpec = { ...this.sceneSpec, diff: null, loads: [{ files: [d.baseline], checkout: d.checkout },
                            ...(d.candidate ? [{ files: [d.candidate], checkout: d.checkout, version: true }] : []),
                            ...this.sceneSpec.loads.map((load) => ({ ...load, version: true }))] };
                    }
                }
            }
            this.comparisons = this.comparisons.filter((c) => !test(c));
        };
        const comparison = this.comparisons.find((c) => c.id === id);
        const layer = this.layers.find((l) => l.id === id && l.group !== "diff");
        const owners = this.versions().filter((v) => v.poses.items.has(id));
        const sliceKey = this.slices.has(id) ? id : [...this.toolpaths].find(([, t]) => t.id === id)?.[0];
        if (comparison) {
            dropComparisons((c) => c.id === id);
        } else if (owners.length) {
            if (owners[0].poses.upright.id === id) throw new CanvasError("input_invalid", "The default Upright placement cannot be removed");
            // A slice may have finished since the panel last listed this placement.
            await this.refreshCatalogue();
            if ([...this.slices.values()].some((s) => s.placementId === id)) {
                this.changed();
                throw new CanvasError("input_invalid", "Remove its toolpaths first");
            }
            undo.placements = owners.map(({ poses }) => {
                const item = poses.items.get(id);
                const active = poses.active === item;
                poses.items.delete(id);
                if (active) poses.select(poses.upright);
                return { poses, item, active };
            });
            this.doc.setPlacementRemoved(id, true);
            removed.push(id);
        } else if (layer) {
            if (layer === this.versions()[0]) {
                throw new CanvasError("input_invalid", "The base version cannot be removed; load another model to replace it");
            }
            // Regions belong to the Model: keep those only this Version's results define before it goes.
            for (const r of this.regionIndex().list) {
                if (!r.saved && r.jobs.every((e) => this.sliceMatch(e).layer === layer)) await this.keepRegion(r.regionId);
            }
            undo.layers.push(this.takeLayer(layer));
            this.dropSpec(layer);
            removed.push(layer.id);
            const sha = layer.info.source.sha256;
            if (!this.versions().some((l) => l.info.source.sha256 === sha)) dropComparisons((c) => c.kind === "geometry" && (c.a === sha || c.b === sha));
            if (layer.group === "version" && !this.versions().some((l) => l.visible)) this.versions()[0].visible = true;
        } else if (sliceKey) {
            const entry = this.slices.get(sliceKey);
            if (entry.check) {
                entry.check.worker?.terminate();
                entry.check = null;
                entry.analysis = null;
            }
            undo.slices.push(entry);
            const t = this.toolpaths.get(sliceKey);
            if (t) {
                this.server.unregisterToolpath(t.id);
                this.toolpaths.delete(sliceKey);
            }
            this.slices.delete(sliceKey);
            if (entry.found || entry.spec?.slice || entry.spec?.replay) this.dismissedSlices.add(sliceKey);
            removed.push(sliceKey);
            if (this.shownSlice === sliceKey) this.shownSlice = null;
            dropComparisons((c) => c.kind === "toolpath" && (c.a === sliceKey || c.b === sliceKey));
        } else {
            throw new CanvasError("not_found", `No version, placement, model, toolpath or comparison ${JSON.stringify(id)}`);
        }
        if (this.compareView && !this.openComparison()) this.closeCompare();
        if (!this.toolpath) this.sceneSpec = { ...this.sceneSpec, gcode: null };
        if (layer && layer.id === this.placedVersion) {
            this.placedVersion = this.currentVersion()?.id;
            this.toolpath?.setView({ visible: false });
        }
        this.lastRemoved = undo;
        this.changed();
        await this.persistScene();
        await this.saveSession();
        return { removed, movedFindings: undo.findings.length, by };
    }

    // Takes a layer out of the scene, keeping what an undo needs to put it back.
    takeLayer(layer) {
        this.cancelCheck(layer);
        for (const entry of this.slices.values()) {
            if (entry.check && this.sliceParent(entry) === layer) {
                entry.check.worker?.terminate();
                entry.check = null;
                entry.analysis = null;
            }
        }
        const index = this.layers.indexOf(layer);
        const mesh = this.positions.get(layer.id);
        this.server.unregisterMesh(layer.meshId);
        this.layers.splice(index, 1);
        this.positions.delete(layer.id);
        this.indexes.delete(layer.id);
        return { layer, mesh, index };
    }

    // The panel's Undo for the last removal.
    async undoRemove() {
        const undo = this.lastRemoved;
        if (!undo) throw new Error("Nothing to undo");
        this.lastRemoved = null;
        if (undo.placements) {
            for (const { poses, item, active } of undo.placements) {
                this.doc.setPlacementRemoved(item.id, false);
                if (poses.items.has(item.id)) continue;
                poses.items.set(item.id, item);
                const showingSlice = this.toolpath?.view.visible && this.currentVersion()?.poses === poses;
                if (active && poses.active === poses.upright && !showingSlice) poses.select(item);
            }
        } else {
            await this.restoreRemovedObjects(undo);
        }
        this.changed();
        await this.persistScene();
        await this.saveSession();
        return { restored: true };
    }

    async restoreRemovedObjects(undo) {
        for (const { layer, mesh, index } of undo.layers.sort((x, y) => x.index - y.index)) {
            layer.meshId = this.server.registerMesh(mesh);
            this.positions.set(layer.id, mesh);
            this.layers.splice(Math.min(index, this.layers.length), 0, layer);
        }
        await this.checkLayers(undo.layers.map(({ layer }) => layer).filter((l) => l.meshIntegrity?.incomplete.some((r) => r.status === "pending")));
        for (const t of this.toolpaths.values()) {
            if (undo.layers.some(({ layer }) => this.sliceParent(this.slices.get(t.key)) === layer)) this.startSurvival(t);
        }
        for (const entry of undo.slices) {
            this.slices.set(entry.key, entry);
            this.dismissedSlices.delete(entry.key);
        }
        for (const c of undo.comparisons) if (!this.comparisons.includes(c)) this.comparisons.push(c);
        for (const f of undo.findings) {
            const a = this.doc.annotations.find((x) => x.id === f.id);
            if (!a) continue;
            a.comparisonId = f.comparisonId;
            if (f.subject) a.subject = f.subject;
            else delete a.subject;
            a.view = f.view;
        }
        if (undo.diff) this.diff = undo.diff;
        const reopen = undo.comparisons.find((c) => c.id === undo.compareView?.id);
        if (undo.layers.length || reopen) {
            this.placedVersion = undo.placedVersion;
            for (const v of this.versions()) v.visible = undo.shownVersions.includes(v.id);
        }
        this.sceneSpec = { ...undo.sceneSpec, gcode: this.sceneSpec.gcode };
        if (reopen?.kind === "toolpath") {
            // Either side may have left the parsed cache, not just the one that was showing.
            await this.openCompare(reopen, undo.compareView);
            const { rail, other } = this.comparePair();
            if (rail.key === undo.rail?.key) {
                this.toolpath.setView(undo.toolpathView);
                rail.setView({ layer: undo.rail.layer, below: undo.rail.below, hiddenFilaments: undo.rail.hiddenFilaments });
                other.setView({ hiddenFilaments: undo.rail.otherHiddenFilaments });
                this.syncPartner();
            }
        } else if (undo.shownSlice && (!this.shownSlice || this.shownSlice === undo.shownSlice)) {
            const t = await this.ensureSlice(undo.shownSlice);
            t.setView(undo.toolpathView);
            this.shownSlice = undo.shownSlice;
            this.sceneSpec.gcode = this.slices.get(this.shownSlice).spec;
            if (t.view.visible && !undo.compareView) this.recallPlacement();
            this.evictToolpaths();
        }
        if (reopen) this.compareView = undo.compareView;
    }

    sectionReport(detail = false) {
        const bounds = this.sceneBounds();
        const { enabled, axis, position, keep, plane } = this.section;
        if (!bounds || position === null) return { enabled: false, layerLink: this.layerLink() };
        const k = AXES[axis];
        const [lo, hi] = plane?.range ?? [bounds.min[k], bounds.max[k]];
        const models = detail ? this.measureModels() : null;
        return {
            enabled,
            on: enabled,
            axis,
            keep,
            position: round(position),
            ...(axis === "z" ? { height: round(position - lo) } : {}),
            ...(plane ? { frame: "bed", plane: { normal: plane.normal, offset: plane.offset, bedZMm: round(position) } } : {}),
            positionMm: round(position),
            heightAboveLowestPointMm: round(position - lo),
            fraction: round((position - lo) / (hi - lo || 1), 4),
            loadedRangeMm: [round(lo), round(hi)],
            layerLink: this.layerLink(),
            layers: this.layers.map((layer) => ({
                label: layer.label,
                role: layer.role,
                visible: layer.visible,
                cut: layer.cut,
                ...sectionStats(this.positions.get(layer.id), axis, position, plane),
                ...(models ? { measurement: sectionDetail(models.find((m) => m.id === layer.id), axis, position, this.frame(), plane) } : {}),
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
            scene: this.recordScene(),
            section: { ...this.section, layerUnlinked: this.layerUnlinked },
            camera: this.view.preset,
            pose: this.view.camera,
            translucent: this.view.translucent,
            navigation: this.navigation,
            history: this.history,
            pathReview: !this.layers.length ? this.doc.models[0] : undefined,
            layers: this.layers.map((layer) => ({ label: layer.label, role: layer.role, group: layer.group, visible: layer.visible,
                cut: layer.cut, sha256: layer.info.source.sha256, sourceKey: layer.sourceKey, modelColor: layer.modelColor })),
            toolpath: this.toolpath ? { ...this.toolpath.view, sha256: this.toolpath.source.sha256 } : undefined,
            placements: this.placementRecords(),
            placedSource: this.currentVersion()?.poses.source,
            slices: [...this.slices.values()].filter((e) => !e.found).map(({ key, label, sliceId, engine, createdAt, dir, spec, parentSha, sourceKey, sourcePath, placement, gcodeSha256, jobSha256 }) =>
                ({ key, label, sliceId, engine, createdAt, dir, spec, parentSha, sourceKey, sourcePath, placement, gcodeSha256, jobSha256 })),
            shownSlice: this.shownSlice,
            discoveredBindings: [...this.slices.values()].filter((e) => e.found).map(({ key, gcodeSha256, jobSha256 }) =>
                ({ key, gcodeSha256, jobSha256 })),
            modifierChoices: [...this.slices.values()].filter((e) => e.modifierChoice).map((e) => ({ key: e.key, ...e.modifierChoice })),
            dismissedSlices: [...this.dismissedSlices],
            comparisons: this.comparisons.map(({ existing: _existing, inputs: _inputs, ...c }) => c),
            // Version ids are made at load, so the versions to show again on exit are kept by content.
            compare: this.compareView ? { ...this.compareView, shownBefore: undefined, shownBeforeSha: this.shasOf(this.compareView.shownBefore), rail: this.railRecord() } : null,
            reviewKey: this.doc.key ?? undefined,
            modelKey: this.modelKey ?? undefined,
            updatedAt: new Date().toISOString(),
        };
    }

    // The rail's position, which the shown side can't hold once it has finished printing below it.
    railRecord() {
        const pair = this.comparePair();
        if (!pair) return;
        const { rail, other } = pair;
        return { key: rail.key, layer: rail.view.layer, below: rail.view.below,
            hiddenFilaments: rail.view.hiddenFilaments, otherHiddenFilaments: other.view.hiddenFilaments };
    }

    // The record's scene: the loads and diff that rebuild the models, and the shown toolpath's G-code.
    recordScene() {
        return { ...this.sceneSpec, gcode: this.toolpath ? this.sceneSpec.gcode ?? null : null };
    }

    // Removing a model takes its file out of the loads that rebuild the scene.
    dropSpec(layer) {
        const key = JSON.stringify(layer.spec);
        let done = false;
        const loads = this.sceneSpec.loads.map((load) => ({ ...load, files: load.files.filter((f) => {
            if (done || JSON.stringify(f) !== key) return true;
            done = true;
            return false;
        }) })).filter((load) => load.files.length);
        this.sceneSpec = { ...this.sceneSpec, loads };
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
        const steps = (scene.diff ? 1 : 0) + (scene.loads?.length ?? 0) + (scene.gcode ? 1 : 0);
        this.restore = { from: "canvas record", savedAt: record.updatedAt ?? null, status: "restoring" };
        if (!steps) {
            this.restore.status = "no models were loaded";
            return this.restore;
        }
        // The record is only rewritten once the whole scene is back, so a failed restore keeps it.
        this.restoring = true;
        try {
            // Loading a version discovers its slices and creates their placements immediately.
            for (const key of Array.isArray(record.dismissedSlices) ? record.dismissedSlices : []) if (typeof key === "string") this.dismissedSlices.add(key);
            if (scene.diff) await this.diffScene(scene.diff, workingDirectory);
            for (const [i, load] of (scene.loads ?? []).entries()) {
                await this.load({ files: load.files, checkout: load.checkout, replace: i === 0 && !scene.diff, version: Boolean(load.version || scene.diff) }, workingDirectory);
            }
            for (const entry of Array.isArray(record.slices) ? record.slices : []) {
                if (typeof entry?.key === "string" && entry.spec && typeof entry.spec === "object" && !this.slices.has(entry.key) && !this.dismissedSlices.has(entry.key)) {
                    this.associatePlacement(entry);
                    const header = typeof entry.dir === "string" && await jobHeader(entry.dir);
                    this.slices.set(entry.key, { ...entry, ...(header?.job && { inputs: sliceInputs(header.job), jobSha256: header.jobSha256,
                        gcodeSha256: header.job.gcode?.sha256, profile: profileFromJob(header.job), localModifier: boundedData(header.job.modifiers?.[0]) }) });
                }
            }
            this.restorePlacements(record.placements);
            // Scenes saved before Regions take the key derived from the base Version on their next write.
            if (this.versions().length && MODEL_KEY.test(record.modelKey ?? "")) this.modelKey = record.modelKey;
            if (!this.layers.length && record.pathReview?.role === "toolpath") await this.doc.open([record.pathReview]);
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
            const before = record.layers?.find((l) => l.sourceKey === layer.sourceKey) ?? saved.get(`${layer.role}:${layer.label}`);
            if (!before) continue;
            if (typeof before.visible === "boolean") layer.visible = before.visible;
            if (typeof before.cut === "boolean") layer.cut = before.cut;
            if (before.sourceKey === layer.sourceKey && before.modelColor && !this.doc.modelColors.has(layer.sourceKey)) assignColor(layer, 0, before.modelColor);
            if (before.sha256 && before.sha256 !== layer.info.source.sha256) changedModels.push(layer.label);
        }
        this.placedVersion = (this.versions().find((v) => v.poses.source === record.placedSource) ?? this.versions().find((v) => v.visible))?.id;
        const bounds = this.sceneBounds();
        const section = record.section;
        if (bounds && section && Object.hasOwn(AXES, section.axis) && ["below", "above"].includes(section.keep)
            && (section.position === null || Number.isFinite(section.position))) {
            this.section = { enabled: Boolean(section.enabled), axis: section.axis, keep: section.keep, position: section.position };
            this.layerUnlinked = section.layerUnlinked === true;
            // Older unplaced Z cuts were stored in native coordinates.
            if (!record.placements && !section.plane && section.axis === "z" && section.position !== null) this.section.position -= bounds.min[2];
        }
        if (CAMERAS.includes(record.camera)) this.view = { preset: record.camera, version: this.view.version + 1, translucent: record.translucent === true };
        if (this.toolpath && record.toolpath && typeof record.toolpath === "object") {
            const { layer, below, hidden, colorBy, hiddenFilaments, travel, visible } = record.toolpath;
            try {
                this.toolpath.setView({ layer, below, hidden, colorBy, hiddenFilaments, travel, visible });
            } catch {
                // A view the restored G-code can't show (fewer layers now) keeps the defaults.
            }
            if (record.toolpath.sha256 && record.toolpath.sha256 !== this.toolpath.source.sha256) changedModels.push(this.toolpath.label);
            if (changedModels.length && !this.sliceParent(this.slices.get(this.shownSlice))) this.toolpath.setView({ visible: false });
            if (this.toolpath.view.visible && !record.compare) this.recallPlacement();
        }
        if (Array.isArray(record.comparisons)) {
            this.comparisons = record.comparisons.filter((c) => c && typeof c.id === "string" && COMPARE_KINDS.includes(c.kind))
                .map((c) => {
                    // Scenes saved before settings were tidied still list bookkeeping keys and no labels.
                    const detail = c.detail && !c.detail.differences && typeof c.detail === "object" && Array.isArray(c.detail.changes)
                        ? (({ changes }) => ({ ...c.detail, changes, settingCount: changes.length }))({ changes: tidyChanges(c.detail.changes) })
                        : c.detail;
                    return { ...c, inputs: undefined, by: attribution(c.by), detail };
                });
            this.comparisonSeq = Math.max(this.comparisonSeq, ...this.comparisons.map((c) => Number(c.id.slice(1)) || 0));
            this.pruneComparisons();
            for (const c of this.comparisons) await restoreVerification(this.workspacePath, c);
            const open = record.compare && this.comparisons.find((c) => c.id === record.compare.id);
            this.compareView = null;
            if (open) {
                try {
                    await this.openCompare(open, { mode: record.compare.mode, showing: record.compare.showing });
                    const saved = record.compare.rail;
                    const rail = this.comparePair()?.rail;
                    if (rail && saved?.key === rail.key) {
                        try {
                            rail.setView({ layer: saved.layer, below: saved.below, hiddenFilaments: saved.hiddenFilaments });
                            this.comparePair().other.setView({ hiddenFilaments: saved.otherHiddenFilaments });
                        } catch {
                            // A rail position the toolpath can't show any more keeps the one the comparison opened at.
                        }
                        this.syncPartner(null);
                    }
                    const shas = Array.isArray(record.compare.shownBeforeSha) ? record.compare.shownBeforeSha : null;
                    if (shas && this.compareView) this.compareView.shownBefore = this.versions().filter((v) => shas.includes(v.info.source.sha256)).map((v) => v.id);
                } catch {
                    // A slice that can't be read any more leaves the comparison listed but closed.
                }
            }
        }
        if (!changedModels.length && record.reviewKey === this.doc.key) {
            if (record.pose) this.view.camera = cameraPose(record.pose);
            if (record.navigation) this.navigation = record.navigation;
            if (Array.isArray(record.history)) this.history = record.history;
            for (const { key, ...choice } of record.modifierChoices ?? []) {
                if (this.slices.has(key) && typeof choice.visible === "boolean") this.slices.get(key).modifierChoice = choice;
            }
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
            return { id: layer.id, label: layer.label, role: layer.role, sha256: layer.info.source.sha256, visible: layer.visible, position, index, analysis: layer.analysis };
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
        this.restoreColors();
        this.restorePlacements(this.doc.placements);
        await this.checkLayers(this.layers);
        return {
            restored,
            measurements: this.doc.measurements.length,
            annotations: this.doc.annotations.length,
            sessionFile: this.doc.sessionFile ? "session workspace" : "not available",
        };
    }

    cancelCheck(layer) {
        const job = this.checks.get(layer);
        this.checks.delete(layer);
        job?.cancel();
        job?.worker?.terminate();
    }

    applyCheck(layer, analysis) {
        layer.analysis = analysis;
        layer.meshIntegrity = analysisSummary(analysis);
        const volume = analysis.solid.volumeMm3;
        layer.volume = volume === null ? null : round(volume, 3);
        const added = this.doc.recordAnalysis(analysis, layer.label, (evidence) => analysisView(this, layer, evidence));
        return this.doc.refreshExtents(layer) || added;
    }

    // One index at a time per canvas. Only the first topology result gates load;
    // later updates join the scene queue, never the worker queue they came from.
    startCheck(layer, retry = false) {
        const positions = this.positions.get(layer.id);
        const inputHash = layer.info.source.sha256;
        const options = { inputHash, exactPositions: layer.exactPositions, trailingBytes: layer.trailingBytes,
            retry: retry || this.doc.deepChecks.has(inputHash) };
        const initial = checkIntegrity(positions, { ...options, queued: true });
        if (positions.length / 9 > MAX_FACES || this.closed) return { first: initial };
        const wait = !retry && !this.checks.size;
        const first = Promise.withResolvers();
        const job = { first: wait ? first.promise : initial, cancel: () => first.resolve(initial) };
        this.checks.set(layer, job);
        const current = () => this.checks.get(layer) === job;
        let partial;
        const deliver = (result, final) => {
            if (!current()) return;
            if (wait && !partial) {
                first.resolve(result);
                if (final) this.checks.delete(layer);
                return;
            }
            return this.run(async () => {
                if (!current()) return;
                if (final) this.checks.delete(layer);
                const extended = retry && final;
                if (extended) this.doc.deepChecks.add(inputHash);
                const changed = this.applyCheck(layer, result);
                if (extended) {
                    for (const other of this.layers) {
                        if (other === layer || other.group === "diff" || other.info.source.sha256 !== inputHash) continue;
                        this.cancelCheck(other);
                        this.applyCheck(other, result);
                    }
                }
                this.changed();
                if (changed || extended) await this.saveSession();
            });
        };
        this.workerTail = this.workerTail.then(async () => {
            if (!current()) return;
            try {
                return await runWorker(job, "./integrity-worker.mjs", positions, options, (result) => {
                    deliver(result, false);
                    partial = result;
                });
            } catch (error) {
                if (!current()) return;
                const reason = error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "Worker memory limit reached" : "Mesh integrity check failed";
                const final = structuredClone(partial ?? initial);
                for (const r of final.rules) if (r.status === "pending") unavailable(r, "interrupted", reason);
                if (["Queued", "Pending"].includes(final.solid.reason)) final.solid.reason = reason;
                return final;
            }
        });
        job.done = this.workerTail.then((result) => deliver(result, true));
        return job;
    }

    async checkLayers(layers) {
        let changed = false;
        for (const layer of layers) {
            if (layer.group === "diff") continue;
            if (this.checks.has(layer) || (layer.analysis && !layer.meshIntegrity.incomplete.some((r) => r.status === "pending"))) {
                changed = this.applyCheck(layer, layer.analysis) || changed;
                continue;
            }
            const job = this.startCheck(layer);
            changed = this.applyCheck(layer, await job.first) || changed;
        }
        if (changed) await this.saveSession();
    }

    startSurvival(t, retry = false, region = null) {
        const entry = this.slices.get(t.key);
        if (entry.spec?.replay) return;
        const parent = this.sliceParent(entry);
        const reason = t.slice?.inputs?.length > 1 ? "Multiple model inputs" : entry.placementError;
        const options = sliceAnalysis(t, parent?.info.source.sha256, reason);
        const { inputHash } = options.result;
        if (region) return options.data && entry.analysis?.inputHash === inputHash ? this.startRegion(t, entry, parent, options, region) : undefined;
        if (entry.analysis?.inputHash === inputHash && (!retry || entry.check)) return entry.check;
        const previous = entry.analysis?.inputHash === inputHash ? entry.analysis : null;
        entry.check?.worker?.terminate();
        const job = {};
        entry.analysis = previous && options.data ? { ...previous, rules: previous.rules.map((r) => ({ ...r, status: "pending" })) } : options.result;
        entry.check = null;
        if (!options.data) return;
        options.retry = retry || this.doc.deepChecks.has(inputHash);
        // Extrusion coverage reads the toolpath alone; only the mesh sections need the model's triangles.
        let positions = this.positions.get(parent.id);
        if (positions.length / 9 > MAX_FACES) {
            options.sections = "Mesh face limit reached";
            positions = new Float32Array(0);
        }
        entry.check = job;
        const current = () => !this.closed && this.slices.get(t.key)?.check === job && this.layers.includes(parent);
        this.workerTail = this.workerTail.then(async () => {
            if (!current()) return;
            try {
                return await runWorker(job, "./survival-worker.mjs", positions, options);
            } catch (error) {
                const reason = error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "Worker memory limit reached" : `Feature survival interrupted: ${error.message}`;
                const result = previous ?? options.result;
                for (const r of result.rules) unavailable(r, "interrupted", reason);
                return result;
            }
        });
        job.done = this.workerTail.then((result) => this.run(async () => {
            if (!result || !current()) return;
            const e = this.slices.get(t.key);
            e.analysis = result;
            e.check = null;
            if (retry) this.doc.deepChecks.add(inputHash);
            const added = this.doc.recordAnalysis(result, this.toolpathName(e), (evidence) => analysisView(this, parent, evidence, t));
            this.changed();
            if (added || retry) await this.saveSession();
        }));
        return job;
    }

    // A region run checks extrusion coverage inside the region. Its rows join Review and `analyze` returns its result;
    // the toolpath keeps its whole-slice analysis, so status and comparisons never read a region as the toolpath.
    startRegion(t, entry, parent, options, region) {
        const job = {};
        const { inputHash } = options.result;
        options.retry = true;
        options.region = region;
        options.sections = "Region check";
        const current = () => !this.closed && this.slices.get(t.key) === entry && entry.analysis?.inputHash === inputHash && this.layers.includes(parent);
        this.workerTail = this.workerTail.then(async () => {
            if (!current()) return;
            try {
                return await runWorker(job, "./survival-worker.mjs", new Float32Array(0), options);
            } catch (error) {
                const reason = error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "Worker memory limit reached" : `Extrusion coverage interrupted: ${error.message}`;
                for (const r of options.result.rules) if (isUnsupportedRule(r.rule) || isInterfaceRule(r.rule)) unavailable(r, "interrupted", reason);
                return options.result;
            }
        });
        job.done = this.workerTail.then((result) => this.run(async () => {
            if (!result || !current()) return null;
            const scoped = { ...result, rules: result.rules.filter((r) => isUnsupportedRule(r.rule) || isInterfaceRule(r.rule)) };
            // Keep the latest region check visible even when it stopped before producing a witness.
            const target = region.positions ? { shape: "mesh", sha256: positionsSha256(region.positions) } : region.target;
            for (const rule of scoped.rules) {
                rule.coverage.region = isUnsupportedRule(rule.rule) ? { ...rule.coverage.region, target } : target;
            }
            entry.regionRun = reviewRun(scoped);
            const added = this.doc.recordAnalysis(scoped, this.toolpathName(entry), (evidence) => analysisView(this, parent, evidence, t));
            this.changed();
            if (added) await this.saveSession();
            return scoped;
        }));
        return job;
    }

    async analyze({ version, sliceKey, toolpathKey, deep = true, region, regionId } = {}, panel = false) {
        if (toolpathKey !== undefined) {
            if (sliceKey !== undefined) throw new CanvasError("input_invalid", "Give toolpathKey or sliceKey");
            sliceKey = toolpathKey;
        }
        if (region !== undefined && regionId !== undefined) throw new CanvasError("input_invalid", "Give region or regionId");
        const { target, job, key, check } = await this.run(async () => {
            const selected = this.slices.get(sliceKey);
            if (sliceKey !== undefined && !selected) throw new CanvasError("not_found", "Select a listed toolpath");
            const parent = this.sliceParent(selected);
            if (selected && !parent) throw new CanvasError("not_found", "Sliced model not loaded");
            const target = version ? this.layers.find((l) => l.id === version && l.group !== "diff") : parent ?? this.currentVersion();
            if (!target) throw new CanvasError("not_found", "Select a loaded model version");
            if (version && selected && parent !== target) throw new CanvasError("input_invalid", "Toolpath does not belong to this version");
            const shown = !panel && this.toolpath?.view.visible && this.sliceParent(this.slices.get(this.shownSlice)) === target;
            const key = sliceKey ?? (shown ? this.shownSlice : null);
            if (!deep) return { target, key };
            if ((region !== undefined || regionId !== undefined) && !key) throw new CanvasError("input_invalid", "A region needs a selected toolpath");
            const scope = regionId !== undefined ? await this.toolpathRegion(regionId, this.slices.get(key))
                : region === undefined ? null : await resolveRegion(region, this.defaultCheckout);
            // Legacy sliceKey analysis reads the current job header on first parse.
            const t = key && await this.ensureSlice(key, [key], { legacyAnalysis: toolpathKey === undefined });
            if (t && scope) this.startSurvival(t);
            const check = t && this.startSurvival(t, true, scope);
            const job = panel && sliceKey ? null : this.checks.get(target) ?? this.startCheck(target, true);
            if (t || !job?.done) this.changed();
            return { target, job, key, check };
        });
        const [, scoped] = await Promise.all([job?.done, check?.done]);
        if (!this.layers.includes(target)) throw new CanvasError("not_found", "Model version was removed");
        const entry = key && this.slices.get(key);
        if (key && !entry) throw new CanvasError("not_found", "Toolpath was removed");
        if (entry && this.sliceParent(entry) !== target) throw new CanvasError("slice_mismatch", "Sliced model changed");
        const numbers = new Map(this.doc.annotations.map((a) => [a.id, a.no]));
        const numbered = ({ presence, unsupportedSlabs, ...analysis }, pick = () => true) => ({ ...analysis,
            rules: analysis.rules.filter(pick).map((rule) => ({ ...rule, findings: rule.findings.map((f) => ({ ...f, no: numbers.get(f.id) ?? null })) })) });
        return { version: target.id, meshIntegrity: numbered(target.analysis),
            ...(key && { featureSurvival: entry.analysis ? numbered(entry.analysis, (r) => !isUnsupportedRule(r.rule) && !isInterfaceRule(r.rule)) : null,
                supportInterface: entry.analysis ? numbered(scoped ?? entry.analysis, (r) => isInterfaceRule(r.rule)) : null,
                unsupportedExtrusion: entry.analysis ? numbered(scoped ?? entry.analysis, (r) => isUnsupportedRule(r.rule)) : null }) };
    }

    async saveSession(removal, edit) {
        try {
            this.doc.placements = this.placementRecords();
            await this.doc.persist(removal, edit);
            this.saveError = null;
        } catch (error) {
            if (error.code === "discussion_changed") return { saved: false, conflict: error };
            this.saveError = error.message;
        }
        return { saved: Boolean(this.doc.sessionFile) && !this.saveError };
    }

    // Called once the session workspace is known; see ReviewDocument.attachWorkspace.
    attachWorkspace(workspacePath) {
        return this.run(async () => {
            this.workspacePath ??= workspacePath;
            await this.refreshCatalogue();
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
                if (await this.doc.attachWorkspace(workspacePath)) {
                    this.restoreColors();
                    this.restorePlacements(this.doc.placements);
                    await this.checkLayers(this.layers);
                    if (this.toolpath?.view.visible && !this.compareView) this.recallPlacement();
                    this.changed();
                    await this.persistScene();
                }
            } catch (error) {
                this.saveError = error.message;
            }
        });
    }

    // Runs a measurement without recording it: nothing is numbered, saved or broadcast. For the panel's
    // hover preview; `existing` names a shown measurement made from the same request.
    previewMeasure(input) {
        if (!this.layers.length) throw new CanvasError("scene_empty", "Load a mesh before measuring");
        if (!input || typeof input !== "object" || ["clear", "min_wall"].includes(input.kind)) {
            throw new CanvasError("input_invalid", "Preview a distance, point_plane, clearance, angle, circle, extents or thickness measurement");
        }
        return this.measurementPreview(this.runMeasure(input), this.sameMeasurement(input));
    }

    measurementPreview(result, same) {
        return {
            preview: true,
            kind: result.kind,
            summary: lineFor(result),
            headline: headlineFor(result.kind, result) ?? lineFor(result),
            overlay: compactOverlay(result.overlay),
            result: publicResult(result),
            ...(same ? { existing: same.id } : {}),
        };
    }

    runMeasure(input, prepared) {
        try {
            const frame = this.frame();
            if (input.section?.printPlane) frame.plane = prepared ? prepared.plane : this.section.plane;
            const models = this.measureModels();
            if (prepared) {
                for (const m of models) {
                    const layer = this.layers[m.position];
                    m.visible = prepared.view.models.some((l) => l.visible && l.source === layer.sourceKey);
                    const c = prepared.view.compare;
                    if (c?.kind === "geometry" && c.mode === "flip") m.visible = layer.info.source.sha256 === c[c.showing];
                }
            }
            return runMeasurement(models, input, frame);
        } catch (error) {
            if (error instanceof MeasureError) throw new CanvasError(error.code, error.message);
            throw error;
        }
    }

    sameMeasurement(input) {
        const hashes = input.kind === "extents" && input.layer === undefined
            ? this.layers.filter((l) => l.visible).map((l) => l.info.source.sha256) : undefined;
        const placement = this.returnStep?.measureSource && captureView(this).placement;
        return this.doc.findSameMeasurement(input, hashes, placement);
    }

    // reuse: a request matching a shown measurement returns that one (with `existing`) instead of a copy.
    async measure({ view, keepSameEdge, ...input }, createdBy = "agent", { reuse = false, capture } = {}) {
        if (!this.layers.length) throw new CanvasError("scene_empty", "Load a mesh before measuring");
        if (input.kind === "clear") {
            const removed = this.doc.removeMeasurements(input.ids ?? "all");
            this.changed();
            await this.saveSession();
            return { removed };
        }
        const camera = this.captureCamera(capture);
        if (createdBy === "user" && this.returnStep?.measureSource) {
            await prepareReplyView(this, { view: captureView(this, camera) }, this.doc);
        }
        const same = reuse ? this.sameMeasurement(input) : null;
        if (same) return { id: same.id, itemId: same.itemId, no: same.no, existing: same.id, summary: same.summary, shown: same.visible,
            subject: subjectOf(same, this.subjectContext()), ...same.result };
        const prepared = view === undefined ? null : await prepareView(this, { input: view, camera });
        const result = this.runMeasure(input, prepared);
        if (result.sameEdge && keepSameEdge !== true && (input.from.snap === "auto" || input.to.snap === "auto")) {
            return this.measurementPreview(result);
        }
        const entry = this.doc.addMeasurement(input, result, createdBy, prepared?.view ?? captureView(this, camera));
        const version = prepared?.version ?? this.currentVersion();
        const owners = [result.layer, result.from?.layer, result.to?.layer, result.point?.layer].filter(Boolean);
        if (version && (owners.length ? owners.every((label) => label === version.label && this.layers.filter((l) => l.label === label).length === 1)
            : this.layers.length === 1 && version.visible)) {
            entry.modelHash = version.info.source.sha256;
        }
        entry.subject = subjectOf(entry, this.subjectContext());
        if (createdBy === "user") {
            if (camera) this.view.camera = camera;
            this.navigation = { version: this.navigation.version + 1, selected: entry.id, reveal: false, created: true };
            await this.persistScene();
        }
        this.changed();
        await this.saveSession();
        return {
            id: entry.id,
            itemId: entry.itemId,
            view: entry.view,
            no: entry.no,
            subject: entry.subject,
            summary: entry.summary,
            units: "mm",
            coordinates: "model (export) coordinates; printHeightMm is above the lowest loaded point",
            shown: entry.visible,
            ...entry.result,
            models: this.doc.models.map((m) => ({ label: m.label, sha256: m.sha256 })),
        };
    }

    async annotate({ view, ...input }, createdBy = "agent", capture, { noteId, lastReplyId, choice } = {}) {
        if (!this.layers.length && !this.toolpath) throw new CanvasError("scene_empty", "Load a mesh or G-code before annotating");
        if (input.itemId !== undefined || input.replyId !== undefined || input.links !== undefined) {
            if (view !== undefined || noteId !== undefined || Object.keys(input).some((k) => !["itemId", "text", "replyId", "links"].includes(k))) {
                throw new CanvasError("input_invalid", "Use itemId, text and optional replyId and links to reply.");
            }
            let result;
            try {
                const bindLinks = async (links, doc) => {
                    if (!Array.isArray(links) || !links.length) throw new CanvasError("input_invalid", "Give at least one link.");
                    const bound = [];
                    for (const spec of links) {
                        if (createdBy === "user" && spec?.draft && Object.keys(spec).length === 1) {
                            const link = readDraftLink(this.draftKey, uiOrigin.getStore(), input.itemId, spec.draft);
                            await prepareReplyView(this, link, doc);
                            bound.push(link);
                        } else {
                            bound.push(await bindReplyLink(this, spec, this.captureCamera(capture), doc));
                        }
                    }
                    return bound;
                };
                const verifyChoice = async (parent, doc) => {
                    // Check all alternatives, including Versions hidden in the question's view.
                    const models = parent.view.models.map((m) => parent.decision.options.some((o) =>
                        o.version && o.version.source === m.source && o.version.sha256 === m.sha256) ? { ...m, visible: true } : m);
                    await prepareReplyView(this, { view: { ...parent.view, models } }, doc);
                };
                result = await this.doc.reply(input, createdBy, { bindLinks, choice, verifyChoice });
            } catch (error) {
                if (error instanceof CanvasError) throw error;
                if (error instanceof MeasureError) throw new CanvasError(error.code, error.message);
                throw new CanvasError("save_failed", "Could not save the reply.");
            }
            const { replies, ...receipt } = result;
            // Patch only the conversation. A full scene refresh would reset live
            // controls, including a layer drag or text selection in another panel.
            for (const panel of new Set([...reviewPanels, this])) {
                if (panel.doc.sessionFile !== this.doc.sessionFile) continue;
                const parent = panel.doc.annotations.find((a) => a.itemId === result.itemId);
                if (!parent) continue;
                parent.replies = replies;
                panel.server.broadcast({ type: "replies", itemId: result.itemId, replies: describeReplies(replies, panel.doc, panel),
                    ...(choice && { decision: decisionOf(parent) }) });
            }
            return receipt;
        }
        if (noteId !== undefined) {
            if (input.id || input.remove || typeof noteId !== "string" || !/^[a-f0-9-]{36}$/.test(noteId)) {
                throw new CanvasError("input_invalid", "Invalid note ID.");
            }
            const posted = this.doc.annotations.find((a) => a.itemId === noteId);
            if (posted) {
                if (posted.createdBy !== createdBy || posted.text !== input.text) throw new CanvasError("input_invalid", "That note ID is already in use.");
                return posted;
            }
        }
        if (createdBy === "user" && !this.doc.sessionFile) throw new CanvasError("workspace_unavailable", "Saving a note requires a session workspace.");
        if (input.severity && !SEVERITIES.includes(input.severity)) throw new CanvasError("input_invalid", "bad severity");
        if (input.status && !STATUSES.includes(input.status)) throw new CanvasError("input_invalid", "bad status");
        if (input.kind && !ANNOTATION_KINDS.includes(input.kind)) throw new CanvasError("input_invalid", "bad kind");
        if (input.comparisonId && !this.comparisons.some((c) => c.id === input.comparisonId)) throw new CanvasError("not_found", `No comparison ${input.comparisonId}`);
        let saved;
        if (view !== undefined && (input.id || input.remove)) throw new CanvasError("input_invalid", "An existing item keeps its view.");
        const prior = input.id && this.reviewItem(input.id);
        if ((input.decision || prior?.decision) && !(input.text ?? prior?.text)?.trim()) {
            throw new CanvasError("input_invalid", "Write the decision question.");
        }
        if (!input.id && !input.remove) {
            const camera = this.captureCamera(capture);
            if (input.comparisonId && view?.compare && input.comparisonId !== view.compare.id) throw new CanvasError("input_invalid", "The comparison does not match the view.");
            if (input.comparisonId && this.compareView?.id !== input.comparisonId && !view?.compare) view = { ...view, compare: { id: input.comparisonId } };
            saved = view === undefined ? captureView(this, camera) : (await prepareView(this, { input: view, camera })).view;
            if (saved.compare) input.comparisonId = saved.compare.id;
        }
        if (input.decision !== undefined) input.decision = bindDecision(this, input.decision, saved ?? prior?.view, input.id);
        // An edit keeps the subject the item had, including one derived for an older item.
        if (prior && !prior.subject) prior.subject = subjectOf(prior, this.subjectContext());
        const before = prior && { ...prior };
        const removed = input.remove && { annotations: this.doc.annotations, measurements: this.doc.measurements };
        const entry = removed && removed.annotations.find((a) => a.id === input.remove);
        const removal = entry && { entry, lastReplyId: createdBy === "user" ? lastReplyId : entry.replies?.at(-1)?.replyId };
        let result;
        try {
            result = this.doc.annotate(input, createdBy, saved);
        } catch (error) {
            if (error instanceof MeasureError) throw new CanvasError(error.code, error.message);
            throw error;
        }
        if (saved) result.subject = subjectOf(result, this.subjectContext());
        if (noteId) result.itemId = noteId;
        const edit = before && (input.decision !== undefined || input.text !== undefined) ? before : undefined;
        const { saved: stored, conflict } = await this.saveSession(removal, edit);
        if (conflict || this.saveError) {
            if (saved) {
                this.doc.annotations = this.doc.annotations.filter((a) => a !== result);
                if (this.doc.nextNo === result.no + 1) this.doc.nextNo--;
            } else if (before) {
                this.doc.annotations = this.doc.annotations.map((a) => a === prior ? before : a);
            } else if (removed) {
                this.doc.annotations = removed.annotations;
                this.doc.measurements = removed.measurements;
                this.doc.removedIds.delete(input.remove);
                this.doc.dismissedFindings.delete(input.remove);
            }
            if (conflict) {
                if (entry) this.server.broadcast({ type: "replies", itemId: entry.itemId, replies: describeReplies(entry.replies ?? [], this.doc, this) });
                throw new CanvasError(conflict.code, conflict.message);
            }
            throw new CanvasError("save_failed", "Could not save the review.");
        }
        if (input.show !== undefined && input.id) this.dismissHighlight(input.id);
        if (stored && edit && (edit.decision || result.decision)) {
            for (const panel of reviewPanels) {
                if (panel === this || panel.doc.sessionFile !== this.doc.sessionFile) continue;
                const parent = panel.doc.annotations.find((a) => a.itemId === result.itemId);
                if (!parent) continue;
                parent.text = result.text;
                if (result.decision) parent.decision = result.decision;
                else delete parent.decision;
                panel.server.broadcast({ type: "question", itemId: parent.itemId, text: parent.text, decision: decisionOf(parent) });
            }
        }
        if (saved && createdBy === "user") {
            this.navigation = { version: this.navigation.version + 1, selected: result.id, reveal: false, created: true };
            await this.persistScene();
        }
        this.changed();
        return stored ? result : { ...result, saved: false };
    }

    // This canvas owns its comparison ids, so a lone id on an older item resolves here.
    subjectContext() {
        return { reviewKey: this.doc.key, comparison: (id) => this.comparisons.find((c) => c.id === id),
            measurement: (id) => this.doc.measurements.find((m) => m.id === id) };
    }

    // A comparison's subject, with the G-code each side was compared with when known.
    comparisonRef(c) {
        const s = comparisonSubject(c);
        if (s.type !== "toolpathComparison") return s;
        const gcode = {};
        for (const side of ["a", "b"]) {
            const sha = c.detail?.bindings?.[side]?.gcode ?? this.slices.get(c[side])?.gcodeSha256;
            if (sha) gcode[side] = sha;
        }
        return Object.keys(gcode).length ? { ...s, gcode } : s;
    }

    // Results and pairs this canvas lists now, as subjects.
    currentSubjects() {
        return [
            ...this.layers.filter((l) => l.group !== "diff").map((l) => ({ type: "version", sha256: l.info.source.sha256 })),
            ...[...this.slices.values()].map((e) => toolpathSubject(e.key, e.gcodeSha256)),
            ...this.comparisons.map((c) => this.comparisonRef(c)),
            ...(this.doc.key ? [{ type: "modelSet", reviewKey: this.doc.key }] : []),
        ];
    }

    // A subject from status or a returned item. A result nothing refers to, or a binding that matches neither
    // the listed result nor a recorded item, is an error rather than an empty list.
    checkSubject(subject, items) {
        const invalid = (message) => { throw new CanvasError("input_invalid", message); };
        const text = (v) => typeof v === "string" && v.length > 0;
        const refs = subject && typeof subject === "object" && !Array.isArray(subject) && SUBJECT_REFS[subject.type];
        if (!refs) invalid("subject.type is version, toolpath, geometryComparison, toolpathComparison or modelSet.");
        const extra = { version: ["source"], toolpath: ["gcode"], toolpathComparison: ["gcode"] }[subject.type] ?? [];
        const field = Object.keys(subject).find((k) => k !== "type" && !refs.includes(k) && !extra.includes(k));
        if (field) invalid(`A ${subject.type} subject has no ${field}.`);
        if (!refs.every((k) => text(subject[k]) || (subject.type === "geometryComparison" && k === "b" && subject.b === null))) {
            invalid(`A ${subject.type} subject needs ${refs.join(" and ")}.`);
        }
        if (refs.length === 2 && subject.a === subject.b) invalid("A comparison has two different sides.");
        if (subject.source !== undefined && !text(subject.source)) invalid("subject.source is a version source key.");
        const g = subject.gcode;
        if (g !== undefined && (subject.type === "toolpath" ? !text(g)
            : !g || typeof g !== "object" || Array.isArray(g) || Object.entries(g).some(([k, v]) => !["a", "b"].includes(k) || !text(v)))) {
            invalid(subject.type === "toolpath" ? "subject.gcode is the G-code SHA-256." : "subject.gcode gives the G-code SHA-256 of side a or b.");
        }
        const known = [...items.annotations, ...items.measurements].map((i) => i.subject).concat(this.currentSubjects());
        const { gcode: _gcode, source: _source, ...identity } = subject;
        if (!known.some((s) => sameSubject(s, identity))) throw new CanvasError("not_found", "No Review item or listed result has this subject. Use status or a returned item.");
        if (!known.some((s) => sameSubject(s, subject))) throw new CanvasError("slice_mismatch", "Toolpath changed since it was listed");
    }

    // A subject without bindings means the result this canvas lists now, so an older item bound to a file
    // that has since been replaced under the same key is not included.
    currentBinding(subject) {
        if (subject?.type === "toolpath" && subject.gcode === undefined) {
            const gcode = this.slices.get(subject.key)?.gcodeSha256;
            return gcode ? { ...subject, gcode } : subject;
        }
        if (subject?.type === "toolpathComparison") {
            const c = this.comparisons.find((x) => x.kind === "toolpath" && x.a === subject.a && x.b === subject.b);
            const gcode = { ...(c && this.comparisonRef(c).gcode), ...subject.gcode };
            return Object.keys(gcode).length ? { ...subject, gcode } : subject;
        }
        return subject;
    }

    listFindings(filter = {}) {
        if (filter.scope === "session") return this.sessionFindings(filter);
        if (filter.subject !== undefined) {
            this.checkSubject(filter.subject, withSubjects(this.doc, this.subjectContext()));
            filter = { ...filter, subject: this.currentBinding(filter.subject) };
        }
        const findings = this.doc.findings(filter, this.subjectContext());
        for (const a of findings.annotations) if (a.replies) a.replies = describeReplies(a.replies, this.doc, this);
        return { ...findings, saveError: this.saveError ?? undefined };
    }

    // Read saved reviews once, not once per panel. A panel may be closed or have
    // since moved on to a different model. Listing never opens or rewrites it.
    async sessionFindings(filter) {
        if (!this.doc.workspacePath) throw new CanvasError("workspace_unavailable", "This session has no workspace folder.");
        const dir = path.join(this.doc.workspacePath, "files", "print-review");
        const files = async (root) => {
            try {
                return (await readdir(root, { withFileTypes: true })).filter((f) => f.isFile()).map((f) => f.name).sort();
            } catch (error) {
                if (error.code === "ENOENT") return [];
                throw error;
            }
        };
        const panels = [], unavailable = [];
        for (const file of await files(path.join(dir, "canvases"))) {
            if (!file.endsWith(".json")) continue;
            const instanceId = file.slice(0, -5);
            try {
                const record = await readCanvasRecord(canvasRecordPath(this.doc.workspacePath, instanceId));
                if (record?.reviewKey) {
                    const bindings = [...(record.slices ?? []), ...(record.discoveredBindings ?? [])];
                    panels.push({ ...record, instanceId, slices: new Map(bindings.map((s) => [s.key, s])) });
                }
            } catch (error) {
                unavailable.push({ instanceId, reason: error.message });
            }
        }
        panels.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
        const items = { measurements: [], annotations: [] }, seen = new Set();
        const add = (doc) => {
            const candidates = panels.filter((p) => p.reviewKey === doc.key);
            // A lone comparison id names a pair only when every panel of this review that has it agrees.
            const comparison = (id) => {
                const found = candidates.map((p) => p.comparisons?.find((c) => c?.id === id)).filter((c) => c && typeof c.kind === "string");
                return found.length && new Set(found.map((c) => subjectKey(comparisonSubject(c)))).size === 1 ? found[0] : null;
            };
            const context = { reviewKey: doc.key, comparison, measurement: (id) => doc.measurements.find((m) => m.id === id) };
            for (const kind of ["annotations", "measurements"]) {
                if (kind === "measurements" && filter.includeMeasurements === false) continue;
                for (const entry of doc[kind]) {
                    if (entry.itemId && seen.has(entry.itemId)) continue;
                    seen.add(entry.itemId);
                    const v = entry.view;
                    const matching = candidates.filter((p) => (!v?.compare || p.comparisons?.some((c) =>
                        c.kind === v.compare.kind && c.a === v.compare.a && c.b === v.compare.b))
                        && (v?.models ?? []).every((m) => !m.visible || p.layers?.some((l) => l.sourceKey === m.source && l.sha256 === m.sha256)));
                    // Prefer the panel that can open the most links, then the most recent one.
                    const links = entry.replies?.flatMap((r) => r.links ?? []) ?? [];
                    let panel = matching[0], available = 0;
                    if (links.length) for (const p of matching.length ? matching : candidates) {
                        const count = links.filter((link) => !linkIssue(link, doc, p)).length;
                        if (count > available) {
                            panel = p;
                            available = count;
                        }
                        if (available === links.length) break;
                    }
                    const canvas = { title: panel?.title ?? doc.title, instanceId: panel?.instanceId ?? null, reviewKey: doc.key };
                    const item = { ...entry, subject: subjectOf(entry, context), canvas };
                    if (entry.decision) item.decision = decisionOf(entry);
                    if (item.replies) item.replies = describeReplies(item.replies, doc, panel);
                    items[kind].push(item);
                }
            }
        };
        for (const file of await files(dir)) {
            if (!/^[a-f0-9]{16}\.json$/.test(file)) continue;
            const key = file.slice(0, -5);
            try {
                const doc = JSON.parse(await readFile(path.join(dir, file), "utf8"));
                if (doc?.schema !== REVIEW_SCHEMA || doc.key !== key || !Array.isArray(doc.measurements) || !Array.isArray(doc.annotations)) {
                    throw new Error("Invalid saved review");
                }
                add(doc);
            } catch (error) {
                unavailable.push({ key, reason: error.message });
            }
        }
        if (this.saveError) add(this.doc);
        if (filter.subject !== undefined) {
            this.checkSubject(filter.subject, items);
            filter = { ...filter, subject: this.currentBinding(filter.subject) };
        }
        return { scope: "session", ...findingList(items, filter), unavailable, saveError: this.saveError ?? undefined };
    }

    async saveReview({ to = "session", path: rel, checkout }, workingDirectory) {
        if (!this.doc.key) throw new CanvasError("scene_empty", "Load a mesh before saving a review");
        this.doc.placements = this.placementRecords();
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
        const open = this.openComparison();
        const visible = this.layers.filter((l) => l.visible && l.group !== "diff" && (open?.kind !== "geometry" || l.group === "other"
            || [open.a, open.b].includes(l.info.source.sha256)));
        const lines = [visible.map((l) => `${l.label} (${l.role})`).join(" | ") || (this.layers.length ? "Model hidden" : "(empty)")];
        const bounds = this.sceneBounds();
        if (this.section.enabled && bounds && this.section.position !== null && this.layers.some((l) => l.visible && l.cut !== false)) {
            const k = AXES[this.section.axis];
            if (this.section.plane) lines.push(`Section at print Z ${round(this.section.position, 2)} mm, keeping ${this.section.keep}`);
            else lines.push(`Section ${this.section.axis} = ${round(this.section.position, 2)} mm export coordinates, `
                + `${round(this.section.position - bounds.min[k], 2)} mm above lowest point, keeping ${this.section.keep}`);
        }
        const rail = open?.kind === "toolpath" ? this.railStatus() : null;
        // A toolpath comparison names each side's layer on the rail line below instead.
        if (this.toolpath && !(rail && this.toolpath.view.visible)) {
            lines.push(this.toolpath.view.visible ? this.toolpathCaption() : `Toolpath ${this.toolpath.label}: hidden`);
        }
        if (open) {
            const c = this.publicComparison(open);
            const mode = { flip: `flip, showing ${this.compareView.showing.toUpperCase()}`, overlay: "overlay", side: "side by side" }[this.compareView.mode];
            lines.push(`${c.kind === "toolpath" ? "Toolpath" : "Geometry"} comparison: A ${c.labels.a} vs B ${c.labels.b} (${mode})`);
            if (c.material?.status === "completed") {
                const [a, b] = this.comparisonVersions(open).map(({ modelColor }) =>
                    modelColor.name === "Custom" ? modelColor.hex : modelColor.name.toLowerCase());
                lines.push(`Only A: ${a}. Only B: ${b}. Both: ice blue.`);
            } else if (c.material) {
                lines.push(`Classification ${c.material.status}${c.material.reason ? `: ${c.material.reason}` : ""}`);
            }
            if (rail) lines.push(this.railCaption(c, rail));
        }
        const shown = this.doc.measurements.filter((m) => m.visible);
        for (const m of shown.slice(-4)) lines.push(`${m.label ? `${m.label}: ` : ""}${m.summary}`);
        if (shown.length > 4) lines.push(`(+${shown.length - 4} more measurements)`);
        const openFindings = this.doc.annotations.filter((a) => a.kind === "finding" && a.status === "open").length;
        if (openFindings) lines.push(`${openFindings} open finding${openFindings === 1 ? "" : "s"}`);
        if (open?.diff && this.diff?.mode === "report") {
            lines.push(`Diff report status: ${this.diff.report.status ?? "(none)"} - ${this.diff.report.reason ?? ""}`);
        }
        return lines;
    }

    async screenshot({ camera, width = 1200, height = 800, caption = true, overlays = true, saveTo, timeoutMs = 30000 }, workingDirectory) {
        if (!this.layers.length && !this.toolpath) throw new CanvasError("scene_empty", "Load a mesh or G-code before taking a screenshot");
        if (this.compareView?.mode === "overlay" && this.openComparison()?.kind === "geometry" && this.materialStatus(this.openComparison()).status === "pending") {
            throw new CanvasError("overlay_pending", "The geometry comparison is still being classified.");
        }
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
        if (this.openComparison()?.diff && this.diff && !lines.includes(this.diff.notice)) lines.push(this.diff.notice);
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
            invalidInput: this.invalidInput,
            boundsMm: bounds ? describeBounds(bounds) : null,
            diff: this.diff,
            section: this.sectionReport(),
            camera: this.view.preset,
            view: this.layers.length ? captureView(this) : null,
            toolpath: this.toolpath ? this.toolpathStatus() : null,
            objects: this.sceneObjects(),
            versions: this.versionStatus(),
            ...this.placementStatus(),
            otherModels: this.layers.filter((l) => l.group === "other").map((l) => ({ id: l.id, label: l.label, shown: l.visible, sha256: l.info.source.sha256, modelColor: l.modelColor })),
            ...this.catalogueStatus(),
            ...this.regionStatus(),
            comparisons: this.comparisons.map((c) => this.publicComparison(c)),
            compare: this.compareView,
            warnings: this.warnings.length ? this.warnings : undefined,
            review: {
                key: this.doc.key,
                selected: this.reviewItem(this.navigation.selected)?.itemId ?? null,
                canGoBack: this.history.length > 0,
                returnTo: this.returnStep?.thread, returnSource: this.returnStep?.measureSource,
                measurements: this.doc.measurements.length,
                annotations: this.doc.annotations.length,
                openFindings: this.doc.annotations.filter((a) => a.kind === "finding" && a.status === "open").length,
                restoredFrom: this.doc.restoredFrom,
                sessionFile: this.doc.sessionFile ? "session workspace" : "not available",
                saveError: this.saveError ?? undefined,
                restoreWarning: this.doc.restoreWarning ?? undefined,
                mergeNote: this.doc.mergeNote ?? undefined,
            },
        };
    }

    // Provider, scene and renderer readiness are reported separately: a provider can be running with a
    // loaded scene while no view is attached, and a past client report is not a live attachment.
    status() {
        const renderer = this.server.renderer();
        if (!renderer.ready) renderer.recovery = {
            user: "Open or focus the Print review panel.",
            agent: { action: "open_canvas", canvasId: "print-review", instanceId: this.instanceId },
        };
        return {
            ...this.summary(),
            error: this.error,
            provider: { build: this.build, instanceId: this.instanceId },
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
        const open = this.openComparison();
        if (open?.diff && this.diff?.mode === "report") return `Diff report: ${this.diff.report.status ?? "no status"}`;
        if (open?.kind === "geometry" && this.compareView.mode === "overlay") return "Geometry Overlay";
        const models = `${this.layers.length} model${this.layers.length === 1 ? "" : "s"}`;
        return this.toolpath ? `${models}, toolpath layer ${this.toolpath.view.layer + 1}/${this.toolpath.tp.layers.length}` : models;
    }

    reviewRuns() {
        const runs = [];
        for (const layer of this.layers) {
            if (!layer.analysis || layer.group === "diff") continue;
            const subject = { type: "version", sha256: layer.info.source.sha256 };
            const retry = this.positions.get(layer.id)?.length / 9 <= MAX_FACES ? { version: layer.id } : undefined;
            runs.push({ ...reviewRun(layer.analysis), subject, retry });
        }
        for (const entry of this.slices.values()) {
            if (entry.stale || !entry.analysis?.modelHash || this.sliceParent(entry)?.info.source.sha256 !== entry.analysis.modelHash) continue;
            const subject = toolpathSubject(entry.key, entry.gcodeSha256);
            runs.push({ ...reviewRun(entry.analysis), subject, retry: { sliceKey: entry.key } });
            if (entry.regionRun?.inputHash === entry.analysis.inputHash) runs.push({ ...entry.regionRun, subject });
        }
        return runs;
    }

    publicState() {
        const bounds = this.sceneBounds();
        return {
            title: this.title,
            version: this.version,
            layers: this.layers.map((layer) => ({
                id: layer.id,
                label: layer.label,
                versionName: layer.spec?.label,
                canReveal: process.platform === "darwin" && layer.info.source.kind === "file" && layer.group !== "diff",
                role: layer.role,
                group: layer.group,
                volume: layer.volume,
                meshIntegrity: layer.meshIntegrity,
                color: layer.modelColor ? rgb(layer.modelColor.hex) : layer.color,
                modelColor: layer.modelColor,
                sourceKey: layer.sourceKey,
                opacity: layer.opacity,
                visible: layer.visible,
                cut: layer.cut,
                wireframe: layer.wireframe,
                meshUrl: `mesh/${layer.meshId}`,
                info: { ...layer.info, source: { kind: layer.info.source.kind, path: layer.info.source.path,
                    ref: layer.info.source.ref, commit: layer.info.source.commit, sha256: layer.info.source.sha256, sha256Match: layer.info.source.sha256Match } },
            })),
            bounds,
            diff: this.diff,
            section: this.section,
            view: this.view,
            navigation: { ...this.navigation, canGoBack: this.history.length > 0, returnTo: this.returnStep?.thread, returnSource: this.returnStep?.measureSource },
            reviewRuns: this.reviewRuns(),
            error: this.error,
            ...(({ measurements, annotations }) => ({
                measurements: measurements.map(({ id, itemId, no, label, kind, summary, overlay, visible, createdBy, result, view, subject }) => ({
                    id, itemId, no, label, kind, summary, headline: headlineFor(kind, result) ?? summary, overlay, visible, createdBy, view, subject })),
                annotations: annotations.map((a) => a.replies ? { ...a, replies: describeReplies(a.replies, this.doc, this) } : a),
            }))(withSubjects(this.doc, this.subjectContext())),
            toolpath: this.toolpath ? { ...this.toolpath.publicState(), key: this.shownSlice, parent: this.toolpathParent(), matchesModel: this.matchesModel(this.toolpath) } : null,
            // The other side of an open toolpath comparison, drawn with the shown one.
            partner: this.partnerState(),
            modifierOutline: !this.compareView && this.toolpath?.view.visible && this.toolpath.outline && this.toolpathParent()
                ? { url: `mesh/${this.toolpath.id}-mask`, digest: this.toolpath.slice.modifierDigest, triangles: this.toolpath.outline.length / 9 } : null,
            rail: this.railStatus(),
            ...this.placementStatus(),
            ...this.catalogueStatus(true),
            ...this.regionStatus(true),
            comparisons: this.comparisons.map((c) => this.publicComparison(c, true)),
            compare: this.compareView,
            warnings: this.warnings,
            layerLink: this.layerLink(),
            objects: this.sceneObjects(),
            // Models plus toolpath extrusion, for framing and the grid; bounds stays the models' (sections).
            viewBounds: unionBounds(unionBounds(bounds, this.toolpath?.bounds), this.partnerToolpath()?.bounds),
        };
    }

    partnerToolpath() {
        const c = this.openComparison();
        if (c?.kind !== "toolpath") return null;
        return this.toolpaths.get(this.shownSlice === c.a ? c.b : c.a) ?? null;
    }

    partnerState() {
        const t = this.partnerToolpath();
        return t ? { ...t.publicState(), key: t.key } : null;
    }

    // ---------- Toolpaths ----------

    // Parsing and material attribution are shared with targeted reads. Only loadGcode publishes a layer.
    async readToolpath(input, workingDirectory, target) {
        const given = ["file", "slice", "sliceDir"].filter((key) => input[key] !== undefined);
        if (given.length !== 1) throw new CanvasError("input_invalid", "Give exactly one of file, slice or sliceDir");
        if (input.transform !== undefined && input.file === undefined) {
            throw new CanvasError("input_invalid", "transform only applies to file; a toolpath uses the placement in its job.json");
        }
        const root = await this.checkout(input.checkout, workingDirectory);
        let buffer;
        let source;
        let label;
        let transform = null;
        let slice = null;
        let fileName;
        let sliceDir = null;
        let jobSha256;
        let job = {};
        let recorded = null;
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
                if (typeof input.slice !== "string" || !SLICE_ID.test(input.slice)) throw new CanvasError("input_invalid", "slice must be a job ID");
                if (!this.workspacePath) throw new CanvasError("workspace_unavailable", "This session has no workspace folder; pass sliceDir instead");
                dir = path.join(this.workspacePath, "files", "print-review", "slices", input.slice);
                shown = `session workspace slices/${input.slice}`;
            } else {
                const { full, info } = await resolveFile(input.sliceDir, root, "Job folder");
                if (!info.isDirectory()) throw new CanvasError("path_invalid", `Not a folder: ${input.sliceDir}`);
                dir = full;
                shown = input.sliceDir;
            }
            const read = await readSliceFolder(dir);
            checkJobTarget(target, read);
            recorded = read.modifier;
            jobSha256 = read.jobSha256;
            ({ buffer, transform } = read);
            sliceDir = dir;
            job = read.job && typeof read.job === "object" && !Array.isArray(read.job) ? read.job : {};
            const sliceId = typeof read.job.sliceId === "string" ? boundedData(read.job.sliceId) : (input.slice ?? path.basename(dir));
            source = { kind: "slice", path: `${shown}/${read.file}`, sliceId, sha256: read.sha256 };
            label = `${sliceId} ${read.file}`;
            fileName = read.file;
            const inputs = Array.isArray(read.job.inputs) ? read.job.inputs : [];
            slice = boundedData({
                sliceId,
                createdAt: read.job.createdAt,
                overrides: job.overrides,
                engine: read.job.engine ? { name: read.job.engine.name, version: read.job.engine.version } : undefined,
                placement: read.placementCheck,
                inputs: inputs.map((entry) => {
                    const match = this.sliceMatch({ parentSha: entry?.sha256, sourceKey: entry?.sourceKey, sourcePath: entry?.path });
                    return { label: entry?.label, role: entry?.role, sha256: entry?.sha256, loadedAs: match.layer?.label ?? null,
                        ...(match.layer && !match.owns && { matchedBy: "content" }), ambiguous: match.ambiguous, reason: match.reason };
                }),
            });
            slice.statistics = read.statistics;
            if (job.modifiers) {
                slice.modifiers = job.modifiers;
                slice.modifierDigest = job.modifierDigest;
                slice.exportEligible = editableModifier(job);
            }
        }
        if (/\.3mf$/i.test(fileName)) {
            const picked = gcodeFrom3mf(buffer, input.plate);
            buffer = picked.buffer;
            source = { ...source, plate: picked.plate, plates: picked.plates };
        } else if (input.plate !== undefined) {
            throw new CanvasError("input_invalid", "plate only applies to a .gcode.3mf");
        }
        if (input.transform !== undefined) transform = parseMatrix(input.transform, "transform");
        const replay = input.replay;
        if (replay && source.sha256 !== replay.sha256) throw new CanvasError("slice_mismatch", "The saved re-slice has changed");
        const named = job && slice?.sliceId ? sliceLabel(job, slice.sliceId) : null;
        const layer = await ToolpathLayer.parse(buffer, { label: input.label || named || label, source, transform, frame: transform ? "model" : "bed", slice });
        if (source.plate !== undefined) layer.plateHash = createHash("sha256").update(buffer).digest("hex");
        layer.jobSha256 = jobSha256;
        if (job.modifiers) layer.modifierPlacement = job.placement;
        // A mesh mask's own triangles go to the analysis worker; every volume's outline is served as binary.
        const mask = recorded && maskPositions(recorded);
        if (recorded?.target.shape === "mesh") layer.maskPositions = mask;
        layer.outline = mask ? (mask instanceof Float32Array ? mask : Float32Array.from(mask)) : null;
        layer.setView({ layer: input.layer ?? (this.restoring ? undefined : 0), below: input.below,
            ...(typeof input.syncSection === "boolean" ? { syncSection: input.syncSection } : {}) });
        try {
            layer.overview = await readSliceOverview({ dir: sliceDir, job, sha256: source.sha256, gcode: buffer, tp: layer.tp });
        } catch (error) {
            layer.overview = { error: boundedData(String(error?.message ?? error)) };
        }
        return { layer, root, job, sliceDir, label, named };
    }

    async loadGcode(input, workingDirectory, { activate = true, incoming, expectedKey, legacyAnalysis } = {}) {
        if (input.toolpathKey !== undefined) {
            const { toolpathKey, ...options } = input;
            if (["file", "slice", "sliceDir", "transform", "plate"].some((k) => options[k] !== undefined)) {
                throw new CanvasError("input_invalid", "Give toolpathKey or a new source");
            }
            const entry = await this.boundToolpath(toolpathKey);
            expectedKey = entry.key;
            input = { ...entry.spec, ...options, checkout: entry.spec.checkout };
        }
        const { layer, root, job, sliceDir, label, named } = await this.readToolpath(input, workingDirectory);
        const { source, slice, jobSha256 } = layer;
        const replay = input.replay;
        layer.compares = replay ? [] : await compareSummaries(this.workspacePath, source.sha256, slice?.modifierDigest, jobSha256);
        if (replay) {
            layer.overview.estimates = {
                printTimeS: { value: replay.totals.estimatedPrintS.b, source: "Re-slice result.json" },
                filamentWeightG: { value: replay.totals.filamentWeightG.b, source: "Re-slice result.json" },
            };
        }
        const spec = {};
        for (const key of ["file", "slice", "sliceDir", "plate", "transform", "label", "replay", "reviewedJob"]) if (input[key] !== undefined) spec[key] = input[key];
        if (root) spec.checkout = root;
        // Each G-code is a slice in the list; loading the same one again replaces its entry.
        const key = replay ? `replay:${replay.inputHash}` : input.reviewedJob ? `reviewed:${jobSha256}`
            : input.slice !== undefined ? `slice:${input.slice}` : this.gcodeKey(source.sha256, slice?.modifierDigest, jobSha256, sliceDir);
        const expected = this.slices.get(expectedKey);
        if (expectedKey && (expectedKey !== key || (expected?.jobSha256 && expected.jobSha256 !== jobSha256 &&
            (!legacyAnalysis || expected.parentSha !== job.inputs?.[0]?.sha256)) ||
            (expected?.gcodeSha256 && expected.gcodeSha256 !== source.sha256))) {
            if (expected) expected.stale = true;
            throw new CanvasError("slice_mismatch", "The selected toolpath has changed since it was listed");
        }
        const previous = this.toolpaths.get(key);
        if (previous) this.server.unregisterToolpath(previous.id);
        if (previous && this.shownSlice === key && !activate) layer.setView({ ...previous.view });
        layer.key = key;
        this.toolpaths.set(key, layer);
        this.server.registerToolpath(layer.id, (index) => layer.pack(index), layer.outline);
        const known = this.slices.get(key);
        const parent = Array.isArray(job.inputs) ? job.inputs.find((i) => typeof i?.sha256 === "string") : null;
        const estimates = layer.overview?.estimates ?? known?.estimates;
        this.slices.set(key, { ...known, key, label: input.label || named || (slice?.sliceId ?? label), sliceId: slice?.sliceId ?? known?.sliceId ?? null,
            inputs: slice ? sliceInputs(job) : undefined, jobSha256, gcodeSha256: source.sha256, stale: false,
            profile: profileFromJob(job), localModifier: boundedData(job.modifiers?.[0]),
            settingsLabel: input.label || (slice?.sliceId ? sliceLabel(job, slice.sliceId, false) : label),
            preset: (job && slicePreset(job)) ?? known?.preset ?? null, estimates,
            engine: slice?.engine ? [slice.engine.name, slice.engine.version].filter(Boolean).join(" ") : known?.engine ?? null,
            createdAt: slice?.createdAt ?? known?.createdAt ?? null, dir: sliceDir ?? known?.dir ?? null, spec,
            parentSha: parent?.sha256 ?? null, sourceKey: parent?.sourceKey, sourcePath: parent?.path, placement: boundedData(job.placement), placementId: undefined, placementError: undefined,
            maskSha256: job.modifiers?.[0]?.target?.file?.sha256 ?? known?.maskSha256 });
        this.associatePlacement(this.slices.get(key));
        this.startSurvival(layer);
        this.dismissedSlices.delete(key);
        if (activate) {
            if (!this.layers.length && !this.doc.key) {
                await this.doc.open([{ label: layer.label, role: "toolpath", sha256: source.sha256, source: { kind: "gcode" } }]);
            }
            if (!this.restoring) this.closeCompare();
            this.shownSlice = key;
            this.sceneSpec = { ...this.sceneSpec, gcode: spec };
            if (!this.restoring) {
                this.recallPlacement();
                const id = this.slices.get(key).placementId;
                if (this.doc.removedPlacements.has(id)) this.doc.setPlacementRemoved(id, false);
            }
        }
        this.evictToolpaths(incoming);
        if (incoming) return;
        if (activate) this.syncPartner(layer);
        if (activate) this.requestSection(input.syncSection);
        const sync = this.changed({ fit: activate && !this.layers.length, camera: input.camera });
        const section = activate ? sync : { applied: false, reason: "the toolpath was loaded without being shown" };
        await this.persistScene();
        if (activate && !this.restoring && this.toolpathParent()) await this.saveSession();
        const warnings = slice?.inputs.filter((i) => i.ambiguous).map((i) => `${i.reason}: ${i.ambiguous.join(", ")}`);
        return { ...layer.summary(), sliceKey: key, toolpathKey: key, profileId: this.slices.get(key).profile?.profileId ?? null,
            section, ...(warnings?.length && { warnings }), ...(job.modifiers && { modifiers: job.modifiers }), notice: TOOLPATH_NOTICE };
    }

    // Keeps at most MAX_TOOLPATHS parsed; the shown toolpath and an open comparison's two stay.
    evictToolpaths(incoming = []) {
        const c = this.openComparison();
        const keep = new Set([...incoming, this.shownSlice, c?.kind === "toolpath" ? c.a : null, c?.kind === "toolpath" ? c.b : null]);
        for (const [key, t] of this.toolpaths) {
            if (this.toolpaths.size <= MAX_TOOLPATHS) break;
            if (keep.has(key)) continue;
            this.server.unregisterToolpath(t.id);
            this.toolpaths.delete(key);
        }
    }

    // Re-reads the compare reports that include the loaded toolpath, after compare_slices writes one.
    async refreshCompares() {
        for (const t of this.toolpaths.values()) t.compares = await compareSummaries(this.workspacePath, t.source?.sha256, t.slice?.modifierDigest, t.jobSha256);
        await this.refreshCatalogue();
        this.changed();
    }

    requireToolpath() {
        if (!this.toolpath) throw new CanvasError("toolpath_empty", "Load G-code first (load_gcode)");
        return this.toolpath;
    }

    // syncSection: true links a Z cut to the layer (turning it on); false unlinks it and leaves the cut where it is.
    requestSection(on) {
        if (on === undefined || !this.layerLink("z").available) return;
        this.layerUnlinked = !on;
        if (on) this.section = { ...this.section, enabled: true, axis: "z" };
    }

    // Derive the plane on every scene transition, including a same-index switch or a legacy restore.
    syncSectionToLayer() {
        const link = this.layerLink();
        if (this.toolpath && this.toolpath.view.syncSection !== link.linked) this.toolpath.setView({ syncSection: link.linked });
        const bounds = this.sceneBounds();
        const { enabled, axis, keep, position } = this.section;
        if (!bounds) return { applied: false, reason: link.reason };
        const plane = axis === "z" && (enabled || position !== null) ? this.printPlane() : null;
        const k = AXES[axis];
        const [lo, hi] = plane?.range ?? [bounds.min[k], bounds.max[k]];
        let next = position === null ? (enabled ? (lo + hi) / 2 : null) : Math.min(hi, Math.max(lo, position));
        if (link.linked) {
            const t = this.comparePair()?.rail ?? this.toolpath;
            const { bedZ, heightMm } = t.layerZ(t.view.layer);
            next = bedZ - heightMm / 2;
        }
        this.section = { enabled, axis, keep, position: next, ...(plane ? { plane } : {}) };
        return link.linked ? { applied: true, positionMm: round(next), plane: "mid-layer slicing plane" }
            : { applied: false, reason: link.reason ?? "section is off" };
    }

    // Applies a view to the shown toolpath, or the layers and window to `target` (the other side of an open
    // comparison, such as the toolpath the rail runs through), then keeps the comparison's two sides together.
    applyToolpathView(input, target = null) {
        const t = this.requireToolpath();
        const { syncSection, visible, ...rest } = input;
        const moved = rest.layer !== undefined || rest.below !== undefined;
        (target ?? t).setView(rest);
        t.setView({ visible });
        if (visible && !this.compareView) this.recallPlacement();
        this.requestSection(syncSection);
        this.syncPartner(target ?? t, { moved });
    }

    async gotoLayer(input) {
        if (input.toolpathKey !== undefined) {
            if (input.sliceKey !== undefined) throw new CanvasError("input_invalid", "Give toolpathKey or sliceKey");
            if (input.toolpathKey !== this.shownSlice) throw new CanvasError("not_found", "Select the matching Toolpath");
            if (input.modifier !== undefined) input = { ...input, sliceKey: input.toolpathKey };
        }
        const picks = ["layer", "height", "z", "step", "modifier"].filter((key) => input[key] !== undefined);
        if (picks.length > 1) throw new CanvasError("input_invalid", "Give one of layer, height, z, step or modifier");
        if (input.sliceKey !== undefined && input.modifier === undefined) throw new CanvasError("input_invalid", "sliceKey selects a modifier on a shown toolpath");
        const t = this.requireToolpath();
        if (input.modifier !== undefined) {
            if (this.compareView) throw new CanvasError("input_invalid", "Select the individual toolpath to inspect its modifier");
            const m = t.slice?.modifiers?.[0];
            if (!t.view.visible || !m || (input.sliceKey ?? t.key) !== t.key || (input.modifier !== null && input.modifier !== m.id)) {
                throw new CanvasError("not_found", "Select a modifier on a visible toolpath");
            }
            if (!this.toolpathParent()) throw new CanvasError("not_found", "Load the sliced model to show its modifier");
            if (t.frame !== "model") throw new CanvasError("input_invalid", "Toolpath placement unavailable");
        }
        const view = { below: input.below, hidden: input.hidden, colorBy: input.colorBy, hiddenFilaments: input.hiddenFilaments,
            travel: input.travel, syncSection: input.syncSection };
        // In a toolpath comparison a print height or a step moves the shared rail, which runs through the
        // taller print, so heights above the shorter one's top are reachable whichever side is shown.
        const pair = this.comparePair();
        const target = pair && (input.height !== undefined || input.step !== undefined || (input.layer === undefined && input.below !== undefined)) ? pair.rail : t;
        if (input.layer !== undefined) view.layer = input.layer;
        else if (input.height !== undefined) view.layer = target.layerAt({ height: input.height });
        else if (input.z !== undefined) {
            if (t.frame !== "model") throw new CanvasError("input_invalid", "z is a model coordinate; this toolpath has no placement, so use height");
            view.layer = t.layerAt({ z: input.z });
        } else if (input.step !== undefined) {
            if (!Number.isInteger(input.step)) throw new CanvasError("input_invalid", "step must be an integer");
            view.layer = Math.max(0, Math.min(target.tp.layers.length - 1, target.view.layer + input.step));
        }
        this.applyToolpathView(view, target === t ? null : target);
        if (pair && input.hiddenFilaments) (target === pair.rail ? pair.other : pair.rail).setView({ hiddenFilaments: input.hiddenFilaments });
        if (input.modifier !== undefined) {
            this.slices.get(t.key).modifierChoice = { id: t.slice.modifiers[0].id, digest: t.slice.modifierDigest,
                sha256: t.source.sha256, visible: input.modifier !== null };
        }
        const section = this.changed({ camera: input.camera });
        await this.persistScene();
        return {
            layer: t.view.layer,
            layers: t.tp.layers.length,
            view: t.view,
            stats: t.layerStats(t.view.layer),
            ...(pair ? { rail: this.railStatus() } : {}),
            ...(this.selectedModifier() && { modifier: this.selectedModifier() }),
            section: { sync: section, ...(this.layers.length ? this.sectionReport(input.measure === true) : {}) },
            notice: TOOLPATH_NOTICE,
        };
    }

    async inspectJob(input, inspect) {
        if (input.toolpathKey === undefined) return this.run(inspect);
        const target = await this.run((r) => r.jobTarget(input));
        const { layer } = await this.readToolpath({ sliceDir: target.dir, plate: target.plate }, this.workingDirectory, target);
        return { ...inspect(this, layer), toolpathKey: target.key, jobSha256: layer.jobSha256, ...(layer.plateHash && { plateSha256: layer.plateHash }),
            gcodeSha256: layer.source.sha256, frame: layer.frame };
    }

    layerStats(input = {}, t = this.requireToolpath()) {
        const index = input.layer ?? t.view.layer;
        if (!Number.isInteger(index) || index < 0 || index >= t.tp.layers.length) {
            throw new CanvasError("layer_out_of_range", `layer must be an integer from 0 to ${t.tp.layers.length - 1}`);
        }
        return { ...t.layerStats(index), layers: t.tp.layers.length, notice: TOOLPATH_NOTICE };
    }

    inspectPath(input, t = this.requireToolpath()) {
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
            coordinates: t.shifted || t.offsetsDiffer
                ? `${t.frame === "model" ? "from/to in model coordinates; " : ""}fromBed/toBed on the bed (G-code plus the extruder offset); fromGcode/toGcode as written`
                : t.frame === "model" ? "from/to in model coordinates; fromBed/toBed as written" : "bed coordinates as written",
            notice: TOOLPATH_NOTICE,
        };
    }

    // Pick by print height, not the STL point's Z: the layer may be vertical in the model.
    layerForPoint(t, at) {
        const z = apply(t.inverse, at)[2];
        const layers = t.tp.layers;
        let best = 0;
        let bestD = Infinity;
        for (let i = 0; i < layers.length; i++) {
            const { bedZ, heightMm } = t.layerZ(i);
            const d = z > bedZ ? z - bedZ : Math.max(0, bedZ - heightMm - z);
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
            id: t.id, key: this.shownSlice, label: summary.label, source: summary.source, frame: summary.frame, layers: summary.layers,
            extrusionMoves: summary.extrusionMoves, visible: t.view.visible, parent: this.toolpathParent(), view: t.view, currentLayerZMm: round(t.layerZ(t.view.layer).bedZ),
            checks: summary.checks, sectionAlignment: summary.sectionAlignment,
        };
    }

    // The rail line of an open toolpath comparison: one print height, each side's layer there or that it
    // has finished, and the window, line types and travel the two sides share.
    railCaption(c, rail) {
        const sides = ["a", "b"].map((side) => {
            const t = this.toolpaths.get(c[side]);
            if (rail.finished?.side === side) return `${side.toUpperCase()} finished at ${round(rail.finished.topMm, 3)} mm`;
            return `${side.toUpperCase()} layer ${t.view.layer + 1} of ${t.tp.layers.length}`;
        });
        const parts = [`Print Z ${round(rail.heightMm, 3)} mm, as printed: ${sides.join(", ")}`];
        if (rail.below) parts.push(`${rail.below} layer${rail.below === 1 ? "" : "s"} below shown`);
        const view = this.toolpath.view;
        if (view.hidden.length) parts.push(`hidden: ${view.hidden.join(", ")}`);
        if (view.colorBy === "filament" && this.compareView.mode !== "overlay") parts.push("by filament");
        for (const side of ["a", "b"]) {
            const hidden = this.toolpaths.get(c[side]).view.hiddenFilaments;
            if (hidden.length) parts.push(`${side.toUpperCase()} hidden slots: ${hidden.join(", ")}`);
        }
        if (view.travel) parts.push("travel shown");
        return parts.join(", ");
    }

    toolpathCaption() {
        const t = this.toolpath;
        const n = t.tp.layers.length;
        const { bedZ, heightMm, topZ } = t.layerZ(t.view.layer);
        const parts = [`Toolpath ${t.label}: layer ${t.view.layer + 1} of ${n}, print Z ${round(bedZ, 3)} mm (height ${round(heightMm, 3)} mm)`];
        if (t.frame === "model" && t.alignedZ && Math.abs(topZ - bedZ) > 1e-6) parts.push(`model z ${round(topZ, 3)} mm`);
        if (t.frame === "bed") parts.push("bed coordinates");
        if (t.view.below) parts.push(`${t.view.below} layer${t.view.below === 1 ? "" : "s"} below shown`);
        if (t.view.hidden.length) parts.push(`hidden: ${t.view.hidden.join(", ")}`);
        if (t.view.colorBy === "filament") parts.push("by filament");
        if (t.view.hiddenFilaments.length) parts.push(`hidden slots: ${t.view.hiddenFilaments.join(", ")}`);
        if (t.view.travel) parts.push("travel shown");
        return parts.join(", ");
    }
}

// Whether two placed toolpaths lie on the bed in different orientations (not only different positions).
function orientationDiffers(a, b) {
    if (a.frame !== "model" || b.frame !== "model") return false;
    return [0, 1, 2, 4, 5, 6, 8, 9, 10].some((i) => Math.abs(a.inverse[i] - b.inverse[i]) > 1e-6);
}

function unionBounds(a, b) {
    if (!a) return b ?? null;
    if (!b) return a;
    return { min: a.min.map((v, k) => Math.min(v, b.min[k])), max: a.max.map((v, k) => Math.max(v, b.max[k])) };
}

// Section measurement for one layer: loops, hole fits and minimum in-plane wall width.
function sectionDetail(model, axis, position, frame, plane) {
    if (!model) return undefined;
    try {
        return publicResult(sectionMeasure(model, axis, position, frame, { plane }));
    } catch (error) {
        return { error: error.message };
    }
}

function summarizeLayer(layer) {
    return {
        id: layer.id,
        label: layer.label,
        role: layer.role,
        group: layer.group,
        visible: layer.visible,
        cut: layer.cut,
        format: layer.info.format,
        triangles: layer.info.triangles,
        meshIntegrity: layer.meshIntegrity,
        boundsMm: layer.info.boundsMm,
        source: layer.info.source,
    };
}

// A source as given to load, kept so the record and an undo can read it again.
function normalizeSpec(source) {
    return typeof source === "string" ? source : { ...source };
}

function publicSource(source) {
    return { kind: source.kind, path: source.path, ref: source.ref, commit: source.commit, pinned: source.kind === "pinned" || undefined };
}

const samePath = (a, b) => a.info.source.path === b.info.source.path;

// Versions share the base model's frame. A bounding box far from the base's suggests another origin.
function frameWarning(base, layer) {
    const [b, l] = [base.bounds, layer.bounds];
    const diag = Math.hypot(...b.max.map((v, k) => v - b.min[k])) || 1;
    const centre = (x) => x.min.map((v, k) => (v + x.max[k]) / 2);
    const [cb, cl] = [centre(b), centre(l)];
    const offset = Math.hypot(...cb.map((v, k) => v - cl[k]));
    return offset > Math.max(1, diag / 2)
        ? `${layer.label} is centred ${round(offset, 1)} mm from ${base.label}; it may not share the model's origin, so overlays can be misleading`
        : null;
}

function cleanSummary(summary) {
    if (summary === undefined || summary === null) return undefined;
    if (typeof summary !== "string") throw new CanvasError("input_invalid", "summary must be text");
    return summary.trim().slice(0, 500) || undefined;
}
