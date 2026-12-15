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
| Inspect print settings | Discover supported settings, units and ranges. Check requested overrides against the G-code and compare the resulting commands, estimated time and filament. |
| Account for supports | Compare support, interface, transition, raft and draft shield material counted from the paths, separately from slicer estimates. |
| View toolpaths | Browse sliced layers and extrusion paths, filter by feature type and inspect individual moves. Compare two slices using Overlay, Flip or Side by side. |
| Export a project | Export a reviewed Bambu Studio slice as an editable `.3mf`. Bambu Studio writes the project; print-review re-slices it and checks the settings, model placement and toolpath. |

## Working with your agent

Ask for what you want to inspect. The bundled skill gives the agent the tools to load models, measure and section them, slice, inspect settings, compare results, leave notes, capture screenshots and export projects. You don't need to memorize action names.

You can explore the model yourself while the agent works in the same canvas. Measurements and notes have shared numbers, so "check finding 4" refers to the same item for both of you. Findings can belong to a particular comparison, keeping the explanation with the versions or slices it describes. Comparisons are labelled by their two versions or slices and can carry a short summary.

The session saves the scene, comparisons and slice artifacts. **Save review to repo** writes a JSON copy of the findings and placements, not the models or slices. It doesn't commit anything.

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

These examples use the [tube](fixtures/tube.stl) and [overhang tee](fixtures/overhang-tee.stl) from this repository. The toolpaths come from OrcaSlicer 2.5.3.

### Measure a hole at a print layer

> Open `fixtures/tube.stl`. Slice it in OrcaSlicer for the Prusa MK4S with a 0.4 mm nozzle and 0.2 mm layers. Show just layer 30, link the Z section and measure the hole in that section.

![The section through the tube shows the infill between its walls. Review lists the 6.00 mm hole as measurement 1.](docs/images/model-measurement.png)

The rail shows where the layer **ends** (6 mm). The linked section cuts the model at the layer's **midpoint** (5.9 mm). The 6.00 mm diameter is measured on the model, not a prediction of the printed hole.

Use **Line types** to hide or show paths. **Section** turns the cut on or off. With a matching placed slice visible, the chain button beside Z unlinks the cut so you can move it independently. Press it again to follow the layer. Turning the cut off preserves that choice. X and Y cuts always use the STL axes.

### Compare revisions and leave a note

> Compare the original tee with my shorter version. Use my diff report to highlight removed material and pin a note on the new edge asking for a clearance check.

![Geometry Overlay shows a blue strip at the end of the grey tee and a comparison note pinned to the new edge.](docs/images/geometry-comparison.png)

Here the flat arm was shortened from 12 to 6 mm. The example uses a synthetic revision and a [supplied diff report](docs/development.md#diff-report-format). Blue is only in A, amber only in B and grey in both. Without a report, Overlay fades A under B and shows volume differences, not classified regions. Geometry comparisons use the original STL coordinates, regardless of print placement.

### Compare orientations and support material

> Slice `fixtures/overhang-tee.stl` upright and rotated 90° about X. Use OrcaSlicer, the X1 Carbon 0.4 mm preset, Textured PEI Plate and automatic normal supports with two top and bottom interface layers for both. Compare support material and show the paths through 9.6 mm.

![Upright tee with green support on the left, rotated tee without support on the right, and the estimates and support breakdown beside them.](docs/images/toolpath-comparison.png)

This is a **pose comparison**. Across the full print, the upright paths account for 0.77 g of support including interface, versus none observed after rotation. OrcaSlicer estimated 3.70 g and 2.92 g of total filament respectively. Don't add the path counts to the estimates. A base shared by raft and support is reported separately, not counted twice.

In **Versions**, expand a version and choose **+ Add placement** to rotate it or put a face down.
Expanding a version doesn't switch models. Select a placement to see its **Slices**. The line below
**Slices** names the version and placement. Both slicers use that placement unless you specify another. Showing a
saved slice recalls its placement; hiding its paths leaves the part in place.

Use the trash icon to remove a custom placement after removing its slices from the list.
Removing the active placement returns that version to **Upright**. **Undo** restores it.
The STL and slice files stay on disk.

**Comparisons** can use slices from any version or placement. Different orientations open **Side by side** on level beds; otherwise toolpaths open in **Flip**. One rail follows the taller print and marks the shorter one finished above its top. **Overlay** compares paths in bed coordinates across the displayed layer window, not just the top layer. Drag the lower handle to narrow it. The window includes at most 200 layers below the current one.

### Isolate one setting and hand off a slice

> Find the supported wall counts in Bambu Studio for my printer. Slice the same model in the same placement with the same presets, first with two walls and then with four. Check what the slicer recorded, whether the commands changed and how the time and filament estimates compare.

An override can appear in the G-code settings without changing any commands for this model. If you change several settings, the comparison reports their combined effect. Different layer schedules can be viewed by height but don't get per-layer deltas.

When you're ready to take a reviewed Bambu slice back to the slicer, ask:

> Export my chosen slice as an editable Bambu Studio project and tell me whether it passes re-slice verification.

Settings discovered only by a sample slice can be used for slicing but not project export. Keep an unverified project for inspection only. Do the final preview and send to the printer in Bambu Studio; print-review never submits a print job.

## Requirements and support

The plugin checks the installed slicer's identity, command-line capabilities and profile format rather than requiring a particular release. These are the versions tested so far:

| Component | Required | Tested with |
|---|---|---|
| Bambu Studio | Signed app, supported CLI options and JSON vendor profiles; slicing and export use one model, one plate and one filament | 02.09.02.62 |
| OrcaSlicer | Signed app, supported CLI options and format-2 preset caches | 2.5.3 |
| Slicing host | macOS with `sandbox-exec` and `codesign` | macOS on Apple silicon |
| Model review and toolpaths | Copilot with canvas support | Copilot app and CLI on macOS |

Slicers are found in `/Applications` or `~/Applications`. For another location, set `PRINT_REVIEW_BAMBUSTUDIO` or `PRINT_REVIEW_ORCASLICER` to the app path, or give that path to the agent. See the [agent guide](skills/print-review/SKILL.md) for supported inputs and file formats.

Toolpaths show nominal extrusion paths, not a simulation of the printed shape. Measurements and estimates are evidence for review, not a printability verdict.

## More information

- [Agent guide](skills/print-review/SKILL.md): supported operations and examples.
- [Security](SECURITY.md): input handling, slicer isolation and their limits.
- [Development](docs/development.md): architecture and local development.
- [Changelog](CHANGELOG.md): release history.

## License

[MIT](LICENSE) for first-party code and documentation. Third-party components and upstream material in slicer-output fixtures retain their own licenses; see [third-party notices](THIRD_PARTY_NOTICES.md).

print-review is an independent project. It is not affiliated with or endorsed by Bambu Lab, OrcaSlicer or GitHub. Bambu Studio and OrcaSlicer are installed by you and are not bundled.
