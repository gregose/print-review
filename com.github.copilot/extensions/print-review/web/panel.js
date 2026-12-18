// SPDX-License-Identifier: MIT
// Keep the collection keys of older saved views. They now share one Inspect panel.
export const PANEL_TABS = ["review", "inspect"];
export const COLLECTIONS = ["scene", "profiles", "compare"];

export function tabTarget(tabs, tab, key) {
    const at = tabs.indexOf(tab);
    if (key === "Home") return tabs[0];
    if (key === "End") return tabs.at(-1);
    if (key === "ArrowLeft") return tabs.at(at - 1);
    if (key === "ArrowRight") return tabs[(at + 1) % tabs.length];
}

export function collectionOf(id, state) {
    if (!id || !state) return null;
    if (state.sliceProfiles?.some((p) => p.profileId === id)) return "profiles";
    if (state.comparisons?.some((c) => c.id === id)) return "compare";
    if (state.layers?.some((l) => l.id === id) || state.slices?.some((s) => s.id === id)
        || state.regions?.some((r) => r.regionId === id)) return "scene";
    return null;
}

export function comparisonInputs(state) {
    const seen = new Set();
    const geometry = state.layers.filter((layer) => {
        if (layer.group !== "version") return false;
        const hash = layer.info.source.sha256;
        if (seen.has(hash)) return false;
        seen.add(hash);
        return true;
    });
    return { geometry, toolpath: state.slices.filter((s) => s.binding.state !== "stale") };
}

export function modifierStatus(slice) {
    if (slice.binding.state === "stale") return "Unavailable";
    if (slice.modifiers?.length || slice.localModifier || slice.inputs?.operation) return null;
    return slice.binding.state === "bound" ? "None" : "Not recorded";
}

export function pruneSelection(selected, state) {
    return Object.fromEntries(COLLECTIONS.map((key) => [key, collectionOf(selected?.[key], state) === key ? selected[key] : null]));
}

export function restorePanel(panel, state) {
    const tab = panel?.tab === "review" || COLLECTIONS.includes(panel?.tab) ? panel.tab : "scene";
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
