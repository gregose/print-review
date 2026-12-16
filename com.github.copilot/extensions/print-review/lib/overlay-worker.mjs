// SPDX-License-Identifier: MIT
import { parentPort, workerData } from "node:worker_threads";
import { classifyOverlay } from "./overlay.mjs";

const result = classifyOverlay(...workerData.positions, workerData.options);
parentPort.postMessage(result, Object.values(result.regions ?? {}).map((r) => r.positions.buffer));
