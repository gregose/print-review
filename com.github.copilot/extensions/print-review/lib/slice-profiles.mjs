// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { overrideLabel, presetRows } from "./inputs.mjs";
import { writeJson } from "./review.mjs";
import { normalizeValue, requestedText } from "./settings.mjs";

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const text = (s) => typeof s === "string" && s.trim() ? s.trim() : null;
const object = (v) => v && typeof v === "object" && !Array.isArray(v);
const sorted = (values) => Object.keys(values).sort().map((k) => [k, values[k]]);
const scalar = (v) => typeof v === "string" || typeof v === "boolean" || Number.isFinite(v);

function recordedOverrides(values) {
    if (!object(values)) return null;
    const overrides = {};
    for (const [raw, value] of Object.entries(values)) {
        const key = raw.replaceAll("-", "_");
        if (!/^[a-z][a-z0-9_]*$/.test(key) || key in overrides ||
            !(Array.isArray(value) ? value.length && value.every(scalar) : scalar(value))) return null;
        overrides[key] = value;
    }
    return overrides;
}

export const presetHash = (preset) => preset.sha256 ?? digest(sorted(preset._config));

// The replayable values stay in the runner's wire format. Only the identity uses
// typed values, so e.g. 0.20 and 0.2 agree but 20 and 20% don't.
function identity({ engine, machine, process, filaments, filamentIds, vendors, overrides }) {
    const settings = sorted(overrides).map(([key, raw]) => {
        const { type, itemType, value } = normalizeValue(key, requestedText(raw));
        return [key, type, itemType, value];
    });
    return `profile:${digest(["print-review/recipe@1", engine, machine, process, filaments, vendors, settings, ...(filamentIds ? [filamentIds] : [])])}`;
}

function localIds(filaments) {
    const filamentIds = filaments.map((f) => f.local?.presetId ?? null);
    return filamentIds.some(Boolean) ? { filamentIds } : {};
}

export function profileFromJob(job) {
    const p = job?.profiles;
    const engine = job?.engine?.id ?? ({ OrcaSlicer: "orca", "Bambu Studio": "bambu" })[job?.engine?.name];
    if (!["orca", "bambu"].includes(engine) || !Array.isArray(p?.filaments) || !p.filaments.length ||
        job.exitCode || !text(job.gcode?.file)) return null;
    const overrides = recordedOverrides(job.overrides);
    if (!overrides) return null;
    const slots = [p.machine, p.process, ...p.filaments];
    if (!slots.every(object) || job.buildPlate !== undefined || p.filaments.some((f) => f.patch)) return null;
    const names = engine === "orca" ? presetRows(job).map((r) => r.requested) : slots.map((s) => text(s.name));
    if (names.length !== slots.length || !names.every(Boolean)) return null;
    const [machine, process, ...filaments] = names;
    const recipe = { engine, machine, process, filaments, ...localIds(p.filaments), vendors: slots.map((s) => text(s.vendor)), overrides };
    const source = p.source;
    const resolution = {
        version: text(job.engine.version), format: text(source?.format), vendor: text(source?.vendor),
        sourceVersion: text(source?.version), hashes: slots.map((s) => text(s.sha256)),
    };
    return { profileId: identity(recipe), ...recipe, resolution };
}

export function installedProfile(engine, catalog, presets, overrides) {
    const { machine, process, filaments } = presets;
    const slots = [machine, process, ...filaments];
    const recipe = { engine: engine.id, machine: machine.name, process: process.name, filaments: filaments.map((s) => s.name),
        ...localIds(filaments), vendors: slots.map((s) => text(s.vendor)), overrides };
    const resolution = {
        version: engine.version, format: engine.id === "orca" ? "orca-opc" : "bambu-json", vendor: machine.vendor,
        sourceVersion: text(catalog.vendors?.[machine.vendor]?.version), hashes: slots.map(presetHash),
    };
    return { profileId: identity(recipe), ...recipe, resolution };
}

export function resolutionChanges(a, b) {
    const differs = (x, y) => x != null && y != null && x !== y;
    const changes = [];
    if (differs(a.version, b.version)) changes.push("engine version");
    if (["format", "vendor", "sourceVersion"].some((k) => differs(a[k], b[k]))) changes.push("preset source");
    if (a.hashes.some((h, i) => differs(h, b.hashes[i]))) changes.push("preset contents");
    return changes;
}

const short = (s) => s.split("@")[0].trim() || s;
export const profileLabel = (p) => p.name || overrideLabel(p.overrides) || [short(p.process), ...p.filaments.map(short)].join(" · ");

const schema = "print-review/slice-profiles@1";
const catalogueFile = (workspace) => path.join(workspace, "files", "print-review", "slice-profiles.json");
const writers = new Map();
const panels = new Set();

export function watchProfiles(panel) {
    panels.add(panel);
    return () => panels.delete(panel);
}

export function shareJobProfile(workspace, profile) {
    for (const panel of panels) {
        if (panel.workspacePath !== workspace || panel.closed || panel.jobProfiles.has(profile.profileId)) continue;
        panel.jobProfiles.set(profile.profileId, profile);
        panel.changed();
    }
}

export async function readProfiles(workspace) {
    const empty = { schema, profiles: [] };
    if (!workspace) return empty;
    const file = catalogueFile(workspace);
    try {
        if (!(await lstat(file)).isFile()) throw new Error("expected a regular file");
        const data = JSON.parse(await readFile(file, "utf8"));
        const ids = new Set();
        if (data?.schema !== schema || !Array.isArray(data.profiles)) throw new Error("unknown format");
        for (const p of data.profiles) {
            if (!object(p) || !["orca", "bambu"].includes(p.engine) || !text(p.machine) || !text(p.process) ||
                !Array.isArray(p.filaments) || !p.filaments.length || !p.filaments.every(text) ||
                (p.filamentIds !== undefined && (!Array.isArray(p.filamentIds) || p.filamentIds.length !== p.filaments.length ||
                    !p.filamentIds.every((id) => id === null || /^orca-local:[a-f0-9]{64}$/.test(id)))) ||
                !Array.isArray(p.vendors) || p.vendors.length !== p.filaments.length + 2 ||
                !recordedOverrides(p.overrides) || !Array.isArray(p.resolution?.hashes) || p.resolution.hashes.length !== p.vendors.length ||
                (p.name != null && !text(p.name)) || identity(p) !== p.profileId || ids.has(p.profileId)) throw new Error("invalid recipe");
            ids.add(p.profileId);
        }
        return data;
    } catch (error) {
        if (error.code === "ENOENT") return empty;
        throw new CanvasError("profile_catalogue_invalid", `Cannot read Slice profiles: ${error.message}`);
    }
}

// Serialize the entire read/merge/replace across panels, including inline renames.
export async function storeProfile(workspace, profile, { name, refresh = false } = {}) {
    if (!workspace) throw new CanvasError("workspace_unavailable", "Saving a Slice profile requires a session workspace");
    if (name !== undefined && typeof name !== "string") throw new CanvasError("invalid_input", "Expected a profile name");
    const update = async () => {
        const data = await readProfiles(workspace);
        let current = data.profiles.find((p) => p.profileId === profile.profileId);
        if (!current) {
            current = { ...profile };
            data.profiles.push(current);
        } else if (refresh || !resolutionChanges(current.resolution, profile.resolution).length) {
            const next = profile.resolution;
            for (const key of ["version", "format", "vendor", "sourceVersion"]) {
                if (next[key] != null) current.resolution[key] = next[key];
            }
            current.resolution.hashes = next.hashes.map((hash, i) => hash ?? current.resolution.hashes[i]);
        }
        if (name !== undefined) current.name = text(name);
        await writeJson(catalogueFile(workspace), data);
        for (const panel of panels) {
            if (panel.workspacePath !== workspace || panel.closed) continue;
            panel.savedProfiles = new Map(data.profiles.map((p) => [p.profileId, p]));
            panel.profileError = null;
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
