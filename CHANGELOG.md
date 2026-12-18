# Changelog

All notable changes to print-review are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Release tags start with `v0.4.0`.
Earlier versions were not tagged.

## Unreleased

### Added
- **Trial slices** let the agent inspect layers, paths and settings and compare candidates outside the shared catalogue. Share just the chosen comparison and its Review evidence.
- **Measure** a named side of a comparison on its source Version, then return to the pair and discussion. Fit the part or the whole plate, pick a G-code line, edit either layer bound and jump between measured interface differences and contact. Narrow panels keep the rail above the discussion sheet.
- **Inspect** opens the evidence in view. Browse the Model, Slice profiles and Comparisons from its catalogue, compare prepared inputs and return to the same Review discussion. Job names highlight distinguishing requests, and comparison tables separate requested settings, effective settings and emitted results.
- **Review** leads with open conversations and groups checks by subject and input. Expand a check for its coverage and numbered observations, or search **All items** by number or text. The Review menu holds **Save review to repo** and **Clear measurements**.
- **Review** questions support explicit choices between named Versions or Toolpaths.
  Each choice, change and withdrawal stays in the discussion with its author and optional note.
- **Review** replies can link to saved views, Versions, comparisons, measurements and findings.
  Open the link to inspect the evidence, then return to the same discussion and draft with one Back.
- **Multi-material support interfaces** in Bambu Studio and OrcaSlicer. Assign filament slots
  to the model, support and interface, including slots that share a nozzle. Inspect tool changes,
  colour paths by filament and compare grams per slot. **Review** checks interface material,
  layer count and contact. Editable Bambu Studio exports verify slot assignments and replay.
- **Slice profiles** share printer, process, ordered filaments and global overrides across versions
  in the session. Name a setup with `save_slice_profile`, then reuse its `profileId` with `slice`.
  **Profiles** lists them. Saved toolpaths keep their original settings.
- **Regions** list where local changes apply, once per model and shared by all its versions. A
  volume (box, cylinder, sphere or STL mask) follows the model in every placement; a **Print Z**
  range stays at the same height above the bed. Earlier jobs supply their Regions. Select one in
  Model to see it in the view and open its toolpaths. A name leads the shape and size, as
  in **Lid · Box 20 × 20 × 5 mm**. Save one with `save_region`, then
  pass its `regionId` to `slice` or `analyze`. STL masks are pinned with the Region.
- Slicing modifiers accept a sphere or a closed STL mask in the model's own coordinates, with the
  same settings and support options as a box or cylinder. Masks are checked by Mesh integrity,
  turned outward when wholly inside out and pinned in the job folder. Toolpath evidence and
  export verification use the mask's own triangles.
- Boxes, cylinders, spheres and STL masks show a glass shell with layer rings. Hover the row or
  volume to see where it meets the part. Dense masks keep only the rings visible during orbit.
- Unverified Studio exports distinguish changed extrusion from progress, travel, comments,
  settings and estimates. Inspect an aligned re-slice in Comparisons or select a numbered
  pass in Review without losing the previous view.
- Provider status identifies the installed build and gives recovery steps for an unattached panel.
- Feature survival compares model sections with extrusion widths in each placed toolpath, using the
  slicer's fill rule and closing distance. Openings the slicer closes and slope slivers printed on
  an adjacent layer are counted in coverage. Select a numbered Review finding to see the affected
  layers. Compare toolpaths by print height to see which findings are resolved, remaining or new.
- Unsupported extrusion finds model extrusion the toolpath plans over no plastic, with the span's
  length, what each end rests on and the nearest support and interface. Findings are numbered
  Review rows. Normal bridges, support at its planned gap and pattern gaps the lines close are
  counted in coverage, not listed. `analyze` takes a `region` to check one part of a toolpath, and
  toolpaths of a controlled design revision compare by print height.
- Mesh integrity checks topology on load, then intersections and nesting automatically in the background.
  Interrupted checks keep their numbered Review findings and offer Retry. Geometry comparisons track
  resolved, remaining and new findings across versions. The `analyze` action returns exact locations and coverage.

### Changed
- **Toolpaths** replaces **Slices** in Model. `status` lists `toolpaths` and `sliceProfiles`.
  `list_presets` discovers installed presets and settings; `list_profiles` remains an alias.
- **Comparisons** shows both versions and their settings, including when geometry, placement,
  presets and local settings change together.
- The modifier detail and toolpath names say **Print Z** for height ranges, as in
  **Print Z 5–10 mm · Walls 4**. A range above the placed model reports
  **Print Z ends at 10 mm; this placement is 8 mm tall.** A Print Z endpoint taken from a section
  can be reused in any placement.
- STL mask labels read **STL mask · <file> · <size> mm**.
- **Review → Filter** replaces Category with **Source**: user or agent, user, agent, all
  automated checks, or one check family present in the review. Source is who created an item,
  not who last edited it. `list_findings` takes the same `source` and keeps `category`.
- **Review → Filter** replaces Input with **Subject**: the Version, Toolpath, Geometry comparison
  or Toolpath comparison an item reviewed. A comparison's notes are found by the pair, not by
  either side. **Kind** adds **Measurement**. Earlier reviews keep their numbers, items and views.
  `status` gives a `subject` for each version, toolpath and comparison, and `list_findings` takes
  it as `subject` and accepts `kind: "measurement"`. `inputHash` still selects automated findings.
  Review rows name the Version or Toolpath a check analysed as the Subject filter does, such as
  **Feature survival · Original · Walls 2 · Print Z 5–10 mm · Walls 3**. Each toolpath in
  `status` has that `name`.
- Removing a comparison moves its notes to the model set and takes the comparison out of their
  saved view. Undo restores both.
- The panel has a tab for each kind of top-level object: **Model** (Versions, Placements, Toolpaths
  and Regions), **Profiles**, **Compare** and **Review**. Profiles and Compare show once they have
  content. Selecting a row pins its type above it and shows its inspector below. **‹** beside the
  type returns to the list. Profiles and Compare rows start at the same edge in both views.
  A link opens the related object in its own tab; a toolpath, version or comparison the
  agent shows opens in its tab. Inspectors no longer link to Review items; use Review's Subject
  filter. Slice profile and Region names are set by the agent.
- Review groups indent nested items to the group's label, and the guide ends at the last one.
- A comparison shows **Agent** or **User** beside its type and the `summary` below the pinned row.
  The list and inspector use the same Version names. One table gives A and B for each part
  (Version, Placement, Slice profile and any Local modifier): a part
  both sides share shows once, and a changed part lists what changed inside it. When the presets
  differ, only the overrides are listed. An **Unverified** row names checks that couldn't be
  verified. Findings, Estimates, Support material and Layers follow with a neutral Δ. Compare rows say
  which parts differ, as in **Version and Slice profile differ**. Hashes, job IDs and the input checks
  stay in `status`.
- Every inspector uses the same section headings, with the source (G-code, Slicer estimate, STL) on
  the right.

### Fixed
- Panning, zooming or opening a saved Review view no longer clips the model when the
  orbit target is outside it, including after hiding a distant toolpath.
- OrcaSlicer slices show the selected printer, process and filament preset names instead of
  generated wrapper names.
- Bambu Studio exports of off-centre models verify. Parts are written as Bambu Studio saves them,
  so the project's own re-slice matches the reviewed slice. Slice again before exporting a slice
  made by an earlier build.
- The project re-slice drops the model onto the bed as Bambu Studio does when it opens a project,
  so tilted exports with supports re-slice with the reviewed extrusion.
- A1 exports no longer fail the app-load check on the wipe tower position: `0,1` and `0.0x1.0`
  load as the same point. An ordinary A1, A1 mini or A2L slice still doesn't verify: Bambu
  Studio's command line caps its acceleration and the project doesn't.
- Recognize a unique copy of the sliced model without applying another source's placement.
- Report a tiny split corner once under Mesh integrity, with the intersection count on the open border.
- Withhold volume, centroid, solid mass and dependent deltas when the mesh has no verified solid interpretation.
- Count all faces at shared edges so reordering triangles preserves shell counts.
- Display comparison deltas that round to zero with a neutral sign and colour.

## 0.4.0 - 2026-12-14

The first tagged release brings STL inspection, measurement, slicing and toolpath comparison
into a shared Copilot canvas. The changes below are relative to 0.3.0.

### Added
- **Supports** ([#18](https://github.com/gregose/print-review/pull/18)): Generate supports
  with or without same-material interface layers. Inspect support, interface and transition
  material from G-code separately from slicer estimates. Imported paths track tool changes
  and report commands that aren't applied.
- **Raft and draft shield** ([#19](https://github.com/gregose/print-review/pull/19)):
  Filter and compare these line types separately. Shared raft or support paths are counted
  once, in their own category.
- **Setting discovery** ([#20](https://github.com/gregose/print-review/pull/20)):
  Find supported overrides, types, limits, units and inherited values for installed presets.
  Check whether matched overrides together changed the G-code commands for this model.
- **Model placements** ([#21](https://github.com/gregose/print-review/pull/21)): Save rotations
  or place a face down per version without changing the STL. Both slicers inherit the selected
  placement. Compare orientations as printed on level beds with a shared print-height rail.

### Changed
- Toolpath Overlay compares the full displayed layer window. Side by side offers line types
  from both slices ([#18](https://github.com/gregose/print-review/pull/18)).
- The **Line types** and **Section** controls sit together below the view. A single Z control
  follows the layer midpoint by default when a matching placed slice is visible. Unlink it in
  Section to move the cut independently ([#21](https://github.com/gregose/print-review/pull/21)).
- Updated the agent guide and action descriptions. New README examples show the Copilot mascot
  with real OrcaSlicer paths and include a [screenshot guide](docs/screenshots.md).
- Measurement results, findings and saved reviews drop the generic `notice` field. Slice
  overviews drop the `measured` text and keep the estimates and sources. The agent guide
  now pairs measured risks with specific changes to try.

### Fixed
- Faces on the section plane no longer break into stripes when the camera moves
  ([#21](https://github.com/gregose/print-review/pull/21)).
- Toolpaths now line up with the model on printers with an extruder offset. The viewer
  corrects the 2 mm shift on the X1 Carbon without re-slicing existing jobs
  ([#23](https://github.com/gregose/print-review/pull/23)).

## 0.3.0 - 2026-12-14

Release preparation merged in [#11](https://github.com/gregose/print-review/pull/11). This version was not tagged.

Shared model review, slicing and print-settings comparison.

### Added
- **Shared model review** (#12): Keep versions and saved slices in one review, compare
  their geometry or toolpaths in Overlay, Flip or Side by side views, and attach
  numbered measurements and notes to the model or a comparison.
- **Toolpath viewer** (#5, #9): `load_gcode`, `goto_layer`, `layer_stats` and `inspect_path` for
  Bambu, Orca and Prusa G-code, plain or `.gcode.3mf`. View extrusion paths aligned with
  the model, filter by feature type, and optionally link the model section to the current
  print layer (#12).
- **Slicing with the installed OrcaSlicer** (#6): `slice` and `list_profiles` for any printer,
  process and filament preset the app ships, with validated overrides, refusal of incompatible
  presets before slicing, and a slice artifact (`job.json`, G-code, statistics) with placement
  matrices that map the G-code back onto the STL.
- **Settings inspection and slice comparison** (#7): `inspect_settings` reads a slice's effective
  settings from its own G-code against what was requested; `compare_slices` checks whether two slices
  are a controlled comparison and reports changed settings and time, filament, per-feature and
  per-layer differences. Values a slicer doesn't report are unavailable, not zero.
- **Slicing with the installed Bambu Studio** (#8): `engine: "bambu"` on `slice` and
  `list_profiles`, using Bambu Studio's own presets and machine G-code; its raw `result.json` is
  kept alongside the G-code.
- **Verified editable Bambu Studio project export** (#10): `export_project` has Bambu Studio write a
  project with the reviewed presets, overrides and placement, then re-slices it on its own and
  checks the settings and toolpath before reporting it verified.

### Security
- Slicers run as the installed apps after a code-signature check, under a macOS sandbox with no
  network or window-server access, writing only to a temporary job folder, with arguments passed
  without a shell and a timeout (#6, #8, #10).
- G-code and slice inputs are size-bounded; files in a slice folder are refused if they are symlinks
  (#5, #6, #7).

### Changed
- First-party code and documentation are now MIT-licensed. Third-party components
  and upstream material in slicer-output fixtures retain their own licenses.
- The README now includes example prompts and screenshots for measuring, comparing
  model revisions and reviewing print settings.
- Slicer discovery is based on capabilities, not a version pin: `/Applications`, then
  `~/Applications`, or an explicit path (#6, #8).

## 0.2.0 - 2026-12-12

### Added
- Canvas scenes restore across focus, extension reload and session resume (#4).
- `status` reports the running build, the scene and renderer readiness separately (#4).

### Fixed
- Agent screenshots no longer move the shared view (#4).

## 0.1.0 - 2026-12-12

### Added
- The print-review canvas plugin (#1): STLs from paths, git refs or sha256-pinned baselines, an
  optional baseline diff overlay, section planes with measured outlines, and screenshots, served by
  a token-gated loopback server with a strict Content-Security-Policy.
- Measurement, annotations and review files (#2): distance, point-to-plane, clearance, angle, hole
  and boss diameter, extents, volume and mass, wall thickness and a sampled minimum wall; pinned
  findings; reviews saved to the session workspace or, on request, the repository.

### Fixed
- Review entries made before the session workspace was known are written when there is no usable
  saved copy (#3).
