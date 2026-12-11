# Development

## Repository layout

The repository follows the [Agent Plugins 1.0.0](https://agent-plugins.org/) layout. Copilot-specific
components live under the `com.github.copilot/` namespace folder, which is the only place the
client loads them from.

```
plugin.json                                 # closed-schema manifest, no component paths
LICENSE                                     # AGPL-3.0-or-later (whole repo)
assets/preview.png                          # plugin logo and preview (1280x720 canvas render)
skills/print-review/SKILL.md                # how agents use the canvas
com.github.copilot/extensions/print-review/
  extension.json                            # activation manifest: canvas, open input, actions
  extension.mjs                             # wiring only: spreads the manifest and adds handlers
  lib/stl.mjs                               # binary and ASCII STL parser, bounds, section stats
  lib/sources.mjs                           # paths, git refs, pinned baselines, diff report folders
  lib/scene.mjs                             # per-panel scene state and action logic
  lib/server.mjs                            # token-gated loopback server, SSE, screenshot round trip
  web/                                      # panel page, styled with the app theme tokens
  vendor/three/                             # three.js r185 (MIT), with its licence and checksums
scripts/check-manifests.mjs                 # zero-dependency manifest and hygiene checks
test/                                       # node --test suites; test/support stubs the SDK
.github/workflows/ci.yml                    # CI
```

There is no `package.json` and no build step. The app resolves the Copilot SDK import, and
three.js is vendored.

## Running the checks

```bash
node --import ./test/support/register.mjs --test "test/**/*.test.mjs"
node scripts/check-manifests.mjs
```

`test/support/register.mjs` maps `@microsoft/copilot-sdk/extension` to a small stub. This lets the
library modules and `extension.mjs` load outside the app. The wiring test imports `extension.mjs` and
asserts that the registered canvas equals the `extension.json` entry plus handlers, which is what the runtime
enforces on first open.

To try changes in the app, reinstall the plugin from your checkout (local installs are cached):

```bash
copilot plugin install /path/to/print-review
```

Then reload extensions. With nothing open, `extensions_manage inspect print-review` must report
`Status: dormant`. If it reports `running` before the first open, the runtime rejected `extension.json`
and fell back to an eager start.

Don't keep a `.github/extensions/print-review/` copy in a checkout while testing the plugin. A
project-scoped extension shadows the installed one.

## Canvas behaviour

- **Viewer:** binary and ASCII STLs, orbit, pan and zoom, fit, camera presets, and per-file info
  (format, triangles, bounds in mm, sha256).
- **Diff (optional):** the baseline is grey and translucent, added material is green and removed
  material is red.
- **Section:** a clipping plane with a filled cap and cut outline on X, Y or Z. Z is reported both
  in export coordinates and as height above the lowest loaded point, which is the print height for
  print-oriented STLs.
- **Agent actions:** `load`, `diff`, `section`, `screenshot` and `status`. The panel's own controls
  stay in sync with them. Actions on one panel run in the order they arrive.

Camera presets (`iso`, `top`, `bottom`, `front`, `back`, `left`, `right`) are slicer-style views in
export coordinates with Z up. `top` looks down −Z, `front` looks along +Y and `right` looks along −X.

### Sources

| Form | Meaning |
|---|---|
| `"models/part.stl"` | Checkout-relative path (must stay inside the checkout) or absolute path |
| `{ "path": "models/part.stl", "ref": "main" }` | Read-only `git cat-file` at a ref; refs starting with `-` are refused |
| `{ "path": "models/part.stl", "pinned": true, "manifest": "pins.json" }` | Baseline pinned in a manifest (default `stl-baseline.json`), read at its commit and sha256-checked |

A pin manifest looks like `{"commit": "<sha>", "sha256": {"models/part.stl": "<hex>"}}`.

The checkout defaults to the session working directory. Pass `checkout` (absolute) to use another one.

### Diff report format

`diff` with `diffDir` reads a folder written by any comparison tool:

- `report.json`: an object whose `status`, `reason`, `tolerance_mm3`, `volumes_mm3`,
  `byte_identical`, `net_boolean_volume_delta_mm3`, `raw_signed_volume_delta_mm3`,
  `delta_disagreement_mm3`, `surface_area_delta_mm2`, `diagnostic_bounds_mm` and `topology_note` fields
  are quoted verbatim. All of them are optional.
- If `inputs.baseline.sha256` and `inputs.candidate.sha256` are present, they are compared with the
  meshes you loaded.
- `added.stl`, `removed.stl`, `added-outside.stl`, `removed-outside.stl`: optional difference meshes.
  The `-outside` meshes are drawn as wireframe.

With only `candidate` and no `diffDir`, the overlay is visual-only and labelled as not a verdict.

### State

Scene state is in memory, per panel. Re-opening an instance keeps its scene. After an extension reload
the runtime re-invokes `open` with the original input, so files loaded later are lost. Durable review
files arrive in a later milestone. They default to the session workspace and are written into the
repository only when someone saves them there explicitly.

### Security model

- Each panel gets its own HTTP server on `127.0.0.1`, on an ephemeral port. The first URL path segment
  is a random per-instance token.
- A wrong token gets 404. A foreign `Host` gets 403. A POST with a foreign `Origin` gets 403.
- Only the page, its vendored scripts and meshes registered by `open` or an action are served.
  Meshes are addressed by opaque random IDs. There is no file-path or listing endpoint.
- Responses carry a strict Content-Security-Policy: `default-src 'none'`, with scripts from self
  plus one hashed import map. They also carry `no-store` and `nosniff`.
- Git is only read. Refs are validated, and paths must stay inside the checkout.

## Practices applied

This summary is drawn from the Copilot SDK extension docs, the canvas authoring guidance, the Agent Plugins
1.0.0 schema and GitHub Actions hardening guidance.

**Layout and manifest**
- The extension lives at `com.github.copilot/extensions/print-review/`. `plugin.json` uses only the
  closed field set, has no component paths, and puts the logo under `extensions["com.github.copilot"]`.
- The skill is in `skills/print-review/SKILL.md`, with `name` and `description` front matter.

**Activation**
- `extension.json` uses `"schemaVersion": 1` and `"initialization": "module"`, so the canvas is listed
  while the process stays dormant until first open. The manifest has no `null`s and stays under 256 KiB.
- `extension.mjs` spreads the manifest entry and adds only `open`, `onClose` and action handlers.
- `open` is idempotent and safe to call again on rehydrate. `onClose` closes the instance server.

**Runtime**
- There is no stdout output: CI fails on `console.log`, `console.info` and `console.debug` in
  extension code.
- Runtime code has no dependencies and never shells out to `node`. Only `git` is invoked, for reads.
- Errors are thrown as `CanvasError(code, message)`. Strict input schemas (`additionalProperties: false`)
  are validated by the runtime before dispatch.
- The page uses the host theme tokens with fallbacks, and sets `--status-bar-color`.

**CI**
- `.github/workflows/ci.yml` runs on pushes to `main` and on pull requests. It has `contents: read`
  permissions, cancels superseded PR runs and uses `persist-credentials: false`.
- Actions are pinned to full commit SHAs with a version comment. Dependabot updates `github-actions` only.
- It runs a Node 22 and 24 matrix with no install step, and has no containers or services.

**Checks (`scripts/check-manifests.mjs`)**
- `plugin.json` against the Agent Plugins 1.0.0 schema rules. The rules are mirrored in the script, and
  the schema's sha256 is recorded there.
- `extension.json` fields, size and folder-to-canvas match, plus a `LICENSE` that matches
  `AGPL-3.0-or-later`.
- `SKILL.md` front matter.
- vendored three.js sha256 values against `vendor/three/README.md`.
- No home paths or session identifiers in tracked files.
- SPDX headers on first-party JavaScript.

## Live canvas checklist

The live checklist is run in the Copilot app against the installed plugin. Results for M0 are recorded below.

LIVE_CHECKLIST_PLACEHOLDER
