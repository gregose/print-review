// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { COLLECTIONS, PANEL_TABS, collectionOf, comparisonInputs, modifierStatus, pathsByPlacement, restorePanel, tabTarget, visibleSubject } from "../com.github.copilot/extensions/print-review/web/panel.js";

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

test("Inspect routes to the owning list and keeps empty collections reachable when restoring a selection", () => {
    assert.deepEqual(["v-smaller", "m-other", "slice:walls4", "region:lid", "profile:walls2", "c4", "gone"].map((id) => collectionOf(id, cavity)),
        ["scene", "scene", "scene", "scene", "profiles", "compare", null]);
    const single = { layers: [version("v")], slices: [], sliceProfiles: [], comparisons: [] };
    for (const tab of ["profiles", "compare"]) {
        const saved = restorePanel({ tab, selected: { profiles: "profile:walls2", compare: "c4" } }, single);
        assert.equal(saved.tab, tab);
        assert.equal(saved.selected[tab], null);
    }
});

test("Inspect keys wrap within the focused tablist, not across the two destinations", () => {
    assert.equal(tabTarget(COLLECTIONS, "scene", "ArrowLeft"), "compare");
    assert.equal(tabTarget(COLLECTIONS, "profiles", "Home"), "scene");
    assert.equal(tabTarget(COLLECTIONS, "profiles", "End"), "compare");
    assert.equal(tabTarget(COLLECTIONS, "compare", "ArrowRight"), "scene");
    assert.equal(tabTarget(PANEL_TABS, "inspect", "ArrowRight"), "review");
    assert.equal(tabTarget(PANEL_TABS, "review", "End"), "inspect");
});

test("the comparison picker needs distinct model content or two usable toolpaths", () => {
    const model = (id, sha256) => ({ ...version(id), info: { source: { sha256 } } });
    const raw = { id: "raw", binding: { state: "unverified" } };
    const state = { layers: [model("a", "same"), model("b", "same"), { group: "other" }],
        slices: [raw, { id: "old", binding: { state: "stale" } }] };
    assert.deepEqual(comparisonInputs(state), { geometry: [state.layers[0]], toolpath: [raw] });
    state.layers.push(model("c", "new"));
    state.slices.push({ id: "current", binding: { state: "bound" } });
    assert.deepEqual(comparisonInputs(state), { geometry: [state.layers[0], state.layers[3]], toolpath: [raw, state.slices[2]] });
});

test("only a known job can report no modifiers", () => {
    const job = { binding: { state: "bound" } };
    assert.equal(modifierStatus(job), "None");
    assert.equal(modifierStatus({ ...job, localModifier: { kind: "settings" } }), null);
    assert.equal(modifierStatus({ binding: { state: "unverified" } }), "Not recorded");
    assert.equal(modifierStatus({ binding: { state: "stale" } }), "Unavailable");
});

test("Back restores the tab and each tab's selection; stale entries fall back to their list", () => {
    const panel = { tab: "profiles", scroll: 40, selected: { scene: "slice:walls4", profiles: "profile:walls2", compare: "removed" } };
    assert.deepEqual(restorePanel(panel, cavity), { tab: "profiles", selected: { scene: "slice:walls4", profiles: "profile:walls2", compare: null } });
    // A selection stored under the wrong tab isn't restored there.
    assert.deepEqual(restorePanel({ tab: "scene", selected: { scene: "c4" } }, cavity).selected, { scene: null, profiles: null, compare: null });
    // Records made before per-tab selection.
    assert.deepEqual(restorePanel({ tab: "review", scroll: 0, expanded: [] }, cavity), { tab: "review", selected: { scene: null, profiles: null, compare: null } });
    assert.equal(restorePanel(panel, { ...cavity, sliceProfiles: [] }).selected.profiles, null);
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
