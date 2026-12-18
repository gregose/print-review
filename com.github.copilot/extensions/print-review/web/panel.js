// SPDX-License-Identifier: MIT
// Keep the collection keys of older saved views. They now share one Inspect panel.
export const PANEL_TABS = ["review", "inspect"];
const COLLECTIONS = ["scene", "profiles", "compare"];

const versionCount = (state) => state?.layers?.filter((l) => l.group === "version").length ?? 0;

export function collectionOf(id, state) {
    if (!id || !state) return null;
    if (state.sliceProfiles?.some((p) => p.profileId === id)) return "profiles";
    if (state.comparisons?.some((c) => c.id === id)) return "compare";
    if (state.layers?.some((l) => l.id === id) || state.slices?.some((s) => s.id === id)
        || state.regions?.some((r) => r.regionId === id)) return "scene";
    return null;
}

export function collections(state) {
    const tabs = ["scene"];
    if (state?.sliceProfiles?.length || state?.profileError) tabs.push("profiles");
    if (state?.comparisons?.length || versionCount(state) > 1 || (state?.slices?.length ?? 0) > 1) tabs.push("compare");
    return tabs;
}

export function pruneSelection(selected, state) {
    return Object.fromEntries(COLLECTIONS.map((key) => [key, collectionOf(selected?.[key], state) === key ? selected[key] : null]));
}

export function restorePanel(panel, state) {
    const tab = panel?.tab === "review" || collections(state).includes(panel?.tab) ? panel.tab : "scene";
    return { tab, selected: pruneSelection(panel?.selected, state) };
}

export function visibleSubject(state) {
    if (state.compare?.id) return state.compare.id;
    if (state.toolpath?.view.visible) return state.toolpath.key;
    const visible = state.layers.find((l) => l.visible && l.id === state.placement?.version)
        ?? state.layers.find((l) => l.visible);
    return visible?.id ?? state.placement?.version ?? null;
}

// Place each path once, including jobs whose source matches by content but not by placement.
export function pathsByPlacement(state) {
    const placements = new Map(state.placements.map((p) => [`${p.version}:${p.id}`, p]));
    return Map.groupBy(state.slices, (s) => placements.get(`${s.parent}:${s.placementId}`) ?? null);
}
