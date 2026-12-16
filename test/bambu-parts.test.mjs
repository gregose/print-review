// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import test from "node:test";
import { verifyParts } from "../com.github.copilot/extensions/print-review/lib/bambu/parts.mjs";
import { encodeParts, indexMesh, threeMfTransform, zipStore } from "../com.github.copilot/extensions/print-review/lib/orca/project.mjs";

const root = "3D/3dmodel.model";
const file = "3D/Objects/renamed.model";
const config = "Metadata/model_settings.config";
const ranges = "Metadata/layer_config_ranges.xml";
const modelToBed = [0, -1, 0, 175, 1, 0, 0, 160, 0, 0, 1, 0, 0, 0, 0, 1];
const vertices = [[0, 0, 0], [4, 0, 0], [4, 6, 0], [0, 6, 0], [1, 2, 3]];
const faces = [[0, 2, 1], [0, 3, 2], [0, 1, 4], [1, 2, 4], [2, 3, 4], [3, 0, 4]];
const soup = (v) => faces.flatMap((f) => f.flatMap((i) => v[i]));
const positions = new Float32Array(soup(vertices));
const maskPositions = soup(vertices.map(([x, y, z]) => [7 - y, x - 4, z + 1]));
const model = (resources, build = "") => `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
    xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">
    <resources>${resources}</resources><build>${build}</build></model>`;
const rel = (path) => `<Relationships><Relationship Target="/${path}" Id="r1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`;
const meta = (key, value) => `<metadata key="${key}" value="${value}"/>`;
const density = meta("sparse_infill_density", "60.0%");
const mesh = (id, type) => `<object id="${id}" type="${type}"><mesh>
    <vertices>${vertices.map(([x, y, z]) => `<vertex x="${x - 2}" y="${y - 3}" z="${z - 1}"/>`).reverse().join("")}</vertices>
    <triangles>${faces.map(([a, b, c]) => `<triangle v1="${4 - b}" v2="${4 - c}" v3="${4 - a}"/>`).reverse().join("")}</triangles>
    </mesh></object>`;
const normal = `<component p:path="/${file}" objectid="29" transform="1 0 0 0 1 0 0 0 1 2 3 1"/>`;
const mask = `<component p:path="/${file}" objectid="17" transform="0 1 0 -1 0 0 0 0 1 4 -2 2"/>`;
const height = `<objects><object id="1"><range min_z="1" max_z="2">
    <option opt_key="layer_height">0.2</option><option opt_key="sparse_infill_density">60%</option></range></object></objects>`;

// Studio-style split resources. Both meshes use the same recentered pyramid; only placement distinguishes
// them. The printable part is second in the assembly but first in the settings. Neither name is an ID.
function fixture(kind = "settings", band = false) {
    const target = band ? { shape: "height", fromMm: 1, toMm: 2 } : { shape: "box" };
    const overrides = kind === "settings" ? { sparse_infill_density: "60%" } : {};
    if (band) overrides.layer_height = "0.20";
    const subtype = kind === "settings" ? "modifier_part" : kind;
    const modifierPart = `<part id="17" subtype="${subtype}">${meta("name", "alias")}${kind === "settings" ? density : ""}</part>`;
    const files = {
        "_rels/.rels": rel(root),
        "3D/_rels/3dmodel.model.rels": rel(file),
        [root]: model(`<object id="41" type="model"><components>${band ? "" : mask}${normal}</components></object>`,
            '<item objectid="41" transform="0 1 0 -1 0 0 0 0 1 175 160 0" printable="1"/>'),
        [file]: model((band ? "" : mesh(17, "other")) + mesh(29, "model")),
        [config]: `<config><object id="41">${meta("name", "body")}${meta("extruder", 1)}<metadata face_count="6"/>
            <part id="29" subtype="normal_part" uuid="renamed">${meta("name", "alias")}
            ${meta("matrix", "1 0 0 2 0 1 0 3 0 0 1 1 0 0 0 1")}${meta("source_file", "model.3mf")}${meta("source_offset_x", 2)}
            <mesh_stat face_count="6" edges_fixed="0"/></part>${band ? "" : modifierPart}</object>
            <plate>${meta("plater_id", 1)}<model_instance>${meta("object_id", 41)}${meta("instance_id", 0)}${meta("identify_id", 1)}</model_instance></plate>
            <assemble/></config>`,
    };
    if (band) files[ranges] = height;
    return { files, expected: { positions, modelToBed, modifier: { id: "focus", kind, target, overrides }, maskPositions: band ? null : maskPositions } };
}

const archive = (files) => zipStore(Object.entries(files).map(([path, text]) => [path, Buffer.from(text)]));
function verified({ files, expected }) {
    const checks = verifyParts(archive(files), expected);
    assert.ok(checks.length && checks.every((c) => c.ok), JSON.stringify(checks));
    return checks;
}

function tamper({ files, expected }, path, before, after, reason) {
    const changed = files[path].replace(before, after);
    assert.notEqual(changed, files[path]);
    const checks = verifyParts(archive({ ...files, [path]: changed }), expected);
    assert.match(checks.filter((c) => !c.ok).map((c) => c.detail).join("; "), reason);
}

test("Studio renumbering, cyclic face rotations and recentering preserve separate printable and mask evidence", () => {
    const f = fixture();
    f.files[file] = f.files[file].replace('x="-1"', 'x="-1.0000039"');
    const checks = verified(f);
    assert.match(checks.find((c) => c.name.startsWith("normal_part")).detail, /bed bounds 169,160,0 to 175,164,3/);
    const detail = checks.find((c) => c.name.startsWith("modifier_part")).detail;
    assert.match(detail, /vertex 0.*RMS/);
    assert.ok(Math.abs(Number(detail.match(/max (\S+) mm/)[1]) - 3.9e-6) < 1e-12);
});

// The project Studio saves from print-review's encoding: each part's vertices as sent, its centre as a component.
function encodedFixture() {
    const f = fixture();
    const { parts: [body, part], item } = encodeParts([positions, maskPositions], modelToBed);
    const object = (id, type, local) => {
        const { vertices: v, triangles: t } = indexMesh(local);
        const rows = (n, row) => Array.from({ length: n }, (_, i) => row(3 * i)).join("");
        return `<object id="${id}" type="${type}"><mesh><vertices>${rows(v.length / 3, (i) => `<vertex x="${v[i]}" y="${v[i + 1]}" z="${v[i + 2]}"/>`)}</vertices>`
            + `<triangles>${rows(t.length / 3, (i) => `<triangle v1="${t[i]}" v2="${t[i + 1]}" v3="${t[i + 2]}"/>`)}</triangles></mesh></object>`;
    };
    const component = (id, shift) => `<component p:path="/${file}" objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${shift.join(" ")}"/>`;
    f.files[root] = model(`<object id="41" type="model"><components>${component(17, part.shift)}${component(29, body.shift)}</components></object>`,
        `<item objectid="41" transform="${threeMfTransform(item)}" printable="1"/>`);
    f.files[file] = model(object(17, "other", part.local) + object(29, "model", body.local));
    return { ...f, mask: part };
}
const saved = (f, files = f.files) => Object.fromEntries(verifyParts(archive(files), f.expected).filter((c) => c.saved).map((c) => [c.name.split(" ")[0], c.saved]));

test("parts saved as print-review wrote them are exact; one binary32 step or a ninth-digit move is reported", () => {
    const f = encodedFixture();
    verified(f);
    assert.deepEqual(saved(f), { normal_part: { exact: true, detail: "saved as sent" }, modifier_part: { exact: true, detail: "saved as sent" } });
    // Recentred Studio-style parts keep their placement within tolerance, but don't reload unchanged.
    assert.equal(saved(fixture()).normal_part.exact, false);
    const x = f.mask.local[0];
    const step = new Float32Array([x]);
    new Int32Array(step.buffer)[0] += 1;
    const nudged = saved(f, { ...f.files, [file]: f.files[file].replace(`x="${x}"`, `x="${step[0]}"`) });
    assert.deepEqual(nudged.modifier_part, { exact: false, detail: "moved on save: 1 of 5 vertices (sent 5)" });
    assert.equal(nudged.normal_part.exact, true);
    const shift = f.mask.shift.join(" ");
    const moved = saved(f, { ...f.files, [root]: f.files[root].replace(` ${shift}"`, ` ${f.mask.shift[0] + 1e-8} ${f.mask.shift.slice(1).join(" ")}"`) });
    assert.match(moved.modifier_part.detail, /^moved on save: transform entries by up to 1\.\d+e-8$/);
});

test("each ancestor transform contributes exactly once, without changing the part's settings owner", () => {
    const f = fixture();
    const nested = `<object id="13" type="model"><components>${mask.replace("4 -2 2", "2 -2 2")}</components></object>`;
    f.files[root] = f.files[root].replace(mask, '<component objectid="13" transform="1 0 0 0 1 0 0 0 1 2 0 0"/>')
        .replace("<resources>", `<resources>${nested}`);
    verified(f);
    tamper(f, root, "2 0 0\"", "3 0 0\"", /bed bounds/);
    tamper(f, config, 'id="17"', 'id="13"', /missing/);
});

test("tiny shifts, equal-bound interior edits, flipped faces and changed face multiplicities fail independently", () => {
    const f = fixture();
    tamper(f, root, "4 -2 2", "4.0001 -2 2", /bed bounds/);
    tamper(f, root, "2 3 1", "2 3 1.0001", /bed bounds/);
    tamper(f, file, 'x="-1"', 'x="-0.99"', /unmatched vertex/);
    tamper(f, file, 'v1="4" v2="0"', 'v1="0" v2="4"', /oriented triangle/);
    tamper(f, file, 'v1="4" v2="0" v3="1"', 'v1="1" v2="0" v3="2"', /oriented triangle/);
    tamper(f, file, 'v1="4"', 'v1="90"', /oriented triangle/);
    tamper(f, root, "0 1 0 -1", "1 0 0 0", /non-rigid/);
    tamper(f, root, "4 -2 2", "4 -2", /transform/);
    tamper(f, root, "4 -2 2", "NaN -2 2", /invalid number/);
});

test("ambiguous close vertices cannot be assigned greedily, even on an exact copy", () => {
    const f = fixture();
    f.files[file] = f.files[file].replace('x="2" y="-3"', 'x="-1.999999" y="-3"');
    f.expected.maskPositions = soup(vertices.map(([x, y, z], i) => [7 - y, (i === 1 ? 1e-6 : x) - 4, z + 1]));
    assert.match(verifyParts(archive(f.files), f.expected).find((c) => !c.ok).detail, /ambiguous vertex/);
});

test("component paths, role, ownership, cardinality and unsupported local options fail closed", () => {
    const f = fixture();
    tamper(f, root, mask, "", /extra object/);
    tamper(f, root, mask, mask + mask, /repeated/);
    tamper(f, root, file, "3D/another.model", /relationship/);
    tamper(f, "_rels/.rels", root, file, /relationship/);
    tamper(f, file, '<object id="17"', '<object id="29"', /ambiguous object/);
    tamper(f, file, "</resources>", `${mesh(77, "other")}</resources>`, /extra object/);
    tamper(f, config, "modifier_part", "normal_part", /duplicate/);
    tamper(f, config, 'id="29"', 'id="17"', /wrong object type/);
    tamper(f, config, 'id="17"', 'id="90"', /missing/);
    tamper(f, config, 'id="41"', 'id="4"', /belong/);
    tamper(f, config, meta("object_id", 41), meta("object_id", 17), /bind/);
    tamper(f, config, density, "", /sparse_infill_density/);
    tamper(f, config, density, density + density, /duplicate/);
    tamper(f, config, density, meta("sparse_infill_density", "60"), /sparse_infill_density/);
    tamper(f, config, density, density + meta("wall_loops", "3"), /wall_loops/);
    tamper(f, config, "<mesh_stat", `${density}<mesh_stat`, /unexpected/);
    tamper(f, config, "</plate>", "</plate><plate/>", /one plate/);
    tamper(f, config, "</object>", "<unknown/></object>", /unexpected/);
    tamper(f, config, 'id="17"', 'id="17" id="29"', /duplicate/);
    for (const extra of [{ [ranges]: height }, { "Metadata/layer_heights_profile.txt": "1" }]) {
        assert.ok(verifyParts(archive({ ...f.files, ...extra }), f.expected).some((c) => !c.ok));
    }
    const duplicate = zipStore([config, config].map((name) => [name, Buffer.from(f.files[config])]));
    assert.match(verifyParts(duplicate, f.expected)[0].detail, /duplicate project entry/);
    assert.equal(verifyParts(Buffer.from("invalid"), f.expected)[0].ok, false);
});

test("support roles have no local settings and cannot substitute for one another", () => {
    for (const kind of ["support_blocker", "support_enforcer"]) {
        const f = fixture(kind);
        verified(f);
        tamper(f, config, kind, kind === "support_blocker" ? "support_enforcer" : "support_blocker", /unexpected part/);
        tamper(f, config, "</part></object>", `${density}</part></object>`, /unexpected/);
    }
});

test("a band belongs to object ordinal one and retains its exact interval and inherited height", () => {
    const f = fixture("settings", true);
    verified(f);
    tamper(f, ranges, 'id="1"', 'id="41"', /ordinal/);
    tamper(f, ranges, 'max_z="2"', 'max_z="2.0001"', /expected 1/);
    tamper(f, ranges, "0.2", "0.12", /layer_height/);
    tamper(f, ranges, '<option opt_key="layer_height">0.2</option>', "", /layer_height/);
    tamper(f, ranges, "</range>", '<option opt_key="wall_loops">3</option></range>', /wall_loops/);
    tamper(f, ranges, "</range>", "</range><range/>", /one range/);
    delete f.files[ranges];
    assert.match(verifyParts(archive(f.files), f.expected)[0].detail, /missing height range/);
});
