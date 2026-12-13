// SPDX-License-Identifier: AGPL-3.0-or-later
// Finds the installed Bambu Studio app and checks that it can do what print-review needs, whatever its version:
// bundle com.bambulab.bambu-studio signed by Bambu Lab's team (identity), and a command line with every option
// the runner passes plus JSON profiles the catalog reads (compatibility). See ../slicer/discovery.mjs.
// Locations: the action's `bambustudio` input, else PRINT_REVIEW_BAMBUSTUDIO, is the only one tried; otherwise
// /Applications then ~/Applications. macOS only.

import os from "node:os";
import path from "node:path";
import { createDetector, systemTools } from "../slicer/discovery.mjs";
import { profileLayout } from "./profiles.mjs";

export const BUNDLE_ID = "com.bambulab.bambu-studio";
export const TEAM_ID = "T3UBR9Y3B2";
export const LOCATION_ENV = "PRINT_REVIEW_BAMBUSTUDIO";

/**
 * The Bambu Studio command-line options the runner passes, and why. Discovery checks that the installed app's
 * `--help` lists every one.
 */
export const REQUIRED_CLI_OPTIONS = {
    "--datadir": "per-job preset folder",
    "--load-settings": "printer and process presets",
    "--load-filaments": "filament presets",
    "--arrange": "keeping the recorded placement",
    "--ensure-on-bed": "dropping the model onto the bed",
    "--slice": "headless slicing",
    "--outputdir": "per-job output folder",
    "--debug": "failure diagnosis",
};

export const standardLocations = (home = os.homedir()) => ["/Applications/BambuStudio.app", path.join(home, "Applications", "BambuStudio.app")];

export const defaultTools = systemTools({ bundleId: BUNDLE_ID, teamId: TEAM_ID });

/** Bambu Studio versions are four-part, e.g. "02.09.02.62"; recorded as given. */
export function presetVersion(version) {
    return /^\d+\.\d+\.\d+(\.\d+)?$/.test(version ?? "") ? version : null;
}

export const detectBambu = createDetector({
    id: "bambu",
    name: "Bambu Studio",
    article: "a",
    bundleId: BUNDLE_ID,
    teamId: TEAM_ID,
    binaryName: "BambuStudio",
    locationInput: "bambustudio",
    locationEnv: LOCATION_ENV,
    installHint: "Install Bambu Studio from https://bambulab.com/en/download/studio",
    standardLocations,
    requiredOptions: REQUIRED_CLI_OPTIONS,
    presetVersion,
    profileLayout,
    defaultTools,
});
