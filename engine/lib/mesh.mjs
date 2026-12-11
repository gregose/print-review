// SPDX-License-Identifier: AGPL-3.0-or-later
// Mesh inputs for the spike: STL (binary and ASCII), Bambu/Orca project 3MF (build items, components,
// transforms, plates), and a synthetic cube. Every mesh is a triangle soup: 9 floats per triangle.

import { readZip } from "./zip.mjs";

export function parseStl(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
    if (buf.length >= 84) {
        const n = buf.readUInt32LE(80);
        if (84 + n * 50 === buf.length) {
            const out = new Float32Array(n * 9);
            for (let i = 0; i < n; i++) {
                const base = 84 + i * 50 + 12;
                for (let j = 0; j < 9; j++) out[i * 9 + j] = buf.readFloatLE(base + j * 4);
            }
            return out;
        }
    }
    const text = buf.toString("utf8");
    if (!/^\s*solid\b/.test(text)) throw new Error("stl: neither binary nor ASCII");
    const values = [];
    for (const m of text.matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) values.push(+m[1], +m[2], +m[3]);
    if (values.length % 9) throw new Error("stl: vertex count is not a multiple of 3");
    return Float32Array.from(values);
}

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

export function parseTransform(text) {
    if (!text) return IDENTITY;
    const m = text.trim().split(/\s+/).map(Number);
    if (m.length !== 12 || m.some((v) => !Number.isFinite(v))) throw new Error(`3mf: bad transform "${text}"`);
    return m;
}

// 3MF row-vector convention: [x y z 1] * M.
export function compose(a, b) {
    const r = new Array(12);
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
    }
    for (let j = 0; j < 3; j++) r[9 + j] = a[9] * b[j] + a[10] * b[3 + j] + a[11] * b[6 + j] + b[9 + j];
    return r;
}

function applyTransform(soup, m) {
    const out = new Float32Array(soup.length);
    for (let i = 0; i < soup.length; i += 3) {
        const x = soup[i], y = soup[i + 1], z = soup[i + 2];
        out[i] = x * m[0] + y * m[3] + z * m[6] + m[9];
        out[i + 1] = x * m[1] + y * m[4] + z * m[7] + m[10];
        out[i + 2] = x * m[2] + y * m[5] + z * m[8] + m[11];
    }
    return out;
}

const attr = (tag, name) => tag.match(new RegExp(`(?:^|\\s)${name.replace(":", "\\:")}="([^"]*)"`))?.[1];

function parseModelXml(xml) {
    const objects = new Map();
    for (const m of xml.matchAll(/<object\b([^>]*)>([\s\S]*?)<\/object>/g)) {
        const id = attr(m[1], "id");
        const body = m[2];
        const meshMatch = body.match(/<mesh>([\s\S]*?)<\/mesh>/);
        if (meshMatch) {
            const v = [];
            for (const vm of meshMatch[1].matchAll(/<vertex\s+x="([^"]+)"\s+y="([^"]+)"\s+z="([^"]+)"/g)) v.push(+vm[1], +vm[2], +vm[3]);
            const soup = [];
            for (const tm of meshMatch[1].matchAll(/<triangle\s+v1="(\d+)"\s+v2="(\d+)"\s+v3="(\d+)"/g)) {
                for (const k of [tm[1], tm[2], tm[3]]) soup.push(v[k * 3], v[k * 3 + 1], v[k * 3 + 2]);
            }
            objects.set(id, { mesh: Float32Array.from(soup) });
        } else {
            const components = [...body.matchAll(/<component\b([^>]*)\/>/g)].map((c) => ({
                objectid: attr(c[1], "objectid"),
                path: attr(c[1], "p:path"),
                transform: parseTransform(attr(c[1], "transform")),
            }));
            objects.set(id, { components });
        }
    }
    const items = [...xml.matchAll(/<item\b([^>]*)\/>/g)].map((m) => ({
        objectid: attr(m[1], "objectid"),
        transform: parseTransform(attr(m[1], "transform")),
        printable: attr(m[1], "printable") !== "0",
    }));
    return { objects, items };
}

/**
 * Reads a project 3MF. Returns { objects: [{ id, name, plate, mesh }] } with each build item's mesh in
 * the 3MF's world coordinates (plate offsets not removed), and `plates`: Map<plateId, objectId[]>.
 */
export function parse3mf(input) {
    const zip = readZip(input);
    const read = (name) => {
        const key = name.replace(/^\//, "");
        const get = zip.get(key);
        if (!get) throw new Error(`3mf: missing ${key}`);
        return get().toString("utf8");
    };
    const models = new Map();
    const model = (path) => {
        if (!models.has(path)) models.set(path, parseModelXml(read(path)));
        return models.get(path);
    };
    const root = model("3D/3dmodel.model");
    const resolve = (path, id, transform, depth = 0) => {
        if (depth > 8) throw new Error("3mf: component nesting too deep");
        const obj = model(path).objects.get(id);
        if (!obj) throw new Error(`3mf: object ${id} not found in ${path}`);
        if (obj.mesh) return [applyTransform(obj.mesh, transform)];
        return obj.components.flatMap((c) => resolve(c.path ?? path, c.objectid, compose(c.transform, transform), depth + 1));
    };

    const names = new Map();
    const plates = new Map();
    if (zip.has("Metadata/model_settings.config")) {
        const cfg = read("Metadata/model_settings.config");
        for (const m of cfg.matchAll(/<object id="([^"]+)">([\s\S]*?)<\/object>/g)) {
            const name = m[2].match(/<metadata key="name" value="([^"]*)"/)?.[1];
            if (name) names.set(m[1], name);
        }
        for (const m of cfg.matchAll(/<plate>([\s\S]*?)<\/plate>/g)) {
            const plate = Number(m[1].match(/key="plater_id" value="(\d+)"/)?.[1]);
            const ids = [...m[1].matchAll(/key="object_id" value="([^"]+)"/g)].map((x) => x[1]);
            plates.set(plate, ids);
        }
    }
    const plateOf = (id) => [...plates].find(([, ids]) => ids.includes(id))?.[0] ?? 1;

    const objects = root.items.filter((it) => it.printable).map((it) => {
        const parts = resolve("3D/3dmodel.model", it.objectid, it.transform);
        const mesh = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
        let o = 0;
        for (const p of parts) { mesh.set(p, o); o += p.length; }
        return { id: it.objectid, name: names.get(it.objectid) ?? `object_${it.objectid}`, plate: plateOf(it.objectid), mesh };
    });
    return { objects, plates };
}

export function bounds(soup) {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < soup.length; i += 3) {
        for (let k = 0; k < 3; k++) {
            const v = soup[i + k];
            if (v < min[k]) min[k] = v;
            if (v > max[k]) max[k] = v;
        }
    }
    return { min, max };
}

export function translate(soup, dx, dy, dz) {
    const out = new Float32Array(soup.length);
    for (let i = 0; i < soup.length; i += 3) {
        out[i] = soup[i] + dx;
        out[i + 1] = soup[i + 1] + dy;
        out[i + 2] = soup[i + 2] + dz;
    }
    return out;
}

/** An axis-aligned box as an outward-facing triangle soup, minimum corner at (x, y, 0). */
export function box(x, y, sx, sy, sz) {
    const p = (i) => [x + (i & 1 ? sx : 0), y + (i & 2 ? sy : 0), i & 4 ? sz : 0];
    const quads = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
    const out = [];
    for (const [a, b, c, d] of quads) out.push(...p(a), ...p(b), ...p(c), ...p(a), ...p(c), ...p(d));
    return Float32Array.from(out);
}
