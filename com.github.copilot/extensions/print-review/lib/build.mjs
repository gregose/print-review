// SPDX-License-Identifier: AGPL-3.0-or-later
// Identity of the running build: the plugin version plus a hash of the extension's own files, so
// status shows exactly which code a provider runs, whatever folder it was installed into.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const extensionRoot = fileURLToPath(new URL("..", import.meta.url));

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
        version = JSON.parse(readFileSync(path.join(extensionRoot, "..", "..", "..", "plugin.json"), "utf8")).version ?? null;
    } catch {
        // Not running from a plugin layout (tests, or a copy of the extension folder alone).
    }
    return { version, contentSha256: hash.digest("hex").slice(0, 16) };
}

export const BUILD = Object.freeze({ ...compute(), pid: process.pid, startedAt: new Date().toISOString() });
