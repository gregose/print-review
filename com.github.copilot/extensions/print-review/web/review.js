// SPDX-License-Identifier: MIT
// Shared by the scene and its renderer. Camera directions point from target to eye.
export const PRESETS = {
    iso: [1, -1, 0.85],
    top: [0, -1e-4, 1],
    bottom: [0, -1e-4, -1],
    front: [0, -1, 0],
    back: [0, 1, 0],
    left: [-1, 0, 0],
    right: [1, 0, 0],
};

export const MODEL_COLORS = {
    Teal: "#1FE0B8", Violet: "#AE77FF", Sky: "#4BBEFF", Coral: "#FF7967", Leaf: "#8EDB64",
    Indigo: "#748BFF", Gold: "#F4C452", Rose: "#F671AC", Slate: "#7592A8", Silver: "#B8BFCC",
};

export const rgb = (hex) => hex.slice(1).match(/../g).map((v) => parseInt(v, 16) / 255);
export const SIDE_RGB = { a: rgb(MODEL_COLORS.Teal), b: rgb(MODEL_COLORS.Violet), both: rgb("#C3E2FF"), context: rgb(MODEL_COLORS.Silver) };

export const gramsText = (g) => `${g > 0 && g < 0.01 ? "<0.01" : g.toFixed(2)} g`;
export const filamentText = (mm) => `${mm > 0 && mm < 10 ? "<0.01" : (mm / 1000).toFixed(2)} m`;

// Looking down the cylinder axis, the two extreme rays from the eye touch the
// actual faceted rims. Return the offsets of the generators in the STL frame.
export function cylinderOffsets(eye, center, axis, radius, rim) {
    const view = eye.clone().sub(center).projectOnPlane(axis);
    if (view.lengthSq() <= radius * radius) return [];
    const across = axis.clone().cross(view);
    const point = eye.clone();
    let lo = Infinity, hi = -Infinity, left, right;
    for (let i = 0; i < rim.count; i++) {
        point.fromBufferAttribute(rim, i).sub(eye);
        const slope = point.dot(across) / point.dot(view);
        if (slope < lo) { lo = slope; left = i; }
        if (slope > hi) { hi = slope; right = i; }
    }
    return [left, right].map((i) => eye.clone().fromBufferAttribute(rim, i).sub(center).projectOnPlane(axis));
}

export const SEVERITIES = ["info", "low", "medium", "high"];
export const STATUSES = ["open", "resolved", "wontfix"];

export function matchesFinding(a, { status, severity, kind, inputHash, rule, category, needsDecision }) {
    return (!needsDecision || (a.decision && a.status === "open"))
        && (!status || a.status === status) && (!kind || a.kind === kind)
        && (!severity || SEVERITIES.indexOf(a.severity) >= SEVERITIES.indexOf(severity))
        && (!rule || a.analysis?.rule === rule) && (!inputHash || a.analysis?.inputHash === inputHash)
        && (!category || a.analysis?.category === category);
}
