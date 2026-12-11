// SPDX-License-Identifier: AGPL-3.0-or-later
// Paths of the vendored engine and profile set, and a check of every vendored file against vendor/SHA256SUMS.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const engineRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const vendorDir = path.join(engineRoot, "vendor");
export const pins = JSON.parse(readFileSync(path.join(engineRoot, "pins.json"), "utf8"));
export const engineDir = path.join(vendorDir, pins.engine.dir);
export const profilesDir = path.join(vendorDir, pins.profiles.dir, "profiles", pins.profiles.set);
export const SUMS = "SHA256SUMS";
// Ours, not upstream's: describes the vendored files, so it is neither checksummed nor regenerated.
export const README = "README.md";

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

export function parseSums(text) {
    const sums = new Map();
    for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
        if (!m) throw new Error(`${SUMS}: malformed line: ${line}`);
        sums.set(m[2], m[1]);
    }
    return sums;
}

export function listFiles(dir, base = dir) {
    const out = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...listFiles(full, base));
        else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
        else throw new Error(`vendor: ${path.relative(base, full)} is not a regular file`);
    }
    return out.sort();
}

/**
 * Checks that vendor/ holds exactly the files SHA256SUMS lists, each with its sha256, and that the engine's runtime
 * files also match pins.json. Throws on the first problem; returns the number of files and bytes checked.
 */
export function verifyVendor(dir = vendorDir) {
    const sums = parseSums(readFileSync(path.join(dir, SUMS), "utf8"));
    const present = listFiles(dir).filter((f) => f !== SUMS && f !== README);
    const extra = present.filter((f) => !sums.has(f));
    if (extra.length) throw new Error(`vendor: not in ${SUMS}: ${extra.join(", ")}`);
    let bytes = 0;
    for (const [name, want] of sums) {
        let buf;
        try {
            buf = readFileSync(path.join(dir, name));
        } catch {
            throw new Error(`vendor: ${name} is missing`);
        }
        if (sha256(buf) !== want) throw new Error(`vendor: ${name} does not match its sha256`);
        bytes += buf.length;
    }
    for (const [name, want] of Object.entries(pins.engine.files)) {
        if (sums.get(`${pins.engine.dir}/${name}`) !== want) throw new Error(`vendor: ${name} is not the pinned file`);
    }
    for (const [name, src] of Object.entries(pins.engine.source)) {
        if (src.vendored && sums.get(`source/${name}`) !== src.sha256) throw new Error(`vendor: source/${name} is not the pinned file`);
    }
    return { files: sums.size, bytes };
}

/**
 * Checks a GitHub release (the REST API's JSON) of the source mirror against engine.source in pins.json: every pinned
 * source archive is an asset with the pinned size and sha256 digest. Returns the checked asset names.
 */
export function checkSourceMirror(release, source = pins.engine.source) {
    const assets = new Map((release.assets ?? []).map((a) => [a.name, a]));
    for (const [name, want] of Object.entries(source)) {
        const a = assets.get(name);
        if (!a) throw new Error(`source mirror: ${name} is missing`);
        if (a.size !== want.bytes) throw new Error(`source mirror: ${name} is ${a.size} bytes, pinned ${want.bytes}`);
        if (a.digest !== `sha256:${want.sha256}`) throw new Error(`source mirror: ${name} digest ${a.digest}, pinned sha256:${want.sha256}`);
    }
    return Object.keys(source);
}
