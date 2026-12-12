// SPDX-License-Identifier: AGPL-3.0-or-later
// Loaded before the viewer module so the extension hears about a page that starts but fails early
// (module load errors, WebGL creation, uncaught errors). Reports are bounded and carry no page content.
(() => {
    let sent = 0;
    const report = (body) => {
        if (sent++ >= 20) return;
        fetch("client", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => undefined);
    };
    window.printReviewReport = report;

    let webgl2 = false;
    try {
        webgl2 = Boolean(document.createElement("canvas").getContext("webgl2"));
    } catch {
        webgl2 = false;
    }
    report({ kind: "boot", webgl2, visibility: document.visibilityState });

    window.addEventListener("error", (event) => {
        const target = event.target;
        const message = target && target !== window && (target.src || target.href)
            ? `failed to load ${String(target.src || target.href).split("/").pop()}`
            : event.message || "script error";
        report({ kind: "error", message });
    }, true);
    window.addEventListener("unhandledrejection", (event) => {
        report({ kind: "error", message: String(event.reason?.message ?? event.reason ?? "unhandled rejection") });
    });
    setTimeout(() => {
        if (!window.printReviewReady) report({ kind: "error", message: "the viewer did not start within 15 s" });
    }, 15000);
})();
