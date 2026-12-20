// SPDX-License-Identifier: MIT
// Orca reads custom roots in filament/base before the presets in filament.
// Keep the signed catalog immutable and the local overlay specific to one request.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { filamentRecord, publicPreset } from "./catalog.mjs";
import { presetHash } from "../slice-profiles.mjs";
import { ORCA_FILAMENT_SETTINGS, checkTypedSetting } from "../typed-settings.mjs";

const MAX_BYTES = 256 * 1024;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fold = (name) => name.normalize("NFC").toLowerCase();
const invalid = (reason) => { throw new CanvasError("invalid_filament", reason); };
const storeError = (error) => new CanvasError("preset_store", `Cannot access OrcaSlicer local filaments (${error.code})`);
const conflict = (message) => new CanvasError("preset_conflict", message);
const changed = () => conflict("The local filament, its metadata or its parent changed. Read list_presets again.");
const switched = () => conflict("The active OrcaSlicer preset folder changed. Read list_presets again.");

function validName(name) {
    return typeof name === "string" && name.length > 0 && name.length <= 180 && name === name.trim() &&
        Buffer.byteLength(name) <= 240 && !/^[.]|[.]$|\.json$|[<>:"/\\|?*;\u0000-\u001f\u007f]|^print-review (?:machine|process|filament \d+)$/i.test(name);
}

async function directory(home, parts, create = false) {
    let dir = await realpath(home ?? os.homedir());
    for (const part of ["Library", "Application Support", "OrcaSlicer", ...parts]) {
        dir = path.join(dir, part);
        if (create) {
            try {
                await mkdir(dir, { mode: 0o700 });
            } catch (error) {
                if (error.code !== "EEXIST") throw storeError(error);
            }
        }
        try {
            if (!(await lstat(dir)).isDirectory()) throw new CanvasError("preset_store", "Expected regular folders in the OrcaSlicer filament store");
        } catch (error) {
            if (!create && error.code === "ENOENT") return null;
            if (error instanceof CanvasError) throw error;
            throw storeError(error);
        }
    }
    return dir;
}

async function readLocalFile(file, limit = MAX_BYTES) {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) invalid(`Expected a regular file with one link and at most ${limit / 1024} KiB`);
        const bytes = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await handle.read(bytes);
        if (bytesRead !== stat.size) invalid("Filament changed during read");
        return bytes.subarray(0, bytesRead);
    } finally {
        await handle.close();
    }
}

const decode = (bytes) => new TextDecoder("utf8", { fatal: true }).decode(bytes);

// PresetBundle::load_presets uses the editor's saved selection. Never enumerate
// other accounts or pass the config, folder name or sidecars to the slicer.
async function activeStore(home) {
    const dir = await directory(home, []);
    let folder = "";
    if (dir) {
        try {
            const bytes = await readLocalFile(path.join(dir, "OrcaSlicer.conf"), 4 * 1024 * 1024);
            const { app } = JSON.parse(decode(bytes));
            if (!app || typeof app !== "object" || Array.isArray(app)) throw new SyntaxError();
            if (Object.hasOwn(app, "preset_folder")) folder = app.preset_folder;
        } catch (error) {
            if (error.code !== "ENOENT") throw new CanvasError("preset_store", "Cannot read OrcaSlicer's active preset folder");
        }
    }
    if (typeof folder !== "string" || (folder && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(folder))) {
        throw new CanvasError("preset_store", "Invalid OrcaSlicer preset folder");
    }
    folder ||= "default";
    return { home, folder, id: digest(JSON.stringify(["orca-store", folder])) };
}

const filamentDir = ({ home, folder }, base, create) =>
    directory(home, ["user", folder, "filament", ...(base ? ["base"] : [])], create);

async function sidecarHash(dir, name, folder) {
    let bytes;
    try {
        bytes = await readLocalFile(path.join(dir, `${name}.info`), 16 * 1024);
    } catch (error) {
        if (error.code === "ENOENT") return null;
        if (error.code === "ELOOP") invalid("Expected a regular filament sidecar");
        throw error;
    }
    const metadata = new Map();
    for (const line of decode(bytes).split(/\r?\n/)) {
        if (!line.trim() || /^\s*[#;]/.test(line)) continue;
        const pair = /^\s*(\w+)\s*=\s*(.*)$/.exec(line);
        if (!pair || metadata.has(pair[1])) invalid("Invalid filament sidecar");
        metadata.set(pair[1], pair[2].trim());
    }
    const owner = metadata.get("user_id");
    if (owner && owner !== folder) invalid("Filament metadata belongs to a different account");
    if (metadata.get("sync_info") === "delete") invalid("Filament marked for deletion");
    return digest(bytes);
}

const compatibility = new Set(["compatible_printers", "compatible_prints", "compatible_printers_condition", "compatible_prints_condition"]);
const executable = /(?:^|_)(?:gcodes?|scripts?|commands?|plugins?|post_process|includes?|filename_format|paths?|datadir|outputdir)(?:_|$)|^(?:load|export|import)_/i;

// No raw preset, sidecar, path, notes or arbitrary key crosses into the job.
function filamentData(raw, allowed) {
    const data = {};
    for (const [key, value] of Object.entries(raw)) {
        const items = Array.isArray(value) ? value : [value];
        if (executable.test(key)) {
            if (items.some((v) => v !== "")) invalid("Custom scripts, paths and includes are not supported");
            continue;
        }
        if ((!allowed.has(key) && !compatibility.has(key)) || key === "filament_settings_id" || key === "filament_notes") continue;
        if (items.length > 256 || !items.every((v) => typeof v === "string" && v.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(v))) {
            invalid(`Invalid ${key}`);
        }
        if (key.endsWith("_condition") && (typeof value !== "string" || /[=!]\s*~/.test(value))) invalid(`Unsupported ${key}`);
        if (Object.hasOwn(ORCA_FILAMENT_SETTINGS, key)) {
            if (!items.length || items.length > 64) invalid(`Invalid ${key}`);
            for (const v of items) {
                if (v === "nil" && Array.isArray(value)) continue;
                if (!/^-?\d+(?:\.\d+)?$/.test(v)) invalid(`Invalid ${key}`);
                checkTypedSetting(key, v, "orca", "OrcaSlicer");
            }
        }
        data[key] = value;
    }
    return data;
}

function resolveLocal(factory, index, { name, base, bytes, storeId, sidecar }) {
    const raw = JSON.parse(decode(bytes));
    if (raw?.from !== "User" || (raw.type !== undefined && raw.type !== "filament") ||
        raw.name !== name || typeof raw.version !== "string" || !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(raw.version)) {
        invalid("Expected an OrcaSlicer user filament with matching name and version");
    }
    const inherits = raw.inherits ?? "";
    const parent = index.get(inherits);
    if (typeof inherits !== "string" || (inherits && (!parent || parent.name !== inherits || (parent.local && (base || !parent.local.base))))) {
        invalid("Missing or unsupported filament parent");
    }
    const edits = filamentData(raw, factory.filamentKeys);
    if (!parent && !edits.filament_type?.length) invalid("A root filament needs a material type");
    const config = { ...parent?._config, ...edits };
    for (const [key, value] of Object.entries(edits)) {
        if (!Object.hasOwn(ORCA_FILAMENT_SETTINGS, key) || !Array.isArray(value) || !value.includes("nil")) continue;
        const prior = parent?._config[key];
        if (prior == null) invalid(`Missing inherited ${key}`);
        const inherited = Array.isArray(prior) ? prior : String(prior).split(",");
        config[key] = value.map((v, i) => v === "nil" ? inherited[i] ?? inherited[0] : v);
    }
    const record = filamentRecord(parent?.vendor ?? "Local", { entry: { name, inherits }, config });
    if (parent) record.excludedFrom = parent.excludedFrom;
    if (!parent && !record.compatiblePrinters.length && name.includes("@") && !name.endsWith("@")) {
        record.compatiblePrinters = [name.slice(name.indexOf("@") + 1)];
    }
    const presetId = `orca-local:${digest(JSON.stringify([storeId, base, name]))}`;
    const fileSha256 = digest(bytes);
    const values = Object.fromEntries(Object.keys(ORCA_FILAMENT_SETTINGS).filter((k) => k in config).map((k) => [k, config[k]]));
    const local = { presetId, name, base, inherits: inherits || null, fileSha256, values };
    const sha256 = digest(JSON.stringify([presetId, fileSha256, sidecar, parent && presetHash(parent)]));
    return { ...record, local, sha256, _sidecar: sidecar, _parent: parent,
        _snapshot: { ...edits, type: "filament", from: "User", name, inherits, version: raw.version, filament_settings_id: [name] } };
}

export async function withLocalFilaments(factory, home, expectedStoreId) {
    const store = await activeStore(home);
    if (expectedStoreId !== undefined && store.id !== expectedStoreId) throw switched();
    const files = [];
    const names = new Set(Array.from(factory.filamentNames, fold));
    const sidecars = new Set();
    const duplicates = new Set();
    const skipped = [];
    for (const base of [true, false]) {
        const dir = await filamentDir(store, base);
        if (!dir) continue;
        const entries = await readdir(dir, { withFileTypes: true }).catch((e) => { throw storeError(e); });
        for (const entry of entries) {
            if (/\.info$/i.test(entry.name)) sidecars.add(fold(entry.name.slice(0, -5)));
            if (!/\.json$/i.test(entry.name)) continue;
            const name = entry.name.slice(0, -5);
            if (names.has(fold(name))) duplicates.add(fold(name));
            names.add(fold(name));
            if (!validName(name) || !entry.isFile() || !entry.name.endsWith(".json")) {
                skipped.push({ reason: "Invalid filament file or name" });
                continue;
            }
            files.push({ base, name, dir });
        }
    }
    const index = new Map(factory.index.filament);
    const locals = [];
    for (const { base, name, dir } of files) {
        try {
            if (duplicates.has(fold(name))) invalid("Conflicting filament name");
            const bytes = await readLocalFile(path.join(dir, `${name}.json`));
            const sidecar = await sidecarHash(dir, name, store.folder);
            const record = resolveLocal(factory, index, { name, base, bytes, storeId: store.id, sidecar });
            locals.push(record);
            index.set(name, record);
            index.set(record.local.presetId, record);
        } catch (error) {
            if (error instanceof CanvasError) skipped.push({ name, reason: error.message });
            else if (error instanceof SyntaxError || error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") skipped.push({ name, reason: "Invalid filament JSON" });
            else throw storeError(error);
        }
    }
    if ((await activeStore(home)).id !== store.id) throw switched();
    for (const name of sidecars) names.add(name);
    return { ...factory, filament: [...locals, ...factory.filament], index: { ...factory.index, filament: index }, skipped, names, store };
}

function editsFor(settings, source, factory) {
    if (!settings || typeof settings !== "object" || Array.isArray(settings) || !Object.keys(settings).length) {
        throw new CanvasError("invalid_input", "Give at least one filament setting");
    }
    const edits = {};
    for (const [key, value] of Object.entries(settings)) {
        if (!Object.hasOwn(ORCA_FILAMENT_SETTINGS, key) || !factory.filamentKeys.has(key) || !Number.isFinite(value)) {
            throw new CanvasError("invalid_input", `Expected a supported numeric filament setting: ${key}`);
        }
        const text = checkTypedSetting(key, String(value), "orca", "OrcaSlicer");
        const prior = source._config[key];
        const count = Array.isArray(prior) ? prior.length : String(prior).split(",").length;
        edits[key] = Array(Math.max(1, count)).fill(text);
    }
    return edits;
}

// Publish without replacing a file another writer may have just created.
async function publish(file, target) {
    try {
        await link(file, target);
    } catch (error) {
        if (error.code === "EEXIST") throw conflict("Another preset now occupies this name");
        throw storeError(error);
    }
    await unlink(file);
}

// A hash check followed by rename over the target could discard a concurrent
// editor's save. Claim the actual file first and check the bytes we moved.
async function claim(target, destination, hash, root) {
    if (digest(await readLocalFile(target)) !== hash) throw changed();
    await rename(target, destination);
    try {
        if (digest(await readLocalFile(destination)) !== hash) throw changed();
    } catch (error) {
        try {
            await publish(destination, target);
        } catch (restore) {
            const reason = restore instanceof CanvasError ? restore.message : restore.code;
            throw conflict(`${reason}. Displaced file: ${path.relative(root, destination)}`);
        }
        throw error;
    }
}

async function replacePreset({ store, base, name, bytes, previous, sidecar, verify }) {
    const dir = await filamentDir(store, base, !previous);
    if (!dir) throw changed();
    const target = path.join(dir, `${name}.json`);
    const privateDir = await mkdtemp(path.join(dir, ".print-review-"));
    const next = path.join(privateDir, "next");
    const prior = path.join(privateDir, "previous.bak");
    const root = base ? path.dirname(dir) : dir;
    const backup = previous ? { file: path.relative(root, prior), target: path.relative(root, target), sha256: previous } : null;
    let claimed = false, installed = false;
    try {
        await writeFile(next, bytes, { flag: "wx", mode: 0o600, flush: true });
        if ((await activeStore(store.home)).id !== store.id) throw switched();
        if (await filamentDir(store, base) !== dir || await sidecarHash(dir, name, store.folder) !== sidecar) throw changed();
        if (previous) {
            await claim(target, prior, previous, root);
            claimed = true;
        }
        await publish(next, target);
        installed = true;
        const result = await verify();
        return { ...result, backup };
    } catch (error) {
        if (!claimed && !installed) throw error;
        try {
            if (await filamentDir(store, base) !== dir) throw changed();
            // A racing edit can land here. Never put it in the staging file removed by finally.
            const displaced = path.join(privateDir, "unverified.bak");
            if (installed) await claim(target, displaced, digest(bytes), root);
            if (claimed) {
                const original = await readLocalFile(prior);
                if (digest(original) !== previous) throw changed();
                const restore = path.join(privateDir, "restore");
                await writeFile(restore, original, { flag: "wx", mode: 0o600, flush: true });
                await publish(restore, target);
            }
            if (installed) await unlink(displaced);
        } catch (rollback) {
            const reason = rollback instanceof CanvasError ? rollback.message : rollback.code;
            throw new CanvasError("preset_conflict", `Could not roll back ${name}: ${reason}.${backup ? ` Backup: ${backup.file}` : ""}`);
        }
        const reason = error instanceof CanvasError ? error.message : error.code;
        const code = error.code === "preset_conflict" ? "preset_conflict" : "preset_unverified";
        throw new CanvasError(code, `${name} rolled back: ${reason}.${backup ? ` Backup: ${backup.file}` : ""}`);
    } finally {
        await unlink(next).catch((error) => { if (error.code !== "ENOENT") throw storeError(error); });
        if (!claimed) await rmdir(privateDir).catch((error) => { if (error.code !== "ENOTEMPTY") throw storeError(error); });
    }
}

export async function saveLocalFilament(engine, factory, input, { baseline, replay }) {
    const { op, source, expectedSha256, settings } = input;
    const create = op === "create";
    if ((!create && op !== "update") || (create ? !validName(input.name) : input.name !== undefined)) {
        throw new CanvasError("invalid_input", "Give a new filament name for create, or omit name for update");
    }
    if (create && !input.storeId) throw new CanvasError("invalid_input", "Use storeId from list_presets type filament");
    const current = await withLocalFilaments(factory, engine.home, input.storeId);
    const { store } = current;
    const preset = current.index.filament.get(source);
    if (!preset) throw changed();
    if (!create && !preset.local) throw new CanvasError("factory_preset", "Factory filaments are read-only. Create a derived filament instead.");
    if (preset.local && (source !== preset.local.presetId || !expectedSha256)) {
        throw new CanvasError("invalid_input", "Use the local presetId and expectedSha256 from list_presets");
    }
    if (preset.local && preset.sha256 !== expectedSha256) throw changed();
    const name = create ? input.name : preset.name;
    const check = (catalog) => {
        if (create && catalog.names.has(fold(name))) throw conflict(`Filament ${name} already exists`);
        if (catalog.index.filament.get(source)?.sha256 !== preset.sha256) throw changed();
    };
    check(current);
    const edits = editsFor(settings, preset, factory);
    const before = await baseline(preset);
    const fresh = await withLocalFilaments(factory, engine.home, store.id);
    check(fresh);
    const base = !create && preset.local.base;
    const previous = create ? null : preset.local.fileSha256;
    const sidecar = create ? null : preset._sidecar;
    try {
        let data = {};
        // A regular user preset can only be duplicated as a sibling. Preserve
        // the original metadata on disk, never in the sandbox snapshot.
        const sibling = create && preset.local && !preset.local.base;
        if (!create || sibling) {
            const dir = await filamentDir(store, preset.local.base);
            if (!dir) throw changed();
            const bytes = await readLocalFile(path.join(dir, `${preset.name}.json`));
            if (digest(bytes) !== preset.local.fileSha256) throw changed();
            data = JSON.parse(decode(bytes));
        }
        if (create) {
            for (const key of ["setting_id", "user_id", "base_id", "sync_info", "updated_time"]) delete data[key];
            if (sibling && !preset.inherits && preset.compatiblePrinters.length) data.compatible_printers = preset.compatiblePrinters;
            data = { ...data, type: "filament", from: "User", version: engine.presetVersion,
                name, filament_settings_id: [name], inherits: sibling ? preset.inherits ?? "" : preset.name };
        }
        const bytes = Buffer.from(JSON.stringify({ ...data, ...edits }, null, 4) + "\n");
        if (bytes.length > MAX_BYTES) invalid("Filament exceeds 256 KiB");
        const expected = resolveLocal(factory, fresh.index.filament, { name, base, bytes, storeId: store.id, sidecar });
        const reload = async () => {
            const catalog = await withLocalFilaments(factory, engine.home, store.id);
            if (create && preset.local && catalog.index.filament.get(source)?.sha256 !== preset.sha256) throw changed();
            const loaded = catalog.index.filament.get(expected.local.presetId);
            if (loaded?.sha256 !== expected.sha256) throw changed();
            return loaded;
        };
        return await replacePreset({ store, base, name, bytes, previous, sidecar, verify: async () => {
            const loaded = await reload();
            const verification = await replay(loaded, before);
            await reload();
            return { op, preset: publicPreset(loaded), settings, verification, storeId: store.id,
                store: store.folder === "default" ? "default" : "account",
                ...(store.folder !== "default" && { sync: create ? "Saved locally. OrcaSlicer may queue this preset for sync on reload."
                    : "Updated locally. OrcaSlicer's sync status is unchanged." }),
                reload: "If OrcaSlicer is open, restart it to see the saved preset." };
        } });
    } catch (error) {
        if (error instanceof CanvasError) throw error;
        if (error.code === "ENOENT") throw changed();
        throw storeError(error);
    }
}
