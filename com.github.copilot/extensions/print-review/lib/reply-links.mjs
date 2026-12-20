// SPDX-License-Identifier: MIT
// A reply points at a frozen view, never at a panel-local object ID alone.
import { createHmac, timingSafeEqual } from "node:crypto";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { subjectOf } from "../web/review.js";
import { digest } from "./review.mjs";
import { placementSource, readSource } from "./sources.mjs";
import { prepareView } from "./views.mjs";

const invalid = (message) => { throw new CanvasError("input_invalid", message); };
const unavailable = (message) => { throw new CanvasError("view_unavailable", message); };
const itemOf = (doc, id) => doc.measurements.find((m) => m.itemId === id) ?? doc.annotations.find((a) => a.itemId === id);
const fingerprint = ({ id, no, text, kind, view, position, measurementId, analysis, result }) =>
    digest({ id, no, text, kind, view, position, measurementId, inputHash: analysis?.inputHash, result });
const required = (view) => view.models.filter((m) => m.visible || m.source === view.placement?.source
    || m.sha256 === view.compare?.a || m.sha256 === view.compare?.b);

// The renderer owns the snapshot until receipt or discard. Authenticate it on
// return, without keeping a provider-side copy or trusting a client-supplied view.
const signature = (key, owner, itemId, link) =>
    createHmac("sha256", key).update(JSON.stringify([owner, itemId, link])).digest();

export function draftLink(key, owner, itemId, link) {
    return { link, signature: signature(key, owner, itemId, link).toString("base64url") };
}

export function readDraftLink(key, owner, itemId, draft) {
    const actual = Buffer.from(typeof draft.signature === "string" ? draft.signature : "", "base64url");
    const expected = signature(key, owner, itemId, draft.link);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) unavailable("Link expired. Attach it again.");
    return draft.link;
}

// Derive availability from this panel, not the panel that posted the message.
export function linkIssue(link, doc, scene) {
    const { view, itemId } = link;
    if (itemId) {
        const target = itemOf(doc, itemId);
        if (!target) return "Item unavailable";
        if (fingerprint(target) !== link.fingerprint) return "Item changed";
    }
    if (!scene || !Array.isArray(view?.models)) return "View unavailable";
    const { compare } = view;
    for (const m of required(view)) {
        const layer = scene.layers?.find((l) => l.sourceKey === m.source && (l.info?.source.sha256 ?? l.sha256) === m.sha256);
        if (!layer) return scene.layers?.some((l) => l.label === m.label) ? "Version changed" : "Version unavailable";
        if (layer.poses && m.source === view.placement?.source && !layer.poses.items.has(view.placement.id)) return "Placement unavailable";
    }
    if (compare && !scene.comparisons?.some((c) => c.kind === compare.kind && c.a === compare.a && c.b === compare.b)) {
        return scene.comparisons?.some((c) => c.id === compare.id) ? "Comparison changed" : "Comparison unavailable";
    }
    for (const p of [view.toolpath, view.partner].filter(Boolean)) {
        const e = scene.slices.get(p.key);
        if (!e) return "Toolpath unavailable";
        if ((e.gcodeSha256 && e.gcodeSha256 !== p.sha256) || (e.jobSha256 && p.jobSha256 && e.jobSha256 !== p.jobSha256)) {
            return "Toolpath changed";
        }
    }
}

export function describeReplies(replies, doc, scene) {
    return replies.map(({ linkRequest, links, ...reply }) => {
        if (!links) return reply;
        return { ...reply, links: links.map((link) => {
            const issue = linkIssue(link, doc, scene);
            if (issue) return { ...link, issue };
            const stale = [link.view.toolpath, link.view.partner].some((p) => p && scene.slices.get(p.key)?.stale);
            const failure = scene.linkFailures?.get(link) ?? (stale && "Toolpath changed");
            return failure ? { ...link, issue: failure, retryable: true } : link;
        }) };
    });
}

// Re-read the loaded sources before applying anything, including cached meshes.
async function verifyModels(scene, view) {
    for (const m of required(view)) {
        const layer = scene.layers.find((l) => l.sourceKey === m.source);
        if (!layer) unavailable("Version unavailable");
        let read;
        try {
            read = await readSource(layer.spec, layer.root);
        } catch (error) {
            if (!error.code) throw error;
            unavailable("Version unavailable");
        }
        if (placementSource(read.origin, layer.root) !== m.source || read.origin.sha256 !== m.sha256) unavailable("Version changed");
    }
}

export async function prepareReplyView(scene, link, doc) {
    const issue = linkIssue(link, doc, scene) ?? (link.itemId && linkIssue(link, scene.doc, scene));
    if (issue) unavailable(issue);
    await verifyModels(scene, link.view);
    let prepared;
    try {
        prepared = await prepareView(scene, { saved: link.view });
    } catch (error) {
        if (error.code === "slice_mismatch") unavailable("Toolpath changed");
        if (link.view.toolpath && ["slice_invalid", "file_not_found", "path_invalid", "ENOENT"].includes(error.code)) unavailable("Toolpath unavailable");
        throw error;
    }
    return { prepared, entry: link.itemId && itemOf(scene.doc, link.itemId) };
}

export async function bindReplyLink(scene, spec, camera, doc) {
    const { label, version, comparisonId, itemId } = spec ?? {};
    const targets = Object.keys(spec ?? {}).filter((k) => k !== "label");
    if (typeof label !== "string" || !label.trim() || label.length > 80 || targets.length !== 1
        || !["version", "comparisonId", "itemId", "view"].includes(targets[0])) {
        invalid("Give each link a name and one view, version, comparisonId or itemId.");
    }
    let input = spec.view, entry;
    if (targets[0] === "version") {
        const layer = scene.versions().find((l) => l.id === version);
        if (!layer) unavailable("Version unavailable");
        input = { visible: [layer.id], compare: null, toolpath: null, section: { enabled: false } };
    } else if (targets[0] === "comparisonId") {
        input = { compare: { id: comparisonId }, section: { enabled: false } };
    } else if (targets[0] === "itemId") {
        entry = itemOf(doc, itemId);
        if (!entry?.view) unavailable("Saved view unavailable");
        const local = itemOf(scene.doc, itemId);
        if (!local || fingerprint(entry) !== fingerprint(local)) unavailable("Item changed");
    } else if (!input || typeof input !== "object" || Array.isArray(input)) invalid("Give a view object.");
    const { view } = await prepareView(scene, { saved: entry?.view, input, camera });
    await verifyModels(scene, view);
    const subject = subjectOf(entry ?? { view }, scene.subjectContext());
    const { compare } = view;
    const name = (key) => compare.kind === "geometry" ? view.models.find((m) => m.sha256 === key)?.label ?? "Diff report"
        : scene.slices.get(key).label;
    const detail = entry ? `#${entry.no} · ${entry.text ?? entry.summary}` : compare ? `${name(compare.a)} → ${name(compare.b)}`
        : view.toolpath?.visible ? `${scene.slices.get(view.toolpath.key).label} · Layer ${view.toolpath.layer + 1}`
        : view.models.filter((m) => m.visible).map((m) => m.label).join(", ") || "Saved view";
    return { label: label.trim(), detail, subject, view, ...(entry && { itemId, no: entry.no, fingerprint: fingerprint(entry) }) };
}
