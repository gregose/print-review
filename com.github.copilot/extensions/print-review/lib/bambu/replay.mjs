// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { finding, ruleResult } from "../analysis.mjs";
import { settingLabel } from "../catalogue.mjs";
import { EXTRUDE } from "../gcode.mjs";
import { sameDryingValue } from "../settings.mjs";

export function replayIdentity(report, key, transform) {
    // The reviewed job binds the source, placement, modifier and presets. A project
    // filename or archive hash would change on retry (Studio regenerates UUIDs).
    return createHash("sha256").update(JSON.stringify([key, report.slice, transform, report.engine,
        report.roundTrip.gcode.sha256, report.roundTrip.metrics, report.checks, report.differences])).digest("hex");
}

const fields = ["extrusion", "travel", "annotations", "progress"];

async function replayReport(workspace, c) {
    if (c?.detail?.origin !== "re-slice" || !/^files\/print-review\/projects\/[\w-]+\/export\.json$/.test(c.report)) {
        throw new CanvasError("not_found", "Re-slice comparison unavailable");
    }
    const report = JSON.parse(await readFile(path.join(workspace, c.report), "utf8"));
    if (!report?.roundTrip?.gcode || !report.differences?.standalone || replayIdentity(report, c.a, c.detail.transform) !== c.detail.inputHash) {
        throw new CanvasError("slice_mismatch", "The export report has changed");
    }
    return report;
}

// Keep the complete move lists in export.json, not in every scene update and camera checkpoint.
export async function replayRows(workspace, c, field) {
    if (!fields.includes(field)) throw new CanvasError("not_found", "Re-slice comparison unavailable");
    return (await replayReport(workspace, c)).differences.standalone[field];
}

function verification(report) {
    const { verified, checks, roundTrip, differences } = report;
    const failed = (list) => list.filter((entry) => entry?.ok === false).map((entry) => entry.check);
    const project = failed(checks ?? []), standalone = failed(Array.isArray(roundTrip.checks) ? roundTrip.checks : []);
    const explained = Array.isArray(roundTrip.explained) ? roundTrip.explained : [];
    const drying = differences.standalone.settings.filter(({ key, reviewed, roundTrip: value }) =>
        sameDryingValue(key, reviewed, value) && explained.some((s) =>
            s?.key === key && s.reviewed === reviewed && s.roundTrip === value)).map((s) => s.key);
    const { travel = [] } = differences.standalone;
    const opcode = (move) => move?.text?.match(/^[GM]\d+\b/i)?.[0];
    const command = travel.length === 1 && opcode(travel[0].a) === opcode(travel[0].b) ? opcode(travel[0].a) : undefined;
    // The original replay key binds project checks but predates the saved verdict. Never upgrade a contradictory report.
    const passed = (list) => Array.isArray(list) && list.length && list.every((entry) => entry?.ok === true);
    const consistent = verified === false ? project.length || standalone.length
        : verified === true && passed(checks) && passed(roundTrip.checks);
    return {
        verified: consistent ? verified : null,
        project, standalone, drying, command,
        export: differences.export?.status, embedded: differences.embedded?.status,
    };
}

// Older scenes have only the standalone summary. Recover the verdict from the same report as the move rows.
export async function restoreVerification(workspace, c) {
    if (c.detail?.origin !== "re-slice" || (c.detail.verification && !c.detail.verification.unavailable)) return;
    try {
        c.detail = { ...c.detail, verification: verification(await replayReport(workspace, c)) };
    } catch (error) {
        if (!(error instanceof CanvasError || error instanceof SyntaxError || error.syscall)) throw error;
        const unavailable = error.code === "slice_mismatch" ? "Export report changed" : "Export report unavailable";
        c.detail = { ...c.detail, verification: { unavailable } };
    }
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
    return { origin: "re-slice", inputHash, transform, reviewedJob: report.slice.jobSha256, verification: verification(report), differences, changes, settingCount: changes.length, totals: estimates,
        resets: resets.map((r) => ({ ...r, label: name(r.key) })) };
}

function witness(t, row) {
    if (row?.layer == null) return null;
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
