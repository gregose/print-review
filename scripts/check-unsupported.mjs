// SPDX-License-Identifier: MIT
// Opt-in check of unsupported-extrusion findings against the installed OrcaSlicer and Bambu Studio (macOS). Not part
// of CI: it runs the real slicers.
//
//   node --import ./test/support/register.mjs scripts/check-unsupported.mjs [--engine orca|bambu]
//
// Models, both 2 mm thick plates standing on the bed:
//   portal  two 6 mm piers 8.4 mm apart closed by a 1 mm flat beam
//   arch    the same piers closed by a 45 degree corbelled arch, the revised design
//   tee     fixtures/overhang-tee.stl, a 12 mm flat overhang and a 45 degree one
// Each is sliced (H2D 0.4, same placement and presets) with supports off, normal(auto) and tree(auto). Every finding is
// read back from the raw G-code by brute force: no plastic of any kind may touch the sampled path of its span within
// the print-height window beneath it. The portal and arch pair is compared as a design revision.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { binaryStl, earClip } from "../fixtures/analytic.mjs";
import { slice } from "../com.github.copilot/extensions/print-review/lib/slicing.mjs";
import { readSliceArtifact } from "../com.github.copilot/extensions/print-review/lib/evidence.mjs";
import { ToolpathLayer } from "../com.github.copilot/extensions/print-review/lib/toolpath.mjs";
import { sliceAnalysis, checkSurvival } from "../com.github.copilot/extensions/print-review/lib/survival.mjs";
import { compareAnalysis, isUnsupportedRule } from "../com.github.copilot/extensions/print-review/lib/analysis.mjs";
import { EXTRUDE, ROLES } from "../com.github.copilot/extensions/print-review/lib/gcode.mjs";

const { values: opt } = parseArgs({ options: { engine: { type: "string" } } });
const work = mkdtempSync(path.join(os.tmpdir(), "print-review-check-unsupported-"));
const ctx = { workspace: path.join(work, "workspace"), checkout: work };
const results = [];

function check(name, ok, detail = "") {
    results.push(ok);
    process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}\n`);
}

// Simple counter-clockwise (x, z) polygon, extruded 2 mm along Y.
function plate(profile, name) {
    const P = ([x, z], y) => [x, y, z];
    const tris = [];
    for (const [a, b, c] of earClip(profile)) {
        tris.push([P(profile[a], 0), P(profile[b], 0), P(profile[c], 0)], [P(profile[a], 2), P(profile[c], 2), P(profile[b], 2)]);
    }
    profile.forEach((p, i) => {
        const q = profile[(i + 1) % profile.length];
        tris.push([P(p, 0), P(q, 2), P(q, 0)], [P(p, 0), P(p, 2), P(q, 2)]);
    });
    const file = path.join(work, `${name}.stl`);
    writeFileSync(file, binaryStl(tris, name));
    return file;
}

const portal = plate([[-12, 0], [-4.2, 0], [-4.2, 6], [4.2, 6], [4.2, 0], [12, 0], [12, 7], [-12, 7]], "portal");
const arch = plate([[-12, 0], [-4.2, 0], [-4.2, 6], [0, 10.2], [4.2, 6], [4.2, 0], [12, 0], [12, 11], [-12, 11]], "arch");
const tee = fileURLToPath(new URL("../fixtures/overhang-tee.stl", import.meta.url));

const job = (engine, file, supports) => ({
    engine, files: [file], machine: "Bambu Lab H2D 0.4 nozzle", process: "0.20mm Standard @BBL H2D",
    filaments: ["Bambu PETG HF @BBL H2D 0.4 nozzle"],
    overrides: { curr_bed_type: "High Temp Plate", ...(engine === "bambu" && { filament_map: 2, filament_map_mode: "Manual" }),
        ...(supports ? { enable_support: true, support_type: supports } : { enable_support: false }) },
});

async function analyse(sliced) {
    const art = await readSliceArtifact(sliced.artifact.path);
    const t = new ToolpathLayer(art.tp, { label: "slice", source: { sha256: art.sha256 }, transform: art.transform, frame: "model" });
    t.key = `slice:${art.sha256.slice(0, 12)}`;
    const prepared = sliceAnalysis(t, art.job.inputs[0].sha256);
    const started = performance.now();
    const result = checkSurvival(new Float32Array(0), { ...prepared, sections: "Mesh sections not checked here" });
    const ms = performance.now() - started;
    return { art, result, ms, rules: result.rules.filter((r) => isUnsupportedRule(r.rule)) };
}

// Distance from p to segment a-b.
function distance(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
    return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

// Sampled points of the finding's span that some planned plastic below touches, found without the check's code. The
// two end points are skipped: an anchored end is where the span meets plastic.
function touched(art, finding) {
    const { pts, kind, widths, heights, layers, config } = art.tp;
    const o = finding.observed;
    const gap = Math.max(0, ...["support_top_z_distance", "support_material_contact_distance", "raft_contact_distance"].map((k) => Number(config[k])).filter(Number.isFinite));
    const path = o.pathBed, hits = [];
    // The span's own beads, each at its own width: a finding reports only the widest.
    const [first, last] = finding.location.moves.map((m) => m.move);
    const own = [];
    for (let i = Math.min(first, last); i <= Math.max(first, last); i++) {
        if (kind[i] === EXTRUDE && widths[i] > 0) own.push([pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 3], pts[i * 3 + 4], widths[i] / 2]);
    }
    const half = (px, py) => own.reduce((best, [ax, ay, bx, by, r]) => {
        const d = distance(px, py, ax, ay, bx, by);
        return d < best[0] ? [d, r] : best;
    }, [Infinity, o.widthMm / 2])[1];
    const candidates = [];
    for (const layer of layers) {
        if (layer.z >= o.printZMm - 0.002) break;
        for (let i = layer.firstMove; i < layer.endMove; i++) {
            if (kind[i] !== EXTRUDE || !(widths[i] > 0)) continue;
            const k = i * 3, top = pts[k + 5], role = ROLES[art.tp.roles[i]];
            if (["skirt", "brim", "ironing", "prime_tower", "custom", "draft_shield"].includes(role)) continue;
            const model = !["support", "support_interface", "support_transition", "raft", "raft_or_support"].includes(role);
            if (top < o.bottomZMm - (model ? 0 : gap + heights[i]) - 0.002) continue;
            candidates.push([pts[k], pts[k + 1], pts[k + 3], pts[k + 4], widths[i] / 2]);
        }
    }
    path.slice(1, -1).forEach(([px, py]) => {
        if (candidates.some(([ax, ay, bx, by, r]) => distance(px, py, ax, ay, bx, by) <= half(px, py) + r - 0.002)) hits.push([px, py]);
    });
    return { hits, candidates: candidates.length };
}

const seen = new Map();
async function run(engine, name, file, supports) {
    const sliced = await slice(job(engine, file, supports), ctx);
    const a = await analyse(sliced);
    const findings = a.rules.flatMap((r) => r.findings);
    const excluded = a.rules[0].coverage.excludedRegions;
    process.stdout.write(`      ${engine} ${name}: ${sliced.layers} layers, ${a.rules[0].coverage.moves} subject moves, ${findings.length} findings, bridges ${excluded.plannedBridge.count}, pitch ${excluded.pitch}, ${a.ms.toFixed(0)} ms\n`);
    for (const f of findings.slice(0, 6)) process.stdout.write(`        ${f.text} · ${f.observed.role} · ends ${f.observed.ends.join("/")} · Z ${f.location.heightRangeMm.join("–")} · width ${f.observed.widthMm} · bed ${JSON.stringify(f.location.bedBoundsMm)}\n`);
    check(`${engine}: ${name} completes`, a.rules.every((r) => r.status === "completed"), a.rules.map((r) => r.reason ?? r.status).join(", "));
    const contradicted = findings.filter((f) => touched(a.art, f).hits.length);
    check(`${engine}: ${name} findings are uncovered by brute force`, !contradicted.length, contradicted.map((f) => f.text).join("; "));
    seen.set(`${engine}:${name}`, a);
    return { ...a, findings };
}

try {
    for (const engine of opt.engine ? [opt.engine] : ["orca", "bambu"]) {
        const A = await run(engine, "portal", portal, null);
        const spans = A.findings.filter((f) => f.observed.spanMm >= 7.5);
        check(`${engine}: the flat beam closes the 8 mm recess`, spans.length >= 1, spans.map((f) => `${f.text} (${f.observed.role})`).join("; "));
        const supported = await run(engine, "portal, normal supports", portal, "normal(auto)");
        check(`${engine}: supports under the beam leave no span across the recess`, !supported.findings.some((f) => f.observed.spanMm >= 7.5), `${supported.findings.length} findings`);
        const B = await run(engine, "arch", arch, null);
        check(`${engine}: the corbelled arch has no unsupported span`, B.findings.length === 0, `${B.findings.length} findings`);
        const bed = { parent: false, bed: true };
        const changes = compareAnalysis(A.result, B.result, bed);
        const mine = (list) => list.filter((c) => [...(c.a ? [c.a] : []), ...(c.b ? [c.b] : [])].some((id) => A.findings.concat(B.findings).some((f) => f.id === id)));
        check(`${engine}: the revision never reads as resolved without plastic over the footprint`, mine(changes.resolved).length === 0 || spans.length === 0,
            `${mine(changes.resolved).length} resolved, ${mine(changes.unverified).map((c) => c.reason ?? "unverified").join(", ")}`);
        const same = compareAnalysis(A.result, structuredClone(A.result), bed);
        check(`${engine}: the same slice compares as remaining`, same.remaining.length >= A.findings.length && mine(same.resolved).length === 0);
        for (const supports of [null, "normal(auto)", "tree(auto)"]) {
            await run(engine, `tee${supports ? `, ${supports}` : ""}`, tee, supports);
        }
    }
} finally {
    rmSync(work, { recursive: true, force: true });
}
const failed = results.filter((ok) => !ok).length;
process.stdout.write(`\n${results.length - failed}/${results.length} checks passed\n`);
process.exit(failed ? 1 : 0);
