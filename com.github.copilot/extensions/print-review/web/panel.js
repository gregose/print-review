// SPDX-License-Identifier: MIT
// The side panel's tabs: which tab lists an object, which tabs show, how a stored panel restores and
// what a new scene selects. Kept free of the DOM so the rules can be tested on their own.

export const PANEL_TABS = ["scene", "profiles", "compare", "review"];
// Tabs that list objects and drill into the selected one. Review has its own rows.
export const LIST_TABS = ["scene", "profiles", "compare"];

const versionCount = (state) => state?.layers?.filter((l) => l.group === "version").length ?? 0;

// Slice profiles and comparisons have their own tabs. Versions, other models, Toolpaths and Regions
// belong to the Model.
export function tabOf(id, state) {
    if (!id || !state) return null;
    if (state.sliceProfiles?.some((p) => p.profileId === id)) return "profiles";
    if (state.comparisons?.some((c) => c.id === id)) return "compare";
    if (state.layers?.some((l) => l.id === id) || state.slices?.some((s) => s.id === id)
        || state.regions?.some((r) => r.regionId === id)) return "scene";
    return null;
}

// Model and Review always show. Profiles shows once a Slice profile (or its error) exists; Compare once a
// comparison exists or one can be made from two Versions or two Toolpaths.
export function visibleTabs(state) {
    const tabs = ["scene"];
    if (state?.sliceProfiles?.length || state?.profileError) tabs.push("profiles");
    if (state?.comparisons?.length || versionCount(state) > 1 || (state?.slices?.length ?? 0) > 1) tabs.push("compare");
    tabs.push("review");
    return tabs;
}

// Each list tab keeps its selection while it still names an object in that tab.
export function pruneSelection(selected, state) {
    return Object.fromEntries(LIST_TABS.map((tab) => [tab, tabOf(selected?.[tab], state) === tab ? selected[tab] : null]));
}

// Back restores the stored tab and selections. An unknown or hidden tab opens Model.
export function restorePanel(panel, state) {
    const tab = visibleTabs(state).includes(panel?.tab) ? panel.tab : "scene";
    return { tab, selected: pruneSelection(panel?.selected, state) };
}

const shownToolpath = (s) => (s?.toolpath?.view?.visible ? s.toolpath.key : null);

// What a new scene selects. Review navigation selects its Subject without leaving Review. A change from
// another source (an agent) also brings the owning tab forward. A change made with this view's own
// controls selects through those controls, so an eye or placement click never drills in.
// Returns { tab, scene?, compare? }; a missing key leaves that tab's selection as it is.
export function followScene(previous, next, { local = false } = {}) {
    const out = { tab: null };
    if (!next) return out;
    // A panel that opens on an open comparison has it selected in Compare.
    if (!previous) return next.compare?.id ? { ...out, compare: next.compare.id } : out;
    const navigate = next.navigation?.version !== previous.navigation?.version;
    const external = !local && !navigate;
    const open = next.compare?.id ?? null;
    if (open && open !== (previous.compare?.id ?? null)) {
        if (navigate || external) out.compare = open;
        if (external) out.tab = "compare";
        return out;
    }
    // Opening, closing or switching the view of a comparison isn't a Model change.
    if (next.compare || previous.compare || !(navigate || external)) return out;
    const after = shownToolpath(next);
    const placed = next.placement?.version !== previous.placement?.version || next.placement?.id !== previous.placement?.id;
    if (after && after !== shownToolpath(previous)) out.scene = after;
    else if (!after && placed && next.placement?.version) out.scene = next.placement.version;
    if (out.scene && external) out.tab = "scene";
    return out;
}
