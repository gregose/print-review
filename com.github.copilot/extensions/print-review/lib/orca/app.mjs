// SPDX-License-Identifier: AGPL-3.0-or-later
// Finds and verifies the installed OrcaSlicer app. Only versions listed in SUPPORTED are used: the preset
// mechanism (vendor caches, user presets), the GUI fallback rule and the cache format are version-specific.
// The app must carry a valid Developer ID signature from the expected team; `codesign --verify --strict`
// also checks the sealed resources, so the profile caches the catalog reads are the signed ones.

import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";

export const DEFAULT_APP = "/Applications/OrcaSlicer.app";
export const SUPPORTED = { "2.5.3": { teamId: "XQK7C38HH5" } };

function run(file, args) {
    return new Promise((resolve) => {
        execFile(file, args, { encoding: "utf8", timeout: 30_000, windowsHide: true, env: { PATH: "/usr/bin:/bin" } },
            (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
    });
}

const defaultTools = {
    async version(app) {
        const r = await run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", path.join(app, "Contents", "Info.plist")]);
        return r.code === 0 ? r.stdout.trim() : null;
    },
    async verify(app, teamId) {
        const requirement = `anchor apple generic and certificate leaf[subject.OU] = "${teamId}"`;
        const r = await run("/usr/bin/codesign", ["--verify", "--strict", `-R=${requirement}`, app]);
        return { ok: r.code === 0, detail: r.stderr.trim() };
    },
};

let cached = null;

/**
 * Returns { path, binary, profilesDir, version, teamId, name } for a supported, correctly signed app, or throws
 * CanvasError("engine_unavailable" | "engine_unsupported" | "engine_untrusted"). Verification is cached until the
 * app's Info.plist or binary changes.
 */
export async function detectOrca({ app = DEFAULT_APP, tools = defaultTools, platform = process.platform } = {}) {
    if (platform !== "darwin") throw new CanvasError("engine_unavailable", "Slicing needs macOS: it runs the installed OrcaSlicer under sandbox-exec");
    const binary = path.join(app, "Contents", "MacOS", "OrcaSlicer");
    let stamp;
    try {
        const [plist, bin] = await Promise.all([stat(path.join(app, "Contents", "Info.plist")), stat(binary)]);
        stamp = `${app}|${plist.mtimeMs}|${bin.mtimeMs}|${bin.size}`;
    } catch {
        throw new CanvasError("engine_unavailable", `OrcaSlicer was not found at ${app}. Install OrcaSlicer ${Object.keys(SUPPORTED).join(" or ")} there to slice.`);
    }
    if (cached?.stamp === stamp && cached.tools === tools) return cached.value;
    const version = await tools.version(app);
    const supported = SUPPORTED[version];
    if (!supported) {
        throw new CanvasError("engine_unsupported",
            `OrcaSlicer ${version ?? "(unknown version)"} at ${app} is not supported; print-review slices with OrcaSlicer ${Object.keys(SUPPORTED).join(", ")}`);
    }
    const check = await tools.verify(app, supported.teamId);
    if (!check.ok) {
        throw new CanvasError("engine_untrusted", `OrcaSlicer at ${app} failed its code signature check for team ${supported.teamId}: ${check.detail || "invalid signature"}`);
    }
    const value = {
        name: "OrcaSlicer",
        version,
        path: app,
        binary,
        profilesDir: path.join(app, "Contents", "Resources", "profiles"),
        teamId: supported.teamId,
    };
    cached = { stamp, tools, value };
    return value;
}
