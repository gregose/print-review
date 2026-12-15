// SPDX-License-Identifier: MIT
import { parentPort, workerData } from "node:worker_threads";
import { preflight } from "./preflight.mjs";

const result = preflight(workerData.positions, {
    ...workerData.options,
    onTopology: (partial) => parentPort.postMessage(partial),
});
parentPort.postMessage(result);
