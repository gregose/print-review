// SPDX-License-Identifier: AGPL-3.0-or-later
// Maps the app-provided Copilot SDK import to a local stub so extension modules
// can be imported under `node --test` without the app runtime.
import { register } from "node:module";

register("./sdk-loader.mjs", import.meta.url);
