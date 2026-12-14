// SPDX-License-Identifier: AGPL-3.0-or-later
// Helpers for the panel's lists: slice folders in the session workspace that were sliced from a loaded
// model version, the enclosed volume of a mesh, and the short form of a compare_slices result that a
// toolpath comparison keeps.

import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { boundedData } from "./toolpath.mjs";

const SLICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_FOLDERS = 200;
const MAX_JOB_BYTES = 1 << 20;

/**
 * Slice folders under files/print-review/slices whose job.json lists an input with one of `hashes`.
 * Metadata only: the G-code is read when the slice is shown. Unreadable folders are skipped.
 */
export async function findSlices(workspace, hashes) {
    if (!workspace || !hashes.size) return [];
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
        const file = path.join(dir, name, "job.json");
        let job;
        try {
            const info = await lstat(file);
            if (!info.isFile() || info.size > MAX_JOB_BYTES) continue;
            job = JSON.parse(await readFile(file, "utf8"));
        } catch {
            continue;
        }
        const inputs = Array.isArray(job?.inputs) ? job.inputs : [];
        const parent = inputs.map((i) => i?.sha256).find((sha) => typeof sha === "string" && hashes.has(sha));
        if (!parent) continue;
        out.push(boundedData({
            key: `slice:${name}`,
            sliceId: name,
            label: typeof job.sliceId === "string" ? job.sliceId : name,
            parentSha: parent,
            createdAt: typeof job.createdAt === "string" ? job.createdAt : null,
            engine: job.engine ? [job.engine.name, job.engine.version].filter((v) => typeof v === "string").join(" ") : null,
            dir: path.join(dir, name),
            spec: { slice: name },
        }));
    }
    return out;
}

/** Enclosed volume of a closed triangle soup in mm³ (divergence theorem); open meshes give an estimate. */
export function meshVolume(positions) {
    let v = 0;
    for (let i = 0; i < positions.length; i += 9) {
        const [ax, ay, az, bx, by, bz, cx, cy, cz] = positions.subarray(i, i + 9);
        v += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    }
    return Math.abs(v / 6);
}

const TOTALS = ["estimatedPrintS", "filamentWeightG", "filamentLengthMm"];

/** What a toolpath comparison shows from a compare_slices result: estimates, settings that differ, comparability. */
export function compareDetail(result) {
    const changes = Array.isArray(result?.settings?.changes) ? result.settings.changes : [];
    return boundedData({
        controlled: result?.comparability?.controlled === true,
        comparability: result?.comparability?.kind ?? null,
        meaning: result?.comparability?.meaning ?? null,
        settingCount: Number.isFinite(result?.settings?.count) ? result.settings.count : changes.length,
        changes: changes.slice(0, 12).map((c) => ({ key: c.key, a: c.baseline, b: c.candidate })),
        totals: Object.fromEntries(TOTALS.filter((k) => result?.totals?.[k] && typeof result.totals[k] === "object").map((k) => {
            const t = result.totals[k];
            return [k, { a: t.baseline ?? null, b: t.candidate ?? null, delta: t.delta ?? null, percent: t.percent ?? null, reason: t.reason ?? null }];
        })),
    });
}
