# Vendored engine and profiles

These files are third-party releases, committed so that a repository-folder install of the plugin carries everything
the engine runner needs. Nothing is downloaded at install, at startup or on the first slice. Every file except this
README is listed in `SHA256SUMS`; `engine/lib/vendor.mjs` checks them, and the runner checks them before it starts the
bundled engine. Only `engine/scripts/update-vendor.mjs`, run by the maintainer, regenerates this folder, from the
release assets pinned by sha256 in `engine/pins.json`. Files here are byte-exact copies and are not edited.

## What is here

| Path | Upstream | Licence |
|---|---|---|
| `muon3d-slicer-engine-0.6.0-m1.9/` | Runtime and notices of release [`v0.6.0-m1.9`](https://github.com/Muon-3D/muon3d-slicer-engine/releases/tag/v0.6.0-m1.9) of the Muon3D Slicer Engine (engine commit `22ab25606c80ad78b9dfbe55d3c67e2fc69c46c4`, OrcaSlicer commit `2d1163eb6f5228de605150e3b4800081947070eb`, Emscripten 6.0.10) | AGPL-3.0-only (`LICENSE`); copyright and modification notices in `NOTICE`; bundled third-party components and their licence texts in `THIRD-PARTY-NOTICES.md`; the source offer in `SOURCE.md` |
| `muon3d-slicer-profiles-0.6.0-m1.9.p5/` | Profile set [`v0.6.0-m1.9.p5`](https://github.com/Muon-3D/muon3d-slicer-engine/releases/tag/v0.6.0-m1.9.p5): OrcaSlicer's printer, process and filament presets (source commit `9f7db3bf5034bd46f5c5176d5a3a148c0e73bdb6`) | AGPL-3.0-only (`LICENSE`); source in `profiles/0.6.0-m1.9.p5/SOURCE.json` and `README.md` |
| `source/muon3d-slicer-engine-0.6.0-m1.9-source.tar.gz` | The engine repository at the release tag, as the release publishes it: bridge, host, build recipe (`engine/CMakeLists.txt`, `engine/cmake`, `engine/deps`), the out-of-tree OrcaSlicer patches (`engine/cmake/OrcaSourcePatches.cmake`, `engine/PATCHES.md`), build steps (`docs/BUILD.md`, `engine/scripts/README.md`) and `LICENSES/` | AGPL-3.0-only, with `packages/protocol` under Apache-2.0; per-file terms in the archive's `LICENSES/` |

The engine's licence is AGPL-3.0-only and the profiles' AGPL-3.0-only. They are not relabelled to this repository's
AGPL-3.0-or-later, and the third-party components keep their own licences (Boost, oneTBB, CGAL, Eigen, cereal, NLopt,
libnoise, Qhull, libjpeg-turbo, zlib, libpng, musl, libc++, compiler-rt and the others listed in
`THIRD-PARTY-NOTICES.md`). The engine's protocol package is Apache-2.0 (in the source archive).

## Corresponding source

The engine release publishes its Corresponding Source as three assets (see `SOURCE.md` in the engine folder). They are
pinned in `engine/pins.json` by size and sha256, and this repository provides all three itself:

| Asset | Bytes | Where this repository provides it |
|---|---|---|
| `muon3d-slicer-engine-0.6.0-m1.9-source.tar.gz` | 2,051,628 | Committed in `source/`, and in the source release |
| `orcaslicer-2d1163eb6f-source.tar.xz` | 138,711,328 | Source release only: over GitHub's 100 MB file limit |
| `third-party-sources-348d374e2e28.tar` | 179,865,600 | Source release only: over GitHub's 100 MB file limit |

The source release is the prerelease
[`engine-source-v0.6.0-m1.9`](https://github.com/gregose/print-review/releases/tag/engine-source-v0.6.0-m1.9) of
this repository. Its assets are byte-exact copies of the upstream release's, checked against the upstream
`SHA256SUMS` and the pins before upload. CI (`engine/scripts/check-source-mirror.mjs`) checks the release's asset
sizes and sha256 digests against the pins. Together they hold:

- the engine: bridge, host, build recipe (`engine/CMakeLists.txt`, `engine/cmake`, `engine/deps`), the out-of-tree
  OrcaSlicer patches (`engine/cmake/OrcaSourcePatches.cmake`, `engine/PATCHES.md`) and build steps (`docs/BUILD.md`,
  `engine/scripts/README.md`);
- the OrcaSlicer tree at commit `2d1163eb6f5228de605150e3b4800081947070eb`, with its `LICENSE.txt`;
- every third-party source archive the build uses (CGAL, Boost, cereal, Eigen, libjpeg-turbo, libnoise, NLopt,
  oneTBB, Qhull, and the Emscripten ports zlib and libpng), with their own `SHA256SUMS`.

On an engine bump, the maintainer creates a new source release with the new pinned assets, updates
`engine.sourceMirror` in `pins.json`, and keeps the old source release for as long as the old binary is distributed.

## What is left out

- `engine-mt64.*`: the wasm64 variant. The runner uses only `st` (the default) and `mt`, and refuses `--variant mt64`.
  The unmodified `manifest.json` still lists mt64, so the engine's `hello` reply may name it.
- The release's pre-compressed `.br` and `.gz` copies: the runner loads the uncompressed files.
- From the profile set: `all.*.json.gz` (the same bundles in one file), `profiles/assets/` (pictures and bed models),
  `goldens.json.gz` and `report.json`. The runner reads only the index and the per-vendor bundles.
