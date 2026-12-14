<p align="center">
  <img src="assets/logo.png" alt="print-review logo: an isometric cube sliced at half height" width="144" height="144">
</p>

# print-review

**Review 3D models and how they will print, together with your Copilot agent, in a shared canvas.**

print-review is a Copilot plugin with a side-panel 3D canvas that you and an agent both drive. It
produces **evidence, not verdicts**: it never declares a model accepted or printable. Any pass or
fail comes from a separate tool's report, which the canvas quotes verbatim.

## What it does

**Review models**
- Load STLs from paths, git refs or sha256-pinned baselines, and overlay a candidate on a baseline
  with a diff report.
- Step a section plane through print heights, with measured outlines.
- Measure distance, point-to-plane, clearance, angle, hole and boss diameter, extents (volume,
  area, mass), wall thickness at a point, and a sampled minimum wall.
- Pin findings, save the review and capture screenshots as evidence.

**Slice**
- Slice with the Bambu Studio or OrcaSlicer you have installed, for any printer, process and
  filament preset the app ships, plus explicit setting overrides.
- Incompatible presets and unknown settings are refused before the slicer runs.

**Inspect and compare**
- `inspect_settings`: what the slicer actually used, read from its own G-code, against what was
  requested. Anything the slicer doesn't report is shown as unavailable, never as zero.
- `compare_slices`: whether two slices are a controlled comparison, which settings changed, and
  the estimated time, filament, per-feature and per-layer differences.

**View toolpaths**
- Sliced G-code (Bambu, Orca and Prusa dialects, plain or `.gcode.3mf`) drawn as beads at the
  slicer's line width and layer height, aligned with the model.
- Step through layers with the section following, colour by feature role and hide roles, and get
  per-layer statistics or details of a single move.

**Export**
- Turn a reviewed Bambu Studio slice into an editable Bambu Studio project (`.3mf`) with the same
  presets, overrides and placement. Bambu Studio writes it; print-review then slices the project
  again on its own and only calls it verified if the settings and toolpath match.

<!-- PLACEHOLDER (screenshot): add a screenshot of the canvas here after the panel redesign lands. -->
> _Screenshot to come._

<!-- PLACEHOLDER (GIF): add a short GIF of the slice → inspect → compare → view → export workflow here after the panel redesign lands. -->
> _Workflow GIF to come._

## Quick start

You need the GitHub Copilot app or the Copilot CLI with canvas support. This repository is its own
plugin marketplace:

```bash
copilot plugin marketplace add gregose/print-review
copilot plugin install print-review@gregose
copilot plugin list        # print-review should be listed and enabled
```

Then ask the agent, for example:

> Open models/part.stl in print review and show me a section at 2 mm.

For slicing, also install [Bambu Studio](https://bambulab.com/en/download/studio) or
[OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer/releases) on a Mac. Keep a single
print-review install enabled; the Copilot app and CLI share installed plugins.

**Updating.** Run `copilot plugin marketplace update gregose`, then
`copilot plugin update print-review@gregose`. **Then reload extensions in every session that was
already open, or resume it.** A running session keeps the copy of the canvas it started with; until
it reloads, its first canvas call after the update fails with "did not register its advertised
contribution … declaration withdrawn". Open panels come back from their saved scene after the
reload, and the canvas `status` action reports the running version and build hash.

To try a local checkout without installing it, start Copilot with `--plugin-dir <checkout>`.

## Example prompts

The bundled skill ([`skills/print-review/SKILL.md`](skills/print-review/SKILL.md)) teaches the
agent the actions and this loop:

1. **Slice:** "Slice models/bracket.stl in Bambu Studio for the H2D 0.4 nozzle with Bambu PETG HF on
   the High Temp Plate, once as is and once with 4 walls and 30 % infill."
2. **Inspect:** "Check the candidate slice used the settings I asked for."
3. **Compare:** "Compare the two slices: what changed, and how do time and filament differ?"
4. **View:** "Show the candidate's toolpaths at layer 40 and tell me what the outer wall is doing
   near the hole."
5. **Export:** "Export the candidate as a Bambu Studio project I can open and print."

Other useful prompts:
- "Diff models/part.stl against the version at main and show me where it changed."
- "Measure the thinnest wall and the diameter of the mounting hole."
- "Which OrcaSlicer processes fit the Prusa MK4S 0.4 nozzle?"

## Requirements and support

Slicers are found in `/Applications` or `~/Applications`, or at a path given by
`PRINT_REVIEW_BAMBUSTUDIO` / `PRINT_REVIEW_ORCASLICER` or the action's `bambustudio` /
`orcaslicer` input. There is no version to match: each app is checked for what slicing needs.

| | Required (checked when found) | Tested with |
|---|---|---|
| Bambu Studio | App signed by Bambu Studio's developer team (`T3UBR9Y3B2`); the command-line options print-review uses; JSON vendor profiles | 02.09.02.62 |
| OrcaSlicer | App signed by OrcaSlicer's developer team (`XQK7C38HH5`); the command-line options print-review uses; preset caches in format 2 | 2.5.3 |
| Slicing host | macOS with `sandbox-exec` and `codesign` | macOS on Apple silicon |
| Viewer, measurement, toolpath viewing | The Copilot canvas | Copilot app and CLI on macOS |

A missing app, a failed signature check or a missing capability is reported by name; print-review
never falls back to an unchecked or unsandboxed run.

## Limits

- Slicing is macOS only. Model review and toolpath viewing work wherever the canvas runs.
- Bambu Studio slicing and export handle one model, one plate and one filament.
- Toolpaths are nominal: the G-code's line widths and layer heights, not a simulation of the
  printed shape.
- Times, filament and weights are slicer estimates, not measured print results.
- The minimum-wall result is a sampled estimate, not a proven global minimum.
- An exported project is checked by re-slicing it and by replaying how Bambu Studio loads project
  settings. Open it in Bambu Studio for the final check before printing; print-review never sends
  anything to a printer.

## How it stays safe

- The panel is served from a loopback-only server behind a random per-panel token, with a restrictive
  Content-Security-Policy. It has no file-listing or arbitrary-path endpoint.
- Slicers run as the installed, signed apps under a macOS sandbox: no network, no window server,
  writes only to a temporary job folder. Arguments are passed directly, never through a shell.
- Slicer app identity is checked with `codesign`. Bambu Studio is checked again right before every
  launch; OrcaSlicer is re-checked whenever its plist, binary or
  bundled profiles change.
- Your own slicer profiles and settings are never read or written. Each job gets a temporary
  profile folder.
- Reviews and slices are written to the session workspace; the repository is written to only when
  you ask.

See [SECURITY.md](SECURITY.md) for details and how to report a vulnerability.

## License

Copyright the print-review contributors. Licensed under the
[GNU Affero General Public License v3.0 or later](LICENSE) (`AGPL-3.0-or-later`). Third-party
code and its licences are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md); changes are
in [CHANGELOG.md](CHANGELOG.md), and architecture and development notes in
[docs/development.md](docs/development.md).

print-review is an independent project. It is not affiliated with or endorsed by Bambu Lab,
OrcaSlicer or GitHub. Bambu Studio and OrcaSlicer are installed by you and are not bundled.
