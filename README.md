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

```bash
copilot plugin install gregose/print-review
copilot plugin list        # print-review should be listed and enabled
```

To try a local checkout, run `copilot plugin install /path/to/print-review`. Local installs are
cached, so reinstall after you change the source. The canvas appears as `print-review`.
Its Node process starts the first time the canvas opens.

## Use

Ask the agent to open a model, for example "open models/part.stl in print review and show
me a section at 2 mm". The bundled skill
([`skills/print-review/SKILL.md`](skills/print-review/SKILL.md)) teaches agents the open
input, the actions (`load`, `diff`, `section`, `measure`, `annotate`, `list_findings`,
`save_review`, `screenshot`, `status`) and the review workflow. You can also orbit, toggle
layers, move the section slider, measure and add notes directly in the panel. Reviews
autosave to the session workspace; they're written into the repository only when you ask.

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
- **Later milestones:** mesh analyses (thickness heatmaps, mesh health) and in-canvas
  slicing with layer inspection. The first target printer is a Bambu Lab H2D, single
  nozzle, with PETG.

## Licence

Copyright the print-review contributors. Licensed under the
[GNU Affero General Public License v3.0 or later](LICENSE) (`AGPL-3.0-or-later`).

Third-party code:

- [three.js](https://threejs.org/) r185, vendored under
  `com.github.copilot/extensions/print-review/vendor/three/`. MIT licence, kept in that folder.
