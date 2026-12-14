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

import { open, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDetector, fileStamp, parseHelp, PROBE_ARGV, systemTools } from "../slicer/discovery.mjs";
import { LIBRARY } from "./catalog.mjs";
import { OPC_MAGIC, OPC_VERSION } from "./opc.mjs";
import { REQUIRED_CLI_OPTIONS } from "./runner.mjs";

export { parseHelp, PROBE_ARGV };

export const BUNDLE_ID = "com.orcaslicer.OrcaSlicer";
export const TEAM_ID = "XQK7C38HH5";
export const LOCATION_ENV = "PRINT_REVIEW_ORCASLICER";
const INSTALL_HINT = "Install OrcaSlicer from https://github.com/OrcaSlicer/OrcaSlicer/releases";

export const standardLocations = (home = os.homedir()) => ["/Applications/OrcaSlicer.app", path.join(home, "Applications", "OrcaSlicer.app")];

export const defaultTools = systemTools({ bundleId: BUNDLE_ID, teamId: TEAM_ID });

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

/**
 * Finds a usable OrcaSlicer and returns { id, name, version, presetVersion, path, binary, profilesDir, profiles,
 * bundleId, teamId, stamp, source, candidates }, where candidates lists every location looked at with its
 * status. Throws CanvasError "engine_unavailable" (not installed, or not macOS), "engine_untrusted" (not
 * OrcaSlicer's signed app) or "engine_incompatible" (the missing capability or unsupported profile format).
 */
export const detectOrca = createDetector({
    id: "orca",
    name: "OrcaSlicer",
    article: "an",
    bundleId: BUNDLE_ID,
    teamId: TEAM_ID,
    binaryName: "OrcaSlicer",
    locationInput: "orcaslicer",
    locationEnv: LOCATION_ENV,
    installHint: INSTALL_HINT,
    standardLocations,
    requiredOptions: REQUIRED_CLI_OPTIONS,
    presetVersion,
    profileLayout,
    defaultTools,
});
