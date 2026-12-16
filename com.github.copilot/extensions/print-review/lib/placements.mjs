// SPDX-License-Identifier: MIT
// A placement is a reusable request, not a rewrite of a slice's resolved transform.
import { createHash } from "node:crypto";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { validatePlacement } from "./orca/runner.mjs";
import { apply, computePlacement, placementRotation } from "./orca/project.mjs";
import { invertAffine, parseMatrix } from "./toolpath.mjs";
import { poseLabel } from "./catalogue.mjs";

const ORIGIN = { min: [0, 0], max: [0, 0] };
const fields = ["rotateXDeg", "rotateYDeg", "rotateZDeg", "faceNormal", "center"];

function placementOptions(input) {
    validatePlacement(input);
    if (Object.keys(input).some((key) => !fields.includes(key))) throw new CanvasError("invalid_input", "Unknown placement option");
    return Object.fromEntries(fields.filter((key) => input[key]).map((key) => [key, input[key]]));
}

// Early jobs only stored the matrices. Recover fixed X/Y/Z angles from Z * Y * X;
// at a vertical Y rotation, choose X = 0 and absorb the remaining turn into Z.
function angles(m) {
    const cosY = Math.hypot(m[0], m[4]);
    const degrees = (n) => Number((n * 180 / Math.PI).toFixed(10));
    return {
        rotateXDeg: cosY < 1e-10 ? 0 : degrees(Math.atan2(m[9], m[10])),
        rotateYDeg: degrees(Math.atan2(-m[8], cosY)),
        rotateZDeg: degrees(cosY < 1e-10 ? Math.atan2(-m[1], m[5]) : Math.atan2(m[4], m[0])),
    };
}

export class Placements {
    constructor(source, bounds, positions) {
        this.source = source;
        this.bounds = bounds;
        this.positions = positions;
        this.items = new Map();
        this.upright = this.add({});
        this.active = this.upright;
    }

    add(input) {
        const options = placementOptions(input);
        const id = `p-${createHash("sha256").update(JSON.stringify([this.source, options])).digest("hex").slice(0, 16)}`;
        if (!this.items.has(id)) {
            const pose = poseLabel(options)?.replace(/^rotated /, "").replace(/^face /, "Face ") ?? "Upright";
            const label = options.center ? `${pose} at ${options.center.map((v) => Number(v.toFixed(3))).join(", ")} mm` : pose;
            this.items.set(id, { id, options, label });
        }
        return this.items.get(id);
    }

    // Only decode small metadata here. Never walk the mesh once per catalogue entry.
    fromJob(record) {
        if (!record?.bedToModel) return null;
        const m = invertAffine(parseMatrix(record.bedToModel, "placement.bedToModel"));
        const c = this.bounds.min.map((v, i) => (v + this.bounds.max[i]) / 2);
        const xy = apply(m, c).slice(0, 2);
        const center = record.center ?? xy.map((v) => Number(v.toFixed(9)));
        const turns = fields.slice(0, 4).filter((key) => record[key] !== undefined);
        const options = turns.length ? Object.fromEntries(turns.map((key) => [key, record[key]])) : angles(m);
        validatePlacement({ ...options, center });
        const rotation = placementRotation(options);
        if (xy.some((v, i) => Math.abs(v - center[i]) > 1e-6)
            || m.some((v, i) => !Number.isFinite(v) || (i % 4 !== 3 && Math.abs(v - rotation[i]) > 1e-6))) {
            throw new CanvasError("invalid_input", "The recorded transform cannot be reproduced by this placement");
        }
        if (record.autoCenter !== true) options.center = center;
        return this.add(options);
    }

    select(item, center, resolved = this.preview(item, center)) {
        this.active = item;
        // Auto-centre has no printer XY yet. Keep the last shown slice's centre when hiding its paths.
        if (!item.options.center && center) this.previewCenter = center;
        this.resolved = resolved;
        return resolved;
    }

    preview(item, center) {
        if (center !== undefined) validatePlacement({ center });
        const options = { ...item.options, center: item.options.center ?? center ?? this.previewCenter };
        return computePlacement(this.bounds, ORIGIN, options, this.positions);
    }

    get transform() {
        return this.resolved ?? this.select(this.active);
    }

    records() {
        return [...this.items.values()].map(({ id, options }) => ({ id, source: this.source, options,
            ...(id === this.active.id ? { active: true, center: this.transform.center } : {}) }));
    }
}
