# Changelog

All notable changes to print-review are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Versions before 0.3.0 were not tagged;
each entry links the pull requests it came from.

## 0.3.0 - Unreleased

<!-- The maintainer sets the release date when tagging v0.3.0. -->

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

- **Support layers and support material** (#13, #16): support and raft overrides are range-checked for
  each slicer before slicing (a value the slicer would silently truncate is refused), for supports off,
  on without interface layers and on with same-material interface layers. The toolpath records the tool
  (`T<n>`) of every move and the tool changes, and reports commands it does not apply, so G-code that
  selects several tools is not read as one material. `inspect_settings` and `compare_slices` return a
  `support` block with the effective settings, what the toolpath shows, and support, interface and
  transition material counted from the G-code next to the engine's own estimate, never added together.
  The panel's legend lists both halves' line types in Side by side, and the slice and comparison panels
  show support material per line type. A toolpath Overlay now draws the change map for every layer
  shown, opening on all layers up to the current one like a geometry overlay, so support that exists
  in one slice shows on each layer it occupies rather than only the current one. A different support or
  interface material is not part of this change.
- **Raft and draft shield:** Filter these line types separately and compare their G-code material
  in the panel, `inspect_settings` and `compare_slices`. Shared raft or support lines are shown
  separately, not counted twice. Unsplit slicer estimates are not support-only figures.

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
