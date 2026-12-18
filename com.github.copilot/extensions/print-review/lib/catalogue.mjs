// SPDX-License-Identifier: MIT
// Helpers for the panel's lists: slice folders in the session workspace that were sliced from a loaded
// model version, the enclosed volume of a mesh, and the short form of a compare_slices result that a
// toolpath comparison keeps.

import { lstat, open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { boundedData, readJsonBytes } from "./toolpath.mjs";
import { printEstimates } from "./evidence.mjs";
import { isBookkeeping, overrideLabel, poseLabel, regionLabel, settingLabel, sliceInputs, slicePreset } from "./inputs.mjs";
import { regionCaption } from "../web/review.js";
import { specOf } from "./settings.mjs";
import { headerTotals } from "./gcode.mjs";
import { profileFromJob } from "./slice-profiles.mjs";

export { poseLabel, settingLabel, slicePreset };

// Slice ids the canvas generates (time and a hash) aren't readable; those slices are named by what was asked for.
const GENERATED_ID = /^\d{8}-\d{6}Z-[0-9a-f]{6}$/;

/**
 * A slice's name in the panel says what differs from its preset: the overrides, or "Default" when the
 * job records none, then how the placement turned the model, if it did. A slice whose job doesn't record
 * overrides keeps its own id unless the id is generated. The preset is listed separately (slicePreset).
 */
export function sliceLabel(job, name, includePose = true) {
    const id = typeof job?.sliceId === "string" ? job.sliceId : name;
    const recorded = job?.overrides && typeof job.overrides === "object" && !Array.isArray(job.overrides);
    if (!recorded && !GENERATED_ID.test(id)) return id;
    const m = job?.modifiers?.[0];
    const settings = m?.target ? modifierLabel(m) : (recorded && overrideLabel(job.overrides)) || "Default";
    const pose = includePose && poseLabel(job?.placement);
    return pose ? `${settings}; ${pose}` : settings;
}

// The local change as its Region ("Print Z 5–10 mm", "Lid · Box 20 × 12 × 4 mm"), then its values.
export function modifierLabel(m) {
    const { label, kind, requested } = m;
    const shape = String(m.target?.shape ?? "region");
    const subject = regionCaption({ name: label, label: regionLabel(m) ?? shape.charAt(0).toUpperCase() + shape.slice(1) });
    const values = Object.entries(requested ?? {}).map(([k, v]) => `${settingLabel(k)} ${v}${k === "layer_height" ? " mm" : ""}`);
    return `${subject} · ${kind === "settings" ? values.join(", ") : String(kind).replace("_", " ")}`;
}

const GCODE_FILE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,200}\.gcode$/i;
const HEAD_BYTES = 16 * 1024;
// Prusa-style slicers write the totals before a trailing config block of tens of KB.
const TAIL_BYTES = 256 * 1024;
// Folder and G-code hash to estimates, so listing slices again doesn't re-read them.
const estimateCache = new Map();
const MAX_CACHED = 500;

/**
 * Print time, filament length and weight without parsing a listed slice's toolpath. A parsed
 * slice's overview replaces these estimates.
 */
export async function sliceEstimates(dir, job) {
    const key = typeof job?.gcode?.sha256 === "string" ? `${dir}\n${job.gcode.sha256}` : null;
    if (key && estimateCache.has(key)) return estimateCache.get(key);
    const out = await readEstimates(dir, job);
    if (key) {
        if (estimateCache.size >= MAX_CACHED) estimateCache.delete(estimateCache.keys().next().value);
        estimateCache.set(key, out);
    }
    return out;
}

async function readEstimates(dir, job) {
    let stats = null;
    try {
        const file = path.join(dir, "statistics.json");
        const info = await lstat(file);
        if (info.isFile() && info.size <= MAX_JOB_BYTES) stats = JSON.parse(await readFile(file, "utf8"))?.summary ?? null;
    } catch {
        stats = null;
    }
    let h = null;
    const name = job?.gcode?.file;
    if (typeof name === "string" && GCODE_FILE.test(name)) {
        let handle;
        try {
            const file = path.join(dir, name);
            const info = await lstat(file);
            if (info.isFile()) {
                handle = await open(file, "r");
                const head = Buffer.alloc(Math.min(HEAD_BYTES, info.size));
                await handle.read(head, 0, head.length, 0);
                const tail = Buffer.alloc(Math.min(TAIL_BYTES, Math.max(0, info.size - head.length)));
                await handle.read(tail, 0, tail.length, info.size - tail.length);
                h = headerTotals(`${head.toString("utf8")}\n${tail.toString("utf8")}`);
            }
        } catch {
            h = null;
        } finally {
            await handle?.close().catch(() => undefined);
        }
    }
    return printEstimates(h, stats);
}

// Units that read as noise after a value ("2 count").
const UNITLESS = new Set(["count", "ratio", "tool"]);

/** The settings that differ, readable and without bookkeeping keys. Safe to run on an already tidied list. */
export function tidyChanges(changes) {
    return (Array.isArray(changes) ? changes : []).filter((c) => c && typeof c.key === "string" && !isBookkeeping(c.key))
        .map(({ unit: _saved, label: _label, ...c }) => {
            const unit = specOf(c.key)?.unit;
            return { ...c, label: settingLabel(c.key), ...(unit && !UNITLESS.has(unit) ? { unit } : {}) };
        });
}

const SLICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_FOLDERS = 200;
const MAX_JOB_BYTES = 1 << 20;

// Read just the header, including for a saved comparison whose folder is outside the catalogue.
export async function jobHeader(dir) {
    const file = path.join(dir, "job.json");
    try {
        const info = await lstat(file);
        if (!info.isFile() || info.size > MAX_JOB_BYTES) return null;
        const { value: job, sha256: jobSha256 } = await readJsonBytes(file, "job.json");
        return { job, jobSha256 };
    } catch {
        // The catalogue skips missing or unreadable jobs. Opening one reports the read error.
        return null;
    }
}

/**
 * Slice folders under files/print-review/slices whose job.json lists an input with one of `hashes`.
 * Metadata only: the G-code is read when the slice is shown. Unreadable folders are skipped.
 */
export async function findSlices(workspace, hashes, profiles) {
    if (!workspace || (!hashes.size && !profiles)) return [];
    const dir = path.join(workspace, "files", "print-review", "slices");
    let names;
    try {
        if ((await lstat(dir)).isSymbolicLink()) return [];
        names = (await readdir(dir)).filter((n) => SLICE_ID.test(n)).sort().slice(0, MAX_FOLDERS);
    } catch {
        return [];
    }
    const out = [];
    for (const name of names) {
        const header = await jobHeader(path.join(dir, name));
        if (!header) continue;
        const { job, jobSha256 } = header;
        const profile = profileFromJob(job);
        if (profiles && profile && !profiles.has(profile.profileId)) profiles.set(profile.profileId, profile);
        const inputs = Array.isArray(job?.inputs) ? job.inputs : [];
        const parent = inputs.find((i) => typeof i?.sha256 === "string" && hashes.has(i.sha256));
        if (!parent) continue;
        const entry = boundedData({
            key: `slice:${name}`,
            jobSha256,
            sliceId: name,
            label: sliceLabel(job, name),
            settingsLabel: sliceLabel(job, name, false),
            inputs: sliceInputs(job),
            preset: slicePreset(job),
            maskSha256: typeof job.modifiers?.[0]?.target?.file?.sha256 === "string" ? job.modifiers[0].target.file.sha256 : undefined,
            estimates: await sliceEstimates(path.join(dir, name), job),
            parentSha: parent.sha256,
            sourcePath: parent.path,
            sourceKey: parent.sourceKey,
            placement: job.placement,
            createdAt: typeof job.createdAt === "string" ? job.createdAt : null,
            engine: job.engine ? [job.engine.name, job.engine.version].filter((v) => typeof v === "string").join(" ") : null,
            dir: path.join(dir, name),
            spec: { slice: name },
        });
        out.push({ ...entry, profile, gcodeSha256: job.gcode?.sha256, localModifier: boundedData(job.modifiers?.[0]) });
    }
    return out;
}

const TOTALS = ["estimatedPrintS", "filamentWeightG", "filamentLengthMm"];

function filamentDetail({ index, a, b, material, preset, headerWeightG, weightG, status }) {
    const weight = headerWeightG?.delta != null ? headerWeightG : weightG ?? headerWeightG;
    const name = (m) => m?.material || m?.preset?.split(" @")[0];
    const labels = [...new Set([name(a), name(b)].filter(Boolean))];
    const reason = { added: "Slot only in B", removed: "Slot only in A", unmatched: "Filament presets differ or are unverified" };
    return {
        index, material: material || labels.join(" → ") || preset?.split(" @")[0] || "Filament",
        a: weight?.baseline ?? a?.weightG ?? a?.totalUsedG ?? null,
        b: weight?.candidate ?? b?.weightG ?? b?.totalUsedG ?? null,
        delta: weight?.delta ?? null, source: weight?.source ?? null, reason: weight?.reason ?? (weight ? null : reason[status]),
    };
}

// Only list types extruded on at least one side.
function materialDetail(block) {
    if (!block?.roles) return null;
    const row = (role, moves, weight) => ({
        role, a: weight?.baseline ?? null, b: weight?.candidate ?? null, delta: weight?.delta ?? null,
        ...(weight?.status === "unavailable" ? { reason: weight.reason ?? null } : {}),
        moves: { a: moves?.baseline ?? null, b: moves?.candidate ?? null },
    });
    const rows = Object.entries(block.roles).filter(([, r]) => r.moves?.baseline || r.moves?.candidate)
        .map(([role, r]) => row(role, r.moves, r.observed?.weightG));
    if (!rows.length) return null;
    return block.total ? { rows, total: row("total", block.total.moves, block.total.observed?.weightG) } : { rows };
}

/** What a toolpath comparison shows from a compare_slices result: estimates, settings that differ, comparability. */
export function compareDetail(result) {
    const support = materialDetail(result?.support);
    const auxiliary = materialDetail(result?.auxiliary);
    const checks = Array.isArray(result?.comparability?.checks) ? result.comparability.checks : [];
    const changes = tidyChanges((Array.isArray(result?.settings?.changes) ? result.settings.changes : []).map((c) => ({ key: c.key, a: c.baseline, b: c.candidate })));
    const revision = checks.some((c) => c.name === "model" && c.status === "different");
    if (revision) {
        const requests = result.settings.requestedChanges.filter((r) => r.key !== "modifiers" && !changes.some((c) => c.key === r.key));
        changes.unshift(...tidyChanges(requests.map((r) => ({ key: r.key, a: r.baseline ?? "Preset", b: r.candidate ?? "Preset", requested: true }))));
    }
    const model = (side) => side.models.find((m) => !m.role || m.role === "model");
    const binding = (side) => ({ job: side.jobSha256, gcode: side.gcode.sha256 });
    const { layers } = result;
    const unavailableRoles = Object.fromEntries(Object.entries(result.roles).filter(([, r]) => r.change === "unavailable")
        .map(([role, r]) => [role, r.pathMm.reason]));
    return boundedData({
        controlled: result?.comparability?.controlled === true,
        designControlled: result.comparability.designControlled,
        checks: checks.map(({ name, status, reason }) => ({ name, status, reason })),
        ...(revision && { models: { a: model(result.baseline), b: model(result.candidate) } }),
        bindings: { a: binding(result.baseline), b: binding(result.candidate) },
        layers: layers.compared ? { compared: true, changedAmounts: layers.changedAmounts, unavailableRoles,
            firstChange: layers.firstChange && { index: layers.firstChange.index, zMm: layers.firstChange.zMm } }
            : { compared: false, firstMismatch: layers.firstMismatch },
        comparability: result?.comparability?.kind ?? null,
        meaning: result?.comparability?.meaning ?? null,
        // Why it isn't controlled: the checks that differ or can't be verified, and how the pose differs.
        differs: checks.filter((c) => c?.status === "different").map((c) => String(c.name)).slice(0, 12),
        unverified: checks.filter((c) => c?.status === "unavailable" || c?.status === "unverified").map((c) => String(c.name)).slice(0, 12),
        pose: checks.find((c) => c?.name === "placement" && c.status === "different")?.reason ?? null,
        settingCount: changes.length,
        changes: changes.slice(0, 12),
        totals: Object.fromEntries(TOTALS.filter((k) => result?.totals?.[k] && typeof result.totals[k] === "object").map((k) => {
            const t = result.totals[k];
            return [k, { a: t.baseline ?? null, b: t.candidate ?? null, delta: t.delta ?? null, percent: t.percent ?? null, reason: t.reason ?? null }];
        })),
        ...(result.materials?.length > 1 && { filaments: result.materials.map(filamentDetail) }),
        ...(support ? { support } : {}),
        ...(auxiliary ? { auxiliary } : {}),
        ...(result.modifiers && { modifiers: result.modifiers.map(({ id, change, status, reason, inside, outside, baseline, candidate }) => ({
            id, change, status, reason, inside, outside,
            outsidePasses: [baseline?.outsideWallPasses, candidate?.outsideWallPasses],
            boundary: [baseline?.boundary?.passes, candidate?.boundary?.passes],
            passes: [baseline?.wallPasses, candidate?.wallPasses], layers: [baseline?.schedule?.objectLayers, candidate?.schedule?.objectLayers],
        })) }),
    });
}
