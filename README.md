<p align="center">
  <img src="assets/logo.png" alt="print-review logo: an isometric cube sliced at half height" width="144" height="144">
</p>

# print-review

print-review is a Copilot plugin for reviewing 3D models and preparing prints in a shared canvas.
You and your agent can inspect the same model, measure features, compare revisions and print
settings, and export an editable Bambu Studio project.

## What it does

| Task | What you can do |
|---|---|
| Review a model | Load an STL from a file or Git revision. Cut sections to inspect its interior; measure holes, wall thickness, distances, clearances, angles and overall dimensions. |
| Compare revisions | Keep versions of the same model together and compare their geometry using Overlay, Flip or Side by side. |
| Slice | Choose compatible printer, nozzle, process and filament presets from your installed Bambu Studio or OrcaSlicer, then adjust settings such as walls, infill and supports. Keep the saved slices with the model review. |
| Inspect print settings | Check the settings actually used by the slicer against those requested. Compare slices to see which settings changed and how their estimated time, filament and toolpaths differ. |
| View toolpaths | See extrusion paths as beads, navigate layers, filter by feature type and inspect individual moves. Compare two slices using Overlay, Flip or Side by side. |
| Export a project | Export a reviewed Bambu Studio slice as an editable `.3mf`. Bambu Studio writes the project; print-review re-slices it and checks the settings, model placement and toolpath. |

<!-- PLACEHOLDER (screenshot): add a screenshot of the canvas here after the panel redesign lands. -->

## Working with your agent

Ask for what you want to inspect. The bundled skill gives the agent the tools to load models,
measure and section them, slice, inspect settings, compare results, leave notes, capture screenshots
and export projects. You don't need to memorize action names.

You can explore the model yourself while the agent works in the same canvas. Measurements and
notes have shared numbers, so "check finding 4" refers to the same item for both of you. Findings
can belong to a particular comparison, keeping the explanation with the versions or slices it
describes. Comparisons are labelled by their two versions or slices and can carry a short summary.

Model sectioning and toolpath layer navigation are separate. Use **Follow layer** when you want
the model's Z section to move with the selected print layer.

The review saves to the session workspace, including measurements, notes, versions, loaded slices
and comparisons, so you can return to it later.

## Quick start

Use the GitHub Copilot app or the Copilot CLI with canvas support:

```bash
copilot plugin marketplace add gregose/print-review
copilot plugin install print-review@gregose
```

Then ask the agent, for example:

> Open models/bracket.stl in print-review. Show a section through the mounting hole and measure its diameter.

For automated slicing, also install [Bambu Studio](https://bambulab.com/en/download/studio) or
[OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer/releases) on a Mac. print-review discovers the
installed app and its presets. Model review works without a slicer.

To update:

```bash
copilot plugin marketplace update gregose
copilot plugin update print-review@gregose
```

Reload extensions in any open session, or resume the session, to use the updated plugin.

## Example prompts

**Inspect a feature**

> Open models/bracket.stl. Measure the mounting hole and check the wall around it. Pin the measurements so I can inspect them.

**Compare a design change**

> Compare models/bracket.stl with the same file at main. Show the two versions side by side, then overlay them around the mounting hole.

**Leave a review for someone else**

> Add a note to this comparison at the changed hole, explaining what to check. Save the review and capture a screenshot.

### Example: choose print settings and export

Start with the same model and placement in both slices so the comparison isolates the settings.
These prompts form one conversation:

1. **Slice:** "Slice models/bracket.stl with Bambu Studio for the H2D 0.4 nozzle, Bambu PETG HF and the 0.20 mm Standard process on the High Temp Plate. Make a baseline with 2 walls and 15% infill, and a candidate with 4 walls and 30% infill. Keep all other settings and placement the same."
2. **Inspect:** "Check that both slices used the requested settings."
3. **Compare:** "Compare the baseline and candidate. Show the changed settings and estimated filament and print time."
4. **View:** "Show the two toolpaths side by side at 10 mm print height. Then overlay them and explain the difference around the mounting hole."
5. **Export:** "Export the candidate as an editable Bambu Studio project for me to review before printing."

<!-- PLACEHOLDER (GIF): add a recording of the slice → inspect → compare → view → export workflow after the panel redesign lands. -->

## Requirements and support

The plugin checks the installed slicer's identity, command-line capabilities and profile format
rather than requiring a particular release. These are the versions tested so far:

| Component | Required | Tested with |
|---|---|---|
| Bambu Studio | Signed app, supported CLI options and JSON vendor profiles | 02.09.02.62 |
| OrcaSlicer | Signed app, supported CLI options and format-2 preset caches | 2.5.3 |
| Slicing host | macOS with `sandbox-exec` and `codesign` | macOS on Apple silicon |
| Model review and toolpaths | Copilot with canvas support | Copilot app and CLI on macOS |

Slicers are found in `/Applications` or `~/Applications`. For another location, set
`PRINT_REVIEW_BAMBUSTUDIO` or `PRINT_REVIEW_ORCASLICER` to the app path, or give that path to the
agent. See the [agent guide](skills/print-review/SKILL.md) for supported inputs and file formats.

## Limits

- Bambu Studio slicing and export handle one model, one plate and one filament.
- Beads show nominal G-code line widths and layer heights. Time and material figures are slicer
  estimates, not measurements of a physical print.
- Minimum-wall searches sample the mesh. Use a section and a local measurement to examine a
  suspect area.
- Review the exported project in Bambu Studio before printing. Sending it to the printer happens
  there.

## More information

- [Agent guide](skills/print-review/SKILL.md): supported operations and examples.
- [Security](SECURITY.md): input handling, slicer isolation and their limits.
- [Development](docs/development.md): architecture and local development.
- [Changelog](CHANGELOG.md): release history.

## License

[MIT](LICENSE) for first-party code and documentation. Third-party components and
upstream material in slicer-output fixtures retain their own licenses; see
[third-party notices](THIRD_PARTY_NOTICES.md).

print-review is an independent project. It is not affiliated with or endorsed by Bambu Lab,
OrcaSlicer or GitHub. Bambu Studio and OrcaSlicer are installed by you and are not bundled.
