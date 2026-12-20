# Development

## Repository layout

The repository follows the [Agent Plugins 1.0.0](https://agent-plugins.org/) layout. Copilot-specific
components live under the `com.github.copilot/` namespace folder, which is the only place the
client loads them from.

```
plugin.json                                 # closed-schema manifest, no component paths
LICENSE                                     # MIT (first-party code and documentation)
CHANGELOG.md                                # release history (Keep a Changelog)
SECURITY.md                                 # security architecture and its limits
THIRD_PARTY_NOTICES.md                      # vendored three.js, screenshot credits, slicers and fixtures
assets/logo.svg, logo.png                   # project logo: vector source and 512x512 PNG (plugin.json logo)
assets/social-preview.html, social-preview.png # README header and GitHub social preview
assets/preview.png                          # 1280x720 Extensions gallery preview
skills/print-review/SKILL.md                # how agents use the canvas
docs/images/                                # full-panel README captures
docs/screenshots.md                         # maintainer recipe for README, social and gallery captures
.github/plugin/marketplace.json             # marketplace entry; keep in sync with plugin.json
com.github.copilot/extensions/print-review/
  extension.json                            # activation manifest: canvas, open input, actions
  extension.mjs                             # wiring only: spreads the manifest and adds handlers
  lib/stl.mjs                               # binary and ASCII STL parser, bounds, section stats
  lib/mesh.mjs                              # grid or exact mesh index, BVH, closest point, raycasts
  lib/analysis.mjs                          # rule results, region identity and comparison
  lib/integrity.mjs                         # mesh integrity checks and solid properties
  lib/integrity-worker.mjs                  # topology, then background intersections and nesting
  lib/solid.mjs                             # intersections and shell containment
  lib/overlay.mjs, lib/overlay-worker.mjs   # exclusive and shared material boundaries
  lib/measure.mjs                           # measurement geometry (walls, circles, angles, sections)
  lib/survival.mjs, lib/survival-worker.mjs # placed toolpath sections and nominal bead coverage
  lib/modifiers.mjs, lib/modifier-paths.mjs # frozen targets, geometry, identity and path observations
  lib/masks.mjs, lib/mask-geometry.mjs      # STL mask reading, validation and pinning; SDK-free mask meshes
  lib/regions.mjs                           # Model key, Region identity, catalogue and pinned mask copies
  lib/slicer/local-probe.mjs                # scoped control, sentinel and independent editable replay
  lib/bambu/parts.mjs                       # editable part ownership, geometry and range verification
  lib/review.mjs                            # measure dispatcher and the review file
  lib/views.mjs                             # capture, prepare and restore Review views
  web/review.js                             # view presets, colors, Review filters, mask contours and orbit
  web/panel.js                              # Review and Inspect routes, catalogue ownership and saved selections
  web/comparison.js                         # comparison sides by part, list meta, finding and layer rows
  web/translucent.js                        # model walls and modifier glass
  web/overlay.js                            # material regions, shared lighting and mask contact
  web/grip.js                               # Section chevron direction and projected drag motion
  lib/sources.mjs                           # paths, git refs, pinned baselines, diff report folders
  lib/gcode.mjs                             # streamed G-code parser (Bambu/Orca and Prusa markers)
  lib/extruder-offset.mjs                   # map G-code XY to bed coordinates using the printer profile
  lib/placements.mjs                        # version-scoped choices, previews and historical poses
  lib/catalogue.mjs                         # saved toolpaths, estimates, labels and comparison summaries
  lib/build.mjs                             # plugin version, installed revision and extension content hash
  lib/toolpath.mjs                          # toolpath artifacts, placement, .gcode.3mf, toolpath layers
  lib/zip.mjs                               # minimal ZIP reader for .gcode.3mf
  lib/scene.mjs                             # per-panel scene state and action logic
  lib/server.mjs                            # token-gated loopback server, SSE, screenshot round trip
  lib/slicing.mjs                           # slice and list_presets actions, toolpath summary
  lib/slice-profiles.mjs                    # recipe identity, resolution evidence and session catalogue
  lib/slicer/discovery.mjs                  # shared app discovery: locations, identity, --help probe, cache
  lib/settings.mjs                          # G-code config block: typed values, presets, overrides
  lib/typed-settings.mjs                    # typed override ranges, units and enums by engine
  lib/slicer/tuning.mjs                     # verified setting discovery and inherited values
  lib/evidence.mjs                          # inspect_settings and compare_slices, metrics, reports
  lib/trials.mjs                            # session trial storage, job bindings and explicit publication
  lib/inputs.mjs                            # preset names, toolpath inputs and comparison summaries
  lib/orca/app.mjs                          # find the installed OrcaSlicer, check signature and capabilities
  lib/orca/opc.mjs                          # reader for OrcaSlicer's binary preset caches (.opc)
  lib/orca/catalog.mjs                      # profile catalog: inherits, compatibility, queries
  lib/orca/filaments.mjs                    # local filament snapshots, guarded saves and recovery
  lib/orca/filament-settings.mjs            # native patch fields, nozzle rows and slicer checks
  lib/orca/condition.mjs                    # compatible_*_condition expression subset
  lib/orca/project.mjs                      # bed placement matrices and the input 3MF
  lib/orca/runner.mjs                       # sandboxed CLI run and the toolpath artifact
  lib/orca/sandbox.mjs                      # shared macOS slicer sandbox
  lib/bambu/app.mjs                         # find the installed Bambu Studio, check signature and capabilities
  lib/bambu/profiles.mjs                    # Bambu Studio's JSON profiles: inherits, include, blacklist
  lib/bambu/runner.mjs                      # sandboxed Bambu Studio slice-only run and its artifact
  lib/bambu/export.mjs                      # export_project: sandboxed project export and its round trip
  lib/bambu/differences.mjs                 # independent, per-stage extrusion and command evidence
  lib/bambu/replay.mjs                      # re-slice comparison identity, report rows and move witnesses
  lib/bambu/project.mjs                     # the Bambu Studio project handed to the exporter, and its reader
  lib/bambu/thumbnail.mjs                   # plate thumbnails (software rendered PNGs) for the exporter
  web/                                      # panel page, styled with the app theme tokens
  vendor/three/                             # three.js r185 (MIT), with its licence and checksums
fixtures/                                   # analytic STLs and their generator (node fixtures/analytic.mjs);
                                            # synthetic G-code and a toolpath artifact (node fixtures/gcode.mjs);
                                            # slices/: real OrcaSlicer toolpaths of one cube (baseline,
                                            # 4 walls + 30 % infill, 0.25 mm layers) and a real
                                            # Bambu Studio toolpath of a cube on the H2D
scripts/check-manifests.mjs                 # zero-dependency manifest and hygiene checks
scripts/check-orca.mjs                      # opt-in checks against the installed OrcaSlicer
scripts/check-bambu.mjs                     # opt-in checks against the installed Bambu Studio
scripts/check-bambu-export.mjs              # opt-in editable project round trips
scripts/check-supports.mjs                  # opt-in support, raft and shield checks
scripts/check-settings.mjs                  # opt-in typed discovery and command comparisons
test/                                       # node --test suites; test/support stubs the SDK
.github/workflows/ci.yml                    # CI
.github/workflows/actions.lock              # action lockfile (generated by gh actions-lock)
```

There is no `package.json` and no build step. The app resolves the Copilot SDK import, and
three.js is vendored.

## Running the checks

```bash
node --import ./test/support/register.mjs --test "test/**/*.test.mjs"
node scripts/check-manifests.mjs
```

CI runs these commands without installing either slicer. The tests use fake engines and
recorded outputs. The following opt-in scripts run installed apps on macOS.

`node --import ./test/support/register.mjs scripts/check-filaments.mjs` exercises the registered actions against signed OrcaSlicer with a disposable home and session. It checks flow ratio, H2D Standard pressure advance and its M900 command, inherited values, native field types, an invalid inactive row and a field omitted from G-code. It covers 0.8 mm PLA and a 0.4 mm Generic PETG derivative on a Textured PEI Plate. Separate slices select High Flow and, for PETG, E3D High Flow to check their M900 commands before, during and after the Standard edit. The check also covers local and base presets, backups, stale Slice profiles, fresh replay and factory cache hashes. Synthetic default and account folders cover switching stores, checking the exact create and update metadata, and rolling back after a sidecar edit. The check does not sign in or upload.

`node --import ./test/support/register.mjs scripts/check-modifiers.mjs` runs the H2D PETG block and
tee controls on both signed apps, including sphere, two-shell inside-out STL and STL blocker masks,
checks regional and whole-command comparisons and independently replays the Studio exports. Temporary files stay outside the toolpath library.

On a Mac with OrcaSlicer installed, `node --import ./test/support/register.mjs
scripts/check-orca.mjs [--model part.stl --reference plate.gcode.3mf --overrides overrides.json --rotate 30]`
slices real models: cubes on Bambu, Prusa
and Voron printers, an incompatible filament (refused before spawning), placement against the G-code
extents, and optionally a parity and determinism check against a GUI-exported reference. It then
reads the unified log for sandbox denials of network or WindowServer access. It also checks discovery
(default, cached, and a temporary copy-on-write clone of the app at a non-standard path given through
the input and the environment variable, through a symlink, and after reinstalling) and slices with the
clone. Set `PRINT_REVIEW_ORCASLICER` to check an app elsewhere.

`node --import ./test/support/register.mjs scripts/check-bambu.mjs` checks Bambu Studio discovery,
presets, slicing and placement. `node --import ./test/support/register.mjs scripts/check-bambu-export.mjs`
checks repeated editable project exports and their independent re-slices.

`node --import ./test/support/register.mjs scripts/check-supports.mjs [--engine orca|bambu]`
slices `fixtures/overhang-tee.stl` with each installed slicer with ordinary skirt vs draft shield,
raft with and without supports, supports off, on with zero interface
layers, and on with interface layers, then reads each back through `inspect_settings` and compares them
through `compare_slices` (effective support settings, support and interface moves and grams from the
G-code, deltas) and checks that out-of-range or mistyped support values, and a support filament the job does
not load, are refused naming the setting.

Add `--dual` to run the H2D PETG/PLA case through saved Slice profiles, slicing, inspection,
Toolpath status, numbered Review findings and Studio's editable export and standalone re-slice.
With both slicers, it also checks each slot's weight difference against the two G-code headers.

`node --import ./test/support/register.mjs scripts/check-settings.mjs` checks typed discovery,
override readback for each tuning family and changed versus unchanged commands with both installed
slicers. The reference printer is a test input only.

`test/support/register.mjs` maps `@microsoft/copilot-sdk/extension` to a small stub. Test files that
load SDK-dependent modules also register it themselves, so a plain `node --test` passes too. This lets the
library modules and `extension.mjs` load outside the app. The wiring test imports `extension.mjs` and
asserts that the registered canvas equals the `extension.json` entry plus handlers, which is what the runtime
enforces on first open.

To try changes in the app, reinstall the plugin from your checkout (local installs are cached):

```bash
copilot plugin install /path/to/print-review
```

Then reload extensions. The provider should be dormant before the first open. Unexpected eager
startup can indicate a rejected activation manifest. After opening, check `status.provider.build`
against the checkout: `lib/build.mjs` reads the version from `plugin.json` and hashes extension files.

Don't keep a `.github/extensions/print-review/` copy in a checkout while testing the plugin. A
project-scoped extension shadows the installed one.

## Canvas behaviour

**Ownership:** A Model owns its Versions and Regions. A Version + Placement + Slice profile +
optional Local modifier produces a Toolpath. Review refers to these objects through numbered items,
their Subjects and saved views. Replies belong to the item.

- **Viewer:** binary and ASCII STLs, orbit, pan and zoom, fit, camera presets, and per-file info
  (format, triangles, bounds in mm, sha256).
- **Geometry Overlay:** both versions stay visible through each other. [Material regions](#geometry-overlay)
  come from the two solids in STL coordinates, before placement. A section and a screenshot use
  the same boundaries as the viewport.
- **Section:** a clipping plane with a filled cap and cut outline. X and Y use STL axes. For a
  placed model, Z is bed height: `normal` dotted with the model point plus `offset` equals
  `bedZMm`. With a matching toolpath visible and the link on (the default) this is the rail's print Z
  minus half the actual layer height. The link is one scene setting, `layerUnlinked`, saved with the
  section and independent of Section on/off, the shown toolpath and the placement. Unlinked, the cut
  and the layer move independently and neither relinks the other; relinking snaps the cut to the
  current layer. Recompute the plane on every transition, including restore and same-index
  switches; neither a saved plane nor an old `syncSection` flag overrides the current placement. The section
  report names the `bed` frame for its position; outline bounds, picks and measured points
  remain in the STL frame. Use `goto_layer.height`, not model `z`, when placement changes +Z.
  The mesh, stencil and face highlight interpolate signed distances from STL vertices, not
  camera-space positions. A face exactly on the plane stays with the solid behind it, so
  orbiting the camera cannot break it into stripes. The guide and picks use the same cut height.
- **Toolpath view:** models, measurements, pins, section and plane sit in one group whose matrix
  is the selected model-to-bed placement (`toBed` in the page state), so the bed is level at Z 0
  and print Z is up. Showing a toolpath recalls its version and placement and draws through the
  job's recorded matrix. Hiding the paths retains the placement. Geometry comparisons alone
  use the original STL frame. Replace matrices rather than multiplying them on each change.
  Picks are converted back to STL coordinates
  before they are stored or sent; the picking plane is derived from the model-space section plane
  for each render. The grid lies under everything loaded, as drawn. Each draw sets the near and
  far planes from the visible bounds in camera space, including the grid, section guide, markup
  and travel. Hiding paths in the same placement keeps the camera and orbit target in place.
  Plain G-code stays in bed coordinates (G-code plus the extruder offset) unless given a transform;
  without placement it cannot drive a model cut.
- **Measurement:** distance with snapping and ΔX/ΔY/ΔZ, point-to-plane, clearance, angles,
  hole/boss circles, extents/volume/area/mass, wall thickness at a point and minimum wall over the
  model. Sections report loops, perimeters, hole fits and the minimum in-plane wall width. Clicks on
  a cut face pick on the section plane.
- **Annotations:** notes and findings (severity, status) pinned at a point or a measurement.
  Measurements and pins are drawn over the model and in screenshots. Those anchored in the part a
  section removes are hidden with it, and overlapping labels are stacked.
- **Agent actions:** see the [skill](../skills/print-review/SKILL.md#actions) for the full list.
  Scene edits and panel interactions share one queue. Profile queries, slicer runs, export and
  evidence reads don't hold that queue. `slice` snapshots placement before slicing and refreshes
  the catalogue afterwards. `compare_slices` attempts to register the report on the scene queue;
  check the returned `comparisonId` and `status.compare` for the listing and open view.

### Panel layout

The 3D view is the main surface; everything else is arranged the way slicers and CAD viewers do it.

- **Top bar:** Fit frames the part in the space clear of the rail, captions and controls. View holds camera presets, Fit whole plate and Solid / Translucent. Measure opens one palette for Distance, Angle, Circle and Thickness. Thickness offers Thinnest wall. Note is a direct action.
- **Model colors:** version and Other model swatches open a ten-color picker with Auto beside
  the Custom color well and hex field. Each selection or complete `#RRGGBB` entry saves immediately. The picker stays
  open to try more colors. Esc or a click outside closes it and keeps the last choice.
  Auto assigns slots in catalogue order. Model colors are stored by exact source
  independently of Review navigation. In Translucent, separate targets retain the nearest
  entry, exit and far wall. The composite uses depth and normal changes for rims, including
  softer hidden lines and darker pigment contours on light backgrounds. Picks still intersect
  the original surfaces and section caps. Single toolpaths keep the model eye, swatch and
  rendering control. Opaque path colors draw after the translucent composite but still
  depth-test against Solid and other paths. Screenshots use the same renderer.
- **Tool options:** the palette names the active tool, what to click next and the Snap setting. Repeat picks keep the tool and Snap. Esc cancels the innermost editor, confirmation or pending picks before exiting the tool. Hover previews the snapped vertex, edge or face, the ray and length for Thickness or the rim for Circle (`preview: true`). Pending picks and measurements use screen-sized points and strokes. Labels clear the selected rim in the view and in screenshots. Circle measures a section loop only on the cut face and rejects a non-round loop with "Not a circle". An identical visible measurement on the same source and placement is reused.
- **Toolpath overlays:** the upper grip sets the current layer, the lower the first visible layer. When they coincide, initial upward movement selects the upper grip, downward the lower. Both accept arrow keys, Page Up/Down, Home/End and direct entry: whole numbers are one-based layers, decimals or `mm` are Print Z. The wheel steps the upper grip. In comparisons the rail follows the taller print and shows differing positions or a finished side. `interfaceStops` links emitted stack differences to a shared contact on the same source and placement. **Role** filters line types and Travel. Side by side lists both jobs' roles; Flip lists the visible job. Overlay shows Only A / Only B / Both.
  For multiple filaments, Role lists observed slots; Filament colours and filters the same
  paths by one-based slot. A shared slot row requires the same index, preset and preset hash,
  material, nozzle and display colour. Otherwise each side has its own toggle. Hidden roles and
  hidden slots both exclude extrusions, including from Overlay matching. Travel stays independent.
  Review saves both filters and the colour mode; interface findings reveal the witness layer,
  outline the passes and project the model boundary onto that layer. Back restores the prior view.
  Clicking a rendered bead, ribbon or line maps the hit to its packed segment, original layer and Toolpath. Overlay groups retain the source layer boundaries. `packedMove` skips the same non-spatial commands as `packLayer`. Toolpath-only sessions use the first G-code hash as the review key input; individual notes retain their own Toolpath bindings.
  Inspect owns whole-job estimates and **By line type**. Filament length counts extrusion; mass uses each tool's diameter and density. Never sum line times: for the Studio right-half box the feature times add to 1,249.76 s but the print estimate is 1,180.14 s.
- **Section:** shown when a model is drawn. The key folds without changing path filters. Section keeps axis and kept side together. A linked cut displays **Cut Z** separately from **Print Z** on the rail.
  Select Z/X/Y and the side to keep. In model view the position field and corner handle move
  the plane continuously. With a matching placed toolpath visible, an enabled Z cut follows the layer
  rail by default and a read-only midpoint replaces the field and handle. A chain button beside the Z
  position, the only link control and status, unlinks it: the cut stays where it is, the field and
  handle return and each moves alone. Press it again to relink at the current layer. It shows
  only for an enabled Z cut with a visible matching placed toolpath, never for X/Y. The layer rail has
  no link mark.
  The plane cuts models only, never a toolpath. In a toolpath comparison the shared rail drives
  a linked section, and an unlinked one keeps its plane, even though the model and section controls are hidden.
- **Review and Inspect:** a fresh model opens in Inspect. An explicitly selected discussion opens in Review. Arrow keys, Home and End switch tabs. Inspect goes directly to the visible ordered pair, otherwise the visible Toolpath or Version. Selecting Inspect from a discussion checkpoints the current camera, section, layer window and panel without applying another view. **Back to #** uses the same history as linked evidence. The renderer keeps unsent text, attachments, choice, focus, selection and scroll locally. `web/panel.js` restores legacy `scene`, `profiles` and `compare` selections inside the shared inspector.
- **Inspect tabs:** Model, Slice profiles and Comparisons open their lists without changing the scene. Each tablist handles arrows, Home and End independently. Empty lists remain available. **Back** beside the tabs restores the preceding inspector or list, its disclosures, scroll and focus. The toolbar’s **Previous view**, **Back to pair** and **Back to #** follow the separate viewer history.
- **Model:** expand a Version to see its Placements and each placement's matching Toolpaths. Selecting a placement shows the model without paths. A job needs both a matching parent and placement. **No matching placement** includes standalone G-code and content matches from another source. A Version shows geometry, placement and source. Other models are separate. Model swatches stay editable during a comparison.
- **Model source:** on macOS, **Show in Finder** sends only a loaded layer ID. The provider resolves the original local STL again, checks its placement source identity and selects the file with `/usr/bin/open -R`. Git revisions and pinned sources have no reveal action.
- **Regions:** one shared list across Versions. The inspector shows the coordinate frame, dimensions, placement and links to matching Toolpaths. Fixed Print Z bands show the range once. Model-space volumes also show the projected Print Z span or the placement error. Outside a comparison the view shows a volume outline or Print Z slab. The list, modifier links and view use `status.regions[].title`.
- **Slice profiles:** read requested printer, process, ordered filaments and overrides without switching the displayed job. `profileTitles` in `web/comparison.js` prioritizes distinguishing requests within an engine. Explicit names take precedence. The renderer adds local changes and disambiguates collisions by Version, placement, engine, preset or key. Raw G-code keeps its file label. Names are presentation, never identity.
- **Toolpath:** **Model** links to the unique loaded revision with the job's exact source identity. A content-only match can group a job but cannot identify that file. **Slice profile** uses the same name as the list and destination. The inspector links any local Region and distinguishes no modifier from an unrecorded or unavailable one. **Estimates** shows print time, filament mass and length before support measured from G-code. **Support interface** distinguishes configured layers from emitted heights. **Filament estimates** gives per-slot metres, grams and reported components, including reported zeros. **Effective settings** shows recorded values, mismatches and unavailable settings.
- **Comparisons:** **Compare…** pairs two different prepared Versions or two usable Toolpaths. The picker opens an existing ordered pair or adds a new one. Either Toolpath link reads that job in place. Its A/B mark identifies the inspected side independently of Flip. Comparison actions on user-created pairs include removal with Undo. Measurements, notes and comparisons added in the panel are attributed to `user`; saved `maintainer` and `you` also read as `user`. Setup, naming and cleanup remain available through `load`, `place`, `save_slice_profile`, `save_region` and `remove`. Removing a placement requires no attached Toolpaths, including hidden or unparsed jobs.
- **Comparison inspector:** show shared facts once and differences in aligned A/B columns. Compare Model, Placement, Slice profile and Local modifier. Distinguish requests from G-code settings. When preset names, contents or sources differ, list differing overrides rather than unrelated preset changes. **Shared requests** expands common overrides. A re-slice keeps the reviewed inputs and lists settings changed by the exported project. Keep missing values and unverified inputs explicit. Hover over settings for slicer keys and A/B marks for source details.
- **Comparison evidence:** **Support interface** links measured heights to exact rail positions for different stacks with an unambiguous common contact on the same placement. **None** means no interface in that stack at that height. **Layers** identifies changed layers across the job or the first schedule mismatch with both heights. **Estimates** and **Support material** show B minus A when comparable. Missing slots, changed materials and unlike time sources have no delta. **Findings** summarizes check changes and exclusions. Geometry pairs show their Versions, volumes or diff report. See `status.comparisons[].detail` for input checks, hashes and job details.
- **Geometry comparisons:** A and B indicate order. Each version keeps its own color,
  including for removed material (A) and added material (B). Reversing the pair swaps
  the letters, not the colors. Only the letter ink adjusts for contrast. The letter and
  version name appear on the Flip switch, in the Overlay key or above each half in
  Side by side. Space switches sides in Flip. The outlined Exit button closes the view
  and keeps the comparison in the list.
- **Compare bar:** while a comparison is open, at the top left of the view (where the tool strip goes): its kind icon, Flip / Overlay /
  Side by side, Flip's A/B switch or Overlay's key, and Exit.
  Both means shared solid material (ice blue) for geometry and matching paths (grey) for
  toolpaths. Toolpath tags and the path change map use teal for A and violet for B.
  The visibility key hides for geometry comparisons and toolpath overlays.
  Opening a toolpath comparison hides the model so both toolpaths are visible, and Exit shows it
  again. Each toolpath is drawn as printed, through its own placement. When the two placements turn
  the model differently (not only move it), a comparison opened without a mode starts Side by side,
  each half as printed with one camera and scale; a restored comparison or a chosen mode is kept,
  and same-pose pairs still open in Flip. Flip changes the toolpath, never the camera. The inspector
  names changes to geometry, placement, slicer, presets and settings separately from unverified
  inputs. A switch protects both incoming keys and the old pair until both reads succeed. On failure
  keep the old pair and rail; after either outcome trim the parsed cache back to three.
  One print-height rail drives both (`railSide`, `followRail` and `nearestLayer` in `web/beads.js`,
  shared with the extension): it runs through the taller print by top-layer print Z, A on a tie,
  whatever the A/B order, and the other toolpath shows its layer nearest the rail's print Z. Once the
  displayed print Z exceeds the other toolpath's top, even if the current layer started below it,
  that toolpath has finished: its window
  ends at its last layer and is drawn as dimmed history with no current layer or travel, and the
  rail and compare bar say so ("A finished at 18 mm"). A window
  entirely above its top keeps only the top layer. The rail, its height and the finished side are in
  `state.rail` and the open comparison's `rail`, and the rail's toolpath and layer are saved with the
  scene. Height and step requests move the rail; a layer number on the shorter toolpath moves the rail
  to that layer's print Z, so with different schedules the shown layer can be one off from the number
  asked. A toolpath overlay is a change map
  of every layer shown (`changeMap` in `web/beads.js`), opening on all layers up to the current one
  like a geometry overlay (the lower handle narrows it): extrusions within half a line width of the
  other toolpath's paths for at least 80% of their length are in both (grey, drawn once from B), the
  rest are only in A or only in B (the sides' colours). Both sides are matched on the bed as
  printed: each is mapped through its model-to-bed placement, so distances are in bed XY and each
  part keeps its rotation and position relative to the common bed origin. Each rail layer is
  compared with the other toolpath's layers nearest in print Z, pairing only within the shared height
  range (`overlayLayerGroups`). Finer layers, such as support at its own layer height, can share a
  rail layer. If either side reaches the 200-layer history limit, the window narrows from the bottom
  so omitted history isn't shown as a change. Rail layers above the shorter print's top compare with
  nothing (only the taller side). Side by side
  and Overlay split the bead budget between the two sides; Flip and Side by side keep line-type
  colours.
- **Measuring in a comparison:** `measure_source` checks the working revision, ordered pair, named side, source bytes and job placement before opening its Version. The picker uses the source mesh. Unmatched G-code keeps path inspection and view notes. The measurement belongs to the Version; attach it to a reply by item ID. The source checkpoint restores the pair or Toolpath before the ordinary discussion checkpoint, including after cancellation. Note on a pair still belongs to the comparison.
- **Review tab:** the count covers open conversations. Unanswered questions come first, followed by open notes and discussed findings. A selected conversation shows its evidence and composer together. Reply opens it without moving the scene. Linked notes have their own numbers and a link back to the measurement. Opening a measurement shows its details and linked notes. Disclosure leaves viewport marks alone. Use each eye or Hide all / Show all to change visibility.
  **Checks** groups rules and witnesses by family, input hash, Toolpath, Subject and region. Live runs supply status even when no finding was recorded. Saved observations retain their coverage; they cannot establish a clean check. Interrupted checks and undisclosed high-severity findings come first. Retry uses the inspector's existing analysis request for the current input.
  Widened-wall observations retain their original raw layer ranges, views and numbers. Review summarizes repeated measurements only for matching input, model, Toolpath, transect, widths and roles with complete coverage. The intervening layers must be accounted for by support paths alone. Print Z uses the first and last layer tops, not the bottom of the slab or the section height.
  **All items** searches numbers and text, including replies and named evidence. Filter and `list_findings` share one predicate (`matchesFinding` in `web/review.js`): Subject, exact status, kind, rule, category and source, and inclusive minimum severity, combined with AND.
  The panel order is Needs decision, Subject, Source, Rule, Kind, Status, Minimum severity.
  Subject is one select grouped by type, listing only types with items; each option is one
  result or ordered pair, and its value is the subject's stable reference, never its label.
  The selected Subject wraps on a full-width line and stays listed with no matches. Choices
  take each Toolpath's `name` from `status`, Version names and comparison titles; when two
  choices of a type read the same, they add the comparison's change line, then their short
  references. Analysis rows and feature group headers use the same Subject names, and fall back
  to the stored `analysis.label` only when the Subject is no longer listed. New analyses store
  the Toolpath's `name` (Version, Slice profile, Region label and local settings) as
  `analysis.label`. Source reads the original `createdBy` (with earlier
  "maintainer" and "you" read as user) and, for automated checks, the family of
  `analysis.rule`; editing an item doesn't change it. The panel offers Source instead of
  Category: Any, User or agent, User, Agent, Automated, then the check families present in the
  review. The API keeps `category` and `inputHash`. Measurements match directly only on
  Subject, Source and Kind (**Measurement**); status, severity, rule and decision exclude them.
  Linked notes match independently of their measurements. Collapsing a feature leaves its markup in place. Number badges
  use their own line height and align with the kind icon. Each row has its number, a kind
  icon (the toolbar's) and a plain label. Numbers are permanent (`no`), the same in the list and on
  screen. Each viewport badge shows the same number and kind icon. Its text
  shows on hover, focus or selection (a new measurement is selected), and a measurement's part labels (ΔX, radii) show only while it's
  selected. Screenshots draw every label in full. A selected measurement stays lit in the view.
  A new measurement's success announcement stays in the status live region without a second visible
  toast; measuring progress, errors, duplicate-measurement feedback and unrelated actions retain
  their visible messages.
  Severity is a dot in the pin's colour and a word, not a pill. A note made in a comparison pins only
  while that comparison is open; its row names the comparison and opens it.
  The Review menu's Save review to repo writes the default path in the checkout without committing. Clear measurements confirms the full count with a second click. If that count changes before the provider handles the request, the user must confirm again.
- **Notes:** Choose Note and pick a point or Use current view. Post note needs just text.
  More options holds severity and Needs decision. The pin on a selected measurement's label
  opens the same composer, linking the new item by `measurementId` with its own view.
  Select a note or finding to recall its view, or use Reply to open its conversation in place.
  Attach captures a view, Version, comparison or existing item's saved view. Each link opens
  the existing inspector or Review row. Back returns to the discussion's working view and selection.
  Ctrl+Enter or Command+Enter posts from either text field. Resolve and Reopen only change status.
  Deleting an item with replies or a local reply draft requires inline confirmation.
- **Narrow panels** (720 px and less): the bottom sheet shows the active question when reduced. Expand it to browse or write. The viewport and rail use the remaining height. Both comparison panes use one camera and equal dimensions; projection, markup and picking use the same offsets.
- **Section:** unlinked cuts have a range slider and an exact mm field. Arrow keys step by
  the length of a screen pixel at the orbit target; Page keys step ten times as far. Shift
  sets the unit to 1 mm. Home and End reach the two limits. At compact widths the controls
  wrap beside the legend. Linked Z uses only the layer rail.
  A 12 px ring sits at one visible plane corner. Two open chevrons follow the projected
  drag direction. Hover, keyboard focus and drag increase only the stroke opacity.
  The corner stays selected until its 60 px target would leave the view, meet a control
  or label, or pass behind the model. Drag locks that corner and inverts perspective
  along the plane normal. Near an end-on view, the chevrons and drag turn vertical.
  With no corner visible the slider and numeric field stay in place.
- **Theme:** native semantic tokens on the root or body remain authoritative. Without them, the
  viewer supplies complete light/dark palettes, using the host's explicit colour mode when present,
  otherwise the browser's preferred colour scheme. Theme changes refresh the grid, screenshot
  background/text and cached neutral toolpath context; model and line-type colours retain their
  data identity. A browser preview can follow its browser colour scheme, but does not receive the
  native canvas's theme injection merely by being opened as a web page.

When G-code loads, `sliceOverview` in `lib/evidence.mjs` reads the G-code's own config block
and the job folder's `job.json` and statistics once. The overview's `estimates` contains
the values and their sources. The toolpath list comes from `lib/catalogue.mjs`, which reads a bounded
G-code header and footer and available summary without parsing each toolpath. The parsed overview
replaces those estimates and supplies `featureTimes` and `lineMaterial` to Inspect. A toolpath
comparison of two job folders runs the same computation as `compare_slices` and keeps its
report path. Folder keys include the job hash so two revisions can share identical G-code.
`detail` retains the checks, `designControlled`, revision hashes in `models.a` and `models.b`,
and a bounded schedule summary. The open pair derives `currentLayer` from the loaded toolpaths,
not the largest changes. A plain G-code file has no job folder; the comparison is visual only and
`detail.unavailable` explains why.

`compare_slices`, `compare` and `status.comparisons` expose ordered `sides.a` and `sides.b`,
`changedInputs` and `unknownInputs`. For saved jobs, `changeLabel` describes the changes independently
of the user's `summary`. `lib/inputs.mjs` uses the comparison checks, typed requests, effective
differences and local evidence before the settings list is shortened. A modifier request is local,
not a global override. Only `designControlled` earns **Geometry changed, settings controlled**.
These summaries are derived in memory. Reopening a scene uses bounded job headers and saved checks;
changed job or G-code bindings invalidate the old comparison evidence.

For OrcaSlicer's generated preset IDs the inspector shows the inherited names, preserving filament
order. Named presets keep their own names. The overview retains `requestedId`, `usedId` and the
original comparison status; `inspect_settings` keeps the requested and observed inheritance records.

Measurements and annotations carry a permanent integer `no` from one counter, `nextNo` in the review
file, so a number is never reused after a deletion. A review saved before numbering is numbered on
load in list order, measurements first and then annotations, and the counter continues after the
highest. Annotations have `visible` like measurements (missing reads as `true`). When two panels merge
and both numbered a new entry the same, the incoming one is renumbered.

Panel messages posted to `/ui` (a JSON object with `kind`) that concern the review:

- `{kind: "measure", input}` records a measurement by `user` and returns `{id, no, summary, headline}`.
  If a visible measurement has the same kind and inputs (numbers within 1e-6 mm, labels ignored), none
  is added and the reply names it: `{id, no, summary, headline, existing}`, where `id` and `existing`
  are the existing id. The agent's `measure` always adds.
- `{kind: "measure", preview: true, input}` runs the measurement for hover feedback and returns
  `{preview: true, kind, summary, headline, overlay, result, existing?}` without recording, numbering,
  saving or changing the scene version. `clear` and `min_wall` can't be previewed.
- `{kind: "measurement", id, visible}` and `{kind: "annotation", id, visible}` show or hide one item;
  `{kind: "show_findings", visible}` shows or hides every measurement and annotation. They return
  `{saved}`.
- `{kind: "annotate", input}` returns `{id, itemId, no}` for a new annotation. The panel sends
  a `noteId` with the request to reuse the item's UUID on retry. For a reply use
  `input: {itemId, text, replyId}`; the receipt includes the saved `replyId`. For each attachment,
  `prepare_reply_link` takes `itemId`, `link` and the renderer's `capture`. The renderer keeps
  the returned `draft` snapshot until removal or confirmed posting and sends `links: [{draft}]`
  on each attempt. The provider verifies the snapshot against the renderer and discussion,
  then checks the original evidence. The saved reply contains no draft or signature.
  When deleting a discussion, the panel sends `lastReplyId` alongside `input: {remove}`.
  The provider checks the latest saved reply under the write lock before deleting.
- Only the viewer sends `post_choice`, with `itemId`, `replyId`, optional `text` and
  `choice: {revision, previous, optionId}`. Use `decision.revision` and `decision.lastChoiceId`
  (initially null). To withdraw, replace `optionId` with `withdraw: true`. The provider checks
  both revisions against the saved question under the reply lock. Retry with the same request.
  A `question` event updates edited options in other panels without replacing local drafts.
- A coded failure (for example a circle that isn't round) is HTTP 400 `{error, code}`, such as
  `{error: "Not a circle", code: "not_a_circle"}`.

Panels showing the same model share one review file. The provider queues the read, merge and
atomic replacement by file. A changed `revision` triggers a merge by id, taking saved replies
and unchanged annotation fields from disk. This panel's edits win on a clash.
`status.review.mergeNote` reports merges. A reply appends directly to the saved parent. After
replacement, a `replies` event updates the conversation in attached views without a scene change.

Camera presets (`iso`, `top`, `bottom`, `front`, `back`, `left`, `right`) use the displayed frame
(bed for a placed model, STL for geometry comparison). `top` looks down −Z, `front` looks along +Y and `right` looks along −X.

### Sources

| Form | Meaning |
|---|---|
| `"models/part.stl"` | Checkout-relative path (must stay inside the checkout) or absolute path |
| `{ "path": "models/part.stl", "ref": "main" }` | Read-only `git cat-file` at a ref; refs starting with `-` are refused |
| `{ "path": "models/part.stl", "pinned": true, "manifest": "pins.json" }` | Baseline pinned in a manifest (default `stl-baseline.json`), read at its commit and sha256-checked |

`load_gcode` `file` takes the same forms for `.gcode`, `.gco`, `.g` and `.gcode.3mf`.

A pin manifest looks like `{"commit": "<sha>", "sha256": {"models/part.stl": "<hex>"}}`.

The checkout defaults to the session working directory. Pass `checkout` (absolute) to use another one.

### Diff report format

`diff` with `diffDir` reads a folder written by any comparison tool:

- `report.json`: an object whose `status`, `reason`, `tolerance_mm3`, `volumes_mm3`,
  `byte_identical`, `net_boolean_volume_delta_mm3`, `raw_signed_volume_delta_mm3`,
  `delta_disagreement_mm3`, `surface_area_delta_mm2`, `diagnostic_bounds_mm` and `topology_note` fields
  are quoted verbatim. All of them are optional.
- If `inputs.baseline.sha256` and `inputs.candidate.sha256` are present, they are compared with the
  meshes you loaded.
- `added.stl`, `removed.stl`, `added-outside.stl`, `removed-outside.stl`: optional difference meshes.
  The `-outside` meshes are drawn as wireframe.

`baseline` is required. Supply `candidate` to compare two solids, `diffDir` for a report,
or both. Check `diff.inputHashCheck`: the viewer uses supplied meshes only if the baseline
and each loaded candidate match the report. The report belongs to that ordered comparison.
When classification is unavailable, Overlay shows the matching added or removed regions
with the named source for context, or the loaded surfaces if no regions match. A missing
mesh gives no evidence of zero volume. The [README example](screenshots.md#prepare-the-model-and-the-comparison)
has intersecting faces: the key names **A - Baseline** and **B - copilot-earpiece.stl · Added**.

### Geometry Overlay

`diff` and an open geometry `compare` in Overlay return `material`. The same result appears
in `status.comparisons` for the open pair. `pending` includes the solid checks on both
versions. A missing candidate or invalid solid gives `unavailable` with a reason. `completed`
gives `a`, `b` and `both`, each with `triangles` and `volumeMm3`. These are exclusive A,
exclusive B and their solid intersection. In **Volumes (mm³)** the inspector shows each
version's source volume under **Total** and its exclusive volume under **Only here**.
**Both** gives the intersection and **Δ** compares the totals (B − A). The
inspector shows available columns and keeps any supplied report separate. Only a
computed empty region reads zero.

The worker runs after [Mesh integrity](#mesh-integrity) confirms both solids. It traverses
the other mesh's exact BVH for each source face. An intersecting triangle splits a convex
piece only where its intersection segment reaches that piece. A ray from each piece's
interior determines whether the other solid encloses it. An enclosed face bounds the
intersection and, reversed, the cavity in the other solid's exclusive region. Matching
outer skins contribute once. Opposite faces touching across a boundary add no shared volume.

Binary STL coordinates can round differently on the same sloping wall. Two triangulations
of a 48-sided bore with reliefs at 1.50 and 2.58 mm differed by up to 0.00000305 mm below
both reliefs. For tilted binary surfaces, project the Float32 spacing of the three coordinates
along the normal. Require aligned normals for a coincident skin. Allow both endpoints'
rounding when a crossing segment ends on a face edge. Axis-aligned walls compare the
stored coordinate directly; a single representable step can be a real gap. If a nonempty
region has nonpositive signed volume or its integrated normal exceeds one Float32 epsilon
times its area, repeat the binary construction using stored coordinates within the remaining
budget. An inconsistent result gives `unavailable`, never a partial set of solids.

The provider keeps one pair in memory. Swapping A and B reuses the boundaries and swaps
the two exclusive render passes without refitting. Exit, replacement or removal releases
the provider meshes. Only the viewer gets their temporary mesh references. It draws each
region into its own depth and stencil buffer, so even a completely enclosed part remains
visible. Stripes distinguish exclusive regions at separate depths. Sections cap each
region independently; picks still use the first visible source surface or cut face.
The review stores the input identities and view. Reopening rebuilds the regions.

#### Overlay worker measurements and limits

Apple M1 Max, macOS, Node 22 arm64. One cold process per row, sequentially. Start after
preparing the arrays and stop on worker exit, including startup, input cloning and result
transfer. Peak is `resourceUsage().maxRSS` in MiB for parent and worker, excluding the
renderer. V8 old space is limited to 768 MiB; typed arrays use separate memory.
For the scaling runs, copy the closed 2,860-face [added earpiece](screenshots.md#prepare-the-model-and-the-comparison)
along Y at `8 * copyIndex` mm in Float32. Translate B by 0.15 mm along X for overlap
or 8 mm for separation.

| Pair | Input faces per side | ms | Peak MiB | Work | Output faces counted | Result |
|---|---:|---:|---:|---:|---:|---|
| Front panel | 2,508 / 2,508 | 210 | 77 | 355,366 | 6,594 | Completed |
| Rear panel | 2,416 / 2,814 | 190 | 77 | 348,117 | 3,874 | Completed |
| Enclosed insert | 624 / 956 | 53 | 69 | 3,396 | 2,204 | Completed |
| 4 mm air gap | 624 / 956 | 52 | 67 | 0 | 1,580 | Completed |
| 1 earpiece | 2,860 | 160 | 80 | 108,173 | 8,999 | Completed |
| 60 overlapping | 171,600 | 3,593 | 254 | 6,545,016 | 539,127 | Completed |
| 106 overlapping | 303,160 | 5,809 | 342 | 10,000,001 | 818,161 | Interrupted: face pairs |
| 106 overlapping, Retry | 303,160 | 6,570 | 378 | 11,636,052 | 952,427 | Completed |
| 186 separated | 531,960 | 3,617 | 514 | 0 | 1,048,577 | Interrupted: output faces |
| 186 separated, Retry | 531,960 | 3,559 | 516 | 0 | 1,063,920 | Completed |

Automatic classification allows **10 million** candidate face and fragment comparisons
and **1,048,576** output faces across all regions. This covers the 60-copy overlap while
bounding both the more expensive splits and the large, disjoint output. `interrupted`
includes `reason` and the work and face counters in `coverage`, including the operation
that crossed the limit. No partial meshes are shown. **Retry** (`compare` with `op: "show"`,
`id` and `retry: true`) reruns interrupted source checks and doubles the two Overlay
budgets once. The input face cap for Mesh integrity stays fixed.

### Mesh integrity

`load` and `status` summarize each model's findings, incomplete rules and volume reason under
`meshIntegrity`. `analyze` waits for active work or reruns the checks and returns them under
`meshIntegrity`. Pass `version` to target another id or `deep: false` to read without
recomputing. Mesh positions are in STL millimetres, before placement. Unreadable files leave the
scene intact and set `status.invalidInput`. Readable trailing binary data gets a file finding at
the first extra byte.

`ruleResult` records a name, version, input hash, scope, method, tolerance, coverage and category
(`defect`, `process risk`, `requirement violation` or `unavailable`). Pending rules complete, skip or
are interrupted. Nearby elements sharing a vertex form a patch. Findings carry observations, exact
bounds and coordinates, zero-based source faces, edge endpoints or representative triangles.
Review stores this evidence under `analysis` on a normal numbered finding. The pin starts hidden.
Its number, user edits and deletion persist independently of the computation.

Two nearly coincident opposite vertices of a four-edge border can be one split corner. Up to
0.0001 mm plus Float32 rounding, intersections between their triangle fans contribute to the
border's `intersectingPairs` instead of a second finding. The exact vertices, gap, open edges
and independent crossings remain recorded. The split-corner fixtures span 0.000002–0.0001 mm.

The exact index preserves distinct coordinates, including ASCII values lost in Float32 conversion.
The measurement index groups coordinates by rounding each axis to a 0.00001 mm grid. Mesh integrity
reuses the index only where the vertices coincide. Each edge connects **all** incident triangles.
`analyze` returns both topologies; `extents` reports grid counts alongside `exactTopology`.
Zero-area faces and nonzero areas below 1e-8 mm² are counted separately. Long borders sample
the span at `spanSampleStep` while measuring the whole perimeter.

One worker per canvas returns topology first, then reuses the index to test BVH candidate pairs
and compute containment for disjoint, closed, consistently wound shells. Other versions queue
behind it. Completion updates Geometry, saved measurements, numbered findings and comparisons
without moving the camera. Replacing or removing a model cancels its job.
Nesting alternates solid, cavity and island. Open borders, reversed or embedded shells, intersections,
other defects and incomplete checks withhold volume, centroid, mass and dependent deltas. The
surface area and bounds stay available. Slicer estimates are independent.

Geometry comparisons match completed rules at the same version, scope and tolerance by
STL region, independent of face order. `findingChanges` references the original ids: `resolved`
on A, `remaining` on both, `new` on B. Changed overlapping regions, frame warnings and
incomplete coverage stay unverified. Review disposition never changes these results.

#### Worker measurements and limits

Apple M1 Max, 64 GiB, macOS, Node 22 arm64. One cold process per row, run sequentially.
Use the [pinned README STL](screenshots.md#prepare-the-model-and-the-comparison). Copy its Float32
positions side by side, adding `copyIndex * (width + 5)` mm to X. Start the clock after tiling,
before worker construction. Topology includes worker startup and cloning; deep is the additional
time to the final message. Peak is process `resourceUsage().maxRSS` in MiB, including the parent
and worker, excluding the renderer. For the last row only, raise the face, candidate and region
limits to 2,097,152, 40 million and 4,096. All rows finished intersection testing. Intersections
preclude nesting. Translating Float32 coordinates can change small intersections.

| Copies | Faces | Topology ms | Deep ms | Peak MiB | Candidates | Hits | Regions |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 14,136 | 87 | 217 | 85 | 243,646 | 64 | 17 |
| 35 | 494,760 | 1,555 | 3,133 | 334 | 8,616,145 | 2,213 | 586 |
| 71 | 1,003,656 | 3,188 | 7,002 | 563 | 17,470,538 | 4,488 | 1,197 |
| 74 | 1,046,064 | 2,933 | 6,079 | 583 | 18,225,539 | 4,677 | 1,248 |
| 142 | 2,007,312 | 5,814 | 13,142 | 963 | 34,940,695 | 9,032 | 2,420 |

**Face cap: 1,048,576.** The two runs near that size used under 600 MiB and returned topology
in about three seconds. Doubling size approached 1 GiB and six seconds before the first result.
The worker also limits V8 old space to 768 MiB; typed arrays use separate memory.

**Work limits.** A stopped rule reports `interrupted`, a reason and partial coverage. Retained
regions remain numbered. **Retry** and explicit reruns double the following budgets once, not the
face cap. Review remembers the larger budget for that input hash when the model reopens.

- **20 million candidate pairs.** The old 300,000 and 10 million budgets miss the 35- and
  71-copy workloads respectively. The new budget covers the 18.23 million near the face cap.
  Coincident duplicates took 19 ms for 300,700 candidates and 317 ms for 10,001,628; real
  triangle tests cost more, as the table shows.
- **50,000 hits.** 316 overlapping coplanar triangles produced 49,770 pairs in 80 ms;
  317 reached 50,000 in 82 ms. Keep the bound on stored pairs, over ten times the 74-copy count.
- **5 million containment units** (shell comparisons plus triangles tested). Disjoint cubes
  finished at 2,236 shells in 27 ms and stopped at 2,237. Concentric cubes finished at 845 in
  673 ms and stopped at 846. The latter exercises the more expensive solid-angle calculation.
- **2,048 regions per rule** instead of 500, enough for all 1,248 near the cap. Independent
  open triangles produced 2,048 regions in 65 ms (1.01 MB JSON) and 4,096 in 107 ms (2.00 MB).
  Limit face and edge references separately to 100,000 per rule; a truncated location carries
  `observed.partialLocation`. Component summaries show the first 500 with the full count in `exact`.

**README model.** All 17 regions contain genuine surface intersections. Independently clipping
triangle edges against the opposite triangle with exact rational arithmetic on the stored Float32
coordinates gave 56 nonzero segments (0.000872–0.294896 mm). Exact in-plane half-space tests
confirmed six coplanar overlaps. Two additional point contacts outside shared vertices belong
to a region with both segments and coplanar overlaps. No region was solely a shared boundary.

### Measurement accuracy

Measurements use the grid index described above. Wall thickness casts from
the surface along the inward normal and follows signed crossings over all shells, so cavities count
and overlapping shells don't. Hits on a wall tilted more than `maxOpposingAngleDeg` (default 30°) from
opposing are knife edges, not walls, and are counted separately. Chamfers and tapers fall in the same
bucket, so `min_wall` reports the thinnest sampled roughly parallel wall. Every
wall result (`min_wall` and `section` `minWallWidth`) carries a `scope` object: `estimate: "sampled"`,
`provenGlobalMinimum: false`, the sampling, `maxOpposingAngleDeg`, `excludedSamples` and what is
excluded. Labels and summaries say "sampled min wall", "sampled min section width" or "section width"
(one plane) with the angle filter.
Thin tapers are flagged separately so they are not lost: `min_wall` (both methods) and the `section`
action add `taperWarnings`, section widths thinner than the reported minimum whose walls are parallel
in the plane but whose faces tilt between `maxOpposingAngleDeg` and `taperMaxAngleDeg` (default 60°;
0 turns them off). They come only from section planes (default 0.2 mm apart for `min_wall`, set by
`stepMm` and limited by `heightRangeMm` for both methods), never
from ray samples, and in-plane corners stay excluded. Each warning gives `widthMm`, `midMm`,
`printHeightMm`, `opposingAngleDeg` and a `scope` with `minOpposingAngleDeg`. A taper that runs out
to a feather edge reads close to zero near its tip, which is the sliver a slicer sees there. The
reported minimum is unchanged, and the sweep adds a few seconds on large meshes. With the ray method
the sweep never fails on tall parts: past 600 planes it coarsens the step to fit and records `planes`,
`stepMm` and `requestedStepMm` in `taperScope` on the result, so a sweep that found nothing still says
how coarse it was. Each warning's `scope` repeats it, and its `sampling` text says so too. The
`sections` method still refuses more than 600 planes. A reversed `heightRangeMm` is an error.
`snap: "auto"` takes a vertex or sharp edge only within `toleranceMm` (default 0.5 mm), else the face.
Distance compares the two resolved edges on the same mesh. The mesh index identifies each
edge by its unordered vertex pair. If either pick used Auto and both landed on one edge,
`measure` returns a preview before numbering. The Distance strip identifies both endpoints
and offers Pick again or Keep. Keep repeats the request with `keepSameEdge: true` and
saves the accepting view. Explicit Edge picks record directly. The same-edge check uses
no distance threshold: a 0.0042 mm span along a recess edge and a 0.42 mm wall between
faces stay distinct. A nonzero distance that rounds to zero uses the result's precision
in Review, markup and screenshots.
An angle whose arm, edge or face normal has zero length is a `degenerate_angle` error.
Rays start at triangle centroids (and edge midpoints on triangles over 1 mm²), and section widths are
cast from samples along the outline, so on faceted curves both read slightly above the exact value. Circle fits are least squares, so a
faceted hole reads between its inscribed and circumscribed radius. `circle` fits the section outline
when its input has `section`, else the sharp-edge loop nearest `at`. Either fit is refused with
`not_a_circle` ("Not a circle") when the loop has fewer than 6 points or deviates from the circle by
more than 2% of its radius, the same roundness test the section report uses for hole circles. An edge
loop is a hole or a boss by the faces next to it, each weighted by how far its normal points across
the loop (in-plane), so a chamfer's sloped face still decides it and a flat cap adds nothing.

`test/measure.test.mjs` checks these against committed analytic fixtures within 0.01 mm:

| Fixture | Geometry |
|---|---|
| `hollow-cube.stl` | 20 mm cube with a sealed 16 × 16 × 14 mm cavity: 2 mm side walls, 3 mm floor and roof |
| `tube.stl` | Tube, outer R 10, bore r 3, 10 mm tall (96 segments) |
| `pin.stl` | Pin r 2.5 coaxial with the tube, for clearance |
| `wall-ladder.stl` | 2 mm base with walls 0.2 to 2.0 mm thick |
| `chamfer-wall.stl` | 2 mm wall whose top chamfer (54.5° from the opposite face) narrows it to 0.6 mm: the default filter reports 2 mm, a 60° single section measures the taper |
| `overhang-tee.stl` | 26 × 20 × 18 mm tee with a 12 mm flat overhang and a 45° slope |

The fixtures are generated by `fixtures/analytic.mjs`, and the test checks they match it byte for byte.

For a visual section regression, open `overhang-tee.stl` upright without toolpaths. Keep below
at 18 mm and orbit over the flat top: the guide should tint the face evenly. At 17.99 mm
the cut cap replaces the top. A pick should report the displayed height in each case. At
10 mm the overhanging ledge belongs to the upper half only. Check both sides of the cut at
9.99, 10 and 10.01 mm, including the view from underneath. The cap should not show bands,
and a removed ledge should not pick.

### Feature survival

First parse, comparison or `analyze({sliceKey})` checks a placed toolpath against its own source
version. The catalogue stays lazy. `analyze` without a key uses a visible matching toolpath;
otherwise it returns only the version and Mesh integrity. A conflicting explicit version fails.
`status.toolpaths[].featureSurvival` summarizes results. `deep: false` reads without scheduling
and returns `null` for an unread toolpath. The composite `inputHash` covers toolpath identity, model
and G-code hashes, plate, placement and extruder mapping. Review uses that hash, `modelHash`
and `sliceKey` to recall the right input. The existing `list_findings` filters apply.

On each checked cut, wall, roof and floor losses link through intersecting unprinted
transects, with positive overlap on the same scan line or a crossing inside both runs.
Only the current cut's runs are kept. Consecutive cuts of the same loss connect its skin
checks across layers. A component containing multiple losses of one rule stays separate.
The rule-independent `analysis.featureKey` hashes the full input and sorted witness traces;
rule-specific IDs, numbers, eye state and status stay with the individual checks.

The worker sections the mesh perpendicular to print-up at each marked layer's Z minus half
its height. It joins coincident incident edges at exact vertices, then uses signed crossings
in G-code XY, including the extruder offset. Two orthogonal scans at half the outer line width
plus loop centres intersect round-ended extrusion footprints. Taking the union avoids counting
overlap twice: two 0.405 mm lines on the Classic ladder cover about 0.599 mm of a 0.60 mm wall.
This is sampled coverage: a local loss between transects can go undetected.

Sections use the toolpath's own fill rule and closing. `slicing_mode` `regular` uses nonzero
winding, so overlapping shells form one solid. `even_odd` uses parity and `close_holes`
ignores holes. Other modes, or a missing `slice_closing_radius`, skip with a reason. The
closing distance is 2 × `slice_closing_radius`. An opening on a transect stays open only if a
disk of that diameter fits there. The disk touches the nearest boundary and passes through the
opening's midpoint, so a long crack is measured across its narrow width. An island that close
to the body joins it. Closed openings are counted in `coverage.excludedRegions.closingDistance`
for `gapClosed` and `holeFilled`.

A cut through a rounded or sloped surface can produce a thin section that is absent just inside
the layer's bottom or top. If an adjacent layer's section contains that point and prints it,
the observation is a sliver. Any unprinted edge must be narrower than the tolerance: the
closing distance, or `resolution` if larger. Slivers are counted in
`coverage.excludedRegions.slopeSliver` for the thin-feature rules. A feature present through the
whole slab is always reported.

A wall pass counts if it crosses its band or runs within 30° of the edge it is measured
from. A seam or turn can break a pass at a transect. Report fewer perimeters only when the
union of wall footprints leaves the band short by more than the tolerance and no other boundary
lies within the wall depth.

| Rule after `slice.` | Evidence |
|---|---|
| `wallMissing`, `wallWidened`, `perimeters` | Opposing faces across a wall or rib, planned width and wall passes where the configured offsets fit. Ignore grazing turns; compare widening beyond the recorded resolution or mesh grid. Gap fill supplies width but no perimeter. |
| `gapClosed`, `holeFilled` | A continuous union across a model opening. Widths describe remaining space; a filled span has zero open width. |
| `pinMissing`, `bossMissing`, `detailMissing` | Missing round island, annular wall or small non-round island. The circle fit must also match both extents. |
| `roofMissing`, `floorMissing` | Surface exposed within the configured shell layers or minimum thickness. Ignore zero shells. A missing patch must admit a line-width disk, excluding diagonal slivers. Measure required and planned depth at the witness point. |

Only model walls, solid fill, top and bottom surfaces, bridges and gap fill supply coverage.
Exclude sparse fill, support and interfaces, skirt, brim, raft, shield, tower, purge, travel and
wipes. Missing inputs, unknown roles or widths, open sections, continuous Z and unresolved offsets
give a reason instead of a clean result. `coverage` counts checked, total and excluded layers,
transects and work, records `closingDistanceMm`, and counts `excludedRegions` by reason for rules
that exclude any. `location` carries an STL witness and bounds, inclusive zero-based `layerRange`,
physical `heightRangeMm`, `cutHeightMm`, and move and line references. Contiguous observations
share a number. Selecting one links Section and isolates the layer. Back restores
the previous view. Line-type visibility affects drawing only.

Toolpath comparisons and `compare_slices` use `findingChanges` on the original Review ids.
Both jobs retain checked physical slabs. One-to-one overlapping regions of the same rule
remain; an unmatched span needs continuous coverage by the other job to count as resolved or
new. Incompatible placement, incomplete checks, missing intervals and splits or merges stay
unverified. No ordinal pairing or change to the user's disposition is involved.

#### Feature survival measurements

OrcaSlicer 2.5.3, Prusa MK4S 0.4 nozzle, 0.20mm SPEED, Generic PLA, 0.2 mm layers,
`slicing_mode = regular`, `slice_closing_radius = 0.049` (closing distance 0.098 mm). Change
only `wall_generator` from `classic` to `arachne`. Use `fixtures/wall-ladder.stl`, the three
[pinned octoprints models](screenshots.md#prepare-the-model-and-the-comparison) and a 7 mm
pin/slot ladder. At 7 mm pitch, pair cylinders of diameter 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8,
1, 1.5 and 2 mm with equal gaps between two bars (5 mm overall width, 8 mm length).

In one sequential Node 22 process on macOS, parse each STL and saved job with `parseStl`,
`readSliceFolder` and `ToolpathLayer.parse`, prepare `sliceAnalysis`, then time `checkSurvival`
with `performance.now()`. Peak is cumulative `process.resourceUsage().maxRSS` to that point,
including parsed inputs, excluding worker startup and the viewer. Each pair is Classic / Arachne.

| Input | Layers checked each | Transects each | Time (ms) | Peak (MiB) | Regions | Closing distance | Slope sliver |
|---|---:|---:|---:|---:|---:|---:|---:|
| Wall ladder | 50/50 | 6,512 | 173 / 112 | 121 / 139 | 2 / 1 | 0 / 0 | 0 / 0 |
| Pin/slot ladder | 35/35 | 10,266 | 381 / 259 | 159 / 173 | 10 / 5 | 0 / 0 | 0 / 0 |
| Copilot | 72/72 | 8,401 | 203 / 145 | 177 / 181 | 11 / 8 | 15 / 15 | 9 / 16 |
| Mona | 43/43 | 2,757 | 68 / 56 | 181 / 182 | 10 / 5 | 2 / 3 | 0 / 1 |
| Ducky | 52/52 | 3,432 | 79 / 100 | 184 / 184 | 1 / 3 | 0 / 2 | 0 / 0 |

Direct G-code checks agree on the missing 0.20 and 0.40 mm walls in Classic, the 0.383 mm
Arachne beads on layers 11–50 and all ten pin diameters: Classic drops pins through 0.4 mm,
Arachne through 0.3 mm, and each surviving pin has paths on all 35 layers. The two-dimensional
disk check removed 11 spurious skin reports on the Classic wall base and one on each of the two
cube jobs.

Every ladder finding spans its whole slab, and the counts are unchanged. Before the slicer's
fill rule, closing and slope-sliver test, the organic models reported 52 / 48 (Copilot),
17 / 10 (Mona) and 5 / 7 (Ducky) regions, mostly single-layer. The closing removes 36 gap and
hole reports. Of these, 32 are 0.0024 to 0.1085 mm along the transect. The other four run
2.46 to 2.77 mm along cracks narrower than 0.098 mm. One is the 2.67 mm Copilot "Filled hole"
at layer 26, a 2.68 × 0.083 mm crack with zero winding number. The closing also joins strips and
islands within the closing distance of the body. Examples are a 0.36 mm Copilot rim strip behind a
0.0135 mm crack and islands 0.022 to 0.070 mm away. Wall-band coverage removes 14 fewer-perimeter
and 2 missing-wall reports on Classic Copilot. These came from oblique walls, seams at the
transect and a crack within the wall depth.

The remaining findings match the G-code:

- **Classic Copilot.** A 0.212 mm rim at layer 14 has no extrusion on layers 11–14.
  Arachne prints it as a 0.212 mm widened wall. The same holds for 0.3191 mm at layers 19–20
  and 0.264 mm at layers 31–32.
- **Classic Copilot.** Missing roofs at layer 40 have 0.8 mm of a required 1.0 mm.
- **Arachne Ducky.** A 0.68 mm dome cap at layer 27 exists through the slab. Arachne skips it
  and Classic prints it.
- **Mona.** Tiny bumps 0.21 mm wide and 0.2 mm tall have no extrusion on any Classic layer.
  The same bump is reported under each rule that detects it.

Automatic work allows four times the busiest job (179,035,414 triangle visits plus per-row
move, section-edge and closing-boundary counts on the Classic pin ladder), about four 381 ms
scans at that rate. Region storage allows four times the largest result (11 regions, about
12 KB serialized on Classic Copilot); excluded regions are counted, not stored. Retry doubles
both once. Grid rows stream without allocating the range. Each transect is measured once per
cut. The cached spans raise the isolated peak by 16 to 33 MiB during a check. Retained heap
after the check stays at about 6 to 8 MiB. The worker copy of typed move buffers is capped at one
measured process peak (184 MiB); the largest measured input used 577,930 bytes. The Mesh integrity face and worker heap caps
also apply. Limits report `interrupted` and retain collected observations.

### Unsupported extrusion

`analyze({sliceKey})` also checks a placed toolpath's planned extrusion against the plastic planned
beneath it and returns `unsupportedExtrusion` beside `featureSurvival`.
`status.toolpaths[].unsupportedExtrusion` summarizes it. The check reads the toolpath alone, so it
runs when the mesh sections are skipped for a face count, slicing mode or closing radius. It
needs line types, cut heights, a placement, agreeing extruder offsets, no continuous Z and a
loaded model, and gives a reason otherwise. Both rules share the toolpath's `inputHash`, number in
Review like any finding and filter through `list_findings` with `rule: "slice.unsupportedSpan"`
or `"slice.unanchored"`.

Each model bead (outer, inner and overhang walls, solid fill, top and bottom surfaces, bridges
and gap fill) is a round-ended line. It rests on every planned bead below it whose footprint
meets its own. Model plastic counts when its top reaches the bead's bottom within 0.002 mm.
Support and interface count within the support gap, the largest of `support_top_z_distance`,
`support_material_contact_distance` and `raft_contact_distance`, plus the support layer's height.
Matching is by physical height, so support and object layers of different heights pair, and
plastic on the bead's own layer is never cover. A bead whose bottom is at the bed rests on it.
Skirt, brim, ironing, prime tower, custom and draft shield are not cover. The uncovered
intervals of each bead are exact.

Support, interface and sparse infill are line patterns. Each role's median line pitch is
measured per layer, and the lines close across gaps up to that pitch with their ends kept.
Gaps that only this closing covers are counted in `coverage.excludedRegions.pitch` and the pitch
ranges in `coverage.pitchMm`. Closing can lengthen a covered run at a line end by the closing
radius minus the bead radius: 0.05 mm at a 0.5 mm pitch.

A chain is one continuous stretch of model extrusion across line types. Uncovered runs within
0.01 mm merge, and a closed loop's seam is one point. A run with covered extrusion at both ends
is `slice.unsupportedSpan`, "Unsupported span · n mm". One free end is `slice.unanchored`,
"Unanchored start" or "Unanchored end", and a loop uncovered all round is "Unanchored extrusion".
`observed.ends` names what each end meets: model, interface, support, unclassified or free.
`observed.spanMm` is path length, so a 0.4 mm line closing an 8.4 mm recess reads 8.0 mm: its
footprint reaches 0.2 mm onto each rim. A bridge anchored at both ends is the planned way across
a gap and is counted in `coverage.excludedRegions.plannedBridge` (`count`, `longestMm`) instead
of listed. Runs shorter than the line width or `resolution` are counted in `short`.

Spans on consecutive layers whose bounds are within a line width form one place per rule and
role. Places beyond 1,420 stop the check with Region limit reached. The longest span is the
witness. It records width, height, print Z, `roles`, a 17-point `pathBed`, `lateral` (a covered
neighbour on the same layer within the line width), `nearest.support` and `nearest.interface`
(`distanceMm` and `zGapMm` from the span's midpoint, within 10 mm or the span length) and
`below`, the layers the cover window reaches. Severity is high for an unanchored start or free
loop and medium otherwise. Selecting a row marks the span at its layer with beads at half
their width, so neighbours stay out of the highlight. The toolpath inspector's Feature survival
row adds an interrupted extrusion check and its Retry to the incomplete list; its count stays
the survival findings.

`analyze` takes `region` with a `toolpathKey`: any modifier target (height, box, cylinder, sphere
or STL mask) in model millimetres, with height in Print Z. `regionId` names a Region from
`status.regions` instead and resolves to the same target and pinned triangles; its span is checked
against the toolpath's own placement first. A bead is in the region where its footprint meets it, cut at
the bead's mid-height as slicers cut a modifier; a bead that only clips the edge counts, found
in steps of one line width. Chains with a bead in the region are checked again and a span is kept
when any part of it meets the region, reported whole so its anchors outside stay intact.
`coverage.region.moves` counts the beads in the region. The result comes back from `analyze` and
its findings are numbered in Review. The toolpath keeps its whole-toolpath result, so `status` and
comparisons read that and never a region. `analyze` without `region` checks the whole toolpath
again.

Each job keeps `unsupportedSlabs` (the height range of every checked layer) and `presence`
(a 1 mm bitmap per layer of where the subject beads were planned, null above 13,713,408 bytes).
`analyze` doesn't return either. Toolpath comparisons and `compare_slices` match findings by
`location.bedBoundsMm`, in the bed frame, for two toolpaths of one model at equal placement and
for two versions when the saved comparison has `designControlled` true, a `placement` check of
`same` and `models.a.sha256` and `models.b.sha256` equal to the two analyses' `modelHash`. Any
other pair reports both rules `incomplete` and their findings `unverified`; the other rules keep
the same-parent guard. A finding resolves only when the other job planned beads over at least
half of its sampled path in an overlapping layer and checked that height. The bitmap starts at the
lowest bead coordinate, and a path sample up to 0.1 µm below it, the rounding of finding paths,
counts as on its first cell. A removed region reads
`unverified` with `reason` "region absent in B" (or A), and a job without a presence record
"footprint record unavailable in B" (or A).

`node --import ./test/support/register.mjs scripts/check-unsupported-revision.mjs [--engine orca|bambu]`
slices three versions of one 2 mm plate with each installed slicer at the same placement: a 1 mm
flat beam closing an 8.4 mm recess, a 45 degree corbelled arch that leaves the recess open, and the
recess filled solid. It reads every resolved or new finding back from the other version's raw G-code.
With Bambu Studio 02.09.02.62 and OrcaSlicer 2.5.3 the beam reports 3 and 5 findings. The arch
prints over 30 to 35 % of each path and resolves none. The block prints over all of each path and
resolves every finding, including an OrcaSlicer overhang wall on the outer edge of the block's
footprint record, and the reverse pair reads the same findings as new. Region runs on either version
leave the comparison and the toolpath status unchanged, and a pair from different slicers reads both
rules `incomplete`.

Interrupted work reports `Path limit reached`, `Region limit reached`, `Toolpath memory limit
reached` or `Worker memory limit reached` and keeps what it found. Retry doubles the work and
place limits once; a region run always uses the doubled limits.

#### Unsupported extrusion measurements

Bambu Studio 02.09.02.62 and OrcaSlicer 2.5.3, Bambu Lab H2D 0.4 nozzle, 0.20mm Standard @BBL H2D,
Bambu PETG HF and High Temp Plate. The Copilot STL from the
[pinned octoprints model](screenshots.md#prepare-the-model-and-the-comparison) is scaled ×1, ×2, ×3,
×5 and ×7, and two Copilot ×3 bodies 200 × 190 mm apart stand for a bed-wide plate. Bambu Studio also
slices `fixtures/wall-ladder.stl`, `fixtures/tube.stl` and `fixtures/overhang-tee.stl`. Jobs up to ×3
and the fixtures use supports off, normal(auto) and tree(auto) at 0.2 mm and tree(auto) at 0.1 mm. ×3,
×5, ×7 and the two bodies add all three at 0.1 mm; ×5, ×7 and the two bodies use only 0.1 mm. OrcaSlicer
slices only the Copilot jobs. `scripts/check-unsupported.mjs` reads every finding back from the raw
G-code at each bead's own width. The measured jobs were read back the same way for their first 60 findings, and none touches plastic.

In one sequential Node 22 process on an Apple M1 Max, parse the toolpath with `readSliceArtifact`
and `ToolpathLayer`, prepare `sliceAnalysis`, then time the check with `performance.now()`.
Peak is cumulative `process.resourceUsage().maxRSS` to that point, including every earlier
toolpath and parsed input, excluding worker startup and the viewer. Time, work, places and result
size come from a check without limits, so interrupted jobs are measured too.

| Slicer | Job | G-code (MiB) | Layers | Moves | Beads checked | Work | Time (ms) | Peak (MiB) | Places | Result (KiB) | Presence (KiB) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Bambu Studio | Tube, tree 0.1 mm | 1.53 | 99 | 58,363 | 40,420 | 10,161,667 | 561 | 267 | 0 | 1 | 5 |
| Bambu Studio | Copilot, normal | 0.81 | 81 | 31,104 | 15,358 | 3,414,463 | 312 | 268 | 7 | 10 | 4 |
| Bambu Studio | Copilot ×3, tree 0.1 mm | 9.17 | 432 | 469,437 | 149,629 | 43,464,292 | 4,137 | 386 | 31 | 40 | 171 |
| Bambu Studio | Copilot ×5, tree 0.1 mm | 22.03 | 720 | 1,260,217 | 106,892 | 89,127,001 | 7,849 | 495 | 58 | 74 | 704 |
| Bambu Studio | Copilot ×7, tree 0.1 mm | 40.36 | 1,009 | 2,501,865 | 18,178 | 160,864,021 | 14,446 | 785 | 106 | 134 | 1,780 |
| Bambu Studio | Copilot ×7, no supports 0.1 mm | 22.5 | 1,009 | 975,284 | 10,275 | 83,758,438 | 5,850 | 785 | 236 | 282 | 1,748 |
| Bambu Studio | Two Copilot ×3, tree 0.1 mm | 17.83 | 432 | 958,855 | 299,009 | 90,187,633 | 8,793 | 785 | 34 | 44 | 3,348 |
| OrcaSlicer | Copilot, normal | 0.64 | 80 | 25,699 | 15,205 | 3,205,418 | 296 | 255 | 6 | 9 | 4 |
| OrcaSlicer | Copilot ×3, tree 0.1 mm | 7.4 | 432 | 443,482 | 197,481 | 58,358,120 | 5,258 | 466 | 44 | 56 | 157 |
| OrcaSlicer | Copilot ×5, tree 0.1 mm | 19.84 | 720 | 1,363,464 | 461,013 | 153,022,237 | 15,121 | 631 | 49 | 63 | 671 |
| OrcaSlicer | Copilot ×7, tree 0.1 mm | 38.97 | 1,009 | 2,984,202 | 15,467 | 355,866,570 | 29,887 | 947 | 182 | 227 | 1,828 |
| OrcaSlicer | Copilot ×7, no supports 0.1 mm | 18.51 | 1,009 | 1,212,113 | 7,636 | 182,404,751 | 12,498 | 947 | 355 | 423 | 1,748 |

The four fixture cubes (H2D Bambu Studio, and three MK4S OrcaSlicer) and both square G-code
fixtures give no findings in 1 to 35 ms, from 8,920 to 220,011 work. The H2D cube has five
bridges anchored at both ends, counted and not listed, and 17 pattern gaps closed by a 3.3 to
4.0 mm sparse-infill pitch. The MK4S cubes close 18 to 44 gaps at pitches of 1.5 to 8.0 mm.
With supports off, the overhang tee reports 3 places in OrcaSlicer, a 28.3 mm overhang-wall span
and an unanchored bridge start and end, and 2 in Bambu Studio, a 27 mm overhang-wall span and an
unanchored bridge end. With normal or tree supports it reports none. The portal, two piers 8.4 mm
apart closed by a flat beam, reports four 8 mm overhang-wall spans and one 8.1 mm gap-fill span in
OrcaSlicer, and two 8 mm walls and one 8 mm gap fill in Bambu Studio, all `model` to `model`. With
normal(auto) supports it reports none, and so does the corbelled arch that replaces the beam. In a
saved comparison of the portal and a solid block of the same footprint, all of the portal's
findings resolve in Bambu Studio and four of five in OrcaSlicer. The fifth is a gap-fill span with
no planned bead over its path in the block and reads unverified. Against the arch, every portal
finding reads unverified, "region absent in B".

Time follows work at 10 to 18 million units a second. The ×7 jobs at 0.1 mm take 6 to 30 s.
Automatic work allows four times the busiest job (355,866,570 units, 30 s), and place storage
four times the largest result (355 places, 423 KiB). The presence record allows four times the
largest measured (3,428,352 bytes, two Copilot bodies across the bed), and the worker copy of typed
move buffers keeps the 184 MiB cap, now counting the height buffer; the largest measured copy
was 77,589,264 bytes. A job at the work limit runs about two minutes. Retry doubles it.

### Toolpaths

Targeted `layer_stats` and `inspect_path` snapshot a saved job or trial `toolpathKey` on the scene queue, then parse the job independently with the foreground reader and recorded placement. They verify job and G-code hashes even for cached jobs, report the coordinate frame and never register the path or start checks. Untargeted reads use the active toolpath.

`lib/gcode.mjs` parses G-code as a stream into typed arrays (about 34 bytes per move), so a 40 MB
file with about a million moves parses in a little over a second. It reads both marker dialects
(Bambu/Orca `; CHANGE_LAYER`, `; Z_HEIGHT:`, `; LAYER_HEIGHT:`, `; FEATURE:`, `; LINE_WIDTH:`, and
Prusa-style `;LAYER_CHANGE`, `;Z:`, `;HEIGHT:`, `;TYPE:`, `;WIDTH:`), relative or absolute
extrusion, G90/G91, G92 and G2/G3 arcs. Feature names map to shared roles (`outer_wall`,
`inner_wall`, `sparse_infill` and so on). Moves before the first layer marker (start G-code, purge
lines) count in the totals but in no layer. Without markers, a layer starts at each new extrusion Z.
Header totals (layer count, filament, maximum Z) are checked against the parsed moves and reported
in `checks`; per-layer slicer time comes from M73 R. Filament, like the slicer's own figure, is the
E pushed during X/Y moves; retracts and the unretracts that follow (E with no X/Y move) are
reported separately as `retractedMm` and `unretractedMm`. A toolpath whose `job.json` has
`gcode: null` failed; loading it returns `slice_failed` with the exit code, the first line of its
log (the slicer's reason) and the log name. A `schema` field, if present, must be
`print-review/slice@1`.

A successful toolpath artifact is a folder `files/print-review/slices/<sliceId>/` holding the plate G-code,
`job.json` (schema `print-review/slice@1`) and the engine summary (`statistics.json` for OrcaSlicer
or `result.json` for Bambu Studio). The canvas reads `gcode.file` (a plain file name in the folder),
checks `gcode.sha256` if present and applies `placement.bedToModel` when available.
The view draws a placed toolpath back on the bed with the inverse (`toBed` in the viewer state).
Matrices are 4x4, row-major, acting on
column vectors (`[x, y, z, 1]`), given as four rows or 16 numbers; `bedToModel` times `modelToBed`
must be the identity. A `.gcode.3mf` is read through `lib/zip.mjs` (`Metadata/plate_<n>.gcode`).

**Extruder offset.** Slicers subtract the printer profile's XY offset when writing G-code.
For the X1 Carbon (`extruder_offset = 0x2`), Y 126 in G-code is Y 128 on the bed.
The canvas reads `extruder_offset` and `filament_map` from the G-code config block and adds
the mapped extruder's offset before calculating `bedBounds` or applying `bedToModel`.
If the tools that extrude have different offsets, `load_gcode` reports `toolOffsetsMm`.
Transform both ends of each move with that move's mapped nozzle, including at a tool switch.

`inspect_path` returns `from`/`to` in the toolpath frame (model when placed, bed otherwise)
and `fromBed`/`toBed` on the bed. For a nonzero offset, `load_gcode` and `inspect_path`
return `extruderOffsetMm` as `[x, y]`, and `inspect_path` also returns the original
`fromGcode`/`toGcode` coordinates.

**Tools.** `T<n>` selects a tool (a 0-based filament index in Bambu Studio and OrcaSlicer output) and
every move records the tool that was active. This keeps G-code that selects several tools, such as an
imported file, from being read as one material. Tool changes are listed with the move, line and layer
where they happen, so a switch inside one Z is distinct from a new layer, and a support interface is a
line type, not a material switch. Values of
`T` from 64 up (Bambu's `T1000`, `T65279`, `T65535` control codes) are counted as control codes and
never become tools. Per-tool figures (`tools` in the layer and total stats, `byTool` in the support
block) exist only when more than one tool extruded, and use that tool's diameter, density and type from
the config block; a missing value makes the figure unavailable rather than assumed. Commands that
change the result but are not modelled (`M221` flow, `M220` speed, `G10`/`G11` firmware retraction,
`M600` filament change) are counted and reported with their first line and values, not applied. Unknown
feature labels keep the slicer's name and draw under a generic role. G-code is only read, never run.

The page fetches one layer at a time from `toolpath/<id>/<layer>` (9 floats per segment: two
endpoints, width, height and `role + 32 * kind + 128 * tool`) and builds GPU geometry only for the visible window (the
current layer plus up to 200 below), with a bounded cache. Travel moves are drawn for the current
layer only. The tool is zero-based. Beads on different tools never join. Overlay changes just
the role bits: a change of filament alone does not count as a change of position.

Extrusions are drawn as nominal beads, the way Bambu Studio's and PrusaSlicer's G-code previews draw
them (`web/beads.js`, which is pure and unit-tested; our own implementation of that approach). Each
path is a continuous tube whose cross-section is a diamond of the slicer's stated line width and bead
height. Its top is at the nozzle and its centre is half the height below, along the print-up direction
(bed +Z mapped into model coordinates, so a tilted placement tilts the beads too). Every vertex carries
a normal pointing out from the bead centre, so smooth shading reads as a rounded tube and neighbouring
lines stay distinct from above.
- **Joins** are shared, not overlapping: moves that continue one another form a path, and gentle turns
  share one mitred ring. Sharper turns and reversals sweep the outer side round the corner point, so the
  corner is filled without spikes or interpenetration. A change of width or height closes with a step.
- **Loops** close: a path whose end meets the start of a same-role path (for example a perimeter whose
  seam is split by a wipe or travel) is joined to it, so a closed loop has no end caps.
- **Free ends** get rounded caps reaching half a width past the endpoint, as previews show them.
  Slicers often stop a perimeter just short of its start, and the caps cover that seam gap.
- **Height** is the move's `;HEIGHT` marker. Without one, it's the layer's Z step (the first layer's Z
  above the bed). A step over 2 mm leaves it unknown.
- **Unknown dimensions** aren't invented: a move with no stated width is a centre line, and one with
  no height is a flat ribbon at the nozzle. The toolpath summary's `rendering` counts both, along with
  the heights taken from the Z step.
- **Cost** is about 220 bytes per segment. A window keeps beads for the current layer and the nearest
  layers below up to 400,000 segments. Layers past that are drawn as centre lines, and the panel says
  so.

The scene record stores the toolpath source, its sha256 and its view, so a restore
reloads it after the models and returns to the same layer.

### State

Scene state is in memory, per panel, and each panel also keeps a scene record
(`print-review/canvas@1`) at `files/print-review/canvases/<panel>.json` in the session workspace. It
holds the title, checkout, the open input, the latest `load` (including appended loads) or `diff`,
the section, camera, rendering mode, Review selection and Back history, layer visibility, selected version and its placement choices,
and the model key that owns its Regions. The review
file keyed by the models holds numbered items with their views, model colors and reusable placements. Additional choices from another
panel are merged without changing this panel's selection. Removed placement ids are recorded
so older panel records cannot reintroduce them. Undo or explicitly adding the same placement
clears its removal. Dismissed toolpaths are excluded before catalogue discovery during restore.

The app can open a panel again without the provider holding it: after an extension reload, when a
session is resumed, and after a focus that stored empty input. When `open` gets input that names no
models, or the same input the panel was first opened with, the scene is rebuilt from the record
(models are read again, so a changed file is reported in `status.scene.restore`). Input that names
other models starts a new scene. A missing record means a fresh panel. A record that can't be read,
isn't valid JSON or has another schema is reported (`status.scene.restore.status: "unusable"`) and
kept; new input that replaces the scene first moves it aside as `<panel>.json.unusable-<time>`. A
failed restore, including one where only some sources loaded, reports an error and leaves the record
untouched: later section, camera and visibility changes don't rewrite it while
`status.scene.recordKept` explains why. A deliberate `load` or `diff` clears that and saves again.
The workspace comes from the callback's `ctx.session`, which the runtime provides even while
retained canvases rehydrate. Records are kept when a panel closes.

`measure`, `list_findings` and saved reviews omit the old `notice` field. Older reviews with
that field still load. Geometry Overlay names its coordinate frame; diff reports
and toolpaths name their data source. Toolpath notes identify the slicer and export notes describe
the re-slice and thumbnails.

Measurements and annotations live in a review file (`print-review/review@1`). It is keyed by the sha256
of the loaded models, autosaved to `files/print-review/<key>.json` in the session workspace, and
restored whenever the same models are loaded. `save_review` with `to: "checkout"` writes a copy into
the repository working tree (default `.print-review/<title>-<key>.json`; relative paths only, must stay
inside the checkout). Nothing is ever committed. Absolute source paths are stored as file names only.
A canvas reopened while the extension is still joining its session has no workspace yet. Its panel
edits report `saved: false`, and when the workspace becomes known the saved review is read and merged
in (entries made in the meantime win) before anything is written, so earlier work is never replaced.

Each numbered entry also has an opaque `itemId` and a `view`. The saved target is in model
coordinates, direction is from target to eye in the displayed frame. The snapshot includes
distance, perspective zoom, rendering mode, model source and content hashes, placement and
centre, cut, layer-link preference, ordered comparison, and both path windows and transforms.
Analysis derives the view from its own region and toolpath. Older entries gain IDs on read and
an initial framed view on selection. Edits and repeated checks retain the original view.
`measure.view` and `annotate.view` resolve the same overrides as `set_view` before an item
is numbered, without activating them. Selection validates the saved inputs before it changes
the scene, then publishes the restored view and highlight together. A linked cut derives from
the restored rail. Back keeps the previous selection and the view at departure in the panel's
scene record; it never restores an old copy of the review document.

`annotate` with `itemId` and `text` appends to a note or finding's optional `replies` array.
Each entry has `replyId`, `createdBy` (user from the panel, agent from the action), `createdAt`
and `text`. Supply a unique `replyId` before posting to retry the same message. Reusing it on
that item with different text, links or authorship fails. `list_findings` with `itemId` returns just
that item and its thread, including with `scope: "session"`. Replies keep the original number,
author, pin, Subject, view, links and status.

Optional `links` takes a nonempty array. Each entry has a `label` (up to 80 characters) and
one of `view` (the `set_view` fields, `{}` for the current view), `version` (Version ID),
`comparisonId` or `itemId` (measurement, note or finding). A link stores its label, `detail`,
Subject, prepared view and any target item's identity. The provider checks the source and
content, ordered pair, job and G-code hashes, and the target item's saved evidence before
navigation. `issue` names a missing or changed binding. With `retryable: true`, opening the
link rechecks the original source without replacing it. Removing a comparison leaves a
discussion's Subject and view intact. `select_review_item` takes the parent `itemId`, `replyId`
and zero-based `linkIndex` to open a link. `review_back` returns directly to that discussion
even after intervening item selections. The renderer keeps drafts, caret and focus locally.

**Needs decision** selects open questions without a current `decision.answer`. Each option
has a distinct role and name. Supply either `version` or `toolpathKey` on every option.
The provider derives `optionId` from the Version source and SHA-256 or the saved Toolpath key,
G-code SHA-256 and applicable job and plate hashes, independent of display order and naming.
`decision.evidence` holds related Review item IDs. Following one returns to the same draft with Back.

Questions with at least two alternatives offer **Choose…** alongside **Reply**. Nothing is
preselected. Each explicit choice appends a user reply with `choice.option` (the exact named
binding) and optional `text`. Withdrawal appends `choice.withdraw: true`. `list_findings`
derives `decision.answer` from the latest such reply, including its author, timestamp, note and
binding. Resolution, ordinary replies and export are independent of the answer. A question
with a current choice keeps its wording and options. Earlier choices stay in `replies` even
after withdrawal. The renderer retains an unposted draft on stale or failed writes.
`list_findings` with `scope: "session"` joins the session's saved reviews to matching
canvas records by model set, versions and ordered comparison. It reports the canvas title,
instance and number even when no renderer is attached; a missing association has a null
instance. Selection by `itemId` and row selection use the same provider operation.

**Subject** is what an item reviewed, beside Source (who or which check made it) and its saved
view (how to get back). The forms are `{type: "version", sha256, source?}`,
`{type: "toolpath", key, gcode?}`, `{type: "geometryComparison", a, b}` (STL hashes, `b` null for
a diff report), `{type: "toolpathComparison", a, b, gcode?: {a, b}}` (Toolpath keys) and the
fallback `{type: "modelSet", reviewKey}`. `gcode` is the G-code SHA-256 each result had. Placement
is part of the saved view, not a Subject. New items store their Subject; older items derive it on
read and keep it once edited. `subjectOf` assigns, in order: automated items by their check (Mesh
integrity to the Version hash, Re-slice to the compared pair, other checks to their Toolpath key),
then the saved `view.compare` kind and ordered sides, a lone `comparisonId` only where the owning
canvas record names it unambiguously (in a session read, every record of that review with the id
must agree), the linked measurement's Subject, the visible Toolpath, the measured or only visible
Version, the Placement's Version when no model is shown, else the model set. A hidden Toolpath,
the current filter or the selected inspector never assigns one. `status` gives `subject` on each
version, toolpath and comparison; `list_findings` returns it on every item. A Subject with known
G-code matches only items bound to the same G-code, so an item never moves to a replacement file
under the same key; a Subject without `gcode` means the result listed now. `list_findings`
reports `not_found` for a Subject no item or listed result has and `slice_mismatch` for a binding
that matches neither. Removing a comparison moves ordinary findings without replies to the model
set and drops the comparison from their saved view; Undo restores both. Questions and discussions
keep their original Subject and view.
`list_findings` keeps the separate `measurements` list unfiltered unless `itemId`, `subject` or
`kind: "measurement"` is given; then measurements follow the direct-match rules above and carry
`type: "measurement"`, apart from their measurement `kind`. `includeMeasurements: false` still
omits them.

Chat currently uses a title, number and question. Native links need the app to carry
only the opaque item ID, retain the authorized owner and provider association, resume
the session, find the matching panel, focus it without reloading or restore it without
replacing the scene, wait for readiness and dispatch selection once. Missing inputs and
unavailable panels need an error in chat. Loopback renderer URLs are ephemeral.

### Readiness

`status` reports three things separately:

- `provider.build`: the plugin version, a hash of the extension's files, the process ID and start
  time. `commit` is a full 40-digit revision from `verifiedSource.revision` for a unique
  matching plugin installation, never from a working tree. `label` shows seven digits or
  `Unknown` for a null revision, plus the version and content fingerprint.
- `scene`: whether models are loaded, and how the last restore went.
- `renderer`: whether a view is attached now. Only an open event stream counts; `lastClientReport`
  is history. `renderer.state` is one of `attached`, `never_loaded` (the host has not requested the
  page, so the panel is not mounted), `loaded_not_connected`, `failed` (the page reported an error,
  quoted in `diagnosis`) or `detached`. An `attached` view that has reported an error since it
  started says so in `diagnosis`. Non-fatal reports (`fatal: false`, for example the axis triad
  getting no 2D canvas context, which hides the triad while the 3D view keeps rendering) never turn
  the state into `failed`. `since`, `attachedAt` and `failedAt` use server and page events.
  When not ready, `recovery` gives the user a focus hint and the agent the same instance
  to open without input. A live instance ignores replacement input. On startup, no files
  or identical open input restores a saved scene; different input with files starts anew.
  The open-time `statusText()` precedes the page request. Read `status()` for readiness.

`web/boot.js` is a small classic script that loads before the viewer module. It reports that the
page started, whether WebGL2 is available, script load failures and uncaught errors (at most 20
reports per page, no page content), and flags a viewer that has not connected after 15 s. A
`screenshot` with no attached view fails with `view_not_attached` and the same diagnosis. With several
views attached, exactly one is asked to render: the view a person used most recently (a panel control,
or an orbit or zoom, reported with the random view id each page connects with), else the most recently
connected one. Other views never see the request; if the chosen view disconnects first the call fails
with `view_detached`. A `camera` preset on `screenshot` frames a camera private to that capture: the
shared view, other views and the saved scene record keep their camera. Deliberate moves still update
and persist the shared view: a toolbar preset moves every attached view (the view it was clicked in
has already moved), and so does `camera` on `load`, `diff`, `load_gcode` or `goto_layer`. Orbit,
pan and zoom checkpoint the settled pose without moving other renderers. The renderer sends
its exact pose and scene revision with each new item and Review jump.

### Slicing

The requirement is "install OrcaSlicer"; `lib/orca/app.mjs` discovers and checks it rather than
pinning a release.

**Where.** An explicit location, the `orcaslicer` action input or else the `PRINT_REVIEW_ORCASLICER`
environment variable, must be an absolute `.app` path and is the only app tried. Otherwise
`/Applications/OrcaSlicer.app` and then `~/Applications/OrcaSlicer.app` are tried in that order and
the first usable one is used; the result's `slicer.candidates` lists every location with its status
(for example "installed, not used: an earlier location was usable"). Paths are resolved to the real
app first, so a symlink cannot make the checks see one app and the launch another.

**Identity**, checked separately from compatibility: `CFBundleIdentifier` `com.orcaslicer.OrcaSlicer`
from `Info.plist` (`plutil`), and `codesign --verify --strict` against
`anchor apple generic and identifier "com.orcaslicer.OrcaSlicer" and certificate leaf[subject.OU] =
"XQK7C38HH5"`. Failure is `engine_untrusted`.

**Compatibility**, failure is `engine_incompatible` with the precise reason:

- `CFBundleShortVersionString` must be a `major.minor.patch` version; it is reported, and generated
  user presets carry it as their `version` (`2.5.3` becomes `2.5.3.0`).
- The bundled profiles must be `.opc` preset caches in format 2 (`PresetCacheFormat.cpp`) including
  `OrcaFilamentLibrary.opc`. Older apps that ship only JSON profiles, other cache formats, and a
  missing library are refused by name rather than read wrongly.
- The command line must offer every option the runner passes (`REQUIRED_CLI_OPTIONS` in
  `runner.mjs`), found by running `OrcaSlicer --help` once under the same sandbox as a slicing run, with a
  20 s timeout. `--help` is an action, so it cannot fall back to the GUI; discovery never launches
  the app without arguments.

Results are cached per app, keyed by the device, inode, size and times of `Info.plist`, the binary and
every preset cache, so an update, reinstall or replaced app is checked again and the profile catalog
rebuilt. A failed `--help` probe is not cached. Not installed, or not macOS, is `engine_unavailable`;
a malformed location is `invalid_input`. Tested: OrcaSlicer 2.5.3 on macOS (Apple silicon, Node 22),
including a copy at a non-standard path. Unit tests use a fake app for other versions.

**Other hosts.** Only discovery's version, profile and capability checks are portable. Running is
macOS specific: the `.app` layout and `plutil`, `codesign` identity checks, and `sandbox-exec`
isolation (`lib/orca/sandbox.mjs`). A Windows or Linux runner would need its own install locations,
signature or package verification, and a sandbox with the same guarantees (no network, no display,
writes only to the job folder). Without those, slicing is refused there rather than run unsandboxed.

**Profiles.** The catalog is read at run time from the signed app's own preset caches
(`Contents/Resources/profiles/<Vendor>.opc`, OrcaSlicer's binary cache of its vendor profiles), so it
always matches what the CLI resolves and needs no download. `lib/orca/opc.mjs` follows cache format 2
(`PresetCacheFormat.cpp`, read at the v2.5.3 tag) and rejects other format versions and bad CRCs. Presets are
flattened through `inherits` and `includes` (vendor first, then `OrcaFilamentLibrary`), and only
instantiable presets are listed. Compatibility follows OrcaSlicer's `Preset.cpp`:
`compatible_printers` lists, `compatible_printers_condition` and `compatible_prints(_condition)`
expressions (a subset of its placeholder language; an expression it cannot parse counts as
compatible, as in OrcaSlicer), and the library-filament exclusion for printers with their own
same-alias filament. The CLI does not check filament compatibility, so the plugin does, before
anything runs.

**Local filaments.** For OrcaSlicer, `list_presets` overlays fresh `user/<active>/filament` and `filament/base` JSON on the signed catalog. As in [OrcaSlicer 2.5.4](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.4/src/libslic3r/PresetBundle.cpp#L1105-L1110), the saved `app.preset_folder` selects the active folder and an empty selection means `default`. Only a single folder component is accepted. Local presets resolve against a factory or base preset. Conflicting names and unreadable formats are reported in `skipped`. `presetId` identifies the store, name and folder independently of edits. The job and Slice profile pin a hash covering the file, matching `.info` sidecar and parent chain. Local IDs join the ordered slots in recipe identity; recipes without them keep their existing IDs.

**Filament patches.** Call `list_presets` with `type: "setting"`, `scope: "filament"`, the machine and one filament. `lib/orca/filament-settings.mjs` reads keys and option types from the installed OPC filament records, not the combined machine and process dictionary. Enum choices come from those records. Only vendor and default colour allow text. Protected fields, including the variant labels themselves, are not editable. `localValue` is the local JSON value, `presetValue` resolves inheritance and `null` means unspecified. The ordered `variants` are the filament's `filament_extruder_variant` names, not printer tool slots. The row layout follows OrcaSlicer's `filament_options_with_variant`. A disabled extruder override retains its `nil`; other inherited rows resolve against the parent.

OrcaSlicer 2.5.4 [sizes local vectors before merging them with the parent](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.4/src/libslic3r/Preset.cpp#L2336-L2338). A file without its own row names can apply the first value to every nozzle. For multi-row patches, the extension writes the preset's ordered names alongside the values in both the trial and the saved file. It rejects partial label sets and edits that would activate unrelated values in previously unlabeled rows.

`slice` accepts `filamentPatch` only for an isolated single-filament Orca trial without overrides or modifiers. A local source requires its `presetId` and `expectedSha256`. Each supported key takes `entries` values, serialized as native string arrays, with scalar shorthand for one entry. A patch holds at most 49 keys so Inspect can also read the variant name. Trial jobs record the patch, the original hash and a distinct patched hash. They do not create a replayable Slice profile. For verified Orca trials `compare_slices` reports command differences in `settings.commands`, separately from attribution to override changes. When present, `settings.m900K` shows the first 16 distinct K values from M900 commands on each side, excluding comments.

**Calibration plate.** OrcaSlicer 2.5.4 defaults to Cool Plate, which `Generic PETG @BBL H2D` does not support. For single-filament Orca trials and `save_filament_preset`, pass `buildPlate` separately from the patch. The temporary 3MF carries `curr_bed_type` in `Metadata/project_settings.config`. The runner checks the selected plate in each G-code config block. Inspect reports `requested.buildPlate` and `source: "project"` for `curr_bed_type`. Comparison checks the plate as a fixed input. Neither the filament JSON nor the CLI overrides contain this selection. Like a patch trial, a calibration with `buildPlate` does not create a reusable Slice profile. Ordinary slices and Slice profiles use `overrides.curr_bed_type`.

`save_filament_preset` takes the same object as `settings`. It requires the listing's `storeId` to create a preset and the local source's ID and expected hash to update or copy it. A factory or base source becomes the parent; a regular local source produces a sibling with the same parent. Updates preserve unrelated fields and keep the original bytes.

**OrcaCloud queue.** Explicit saves in an account folder mirror [OrcaSlicer's Save action](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.4/src/slic3r/GUI/Tab.cpp#L8332-L8343) using its [five-field INI sidecar](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.4/src/libslic3r/Preset.cpp#L701-L759). An existing cloud ID gets `sync_info = update` with its owner, ID, parent ID and server `updated_time` preserved. New and still-unsynced presets get `create`, the active owner, an empty setting ID and revision zero. A copy never takes the source's cloud ID. The direct parent's setting ID supplies a missing `base_id`. If unavailable, `sync.waitingForParent` is true: Orca [skips inherited entries without a base ID](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.4/src/libslic3r/Preset.cpp#L2488-L2507) until it [resolves the parent](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.4/src/libslic3r/Preset.cpp#L3736-L3776). The default folder stays local.

`sync.status: "queued"` confirms the local marker. OrcaSlicer handles [creation and updates](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.4/src/slic3r/GUI/GUI_App.cpp#L7548-L7649) when signed in with preset sync enabled. In 2.5.4 the [startup worker](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.4/src/slic3r/GUI/GUI_App.cpp#L8081-L8175) schedules a [full cloud refresh](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.4/src/slic3r/Utils/OrcaCloudServiceAgent.cpp#L1120-L1182) before the first filament upload pass. An [equal server revision can clear the pending flag](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.4/src/libslic3r/Preset.cpp#L2637-L2656), and a newer cloud preset can replace local values. Check the values on another synced device. If the change is missing, reconcile the local values after refresh and save again in OrcaSlicer. Print review never advances the server revision or forces a push.

**Recovery.** On macOS, saves in both default and account folders take Orca's exclusive `user.lock` for replacement and rollback, not during slicing. OrcaSlicer can stay open. If the lock is busy, the save reports a conflict without waiting. Account saves withdraw metadata first and publish JSON first because Orca's [orphan scan](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.4/src/slic3r/Utils/CloudDeleteQueue.cpp#L128-L169) can queue deletion for an ID without a JSON file. An orphaned `.info` reserves its name.

`backup.file` and `backup.target` are relative to the active filament folder. Close OrcaSlicer and confirm the active store. Check the original against `backup.sha256` and the target against `preset.fileSha256`. For `backup.sidecar`, check the current metadata against `savedSha256` and any backup against `sha256`. If either file changed, reconcile those edits first. Restore the JSON, then restore the sidecar from its backup, or remove the matching newly created sidecar if `backup.sidecar.file` is null.

The action slices the original and validates the proposed patch before publication. The G-code reports the selected nozzle, so distinct changed values in inactive rows also get a disposable probe in the active slot. This tests the values, not another nozzle's toolpath. After publication, the action checks every edited row against the reloaded local and resolved values and slices again with no patch or overrides. Inspect matches the active variant by name. Missing or conflicting evidence fails verification, except for disabled `nil` values and `filament_flush_temp_fast`, which OrcaSlicer 2.5.4 omits from the config block. `verification.fields` distinguishes those values from observed entries in `verification.changes`. Comparison checks the common inputs and reports command changes. A failed replay restores the original or removes a creation only while the target still matches the attempted write. Jobs and reports remain outside the shared catalogue until shared as a comparison.

**Run.** Each run gets a fresh temp folder that is the working directory, `TMPDIR`, `--outputdir` and `--datadir`. It contains only the required vendor caches, the filament library, generated `from: User` wrappers and selected local filament snapshots. Orca loads `filament/base` before regular presets. Pass a regular local snapshot directly to `--load-filaments` rather than depending on the order in which sibling presets load.

Overrides are validated against preset keys, verified tuning keys and `PROJECT_KEYS` in `lib/slicer/materials.mjs` (plate, model filament, nozzle routing, colours, tower position and flushing). A non-default model slot goes in the 3MF object metadata. Per-slot filament settings go on each inherited preset, repeated across its nozzle variants. Other overrides use kebab-case `--key=value` arguments. Scripts, G-code templates, profile inputs and output renaming are refused even if listed in presets.

The model is written as a one-object 3MF with an explicit build transform (in the part encoding described under **Project export**) and sliced with `--arrange 0 --ensure-on-bed --slice 0 --export-statistics`. The binary is spawned directly with an argument array, never through a shell or `open`, under `sandbox-exec` with a deny-by-default profile: reads of the app and the job folder, writes to the job's output and datadir only, no network, and no WindowServer, Dock or LaunchServices lookups, so even a fallback to the GUI cannot open a window. The argument list must contain `--slice` (OrcaSlicer starts its GUI when there is no action) and no `--export-3mf`. Runs time out after 180 s and are serialised. On failure the run is repeated once with a debug log, and its relevant lines (job paths replaced by placeholders) are reported and kept as `orca.log`. The temp folder is deleted afterwards.

**Typed settings.** `lib/typed-settings.mjs` describes layers, walls and shells, infill, speeds and
accelerations, cooling, seams, bridges and overhangs, brim and skirt, ironing, supports and raft layers.
Types, units, bounds and enums follow the engines' `PrintConfig.cpp` and sandboxed toolpaths.
The tuning ranges cap unbounded options. Check combinations against the selected nozzle and
installed slicer. Per-tool lists are checked element by element.
Where the nozzle diameter is unambiguous it caps both layer heights and absolute bridge width;
`maxPercent` gives the separate limit for relative bridge width.
The same table is applied in
`normalizeOverrides`, the one place every global override passes through (the Orca runner, the Bambu runner
and the Bambu project export), so there is no second settings contract. A value is refused when
the slicer rejects it or, worse, silently truncates or reinterprets it (a fractional layer count, a
`%` on a distance, `organic` supports on Bambu Studio, a threshold of 0 on Bambu Studio); ranges
and enums were checked against both installed slicers, and the slicers' own range errors, which name
no key, are reported with the overrides that were passed. Filament indexes must name a loaded
filament. The support settings also accept 0 for the slicer's default.

#### Support interface

`filaments` is an ordered list of preset slots, not physical nozzles. Repeated presets are separate
slots. `model_filament` selects the object's one-based slot through 3MF metadata. Slot 1 is the
default and is omitted from profile identity. `support_filament` and `support_interface_filament`
select slots for the base and interface. `filament_map` routes each slot to a one-based physical
nozzle; `filament_colour` has one RGB colour per slot. Omit the map for automatic routing. An
explicit map selects Manual. `flush_multiplier` is per nozzle, `flush_volumes_matrix` has one
square slot-by-slot matrix per nozzle, and `flush_volumes_vector` has two values per slot per
nozzle. Discovery reports the required `entries`. Compare the requested and effective values:
OrcaSlicer applied multipliers of 0.3 and 1 to the two H2D matrices in a shared-nozzle run.

Tower placement is per job. With the tower enabled, `lib/slicer/materials.mjs` tries interior
positions in the common printable area away from the placed model and known exclusions, or uses
the supplied `wipe_tower_x` and `wipe_tower_y`. The slicer checks the generated tower and brim.
The saved recipe retains only the requested settings. Studio gets a native project; OrcaSlicer
gets inherited preset files in slot order and a native object assignment when needed. Write
per-slot values to the inherited filament files across their respective nozzle variants:
the CLI list `250,220` for nozzle temperature produced `250,250` instead of `250,220`.

`analyze.supportInterface` uses the same worker and numbered Review as the other Toolpath checks.
`slice.interfaceMaterial` compares the requested, effective and extruding slots. Resolve a zero
assignment from a unique observed model slot. `slice.interfaceLayers` counts distinct extrusion
heights in a connected stack. `slice.interfaceContact` measures the signed separation between
facing bead surfaces, using actual bead heights. It intersects swept bead footprints along X
at 0.025 mm row spacing; `samplingDeltaMm2` is the difference from a 0.05 mm pass. An adjacent
horizontal mesh face supplies the denominator, excluding a support blocker at the face.
Region runs measure local paths without a whole-face percentage. A requested count alone
does not establish demand: with no interface paths, a base meeting a flat face at the configured
gap supplies evidence of a missing interface. A deliberate gap is compared with its setting.

Reference runs: H2D 0.4 mm, 0.20mm Standard, Generic PETG for model and base, Generic PLA for
interface, two requested layers per side, zero distances, top spacing 0, Textured PEI Plate,
nozzles 1 and 2, tower at (85, 205) mm. Each tee job had 90 layers, two tool switches and zero
reported filament changes. The flat underside at Z 10 mm measures 240 mm².

| Engine | Estimated time | PETG | PLA | Top layers | Overlap | Sampling difference |
|---|---:|---:|---:|---:|---:|---:|
| Studio 02.09.02.62 | 1,768.5 s | 2,023.65 mm / 6.1817 g | 90.50 mm / 0.2699 g | 2 | 229.3954 mm² | 0.0828 mm² |
| OrcaSlicer 2.5.3 | 2,007.7 s | 2,017.05 mm / 6.1615 g | 64.97 mm / 0.1938 g | 1 | 226.9854 mm² | 0.0218 mm² |

Both measured 0 mm, then 0.2 mm with a requested 0.2 mm gap. Blocking an 8 × 10 mm corner
left a 160 mm² target and 149.1551 / 150.5523 mm² overlap (Studio / OrcaSlicer). A 26 × 16 × 18 mm
C-clip with a 3 mm spine and jaws has two 23 × 16 mm facing surfaces at Z 3 and 15 mm. With
0.5 mm bottom spacing the lower overlap was 359.0488 / 168.3993 mm²; the upper overlap was
364.1979 / 357.2206 mm². These are projected areas, independent of the measured gap.

On these eight jobs the full analysis worker took 383–575 ms per job, including startup.
Toolpath typed arrays were 468,918–1,086,159 bytes; process peak RSS across the sequence was
197,184 KiB. Interface work ranged from 365,441 to 1,054,090 move, intersection and scanline
visits. The checks reuse the worker's existing copy and section-work budgets and the unsupported
extrusion region budget. Exhaustion keeps partial results, marks the check Interrupted and uses
the existing Retry path. No separate model-size or elapsed-time limit is applied.

#### Slice profiles and Toolpaths

With `trial: true`, `slice` uses `print-review-trials/files/print-review/slices/` under the session workspace. It skips shared profile storage, Region retention, catalogue refresh and panel updates. The returned trial key binds the job ID and exact header hash; the header binds the G-code and recorded artifacts. `inspect_settings` and `compare_slices` use the parallel trial reports directory for trial keys or an explicit `trial: true`. Trial comparisons skip listing and analysis. `show: false` controls navigation only.

`compare_slices` with `share: true` takes two session job keys including at least one trial. It stages the selected validated bytes outside discovery, publishes complete job folders under the ordinary slice IDs, then uses the shared report, comparison and Review paths. Existing destinations must match. A retry reuses the report, ordered pair and numbered witnesses. Opening a saved witness validates the analysis identity of the parsed job, including when its paths were not yet loaded.

`list_presets` and `list_profiles` use the same schema and handler for installed choices.
`status.sliceProfiles[]` lists session recipes. `save_slice_profile` resolves an inline setup
including default presets, or takes a `toolpathKey` from a saved job. `profileId` with `name`
edits just the alias. Setting `name` to an empty string restores the generated label. Saving
checks types, ranges and cached support without running a probe. Slicing verifies support as
for inline overrides. A changed build, source or known preset hash requires `refresh: true`
with `profileId`. A recipe change gets a new ID; existing toolpaths retain their snapshots.

`profileId` hashes `print-review/recipe@1`, engine ID, printer/nozzle, process, ordered
filaments, their vendors and sorted typed override entries. The job records requested values;
omitting a setting differs from explicitly requesting its default. Orca runner wrappers use
their recorded `inherits` names. Other presets use the selected names. Placement, modifiers,
model, installation paths, resolution evidence and alias are outside identity. Missing choices
leave a read-only toolpath. Bounded job discovery derives profiles without rewriting evidence.
Named, saved, reused and refreshed definitions live in `files/print-review/slice-profiles.json`
(`print-review/slice-profiles@1`). Panels serialize read/merge/atomic replace by workspace.
An unreadable catalogue reports `profileError` and blocks writes. Review exports stay separate.

`slice` accepts one of `version` or `files`, one of `profileId` or inline settings starting
with `machine`, and optional `placementId` or `placement`. Loaded sources must still match.
The result adds `toolpathKey` and `profileId` to `sliceId`. `status.toolpaths` retains the
`slices` fields and adds key, version, profile, resolution, binding and available local modifier.
Use `toolpathKey` with `load_gcode`, `analyze`, `goto_layer`, `inspect_settings` and `export_project`,
or `{toolpathKey}` on either side of `compare` and `compare_slices`. Evidence and export
require a saved job. `sliceKey`, `sliceId`, `sliceDir` and `load_gcode.slice` keep their meanings.

`list_presets` with `type: "setting"` takes the same `machine`, optional `process` and `filaments`
as `slice`, and filters typed settings by key with `search`, `offset` and `limit`. `presetValue` is
the inherited value, not a slicer default or an effective result. `supported` requires evidence in
installed presets (`source: "preset"`) or a verified tuning probe (`source: "probe"`).
For settings discovery or the first request for a typed key absent from presets, the regular
runner slices a small built-in pyramid in a temporary folder, choosing a plate from the filament
temperatures for the probe only. Only typed keys found in that complete
config block are candidates. A second probe tries different values as a batch; only changed values
that match the requests extend the catalog. Neither a user's toolpath nor an untyped config entry can
grant write access. The result is cached per detected app, binary and profile stamp, not per model.
No probe files enter the session. A Bambu project still needs a preset slot to record each edit:
probe-only keys are for slicing, not project export.

#### Regions

A Region is where a local change applies, never the change itself. Each model has one Regions list,
shared by all its versions. A **volume** (box, cylinder, sphere or STL mask) is in the model's STL
coordinates and follows the model through every placement. A **Print Z range** is millimetres above
the bed and stays there whatever the placement. A **Local modifier** is a Region plus an operation
(settings, support enforcer or support blocker) and its values, recorded on the toolpath.

`status.model.key` is `model:` and 16 hex digits of SHA-256 over `print-review/model@1` and the base
version's resolved location. It is set by the first versioned load, kept across added or removed
versions and saved in the scene record. `regionId` hashes `print-review/region@1`, the model key, the
frame (`model` or `print`), the canonical target and, for an STL mask, `meshSha256`. A mask's path,
label, name, source anchor and the span on any placement are not identity. Equal targets on two
versions of the same model are one Region. A cylinder axis whose length is within 2ε
(`Number.EPSILON`) of 1 is kept as given; any other is divided by its length once. Across 3,000,000
random axes (3-decimal, wide-range and integer components) one division left the length within
1.5ε of 1, so a stored axis reads back unchanged and keeps its `regionId`. With a 1ε tolerance,
764 of them changed in the last bit when checked again.

`status.regions[]` lists saved Regions, then those derived from jobs of the model's versions
(listed or removed results alike) in job order, one per `regionId`. Each has `label`, optional
`name`, `kind` (`volume` or `printZ`), `frame`, `target`, `saved`, `available`, `toolpathKeys`,
`versions` and `span` (`version`, `placementId`, `fromMm`, `toMm`) on the selected placement, or
`spanError`. `status.toolpaths[].regionId` links a result to its Region. Derived entries are not
written on read. `save_region` writes them, as do naming, reuse in `slice` and removing the last
version whose results define one. Removing a result or a version never removes a Region.

The catalogue is `files/print-review/regions.json` (`print-review/regions@1`). Writers queue per
workspace, merge by ID and replace the file atomically; panels see each other's changes. An
unreadable catalogue reports `regionError` and blocks writes. An STL mask's bytes are copied to
`files/print-review/masks/<file sha256>.stl` and read back against `meshSha256`; a derived mask uses
the pinned `mask.stl` of a job that used it. With neither, the Region stays listed as
**Mask unavailable** and `slice` and `analyze` refuse it (`mask_unavailable`). A changed source file
is never substituted.

`save_region` takes `target` (optionally with the `source` forms of slice modifiers, resolved once
against the selected version), a `toolpathKey` whose job has a local modifier, or `regionId` with
`name`. An empty name clears it. `slice` accepts `regionId` in a modifier instead of `target` and
`source`, with the same `id`, `kind` and `overrides` rules; the result returns `regionId`. The
Region's target is checked against each placement as it is used:

- a volume or Print Z range that misses the placed model reports the existing span error;
- a Print Z range above the placed model reports, for example, **Print Z ends at 10 mm; this
  placement is 8 mm tall.**;
- a Region of another model reports **<label> belongs to another Model**, and an STL that is not a
  version of the Region's model is refused before slicing.

A Print Z endpoint captured from an active Z section stores its millimetres. The captured plane is
kept as provenance, not an orientation lock, so the same range can be reused in any placement.

#### Slicing modifiers

An omitted `modifiers` keeps the minimal single-mesh path. A modified job carries one target on
the toolpath, never on the version or placement. The [skill](../skills/print-review/SKILL.md#slicing-modifiers)
has request examples. Machine, nozzle, process, plate, material and global edits stay selectable.
The fixture measurements below used Bambu Studio 02.09.02.62 and OrcaSlicer 2.5.3. Any build
that passes signed-app, CLI and profile-format discovery can run the local checks.

`list_presets` with `type: "setting"` defaults to `global`. There is one printable object, so
`object` has no additional keys. Local candidates intersect the installed catalogue with typed,
measurable region settings (`wall_loops`, `sparse_infill_density`; height also `layer_height`).
`volume` lists normal manual enforcers and automatic blockers separately. On demand the signed
runner checks a control and a single-key sentinel before the user job takes the queue. An observed
change needs a discriminating local witness and an exterior check. Both sides of the tee have a
roof: check the opposite one, not every stroke outside the mask. Studio probes also run the full
export verifier separately. Probes share a promise per signed app/profile catalogue, engine ID
and version, machine including nozzle, process, filaments, scope, key or support operation and
fixture revision. An update requires a new probe. Failures are evicted. `unsupported` means
outside the available typed candidates; `unverified` gives the reason the local effect was not
proven. A failed Studio handoff leaves proven slicing available with `exportEligible: false`
and `exportReason`. A successful probe does not verify the user's project.

`job.json` retains a versioned target, source, requested and resolved settings, capability evidence,
Print Z span, mesh hash, semantic `modifierDigest`, native `projectSha256` and `modifierBinding`
over the job inputs and G-code hash. Names and Review references don't change semantic identity.
The writer stores `Metadata/layer_config_ranges.xml` with the required inherited or requested layer
height, or one `normal_part` and one `modifier_part`, `support_blocker` or `support_enforcer` in
`Metadata/model_settings.config`. Box, 64-sided cylinder, sphere and STL masks are defined in STL
coordinates and share the printable model's build item, each part written about its own centre
(**Part encoding**). Only the model sets fit and centring. Reject rafts, continuous or adaptive layers,
conflicting support modes, unknown keys, multiple masks and stale sources before slicing. Negative
parts, cuts, paint, local mask transforms and cross-version transfer are not accepted.

A sphere is a 64 × 32 UV mesh with exact poles (3,968 triangles). Its 7 mm reference encloses
1,431 mm³, 0.4% inside the ideal ball; the writer, outline and path checks use these triangles.

**STL masks.** `target.file` takes the forms of `slice.files[]` through `readSource`: a path, a
git `ref` or a pinned baseline, whose SHA-256 must match its manifest. The mask is parsed as an
STL, then checked by Mesh integrity in a worker without the SDK, cached per file SHA-256 (32
entries). It must be one or more disjoint closed shells with consistent winding and no degenerate,
duplicate, intersecting, non-manifold or pinched faces. Cavities, islands and embedded shells are
refused, as is a mix of outward and inside-out shells. A mask that is wholly inside out is turned
outward, as both slicers do on load; the summary records `reversed: true`. Errors name the rule
and count, for example `mask is open (3 open edges); close it`. The limit is the integrity limit,
2^20 (1,048,576) faces: beyond it closure can't be proven. Both slicers sliced 1.58M-triangle
masks in under 3 s and about 1 GB.

The original bytes are pinned as `mask.stl` in the job folder, with one `modifier-mask` artifact
in `job.json`. The record keeps the echoed source (path, kind, ref, commit or manifest, SHA-256 and
label) and a summary (triangles, shells, size, centre, volume). `meshSha256` hashes the float32
positions the slicers received, after any flip, so `modifierDigest` and region identity depend on
the triangles, not the path. Reading a toolpath back checks the pinned bytes against the record, then
the triangle count and `meshSha256`; a changed or missing `mask.stl` is refused.

The toolpath inspector separates global overrides from **Modifiers**. Its row and `goto_layer.modifier`
show the target without seeking, reframing or adding Back history. Hover and keyboard focus
preview an untouched target. The eye and `modifier: null` hide it without closing the details.
The scene remembers each explicit choice by toolpath key, G-code hash, modifier ID and digest,
independently of the parsed cache and Review history. A matching selected `slice.modifier`
finding can reveal an untouched target at its witness layer. It keeps the current rendering
mode and respects an explicit hide. A saved measurement or note restores its recorded mode;
Back restores the view at departure. Neither overwrites a later eye choice.

Volumes use the same STL-space mesh as the job, served once per toolpath at
`mesh/<toolpath id>-mask`; height ranges span the placed model's XY bounds between two print-Z
planes. The whole target remains visible outside the range. The outline is its creases (15° or
more) and the edges on its silhouette from the current eye, so a cylinder's sides, a sphere's rim
and a smooth STL follow the camera. Outlined dashes mark occluded edges, spaced by arc length along
chained segments. The rail bracket belongs to the selected Review finding, not the modifier.
Comparisons keep regional measurements but show only resulting paths, with no target controls.

Boxes, cylinders, spheres and STL masks share the Translucent renderer's entry and nearest
exit passes and light and dark contours. The glass uses Overlay's incident light, gains opacity
toward grazing angles and stays whole across Section cuts. On hover, `maskContact` draws the
visible model and Section cap into a separate depth buffer. Each mask crossing behind that
surface inverts the stencil. Odd parity tints the surface inside the mask, including separate
shells and concavities. Neighbouring untinted model pixels mark the intersection curve. Glass,
contact and contour rings draw before the beads so the toolpaths keep their colors.

`maskSections` samples up to ten real layers, from the first through the last midpoint inside
the half-open print-height range. It cuts the triangles in STL space at
`dot(up, point) = top - height / 2 - toBed[11]`. Interpolating from the lower endpoint of
each edge keeps adjacent segments joined. Rings above the current layer are fainter. The
current cut replaces a coincident ring with short, outlined dashes. Each mask retains the
sampled rings, up to 16 other cuts, the outline and the hover grid. At 1,048,576 faces in
Node the outline took 0.98 s and the grid 0.38 s, once; a silhouette took 9.9 ms and a hover
hit 0.03 ms.

**Orbit cost.** At **65,536 faces** and above, `maskOrbit` keeps the rings and current cut
but skips glass, contact, creases and silhouette during a drag. The first camera change
after gesture start activates it; gesture end schedules a full redraw at the new eye.
A click, a restored view and a screenshot camera keep the full rendering.

The sizing sweep used the crown at layer 45 and progressively finer ellipsoids with the
same radii and centre. In headless Chrome with SwiftShader, Solid, 880 × 721 drawing buffer
at scale 1, each value is the median of nine camera changes after warm-up, in ms, including
the model, toolpaths and a pixel readback. The first glass frame median over 100 ms was
65,536 faces. In this sweep the no-glass view still computed the outline.

| Faces | Glass and rings | Rings and outline |
| ---: | ---: | ---: |
| 3,968 | 82.4 | 57.1 |
| 16,384 | 89.2 | 59.2 |
| 36,864 | 99.6 | 74.7 |
| 65,536 | 112.7 | 74.2 |
| 102,400 | 128.4 | 82.8 |
| 147,456 | 145.3 | 84.7 |
| 200,704 | 172.7 | 90.6 |
| 262,144 | 189.1 | 97.3 |
| 409,600 | 217.6 | 96.6 |
| 589,824 | 231.9 | 110.0 |
| 1,048,576 | 351.6 | 135.8 |

A separate run of the final renderer measured **123.3 → 65.5 ms** per changed view at the
threshold and **420.8 → 112.4 ms** at the limit (full → orbit). The 3,968-face crown kept
the glass at **84.5 → 85.0 ms**. Rebuilding cached overlays without drawing the frame took
0.15 ms for the crown and 1.82 ms at the limit (median of seven batches of ten).

The reference cylinder has radius 8 mm. Its 64-sided inscribed ring (252 triangles including
the caps) measured **0.009636 mm** maximum inward deviation at the chord midpoints, below the
fixture's 0.012 mm slicer resolution. At 32 sides that deviation would be 0.038522 mm.
The error scales with radius as `radiusMm * (1 - cos(pi / 64))`. The writer, outline and
path checks use the same polygon, not an ideal circle or a fixed error tolerance.

`inspect_settings` and the shared `slice.modifier` worker rule observe actual extrusion at slab
midpoints after tool-offset correction. Box and cylinder clip moves with their exact planes. A sphere
or STL mask is cut from its triangles at each slab midpoint, in 512 Z bins, with shared edge points
interpolated from the lower vertex so neighbouring faces meet exactly. Moves are clipped by even-odd
parity on a per-section cell grid, so disjoint shells and non-convex masks clip each move into
several intervals. A bead edge exactly half a width from a face touches it from outside but not
from inside, as with the planes; an STL copy of each box fixture gives identical evidence. Wall
transects and the sparse window use the mask's bounding-box centre; when that lies outside a
non-convex mask, the wall count is unavailable rather than guessed. The global config block cannot verify a local setting.
Report clipped lengths, sparse volume and an unobstructed 6 mm square sample when available,
straight wall transects, boundary stacks, a sampled bridge/contact column and object Z transitions.
The [Studio floating vertical shell](https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/Fill/Fill.cpp)
is a solid fill, not sparse infill. Missing opportunity or ambiguous evidence stays unavailable.
Feature survival uses local wall counts away from internal turns. A comparison measures the same
window even on a control without a target. For example, asking again for the baseline wall count
can give `unchanged` because the measured paths match. Keep command changes separate.

The **6 × 6 mm** sample reproduces the paired core windows centred at model X ±10, Y 0 on
the block. Each window stays 7 mm clear of the box split and the outer X edge, and its corners
fit within the 8 mm radius. At print Z 6 mm the Studio right-hand window measured 12.23 mm
of sparse path in the control and 52.98 mm with the box. Its 1.3568 mm regular pitch allows
several crossings in 6 mm. Report pitch only for at least three regularly spaced crossings.
Omit the sample if the square leaves the target, contains other bead types or has no sparse
path. The 36 mm² denominator is for the sampled layer only; full-region totals and replay
checks use the entire target.

On the 40 × 24 × 12 mm block the 4–8 mm band changed two passes to five on both engines.
At 0.1 instead of 0.2 mm it covered 40 rather than 20 object layers. A right-half box with five
walls and 60% sparse infill left two outside passes and added a seven-pass boundary. A tee blocker
removed 936 mm (Studio) or 988.76 mm (Orca) of interface at the target while the opposite roof
kept its interface. The blocker alone cannot establish that removal.

**Why paths change outside a height range.** On the H2D PETG block, Studio kept two outside
walls (9,848.67 mm of wall path), but sparse path outside fell from 10,426.68 to 10,169.88 mm.
To maintain vertical shell thickness where the wall stack widens and narrows, Studio replaced
some sparse fill with solid shell and bridge paths on layers 16–20 and 41–42 (print Z 3.2–4.0
and 8.2–8.4 mm). The walls-only run reproduced the 256.80 mm decrease. Density alone and a
range matching the global settings did not. In a diagnostic CLI pair with
`ensure_vertical_shell_thickness` disabled, both toolpaths had 10,426.68 mm outside. The outside
totals include these transitions; the local density setting did not extend past the band.

In a controlled Studio mesh-versus-modifier comparison, both jobs must show one filament, the
same single extruding tool and zero filament changes before comparing only active slots.
Ignore a device list expansion with the same first value, repeated flush multipliers and unused
off-diagonal flush transitions. Explicit edits stay visible. Inspection retains the raw values;
these comparison rules do not relax project verification. The outline label uses the layer's
print Z like the rail; its geometry still intersects the target at the slab midpoint.

Studio export rebuilds the input and checks its hash. Read back the actual build and component
chain rather than applying source offsets a second time. Verify each leaf's transformed vertices
and oriented triangles independent of numbering, part role, options and range ownership. Compare
the export toolpath, embedded plate and standalone replay to the reviewed commands and settings,
and the replay's regional observations and estimates. All seven H2D PETG cases verified with
the default prime tower, including the off-centre box rotated 17°. The A1 five-wall height
example verifies too. Its project writes `default_wipe_tower_pos` as `0,1`
(`ConfigOptionPoint::serialize` in `src/libslic3r/Config.hpp`), which Bambu Studio loads as the
same point as the preset's `0.0x1.0`. Orca results have no editable export.

**Bambu Studio** (`engine: "bambu"` on `list_presets` and `slice`; omitted means OrcaSlicer). The
same requirement, "install Bambu Studio", and the same discovery (`lib/slicer/discovery.mjs`, shared
with OrcaSlicer): the `bambustudio` input or `PRINT_REVIEW_BAMBUSTUDIO`, else
`/Applications/BambuStudio.app` then `~/Applications/BambuStudio.app`; identity is bundle
`com.bambulab.bambu-studio` signed by team `T3UBR9Y3B2`, checked separately from compatibility. There
is no release list: the version must be numeric dot-separated (Bambu Studio's own `02.09.02.62` form
is kept as it is), `--help` must list every option the runner passes (`REQUIRED_CLI_OPTIONS` in
`lib/bambu/app.mjs`), and the bundled profiles must be JSON (`<Vendor>.json` indexes with
`<Vendor>/machine|process|filament/`); preset caches or no profiles are refused by name. The cache
stamp covers `Info.plist`, the binary, every vendor index and preset folder, and `blacklist.json`.
The signature is checked again just before every run, and a failure there launches nothing.

`lib/bambu/profiles.mjs` reads the indexes and flattens each preset as Bambu Studio does: the
`inherits` chain from the root, then each `include` template in order, then the preset's own keys.
Templates and other non-instantiable presets and blacklisted `setting_id`s are not listed; a preset
whose parent or include is missing is not offered. Per-nozzle-variant arrays
(`*_extruder_variant` and the matching value arrays) are kept as they are and Bambu Studio picks the
variant. Compatibility uses `compatible_printers`/`compatible_prints` (Bambu profiles have no
conditions). Bambu Studio's command line does not resolve `inherits` for presets loaded from files,
so for ordinary toolpaths the runner writes each fully expanded preset, keeping its system `name` and `from: system`, into
the job folder, with an empty `--datadir`: Bambu Studio's own machine G-code and preset identities go
in, nothing is translated from OrcaSlicer, and nothing is read from the user's own profiles.
`job.json` records, per preset, the vendor, `settingId`, the `chain`, the `include` list and the
sha256 of the expanded preset.

For modifier or multi-filament toolpaths the native 3MF already carries the expanded presets, process compatibility,
filament mapping and global edits. Pass it alone. Reloading `--load-settings` and `--load-filaments`
over that project changed the H2D single-filament default `enable_prime_tower` from 1 to 0 in
the reviewed toolpath and added a process edit. Studio's standalone export kept 1, as did the
ordinary control. Using the project alone preserves both the default and explicit edits without
relaxing the settings comparison.

Overrides are validated against Bambu Studio's preset and verified tuning keys, with the same refusals as
OrcaSlicer, and passed as `--key=value` on ordinary toolpaths; filament keys such as `nozzle_temperature` apply this way
too (checked in the G-code `CONFIG_BLOCK` by `scripts/check-bambu.mjs`). The run is slicing only:
`--arrange 0 --ensure-on-bed --slice 1 --outputdir … --debug 2`, under the same sandbox, timeout and
serialisation as OrcaSlicer; the argument list must contain `--slice` and none of `--export-3mf`,
`--export-settings`, `--min-save` or `--uptodate` (the project export below has its own argument
check). Bambu Studio writes `result.json` (return code, error string, per plate
estimated time, per-filament grams and per-feature times), on failure too; it is kept unchanged and
listed in `artifacts`. Success needs exit code 0, a G-code file and `return_code` 0 if present; otherwise the
error is `slice_failed` with Bambu Studio's `error_string`, and the folder keeps `result.json` and
`bambu.log` (relevant log lines, job paths replaced). A missing or unreadable `result.json` on success
is a warning and leaves its metrics unavailable. The G-code header supplies per-slot lengths.
Tested: Bambu Studio
02.09.02.62 on macOS (Apple silicon), including a copy at a non-standard path
(`scripts/check-bambu.mjs`); other versions only with a fake app in unit tests. As with OrcaSlicer,
only discovery's checks are portable; running is macOS only.

**Project export** (`export_project`, `lib/bambu/export.mjs`). Bambu Studio's command line renders
plate thumbnails with OpenGL, which the sandbox denies, unless its first input is a Bambu Studio 3MF
whose plate already names thumbnail, no-light, top and pick images and nothing is arranged or oriented;
it then reuses them (`BambuStudio.cpp`, the `export_to_3mf` thumbnail stage). So `lib/bambu/project.mjs`
builds that input: generator `BambuStudio-<installed version>`, `project_settings.config` merged as
Bambu Studio's `full_fff_config` does (process, machine, then filaments; `PresetBundle.cpp`) from the
same expanded system presets, the reviewed toolpath's project-level keys (`filament_colour`,
`filament_ids`, flush volumes, wipe tower position, `print_compatible_printers`; the command line
crashes exporting a project without the first two), then the overrides, named by the system presets
(`printer_settings_id`, `print_settings_id`, `filament_settings_id`; `filament_self_index` sized to
`filament_extruder_variant`, which Bambu Studio checks), one plate with the four PNGs
(`lib/bambu/thumbnail.mjs`, top-down silhouettes) and the overrides' `filament_maps`, and the mesh in
the part encoding below. Each global override is listed in `different_settings_to_system` under every
preset that has the key (entry order: process, filaments, machine), as the app saves an edited system
preset; plate keys (`curr_bed_type`, `filament_map`, `filament_map_mode`) are project settings and are
not listed. This matters: when the app opens a project whose preset names a system preset, it resets
every key that entry doesn't list to the system value (`PresetCollection::load_external_preset` in
`Preset.cpp`, `update_non_diff_values_to_base_config` in `PrintConfig.cpp`), so unlisted overrides open
as the defaults. The export runs only `--arrange 0 --ensure-on-bed --slice 1 --export-3mf project.3mf`
on that project, no presets or settings on the command line (`--load-settings` would replace the
process and clear its list), in the slicing sandbox, after the signature recheck. `--slice 1` is needed: only the slicing pass stores
`extruder_nozzle_stats`, and a project saved without it fails to slice ("No valid nozzle found"), so
the project carries its plate G-code like one saved after slicing in Bambu Studio. Before launching,
the toolpath's `job.json` must match: Bambu Studio version, model sha256, preset file hashes, and the
recorded `modelToBed` recomputed from the orientation, mesh vertices and `center`.

**Part encoding** (`encodeParts` in `lib/orca/project.mjs`, version `PART_ENCODING` 1). Bambu Studio
and OrcaSlicer recentre every volume they load on its binary32 bounding box
(`ModelVolume::center_geometry_after_creation`, `src/libslic3r/Model.cpp`, called from
`bbs_3mf.cpp` when a 3MF volume is added) and save transforms at nine significant digits. A part
written in its STL frame therefore moves by about half a nanometre when Studio saves the project
and the re-slice loads it. That was enough to change paths: with Bambu Studio 02.09.02.62 and the
H2D, the off-centre `copilot.stl` export re-sliced with 907 changed moves from layer 1, while an
exactly centred copy verified. Slice and export inputs write each part in the form the slicers keep:
binary32 vertices about the exact midpoint of their binary32 extremes (round-to-nearest is
symmetric, so the extremes are exact negatives and the loaded part is already centred),
nine-digit rotation and translation, and a Z that puts the lowest model-part vertex on the bed, as
`--ensure-on-bed` does. Nine digits can't always hold that lift exactly, and Studio drops any
nonzero remainder (`ModelObject::ensure_on_bed`). The export and the round trip pass
`--ensure-on-bed` as the reviewed toolpath does, matching the app, which drops each object when it
opens a project (`ensure_on_bed(is_project_file)` in `src/slic3r/GUI/Plater.cpp`). Without it,
`copilot.stl` tilted 45° about X with supports re-sliced with 2,514–3,014 changed extrusion moves
on the A1, X1C and H2D. A single part carries its centre in the build item. With a mask, each
part's centre is its component translation. `placement.modelToBed` is unchanged and still maps
toolpaths to the STL. The off-centre `copilot.stl` (rotated 17°) and an off-centre lobed mesh, flat
and tilted 33° about X, now verify, and box and cylinder modifier exports save both parts as written.
`job.json` records `encoding`. `export_project` refuses a toolpath without the current version with
`slice_outdated`, because Studio would move its parts.

Verification: `readBambuProject` reads back preset names, plate, images and `filament_maps`.
For ordinary toolpaths it checks aggregate triangle count and bed bounds. Modifier projects use
`verifyParts` instead. Three checks stand in for opening it in the app:
each override holds its value; each is listed in its preset's entry and nothing else is (except a
prime-tower change by Bambu Studio itself); and replaying the app's reset (`appLoadReplay`, comparing
loaded values, so `1.0` equals `1` and a percent option's `100` equals `100%`; a key a later preset sets
is skipped; preset keys the installed app no longer has are reported, not reset) changes nothing. Then the project alone is sliced in fresh folders
(`--datadir --arrange 0 --ensure-on-bed --slice 1 --outputdir --debug 2 <project>`, nothing else allowed) and both the
export's own G-code and the round trip's are compared with the reviewed toolpath. Required: identical
G-code outside the header and config blocks except a consistent renumbering of `; OBJECT_ID:` labels,
equal `result.json` predictions and per-filament usage, and no config-block difference except Bambu
Studio's project handling, each matched on its exact values and reported in `explained`:
`different_settings_to_system` listing the overrides, `enable_prime_tower` 1 to 0 with that list
gaining it (single filament, `disable_wipe_tower_after_mapping`), the `filament_dev_*` drying lists (a project keeps the preset's
list per filament, a mesh toolpath its first value; `filament_dev_options` in `PrintConfig.cpp`), and
`extruder_nozzle_stats_new` equal to `extruder_nozzle_stats`. An ordinary A1, A1 mini or A2L
toolpath doesn't verify. When `--load-settings` loads a printer, the command line lowers
`machine_max_acceleration_*` to the nonzero `cli_safe_*` limits in `profiles/BBL/cli_config.json`
(X, Y and travel 6000 mm/s², A2L travel 8000; `CLI::run` in `src/BambuStudio.cpp`). The project
keeps the preset's limits, as the app does, so the re-slice's `M201` line, settings and estimates
differ. A modifier toolpath is sliced from a project and isn't capped. The output folder
`files/print-review/projects/<exportId>/` holds `<model>.3mf`, `export.json` (schema
`print-review/bambu-project@1`: toolpath and engine identity, every check, the explained differences and
the file hashes and provider `build`), `roundtrip.gcode` and `roundtrip-result.json` when produced.
`export.json` `encoding.saved` lists, per part, whether Studio saved its vertices (as binary32) and
transform exactly as written. It doesn't decide `verified`. An unverified export names any part
Studio moved ("Saved geometry: …").
Failures with slicer logs also keep `bambu.log`.

**Unverified projects.** Only the strict checks above determine `verified`. On `export_unverified`,
`differences` compares the reviewed toolpath independently with `standalone`, `export` and, when
present or required, `embedded`. Each stage reports resolved extrusion, travel and other commands,
progress, annotations, settings and available Studio estimates. Retain the first raw difference
even when the resolved result is `unchanged`. `unavailable` means the stage has no usable input.

The parser observes moves before arc tessellation and Float32 storage. Compare the tool, start,
end, arc, deposited filament and tool diameter with modal coordinates, E resets and XY offsets
applied. Decimal sums use the finer scale, never the coarser spelling. Only numeric annotations
can be labelled rounding, and only with unchanged extrusion. A changed unmodelled flow or
retraction command prevents an amount conclusion after it. Use each side's own command
position: an extra pass on A doesn't move B's cutoff. Keep checking independent paths,
tools and one-sided moves. Uncertain precision or unequal layer schedules give reasons for
`not_established`; proven changes still yield `differs`. Matching print Z is navigation only.

Only a retained standalone re-slice with verified alignment can join **Comparisons**. Check
the plate and mesh/placement, or editable parts and each required transformed part geometry
for modifiers. A uses the loaded source's reviewed job. B uses its own G-code digest and
estimates, drawn through the verified transform without inheriting A's model or preset identity.
The comparison key binds the source job, placement, engine, replay and evidence, not the export
directory. Registration doesn't open the pair. The inspector reads full move lists from the
matching `export.json` on disclosure. `export.extrusion` groups by layer and change kind;
each saved view requires an actual extrusion on every indicated side. Startup, end and
unpaired layers don't get inferred pins. Only the selected finding marks the rail. Back
restores the prior selection and view.

On macOS (Apple silicon) with Bambu Studio 02.09.02.62, repeat exports of a 20 mm cube for the H2D
(baseline and an override candidate) differed only in the random part UUID and creation date.
On the X1 Carbon 0.4 mm preset with supports enabled, the same Bambu Studio version
intermittently produced a different re-slice of `fixtures/overhang-tee.stl` rotated 25° about X,
20° about Y and 8° about Z. The placement check passed, but settings, toolpath and estimates
differed on one run. Later runs verified. `export_unverified` keeps the project and records
the failed checks in `export.json`.

Opening a project in the app is confirmed only through the replayed reset above. The app's "reversed
faces" warning on `fixtures/hollow-cube.stl` comes from the fixture: Bambu Studio's detector
(`detect_visible_backfaces` in `MeshDiagnostics.cpp`) casts rays at the bounding-box centre, and
diagonal rays that slip past the outer box's edges first hit the cavity's inward-facing walls. The
exported mesh has the STL's winding, a +1 determinant transform and no open or same-direction edges,
and a plain cube is not flagged. Archive entries carry a fixed valid date (1980-01-01), because Bambu
Studio copies the supplied thumbnails' entries unchanged.

**Artifact.** `files/print-review/slices/<sliceId>/` in the session workspace:

- `plate_1.gcode`: OrcaSlicer's output, unchanged.
- `statistics.json`: OrcaSlicer's `--export-statistics` output (summary, per-layer and per-object
  time, volume and weight, per feature). Bambu Studio toolpaths have `result.json` instead.
- `job.json`, schema `print-review/slice@1`: `sliceId`, `createdAt`, `engine` (`name`, `version`,
  `path`, `teamId`), `inputs` (`path`, `sha256`, `label`, `role`), `profiles` (`machine`, `process`,
  `filaments`, each `{name, inherits}`), `overrides` (snake_case keys, string values), `placement`
  (`modelToBed`, `bedToModel`), `gcode` (`file`, `sha256`, `bytes`), `durationMs`, `exitCode`, and on
  failure `log` (a file name in the folder whose first line gives the reason; `gcode` is then null).
  Additive fields, which readers may ignore and which are absent from older records: `engine.id`
  (`orca` or `bambu`; inspection falls back to `engine.name` when absent), `artifacts` (`[{kind, file, sha256, bytes}]`, raw
  engine outputs in the folder: `orca-statistics` for `statistics.json`, `bambu-result` for
  `result.json`, a file that does not match its hash is to be rejected), per-preset `vendor` and
  `sha256` (Orca's sorted expanded configuration entries or Studio's expanded preset file),
  Bambu Studio `settingId`, `chain` and `include`, `profiles.source`
  (`{format: "orca-opc" | "bambu-json", vendor, version}`) and `placement` `rotateZDeg`, `center`
  and, for tilted jobs, `rotateXDeg` and `rotateYDeg` or `faceNormal`. `encoding` is the part encoding
  version the toolpath input was written with (**Part encoding**). `placement.autoCenter: true`
  distinguishes printer centring from explicit XY. `inputs[].sourceKey` hashes the resolved path,
  source kind, commit and content digest. An exact source owns its pose. A unique other-source
  byte match sets `loadedAs` and `matchedBy: "content"` without switching pose or linking
  Section. Ambiguous copies and changed bytes at the recorded path don't match. Older jobs
  without a source key match by unique content hash and retain their
  resolved XY; matrix-only jobs recover rotations from the inverse of `bedToModel`.
  For Bambu Studio, a preset's `name` and `inherits` are both its system name. The record holds only
  these keys plus `schema`; anything else needs a contract change agreed with its readers first.

`statistics.json` (OrcaSlicer's own format, `version` 1) has `generator`, `units` (`s`, `mm`, `mm3`, `g`),
`summary` (`time`, `prepare_time`, `travel_time`, `travel_distance`, `layer_count`, `volume`, `weight`,
`filament_cost`, `filament_changes`, `filaments[]` with `id`, `length`, `volume`, `weight`, `cost` and
`model`/`support`/`prime_tower`/`flush` splits, and `features` keyed by feature name with `time`,
`volume`, `weight`), `layers[]` (`z`, `time`, `travel_time`, `volume`, `weight`, `features`) and
`objects[]` (`name`, `instance`, `volume`, `weight`, `support_volume`, `support_weight`). Feature names
match the G-code `;TYPE:` / `; FEATURE:` tags.

`fixtures/slices/mk4s-cube-10mm/` is a real toolpath in this layout (a 10 mm cube on a Prusa MK4S 0.4,
`0.20mm SPEED @MK4S 0.4`, `Generic PETG @Prusa MK4S`, rotated 30° at (100, 90)), for viewer and parser
tests. Its G-code timestamp line and `job.json` `sliceId`, `createdAt` and input path are replaced
with fixed values, and the hashes in `job.json` match the committed files.
`fixtures/slices/h2d-cube-10mm-bambu/` is the same cube sliced by Bambu Studio 02.09.02.62 on a
Bambu Lab H2D 0.4 (`0.20mm Standard @BBL H2D`, `Bambu PETG HF @BBL H2D 0.4 nozzle`, High Temp Plate,
right nozzle, `wall_loops` 3, rotated 30° at (160, 160)), with `result.json`; its `sliceId`,
`createdAt`, `durationMs` and input path are fixed values (Bambu Studio's G-code has no timestamp).

`place` selects an existing id or adds a request without requiring a printer. An automatic centre
previews at the origin or the last automatic bed centre. Both runners resolve it on the chosen
printer. `slice` snapshots the choices before dispatch and inherits only the one matching the
source actually read. An explicit `placement` replaces the entire request (`{}` for upright).

Placement matrices are flat arrays of 16 numbers: 4×4, row-major, for column vectors in millimetres.
A bed point (G-code XY plus the extruder offset, with the layer Z) maps to the STL as
`bedToModel · [x y z 1]ᵀ`. The model's bounding-box
centre moves to `placement.center` (default the centre of the printer's `printable_area` bounds).
`slice` applies right-handed rotations in degrees around fixed X, Y and Z in that order, or
turns a nonzero outward `faceNormal` to -Z by the shortest rotation (about X for +Z), then
applies `rotateZDeg`. It drops the lowest rotated mesh vertex to Z 0. Both engines check the
transformed mesh against the printable polygon and build height, including edges spanning
concave notches. This checks the model, not generated supports, skirts, separate exclusion zones
or tool-specific clearances. Slicer auto-orientation is not used: the runner needs a reproducible
pose before slicing and does not read a verified replacement transform. The transform is rigid and
`bedToModel · modelToBed` is the identity (to floating-point rounding).

### Settings and comparison

`inspect_settings` and `compare_slices` (`lib/evidence.mjs`) read toolpath artifacts through
`readSliceFolder`, so the G-code must match the `job.json` sha256 when recorded and a failed job gives `slice_failed`.

- **Effective settings** come from the config block the slicer writes into its G-code
  (`; CONFIG_BLOCK_START`/`END` for OrcaSlicer and Bambu Studio, `; prusaslicer_config` for PrusaSlicer).
  `lib/settings.mjs` keeps each raw value and adds a type (number, percent, bool, enum, text, empty, or a
  per-tool list), and a unit for the curated important keys. Requested values are `job.json` `profiles`
  and `overrides`. Presets are checked against `*_settings_id` and `inherits_group` (process, filaments,
  printer).
- **Raw engine outputs** are named in `job.json` `artifacts`: `[{kind, file, sha256, bytes}]`, where
  `kind` is `orca-statistics` (`statistics.json`) or `bambu-result` (Bambu Studio's `result.json`). Each
  is read only if its hash matches; otherwise `slice_mismatch`. A job without `artifacts` (written before
  they existed) may still have `statistics.json`, which is bound to the hash it has when read. `engine.id`
  (`orca` or `bambu`) is optional; without it the engine is inferred from `engine.name`. These fields are
  additive to `print-review/slice@1`.
- **Metrics** are normalized at this boundary, and each value names its source. `estimatedPrintS`
  is the slicer's estimate, `sliceRunMs` is elapsed slicing time and `measuredPrintS` is
  unavailable. Totals come from
  `statistics.json`, then `result.json`, then the G-code header, and extrusion and travel are counted
  from the G-code moves. OrcaSlicer's per-filament model/support/prime tower/flush splits are used as
  reported. Bambu's `main_used_g` and `total_used_g` are kept as reported, and their difference isn't
  labelled waste. Bambu Studio's header labels its filament volume `[cm^3]` but writes mm³, so its unit
  is taken only when it equals filament length × cross-section (within 2%); otherwise the volume is
  unavailable. Anything no output reports, such as a waste total, is null with a reason. A comparison of values from different sources is unavailable, and a zero baseline has no
  percentage. Across slicers, a slot with the same preset name and material can compare the two
  G-code header weights (`materials[].headerWeightG`). This uses the recorded slot IDs for sparse
  headers. It leaves the preset comparison and the engines' own higher-precision estimates intact.
  The saved inspector detail keeps only the slot, label, two weights, difference and source or reason.
- **Support.** Both tools return a `support` block. `settings` are the effective values (enabled, type,
  raft layers, interface layers, support and interface filament). `observation` compares them with
  the toolpath and says `consistent`, `none observed`, `present although off` or `unknown`; absence is
  described, not called a failure, because geometry or a raft can legitimately leave no support lines.
  For `support`, `support_interface` and `support_transition`, `observed` (moves, path, filament,
  volume, weight) is counted from the G-code with the extruding tool's own diameter and density and
  is unavailable, with a reason, when the config lacks either; `estimate` (time, volume, weight) is
  the engine's per-feature figure, available for OrcaSlicer (`statistics.json` features) and, for time
  only, Bambu Studio (`result.json` `feature_type_times`). The two are never added together, a zero
  is reported only when the engine lists no such feature and the toolpath has no such extrusion, and
  `total` sums the observed roles only. `volumeCrossCheck` compares the derived volume with the
  engine's. When multiple tools extrude, `byTool` gives tool, material and mass per role.
  `compare_slices` reports per-role deltas of the same fields (an estimate delta needs the same source on
  both sides) and, from `accounting`, `supportBaseWeightG` and `supportInterfaceWeightG` next to the
  existing `supportWeightG`, which in OrcaSlicer includes interface. The panel shows the observed weight
  per role for one toolpath and A/B/Δ for a comparison.
- **Raft and draft shield.** `auxiliary.roles` uses the same observed/estimate split for `raft`,
  `raft_or_support` and `draft_shield`. Both engines label raft as Support and Support interface.
  Starting below the first model extrusion, use its height and `raft_contact_distance` when present
  to find the contact interface. Trace down by extrusion height for `raft_layers`, not by layer
  index: independent support layers may interleave. Count the interface as raft, but with supports
  enabled keep indistinguishable base lines in `raft_or_support`, outside both identified amounts.
  If the stack cannot be established, keep the original labels and mark the split unavailable.
  With effective `draft_shield = enabled`, Skirt lines form the shield; `limited` uses `skirt_height`.
  Height alone never establishes a shield. Missing settings or unsplit slicer estimates are not
  inferred from requested overrides or from totals. The engine's combined features are labelled
  separately so they do not compare to support-only or ordinary skirt estimates.
- **Comparability.** A `pose comparison` takes precedence when the same model has a different
  orientation or position, even for matching G-code hashes. Otherwise the kind is `identical output`
  (same G-code hash), `controlled settings comparison`
  (same model hash, placement matrix, engine and version, presets, and preset hashes and source when
  recorded, with both G-code hashes verified), `preset comparison` (presets differ),
  `Geometry changed, settings controlled` or `uncontrolled`.
- **Design revisions.** `comparability.controlled` is for the same model. `designControlled` requires
  different model hashes, verified G-code, matching placement with inverse transforms, the same
  slicer and version, and printer, process and ordered filament presets checked against each job's
  G-code. Compare source and expanded preset hashes when recorded. Both jobs must agree on explicit
  overrides, local targets and settings (including inherited height), and every normalized key in
  complete config blocks, before hiding bookkeeping in the panel. Check local support evidence and
  each modifier's binding and pinned mask separately. `identical output` keeps precedence over the
  design verdict. Changed geometry never qualifies for override attribution.
- **Override effect.** `settings.effect` compares SHA-256 hashes of command lines, excluding comments,
  blank lines and surrounding whitespace. All commands count, including fan and speed changes. Requires
  controlled inputs, complete config blocks, toolpaths and matching overrides with at least one changed
  request. Otherwise the effect is unavailable. To isolate one setting's effect on this model,
  change only that setting between runs.
- **Layers.** `layers.firstMismatch` reports the first unequal or missing print Z or thickness
  (zero-based `index`, `baseline`, `candidate`; null side at the end of a print). No layers are
  paired in that case. Whole-print deltas remain available. For matching schedules `layers.all`
  includes B minus A path and filament in mm for each role present on either side. `changedAmounts`
  counts layers where totals or role amounts differ, even if changes cancel out. `firstChange`
  is the first such row or null. `changedLayers` also counts changes to paired slicer time estimates.
  Comparing two saved 100-layer OrcaSlicer jobs for a 20 mm box with different cavity sizes took
  32 ms median across seven runs after warm-up on an M1 Max with Node 22, including the 112,274-byte
  report write. Of 60 changed layers, 59 differed in amounts and one in estimated time alone.
- **Reports.** `files/print-review/reports/settings-<hash>.json` and `compare-<hash>.json` in the session
  workspace, schemas `print-review/settings-report@1` and `print-review/compare-report@1`. Each is
  named by a hash of the job.json and G-code hashes it was read from, and holds those hashes and the raw
  artifact hashes. Results returned to the agent are bounded (50 setting changes, 40 features, 16
  materials, the first amount change and up to 20 largest filament changes); the report has everything.

### Security model

- Each panel gets its own HTTP server on `127.0.0.1`, on an ephemeral port. The first URL path segment
  is a random per-instance token.
- A wrong token gets 404. A foreign `Host` gets 403. A POST with a foreign `Origin` gets 403.
- Only the page, its vendored scripts, meshes and toolpath layers registered by `open` or an action
  are served. Meshes are addressed by opaque random IDs, toolpath layers by index under the panel's token. There is no file-path or listing endpoint.
- `POST /ui` returns the action result as JSON. Errors carry a message and `code` only when they are
  coded canvas errors, otherwise "Bad request".
- Responses carry a strict Content-Security-Policy: `default-src 'none'`, with scripts from self
  plus one hashed import map. They also carry `no-store` and `nosniff`.
- Git is only read. Refs are validated, and paths must stay inside the checkout.
- Relative write targets (`screenshot` `saveTo` and `save_review` into the checkout) go through `resolveWriteTarget` in `lib/sources.mjs`: the
  nearest existing parent folder, and the target itself if it is a symlink, must resolve inside the
  checkout's realpath, so `..` and symlinked folders can't escape. Absolute `saveTo` paths stay allowed.
- Review files are written through a random, exclusively created temp file and renamed into place, and panel
  edits are queued with agent actions, so concurrent saves can't interleave. An unreadable saved review is
  kept aside (`.unreadable-<time>`) and reported as `restoreWarning`, not silently replaced.

## Practices applied

This summary is drawn from the Copilot SDK extension docs, the canvas authoring guidance, the Agent Plugins
1.0.0 schema and GitHub Actions hardening guidance.

**Layout and manifest**
- The extension lives at `com.github.copilot/extensions/print-review/`. `plugin.json` uses only the
  closed field set, has no component paths, and puts the logo under `extensions["com.github.copilot"]`.
- The skill is in `skills/print-review/SKILL.md`, with `name` and `description` front matter.

**Activation**
- `extension.json` uses `"schemaVersion": 1` and `"initialization": "module"`, so the canvas is listed
  while the process stays dormant until first open. The manifest has no `null`s and stays under 256 KiB.
- `extension.mjs` spreads the manifest entry and adds only `open`, `onClose` and action handlers.
- `open` is idempotent and safe to call again on rehydrate. `onClose` closes the instance server.

**Runtime**
- There is no stdout output: CI fails on `console.log`, `console.info` and `console.debug` in
  extension code.
- No package install is needed. Git operations are read-only. Slicer discovery, slicing and
  project export also invoke macOS utilities and the installed apps as described above.
- Errors are thrown as `CanvasError(code, message)`. Strict input schemas (`additionalProperties: false`)
  are validated by the runtime before dispatch.
- The page uses the host theme tokens with fallbacks, and sets `--status-bar-color`.

**CI**
- `.github/workflows/ci.yml` runs on pushes to `main` and on pull requests. It has `contents: read`
  permissions, cancels superseded PR runs and uses `persist-credentials: false`.
- Actions are locked with a workflow dependency lockfile, `.github/workflows/actions.lock`, generated by `gh actions-lock`
  (the `github/gh-actions-lock` gh extension). Never edit it by hand. The lockfile pins each action to a verified commit plus
  owner and repo IDs, and for onboarded workflows GitHub Actions runs the locked commit, not whatever the tag points to; a commit
  that isn't reachable from the locked tag is rejected at run time. `uses:` therefore stays on full version tags. Don't switch
  them to SHAs: `gh actions-lock` rewrites SHA refs back to tags. Re-run `gh actions-lock` whenever a workflow's `uses:` set changes,
  and use `--relock` only after reviewing upstream. Dependabot updates `github-actions` and regenerates the matching
  lockfile entries in the same PR.
- It runs a Node 22 and 24 matrix with no install step, and has no containers or services.

**Checks (`scripts/check-manifests.mjs`)**
- `plugin.json` against the Agent Plugins 1.0.0 schema rules. The rules are mirrored in the script, and
  the schema's sha256 is recorded there.
- `extension.json` fields, size and folder-to-canvas match, plus a `LICENSE` that matches
  `MIT`. The marketplace license must agree with the plugin manifest.
- `SKILL.md` front matter.
- vendored three.js sha256 values against `vendor/three/README.md`.
- No home paths or session identifiers in tracked files.
- SPDX headers on first-party JavaScript.

## Current canvas checks and README captures

Check discovery against `extension.json` and the registered actions. Use `status` to distinguish
provider readiness from a connected renderer. Follow the [screenshot guide](screenshots.md)
for the pinned mascot, variant, installed-slicer presets, README captures, gallery preview and publication checks.

For a quick check with bundled fixtures, slice `tube.stl` upright at 0.2 mm on the Prusa MK4S
0.4 mm preset. Open layer index 29 with `syncSection: true` and check the 5.9 mm midpoint
and 6 mm hole. Unlink, step, hide and restore the cut, then relink. Only relinking should snap
it back to the layer. Orbit a cut coincident with a flat face and check it stays solid.

Preview and measure the hole with **Circle**. The whole rim should stay outlined as
you orbit and zoom. Attach two notes, collapse the measurement, then filter for notes.
Check that both notes count as matches, the group stays closed and the pins stay visible.
Select a pin and use Back to check the group opens and closes with the saved views.

Compare two versions with different custom colors, then reverse their order. In Flip,
Overlay and Side by side the letters should swap, while each model keeps its color.
Give both models the same color and check the names, **Volumes** rows and **Exit**.

## Historical canvas results

These M0 and M1 runs record older builds, not the current action count, controls or author labels.

Run on CLI 1.0.119 with Node 22. The fixtures are small synthetic STLs and a hand-written diff report, kept in the session workspace.

| # | Check | Result |
|---|---|---|
| 1 | `copilot plugin install <path to a clean export of the repo>` | Pass. Installed 1 skill and the extension. `copilot plugin list` shows `print-review` 0.1.0, enabled. The CLI warns that direct installs will later need `plugin@marketplace`. |
| 2 | User-scope install from the repo-folder URL (`.../tree/<branch>/com.github.copilot/extensions/print-review`) | Pass. Loads as `user:print-review`. |
| 3 | `Status: dormant` before the first open (both installs) | Pass |
| 4 | Discovery listed the five M0 actions with their schemas | Pass |
| 5 | Invalid open input is rejected before `open` runs (`canvas_input_invalid`) | Pass |
| 6 | Open with `files`, `checkout` and `title` returns a loopback URL | Pass. Status "1 layer". The process starts on the first open. |
| 7 | `status` reports layers, bounds and sha256 | Pass |
| 8 | `load` of a non-STL file is rejected | Pass (`path_invalid`) |
| 9 | `load` with `replace: false` adds an ASCII STL | Pass (format ascii, 12 triangles) |
| 10 | `diff` with `diffDir` quotes the report status verbatim; input hashes are checked | Pass. Both hashes match; added material is shown. |
| 11 | `diff` with baseline and candidate but no report gives a visual overlay | Pass |
| 12 | `section` at a height | Pass. A 40 × 1.2 mm wall gives an 82.4 mm outline, which matches the analytic value. |
| 13 | `section` with conflicting inputs is rejected by the schema | Pass |
| 14 | `screenshot` with no attached view | Pass (`view_not_attached`) |
| 15 | `screenshot` with an attached view, saved into the checkout | Pass. 1280 × 720 PNG. |
| 16 | Re-open with the same `instanceId` keeps the scene | Pass |
| 17 | Loopback server: page and assets 200, wrong token 404 | Pass |
| 18 | Reserved verb `canvas.open` is rejected | Pass |
| 19 | Extension reload re-runs `open` with the stored input (rehydrate) | Pass. Since 0.2.0 the latest `load`/`diff` state is restored from the scene record. |
| 20 | Both installs present: an unqualified `canvasId` is ambiguous | Expected. Pass `extensionId`, or keep only one install. |

### M1 measurement checklist

Run on CLI 1.0.119 against the installed plugin, with the acceptance model (a two-fan front plate,
29,404 triangles, ASCII, 178 × 263 × 84.7 mm; not committed).

| # | Check | Result |
|---|---|---|
| 1 | Discovery listed the nine M1 actions including `measure`, `annotate`, `list_findings`, `save_review` | Pass, after the process restarted on the new install |
| 2 | `measure` `min_wall` (ray) | Pass. 1.534 mm at [-0.529, 4.0008, 0.5], 0.5 mm print height: the bridge between the two fan openings. 62,917 rays, under a second. The exact bridge width from the section polygons is 1.500 mm from 0 to 3 mm height. A chamfer then narrows it to about 0.63 mm just below 4 mm, which the default 30° filter excludes. `method: "sections"` with `maxOpposingAngleDeg: 60` finds it (0.671 mm at 3.95 mm). The default run's `taperWarnings` list it at 0.716 mm (z 3.9, 41°), and the `section` action at 3.95 mm lists it at 0.671 mm. They also list feather-edge slivers where a shallow ramp meets a wall near y -100.5 (0.011 to 0.96 mm, z 10.1 to 10.7, 54.5°). With the warnings sweep, the default run takes about 5 seconds. |
| 3 | `section` at 0.5 mm height with measurements | Pass. 1 outer loop and 6 holes; fan openings ⌀100.49 and ⌀96.49, four ⌀5.70 screw holes; minimum in-plane wall 1.5075 mm at the same bridge, which agrees with check 2. |
| 4 | `annotate` a finding on the measurement | Pass. The pin is placed at the measurement anchor. |
| 5 | `screenshot` from `top` with overlays | Pass. At 0.5 mm the view shows the sampled min-wall marker, the direct 1.500 mm width and the finding, with stacked labels. At 3.95 mm the view shows the 60° section width (0.671 mm); the default 30° section there reports 18.86 mm and excludes 675 samples. |
| 6 | Former Extents button and Distance tool (two clicks on the cut face) | Pass. Picks on the cut face land on the section plane. Current panel entries use `createdBy: user`. |
| 7 | Extension reload, then `load` of the same model | Pass. The review is restored from the session workspace (2 measurements, 1 annotation). |
| 8 | `measure` `clear` with `ids` | Pass. Removed only the listed measurements. |
