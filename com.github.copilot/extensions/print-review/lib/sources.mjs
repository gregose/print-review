// SPDX-License-Identifier: MIT
// Resolve mesh sources: checkout-relative or absolute paths, read-only git refs,
// pinned baselines from a pin manifest (default stl-baseline.json), and diff report folders.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";

const MAX_STL_BYTES = 512 * 1024 * 1024;
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/~^-]*$/;
export const DEFAULT_PIN_MANIFEST = "stl-baseline.json";
export const DIFF_FILES = ["added", "removed", "added-outside", "removed-outside"];

function git(cwd, args, encoding = "utf8") {
    return new Promise((resolve, reject) => {
        execFile("git", ["-C", cwd, ...args], { encoding, maxBuffer: MAX_STL_BYTES, windowsHide: true },
            (error, stdout, stderr) => {
                if (error) reject(new Error(String(stderr || error.message).trim()));
                else resolve(stdout);
            });
    });
}

async function toplevel(dir) {
    try {
        return (await git(dir, ["rev-parse", "--show-toplevel"])).trim();
    } catch {
        return null;
    }
}

// An explicit checkout must be an absolute path inside a git work tree; otherwise
// fall back to the session working directory, then the process directory.
export async function resolveCheckout(explicit, fallbacks) {
    if (explicit !== undefined) {
        if (!path.isAbsolute(explicit)) {
            throw new CanvasError("checkout_invalid", "checkout must be an absolute path to a git checkout");
        }
        const root = await toplevel(explicit);
        if (!root) throw new CanvasError("checkout_invalid", `Not a git checkout: ${explicit}`);
        return root;
    }
    for (const dir of fallbacks) {
        if (dir && path.isAbsolute(dir)) {
            const root = await toplevel(dir);
            if (root) return root;
        }
    }
    return null;
}

function requireCheckout(checkout, what) {
    if (!checkout) {
        throw new CanvasError("checkout_required",
            `${what} needs a git checkout. Pass "checkout" (absolute path) or use absolute file paths.`);
    }
}

function repoRelative(p) {
    const normalized = path.posix.normalize(String(p).replaceAll("\\", "/"));
    if (path.posix.isAbsolute(normalized) || normalized === ".." || normalized.startsWith("../")) {
        throw new CanvasError("path_invalid", `Git paths must be relative to the checkout root: ${p}`);
    }
    return normalized;
}

const KINDS = {
    stl: { pattern: /\.stl$/i, what: "STL file", only: ".stl files" },
    gcode: { pattern: /\.(gcode|gco|g|gcode\.3mf)$/i, what: "G-code file", only: ".gcode, .gco, .g or .gcode.3mf files" },
};

function requireName(p, kind) {
    if (!KINDS[kind].pattern.test(p)) throw new CanvasError("path_invalid", `Only ${KINDS[kind].only} can be loaded here: ${p}`);
}

export async function resolveFile(p, checkout, what) {
    let full;
    if (path.isAbsolute(p)) {
        full = path.resolve(p);
    } else {
        requireCheckout(checkout, `Relative path "${p}"`);
        full = path.resolve(checkout, p);
        const rel = path.relative(checkout, full);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
            throw new CanvasError("path_invalid", `Relative paths must stay inside the checkout: ${p}`);
        }
    }
    let info;
    try {
        info = await stat(full);
    } catch {
        throw new CanvasError("file_not_found", `${what} not found: ${p}`);
    }
    return { full, info };
}

const isInside = (base, p) => {
    const rel = path.relative(base, p);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

// Validates a file to be written at relPath under root. The nearest existing parent folder (and the
// target itself, if it is a symlink) must resolve inside realpath(root), so symlinks can't escape.
// Returns the absolute target; the caller decides whether a missing parent folder is acceptable.
export async function resolveWriteTarget(root, relPath) {
    const refuse = () => new CanvasError("path_invalid", `Relative paths must stay inside the checkout: ${relPath}`);
    if (typeof relPath !== "string" || !relPath || path.isAbsolute(relPath)) throw refuse();
    const base = path.resolve(root);
    const target = path.resolve(base, relPath);
    if (!isInside(base, target)) throw refuse();
    let realRoot;
    try {
        realRoot = await realpath(base);
    } catch {
        throw new CanvasError("path_invalid", `Checkout not found: ${root}`);
    }
    let dir = path.dirname(target);
    let realDir;
    for (;;) {
        try {
            realDir = await realpath(dir);
            break;
        } catch (error) {
            if (error.code !== "ENOENT" || dir === base) throw refuse();
            dir = path.dirname(dir);
        }
    }
    if (realDir !== realRoot && !isInside(realRoot, realDir)) throw refuse();
    let info;
    try {
        info = await lstat(target);
    } catch {
        return target;
    }
    if (info.isDirectory()) throw new CanvasError("path_invalid", `Write target is a folder: ${relPath}`);
    if (info.isSymbolicLink()) {
        let realTarget;
        try {
            realTarget = await realpath(target);
        } catch {
            throw refuse();
        }
        if (!isInside(realRoot, realTarget)) throw refuse();
    }
    return target;
}

function displayName(full, checkout) {
    if (checkout) {
        const rel = path.relative(checkout, full);
        if (!rel.startsWith("..") && !path.isAbsolute(rel)) return rel.split(path.sep).join("/");
    }
    return full;
}

export function normalizeSource(source) {
    return typeof source === "string" ? { path: source } : { ...source };
}

// A copy at another path, another revision, or new bytes at the same path owns its own poses.
export function placementSource(origin, checkout) {
    const identity = [path.resolve(checkout ?? ".", origin.path), origin.kind, origin.commit, origin.sha256];
    return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

export async function revealModel(layer, platform = process.platform, launch = execFile) {
    if (platform !== "darwin") throw new CanvasError("unsupported", "Finder requires macOS.");
    if (!layer || layer.group === "diff" || layer.info.source.kind !== "file") {
        throw new CanvasError("source_unavailable", "Local model file unavailable.");
    }
    const { origin } = await readSource(layer.spec, layer.root);
    if (origin.kind !== "file" || placementSource(origin, layer.root) !== layer.sourceKey) {
        throw new CanvasError("model_changed", "The model file has changed since loading.");
    }
    const file = path.resolve(layer.root ?? ".", origin.path);
    await new Promise((resolve, reject) => {
        launch("/usr/bin/open", ["-R", file], { timeout: 10_000 }, (error) => {
            if (error) reject(new CanvasError("reveal_failed", "Finder could not show the model file."));
            else resolve();
        });
    });
}

async function readRef(checkout, ref, relPath) {
    if (!REF_PATTERN.test(ref)) throw new CanvasError("ref_invalid", `Unsupported git ref: ${ref}`);
    let commit;
    try {
        commit = (await git(checkout, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim();
    } catch {
        throw new CanvasError("ref_invalid", `Unknown git ref: ${ref}`);
    }
    try {
        return { commit, buffer: await git(checkout, ["cat-file", "blob", `${commit}:${relPath}`], "buffer") };
    } catch {
        throw new CanvasError("file_not_found", `${relPath} does not exist at ${ref}`);
    }
}

// Returns { buffer, label, origin } without parsing it. kind is "stl" (default) or "gcode".
export async function readSource(rawSource, checkout, kind = "stl") {
    const source = normalizeSource(rawSource);
    requireName(source.path, kind);
    let buffer;
    let origin;
    if (!source.pinned && source.manifest !== undefined) {
        throw new CanvasError("source_invalid", "manifest only applies to pinned sources");
    }
    if (source.pinned) {
        if (source.ref) throw new CanvasError("source_invalid", "Use either pinned or ref, not both");
        requireCheckout(checkout, "A pinned baseline");
        const relPath = repoRelative(source.path);
        const manifestPath = repoRelative(source.manifest ?? DEFAULT_PIN_MANIFEST);
        if (!/\.json$/i.test(manifestPath)) throw new CanvasError("path_invalid", `Pin manifest must be a .json file: ${manifestPath}`);
        let manifest;
        try {
            manifest = JSON.parse(await readFile(path.join(checkout, manifestPath), "utf8"));
        } catch {
            throw new CanvasError("baseline_unavailable", `${manifestPath} is missing or unreadable in the checkout`);
        }
        const expected = manifest?.sha256?.[relPath];
        if (typeof manifest?.commit !== "string" || typeof expected !== "string") {
            throw new CanvasError("baseline_unavailable", `${relPath} is not pinned in ${manifestPath}`);
        }
        const read = await readRef(checkout, manifest.commit, relPath);
        buffer = read.buffer;
        origin = { kind: "pinned", path: relPath, manifest: manifestPath, commit: read.commit, expectedSha256: expected };
    } else if (source.ref) {
        requireCheckout(checkout, "A git ref");
        const relPath = repoRelative(source.path);
        const read = await readRef(checkout, source.ref, relPath);
        buffer = read.buffer;
        origin = { kind: "git", path: relPath, ref: source.ref, commit: read.commit };
    } else {
        const { full, info } = await resolveFile(source.path, checkout, KINDS[kind].what);
        if (!info.isFile()) throw new CanvasError("path_invalid", `Not a file: ${source.path}`);
        if (info.size > MAX_STL_BYTES) throw new CanvasError("file_too_large", `${KINDS[kind].what} exceeds 512 MB: ${source.path}`);
        buffer = await readFile(full);
        origin = { kind: "file", path: displayName(full, checkout) };
    }
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    origin.sha256 = sha256;
    if (origin.kind === "pinned") origin.sha256Match = sha256 === origin.expectedSha256;
    const base = path.posix.basename(origin.path.replaceAll("\\", "/"));
    const suffix = origin.kind === "pinned" ? " @ pinned baseline"
        : origin.kind === "git" ? ` @ ${source.ref}` : "";
    return { buffer, label: source.label || `${base}${suffix}`, origin };
}

// Reads report.json and lists the difference meshes in a diff report folder (format in docs/development.md).
export async function readDiffFolder(dir, checkout) {
    const { full, info } = await resolveFile(dir, checkout, "Diff folder");
    if (!info.isDirectory()) throw new CanvasError("path_invalid", `Not a directory: ${dir}`);
    const reportPath = path.join(full, "report.json");
    let report;
    try {
        const reportInfo = await stat(reportPath);
        if (reportInfo.size > MAX_REPORT_BYTES) throw new Error("too large");
        report = JSON.parse(await readFile(reportPath, "utf8"));
    } catch {
        throw new CanvasError("report_unavailable", `No readable report.json in ${dir}`);
    }
    if (report === null || typeof report !== "object" || Array.isArray(report)) {
        throw new CanvasError("report_unavailable", `report.json in ${dir} is not a JSON object`);
    }
    const files = [];
    for (const name of DIFF_FILES) {
        const candidate = path.join(full, `${name}.stl`);
        try {
            if ((await stat(candidate)).isFile()) files.push({ role: name, path: candidate });
        } catch {
            // A diff tool may omit a difference mesh when its volume is below tolerance.
        }
    }
    return { folder: displayName(full, checkout), report, files };
}
