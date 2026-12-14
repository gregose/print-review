# Third-party notices

print-review is licensed under AGPL-3.0-or-later (see [LICENSE](LICENSE)). It includes the
following third-party code, under its own licence.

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

## Slicers (not bundled)

[Bambu Studio](https://github.com/bambulab/BambuStudio) and
[OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer) are not included in print-review. They are
separate applications that you install yourself, under their own licences (both AGPL-3.0).
print-review runs the installed app's command line and reads the preset files that ship with it; it
doesn't copy or redistribute them. Bambu Studio and OrcaSlicer are trademarks of their respective
owners, and print-review is not affiliated with or endorsed by them.
