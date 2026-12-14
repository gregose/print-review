// SPDX-License-Identifier: MIT
const STUB = new URL("./sdk-stub.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
    if (specifier === "@microsoft/copilot-sdk/extension") return { url: STUB, shortCircuit: true };
    return nextResolve(specifier, context);
}
