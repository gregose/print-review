// SPDX-License-Identifier: MIT
// Placement of a model on the bed, and the single-plate 3MF handed to OrcaSlicer. The mesh is written about its
// own bounding-box centre (see encodeParts) and the build item carries the model-to-bed transform with that
// centre, so the slice is placed exactly where the plugin says (sliced with --arrange 0) and toolpaths map back
// to the STL through bedToModel.
// Matrices are 4x4, row-major, for column vectors: p_bed = modelToBed · [x y z 1]ᵀ.

import { crc32 } from "node:zlib";

/** Keep the printable polygon; its bounding box still defines the default centre and thumbnail frame. */
export function bedFromPrintableArea(text) {
    const pts = String(text ?? "").split(",").map((p) => p.split("x").map((v) => v.trim() ? Number(v) : NaN));
    if (pts.length < 3 || pts.some((p) => p.length !== 2 || !p.every(Number.isFinite))) throw new Error(`Cannot read the printer's printable_area: ${text}`);
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const bed = { min: [Math.min(...xs), Math.min(...ys)], max: [Math.max(...xs), Math.max(...ys)] };
    const area = Math.abs(pts.reduce((sum, [x, y], i) => {
        const [u, v] = pts[(i + 1) % pts.length];
        return sum + x * v - y * u;
    }, 0)) / 2;
    if (!area) throw new Error(`Cannot read the printer's printable_area: ${text}`);
    if (area !== (bed.max[0] - bed.min[0]) * (bed.max[1] - bed.min[1])) bed.polygon = pts;
    return bed;
}

export function multiply(a, b) {
    const out = new Array(16).fill(0);
    for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) for (let k = 0; k < 4; k++) out[r * 4 + c] += a[r * 4 + k] * b[k * 4 + c];
    return out;
}

function rotation(axis, deg) {
    const t = (deg * Math.PI) / 180;
    // Exact for multiples of 90°, so common placements carry no rounding noise.
    const snap = (v) => (Math.abs(v) < 1e-15 ? 0 : Math.abs(Math.abs(v) - 1) < 1e-15 ? Math.sign(v) : v);
    const c = snap(Math.cos(t));
    const s = snap(Math.sin(t));
    if (axis === "x") return [1, 0, 0, 0, 0, c, -s, 0, 0, s, c, 0, 0, 0, 0, 1];
    if (axis === "y") return [c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0, 0, 0, 0, 1];
    return [c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

// Shortest turn from the outward face normal to bed -Z. For +Z the turn axis is ambiguous; use X.
function faceDown(normal) {
    const scale = Math.max(...normal.map(Math.abs));
    const scaled = normal.map((v) => v / scale);
    const length = Math.hypot(...scaled);
    const [x, y, z] = scaled.map((v) => v / length);
    const s = Math.hypot(x, y);
    if (s < 1e-15) return rotation("x", z > 0 ? 180 : 0);
    const u = -y / s, v = x / s;
    return [
        u * u * (1 + z) - z, u * v * (1 + z), x, 0,
        u * v * (1 + z), v * v * (1 + z) - z, y, 0,
        -x, -y, -z, 0,
        0, 0, 0, 1,
    ];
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

/** Extrema of actual placed mesh vertices, not the (usually larger) rotated bounding box. */
export function placedBounds(positions, m) {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < positions.length; i += 3) {
        for (let k = 0; k < 3; k++) {
            const r = k * 4;
            const v = m[r] * positions[i] + m[r + 1] * positions[i + 1] + m[r + 2] * positions[i + 2] + m[r + 3];
            min[k] = Math.min(min[k], v);
            max[k] = Math.max(max[k], v);
        }
    }
    return { min, max };
}

/** Project the triangle soup onto a simple printable polygon. Boundary contact is allowed. */
export function fitsPolygon(positions, m, polygon) {
    const edges = polygon.map(([x, y], i) => {
        const [u, v] = polygon[(i + 1) % polygon.length];
        return { x, y, u, v, dx: u - x, dy: v - y, length: Math.hypot(u - x, v - y) };
    }).filter((e) => e.length);
    const turns = edges.map(({ dx, dy }, i) => {
        const next = edges[(i + 1) % edges.length];
        return dx * next.dy - dy * next.dx;
    });
    const concave = turns.some((v) => v < 0) && turns.some((v) => v > 0);
    const inside = (x, y) => {
        let odd = false;
        const eps = 1e-6;
        for (const e of edges) {
            if (y < Math.min(e.y, e.v) - eps || y > Math.max(e.y, e.v) + eps) continue;
            const cross = (y - e.y) * e.dx - (x - e.x) * e.dy;
            if (Math.abs(cross) <= eps * e.length && x >= Math.min(e.x, e.u) - eps && x <= Math.max(e.x, e.u) + eps) return true;
            if ((e.y > y) !== (e.v > y) && cross / e.dy > 0) odd = !odd;
        }
        return odd;
    };
    // On a concave bed an edge can span a notch with both endpoints inside. Check each interval
    // between boundary crossings, including crossings exactly at polygon vertices.
    const spansGap = ([x, y], [u, v]) => {
        const dx = u - x, dy = v - y;
        const cuts = [0, 1];
        for (const e of edges) {
            const det = dx * e.dy - dy * e.dx;
            if (!det) continue;
            const t = ((e.x - x) * e.dy - (e.y - y) * e.dx) / det;
            const s = ((e.x - x) * dy - (e.y - y) * dx) / det;
            if (t > 0 && t < 1 && s >= -1e-9 && s <= 1 + 1e-9) cuts.push(t);
        }
        cuts.sort((a, b) => a - b);
        for (let i = 1; i < cuts.length; i++) {
            const t = (cuts[i] + cuts[i - 1]) / 2;
            if (!inside(x + t * dx, y + t * dy)) return true;
        }
        return false;
    };
    const vertex = (i) => apply(m, [positions[i], positions[i + 1], positions[i + 2]]);
    for (let i = 0; i < positions.length; i += 9) {
        const a = vertex(i), b = vertex(i + 3), c = vertex(i + 6);
        if (!inside(a[0], a[1]) || !inside(b[0], b[1]) || !inside(c[0], c[1])) return false;
        if (concave && (spansGap(a, b) || spansGap(b, c) || spansGap(c, a))) return false;
    }
    return true;
}

export function placementRotation({ rotateXDeg = 0, rotateYDeg = 0, rotateZDeg = 0, faceNormal }) {
    const tilt = faceNormal ? faceDown(faceNormal) : multiply(rotation("y", rotateYDeg), rotation("x", rotateXDeg));
    return multiply(rotation("z", rotateZDeg), tilt);
}

/** Rotate around the STL bounding-box centre, move that centre to the bed target, then drop the lowest vertex. */
export function computePlacement(bounds, bed, { rotateXDeg = 0, rotateYDeg = 0, rotateZDeg = 0, faceNormal, center } = {}, positions) {
    const modelToBed = placementRotation({ rotateXDeg, rotateYDeg, rotateZDeg, faceNormal });
    const c = apply(modelToBed, bounds.min.map((v, k) => (v + bounds.max[k]) / 2));
    const target = center ?? [0, 1].map((k) => (bed.min[k] + bed.max[k]) / 2);
    modelToBed[3] = target[0] - c[0];
    modelToBed[7] = target[1] - c[1];
    modelToBed[11] = -(faceNormal || rotateXDeg || rotateYDeg ? placedBounds(positions, modelToBed).min[2] : bounds.min[2]);
    const orientation = faceNormal ? { faceNormal } : rotateXDeg || rotateYDeg ? { rotateXDeg, rotateYDeg } : {};
    return { modelToBed, bedToModel: invertRigid(modelToBed), ...orientation, rotateZDeg, center: target };
}

/** The transform attribute of a 3MF build item (row-vector convention: 3 rows of the 3x3, then translation). */
export function threeMfTransform(m) {
    const v = [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10], m[3], m[7], m[11]];
    return v.map((x) => String(Object.is(x, -0) ? 0 : x)).join(" ");
}

// Bambu Studio and OrcaSlicer move each part they load so that its binary32 bounding box is centred on the
// origin, and save transforms at nine significant digits. A part written in any other form moves by a few
// nanometres when Studio saves and reloads its project, which can change its paths. Write each part already in
// that form, so a saved project reloads as the reviewed slice. Slices record the version they were written with.
export const PART_ENCODING = 1;
const nineDigits = (v) => (v === 0 ? 0 : Number(v.toPrecision(9)));

/** Binary32 vertices about the exact midpoint of their binary32 extremes. */
export function centredPart(positions) {
    const local = Float32Array.from(positions);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < local.length; i++) {
        const k = i % 3;
        if (local[i] < min[k]) min[k] = local[i];
        if (local[i] > max[k]) max[k] = local[i];
    }
    if (!local.length) return { local, centre: [0, 0, 0] };
    // The sum of two binary32 values is exact in binary64, so v - centre is too. Rounding it to binary32 is
    // odd-symmetric: the extremes become exact negatives, so the slicer finds the part already centred.
    const centre = min.map((v, k) => (v + max[k]) / 2);
    for (let i = 0; i < local.length; i++) local[i] -= centre[i % 3];
    return { local, centre };
}

/**
 * One object's parts as written to a 3MF, the model part first: binary32 local vertices and a nine-digit component
 * translation for each, and the build item (row-major 4x4). A single part carries its centre in the build item.
 * The item's Z lifts the lowest model vertex to the bed, as the slicer's --ensure-on-bed does, so its save keeps it.
 */
export function encodeParts(parts, modelToBed) {
    const item = modelToBed.map((v, i) => (i % 4 < 3 && i < 12 ? nineDigits(v) : v));
    const centred = parts.map(centredPart);
    const single = centred.length === 1;
    const offset = single ? centred[0].centre : [0, 0, 0];
    for (const r of [0, 1]) item[r * 4 + 3] = nineDigits(modelToBed[r * 4 + 3] + item[r * 4] * offset[0] + item[r * 4 + 1] * offset[1] + item[r * 4 + 2] * offset[2]);
    const encoded = centred.map(({ local, centre }) => ({ local, shift: single ? [0, 0, 0] : centre.map(nineDigits) }));
    const { local, shift } = encoded[0];
    let low = Infinity;
    for (let i = 0; i < local.length; i += 3) {
        low = Math.min(low, item[8] * (local[i] + shift[0]) + item[9] * (local[i + 1] + shift[1]) + item[10] * (local[i + 2] + shift[2]));
    }
    item[11] = nineDigits(-low);
    return { parts: encoded, item };
}

/** A part's transform in the object: its component translation, as a row-major 4x4. */
export const partMatrix = (item, shift) => multiply(item, [1, 0, 0, shift[0], 0, 1, 0, shift[1], 0, 0, 1, shift[2], 0, 0, 0, 1]);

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
export function build3mf(positions, modelToBed, name = "model", buildPlate) {
    const { parts: [part], item } = encodeParts([positions], modelToBed);
    return zipStore([
        ["[Content_Types].xml", Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>\n')],
        ["_rels/.rels", Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>\n')],
        ["3D/3dmodel.model", modelXml(part.local, threeMfTransform(item), name)],
        ...(buildPlate ? [["Metadata/project_settings.config", Buffer.from(JSON.stringify({ curr_bed_type: buildPlate }))]] : []),
    ]);
}
