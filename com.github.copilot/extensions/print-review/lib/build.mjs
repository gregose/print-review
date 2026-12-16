// SPDX-License-Identifier: MIT
// Identity of the running build: the plugin version plus a hash of the extension's own files, so
// status shows exactly which code a provider runs, whatever folder it was installed into.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const extensionRoot = fileURLToPath(new URL("..", import.meta.url));
const pluginRoot = path.resolve(extensionRoot, "../../..");

function files(dir, rel = "") {
    const out = [];
    for (const entry of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        const name = path.posix.join(rel, entry.name);
        if (entry.isDirectory()) out.push(...files(dir, name));
        else if (entry.isFile()) out.push(name);
    }
    return out;
}

function compute() {
    const hash = createHash("sha256");
    for (const name of files(extensionRoot).sort()) {
        hash.update(`${name}\0`);
        hash.update(readFileSync(path.join(extensionRoot, name)));
        hash.update("\0");
    }
    let version = null;
    try {
        version = JSON.parse(readFileSync(path.join(pluginRoot, "plugin.json"), "utf8")).version ?? null;
    } catch {
        // Not running from a plugin layout (tests, or a copy of the extension folder alone).
    }
    return { version, contentSha256: hash.digest("hex").slice(0, 16) };
}

const running = { ...compute(), pid: process.pid, startedAt: new Date().toISOString() };

function identity(commit) {
    const label = `${running.version ?? "Unknown"} · commit ${commit?.slice(0, 7) ?? "Unknown"} · content ${running.contentSha256}`;
    return Object.freeze({ ...running, commit, label });
}

export const BUILD = identity(null);

export async function installedBuild(session) {
    try {
        const inventory = await session?.rpc?.plugins?.list?.();
        const matches = inventory?.plugins.filter((p) => p.name === "print-review" && p.rootPath && path.isAbsolute(p.rootPath)
            && path.resolve(p.rootPath) === pluginRoot && (!p.version || p.version === running.version));
        const revision = matches?.length === 1 && matches[0].verifiedSource?.revision;
        return typeof revision === "string" && /^[0-9a-f]{40}$/i.test(revision) ? identity(revision) : BUILD;
    } catch (error) {
        return { ...BUILD, commitError: error.message };
    }
}
