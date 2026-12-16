// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { finding, ruleResult } from "../analysis.mjs";
import { settingLabel } from "../catalogue.mjs";
import { EXTRUDE } from "../gcode.mjs";

export function replayIdentity(report, key, transform) {
    // The reviewed job binds the source, placement, modifier and presets. A project
    // filename or archive hash would change on retry (Studio regenerates UUIDs).
    return createHash("sha256").update(JSON.stringify([key, report.slice, transform, report.engine,
        report.roundTrip.gcode.sha256, report.roundTrip.metrics, report.checks, report.differences])).digest("hex");
}

const fields = ["extrusion", "travel", "annotations", "progress"];

// Keep the complete move lists in export.json, not in every scene update and camera checkpoint.
export async function replayRows(workspace, c, field) {
    if (!fields.includes(field) || c?.detail?.origin !== "re-slice" || !/^files\/print-review\/projects\/[\w-]+\/export\.json$/.test(c.report)) {
        throw new CanvasError("not_found", "Re-slice comparison unavailable");
    }
    const report = JSON.parse(await readFile(path.join(workspace, c.report), "utf8"));
    if (replayIdentity(report, c.a, c.detail.transform) !== c.detail.inputHash) {
        throw new CanvasError("slice_mismatch", "The export report has changed");
    }
    return report.differences.standalone[field];
}

export function replayDetail(report, inputHash, transform) {
    const stage = report.differences.standalone;
    const { settings, estimates, status, reasons, schedule } = stage;
    const counts = Object.fromEntries(fields.map((key) => [key, stage[key].length]));
    const differences = { status, reasons, schedule, counts };
    const resets = report.checks.find((c) => c.resets)?.resets ?? [];
    const name = (key) => key === "different_settings_to_system" ? "Preset edit marker"
        : key === "default_wipe_tower_pos" ? "Wipe tower position" : settingLabel(key);
    const changes = settings.map(({ key, reviewed, roundTrip }) => ({
        key, a: reviewed, b: roundTrip, label: name(key),
    }));
    return { origin: "re-slice", inputHash, transform, reviewedJob: report.slice.jobSha256, differences, changes, settingCount: changes.length, totals: estimates,
        resets: resets.map((r) => ({ ...r, label: name(r.key) })) };
}

function witness(t, row) {
    if (row?.layer == null || t.offsetsDiffer) return null;
    const move = t.moveAtLine(row.line);
    if (move === null || t.tp.kind[move] !== EXTRUDE || t.tp.layerOf(move) !== row.layer) return null;
    const { from, to } = t.describeMove(move);
    return { at: from.map((v, k) => (v + to[k]) / 2), layer: row.layer, move, line: row.line };
}

const labels = { amount: "Deposit differs", path: "Path differs", tool: "Tool differs", added: "Extra pass", missing: "Missing pass" };

export function replayFindings(c, a, b, extrusion) {
    const { differences, inputHash } = c.detail;
    const rule = ruleResult({ rule: "export.extrusion", version: 1, category: "process risk", inputHash,
        scope: "Standalone re-slice", method: "Resolved extrusion moves" });
    // One location per affected layer and kind; keep every move in the comparison.
    const groups = new Map();
    for (const row of differences.schedule ? [] : extrusion) {
        const sides = { a: witness(a, row.a), b: witness(b, row.b) };
        if ((!sides.a && !sides.b) || (row.a && !sides.a) || (row.b && !sides.b)) continue;
        const { layer, at } = sides.b ?? sides.a;
        const key = `${layer}:${row.change}`;
        if (!groups.has(key)) groups.set(key, { sides, layer, at, change: row.change, count: 0 });
        groups.get(key).count++;
    }
    for (const [region, { sides, layer, at, change, count }] of groups) {
        const side = sides.a && sides.b ? "A and B" : sides.a ? "A only" : "B only";
        finding(rule, { text: `${labels[change]} · layer ${layer + 1} · ${side}`, severity: "medium", featureKey: "replay", region,
            location: { layer, layerRange: [layer, layer], at, sides }, observed: { change, count } });
    }
    return { rules: [rule], comparisonId: c.id };
}
