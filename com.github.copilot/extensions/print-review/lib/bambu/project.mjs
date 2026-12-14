// SPDX-License-Identifier: AGPL-3.0-or-later
// Bambu Studio project files (.3mf): the input print-review hands to Bambu Studio's own exporter, and the reader
// that checks what it wrote.
//
// The exporter is Bambu Studio's (`--export-3mf`). Its command line renders plate thumbnails with OpenGL unless the
// first input is a Bambu Studio 3MF whose plate already names thumbnail, no-light, top and pick images, and the
// model is neither arranged nor oriented (BambuStudio.cpp, the export_to_3mf thumbnail stage). The input built
// here is that: the Bambu Studio 3MF layout (generator metadata, project_settings.config, model_settings.config with
// one plate, its object instance and its four images), the mesh in its own (STL) coordinates and the build item
// carrying modelToBed. The project settings in it are the reviewed system presets; the command line loads the same
// presets and overrides on top, so the settings in the exported project are Bambu Studio's.

import { readZip } from "../zip.mjs";
import { indexMesh, multiply, threeMfTransform, zipStore } from "../orca/project.mjs";
import { PRESET_META_KEYS, expandedPreset } from "./profiles.mjs";

const xml = (s) => String(s).replace(/[<>&"']/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[ch]);

export const THUMBNAILS = {
    thumbnail_file: "Metadata/plate_1.png",
    thumbnail_no_light_file: "Metadata/plate_no_light_1.png",
    top_file: "Metadata/top_1.png",
    pick_file: "Metadata/pick_1.png",
};

/**
 * Project settings for the input: machine, process and filament settings of the expanded system presets (no
 * preset bookkeeping keys), named by the presets, `from: "project"`.
 */
export function projectSettings(presets, version) {
    const settings = {};
    for (const p of [presets.machine, presets.process, ...presets.filaments]) {
        for (const [k, v] of Object.entries(expandedPreset(p._config))) if (!PRESET_META_KEYS.has(k)) settings[k] = v;
    }
    // A project lists each filament once per extruder variant it has settings for, and filament_self_index names
    // the filament of each of those entries; Bambu Studio refuses a project whose two lists differ in length.
    const variants = settings.filament_extruder_variant;
    if (Array.isArray(variants) && presets.filaments.length === 1) settings.filament_self_index = variants.map(() => "1");
    return {
        ...settings,
        name: "project_settings",
        from: "project",
        version,
        printer_settings_id: presets.machine.name,
        print_settings_id: presets.process.name,
        filament_settings_id: presets.filaments.map((f) => f.name),
    };
}

function modelFile(positions, modelToBed, name, appVersion) {
    const { vertices, triangles } = indexMesh(positions);
    const parts = [
        '<?xml version="1.0" encoding="UTF-8"?>\n',
        '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021">\n',
        ` <metadata name="Application">BambuStudio-${xml(appVersion)}</metadata>\n`,
        ' <metadata name="BambuStudio:3mfVersion">1</metadata>\n',
        ` <resources>\n  <object id="1" type="model" name="${xml(name)}">\n   <mesh>\n    <vertices>\n`,
    ];
    for (let i = 0; i < vertices.length; i += 3) parts.push(`     <vertex x="${vertices[i]}" y="${vertices[i + 1]}" z="${vertices[i + 2]}"/>\n`);
    parts.push("    </vertices>\n    <triangles>\n");
    for (let i = 0; i < triangles.length; i += 3) parts.push(`     <triangle v1="${triangles[i]}" v2="${triangles[i + 1]}" v3="${triangles[i + 2]}"/>\n`);
    parts.push("    </triangles>\n   </mesh>\n  </object>\n </resources>\n");
    parts.push(` <build>\n  <item objectid="1" transform="${threeMfTransform(modelToBed)}" printable="1"/>\n </build>\n</model>\n`);
    return Buffer.from(parts.join(""), "utf8");
}

function modelSettings(name, { filamentMap, filamentMapMode }) {
    const meta = (k, v) => `    <metadata key="${xml(k)}" value="${xml(v)}"/>\n`;
    const plate = [meta("plater_id", 1), meta("plater_name", ""), meta("locked", "false")];
    if (filamentMapMode) plate.push(meta("filament_map_mode", filamentMapMode));
    if (filamentMap) plate.push(meta("filament_maps", filamentMap));
    for (const [k, v] of Object.entries(THUMBNAILS)) plate.push(meta(k, v));
    return Buffer.from([
        '<?xml version="1.0" encoding="UTF-8"?>\n<config>\n',
        '  <object id="1">\n', meta("name", name), meta("extruder", 1), "  </object>\n",
        "  <plate>\n", ...plate,
        "    <model_instance>\n", "  " + meta("object_id", 1), "  " + meta("instance_id", 0), "  " + meta("identify_id", 1), "    </model_instance>\n",
        "  </plate>\n</config>\n",
    ].join(""), "utf8");
}

/**
 * The Bambu Studio 3MF handed to `--export-3mf`. `thumbnails`: { plate, noLight, top, pick } PNG buffers.
 * `overrides` supplies the plate's filament map when one was chosen.
 */
export function bambuInputProject({ positions, modelToBed, name, presets, appVersion, presetVersion, thumbnails, overrides = {} }) {
    const filamentMap = overrides.filament_map === undefined ? null : String(overrides.filament_map).split(",").map((s) => s.trim()).join(" ");
    return zipStore([
        ["[Content_Types].xml", Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="config" ContentType="text/xml"/></Types>\n')],
        ["_rels/.rels", Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/><Relationship Target="/Metadata/plate_1.png" Id="rel-2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail"/></Relationships>\n')],
        ["3D/3dmodel.model", modelFile(positions, modelToBed, name, appVersion)],
        ["Metadata/project_settings.config", Buffer.from(JSON.stringify(projectSettings(presets, presetVersion), null, 4) + "\n", "utf8")],
        ["Metadata/model_settings.config", modelSettings(name, { filamentMap, filamentMapMode: overrides.filament_map_mode })],
        [THUMBNAILS.thumbnail_file, thumbnails.plate],
        [THUMBNAILS.thumbnail_no_light_file, thumbnails.noLight],
        [THUMBNAILS.top_file, thumbnails.top],
        [THUMBNAILS.pick_file, thumbnails.pick],
    ]);
}

// --- Reading an exported project -------------------------------------------------------------------------------

const MAX_PROJECT_ENTRY = 512 * 1024 * 1024;
const ATTR = (name) => new RegExp(`\\s${name}="([^"]*)"`);
const attr = (tag, name) => ATTR(name).exec(tag)?.[1];

/** A 3MF transform attribute (row-vector, 12 numbers) as a row-major 4x4 for column vectors. */
export function fromThreeMfTransform(text) {
    const v = String(text ?? "").trim().split(/\s+/).map(Number);
    if (v.length !== 12 || !v.every(Number.isFinite)) return null;
    return [v[0], v[3], v[6], v[9], v[1], v[4], v[7], v[10], v[2], v[5], v[8], v[11], 0, 0, 0, 1];
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function parseModel(text) {
    const objects = new Map();
    const objectRe = /<object\b([^>]*)>([\s\S]*?)<\/object>/g;
    for (let m; (m = objectRe.exec(text));) {
        const id = attr(m[1], "id");
        const body = m[2];
        const vertices = [];
        for (const v of body.matchAll(/<vertex\b([^>]*)\/?>/g)) vertices.push([Number(attr(v[1], "x")), Number(attr(v[1], "y")), Number(attr(v[1], "z"))]);
        const triangles = (body.match(/<triangle\b/g) ?? []).length;
        const components = [];
        for (const c of body.matchAll(/<component\b([^>]*)\/?>/g)) {
            components.push({ path: attr(c[1], "p:path") ?? null, objectid: attr(c[1], "objectid"), transform: fromThreeMfTransform(attr(c[1], "transform")) ?? IDENTITY });
        }
        objects.set(id, { name: attr(m[1], "name") ?? null, vertices, triangles, components });
    }
    const items = [];
    for (const i of text.matchAll(/<item\b([^>]*)\/?>/g)) items.push({ objectid: attr(i[1], "objectid"), transform: fromThreeMfTransform(attr(i[1], "transform")) ?? IDENTITY });
    const metadata = {};
    for (const md of text.matchAll(/<metadata\s+name="([^"]+)"\s*>([^<]*)<\/metadata>/g)) metadata[md[1]] = md[2];
    return { objects, items, metadata };
}

/**
 * Reads an exported Bambu Studio project: its meshes (through build items and components, into bed coordinates),
 * project settings, plates and generator. Returns { entries, generator, settings, plates, objects, items, triangles,
 * worldVertices } or throws when it is not a readable project.
 */
export function readBambuProject(buffer) {
    const entries = readZip(buffer, { maxEntryBytes: MAX_PROJECT_ENTRY });
    const text = (name) => (entries.has(name) ? entries.get(name)().toString("utf8") : null);
    const root = text("3D/3dmodel.model");
    if (!root) throw new Error("the project has no 3D/3dmodel.model");
    const main = parseModel(root);
    const files = new Map([["/3D/3dmodel.model", main]]);
    const model = (p) => {
        if (!files.has(p)) {
            const t = text(p.replace(/^\//, ""));
            files.set(p, t === null ? null : parseModel(t));
        }
        return files.get(p);
    };
    const worldVertices = [];
    let triangles = 0;
    const objects = [];
    const visit = (file, id, transform, depth) => {
        const obj = file?.objects.get(id);
        if (!obj || depth > 4) return;
        triangles += obj.triangles;
        for (const v of obj.vertices) {
            worldVertices.push([0, 1, 2].map((r) => transform[r * 4] * v[0] + transform[r * 4 + 1] * v[1] + transform[r * 4 + 2] * v[2] + transform[r * 4 + 3]));
        }
        for (const c of obj.components) visit(c.path ? model(c.path) : file, c.objectid, multiply(transform, c.transform), depth + 1);
    };
    for (const item of main.items) {
        objects.push({ id: item.objectid, name: main.objects.get(item.objectid)?.name ?? null, transform: item.transform });
        visit(main, item.objectid, item.transform, 0);
    }
    let settings = null;
    const config = text("Metadata/project_settings.config");
    if (config !== null) {
        try {
            settings = JSON.parse(config);
        } catch {
            settings = null;
        }
    }
    const plates = [];
    const ms = text("Metadata/model_settings.config") ?? "";
    for (const p of ms.matchAll(/<plate>([\s\S]*?)<\/plate>/g)) {
        const meta = {};
        for (const m of p[1].matchAll(/<metadata\s+key="([^"]+)"\s+value="([^"]*)"\s*\/>/g)) if (!(m[1] in meta)) meta[m[1]] = m[2];
        plates.push({ ...meta, instances: (p[1].match(/<model_instance>/g) ?? []).length });
    }
    return { entries: [...entries.keys()], generator: main.metadata.Application ?? null, settings, plates, objects, items: main.items, triangles, worldVertices };
}
