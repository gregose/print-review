<h1 align="center"><img src="assets/social-preview.png" alt="print-review: Collaborate with Copilot agents to review 3D models and optimize how they print. Inspect, Orient, Slice, Compare, Export." width="100%"></h1>

<p align="center">
  <a href="https://github.com/gregose/print-review/actions/workflows/ci.yml"><img src="https://github.com/gregose/print-review/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI on main"></a>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/plugin-v0.4.0-1675B8" alt="Plugin v0.4.0"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-25796A" alt="MIT license"></a>
</p>

**[Install print-review](#quick-start)** to review an STL with your agent in a shared GitHub Copilot canvas. Pin a question in **Review**, follow a reply into **Inspect** to check a measurement or compare toolpaths, then go back to the same discussion and draft.

While you inspect the part, your agent can try settings and orientations without moving your view or filling the catalogue with trial jobs. Ask it to share just the comparison that matters.

> Try tilting the model −45° about X in the background. Which orientation uses less support? Share the upright and tilted toolpaths side by side.

![Upright and tilted Copilot toolpaths through layer 61 at 12.2 mm. Inspect shows 0.33 g of green tree supports upright versus 0.45 g tilted, and print estimates of 13m 18s versus 13m 37s.](docs/images/toolpath-comparison.png)

**Print it upright.** For this model and setup, the upright toolpath uses **0.12 g less support** and cuts **19 seconds** from OrcaSlicer's time estimate.

## Quick start

Install the plugin from the Copilot CLI, then use it in the GitHub Copilot app or CLI with canvas support.

```bash
copilot plugin marketplace add gregose/print-review
copilot plugin install print-review@gregose
```

Start with an STL in your project:

> Open `my-model.stl` in print-review. Show it from the front and pin its overall dimensions.

You can measure models and explore saved G-code without a slicer. To slice on macOS, install [Bambu Studio](https://bambulab.com/en/download/studio) or [OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer/releases). The plugin finds the app and its presets.

<details>
<summary>Update an existing installation</summary>

```bash
copilot plugin marketplace update gregose
copilot plugin update print-review@gregose
```

Reload extensions in any open session, or resume the session, to use the updated plugin.

</details>

## Example prompts

Try these with the [Copilot mascot STL](https://github.com/martinwoodward/octoprints/blob/d5c2b0d7807463a1a559c8f97f907ceaaf3426fe/models/copilot/copilot.stl) by Martin Woodward. The export screenshot shows Bambu Studio toolpaths; the other toolpath screenshots use OrcaSlicer 2.5.3. The model and derived screenshots are [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/). See [credits and changes](THIRD_PARTY_NOTICES.md#readme-example-screenshots) and [how to reproduce these views](docs/screenshots.md).

### Inspect

Open an STL from a file or a Git revision. Measure holes, walls, angles, distances and clearances, or cut a section to look inside.

**Review** holds the discussion. **Inspect** opens the comparison, toolpath or version on screen. A model opens in Inspect unless a specific discussion is selected. From a discussion, **Back to #** restores your working view and draft.

Use the **Model**, **Slice profiles** and **Comparisons** tabs in **Inspect** to browse without moving the view. In **Comparisons**, choose **Compare…** to pair two prepared versions or toolpaths. Pick A and B in order. **Open comparison** reuses an existing pair; **Add comparison** saves a new one.

Use **View → Translucent** to see recesses and passages through the outer wall. Open a version's swatch in **Model** and pick a color, enter `#RRGGBB`, or choose **Auto**. Each choice saves immediately and follows that version across placements.

Choose **Measure → Distance**, **Angle**, **Circle** or **Thickness**. Pick again to repeat with the same Snap setting. In a comparison, choose the named side to open its source model. **Back to pair** restores the comparison, then **Back to #** restores the discussion. Use **Attach** in a reply to reference the numbered measurement. On a narrow panel, expand the question at the bottom to write.

Select a number in the viewport or an item in **Review** to return to its camera, section, layer, models and comparison. **Previous view** restores the view and selection you left. Edits and model colors stay put.

Select a measurement to highlight its points and edges, or the full rim of a circle. Use the pin on its label to attach a note without leaving the close-up. In **Review**, open the measurement to see its details and linked notes. The eye controls visibility on the model.

If **Auto** snaps both Distance picks to one edge, check the two marked endpoints. **Keep** records the distance along the edge. **Pick again** starts a new pair without moving the view.

**Review** opens conversations on their original numbers, including notes on measurements and findings with replies. The tab counts open conversations. Under **Checks**, expand a result to see its scope, exclusions and numbered observations. Select a number to inspect its saved view. **Retry** reruns an interrupted check on the same input when available.

Use **Review → All items** to search by number or text across measurements, notes, findings and resolved discussions. **Filter** combines Subject, source, rule, kind, status and minimum severity. **Subject** is what was reviewed: a Version, a Toolpath, a Geometry comparison or a Toolpath comparison. A comparison's items stay with the pair, apart from those on either side. **Source** narrows the list to what you or an agent added, or to automated checks as a whole or one family such as Unsupported extrusion. **Kind** includes measurements. Open a feature to see the checks that found the same missing material. **Hide all** and **Show all** control the markup independently of the list.

Mark a note **Needs decision** to ask a question with named options and related evidence. **Review → All items → Filter → Needs decision** shows unanswered open questions.

Use **Reply** to discuss the question. To pick a Version or Toolpath, select **Choose…**, pick by name, add an optional condition and select **Post choice**. You can inspect evidence and come back before posting. **Change choice…** lets you change or withdraw your choice; the earlier entries stay in the discussion. Resolving the question changes its status, not your choice.

**Mesh integrity** checks for open borders and flipped faces when you load an STL, then checks for intersections and nested shells in the background. **Geometry → Integrity** counts the findings. In **Review**, filter by the version's **Subject** and select a numbered row to frame the affected edges or faces. If a check stops, Geometry keeps the findings and offers **Retry**. If volume is unavailable, it shows why.

> Find open borders and flipped faces. Compare this version with the previous one and show which findings remain.

> Open `copilot.stl`. Measure across the earpieces and pin the overall dimensions. Slice it upright in OrcaSlicer for the Prusa MK4S with a 0.4 mm nozzle and 0.2 mm layers. Show just layer 58 and link the Z section so I can see the walls and infill.

![An 18.22 mm span across the earpieces and colored paths on the linked section. Layer 58 ends at Print Z 11.6 mm; Cut Z is 11.5 mm. Review shows both measurements.](docs/images/model-measurement.png)

The mascot measures **18.22 × 15.60 × 14.42 mm**. The rail shows where layer 58 **ends** (11.6 mm). The linked section cuts at its **midpoint** (11.5 mm), so you can check how the paths follow the model.

**Fit** frames the part. **View → Fit whole plate** includes the prime tower and other paths. Click a path to read its G-code line, role, filament and speed. Use the **Role** or **Filament** key to change visibility, including **Travel**. In **Inspect**, open a toolpath's **By line type** for reported times and material use.

Drag either grip or select its value and enter a layer number starting at 1 or a height such as `10 mm`. When the grips meet, drag up to raise the current layer or down to show more layers below it. Select a **Print Z** value in a comparison's **Support interface** table to jump to that height.

**Section** turns the cut on or off. Drag the orange ring at a visible corner in the direction of the chevrons, use the slider or enter a position in mm. Arrow keys on the slider take finer steps as you zoom in.

With a matching placed toolpath visible, the layer rail moves the linked Z cut. Press the chain button beside Z to move the cut independently. Press it again to follow the layer. Turning the cut off preserves that choice. X and Y cuts always use the STL axes.

### Orient

> Keep `copilot.stl` upright and add a second placement tilted −45° about X. Show me which parts touch the bed.

Ask your agent to prepare orientations. Under **Inspect → Model**, expand a version to see each placement and its matching toolpaths. Expanding a version leaves the view alone. Select a placement to see the model without paths, even before slicing. Showing a saved toolpath recalls its placement; hiding its paths leaves the part in place.

### Slice

Ask your agent to find compatible printer, nozzle, process and filament presets. Adjust walls, infill and supports, including the interface layers between the supports and the part.

Print review lists the active OrcaSlicer account's local filaments alongside factory presets. When signed out, it uses the default local folder. Try changes on a toolpath first. A trial or a saved **Slice profile** leaves the filament in OrcaSlicer unchanged.

> Compare my Matte PLA preset with a trial at 1.03 flow ratio on this model. Check the effective values and whether the extrusion commands changed.

> Save 1.03 as a new OrcaSlicer filament named Matte PLA tuned. Re-slice without the override and show me the comparison.

> On my H2D with 0.4 mm nozzles and a Textured PEI Plate, try enabling pressure advance at K 0.027 for Standard only on my PETG preset. Keep both High Flow variants unchanged. Compare the commands before saving.

Your agent can read the local and inherited settings for each nozzle variant, try a patch in isolation and update the existing filament. It keeps the original as a backup, reloads the saved preset and checks the G-code from a fresh slice. The result separates values saved in the preset from those OrcaSlicer reported for the active nozzle. If OrcaSlicer is open, restart it to see the change. If a saved Slice profile refers to the earlier preset, refresh the profile before reusing it. Older toolpaths keep their original settings.

In an account folder, saving also queues the preset for OrcaCloud. The default folder stays local. OrcaSlicer handles uploads when you’re signed in with preset sync enabled.

**Queued** means the change is on disk. OrcaSlicer 2.5.4 can clear a pending update when it refreshes from the cloud at startup. Check the saved values on another synced device. If the update is missing, check the values in OrcaSlicer after the refresh and save the filament there again.

**Slice profiles** lists reusable setups for this session. Open a profile to see requested presets, filament assignments and overrides without changing the view. Open a toolpath for effective settings and emitted paths.

> Name this profile “Walls 2”. Use it to slice the smaller cavity upright, then compare the two toolpaths.

Each **Toolpath** keeps the version, placement, settings and any local modifier used to produce it. Follow **Model** to inspect the exact loaded revision or **Slice profile** to see its requested setup. On macOS, **Source → Show in Finder** selects the local STL used for the model. Reusing a profile carries over the slicer, printer and nozzle, process, filament order and global overrides. It leaves the placement and local changes with the toolpath.

> Slice upright in OrcaSlicer for a Prusa MK4S 0.4 mm with 0.20mm SPEED, Generic PLA and automatic tree supports with no interface layers. Try the tilt as a trial with the same settings. Compare support and time, then share the pair through 12.2 mm.

In the opening example, the G-code accounts for **0.33 g of support upright** and **0.45 g tilted** across all layers. OrcaSlicer's total filament estimates are 1.46 g and 1.62 g respectively, including support. Only the tilted job continues past layer 72. Inspect individual moves or compare support, interface, transition, raft and draft shield paths. A base shared by raft and support counts once, in its own category.

**Support interface** checks which filament reached each face, how many layers the slicer placed there and how much of the face they cover. A tool change can switch nozzles without changing the filament in either nozzle. Compare the two counts separately, alongside print time and length and weight per filament.

Open the toolpath's **Slice profile** to check the slot, preset, nozzle and assigned roles. In the toolpath, select **Tool changes** to step through the switch layers. **Filament estimates** shows metres and grams for each slot, followed by the amounts the slicer reports for the model, support, prime tower, flush and purge. Hover for exact values.

In a job or comparison, **Estimates** shows print time, filament mass and length. **Support material** gives the breakdown from G-code. Expand **Filament estimates** to compare slots. The difference is B minus A. For the tee below, going from Studio to OrcaSlicer uses 0.02 g less PETG and 0.08 g less PLA in the slicers' estimates. **Different time sources** keeps both estimates without calculating a time saving.

**Role** shows the slots that printed each line type. Hover over a role name to see each slot's contribution. **Filament** filters paths by slot, even when slots share a nozzle. Both filters stay active until you choose **Show all**. **Inspect** shows estimates per slot.

In **Review → All items → Filter**, choose the toolpath under **Subject** and **Support interface** under **Source**. Select a finding to see the passes at the contact face. **Previous view** restores the previous layer and filters.

> Slice `fixtures/overhang-tee.stl` on an H2D with PETG for the model and support base and PLA for two interface layers. Use a zero top gap. Compare the actual layers, contact area and filament estimates in Bambu Studio and OrcaSlicer.

On the [measured toolpaths](docs/development.md#support-interface), Studio placed two PLA interface layers and OrcaSlicer placed one. **Inspect → Support interface** shows where the G-code differs. Select **9.8 mm** to see the extra Studio interface layer, then **10.0 mm** to see the contact layer both jobs print. Expand **Path and filament by role** to check the actual lengths at either height.

**Feature survival** shows which features made it into a placed toolpath. Select the toolpath to see the finding count below **Layers**. In **Review**, filter by the toolpath's **Subject** and choose a numbered row to isolate an affected layer. The dashed outline follows the model at the cut; the solid outline follows the planned extrusion width. Scrub the marked range to follow a wall, gap, hole, pin, boss, rib, roof, floor or raised detail through the print.

> Slice `fixtures/wall-ladder.stl` twice, changing only the wall generator from Classic to Arachne. Show the thinnest wall at layer 26 and compare its model and planned widths.

On the [measured pair](docs/development.md#feature-survival), Classic omitted the 0.20 and 0.40 mm walls over 40 layers. Arachne restored both with 0.383 mm lines. The comparison shows **2 resolved** and **1 new**: the 0.20 mm wall is now wider than the model.

**Unsupported extrusion** lists planned extrusion with no planned plastic beneath it. Each numbered row in **Review** gives the span length, what each end rests on and the nearest support. Select a row to see the span at its layer. Planned bridges are counted, not listed.

> Slice `fixtures/overhang-tee.stl` in OrcaSlicer for a Bambu Lab H2D 0.4 mm with 0.20mm Standard, Bambu PETG HF and no supports, then with normal supports. Show the unsupported extrusion on the flat overhang.

Without supports, OrcaSlicer plans a 28.3 mm overhang wall over air and two 3.7 mm unanchored bridge ends. Normal and tree supports leave none. The [measured jobs](docs/development.md#unsupported-extrusion-measurements) cover a flat beam over an 8.4 mm recess, a corbelled arch that replaces it and a 7× scaled Copilot.

Toolpaths of a revised design compare by print height: a finding is **resolved** when the revision plans beads over its path, and **unverified** when its region is gone.

### Compare

> Overlay `copilot-earpiece.stl` on `copilot.stl`. Use my diff report to highlight the added material. Pin a question on the wider earpiece so I can choose between Original and Extended.

![Review question 35 beside the teal original and violet earpiece extension. A reply asks for the width. The agent links Compare shapes and Show width, with Reply and Choose available.](docs/images/geometry-comparison.png)

**The extension takes the width from 18.22 to 20.22 mm.** Both [example models](docs/screenshots.md#prepare-the-model-and-the-comparison) have intersecting faces, so **Overlay** uses the [report's added material](docs/development.md#diff-report-format) rather than a calculated solid difference.

In question **#35**, open **Compare shapes** to see the versions side by side or **Show width** to inspect measurement **#36**. **Back to #35** restores your draft. The question stays unanswered until you post a choice.

**A** and **B** indicate comparison order. Each version keeps its color in **Flip**, **Overlay** and **Side by side**, even when you reverse the pair. Change it with the swatch beside the version in **Model**. In **Flip**, choose a version or press **Space** to switch.

For two closed solids, **Overlay** calculates the material in each version from the original STL coordinates, regardless of print placement. In **Volumes**, compare each version's **Total** with the material **Only here**. **Both** is shared material, shown in ice blue. You can see an enclosed feature through its shell. Stripes show separate regions lined up at different depths. Cut a **Section** to see where each region ends.

For toolpaths, different orientations open side by side on level beds; other toolpath comparisons open in Flip. One rail follows the taller print and marks the shorter one finished above its top. Toolpath Overlay shows matching paths in grey, comparing bed coordinates across the displayed layer window. Drag the lower handle to narrow it from a maximum of 200 layers below the current one.

**Comparisons** names both sides in order. Job names use distinguishing requests, such as **Walls 2 → Walls 4**, or the names you supplied. Select either toolpath to inspect it without switching sides in **Flip**. The letter beside the job name identifies the side you're inspecting. Follow **Slice profile**, then use **Back** beside the tabs to return to the job and **Back** again for the comparison. Select a tab to go straight to its list. **Exit** in the viewer closes the comparison.

Open the row to see A and B for each part: **Model**, **Placement**, **Slice profile** and any **Local modifier**. A part both sides share shows once. A changed part lists what changed inside it, such as **Walls** 2 and 4, or the full printer, process and filament preset names. An **Unverified** row names any check that couldn't be verified. Hover over A or B for that side's source, preset, model hash and job.

Enter the first or next height from **Layers** on the rail with `mm`. The A/B rows show the paths each job prints. Expand **Path and filament by role** for each length and the B minus A difference. If the schedules differ, the inspector identifies the first mismatch. Browse by height and compare whole-print totals instead.

> Find the supported wall counts in Bambu Studio for my printer. Slice the same model in the same placement with the same presets, first with two walls and then with four. Check what the slicer recorded, whether the commands changed and how the time and filament estimates compare.

Check the available settings, units and ranges for the installed presets. An override can appear in the G-code settings without changing any commands for this model. If you change several settings, the comparison reports their combined effect.

### Slicing modifiers

> Keep the rest of the part at two walls. Try five walls from 4 to 8 mm, then try five just around this bolt seat. Compare both with the original at the same print height. Check for an extra internal wall and show the time and filament cost.

Ask for one height range, box, cylinder, sphere or STL mask per toolpath. A range can change layer height, wall count or sparse infill density. A volume can change walls or infill, enforce normal manual supports or block normal automatic supports.

> Use `masks/crown-mask.stl` to raise the infill in the head to 40%. Show the mask and paths on layer 45 with the section linked.

**Model → Regions** lists where local changes apply, once for the model and shared by all its versions. A box, cylinder, sphere or STL mask follows the model in every placement. A **Print Z** range is measured from the bed, so it stays at the same height whatever the placement. Select a Region to see it in the view, check its Print Z span on the selected placement or open the toolpaths that use it. Ask your agent to name it.

> Use the Print Z 5–10 mm Region on both the original and the smaller cavity, with three walls on one and four on the other.

An STL mask uses the model's own coordinates. It can hold several separate closed solids. A mask that is wholly inside out is turned outward, as both slicers do. Open, intersecting or nested masks are refused with the reason. The toolpath keeps a copy of the mask, so later changes to the file don't alter it.

After a slicer update, print-review checks each requested setting or support mask on the installed build with the selected presets. It compares a small test toolpath with a control. If the paths don't demonstrate the local change, the modifier stays **unverified** and the result explains why.

In **Model**, select a toolpath to compare its **Modifiers** with the global settings. Hover or focus the row to preview the target. Select it to keep it visible. Its eye hides the volume without closing the details. An explicit hide also suppresses previews until you show the target again.

Boxes, cylinders, spheres and STL masks appear as a glass shell with rings at print layers. The rings above the current layer are fainter. Short dashes mark the current layer's cut through the mask; long dashes trace hidden edges. Hover over the volume or its row to tint the part inside the mask and trace where the two meet. Dense masks show just the rings while you orbit.

The model keeps its own eye, color and **Solid** or **Translucent** setting. Use **Section** to expose the paths inside a solid model. Showing a modifier doesn't move the camera, either layer handle or the cut.

![A blue ellipsoid marks the crown mask above layer 45 at Print Z 9 mm and Cut Z 8.9 mm. Inspect shows a 14 × 12 × 7 mm mask over layers 41–72 with 15% global and 40% local infill.](docs/images/modifier-mask.png)

**Comparisons** shows the resulting paths without the target volume and reports measurements inside and outside the region. **Review** lists mismatches and incomplete checks. A selected finding still marks its affected layers on the rail.

### Export

> Slice the original upright in Bambu Studio for a Bambu Lab A1 with a 0.4 mm nozzle, 0.20mm Standard, Bambu PETG HF and High Temp Plate. Export the project and check what changes when Studio re-slices it.

Bambu Studio writes an editable `.3mf` and re-slices the project on its own. The plugin automatically checks the settings, placement, toolpaths and estimates against the reviewed toolpath without moving your view. Settings discovered only by a sample toolpath work for slicing but can't be saved as project overrides.

For a modifier, the checks also cover each part's shape, position, role, local settings and regional toolpaths. **Editable 3MF → Settings supported** means the installed presets passed a sample handoff. The chosen toolpath still needs its own verified export.

If verification fails, the project and `export.json` stay in the session. Your agent reports the failed checks and whether the re-slice changed where or how much material was deposited. A progress estimate or comment can change without changing extrusion. **Extrusion unchanged** doesn't make the project verified.

When the re-slice is available and its placement checks out, **Comparisons** lists the reviewed toolpath (A) and **Re-slice** (B). Select a numbered **Review** finding to see the affected pass. Flip to compare, then use **Previous view** to return to your view.

![Inspect shows that the A1 export failed verification even though standalone extrusion was unchanged. The two M201 commands differ on X and Y, and the print estimate drops from 16m 30s to 16m 25s.](docs/images/export-differences.png)

**This export failed verification.** Bambu Studio's command line capped X, Y and travel acceleration at 6,000 mm/s². Expand **M201 changed** to see the project's X and Y limits of 12,000 mm/s². The separate travel setting rose to 9,000 mm/s². The standalone re-slice shortened the estimate by five seconds without changing extrusion. **Failed checks** lists the checks that failed, and **Filament drying lists** shows the exact values Studio kept.

## Working with your agent

Explore the model while your agent works in the same 3D canvas. Ask it to capture a screenshot or pin a finding to a comparison. Measurements and notes share numbers, so “check finding 4” points you both to the same spot. Each comparison names its versions or toolpaths and can include a short summary.

Ask your agent to try several settings in the background and share only the comparison you want to inspect. Trial jobs and reports stay in the session, outside Inspect and Review. Sharing copies the chosen jobs into the catalogue and runs the usual checks without switching your view.

Choose **Note**, then pick a point or **Use current view**. Write the note and choose **Post note**. In **Review**, use **Reply** on a note or finding to continue on the same number without moving the view. Ask your agent in chat to read and reply to that number. **Resolve** and **Reopen** change its status separately.

Choose **Attach** in a reply to share the current view, a Version, a comparison or a numbered item's saved view. Open a link beneath a reply to inspect it. **Back to #1** returns to that discussion, including your working view and draft. The number matches the discussion. A changed or missing target stays named in the reply.

The session saves the scene, comparisons and toolpaths. In **Review → …**, **Save review to repo** writes numbered items with their replies, views, model colors and placements to a JSON file in the working tree. Models and toolpaths stay separate, and you choose when to commit. **Clear measurements** asks you to confirm the full count, including hidden and filtered measurements.

If you open an identical copy of a model, **Toolpaths** can recognize a unique match under **No matching placement**. The copy keeps its own placement. If the panel hasn't opened, ask your agent to reopen the same panel without replacing the scene.

## Requirements and support

The plugin checks the installed slicer's identity, command-line capabilities and profile format rather than requiring a particular release. These are the versions tested so far:

| Component | Required | Tested with |
|---|---|---|
| Bambu Studio | Signed app, supported CLI options and JSON vendor profiles; slicing and export use one model and one plate | 02.09.02.62 |
| OrcaSlicer | Signed app, supported CLI options and format-2 preset caches | 2.5.3, 2.5.4 |
| Slicing host | macOS with `sandbox-exec` and `codesign` | macOS on Apple silicon |
| Model review and toolpaths | Copilot with canvas support | Copilot app and CLI on macOS |

Slicers are found in `/Applications` or `~/Applications`. For another location, set `PRINT_REVIEW_BAMBUSTUDIO` or `PRINT_REVIEW_ORCASLICER` to the app path, or give that path to the agent. See the [agent guide](skills/print-review/SKILL.md) for supported inputs and file formats.

## More information

- [Agent guide](skills/print-review/SKILL.md): supported operations and examples.
- [Security](SECURITY.md): input handling, slicer isolation and their limits.
- [Development](docs/development.md): architecture and local development.
- [Changelog](CHANGELOG.md): release history.

## License

[MIT](LICENSE) for first-party code and documentation. The gallery preview, example screenshots, third-party components and upstream material in slicer-output fixtures retain their own licenses; see [third-party notices](THIRD_PARTY_NOTICES.md).

print-review is an independent project. It is not affiliated with or endorsed by Bambu Lab, OrcaSlicer or GitHub. Bambu Studio and OrcaSlicer are installed by you and are not bundled.
