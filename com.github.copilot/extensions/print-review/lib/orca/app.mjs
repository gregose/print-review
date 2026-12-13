// SPDX-License-Identifier: AGPL-3.0-or-later
// Finds the installed OrcaSlicer app and checks that it can do what print-review needs, whatever its version.
// Identity and compatibility are separate checks:
//  - identity: the bundle is com.orcaslicer.OrcaSlicer with a valid Developer ID signature from the OrcaSlicer
//    team (`codesign --verify --strict`, which also checks the sealed resources, so the profile caches the
//    catalog reads are the signed ones);
//  - compatibility: its command line lists every option the runner passes (REQUIRED_CLI_OPTIONS), probed with
//    `--help` under the same sandbox as a slice and a timeout, and its bundled profiles are preset caches
//    (.opc) in a format the catalog reads. The version itself is recorded, never whitelisted.
// Locations: an explicit one (the action's `orcaslicer` input, else the PRINT_REVIEW_ORCASLICER environment
// variable) is the only one tried; otherwise /Applications then ~/Applications, and the first usable app wins.
// Results are cached until the app's Info.plist, binary or profile caches change. macOS only.

import { execFile, spawn as nodeSpawn } from "node:child_process";
import { mkdtemp, open, readdir, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { LIBRARY } from "./catalog.mjs";
import { OPC_MAGIC, OPC_VERSION } from "./opc.mjs";
import { REQUIRED_CLI_OPTIONS } from "./runner.mjs";
import { SANDBOX_EXEC, runProcess, sandboxArgs } from "./sandbox.mjs";

export const BUNDLE_ID = "com.orcaslicer.OrcaSlicer";
export const TEAM_ID = "XQK7C38HH5";
export const LOCATION_ENV = "PRINT_REVIEW_ORCASLICER";
export const PROBE_ARGV = Object.freeze(["--help"]);
const PROBE_TIMEOUT_MS = 20_000;
const INSTALL_HINT = "Install OrcaSlicer from https://github.com/OrcaSlicer/OrcaSlicer/releases";

export const standardLocations = (home = os.homedir()) => ["/Applications/OrcaSlicer.app", path.join(home, "Applications", "OrcaSlicer.app")];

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

export const defaultTools = {
    async info(app) {
        const [bundleId, version] = await Promise.all([plistValue(app, "CFBundleIdentifier"), plistValue(app, "CFBundleShortVersionString")]);
        return { bundleId, version };
    },
    async verify(app) {
        const requirement = `anchor apple generic and identifier "${BUNDLE_ID}" and certificate leaf[subject.OU] = "${TEAM_ID}"`;
        const r = await run("/usr/bin/codesign", ["--verify", "--strict", `-R=${requirement}`, app]);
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

/** Option names listed by `--help` (lines starting with whitespace then `--name`). */
export function parseHelp(text) {
    return new Set([...text.matchAll(/^\s+(--[a-z0-9][a-z0-9-]*)/gm)].map((m) => m[1]));
}

/** "2.5.3" -> "2.5.3.0", the four-part version OrcaSlicer writes into user presets. */
export function presetVersion(version) {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?/.exec(version ?? "");
    return m ? `${m[1]}.${m[2]}.${m[3]}.${m[4] ?? 0}` : null;
}

/**
 * Inspects the bundled profiles. Returns { format, version, vendors, stamp } for preset caches the catalog reads;
 * otherwise { problem } naming what was found instead.
 */
export async function profileLayout(dir) {
    let names;
    try {
        names = (await readdir(dir)).sort();
    } catch {
        return { problem: `has no profiles folder at ${dir}` };
    }
    const caches = names.filter((n) => n.endsWith(".opc"));
    if (!caches.length) {
        return names.some((n) => n.endsWith(".json"))
            ? { problem: `bundles its printer profiles as JSON files without preset caches (.opc); print-review reads OrcaSlicer's preset caches, format ${OPC_VERSION}` }
            : { problem: `has no printer profiles in ${dir}` };
    }
    if (!caches.includes(`${LIBRARY}.opc`)) return { problem: `has no ${LIBRARY}.opc preset cache, which every filament preset builds on` };
    const versions = new Set();
    const stamp = [];
    for (const name of caches) {
        const file = path.join(dir, name);
        const head = Buffer.alloc(8);
        const handle = await open(file, "r");
        try {
            const { bytesRead } = await handle.read(head, 0, 8, 0);
            const s = await handle.stat();
            stamp.push(`${name}:${fileStamp(s)}`);
            if (bytesRead < 8 || head.readUInt32LE(0) !== OPC_MAGIC) return { problem: `has a profile file ${name} that is not a preset cache` };
        } finally {
            await handle.close();
        }
        versions.add(head.readUInt32LE(4));
    }
    const other = [...versions].filter((v) => v !== OPC_VERSION);
    if (other.length) return { problem: `has preset caches in format ${other.join(", ")}; print-review reads format ${OPC_VERSION}` };
    return { format: "opc", version: OPC_VERSION, vendors: caches.length, stamp: stamp.join("|") };
}

// Replacing or reinstalling the app gives new inodes and change times even when a copy keeps the modification times.
const fileStamp = (s) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;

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
    const binary = path.join(app, "Contents", "MacOS", "OrcaSlicer");
    const profilesDir = path.join(app, "Contents", "Resources", "profiles");
    let stamp;
    try {
        const [plist, bin] = await Promise.all([stat(path.join(app, "Contents", "Info.plist")), stat(binary)]);
        if (!bin.isFile()) throw new Error("not a file");
        stamp = `${fileStamp(plist)}|${fileStamp(bin)}`;
    } catch {
        return { status: "not found" };
    }
    const layout = await profileLayout(profilesDir);
    const key = `${stamp}|${layout.stamp ?? layout.problem}`;
    const hit = cache.get(app);
    if (hit?.key === key && hit.tools === tools) return hit.result;

    const result = await (async () => {
        const { bundleId, version } = await tools.info(app);
        if (bundleId !== BUNDLE_ID) {
            return { error: new CanvasError("engine_untrusted", `${app} is not OrcaSlicer: its bundle identifier is ${bundleId ?? "missing"}, expected ${BUNDLE_ID}`) };
        }
        const label = `OrcaSlicer ${version ?? "(unknown version)"} at ${app}`;
        const check = await tools.verify(app);
        if (!check.ok) {
            return { error: new CanvasError("engine_untrusted", `${label} failed its code signature check for the OrcaSlicer team ${TEAM_ID}: ${check.detail || "invalid signature"}`) };
        }
        const userVersion = presetVersion(version);
        if (!userVersion) return { error: new CanvasError("engine_incompatible", `${label}: the version is not major.minor.patch, which the generated presets need`) };
        if (layout.problem) return { error: new CanvasError("engine_incompatible", `${label} ${layout.problem}`) };
        const probe = await tools.help(app, binary);
        if (probe.timedOut || probe.error || probe.code !== 0) {
            const why = probe.timedOut ? "timed out" : probe.error ? probe.error.message : `exited with ${probe.code ?? probe.signal}`;
            return { transient: true, error: new CanvasError("engine_incompatible", `${label}: its command-line help (--help, sandboxed) ${why}, so its capabilities could not be checked`) };
        }
        const options = parseHelp(probe.stdout);
        const missing = Object.keys(REQUIRED_CLI_OPTIONS).filter((o) => !options.has(o));
        if (missing.length) {
            return { error: new CanvasError("engine_incompatible",
                `${label} lacks command-line option${missing.length > 1 ? "s" : ""} ${missing.map((o) => `${o} (${REQUIRED_CLI_OPTIONS[o]})`).join(", ")}, which print-review needs to slice`) };
        }
        return {
            value: {
                name: "OrcaSlicer",
                version,
                presetVersion: userVersion,
                path: app,
                binary,
                profilesDir,
                profiles: { format: layout.format, version: layout.version, vendors: layout.vendors },
                bundleId,
                teamId: TEAM_ID,
                stamp: `${app}|${key}`,
            },
        };
    })();
    // A probe that failed to run is retried next time; every other outcome holds until the app changes.
    if (!result.transient) cache.set(app, { key, tools, result });
    return result;
}

function explicitLocation(location, env) {
    if (location !== undefined) return { value: location, source: "input", how: "the orcaslicer input" };
    const fromEnv = env[LOCATION_ENV]?.trim();
    return fromEnv ? { value: fromEnv, source: "environment", how: `${LOCATION_ENV}` } : null;
}

/**
 * Finds a usable OrcaSlicer and returns { name, version, presetVersion, path, binary, profilesDir, profiles,
 * bundleId, teamId, stamp, source, candidates }, where candidates lists every location looked at with its
 * status. Throws CanvasError "engine_unavailable" (not installed, or not macOS), "engine_untrusted" (not
 * OrcaSlicer's signed app) or "engine_incompatible" (the missing capability or unsupported profile format).
 */
export async function detectOrca({ location, env = process.env, home, locations = standardLocations(home), tools = defaultTools, platform = process.platform } = {}) {
    if (platform !== "darwin") throw new CanvasError("engine_unavailable", "Slicing needs macOS: it runs the installed OrcaSlicer under sandbox-exec");
    const explicit = explicitLocation(location, env);
    if (explicit) {
        const app = explicit.value.replace(/\/+$/, "");
        if (!path.isAbsolute(app) || !app.endsWith(".app")) {
            throw new CanvasError("invalid_input", `${explicit.how} must be the absolute path of an OrcaSlicer .app bundle, got ${explicit.value}`);
        }
        const r = await evaluate(app, tools);
        if (r.value) return { ...r.value, source: explicit.source, candidates: [{ path: r.value.path, status: "selected" }] };
        if (r.error) throw r.error;
        throw new CanvasError("engine_unavailable", `OrcaSlicer was not found at ${app}, given by ${explicit.how}. ${INSTALL_HINT}, or correct the path.`);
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
        `OrcaSlicer was not found in ${candidates.map((c) => c.path).join(" or ")}. ${INSTALL_HINT}; for another location pass orcaslicer or set ${LOCATION_ENV}.`);
}
