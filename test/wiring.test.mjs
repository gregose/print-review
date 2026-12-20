// SPDX-License-Identifier: MIT
// The runtime compares the registered canvas with its extension.json entry; any
// difference fails the first open. Check the entry point spreads it unchanged.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { joined } from "./support/sdk-stub.mjs";
import { binaryStl, boxTriangles, tempDir } from "./support/fixtures.mjs";
import { fakeApp, FIXTURE_PROFILES, writeProfiles } from "./support/orca-fixtures.mjs";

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

test("list_presets and list_profiles discover the same compatible installed choices", async (t) => {
    const { actions } = await registered();
    const current = actions.find((a) => a.name === "list_presets");
    const alias = actions.find((a) => a.name === "list_profiles");
    assert.deepEqual(current.inputSchema, alias.inputSchema);
    assert.equal(current.handler, alias.handler);
    const { ENGINES } = await import(new URL("lib/slicing.mjs", base));
    const { engine } = fakeApp(tempDir(t));
    t.mock.method(ENGINES.orca, "detect", async () => engine);
    const input = { type: "process", machine: "Acme One 0.4 nozzle" };
    const result = await current.handler({ input });
    assert.deepEqual(result.presets.map((p) => p.name), ["0.20mm Acme"]);
    assert.deepEqual(await alias.handler({ input }), result);
});

test("saving a filament requires a loaded, unchanged model and a matching placement", async (t) => {
    const { open, onClose, actions } = await registered();
    const root = tempDir(t);
    const { engine } = fakeApp(root);
    const presets = structuredClone(FIXTURE_PROFILES);
    presets.Acme.filament[0].config.fan_min_speed = "70";
    writeProfiles(engine.profilesDir, presets);
    const { ENGINES } = await import(new URL("lib/slicing.mjs", base));
    t.mock.method(ENGINES.orca, "detect", async () => engine);
    const model = path.join(root, "model.stl");
    writeFileSync(model, binaryStl(boxTriangles()));
    const ctx = (input) => ({ instanceId: "preset", input, session: { workspacePath: root }, workingDirectory: root });
    const act = (name, input) => actions.find((a) => a.name === name).handler(ctx(input));
    await open(ctx({ files: [model] }));
    t.after(() => onClose(ctx({})));
    const [{ id: version }] = (await act("status", {})).versions;
    const { storeId } = await act("list_presets", { type: "filament" });
    const save = (extra) => act("save_filament_preset", { op: "create", source: "Acme PLA", storeId, name: "Derived",
        settings: { fan_min_speed: 55 }, machine: "Acme One 0.4 nozzle", version, ...extra });
    await assert.rejects(save({ version: undefined }), { code: "invalid_input" });
    await assert.rejects(save({ version: "another" }), { code: "not_found" });
    await assert.rejects(save({ placementId: "another" }), /Placement/);
    writeFileSync(model, binaryStl(boxTriangles([1, 1, 1])));
    await assert.rejects(save({}), { code: "model_changed" });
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

test("inspect_settings and compare_slices run through the registered handlers", async () => {
    const { mkdtempSync, rmSync, existsSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const { open, onClose, actions } = await registered();
    const workspace = mkdtempSync(path.join(os.tmpdir(), "wiring-evidence-"));
    const checkout = fileURLToPath(new URL("..", import.meta.url));
    const ctx = (input) => ({ instanceId: "evidence", input, session: { workspacePath: workspace }, workingDirectory: checkout });
    try {
        await open(ctx({}));
        const handler = (name) => actions.find((a) => a.name === name).handler;
        const settings = await handler("inspect_settings")(ctx({ sliceDir: "fixtures/slices/mk4s-cube-10mm-walls4-infill30" }));
        assert.equal(settings.effective.groups.layers.wall_loops.source, "override");
        assert.ok(existsSync(path.join(workspace, settings.report.path)));
        const compared = await handler("compare_slices")(ctx({
            baseline: { sliceDir: "fixtures/slices/mk4s-cube-10mm" },
            candidate: { sliceDir: "fixtures/slices/mk4s-cube-10mm-walls4-infill30" },
        }));
        assert.equal(compared.comparability.kind, "controlled settings comparison");
        assert.ok(JSON.stringify(compared).length < 64 * 1024, "the returned result stays bounded");
        const status = await handler("status")(ctx({}));
        assert.equal(status.layers.length, 0, "reading slices does not change the scene");
    } finally {
        await onClose(ctx({}));
        rmSync(workspace, { recursive: true, force: true });
    }
});
