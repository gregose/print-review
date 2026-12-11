#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Reads the source mirror's release JSON on stdin and checks it against pins.json, for example:
//   gh api repos/OWNER/REPO/releases/tags/TAG | node engine/scripts/check-source-mirror.mjs
// It downloads nothing; GitHub computes each asset's sha256 digest on upload.

import { checkSourceMirror, pins } from "../lib/vendor.mjs";

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const release = JSON.parse(Buffer.concat(chunks).toString("utf8"));
if (release.tag_name !== pins.engine.sourceMirror.tag) throw new Error(`source mirror: tag ${release.tag_name}, pinned ${pins.engine.sourceMirror.tag}`);
for (const name of checkSourceMirror(release)) process.stdout.write(`ok ${name}\n`);
