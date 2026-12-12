---
name: print-review
description: Review 3D-printable STL models in the print-review canvas. Load meshes, compare them against an optional baseline, step a section plane through print heights and capture screenshots as evidence. Use when asked to inspect, compare or show an STL, or to check how a model will print.
---

# Print review

The `print-review` canvas is a shared 3D review space. You and the maintainer look
at the same scene. It produces **evidence, not verdicts**. Report what you saw and
measured, and do not call a model "accepted" or "printable" from the canvas alone.
A diff is an acceptance result only when a diff report says so, and even then quote
its status verbatim.

## Open

Call `open_canvas` with `canvasId: "print-review"`, a fresh `instanceId` and an
optional input:

| Field | Meaning |
|---|---|
| `checkout` | Absolute path of a git checkout. Relative paths and git refs resolve against it. Defaults to the session working directory. |
| `files` | Up to 8 STLs to load on open, in the same forms as `load`. |
| `title` | Panel title. Defaults to "Print review". |

Re-opening the same `instanceId` focuses the panel and keeps its scene.

## File forms

A file is one of:

- a path, either checkout-relative or absolute (`.stl`, binary or ASCII)
- `{ "path": "...", "ref": "<git ref>" }`, which reads the file at that ref without touching the working tree
- `{ "path": "...", "pinned": true, "manifest": "pins.json" }`, which reads a baseline pinned in a manifest
  `{"commit": "<sha>", "sha256": {"<path>": "<hex>"}}` (default `stl-baseline.json`) and reports whether the sha256 matches

Each form can also take a `label`.

## Actions

Call `invoke_canvas_action` with the `instanceId`. Run actions one at a time,
because each one changes the shared scene.

| Action | Use |
|---|---|
| `load` | Load `files` as plain layers (`replace` defaults to true) and fit the view. Returns bounds in mm. |
| `diff` | Optional comparison. Pass `candidate` with a `baseline` for a visual overlay, or a `diffDir` holding `report.json` plus `added`/`removed`(`-outside`) STLs to show the changed material and quote the report. |
| `section` | Move the cut plane. Use `axis` (default `z`) with one of `position` (mm), `height` (mm above the lowest point, i.e. print height) or `fraction` (0–1). Returns the outline length and bounds at that layer. |
| `screenshot` | Return a PNG of the current view, optionally from a `camera` preset (`iso`, `top`, `bottom`, `front`, `back`, `left`, `right`). Pass `saveTo` to also write the file. It needs the panel to be visible (`view_not_attached` otherwise). |
| `status` | Read-only summary of layers, bounds, section, diff report and attached views. |

## Review workflow

1. Open the canvas with the model, and run `status` to read its bounds and size.
2. Take a screenshot from `iso`, then from `top` or `front` for whatever needs a closer look.
3. Step the `section` through print heights: the first layers, any overhang or bridge
   starts, thin features and the top. Compare outline lengths and bounds between steps.
   A sudden change can mean an island, a gap or a feature that is thinner than expected.
4. If you have a baseline, run `diff` and check where material was added or removed.
5. Report your findings with the screenshots, section heights and numbers. State any
   uncertainty, and leave the acceptance decision to the maintainer or the slicer evidence.

## Where to save files

Session artifacts, such as screenshots taken while working, go in the session
workspace. Write into the repository (for example `saveTo: "docs/review/part-iso.png"`)
only when the maintainer asks for the file to be kept with the project.
