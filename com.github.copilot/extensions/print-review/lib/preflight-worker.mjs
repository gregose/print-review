// SPDX-License-Identifier: MIT
import { parentPort, workerData } from "node:worker_threads";
import { preflight } from "./preflight.mjs";

parentPort.postMessage(preflight(workerData.positions, workerData.options));
