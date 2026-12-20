// SPDX-License-Identifier: MIT
// Extension: print-review
// Canvas where agents and humans review 3D models and how they will print: 3D viewer,
// optional baseline-vs-new diff overlay, section slider and agent screenshots. Declarations live in extension.json;
// this file binds handlers. The scene logic is in lib/.

import manifest from "./extension.json" with { type: "json" };
import { joinSession, createCanvas, CanvasError } from "@microsoft/copilot-sdk/extension";
import { Review, canvasRecordPath, readCanvasRecord } from "./lib/scene.mjs";
import { installedBuild } from "./lib/build.mjs";
import { isDeepStrictEqual } from "node:util";
import { exportProject, listProfiles, saveFilamentPreset, slice } from "./lib/slicing.mjs";
import { compareSlices, inspectSettings } from "./lib/evidence.mjs";
import { isTrial } from "./lib/trials.mjs";

// instanceId -> promise of a started Review. The promise is stored before the first await so
// overlapping opens share one server and an early onClose can still find it.
const reviews = new Map();

// Module-level session, only a fallback: callbacks get the live session as ctx.session, including
// while retained canvases rehydrate before joinSession resolves.
let session = null;
let providerBuild;

const workspaceOf = (ctx) => ctx.session?.workspacePath ?? session?.workspacePath;

async function review(ctx) {
    const pending = reviews.get(ctx.instanceId);
    if (!pending) throw new CanvasError("instance_unknown", "This canvas instance is not open; open it again");
    const entry = await pending;
    const workspace = workspaceOf(ctx);
    if (!entry.doc.workspacePath && workspace) await entry.attachWorkspace(workspace);
    return entry;
}

const workingDirectory = (ctx) => ctx.workingDirectory ?? ctx.session?.workingDirectory;

// A panel restored by the app (provider reload, session resume, or a focus that stored no input) is
// rebuilt from its scene record: when the open input names no models, or is the same input the panel
// was first opened with, the record's latest load/diff, section and camera win. New input starts a
// new scene.
async function startReview(ctx) {
    const input = ctx.input ?? {};
    const workspace = workspaceOf(ctx);
    let record = null;
    let recordError = null;
    try {
        record = await readCanvasRecord(canvasRecordPath(workspace, ctx.instanceId));
    } catch (error) {
        recordError = error.message;
    }
    const restore = record && (!input.files?.length || isDeepStrictEqual(record.openInput ?? {}, input));
    const entry = await new Review({
        build: await (providerBuild ??= installedBuild(ctx.session ?? session)),
        title: input.title ?? (restore ? record.title : undefined),
        checkout: input.checkout ?? (restore ? record.checkout : undefined),
        workingDirectory: workingDirectory(ctx),
        workspacePath: workspace,
        instanceId: ctx.instanceId,
        openInput: restore ? (record.openInput ?? {}) : input,
    }).start();
    if (recordError) {
        // Kept, and set aside only if new input deliberately replaces the scene.
        entry.holdScene(recordError, { setAside: true });
        entry.restore = { from: "canvas record", status: "unusable", error: recordError };
        if (!input.files?.length) entry.error = `Could not restore the saved scene: ${recordError}`;
    }
    if (restore) {
        await entry.run((r) => r.restoreScene(record, workingDirectory(ctx))).catch((error) => {
            entry.error = `Could not restore the saved scene: ${error.message}`;
        });
    } else if (input.files?.length) {
        await entry.run((r) => r.load({ files: input.files }, workingDirectory(ctx))).catch((error) => {
            entry.error = error.message;
        });
    } else {
        entry.persistScene();
    }
    return entry;
}

const actionHandlers = {
    load: async (ctx) => (await review(ctx)).run((r) => r.load(ctx.input, workingDirectory(ctx))),
    analyze: async (ctx) => (await review(ctx)).analyze(ctx.input),
    place: async (ctx) => (await review(ctx)).run((r) => r.place(ctx.input)),
    diff: async (ctx) => {
        const entry = await review(ctx);
        const result = await entry.run((r) => r.diffScene(ctx.input, workingDirectory(ctx)));
        return { ...result, material: await entry.waitForOverlay(result.comparisonId) };
    },
    section: async (ctx) => (await review(ctx)).run((r) => r.setSection(ctx.input ?? {})),
    screenshot: async (ctx) => {
        const entry = await review(ctx);
        await entry.waitForOverlay();
        return entry.run((r) => r.screenshot(ctx.input ?? {}, workingDirectory(ctx)));
    },
    measure: async (ctx) => (await review(ctx)).run((r) => r.measure(ctx.input, "agent")),
    annotate: async (ctx) => (await review(ctx)).run((r) => r.annotate(ctx.input, "agent")),
    list_findings: async (ctx) => (await review(ctx)).run((r) => r.listFindings(ctx.input)),
    select_review_item: async (ctx) => (await review(ctx)).run((r) => r.navigate(ctx.input.itemId, ctx.input)),
    review_back: async (ctx) => (await review(ctx)).run((r) => r.navigate(null)),
    set_view: async (ctx) => (await review(ctx)).run((r) => r.setView(ctx.input)),
    set_model_color: async (ctx) => (await review(ctx)).run((r) => r.setModelColor(ctx.input)),
    save_review: async (ctx) => (await review(ctx)).run((r) => r.saveReview(ctx.input, workingDirectory(ctx))),
    load_gcode: async (ctx) => (await review(ctx)).run((r) => r.loadGcode(ctx.input, workingDirectory(ctx))),
    goto_layer: async (ctx) => (await review(ctx)).run((r) => r.gotoLayer(ctx.input)),
    layer_stats: async (ctx) => (await review(ctx)).inspectJob(ctx.input, (r, layer) => r.layerStats(ctx.input, layer)),
    inspect_path: async (ctx) => (await review(ctx)).inspectJob(ctx.input, (r, layer) => r.inspectPath(ctx.input, layer)),
    set_visibility: async (ctx) => (await review(ctx)).run((r) => r.setVisibility(ctx.input)),
    compare: async (ctx) => {
        const entry = await review(ctx);
        const comparison = await entry.run((r) => r.compare(ctx.input, "agent", workingDirectory(ctx)));
        if (comparison.material?.status === "pending") {
            await entry.waitForOverlay(comparison.id);
            // Integrity can finish while the region worker is queued. Return
            // its source volumes and findings from the same revision as material.
            return entry.run((r) => {
                const current = r.comparisons.find((c) => c.id === comparison.id);
                if (!current) throw new CanvasError("not_found", "The comparison was removed.");
                return { ...r.publicComparison(current), ...(comparison.existing && { existing: true }) };
            });
        }
        if (comparison.kind !== "toolpath") return comparison;
        return { ...comparison, findingChanges: await entry.sliceChanges(comparison.id) };
    },
    remove: async (ctx) => (await review(ctx)).run((r) => r.remove(ctx.input, "agent")),
    status: async (ctx) => (await review(ctx)).run((r) => r.status()),
    save_slice_profile: async (ctx) => (await review(ctx)).run((r) => r.saveProfile(ctx.input)),
    save_filament_preset: async (ctx) => {
        const entry = await review(ctx);
        const { version, placementId, machine } = ctx.input;
        const options = await entry.run((r) => r.sliceRequest({ version, placementId, machine }));
        const checkout = await entry.checkout(options.request.checkout, workingDirectory(ctx));
        return saveFilamentPreset(ctx.input, { ...options, workspace: workspaceOf(ctx), checkout });
    },
    save_region: async (ctx) => (await review(ctx)).run((r) => r.saveRegion(ctx.input, workingDirectory(ctx))),
    // Not queued behind the scene: a slice runs in its own process and the runner serialises slices.
    slice: async (ctx) => {
        const entry = await review(ctx);
        const { request, ...options } = await entry.run((r) => r.sliceRequest(ctx.input));
        const checkout = await entry.checkout(request.checkout, workingDirectory(ctx));
        const result = await slice(request, { workspace: workspaceOf(ctx), checkout, ...options,
            resolveSource: (input, sha) => entry.run((r) => r.modifierSource(input, sha)),
            resolveRegion: (input, sha) => entry.run((r) => r.regionModifier(input, sha)) });
        if (result.trial) return result;
        await entry.run(async (r) => {
            await r.refreshCatalogue();
            // The reused Region stays on the Model even if this result is removed. The job alone also derives it.
            if (result.regionId) {
                await r.keepRegion(result.regionId).catch((error) => {
                    if (!(error instanceof CanvasError)) throw error;
                });
            }
            r.changed();
        });
        return result;
    },
    // Runs Bambu Studio in its own process like slice; the runner serialises it with the slices.
    export_project: async (ctx) => {
        const entry = await review(ctx);
        const checkout = await entry.checkout(ctx.input.checkout, workingDirectory(ctx));
        const input = await entry.run((r) => r.jobReference(ctx.input));
        return exportProject(input, { workspace: workspaceOf(ctx), checkout, build: entry.build,
            onUnverified: (evidence) => entry.run((r) => r.registerReplay(evidence)) });
    },
    // Read-only over slice artifacts; reports go to the session workspace. Not queued behind the scene.
    inspect_settings: async (ctx) => {
        const entry = await review(ctx);
        const checkout = await entry.checkout(ctx.input.checkout, workingDirectory(ctx));
        if (ctx.input.trial || isTrial(ctx.input)) {
            const target = ctx.input.toolpathKey === undefined ? undefined : await entry.run((r) => r.jobTarget(ctx.input));
            return inspectSettings({ ...ctx.input, trial: true }, { workspace: workspaceOf(ctx), checkout, target });
        }
        return inspectSettings(await entry.run((r) => r.jobReference(ctx.input)), { workspace: workspaceOf(ctx), checkout });
    },
    compare_slices: async (ctx) => {
        const entry = await review(ctx);
        const checkout = await entry.checkout(ctx.input.checkout, workingDirectory(ctx));
        const { show, summary, share } = ctx.input;
        const { input, targets } = await entry.run((r) => r.comparisonRequest(ctx.input));
        const report = await compareSlices(input, { workspace: workspaceOf(ctx), checkout, targets });
        if (input.trial) return report;
        // Ordinary reports stand alone; explicit sharing also requires a durable listing.
        const comparisonId = await entry.run(async (r) => {
            await r.refreshCompares();
            const id = await r.registerSliceCompare(input, report, workingDirectory(ctx), { show, summary });
            if (share && (!id || r.sceneSaveError)) throw new CanvasError("share_failed", r.sceneSaveError ?? "Could not register the comparison");
            return id;
        }).catch((error) => {
            if (share) throw error;
            return null;
        });
        if (!comparisonId) return report;
        const sides = await entry.run((r) => {
            const pair = r.comparisons.find((c) => c.id === comparisonId);
            return pair && r.publicComparison(pair).sides;
        });
        return { ...report, sides: sides ?? report.sides, comparisonId, findingChanges: await entry.sliceChanges(comparisonId) };
    },
};
const discoverPresets = (ctx) => listProfiles(ctx.input ?? {});

const [declaration] = manifest.canvases;

session = await joinSession({
    canvases: {
        definitions: [
            createCanvas({
                ...declaration,
                actions: declaration.actions.map((action) => {
                    if (action.name === "list_presets" || action.name === "list_profiles") return { ...action, handler: discoverPresets };
                    const handler = actionHandlers[action.name];
                    return { ...action, handler: (ctx) => handler({ ...ctx, input: ctx.input ?? {} }) };
                }),
                // Idempotent: a re-open or rehydrate of a live instance keeps its scene.
                open: async (ctx) => {
                    let pending = reviews.get(ctx.instanceId);
                    if (!pending) {
                        pending = startReview(ctx);
                        reviews.set(ctx.instanceId, pending);
                        pending.catch(() => {
                            if (reviews.get(ctx.instanceId) === pending) reviews.delete(ctx.instanceId);
                        });
                    }
                    const entry = await pending;
                    return { title: entry.title, url: entry.server.url, status: entry.statusText() };
                },
                onClose: async (ctx) => {
                    const pending = reviews.get(ctx.instanceId);
                    if (!pending) return;
                    reviews.delete(ctx.instanceId);
                    let entry;
                    try {
                        entry = await pending;
                    } catch {
                        return;
                    }
                    await entry.close();
                },
            }),
        ],
    },
});

for (const pending of reviews.values()) {
    pending.then((entry) => entry.attachWorkspace(session.workspacePath)).catch(() => undefined);
}
