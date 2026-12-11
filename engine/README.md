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
| `scripts/fetch.mjs` | Downloads the pinned assets into `.cache/` (git-ignored), checks every sha256, refuses unsafe archive entries and extracts them with the system `tar`. |
| `runner/slice.mjs` | The spike runner. It is a protocol v2 client over a worker thread, and writes the JSON report to stdout. |
| `lib/zip.mjs`, `lib/mesh.mjs` | A ZIP reader, plus STL and 3MF readers (components, sub-models, build transforms, plates). |
| `lib/profiles.mjs` | Loads the pinned profile set, checking each bundle's hash against the set's index, and flattens a preset's inheritance chain. All 2,614 selectable BBL presets match the set's goldens. |
| `lib/configs.mjs` | Builds `{ machine, process, filaments }` from system presets. It can overlay a reference project's settings, remapped onto the engine's extruder-variant slots. |
| `lib/gcode.mjs` | Analyses Orca and Bambu G-code the same way for both slicers and compares an engine slice with a reference against the acceptance bar. |
| `test/` | Unit tests (`node --test engine/test/*.test.mjs`). |

There are no dependencies. Nothing is installed from npm and no install script runs: the engine is a release
tarball, pinned by sha256 and extracted with `tar`.

## Running it

```sh
node engine/scripts/fetch.mjs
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

- fetches and verifies the engine;
- runs the tests, the definitions dump, and an st and an mt cube slice under the permission model;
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

The engine is AGPL-3.0, and so is this spike (SPDX headers). The engine's corresponding source is published with each
release; its source tarball hashes are pinned in `pins.json` under `engine.source`.
