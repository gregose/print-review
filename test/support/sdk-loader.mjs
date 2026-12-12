// SPDX-License-Identifier: AGPL-3.0-or-later
const STUB = new URL("./sdk-stub.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
    if (specifier === "@microsoft/copilot-sdk/extension") return { url: STUB, shortCircuit: true };
    return nextResolve(specifier, context);
}
