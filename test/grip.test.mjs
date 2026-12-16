// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";

await import("./support/register.mjs");
const { PerspectiveCamera, Vector3 } = await import("three");
const { gripMotion, gripPosition } = await import("../com.github.copilot/extensions/print-review/web/grip.js");

test("moving a projected section corner follows the cut through zoom, perspective and the layer rail inset", () => {
    const camera = new PerspectiveCamera(35, 1.5, 0.1, 1000);
    const corner = new Vector3(9, 8, -80);
    const normal = new Vector3(.45, .7, .55).normalize();
    for (const zoom of [1, 2]) {
        camera.zoom = zoom;
        camera.setViewOffset(900, 600, 0, 0, 1000, 600);
        const drag = { ...gripMotion(camera, corner, normal, 600), start: 10, x: 0, y: 0 };
        for (const mm of [-7, 5]) {
            const shift = corner.clone().addScaledVector(normal, mm).project(camera).sub(corner.clone().project(camera));
            const x = shift.x * 500, y = -shift.y * 300;
            const pixels = Math.sign(mm) * Math.hypot(x, y);
            const angle = drag.angleDeg * Math.PI / 180;
            assert.ok(Math.abs(x - pixels * Math.sin(angle)) < 1e-8);
            assert.ok(Math.abs(y + pixels * Math.cos(angle)) < 1e-8);
            const moved = gripPosition(drag, x, y, [0, 20]);
            assert.ok(Math.abs(moved - (10 + mm)) < 1e-8);
        }
    }
});

test("end-on grip stays vertical near the axis and does not switch direction during a drag", () => {
    const camera = new PerspectiveCamera(35, 1, 0.1, 1000);
    const corner = new Vector3(5, 8, -80);
    const straight = gripMotion(camera, corner, new Vector3(0, 0, 1), 600);
    const near = gripMotion(camera, corner, new Vector3(.02, -.02, 1), 600, straight.endOn);
    const moving = gripMotion(camera, corner, new Vector3(1, 0, 1), 600, true, near);
    for (const motion of [straight, near, moving]) {
        assert.equal(motion.endOn, true);
        assert.equal(motion.angleDeg, 0);
        const drag = { ...motion, start: 5, x: 10, y: 20 };
        assert.equal(gripPosition(drag, 20, 20, [0, 10]), 5);
        assert.ok(gripPosition(drag, 10, 15, [0, 10]) > 5);
    }
});
