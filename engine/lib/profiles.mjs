// SPDX-License-Identifier: AGPL-3.0-or-later
// Reads a Muon3D profile set and flattens a preset as its docs/PROFILES.md, section 4, describes.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

const METADATA = new Set([
    "version", "name", "url", "type", "setting_id", "filament_id", "from", "description",
    "instantiation", "inherits", "renamed_from", "is_custom_defined",
]);

function sha256(buf) {
    return createHash("sha256").update(buf).digest("hex");
}

/** dir: the set's versioned folder (the one holding index.*.json). Bundles are checked against the index. */
export function loadProfileSet(dir) {
    const indexFile = readdirSync(dir).find((f) => /^index\.[0-9a-f]+\.json$/.test(f));
    if (!indexFile) throw new Error(`profiles: no index in ${dir}`);
    const index = JSON.parse(readFileSync(path.join(dir, indexFile), "utf8"));
    const bundles = new Map();
    const bundle = (id) => {
        if (!bundles.has(id)) {
            const entry = index.vendors.find((v) => v.id === id);
            if (!entry) throw new Error(`profiles: vendor ${id} is not in the set`);
            const gz = readFileSync(path.join(dir, entry.bundle.path));
            if (sha256(gz) !== entry.bundle.sha256) throw new Error(`profiles: ${entry.bundle.path} does not match its sha256`);
            bundles.set(id, JSON.parse(gunzipSync(gz).toString("utf8")));
        }
        return bundles.get(id);
    };
    return { index, bundle };
}

export function flattenPreset(set, vendorId, type, name) {
    const library = set.index.library;
    const lookup = (b, n) => b.presets[type][n] ?? b.presets[type][b.renamed?.[type]?.[n]];
    let ownerId = vendorId;
    let file = lookup(set.bundle(vendorId), name);
    if (!file && type === "filament" && library) {
        ownerId = library;
        file = lookup(set.bundle(library), name);
    }
    if (!file) throw new Error(`profiles: no ${type} preset "${name}" in ${vendorId}`);
    const current = file.name ?? name;

    const chain = [file];
    const seen = new Set([current]);
    let walkId = ownerId;
    while (chain.at(-1).inherits) {
        const parentName = chain.at(-1).inherits;
        if (seen.has(parentName)) throw new Error(`profiles: inheritance loop at "${parentName}"`);
        seen.add(parentName);
        let parent = set.bundle(walkId).presets[type][parentName];
        if (!parent && type === "filament" && library && walkId !== library) {
            walkId = library;
            parent = set.bundle(library).presets[type][parentName];
        }
        if (!parent) throw new Error(`profiles: parent "${parentName}" of ${type} "${current}" is missing`);
        chain.push(parent);
    }

    const out = { ...set.index.defaults[type] };
    for (const f of [...chain].reverse()) {
        for (const [k, v] of Object.entries(f)) if (!METADATA.has(k)) out[k] = v;
    }
    if (type === "filament") {
        const id = chain.find((f) => f.filament_id)?.filament_id;
        if (id) out.filament_id = id;
    }
    Object.assign(out, set.bundle(ownerId).adjust?.[type]?.[current] ?? {});
    out.name = current;
    out.from = "system";
    out.type = type;
    return out;
}

/** The canonical hash the set's goldens.json.gz records for a flattened preset. */
export function canonicalHash(config) {
    const drop = new Set(["name", "from", "type", "version", "instantiation"]);
    const keys = Object.keys(config).filter((k) => !drop.has(k)).sort();
    const obj = {};
    for (const k of keys) obj[k] = config[k];
    return sha256(Buffer.from(JSON.stringify(obj), "utf8"));
}
