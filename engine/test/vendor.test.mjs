// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { pins, vendorDir, verifyVendor } from "../lib/vendor.mjs";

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
