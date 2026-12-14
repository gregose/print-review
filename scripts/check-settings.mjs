// SPDX-License-Identifier: MIT
// Opt-in macOS check through the same discovery, sandboxed slice and evidence actions as the agent.
// node --import ./test/support/register.mjs scripts/check-settings.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareSlices, inspectSettings } from "../com.github.copilot/extensions/print-review/lib/evidence.mjs";
import { listProfiles, slice } from "../com.github.copilot/extensions/print-review/lib/slicing.mjs";

const workspace = await mkdtemp(path.join(os.tmpdir(), "print-review-check-settings-"));
const ctx = { workspace, checkout: workspace };
const model = fileURLToPath(new URL("../fixtures/slices/mk4s-cube-10mm/cube-10mm.stl", import.meta.url));
try {
    for (const engine of ["orca", "bambu"]) {
        const profiles = { engine, machine: "Bambu Lab X1 Carbon 0.4 nozzle" };
        const catalog = await listProfiles({ ...profiles, type: "setting", limit: 500 });
        const available = catalog.settings.filter((s) => s.supported);
        const run = async (overrides) => {
            const job = await slice({ ...profiles, files: [model], overrides: { curr_bed_type: "Textured PEI Plate", ...overrides } }, ctx);
            const report = await inspectSettings({ sliceId: job.sliceId }, ctx);
            for (const key of Object.keys(overrides)) {
                const setting = available.find((s) => s.key === key);
                assert.ok(setting, `${engine}: ${key} not discovered`);
                const check = report.overrides.find((s) => s.key === key);
                assert.equal(check?.status, "match", `${engine}: ${JSON.stringify(check)}`);
            }
            return job.sliceId;
        };
        const baseline = await run({ ironing_type: "no ironing", ironing_flow: "10%" });
        const idle = await run({ ironing_type: "no ironing", ironing_flow: "17%" });
        const tuned = await run({
            layer_height: 0.16, wall_generator: "arachne", wall_loops: 3, top_shell_layers: 4,
            sparse_infill_density: "23%", sparse_infill_pattern: "gyroid", inner_wall_speed: 130, outer_wall_acceleration: 1800,
            fan_max_speed: 90, slow_down_for_layer_cooling: true, slow_down_layer_time: 9, seam_position: "back",
            bridge_speed: 45, overhang_2_4_speed: 28, brim_type: "outer_only", brim_width: 3, skirt_loops: 1,
            ironing_type: "top", ironing_pattern: engine === "orca" ? "rectilinear" : "zig-zag", ironing_spacing: 0.12,
            support_critical_regions_only: true, support_angle: 33, support_interface_not_for_body: false,
            enforce_support_layers: 1, support_remove_small_overhang: false, support_bottom_interface_spacing: 0.6,
            tree_support_tip_diameter: 0.9, ...(engine === "bambu" ? { top_z_overrides_xy_distance: true } : { bridge_line_width: "90%" }),
        });
        for (const [candidate, status] of [[idle, "commands unchanged"], [tuned, "commands changed"]]) {
            const result = await compareSlices({ baseline, candidate }, ctx);
            assert.equal(result.settings.effect.status, status, `${engine}: ${JSON.stringify(result.settings.effect)}`);
        }
        process.stdout.write(`${catalog.engine.label}: ${available.length} tunable settings (${available.filter((s) => s.source === "probe").length} verified beyond presets); requested values and command comparisons matched\n`);
    }
} finally {
    await rm(workspace, { recursive: true, force: true });
}
