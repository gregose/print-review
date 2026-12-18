// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { UNSUPPORTED_KEYS, checkFamily } from "../web/review.js";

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

export { UNSUPPORTED_KEYS };
export const isUnsupportedRule = (rule) => checkFamily(rule) === "unsupported_extrusion";
export const isInterfaceRule = (rule) => checkFamily(rule) === "support_interface";

function overlaps(first, second, frame = "boundsMm") {
    const x = first.location.heightRangeMm, y = second.location.heightRangeMm;
    if (x && y && (x[1] <= y[0] || y[1] <= x[0])) return false;
    const a = first.location[frame], b = second.location[frame];
    return !a || !b || a.min.every((x, k) => x <= b.max[k] && a.max[k] >= b.min[k]);
}

// Whether the other job printed a model bead along at least half of the finding's path at its heights.
// Absent plastic is not a fix. Null means the footprint record was not kept.
// The record's origin is its lowest float32 bead coordinate and paths are rounded to 0.1 µm, so a
// sample up to that rounding below the origin lies on the record's first cell.
const EDGE_MM = 1e-4;
function printedOver(presence, { location, observed }) {
    const path = observed?.pathBed ?? (observed?.fromBed && [observed.fromBed, observed.toBed]);
    if (!presence?.layers || !path?.length || !location.heightRangeMm) return null;
    const { cellMm, origin, cols, rows, layers } = presence;
    const samples = [path[0]];
    for (let k = 1; k < path.length; k++) {
        const [x, y] = path[k - 1], steps = Math.max(1, Math.ceil(Math.hypot(path[k][0] - x, path[k][1] - y) / (cellMm / 2)));
        for (let n = 1; n <= steps; n++) samples.push([x + (path[k][0] - x) * n / steps, y + (path[k][1] - y) * n / steps]);
    }
    const index = (v, o) => v < o && v > o - EDGE_MM ? 0 : Math.floor((v - o) / cellMm);
    const cells = samples.map(([x, y]) => [index(x, origin[0]), index(y, origin[1])]);
    const [lo, hi] = location.heightRangeMm;
    return layers.some(({ z, bottom, bits }) => z > lo + 1e-6 && bottom < hi - 1e-6 &&
        cells.filter(([ix, iy]) => ix >= 0 && iy >= 0 && ix < cols && iy < rows && bits[(iy * cols + ix) >> 3] & (1 << ((iy * cols + ix) & 7))).length * 2 >= cells.length);
}

// Layer numbers and midpoints can change together. Match only one-to-one
// overlaps in the common print-height range, keeping splits/merges unverified.
// Extrusion coverage matches by where plastic is printed (bed frame) and needs the other job's
// own footprint evidence before it calls a finding resolved or new.
function compareSpans(left, right, a, b, changes, planned) {
    const frame = planned ? "bedBoundsMm" : "boundsMm";
    const checked = (side) => (planned ? side.unsupportedSlabs : side.slabs) ?? [];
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
    // Why a finding cannot be called fixed or new against this side, or null when it is printed over there.
    const absent = (f, side, name) => {
        if (!planned) return null;
        const printed = printedOver(side.presence, f);
        return printed ? null : printed === null ? `footprint record unavailable in ${name}` : `region absent in ${name}`;
    };
    const pairs = new Map();
    for (const f of left) {
        const hits = right.filter((g) => overlaps(f, g, frame));
        pairs.set(f, hits);
        for (const g of hits) {
            if (!pairs.has(g)) pairs.set(g, []);
            pairs.get(g).push(f);
        }
    }
    for (const f of left) {
        const hits = pairs.get(f);
        if (!hits.length && covered(f, checked(b))) {
            const reason = absent(f, b, "B");
            if (reason) changes.unverified.push({ a: f.id, reason });
            else changes.resolved.push({ a: f.id });
        } else if (hits.length === 1 && pairs.get(hits[0]).length === 1 && covered(f, checked(b)) && covered(hits[0], checked(a))) {
            changes.remaining.push({ a: f.id, b: hits[0].id });
        } else changes.unverified.push({ a: f.id });
    }
    for (const g of right) {
        if (!pairs.has(g) && covered(g, checked(a))) {
            const reason = absent(g, a, "A");
            if (reason) changes.unverified.push({ b: g.id, reason });
            else changes.new.push({ b: g.id });
        } else if (!changes.remaining.some((pair) => pair.b === g.id)) changes.unverified.push({ b: g.id });
    }
}

// `frame` is one boolean for every rule, or { parent, bed }: whether the models are the same version
// and whether the toolpaths share the bed frame. Extrusion coverage reads only the toolpath.
export function compareAnalysis(a, b, frame) {
    const frames = typeof frame === "object" ? frame : { parent: frame, bed: frame };
    const changes = { resolved: [], remaining: [], new: [], unverified: [], incomplete: [] };
    const left = new Map(a.rules.map((r) => [r.rule, r]));
    const right = new Map(b.rules.map((r) => [r.rule, r]));
    for (const rule of new Set([...left.keys(), ...right.keys()])) {
        const x = left.get(rule), y = right.get(rule);
        // A control has no local rule. Its regional evidence comes from the matched A/B windows.
        if (rule === "slice.modifier" && !x?.findings.length && !y?.findings.length &&
            (!x || x.status === "completed") && (!y || y.status === "completed")) continue;
        const planned = isUnsupportedRule(rule);
        // A region run checked part of a slice: what it did not list is unchecked, not absent.
        const scoped = Boolean(x?.coverage?.region || y?.coverage?.region);
        if (!(planned ? frames.bed : frames.parent) || scoped || x?.status !== "completed" || y?.status !== "completed" || x.version !== y.version ||
            JSON.stringify([x.scope, x.tolerance]) !== JSON.stringify([y.scope, y.tolerance])) {
            changes.incomplete.push(rule);
            for (const f of x?.findings ?? []) changes.unverified.push({ a: f.id });
            for (const f of y?.findings ?? []) changes.unverified.push({ b: f.id });
            continue;
        }
        if (a.sliceKey && b.sliceKey && !isInterfaceRule(rule)) {
            compareSpans(x.findings, y.findings, a, b, changes, planned);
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
        const checked = (other, f) => !isInterfaceRule(rule) || other.observed?.patches.some((p) =>
            p.face === f.observed.face && p.surfaceMm === f.observed.surfaceMm &&
            overlaps(f, { location: { boundsMm: p.boundsMm } }));
        for (const f of missing) (added.some((g) => overlaps(f, g)) || !checked(y, f) ? changes.unverified : changes.resolved).push({ a: f.id });
        for (const f of added) (missing.some((g) => overlaps(f, g)) || !checked(x, f) ? changes.unverified : changes.new).push({ b: f.id });
    }
    return changes;
}
