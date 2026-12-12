// SPDX-License-Identifier: AGPL-3.0-or-later
// Scene state for one canvas instance: layers, diff report, section and camera.
// The canvas only displays diff reports (format in docs/development.md); it never decides acceptance itself.

import { writeFile, stat } from "node:fs/promises";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { parseStl, describeBounds, sectionStats, round, AXES } from "./stl.mjs";
import { resolveCheckout, readSource, readDiffFolder, resolveWriteTarget } from "./sources.mjs";
import { InstanceServer, newId } from "./server.mjs";

// Grey baseline, green added and red removed material, matching common diff overlays.
const BASELINE = { color: [0.65, 0.65, 0.7], opacity: 0.18 };
const ADDED = [0.1, 0.8, 0.2];
const REMOVED = [0.95, 0.15, 0.1];
const CANDIDATE = [0.33, 0.55, 0.95];
const PALETTE = [[0.72, 0.75, 0.8], [0.33, 0.55, 0.95], [0.95, 0.6, 0.2], [0.65, 0.4, 0.9], [0.2, 0.75, 0.75]];
const CAMERAS = ["iso", "top", "bottom", "front", "back", "left", "right"];
const VISUAL_NOTICE = "Visual overlay only - not an acceptance result. Use a geometric diff report for a verdict.";
const REPORT_NOTICE = "Overlay is a visual aid. The status shown is the diff report's, quoted verbatim.";
const REPORT_KEYS = ["status", "reason", "tolerance_mm3", "volumes_mm3", "byte_identical", "net_boolean_volume_delta_mm3",
    "raw_signed_volume_delta_mm3", "delta_disagreement_mm3", "surface_area_delta_mm2", "diagnostic_bounds_mm", "topology_note"];

export class Review {
    constructor({ title, checkout, workingDirectory }) {
        this.title = title || "Print review";
        this.defaultCheckout = checkout;
        this.workingDirectory = workingDirectory;
        this.version = 0;
        this.layers = [];
        this.positions = new Map();
        this.diff = null;
        this.section = { enabled: false, axis: "z", position: null, keep: "below" };
        this.view = { preset: "iso", version: 0 };
        this.error = null;
        this.queue = Promise.resolve();
        this.server = new InstanceServer(() => this.publicState(), (message) => this.handleUi(message));
    }

    // Changes made with the panel's own controls, so status and screenshots match what the maintainer sees.
    handleUi(message) {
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
            this.section = { enabled, axis, keep, position: Math.min(bounds.max[k], Math.max(bounds.min[k], position)) };
        } else if (message.kind === "camera") {
            if (!CAMERAS.includes(message.preset)) throw new Error("bad camera update");
            this.view = { preset: message.preset, version: this.view.version };
        } else {
            throw new Error("unknown update");
        }
        this.changed();
    }

    async start() {
        await this.server.start();
        return this;
    }

    close() {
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
        this.changed({ fit: true, camera });
        return { loaded: layers.map(summarizeLayer), layerCount: this.layers.length, sceneBoundsMm: describeBounds(this.sceneBounds()) };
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
        this.changed({ fit: true, camera });
        return { diff, layers: this.layers.map(summarizeLayer), sceneBoundsMm: describeBounds(this.sceneBounds()) };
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

    setSection(input) {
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
        this.section = {
            enabled: input.enabled ?? true,
            axis,
            position,
            keep: input.keep ?? this.section.keep,
        };
        this.changed();
        return this.sectionReport();
    }

    sectionReport() {
        const bounds = this.sceneBounds();
        const { enabled, axis, position, keep } = this.section;
        if (!bounds || position === null) return { enabled: false };
        const k = AXES[axis];
        return {
            enabled,
            axis,
            keep,
            positionMm: round(position),
            heightAboveLowestPointMm: round(position - bounds.min[k]),
            fraction: round((position - bounds.min[k]) / (bounds.max[k] - bounds.min[k] || 1), 4),
            loadedRangeMm: [round(bounds.min[k]), round(bounds.max[k])],
            layers: this.layers.map((layer) => ({
                label: layer.label,
                role: layer.role,
                visible: layer.visible,
                ...sectionStats(this.positions.get(layer.id), axis, position),
            })),
        };
    }

    setCamera(preset) {
        if (preset) this.changed({ camera: preset });
    }

    captionLines() {
        const lines = [this.layers.filter((l) => l.visible).map((l) => `${l.label} (${l.role})`).join(" | ") || "(empty)"];
        const bounds = this.sceneBounds();
        if (this.section.enabled && bounds && this.section.position !== null) {
            const k = AXES[this.section.axis];
            lines.push(`Section ${this.section.axis} = ${round(this.section.position, 2)} mm export coordinates, `
                + `${round(this.section.position - bounds.min[k], 2)} mm above lowest point, keeping ${this.section.keep}`);
        }
        if (this.diff?.mode === "report") {
            lines.push(`Diff report status: ${this.diff.report.status ?? "(none)"} - ${this.diff.report.reason ?? ""}`);
        } else if (this.diff?.mode === "visual") {
            lines.push(VISUAL_NOTICE);
        }
        return lines;
    }

    async screenshot({ camera, width = 1200, height = 800, caption = true, saveTo, timeoutMs = 30000 }, workingDirectory) {
        if (!this.layers.length) throw new CanvasError("scene_empty", "Load a mesh before taking a screenshot");
        let target;
        if (saveTo) {
            if (path.isAbsolute(saveTo)) target = path.resolve(saveTo);
            else {
                const root = await this.checkout(undefined, workingDirectory);
                if (!root) throw new CanvasError("checkout_required", "Relative saveTo needs a git checkout; use an absolute path");
                target = await resolveWriteTarget(root, saveTo);
            }
            try {
                if (!(await stat(path.dirname(target))).isDirectory()) throw new Error();
            } catch {
                throw new CanvasError("path_invalid", `saveTo folder does not exist: ${path.dirname(saveTo)}`);
            }
        }
        if (camera) this.setCamera(camera);
        const png = await this.server.requestScreenshot({
            version: this.version,
            fit: Boolean(camera),
            width,
            height,
            caption: caption ? this.captionLines() : null,
        }, timeoutMs);
        if (png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) {
            throw new CanvasError("screenshot_failed", "The view returned data that is not a PNG");
        }
        if (target) await writeFile(target, png);
        const lines = [
            `Rendered ${width}x${height} PNG (${png.length} bytes), camera ${this.view.preset}.`,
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
        };
    }

    status() {
        return {
            ...this.summary(),
            error: this.error,
            attachedViews: this.server.attachedViews,
            viewReport: this.server.clientReport,
        };
    }

    statusText() {
        if (this.error) return `Error: ${this.error}`;
        if (this.diff?.mode === "report") return `Diff report: ${this.diff.report.status ?? "no status"}`;
        if (this.diff?.mode === "visual") return "Visual overlay (not a verdict)";
        return `${this.layers.length} layer${this.layers.length === 1 ? "" : "s"}`;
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
        };
    }
}

function summarizeLayer(layer) {
    return {
        label: layer.label,
        role: layer.role,
        visible: layer.visible,
        format: layer.info.format,
        triangles: layer.info.triangles,
        boundsMm: layer.info.boundsMm,
        source: layer.info.source,
    };
}
