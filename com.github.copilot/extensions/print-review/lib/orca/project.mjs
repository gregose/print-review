// SPDX-License-Identifier: AGPL-3.0-or-later
// Placement of a model on the bed, and the single-plate 3MF handed to OrcaSlicer. The mesh is written in its
// own (STL) coordinates and the build item carries the model-to-bed transform, so the slice is placed exactly
// where the plugin says (sliced with --arrange 0) and toolpaths map back to the STL through bedToModel.
// Matrices are 4x4, row-major, for column vectors: p_bed = modelToBed · [x y z 1]ᵀ.

import { crc32 } from "node:zlib";

/** Bed rectangle from a printable_area value ("0x0,350x0,350x320,0x320"). */
export function bedFromPrintableArea(text) {
    const pts = String(text ?? "").split(",").map((p) => p.split("x").map(Number)).filter((p) => p.length === 2 && p.every(Number.isFinite));
    if (pts.length < 3) throw new Error(`Cannot read the printer's printable_area: ${text}`);
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    return { min: [Math.min(...xs), Math.min(...ys)], max: [Math.max(...xs), Math.max(...ys)] };
}

export function multiply(a, b) {
    const out = new Array(16).fill(0);
    for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) for (let k = 0; k < 4; k++) out[r * 4 + c] += a[r * 4 + k] * b[k * 4 + c];
    return out;
}

const translation = (x, y, z) => [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z, 0, 0, 0, 1];
function rotationZ(deg) {
    const t = (deg * Math.PI) / 180;
    // Exact for multiples of 90°, so common placements carry no rounding noise.
    const snap = (v) => (Math.abs(v) < 1e-15 ? 0 : Math.abs(Math.abs(v) - 1) < 1e-15 ? Math.sign(v) : v);
    const c = snap(Math.cos(t));
    const s = snap(Math.sin(t));
    return [c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

/** Inverse of a rigid transform (rotation + translation). */
export function invertRigid(m) {
    const r = [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]];
    const t = [m[3], m[7], m[11]];
    const ti = [0, 1, 2].map((i) => -(r[i * 3] * t[0] + r[i * 3 + 1] * t[1] + r[i * 3 + 2] * t[2]));
    return [r[0], r[1], r[2], ti[0], r[3], r[4], r[5], ti[1], r[6], r[7], r[8], ti[2], 0, 0, 0, 1];
}

export function apply(m, p) {
    return [0, 1, 2].map((i) => m[i * 4] * p[0] + m[i * 4 + 1] * p[1] + m[i * 4 + 2] * p[2] + m[i * 4 + 3]);
}

/**
 * Places a mesh with bounds {min, max} (model coordinates): rotated about Z by rotateZDeg around its bounding-box
 * centre, that centre moved to `center` (default: bed centre), and its lowest point dropped onto Z = 0.
 */
export function computePlacement(bounds, bed, { rotateZDeg = 0, center } = {}) {
    const c = [0, 1].map((k) => (bounds.min[k] + bounds.max[k]) / 2);
    const target = center ?? [0, 1].map((k) => (bed.min[k] + bed.max[k]) / 2);
    const modelToBed = multiply(translation(target[0], target[1], 0),
        multiply(rotationZ(rotateZDeg), translation(-c[0], -c[1], -bounds.min[2])));
    return { modelToBed, bedToModel: invertRigid(modelToBed), rotateZDeg, center: target };
}

/** The transform attribute of a 3MF build item (row-vector convention: 3 rows of the 3x3, then translation). */
export function threeMfTransform(m) {
    const v = [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10], m[3], m[7], m[11]];
    return v.map((x) => String(Object.is(x, -0) ? 0 : x)).join(" ");
}

/** Indexed mesh from a triangle soup, merging only bit-identical vertices (as an STL import does). */
export function indexMesh(positions) {
    const index = new Map();
    const vertices = [];
    const triangles = new Uint32Array(positions.length / 3);
    for (let i = 0; i < positions.length; i += 3) {
        const key = `${positions[i]},${positions[i + 1]},${positions[i + 2]}`;
        let id = index.get(key);
        if (id === undefined) {
            id = vertices.length / 3;
            index.set(key, id);
            vertices.push(positions[i], positions[i + 1], positions[i + 2]);
        }
        triangles[i / 3] = id;
    }
    return { vertices, triangles };
}

const xmlEscape = (s) => String(s).replace(/[<>&"']/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[ch]);

export function modelXml(positions, transform, name) {
    const { vertices, triangles } = indexMesh(positions);
    const parts = [
        '<?xml version="1.0" encoding="UTF-8"?>\n',
        '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n',
        ` <resources>\n  <object id="1" type="model" name="${xmlEscape(name)}">\n   <mesh>\n    <vertices>\n`,
    ];
    for (let i = 0; i < vertices.length; i += 3) parts.push(`     <vertex x="${vertices[i]}" y="${vertices[i + 1]}" z="${vertices[i + 2]}"/>\n`);
    parts.push("    </vertices>\n    <triangles>\n");
    for (let i = 0; i < triangles.length; i += 3) parts.push(`     <triangle v1="${triangles[i]}" v2="${triangles[i + 1]}" v3="${triangles[i + 2]}"/>\n`);
    parts.push("    </triangles>\n   </mesh>\n  </object>\n </resources>\n");
    parts.push(` <build>\n  <item objectid="1" transform="${transform}"/>\n </build>\n</model>\n`);
    return Buffer.from(parts.join(""), "utf8");
}

// Fixed, valid DOS timestamp (1980-01-01 00:00) so archives stay deterministic; an all-zero date is out of
// range and archive tools show it as 2107. Bambu Studio copies some entries byte-for-byte into its exports.
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

/** A stored (uncompressed) ZIP archive. */
export function zipStore(files) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const [name, data] of files) {
        const n = Buffer.from(name, "utf8");
        const crc = crc32(data) >>> 0;
        const lfh = Buffer.alloc(30);
        lfh.writeUInt32LE(0x04034b50, 0);
        lfh.writeUInt16LE(20, 4);
        lfh.writeUInt16LE(0x0800, 6);
        lfh.writeUInt16LE(DOS_DATE, 12);
        lfh.writeUInt32LE(crc, 14);
        lfh.writeUInt32LE(data.length, 18);
        lfh.writeUInt32LE(data.length, 22);
        lfh.writeUInt16LE(n.length, 26);
        const cdh = Buffer.alloc(46);
        cdh.writeUInt32LE(0x02014b50, 0);
        cdh.writeUInt16LE(20, 4);
        cdh.writeUInt16LE(20, 6);
        cdh.writeUInt16LE(0x0800, 8);
        cdh.writeUInt16LE(DOS_DATE, 14);
        cdh.writeUInt32LE(crc, 16);
        cdh.writeUInt32LE(data.length, 20);
        cdh.writeUInt32LE(data.length, 24);
        cdh.writeUInt16LE(n.length, 28);
        cdh.writeUInt32LE(offset, 42);
        locals.push(lfh, n, data);
        centrals.push(cdh, n);
        offset += 30 + n.length + data.length;
    }
    const central = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(central.length, 12);
    end.writeUInt32LE(offset, 16);
    if (offset > 0xffffffff) throw new Error("Model too large for the slicer project file");
    return Buffer.concat([...locals, central, end]);
}

/** A minimal one-object, one-plate 3MF for `positions` (model coordinates) placed by `modelToBed`. */
export function build3mf(positions, modelToBed, name = "model") {
    return zipStore([
        ["[Content_Types].xml", Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>\n')],
        ["_rels/.rels", Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>\n')],
        ["3D/3dmodel.model", modelXml(positions, threeMfTransform(modelToBed), name)],
    ]);
}
