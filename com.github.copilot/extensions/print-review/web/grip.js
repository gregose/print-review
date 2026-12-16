// SPDX-License-Identifier: MIT
import * as THREE from "three";

const LENGTH = 52, HEAD = 8.5, STEM = 2.8;
const up = new THREE.Vector3(0, 1, 0);

// Project the derivative at the actual corner, including perspective away from
// the middle of the screen. In an axial view the drag and the cue both go up.
export function gripMotion(cam, world, normal, height, previous, drag) {
    const point = world.clone().applyMatrix4(cam.matrixWorldInverse);
    const axis = normal.clone().transformDirection(cam.matrixWorldInverse);
    const units = -2 * point.z / (cam.projectionMatrix.elements[5] * height);
    const slope = axis.z / point.z;
    const dx = axis.x - point.x * slope;
    const dy = -(axis.y - point.y * slope);
    const length = Math.hypot(dx, dy);
    // Switch before the heads overlap. Leave a stem's radius of clearance on the way back.
    const endOn = drag?.endOn ?? Math.min(length, Math.hypot(axis.x, axis.y)) * LENGTH < 2 * HEAD + (previous ? STEM : 0);
    return { cam, world, normal, units, endOn, dx: endOn ? 0 : dx / length, dy: endOn ? -1 : dy / length,
        scale: endOn ? 1 / units : length / units, slope: endOn ? 0 : slope };
}

export function gripPosition(drag, x, y, [lo, hi]) {
    const pixels = (x - drag.x) * drag.dx + (y - drag.y) * drag.dy;
    const divisor = drag.scale - pixels * drag.slope;
    return divisor > 0 ? drag.start + pixels / divisor : pixels > 0 ? hi : lo;
}

export function sectionGrip(renderer) {
    const pass = new THREE.Scene();
    const arrow = new THREE.Group();
    const half = [[STEM, 0], [STEM, 9], [STEM + .9, 10], [STEM + .9, 10.6],
        [HEAD - .5, 10.6], [HEAD, 11.2], [HEAD, 12.1], [.5, LENGTH / 2 - .45], [0, LENGTH / 2]];
    const profile = [...half.slice(1).reverse().map(([r, y]) => [r, -y]), ...half];
    const form = (extra) => new THREE.LatheGeometry(profile.map(([r, y]) =>
        new THREE.Vector2(r ? r + extra : 0, y * (1 + extra * 2 / LENGTH))), 32);
    const finish = new THREE.MeshPhongMaterial({ color: 0xff831e, specular: 0xffdcb1, shininess: 22 });
    const outline = new THREE.MeshBasicMaterial({ color: 0x482008, side: THREE.BackSide });
    const border = new THREE.Mesh(form(.85), outline);
    arrow.add(new THREE.Mesh(form(0), finish), border);
    const key = new THREE.DirectionalLight(0xfff1dc, 2.45);
    const bounce = new THREE.DirectionalLight(0xffc395, 1.65);
    pass.add(arrow, key, bounce, new THREE.HemisphereLight(0xfff8ed, 0xffb66e, 1.4));
    const viewport = new THREE.Vector4();
    return ({ cam, world, normal, units, endOn, scale, half, width, height }, handle, dragging) => {
        const over = handle.matches(":hover"), focus = handle.matches(":focus-visible");
        arrow.position.copy(world);
        arrow.quaternion.setFromUnitVectors(up, endOn ? up.clone().applyQuaternion(cam.quaternion) : normal);
        arrow.scale.set(units, 1 / scale, units).multiplyScalar(dragging ? 1.07 : over ? 1.04 : 1);
        finish.color.setHex(dragging ? 0xffbf61 : over ? 0xffa43e : 0xff831e);
        outline.color.setHex(focus ? 0xfff4d6 : 0x482008);
        border.scale.set(focus ? 1.22 : 1, focus ? 1.055 : 1, focus ? 1.22 : 1);
        key.position.set(-.67, .88, .76).applyQuaternion(cam.quaternion);
        bounce.position.set(.9, -.3, -.68).applyQuaternion(cam.quaternion);
        const clear = renderer.autoClear;
        renderer.getViewport(viewport);
        renderer.autoClear = false;
        try {
            renderer.setViewport(half * width, 0, width, height);
            renderer.clearDepth();
            renderer.render(pass, cam);
        } finally {
            renderer.autoClear = clear;
            renderer.setViewport(viewport);
        }
    };
}
