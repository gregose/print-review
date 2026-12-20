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
const INFO_LIMIT = 16 * 1024;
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

async function readSidecar(dir, name, folder) {
    let bytes;
    try {
        bytes = await readLocalFile(path.join(dir, `${name}.info`), INFO_LIMIT);
    } catch (error) {
        if (error.code === "ENOENT") return null;
        if (error.code === "ELOOP") invalid("Expected a regular filament sidecar");
        throw error;
    }
    const text = decode(bytes);
    const metadata = new Map();
    for (const line of text.split(/\r?\n/)) {
        if (!line.trim() || /^\s*[#;]/.test(line)) continue;
        const pair = /^\s*(\w+)\s*=\s*(.*)$/.exec(line);
        if (!pair || metadata.has(pair[1]) || /[\0\r]/.test(line)) invalid("Invalid filament sidecar");
        metadata.set(pair[1], pair[2].trim());
    }
    const owner = metadata.get("user_id");
    if (owner && owner !== folder) invalid("Filament metadata belongs to a different account");
    if (metadata.get("sync_info") === "delete") invalid("Filament marked for deletion");
    const id = (key) => metadata.get(key) === "null" ? "" : metadata.get(key) ?? "";
    return { sha256: digest(bytes), text, owner, settingId: id("setting_id"), baseId: id("base_id"),
        state: metadata.get("sync_info") ?? "", revision: metadata.get("updated_time") };
}

// Orca 2.5.4 repairs missing owners and legacy IDs as new presets on startup.
// Never silently convert a cloud update to a create or override a held operation.
function accountSettingId(info, folder) {
    if (!info) return "";
    const { owner, settingId, baseId, state, revision } = info;
    if (!["", "create", "update"].includes(state)) throw conflict("Resolve the pending sync state in OrcaSlicer before saving.");
    if (revision !== undefined && (!/^\d{1,19}$/.test(revision) || BigInt(revision) > 0x7fffffffffffffffn)) {
        throw conflict("Invalid OrcaSlicer preset revision.");
    }
    if (settingId) {
        if (owner !== folder || !/^\w+-[\w-]+$/.test(settingId) || settingId === baseId || !revision || state === "create") {
            throw conflict("Reconcile the existing cloud preset identity and revision in OrcaSlicer before saving.");
        }
    } else if (revision && BigInt(revision) !== 0n) {
        throw conflict("The preset has a cloud revision but no setting ID.");
    }
    return settingId;
}

function queueSave(store, info, parent) {
    if (store.folder === "default") return null;
    const settingId = accountSettingId(info, store.folder);
    const parentId = parent?.local ? accountSettingId(parent._sidecar, store.folder) : parent?._settingId;
    const baseId = info?.baseId || parentId || "";
    if ((baseId && (!/^[\w-]+$/.test(baseId) || baseId === settingId)) || (settingId && settingId === parentId)) {
        throw conflict("Invalid OrcaSlicer filament parent ID.");
    }
    const state = settingId ? "update" : "create";
    const fields = { sync_info: state, user_id: store.folder, setting_id: settingId, base_id: baseId, updated_time: info?.revision ?? "0" };
    const eol = info?.text.includes("\r\n") ? "\r\n" : "\n";
    const lines = info?.text ? info.text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
    for (const [key, value] of Object.entries(fields)) {
        const index = lines.findIndex((line) => line.split("=", 1)[0].trim() === key);
        if (index < 0) lines.push(`${key} = ${value}`);
        else if (lines[index].slice(lines[index].indexOf("=") + 1).trim() !== value) lines[index] = `${key} = ${value}`;
    }
    const bytes = Buffer.from(lines.join(eol) + eol);
    if (bytes.length > INFO_LIMIT) invalid("Filament metadata exceeds 16 KiB");
    return { bytes, state, waitingForParent: Boolean(parent && !baseId) };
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
    const sha256 = digest(JSON.stringify([presetId, fileSha256, sidecar?.sha256 ?? null, parent && presetHash(parent)]));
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
            const sidecar = await readSidecar(dir, name, store.folder);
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
async function claim(target, destination, hash, root, limit) {
    if (digest(await readLocalFile(target, limit)) !== hash) throw changed();
    await rename(target, destination);
    try {
        if (digest(await readLocalFile(destination, limit)) !== hash) throw changed();
    } catch (error) {
        try {
            await publish(destination, target);
        } catch (restore) {
            throw conflict(`${reasonOf(restore)}. Displaced file: ${path.relative(root, destination)}`);
        }
        throw error;
    }
}

// Orca's orphan scan can queue a cloud deletion if it sees an ID without its JSON.
// Share its flock during file moves, never during the potentially long slice.
async function withPresetLock(store, operation) {
    if (process.platform !== "darwin" || store.folder === "default") return operation();
    const dir = await directory(store.home, []);
    if (!dir) throw changed();
    const O_EXLOCK = 0x20; // Darwin fcntl.h; not exposed by node:fs.
    const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_EXLOCK;
    const lock = await open(path.join(dir, "user.lock"), flags, 0o600).catch((error) => {
        if (error.code === "EAGAIN") throw conflict("OrcaSlicer is changing presets. Read list_presets again.");
        throw storeError(error);
    });
    try {
        const stat = await lock.stat();
        if (!stat.isFile() || stat.nlink !== 1) throw conflict("Invalid OrcaSlicer preset lock.");
        return await operation();
    } finally {
        await lock.close();
    }
}

const stage = (file, bytes) => writeFile(file, bytes, { flag: "wx", mode: 0o600, flush: true });
const reasonOf = (error) => error instanceof CanvasError ? error.message : error.code;

async function replacePreset({ store, base, name, bytes, previous, sidecar, queue, verify }) {
    const dir = await filamentDir(store, base, !previous);
    if (!dir) throw changed();
    const privateDir = await mkdtemp(path.join(dir, ".print-review-"));
    const root = base ? path.dirname(dir) : dir;
    const part = (ext, data, originalHash, limit, suffix = "") => ({
        target: path.join(dir, `${name}.${ext}`), data, hash: digest(data), previous: originalHash, limit,
        next: path.join(privateDir, `next${suffix}.tmp`), prior: path.join(privateDir, `previous${suffix}.bak`),
        displaced: path.join(privateDir, `unverified${suffix}.bak`), claimed: false, installed: false,
    });
    const json = part("json", bytes, previous, MAX_BYTES);
    const info = queue && part("info", queue.bytes, sidecar?.sha256 ?? null, INFO_LIMIT, ".info");
    const parts = info ? [json, info] : [json];
    const backupOf = (p) => ({ file: p.previous ? path.relative(root, p.prior) : null,
        target: path.relative(root, p.target), sha256: p.previous });
    const backup = previous ? backupOf(json) : null;
    if (backup && info) backup.sidecar = { ...backupOf(info), savedSha256: info.hash };
    const backupNote = () => {
        const saved = parts.filter((p) => p.claimed).map((p) => path.relative(root, p.prior));
        return saved.length ? ` Backup: ${saved.join(", ")}` : "";
    };
    const checkDir = async () => {
        if (await filamentDir(store, base) !== dir || !(await lstat(privateDir)).isDirectory()) throw changed();
    };
    const rollback = async () => {
        await checkDir();
        const conflicts = [];
        // Withdraw our queue entry first. Keep any intervening edits and never
        // leave a new occupant's metadata orphaned when undoing a creation.
        for (const p of parts.toReversed()) {
            if (!p.installed) continue;
            try {
                if (p === json && !previous && await readSidecar(dir, name, store.folder)) throw changed();
                await claim(p.target, p.displaced, p.hash, root, p.limit);
                p.installed = false;
                await unlink(p.displaced);
            } catch (failure) {
                conflicts.push(`${path.basename(p.target)}: ${reasonOf(failure)}`);
            }
        }
        for (const p of parts) {
            if (!p.claimed || p.installed) continue;
            try {
                if (p === info && !(await lstat(json.target)).isFile()) throw changed();
                const original = await readLocalFile(p.prior, p.limit);
                if (digest(original) !== p.previous) throw changed();
                const restore = `${p.prior}.restore`;
                await stage(restore, original);
                await publish(restore, p.target);
            } catch (failure) {
                conflicts.push(`${path.basename(p.target)}: ${reasonOf(failure)}`);
            }
        }
        if (conflicts.length) throw conflict(conflicts.join("; "));
    };
    const recover = async (error, locked) => {
        if (!parts.some((p) => p.claimed || p.installed)) throw error;
        try {
            if (locked) await rollback();
            else await withPresetLock(store, rollback);
        } catch (failure) {
            throw conflict(`Could not fully roll back ${name}: ${reasonOf(failure)}.${backupNote()}`);
        }
        const code = error.code === "preset_conflict" ? "preset_conflict" : "preset_unverified";
        throw new CanvasError(code, `${name} rolled back: ${reasonOf(error)}.${backupNote()}`);
    };
    try {
        for (const p of parts) await stage(p.next, p.data);
        await withPresetLock(store, async () => {
            if ((await activeStore(store.home)).id !== store.id) throw switched();
            await checkDir();
            if ((await readSidecar(dir, name, store.folder))?.sha256 !== sidecar?.sha256) throw changed();
            try {
                for (const p of parts.toReversed()) {
                    if (p.previous) {
                        await claim(p.target, p.prior, p.previous, root, p.limit);
                        p.claimed = true;
                    }
                }
                for (const p of parts) {
                    await publish(p.next, p.target);
                    p.installed = true;
                }
            } catch (error) {
                await recover(error, true);
            }
        });
        try {
            return { ...await verify(), backup };
        } catch (error) {
            await recover(error, false);
        }
    } finally {
        await checkDir();
        for (const p of parts) await unlink(p.next).catch((error) => { if (error.code !== "ENOENT") throw storeError(error); });
        if (!json.claimed) await rmdir(privateDir).catch((error) => { if (error.code !== "ENOTEMPTY") throw storeError(error); });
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
    const sibling = create && preset.local && !preset.local.base;
    const sidecar = create ? null : preset._sidecar;
    const queue = queueSave(store, sidecar, create && !sibling ? preset : preset._parent);
    const before = await baseline(preset);
    const fresh = await withLocalFilaments(factory, engine.home, store.id);
    check(fresh);
    const base = !create && preset.local.base;
    const previous = create ? null : preset.local.fileSha256;
    try {
        let data = {};
        // A regular user preset can only be duplicated as a sibling. Preserve
        // the original metadata on disk, never in the sandbox snapshot.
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
        const expected = resolveLocal(factory, fresh.index.filament, { name, base, bytes, storeId: store.id,
            sidecar: queue ? { sha256: digest(queue.bytes) } : sidecar });
        const reload = async () => {
            const catalog = await withLocalFilaments(factory, engine.home, store.id);
            if (create && preset.local && catalog.index.filament.get(source)?.sha256 !== preset.sha256) throw changed();
            const loaded = catalog.index.filament.get(expected.local.presetId);
            if (loaded?.sha256 !== expected.sha256) throw changed();
            return loaded;
        };
        return await replacePreset({ store, base, name, bytes, previous, sidecar, queue, verify: async () => {
            const loaded = await reload();
            const verification = await replay(loaded, before);
            await reload();
            return { op, preset: publicPreset(loaded), settings, verification, storeId: store.id,
                store: store.folder === "default" ? "default" : "account",
                sync: queue ? { status: "queued", operation: queue.state, waitingForParent: queue.waitingForParent,
                    message: queue.waitingForParent ? "Waiting for OrcaSlicer to resolve the parent ID before sync."
                        : "Queued locally for OrcaCloud. OrcaSlicer handles upload when signed in with preset sync enabled." }
                    : { status: "local" },
                reload: "If OrcaSlicer is open, restart it to see the saved preset." };
        } });
    } catch (error) {
        if (error instanceof CanvasError) throw error;
        if (error.code === "ENOENT") throw changed();
        throw storeError(error);
    }
}
