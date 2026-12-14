// SPDX-License-Identifier: MIT
// Opt-in checks of support generation and support-material accounting against the installed OrcaSlicer and Bambu
// Studio (macOS). Not part of CI: it runs the real slicers on fixtures/overhang-tee.stl.
//
//   node --import ./test/support/register.mjs scripts/check-supports.mjs [--engine orca|bambu] [--skip-multi]
//
// For each engine (X1C 0.4, default presets): supports off, on with zero interface layers, and on with interface
// layers. Each slice is read back through inspect_settings (effective support settings, the toolpath's support
// roles, estimate kept apart from the G-code count) and the slices are compared through compare_slices (per-role
// deltas, off vs on and zero vs interface). Out-of-range typed values are refused before a slicer runs.
// OrcaSlicer also slices a two-filament H2D plate whose support interface uses the second filament, and the check
// confirms the toolpath attributes it to the second tool (a material switch, not a support interface by itself).

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compareSlices, inspectSettings } from "../com.github.copilot/extensions/print-review/lib/evidence.mjs";
import { slice } from "../com.github.copilot/extensions/print-review/lib/slicing.mjs";

const { values: opt } = parseArgs({ options: { engine: { type: "string" }, "skip-multi": { type: "boolean", default: false } } });
const model = fileURLToPath(new URL("../fixtures/overhang-tee.stl", import.meta.url));
const results = [];

function check(name, ok, detail = "") {
    results.push(ok);
    process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}\n`);
}

// The refusal must name the setting, so a refusal for some unrelated missing input can't pass.
async function refused(name, run, code, mention) {
    try {
        await run();
        check(name, false, "it was accepted");
    } catch (error) {
        check(name, error.code === code && error.message.includes(mention), `${error.code}: ${error.message}`);
    }
}

const work = mkdtempSync(path.join(os.tmpdir(), "print-review-check-supports-"));
const workspace = path.join(work, "workspace");
const ctx = { workspace, checkout: work };

const X1C = "Bambu Lab X1 Carbon 0.4 nozzle";
const moves = (report, role) => report.roles[role].observed.moves;
const grams = (report, role) => report.roles[role].observed.weightG.value;

async function engineChecks(engine) {
    const base = { engine, files: [model], machine: X1C, overrides: { curr_bed_type: "Textured PEI Plate" } };
    const withSupport = (extra) => ({ ...base, overrides: { ...base.overrides, enable_support: true, support_type: "normal(auto)", ...extra } });
    const run = async (name, job) => {
        const sliced = await slice(job, ctx);
        const settings = await inspectSettings({ sliceId: sliced.sliceId }, ctx);
        return { name, sliced, settings };
    };
    const off = await run("off", { ...base, overrides: { ...base.overrides, enable_support: false } });
    const zero = await run("zero interface", withSupport({ support_interface_top_layers: 0, support_interface_bottom_layers: 0 }));
    const faced = await run("interface", withSupport({ support_interface_top_layers: 2, support_interface_bottom_layers: 2 }));

    const s = (r) => r.settings.support;
    check(`${engine}: supports off`, moves(s(off), "support") === 0 && moves(s(off), "support_interface") === 0 && s(off).settings.enabled === false
        && s(off).observation.status === "consistent", `${off.sliced.layers} layers; ${s(off).observation.note}`);
    check(`${engine}: supports on, zero interface layers`, moves(s(zero), "support") > 0 && moves(s(zero), "support_interface") === 0
        && s(zero).settings.enabled === true && s(zero).settings.interfaceTopLayers === 0,
        `${moves(s(zero), "support")} support moves, ${grams(s(zero), "support")} g, effective top interface layers ${s(zero).settings.interfaceTopLayers}`);
    check(`${engine}: supports on, interface layers`, moves(s(faced), "support") > 0 && moves(s(faced), "support_interface") > 0
        && s(faced).settings.interfaceTopLayers === 2,
        `${moves(s(faced), "support")} support, ${moves(s(faced), "support_interface")} interface moves; ${grams(s(faced), "support_interface")} g interface`);
    check(`${engine}: support material is derived from the G-code, with the slicer's estimate kept apart`,
        s(faced).roles.support.observed.weightG.source.startsWith("derived from G-code") && s(faced).roles.support.estimate !== undefined
        && s(faced).total.moves === moves(s(faced), "support") + moves(s(faced), "support_interface") + moves(s(faced), "support_transition"),
        `estimate ${JSON.stringify(s(faced).roles.support.estimate.weightG)}`);

    const compare = (a, b) => compareSlices({ baseline: { sliceId: a.sliced.sliceId }, candidate: { sliceId: b.sliced.sliceId } }, ctx);
    const offOn = await compare(off, zero);
    const zeroFace = await compare(zero, faced);
    check(`${engine}: compare off vs on shows support added`, offOn.support.roles.support.observed.weightG.delta > 0 && offOn.support.roles.support.moves.baseline === 0,
        `support ${offOn.support.roles.support.observed.weightG.baseline} -> ${offOn.support.roles.support.observed.weightG.candidate} g`);
    check(`${engine}: compare zero vs interface shows interface added`, zeroFace.support.roles.support_interface.moves.baseline === 0
        && zeroFace.support.roles.support_interface.observed.weightG.delta > 0,
        `interface ${zeroFace.support.roles.support_interface.observed.weightG.baseline} -> ${zeroFace.support.roles.support_interface.observed.weightG.candidate} g; support ${zeroFace.support.roles.support.observed.weightG.delta} g`);
}

try {
    const engines = opt.engine ? [opt.engine] : ["orca", "bambu"];
    for (const engine of engines) {
        await engineChecks(engine);
        await refused(`${engine}: interface layers out of range are refused before slicing`,
            () => slice({ engine, files: [model], machine: X1C, overrides: { enable_support: true, support_interface_top_layers: -1 } }, ctx), "invalid_input", "support_interface_top_layers");
        await refused(`${engine}: a non-boolean enable_support is refused`,
            () => slice({ engine, files: [model], machine: X1C, overrides: { enable_support: "banana" } }, ctx), "invalid_input", "enable_support");
    }
    await refused("bambu: an unknown prime tower position key is refused", () => slice({ engine: "bambu", files: [model], machine: X1C, overrides: { wipe_tower_x: 50 } }, ctx), "invalid_input", "wipe_tower_x");

    if (!opt["skip-multi"] && engines.includes("orca")) {
        const sliced = await slice({
            engine: "orca", files: [model], machine: "Bambu Lab H2D 0.4 nozzle", filaments: ["Bambu PLA Basic @BBL H2D", "Bambu PETG HF @BBL H2D 0.4 nozzle"],
            overrides: { enable_support: true, support_type: "normal(auto)", support_interface_filament: 2, enable_prime_tower: true, wipe_tower_x: 100, wipe_tower_y: 250, curr_bed_type: "Textured PEI Plate" },
        }, ctx);
        const { support } = await inspectSettings({ sliceId: sliced.sliceId }, ctx);
        const tools = (role) => (support.roles[role].byTool ?? []).map((r) => r.tool);
        check("orca: two filaments, interface on the second", support.settings.interfaceFilament === 2 && moves(support, "support_interface") > 0
            && tools("support").join() === "0" && tools("support_interface").join() === "1",
            `support on tool ${tools("support")}, interface on tool ${tools("support_interface")} (${support.roles.support_interface.byTool?.[0]?.material}); the interface is a separate material only because the tool differs`);
        await refused("orca: a filament index beyond the loaded filaments is refused",
            () => slice({ engine: "orca", files: [model], machine: X1C, overrides: { enable_support: true, support_interface_filament: 2 } }, ctx), "invalid_input", "support_interface_filament");
    }
    await refused("bambu: two filaments are refused (single material for now)",
        () => slice({ engine: "bambu", files: [model], machine: "Bambu Lab H2D 0.4 nozzle", filaments: ["Bambu PLA Basic @BBL H2D", "Bambu PETG HF @BBL H2D 0.4 nozzle"] }, ctx), "invalid_input", "one filament");
} finally {
    rmSync(work, { recursive: true, force: true });
}
const failed = results.filter((ok) => !ok).length;
process.stdout.write(`\n${results.length - failed}/${results.length} checks passed\n`);
process.exit(failed ? 1 : 0);
