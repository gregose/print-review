// SPDX-License-Identifier: AGPL-3.0-or-later
// The runtime compares the registered canvas with its extension.json entry; any
// difference fails the first open. Check the entry point spreads it unchanged.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { joined } from "./support/sdk-stub.mjs";

// Registered here too so a plain `node --test` resolves the app-provided SDK import.
await import("./support/register.mjs");

const base = new URL("../com.github.copilot/extensions/print-review/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("extension.json", base), "utf8"));

async function registered() {
    await import(new URL("extension.mjs", base));
    return joined[0].canvases.definitions[0];
}

test("registered canvas equals the manifest entry plus handlers", async () => {
    await registered();
    assert.equal(joined.length, 1);
    const [canvas] = joined[0].canvases.definitions;
    const { open, onClose, actions, ...rest } = canvas;
    const { actions: declaredActions, ...declared } = manifest.canvases[0];
    assert.equal(typeof open, "function");
    assert.equal(typeof onClose, "function");
    assert.deepEqual(rest, declared);
    assert.deepEqual(actions.map(({ handler, ...a }) => a), declaredActions);
    for (const action of actions) assert.equal(typeof action.handler, "function", action.name);
    assert.deepEqual(Object.keys(joined[0]), ["canvases"]);
});

test("overlapping opens for one instance share a single server", async () => {
    const { open, onClose } = await registered();
    const ctx = { instanceId: "race", input: {} };
    const [a, b] = await Promise.all([open(ctx), open(ctx)]);
    assert.equal(a.url, b.url);
    await onClose(ctx);
    await assert.rejects(fetch(a.url));
});

test("onClose during start-up closes the server once it has started", async () => {
    const { open, onClose, actions } = await registered();
    const ctx = { instanceId: "early-close", input: {} };
    const opening = open(ctx);
    await onClose(ctx);
    const { url } = await opening;
    await assert.rejects(fetch(url));
    const status = actions.find((a) => a.name === "status");
    await assert.rejects(status.handler(ctx), { code: "instance_unknown" });
});
