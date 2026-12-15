// SPDX-License-Identifier: MIT
import { parentPort, workerData } from "node:worker_threads";
import { checkIntegrity } from "./integrity.mjs";

const result = checkIntegrity(workerData.positions, {
    ...workerData.options,
    onTopology: (partial) => parentPort.postMessage(partial),
});
parentPort.postMessage(result);
