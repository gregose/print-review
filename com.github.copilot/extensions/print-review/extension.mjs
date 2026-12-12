// SPDX-License-Identifier: AGPL-3.0-or-later
// Extension: print-review
// Canvas where agents and humans review 3D models and how they will print: 3D viewer,
// optional baseline-vs-new diff overlay, section slider and agent screenshots. Declarations live in extension.json;
// this file binds handlers. The scene logic is in lib/.

import manifest from "./extension.json" with { type: "json" };
import { joinSession, createCanvas, CanvasError } from "@microsoft/copilot-sdk/extension";
import { Review } from "./lib/scene.mjs";

// instanceId -> promise of a started Review. The promise is stored before the first await so
// overlapping opens share one server and an early onClose can still find it.
const reviews = new Map();

// Session workspace folder for review files. Set once joinSession resolves; a canvas rehydrated
// during joinSession is attached then, which merges its saved review before any write.
let session = null;

async function review(ctx) {
    const pending = reviews.get(ctx.instanceId);
    if (!pending) throw new CanvasError("instance_unknown", "This canvas instance is not open; open it again");
    const entry = await pending;
    if (!entry.doc.workspacePath && session?.workspacePath) await entry.attachWorkspace(session.workspacePath);
    return entry;
}

const workingDirectory = (ctx) => ctx.session?.workingDirectory;

async function startReview(ctx) {
    const input = ctx.input ?? {};
    const entry = await new Review({
        title: input.title,
        checkout: input.checkout,
        workingDirectory: workingDirectory(ctx),
        workspacePath: session?.workspacePath,
    }).start();
    if (input.files?.length) {
        await entry.run((r) => r.load({ files: input.files }, workingDirectory(ctx))).catch((error) => {
            entry.error = error.message;
        });
    }
    return entry;
}

const actionHandlers = {
    load: async (ctx) => (await review(ctx)).run((r) => r.load(ctx.input, workingDirectory(ctx))),
    diff: async (ctx) => (await review(ctx)).run((r) => r.diffScene(ctx.input, workingDirectory(ctx))),
    section: async (ctx) => (await review(ctx)).run((r) => r.setSection(ctx.input ?? {})),
    screenshot: async (ctx) => (await review(ctx)).run((r) => r.screenshot(ctx.input ?? {}, workingDirectory(ctx))),
    measure: async (ctx) => (await review(ctx)).run((r) => r.measure(ctx.input, "agent")),
    annotate: async (ctx) => (await review(ctx)).run((r) => r.annotate(ctx.input, "agent")),
    list_findings: async (ctx) => (await review(ctx)).run((r) => r.listFindings(ctx.input)),
    save_review: async (ctx) => (await review(ctx)).run((r) => r.saveReview(ctx.input, workingDirectory(ctx))),
    status: async (ctx) => (await review(ctx)).run((r) => r.status()),
};

const [declaration] = manifest.canvases;

session = await joinSession({
    canvases: {
        definitions: [
            createCanvas({
                ...declaration,
                actions: declaration.actions.map((action) => {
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
