// SPDX-License-Identifier: MIT
// Opt-in checks of support generation and support-material accounting against the installed OrcaSlicer and Bambu
// Studio (macOS). Not part of CI: it runs the real slicers on fixtures/overhang-tee.stl.
//
//   node --import ./test/support/register.mjs scripts/check-supports.mjs [--engine orca|bambu]
//
// For each engine (X1C 0.4, one filament, default presets): supports off, on with zero interface layers, and on
// with same-material interface layers; raft with and without supports, ordinary skirt and draft shield.
// Each slice is read back through inspect_settings (effective support
// settings, the toolpath's support roles, estimate kept apart from the G-code count) and the slices are compared
// through compare_slices (per-role deltas, off vs on and zero vs interface). Out-of-range typed values, and a
// support filament the job does not load, are refused before a slicer runs.

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compareSlices, inspectSettings } from "../com.github.copilot/extensions/print-review/lib/evidence.mjs";
import { slice } from "../com.github.copilot/extensions/print-review/lib/slicing.mjs";

const { values: opt } = parseArgs({ options: { engine: { type: "string" } } });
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
    const raft = await run("raft", withSupport({ enable_support: false, raft_layers: 2 }));
    const mixed = await run("raft with support", withSupport({ raft_layers: 2 }));
    const skirt = await run("skirt", withSupport({ enable_support: false, skirt_loops: 1, skirt_height: 2, draft_shield: "disabled" }));
    const shield = await run("draft shield", withSupport({ enable_support: false, skirt_loops: 1, skirt_height: 2, draft_shield: "enabled" }));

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
    const raftDelta = await compare(off, raft);
    const mixedDelta = await compare(raft, mixed);
    const shieldDelta = await compare(skirt, shield);
    const aux = (r) => r.settings.auxiliary.roles;
    check(`${raft.sliced.engine}: raft without supports`, s(raft).total.moves === 0 && s(raft).observation.status === "consistent"
        && raftDelta.support.total.observed.weightG.delta === 0 && raftDelta.auxiliary.roles.raft.observed.weightG.delta > 0
        && raftDelta.accounting.supportWeightG.status === "unavailable" && aux(raft).raft.estimate.weightG.value === null,
        `${aux(raft).raft.observed.filamentMm.value} mm raft; ${raft.settings.auxiliary.observation.raft}`);
    check(`${engine}: raft, common base and interleaved supports`, aux(mixed).raft.observed.moves > 0 && aux(mixed).raft_or_support.observed.moves > 0
        && mixedDelta.support.total.observed.weightG.delta > 0 && mixedDelta.support.roles.support.estimate.weightG.status === "unavailable"
        && mixedDelta.auxiliary.roles.raft_or_support.observed.weightG.delta > 0,
        `${aux(mixed).raft.observed.filamentMm.value} mm raft, ${aux(mixed).raft_or_support.observed.filamentMm.value} mm shared, ${s(mixed).total.filamentMm.value} mm support`);
    check(`${engine}: ordinary skirt vs draft shield`, !skirt.settings.mismatches.length && !shield.settings.mismatches.length
        && shieldDelta.roles.skirt.filamentMm.baseline > 0 && shieldDelta.roles.skirt.filamentMm.candidate === 0
        && aux(skirt).draft_shield.observed.moves === 0 && shieldDelta.auxiliary.roles.draft_shield.observed.weightG.delta > 0
        && aux(shield).draft_shield.estimate.weightG.value === null,
        `${aux(shield).draft_shield.observed.filamentMm.value} mm draft shield; ${shield.settings.auxiliary.observation.draftShield}`);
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
        await refused(`${engine}: a support interface filament the job does not load is refused`,
            () => slice({ engine, files: [model], machine: X1C, overrides: { enable_support: true, support_interface_filament: 2 } }, ctx), "invalid_input", "support_interface_filament");
    }
} finally {
    rmSync(work, { recursive: true, force: true });
}
const failed = results.filter((ok) => !ok).length;
process.stdout.write(`\n${results.length - failed}/${results.length} checks passed\n`);
process.exit(failed ? 1 : 0);
