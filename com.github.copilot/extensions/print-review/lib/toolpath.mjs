// SPDX-License-Identifier: MIT
// A loaded toolpath in the scene: where it came from, how bed coordinates map to model coordinates,
// the current layer window and filters, and the per-layer geometry served to the viewer.

import { createHash } from "node:crypto";
import { readFile, lstat, open } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { parseGcode, ROLES, ROLE_COLORS, EXTRUDE, TRAVEL, WIPE, MAX_TOOL, summarizeHeader } from "./gcode.mjs";
import { readZip } from "./zip.mjs";
import { gcodeBedOffset, moveXY, translationXY } from "./extruder-offset.mjs";
import { apply } from "./mesh.mjs";
import { readRecordedModifier } from "./modifiers.mjs";
export { apply };

export const SLICE_SCHEMA = "print-review/slice@1";
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_GCODE_BYTES = 1024 * 1024 * 1024;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const MAX_WINDOW_LAYERS = 200;
const MAX_BEAD_HEIGHT = 2;
// Floats per served segment: x0 y0 z0 x1 y1 z1 (model coordinates), width, height, role + 32 * kind + 128 * tool.
// Width and height are the slicer's nominal bead size in mm; 0 means the G-code doesn't state it.
export const SEGMENT_FLOATS = 9;

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const round = (v, d = 3) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

/**
 * A 4 x 4 row-major matrix acting on column vectors [x, y, z, 1]: four rows of four numbers, or a flat
 * list of 16. The last row must be 0 0 0 1 (placements are affine).
 */
export function parseMatrix(value, what) {
    const flat = Array.isArray(value) && value.length === 4 && value.every(Array.isArray) ? value.flat() : value;
    if (!Array.isArray(flat) || flat.length !== 16 || !flat.every((v) => typeof v === "number" && Number.isFinite(v))) {
        throw new CanvasError("transform_invalid", `${what} must be a 4x4 matrix (four rows of four numbers, row-major)`);
    }
    if (Math.abs(flat[12]) > 1e-9 || Math.abs(flat[13]) > 1e-9 || Math.abs(flat[14]) > 1e-9 || Math.abs(flat[15] - 1) > 1e-9) {
        throw new CanvasError("transform_invalid", `${what} must be affine: its last row must be 0 0 0 1`);
    }
    const det = flat[0] * (flat[5] * flat[10] - flat[6] * flat[9]) - flat[1] * (flat[4] * flat[10] - flat[6] * flat[8])
        + flat[2] * (flat[4] * flat[9] - flat[5] * flat[8]);
    if (Math.abs(det) < 1e-9) throw new CanvasError("transform_invalid", `${what} is singular`);
    return flat;
}

export function multiply(a, b) {
    const out = new Array(16).fill(0);
    for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) for (let k = 0; k < 4; k++) out[r * 4 + c] += a[r * 4 + k] * b[k * 4 + c];
    return out;
}

export function invertAffine(m) {
    const [a, b, c, tx, d, e, f, ty, g, h, i, tz] = m;
    const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    const r = [
        (e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det,
        (f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det,
        (d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det,
    ];
    return [
        r[0], r[1], r[2], -(r[0] * tx + r[1] * ty + r[2] * tz),
        r[3], r[4], r[5], -(r[3] * tx + r[4] * ty + r[5] * tz),
        r[6], r[7], r[8], -(r[6] * tx + r[7] * ty + r[8] * tz),
        0, 0, 0, 1,
    ];
}

// Only a placement preserving +Z has a single increasing model-Z coordinate per layer.
function zPreserving(m) {
    return Math.abs(m[2]) < 1e-9 && Math.abs(m[6]) < 1e-9 && Math.abs(m[8]) < 1e-9 && Math.abs(m[9]) < 1e-9 && Math.abs(m[10] - 1) < 1e-9;
}

/** Reads a regular (non-symlink) JSON file of the job folder; returns its value, bytes and sha256. */
export async function readJsonBytes(file, what) {
    let handle;
    try {
        // O_NOFOLLOW and checks on the open handle, so the file can't be swapped for a symlink after a check.
        handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    } catch (error) {
        if (error.code === "ELOOP") throw new CanvasError("slice_invalid", `${what} is a symlink; job files must be regular files in the folder`);
        throw new CanvasError("file_not_found", `${what} not found`);
    }
    let bytes;
    try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_JSON_BYTES) throw new CanvasError("slice_invalid", `${what} is not a readable JSON file under 4 MB`);
        bytes = await handle.readFile();
    } finally {
        await handle.close();
    }
    if (bytes.length > MAX_JSON_BYTES) throw new CanvasError("slice_invalid", `${what} is not a readable JSON file under 4 MB`);
    try {
        return { value: JSON.parse(bytes.toString("utf8")), bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
    } catch (error) {
        throw new CanvasError("slice_invalid", `${what} is not valid JSON (${error.message})`);
    }
}

async function readJsonFile(file, what) {
    return (await readJsonBytes(file, what)).value;
}

// statistics.json is passed back to the agent as data. Bound it so a hostile file can't flood the result.
export function boundedData(value, depth = 0) {
    if (typeof value === "string") return value.length > 200 ? `${value.slice(0, 200)}…` : value;
    if (value === null || typeof value !== "object") return value;
    if (depth >= 6) return "…";
    if (Array.isArray(value)) {
        const out = value.slice(0, 100).map((v) => boundedData(v, depth + 1));
        if (value.length > 100) out.push(`… ${value.length - 100} more`);
        return out;
    }
    const keys = Object.keys(value);
    const out = {};
    for (const key of keys.slice(0, 100)) out[key.slice(0, 100)] = boundedData(value[key], depth + 1);
    if (keys.length > 100) out["…"] = `${keys.length - 100} more keys`;
    return out;
}

/** Picks Metadata/plate_<n>.gcode from a Bambu Studio / Orca .gcode.3mf. */
export function gcodeFrom3mf(buffer, plate) {
    let entries;
    try {
        entries = readZip(buffer, { maxEntryBytes: MAX_GCODE_BYTES });
    } catch (error) {
        throw new CanvasError("gcode_invalid", `Not a readable 3MF: ${error.message}`);
    }
    const plates = [...entries.keys()].map((name) => /^Metadata\/plate_(\d+)\.gcode$/.exec(name)).filter(Boolean)
        .map((m) => Number(m[1])).sort((a, b) => a - b);
    if (!plates.length) throw new CanvasError("gcode_invalid", "The 3MF has no Metadata/plate_N.gcode (it is not a sliced .gcode.3mf)");
    const n = plate ?? plates[0];
    if (!plates.includes(n)) throw new CanvasError("input_invalid", `Plate ${n} is not in the 3MF; it has plate${plates.length === 1 ? "" : "s"} ${plates.join(", ")}`);
    try {
        return { buffer: entries.get(`Metadata/plate_${n}.gcode`)(), plate: n, plates };
    } catch (error) {
        throw new CanvasError("gcode_invalid", `Could not read plate ${n}: ${error.message}`);
    }
}

// The slicer log's first line states why a slice failed. Read at most 4 KB of a regular file.
async function firstLogLine(file) {
    try {
        // O_NOFOLLOW and a check on the open handle, so the file can't be swapped for a symlink.
        const handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
        try {
            if (!(await handle.stat()).isFile()) return null;
            const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0);
            const line = buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/, 1)[0].replace(/[\u0000-\u001f\u007f]/g, " ").trim();
            return line ? line.slice(0, 500) : null;
        } finally {
            await handle.close();
        }
    } catch {
        return null;
    }
}

/**
 * Reads a slice artifact folder (job.json with schema print-review/slice@1, its G-code and an optional
 * statistics.json). The G-code must be a plain file name inside the folder and match job.json's sha256.
 */
export async function readSliceFolder(dir) {
    const { value: job, sha256: jobSha256, bytes: jobBytes } = await readJsonBytes(path.join(dir, "job.json"), "job.json");
    if (!job || typeof job !== "object" || (job.schema !== undefined && job.schema !== SLICE_SCHEMA)) {
        throw new CanvasError("slice_invalid", `job.json has schema ${JSON.stringify(job?.schema ?? null)}, not ${SLICE_SCHEMA}`);
    }
    if (job.gcode === null) {
        // The slicer ran but produced no G-code; job.json records why.
        const exit = Number.isInteger(job.exitCode) ? `exit code ${job.exitCode}` : "no exit code";
        const log = typeof job.log === "string" && NAME.test(job.log) ? job.log : null;
        const first = log ? await firstLogLine(path.join(dir, log)) : null;
        const why = first ? `; the slicer log says ${JSON.stringify(first)}` : "";
        const see = log ? ` See ${log} in the job folder.` : "";
        throw new CanvasError("slice_failed", `Slicing failed and has no G-code (${exit})${why}.${see}`);
    }
    const file = job.gcode?.file;
    if (typeof file !== "string" || !NAME.test(file) || !/\.gcode(\.3mf)?$/i.test(file)) {
        throw new CanvasError("slice_invalid", "job.json gcode.file must be a plain .gcode or .gcode.3mf file name in the job folder");
    }
    const full = path.join(dir, file);
    let info;
    try {
        info = await lstat(full);
    } catch {
        throw new CanvasError("file_not_found", `The toolpath's G-code (${file}) is missing`);
    }
    if (info.isSymbolicLink()) throw new CanvasError("slice_invalid", `${file} is a symlink; job files must be regular files in the folder`);
    if (!info.isFile() || info.size > MAX_GCODE_BYTES) throw new CanvasError("slice_invalid", `${file} is not a file under 1 GB`);
    const buffer = await readFile(full);
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    if (typeof job.gcode.sha256 === "string" && job.gcode.sha256 !== sha256) {
        throw new CanvasError("slice_mismatch", `${file} does not match the sha256 in job.json; the job folder changed after slicing`);
    }
    let transform = null;
    let placementCheck = "no placement in job.json; toolpaths are shown in bed coordinates";
    if (job.placement?.bedToModel !== undefined) {
        transform = parseMatrix(job.placement.bedToModel, "job.json placement.bedToModel");
        if (job.placement.modelToBed !== undefined) {
            const product = multiply(parseMatrix(job.placement.modelToBed, "job.json placement.modelToBed"), transform);
            if (product.some((v, i) => Math.abs(v - IDENTITY[i]) > 1e-6)) {
                throw new CanvasError("slice_invalid", "job.json placement.modelToBed and bedToModel are not inverses");
            }
            placementCheck = "bedToModel and modelToBed are inverses";
        } else {
            placementCheck = "bedToModel only";
        }
    }
    let statistics;
    try {
        statistics = boundedData(await readJsonFile(path.join(dir, "statistics.json"), "statistics.json"));
    } catch (error) {
        if (error.code !== "file_not_found") statistics = { error: error.message };
    }
    const modifier = await readRecordedModifier(dir, job);
    if (modifier && (!transform || !job.placement.modelToBed)) throw new CanvasError("slice_invalid", "Modifier placement is missing");
    return { job, jobSha256, jobBytes, file, buffer, sha256, transform, placementCheck, statistics, modifier };
}

let nextId = 0;

export class ToolpathLayer {
    constructor(tp, { label, source, transform, frame, slice, sliceInfo }) {
        this.id = `tp${++nextId}`;
        this.tp = tp;
        this.label = label;
        this.source = source;
        // G-code is written as bed - extruder offset; `transform` maps the bed to the model, so G-code reaches
        // the model through the offset first. `inverse` is then model to G-code and `bedPlacement` model to bed.
        const { offset, differs } = gcodeBedOffset(tp);
        this.gcodeOffset = differs ? [0, 0] : offset;
        this.offsetsDiffer = differs;
        this.shifted = !differs && (offset[0] !== 0 || offset[1] !== 0);
        this.bedPlacement = invertAffine(transform ?? IDENTITY);
        this.transform = this.shifted ? multiply(transform ?? IDENTITY, translationXY(offset)) : transform ?? IDENTITY;
        this.inverse = invertAffine(this.transform);
        this.frame = frame; // "model" or "bed"
        this.alignedZ = zPreserving(this.transform);
        // Print-up direction (bed +Z) in model coordinates: beads hang below the nozzle along it.
        const up = [this.transform[2], this.transform[6], this.transform[10]];
        const upLength = Math.hypot(...up);
        this.up = up.map((v) => v / upLength);
        // The third row of model-to-bed maps a model point to its print height. Do not assume an
        // arbitrary affine transform supplied with a loose G-code file has a unit print axis.
        this.printPlane = !this.alignedZ && this.up.every((v, i) => Math.abs(v - this.inverse[8 + i]) < 1e-9)
            ? { normal: this.up, offset: this.inverse[11] } : null;
        this.slice = slice ?? null;
        this.sliceInfo = sliceInfo ?? null;
        this.view = { layer: 0, below: 0, hidden: [], colorBy: "role", hiddenFilaments: [], travel: false, syncSection: false, visible: true };
        // Read-only slice summary and matching compare reports for the inspector (set by the scene).
        this.overview = null;
        this.compares = [];
        const present = new Set(Object.keys(tp.totals.roles));
        this.rolesPresent = ROLES.filter((role) => present.has(role));
        this.bounds = this.extrusionBounds();
    }

    static async parse(buffer, options) {
        let tp;
        try {
            tp = await parseGcode(buffer);
        } catch (error) {
            throw new CanvasError("gcode_invalid", `Could not parse the G-code: ${error.message}`);
        }
        if (!tp.layers.length) throw new CanvasError("gcode_invalid", "The G-code has no extruding layers");
        return new ToolpathLayer(tp, options);
    }

    // Model-coordinate z of a layer's top (where the nozzle runs) and of the plane the slicer cut the
    // model at (mid-layer, as Slic3r-family slicers do).
    layerZ(index) {
        const layer = this.tp.layers[index];
        const z = layer.z ?? 0;
        const h = layer.height ?? 0;
        const top = this.alignedZ ? apply(this.transform, [0, 0, z])[2] : null;
        return { bedZ: z, heightMm: h, topZ: top, slicePlaneZ: (top ?? z) - h / 2 };
    }

    // Use the same print Z precision as publicState so the server and viewer agree at layer boundaries.
    railLayers() {
        this.rail ??= this.tp.layers.map((layer) => [round(layer.z ?? 0, 4), round(layer.height ?? 0, 4)]);
        return this.rail;
    }

    // Bead height of a move: its own ;HEIGHT marker, else the layer's Z step (the first layer's Z above
    // the bed), else 0 (unknown). A step over MAX_BEAD_HEIGHT is a gap or a hop, not a layer height.
    moveHeight(i, layer) {
        const h = this.tp.heights[i];
        if (h > 0 && Number.isFinite(h)) return h;
        const lh = layer.height;
        if (lh > 0 && Number.isFinite(lh)) return lh;
        const layers = this.tp.layers;
        if (layers[layer.index] !== layer || !Number.isFinite(layer.z)) return 0;
        const below = layer.index > 0 ? layers[layer.index - 1].z : 0;
        const step = Number.isFinite(below) ? layer.z - below : 0;
        return step > 0 && step <= MAX_BEAD_HEIGHT ? step : 0;
    }

    extrusionBounds() {
        const min = [Infinity, Infinity, Infinity];
        const max = [-Infinity, -Infinity, -Infinity];
        const { tp } = this;
        const first = tp.layers[0].firstMove;
        const dims = { beads: 0, heightFromLayer: 0, widthUnknown: 0, heightUnknown: 0 };
        for (const layer of tp.layers) {
            for (let i = layer.firstMove; i < layer.endMove; i++) {
                if (tp.kind[i] !== EXTRUDE) continue;
                const w = tp.widths[i], h = tp.heights[i];
                const wOk = w > 0 && Number.isFinite(w);
                const hOk = h > 0 && Number.isFinite(h);
                if (!wOk) dims.widthUnknown++;
                if (!hOk && this.moveHeight(i, layer) > 0) dims.heightFromLayer++;
                else if (!hOk) dims.heightUnknown++;
                if (wOk && this.moveHeight(i, layer) > 0) dims.beads++;
            }
        }
        this.dimensions = dims;
        const bedMin = [Infinity, Infinity, Infinity];
        const bedMax = [-Infinity, -Infinity, -Infinity];
        for (let i = first; i < tp.moves; i++) {
            if (tp.kind[i] !== EXTRUDE) continue;
            const [x, y, u, v] = moveXY(tp, i);
            for (const p of [[x, y, tp.pts[i * 3 + 2]], [u, v, tp.pts[i * 3 + 5]]]) {
                const q = apply(this.transform, p);
                const b = [p[0] + this.gcodeOffset[0], p[1] + this.gcodeOffset[1], p[2]];
                for (let k = 0; k < 3; k++) {
                    if (q[k] < min[k]) min[k] = q[k];
                    if (q[k] > max[k]) max[k] = q[k];
                    if (b[k] < bedMin[k]) bedMin[k] = b[k];
                    if (b[k] > bedMax[k]) bedMax[k] = b[k];
                }
            }
        }
        // On the bed, for drawing a placed toolpath as printed.
        this.bedBounds = { min: bedMin, max: bedMax };
        return { min, max };
    }

    // Packed segments of one layer, in model coordinates (see SEGMENT_FLOATS). Recent layers are cached,
    // since the page asks for the same window again as the view moves.
    pack(index) {
        this.packed ??= new Map();
        const hit = this.packed.get(index);
        if (hit) {
            this.packed.delete(index);
            this.packed.set(index, hit);
            return hit;
        }
        const out = this.packLayer(index);
        if (out) {
            this.packed.set(index, out);
            if (this.packed.size > 64) this.packed.delete(this.packed.keys().next().value);
        }
        return out;
    }

    // Match the packed stream, which omits non-spatial commands.
    packedMove(index, segment) {
        const layer = this.tp.layers[index];
        if (Number.isInteger(index) && layer && Number.isInteger(segment) && segment >= 0) {
            for (let i = layer.firstMove; i < layer.endMove; i++) {
                if (this.tp.kind[i] <= WIPE && segment-- === 0) return this.describeMove(i);
            }
        }
        throw new CanvasError("not_found", "Path unavailable");
    }

    packLayer(index) {
        const { tp } = this;
        const layer = tp.layers[index];
        if (!layer) return null;
        let n = 0;
        for (let i = layer.firstMove; i < layer.endMove; i++) if (tp.kind[i] <= WIPE) n++;
        const out = new Float32Array(n * SEGMENT_FLOATS);
        const m = this.transform;
        const p = tp.pts;
        let o = 0;
        for (let i = layer.firstMove; i < layer.endMove; i++) {
            const kind = tp.kind[i];
            if (kind > WIPE) continue;
            const shift = tp.shifts?.[tp.tools[i]];
            for (let s = 0; s < 2; s++) {
                const k = (i + s) * 3;
                const x = p[k] + (shift?.[0] ?? 0), y = p[k + 1] + (shift?.[1] ?? 0), z = p[k + 2];
                out[o++] = m[0] * x + m[1] * y + m[2] * z + m[3];
                out[o++] = m[4] * x + m[5] * y + m[6] * z + m[7];
                out[o++] = m[8] * x + m[9] * y + m[10] * z + m[11];
            }
            const w = tp.widths[i];
            out[o++] = w > 0 && Number.isFinite(w) ? w : 0;
            out[o++] = this.moveHeight(i, layer);
            out[o++] = tp.roles[i] + 32 * kind + 128 * tp.tools[i];
        }
        return out;
    }

    setView(input) {
        this.view = this.viewFor(input);
    }

    viewFor(input) {
        const n = this.tp.layers.length;
        const view = { ...this.view };
        if (input.layer !== undefined) {
            if (!Number.isInteger(input.layer) || input.layer < 0 || input.layer >= n) {
                throw new CanvasError("layer_out_of_range", `layer must be an integer from 0 to ${n - 1}`);
            }
            view.layer = input.layer;
        }
        if (input.below !== undefined) {
            if (!Number.isInteger(input.below) || input.below < 0 || input.below > MAX_WINDOW_LAYERS) {
                throw new CanvasError("input_invalid", `below must be an integer from 0 to ${MAX_WINDOW_LAYERS}`);
            }
            view.below = input.below;
        }
        if (input.hidden !== undefined) {
            if (!Array.isArray(input.hidden) || !input.hidden.every((r) => ROLES.includes(r))) {
                throw new CanvasError("input_invalid", `hidden must list roles from: ${ROLES.join(", ")}`);
            }
            view.hidden = [...new Set(input.hidden)];
        }
        if (input.colorBy !== undefined) {
            if (!["role", "filament"].includes(input.colorBy)) throw new CanvasError("input_invalid", "colorBy must be role or filament");
            view.colorBy = input.colorBy;
        }
        if (input.hiddenFilaments !== undefined) {
            if (!Array.isArray(input.hiddenFilaments) || !input.hiddenFilaments.every((s) => Number.isInteger(s) && s >= 1 && s <= MAX_TOOL)) {
                throw new CanvasError("input_invalid", `hiddenFilaments must list filament slots from 1 to ${MAX_TOOL}`);
            }
            view.hiddenFilaments = [...new Set(input.hiddenFilaments)];
        }
        if (input.travel !== undefined) {
            if (typeof input.travel !== "boolean") throw new CanvasError("input_invalid", "travel must be true or false");
            view.travel = input.travel;
        }
        if (input.syncSection !== undefined) {
            if (typeof input.syncSection !== "boolean") throw new CanvasError("input_invalid", "syncSection must be true or false");
            view.syncSection = input.syncSection;
        }
        if (input.visible !== undefined) {
            if (typeof input.visible !== "boolean") throw new CanvasError("input_invalid", "visible must be true or false");
            view.visible = input.visible;
        }
        return view;
    }

    // The layer containing a print height (bed Z) or a model-coordinate z: the first layer whose top
    // is at or above it.
    layerAt({ height, z }) {
        if (z !== undefined && !this.alignedZ) throw new CanvasError("input_invalid", "This placement changes the print direction; use height (bed Z) instead of model z");
        const layers = this.tp.layers;
        const target = height !== undefined ? height : z;
        const key = height !== undefined ? (i) => layers[i].z : (i) => this.layerZ(i).topZ;
        if (!Number.isFinite(target)) throw new CanvasError("input_invalid", "height or z must be a number");
        if (target < key(0) - (layers[0].height ?? 0) - 1e-6 || target > key(layers.length - 1) + 1e-6) {
            throw new CanvasError("layer_out_of_range",
                `${height !== undefined ? "height" : "z"} ${round(target)} mm is outside the printed range ${round(key(0) - (layers[0].height ?? 0))} to ${round(key(layers.length - 1))} mm`);
        }
        let lo = 0, hi = layers.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (key(mid) >= target - 1e-6) hi = mid;
            else lo = mid + 1;
        }
        return lo;
    }

    layerStats(index) {
        const stats = this.tp.layerStats(index);
        const z = this.layerZ(index);
        const materials = this.overview?.materials;
        return {
            ...stats,
            ...(materials?.length > 1 && { materials: materials.filter((m) => stats.tools ? stats.tools[m.tool] :
                this.tp.usedTools.includes(m.tool) && stats.extrusionMoves).map(({ index, tool, nozzle, material, preset }) =>
                ({ slot: index, tool, nozzle, material, preset })) }),
            toolChanges: this.tp.toolChanges.filter((e) => e.layer === index && e.from !== null).slice(0, 50),
            zMm: round(z.bedZ),
            modelTopZMm: this.frame === "model" && this.alignedZ ? round(z.topZ) : undefined,
            slicePlaneZMm: this.frame === "model" && this.alignedZ ? round(z.slicePlaneZ) : undefined,
            ...(this.printPlane ? { slicePlane: { ...this.printPlane, bedZMm: round(z.slicePlaneZ) } } : {}),
            boundsMm: stats.boundsMm ? { ...stats.boundsMm, frame: "bed" } : null,
            timeNote: "secondsNoAccel is length / commanded feedrate, without acceleration; slicerSecondsFromM73 is the slicer's own estimate at minute resolution (null when the G-code has no M73 R).",
        };
    }

    // Nearest extrusion (or any move with includeTravel) to a model-coordinate point in the layer.
    nearest(point, index, { includeTravel = false } = {}) {
        const { tp } = this;
        const layer = tp.layers[index];
        const q = apply(this.inverse, point);
        let best = -1, bestD = Infinity;
        for (let i = layer.firstMove; i < layer.endMove; i++) {
            const kind = tp.kind[i];
            if (!(kind === EXTRUDE || (includeTravel && (kind === TRAVEL || kind === WIPE)))) continue;
            const [x, y, u, v] = moveXY(tp, i);
            const a = [x, y, tp.pts[3 * i + 2]], b = [u, v, tp.pts[3 * i + 5]];
            const d = segmentDistance(q, a, b);
            if (d < bestD) {
                bestD = d;
                best = i;
            }
        }
        return best < 0 ? null : { move: best, distanceMm: bestD };
    }

    describeMove(i) {
        const info = this.tp.inspect(i);
        const { fromBed: gcodeFrom, toBed: gcodeTo } = info;
        const [dx, dy] = this.tp.offsets?.[info.tool] ?? this.gcodeOffset;
        const onBed = (p) => [round(p[0] + dx, 4), round(p[1] + dy, 4), p[2]];
        return {
            ...info,
            preset: this.overview?.materials?.find((m) => m.index === info.slot)?.preset ?? null,
            ...(this.shifted || this.offsetsDiffer ? { fromBed: onBed(gcodeFrom), toBed: onBed(gcodeTo), fromGcode: gcodeFrom, toGcode: gcodeTo, extruderOffsetMm: [dx, dy] } : {}),
            layer: this.tp.layerOf(i),
            from: apply(this.transform, this.offsetsDiffer ? onBed(gcodeFrom) : gcodeFrom).map((v) => round(v, 4)),
            to: apply(this.transform, this.offsetsDiffer ? onBed(gcodeTo) : gcodeTo).map((v) => round(v, 4)),
            frame: this.frame,
        };
    }

    // First move written on a G-code line (an arc can produce several), or null.
    moveAtLine(line) {
        const lines = this.tp.lines;
        let lo = 0, hi = lines.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (lines[mid] < line) lo = mid + 1;
            else hi = mid;
        }
        return lo < lines.length && lines[lo] === line ? lo : null;
    }

    summary() {
        const { tp } = this;
        const totals = tp.totals;
        const h = tp.header;
        const compare = (parsed, reported, tolerance) => (reported === null || reported === undefined ? null
            : { parsed: round(parsed, 3), reported: round(reported, 3), match: Math.abs(parsed - reported) <= tolerance });
        return {
            id: this.id,
            label: this.label,
            source: this.source,
            frame: this.frame,
            coordinates: this.coordinatesNote(),
            ...(this.shifted ? { extruderOffsetMm: this.gcodeOffset } : {}),
            ...(this.offsetsDiffer ? { toolOffsetsMm: tp.offsets } : {}),
            ...(this.overview?.materials && { materials: this.overview.materials, filamentChanges: this.overview.filamentChanges }),
            sectionAlignment: this.frame === "model" && !this.alignedZ
                ? this.printPlane ? "linked sections follow bed Z in model coordinates" : "the transform does not preserve print height in mm" : undefined,
            layers: tp.layers.length,
            moves: tp.moves,
            extrusionMoves: totals.extrusionMoves,
            maxLayerExtrusionMoves: totals.maxLayerExtrusionMoves,
            gcodeLines: tp.lineCount,
            ...summarizeHeader(tp),
            totals: {
                filamentMm: totals.filamentMm,
                travelMm: totals.travelMm,
                secondsNoAccel: totals.secondsNoAccel,
                beforeFirstLayer: totals.beforeFirstLayer,
                roles: totals.roles,
            },
            checks: {
                layers: compare(tp.layers.length, h.layers, 0),
                filamentMm: tp.usedTools.length > 1 ? null : compare(totals.filamentMm, h.filamentMm, Math.max(0.01, h.filamentMm * 0.001)),
                maxZ: compare(tp.layers.at(-1).z ?? 0, h.maxZ, 0.001),
            },
            slicerTimeSeconds: { model: h.modelTimeSeconds, total: h.totalTimeSeconds },
            boundsMm: { min: this.bounds.min.map((v) => round(v, 3)), max: this.bounds.max.map((v) => round(v, 3)), frame: this.frame },
            slice: this.slice ?? undefined,
            rendering: this.renderingNote(),
            view: this.view,
        };
    }

    coordinatesNote() {
        if (this.offsetsDiffer) return `Per-tool extruder offsets applied in the bed frame${this.frame === "model" ? " before placement" : ""}`;
        const bed = this.shifted ? "G-code coordinates plus the extruder offset" : "bed coordinates as written in the G-code";
        return this.frame === "model" ? `model coordinates (${this.shifted ? bed : "bed coordinates"} mapped through the placement)` : `${this.shifted ? `bed coordinates (${bed})` : bed} (no placement given)`;
    }

    // How extrusions are drawn: nominal beads where the G-code states width and height, lines elsewhere.
    renderingNote() {
        const d = this.dimensions;
        return {
            extrusions: "Nominal beads use the slicer's line width and extend one layer height below the nozzle.",
            beads: d.beads,
            heightFromLayer: d.heightFromLayer,
            linesOnlyWidthUnknown: d.widthUnknown,
            flatHeightUnknown: d.heightUnknown,
        };
    }

    publicState() {
        const { tp } = this;
        return {
            id: this.id,
            label: this.label,
            frame: this.frame,
            alignedZ: this.alignedZ,
            up: this.up,
            // Placed slices are drawn as printed: model-to-bed, row-major. Null in bed coordinates.
            toBed: this.frame === "model" ? [...this.bedPlacement] : null,
            layers: tp.layers.map((layer, i) => {
                const z = this.layerZ(i);
                return [round(z.bedZ, 4), round(z.heightMm, 4), round(z.topZ, 4), layer.extrusionMoves];
            }),
            // filamentMm is counted from the G-code extrusion moves, for the legend's share of each feature.
            roles: this.rolesPresent.map((role) => ({ role, index: ROLES.indexOf(role), color: ROLE_COLORS[role],
                filamentMm: round(tp.totals.roles[role]?.filamentMm ?? 0, 3) })),
            bounds: this.bounds,
            bedBounds: this.bedBounds,
            view: this.view,
            source: { kind: this.source?.kind ?? null, path: this.source?.path ?? null, sliceId: this.source?.sliceId ?? null, plate: this.source?.plate ?? null },
            moves: tp.moves,
            overview: this.overview,
            compares: this.compares,
        };
    }
}

function segmentDistance(p, a, b) {
    const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const ap = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
    const len2 = ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2;
    const t = len2 > 0 ? Math.max(0, Math.min(1, (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / len2)) : 0;
    return Math.hypot(ap[0] - ab[0] * t, ap[1] - ab[1] * t, ap[2] - ab[2] * t);
}
