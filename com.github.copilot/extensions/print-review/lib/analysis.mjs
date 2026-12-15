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

export function finding(result, { text, location, observed, region, featureKey, severity = "high" }) {
    const key = hash([result.rule, result.version, result.scope, result.tolerance, region]);
    const id = `f-${hash([result.inputHash, key]).slice(0, 24)}`;
    result.findings.push({ id, key, text, severity, location, observed, ...(featureKey && { featureKey }) });
}

export function analysisSummary({ rules, solid, inputHash, sliceKey }) {
    return {
        findings: rules.reduce((sum, r) => sum + r.findings.length, 0),
        incomplete: rules.filter((r) => r.status !== "completed").map(({ rule, status, reason }) => ({ rule, status, reason })),
        ...(solid && { volumeReason: solid.reason }),
        ...(sliceKey && { inputHash, coverage: rules[0].coverage }),
    };
}

function overlaps(first, second) {
    const x = first.location.heightRangeMm, y = second.location.heightRangeMm;
    if (x && y && (x[1] <= y[0] || y[1] <= x[0])) return false;
    const a = first.location.boundsMm, b = second.location.boundsMm;
    return !a || !b || a.min.every((x, k) => x <= b.max[k] && a.max[k] >= b.min[k]);
}

// Layer numbers and midpoints can change together. Match only one-to-one
// overlaps in the common print-height range, keeping splits/merges unverified.
function compareSpans(left, right, a, b, changes) {
    const covered = (f, slabs) => {
        const [lo, hi] = f.location.heightRangeMm;
        let end = lo;
        for (const [bottom, top] of slabs) {
            if (bottom > end) return false;
            end = Math.max(end, top);
            if (end >= hi) return true;
        }
        return false;
    };
    const pairs = new Map();
    for (const f of left) {
        const hits = right.filter((g) => overlaps(f, g));
        pairs.set(f, hits);
        for (const g of hits) {
            if (!pairs.has(g)) pairs.set(g, []);
            pairs.get(g).push(f);
        }
    }
    for (const f of left) {
        const hits = pairs.get(f);
        if (!hits.length && covered(f, b.slabs)) changes.resolved.push({ a: f.id });
        else if (hits.length === 1 && pairs.get(hits[0]).length === 1 && covered(f, b.slabs) && covered(hits[0], a.slabs)) {
            changes.remaining.push({ a: f.id, b: hits[0].id });
        } else changes.unverified.push({ a: f.id });
    }
    for (const g of right) {
        if (!pairs.has(g) && covered(g, a.slabs)) changes.new.push({ b: g.id });
        else if (!changes.remaining.some((pair) => pair.b === g.id)) changes.unverified.push({ b: g.id });
    }
}

export function compareAnalysis(a, b, sameFrame) {
    const changes = { resolved: [], remaining: [], new: [], unverified: [], incomplete: [] };
    const left = new Map(a.rules.map((r) => [r.rule, r]));
    const right = new Map(b.rules.map((r) => [r.rule, r]));
    for (const rule of new Set([...left.keys(), ...right.keys()])) {
        const x = left.get(rule), y = right.get(rule);
        // A control has no local rule. Its regional evidence comes from the matched A/B windows.
        if (rule === "slice.modifier" && !x?.findings.length && !y?.findings.length &&
            (!x || x.status === "completed") && (!y || y.status === "completed")) continue;
        if (!sameFrame || x?.status !== "completed" || y?.status !== "completed" || x.version !== y.version ||
            JSON.stringify([x.scope, x.tolerance]) !== JSON.stringify([y.scope, y.tolerance])) {
            changes.incomplete.push(rule);
            for (const f of x?.findings ?? []) changes.unverified.push({ a: f.id });
            for (const f of y?.findings ?? []) changes.unverified.push({ b: f.id });
            continue;
        }
        if (a.sliceKey && b.sliceKey) {
            compareSpans(x.findings, y.findings, a, b, changes);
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
