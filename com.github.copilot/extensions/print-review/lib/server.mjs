// SPDX-License-Identifier: MIT
// Per-instance loopback HTTP server. Every URL lives under an unguessable token;
// only bundled assets and meshes registered by open/actions (by opaque ID) are served.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { CanvasError } from "@microsoft/copilot-sdk/extension";

const root = fileURLToPath(new URL("..", import.meta.url));
const ASSETS = {
    "boot.js": ["web/boot.js", "text/javascript; charset=utf-8"],
    "viewer.js": ["web/viewer.js", "text/javascript; charset=utf-8"],
    "review.js": ["web/review.js", "text/javascript; charset=utf-8"],
    "panel.js": ["web/panel.js", "text/javascript; charset=utf-8"],
    "comparison.js": ["web/comparison.js", "text/javascript; charset=utf-8"],
    "grip.js": ["web/grip.js", "text/javascript; charset=utf-8"],
    "overlay.js": ["web/overlay.js", "text/javascript; charset=utf-8"],
    "translucent.js": ["web/translucent.js", "text/javascript; charset=utf-8"],
    "review.css": ["web/review.css", "text/css; charset=utf-8"],
    "beads.js": ["web/beads.js", "text/javascript; charset=utf-8"],
    "style.css": ["web/style.css", "text/css; charset=utf-8"],
    "vendor/three/three.core.min.js": ["vendor/three/three.core.min.js", "text/javascript; charset=utf-8"],
    "vendor/three/three.module.min.js": ["vendor/three/three.module.min.js", "text/javascript; charset=utf-8"],
    "vendor/three/OrbitControls.js": ["vendor/three/OrbitControls.js", "text/javascript; charset=utf-8"],
};
const assetCache = new Map();
const MAX_POST_BYTES = 64 * 1024 * 1024;
const MAX_CLIENT_ERRORS = 5;

function asset(name) {
    if (!assetCache.has(name)) assetCache.set(name, readFileSync(root + ASSETS[name][0]));
    return assetCache.get(name);
}

let indexHtml;
let contentSecurityPolicy;
function indexPage() {
    if (!indexHtml) {
        indexHtml = readFileSync(root + "web/index.html", "utf8");
        const importMap = /<script type="importmap">([\s\S]*?)<\/script>/.exec(indexHtml)[1];
        const hash = createHash("sha256").update(importMap).digest("base64");
        contentSecurityPolicy = [
            "default-src 'none'",
            `script-src 'self' 'sha256-${hash}'`,
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:",
            "connect-src 'self'",
            "base-uri 'none'",
            "form-action 'none'",
        ].join("; ");
    }
    return indexHtml;
}

export const newId = (bytes = 12) => randomBytes(bytes).toString("base64url");

export class InstanceServer {
    constructor(getState, onUi) {
        this.getState = getState;
        this.onUi = onUi;
        this.token = newId(24);
        this.meshes = new Map();
        this.toolpaths = new Map(); // id -> (layer index) => Float32Array | null
        this.clients = new Set();
        this.pending = new Map();
        this.connectedAt = new WeakMap();
        // Which view each event stream belongs to, and the order in which views were last used by a person
        // (a panel control or an orbit/zoom), so "the current view" is a deterministic choice.
        this.viewOf = new WeakMap();
        this.lastUsed = new Map();
        this.useCounter = 0;
        this.clientReport = null;
        // What the host's view has done so far, to tell "never navigated" from "loaded but failed".
        this.page = { requests: 0, lastRequestAt: null, viewerScriptRequests: 0, bootAt: null, boot: null, readyAt: null,
            streamsOpened: 0, lastStreamOpenedAt: null, lastStreamClosedAt: null, errors: [] };
        this.server = createServer((req, res) => this.handle(req, res).catch(() => {
            if (!res.headersSent) this.send(res, 500, "text/plain", "Internal error");
            else res.destroy();
        }));
    }

    async start() {
        this.startedAt = new Date().toISOString();
        try {
            await new Promise((resolve, reject) => {
                this.server.once("error", reject);
                this.server.listen(0, "127.0.0.1", () => {
                    this.server.off("error", reject);
                    resolve();
                });
            });
        } catch (error) {
            throw new CanvasError("server_start_failed",
                `Could not start the loopback server: ${error.code ?? error.message}`);
        }
        this.port = this.server.address().port;
        this.url = `http://127.0.0.1:${this.port}/${this.token}/`;
        this.heartbeat = setInterval(() => {
            for (const res of this.clients) res.write(": keep-alive\n\n");
        }, 20000);
        return this;
    }

    async close() {
        clearInterval(this.heartbeat);
        for (const res of this.clients) res.end();
        this.clients.clear();
        for (const { reject, timer } of this.pending.values()) {
            clearTimeout(timer);
            reject(new CanvasError("canvas_closed", "The canvas was closed"));
        }
        this.pending.clear();
        await new Promise((resolve) => this.server.close(() => resolve()));
    }

    registerMesh(positions) {
        const id = newId();
        this.meshes.set(id, positions);
        return id;
    }

    unregisterMesh(id) {
        this.meshes.delete(id);
    }

    // A slice's modifier volume lives and goes with its toolpath, at mesh/<id>-mask.
    registerToolpath(id, packLayer, outline) {
        this.toolpaths.set(id, packLayer);
        if (outline) this.meshes.set(`${id}-mask`, outline);
    }

    unregisterToolpath(id) {
        this.toolpaths.delete(id);
        this.meshes.delete(`${id}-mask`);
    }

    broadcast(message) {
        const data = `data: ${JSON.stringify(message)}\n\n`;
        for (const res of this.clients) res.write(data);
    }

    get attachedViews() {
        return this.clients.size;
    }

    // Live renderer readiness. Only an open event stream counts as attached; earlier reports are history.
    renderer() {
        const p = this.page;
        const fatal = p.errors.findLast((e) => e.fatal !== false);
        let state;
        let diagnosis;
        if (this.clients.size > 0) {
            state = "attached";
            diagnosis = "A view is connected and can render.";
            // An error reported after the latest viewer start means a connected view is degraded.
            const last = p.errors.at(-1);
            if (last && p.readyAt && last.at >= p.readyAt) diagnosis += ` A view reported an error since it started: ${last.message}`;
        } else if (p.requests === 0) {
            state = "never_loaded";
            diagnosis = "The host has not requested this panel's page, so no view exists. The panel is registered but not mounted; open or focus it in the app.";
        } else if (fatal && (!p.readyAt || fatal.at >= p.readyAt)) {
            state = "failed";
            diagnosis = `The page loaded but the viewer failed: ${fatal.message}`;
        } else if (!p.streamsOpened) {
            state = "loaded_not_connected";
            diagnosis = p.bootAt
                ? "The page started but the viewer never connected its event stream."
                : "The page was requested but its scripts never reported starting.";
        } else {
            state = "detached";
            diagnosis = "A view was connected earlier but is not now (panel hidden, closed or reloading).";
        }
        return {
            state,
            since: { never_loaded: this.startedAt, loaded_not_connected: p.lastRequestAt, failed: fatal?.at,
                attached: p.lastStreamOpenedAt, detached: p.lastStreamClosedAt }[state],
            attachedAt: p.lastStreamOpenedAt,
            failedAt: fatal?.at ?? null,
            ready: state === "attached",
            attachedViews: this.clients.size,
            diagnosis,
            page: { ...p, errors: [...p.errors] },
            lastClientReport: this.clientReport,
        };
    }

    markUsed(viewId) {
        if (typeof viewId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(viewId)) this.lastUsed.set(viewId, ++this.useCounter);
    }

    // The view a capture renders from: the attached view a person used most recently, else the most
    // recently connected one.
    renderingView() {
        let best = null;
        let bestUse = 0;
        for (const res of this.clients) {
            const use = this.lastUsed.get(this.viewOf.get(res)) ?? 0;
            if (use > bestUse) {
                best = res;
                bestUse = use;
            }
        }
        if (best) return { res: best, rendered: "view most recently used by a person" };
        return { res: [...this.clients].at(-1), rendered: "most recently connected view (no view has been used yet)" };
    }

    // Exactly one view renders a screenshot (see renderingView). Other views get nothing, so a capture
    // can't touch what they show. Resolves to { png, view } describing the view used.
    requestScreenshot(request, timeoutMs) {
        if (this.clients.size === 0) {
            const { state, diagnosis } = this.renderer();
            return Promise.reject(new CanvasError("view_not_attached",
                `No canvas view is attached (${state}), so nothing can be rendered. ${diagnosis}`));
        }
        const { res, rendered } = this.renderingView();
        const view = { rendered, connectedAt: this.connectedAt.get(res) ?? null, attachedViews: this.clients.size };
        const id = newId();
        const result = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new CanvasError("screenshot_timeout",
                    `The view did not return a screenshot within ${timeoutMs} ms (it may be hidden or still loading meshes).`));
            }, timeoutMs);
            this.pending.set(id, { resolve: (png) => resolve({ png, view }), reject, timer, res });
        });
        res.write(`data: ${JSON.stringify({ type: "screenshot", id, ...request })}\n\n`);
        return result;
    }

    send(res, status, type, body, extra = {}) {
        res.writeHead(status, {
            "Content-Type": type,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            ...extra,
        });
        res.end(body);
    }

    validHost(req) {
        const host = req.headers.host;
        return host === `127.0.0.1:${this.port}` || host === `localhost:${this.port}`;
    }

    validOrigin(req) {
        const origin = req.headers.origin;
        return origin === undefined || origin === `http://127.0.0.1:${this.port}` || origin === `http://localhost:${this.port}`;
    }

    tokenMatches(candidate) {
        const a = Buffer.from(candidate);
        const b = Buffer.from(this.token);
        return a.length === b.length && timingSafeEqual(a, b);
    }

    async readBody(req) {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
            size += chunk.length;
            if (size > MAX_POST_BYTES) throw new Error("Body too large");
            chunks.push(chunk);
        }
        return Buffer.concat(chunks);
    }

    async handle(req, res) {
        if (!this.validHost(req)) return this.send(res, 403, "text/plain", "Forbidden");
        const { pathname, searchParams } = new URL(req.url, "http://127.0.0.1");
        const match = /^\/([A-Za-z0-9_-]+)(\/.*)?$/.exec(pathname);
        if (!match || !this.tokenMatches(match[1])) return this.send(res, 404, "text/plain", "Not found");
        const route = match[2] ?? "";
        if (req.method === "GET") return this.handleGet(req, res, route, searchParams);
        if (req.method === "POST") {
            if (!this.validOrigin(req)) return this.send(res, 403, "text/plain", "Forbidden");
            return this.handlePost(req, res, route);
        }
        return this.send(res, 405, "text/plain", "Method not allowed", { Allow: "GET, POST" });
    }

    handleGet(req, res, route, query) {
        if (route === "") return this.send(res, 308, "text/plain", "", { Location: `/${this.token}/` });
        if (route === "/") {
            this.page.requests++;
            this.page.lastRequestAt = new Date().toISOString();
            const html = indexPage();
            return this.send(res, 200, "text/html; charset=utf-8", html, { "Content-Security-Policy": contentSecurityPolicy });
        }
        if (route === "/state") return this.send(res, 200, "application/json", JSON.stringify(this.getState()));
        if (route === "/events") {
            res.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-store",
                Connection: "keep-alive",
                "X-Content-Type-Options": "nosniff",
            });
            res.write(`data: ${JSON.stringify({ type: "state", state: this.getState() })}\n\n`);
            this.clients.add(res);
            this.page.streamsOpened++;
            this.page.lastStreamOpenedAt = new Date().toISOString();
            this.page.readyAt = this.page.lastStreamOpenedAt;
            this.connectedAt.set(res, this.page.lastStreamOpenedAt);
            const viewId = query?.get("view");
            if (viewId && /^[A-Za-z0-9_-]{1,64}$/.test(viewId)) this.viewOf.set(res, viewId);
            req.on("close", () => {
                this.clients.delete(res);
                this.page.lastStreamClosedAt = new Date().toISOString();
                for (const [id, entry] of this.pending) {
                    if (entry.res !== res) continue;
                    this.pending.delete(id);
                    clearTimeout(entry.timer);
                    entry.reject(new CanvasError("view_detached", "The view rendering the screenshot disconnected before returning it."));
                }
            });
            return undefined;
        }
        const mesh = /^\/mesh\/([A-Za-z0-9_-]+)$/.exec(route);
        if (mesh) {
            const positions = this.meshes.get(mesh[1]);
            if (!positions) return this.send(res, 404, "text/plain", "Not found");
            const body = Buffer.from(positions.buffer, positions.byteOffset, positions.byteLength);
            return this.send(res, 200, "application/octet-stream", body, { "Content-Length": body.length });
        }
        const toolpath = /^\/toolpath\/([A-Za-z0-9_-]+)\/(\d{1,7})$/.exec(route);
        if (toolpath) {
            const packed = this.toolpaths.get(toolpath[1])?.(Number(toolpath[2]));
            if (!packed) return this.send(res, 404, "text/plain", "Not found");
            const body = Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength);
            return this.send(res, 200, "application/octet-stream", body, { "Content-Length": body.length });
        }
        const name = route.slice(1);
        if (name === "viewer.js") this.page.viewerScriptRequests++;
        if (Object.hasOwn(ASSETS, name)) return this.send(res, 200, ASSETS[name][1], asset(name));
        return this.send(res, 404, "text/plain", "Not found");
    }

    async handlePost(req, res, route) {
        const shot = /^\/shot\/([A-Za-z0-9_-]+)$/.exec(route);
        if (shot) {
            const entry = this.pending.get(shot[1]);
            if (!entry) return this.send(res, 404, "text/plain", "Not found");
            const body = await this.readBody(req);
            this.pending.delete(shot[1]);
            clearTimeout(entry.timer);
            if (req.headers["content-type"] === "image/png") {
                entry.resolve(body);
            } else {
                let message = "The view could not render the screenshot";
                try {
                    message = JSON.parse(body.toString("utf8")).error || message;
                } catch {
                    // Keep the generic message.
                }
                entry.reject(new CanvasError("screenshot_failed", String(message).slice(0, 500)));
            }
            return this.send(res, 204, "text/plain", "");
        }
        if (route === "/ui") {
            const body = await this.readBody(req);
            let result;
            try {
                const message = JSON.parse(body.toString("utf8"));
                this.markUsed(message?.view);
                result = await this.onUi(message);
            } catch (error) {
                // Measurement errors are useful to the user; anything else stays generic.
                const message = error?.code ? String(error.message).slice(0, 500) : "Bad request";
                const code = typeof error?.code === "string" ? { code: error.code } : {};
                return this.send(res, 400, "application/json", JSON.stringify({ error: message, ...code }));
            }
            if (result === undefined) return this.send(res, 204, "text/plain", "");
            return this.send(res, 200, "application/json", JSON.stringify(result));
        }
        if (route === "/client") {
            const body = await this.readBody(req);
            try {
                const report = JSON.parse(body.toString("utf8"));
                const at = new Date().toISOString();
                if (report?.kind === "boot") {
                    this.page.bootAt = at;
                    this.page.boot = { webgl2: report.webgl2 === true, visibility: String(report.visibility ?? "") };
                }
                else if (report?.kind === "ready") this.page.readyAt = at;
                else if (report?.kind === "used") this.markUsed(report.view);
                else if (report?.kind === "error") {
                    const entry = { at, message: String(report.message ?? "unknown error").slice(0, 300) };
                    if (report.fatal === false) entry.fatal = false;
                    this.page.errors.push(entry);
                    if (this.page.errors.length > MAX_CLIENT_ERRORS) this.page.errors.shift();
                } else this.clientReport = { ...report, receivedAt: at };
            } catch {
                return this.send(res, 400, "text/plain", "Bad request");
            }
            return this.send(res, 204, "text/plain", "");
        }
        return this.send(res, 404, "text/plain", "Not found");
    }
}
