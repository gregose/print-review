// SPDX-License-Identifier: MIT
import { parentPort, workerData } from "node:worker_threads";
import { checkSurvival } from "./survival.mjs";

parentPort.postMessage(checkSurvival(workerData.positions, workerData.options));
