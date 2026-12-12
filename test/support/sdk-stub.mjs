// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimal stand-in for @microsoft/copilot-sdk/extension. joinSession records its
// options so tests can compare registered canvases with extension.json.
export class CanvasError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }

    static noHandler() {
        return new CanvasError("no_handler", "No handler");
    }
}

export const createCanvas = (options) => options;

export const joined = [];

export async function joinSession(options) {
    joined.push(options);
    return { sessionId: "test", workspacePath: undefined, log: async () => {} };
}
