# print-review

A shared space where agents and humans review 3D models and how they will print.

print-review is a Copilot plugin that contains a **canvas**, a side-panel 3D viewer. You and an
agent both drive it. You can load STLs, compare them with a baseline, step a section plane
through print heights, measure walls, holes, gaps, distances and angles, pin findings and
capture screenshots as evidence. The project is building toward slicer-level inspection of
layers and artifacts. See the roadmap below.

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
`status`, `set_visibility`, `compare`, `remove`, `slice`, `list_profiles`, `inspect_settings`, `compare_slices`, `export_project`) and the review workflow.

A canvas reviews one model. You can work in the panel too. The toolbar has Fit, a View menu, the
Distance, Angle, Circle and Thickness tools, and Note. The **Model** tab is headed by the model, then
lists **Versions** (other revisions of the same part, from a git ref or another file), **Slices**
(every slice of it in the session workspace) and **Comparisons**. Pick two versions or two slices with **+** to
add a geometry or toolpath comparison; the agent adds them the same way, and anyone can remove one
(with Undo). An open comparison shows both sides in Flip, Overlay or Side by side, with the estimates
and settings that differ, or the volumes and diff report. **Section** cuts the model (never a
toolpath) on Z, X or Y: select the model, then drag the handle on the plane or type a position. A
shown toolpath gets one layer slider on the right; the Z section can follow it, but only when you
turn that on. The **Review** tab lists measurements and notes, numbered as they're pinned in the
view, where you can focus, hide, annotate, resolve or delete them. An unrelated model belongs in
its own canvas.
Reviews autosave to the session workspace; they're written into the repository only when you click
**Save review to repo** or ask.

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

- **M0, bootstrap:** viewer, optional baseline diff, section, screenshots, plugin layout and CI.
- **M1, measurement:** distances, angles, holes, clearance, volume and mass, minimum wall,
  section measurements, annotations, review files and screenshot overlays.
- **S2, toolpath viewer:** G-code toolpath layers (Bambu/Orca and Prusa dialects,
  `.gcode.3mf`) over the model section, with feature colours, layer stepping, per-layer
  statistics and move inspection.
- **Later milestones:** mesh analyses (thickness heatmaps, mesh health) and in-canvas
  slicing with layer inspection. The first target printer is a Bambu Lab H2D, single
  nozzle, with PETG.

## Licence

Copyright the print-review contributors. Licensed under the
[GNU Affero General Public License v3.0 or later](LICENSE) (`AGPL-3.0-or-later`).

Third-party code:

- [three.js](https://threejs.org/) r185, vendored under
  `com.github.copilot/extensions/print-review/vendor/three/`. MIT licence, kept in that folder.
