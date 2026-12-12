// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { request } from "node:http";
import test from "node:test";
// Registered here too so a plain `node --test` resolves the app-provided SDK import.
await import("./support/register.mjs");
const { InstanceServer } = await import("../com.github.copilot/extensions/print-review/lib/server.mjs");

function call(server, { method = "GET", path = "/", headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: server.port, method, path, headers }, (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on("error", reject);
        req.end(body);
    });
}

async function started(t, onUi = () => {}) {
    const server = await new InstanceServer(() => ({ layers: [] }), onUi).start();
    t.after(() => server.close());
    return server;
}

test("binds to loopback under an unguessable token", async (t) => {
    const server = await started(t);
    assert.match(server.url, new RegExp(`^http://127\\.0\\.0\\.1:${server.port}/[A-Za-z0-9_-]{32}/$`));
    assert.equal((await call(server, { path: "/" })).status, 404);
    assert.equal((await call(server, { path: "/wrongtoken/" })).status, 404);
    assert.equal((await call(server, { path: `/${server.token}/`, headers: { Host: "evil.example" } })).status, 403);
});

test("serves the page with a strict CSP and only bundled assets", async (t) => {
    const server = await started(t);
    const page = await call(server, { path: `/${server.token}/` });
    assert.equal(page.status, 200);
    const csp = page.headers["content-security-policy"];
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/);
    assert.equal(page.headers["x-content-type-options"], "nosniff");
    assert.equal((await call(server, { path: `/${server.token}/viewer.js` })).status, 200);
    assert.equal((await call(server, { path: `/${server.token}/../extension.mjs` })).status, 404);
    assert.equal((await call(server, { path: `/${server.token}/lib/server.mjs` })).status, 404);
});

test("serves registered meshes by opaque id", async (t) => {
    const server = await started(t);
    const id = server.registerMesh(new Float32Array([1, 2, 3]));
    const mesh = await call(server, { path: `/${server.token}/mesh/${id}` });
    assert.equal(mesh.status, 200);
    assert.deepEqual(Array.from(new Float32Array(mesh.body.buffer, mesh.body.byteOffset, 3)), [1, 2, 3]);
    server.unregisterMesh(id);
    assert.equal((await call(server, { path: `/${server.token}/mesh/${id}` })).status, 404);
});

test("accepts UI posts from its own origin only", async (t) => {
    const received = [];
    const server = await started(t, (m) => {
        received.push(m);
    });
    const path = `/${server.token}/ui`;
    const foreign = await call(server, { method: "POST", path, headers: { Origin: "http://evil.example" }, body: "{}" });
    assert.equal(foreign.status, 403);
    const ok = await call(server, { method: "POST", path, headers: { Origin: `http://127.0.0.1:${server.port}` }, body: '{"axis":"z"}' });
    assert.equal(ok.status, 204);
    assert.equal((await call(server, { method: "POST", path, body: "not json" })).status, 400);
    assert.deepEqual(received, [{ axis: "z" }]);
});

test("UI posts return handler results and coded errors as JSON", async (t) => {
    const server = await started(t, async (m) => {
        if (m.fail) throw Object.assign(new Error("No mesh to snap to"), { code: "scene_empty" });
        if (m.boom) throw new Error("internal detail");
        return { id: "m-1" };
    });
    const path = `/${server.token}/ui`;
    const ok = await call(server, { method: "POST", path, body: "{}" });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body), { id: "m-1" });
    const coded = await call(server, { method: "POST", path, body: '{"fail":true}' });
    assert.equal(coded.status, 400);
    assert.deepEqual(JSON.parse(coded.body), { error: "No mesh to snap to" });
    assert.deepEqual(JSON.parse((await call(server, { method: "POST", path, body: '{"boom":true}' })).body), { error: "Bad request" });
});

test("screenshot needs an attached view", async (t) => {
    const server = await started(t);
    await assert.rejects(server.requestScreenshot({}, 1000), { code: "view_not_attached" });
});

test("a listen failure rejects start with a CanvasError instead of crashing", async () => {
    const server = new InstanceServer(() => ({ layers: [] }), () => {});
    server.server.listen = function () {
        process.nextTick(() => this.emit("error", Object.assign(new Error("bind failed"), { code: "EADDRNOTAVAIL" })));
        return this;
    };
    await assert.rejects(server.start(), { code: "server_start_failed", message: /EADDRNOTAVAIL/ });
    assert.equal(server.heartbeat, undefined);
});
