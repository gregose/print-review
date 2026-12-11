#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Maintainer-only: regenerates engine/vendor/ from the release assets pinned in pins.json. The runner never runs it
// and needs no network; the committed vendor/ is what ships. It downloads each asset into engine/.cache
// (git-ignored), checks its sha256 and size, refuses archives with absolute or parent-relative paths or links,
// extracts with the system tar, copies the pinned subset into vendor/, and writes vendor/SHA256SUMS. It runs no
// package manager and no install script, and executes nothing from the downloads.
//
// Run it only after updating pins.json for a new release, then review the diff of vendor/. Then publish the new
// release's Corresponding Source as a new source release of this repository and set engine.sourceMirror (see
// vendor/README.md).

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { engineRoot, listFiles, pins, README, sha256, SUMS, vendorDir, verifyVendor } from "../lib/vendor.mjs";

const cache = path.join(engineRoot, ".cache");
mkdirSync(cache, { recursive: true });

async function fetchAsset(repository, tag, asset, want, bytes) {
    const file = path.join(cache, asset);
    if (existsSync(file) && sha256(readFileSync(file)) === want) return file;
    const url = `${repository}/releases/download/${tag}/${asset}`;
    process.stdout.write(`fetch ${url}\n`);
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const got = sha256(buf);
    if (got !== want) throw new Error(`${asset}: sha256 ${got}, pinned ${want}`);
    if (buf.length !== bytes) throw new Error(`${asset}: ${buf.length} bytes, pinned ${bytes}`);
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

function copy(fromDir, rel, toDir) {
    const to = path.join(toDir, rel);
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(path.join(fromDir, rel), to);
}

const { engine, profiles } = pins;
extract(await fetchAsset(engine.repository, engine.tag, engine.asset, engine.sha256, engine.bytes), engine.dir);
extract(await fetchAsset(profiles.repository, profiles.tag, profiles.asset, profiles.sha256, profiles.bytes), profiles.dir);
const sources = Object.entries(engine.source).filter(([, s]) => s.vendored);
const sourceFiles = [];
for (const [name, s] of sources) sourceFiles.push([name, await fetchAsset(engine.repository, engine.tag, name, s.sha256, s.bytes)]);

for (const [name, want] of Object.entries(engine.files)) {
    const got = sha256(readFileSync(path.join(cache, engine.dir, name)));
    if (got !== want) throw new Error(`${name}: sha256 ${got}, pinned ${want}`);
}

const readme = existsSync(path.join(vendorDir, README)) ? readFileSync(path.join(vendorDir, README)) : null;
rmSync(vendorDir, { recursive: true, force: true });
mkdirSync(vendorDir, { recursive: true });
if (readme) writeFileSync(path.join(vendorDir, README), readme);
const engineFrom = path.join(cache, engine.dir);
for (const name of [...Object.keys(engine.files), ...engine.notices]) copy(engineFrom, name, path.join(vendorDir, engine.dir));
const profilesFrom = path.join(cache, profiles.dir);
for (const rel of profiles.include) {
    if (rel.endsWith("/")) {
        for (const f of readdirSync(path.join(profilesFrom, rel))) copy(profilesFrom, rel + f, path.join(vendorDir, profiles.dir));
    } else copy(profilesFrom, rel, path.join(vendorDir, profiles.dir));
}
for (const [, file] of sourceFiles) copy(path.dirname(file), path.basename(file), path.join(vendorDir, "source"));

const lines = listFiles(vendorDir).filter((f) => f !== README).map((f) => `${sha256(readFileSync(path.join(vendorDir, f)))}  ${f}`);
writeFileSync(path.join(vendorDir, SUMS), lines.join("\n") + "\n");
const { files, bytes } = verifyVendor();
process.stdout.write(`vendor: ${files} files, ${bytes} bytes, verified\n`);
