// SPDX-License-Identifier: MIT
// Regions: where a local modifier applies, shared by every Version of one Model. A volume is in model (STL)
// coordinates and follows each placement; a Print Z range is millimetres above the bed. Never settings.
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { regionLabel } from "./inputs.mjs";
import { pinnedMask, positionsSha256 } from "./masks.mjs";
import { checkTarget } from "./modifiers.mjs";
import { writeJson } from "./review.mjs";
import { regionCaption } from "../web/review.js";

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
const HEX64 = /^[a-f0-9]{64}$/;
const text = (s) => typeof s === "string" && s.trim() ? s.trim() : null;
const object = (v) => v && typeof v === "object" && !Array.isArray(v);

export const MODEL_KEY = /^model:[a-f0-9]{16}$/;
export const REGION_ID = /^region:[a-f0-9]{64}$/;

/** The Model key: the base Version's source location, so adding or removing other Versions keeps it. */
export const modelKey = (location) => `model:${digest(["print-review/model@1", location]).slice(0, 16)}`;

export const regionFrame = (target) => (target.shape === "height" ? "print" : "model");

/** Identity is the Model, frame and canonical target; a mesh is its triangles, not the path it was read from. */
export function regionId(model, target, meshSha256) {
    const shape = target.shape === "mesh" ? { shape: "mesh" } : target;
    return `region:${digest(["print-review/region@1", model, regionFrame(target), shape, target.shape === "mesh" ? meshSha256 : null])}`;
}

/** A Region record from a target (and, for a mesh, its triangles' hash and summary). Name and source aren't identity. */
export function makeRegion(model, raw, { meshSha256, mask, source } = {}) {
    const target = checkTarget(raw);
    const mesh = target.shape === "mesh";
    if (mesh && (!HEX64.test(meshSha256 ?? "") || !object(mask) || !Number.isInteger(mask.triangles) || !HEX64.test(target.file?.sha256 ?? ""))) {
        throw new CanvasError("invalid_input", "An STL mask Region needs its pinned triangles");
    }
    return { regionId: regionId(model, target, meshSha256), model, frame: regionFrame(target), target,
        ...(mesh && { meshSha256, mask }), ...(object(source) && { source }) };
}

export const regionTitle = (r) => regionCaption({ name: r.name, label: regionLabel(r) });

const schema = "print-review/regions@1";
const catalogueFile = (workspace) => path.join(workspace, "files", "print-review", "regions.json");
export const maskCopy = (workspace, fileSha256) => path.join(workspace, "files", "print-review", "masks", `${fileSha256}.stl`);
const writers = new Map();
const panels = new Set();

export function watchRegions(panel) {
    panels.add(panel);
    return () => panels.delete(panel);
}

function checked(r, ids) {
    if (!object(r) || !MODEL_KEY.test(r.model ?? "") || !REGION_ID.test(r.regionId ?? "") || ids.has(r.regionId) ||
        (r.name != null && !text(r.name)) || (r.source !== undefined && !object(r.source))) throw new Error("invalid Region");
    let target;
    try {
        target = makeRegion(r.model, r.target, r).target;
    } catch {
        throw new Error("invalid Region target");
    }
    if (regionId(r.model, target, r.meshSha256) !== r.regionId || r.frame !== regionFrame(target)) throw new Error("invalid Region identity");
}

export async function readRegions(workspace) {
    const empty = { schema, regions: [] };
    if (!workspace) return empty;
    const file = catalogueFile(workspace);
    try {
        if (!(await lstat(file)).isFile()) throw new Error("expected a regular file");
        const data = JSON.parse(await readFile(file, "utf8"));
        if (data?.schema !== schema || !Array.isArray(data.regions)) throw new Error("unknown format");
        const ids = new Set();
        for (const r of data.regions) {
            checked(r, ids);
            ids.add(r.regionId);
        }
        return data;
    } catch (error) {
        if (error.code === "ENOENT") return empty;
        throw new CanvasError("region_catalogue_invalid", `Cannot read Regions: ${error.message}`);
    }
}

const unavailable = (why) => { throw new CanvasError("mask_unavailable", `Mask unavailable: ${why}`); };

/** The Region's pinned mask, read back as the slicers receive it: same bytes, orientation and triangles. */
export async function readRegionMask(workspace, r) {
    let bytes;
    try {
        bytes = await readFile(maskCopy(workspace, r.target.file.sha256));
    } catch {
        unavailable("the pinned copy is missing");
    }
    if (sha256(bytes) !== r.target.file.sha256) unavailable("the pinned copy changed");
    let positions;
    try {
        positions = pinnedMask(bytes, r.mask.reversed === true, "region");
    } catch {
        unavailable("the pinned copy is not a readable STL");
    }
    if (positions.length / 9 !== r.mask.triangles || positionsSha256(positions) !== r.meshSha256) unavailable("the pinned copy has other triangles");
    return { bytes, positions, file: r.target.file, summary: r.mask };
}

async function pinCopy(workspace, fileSha256, bytes) {
    if (sha256(bytes) !== fileSha256) throw new CanvasError("invalid_input", "Mask bytes don't match their SHA-256");
    const file = maskCopy(workspace, fileSha256);
    try {
        if (sha256(await readFile(file)) === fileSha256) return;
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
    try {
        await writeFile(temp, bytes, { flag: "wx" });
        await rename(temp, file);
    } catch (error) {
        await unlink(temp).catch(() => undefined);
        throw error;
    }
}

// Serialize the read/merge/replace across panels, like Slice profiles. An unreadable catalogue is never replaced.
export async function storeRegion(workspace, region, { name, bytes } = {}) {
    if (!workspace) throw new CanvasError("workspace_unavailable", "Saving a Region requires a session workspace");
    if (name !== undefined && typeof name !== "string") throw new CanvasError("invalid_input", "Expected a Region name");
    const update = async () => {
        const data = await readRegions(workspace);
        if (bytes && region.target.shape === "mesh") await pinCopy(workspace, region.target.file.sha256, bytes);
        let current = data.regions.find((r) => r.regionId === region.regionId);
        if (!current) {
            const { regionId: id, model, frame, target, meshSha256, mask, source } = region;
            current = { regionId: id, model, frame, target, ...(meshSha256 && { meshSha256, mask }), ...(source && { source }),
                createdAt: new Date().toISOString() };
            data.regions.push(current);
        }
        if (name !== undefined) current.name = text(name);
        await writeJson(catalogueFile(workspace), data);
        for (const panel of panels) {
            if (panel.workspacePath !== workspace || panel.closed) continue;
            panel.savedRegions = new Map(data.regions.map((r) => [r.regionId, r]));
            panel.regionError = null;
            panel.changed();
        }
        return current;
    };
    const pending = (writers.get(workspace) ?? Promise.resolve()).then(update, update);
    writers.set(workspace, pending);
    try {
        return await pending;
    } finally {
        if (writers.get(workspace) === pending) writers.delete(workspace);
    }
}
