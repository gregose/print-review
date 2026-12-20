---
name: print-review
description: Use the print-review canvas to inspect, measure, section, orient or compare STL models, review G-code or prepare a print. Slice with an installed OrcaSlicer or Bambu Studio on macOS, tune and save local OrcaSlicer filament presets, discover supported settings, compare commands, support material and toolpaths, export an editable Bambu Studio project, record findings and capture screenshots.
---

# Print review

Use the shared `print-review` canvas to show the user where a part needs work and how
to improve it. Lead with a recommendation, point to the measurement or layer that
supports it and flag the risk plainly. For example, after checking the paths:
“The 0.6 mm rib gets a single line with this 0.4 mm nozzle. For a stronger rib, try
0.9 mm and re-slice to check for two lines.” Check the actual line count before
claiming it; nozzle diameter alone won't tell you. Quote a supplied diff status verbatim.

## Open

Call `open_canvas` with `canvasId: "print-review"`, the panel's `instanceId` and an
optional input:

| Field | Meaning |
|---|---|
| `checkout` | Absolute path of a git checkout. Relative paths and git refs resolve against it. Defaults to the session working directory. |
| `files` | The model to review, in the same forms as `load`. The first file is the model; more files of the same path become versions, and unrelated files go under "Other models" with a warning. Open an unrelated model in its own canvas (a new `instanceId`). |
| `title` | Panel title. Defaults to "Print review". |

Reuse the model's existing canvas. Reopen a closed one with the same `instanceId` and no
replacement input. Use a fresh canvas for a different part.

## File forms

A file is one of:

- a path, either checkout-relative or absolute (`.stl`, binary or ASCII)
- `{ "path": "...", "ref": "<git ref>" }`, which reads the file at that ref without touching the working tree
- `{ "path": "...", "pinned": true, "manifest": "pins.json" }`, which reads a baseline pinned in a manifest
  `{"commit": "<sha>", "sha256": {"<path>": "<hex>"}}` (default `stl-baseline.json`) and reports whether the sha256 matches

For a display `label`, use an object, for example `{ "path": "part.stl", "label": "Original" }`.

## Actions

Call `invoke_canvas_action` with the `instanceId`. Run scene changes one at a time
and check `status` before relying on the current view.

| Action | Use |
|---|---|
| `load` | Load `files` (`replace` defaults to true) and fit the view. The first file is the model. With `version: true`, add the files as versions of the loaded model instead (another git ref or file of the same part); a version whose centre is far from the model's gets a frame warning. Returns bounds in mm and any `warnings`. |
| `place` | Preview the model on the bed before slicing. Give `placement` to create or reuse a pose, or `id` from `status.placements` to select one. Optional `version` is a loaded version id. Returns the active placement, including its `options` and preview matrix `toBed`. Hides paths without modifying them or the STL. |
| `diff` | Replaces the scene. Give `baseline` and at least one of `candidate` (classify both solids) or `diffDir` (external `report.json` and optional added/removed meshes). Supply both for a report with both versions. Check `diff.inputHashCheck` before quoting the report. Opens Overlay and returns `comparisonId` and `material`; optional `summary` is one line saying what B tests. |
| `compare` | `op: "add"` with `kind`, `a` and `b` (`geometry`: version ids; `toolpath`: toolpath keys), optional `show` and `summary` (one line saying what B tests). Returns `id` and, for a repeated pair, `existing: true`. `op: "show"` takes `id`, optional `mode` (`flip`, `overlay`, `side`) and `showing` (`a` or `b` for Flip). Use `retry: true` to rerun an interrupted Overlay. `op: "exit"` closes it; `op: "remove"` takes `id`. See comparison modes below. |
| `remove` | Remove an added version, custom placement, other model, toolpath (key or toolpath id) or comparison by `id`. Check `status.placements[].removable`: the base version and default Upright are protected. A placement with any attached toolpath, even hidden or unparsed, cannot be removed. Removing the active placement selects Upright on that version. Removing a version or toolpath also removes its comparisons. Questions and discussions keep their Subject and view; other findings move to the model. The panel offers Undo. Source and toolpath files stay on disk. |
| `section` | Cut models, never paths. Choose `axis` (starts at `z`), optional `position` (mm), `height` (mm above the lowest point) or `fraction` (0–1), and optionally `objects` (model ids or labels, or `all`). Z is continuous bed height until a placed toolpath is visible: then the Z cut is linked to the layer by default, following the rail at mid-layer, and an explicit position selects the containing layer. `layerLink: false` unlinks it (the cut stays on where it is and moves on its own); `layerLink: true` links it again at the current layer. X/Y and geometry comparisons use STL axes. Returns outline length and bounds, each model's `cut`, `layerLink` and, unless `measure: false`, loops, hole fits and minimum in-plane wall width with location. |
| `measure` | Measure in mm and draw the result in the view. See below. |
| `set_view` | Move the shared camera, choose `translucent` (false for Solid), or set the display together. `status.view` reports the saved inputs. |
| `set_model_color` | Give `object` (version or Other model ID or unique label) and `color`: Auto, Teal, Violet, Sky, Coral, Leaf, Indigo, Gold, Rose, Slate, Silver or `#RRGGBB`. `modelColor` returns the choice, assigned Auto color, displayed name and hex. This changes display across placements, not filament. |
| `select_review_item` | Give `itemId` from `list_findings` to open its view and highlight the item. Add `replyId` and zero-based `linkIndex` to follow one reply link instead. |
| `review_back` | Restore the previous view and selection. `status.review.canGoBack` says when Back is available. After measuring a source, `status.review.returnSource` identifies the intermediate `pair` or `toolpath` before the discussion. |
| `annotate` | Post `text` on the current view, optionally with a pin (`at`), `measurementId`, `severity` for a finding, `status`, `show: false` or `comparisonId`. Returns the item with its `no`, `itemId` and `subject`. Reply with `itemId`, `text` and optional `replyId` and `links`. Edit with `id`, delete an annotation or measurement with `remove`. |
| `analyze` | Wait for active analysis or rerun it. Returns `version`, `meshIntegrity` and, for a matching shown or specified toolpath, `featureSurvival`, `unsupportedExtrusion` and `supportInterface`. Use `toolpathKey` from `status.toolpaths[].toolpathKey` to select its parent, or `version` from `status.versions`. Give `region` (a modifier target in model mm: height, box, cylinder, sphere or STL mask) or a `regionId` from `status.regions` with `toolpathKey` to check unsupported extrusion and support interfaces inside it. Use `deep: false` to read current results immediately. |
| `list_findings` | Combine `subject`, `status`, minimum `severity`, `kind`, `inputHash`, `rule`, `category`, `source` and `needsDecision`. `subject` is what was reviewed, copied from `status` (each version, toolpath and comparison has one) or a returned item: `{"type":"toolpathComparison","a":"<toolpathKey>","b":"<toolpathKey>"}` finds notes on that pair only, not on either side. Other forms: `{"type":"version","sha256"}`, `{"type":"toolpath","key"}`, `{"type":"geometryComparison","a","b"}` and the fallback `{"type":"modelSet","reviewKey"}`. `kind: "measurement"` lists measurements only. `source` is who created an item (`createdBy`): `user`, `agent`, `user_or_agent` or `analysis` for every automated check, or one family: `mesh_integrity`, `feature_survival`, `unsupported_extrusion`, `support_interface`, `modifiers` or `reslice`. The Review panel's **Source** filter uses the same values. `scope: "session"` includes saved reviews; the default is the current canvas. `includeMeasurements: false` omits the separate measurement list. Each item has its local number `no` and durable `itemId`. |
| `save_review` | The review autosaves to the session workspace. `to: "checkout"` writes numbered items with their views, model colors and placements into the working tree (default `.print-review/<title>-<key>.json`, or a relative `.json` `path`). Models and toolpaths stay separate. It never commits. |
| `load_gcode` | Show a saved toolpath and recall its placement on the matching version. Give one of `toolpathKey`, `slice` (a session job ID), `sliceDir` (a folder with `job.json`) or `file` (`.gcode`, `.gco`, `.g` or `.gcode.3mf`, with optional `plate`). The bed stays level at Z 0. Hiding paths leaves the part in place. Measurements, picks and annotations stay in STL coordinates. Plain files stay in bed coordinates unless you pass `transform`. Returns `toolpathKey`, layers, filament and path per feature role, and `checks` against the G-code header. |
| `goto_layer` | Show a layer by `layer` (0-based), print `height` (bed Z), model `z` (when placement preserves +Z) or `step`, with `below` (layers shown dimmed underneath), `hidden` roles and `travel`. A linked Z cut tracks a visible placed toolpath at mid-layer; an unlinked one stays where it is. During a toolpath comparison `height` and `step` move the shared print-height rail and `rail` gives its height and any finished side. A `layer` on the shorter side moves the rail to that layer's height, so with different layer schedules the shown layer can differ by one. `measure: true` adds section measurements. |
| `layer_stats` | One layer's print Z and height, moves, path, filament and widths per role, time at commanded feedrates and the slicer's M73 estimate. |
| `inspect_path` | One move by `at` (nearest extrusion to a point), `line` (1-based G-code line) or `move`: role, width, height, speed, filament, volumetric flow and flow ratio. `from`/`to` use the path's frame; `fromBed`/`toBed` give bed coordinates. With a nonzero `extruder_offset`, `fromGcode`/`toGcode` give the coordinates as written and `extruderOffsetMm` gives the applied XY offset. |
| `screenshot` | Capture the 3D view, not the controls. The PNG includes measurements and pins unless `overlays: false` and a caption unless `caption: false`. The text result still includes the caption. Pass `saveTo` to also write the file. A `camera` preset (`iso`, `top`, `bottom`, `front`, `back`, `left`, `right`) affects only this capture. To move the shared view, use `camera` on `load`, `diff`, `load_gcode` or `goto_layer`. The most recently used attached view renders it (otherwise the most recently connected). If none is attached, check `status.renderer` for the reason (`view_not_attached`). |
| `list_presets` | `list_profiles` is an alias. List the installed slicer's printer (`type: "machine"`), process or filament presets. `type: "setting"` discovers typed overrides for `machine`, optional `process` and `filaments`. `engine`: `orca` (default, OrcaSlicer) or `bambu` (Bambu Studio). Pass `machine` (and `process`) to list only compatible presets; filter with `vendor`, `search`, `filamentType` or `nozzle`. Optional `orcaslicer` or `bambustudio`: the `.app` to use. |
| `save_slice_profile` | Save an inline setup or a job's `toolpathKey` without slicing. Optional `name`. Give `profileId` and `name` to rename, or `profileId` and `refresh: true` to accept a new installed resolution. Returns `profileId` and label. |
| `save_filament_preset` | Save an OrcaSlicer filament patch. Give `op` (`create` or `update`), `source`, `settings`, loaded `version`, `machine` and optional `process`, `buildPlate` and `placementId`. Give `name` and `storeId` for creation and `expectedSha256` for every local source. Returns field diffs, observed values, comparison, trial keys, backup and reload instructions. |
| `save_region` | Save a Region on the loaded model without slicing: a `target` (optionally with `source`), or a `toolpathKey` with a local modifier. Give `regionId` and `name` to rename. Returns `regionId`, label and the span on the selected placement. |
| `slice` | Slice a loaded `version` or one STL in `files`. Give `profileId` or inline `machine`, optional `engine`, `process`, `filaments` and `overrides`. Use `placementId` or `placement` to override the selected pose. A modifier takes `regionId` or `target`. Returns `toolpathKey`, `profileId`, `regionId` with a Region, `sliceId` and artifacts. |
| `inspect_settings` | A toolpath's effective settings (from its own G-code) against what `job.json` requested: presets, important settings by group with raw and typed values, override mismatches and unavailable fields. Give `toolpathKey`, `sliceId` or `sliceDir`; `keys` returns other config keys. See below. |
| `compare_slices` | Compare `baseline` and `candidate` (each `{toolpathKey}`, a job ID, `{sliceId}` or `{sliceDir}`): comparability, settings, command effect, totals, material, feature, role and (when schedules match) layer deltas. Normally requests a listing in Comparisons; `show: true` requests opening it, `summary` sets its one line (what B tests). Check `comparisonId` and `status`. For unlisted comparisons see [Trials](#trials). |
| `export_project` | Export a reviewed Bambu Studio toolpath (`toolpathKey`, `sliceId` or `sliceDir`) as an editable Bambu Studio project (`.3mf`), written by Bambu Studio and verified by slicing it again on its own. Optional `file` (the model, if not at the toolpath's recorded path) and `bambustudio`. See below. |
| `set_visibility` | Show or hide scene objects, as the eye buttons in **Inspect → Model** do: `objects` (ids or labels from `status.objects`; `toolpath`, `section` or `cut` for the section, or `all`) and `visible`. Hiding the section turns the cut off; whether Z is linked to the layer is a separate choice and is kept. Saved with the scene and restored. |
| `status` | Read-only summary of layers, bounds, section, diff report and review counts, `versions`, `otherModels`, `model` (its `key`), `regions` (with `span` or `spanError` on the selected placement), `sliceProfiles`, `toolpaths`, `comparisons` (with `by`: `agent` or `user`, `open`, `detail` and, for an open toolpath comparison, `rail`: its side, `heightMm` and `finished`), `compare` (the open one, its mode and side), `warnings`, `review.mergeNote`, `objects` (models with `visible` and `cut`, and the toolpath with `visible` and `parent`, the model it was sliced from), `section.layerLink`, plus readiness: `provider.build` (running version and content hash), `scene` (models loaded, last restore) and `renderer` (`state`, `ready`, `diagnosis`). |

## Mesh integrity

Read `meshIntegrity` on each loaded model or `status.versions[]`. Topology runs first, then
intersections and nesting run automatically. `pending` updates in place. For an `interrupted`
rule, report the retained findings, `coverage` and `reason`. **Retry** or `analyze` reruns
with a larger work budget. The 1,048,576-face cap stays fixed. Check `reason` for skipped
rules. If loading failed, `status.invalidInput`
describes the rejected file; the previous model stays loaded.

Use `list_findings` with e.g. `{"rule":"mesh.border","includeMeasurements":false}`. Refer to
the existing number and quote the perimeter and span. Use `analysis.location` for STL coordinates
in mm, zero-based face indices and edge endpoints. Pins start hidden; `annotate` with the existing
`id` and `show: true` reveals one. The user can select its number to open the affected region.

In the `analyze` result, compare `meshIntegrity.exact` with `meshIntegrity.grid` when a small gap
disappears in measurements. If `meshIntegrity.solid.volumeMm3` is null, report `solid.reason`
instead of estimating volume or mass. After a change, `load` with `version: true` and compare
the two versions. `findingChanges` links Review ids on A and B; report unresolved coverage
(`incomplete`) and ambiguous matches (`unverified`) separately.

## Feature survival

Use `analyze` with a placed toolpath's `toolpathKey` to find missing or widened walls and ribs, fewer
perimeters, closed slots, filled holes, missing pins, bosses, raised details, roofs and floors.
Check `status.toolpaths[].featureSurvival` for the count and coverage. A listed toolpath starts checking
when first read. `deep: false` returns `featureSurvival: null` for an unread toolpath.

Group reports by `analysis.inputHash` and `analysis.featureKey` when both are present.
Keep each check's number, status and evidence. The user can expand that feature in Review.
Pass `featureSurvival.inputHash` to `list_findings` with `rule: "slice.wallMissing"`,
`category: "process risk"` and `includeMeasurements: false` to read only missing walls for that job.
Quote `no`, `analysis.location.layerRange` (zero-based, inclusive), `heightRangeMm`, and
`analysis.observed.modelWidthMm` versus `plannedWidthMm`. For a slot or hole, these are **open**
widths. Report the recorded roles or, for a missing pass, `expectedRole`. Use `goto_layer` with
`layer: location.layer`, `below: 0`, `syncSection: true`, then `inspect_path` with a line from
`location.moves` if present. The rail shows the layer top; `cutHeightMm` is its midpoint.

The check samples across the placed model using nominal G-code widths. Sections follow the
toolpath's fill rule, so overlapping shells are one solid. Overlapping beads count once. Sparse
infill, support, adhesion and purge paths don't supply model coverage. Openings narrower than
`coverage.closingDistanceMm` close as in the slicer. They are counted in
`coverage.excludedRegions.closingDistance`. Thin sections cut from a slope and printed by an
adjacent layer are counted in `slopeSliver`. Report `coverage` and `reason` for skipped or
interrupted rules. Retry with `analyze` on the same key.
For two toolpaths, read `findingChanges` from `compare_slices` or the toolpath comparison. Match by
physical height even when layer schedules differ. Report `unverified` separately from `resolved`,
`remaining` and `new`. These outcomes leave each Review row's status unchanged.

## Unsupported extrusion

`analyze` with a placed toolpath's `toolpathKey` also returns `unsupportedExtrusion`: model extrusion
the toolpath plans over no plastic. `slice.unsupportedSpan` rows rest on plastic at both ends,
and `slice.unanchored` rows have a free start, end or whole loop. Check
`status.toolpaths[].unsupportedExtrusion` for the count and coverage. Pass
`unsupportedExtrusion.inputHash` to `list_findings` with the rule to read only those rows.

Each row is one place across layers. Quote `no`, `analysis.observed.spanMm` (path length, a line
width shorter than the air it crosses), `role`, `anchor`, `ends` (model, interface, support,
unclassified or free), `widthMm`, `printZMm`, `nearest.support` and `nearest.interface`
(`distanceMm`, `zGapMm`), `lateral` and `analysis.location.layerRange`. Use `select_review_item`
to show the span at its layer and `review_back` to return.

Plastic beneath is planned model extrusion, or support and interface within the toolpath's support
top distance plus one support layer, matched by physical height so layers of different heights
pair. Support, interface and sparse-infill lines close across gaps up to their measured pitch;
`coverage.pitchMm` records it. A bridge anchored at both ends is the planned way across and is
counted in `coverage.excludedRegions.plannedBridge`. Runs shorter than the line width are counted
in `short`. Skirt, brim, ironing, prime tower, custom and draft shield aren't cover.

For one part of a toolpath, call `analyze` with `toolpathKey` and `region`; the unsupported rows list
each span with any part inside it, whole, and `coverage.region.moves` counts the beads in the
region. The rows are numbered in Review; `status` and comparisons keep the whole-toolpath result.
Call `analyze` again without `region` for the whole toolpath. Report `coverage` and `reason` for skipped or interrupted
rules (`Path limit reached`, `Region limit reached`) and retry with `analyze` on the same key.

For two toolpaths of one model, or two versions whose `compare_slices` result has
`comparability.designControlled`, read `findingChanges`. A finding is `resolved` only when the
other toolpath plans beads over its path. A removed region is `unverified` with `reason`
`region absent in B`.

## Measuring

Lengths are mm in the model's export coordinates. For `measure`, `printHeightMm` is the
height above the lowest loaded point in that frame, not a tilted part's bed Z. Use the
placed `section` report for horizontal cuts on a tilted part. A point is `[x, y, z]` (used exactly) or
`{ "at": [x, y, z], "snap": "face" | "vertex" | "edge" | "centroid" | "auto", "layer": "..." }`,
which snaps to the mesh. `auto` takes a vertex or sharp edge within `toleranceMm` (default 0.5),
else the face.

When Auto puts both Distance picks on one edge, `measure` returns `preview: true` with
`result.sameEdge`, `result.from` and `result.to` instead of recording it. For a wall,
pick opposite faces or use `thickness`. For an intentional span along that edge, repeat
with `keepSameEdge: true`. Two explicit `edge` picks record directly.

| `kind` | Input | Returns |
|---|---|---|
| `min_wall` | `layer` (needed when several are visible), `method: "ray"` (default) or `"sections"`, `stepMm`, `heightRangeMm` ([low, high], both methods) | Thinnest sampled wall between roughly parallel faces, its location (`at.midMm`, `printHeightMm`) and the next lowest separated spots. Report the sampled minimum. Check `scope` for the method, angle filter and excluded samples, and `taperWarnings` for thin slopes. |
| `thickness` | `at` | Wall thickness behind a surface point, along the inward normal |
| `distance` | `from`, `to` | Length, ΔX/ΔY/ΔZ, resolved points, snap kinds and `sameEdge` |
| `point_plane` | `point`, `plane` (`{axis, position}`, `{point, normal}` or `{face: point}`) | Signed distance to the plane |
| `clearance` | `a`, `b` (`{layer, shell}`; default the two visible layers) | Smallest gap and the two closest points |
| `angle` | `points` (3, vertex in the middle), `faces` (2) or `edges` (2) | Angle in degrees |
| `circle` | `at` near a hole or boss rim, optional `section` | Diameter, centre, axis, hole or boss, fit deviation. Without `section` it fits the sharp-edge loop nearest `at`; with `section` (`{axis, position}` or `{axis, height}`) it fits the section outline nearest `at` instead. A loop that isn't round (fewer than 6 points, or off a circle by more than 2% of the radius) fails with `not_a_circle` and nothing is recorded. |
| `extents` | `layer`, `material` or `densityGcm3` | Bounds, size, volume, area, shells and solid mass (volume × density, ignoring infill). Use slicer estimates for filament, not solid mass. The panel shows size and volume only. |
| `clear` | `ids` (default all) | Deletes measurements, including hidden ones, not annotations |

Every measurement and annotation gets a permanent number, `no`, when it is made (returned by
`measure` and `annotate`, and listed by `list_findings`; `status.review` gives counts). Measurements and annotations
share one counter and a number is never reused after a deletion, so "finding 4" stays finding 4.
Angles in labels and summaries are written with ° (`90.0°`).

Review counts open conversations, not automated records. Use **All items** for a number or text search and **Filter** for exact scope. Reply on the finding or linked note itself. Expand **Checks** for coverage and individual observations. Report interrupted or excluded work separately from completed checks. When widened-wall readings repeat across support-only layers, cite the original numbers and Print Z range; keep each witness available through `list_findings`.

`min_wall` counts signed crossings over all shells, so cavities count as walls and
overlapping shells don't create false thin spots. Knife edges and sharp corners, where
the opposite wall is tilted more than `maxOpposingAngleDeg` (default 30°), are counted in
`sharpEdgeRays` rather than reported as walls. That also excludes chamfers and tapers,
which can be thinner in a layer than any parallel wall, so they're listed separately in
`taperWarnings`: section widths thinner than the reported minimum whose faces tilt between
`maxOpposingAngleDeg` and `taperMaxAngleDeg` (default 60°). Each has `widthMm`, `midMm`,
`printHeightMm` and a `scope`; `taperScope` on the result says how the sweep sampled (`planes`,
`stepMm`, and `requestedStepMm` if it was coarsened), even when it found nothing. Report them as sampled taper warnings, separate from the
minimum; a warning near zero is usually a feather edge at the tip of a slope. Check suspect areas with `section`,
or with `method: "sections"` and a larger `maxOpposingAngleDeg` over a narrow
`heightRangeMm`. For a critical fit, measure the suspect spot directly.

## Slicing

Read `status.sliceProfiles` for reusable setups and `status.toolpaths` for results. A **Slice profile** holds engine, printer/nozzle, process, filament slots in order and global overrides. Each successful job supplies one automatically. The user sees the same profile name on the Toolpath and under **Inspect → Slice profiles**. Requested overrides belong to that profile. Check **Effective settings** on the Toolpath for the G-code values. Name the profile with `save_slice_profile`; a name change leaves the ID and saved jobs intact. Different settings make a new profile.

To compare two versions with the same setup, call `slice` once per `version` with the same `profileId`.
Choose each version's placement separately and pass any local modifier on that call. On `profile_changed`,
report what changed before accepting the installed presets with `save_slice_profile` and `refresh: true`.
Use the returned ID. Saving checks values without slicing; uncached probe-only settings are verified
when slicing. For a job missing required presets, provide an inline setup.

Use `{toolpathKey}` for either side of a Toolpath comparison. `analyze` and `goto_layer` also accept
the old `sliceKey`. `status.slices` remains available. Raw G-code has no job for settings or export.

`slice` runs the installed OrcaSlicer, or Bambu Studio with `engine: "bambu"` (macOS only), in a fresh sandbox without network or windows. The extension stages selected local Orca filaments there. Pass the same `engine` to `list_presets` and `slice`; use the returned preset names or local filament IDs:

1. `list_presets` with `type: "machine"` (filter with `search` or `nozzle`) to pick the printer.
2. `list_presets` with `type: "process"` and that `machine`, then `type: "filament"` with the
   `machine` and `process` (filter with `filamentType`, for example `PETG`).
3. For tuning, `list_presets` with `type: "setting"`, the same `machine`, `process` and `filaments`,
   and optionally `search` (e.g. `ironing`) or `offset` and `limit`. Page through `settings` until
   `total` is covered (default limit 100). Choose `supported: true` entries.
   Each has a key, type, unit, bounds or enum values, and `presetValue` (raw inherited value, possibly
   per variant, or null if not specified). `source: "probe"` means the installed slicer round-tripped
   a sample override absent from shipped presets. These keys work for toolpaths, not editable project
   export. A cold lookup can run two small sandboxed checks. Use `20` for a numeric fan speed in %,
   `"20%"` for a `percent` setting, and a number or percentage for `numberOrPercent`.
4. `slice` with `machine`, `process`, `filaments` and any `overrides`, for example
   `{"layer_height": 0.16, "wall_loops": 3, "sparse_infill_density": "15%"}`. Bambu printers usually
   need the build plate: `"curr_bed_type": "Textured PEI Plate"` (or `"High Temp Plate"`,
   `"Cool Plate"`, `"Engineering Plate"`). On the H2D, `"filament_map": 2` with
   `"filament_map_mode": "Manual"` prints from the right nozzle.

Check `inspect_settings` for what took effect. Change one setting at a time to isolate its effect:
`compare_slices` reports `settings.effect.status` as `commands unchanged`, `commands changed` or
`unavailable`. Unchanged commands despite matching overrides mean no observed command change for
this model and these presets, not that a setting is always ignored. Multiple changes are assessed together.
The check excludes comments and blank lines. It needs controlled, verified inputs and presets,
complete config blocks and toolpaths, a changed request and matching overrides on both sides.
Quote the reason when unavailable.

### Calibrate a local OrcaSlicer filament

Use `list_presets` with `type: "filament"`, `machine` and `process`. The response includes `store` (`account` or `default`) and `storeId`. A local result has `origin: "local"`, `presetId`, `inherits`, resolved `values`, compatibility and `sha256`. `skipped` reports conflicts and unsupported files. Use `presetId` in `filaments` for setting discovery, slicing and session Slice profiles. Neither `slice` nor `save_slice_profile` edits OrcaSlicer.

Read the selected filament with `list_presets` using `type: "setting"`, `scope: "filament"`, `machine` and `filaments: ["<presetId>"]`. Use `search` or page with `offset` and `limit`. Check `supported`, `type`, `values` for enums and `entries`. `localValue` is the local JSON field. `presetValue` includes inherited values. `null` means unspecified. Use `variants` in the order returned for `perVariant` fields, not the printer's tool order.

Patch only the chosen fields. Send complete arrays of `entries` values, or a scalar for one entry. Start with the resolved array and preserve existing `nil` markers for untouched rows. If local and resolved values disagree beyond inheritance, reconcile them before editing. Do not guess unspecified rows or send variant names. Print review binds multi-row values to the preset's names. Use native strings, numbers or booleans. Keep the same model, placement, printer and process throughout. Use `sha256`, not `fileSha256`: a parent or metadata edit also changes the former.

Use one filament without overrides or modifiers. For materials that do not support OrcaSlicer's default Cool Plate, pass the same `buildPlate` to the baseline, patch trial and save. The plate belongs to the project, not the filament. Use `overrides.curr_bed_type` for ordinary slices instead.

For example, suppose a local H2D 0.4 mm PETG preset lists `["Direct Drive Standard","Direct Drive High Flow","Direct Drive E3D High Flow"]`, `enable_pressure_advance` is `["0","1","1"]` and `pressure_advance` is `["0.02","0.039","0.048"]`. To enable Standard at K 0.027, use the actual Version ID, preset ID and hash below. Rebuild both arrays from the selected preset, retaining each non-target row.

1. Baseline `slice`: `{"version":"<version ID>","machine":"Bambu Lab H2D 0.4 nozzle","filaments":["<presetId>"],"buildPlate":"Textured PEI Plate","trial":true}`.
2. Trial `slice`: `{"version":"<version ID>","machine":"Bambu Lab H2D 0.4 nozzle","filaments":["<presetId>"],"buildPlate":"Textured PEI Plate","trial":true,"expectedSha256":"<sha256>","filamentPatch":{"enable_pressure_advance":["1","1","1"],"pressure_advance":["0.027","0.039","0.048"]}}`. Inspect both toolpaths with `inspect_settings` and `keys: ["curr_bed_type","filament_extruder_variant","enable_pressure_advance","pressure_advance"]`. Check `compare_slices` for `settings.commands` and the field changes. On this H2D, look for `0.027` in `settings.m900K.candidate`.
3. To update, pass the same patch as `settings` to `save_filament_preset`: `{"op":"update","source":"<presetId>","expectedSha256":"<sha256>","version":"<version ID>","machine":"Bambu Lab H2D 0.4 nozzle","buildPlate":"Textured PEI Plate","settings":{"enable_pressure_advance":["1","1","1"],"pressure_advance":["0.027","0.039","0.048"]}}`.

To create, set `op: "create"` and give a new `name` and the `storeId` from the same listing. Use the same local source fields or give a factory filament name as `source` without a hash. Factory presets are read-only. A copy of a regular local preset keeps its parent; a factory or base preset becomes the parent.

The save validates the patch before writing, reloads the preset and slices without a patch or overrides. Report the preset name, `verification.fields` for the saved arrays, `verification.selected` and `verification.changes` for observed values, `verification.commands`, backup and `reload` instructions. `observedIndex` is zero-based. Do not report inactive rows or fields marked `unavailable` as observed in G-code. Use `verification.baseline`, `verification.trial` and `verification.candidate` as toolpath keys for the original, proposed and freshly saved results. On `preset_conflict`, list again and reconcile the change rather than retrying with a new hash. On `preset_unverified`, report the reason and any rollback. Refresh a stale session Slice profile separately.

Report `sync.status`: `local` for the default folder or `queued` for the active account. A queued `create` or `update` is on disk, not a confirmed upload. If `sync.waitingForParent` is true, OrcaSlicer needs the parent ID first. Restart an open OrcaSlicer to load the files. OrcaSlicer handles uploads when signed in with preset sync enabled. Version 2.5.4 can clear an update during startup refresh. To confirm, check the values on another synced device. If missing, check the local values after the refresh and save the filament again in OrcaSlicer.

### Trials

To investigate without changing the user's canvas, add `trial: true` to `slice` and retain its `toolpathKey`. The job stays in this session outside catalogue discovery. Its settings and modifiers don't add a shared profile or Region. Use the key, not the artifact path or bare job ID.

Pass `toolpathKey` to `layer_stats` and `inspect_path` for a saved job or trial. Both return the key, `jobSha256`, `gcodeSha256` and `frame` (`model` or `bed`) without loading the job or running checks. Give a zero-based `layer` for statistics or a specific layer pick. Targeted reads default to layer 0 for statistics and `nearestLayer: false`; `at` otherwise uses the nearest layer. Omit the key to inspect the active toolpath as usual.

`inspect_settings` and `compare_slices` automatically keep reports separate when given a trial key. For shared inputs only, add `trial: true` to keep a report separate. A trial comparison runs no Review checks and has no `comparisonId`. `show: false` alone lists an ordinary comparison without opening it.

To share just the chosen pair, call `compare_slices` again with `{"baseline":{"toolpathKey":"<shared or trial key>"},"candidate":{"toolpathKey":"<trial key>"},"share":true}`. Give two distinct session jobs, at least one a trial, in the intended order. Keep `show` off unless the user wants to switch views. Reuse the returned `comparisonId` in a reply link or saved view. The shared copies keep their original job and G-code bytes. Retry with the same keys.

### Regions

A **Region** is where a local change applies: a **volume** (box, cylinder, sphere or STL mask) in
the model's STL coordinates, which follows the model in every placement, or a **Print Z** range in
mm above the bed, which stays fixed to the bed. Regions belong to the model and are shared by all its
versions. `status.regions` lists them, including those from earlier jobs. Refer to one by its
`title`, such as **Cavity band · Print Z 5–10 mm**. A **Local modifier** is a Region plus `kind`
and `overrides` on one toolpath; its toolpath name leads with the Region label, as in
**Print Z 5–10 mm · Walls 3**.

To try the same place on two versions, save it once and pass its `regionId` to each `slice`:

```json
{"target":{"shape":"height","fromMm":5,"toMm":10}}
```
```json
{"version":"<version id>","profileId":"<profile id>","modifiers":[{"id":"band","kind":"settings","regionId":"<region id>","overrides":{"wall_loops":3}}]}
```

Each toolpath keeps its own settings. Check `span` or `spanError` in `status.regions` for the
selected placement before slicing. Quote errors as given, for example **Print Z ends at 10 mm; this
placement is 8 mm tall.**, **Mask unavailable** or **<label> belongs to another Model**. Don't
substitute a different Region or a global change. A Region can't move to another model.

### Slicing modifiers

Use one `slice.modifiers` entry per experiment. First call `list_presets` with `type: "setting"`,
`scope: "height"` or `"volume"`, the selected engine and the exact presets. Filter by key or
`search: "support"` for volume `supportMasks`. Use `supported: true` only. A cold lookup or first
slicing request runs a sandboxed control and local test per key or mask on the detected build. A slicer update
triggers a new check. Report the reason for `unverified`; don't substitute a global change.
Studio also probes editable replay. `exportEligible` is separate from slicing support.
`scope: "object"` uses the existing global
`overrides` for the one printable model.

Examples (alternatives):

```json
{"modifiers":[{"id":"band","kind":"settings","target":{"shape":"height","fromMm":4,"toMm":8},"overrides":{"wall_loops":5,"layer_height":0.1}}]}
```
```json
{"modifiers":[{"id":"right","label":"Right half","kind":"settings","target":{"shape":"box","centerMm":[10,0,6],"sizeMm":[20,24,12]},"overrides":{"sparse_infill_density":"60%","wall_loops":5}}]}
```
```json
{"modifiers":[{"id":"seat","kind":"support_blocker","target":{"shape":"cylinder","centerMm":[10,0,5],"axis":[0,0,1],"radiusMm":5,"lengthMm":10}}]}
```
```json
{"modifiers":[{"id":"dome","kind":"support_blocker","target":{"shape":"sphere","centerMm":[12.5,0,4.5],"radiusMm":6}}]}
```
```json
{"modifiers":[{"id":"boss","kind":"settings","target":{"shape":"mesh","file":"masks/boss-mask.stl"},"overrides":{"sparse_infill_density":"60%","wall_loops":3}}]}
```

- Height is Print Z, mm above the bed after placement; the lower endpoint includes a layer midpoint,
  the upper excludes it. Omit `layer_height` to inherit the global or process height. Volumes use original
  STL coordinates. Boxes follow the STL axes. Neither the mask nor its centre changes placement.
- A `mesh` target's `file` takes the same forms as `slice.files[]` (path, `{path, ref}` or a
  pinned baseline) and an optional `label`. Its vertices are in the model's own STL coordinates,
  with no transform; it takes no `source`. Give one or more separate closed shells, at most
  1,048,576 faces. A mask that is wholly inside out is turned outward; quote any other validation
  error, such as an open, intersecting or nested mask, and fix the file rather than the request.
  The toolpath pins the mask's bytes; `inspect_settings.modifiers[0].target.file` echoes its source
  and SHA-256, and `mask` gives triangles, shells, size and centre. Size a support blocker to the
  overhang it should clear: a small blocker inside a large overhang can leave most support in place.
- For `support_blocker` set global `enable_support: true`, `support_type: "normal(auto)"`.
  For `support_enforcer` use `"normal(manual)"`. Keep support options global, never on the mask.
- To supply the centre from the loaded version, add `source: {modelHash, findingId, inputHash}`
  or `source: {modelHash, measurementId}` to the modifier instead of supplying `target.centerMm`.
  A fitted circle also supplies `axis` and `radiusMm`; give the cylinder length. An active Z section
  can supply one missing endpoint with `source: {modelHash, section: "fromMm"}` or `"toMm"`. The endpoint
  is stored as Print Z, so the range can be reused in another placement.
- Slice a matching control. `inspect_settings.modifiers` separates the request, serialized values
  and path observations from global settings. `compare_slices.modifiers` measures both jobs in each
  window. Report inside and outside changes, boundary passes and whole-job cost. Sparse length is
  not a density measurement. A clear blocker needs a supported control at the same roof.
- Use `load_gcode` to show the individual toolpath with its model loaded, then `goto_layer` with
  `modifier` set to its ID to show the volume or `null` to hide it. Optional `toolpathKey` checks
  the shown toolpath. This preserves the camera, layer window, cut and rendering mode. Use
  `syncSection: true` to expose paths inside a solid model, or `set_view` with `translucent: true`
  to look through it. Boxes, cylinders, spheres and STL masks show a glass shell and print-layer
  rings. Rings above the current layer are fainter; short dashes mark the current cut. Hover the
  row or volume to tint the part inside the mask and trace their intersection. Dense masks show
  only rings during orbit. Selecting a modifier finding temporarily reveals an untouched target at
  the witness layer. An explicit hide or show survives Review navigation, Back and reload.
  Comparisons show paths, not volumes. Use `analyze` and `list_findings` with rule `slice.modifier`
  for exceptions. Hand off only a Bambu project that passes `export_project`, including retained
  parts, settings and independent local replay. Never present a failed export as editable evidence.

### Supports

Global support settings are ordinary `overrides`. Typed and
range-checked for both slicers: `enable_support`, `support_type` (`normal(auto)`, `tree(auto)`,
`normal(manual)`, `tree(manual)`, `hybrid(auto)`), `support_style`, `support_base_pattern`,
`support_interface_pattern`, `support_threshold_angle`, `support_on_build_plate_only`,
`support_interface_top_layers` and `_bottom_layers` (0 means no interface), `support_interface_spacing`,
the z and xy distances, `support_base_pattern_spacing`, `raft_layers`, and
`support_filament` / `support_interface_filament` (an index of a loaded filament, so 0 or 1 with one
filament: the same material as the object). A value the slicer would reject, truncate or reinterpret is refused with the allowed
range. Set what the user asked for and then check what was produced: `inspect_settings` `support`
gives the effective values and whether the toolpath has support lines, `layer_stats` and the
Role key show Support, Support interface and Support transition separately. Many slicer
presets default to tree supports, so asking for `tree(auto)` may change nothing. For example, compare `{"enable_support":false}` with
`{"enable_support":true,"support_type":"normal(auto)","support_interface_top_layers":2,"support_interface_bottom_layers":2}`.
To isolate the interface, keep supports on and set both interface counts to zero on one side.
Discover `raft_layers`, `skirt_loops` and `skirt_height` for the selected engine.
`draft_shield` is a preset key, not in the typed list. For engines that provide it, try
`{"skirt_loops":1,"skirt_height":2,"draft_shield":"enabled"}` against `"disabled"`.
Check `auxiliary` rather than inferring a shield from a tall skirt.

### Support interface in a second filament

Pass the ordered `filaments` to `list_presets` with `type: "setting"`, then use the same order in
`save_slice_profile` or `slice`. Slots start at 1. `model_filament` defaults to 1. For example,
with PETG first and PLA second, use `{"enable_support":true,"support_filament":1,"support_interface_filament":2}`.
The material choice does not set the contact gap. Set `support_top_z_distance`,
`support_bottom_z_distance`, interface counts and spacing separately.

`filament_map` gives one physical nozzle per slot, starting at 1. `[1,2]` uses two nozzles;
`[1,1]` shares one. Omit it for automatic routing. Repeated presets retain separate slots.
Set `filament_colour` with one `#RRGGBB` per slot. `enable_prime_tower` controls the tower;
set both `wipe_tower_x` and `wipe_tower_y` in bed mm or leave placement to the job.
Use the returned `entries` for `flush_volumes_matrix`, `flush_volumes_vector` and `flush_multiplier`.
Read the effective values with `inspect_settings`; an engine can scale the requested volumes.

Read `materials` by `index` (slot), not by nozzle. `tool` is zero-based. Quote `lengthMm` and `weightG` with their sources. `observed` counts deposited feed and derives mass by role; keep these apart from estimates. Report `tools.changes` and `filamentChanges.value` separately. Use `tools.events` and `layer_stats` to locate a switch, then `inspect_path` for the slot and nozzle.

In the Toolpath inspector, **Tool changes** steps through switch layers. **Filament estimates** lists each slot's length and weight and the components reported by the slicer. In the comparison, read `detail.filaments` for the slot weights under **Filament estimates**. Across engines, same-slot weights with matching material and preset names can use `materials[].headerWeightG` from both G-code headers even when the preset hashes differ. This compares amounts, not preset contents.

**Role** shows the slots that printed each role; **Filament** colours by slot. For example, `goto_layer` with `{"colorBy":"filament","hiddenFilaments":[1],"hidden":["prime_tower"]}` hides slot 1 and all tower lines. Both filters stay active across colour changes. Clear both arrays to show all extrusion. Travel is independent. In comparisons, action filters apply to both sides; Overlay retains its spatial colours. Read `status.toolpath.view` for the shown side.

Read `analyze.supportInterface.rules` for `slice.interfaceMaterial`, `slice.interfaceLayers` and
`slice.interfaceContact`. Check status and `observed.patches` for actual slots, distinct heights,
projected overlap, target, sampling difference and measured versus expected gap. Only quote a
percentage when the target is known. In `list_findings` combine the Toolpath's `subject` with
`source: "support_interface"` to reach the numbered differences.

### Placement and slicing results

To preview before slicing, `load` the model, then use `place` with
`{"placement":{"rotateXDeg":30}}` or `{"placement":{"faceNormal":[0,1,0]}}`.
Read `status.placement` for the current choice, `status.placements` for all choices by version
and `status.toolpaths` for the full list (`parent` is the version, `placementId` the pose).
Pass `{"id":"<placement id>"}` to `place` to recall one.

Both slicers inherit the selected placement for the exact file and revision when `placement`
is omitted. A different file or changed bytes do not inherit it. Without a selection the default
is upright. An explicit `placement` replaces the whole choice for that toolpath, not the saved paths:
`"placement": {}` forces upright. Without `center`, preview XY is provisional; the slicer centres
on the chosen printer. An incompatible process or filament is refused before slicing. Examples:

- `{"rotateXDeg": 90, "rotateYDeg": 15, "rotateZDeg": 30}` turns the model about fixed X, then Y,
  then Z (right-handed degrees, omitted angles are zero).
- `{"faceNormal": [1, 0, 0], "rotateZDeg": 30}` points the model's outward +X normal down,
  then spins it on the bed. Use a nonzero normal from a supporting face, not a recess. Do not
  combine `faceNormal` with X or Y angles. There is no automatic orientation.
- Either form can include `center: [x, y]` in bed mm. The original bounding-box centre goes
  there (default: bed centre) and the lowest rotated vertex touches the bed. `model_outside_bed`
  means the pose exceeds the printable polygon or build height. Check first-layer contact
  and clearance for supports, skirts and tool-specific exclusion zones in the toolpath.

The result lists layers, max Z, time, filament,
per-feature totals and the artifact folder `files/print-review/slices/<sliceId>/` (`job.json`,
`plate_1.gcode`, and `statistics.json` for OrcaSlicer or `result.json` for Bambu Studio); `job.json` holds the placement matrices that map the G-code back
onto the STL. Attribute estimates to the slicer and version in `engine` (for example
"OrcaSlicer 2.5.3" or "Bambu Studio 02.09.02.62").
If the slicer fails, quote the error, which includes the slicer's reason when it logged one.

With `engine: "bambu"`, Bambu Studio slices with its own system presets and machine G-code, as the
user would get in Bambu Studio, but from the command line. Differences to say plainly:

- Time and filament weight are Bambu Studio's estimates (`estimated: true`). Read lengths from
  the G-code header when present. Studio reports per-feature times, not per-feature weight.
- The folder normally has `result.json` (Bambu Studio's own summary, kept unchanged and listed
  in `job.json` `artifacts`) instead of `statistics.json`. If unavailable, report the warning;
  export requires this recorded summary and the reviewed plain G-code with its hash.
- Use Bambu Studio setting names. Probe-only settings work for slicing, not export.

`export_project` takes a reviewed Bambu toolpath and has the installed Bambu Studio write an editable
project with the same model, placement, presets and overrides, in the same sandbox as slicing. The
overrides are marked as edits of the system presets, so Bambu Studio keeps them when it opens the
project instead of resetting them to the defaults; the checks `overrides marked as edits` and
`app load keeps settings` replay that. It then
slices that project on its own, with no presets or settings on the command line, and compares it with
the reviewed toolpath. `verified: true` means the settings block, toolpath and estimates match. The only
tolerated differences are Bambu Studio's own project handling, each listed in `explained` with the
reason: the object label number, the overrides listed as preset edits, the prime tower switched off for a single filament (none is printed),
the filament drying lists, and a renamed nozzle-stats key. Anything else fails with `export_unverified`
and keeps the project. Report which checks failed and link to `export.json`.

Use the chosen `sliceId` directly. For example, after the user approves five walls from 4 to
8 mm, export that toolpath. The standalone check is automatic. On success share the verified
project. On failure:

- Lead with the strict failure. Read `differences.standalone`, `export` and `embedded` when
  present, each against the reviewed toolpath. Report the standalone result first. Don't substitute
  another stage for a missing re-toolpath. `unchanged` describes resolved extrusion only.
  `not_established` needs its reason; report any proven changes alongside uncertain spans.
- Separate paths, tools and amounts from travel, progress (`M73`), annotations and settings.
  A preset edit marker isn't a changed wall count. Distinguish **Project → On open** resets
  from A/B G-code settings. Quote estimate deltas as B minus A, retaining small values such
  as 0.005 g. Never infer unchanged extrusion from the first raw difference or equal totals.
- Check `status.comparisons` for `detail.origin: "re-slice"` and the returned ID. The pair
  is already listed without changing focus; don't run `compare_slices` or open it again.
  Use `list_findings` with `rule: "export.extrusion"` and `inputHash` from that `detail`.
  Refer to the number, side and panel layer (`analysis.location.layer` plus one). If asked
  to show it, use `select_review_item`, then `review_back` to return. A missing replay or
  unverified placement leaves the report, not a comparison. Don't create substitute pins.

- The project is under `files/print-review/projects/<exportId>/` with `export.json` (all checks) and
  the round-trip G-code when available. The `.3mf` includes plate G-code because Bambu Studio's command line
  records the nozzle layout while slicing.
- The plate thumbnails are print-review's simple top-down silhouettes, not Bambu Studio renders.
- It refuses (`model_changed`, `engine_changed`, `profile_changed`) when the model, the installed
  Bambu Studio version or its presets changed since the toolpath, and `slice_outdated` for a toolpath made
  by an earlier print-review: slice again, review, then export.
- The GUI load check replays Bambu Studio's load rule without launching the app.
- A "reversed faces" warning on the hollow-cube fixture comes from its cavity. Check the
  indicated faces on other models. A tilted tee with supports has produced inconsistent
  round trips even with matching placement.

print-review finds OrcaSlicer itself: `/Applications/OrcaSlicer.app`, then `~/Applications/OrcaSlicer.app`,
or only the app named by the `orcaslicer` input (an absolute `.app` path) or the
`PRINT_REVIEW_ORCASLICER` environment variable. Bambu Studio likewise: `/Applications/BambuStudio.app`,
then `~/Applications/BambuStudio.app`, or the `bambustudio` input or `PRINT_REVIEW_BAMBUSTUDIO`. The result's `slicer` says which app and version ran
and every location looked at. Errors to quote as they are: `engine_unavailable` (the slicer is not
installed, or not macOS: ask the user to install it), `engine_untrusted` (not the slicer maker's
signed app, checked again before every Bambu Studio run), `engine_incompatible` (the installed version lacks a command-line option or profile format
print-review needs; the message names it).

## Toolpaths

Check whether the slicer kept a thin feature, bridged a gap or added support:

1. Load the model first (`load` replaces the scene by default). Pass `toolpathKey` to `load_gcode`
   or use `sliceId` as `load_gcode.slice`. In the load result, `slice.inputs[].loadedAs`
   names a matching loaded mesh; `null` means no match. Check `ambiguous` and `reason`.
   `matchedBy: "content"` recognizes one identical model at another source without adopting
   its pose. Look under **No matching placement**. Don't link its section or assume a
   placement from `parent` alone; check `placementId`. Check `checks` against the header
   and `frame` (`model` means a transform was applied). The canvas adds the G-code's
   `extruder_offset` to XY before placement. `load_gcode` reports a nonzero offset as
   `extruderOffsetMm` or differing offsets as `toolOffsetsMm`, applied per move.
2. `goto_layer` to a print `height` with `syncSection: true, measure: true`. With a visible placed
   toolpath, `syncSection: true` on load or move (or `layerLink: true` on `section`) turns the Z cut on and
   links it to the layer. `syncSection: false` unlinks without enabling a disabled cut.
   `section` with `layerLink: false` keeps a Z cut at its current height and, like other
   `section` calls, enables the cut unless `enabled: false`. Omit link options to keep the
   current choice. A plain unplaced file cannot drive a cut. `layerLink: true`
   explicitly requires the link (`link_unavailable` if it can't link); `section.layerLink.reason` explains unavailability and
   `section.layerLink.unlinked` shows an explicit unlink. `section.plane`
   gives the normal in STL coordinates and `bedZMm` at mid-layer. The view shows the part as printed,
   with the section level; picks and wall locations remain in STL coordinates. Compare the section's walls with the
   toolpath widths in `layer_stats`, and take a `screenshot` (the toolpath layer is drawn with
   feature colours over the model section).
3. `inspect_path` at a suspicious spot to quote the G-code line, speed and flow. Use `at` in
   the path's frame (STL when placed, bed otherwise), or `line` (1-based) or `move`.

Layers are 0-based in actions and 1-based in the panel and captions. Time from feedrates ignores
acceleration. `slicerSecondsFromM73` uses the difference between successive remaining-time
estimates at minute resolution and can be null. Use the slicer's total estimate for print time. The toolpath and its
current layer are restored with the scene; if the G-code changed since it was loaded the restore
fails and says so.

## Settings and comparison

`inspect_settings` and `compare_slices` read toolpath artifacts without re-slicing. Outside [Trials](#trials), `compare_slices` also requests a listing and can open it with `show: true`.

- **Name both sides.** Read `sides.a` and `sides.b` on `compare_slices`, `compare` or
  `status.comparisons`. Give the version and global settings or process for each toolpath. Include
  every `changedInputs` dimension and identify `unknownInputs` separately. `changeLabel` describes
  the change. `summary` is the line below the pinned comparison row: say what B tests, such as
  **Local wall count from 5 to 10 mm** or **Bambu Studio on the H2D**. The panel's table already names
  each side's Version and Slice profile, so don't repeat them. Distinguish global walls from local walls in a
  **Print Z** range. Use the inherited printer, process and filament names for OrcaSlicer wrappers.
- **Requested and effective are separate.** `requested` is `job.json` (the presets and overrides asked
  for). `effective` comes from the G-code config block. Use `settings.effect` to check the commands.
  `source: "override"` means the key was requested, not that it matched. Check `overrides` and
  `effective.warning` for an incomplete block. Report every entry in
  `mismatches` (a requested override or preset the G-code doesn't show) and say which important
  settings are in `unavailable`.
- **Time.** `estimatedPrintS` is the slicer's estimate. `sliceRunMs` is the time the slicer
  took to run. `measuredPrintS` is unavailable.
- **Comparability first.** Quote `comparability.kind` before any delta. A `controlled settings comparison`
  has the same model hash, placement, engine and version, and presets, so the deltas come from the
  settings. A `pose comparison` means the same model has a different orientation or bed position,
  even if the G-code is identical; the comparison's `detail.pose` says which (`model orientation differs`
  or `model position on the bed differs`). `detail.differs` lists changed checks and `detail.unverified`
  lists unknowns. Read that `detail` on the listed comparison, not the report.
  `identical output` means byte-identical G-code; check `comparability.controlled` separately.
  `preset comparison` and `uncontrolled` list the differing or unverifiable checks in
  `reasons`; say that the deltas then aren't attributable to one setting.
- **Design revisions.** `comparability.designControlled` means **Geometry changed, settings controlled**.
  Name both versions from `baseline.models` and `candidate.models`. Check `comparability.checks`
  for placement, slicer and version, printer, process, ordered filament presets, overrides, local
  settings and effective settings. Quote gaps by side. Report both facts for `identical output`
  with `designControlled`. `controlled` is for the same model. A geometry change makes
  `settings.effect` unavailable.
- **Missing metrics are not zero.** A metric either side lacks has `status: "unavailable"` and a
  reason, including metrics reported by different sources. A zero baseline has `percent: null`. Don't
  derive waste or flush from other totals.
- **Support.** `inspect_settings` and `compare_slices` return `support`: the effective settings, an
  `observation` (`consistent`, `none observed`, `present although off`, `unknown`; none observed is
  not a failure, since a raft or the geometry can need no support), and for support, support interface
  and support transition `observed` (counted from the G-code with the extruding tool's diameter and
  density) and `estimate` (the engine's own figure) as separate fields. Quote them as such: they are
  never added together, `total` is observed only, a zero is a counted zero, and an unavailable figure
  (for example Bambu Studio reports support time but not support material) names its reason. A
  support interface is a line type, not a material switch; when G-code selects more than one
  extruding tool, `byTool` in the inspection identifies them. For example, read
  `support.total.weightG.value` on inspection and `support.total.observed.weightG.delta`
  on comparison (candidate minus baseline). Comparison observations have `baseline` and
  `candidate` fields. **Role** filters paths; the toolpath inspector shows support material.
- **Raft and draft shield.** Both actions return `auxiliary.roles` with `raft`, `raft_or_support`
  and `draft_shield` using the same `observed` and `estimate` fields. Read `auxiliary.observation`
  before quoting amounts. A shared base that cannot be split is excluded from both raft and support;
  quote it separately. Both slicers may group raft with support and draft shield with skirt in their
  estimates. Do not substitute those estimates for the separate G-code counts. Use these same role
  keys in `goto_layer.hidden` or toggle the corresponding paths in **Role**.
- **Layers.** When `layers.compared`, use `layers.firstChange.zMm` with `goto_layer.height`.
  Read `currentLayer` and `currentLayer.nextZMm` on the open comparison. `roles` gives B minus A
  `pathMm` and `filamentMm` by line type, including `added` and `removed`. Equal amounts don't
  establish identical paths. The report has `layers.all`. If schedules differ, quote
  `layers.firstMismatch` (index plus one in the panel, Z and thickness, null for a finished side).
  Use whole-print role deltas and browse by print height.
- **Saved reports.** Results are bounded. The full report is saved under `files/print-review/reports/`
  in the session workspace (`report.path`), named by and holding the hashes of the files it read. A
  mismatch against a recorded G-code or raw output hash gives `slice_mismatch`. Older jobs can
  lack recorded hashes. Reuse the original job, G-code, recorded outputs and pinned mask. Restore
  missing files first. Re-slice the affected version for changed inputs or missing evidence that
  can't be recovered, or both versions if the original setup can't be matched.

A typical settings test: slice the baseline, slice a candidate with one override changed, then
`compare_slices`. Check the kind and that `settings.changes` holds the intended change and nothing
unexpected. Recommend the better option for the user's goal and quantify the tradeoff
with the totals and per-role deltas.

## Comparisons the user sees

**Review** holds discussions and numbered evidence. **Inspect** opens the visible pair, Toolpath or Version. First load shows the model. Use `select_review_item` for an explicit handoff to a prepared question. **Back to #** restores the discussion and working view.

Prepare Versions and Placements with `load` and `place`. In **Inspect → Model**, expanding a Version lists its Placements and matching Toolpaths. Selecting a Placement shows that pose without paths. Unassigned G-code appears under **No matching placement**. Follow **Model** on a Toolpath to inspect its exact loaded revision. On macOS the user can select a local STL with **Show in Finder**.

**Comparisons** lists ordered pairs. The user can pair prepared inputs with **Compare…** and remove their own pairs. Check `status.comparisons` before adding. Use keys and hashes for identity: job names highlight distinguishing requests and may change as the catalogue grows. Inspecting either side and its Slice profile leaves the displayed side in place. **Back** beside the tabs returns one step through those details. **Previous view** in the toolbar restores viewer history.

To show a comparison, use `show: true` and a one-line `summary`. Confirm it is open in `status` and pass its `id` as `annotate.comparisonId` to attach a finding. When preparing a question without moving the user's view, use `show: false` and set the item's `view.compare`.

- **Geometry Overlay:** read `material.status` on the open comparison. For `completed`,
  `material.a`, `.b` and `.both` give `volumeMm3` and `triangles` for material unique
  to A, unique to B and shared by both (ice blue). In **Volumes**, **Only here** is
  the exclusive volume and **Δ** compares the two **Total** values (B − A).
  These come from the two STLs,
  with or without a diff report. An enclosed version has zero exclusive volume.
  Diagonal stripes distinguish separate depths. Use **Section** to inspect the boundary.
  For `interrupted`, report `reason` and retry with `compare` using `op: "show"`, `id`
  and `retry: true`. For `unavailable`, quote `reason`. The key names the surfaces or
  matching supplied differences shown. Missing report meshes give no volume.
- **Toolpaths:** `compare` uses job folders for settings and estimate details. Check
  `detail.unavailable`; a plain G-code file only supports visual comparison. The model is hidden.
  Different orientations open in Side by side; otherwise the default is Flip. Both use
  line-type colours. A single camera and scale show both placements as printed. The rail follows
  the taller print (A on a tie); the other side uses the nearest print Z, then dimmed history
  without a current layer above its top. Check `rail.finished`.
- **Toolpath Overlay:** compares paths in bed coordinates across the displayed window
  (teal only in A, violet only in B, grey in both). Entering it expands the window downwards,
  up to 200 layers below the current one; adjust `below` afterwards. Different layer schedules
  can narrow the window further. This is approximate path matching, not a geometry diff.
- **Geometry colors:** identify versions by their name and A/B order in the Flip switch, Overlay key or Side by side captions. Each version keeps its `modelColor` across modes, reversed pairs and Exit. The swatches in **Model** stay editable.
- **Controls:** **Fit** frames the part and **View → Fit whole plate** includes other paths. **Role** and **Filament** filter both halves in Side by side; Flip lists the shown side. Overlay shows the change key. Click a path for its G-code line. **Inspect → By line type** shows time and material detail. Use **Estimates** for print time, filament mass and length, and **Support material** for emitted amounts. Line times can overlap. Keep unlike time sources separate.
- **Layers:** either rail value accepts a one-based layer or Print Z with `mm`. Action layer indexes stay zero-based. The rail shows each side's position when schedules differ. **Inspect → Support interface** links measured Print Z values when stacks differ at a shared contact. **None** means no interface there. Check **Path and filament by role** for the actual extrusion on each side. A linked **Cut Z** follows the layer midpoint. Toolpath comparisons hide the model and Section controls.
- **Measure:** choose Distance, Angle, Circle or Thickness and a named comparison side. The picker works on that Version at its placement. **Back to pair** restores the comparison before **Back to #** restores the discussion. Reference the numbered measurement with a reply link. Without a matching model, use **Note → Use current view** or inspect a path.

## Slicing workflow

The complete loop for a print-settings review, with the canvas's own actions:

1. **Prepare:** `load` the model, `place` if needed, then `list_presets` for the machine,
   process, filament and supported settings (use `engine: "bambu"` throughout for Bambu Studio).
2. **Slice a baseline**, then **a candidate** that changes only what is under review (same model,
   placement, presets; different `overrides`).
3. **Inspect:** `inspect_settings` on each toolpath. Every override should be `match`; report
   `mismatches` and the important `unavailable` settings.
4. **Compare:** `compare_slices` baseline against candidate. Quote `comparability.kind` first, check
   `settings.requestedChanges`, `settings.changes` and `settings.effect`, then the totals and per-role deltas, with
   unavailable metrics named as unavailable.
5. **View:** `load_gcode` the candidate, then `goto_layer` with `syncSection: true` for a linked
   cut, `layer_stats` and `inspect_path` where it matters. If `comparisonId` was returned,
   reopen the pair with `compare` (`op: "show"`, `id` from `comparisonId`); otherwise report
   that the pair wasn't listed. Use `screenshot` when a view is attached,
   otherwise report `status.renderer.diagnosis`.
6. **Record:** `annotate` the findings and `save_review`.
7. **Hand off (Bambu Studio only):** `export_project` on the chosen toolpath. Share the `.3mf`
   on success. On failure share the retained report and explain the standalone evidence.

## Support and limits

Discovery checks the installed app's capabilities and profile format, not a release list.
Local scopes additionally require measured path evidence for the selected presets.
The versions below identify the builds used for the fixtures.

| | Required (checked at discovery) | Tested with |
|---|---|---|
| OrcaSlicer | Signed app (bundle id, team), the command-line options the runner passes, preset caches in format 2 with `OrcaFilamentLibrary` | 2.5.3 |
| Bambu Studio | Signed app (bundle id, team), the command-line options the runner passes, JSON vendor profiles (`<Vendor>.json` index and preset folders) | 02.09.02.62 |
| Host | macOS with `sandbox-exec` and `codesign` | macOS on Apple silicon; real-app runs on Node 22, unit tests on Node 22 and 24 |

Limits to state when they matter:

- Slicer discovery, slicing and export require macOS. Model and saved G-code review don't
  require a slicer.
- Bambu Studio slicing and export: one model and one plate.
- G-code is only read. `M221`, `M220`, `G10`, `G11` and `M600` are reported as unmodelled, not applied,
  control codes such as `T1000` are not tools, separating raft and draft shield needs effective settings and toolpath evidence, and
  per-tool figures exist only when more than one tool extruded.
- Use the G-code widths and layer heights to check line placement. For a tight fit, compare
  the clearance with the printer's measured tolerances.

## Review workflow

When the user refers to a discussion, read `list_findings` on that turn. Use `itemId` to
read one item with its `replies`, or `scope: "session"` to find it across saved reviews.
Match the canvas and number together. For a linked measurement, reply to the note's `itemId`.
If the panel is closed, resume `canvas.instanceId` without replacement input and read the
item again. A null instance means the matching scene is no longer saved.

To continue that thread, call `annotate` with just `{"itemId":"<parent itemId>","text":"The mounting face stays flat.","replyId":"mounting-face-1"}`.
Choose a fresh ID before posting and reuse that ID, text and links on retry. Check the returned
`replyId` and `no`. Replies preserve the opening text, author, view and status. Use
`select_review_item` only for requested navigation; resolve or reopen separately.

To share revisions in the reply, prepare Versions with `load` and `version: true` and pairs
with `compare` and `show: false`. Add e.g. `links: [{"label":"Compare rims","comparisonId":"<pair ID>"},{"label":"Check diameter","itemId":"<measurement itemId>"}]`.
Each link takes a `label` and one of `version` (Version ID), `comparisonId`, `itemId`
(saved measurement, note or finding) or `view` (`{}` for the current view or `set_view` fields).
Read `replies[].links` for the saved `detail`, `subject`, `view` and any `issue`.
Use the parent `itemId`, `replyId` and `linkIndex` to open a requested link, then `review_back`
to return to that number. Keep missing or changed targets named; share any replacement in a new reply.

Prepare evidence without moving the user: stage versions with `load` and `version: true`,
add comparisons with `show: false`, then pass `show: false` and `view` to `measure` or
`annotate`. Omit `view` to save the current view. Each new entry gets its own `itemId`,
number and view. Editing an entry keeps its view. Choosing a color in **Model** or with
`set_model_color` saves it immediately for that version, independently of the view.

For example, `view: {"camera":{"target":[0,1,5],"direction":[1,-0.06,0.05],"distance":19,"zoom":1},"section":{"axis":"x","position":0},"translucent":true}`
frames an X cut. Target is in model mm, direction points toward the eye in displayed axes
with Z up. `visible` lists model IDs, `placement` names a placement ID, `toolpath` takes
`key`, zero-based `layer`, `below`, `hidden`, `colorBy`, `hiddenFilaments` and `travel`, and `compare` takes `id`,
`mode` and `showing`. Use `null` to clear `toolpath` or `compare`. For linked Z select
the layer and use `section: {"axis":"z","layerLink":true}`. Use `set_view` with these
same fields only when moving the shared view is the goal.

Selecting a measurement highlights its points and edges or the full circle rim.
The pin on its viewport label attaches a note in the current view. In **Review** the
chevron folds the measurement's details and linked notes without hiding the marks.
For a close-up cut, use the Section slider or enter mm.
Drag the orange ring at a visible corner along the chevrons. Linked Z moves with the layer rail alone.

For decisions, read `status` and `list_findings` first. Create related close-ups first.
Use `annotate` with the short question as `text`, a `view`, `show: false`, and e.g.
`decision: {"options":[{"role":"Current","name":"Trimmed taper","version":"<version ID>"},{"role":"Alternative","name":"Curved arch","version":"<other version ID>"}],"evidence":["<related itemId>"]}`.
Use `measurementId` for a question about a measurement and `comparisonId` for a pair.
For a Toolpath comparison use `toolpathKey` instead of `version` in both options, using the
keys from `status.toolpaths`. Give each option a distinct role and name. Read back the option
IDs, source bindings and question number. Only the user posts a choice in Review.

Read `list_findings` by `itemId` for `decision.answer` (author, optional `text`, option name,
`optionId` and exact `version` or `toolpath`). Match `toolpath.key` and `toolpath.sha256`,
not the displayed side or model alone. Read `replies[].choice` for the history, including
withdrawals. An ordinary reply, the visible side and `status: "resolved"` are not answers.
Withdraw an unanswered ask with `decision: null`. Ask a new question for different alternatives
once the user has chosen.

Find open questions with `list_findings` and `{"scope":"session","needsDecision":true,"includeMeasurements":false}`.
Hand off `canvas.title`, `no` and the question together, e.g. **Rear · 17 — Which counterbore shape?**
The user selects that number in Review. For requested navigation, use `canvas.instanceId`
to resume a closed panel without replacement input, then `select_review_item` with the
`itemId`. A null `instanceId` means the matching scene is no longer saved. Chat has no
native Review item link. The renderer URL changes on restart.

1. Open the canvas with the model, and run `status` to read its size and mesh integrity results.
2. Take a screenshot from `iso`, then from `top` or `front` for whatever needs a closer look.
3. Run `measure` with `kind: "min_wall"` and compare the result with the nozzle width and
   perimeter count (for example, under about two line widths is worth a finding). Check
   critical holes and bosses with `circle`, and fits with `clearance`.
4. Step the `section` through print heights: the first layers, any overhang or bridge
   starts, thin features and the top. Read each section's minimum wall width and hole
   fits. A sudden change can mean an island, a gap or a feature thinner than expected.
5. For loaded versions, use `compare`. For a separate baseline and candidate or supplied report,
   run `diff` in a separate panel to preserve the measured scene. Read `material.status` and
   distinguish measured solid regions from supplied report evidence.
   Use `set_visibility` to hide what's in the way (a model over its toolpath, or the section)
   rather than reloading.
6. Record what matters with `annotate` (attach it to the measurement with `measurementId`),
   then screenshot so the overlays and pins show the location.
7. Rank the findings by impact. For each risk, show the location, measurement and relevant
   layer, recommend a change and say what to check after re-slicing.

## Where to save files

Session artifacts, such as screenshots taken while working, go in the session
workspace. Write into the repository (for example `saveTo: "docs/review/part-iso.png"`)
only when the user asks for the file to be kept with the project. The same applies to
the review file: it autosaves to the session workspace and is restored when the same models
are loaded again; use `save_review` with `to: "checkout"` only when asked.

A panel keeps a scene record in the session workspace, so focusing it, reloading extensions or
resuming the session brings back its models, section and camera. Reopen an existing panel with the
same `instanceId` and no input rather than reconstructing the scene. If `status.scene.recordKept` is
set, the saved scene could not be restored and is being kept; report it, and only `load` the models
again when that is what the user wants. Before a screenshot, check
`status.renderer.ready`; if it is false, report `renderer.diagnosis` instead of retrying blindly.
`never_loaded` means the host hasn't requested the page, not that the scene is empty.
Check `scene.ready`, `renderer.since` and `recovery`. Focus the existing panel or call
`open_canvas` with the same `instanceId` and **no input**, then check `attachedAt` or
`failedAt` and the current diagnosis. A live instance ignores replacement input; different
files on startup can start a new scene. `load` replaces by default.

If a canvas call fails with `did not register its advertised contribution print-review with matching
metadata; declaration withdrawn`, the plugin was updated while this session's copy was running. Tell
the user that extensions need a reload in this session (or reload them yourself if you're
allowed to), then quote `status.provider.build.label`. Compare its content fingerprint even
when versions match. `commit` is the full installed revision or `null` (Unknown); never infer
it from a checkout. The panel comes back from its scene record.
Retrying without a reload reaches the old build.