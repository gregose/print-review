// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { followScene, restorePanel, tabOf, visibleTabs } from "../com.github.copilot/extensions/print-review/web/panel.js";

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

test("objects open in the tab that owns them, and empty tabs stay hidden", () => {
    assert.deepEqual(["v-smaller", "m-other", "slice:walls4", "region:lid", "profile:walls2", "c4", "gone"].map((id) => tabOf(id, cavity)),
        ["scene", "scene", "scene", "scene", "profiles", "compare", null]);
    assert.deepEqual(visibleTabs(cavity), ["scene", "profiles", "compare", "review"]);
    // Geometry only: two Versions can be compared, and there are no Slice profiles.
    assert.deepEqual(visibleTabs({ ...cavity, slices: [], sliceProfiles: [], comparisons: [] }), ["scene", "compare", "review"]);
    assert.deepEqual(visibleTabs({ layers: [version("v")], slices: [{ id: "s" }], sliceProfiles: [], comparisons: [] }), ["scene", "review"]);
    assert.deepEqual(visibleTabs({ layers: [version("v")], sliceProfiles: [], profileError: "Unreadable profiles" }), ["scene", "profiles", "review"]);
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

test("an agent's change brings its tab forward; Review navigation selects quietly; the panel's own controls don't select", () => {
    const shown = (key) => ({ ...cavity, toolpath: { key, view: { visible: true } } });
    assert.deepEqual(followScene(cavity, shown("slice:walls4")), { tab: "scene", scene: "slice:walls4" });
    assert.deepEqual(followScene(cavity, shown("slice:walls4"), { local: true }), { tab: null });
    assert.deepEqual(followScene(cavity, { ...shown("slice:walls4"), navigation: { version: 2 } }, { local: true }), { tab: null, scene: "slice:walls4" });
    const open = { ...cavity, compare: { id: "c4", mode: "flip" } };
    assert.deepEqual(followScene(cavity, open), { tab: "compare", compare: "c4" });
    assert.deepEqual(followScene(cavity, open, { local: true }), { tab: null });
    // Closing a comparison or switching its mode isn't a selection.
    assert.deepEqual(followScene(open, shown("slice:walls4")), { tab: null });
    assert.deepEqual(followScene(open, { ...open, compare: { id: "c4", mode: "side" } }), { tab: null });
    // Placing a Version with no toolpath shown selects that Version.
    const placed = { ...cavity, placement: { version: "v-original", id: "upright" }, toolpath: { key: "slice:walls2", view: { visible: false } } };
    assert.deepEqual(followScene(cavity, placed), { tab: "scene", scene: "v-original" });
    assert.deepEqual(followScene(null, cavity), { tab: null });
    assert.deepEqual(followScene(null, open), { tab: null, compare: "c4" });
});
