// SPDX-License-Identifier: MIT
// Trial keys bind the job header, which in turn binds the G-code, engine outputs and any mask.
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { MASK_FILE } from "./masks.mjs";
import { readJsonBytes, readSliceFolder } from "./toolpath.mjs";

export const TRIALS = "print-review-trials";
export const isTrial = (ref) => typeof ref?.toolpathKey === "string" && ref.toolpathKey.startsWith("trial:");

async function directory(root, parts, create = false) {
    if (!root) throw new CanvasError("workspace_unavailable", "This session has no workspace folder");
    if (create) await mkdir(root, { recursive: true });
    for (const part of parts) {
        root = path.join(root, part);
        try {
            if (create) await mkdir(root, { recursive: true });
            if (!(await lstat(root)).isDirectory()) throw new CanvasError("path_invalid", `${part} must be a regular folder`);
        } catch (error) {
            if (error.code === "ENOENT") throw new CanvasError("file_not_found", "Trial job not found");
            throw error;
        }
    }
    return root;
}

export async function trialWorkspace(workspace) {
    await directory(workspace, [TRIALS, "files", "print-review", "slices"], true);
    return path.join(workspace, TRIALS);
}

export async function trialTarget(workspace, key) {
    const match = /^trial:([A-Za-z0-9-]{1,64}):([a-f0-9]{64})$/.exec(key);
    if (!match || !workspace) throw new CanvasError("input_invalid", "Expected a trial key from this session");
    const [, sliceId, jobSha256] = match;
    const dir = await directory(workspace, [TRIALS, "files", "print-review", "slices", sliceId]);
    return { key, sliceId, dir, folder: path.relative(workspace, dir), jobSha256, trial: true };
}

export function checkJobTarget(target, { job, jobSha256, sha256 }) {
    if (!target) return;
    if ((target.jobSha256 && target.jobSha256 !== jobSha256) || (target.gcodeSha256 && target.gcodeSha256 !== sha256) ||
        (target.trial && (job.sliceId !== target.sliceId || job.gcode?.sha256 !== sha256))) {
        throw new CanvasError("slice_mismatch", "The selected job or G-code has changed");
    }
}

// Build complete jobs outside discovery. Existing destinations are immutable, including on a retry.
export async function publishTrials(workspace, jobs) {
    const root = await directory(workspace, ["files", "print-review", "slices"], true);
    const staged = [];
    async function exists(dir, { target, files }) {
        try {
            if (!(await lstat(dir)).isDirectory()) throw new CanvasError("path_invalid", "Expected a regular job folder");
        } catch (error) {
            if (error.code === "ENOENT") return false;
            throw error;
        }
        const read = await readSliceFolder(dir);
        checkJobTarget(target, read);
        for (const [name, bytes] of files) {
            if (name === "job.json" || name === read.file || name === MASK_FILE) continue;
            if (!(await readJsonBytes(path.join(dir, name), name)).bytes.equals(bytes)) {
                throw new CanvasError("slice_mismatch", `${name} differs in the saved job`);
            }
        }
        return true;
    }
    try {
        for (const job of jobs) {
            const dest = path.join(root, job.target.sliceId);
            if (await exists(dest, job)) continue;
            const tmp = await mkdtemp(path.join(root, ".trial-"));
            staged.push({ tmp, dest, job });
            for (const [name, bytes] of job.files) await writeFile(path.join(tmp, name), bytes, { flag: "wx" });
        }
        for (const stage of staged) {
            const { tmp, dest, job } = stage;
            try {
                await rename(tmp, dest);
                stage.tmp = null;
            } catch (error) {
                if (!["EEXIST", "ENOTEMPTY"].includes(error.code) || !await exists(dest, job)) throw error;
            }
        }
    } finally {
        for (const { tmp } of staged) if (tmp) await rm(tmp, { recursive: true, force: true });
    }
}
