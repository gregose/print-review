// SPDX-License-Identifier: AGPL-3.0-or-later
// The runtime compares the registered canvas with its extension.json entry; any
// difference fails the first open. Check the entry point spreads it unchanged.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { joined } from "./support/sdk-stub.mjs";

const base = new URL("../com.github.copilot/extensions/print-review/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("extension.json", base), "utf8"));

test("registered canvas equals the manifest entry plus handlers", async () => {
    await import(new URL("extension.mjs", base));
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
