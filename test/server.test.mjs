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
    assert.deepEqual(JSON.parse(coded.body), { error: "No mesh to snap to", code: "scene_empty" });
    assert.deepEqual(JSON.parse((await call(server, { method: "POST", path, body: '{"boom":true}' })).body), { error: "Bad request" });
});

test("screenshot needs an attached view", async (t) => {
    const server = await started(t);
    await assert.rejects(server.requestScreenshot({}, 1000), { code: "view_not_attached" });
});

function stream(server, view) {
    return new Promise((resolve, reject) => {
        const messages = [];
        const req = request({ host: "127.0.0.1", port: server.port, path: `/${server.token}/events${view ? `?view=${view}` : ""}` }, (res) => {
            let buffer = "";
            res.on("data", (chunk) => {
                buffer += chunk;
                let end;
                while ((end = buffer.indexOf("\n\n")) >= 0) {
                    const line = buffer.slice(0, end);
                    buffer = buffer.slice(end + 2);
                    if (line.startsWith("data: ")) messages.push(JSON.parse(line.slice(6)));
                }
            });
            resolve({ messages, close: () => req.destroy() });
        });
        req.on("error", (error) => (error.code === "ECONNRESET" ? undefined : reject(error)));
        req.end();
    });
}

const until = async (check) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(check());
};

test("only the most recently connected view renders a screenshot", async (t) => {
    const server = await started(t);
    const first = await stream(server);
    const second = await stream(server);
    t.after(() => {
        first.close();
        second.close();
    });
    await until(() => server.attachedViews === 2);
    const pending = server.requestScreenshot({ preset: "top" }, 5000);
    await until(() => second.messages.some((m) => m.type === "screenshot"));
    const shot = second.messages.find((m) => m.type === "screenshot");
    assert.equal(shot.preset, "top");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await call(server, { method: "POST", path: `/${server.token}/shot/${shot.id}`, headers: { "Content-Type": "image/png" }, body: png });
    const result = await pending;
    assert.deepEqual(result.png, png);
    assert.equal(result.view.attachedViews, 2);
    assert.equal(first.messages.filter((m) => m.type === "screenshot").length, 0, "other views get no request");

    const detached = server.requestScreenshot({}, 5000);
    await until(() => second.messages.filter((m) => m.type === "screenshot").length === 2);
    second.close();
    await assert.rejects(detached, { code: "view_detached" });
});

test("a screenshot renders from the view a person used most recently, not the newest one", async (t) => {
    const server = await started(t);
    const used = await stream(server, "viewA");
    const newer = await stream(server, "viewB");
    t.after(() => {
        used.close();
        newer.close();
    });
    await until(() => server.attachedViews === 2);
    const post = (route, body) => call(server, { method: "POST", path: `/${server.token}/${route}`,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const count = (s) => s.messages.filter((m) => m.type === "screenshot").length;
    const shoot = async (expected, other) => {
        const otherBefore = count(other);
        const before = count(expected);
        const pending = server.requestScreenshot({}, 5000);
        await until(() => count(expected) === before + 1);
        const shot = expected.messages.filter((m) => m.type === "screenshot").at(-1);
        await call(server, { method: "POST", path: `/${server.token}/shot/${shot.id}`, headers: { "Content-Type": "image/png" }, body: png });
        const result = await pending;
        assert.equal(count(other), otherBefore, "the other view gets no request");
        return result;
    };

    // A toolbar move in the older view makes it the current view.
    await post("ui", { kind: "camera", preset: "left", view: "viewA" });
    assert.equal((await shoot(used, newer)).view.rendered, "view most recently used by a person");
    // An orbit or zoom in the newer view moves the choice there.
    await post("client", { kind: "used", view: "viewB" });
    await shoot(newer, used);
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
