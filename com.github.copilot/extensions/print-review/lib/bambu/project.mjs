// SPDX-License-Identifier: MIT
// Bambu Studio project files (.3mf): the input print-review hands to Bambu Studio's own exporter, and the reader
// that checks what it wrote.
//
// The exporter is Bambu Studio's (`--export-3mf`). Its command line renders plate thumbnails with OpenGL unless the
// first input is a Bambu Studio 3MF whose plate already names thumbnail, no-light, top and pick images, and the
// model is neither arranged nor oriented (BambuStudio.cpp, the export_to_3mf thumbnail stage). The input built
// here is that: the Bambu Studio 3MF layout (generator metadata, project_settings.config, model_settings.config with
// one plate, its object instance and its four images), the mesh in its own (STL) coordinates and the build item
// carrying modelToBed. Its project settings are the reviewed system presets with the overrides applied, recorded the
// way Bambu Studio saves a project whose system presets were edited: *_settings_id name the system presets and
// different_settings_to_system lists, per preset, the keys that differ from it (PresetBundle::full_fff_config). The
// app needs that list: opening a project, it resets every key of a system preset that the list doesn't name to the
// preset's value (PresetCollection::load_external_preset -> DynamicPrintConfig::update_non_diff_values_to_base_config).
// The exporter runs with no presets or settings on the command line, so it keeps these settings and that list.

import { readZip } from "../zip.mjs";
import { encodeParts, indexMesh, multiply, threeMfTransform, zipStore } from "../orca/project.mjs";
import { PRESET_META_KEYS, expandedPreset } from "./profiles.mjs";
import { maskPositions } from "../modifiers.mjs";
import { PROJECT_KEYS as PROJECT_LEVEL_KEYS } from "../slicer/materials.mjs";

const xml = (s) => String(s).replace(/[<>&"']/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[ch]);

export const THUMBNAILS = {
    thumbnail_file: "Metadata/plate_1.png",
    thumbnail_no_light_file: "Metadata/plate_no_light_1.png",
    top_file: "Metadata/top_1.png",
    pick_file: "Metadata/pick_1.png",
};

// Keys Bambu Studio never counts as a difference from a system preset (PresetBundle.cpp, ignore_settings_list).
export const IGNORED_DIFFERENCE_KEYS = new Set(["inherits", "print_settings_id", "filament_settings_id", "printer_settings_id"]);
// Project-level settings: saved in the project but in no preset, so never listed as a preset difference.
export { PROJECT_LEVEL_KEYS };

const presetKeys = (p) => new Set(Object.keys(expandedPreset(p._config)).filter((k) => !PRESET_META_KEYS.has(k)));

/** The presets in different_settings_to_system order: process, each filament, then the machine. */
export const differenceSlots = (presets) => [presets.process, ...presets.filaments, presets.machine];

/**
 * Which presets each override belongs to: { slots: [keys of the process, of each filament, of the machine], project:
 * [project-level keys] }. Throws for an override that belongs to no preset, since the app would drop it.
 */
export function overrideSlots(presets, overrides) {
    const slots = differenceSlots(presets).map(() => []);
    const project = [];
    const sets = differenceSlots(presets).map(presetKeys);
    for (const key of Object.keys(overrides).sort()) {
        if (PROJECT_LEVEL_KEYS.has(key)) {
            project.push(key);
            continue;
        }
        const at = sets.flatMap((set, i) => (set.has(key) ? [i] : []));
        if (!at.length) throw new Error(`override ${key} is in none of the presets, so a project can't record it as an edit`);
        for (const i of at) slots[i].push(key);
    }
    return { slots, project };
}

/** An override's text as a project value shaped like the value it replaces (one value per variant for a list). */
export function projectValue(existing, text) {
    if (!Array.isArray(existing)) return text;
    const parts = String(text).split(",");
    return parts.length === 1 ? existing.map(() => parts[0]) : parts;
}

// Project-level keys a saved project carries outside its presets (PresetBundle.cpp s_project_options, plus
// filament_ids and print_compatible_printers from full_fff_config), with how the G-code config block writes them.
// They are taken from the reviewed slice so the project holds what was sliced; the command line can't export a
// project without filament_colour and filament_ids.
export const SLICE_PROJECT_KEYS = {
    filament_colour: "strings", filament_ids: "strings", print_compatible_printers: "strings", filament_diameter_map: "strings",
    flush_volumes_vector: "list", flush_volumes_matrix: "list", flush_multiplier: "list", flush_multiplier_fast: "list",
    wipe_tower_x: "list", wipe_tower_y: "list", nozzle_volume_type: "list", filament_volume_map: "list", filament_nozzle_map: "list",
    wipe_tower_rotation_angle: "scalar",
};

/** A config block value as a project value of the given shape. */
function sliceValue(text, shape) {
    if (shape === "scalar") return text;
    if (shape === "list") return text === "" ? [] : text.split(",");
    const out = [];
    let i = 0;
    for (;;) {
        let value = "";
        if (text[i] === '"') {
            i++;
            while (i < text.length && text[i] !== '"') {
                if (text[i] === "\\" && i + 1 < text.length) i++;
                value += text[i++];
            }
            i++;
        } else {
            while (i < text.length && text[i] !== ";") value += text[i++];
        }
        out.push(value);
        if (text[i] !== ";") return out;
        i++;
    }
}

export function filamentValues(filaments, key, override) {
    const parts = override?.split(",");
    // Studio emits 0 for a material with no fins temperature; a missing slot must not shift its neighbour.
    const values = filaments.map((p) => p._config[key] ?? (key === "fins_extrude_safe_temp" ? ["0"] : undefined));
    if (!values.some(Array.isArray)) return override ?? values.at(-1);
    if (!values.every(Array.isArray)) throw new Error(`Missing or inconsistent filament values for ${key}`);
    if (parts && parts.length !== 1 && parts.length !== filaments.length) throw new Error(`${key} requires one value per filament`);
    return values.flatMap((list, i) => parts ? list.map(() => parts[i] ?? parts[0]) : list);
}

// Studio merges process, machine and filament settings, but records edits
// in process, filament and machine order (different_settings_to_system).
export function projectSettings(presets, version, overrides = {}, sliceConfig = new Map()) {
    const settings = {};
    for (const p of [presets.process, presets.machine, ...presets.filaments]) {
        for (const [k, v] of Object.entries(expandedPreset(p._config))) if (!PRESET_META_KEYS.has(k)) settings[k] = v;
    }
    const multi = presets.filaments.length > 1;
    const keys = new Set(presets.filaments.flatMap((f) => [...presetKeys(f)]));
    if (multi) for (const k of keys) {
        if (k === "compatible_printers" || k === "filament_settings_id") continue;
        settings[k] = filamentValues(presets.filaments, k);
    }
    settings.filament_colour = presets.filaments.map((_, i) => ["#00AE42", "#E69F00", "#0072B2", "#CC79A7"][i % 4]);
    settings.filament_ids = presets.filaments.map((f) => String(f._config.filament_id ?? ""));
    if (!sliceConfig.size) {
        settings.print_compatible_printers = presets.process.compatiblePrinters;
        settings.filament_diameter_map ??= presets.filaments.map(() => "");
    }
    for (const [key, shape] of Object.entries(SLICE_PROJECT_KEYS)) {
        if (sliceConfig.has(key)) settings[key] = sliceValue(sliceConfig.get(key), shape);
    }
    // Studio sizes the transition matrix from the number of nozzle multipliers.
    // A user-supplied volume is already in mm³, so leave it unscaled.
    if (overrides.flush_volumes_matrix) settings.flush_multiplier ??= Array(presets.machine.extruders || 1).fill("1");
    const { slots } = overrideSlots(presets, overrides);
    for (const [key, text] of Object.entries(overrides)) {
        if (key === "model_filament") continue;
        if (key === "filament_map" || (PROJECT_LEVEL_KEYS.has(key) && key in SLICE_PROJECT_KEYS)) settings[key] = String(text).split(",").map((v) => v.trim());
        else if (multi && keys.has(key)) settings[key] = filamentValues(presets.filaments, key, text);
        else settings[key] = projectValue(settings[key], text);
    }
    // A project lists each filament once per extruder variant it has settings for, and filament_self_index names
    // the filament of each of those entries; Bambu Studio refuses a project whose two lists differ in length.
    const variants = settings.filament_extruder_variant;
    if (Array.isArray(variants)) settings.filament_self_index = presets.filaments.flatMap((f, i) =>
        f._config.filament_extruder_variant.map(() => String(i + 1)));
    return {
        ...settings,
        name: "project_settings",
        from: "project",
        version,
        printer_settings_id: presets.machine.name,
        print_settings_id: presets.process.name,
        filament_settings_id: presets.filaments.map((f) => f.name),
        different_settings_to_system: slots.map((keys) => keys.join(";")),
    };
}

/**
 * A setting as Bambu Studio holds it once loaded, for comparing a project value with a preset file value: one value
 * per list entry, points written either way (0.3x0.5 or 0.3,0.5; ConfigOptionPoint saves x,y and reads both), and
 * numbers by value, each coordinate included (1.0 is 1, 0.0x1.0 is 0,1, and a percent option's 100 is 100%; both
 * texts come through the same option's parser, so a trailing % can't change the type).
 */
function loadedValue(v) {
    const number = (t) => /^-?\d+(\.\d+)?%?$/.test(t) ? String(Number(t.replace("%", ""))) : t;
    return (Array.isArray(v) ? v : [v]).map((e) => {
        const t = String(e).replace(/^(-?[\d.]+)x(-?[\d.]+)$/, "$1,$2");
        return /^-?[\d.]+,-?[\d.]+$/.test(t) ? t.split(",").map(number).join(",") : number(t);
    });
}

/**
 * Replays what the Bambu Studio app does to a system preset when it opens the project (PresetCollection::
 * load_external_preset, Preset.cpp; update_non_diff_values_to_base_config, PrintConfig.cpp): every key not listed in
 * the preset's different_settings_to_system entry goes back to the system value. A reset matters only where the
 * project value differs and no preset merged later in full_fff_config (process, machine, filaments) sets the key.
 * Returns the resets and the preset keys the project doesn't carry (keys this Bambu Studio doesn't know).
 */
export function appLoadReplay(settings, presets) {
    const entries = Array.isArray(settings.different_settings_to_system) ? settings.different_settings_to_system : [];
    const slots = differenceSlots(presets);
    const types = ["process", ...presets.filaments.map(() => "filament"), "machine"];
    const order = [presets.process, presets.machine, ...presets.filaments];
    const resets = [];
    const dropped = [];
    slots.forEach((preset, i) => {
        const keep = new Set([...IGNORED_DIFFERENCE_KEYS, ...String(entries[i] ?? "").split(";").filter(Boolean)]);
        const later = order.slice(types[i] === "filament" ? i + 2 : order.indexOf(preset) + 1).map((p) => p._config);
        for (const [key, value] of Object.entries(expandedPreset(preset._config))) {
            if (PRESET_META_KEYS.has(key) || keep.has(key)) continue;
            if (!(key in settings)) {
                dropped.push({ key, preset: preset.name, type: types[i] });
                continue;
            }
            const ownSlot = types[i] === "filament" && presets.filaments.length > 1 && Array.isArray(value) && key !== "compatible_printers";
            if (!ownSlot && later.some((c) => key in c)) continue;
            const start = ownSlot ? presets.filaments.slice(0, i - 1).reduce((n, f) => n + (f._config[key]?.length ?? 1), 0) : 0;
            const project = ownSlot && Array.isArray(settings[key]) ? settings[key].slice(start, start + value.length) : settings[key];
            if (JSON.stringify(loadedValue(project)) !== JSON.stringify(loadedValue(value))) {
                resets.push({ key, preset: preset.name, type: types[i], project, system: value });
            }
        }
    });
    return { resets, dropped };
}

/** The keys appLoadReplay would reset. */
export const appLoadResets = (settings, presets) => appLoadReplay(settings, presets).resets;

function meshObject(positions, id, name, type) {
    const { vertices, triangles } = indexMesh(positions);
    const parts = [`  <object id="${id}" type="${type}" name="${xml(name)}">\n   <mesh>\n    <vertices>\n`];
    for (let i = 0; i < vertices.length; i += 3) parts.push(`     <vertex x="${vertices[i]}" y="${vertices[i + 1]}" z="${vertices[i + 2]}"/>\n`);
    parts.push("    </vertices>\n    <triangles>\n");
    for (let i = 0; i < triangles.length; i += 3) parts.push(`     <triangle v1="${triangles[i]}" v2="${triangles[i + 1]}" v3="${triangles[i + 2]}"/>\n`);
    parts.push("    </triangles>\n   </mesh>\n  </object>\n");
    return parts.join("");
}

function modelFile(positions, modelToBed, name, generator, modifier) {
    const mask = modifier && maskPositions(modifier);
    const { parts: [model, part], item } = encodeParts(mask ? [positions, mask] : [positions], modelToBed);
    const component = (id, shift) => `<component objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${shift.join(" ")}"/>`;
    const parts = [
        '<?xml version="1.0" encoding="UTF-8"?>\n',
        '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021">\n',
        ` <metadata name="Application">${xml(generator)}</metadata>\n`,
        ' <metadata name="BambuStudio:3mfVersion">1</metadata>\n <resources>\n',
        meshObject(model.local, mask ? 2 : 1, name, "model"),
    ];
    if (mask) parts.push(meshObject(part.local, 3, modifier.id, "other"),
        `  <object id="1" type="model"><components>${component(2, model.shift)}${component(3, part.shift)}</components></object>\n`);
    parts.push(" </resources>\n");
    parts.push(` <build>\n  <item objectid="1" transform="${threeMfTransform(item)}" printable="1"/>\n </build>\n</model>\n`);
    return Buffer.from(parts.join(""), "utf8");
}

function modelSettings(name, { filamentMap, filamentMapMode, modelFilament = 1, modifier, thumbnails }) {
    const meta = (k, v) => `    <metadata key="${xml(k)}" value="${xml(v)}"/>\n`;
    const plate = [meta("plater_id", 1), meta("plater_name", ""), meta("locked", "false")];
    if (filamentMapMode) plate.push(meta("filament_map_mode", filamentMapMode));
    if (filamentMap) plate.push(meta("filament_maps", filamentMap));
    if (thumbnails) for (const [k, v] of Object.entries(THUMBNAILS)) plate.push(meta(k, v));
    const parts = [];
    if (modifier?.frame === "model") {
        const subtype = modifier.kind === "settings" ? "modifier_part" : modifier.kind;
        parts.push('    <part id="2" subtype="normal_part">\n', meta("name", name), "    </part>\n",
            `    <part id="3" subtype="${subtype}">\n`, meta("name", modifier.label ?? modifier.id),
            ...Object.entries(modifier.overrides).map(([k, v]) => meta(k, v)), "    </part>\n");
    }
    return Buffer.from([
        '<?xml version="1.0" encoding="UTF-8"?>\n<config>\n',
        '  <object id="1">\n', meta("name", name), meta("extruder", modelFilament), ...parts, "  </object>\n",
        "  <plate>\n", ...plate,
        "    <model_instance>\n", "  " + meta("object_id", 1), "  " + meta("instance_id", 0), "  " + meta("identify_id", 1), "    </model_instance>\n",
        "  </plate>\n</config>\n",
    ].join(""), "utf8");
}

function nativeEntries({ positions, modelToBed, name, generator, modifier, ...plate }) {
    const entries = [
        ["3D/3dmodel.model", modelFile(positions, modelToBed, name, generator, modifier)],
        ["Metadata/model_settings.config", modelSettings(name, { ...plate, modifier })],
    ];
    if (modifier?.frame === "print") {
        const { fromMm, toMm } = modifier.target;
        const options = Object.entries(modifier.overrides).map(([key, v]) => `<option opt_key="${xml(key)}">${xml(v)}</option>`);
        entries.push(["Metadata/layer_config_ranges.xml", Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n' +
            `<objects><object id="1"><range min_z="${fromMm}" max_z="${toMm}">${options.join("")}</range></object></objects>`)]);
    }
    return entries;
}

// Without the native bed and preset IDs Orca silently centres on a different plate.
export function orcaModifierProject({ model, engine, placement, presets, overrides, modifier }) {
    const { machine, process, filaments } = presets;
    const settings = {
        name: "project_settings", from: "project", version: engine.presetVersion,
        printable_area: String(overrides.printable_area ?? machine._config.printable_area).split(","),
        printable_height: overrides.printable_height ?? machine._config.printable_height,
        printer_settings_id: machine.name, print_settings_id: process.name, filament_settings_id: filaments.map((f) => f.name),
    };
    return zipStore([
        ["[Content_Types].xml", Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>')],
        ["_rels/.rels", Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>')],
        ...nativeEntries({ positions: model.positions, modelToBed: placement.modelToBed, name: "model", generator: `OrcaSlicer-${engine.version}`, modifier, modelFilament: overrides.model_filament }),
        ["Metadata/project_settings.config", Buffer.from(JSON.stringify(settings))],
    ]);
}

/**
 * The Bambu Studio 3MF handed to `--export-3mf`. `thumbnails`: { plate, noLight, top, pick } PNG buffers.
 * `overrides` supplies the plate's filament map when one was chosen.
 */
export function bambuInputProject({ positions, modelToBed, name, presets, appVersion, presetVersion, thumbnails, overrides = {}, sliceConfig = new Map(), modifier }) {
    const filamentMap = overrides.filament_map === undefined ? null : String(overrides.filament_map).split(",").map((s) => s.trim()).join(" ");
    return zipStore([
        ["[Content_Types].xml", Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="config" ContentType="text/xml"/></Types>\n')],
        ["_rels/.rels", Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/><Relationship Target="/Metadata/plate_1.png" Id="rel-2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail"/></Relationships>\n')],
        ...nativeEntries({ positions, modelToBed, name, generator: `BambuStudio-${appVersion}`, modifier, thumbnails, filamentMap, filamentMapMode: overrides.filament_map_mode, modelFilament: overrides.model_filament }),
        ["Metadata/project_settings.config", Buffer.from(JSON.stringify(projectSettings(presets, presetVersion, overrides, sliceConfig), null, 4) + "\n", "utf8")],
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
export function readBambuProject(buffer, { flatten = true } = {}) {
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
        if (flatten) visit(main, item.objectid, item.transform, 0);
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
    for (const obj of ms.matchAll(/<object id="(\d+)">([\s\S]*?)<\/object>/g)) {
        const item = objects.find((o) => String(o.id) === obj[1]);
        if (item) item.filament = obj[2].split("<part")[0].match(/<metadata\s+key="extruder"\s+value="(\d+)"/)?.[1];
    }
    for (const p of ms.matchAll(/<plate>([\s\S]*?)<\/plate>/g)) {
        const meta = {};
        for (const m of p[1].matchAll(/<metadata\s+key="([^"]+)"\s+value="([^"]*)"\s*\/>/g)) if (!(m[1] in meta)) meta[m[1]] = m[2];
        plates.push({ ...meta, instances: (p[1].match(/<model_instance>/g) ?? []).length });
    }
    return { entries: [...entries.keys()], generator: main.metadata.Application ?? null, settings, plates, objects, items: main.items, triangles, worldVertices };
}
