# Security

## What print-review protects

print-review runs inside your Copilot session with your user's permissions. The protections below
limit what the panel page, untrusted input files and the slicer apps can reach. Each is implemented
in the extension under `com.github.copilot/extensions/print-review/`.

**Panel server** (`lib/server.mjs`)
- Each panel gets its own HTTP server bound to `127.0.0.1` on an ephemeral port. Every path starts
  with a random per-panel token, compared in constant time; a wrong token gets 404.
- Requests with a foreign `Host` header get 403, and so do POSTs with a foreign `Origin`.
- Only the page, its vendored scripts, the meshes and toolpath layers registered for that panel (by
  opaque IDs), and the panel's own scene-state, event and UI endpoints are served. There is no file-path or directory-listing endpoint. Request bodies are
  size-limited.
- The page has a Content-Security-Policy of `default-src 'none'`, scripts only from the server plus
  one hashed import map, `connect-src 'self'`, `base-uri 'none'` and `form-action 'none'`; styles
  may be inline, and images may also come from `data:` and `blob:` URLs. Responses carry
  `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`, and most also carry
  `Referrer-Policy: no-referrer`.

**Slicer runs** (`lib/orca/sandbox.mjs`, `lib/slicer/discovery.mjs`, `lib/*/runner.mjs`,
`lib/bambu/export.mjs`)
- Slicing uses only the installed OrcaSlicer or Bambu Studio. Before use, the app's bundle ID is read and
  its code signature is verified with `codesign --verify --strict` against an Apple-anchored
  requirement for the vendor's team ID. Bambu Studio is verified again right before every launch;
  OrcaSlicer's result is cached and re-checked whenever the app's plist, binary or profile files
  change.
- The binary is started directly with an argument list (never a shell or `open`), with a timeout,
  under `sandbox-exec` with a deny-by-default profile: no network, no window server, Dock or
  LaunchServices, reads limited to the app, the job's input and its temporary folders, and writes
  limited to the job's temporary output and profile folders.
- Each job uses a fresh temporary profile folder, so your own slicer profiles and settings are
  never read or written. Overrides are checked against the slicer's known settings. A tuning key
  missing from bundled presets must be explicitly typed and round-trip a changed value in a sandboxed
  probe. Imported G-code never grants write access. Scripts, G-code templates, profile inputs and
  settings that rename outputs are refused.

**Files**
- STL, G-code, `.gcode.3mf` and slice files are treated as untrusted and their reads are
  size-bounded. Slice readers require regular files, not symlinks. Loading a saved slice checks
  the G-code against its hash when recorded in `job.json`. Settings inspection and slice
  comparison also check the hashes of the raw slicer outputs they read when those hashes are
  recorded. Older jobs can lack those records. The quick estimates in the slice list are not
  hash-checked. Recorded hashes detect changes to individual files, not changes that also
  replace the recorded hashes.
- Git is only read; refs are validated and paths must stay inside the checkout. Baselines can be
  pinned by sha256.
- Reviews and slices are written to the session workspace. Writes into the repository happen only
  when you ask; a relative target can't escape the checkout through `..` or symlinked folders.
- When the agent requests a screenshot, the action returns the image and a text caption to
  Copilot. Saving to a file adds a local copy; it does not stop that return. Hiding the caption
  in the image does not remove it from the text result.
- The vendored three.js files are checked against recorded sha256 values in CI
  (see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

## Limits

- The slicers are trusted, vendor-signed applications. The sandbox is defence in depth, not a
  guarantee: `sandbox-exec` is deprecated by Apple, the profile allows file metadata reads and the
  system's standard allowances, and macOS writes its own crash reports for a crashed slicer outside
  the sandbox.
- Slicing and its sandbox are macOS only. On other hosts, slicing is refused rather than run
  unsandboxed.
- print-review does not contact printers or submit print jobs. Canvas rendering is local;
  results returned to Copilot are handled by Copilot.
