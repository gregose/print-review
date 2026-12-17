// SPDX-License-Identifier: MIT
// Modifier volume triangles in the original STL frame. No SDK imports: the analysis workers use this module.
import { apply, invertRigid, placementRotation } from "./orca/project.mjs";

// The read mask (bytes, positions, file, summary) rides along under a symbol, so JSON records never carry positions.
export const MASK = Symbol("mask");

// Both the wire outline and the solid use these rings, in the original STL frame.
export function maskRings({ shape, centerMm, sizeMm, axis, radiusMm, lengthMm }) {
    const box = shape === "box";
    const rotation = box ? null : invertRigid(placementRotation({ faceNormal: axis.map((v) => -v) }));
    const ring = box ? [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => [x * sizeMm[0] / 2, y * sizeMm[1] / 2])
        : Array.from({ length: 64 }, (_, i) => [radiusMm * Math.cos(i * Math.PI / 32), radiusMm * Math.sin(i * Math.PI / 32)]);
    return [-1, 1].map((side) => ring.map(([x, y]) => {
        const local = [x, y, side * (box ? sizeMm[2] : lengthMm) / 2];
        return (box ? local : apply(rotation, local)).map((v, i) => v + centerMm[i]);
    }));
}

// 64 longitudes by 32 latitudes about the STL Z axis, exact poles, one vertex per seam position.
function sphereMesh({ centerMm: [cx, cy, cz], radiusMm: r }) {
    const rings = Array.from({ length: 31 }, (_, i) => Array.from({ length: 64 }, (_, j) => {
        const polar = (i + 1) * Math.PI / 32, azimuth = j * Math.PI / 32;
        return [cx + r * Math.sin(polar) * Math.cos(azimuth), cy + r * Math.sin(polar) * Math.sin(azimuth), cz + r * Math.cos(polar)];
    }));
    const top = [cx, cy, cz + r], bottom = [cx, cy, cz - r];
    const out = [];
    for (let j = 0; j < 64; j++) {
        const k = (j + 1) % 64;
        out.push(top, rings[0][j], rings[0][k]);
        for (let i = 0; i < 30; i++) out.push(rings[i][j], rings[i + 1][j], rings[i + 1][k], rings[i][j], rings[i + 1][k], rings[i][k]);
        out.push(bottom, rings[30][k], rings[30][j]);
    }
    return out.flat();
}

/** Positions of a generated volume in the STL frame; a mesh mask comes from its file (maskPositions). */
export function maskMesh(target) {
    if (target.shape === "height" || target.shape === "mesh") return null;
    if (target.shape === "sphere") return sphereMesh(target);
    const [lo, hi] = maskRings(target);
    const out = [];
    for (let i = 1; i < lo.length - 1; i++) out.push(lo[0], lo[i + 1], lo[i], hi[0], hi[i], hi[i + 1]);
    for (let i = 0; i < lo.length; i++) {
        const j = (i + 1) % lo.length;
        out.push(lo[i], lo[j], hi[j], lo[i], hi[j], hi[i]);
    }
    return out.flat();
}

/** Mask triangles in the STL frame: the read or pinned mesh, or the generated box, cylinder or sphere. */
export const maskPositions = (m) => m?.[MASK]?.positions ?? (m ? maskMesh(m.target) : null);
