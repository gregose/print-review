// SPDX-License-Identifier: MIT
// STL masks for modifiers: read once, proven to be closed solids by Mesh integrity, then pinned in the slice folder.
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { MAX_FACES } from "./integrity.mjs";
import { readSource } from "./sources.mjs";
import { parseStl } from "./stl.mjs";

export const MASK_FILE = "mask.stl";
export const MASK_KIND = "modifier-mask";
const MAX_VERDICTS = 32;
const verdicts = new Map();
const count = (n) => n.toLocaleString("en-US");
const invalid = (id, problem) => { throw new CanvasError("invalid_input", `${id}: ${problem}`); };
const round = (v, d = 5) => 0 + Math.round(v * 10 ** d) / 10 ** d;

export const positionsSha256 = (positions) =>
    createHash("sha256").update(Buffer.from(positions.buffer, positions.byteOffset, positions.byteLength)).digest("hex");

export function parseMask(buffer, id) {
    let mesh;
    try {
        mesh = parseStl(buffer);
    } catch (error) {
        throw new CanvasError("stl_invalid", `${id}: mask ${error.message}`);
    }
    const faces = mesh.positions.length / 9;
    if (!faces) invalid(id, "mask has no faces");
    if (faces > MAX_FACES) invalid(id, `mask has ${count(faces)} faces; the limit is ${count(MAX_FACES)}. Decimate the mask`);
    return mesh.positions;
}

/** Turns every triangle around, as both slicers do on load for an inside-out part. */
export function flipped(positions) {
    const out = positions.slice();
    for (let i = 0; i < out.length; i += 9) {
        for (let k = 0; k < 3; k++) {
            out[i + 3 + k] = positions[i + 6 + k];
            out[i + 6 + k] = positions[i + 3 + k];
        }
    }
    return out;
}

function integrity(positions, inputHash) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL("./integrity-worker.mjs", import.meta.url), {
            workerData: { positions, options: { inputHash } }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 768 },
        });
        let result;
        worker.on("message", (message) => {
            if (!message.rules.some((r) => r.status === "pending")) result = message;
        });
        worker.once("error", reject);
        worker.once("exit", (code) => (code || !result ? reject(new Error(`worker stopped (exit ${code})`)) : resolve(result)));
    });
}

// What a mask must be for both slicers to cut the region the agent asked for: one or more disjoint closed shells,
// all facing outward (or all inward, which both slicers flip), without cavities or overlaps.
export function maskVerdict({ rules, exact }) {
    const rule = (name) => rules.find((r) => r.rule === `mesh.${name}`);
    const stopped = rules.find((r) => r.rule !== "mesh.small" && r.status !== "completed");
    const refs = (...names) => names.reduce((n, name) => n + (rule(name).coverage.references ?? 0), 0);
    if (rule("degenerate").findings.length || rule("duplicate").findings.length) {
        return { problem: `mask has degenerate or duplicate faces (${count(refs("degenerate", "duplicate"))}); repair it` };
    }
    if (rule("border").findings.length) return { problem: `mask is open (${count(exact.openEdges)} open edges); close it` };
    if (rule("junction").findings.length) return { problem: `mask has non-manifold edges (${count(exact.nonManifoldEdges)}); repair it` };
    if (rule("pinch").findings.length) return { problem: `mask has pinched vertices (${count(rule("pinch").findings.length)}); repair it` };
    if (rule("winding").findings.length) return { problem: `mask faces are inconsistently oriented (${count(rule("winding").findings.length)} regions); repair it` };
    const crossing = rule("intersection");
    if (crossing.findings.length) {
        return { problem: `mask intersects itself (${count(crossing.coverage.intersectingPairs ?? crossing.findings.length)} face pairs); merge overlapping parts into one shell` };
    }
    const roles = rule("components").observed?.roles;
    if (roles) {
        const shells = Object.values(roles).reduce((a, b) => a + b, 0);
        if (roles.reversed === shells) return { reversed: true, shells };
        if (roles.solid === shells) return { reversed: false, shells };
        if (roles.reversed && !roles.cavity && !roles.island && !roles.embedded) return { problem: "some mask shells are inside out; orient every shell outward" };
        if (roles["zero volume"]) return { problem: "mask has a shell without volume; repair it" };
        return { problem: "mask has a nested shell; give one solid per region" };
    }
    return { problem: `mask check interrupted: ${stopped?.reason ?? "nesting unavailable"}` };
}

async function verdictFor(positions, sha256) {
    if (verdicts.has(sha256)) return verdicts.get(sha256);
    let verdict;
    try {
        verdict = maskVerdict(await integrity(positions, sha256));
    } catch (error) {
        return { problem: `mask check interrupted: ${error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "Worker memory limit reached" : error.message}` };
    }
    verdicts.set(sha256, verdict);
    if (verdicts.size > MAX_VERDICTS) verdicts.delete(verdicts.keys().next().value);
    return verdict;
}

export function maskSummary(positions, shells, reversed) {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    let volume = 0;
    for (let i = 0; i < positions.length; i += 9) {
        for (let k = 0; k < 9; k++) {
            const v = positions[i + k];
            if (v < min[k % 3]) min[k % 3] = v;
            if (v > max[k % 3]) max[k % 3] = v;
        }
        const [ax, ay, az, bx, by, bz, cx, cy, cz] = positions.subarray(i, i + 9);
        volume += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
    }
    return { triangles: positions.length / 9, shells, sizeMm: max.map((v, k) => round(v - min[k])), centerMm: max.map((v, k) => round((v + min[k]) / 2)),
        volumeMm3: round(volume, 3), ...(reversed && { reversed: true }) };
}

/**
 * Reads a mask STL named like any `slice.files` source. Returns its bytes (pinned as mask.stl), the outward-facing
 * positions the slicers receive, the echoed file and a summary. Validation is cached per file SHA-256.
 */
export async function readMask(file, checkout, id) {
    const { buffer, label, origin } = await readSource(file, checkout);
    if (origin.kind === "pinned" && !origin.sha256Match) invalid(id, `${origin.path} does not match its SHA-256 in ${origin.manifest}`);
    const raw = parseMask(buffer, id);
    const verdict = await verdictFor(raw, origin.sha256);
    if (verdict.problem) invalid(id, verdict.problem);
    const positions = verdict.reversed ? flipped(raw) : raw;
    const echo = { path: origin.path, kind: origin.kind, ...(origin.ref && { ref: origin.ref }), ...(origin.commit && { commit: origin.commit }),
        ...(origin.manifest && { manifest: origin.manifest }), sha256: origin.sha256, label };
    return { bytes: buffer, positions, file: echo, summary: maskSummary(positions, verdict.shells, verdict.reversed) };
}

/** The pinned copy, read back exactly as it was sent: same bytes, same orientation. */
export function pinnedMask(buffer, reversed, id) {
    const raw = parseMask(buffer, id);
    return reversed ? flipped(raw) : raw;
}
