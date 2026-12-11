// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { checkSourceMirror, pins, vendorDir, verifyVendor } from "../lib/vendor.mjs";

test("the committed vendor tree matches SHA256SUMS and the pins", () => {
    const { files } = verifyVendor();
    assert.ok(files > 0);
});

test("verifyVendor rejects an unlisted, a missing or a modified file", (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "engine-vendor-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    cpSync(vendorDir, dir, { recursive: true });
    const notice = path.join(dir, pins.engine.dir, "NOTICE");

    writeFileSync(path.join(dir, "extra.wasm"), "x");
    assert.throws(() => verifyVendor(dir), /not in SHA256SUMS: extra\.wasm/);
    rmSync(path.join(dir, "extra.wasm"));

    appendFileSync(notice, "\n");
    assert.throws(() => verifyVendor(dir), /NOTICE does not match its sha256/);

    rmSync(notice);
    assert.throws(() => verifyVendor(dir), /NOTICE is missing/);
});

test("checkSourceMirror accepts the pinned assets and rejects a missing, resized or different one", () => {
    const assets = () => Object.entries(pins.engine.source).map(([name, s]) => ({ name, size: s.bytes, digest: `sha256:${s.sha256}` }));
    assert.equal(checkSourceMirror({ assets: assets() }).length, Object.keys(pins.engine.source).length);
    assert.throws(() => checkSourceMirror({ assets: assets().slice(1) }), /missing/);
    const resized = assets(); resized[0].size += 1;
    assert.throws(() => checkSourceMirror({ assets: resized }), /bytes/);
    const changed = assets(); changed[0].digest = `sha256:${"0".repeat(64)}`;
    assert.throws(() => checkSourceMirror({ assets: changed }), /digest/);
});
