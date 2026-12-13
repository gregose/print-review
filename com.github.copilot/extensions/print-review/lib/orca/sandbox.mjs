// SPDX-License-Identifier: AGPL-3.0-or-later
// macOS isolation for every OrcaSlicer launch (the capability probe and the slices): sandbox-exec with a profile
// that denies the network and the WindowServer/Dock/LaunchServices, and allows reads only of the app, the job's
// input and datadir and writes only to its datadir and output folder. Processes are spawned directly from an
// argv array (no shell), with a timeout. This file is the macOS-specific part of running the slicer; another
// host would need its own equivalent before it could slice.

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export const SANDBOX_PROFILE = `(version 1)
(deny default)
(import "system.sb")
(allow process-exec (subpath (param "APP")))
(allow process-fork)
(allow file-read* (subpath (param "APP")) (subpath (param "INPUT")) (subpath (param "DATADIR")) (subpath (param "OUT")))
(allow file-write* (subpath (param "OUT")) (subpath (param "DATADIR")))
(allow file-read-metadata)
(allow sysctl-read)
(allow system-info)
(deny network*)
(deny mach-lookup (global-name "com.apple.windowserver.active") (global-name-prefix "com.apple.dock") (global-name "com.apple.coreservices.launchservicesd"))
`;

/** sandbox-exec argv for running `binary argv...` with the profile's parameters bound to these folders. */
export function sandboxArgs({ app, input, datadir, out }, binary, argv) {
    return ["-p", SANDBOX_PROFILE, "-D", `APP=${app}`, "-D", `INPUT=${input}`, "-D", `DATADIR=${datadir}`, "-D", `OUT=${out}`, binary, ...argv];
}

/** Runs one process, keeping the last 64 KiB of each stream; never rejects. */
export function runProcess(spawn, file, args, { cwd, env, timeoutMs }) {
    return new Promise((resolve) => {
        const started = Date.now();
        let child;
        try {
            child = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true });
        } catch (error) {
            resolve({ code: null, signal: null, error, stdout: "", stderr: "", durationMs: 0 });
            return;
        }
        const keep = (chunks) => (d) => {
            chunks.push(d);
            while (chunks.reduce((n, c) => n + c.length, 0) > 65536 && chunks.length > 1) chunks.shift();
        };
        const out = [];
        const err = [];
        child.stdout?.on("data", keep(out));
        child.stderr?.on("data", keep(err));
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
        }, timeoutMs);
        child.on("error", (error) => {
            clearTimeout(timer);
            resolve({ code: null, signal: null, error, stdout: "", stderr: "", durationMs: Date.now() - started });
        });
        child.on("close", (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal, timedOut, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), durationMs: Date.now() - started });
        });
    });
}
