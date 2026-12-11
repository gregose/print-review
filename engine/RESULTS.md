# M5 engine spike: results

**Verdict.** The pinned Muon3D Orca engine (Orca 2.5.0-dev) produces the reference's toolpaths for an H2D PETG job,
running in a Node worker under the permission model.

- On both plates, layers and max Z are equal and filament is within 0.03%.
- Per-feature path lengths are within 0.2%.
- Memory is the one failed gate:
  - The large plate peaks at 2.3 GiB (st) and 2.9 GiB (mt), over the ~2 GB bar.
  - Almost all of that growth happens in the engine's G-code export phase, after slicing; see the memory section.
- Print time is reported, not gated. It comes out 8–11% longer than the reference's.
- No escalation to a Bambu Studio build is needed for parity. The memory gap is an engine patch, listed under
  [Escalation](#escalation).
- **Distribution:** bundled in this repository (`engine/vendor`, 27.5 MB), so a repo-folder install carries the engine
  and nothing is downloaded. This is the maintainer's decision and supersedes the earlier opt-in-download
  recommendation. The two upstream source archives too large to commit are mirrored as assets of this repository's
  source prerelease. See [Distribution](#distribution).

## What was compared

**Reference.** The maintainer's own exports of two plates of the tolerance-test project, each a `.gcode.3mf`:

- plate 1: four tolerance-test parts;
- plate 3: the speedster front, rotated 30°.

Both are "Bambu PETG HF @BBL H2D 0.4 nozzle" on the right nozzle (extruder 2), Standard volume, on the High Temp
Plate. The process is 0.20 mm Standard with the project's 15 changes (4 walls, 8% gyroid, normal auto supports, and
others).

The exports came from **OrcaSlicer 2.5.3**, not Bambu Studio. The maintainer chose to gate against these instead of
re-exporting from Bambu Studio. "Equal to Bambu Studio's" in the plan therefore reads here as "equal to OrcaSlicer
2.5.3's". A Bambu Studio comparison is still open and is the next step for the product's "final check in Bambu
Studio" label.

**Engine.**

| Item | Value |
|---|---|
| Release | `v0.6.0-m1.9`, Orca 2.5.0-dev `2d1163eb6f` |
| Profile set | `0.6.0-m1.9.p5` |
| Presets | Bambu Lab H2D 0.4 nozzle, 0.20mm Standard @BBL H2D, Bambu PETG HF @BBL H2D 0.4 nozzle |
| Project settings | `curr_bed_type`, `nozzle_volume_type` and `filament_map` (the single filament on extruder 2), sent with the process config |

**Geometry.** Meshes come from the project's 3MF: components, sub-models and build transforms. Each plate is placed
where the reference put it, matching each object's bounding-box centre in the export's plate JSON. The residual
was 0.000 mm for every object.

**Two configurations.**

- **reference**: the export's own settings, remapped onto the engine's extruder-variant slots. 2.5.3 has 7 slots
  (it adds E3D High Flow); the engine has 5. Of the reference's keys:
  - 37 were taken as they are;
  - 86 per-variant keys were remapped by extruder and variant;
  - 3 were filled and 1 collapsed;
  - 3 AMS drying keys were left unmapped;
  - 79 options that 2.5.3 adds, such as belt and IMEX printers or mixed filament, were ignored.
- **system**: the system presets plus only the 15 process keys the project changed.

Both gave the same toolpaths and the same totals, so the stock presets in the profile set already match 2.5.3's for
this job.

## Acceptance bar

Measured on the maintainer's Apple silicon Mac (10 threads, Node 22.23) under `node --permission`. The st and mt
variants produce the same G-code statistics; the table shows the reference configuration.

| Gate | Plate 1 (tolerance, 4 parts) | Plate 3 (speedster front) |
|---|---|---|
| Slice completes | ✅ | ✅ |
| `; FEATURE:` tags | ✅ 4,235 | ✅ 6,402 |
| Layers = reference | ✅ 50 = 50 | ✅ 423 = 423 |
| Max Z = reference | ✅ 10.00 = 10.00 | ✅ 84.60 = 84.60 |
| Filament within 2% | ✅ 16,500.1 vs 16,504.8 mm (−0.03%) | ✅ 147,177.4 vs 147,155.6 mm (+0.01%) |
| Peak memory < ~2 GB | ✅ st 0.80 GiB, mt 1.07 GiB | ❌ st 2.29 GiB, mt 2.87 GiB |

Peak memory is the process's maximum RSS at the end of the slice. That is before the runner parses any G-code,
and it covers the host and the engine's threads.

CI's cube slice peaks at 0.46–0.57 GiB on ubuntu-latest, for both st and mt on Node 22 and 24.

## Reported, not gated

**Print time.** The engine estimates longer than OrcaSlicer 2.5.3:

| Measure | Plate 1 | Plate 3 |
|---|---|---|
| Total time | 1h 49m 24s vs 1h 41m 25s (+7.9%) | 10h 40m 43s vs 9h 36m 41s (+11.1%) |
| Model time | +8.3% | +11.2% |

The toolpaths match, so this comes from the time estimator, Orca 2.5.0-dev against 2.5.3, not from different
moves. None of the 79 ignored keys is a speed or acceleration setting. Upstream's own H2D parity plate differed
by −30% against an older native Orca. Times need the "Orca-engine preview" label.

**Per-feature extrusion path length**, engine against reference (mm, delta):

| Feature | Plate 1 | Plate 3 |
|---|---|---|
| Inner wall | 252,433 / 252,527 (−0.04%) | 2,359,243 / 2,359,226 (0.00%) |
| Outer wall | 87,843 / 87,844 (0.00%) | 789,041 / 789,038 (0.00%) |
| Sparse infill | 40,742 / 40,691 (+0.12%) | 806,777 / 805,964 (+0.10%) |
| Internal solid infill | 71,138 / 71,250 (−0.16%) | 433,950 / 433,981 (−0.01%) |
| Top surface | 18,653 / 18,653 (0.00%) | 48,555 / 48,556 (0.00%) |
| Bottom surface | 10,470 / 10,470 (0.00%) | 38,889 / 38,889 (0.00%) |
| Internal Bridge | 14,184 / 14,215 (−0.22%) | 44,270 / 44,354 (−0.19%) |
| Brim | 10,131 / 10,131 (0.00%) | 28,202 / 28,202 (0.00%) |
| Support | 6,432 / 6,432 (0.00%) | 65,289 / 65,289 (0.00%) |
| Support interface | 765 / 765 (0.00%) | 14,066 / 14,066 (0.00%) |
| Overhang wall | 645 / 645 (−0.03%) | 1,427 / 1,427 (−0.01%) |

Both slices have the same feature set. Per-feature filament differs by at most 26 mm, on plate 3's sparse
infill.

**Speed** (wall time from host start to G-code):

| Plate | st | mt (10 threads) | mt (4 threads) |
|---|---|---|---|
| Plate 1 | 16.0 s | 4.0 s | — |
| Plate 3 | 52.0 s (slice 34.8 s, export 16.9 s) | 12.7 s (slice 6.1 s, export 6.3 s) | 12.9 s |

Every run warns `bed_temperature_too_high_than_filament`: PETG HF on the High Temp Plate with the door closed, as
Orca warns.

## Memory

A `--trace-memory` run of plate 3 on st shows where memory goes:

| Phase | RSS |
|---|---|
| Engine loaded | ~0.6 GiB |
| Slicing (35 s) | stays at 0.57–0.66 GiB |
| G-code export (17 s) | rises from 0.66 to 2.3 GiB |

The export phase is Orca's G-code generation together with its `GCodeProcessor`. The processor keeps every move,
with its time, feedrate, width and height, for the preview. It does so even when the client asks for
`toolpaths: false`.

Some limits on what can be done:

- Wasm memory only grows, so the peak stays until the worker ends.
- mt adds about 0.6 GiB for its thread stacks and per-thread arenas.
- Cutting threads to 4 does not reduce it.

The mesh is small (29,416 triangles), so the cost scales with toolpath moves, not with the model.

For the product, this means:

- end the engine worker after each slice, which returns the memory;
- prefer st when memory matters;
- fix the export phase in the engine (below).

## Distribution

**Decision: bundled in the repository.** The maintainer chose one repository and simpler distribution over an
install-time download, as long as attribution and licensing are clear. The engine is in `engine/vendor`, so a
repo-folder install of the plugin includes it, and there is no download at install, at startup or on the first slice.
This supersedes the recommendation in the first version of this report: an opt-in, sha256-pinned download of one
variant from the upstream release on first slice.

| Item | Bytes |
|---|---|
| st: glue + wasm | 11,165,983 |
| mt: glue + wasm | 11,829,456 |
| Host, chunk, settings service, manifest | 562,178 |
| Engine licence and notices (`LICENSE`, `NOTICE`, `SOURCE.md`, `THIRD-PARTY-NOTICES.md`) | 383,852 |
| Profile set subset (index, 66 vendor bundles, `SOURCE.json`, licence, readme) | 1,482,720 |
| Engine source bundle (`source/`) | 2,051,628 |
| `SHA256SUMS` | 13,065 |
| **`engine/vendor`, 83 checksummed files** | **27,475,817** |

The CI job measures the packaged repository (a `git archive` of the commit, both unpacked and as tar.gz) and shows the
numbers in its summary. The wasm compresses about 4.5× with brotli, so a compressed git transfer is far smaller than
the raw size.

What is left out, and why, is in [vendor/README.md](vendor/README.md): mt64 (the runner refuses it), the pre-compressed
`.br`/`.gz` copies, and the parts of the profile set the runner does not read.

**Integrity.** `vendor/SHA256SUMS` lists every vendored file. `verifyVendor()` checks the exact file set and each
sha256, and checks that the engine runtime files and the source bundle are the ones pinned in `pins.json`. The runner
runs it before starting the bundled engine, and the tests run it. `scripts/update-vendor.mjs` is the maintainer's only
update path: it downloads the pinned release assets, checks them and regenerates `vendor/`.

**Offline evidence.** CI slices an st and an mt cube from a clean `git archive` of the commit, with no `.cache/`,
inside a network namespace that has no network (checked by a failing `fetch`), under
`--permission --allow-worker --allow-fs-read=<package>/engine`.

**Licensing.** The vendored files keep their upstream terms: the engine and profiles are AGPL-3.0-only, with the
engine's `NOTICE` (OrcaSlicer, Bambu Studio, PrusaSlicer, Slic3r, SuperSlicer and CuraEngine authors; Muon 3D's
modifications) and `THIRD-PARTY-NOTICES.md` (Boost, oneTBB, CGAL, Eigen, cereal, NLopt, libnoise, Qhull, libjpeg-turbo,
zlib, libpng and the Emscripten runtime). The engine's source bundle is committed. It holds the build recipe, the
out-of-tree OrcaSlicer patches, the build steps and the licence texts.

**Corresponding source.** The release's Corresponding Source also includes the OrcaSlicer tree (138.7 MB) and the
third-party library sources (179.9 MB). Each is over GitHub's 100 MB file limit, so, as the maintainer decided, both
are mirrored byte-exact, with the engine source bundle, as assets of this repository's prerelease
[`engine-source-v0.6.0-m1.9`](https://github.com/gregose/print-review/releases/tag/engine-source-v0.6.0-m1.9). They
are pinned by size and sha256 in `pins.json` (`engine.sourceMirror`), and CI checks the release's asset digests against
those pins. The plugin install stays at the size above; the source sits next to the code in the same project.

## Glue audit

Reviewed before the first run, which was in CI.

**`engine-st.mjs`, `engine-mt.mjs` and `engine-mt64.mjs`** (Emscripten glue):

- They register only MEMFS (`FS.filesystems={MEMFS}`): no NODEFS, no NODERAWFS, no host mounts.
- In Node they read their own `.wasm` with `fs.readFileSync`.
- They write log lines with `fs.writeSync(1|2)` and set `process.exitCode` on quit.
- mt reads `os.cpus()`. It starts pthreads as `new Worker(new URL("engine-mt.mjs", import.meta.url))`; a pthread's
  uncaught exception calls `process.exit(1)` inside that worker.
- They do no network access, start no child processes and evaluate no dynamic code.

**`host.*.js`:**

- With a `file:` base, it reads `manifest.json` with `fs/promises` and imports `engine-<variant>.mjs`.
- It uses `fetch` only for http(s) bases, which means browsers.
- It imports the settings service only for settings ops.
- It reads `os.availableParallelism()`.

Under `--permission` these all work with the two grants, `--allow-worker` and read access to `engine/`.

CI checks three denials:

- file writes are refused;
- child processes are refused;
- the runner fails to start the engine without `--allow-worker`.

Node warns that `--allow-worker` "could invalidate the permission model". The runner starts one worker, the engine
host, with no `execArgv` or `env`; the host and its threads run the reviewed engine files.

## Escalation

Parity does not need escalating. Memory, in order:

1. **Patch the engine's export path.** When the client asks for no toolpaths, skip or stream the `GCodeProcessor`'s
   per-move results: keep the totals and time blocks, and drop the moves. This should bring plate 3 near the slice
   phase's ~0.7 GiB.
   - Raise it upstream with this plate's numbers; otherwise carry it as a patch in `engine/patches/` built in Actions.
   - The engine's source and build recipe are published per release, so the build itself is reproducible.
2. **Accept st for large plates now.** st's 2.29 GiB is about 15% over the bar and stays below wasm32's 4 GiB limit.
   One slice at a time, with the worker ended afterwards.
3. **Only if Orca's output becomes unacceptable**, the plan's alternatives remain:
   - a pinned Bambu Studio WASM build, which needs H2D multi-nozzle work;
   - an opt-in call to the locally installed Bambu Studio.

   Nothing measured here calls for them.
