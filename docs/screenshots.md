# Regenerate the README images and previews

## README header and GitHub social preview

Edit [social-preview.html](../assets/social-preview.html) next to [logo.svg](../assets/logo.svg).
The card uses Avenir Next on macOS. From the repository root, render it with the installed
Chrome and a temporary browser profile:

```sh
profile=$(mktemp -d)
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --headless=new --disable-gpu --hide-scrollbars --no-first-run --no-default-browser-check \
  --user-data-dir="$profile" --force-device-scale-factor=1 --window-size=1280,640 \
  --virtual-time-budget=1500 --screenshot=assets/social-preview.png \
  "file://$PWD/assets/social-preview.html"
```

Discard the temporary profile after Chrome exits. Check that the [PNG](../assets/social-preview.png)
is 1280 × 640 and under 1 MB, and update the README heading's alt text if the wording changes.
Commit the source and PNG together. The maintainer uploads the same PNG under
**Settings → General → Social preview** on GitHub.

## Mesh integrity

Use a dark 1100 × 754 panel. Make a 10 mm cube with `boxTriangles()` and `binaryStl()` from
`test/support/fixtures.mjs`. Save the complete cube as `revision.stl` and a copy without
triangle 2 (zero-based) as `cube.stl`. The model and comparison inspector examples show v0.4.0
on the left and the current build on the right. The Review and automatic check examples show the
current build.

Open `cube.stl`. The missing triangle leaves a three-edge opening.

![The Geometry inspector replaces 833.33 mm³ with an open-border reason and a link to one finding.](images/mesh-integrity-model.png)

Measure from `[0,0,0]` to `[10,0,0]`. Open the finding count and select the border in Review.

![The three highlighted edges form a loop with a 34.14 mm perimeter and a 14.14 mm span.](images/mesh-integrity-review.png)

Add `revision.stl` as a version and compare the two versions side by side.

![The comparison marks the border resolved, reports 1000 mm³ for B and withholds the delta.](images/mesh-integrity-geometry.png)

For the automatic checks, arrange 10 mm cubes 11 mm apart in X and Y. Use a 21 × 21
array with eight subdivisions along each triangle edge (`array.stl`, 338,688 faces).
Capture Geometry while checking and again when volume appears, without clicking.
Then open a 48 × 48 array of plain cubes (`tiles.stl`, 27,648 faces). Its 2,304 shells
exceed the automatic containment budget. **Retry** completes with 2,304,000 mm³.

![Geometry while checking, after automatic completion and when interrupted with Retry.](images/mesh-integrity-automatic.png)

## Export differences

Download and check the [original Copilot STL](#prepare-the-model-and-the-comparison)
below. In a fresh **Copilot · Re-slice review** panel, slice it upright with automatic
centring and no modifiers in Bambu Studio 02.09.02.62. Use `Bambu Lab A1 0.4 nozzle`,
`0.20mm Standard @BBL A1`, `Bambu PETG HF @BBL A1` and `High Temp Plate`. Export the slice
as an editable 3MF.

All three stages report **Extrusion unchanged**. The command line capped the reviewed slice's
X, Y and travel acceleration at 6000 mm/s². The project keeps the A1's 12000 and 9000, so the
`M201` line, the three acceleration values and the estimate (16m 30s, then 16m 25s) differ. The
five `filament_dev_*` drying lists also differ: a project keeps each filament's full lists. In one
of six runs Bambu Studio also changed 11 extrusion moves. Export again if extrusion differs.

Open **Plate High Temp Plate vs Re-slice** in **Comparisons** with **Flip** on B and show all
72 layers (0.2–14.4 mm). Set the camera target to `[9.15,3,6.6]`, direction
`[-0.27,-1,0.46]` and distance `50`. Collapse **Line inspector** and scroll **Model** until
**Settings that differ** ends at the bottom of the panel. Capture the whole dark
1280 × 1000 panel as `export-differences.png`.

## Prepare the model and the comparison

Use the current build in a fresh session, with an empty review and the dark theme. Check
`status.provider.build` against the checkout. Capture the **whole panel** for the
README and just the **viewport** for the gallery. Both include controls that the `screenshot`
action omits.

The examples use [Copilot by Martin Woodward](https://github.com/martinwoodward/octoprints/blob/d5c2b0d7807463a1a559c8f97f907ceaaf3426fe/models/copilot/copilot.stl)
under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/). Keep all STLs, reports
and slice jobs outside the checkout. From the repository root, in one shell:

```sh
work=$(mktemp -d)
rev=d5c2b0d7807463a1a559c8f97f907ceaaf3426fe
curl -fsS "https://raw.githubusercontent.com/martinwoodward/octoprints/$rev/models/copilot/copilot.stl" -o "$work/copilot.stl"
echo "26dad79fa9c74ff682e72f46619460d75f6d73d51c71677723a629dd9c3c6dde  $work/copilot.stl" | shasum -a 256 -c -
```

Stop on a hash mismatch. The following Node command uses the repository's STL reader and
writer. It stretches one earpiece by up to 2 mm, keeping Y, Z and all vertices at or below
X = 16.5 mm unchanged. For this outward-facing patch, the new faces and the reversed old
faces meet along an unchanged rim and enclose the added material. This shortcut is specific
to the pinned mesh. The canvas reads the [supplied report](development.md#diff-report-format).

```sh
node --input-type=module - "$work" <<'JS'
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseStl } from "./com.github.copilot/extensions/print-review/lib/stl.mjs";
import { binaryStl } from "./fixtures/analytic.mjs";

const dir = process.argv[2];
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const original = readFileSync(join(dir, "copilot.stl"));
if (hash(original) !== "26dad79fa9c74ff682e72f46619460d75f6d73d51c71677723a629dd9c3c6dde") {
    throw new Error("Unexpected model");
}
const { positions, bounds } = parseStl(original);
const revision = [], added = [];
for (let i = 0; i < positions.length; i += 9) {
    const face = [0, 3, 6].map(j => Array.from(positions.subarray(i + j, i + j + 3)));
    const next = face.map(([x, y, z]) => [x + 2 * Math.max(0, x - 16.5) / (bounds.max[0] - 16.5), y, z]);
    revision.push(next);
    if (face.some(([x]) => x > 16.5)) added.push(next, face.reverse());
}
const revised = binaryStl(revision, "extended earpiece");
const inputs = { baseline: { sha256: hash(original) }, candidate: { sha256: hash(revised) } };
mkdirSync(join(dir, "diff"));
writeFileSync(join(dir, "copilot-earpiece.stl"), revised);
writeFileSync(join(dir, "diff", "added.stl"), binaryStl(added, "added earpiece material"));
writeFileSync(join(dir, "diff", "report.json"), JSON.stringify({ inputs }));
JS
```

For the modifier screenshot, write an ellipsoid mask over the head in the model's own STL
coordinates. It stretches the plugin's 3,968-triangle unit sphere:

```sh
mkdir "$work/masks"
node --input-type=module - "$work" <<'JS'
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { maskMesh } from "./com.github.copilot/extensions/print-review/lib/mask-geometry.mjs";
import { binaryStl } from "./fixtures/analytic.mjs";

const unit = maskMesh({ shape: "sphere", centerMm: [0, 0, 0], radiusMm: 1 });
const radii = [7, 6, 3.5], centre = [9.15, 3.35, 13], triangles = [];
for (let i = 0; i < unit.length; i += 9) {
    triangles.push([0, 3, 6].map((j) => [0, 1, 2].map((k) => unit[i + j + k] * radii[k] + centre[k])));
}
writeFileSync(join(process.argv[2], "masks", "crown-mask.stl"), binaryStl(triangles, "crown mask"));
JS
echo "487e820ed37fdaafec8749bc6d417580bffe723e9ab6f6a89c5350745d8069ad  $work/masks/crown-mask.stl" | shasum -a 256 -c -
```

## Slice the original twice

Use the installed OrcaSlicer on macOS (2.5.3 for these captures). Check the exact preset
names with `list_profiles`. Load `copilot.stl`, select **Upright**, and slice. Then use
**+ Add placement** to rotate by **−45° about X** and slice the same file again. Leave XY
on automatic centring. Use these inputs for both runs, adding `files` with the original STL:

```json
{
  "engine": "orca",
  "machine": "Prusa MK4S 0.4 nozzle",
  "process": "0.20mm SPEED @MK4S 0.4",
  "filaments": ["Generic PLA @Prusa MK4S"],
  "overrides": {
    "layer_height": 0.2,
    "enable_support": true,
    "support_type": "tree(auto)",
    "support_interface_top_layers": 0,
    "support_interface_bottom_layers": 0
  }
}
```

Keep both slice IDs. Check the recorded rotations and `inspect_settings` for mismatches.
Use the actual new figures if profiles, layer schedules or estimates change.

## Frame the captures

Use a fresh review for each shot with the same slice jobs. Set the viewport before opening the
view, at 100% zoom and device scale 1. Choose **View → Front** after loading the scene.
For regular model shots use **Solid** and **Auto** on the version swatch. To show an inner
feature, switch to **Translucent** without moving the camera. Frame the part before recording
an item so selecting its Review number restores the shot.
The framing below uses CSS pixels from the panel's top left. Drag with the left button to
orbit, scroll to zoom, then drag with the right button to pan. Wheel values are pixel
`deltaY` (negative zooms in). Adjust framing if the controls move in a later release.

### Extensions gallery

Capture [assets/preview.png](../assets/preview.png) before adding measurements or notes.
The gallery reads this file from the pinned revision. Keep `assets/logo.png` as the plugin logo.

1. Set the panel to **1580 × 762**. Load the original and show the upright slice at index 57
   with `below: 0` and `syncSection: true`. Leave **Line inspector** and **Section** open.
2. From **Front**, orbit from (645, 365) by (−44, 69), wheel −270, then pan 8 pixels left.
   Check layer 58 at 11.6 mm and the linked 11.5 mm section.
3. Capture the **1280 × 720** viewport at (0, 42), excluding the toolbar and inspector.
   Check the central **600 × 600** square starting at (340, 60): both earpieces, the goggles
   and the colored extrusion paths should fit inside. Publish the full 16:9 PNG.

### README screenshots

1. **`docs/images/model-measurement.png`** — 1280 × 754, title **Copilot · Layer inspection**.
   Load the original and show the upright slice at index 57, `below: 0`, `syncSection: true`.
   Wait for **Mesh integrity** and **Feature survival**. Orbit from (450, 340) by (−36, 56),
   wheel −520, pan by (85, −10). Measure `distance` from `[0.04284882, 4.49295521, 5.49276018]`
   to `[18.26684952, 4.49295521, 5.49276018]` in STL coordinates, then `extents`. Select
   **18.22 mm** in **Review**. Check the outlined endpoints and line, the label's Distance
   and Add note icons, layer 58 at 11.6 mm, the linked 11.5 mm cut and alignment of the
   colored walls with the mesh.
   Linked Z shows no Section slider. The original's intersecting faces prevent a solid volume.
2. **`docs/images/geometry-comparison.png`** — 1280 × 754, title **Copilot · Earpiece clearance**.
   Run `diff` with `copilot.stl` as baseline, `copilot-earpiece.stl` as candidate and `diff`
   as `diffDir`. Check both `inputHashCheck` values are `match`. In **Overlay**, orbit from
   (470, 340) by (−38, 25), wheel +60, pan by (0, −8). Use `annotate` with the returned
   `comparisonId` at `[20.26685, 3.574955, 5.56276]`: “The earpiece extends 2 mm farther.
   Check clearance on this side.” Choose **Review → All items → Filter → Kind → Note**, then close
   Filter. Leave both version swatches on **Auto**. Check **A - Baseline** and
   **B - copilot-earpiece.stl · Added** in the key, with the letters on the versions'
   colors and the outlined **× Exit** button on the right. Both inputs have intersecting
   faces, so the supplied mesh shows the extension and the key gives the reason
   classification is unavailable.
3. **`docs/images/toolpath-comparison.png`** — 1600 × 965, title **Copilot · Print orientation**.
   Load the original and open the view. Expand the placements under **Working tree** with
   its chevron first: a toolpath comparison hides the model and dims the version rows.
   Then use `compare_slices` with upright as
   baseline, tilted as candidate, `show: true` and a one-line summary of the result from
   `support.total.observed.weightG.delta` and `totals.estimatedPrintS.delta`: “Upright: 0.12 g
   less support, 24s faster.” Confirm `pose comparison` and **Side by side**. Set `goto_layer`
   to `height: 12.2`, `below: 100` to include all layers up to 61. Leave **Model** and
   **Line inspector** open. Orbit from (280, 470) by (−52, 78), wheel −65, pan by (0, −238).
   Scroll **Model** until the filename is just out of view (18 px past its top) and **Line
   inspector** to the bottom. Check that
   **Overhang wall** through **Travel** show both A and B above **Total**, with no clipped rows.
   Wait for Feature survival on both slices. Check **A - Upright** and **B - X −45°**, the
   outlined **× Exit**, both slice estimates and both green support bases. Match the A/B marks
   in **Estimates**, **Support material** and **Current layer** to the panes. Print time should
   show 13m 16s, 13m 40s and +24s; support should show 0.32 g, 0.44 g and +0.12 g.

4. **`docs/images/modifier-mask.png`** — 1280 × 860, title **Copilot · Denser head**.
   Slice the original upright once more in OrcaSlicer with the same machine, process and
   filament, `overrides: {"layer_height": 0.2}` and no support settings. Add
   `modifiers: [{"id": "crown", "kind": "settings", "target": {"shape": "mesh", "file":
   "<work>/masks/crown-mask.stl"}, "overrides": {"sparse_infill_density": "40%"}}]`. Check
   that `inspect_settings` reports the modifier `observed` over layers 41–72. Load the slice.
   Use dark mode and **Solid**. Use `set_view` with camera target `[9.15,3.35,9.7]`,
   direction `[1,-1,0.85]` and distance `37`.
   Then use `goto_layer` with `modifier: "crown"`, followed by `height: 9`, `below: 0` and
   `syncSection: true`. Collapse **Line inspector**. Scroll **Model** until **Modifiers** ends at
   the bottom of the panel. Move the pointer off the mask and its row to clear the contact tint.
   Check layer 45 at 9 mm, the linked 8.9 mm cut, the blue glass shell and rings below the
   **crown-mask.stl** label, the denser crosshatch inside the short dashed ring, and
   **Infill 15% → 40%**.

## Before publishing

- Wait for all paths and labels to render. Capture each PNG without browser
  chrome or desktop. Inspect each at full size, including panel titles, paths, tooltips and
  report links. Check PNG metadata too. Exclude account names, hostnames, local paths,
  addresses, tokens and session IDs. Reframe and recapture if any are visible.
- Check the [README](../README.md) version badge, prompts, alt text, measurements, layer heights, weights
  and slicer version against the new images. Keep [credits and changes](../THIRD_PARTY_NOTICES.md#readme-example-screenshots)
  current, including the source revision, checksum, edits and license for each model and
  derived screenshot.
- Review the staged filenames and PNG sizes. Keep the model, comparison data, browser profile
  and slicer output outside the checkout.
