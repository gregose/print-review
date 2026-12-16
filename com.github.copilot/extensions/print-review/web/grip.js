// SPDX-License-Identifier: MIT

// Switch to vertical drag at about a third of full projected travel. The wider
// return threshold keeps a small orbit from toggling the direction repeatedly.
const AXIAL_ENTER = 17 / 52, AXIAL_LEAVE = 19.8 / 52;

// Project the derivative at the actual corner, including perspective away from
// the middle of the screen. In an axial view the drag and the cue both go up.
export function gripMotion(cam, world, normal, height, previous, drag) {
    const point = world.clone().applyMatrix4(cam.matrixWorldInverse);
    const axis = normal.clone().transformDirection(cam.matrixWorldInverse);
    const units = -2 * point.z / (cam.projectionMatrix.elements[5] * height);
    const slope = axis.z / point.z;
    const x = axis.x - point.x * slope;
    const y = -(axis.y - point.y * slope);
    const length = Math.hypot(x, y);
    const endOn = drag?.endOn ?? Math.min(length, Math.hypot(axis.x, axis.y)) < (previous ? AXIAL_LEAVE : AXIAL_ENTER);
    const dx = endOn ? 0 : x / length, dy = endOn ? -1 : y / length;
    return { endOn, dx, dy, angleDeg: Math.atan2(dx, -dy) * 180 / Math.PI,
        scale: endOn ? 1 / units : length / units, slope: endOn ? 0 : slope };
}

export function gripPosition(drag, x, y, [lo, hi]) {
    const pixels = (x - drag.x) * drag.dx + (y - drag.y) * drag.dy;
    const divisor = drag.scale - pixels * drag.slope;
    return divisor > 0 ? drag.start + pixels / divisor : pixels > 0 ? hi : lo;
}
