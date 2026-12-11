# Vendored three.js

Unmodified files from the [`three`](https://www.npmjs.com/package/three) npm package, version **0.185.0** (three.js r185, MIT, see `LICENSE`). r185 is the newest release that still ships official minified builds.

| File | Package path | sha256 |
|------|--------------|--------|
| `three.core.min.js` | `build/three.core.min.js` | `0e9dd2793e01d0d9eb4f2ab00b4ffcdd4488275ebebee5c31fa8d347bc29f0bf` |
| `three.module.min.js` | `build/three.module.min.js` | `86bcee248b64f44bcfc23c331ae74619061957d59cab040171dcb6fb5900beb6` |
| `OrbitControls.js` | `examples/jsm/controls/OrbitControls.js` | `faabb4e8dfd9235ee4a9fd7c9a3d75f90f1689dbd4944bd6fd32117dacec5f93` |
| `LICENSE` | `LICENSE` | `8b378ebe60e2fe500158cb0ac71cb5e8b7d92953c2abcc63a0eb90499653b5bc` |

`OrbitControls.js` imports the bare specifier `three`; the canvas page maps it to `three.module.min.js` with an import map. To update, run `npm pack three@<version>` in `tmp/`, copy the same four files, and update this table.
