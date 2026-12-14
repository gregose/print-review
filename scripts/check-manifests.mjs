#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Zero-dependency checks for the plugin manifest, extension manifests, skills,
// vendored file checksums and repository hygiene. Run: node scripts/check-manifests.mjs

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Rules from the Agent Plugins 1.0.0 plugin.schema.json (sha256 0a4aad95ce337878ad38802ebf0daa3fde76abe3f65400c86bcbb1ec0b3ab883).
const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const PLUGIN_KEYS = ["$schema", "name", "version", "description", "author", "homepage", "repository", "license", "keywords", "extensions"];
const PLUGIN_NAME = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const LICENSE_ID = "MIT";
const EXTENSIONS_DIR = "com.github.copilot/extensions";
const MANIFEST_KEYS = ["$schema", "schemaVersion", "version", "initialization", "tools", "canvases", "commands"];
const CANVAS_KEYS = ["id", "displayName", "description", "icon", "inputSchema", "actions"];
const ACTION_KEYS = ["name", "description", "inputSchema"];
const MAX_MANIFEST_BYTES = 256 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readJson(file, errors) {
    try {
        return JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
        errors.push(`${file}: unreadable JSON (${error.message})`);
        return null;
    }
}

function unknownKeys(obj, allowed, where, errors) {
    for (const key of Object.keys(obj)) {
        if (!allowed.includes(key)) errors.push(`${where}: unknown field "${key}"`);
        else if (obj[key] === null) errors.push(`${where}: "${key}" is null; omit it instead`);
    }
}

function checkPlugin(root, errors) {
    const plugin = readJson(path.join(root, "plugin.json"), errors);
    if (!plugin) return;
    unknownKeys(plugin, PLUGIN_KEYS, "plugin.json", errors);
    if (plugin.$schema !== PLUGIN_SCHEMA) errors.push(`plugin.json: $schema must be ${PLUGIN_SCHEMA}`);
    if (typeof plugin.name !== "string" || plugin.name.length > 64 || !PLUGIN_NAME.test(plugin.name)) {
        errors.push("plugin.json: name does not match the Agent Plugins name rule");
    }
    for (const key of ["version", "description", "license", "repository"]) {
        if (typeof plugin[key] !== "string" || !plugin[key]) errors.push(`plugin.json: ${key} is required`);
    }
    if (plugin.version && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(plugin.version)) {
        errors.push("plugin.json: version must be semver");
    }
    if (plugin.author !== undefined) {
        if (typeof plugin.author !== "object" || plugin.author === null) errors.push("plugin.json: author must be an object");
        else unknownKeys(plugin.author, ["name", "email", "url"], "plugin.json author", errors);
    }
    if (plugin.keywords !== undefined && !(Array.isArray(plugin.keywords) && plugin.keywords.every((k) => typeof k === "string"))) {
        errors.push("plugin.json: keywords must be an array of strings");
    }
    if (plugin.license !== LICENSE_ID) errors.push(`plugin.json: license must be ${LICENSE_ID}`);
    const license = existsSync(path.join(root, "LICENSE")) ? readFileSync(path.join(root, "LICENSE"), "utf8") : "";
    if (!license.startsWith("MIT License\n") ||
        !license.includes("Permission is hereby granted, free of charge") ||
        !license.includes("The above copyright notice and this permission notice") ||
        !license.includes('THE SOFTWARE IS PROVIDED "AS IS"')) {
        errors.push("LICENSE: expected the MIT license text");
    }
    if (plugin.extensions !== undefined) {
        for (const [namespace, data] of Object.entries(plugin.extensions)) {
            if (typeof data !== "object" || data === null || Array.isArray(data)) {
                errors.push(`plugin.json: extensions["${namespace}"] must be an object`);
            }
        }
        const logo = plugin.extensions["com.github.copilot"]?.logo;
        if (logo !== undefined && !existsSync(path.join(root, logo))) errors.push(`plugin.json: logo ${logo} is missing`);
    }
}

// The repository is its own marketplace. Its entry must point at this plugin and agree with plugin.json.
function checkMarketplace(root, errors) {
    const file = path.join(root, ".github", "plugin", "marketplace.json");
    if (!existsSync(file)) return;
    const catalog = readJson(file, errors);
    const plugin = readJson(path.join(root, "plugin.json"), []);
    if (!catalog || !plugin) return;
    if (typeof catalog.name !== "string" || !PLUGIN_NAME.test(catalog.name)) errors.push("marketplace.json: name is required");
    if (typeof catalog.owner?.name !== "string") errors.push("marketplace.json: owner.name is required");
    const entry = Array.isArray(catalog.plugins) ? catalog.plugins.find((p) => p.name === plugin.name) : undefined;
    if (!entry) return errors.push(`marketplace.json: no entry for ${plugin.name}`);
    if (!["./", ".", ""].includes(entry.source)) errors.push("marketplace.json: the plugin source must be the repository root");
    if (entry.version !== plugin.version) errors.push(`marketplace.json: version ${entry.version} does not match plugin.json ${plugin.version}`);
    if (entry.license !== plugin.license) errors.push("marketplace.json: license does not match plugin.json");
}

function checkCanvasIcon(dir, value, where, errors) {
    const icon = typeof value === "string" ? path.resolve(dir, value) : "";
    if (!icon || path.isAbsolute(value) || !icon.startsWith(dir + path.sep)) {
        return errors.push(`${where}: icon must be a relative path inside the extension folder`);
    }
    try {
        const resolved = realpathSync(icon);
        if (resolved !== path.resolve(realpathSync(dir), value)) {
            return errors.push(`${where}: icon path must not use symlinks`);
        }
        if (!lstatSync(resolved).isFile()) return errors.push(`${where}: icon must be a regular file`);
        const fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            if (!fstatSync(fd).isFile()) return errors.push(`${where}: icon must be a regular file`);
            const signature = Buffer.alloc(PNG_SIGNATURE.length);
            if (readSync(fd, signature, 0, signature.length, 0) !== signature.length || !signature.equals(PNG_SIGNATURE)) {
                errors.push(`${where}: icon ${value} is not a PNG`);
            }
        } finally {
            closeSync(fd);
        }
    } catch (error) {
        errors.push(`${where}: ${error.code === "ENOENT" ? "icon is missing" : `cannot read icon (${error.code ?? error.name})`}`);
    }
}

function checkExtension(dir, errors) {
    const name = path.basename(dir);
    const where = `${EXTENSIONS_DIR}/${name}/extension.json`;
    for (const file of ["extension.mjs", "extension.json"]) {
        if (!existsSync(path.join(dir, file))) errors.push(`${EXTENSIONS_DIR}/${name}/${file} is missing`);
    }
    const file = path.join(dir, "extension.json");
    if (!existsSync(file)) return;
    if (statSync(file).size > MAX_MANIFEST_BYTES) errors.push(`${where}: larger than 256 KiB`);
    const manifest = readJson(file, errors);
    if (!manifest) return;
    unknownKeys(manifest, MANIFEST_KEYS, where, errors);
    if (manifest.schemaVersion !== 1) errors.push(`${where}: schemaVersion must be 1`);
    if (manifest.version !== undefined) errors.push(`${where}: "version" is deprecated; use "schemaVersion"`);
    if (manifest.initialization !== "module") errors.push(`${where}: initialization must be "module"`);
    const canvases = manifest.canvases ?? [];
    if (!canvases.length && !manifest.tools?.length && !manifest.commands?.length) {
        errors.push(`${where}: declares no canvases, tools or commands`);
    }
    if (!canvases.some((c) => c.id === name)) errors.push(`${where}: no canvas id matches the folder name "${name}"`);
    for (const canvas of canvases) {
        const cw = `${where} canvas ${canvas.id}`;
        unknownKeys(canvas, CANVAS_KEYS, cw, errors);
        for (const key of ["id", "displayName", "description"]) {
            if (typeof canvas[key] !== "string" || !canvas[key]) errors.push(`${cw}: ${key} is required`);
        }
        if (canvas.icon !== undefined) checkCanvasIcon(dir, canvas.icon, cw, errors);
        const names = new Set();
        for (const action of canvas.actions ?? []) {
            unknownKeys(action, ACTION_KEYS, `${cw} action ${action.name}`, errors);
            if (typeof action.name !== "string" || !action.name) errors.push(`${cw}: action without a name`);
            else if (action.name.startsWith("canvas.")) errors.push(`${cw}: action ${action.name} uses the reserved canvas. prefix`);
            if (names.has(action.name)) errors.push(`${cw}: duplicate action ${action.name}`);
            names.add(action.name);
        }
    }
}

function* walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name !== "vendor") yield* walk(full);
        } else if (/\.(?:mjs|js)$/.test(entry.name)) {
            yield full;
        }
    }
}

// stdout belongs to the extension's JSON-RPC channel.
function checkNoConsole(dir, errors) {
    for (const file of walk(dir)) {
        const text = readFileSync(file, "utf8");
        if (/\bconsole\s*\.\s*(?:log|info|debug)\s*\(/.test(text)) {
            errors.push(`${path.basename(dir)}/${path.relative(dir, file)}: console output is not allowed in extension code`);
        }
    }
}

// Vendored files must match the sha256 table in their README.md.
function checkVendor(dir, errors) {
    const vendor = path.join(dir, "vendor");
    if (!existsSync(vendor)) return;
    for (const pkg of readdirSync(vendor)) {
        const readme = path.join(vendor, pkg, "README.md");
        if (!existsSync(readme)) {
            errors.push(`vendor/${pkg}: README.md with a sha256 table is missing`);
            continue;
        }
        const pins = [...readFileSync(readme, "utf8").matchAll(/^\|\s*`([^`]+)`\s*\|[^|]*\|\s*`([0-9a-f]{64})`\s*\|/gm)];
        const pinned = new Set(pins.map((m) => m[1]));
        for (const [, name, expected] of pins) {
            const file = path.join(vendor, pkg, name);
            if (!existsSync(file)) {
                errors.push(`vendor/${pkg}/${name}: pinned but missing`);
                continue;
            }
            const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
            if (actual !== expected) errors.push(`vendor/${pkg}/${name}: sha256 ${actual} does not match ${expected}`);
        }
        for (const name of readdirSync(path.join(vendor, pkg))) {
            if (name !== "README.md" && !pinned.has(name)) errors.push(`vendor/${pkg}/${name}: not pinned in README.md`);
        }
    }
}

function checkSkills(root, errors) {
    const dir = path.join(root, "skills");
    const names = existsSync(dir) ? readdirSync(dir) : [];
    if (!names.length) errors.push("skills/: at least one skill is expected");
    for (const name of names) {
        const file = path.join(dir, name, "SKILL.md");
        if (!existsSync(file)) {
            errors.push(`skills/${name}/SKILL.md is missing`);
            continue;
        }
        const front = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(file, "utf8"));
        const field = (key) => front && new RegExp(`^${key}:\\s*\\S`, "m").test(front[1]);
        if (!front) errors.push(`skills/${name}/SKILL.md: front matter is missing`);
        else {
            if (!field("name")) errors.push(`skills/${name}/SKILL.md: name is missing`);
            else if (!new RegExp(`^name:\\s*${name}\\s*$`, "m").test(front[1])) errors.push(`skills/${name}/SKILL.md: name must match the folder`);
            if (!field("description")) errors.push(`skills/${name}/SKILL.md: description is missing`);
        }
    }
}

function trackedFiles(root) {
    try {
        return execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
    } catch {
        return [];
    }
}

// Public repo: no machine-specific paths or session identifiers; SPDX headers on first-party code.
const HOME_PATH = /(?:\/Users\/|\/home\/)[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\/;
const SESSION_ID = /session-state\/|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
function checkHygiene(root, files, errors) {
    for (const rel of files) {
        if (rel.includes("/vendor/") || rel === "LICENSE" || !existsSync(path.join(root, rel))) continue;
        if (!/\.(?:mjs|js|json|md|yml|yaml|html|css|txt)$/.test(rel)) continue;
        const text = readFileSync(path.join(root, rel), "utf8");
        if (HOME_PATH.test(text)) errors.push(`${rel}: contains an absolute home path`);
        if (SESSION_ID.test(text)) errors.push(`${rel}: contains a session path or identifier`);
        if (/\.(?:mjs|js)$/.test(rel) && !text.includes(`SPDX-License-Identifier: ${LICENSE_ID}`)) {
            errors.push(`${rel}: missing the SPDX-License-Identifier header`);
        }
    }
}

export function checkRepo(root, { files = trackedFiles(root) } = {}) {
    const errors = [];
    checkPlugin(root, errors);
    checkMarketplace(root, errors);
    checkSkills(root, errors);
    const base = path.join(root, EXTENSIONS_DIR);
    const dirs = existsSync(base) ? readdirSync(base).map((n) => path.join(base, n)) : [];
    if (!dirs.length) errors.push(`${EXTENSIONS_DIR}/: no extensions found`);
    if (existsSync(path.join(root, "extensions"))) errors.push("extensions/ is not loaded by Agent Plugins 1.0; use com.github.copilot/extensions/");
    for (const dir of dirs) {
        checkExtension(dir, errors);
        checkNoConsole(dir, errors);
        checkVendor(dir, errors);
    }
    checkHygiene(root, files, errors);
    return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const errors = checkRepo(fileURLToPath(new URL("..", import.meta.url)));
    for (const error of errors) process.stderr.write(`error: ${error}\n`);
    process.stderr.write(errors.length ? `${errors.length} manifest problem(s)\n` : "Manifests OK\n");
    process.exitCode = errors.length ? 1 : 0;
}
