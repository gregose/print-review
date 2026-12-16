// SPDX-License-Identifier: MIT
const STUB = new URL("./sdk-stub.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
    if (specifier === "@microsoft/copilot-sdk/extension") return { url: STUB, shortCircuit: true };
    if (specifier === "three") {
        return { url: new URL("../../com.github.copilot/extensions/print-review/vendor/three/three.module.min.js", import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
}
