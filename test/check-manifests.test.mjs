// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { cpSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkRepo } from "../scripts/check-manifests.mjs";
import { tempDir } from "./support/fixtures.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const readJson = (dir, rel) => JSON.parse(readFileSync(path.join(dir, rel), "utf8"));

test("repository passes the manifest and hygiene checks", () => {
    assert.deepEqual(checkRepo(root), []);
});

test("canvas icons must be regular files at direct paths", (t) => {
    const copy = tempDir(t);
    for (const name of ["plugin.json", "LICENSE", "assets", "skills", "com.github.copilot"]) {
        cpSync(path.join(root, name), path.join(copy, name), { recursive: true });
    }
    const dir = "com.github.copilot/extensions/print-review";
    const rel = `${dir}/extension.json`;
    const manifest = readJson(copy, rel);
    const checkIcon = (icon) => {
        manifest.canvases[0].icon = icon;
        writeFileSync(path.join(copy, rel), JSON.stringify(manifest));
        return checkRepo(copy, { files: [] }).join("\n");
    };
    symlinkSync("icon.png", path.join(copy, dir, "assets", "alias.png"));
    assert.match(checkIcon("assets/alias.png"), /icon path must not use symlinks/);
    assert.match(checkIcon("assets"), /icon must be a regular file/);
    assert.equal(checkIcon("assets/icon.png"), "");
});

test("flags open plugin keys, deprecated version and leaked paths", (t) => {
    const copy = tempDir(t);
    for (const name of ["plugin.json", "LICENSE", "assets", "skills", "com.github.copilot"]) {
        cpSync(path.join(root, name), path.join(copy, name), { recursive: true });
    }
    writeFileSync(path.join(copy, "plugin.json"), JSON.stringify({ ...readJson(copy, "plugin.json"), skills: "skills/" }));
    const extRel = "com.github.copilot/extensions/print-review/extension.json";
    writeFileSync(path.join(copy, extRel), JSON.stringify({ ...readJson(copy, extRel), version: 1 }));
    writeFileSync(path.join(copy, "notes.md"), `see /${"Users"}/someone/thing\n`);
    writeFileSync(path.join(copy, "tool.mjs"), "export {};\n");
    const errors = checkRepo(copy, { files: ["notes.md", "tool.mjs"] }).join("\n");
    assert.match(errors, /plugin\.json: unknown field "skills"/);
    assert.match(errors, /"version" is deprecated/);
    assert.match(errors, /notes\.md: contains an absolute home path/);
    assert.match(errors, /tool\.mjs: missing the SPDX/);
});

test("the marketplace entry must match plugin.json", (t) => {
    const copy = tempDir(t);
    for (const name of ["plugin.json", "LICENSE", "assets", "skills", "com.github.copilot", ".github"]) {
        cpSync(path.join(root, name), path.join(copy, name), { recursive: true });
    }
    const rel = ".github/plugin/marketplace.json";
    const catalog = readJson(copy, rel);
    catalog.plugins[0].version = "9.9.9";
    catalog.plugins[0].license = "AGPL-3.0-or-later";
    writeFileSync(path.join(copy, rel), JSON.stringify(catalog));
    const errors = checkRepo(copy, { files: [] }).join("\n");
    assert.match(errors, /marketplace\.json: version 9\.9\.9 does not match/);
    assert.match(errors, /marketplace\.json: license does not match/);
});

test("first-party license text, manifest and SPDX headers must agree on MIT", (t) => {
    const copy = tempDir(t);
    for (const name of ["plugin.json", "LICENSE", "assets", "skills", "com.github.copilot"]) {
        cpSync(path.join(root, name), path.join(copy, name), { recursive: true });
    }
    writeFileSync(path.join(copy, "plugin.json"), JSON.stringify({ ...readJson(copy, "plugin.json"), license: "AGPL-3.0-or-later" }));
    writeFileSync(path.join(copy, "LICENSE"), "MIT License\n");
    writeFileSync(path.join(copy, "legacy.mjs"), "// SPDX-License-Identifier: AGPL-3.0-or-later\nexport {};\n");
    const errors = checkRepo(copy, { files: ["legacy.mjs"] }).join("\n");
    assert.match(errors, /plugin\.json: license must be MIT/);
    assert.match(errors, /LICENSE: expected the MIT license text/);
    assert.match(errors, /legacy\.mjs: missing the SPDX/);
});
