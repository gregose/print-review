// SPDX-License-Identifier: MIT
// Read back the editable, one-object subset written by Studio. Never use the flattened project mesh or
// source-history matrices for this check: each leaf has its own placement, topology and settings owner.

import { apply, encodeParts, indexMesh, multiply, partMatrix, placedBounds } from "../orca/project.mjs";
import { readZip } from "../zip.mjs";

const ROOT = "3D/3dmodel.model";
const RANGES = "Metadata/layer_config_ranges.xml";
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function requireMatch(ok, detail) {
    if (!ok) throw new Error(detail);
}

function numeric(text) {
    requireMatch(NUMBER.test(text) && Number.isFinite(Number(text)), `invalid number: ${text}`);
    return Number(text);
}

// Deliberately narrow XML dialect (double-quoted attributes, no comments, DTDs, CDATA or mixed content).
// Consume the whole document and keep parentage. Store the large vertex/triangle lists as flat numbers.
function parse(text, root) {
    const document = { children: [] };
    const stack = [document];
    const tag = /\s*<(\/?)([\w:]+)((?:\s+[\w:]+="[^"<]*")*)\s*(\/?)>/y;
    let at = text.match(/^\s*<\?xml\s+[^?]*\?>/)?.[0].length ?? 0;
    for (;;) {
        tag.lastIndex = at;
        const match = tag.exec(text);
        if (!match) break;
        at = tag.lastIndex;
        const [, end, name, attributes, closed] = match;
        const parent = stack.at(-1);
        if (end) {
            requireMatch(!attributes && !closed && parent.name === name, `unexpected </${name}>`);
            stack.pop();
            continue;
        }
        const a = Object.create(null);
        for (const [, key, value] of attributes.matchAll(/([\w:]+)="([^"]*)"/g)) {
            requireMatch(!(key in a), `duplicate ${name} attribute ${key}`);
            a[key] = value;
        }
        if (parent.values) {
            const vertex = parent.name === "vertices";
            requireMatch(closed && name === (vertex ? "vertex" : "triangle") && Object.keys(a).length === 3, `unexpected ${name} in ${parent.name}`);
            if (vertex) parent.values.push(numeric(a.x), numeric(a.y), numeric(a.z));
            else {
                requireMatch(/^\d+$/.test(a.v1) && /^\d+$/.test(a.v2) && /^\d+$/.test(a.v3), "invalid triangle indices");
                parent.values.push(Number(a.v1), Number(a.v2), Number(a.v3));
            }
            continue;
        }
        const node = { name, a, children: [] };
        parent.children.push(node);
        if (name === "vertices" || name === "triangles") node.values = [];
        if (!closed) {
            if (name === "option" || name === "metadata") {
                const next = text.indexOf("<", at);
                requireMatch(next >= at, `unterminated ${name}`);
                node.text = text.slice(at, next).trim();
                at = next;
            }
            stack.push(node);
        }
    }
    requireMatch(!text.slice(at).trim() && stack.length === 1 && document.children.length === 1 && document.children[0].name === root,
        `unsupported ${root} XML at character ${at}`);
    return document.children[0];
}

function only(node, children = [], attributes = []) {
    for (const child of node.children) requireMatch(children.includes(child.name), `unexpected ${child.name} in ${node.name}`);
    for (const key of Object.keys(node.a)) requireMatch(attributes.includes(key), `unexpected ${node.name} attribute ${key}`);
    return node.a;
}

const all = (node, name) => node.children.filter((n) => n.name === name);
function one(node, name) {
    const found = all(node, name);
    requireMatch(found.length === 1, `expected one ${name} in ${node.name}, found ${found.length}`);
    return found[0];
}

function transform(text) {
    if (text === undefined) return IDENTITY;
    const v = text.trim().split(/\s+/).map(numeric);
    requireMatch(v.length === 12, "invalid 3MF transform");
    // 3MF serializes the three basis vectors, then translation. Reject reflections, scale and shear.
    const [a, b, c, d, e, f, g, h, i] = v;
    const det = a * (e * i - f * h) + b * (f * g - d * i) + c * (d * h - e * g);
    const unit = [0, 3, 6].every((j) => Math.abs(Math.hypot(v[j], v[j + 1], v[j + 2]) - 1) < 1e-7);
    const cross = Math.max(Math.abs(a * d + b * e + c * f), Math.abs(a * g + b * h + c * i), Math.abs(d * g + e * h + f * i));
    requireMatch(unit && cross < 1e-7 && Math.abs(det - 1) < 1e-7, "non-rigid 3MF transform");
    return [a, d, g, v[9], b, e, h, v[10], c, f, i, v[11], 0, 0, 0, 1];
}

function checkRelationships(read, path, targets) {
    const rels = read(path, "Relationships");
    only(rels, ["Relationship"], ["xmlns"]);
    const ids = new Set();
    for (const rel of rels.children) {
        const { Id, Type, Target } = only(rel, [], ["Id", "Type", "Target"]);
        requireMatch(Id && !ids.has(Id), `ambiguous relationship ${Id} in ${path}`);
        ids.add(Id);
        if (Type === "http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel") {
            requireMatch(targets.delete(Target), `unexpected model relationship ${Target}`);
        } else requireMatch(path === "_rels/.rels" && Target?.endsWith(".png"), `unsupported relationship ${Target}`);
    }
    requireMatch(!targets.size, `missing model relationship for ${targets.values().next().value}`);
}

function readMeshes(entries, read) {
    checkRelationships(read, "_rels/.rels", new Set([`/${ROOT}`]));
    const resources = new Map();
    let item;
    for (const path of entries.keys()) {
        if (!path.endsWith(".model")) continue;
        const model = read(path, "model");
        const attrs = only(model, ["metadata", "resources", "build"], ["unit", "xml:lang", "xmlns", "xmlns:BambuStudio", "xmlns:p", "requiredextensions"]);
        requireMatch(attrs.unit === "millimeter" && attrs.xmlns === "http://schemas.microsoft.com/3dmanufacturing/core/2015/02", `unsupported units or model namespace: ${path}`);
        const production = attrs["xmlns:p"] === "http://schemas.microsoft.com/3dmanufacturing/production/2015/06";
        requireMatch(!attrs.requiredextensions || (production && attrs.requiredextensions === "p"), `unsupported model extension in ${path}`);
        for (const meta of all(model, "metadata")) only(meta, [], ["name"]);
        const objects = one(model, "resources");
        only(objects, ["object"]);
        requireMatch(objects.children.length, `empty resources in ${path}`);
        const targets = new Set();
        for (const object of objects.children) {
            const { id, type } = only(object, ["components", "mesh"], ["id", "type", "name", "p:UUID"]);
            const key = `${path}#${id}`;
            requireMatch(/^[1-9]\d*$/.test(id) && !resources.has(key) && object.children.length === 1, `ambiguous object ${key}`);
            const body = object.children[0];
            for (const component of all(body, "component")) {
                const file = component.a["p:path"];
                if (file === undefined) continue;
                requireMatch(production && file.startsWith("/3D/"), `invalid component path ${file}`);
                targets.add(file);
            }
            resources.set(key, { body, type });
        }
        const rels = path.replace(/\/([^/]+)$/, "/_rels/$1.rels");
        if (targets.size || entries.has(rels)) checkRelationships(read, rels, targets);
        const build = one(model, "build");
        only(build, path === ROOT ? ["item"] : [], ["p:UUID"]);
        if (path === ROOT) item = only(one(build, "item"), [], ["objectid", "transform", "printable", "p:UUID"]);
    }
    requireMatch(item?.printable === "1", "expected one printable build item");
    const meshes = new Map();
    function visit(path, id, matrix, depth) {
        const key = `${path}#${id}`;
        const object = resources.get(key);
        requireMatch(object && depth <= 4, `missing, repeated or unsupported resource ${key}`);
        resources.delete(key);
        const { body, type } = object;
        if (body.name === "components") {
            only(body, ["component"]);
            requireMatch(type === "model" && body.children.length, `invalid assembly ${key}`);
            for (const child of body.children) {
                const c = only(child, [], ["objectid", "p:path", "p:UUID", "transform"]);
                const file = c["p:path"];
                visit(file ? file.slice(1) : path, c.objectid, multiply(matrix, transform(c.transform)), depth + 1);
            }
            return;
        }
        only(body, ["vertices", "triangles"]);
        requireMatch(!meshes.has(id), `ambiguous part id ${id}`);
        const vertices = one(body, "vertices"), triangles = one(body, "triangles");
        only(vertices);
        only(triangles);
        meshes.set(id, { key, type, matrix, vertices: vertices.values, triangles: triangles.values });
    }
    visit(ROOT, item.objectid, transform(item.transform), 0);
    requireMatch(!resources.size, `extra object ${resources.keys().next().value}`);
    return { id: item.objectid, meshes };
}

function metadata(node, allowed) {
    const values = Object.create(null);
    for (const meta of all(node, "metadata")) {
        if (node.name === "object" && meta.a.face_count !== undefined) {
            only(meta, [], ["face_count"]);
            requireMatch(!("face_count" in values), "duplicate object face count");
            values.face_count = numeric(meta.a.face_count);
            continue;
        }
        const { key, value } = only(meta, [], ["key", "value"]);
        requireMatch(!meta.text && value !== undefined && allowed.includes(key) && !(key in values), `unexpected or duplicate ${node.name} setting ${key}`);
        values[key] = value;
    }
    return values;
}

function normalized(value) {
    const text = String(value);
    const number = text.replace(/%$/, "");
    return NUMBER.test(number) ? String(numeric(number)) + (text.endsWith("%") ? "%" : "") : text;
}

function settings(actual, expected) {
    for (const [key, value] of Object.entries(expected)) {
        const got = actual[key];
        requireMatch(got !== undefined && normalized(got) === normalized(value), `${key}: expected ${value}, found ${got ?? "no value"}`);
    }
}

function checkRanges(read, { target, overrides }) {
    const ranges = read(RANGES, "objects");
    only(ranges, ["object"]);
    const object = one(ranges, "object");
    requireMatch(only(object, ["range"], ["id"]).id === "1", "range must belong to object ordinal 1");
    const range = one(object, "range");
    const { min_z, max_z } = only(range, ["option"], ["min_z", "max_z"]);
    requireMatch(numeric(min_z) === target.fromMm && numeric(max_z) === target.toMm && target.fromMm < target.toMm,
        `expected ${target.fromMm}–${target.toMm} mm, found ${min_z}–${max_z} mm`);
    const values = Object.create(null);
    for (const option of range.children) {
        const { opt_key: key } = only(option, [], ["opt_key"]);
        requireMatch(Object.hasOwn(overrides, key) && !(key in values), `unexpected or duplicate range setting ${key}`);
        values[key] = option.text;
    }
    requireMatch(Object.hasOwn(overrides, "layer_height"), "unresolved range layer_height");
    settings(values, overrides);
}

function readParts(config, { id, meshes }, subtype, overrides, modelFilament) {
    only(config, ["object", "plate", "assemble"]);
    if (all(config, "assemble").length) only(one(config, "assemble"));
    const object = one(config, "object");
    requireMatch(only(object, ["metadata", "part"], ["id"]).id === id, `settings must belong to object ${id}`);
    const info = metadata(object, ["name", "extruder"]);
    requireMatch(info.extruder === String(modelFilament), `expected object extruder ${modelFilament}`);
    const plate = one(config, "plate");
    only(plate, ["metadata", "model_instance"]);
    const p = metadata(plate, ["plater_id", "plater_name", "locked", "filament_map_mode", "filament_maps", "filament_volume_maps", "gcode_file",
        "thumbnail_file", "thumbnail_no_light_file", "top_file", "pick_file"]);
    const instance = one(plate, "model_instance");
    only(instance, ["metadata"]);
    const i = metadata(instance, ["object_id", "instance_id", "identify_id"]);
    requireMatch(p.plater_id === "1" && i.object_id === id && i.instance_id === "0" && i.identify_id === "1", `plate 1 must bind object ${id}, instance 0`);
    requireMatch(!("gcode_file" in p) || p.gcode_file === "Metadata/plate_1.gcode", `unexpected plate G-code ${p.gcode_file}`);
    const parts = new Map();
    for (const part of all(object, "part")) {
        const { id: partId, subtype: role } = only(part, ["metadata", "mesh_stat"], ["id", "subtype", "uuid"]);
        const mesh = meshes.get(partId);
        const normal = role === "normal_part";
        requireMatch(mesh && !parts.has(role) && (normal || (subtype && role === subtype)), `missing, duplicate or unexpected part ${partId} (${role})`);
        requireMatch(mesh.type === (normal ? "model" : "other"), `wrong object type for ${role} ${mesh.key}`);
        meshes.delete(partId);
        parts.set(role, mesh);
        const keys = normal ? ["source_file", "source_object_id", "source_volume_id", "source_offset_x", "source_offset_y", "source_offset_z"] : Object.keys(overrides);
        const values = metadata(part, ["name", "matrix", ...keys]);
        if (!normal) settings(values, overrides);
        if (all(part, "mesh_stat").length) {
            const stat = only(one(part, "mesh_stat"), [], ["face_count", "edges_fixed", "degenerate_facets", "facets_removed", "facets_reversed", "backwards_edges"]);
            requireMatch(numeric(stat.face_count) === mesh.triangles.length / 3, `wrong face count for ${mesh.key}`);
        }
    }
    // A height-only input can have a direct build mesh, with no component records until Studio saves it.
    if (!subtype && !parts.size && meshes.get(id)?.key === `${ROOT}#${id}` && meshes.get(id).type === "model") {
        parts.set("normal_part", meshes.get(id));
        meshes.delete(id);
    }
    requireMatch(!meshes.size && parts.has("normal_part") && (!subtype || parts.has(subtype)), `expected normal_part${subtype ? ` and ${subtype}` : ""} and no extra parts`);
    requireMatch(info.face_count === undefined || info.face_count === parts.get("normal_part").triangles.length / 3, "wrong printable face count");
    return parts;
}

const axes = [0, 1, 2];
const point = (vertices, i) => [vertices[i * 3], vertices[i * 3 + 1], vertices[i * 3 + 2]];

// Propagate binary32 vertex rounding and Studio's nine significant digits for the serialized
// transforms separately along each bed axis, including rotations of off-origin meshes.
function precision(vertices, transform) {
    const { min, max } = placedBounds(vertices, IDENTITY);
    const scale = axes.map((k) => Math.max(Math.abs(min[k]), Math.abs(max[k])));
    return axes.map((k) => {
        const span = axes.reduce((sum, j) => sum + Math.abs(transform[4 * k + j]) * scale[j], 0);
        return span * 2 ** -24 + (span + Math.abs(transform[4 * k + 3])) * 5e-9;
    });
}

function oriented(a, b, c) {
    if (b < a && b < c) return `${b},${c},${a}`;
    if (c < a && c < b) return `${c},${a},${b}`;
    return `${a},${b},${c}`;
}

function compare(mesh, positions, modelToBed) {
    const { vertices, triangles, matrix } = mesh;
    const expected = indexMesh(positions);
    requireMatch(vertices.length && vertices.length === expected.vertices.length && triangles.length && triangles.length === expected.triangles.length,
        `${mesh.key}: ${vertices.length / 3} vertices, ${triangles.length / 3} faces; expected ${expected.vertices.length / 3}, ${expected.triangles.length / 3}`);
    const { min, max: upper } = placedBounds(vertices, matrix);
    const wanted = placedBounds(expected.vertices, modelToBed);
    const savedError = precision(vertices, matrix);
    const tolerance = precision(expected.vertices, modelToBed).map((v, k) => {
        // Include one bed-space conversion; fail closed rather than widening beyond 50 nm for a distant origin.
        const bed = Math.max(Math.abs(wanted.min[k]), Math.abs(wanted.max[k])) * 2 ** -24;
        return Math.min(5e-5, v + savedError[k] + bed + 1e-9);
    });
    const errors = axes.map((k) => Math.max(Math.abs(min[k] - wanted.min[k]), Math.abs(upper[k] - wanted.max[k])));
    const bounds = `bed bounds ${min} to ${upper} mm, max error ${Math.max(...errors)} mm`;
    requireMatch(errors.every((v, k) => v <= tolerance[k]), `${bounds} (XYZ tolerance ${tolerance} mm)`);
    const n = vertices.length / 3;
    const grid = new Map();
    const cell = (p, offset) => p.map((v, k) => Math.floor((v / tolerance[k] + offset) / 2));
    for (let i = 0; i < n; i++) {
        const p = apply(modelToBed, point(expected.vertices, i));
        const key = cell(p, 0).join(",");
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push({ i, p });
    }
    const remap = new Uint32Array(n), used = new Uint8Array(n);
    let max = -1, sum = 0, witness;
    for (let i = 0; i < n; i++) {
        const p = apply(matrix, point(vertices, i));
        const [x, y, z] = cell(p, -1);
        let match;
        // A cell is two tolerances wide, so the candidate interval touches at most two cells per axis.
        for (let j = 0; j < 8; j++) {
            const bucket = grid.get(`${x + (j & 1)},${y + ((j >> 1) & 1)},${z + (j >> 2)}`);
            if (!bucket) continue;
            for (const candidate of bucket) {
                if (!axes.every((k) => Math.abs(p[k] - candidate.p[k]) <= tolerance[k])) continue;
                requireMatch(!match && !used[candidate.i], `ambiguous vertex ${i} at ${p} mm`);
                match = candidate;
            }
        }
        requireMatch(match, `unmatched vertex ${i} at ${p} mm (XYZ tolerance ${tolerance} mm)`);
        remap[i] = match.i;
        used[match.i] = 1;
        const residual = Math.hypot(...axes.map((k) => p[k] - match.p[k]));
        sum += residual * residual;
        if (residual > max) {
            max = residual;
            witness = `${i} at ${p}`;
        }
    }
    const counts = new Map();
    const t = expected.triangles;
    for (let i = 0; i < t.length; i += 3) {
        const key = oriented(t[i], t[i + 1], t[i + 2]);
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (let i = 0; i < triangles.length; i += 3) {
        const key = oriented(remap[triangles[i]], remap[triangles[i + 1]], remap[triangles[i + 2]]);
        requireMatch(counts.get(key) > 0, `unexpected oriented triangle ${i / 3} (${key})`);
        counts.set(key, counts.get(key) - 1);
    }
    return `${mesh.key}: ${n} vertices, ${t.length / 3} oriented triangles; max ${max} mm (vertex ${witness}), RMS ${Math.sqrt(sum / n)} mm; ${bounds}`;
}

// Whether Studio saved a part exactly as encodeParts wrote it (binary32 vertices and the part's transform).
// Otherwise reloading the project moves the part by its rounding, which can change its paths.
function savedAsSent(mesh, { local, shift }, item) {
    const { vertices } = indexMesh(local);
    const sent = new Set();
    for (let i = 0; i < vertices.length; i += 3) sent.add(`${vertices[i]},${vertices[i + 1]},${vertices[i + 2]}`);
    const v = mesh.vertices;
    let changed = 0;
    for (let i = 0; i < v.length; i += 3) if (!sent.has(`${Math.fround(v[i])},${Math.fround(v[i + 1])},${Math.fround(v[i + 2])}`)) changed++;
    const matrix = partMatrix(item, shift);
    const delta = Math.max(...matrix.slice(0, 12).map((x, j) => Math.abs(x - mesh.matrix[j])));
    const exact = !changed && !delta && v.length === vertices.length;
    const what = [(changed || v.length !== vertices.length) && `${changed} of ${v.length / 3} vertices (sent ${vertices.length / 3})`,
        delta && `transform entries by up to ${delta}`].filter(Boolean);
    return { exact, detail: exact ? "saved as sent" : `moved on save: ${what.join(", ")}` };
}

/** Whether Studio saved a project's one model part exactly as sent. */
export function savedModel(buffer, { positions, modelToBed }) {
    try {
        const entries = readZip(buffer, { maxEntryBytes: 512 * 1024 * 1024 });
        const read = (path, root) => {
            requireMatch(entries.has(path), `missing ${path}`);
            return parse(entries.get(path)().toString("utf8"), root);
        };
        const { meshes } = readMeshes(entries, read);
        requireMatch(meshes.size === 1, `expected one part, found ${meshes.size}`);
        const { parts: [part], item } = encodeParts([positions], modelToBed);
        return { part: "normal_part", ...savedAsSent([...meshes.values()][0], part, item) };
    } catch (error) {
        return { part: "normal_part", exact: false, detail: error.message };
    }
}

/** Compare the Studio-written project against the reviewed STL-frame soups, not the package we sent it. */
export function verifyParts(buffer, { positions, modelToBed, modifier, maskPositions, modelFilament = 1 }) {
    const checks = [];
    let name = "editable parts";
    try {
        const entries = readZip(buffer, { maxEntryBytes: 512 * 1024 * 1024 });
        // readZip returns a Map; don't let a second copy of an entry silently replace the original.
        const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
        requireMatch(entries.size === buffer.readUInt16LE(end + 10), "duplicate project entry");
        const names = new Set();
        for (const path of entries.keys()) {
            const lower = path.toLowerCase();
            requireMatch(!names.has(lower) && !path.includes("\\") && !/(^|\/)\.{0,2}\//.test(path), `ambiguous project path ${path}`);
            names.add(lower);
            if (lower.endsWith(".model")) requireMatch(path.startsWith("3D/") && path.endsWith(".model"), `unsupported model path ${path}`);
            if (/^metadata\/.*\.(?:config|xml|txt)$/i.test(path)) {
                requireMatch([RANGES, "Metadata/model_settings.config", "Metadata/project_settings.config", "Metadata/slice_info.config",
                    "Metadata/cut_information.xml"].includes(path), `unsupported settings file ${path}`);
            }
        }
        const read = (path, root) => {
            requireMatch(entries.has(path), `missing ${path}`);
            return parse(entries.get(path)().toString("utf8"), root);
        };
        const { kind, target, overrides = {} } = modifier;
        const band = target.shape === "height";
        requireMatch(band ? kind === "settings" && !maskPositions : ["box", "cylinder", "sphere", "mesh"].includes(target.shape) && maskPositions,
            "unsupported target or missing mask");
        requireMatch(kind === "settings" ? Object.keys(overrides).length : ["support_enforcer", "support_blocker"].includes(kind) && !Object.keys(overrides).length,
            `invalid ${kind} settings`);
        const subtype = band ? null : kind === "settings" ? "modifier_part" : kind;
        const project = readMeshes(entries, read);
        const parts = readParts(read("Metadata/model_settings.config", "config"), project, subtype, overrides, modelFilament);
        requireMatch(entries.has(RANGES) === band, band ? "missing height range" : "unexpected height range");
        if (band) checkRanges(read, modifier);
        checks.push({ name, ok: true, detail: `plate 1, object ${project.id}, ${modifier.id}: ${subtype ?? `${target.fromMm}–${target.toMm} mm`}, ${JSON.stringify(overrides)}` });
        const { parts: sent, item } = encodeParts(maskPositions ? [positions, maskPositions] : [positions], modelToBed);
        for (const [role, mesh] of parts) {
            name = `${role} geometry`;
            const normal = role === "normal_part";
            try {
                checks.push({ name, ok: true, detail: compare(mesh, normal ? positions : maskPositions, modelToBed),
                    saved: savedAsSent(mesh, sent[normal ? 0 : 1], item) });
            } catch (error) {
                checks.push({ name, ok: false, detail: error.message, saved: savedAsSent(mesh, sent[normal ? 0 : 1], item) });
            }
        }
    } catch (error) {
        checks.push({ name, ok: false, detail: error.message });
    }
    return checks;
}
