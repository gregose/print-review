// SPDX-License-Identifier: MIT
// Opt-in check of unsupported extrusion across design revisions against the installed OrcaSlicer and Bambu Studio
// (macOS). Not part of CI: it runs the real slicers.
//
//   node --import ./test/support/register.mjs scripts/check-unsupported-revision.mjs [--engine orca|bambu]
//
// Three versions of one design, each a 2 mm plate standing on the bed:
//   portal  two 6 mm piers 8.4 mm apart closed by a 1 mm flat beam
//   arch    the same piers closed by a 45 degree corbelled arch, open where the beam was
//   block   the recess filled solid
// Each is sliced (H2D 0.4, same placement and presets, supports off) and loaded as a version, and the pairs are
// compared with compare_slices. A portal finding may read resolved, or new in reverse, only where the other slice's
// raw G-code has model beads over at least half of its path in an overlapping layer. Region runs of analyze must
// leave the comparisons and the slice status unchanged. With both engines, a cross-engine pair isn't design-controlled
// and compares no unsupported extrusion.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { binaryStl, earClip } from "../fixtures/analytic.mjs";
import { slice } from "../com.github.copilot/extensions/print-review/lib/slicing.mjs";
import { readSliceArtifact } from "../com.github.copilot/extensions/print-review/lib/evidence.mjs";
import { EXTRUDE, ROLES } from "../com.github.copilot/extensions/print-review/lib/gcode.mjs";
import { joined } from "../test/support/sdk-stub.mjs";

const { values: opt } = parseArgs({ options: { engine: { type: "string" } } });
const engines = opt.engine ? [opt.engine] : ["orca", "bambu"];
const work = mkdtempSync(path.join(os.tmpdir(), "print-review-check-unsupported-revision-"));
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

const models = {
    portal: plate([[-12, 0], [-4.2, 0], [-4.2, 6], [4.2, 6], [4.2, 0], [12, 0], [12, 7], [-12, 7]], "portal"),
    arch: plate([[-12, 0], [-4.2, 0], [-4.2, 6], [0, 10.2], [4.2, 6], [4.2, 0], [12, 0], [12, 11], [-12, 11]], "arch"),
    block: plate([[-12, 0], [12, 0], [12, 7], [-12, 7]], "block"),
};

const job = (engine, file) => ({
    engine, files: [file], machine: "Bambu Lab H2D 0.4 nozzle", process: "0.20mm Standard @BBL H2D",
    filaments: ["Bambu PETG HF @BBL H2D 0.4 nozzle"],
    overrides: { curr_bed_type: "High Temp Plate", enable_support: false, ...(engine === "bambu" && { filament_map: 2, filament_map_mode: "Manual" }) },
});

function distance(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
    return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

// The model beads a slice's footprint record keeps. Its 1 mm cells are marked where a bead's centreline crosses them,
// so a bead counted for a point lies within one cell diagonal of it.
const MODEL = new Set(["outer_wall", "inner_wall", "overhang_wall", "solid_infill", "top_surface", "bottom_surface", "bridge", "gap_fill"]);
const REACH = Math.SQRT2 + 1e-6;

// The largest share of a finding's path, sampled every half millimetre, with a model bead within REACH in one layer
// of the other slice that overlaps the finding's heights. Read from the other slice's G-code alone.
function printedShare(art, finding) {
    const { pts, kind, widths, heights, roles, layers } = art.tp;
    const [lo, hi] = finding.location.heightRangeMm;
    const path = finding.observed.pathBed;
    const samples = [path[0]];
    for (let k = 1; k < path.length; k++) {
        const [x, y] = path[k - 1], steps = Math.max(1, Math.ceil(Math.hypot(path[k][0] - x, path[k][1] - y) / 0.5));
        for (let n = 1; n <= steps; n++) samples.push([x + (path[k][0] - x) * n / steps, y + (path[k][1] - y) * n / steps]);
    }
    let best = 0;
    for (const layer of layers) {
        const beads = [];
        let tallest = 0;
        for (let i = layer.firstMove; i < layer.endMove; i++) {
            if (kind[i] !== EXTRUDE || !(widths[i] > 0)) continue;
            tallest = Math.max(tallest, heights[i]);
            if (MODEL.has(ROLES[roles[i]])) beads.push(i);
        }
        if (!beads.length || layer.z <= lo + 1e-6 || layer.z - tallest >= hi - 1e-6) continue;
        const near = samples.filter(([x, y]) => beads.some((i) => distance(x, y, pts[3 * i], pts[3 * i + 1], pts[3 * i + 3], pts[3 * i + 4]) <= REACH));
        best = Math.max(best, near.length / samples.length);
    }
    return best;
}

const outcome = (changes, id, side) => {
    for (const type of ["resolved", "remaining", "new", "unverified"]) {
        const change = changes[type].find((c) => c[side] === id);
        if (change) return { type, reason: change.reason };
    }
    return { type: "unlisted" };
};
const planned = (rule) => rule === "slice.unsupportedSpan" || rule === "slice.unanchored";

let close;
try {
    const dirs = {};
    for (const engine of engines) {
        for (const [name, file] of Object.entries(models)) {
            const sliced = await slice(job(engine, file), ctx);
            dirs[`${engine}:${name}`] = sliced.artifact.path;
            process.stdout.write(`      ${engine} ${name}: ${sliced.layers} layers\n`);
        }
    }
    await import("../com.github.copilot/extensions/print-review/extension.mjs");
    const canvas = joined.at(-1).canvases.definitions[0];
    const actions = Object.fromEntries(canvas.actions.map((a) => [a.name, a.handler]));
    const panel = { instanceId: "revision-check", input: { files: [models.portal] }, session: { workspacePath: ctx.workspace }, workingDirectory: ctx.workspace };
    await canvas.open(panel);
    close = () => canvas.onClose({ instanceId: panel.instanceId }).catch(() => undefined);
    const act = (name, input = {}) => actions[name]({ ...panel, input });
    await act("load", { files: [models.arch, models.block], version: true });
    const id = (key) => path.basename(dirs[key]);
    const findings = {};
    for (const key of Object.keys(dirs)) {
        const { unsupportedExtrusion } = await act("analyze", { sliceKey: `slice:${id(key)}` });
        findings[key] = unsupportedExtrusion.rules.flatMap((r) => r.findings);
        process.stdout.write(`      ${key}: ${unsupportedExtrusion.rules.map((r) => `${r.rule.slice(6)} ${r.status} ${r.findings.length}`).join(", ")}\n`);
    }
    const compare = async (a, b) => {
        const report = await act("compare_slices", { baseline: id(a), candidate: id(b), show: false });
        const pair = (await act("status")).comparisons.find((c) => c.id === report.comparisonId);
        return { report, changes: report.findingChanges, detail: pair.detail };
    };

    for (const engine of engines) {
        const portal = findings[`${engine}:portal`];
        check(`${engine}: the flat beam closes the 8 mm recess`, portal.some((f) => f.observed.spanMm >= 7.5),
            portal.map((f) => `${f.observed.role} ${f.observed.spanMm} mm`).join(", "));
        const arts = { arch: await readSliceArtifact(dirs[`${engine}:arch`]), block: await readSliceArtifact(dirs[`${engine}:block`]) };
        const resolvedBy = {};
        for (const other of ["arch", "block"]) {
            const { changes, detail } = await compare(`${engine}:portal`, `${engine}:${other}`);
            check(`${engine}: portal → ${other} is a design-controlled revision at the same placement`,
                detail.designControlled === true && detail.checks.find((c) => c.name === "placement")?.status === "same",
                `designControlled ${detail.designControlled}, layers ${detail.layers?.compared}`);
            check(`${engine}: portal → ${other} compares unsupported extrusion`, !changes.incomplete.some(planned), `incomplete [${changes.incomplete}]`);
            const wrong = [];
            resolvedBy[other] = 0;
            for (const f of portal) {
                const share = printedShare(arts[other], f);
                const { type, reason } = outcome(changes, f.id, "a");
                if (type === "resolved") resolvedBy[other]++;
                if (type === "resolved" && share < 0.5) wrong.push(`${f.observed.role} ${f.observed.spanMm} mm`);
                process.stdout.write(`      ${engine} portal → ${other}: ${f.observed.role} ${f.observed.spanMm} mm, ${(share * 100).toFixed(0)} % printed over, ${type}${reason ? ` (${reason})` : ""}\n`);
            }
            check(`${engine}: portal → ${other} resolves only findings the ${other} printed over`, !wrong.length, wrong.join("; "));
        }
        check(`${engine}: the arch, open where the beam was, resolves no finding`, resolvedBy.arch === 0, `${resolvedBy.arch} resolved`);
        check(`${engine}: the block, solid where the beam was, resolves a finding`, resolvedBy.block > 0, `${resolvedBy.block} of ${portal.length} resolved`);
        const reverse = await compare(`${engine}:block`, `${engine}:portal`);
        const added = portal.filter((f) => outcome(reverse.changes, f.id, "b").type === "new");
        check(`${engine}: block → portal reads new only where the block printed`, added.length > 0 && added.every((f) => printedShare(arts.block, f) >= 0.5),
            `${added.length} of ${portal.length} new`);

        // A region run is returned by analyze and numbered in Review; comparisons and status keep the whole slice.
        const before = await compare(`${engine}:portal`, `${engine}:block`);
        const status = async () => (await act("status")).slices.find((s) => s.id === `slice:${id(`${engine}:portal`)}`).unsupportedExtrusion;
        const whole = await status();
        const [first] = portal;
        const { min, max } = first.location.boundsMm;
        const axis = max[0] - min[0] >= max[1] - min[1] ? 0 : 1;
        const centerMm = min.map((v, k) => (v + max[k]) / 2), sizeMm = min.map((v, k) => Math.max(max[k] - v, 0.4) + 2);
        centerMm[axis] = min[axis] - 0.5;
        sizeMm[axis] = 2;
        const region = await act("analyze", { sliceKey: `slice:${id(`${engine}:portal`)}`, region: { shape: "box", centerMm, sizeMm } });
        const listed = region.unsupportedExtrusion.rules.flatMap((r) => r.findings);
        check(`${engine}: a region meeting one end returns the span whole`, listed.some((f) => f.observed.spanMm === first.observed.spanMm) &&
            region.unsupportedExtrusion.rules[0].coverage.region?.moves > 0, `${listed.length} findings, ${region.unsupportedExtrusion.rules[0].coverage.region?.moves} moves`);
        const blockRegion = await act("analyze", { sliceKey: `slice:${id(`${engine}:block`)}`, region: { shape: "box", centerMm, sizeMm } });
        const blockMoves = blockRegion.unsupportedExtrusion.rules[0].coverage.region?.moves ?? 0;
        const after = await compare(`${engine}:portal`, `${engine}:block`);
        check(`${engine}: region runs leave the comparison unchanged`, blockMoves > 0 && isDeepStrictEqual(after.changes, before.changes),
            `${blockMoves} block moves in the region`);
        const kept = await status();
        check(`${engine}: region runs leave the slice status whole`, kept.findings === whole.findings && !("region" in kept.coverage),
            `${kept.findings} findings`);
    }

    if (engines.length > 1) {
        const [x, y] = engines;
        const { changes, detail } = await compare(`${x}:portal`, `${y}:block`);
        const portal = findings[`${x}:portal`];
        check(`${x} portal → ${y} block isn't design-controlled and compares no unsupported extrusion`,
            detail.designControlled !== true && changes.incomplete.includes("slice.unsupportedSpan") && changes.incomplete.includes("slice.unanchored") &&
            portal.every((f) => outcome(changes, f.id, "a").type === "unverified"), `designControlled ${detail.designControlled}`);
    }
} finally {
    await close?.();
    rmSync(work, { recursive: true, force: true });
}
const failed = results.filter((ok) => !ok).length;
process.stdout.write(`\n${results.length - failed}/${results.length} checks passed\n`);
process.exit(failed ? 1 : 0);
