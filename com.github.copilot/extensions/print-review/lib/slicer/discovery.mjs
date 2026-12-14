// SPDX-License-Identifier: AGPL-3.0-or-later
// Finds an installed slicer app and checks that it can do what print-review needs, whatever its version. Shared
// by the OrcaSlicer and Bambu Studio adapters, which each supply a spec: bundle identifier and signing team,
// binary name, required command-line options, how to read and stamp its bundled profiles, standard locations
// and the explicit-location input and environment variable.
// Identity and compatibility are separate checks:
//  - identity: the bundle identifier, and a valid Developer ID signature from the vendor's team
//    (`codesign --verify --strict`, which also checks the sealed resources, so the profiles read are the signed
//    ones);
//  - compatibility: the version is major.minor.patch[.n], the command line lists every option the runner
//    passes, probed with `--help` under the slice sandbox and a timeout, and the bundled profiles are in a format
//    the adapter reads. The version itself is recorded, never whitelisted.
// Locations: an explicit one (the action input, else the environment variable) is the only one tried; otherwise
// the standard locations in order, and the first usable app wins. Results are cached until the app's
// Info.plist, binary or profiles change. macOS only.

import { execFile, spawn as nodeSpawn } from "node:child_process";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { SANDBOX_EXEC, runProcess, sandboxArgs } from "../orca/sandbox.mjs";

export const PROBE_ARGV = Object.freeze(["--help"]);
const PROBE_TIMEOUT_MS = 20_000;

function run(file, args) {
    return new Promise((resolve) => {
        execFile(file, args, { encoding: "utf8", timeout: 30_000, windowsHide: true, env: { PATH: "/usr/bin:/bin" } },
            (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
    });
}

const plistValue = async (app, key) => {
    const r = await run("/usr/bin/plutil", ["-extract", key, "raw", path.join(app, "Contents", "Info.plist")]);
    return r.code === 0 ? r.stdout.trim() : null;
};

/** The designated requirement an app must satisfy: Apple-anchored Developer ID for this identifier and team. */
export const signingRequirement = (bundleId, teamId) => `anchor apple generic and identifier "${bundleId}" and certificate leaf[subject.OU] = "${teamId}"`;

/** Real tools: plutil for the bundle, codesign for the signature, and a sandboxed `--help` probe. */
export function systemTools({ bundleId, teamId }) {
    return {
        async info(app) {
            const [id, version] = await Promise.all([plistValue(app, "CFBundleIdentifier"), plistValue(app, "CFBundleShortVersionString")]);
            return { bundleId: id, version };
        },
        async verify(app) {
            const r = await run("/usr/bin/codesign", ["--verify", "--strict", `-R=${signingRequirement(bundleId, teamId)}`, app]);
            return { ok: r.code === 0, detail: r.stderr.trim() };
        },
        // The only launch that isn't a slice: `--help` is an action, so it never falls back to the GUI, and it runs
        // in the slice sandbox (no network, no WindowServer) in an empty throwaway folder, with a timeout.
        async help(app, binary) {
            const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "print-review-probe-")));
            try {
                const env = { PATH: "/usr/bin:/bin", TMPDIR: `${dir}/`, HOME: dir, LANG: "en_US.UTF-8" };
                return await runProcess(nodeSpawn, SANDBOX_EXEC, sandboxArgs({ app, input: dir, datadir: dir, out: dir }, binary, [...PROBE_ARGV]),
                    { cwd: dir, env, timeoutMs: PROBE_TIMEOUT_MS });
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        },
    };
}

/** Option names listed by `--help` (lines starting with whitespace then `--name`). */
export function parseHelp(text) {
    return new Set([...text.matchAll(/^\s+(--[a-z0-9][a-z0-9-]*)/gm)].map((m) => m[1]));
}

// Replacing or reinstalling the app gives new inodes and change times even when a copy keeps the modification times.
export const fileStamp = (s) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;

/**
 * Builds a detector for one slicer. `spec`:
 *  id, name, bundleId, teamId, binaryName, locationInput, locationEnv, installHint,
 *  standardLocations(home), requiredOptions { "--opt": "purpose" }, presetVersion(version) -> string | null,
 *  profileLayout(dir) -> { format, version, vendors, stamp, ... } | { problem }, defaultTools.
 * Returns detect({ location, env, home, locations, tools, platform }).
 */
export function createDetector(spec) {
    const cache = new Map();

    async function evaluate(given, tools) {
        // Everything is checked and run through the resolved path: the sandbox matches real paths, and a symlink
        // can't make the checks see one app and the launch another.
        let app;
        try {
            app = await realpath(given);
        } catch {
            return { status: "not found" };
        }
        const binary = path.join(app, "Contents", "MacOS", spec.binaryName);
        const profilesDir = path.join(app, "Contents", "Resources", "profiles");
        let stamp;
        try {
            const [plist, bin] = await Promise.all([stat(path.join(app, "Contents", "Info.plist")), stat(binary)]);
            if (!bin.isFile()) throw new Error("not a file");
            stamp = `${fileStamp(plist)}|${fileStamp(bin)}`;
        } catch {
            return { status: "not found" };
        }
        const layout = await spec.profileLayout(profilesDir);
        const key = `${stamp}|${layout.stamp ?? layout.problem}`;
        const hit = cache.get(app);
        if (hit?.key === key && hit.tools === tools) return hit.result;

        const result = await (async () => {
            const { bundleId, version } = await tools.info(app);
            if (bundleId !== spec.bundleId) {
                return { error: new CanvasError("engine_untrusted", `${app} is not ${spec.name}: its bundle identifier is ${bundleId ?? "missing"}, expected ${spec.bundleId}`) };
            }
            const label = `${spec.name} ${version ?? "(unknown version)"} at ${app}`;
            const check = await tools.verify(app);
            if (!check.ok) {
                return { error: new CanvasError("engine_untrusted", `${label} failed its code signature check for the ${spec.name} team ${spec.teamId}: ${check.detail || "invalid signature"}`) };
            }
            const userVersion = spec.presetVersion(version);
            if (!userVersion) return { error: new CanvasError("engine_incompatible", `${label}: the version is not major.minor.patch, which the generated presets need`) };
            if (layout.problem) return { error: new CanvasError("engine_incompatible", `${label} ${layout.problem}`) };
            const probe = await tools.help(app, binary);
            if (probe.timedOut || probe.error || probe.code !== 0) {
                const why = probe.timedOut ? "timed out" : probe.error ? probe.error.message : `exited with ${probe.code ?? probe.signal}`;
                return { transient: true, error: new CanvasError("engine_incompatible", `${label}: its command-line help (--help, sandboxed) ${why}, so its capabilities could not be checked`) };
            }
            const options = parseHelp(probe.stdout);
            const missing = Object.keys(spec.requiredOptions).filter((o) => !options.has(o));
            if (missing.length) {
                return { error: new CanvasError("engine_incompatible",
                    `${label} lacks command-line option${missing.length > 1 ? "s" : ""} ${missing.map((o) => `${o} (${spec.requiredOptions[o]})`).join(", ")}, which print-review needs to slice`) };
            }
            const { stamp: _stamp, ...profiles } = layout;
            return {
                value: {
                    id: spec.id,
                    name: spec.name,
                    version,
                    presetVersion: userVersion,
                    path: app,
                    binary,
                    profilesDir,
                    profiles,
                    bundleId,
                    teamId: spec.teamId,
                    stamp: `${app}|${key}`,
                },
            };
        })();
        // A probe that failed to run is retried next time; every other outcome holds until the app changes.
        if (!result.transient) cache.set(app, { key, tools, result });
        return result;
    }

    function explicitLocation(location, env) {
        if (location !== undefined) return { value: location, source: "input", how: `the ${spec.locationInput} input` };
        const fromEnv = env[spec.locationEnv]?.trim();
        return fromEnv ? { value: fromEnv, source: "environment", how: spec.locationEnv } : null;
    }

    /**
     * Finds a usable app and returns { id, name, version, presetVersion, path, binary, profilesDir, profiles,
     * bundleId, teamId, stamp, source, candidates }, where candidates lists every location looked at with its
     * status. Throws CanvasError "engine_unavailable" (not installed, or not macOS), "engine_untrusted" (not the
     * vendor's signed app) or "engine_incompatible" (the missing capability or unsupported profile format).
     */
    return async function detect({ location, env = process.env, home, locations = spec.standardLocations(home), tools = spec.defaultTools, platform = process.platform } = {}) {
        if (platform !== "darwin") throw new CanvasError("engine_unavailable", `Slicing needs macOS: it runs the installed ${spec.name} under sandbox-exec`);
        const explicit = explicitLocation(location, env);
        if (explicit) {
            const app = explicit.value.replace(/\/+$/, "");
            if (!path.isAbsolute(app) || !app.endsWith(".app")) {
                throw new CanvasError("invalid_input", `${explicit.how} must be the absolute path of ${spec.article} ${spec.name} .app bundle, got ${explicit.value}`);
            }
            const r = await evaluate(app, tools);
            if (r.value) return { ...r.value, source: explicit.source, candidates: [{ path: r.value.path, status: "selected" }] };
            if (r.error) throw r.error;
            throw new CanvasError("engine_unavailable", `${spec.name} was not found at ${app}, given by ${explicit.how}. ${spec.installHint}, or correct the path.`);
        }
        const candidates = [];
        let selected = null;
        let firstError = null;
        for (const app of locations) {
            if (selected) {
                const found = await stat(path.join(app, "Contents", "Info.plist")).then(() => true, () => false);
                candidates.push({ path: app, status: found ? "installed, not used: an earlier location was usable" : "not found" });
                continue;
            }
            const r = await evaluate(app, tools);
            if (r.value) {
                selected = r.value;
                candidates.push({ path: r.value.path, status: "selected" });
            } else {
                candidates.push({ path: app, status: r.error ? r.error.message : r.status });
                firstError ??= r.error;
            }
        }
        if (selected) return { ...selected, source: "standard", candidates };
        if (firstError) {
            const others = candidates.filter((c) => c.status !== firstError.message).map((c) => `${c.path}: ${c.status}`);
            throw new CanvasError(firstError.code, others.length ? `${firstError.message} (also looked at ${others.join("; ")})` : firstError.message);
        }
        throw new CanvasError("engine_unavailable",
            `${spec.name} was not found in ${candidates.map((c) => c.path).join(" or ")}. ${spec.installHint}; for another location pass ${spec.locationInput} or set ${spec.locationEnv}.`);
    };
}
