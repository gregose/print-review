// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { collectionOf, collections, pathsByPlacement, restorePanel, visibleSubject } from "../com.github.copilot/extensions/print-review/web/panel.js";

const version = (id) => ({ id, group: "version" });
const cavity = {
    layers: [version("v-original"), version("v-smaller"), { id: "m-other", group: "other" }],
    slices: [{ id: "slice:walls2" }, { id: "slice:walls4" }],
    regions: [{ regionId: "region:lid" }],
    sliceProfiles: [{ profileId: "profile:walls2" }],
    comparisons: [{ id: "c4" }],
    navigation: { version: 1 },
    placement: { version: "v-smaller", id: "upright" },
    toolpath: { key: "slice:walls2", view: { visible: true } },
    compare: null,
};

test("Inspect groups prepared objects and still offers comparison creation with no pairs", () => {
    assert.deepEqual(["v-smaller", "m-other", "slice:walls4", "region:lid", "profile:walls2", "c4", "gone"].map((id) => collectionOf(id, cavity)),
        ["scene", "scene", "scene", "scene", "profiles", "compare", null]);
    assert.deepEqual(collections(cavity), ["scene", "profiles", "compare"]);
    // Geometry only: two Versions can be compared, and there are no Slice profiles.
    assert.deepEqual(collections({ ...cavity, slices: [], sliceProfiles: [], comparisons: [] }), ["scene", "compare"]);
    assert.deepEqual(collections({ layers: [version("v")], slices: [{ id: "s" }], sliceProfiles: [], comparisons: [] }), ["scene"]);
    assert.deepEqual(collections({ layers: [version("v")], sliceProfiles: [], profileError: "Unreadable profiles" }), ["scene", "profiles"]);
});

test("Back restores the tab and each tab's selection; stale or hidden entries fall back", () => {
    const panel = { tab: "profiles", scroll: 40, selected: { scene: "slice:walls4", profiles: "profile:walls2", compare: "removed" } };
    assert.deepEqual(restorePanel(panel, cavity), { tab: "profiles", selected: { scene: "slice:walls4", profiles: "profile:walls2", compare: null } });
    // A selection stored under the wrong tab isn't restored there.
    assert.deepEqual(restorePanel({ tab: "scene", selected: { scene: "c4" } }, cavity).selected, { scene: null, profiles: null, compare: null });
    // Records made before per-tab selection.
    assert.deepEqual(restorePanel({ tab: "review", scroll: 0, expanded: [] }, cavity), { tab: "review", selected: { scene: null, profiles: null, compare: null } });
    assert.equal(restorePanel(panel, { ...cavity, sliceProfiles: [] }).tab, "scene");
    assert.equal(restorePanel({ tab: "inspector" }, cavity).tab, "scene");
});

test("Inspect opens the visible pair before either job, and ignores a hidden path", () => {
    assert.equal(visibleSubject({ ...cavity, compare: { id: "c4", showing: "b" } }), "c4");
    assert.equal(visibleSubject(cavity), "slice:walls2");
    assert.equal(visibleSubject({ ...cavity, toolpath: { ...cavity.toolpath, view: { visible: false } } }), "v-smaller");
    assert.equal(visibleSubject({ ...cavity, toolpath: null, layers: [{ ...version("v-original"), visible: true }] }), "v-original");
});

test("the Model list includes inactive placements and keeps unassigned paths separate", () => {
    const placed = { id: "one", placementId: "tilted", parent: "v-original" };
    const wrong = { ...placed, id: "two", parent: "v-smaller" };
    const raw = { id: "raw" };
    const pose = { version: "v-original", id: "tilted" };
    const duplicate = { version: "v-copy", id: "tilted" };
    const copy = { ...placed, id: "three", parent: "v-copy" };
    const grouped = pathsByPlacement({ ...cavity, placements: [cavity.placement, pose, duplicate], slices: [placed, wrong, raw, copy] });
    assert.deepEqual(grouped.get(pose), [placed]);
    assert.deepEqual(grouped.get(duplicate), [copy]);
    assert.deepEqual(grouped.get(null), [wrong, raw]);
    assert.equal(grouped.has(cavity.placement), false);
});
