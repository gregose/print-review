# print-review

A shared space where agents and humans review 3D models and how they will print.

print-review is a Copilot plugin that contains a **canvas**, a side-panel 3D viewer. You and an
agent both drive it. You can load STLs, compare them with a baseline, step a section plane
through print heights, measure walls, holes, gaps, distances and angles, pin findings and
capture screenshots as evidence.

It also slices: with the OrcaSlicer or Bambu Studio you have installed, an agent can slice a model
for any printer, process and filament preset, read back the settings the slicer actually used,
compare a baseline and a candidate slice, inspect the toolpaths layer by layer as beads over the
model, and, for Bambu Studio, hand the reviewed settings back as an editable project.

The canvas produces **evidence, not verdicts**. It never declares a model accepted or
printable. Any pass or fail comes from a separate tool's report, which the canvas quotes
verbatim.

## Install

You need the GitHub Copilot app or the Copilot CLI with canvas support.

This repository is its own plugin marketplace (`.github/plugin/marketplace.json`):

```bash
copilot plugin marketplace add gregose/print-review
copilot plugin install print-review@gregose
copilot plugin list        # print-review should be listed and enabled
```

Slicing (the `slice` and `list_profiles` actions) also needs OrcaSlicer on a Mac: install it from
[its releases](https://github.com/OrcaSlicer/OrcaSlicer/releases). There is no version to match:
print-review finds the app, checks its signature and checks that its command line and profile format
have what slicing needs. It looks in `/Applications` and then `~/Applications`; for another location,
set `PRINT_REVIEW_ORCASLICER` to the `.app` path or pass `orcaslicer` to the action. Slicing has been
tested with OrcaSlicer 2.5.3 on Apple silicon. Everything else works without OrcaSlicer, and slicing
is macOS only for now.

To slice with Bambu Studio's own presets instead (`engine: "bambu"`), install
[Bambu Studio](https://bambulab.com/en/download/studio); it is found and checked the same way
(`PRINT_REVIEW_BAMBUSTUDIO` or the `bambustudio` input for another location). Bambu Studio slicing
is single material for now and has been tested with Bambu Studio 02.09.02.62 on Apple silicon. A
reviewed Bambu Studio slice can be exported as an editable Bambu Studio project, verified by slicing
it again on its own (`export_project`).

The Copilot app uses the same installed plugins. Keep one print-review install enabled: two
providers for the same canvas make every open ambiguous.

To update, run `copilot plugin marketplace update gregose` and then
`copilot plugin update print-review@gregose`.

**After updating, reload extensions in every session that was already open, or resume it.** Each
session runs its own copy of the extension. It registers the canvas once, when it starts, from the
`extension.json` it was started from, and it cannot re-register. Once the host picks up the updated
plugin, it compares the new `extension.json` with what the running copy registered. Any difference,
even a changed action description, makes the first canvas call in that session fail with
`... did not register its advertised contribution print-review with matching metadata; declaration
withdrawn`. Calls after that reach the old code again. Reloading starts the new build, and open
panels come back from their saved scene. The canvas `status` action reports the running build
(plugin version and a content hash), so you can confirm the reload took.

To try a local checkout without installing it, start Copilot with
`--plugin-dir /path/to/print-review`. The canvas appears as `print-review`; its Node process starts
the first time the canvas opens.

## Use

Ask the agent to open a model, for example "open models/part.stl in print review and show
me a section at 2 mm". The bundled skill
([`skills/print-review/SKILL.md`](skills/print-review/SKILL.md)) teaches agents the open
input, the actions (`load`, `diff`, `section`, `measure`, `annotate`, `list_findings`,
`save_review`, `load_gcode`, `goto_layer`, `layer_stats`, `inspect_path`, `screenshot`,
`status`, `slice`, `list_profiles`, `inspect_settings`, `compare_slices`, `export_project`) and the review workflow. You can also orbit, toggle
layers, move the section slider, measure and add notes directly in the panel. Reviews
autosave to the session workspace; they're written into the repository only when you ask.

### Print-settings review

For a question like "should this part have 4 walls and 30 % infill?", the agent runs the whole loop
in the canvas:

1. **Slice** a baseline and a candidate that differs only in the settings under review
   (`list_profiles`, `slice`; `engine: "bambu"` for Bambu Studio's own presets).
2. **Inspect** what the slicer actually used (`inspect_settings`): requested overrides against the
   G-code's effective settings, with anything missing reported as unavailable.
3. **Compare** the two (`compare_slices`): whether the comparison is controlled, which settings
   changed, and the estimated time, filament and per-feature deltas.
4. **View** the toolpaths over the model (`load_gcode`, `goto_layer`, `layer_stats`,
   `inspect_path`), drawn as beads of the slicer's line width and layer height, with the section
   following the layer.
5. **Export** the chosen Bambu Studio slice as an editable project (`export_project`). Bambu Studio
   writes it; print-review slices it again on its own and checks the settings and toolpath match
   before calling it verified. Open it in Bambu Studio for the final preview and to print.

### Support

Requirements are checked when a slicer is found; there's no version to match. The versions listed
are the ones tested, not a requirement.

| | Needs | Tested |
|---|---|---|
| OrcaSlicer | Signed app, the command-line options print-review uses, preset caches in format 2 | 2.5.3 |
| Bambu Studio | Signed app, the command-line options print-review uses, JSON vendor profiles | 02.09.02.62 |
| Host | macOS (slicing runs under `sandbox-exec`) | macOS on Apple silicon |

Limits:

- Slicing is macOS only. The viewer and measurements work anywhere the canvas runs.
- Bambu Studio slicing and export handle one model, one plate and one filament.
- Toolpaths are nominal: the G-code's line widths and layer heights, not a simulation of the
  printed shape.
- Times, filament and weights are slicer estimates, not measured print results.
- An exported project is checked by replaying Bambu Studio's project-load rule and by slicing it
  again; open it in Bambu Studio before printing.

## Layout

| Path | Contents |
|---|---|
| `plugin.json` | Agent Plugins 1.0.0 manifest |
| `skills/print-review/` | Agent skill for using the canvas |
| `com.github.copilot/extensions/print-review/` | The canvas extension (no build step, no runtime dependencies) |
| `fixtures/` | Analytic STLs (known walls and holes) that the measurement tests check against |
| `test/`, `scripts/` | `node --test` suites (run with the command in `docs/development.md`) and the manifest and hygiene checks |
| `docs/development.md` | Architecture, security model, practices and the live checklist |

## Roadmap

Shipped:

- **0.1 and 0.2, viewer and measurement:** viewer, optional baseline diff, section,
  screenshots, distances, angles, holes, clearance, volume and mass, minimum wall, annotations,
  review files, and scenes restored across reloads.
- **0.3, slicing and print-settings review:** G-code toolpaths (Bambu/Orca and Prusa dialects,
  `.gcode.3mf`) drawn as beads over the model section, slicing with the installed OrcaSlicer or
  Bambu Studio, settings inspection and slice comparison, and verified editable Bambu Studio
  project export.

Later: mesh analyses (thickness heatmaps, mesh health), multi-material and multi-plate Bambu
Studio jobs, and hosts other than macOS for slicing.

## Licence

Copyright the print-review contributors. Licensed under the
[GNU Affero General Public License v3.0 or later](LICENSE) (`AGPL-3.0-or-later`).

Third-party code:

- [three.js](https://threejs.org/) r185, vendored under
  `com.github.copilot/extensions/print-review/vendor/three/`. MIT licence, kept in that folder.
