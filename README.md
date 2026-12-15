<p align="center">
  <img src="assets/logo.png" alt="print-review logo: an isometric cube sliced at half height" width="144" height="144">
</p>

# print-review

print-review is a Copilot plugin for reviewing 3D models and preparing prints in a shared canvas. You and your agent can inspect the same model, measure features, compare revisions and print settings, and export an editable Bambu Studio project.

## What it does

| Task | What you can do |
|---|---|
| Review a model | Load an STL from a file or Git revision. Cut sections to inspect its interior; measure holes, wall thickness, distances, clearances, angles and overall dimensions. |
| Compare revisions | Keep versions of the same model together and compare their geometry using Overlay, Flip or Side by side. |
| Place a model | Preview a rotation or put a face down on the level bed before slicing. Keep several placements per version without changing the STL. |
| Slice | Choose compatible printer, nozzle, process and filament presets from your installed Bambu Studio or OrcaSlicer, then adjust settings such as walls, infill and supports (with or without interface layers, checked against what the slicer produced). Keep the saved slices with the model review. |
| Inspect print settings | Check the settings actually used by the slicer against those requested. Compare slices to see which settings changed and how their estimated time, filament and toolpaths differ. |
| View toolpaths | Browse sliced layers and extrusion paths, filter by feature type and inspect individual moves. Compare two slices using Overlay, Flip or Side by side. |
| Export a project | Export a reviewed Bambu Studio slice as an editable `.3mf`. Bambu Studio writes the project; print-review re-slices it and checks the settings, model placement and toolpath. |

## Working with your agent

Ask for what you want to inspect. The bundled skill gives the agent the tools to load models, measure and section them, slice, inspect settings, compare results, leave notes, capture screenshots and export projects. You don't need to memorize action names.

You can explore the model yourself while the agent works in the same canvas. Measurements and notes have shared numbers, so "check finding 4" refers to the same item for both of you. Findings can belong to a particular comparison, keeping the explanation with the versions or slices it describes. Comparisons are labelled by their two versions or slices and can carry a short summary.

The review saves to the session workspace, including measurements, notes, versions, placements, loaded slices and comparisons, so you can return to it later.

## Quick start

Use the GitHub Copilot app or the Copilot CLI with canvas support:

```bash
copilot plugin marketplace add gregose/print-review
copilot plugin install print-review@gregose
```

Then ask the agent, for example:

> Open `my-model.stl` in print-review. Show it from the front and pin its overall dimensions.

For automated slicing, also install [Bambu Studio](https://bambulab.com/en/download/studio) or [OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer/releases) on a Mac. print-review discovers the installed app and its presets. Model review works without a slicer.

To update:

```bash
copilot plugin marketplace update gregose
copilot plugin update print-review@gregose
```

Reload extensions in any open session, or resume the session, to use the updated plugin.

## Example prompts

The screenshots use the [Copilot mascot STL](https://github.com/martinwoodward/octoprints/blob/d5c2b0d7807463a1a559c8f97f907ceaaf3426fe/models/copilot/copilot.stl) by Martin Woodward. The model and screenshots are [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/); see the [credits and changes](THIRD_PARTY_NOTICES.md#readme-example-screenshots).

**Measure and section a model**

> Open `copilot.stl` in print-review. Pin its overall dimensions, then show a horizontal section 6.5 mm above the bottom of the model.

![The section plane cuts through the mascot, and measurement 1 shows its overall dimensions.](docs/images/model-measurement.png)

*The section is at 6.5 mm; the pinned measurement shows the full model: 18.22 × 15.60 × 14.42 mm.*

**Compare a design change**

The example below compares the original with `copilot-earpiece.stl`, a copy with one earpiece widened. Substitute any two revisions of your own model.

> Overlay `copilot-earpiece.stl` on `copilot.stl` from the front. Make the revised model translucent so I can see where the earpiece extends past the original.

![Front overlay of both models, with a blue extension visible at the edge of one earpiece.](docs/images/geometry-comparison.png)

*The blue earpiece extends 2 mm past the original. The rest of the model lines up.*

**Leave a review for someone else**

> Add a note at the widened earpiece asking the reviewer to check the clearance on that side. Save the review and capture a screenshot.

### Compare print settings and hand off a slice

> Place `bracket.stl` at 30° about X. Show a section 5 mm above the bed, then slice it in that position.

In **Versions**, expand a version and choose **+ Add placement** to rotate it or put a face down.
Expanding a version doesn't switch models. Select a placement to see its **Slices**. The line below
**Slices** names the version and placement. Both slicers use that placement unless you specify another. Showing a
saved slice recalls its placement; hiding its paths leaves the part in place. With paths visible,
the Z section follows the layer rail to the middle of each layer. The chain button in the Section
controls unlinks them, so the cut and the layer move on their own, and links them again. X and Y
stay independent.

Use the trash icon to remove a custom placement after removing its slices from the list.
Removing the active placement returns that version to **Upright**. **Undo** restores it.
The STL and slice files stay on disk.

**Comparisons** can use slices from any version or placement. For example: "Compare the upright
slice with the tilt. How much support material does each use?" Different orientations open side
by side on level beds, with one print-height rail through the taller print.

Use the same model, placement and presets in both slices so the comparison isolates the settings:

1. **Slice:** "Slice `copilot.stl` with Bambu Studio for the H2D with the 0.4 mm right nozzle, Bambu PETG HF, the 0.20 mm Standard process and the High Temp Plate. Use 2 walls and 15% infill for the baseline, and 4 walls and 30% infill for the candidate."
2. **Inspect:** "Check what wall count and infill both slices actually used."
3. **Compare:** "Compare the two slices. Show the changed settings and the difference in estimated time and filament."
4. **View:** "Show both toolpaths side by side from the first layer through 6.6 mm so I can compare the walls and infill in context."

![Layers 1 through 33 of both slices, with denser infill and more walls in the candidate and estimated time and filament shown alongside.](docs/images/toolpath-comparison.png)

*Both views show layers 1–33. At the top (6.6 mm), the extra walls and denser infill are visible. Bambu Studio estimated 1 min 13 s more time and 0.46 g more filament for the candidate.*

When you're ready to take a reviewed Bambu slice back to the slicer, ask:

> Export my chosen slice as an editable Bambu Studio project and tell me whether it passes re-slice verification.

## Requirements and support

The plugin checks the installed slicer's identity, command-line capabilities and profile format rather than requiring a particular release. These are the versions tested so far:

| Component | Required | Tested with |
|---|---|---|
| Bambu Studio | Signed app, supported CLI options and JSON vendor profiles; slicing and export use one model, one plate and one filament | 02.09.02.62 |
| OrcaSlicer | Signed app, supported CLI options and format-2 preset caches | 2.5.3 |
| Slicing host | macOS with `sandbox-exec` and `codesign` | macOS on Apple silicon |
| Model review and toolpaths | Copilot with canvas support | Copilot app and CLI on macOS |

Slicers are found in `/Applications` or `~/Applications`. For another location, set `PRINT_REVIEW_BAMBUSTUDIO` or `PRINT_REVIEW_ORCASLICER` to the app path, or give that path to the agent. See the [agent guide](skills/print-review/SKILL.md) for supported inputs and file formats.

## More information

- [Agent guide](skills/print-review/SKILL.md): supported operations and examples.
- [Security](SECURITY.md): input handling, slicer isolation and their limits.
- [Development](docs/development.md): architecture and local development.
- [Changelog](CHANGELOG.md): release history.

## License

[MIT](LICENSE) for first-party code and documentation. The example screenshots, third-party components and upstream material in slicer-output fixtures retain their own licenses; see [third-party notices](THIRD_PARTY_NOTICES.md).

print-review is an independent project. It is not affiliated with or endorsed by Bambu Lab, OrcaSlicer or GitHub. Bambu Studio and OrcaSlicer are installed by you and are not bundled.
