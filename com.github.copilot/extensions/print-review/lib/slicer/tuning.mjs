// SPDX-License-Identifier: MIT
// Neither slicer's --help enumerates process settings. Probe only on demand, using the regular
// signed-app runners, never a supplied model, G-code, project or override as schema evidence.
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CanvasError } from "@microsoft/copilot-sdk/extension";
import { typedSettingsFor } from "../typed-settings.mjs";
import { listFilamentFields } from "../orca/filament-settings.mjs";
import { PROJECT_KEYS, materialSizes, validateMaterials } from "./materials.mjs";
import { checkOverrides, plateTemperatureKey, readConfigBlock } from "../settings.mjs";
import { normalizeOverrides, resolvePresets } from "../orca/runner.mjs";
import { localCandidate, supportScopes } from "../modifiers.mjs";
import { localProbe } from "./local-probe.mjs";

// A small closed pyramid in millimetres. No probe artifacts enter the session's slice library.
const corners = [[0, 0, 0], [6, 0, 0], [6, 6, 0], [0, 6, 0], [3, 3, 2]];
const model = {
    label: "settings probe", bounds: { min: [0, 0, 0], max: [6, 6, 2] },
    positions: new Float32Array([0, 2, 1, 0, 3, 2, 0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4].flatMap((i) => corners[i])),
};

function sample(spec, current) {
    if (spec.type === "bool") return current === "1" ? "0" : "1";
    if (spec.type === "enum") return spec.values.find((v) => v !== current);
    const pct = spec.type === "percent" || (spec.type === "numberOrPercent" && current.endsWith("%"));
    const candidates = spec.unit === "ratio" ? [0.98, 1] : pct ? [50, 75] : [1, 2, spec.min, spec.max];
    const max = pct ? spec.maxPercent ?? spec.max : spec.max;
    const n = candidates.find((v) => v >= spec.min && v <= max && v !== Number.parseFloat(current));
    return pct ? `${n}%` : String(n);
}

async function probe(job, run, specs, plate) {
    const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "print-review-settings-"));
    const read = async (overrides, keys) => {
        const { gcode } = await run({ ...job, model, artifactRoot, overrides: plate ? { curr_bed_type: plate, ...overrides } : overrides,
            catalog: { ...job.catalog, keys } });
        const config = readConfigBlock(gcode);
        if (!config?.closed || config.truncated) throw new CanvasError("engine_incompatible", "Incomplete settings probe config block");
        return config.entries;
    };
    try {
        const keys = new Set([...job.catalog.keys, ...PROJECT_KEYS]);
        const defaults = await read({}, keys);
        const samples = {};
        for (const spec of specs) {
            if (!keys.has(spec.key) && defaults.has(spec.key)) samples[spec.key] = sample(spec, defaults.get(spec.key));
        }
        if (Object.keys(samples).length) {
            // A config entry alone isn't write permission. Require a changed value to round-trip too.
            const changed = await read(samples, new Set([...keys, ...Object.keys(samples)]));
            for (const { key, status } of checkOverrides(changed, samples)) {
                if (status === "match" && defaults.get(key) !== changed.get(key)) keys.add(key);
            }
        }
        return keys;
    } catch (error) {
        if (error.code !== "slice_failed") throw error;
        throw new CanvasError("slice_failed", `Settings probe: ${error.message.split(". Details:")[0]}`);
    } finally {
        await rm(artifactRoot, { recursive: true, force: true });
    }
}

// catalogFor gives each signed app/binary/profile stamp its own catalog. Coalesce concurrent
// probes, and forget failures so an incompatible preset or transient failure cannot poison the cache.
const probes = new WeakMap();
const probeKey = ({ machine, process, filaments }) => JSON.stringify([machine.name, process.name, ...filaments.map((f) => f.name)]);
const projectKeys = ({ machine, process, filaments }) =>
    new Set([...PROJECT_KEYS, ...[machine, process, ...filaments].flatMap((p) => Object.keys(p._config))]);

// A save validates the request, but must not start a settings probe.
export async function profileKeys(engine, catalog, presets) {
    if (engine.id === "bambu" && presets.filaments.length > 1) return projectKeys(presets);
    return probes.get(catalog)?.get(probeKey(presets)) ?? new Set([...catalog.keys, ...typedSettingsFor(engine.id, presets.machine).map((s) => s.key)]);
}

async function verifiedKeys(engine, catalog, { machine, process, filaments }, specs, { run, spawn, timeoutMs, verify }) {
    // Native Studio projects can only mark edits of the selected system presets.
    if (engine.id === "bambu" && filaments.length > 1) {
        return projectKeys({ machine, process, filaments });
    }
    let cache = probes.get(catalog);
    if (!cache) probes.set(catalog, cache = new Map());
    const key = probeKey({ machine, process, filaments });
    let pending = cache.get(key);
    if (!pending) {
        // The CLI defaults to Cool Plate, unsupported by e.g. PETG. Never change the user's actual slice.
        const plate = ["Cool Plate", "Textured PEI Plate", "High Temp Plate", "Engineering Plate", "Supertack Plate"].find((name) =>
            filaments.every((f) => Number(String(f._config[plateTemperatureKey(name)]).split(",")[0]) > 0));
        pending = probe({ engine, catalog, machine: machine.name, process: process.name, filaments: filaments.map((f) => f.name),
            spawn, timeoutMs, verify }, run, specs, plate);
        cache.set(key, pending);
        pending.catch(() => cache.delete(key));
    }
    return pending;
}

export async function tuningCatalog(engine, catalog, input, tools) {
    const specs = typedSettingsFor(engine.id, catalog.index.machine.get(input.machine));
    const missing = new Set(specs.filter(({ key }) => !catalog.keys.has(key) && !PROJECT_KEYS.has(key)).map(({ key }) => key));
    if (!Object.keys(input.overrides ?? {}).some((k) => missing.has(k.replace(/-/g, "_")))) return catalog;
    // Reject bad input before even the probe runs. The actual job still checks the verified keys.
    const presets = resolvePresets(catalog, input);
    const values = normalizeOverrides(input.overrides, new Set([...catalog.keys, ...missing]), engine.name, presets.machine);
    validateMaterials(presets, values);
    return { ...catalog, keys: await verifiedKeys(engine, catalog, presets, specs, tools) };
}

export async function listSettings(engine, catalog, input, tools) {
    const scope = input.scope ?? "global";
    if (!["global", "object", "height", "volume", "filament"].includes(scope)) throw new CanvasError("invalid_input", "Expected global, object, height, volume or filament scope");
    const presets = resolvePresets(catalog, input);
    const { machine, process, filaments } = presets;
    if (scope === "filament") {
        if (engine.id !== "orca" || input.filaments?.length !== 1) throw new CanvasError("invalid_input", "Select one OrcaSlicer filament preset");
        return listFilamentFields(catalog, filaments[0], input);
    }
    const sizes = materialSizes(presets);
    const specs = typedSettingsFor(engine.id, machine);
    const keys = scope === "global" ? await verifiedKeys(engine, catalog, presets, specs, tools) : catalog.keys;
    const { search = "", offset = 0, limit = 100 } = input;
    const needle = search.toLowerCase().replaceAll("-", "_");
    const settings = specs.filter(({ key }) => key.includes(needle)).map((spec) => {
        const { key } = spec;
        const values = filaments.map((f) => f._config[key] ?? null);
        const presetValue = values.some((v) => v !== null) ? (values.length === 1 ? values[0] : values)
            : process._config[key] ?? machine._config[key] ?? null;
        const source = PROJECT_KEYS.has(key) ? "project" : !keys.has(key) ? null : catalog.keys.has(key) ? "preset" : "probe";
        const max = spec.unit === "tool" ? filaments.length : key === "filament_map" ? machine.extruders : spec.max;
        const item = { ...spec, ...(max !== undefined ? { max } : {}), unit: spec.unit ?? null, presetValue };
        if (scope === "global") return { ...item, supported: source !== null, source,
            ...(engine.id === "orca" && catalog.filamentFields.has(key) && { filamentPreset: true }),
            ...(sizes[key] && { entries: sizes[key] }),
            ...((input.scope || filaments.length > 1) && { exportEligible: engine.id === "bambu" && (source === "preset" || source === "project") }) };
        if (localCandidate(scope, key, keys)) return item;
        return { ...item, supported: false, status: "unsupported", exportEligible: false, reason: `${key} is not supported at ${scope} scope` };
    });
    const page = settings.slice(offset, offset + limit);
    const supportMasks = scope === "volume" && !offset ? supportScopes().filter((m) => m.kind.includes(needle)) : [];
    if (scope === "height" || scope === "volume") {
        for (const item of [...page, ...supportMasks]) {
            if (item.status === "unsupported") continue;
            Object.assign(item, await localProbe(engine, catalog, presets, scope, item.key ?? item.kind, tools));
        }
    }
    return {
        scope, ...(scope === "volume" && { supportMasks }),
        profiles: { machine: machine.name, process: process.name, filaments: filaments.map((f) => f.name) },
        total: settings.length, offset, settings: page,
        note: scope === "object" ? "One model per toolpath. Use global overrides for the whole object."
            : "Typed overrides for this engine. Bounds are tuning limits. presetValue is inherited, not effective; null means not specified. Check inspect_settings after slicing.",
    };
}
