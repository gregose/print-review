// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// The observation belongs to the input. Its number, visibility and disposition belong to Review.
export function ruleResult({ rule, version, inputHash, scope, method, tolerance, coverage, category = "defect" }) {
    return { rule, version, inputHash, scope, method, tolerance, coverage, category, status: "completed", findings: [] };
}

export function unavailable(result, status, reason) {
    Object.assign(result, { status, reason });
    if (!result.findings.length) result.category = "unavailable";
}

export function finding(result, { text, location, observed, region, severity = "high" }) {
    const key = hash([result.rule, result.version, result.scope, result.tolerance, region]);
    const id = `f-${hash([result.inputHash, key]).slice(0, 24)}`;
    result.findings.push({ id, key, text, severity, location, observed });
}

export function analysisSummary({ rules, solid }) {
    return {
        findings: rules.reduce((sum, r) => sum + r.findings.length, 0),
        incomplete: rules.filter((r) => r.status !== "completed").map(({ rule, status, reason }) => ({ rule, status, reason })),
        volumeReason: solid.reason,
    };
}

function overlaps(first, second) {
    const a = first.location.boundsMm, b = second.location.boundsMm;
    return !a || !b || a.min.every((x, k) => x <= b.max[k] && a.max[k] >= b.min[k]);
}

export function compareAnalysis(a, b, sameFrame) {
    const changes = { resolved: [], remaining: [], new: [], unverified: [], incomplete: [] };
    const left = new Map(a.rules.map((r) => [r.rule, r]));
    const right = new Map(b.rules.map((r) => [r.rule, r]));
    for (const rule of new Set([...left.keys(), ...right.keys()])) {
        const x = left.get(rule), y = right.get(rule);
        if (!sameFrame || x?.status !== "completed" || y?.status !== "completed" || x.version !== y.version ||
            JSON.stringify([x.scope, x.tolerance]) !== JSON.stringify([y.scope, y.tolerance])) {
            changes.incomplete.push(rule);
            for (const f of x?.findings ?? []) changes.unverified.push({ a: f.id });
            for (const f of y?.findings ?? []) changes.unverified.push({ b: f.id });
            continue;
        }
        const remaining = new Map(y.findings.map((f) => [f.key, f]));
        const missing = [];
        for (const f of x.findings) {
            if (!remaining.has(f.key)) missing.push(f);
            else {
                changes.remaining.push({ a: f.id, b: remaining.get(f.key).id });
                remaining.delete(f.key);
            }
        }
        // Overlapping, changed regions can split or merge. Don't claim a fix there.
        const added = [...remaining.values()];
        for (const f of missing) (added.some((g) => overlaps(f, g)) ? changes.unverified : changes.resolved).push({ a: f.id });
        for (const f of added) (missing.some((g) => overlaps(f, g)) ? changes.unverified : changes.new).push({ b: f.id });
    }
    return changes;
}
