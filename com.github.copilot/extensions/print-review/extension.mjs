// SPDX-License-Identifier: AGPL-3.0-or-later
// Extension: print-review
// Canvas where agents and humans review 3D models and how they will print: 3D viewer,
// optional baseline-vs-new diff overlay, section slider and agent screenshots. Declarations live in extension.json;
// this file binds handlers. The scene logic is in lib/.

import manifest from "./extension.json" with { type: "json" };
import { joinSession, createCanvas, CanvasError } from "@microsoft/copilot-sdk/extension";
import { Review } from "./lib/scene.mjs";

const reviews = new Map();

function review(ctx) {
    const entry = reviews.get(ctx.instanceId);
    if (!entry) throw new CanvasError("instance_unknown", "This canvas instance is not open; open it again");
    return entry;
}

const workingDirectory = (ctx) => ctx.session?.workingDirectory;

const actionHandlers = {
    load: (ctx) => review(ctx).run((r) => r.load(ctx.input, workingDirectory(ctx))),
    diff: (ctx) => review(ctx).run((r) => r.diffScene(ctx.input, workingDirectory(ctx))),
    section: (ctx) => review(ctx).run((r) => r.setSection(ctx.input ?? {})),
    screenshot: (ctx) => review(ctx).run((r) => r.screenshot(ctx.input ?? {}, workingDirectory(ctx))),
    status: (ctx) => review(ctx).run((r) => r.status()),
};

const [declaration] = manifest.canvases;

await joinSession({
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
                    const input = ctx.input ?? {};
                    let entry = reviews.get(ctx.instanceId);
                    if (!entry) {
                        entry = await new Review({
                            title: input.title,
                            checkout: input.checkout,
                            workingDirectory: workingDirectory(ctx),
                        }).start();
                        reviews.set(ctx.instanceId, entry);
                        if (input.files?.length) {
                            await entry.run((r) => r.load({ files: input.files }, workingDirectory(ctx))).catch((error) => {
                                entry.error = error.message;
                            });
                        }
                    }
                    return { title: entry.title, url: entry.server.url, status: entry.statusText() };
                },
                onClose: async (ctx) => {
                    const entry = reviews.get(ctx.instanceId);
                    if (entry) {
                        reviews.delete(ctx.instanceId);
                        await entry.close();
                    }
                },
            }),
        ],
    },
});
