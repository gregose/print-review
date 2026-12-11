# Engine spike: the Muon3D Orca engine in a Node worker

Milestone M5. This is a standalone prototype that runs the
[Muon3D Slicer Engine](https://github.com/Muon-3D/muon3d-slicer-engine), which is OrcaSlicer compiled to
WebAssembly, inside a Node `worker_threads` worker. It slices a Bambu Lab H2D job (single nozzle, PETG) and compares
the result with a reference slice.

The results and the distribution decision are in [RESULTS.md](RESULTS.md).

The canvas extension does not use any of this yet.

## Layout

| Path | What |
|---|---|
| `pins.json` | The pinned engine and profile-set releases: tags, commits, asset sizes, the sha256 of each tarball and of every runtime file. |
| `vendor/` | The engine runtime (st and mt), its licence and notices, the profile set the runner reads, and the engine's source bundle, committed byte-exact and listed in `vendor/SHA256SUMS`. Provenance and licences: [vendor/README.md](vendor/README.md). |
| `lib/vendor.mjs` | Paths into `vendor/`, and `verifyVendor()`, which checks the exact file set and every sha256 against `SHA256SUMS` and `pins.json`. |
| `scripts/update-vendor.mjs` | Maintainer-only: downloads the pinned release assets into `.cache/` (git-ignored), checks every sha256, refuses unsafe archive entries, extracts them with the system `tar` and regenerates `vendor/`. Nothing at runtime calls it. |
| `runner/slice.mjs` | The spike runner. It is a protocol v2 client over a worker thread, and writes the JSON report to stdout. |
| `lib/zip.mjs`, `lib/mesh.mjs` | A ZIP reader, plus STL and 3MF readers (components, sub-models, build transforms, plates). |
| `lib/profiles.mjs` | Loads the pinned profile set, checking each bundle's hash against the set's index, and flattens a preset's inheritance chain. All 2,614 selectable BBL presets match the set's goldens. |
| `lib/configs.mjs` | Builds `{ machine, process, filaments }` from system presets. It can overlay a reference project's settings, remapped onto the engine's extruder-variant slots. |
| `lib/gcode.mjs` | Analyses Orca and Bambu G-code the same way for both slicers and compares an engine slice with a reference against the acceptance bar. |
| `test/` | Unit tests (`node --test engine/test/*.test.mjs`). |

There are no dependencies. Nothing is installed from npm and no install script runs. The engine is in the repository:
a repo-folder install of the plugin carries it, and nothing is fetched at install, at startup or on a slice.

## Running it

```sh
node --test engine/test/*.test.mjs

# A synthetic cube (no inputs needed):
node --permission --allow-worker --allow-fs-read="$PWD/engine" engine/runner/slice.mjs --cube --variant st

# A plate of a 3MF, placed and compared against a reference .gcode.3mf exported from the slicer:
node --permission --allow-worker --allow-fs-read="$PWD/engine" --allow-fs-read="$INPUTS" \
  engine/runner/slice.mjs --model "$INPUTS/project.3mf" --plate 3 \
  --reference "$INPUTS/plate3.gcode.3mf" --variant mt [--config system] [--trace-memory]
```

Options:

- `--config reference` (the default) overlays the reference export's own settings on the system presets.
- `--config system` uses the system presets plus only the process keys the project changed.
- `--emit gcode` writes the G-code to stdout and the report to stderr.
- `--definitions` dumps a summary of the engine's option table.

The CI workflow `.github/workflows/engine-spike.yml` does three things:

- runs the tests, which verify `vendor/` against its checksums;
- packages the commit with `git archive` (what a repo-folder install receives), reports its size, and runs the
  definitions dump and an st and an mt cube slice from that package under the permission model, in a network
  namespace with no network;
- checks that the permission model denies file writes, child processes, and workers without `--allow-worker`.

## Isolation

- **Permission model.** The runner runs under `node --permission` with two grants: `--allow-worker`, and read access to
  `engine/` plus the input files. It has no write access, no child processes and no addons.
  - The reports go to stdout; the runner writes nothing to disk.
  - The engine's own worker threads inherit the same limits.
- **MEMFS only.** Model and preset bytes go to the engine as messages, and it keeps them in Emscripten's in-memory
  filesystem.
  - The glue registers MEMFS only; there is no NODEFS and no NODERAWFS.
  - The runner never mounts a host directory.
- **Glue reviewed before the first run.** That first run happened in CI. The audit is in
  [RESULTS.md](RESULTS.md#glue-audit).

## Licence

This spike's own files are AGPL-3.0-or-later (SPDX headers). The vendored engine and profiles keep their upstream
terms, AGPL-3.0-only, with their notices and third-party licences; see [vendor/README.md](vendor/README.md), which
also covers the corresponding source: the engine's build recipe and patches are committed in `vendor/source/`, and
the full source set, including the OrcaSlicer tree and third-party sources too large to commit, is mirrored in this
repository's [`engine-source-v0.6.0-m1.9`](https://github.com/gregose/print-review/releases/tag/engine-source-v0.6.0-m1.9)
prerelease.
