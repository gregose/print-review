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

Download and check the [original Copilot STL](#prepare-the-model-and-the-comparison) below. In a fresh **Copilot · Re-slice review** panel, slice it upright with automatic centring and no modifiers in Bambu Studio 02.09.02.62. Use `Bambu Lab A1 0.4 nozzle`, `0.20mm Standard @BBL A1`, `Bambu PETG HF @BBL A1` and `curr_bed_type: "High Temp Plate"`. Pass the reviewed `toolpathKey` to `export_project`.

Check `export.json`, starting with the standalone re-slice. This export failed verification. All three stages reported **Extrusion unchanged**, but the reviewed job capped X, Y and travel acceleration at 6000 mm/s². The project kept 12000 for X and Y and 9000 for travel. The `M201` command and the estimate (16m 30s versus 16m 25s) changed. The five `filament_dev_*` drying lists also differ because the project keeps the full lists. If the outcome changes, use the actual result in the capture and caption.

In **Inspect → Catalogue → Comparisons**, open the recorded job against **Re-slice** with **Flip** on B. Use `goto_layer` with `height: 14.4` and `below: 100` to show all 72 layers. Set the camera target to `[9.15,3,6.6]`, direction `[-0.27,-1,0.46]` and distance `54`. Fold **Role**. Expand **M201 changed** to show both commands. Leave **Failed checks** and **Filament drying lists** folded. Scroll **Inspect** to the top so the export verdict, standalone extrusion result, acceleration limits and both estimates are visible. Capture the whole dark 1110 × 835 panel as `docs/images/export-differences.png`.

## Prepare the model and the comparison

Use the current build in a fresh session with an empty review and the dark theme. Check `status.provider.build` against the checkout. Capture the **whole panel** for the README and just the **viewport** for the gallery. Both include controls that the `screenshot` action omits.

The examples use [Copilot by Martin Woodward](https://github.com/martinwoodward/octoprints/blob/d5c2b0d7807463a1a559c8f97f907ceaaf3426fe/models/copilot/copilot.stl) under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/). Keep all STLs, reports and slice jobs outside the checkout. From the repository root, in one shell:

```sh
work=$(mktemp -d)
rev=d5c2b0d7807463a1a559c8f97f907ceaaf3426fe
curl -fsS "https://raw.githubusercontent.com/martinwoodward/octoprints/$rev/models/copilot/copilot.stl" -o "$work/copilot.stl"
echo "26dad79fa9c74ff682e72f46619460d75f6d73d51c71677723a629dd9c3c6dde  $work/copilot.stl" | shasum -a 256 -c -
```

Stop on a hash mismatch. The following Node command uses the repository's STL reader and writer. It stretches one earpiece by up to 2 mm, keeping Y, Z and all vertices at or below X = 16.5 mm unchanged. For this outward-facing patch, the new faces and the reversed old faces meet along an unchanged rim and enclose the added material. This shortcut is specific to the pinned mesh. The canvas reads the [supplied report](development.md#diff-report-format).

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

For the modifier screenshot, write an ellipsoid mask over the head in the model's own STL coordinates. It stretches the plugin's 3,968-triangle unit sphere:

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

Use the installed OrcaSlicer on macOS (2.5.3 for these captures). Check the exact preset names with `list_presets`. Load `copilot.stl` in **Copilot · Print orientation** and slice it upright. Add `files` with the same original STL to both requests and leave XY on automatic centring:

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

1. Retain the returned `toolpathKey` as A. Check `inspect_settings` for mismatches. Use `load_gcode` to show A at `layer: 57`, `below: 0`, `syncSection: true`. Wait for its checks and record the catalogue and Review numbers.
2. Repeat `slice` with `{"placement":{"rotateXDeg":-45},"trial":true}` added to the same request. This creates B without changing the shared placement. Pass B's exact trial key to `inspect_settings` and to `layer_stats` with `layer: 60`. Check the returned job and G-code hashes, model frame and Print Z (12.2 mm here).
3. Call `compare_slices` with `{"baseline":{"toolpathKey":"<A>"},"candidate":{"toolpathKey":"<B>"}}`. Confirm `pose comparison`, `trial: true` and no `comparisonId`. Read the support delta from `support.total.observed.weightG.delta` and the estimate delta from `totals.estimatedPrintS.delta`. Refresh and reopen the same panel. A should still be on layer 58, with no trial job, profile, comparison or new Review items. `show: false` alone lists an ordinary shared comparison.
4. Repeat the comparison with `share: true` and a summary based on the measured deltas. Here it was “Upright: 0.12 g less support, 19 s faster.” Check that repeating the request returns the same comparison. Reopen it from **Inspect → Catalogue → Comparisons** and verify both bindings against the original job and G-code hashes. The saved pair uses the shared copies, not the trial directory.

## Frame the captures

Use a fresh review for each example. Set the panel size at 100% zoom and device scale 1 before framing. Use **Solid** and **Auto** model colors. Once the viewer is attached, use `set_view` with the camera values below and `zoom: 1`. Frame the part before saving an item so its number returns to that view. For example:

```json
{"camera":{"target":[9.15,2.9,7.5],"direction":[0.275,-0.8363,0.4743],"distance":34.5,"zoom":1}}
```

For the gallery's pointer coordinates, start at **View → Front**. Drag with the left button to orbit, scroll to zoom and drag with the right button to pan. Coordinates are CSS pixels from the panel's top left. Negative wheel `deltaY` zooms in.

### Extensions gallery

Capture [assets/preview.png](../assets/preview.png) before adding measurements or notes.
The gallery reads this file from the pinned revision. Keep `assets/logo.png` as the plugin logo.

1. Set the panel to **1650 × 762**. Load the original and show the upright slice at index 57 with `below: 0` and `syncSection: true`. Leave **Role** and **Section** open.
2. From **Front**, orbit from (645, 365) by (−44, 69), wheel −270, then pan 8 pixels left.
   Check layer 58 at 11.6 mm and the linked 11.5 mm section.
3. Capture the **1280 × 720** viewport at (0, 42), excluding the toolbar and inspector.
   Check the central **600 × 600** square starting at (340, 60): both earpieces, the goggles
   and the colored extrusion paths should fit inside. Publish the full 16:9 PNG.

### README screenshots

1. **`docs/images/toolpath-comparison.png`** — 1440 × 824, **Copilot · Print orientation**. Open the [shared pair](#slice-the-original-twice) in **Side by side**. Use `goto_layer` with `height: 12.2`, `below: 100` for layers 1–61. Set target `[9.15,2.7,6.3]`, direction `[0.32,-0.85,0.425]`, distance `81`. Fold **Role**. Wait for both jobs' checks. Keep both green bases visible and **Inspect** at the top. At layer 73 only B continues. The captured estimates are 13m 18s and 13m 37s, with 1.46 g and 1.62 g of filament. Support calculated from G-code is 0.33 g and 0.45 g.
2. **`docs/images/model-measurement.png`** — 1130 × 754, **Copilot · Layer inspection**. Load the original and the upright job at `layer: 57`, `below: 0`, `syncSection: true`. Wait for checks. Use the [example camera](#frame-the-captures). Measure `distance` from `[0.04284882,4.49295521,5.49276018]` to `[18.26684952,4.49295521,5.49276018]` in STL coordinates with `label: "Earpiece span"`, then measure `extents`. Select **18.22 mm**. Open **Review → All items → Filter → Kind → Measurement**, then close Filter. Check both endpoints, the 18.22 × 15.60 × 14.42 mm size, Print Z 11.6 mm and Cut Z 11.5 mm. Intersecting faces prevent a solid volume.
3. **`docs/images/geometry-comparison.png`** — 1090 × 748, **Copilot · Earpiece clearance**. Follow [the exchange below](#earpiece-exchange). Keep the pinned question, the two replies and both links visible beside **Overlay**.
4. **`docs/images/modifier-mask.png`** — 1200 × 790, **Copilot · Denser head**. Slice the original upright in OrcaSlicer with the same machine, process and filament, `overrides: {"layer_height":0.2}` and no support settings. Add `modifiers: [{"id":"crown","kind":"settings","target":{"shape":"mesh","file":"<work>/masks/crown-mask.stl"},"overrides":{"sparse_infill_density":"40%"}}]`. Verify `observed` over layers 41–72 in `inspect_settings`. Load the job. Use `goto_layer` with `modifier: "crown"`, then `height: 9`, `below: 0`, `syncSection: true`. Set target `[9.15,3.35,9.7]`, direction `[1,-1,0.85]`, distance `37`. Fold **Role**. Scroll **Inspect** to the bottom and move the pointer off the mask. Check the blue shell and dashed ring at Cut Z 8.9 mm, layer 45 at Print Z 9 mm and **Infill** at 15% global and 40% local.
5. **`docs/images/export-differences.png`** — use the [standalone Studio replay](#export-differences).

### Earpiece exchange

1. Run `diff` with `copilot.stl` labelled **Original**, `copilot-earpiece.stl` labelled **Extended** and `diff` as `diffDir`. Check both `diff.inputHashCheck` values are `match`. The intersecting faces prevent solid classification. **Overlay** shows the supplied addition in violet against the teal original. Set target `[10.173,3.301,8.458]`, direction `[0.3211,-0.9214,0.2188]`, distance `34.637`.
2. Use `annotate` with the returned `comparisonId`, `at: [20.26685,3.574955,5.56276]` and “Which earpiece fits the case?” Give `decision.options` the roles A and B, names Original and Extended and their respective `version` IDs from `status`. Open the question with `select_review_item`. Use the actual item numbers throughout; the capture has 34 mesh findings before the question.
3. In **Review**, reply “How wide is it with the extension?” Ask the agent to measure `extents` on `layer: "Extended"` with `show: false`. Check the width against the original. Reply with `annotate` on the question's `itemId`: “20.22 mm across, up from 18.22 mm. The extra 2 mm is all on the right.” Supply `links: [{"label":"Compare shapes","view":{"compare":{"id":"<comparisonId>","mode":"side"}}},{"label":"Show width","itemId":"<measurement itemId>"}]`. Keep the choice open. Reopen the panel and check the exchange.
4. In a separate run, start a draft and open **Compare shapes**. Choose **Measure → Distance → B · Extended** and pick two points. Use **Back to pair** and **Back to #35**, then **Attach** the new measurement and post the reply. Verify the draft selection returns before posting and the link reopens the measurement afterward. On a narrow panel, reduce the sheet to check the question and model stay visible. Check both layer grips in the orientation example.

## Before publishing

- Wait for all paths and labels to render. Capture each PNG without browser chrome or desktop. Inspect each at full size and at README width, including panel titles, paths, tooltips and report links. Check PNG metadata too. Exclude account names, hostnames, local paths, addresses, tokens and session IDs. Reframe and recapture if any are visible.
- Check the [README](../README.md) version badge, prompts, alt text, measurements, layer heights, weights and slicer version against the new images. Keep [credits and changes](../THIRD_PARTY_NOTICES.md#readme-example-screenshots) current, including the source revision, checksum, edits and license for each model and derived screenshot.
- Review the staged filenames and PNG sizes. Keep the model, comparison data, browser profile and slicer output outside the checkout.
