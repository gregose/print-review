// SPDX-License-Identifier: AGPL-3.0-or-later
// Plate thumbnails for a Bambu Studio project, drawn in JavaScript. Bambu Studio's command line renders
// thumbnails with OpenGL, which needs the window server; given a project whose plate already carries its
// thumbnail, no-light, top and pick images, it reuses them instead (BambuStudio.cpp, export_to_3mf thumbnail
// stage). These are simple top-down renders of the placed mesh over the bed, not Bambu's own preview images;
// Bambu Studio redraws them when the project is opened and sliced in the GUI.

import { crc32, deflateSync } from "node:zlib";
import { apply } from "../orca/project.mjs";

/** An RGBA PNG (8-bit, no interlace) from a width x height x 4 byte array. */
export function encodePng(width, height, rgba) {
    const chunk = (type, data) => {
        const head = Buffer.alloc(8);
        head.writeUInt32BE(data.length, 0);
        head.write(type, 4, "ascii");
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
        return Buffer.concat([head, data, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const raw = Buffer.alloc((width * 4 + 1) * height);
    for (let y = 0; y < height; y++) {
        raw[y * (width * 4 + 1)] = 0;
        Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
    }
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", deflateSync(raw, { level: 9 })),
        chunk("IEND", Buffer.alloc(0)),
    ]);
}

/**
 * Draws the mesh (model coordinates, placed by modelToBed) from above, over the bed rectangle {min, max}.
 * `shade(nz)` gives the RGBA of a facet by its normal's Z; background is `background` (RGBA).
 */
function render(positions, modelToBed, bed, size, shade, background) {
    const rgba = new Uint8Array(size * size * 4);
    for (let i = 0; i < size * size; i++) rgba.set(background, i * 4);
    const depth = new Float64Array(size * size).fill(-Infinity);
    const span = Math.max(bed.max[0] - bed.min[0], bed.max[1] - bed.min[1]);
    const scale = (size - 1) / span;
    const px = (p) => [(p[0] - bed.min[0]) * scale, (size - 1) - (p[1] - bed.min[1]) * scale, p[2]];
    for (let t = 0; t < positions.length; t += 9) {
        const a = apply(modelToBed, [positions[t], positions[t + 1], positions[t + 2]]);
        const b = apply(modelToBed, [positions[t + 3], positions[t + 4], positions[t + 5]]);
        const c = apply(modelToBed, [positions[t + 6], positions[t + 7], positions[t + 8]]);
        const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const len = Math.hypot(...n);
        if (!len || n[2] <= 0) continue;
        const colour = shade(n[2] / len);
        const [p, q, r] = [px(a), px(b), px(c)];
        const area = (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
        if (!area) continue;
        const x0 = Math.max(0, Math.floor(Math.min(p[0], q[0], r[0])));
        const x1 = Math.min(size - 1, Math.ceil(Math.max(p[0], q[0], r[0])));
        const y0 = Math.max(0, Math.floor(Math.min(p[1], q[1], r[1])));
        const y1 = Math.min(size - 1, Math.ceil(Math.max(p[1], q[1], r[1])));
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const w0 = ((q[0] - x) * (r[1] - y) - (q[1] - y) * (r[0] - x)) / area;
                const w1 = ((r[0] - x) * (p[1] - y) - (r[1] - y) * (p[0] - x)) / area;
                const w2 = 1 - w0 - w1;
                if (w0 < -1e-9 || w1 < -1e-9 || w2 < -1e-9) continue;
                const z = w0 * p[2] + w1 * q[2] + w2 * r[2];
                const at = y * size + x;
                if (z <= depth[at]) continue;
                depth[at] = z;
                rgba.set(colour, at * 4);
            }
        }
    }
    return rgba;
}

/**
 * The four images Bambu Studio reuses for a plate instead of rendering them: plate (thumbnail), no-light, top and
 * pick, as PNG buffers. The pick image is the object's silhouette in one flat colour (one object per plate).
 */
export function plateThumbnails(positions, modelToBed, bed, size = 256) {
    const lit = (nz) => {
        const g = Math.round(110 + 120 * nz);
        return [g, Math.round(g * 0.95), Math.round(g * 0.75), 255];
    };
    const flat = (nz) => {
        const g = Math.round(150 + 80 * nz);
        return [g, g, g, 255];
    };
    const clear = [0, 0, 0, 0];
    return {
        plate: encodePng(size, size, render(positions, modelToBed, bed, size, lit, [236, 236, 236, 255])),
        noLight: encodePng(size, size, render(positions, modelToBed, bed, size, flat, [236, 236, 236, 255])),
        top: encodePng(size, size, render(positions, modelToBed, bed, size, flat, clear)),
        pick: encodePng(size, size, render(positions, modelToBed, bed, size, () => [0, 0, 1, 255], clear)),
    };
}
