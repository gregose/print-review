// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

await import("./support/register.mjs");
const { Box3, PerspectiveCamera, Vector3 } = await import("three");
const { parseStl } = await import("../com.github.copilot/extensions/print-review/lib/stl.mjs");
const { ToolpathLayer } = await import("../com.github.copilot/extensions/print-review/lib/toolpath.mjs");
const { updateCameraDepth } = await import("../com.github.copilot/extensions/print-review/web/review.js");

const fixture = (name) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url));
const { positions } = parseStl(fixture("overhang-tee.stl"));
const tee = new Box3().setFromArray(positions);

function cameraAt(target, direction, distance) {
    const cam = new PerspectiveCamera(35, 850 / 688);
    cam.up.set(0, 0, 1);
    cam.position.copy(target).addScaledVector(new Vector3(...direction).normalize(), distance);
    cam.lookAt(target);
    return cam;
}

function assertTeeDepth(cam) {
    const point = new Vector3();
    for (let i = 0; i < positions.length; i += 3) {
        const { z } = point.fromArray(positions, i).project(cam);
        assert.ok(z > -1 && z < 1, `vertex ${i / 3} clipped at projected depth ${z}`);
    }
}

test("a zoomed Review pose keeps the nearest flange corner", () => {
    const cam = cameraAt(new Vector3(30, 22, 10), [-30, -22, 8], 54.15);
    updateCameraDepth(cam, tee);
    assertTeeDepth(cam);
});

test("an orbit target below the plate keeps the entire H2D tee", () => {
    const cam = cameraAt(new Vector3(2.2702, 19.0596, -32.661), [0.37684, -0.42846, 0.82123], 148.327);
    updateCameraDepth(cam, tee);
    assertTeeDepth(cam);
});

test("the far plane includes the tee even when the target is well in front of it", () => {
    const cam = cameraAt(new Vector3(13, -100, 9), [0, -1, 0], 10);
    updateCameraDepth(cam, tee);
    assertTeeDepth(cam);
});

test("hiding a distant toolpath after framing tightens the range without moving the camera", async () => {
    const { bedBounds } = await ToolpathLayer.parse(fixture("square-bambu.gcode"), { label: "Square", source: {}, frame: "bed" });
    const paths = new Box3(new Vector3(...bedBounds.min), new Vector3(...bedBounds.max));
    const both = tee.clone().union(paths);
    const target = both.getCenter(new Vector3());
    const cam = cameraAt(target, [0, -1, 0], 280);
    const eye = cam.position.clone(), orientation = cam.quaternion.clone();
    updateCameraDepth(cam, both);
    assertTeeDepth(cam);
    assert.ok(paths.max.clone().project(cam).z < 1);
    const far = cam.far;
    updateCameraDepth(cam, tee);
    assert.ok(cam.far < far);
    assert.ok(cam.position.equals(eye));
    assert.ok(cam.quaternion.equals(orientation));
    assertTeeDepth(cam);
    cam.position.lerp(target, 0.05);
    updateCameraDepth(cam, tee);
    assertTeeDepth(cam);
});

test("inside the box, a close surface remains visible with depth precision at the far wall", () => {
    const cam = cameraAt(new Vector3(13, 10, 9), [0, -1, 0], 1);
    updateCameraDepth(cam, tee);
    assert.ok(cam.near > 0 && cam.near < 0.01);
    const wall = new Vector3(13, 20, 9);
    const depth = wall.clone().project(cam).z;
    assert.ok(depth < 1);
    assert.ok(depth - wall.setY(19.99).project(cam).z > 2 / (2 ** 24 - 1));
});
