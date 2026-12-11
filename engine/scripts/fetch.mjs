#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Downloads the pinned engine and profile-set release assets into engine/.cache, checks each sha256 against
// pins.json, refuses archives with absolute or parent-relative paths or links, extracts with the system tar,
// and checks every runtime file of the engine against its pinned sha256. Runs no package manager and no
// install script; it executes nothing from the downloads.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const pins = JSON.parse(readFileSync(path.join(root, "pins.json"), "utf8"));
const cache = path.join(root, ".cache");
mkdirSync(cache, { recursive: true });

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function fetchAsset(pin) {
    const file = path.join(cache, pin.asset);
    if (existsSync(file) && sha256(readFileSync(file)) === pin.sha256) return file;
    const url = `${pin.repository}/releases/download/${pin.tag}/${pin.asset}`;
    console.log(`fetch ${url}`);
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const got = sha256(buf);
    if (got !== pin.sha256) throw new Error(`${pin.asset}: sha256 ${got}, pinned ${pin.sha256}`);
    if (buf.length !== pin.bytes) throw new Error(`${pin.asset}: ${buf.length} bytes, pinned ${pin.bytes}`);
    writeFileSync(file, buf);
    return file;
}

function extract(file, dir) {
    const listing = execFileSync("tar", ["-tvzf", file], { encoding: "utf8", maxBuffer: 64 << 20 }).split("\n").filter(Boolean);
    for (const line of listing) {
        const type = line[0];
        if (type !== "-" && type !== "d") throw new Error(`${path.basename(file)}: refusing entry type '${type}': ${line}`);
    }
    const names = execFileSync("tar", ["-tzf", file], { encoding: "utf8", maxBuffer: 64 << 20 }).split("\n").filter(Boolean);
    for (const n of names) {
        if (path.isAbsolute(n) || n.split("/").includes("..") || !(n === `${dir}/` || n.startsWith(`${dir}/`))) {
            throw new Error(`${path.basename(file)}: unsafe path ${n}`);
        }
    }
    rmSync(path.join(cache, dir), { recursive: true, force: true });
    execFileSync("tar", ["-xzf", file, "-C", cache, "--no-same-owner", "--no-same-permissions"]);
}

const engineTgz = await fetchAsset(pins.engine);
extract(engineTgz, pins.engine.dir);
for (const [name, want] of Object.entries(pins.engine.files)) {
    const got = sha256(readFileSync(path.join(cache, pins.engine.dir, name)));
    if (got !== want) throw new Error(`${name}: sha256 ${got}, pinned ${want}`);
}
const manifest = JSON.parse(readFileSync(path.join(cache, pins.engine.dir, "manifest.json"), "utf8"));
if (manifest.version !== pins.engine.version) throw new Error(`manifest version ${manifest.version}`);
console.log(`engine ${manifest.version}: ${Object.keys(pins.engine.files).length} runtime files verified`);

const profilesTgz = await fetchAsset(pins.profiles);
extract(profilesTgz, pins.profiles.dir);
console.log(`profiles ${pins.profiles.set}: extracted (bundle hashes are checked against the set's index on load)`);
