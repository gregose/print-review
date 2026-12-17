# Third-party notices

print-review's first-party code and documentation are licensed under MIT (see
[LICENSE](LICENSE)). Third-party material retains its own licence as listed below.

## three.js

- **Version:** r185 (npm package `three` 0.185.0), unmodified
- **Source:** https://github.com/mrdoob/three.js and https://www.npmjs.com/package/three
- **Licence:** MIT, Copyright © 2010-2026 three.js authors. The full licence text is in
  `com.github.copilot/extensions/print-review/vendor/three/LICENSE`.
- **Location:** `com.github.copilot/extensions/print-review/vendor/three/`

| File | Package path | sha256 |
|------|--------------|--------|
| `three.core.min.js` | `build/three.core.min.js` | `0e9dd2793e01d0d9eb4f2ab00b4ffcdd4488275ebebee5c31fa8d347bc29f0bf` |
| `three.module.min.js` | `build/three.module.min.js` | `86bcee248b64f44bcfc23c331ae74619061957d59cab040171dcb6fb5900beb6` |
| `OrbitControls.js` | `examples/jsm/controls/OrbitControls.js` | `faabb4e8dfd9235ee4a9fd7c9a3d75f90f1689dbd4944bd6fd32117dacec5f93` |
| `LICENSE` | `LICENSE` | `8b378ebe60e2fe500158cb0ac71cb5e8b7d92953c2abcc63a0eb90499653b5bc` |

CI checks these checksums against `vendor/three/README.md`.

## README example screenshots

[Copilot (`copilot.stl`)](https://github.com/martinwoodward/octoprints/blob/d5c2b0d7807463a1a559c8f97f907ceaaf3426fe/models/copilot/copilot.stl)
by Martin Woodward, from [octoprints](https://github.com/martinwoodward/octoprints),
is licensed under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/).
The linked revision pins the model; its SHA-256 is
`26dad79fa9c74ff682e72f46619460d75f6d73d51c71677723a629dd9c3c6dde`.
Neither the original nor the modified STL is bundled.

The following README screenshots and gallery preview are also licensed under **CC BY-NC 4.0**, not MIT:

| Screenshot | Changes and presentation |
|---|---|
| [Measurement and section](docs/images/model-measurement.png) | Original model sectioned at layer 58 with OrcaSlicer paths. The outlined measurement spans the earpieces. |
| [Geometry comparison](docs/images/geometry-comparison.png) | A copy stretches the positive-X earpiece: vertices beyond X = 16.5 mm move outward in proportion to their distance from that plane, by up to 2 mm. The versions' Auto colors show the baseline in teal and the added region in violet. |
| [Toolpath comparison](docs/images/toolpath-comparison.png) | Original sliced upright and at −45° about X, with tree supports. Both views show layers 1–61. |
| [STL mask modifier](docs/images/modifier-mask.png) | Original sliced upright in OrcaSlicer with a separate ellipsoid STL mask over the head that raises sparse infill from 15% to 40%. Sectioned at layer 45. |
| [Export comparison](docs/images/export-differences.png) | Original sliced upright in Bambu Studio for the A1. All 72 layers of the standalone re-slice of its exported project. |
| [Extensions gallery preview](assets/preview.png) | Original model sliced upright in OrcaSlicer, sectioned at layer 58 and framed for a square crop. |

See the [capture guide](docs/screenshots.md) for the exact edits and settings. The mascot
and trademarks belong to their respective owners. This project is independent of GitHub.

## Slicers (not bundled)

[Bambu Studio](https://github.com/bambulab/BambuStudio) and
[OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer) are not included in print-review. They are
separate applications that you install yourself, under their own licences (both AGPL-3.0).
print-review runs the installed app's command line and reads its preset files.
Bambu Studio and OrcaSlicer are trademarks of their respective owners, and
print-review is not affiliated with or endorsed by them.

## Slicer-output fixtures

The real regression fixtures under `fixtures/slices/` contain G-code, including
upstream preset text and printer macros, produced by Bambu Studio 02.09.02.62 and
OrcaSlicer 2.5.3. That upstream material is not relicensed to MIT. Its AGPL-3.0
license text is retained in `fixtures/slices/LICENSE`; see the
[fixture provenance](fixtures/slices/README.md) for sources and scope.

## Historical WASM spike

The separate historical engine spike contains Muon3D/OrcaSlicer binaries, presets
and source under their original licences. It is not part of the current plugin.
The first-party MIT license change does not relicense that third-party material
or change its Corresponding Source obligations.
