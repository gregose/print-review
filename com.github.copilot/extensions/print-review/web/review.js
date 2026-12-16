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
