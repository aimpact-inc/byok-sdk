# Packaging recipe: Node.js Single Executable Application (SEA)

Compile a BYOK SDK-based launcher into a single native executable using
Node's own built-in
[Single Executable Applications](https://nodejs.org/api/single-executable-applications.html)
feature — no third-party bundler runtime needed at execution time (only at
build time, to flatten the module graph). This is a **reference recipe**,
not a shipped artifact: `@byok-sdk/cli` / `@byok-sdk/device` are npm
libraries (Decision-6 boundary — see the repo root docs), and the SDK itself
signs, or distributes a binary. Copy this folder into your own product's
repo and adapt it to your own entry point, signing, and release pipeline.

## Prerequisites

- Node.js >= 25.5.0 with LIEF (`node --build-sea`, e.g. official Node 26 via
  `SEA_NODE`) to build the SEA binary; published SDK packages keep
  `engines.node >= 24.22.3`. The executable must be a static official build
  containing the SEA fuse and LIEF. A package-manager shared-library build
  (such as Homebrew's `libnode` build) places the fuse in `libnode` or omits
  LIEF, so `--build-sea` refuses it. Do not modify an installed shared library
  as a workaround; point `SEA_NODE` at an official Node release binary instead.
- [`esbuild`](https://esbuild.github.io) to bundle the launcher as ESM, then
  convert that single intermediate to CJS (see "Why ESM then CommonJS" below).
  `examples/packaging` lists `esbuild` as a direct devDependency for exactly
  this reason: a *transitive* dependency (this repo also pulls esbuild in
  via `tsup`) is not reliably reachable through a fixed `node_modules/.bin`
  path across arbitrary dependency layouts — list it directly in your own launcher's
  package.json the same way.
- Your product's launcher entry point built against `@byok-sdk/device` and
  `@byok-sdk/worker` (see
  `examples/packaging/launcher.ts` in this repo for a minimal reference —
  it constructs a daemon, calls `.status()`, and probes runtime detection
  with no network I/O).

## Build

`build.sh` in this folder is the full, working, copy-paste recipe:

```bash
templates/packaging/sea/build.sh <entry.ts> <output-dir>
```

Under the hood, it runs the same steps
[Node's own docs](https://nodejs.org/api/single-executable-applications.html)
describe:

1. `esbuild <entry> --bundle --platform=node --format=esm --outfile=launcher-bundled.mjs --metafile=launcher-esm.meta.json --sourcemap`
2. `esbuild launcher-bundled.mjs --bundle --platform=node --format=cjs --outfile=launcher-bundled.cjs --metafile=launcher-cjs.meta.json --sourcemap`
3. `"${SEA_NODE:-node}" --check launcher-bundled.cjs` checks the exact main script before injection.
4. Write a `sea-config.json` pointing `main` at that CJS bundle and `output` at
   the target binary (`launcher-sea` or `launcher-sea.exe`), then run
   `"${SEA_NODE:-node}" --build-sea sea-config.json`. Node generates the blob,
   copies the executable, strips any existing Mach-O signature, and injects
   `NODE_SEA_BLOB` (into the `NODE_SEA` segment on macOS, `.note.node.sea` on
   Linux, or PE RCDATA on Windows) in one step.
5. Make the output copy owner-writable (`chmod u+w`); `--build-sea` preserves
   the source Node binary's mode bits, and `codesign` needs write permission on
   macOS when Node is installed read-only.
6. **macOS only:** `codesign --sign - <bin>` (ad-hoc re-sign).
7. **Windows only (optional):** `signtool sign /fd SHA256 <bin>.exe` if you
   have a real certificate — Node's docs note the unsigned binary still runs
   fine without one. When re-signing on Windows, strip Node's own Authenticode
   certificate table from the input PE and pass it via `executable` in
   `sea-config.json` before invoking `--build-sea` (see
   `examples/desktop-bot-app/scripts/package/bundle-host.mjs`).

### Why ESM then CommonJS

`@byok-sdk/device` and `@byok-sdk/worker` ship ESM (`"type": "module"`), and the pi adapter's
`resolve-bin.ts` calls `import.meta.resolve(...)` at runtime — see "What
this actually guarantees" below. Node SEA's injected main script must be a
single, fully self-contained file (module loading does not read from the
filesystem at SEA runtime — only Node builtins resolve), so bundling is
required regardless of format.

The first ESM pass performs standard tree-shaking; the second pass converts
the surviving launcher to CJS. It does not remove capabilities from the
independently built Pi host. The client root graph, either Pi host flavor
included, has no top-level await, so a single-pass CJS bundle also builds (#701). Required
top-level await in product code still fails: this recipe does not wrap the
entry in an async function, externalize dependencies or insert stubs.

This recipe does not run the Pi host. The smoke launcher calls only
`openDevice()` / `device.connection.lifecycle()` and `PiAdapter.detect()`, so the host is bundled but
never evaluated. Pi reads `import.meta.url` when it evaluates, and CJS output
has no `import.meta`. A product whose CJS bundle runs Pi through
`runSdkReservedHelperCommand()` builds it with the SDK packaging plugin
(`byokSdkPackaging({ format: 'sea' })` from `@byok-sdk/cli/packaging`; see
the CLI README). The plugin defines
`import.meta.url` from `__filename` and fails the build on any other empty
`import.meta`, so a product does not add its own define.

Inside the SEA binary, this define makes `import.meta.url` the executable's
URL, and `process.argv[1]` is the path that started the executable. So a
common "run main when `import.meta.url` matches `argv[1]`" check is true in
the SEA. If the product also has a separate SEA entry, main then runs twice.
Guard such a check with `!require('node:sea').isSea()`, or remove it from the
SEA entry.

`import.meta.url` is the only `import.meta` property that SDK code needs
(#724). esbuild still leaves three third-party modules with an empty
`import.meta`. They are the plugin's reviewed `sdkBundleImportMetaExemptions`,
each with its reason:
- koffi's native loader (`import.meta.dirname`). On Windows the SDK loads koffi
  for process ownership. Pass `nativeAssetRoot`
  from `copySdkNativeAssets`. The SDK then loads the addon itself, and koffi's
  loader never runs. `examples/packaging/native-assets-smoke.mjs`
  proves this route in a Windows SEA built with this recipe.
- Pi's extension loader (`import.meta.resolve`). It is not reached, because
  `runSdkReservedHelperCommand()` sets `PI_BUNDLED_NODE`.
- unpdf (`import.meta.resolve`, inside try/catch). This one is visible to a
  user: in a CJS or SEA bundle, PDF reads lose their standard font and CMap
  defaults.

`pi-single-file-bundle.test.ts` proves this for a single-pass CJS bundle run by
Node with the ordinary host. It fails if any
other module keeps an empty `import.meta`. The packaging consistency lane
(`examples/packaging/embedded-host-smoke.mjs`) runs a complete embedded Host
inside a SEA binary on macOS, Linux and Windows.

Unused-export elimination relies on dependency `sideEffects` declarations
and ordinary esbuild semantics. A version or side-effect declaration change
requires a new recipe gate, including both real SEA smoke scenarios. Input
reachability alone is not proof that a module contributes executable bytes;
metafiles and source maps are retained for this audit, not needed at runtime.

Node also documents a native `"mainFormat": "module"` SEA config to keep
the main script as real ESM instead of converting to CJS. We tried it while
building this recipe: on Node v22.22.3, the SEA loader ignored `mainFormat`
and still parsed the script as CommonJS, producing a hard
`SyntaxError: Cannot use import statement outside a module` (exit 1,
crashes before any application code — including our own try/catch —
ever runs). That's a Node-version/tooling gap in the ESM path specifically,
not a defect in pi's resolve-bin.ts. This recipe keeps the CJS main and the
Node 24 baseline (`engines.node >= 24.22.3`). The two-stage repair must be
verified on each supported Node/OS target; a Node24 Darwin run does not prove
Linux or Windows support. Revisit `mainFormat: "module"` only with
separate evidence on the product's floor.

### A Windows note: `BYOK_PI_BIN` and `.cmd`/`.bat` don't mix with `execFile`

Unrelated to bundling, but worth knowing if you test this on Windows: pi
adapter's `detect()` (`packages/worker/src/adapters/pi/pi-adapter.ts`) calls
Node's `child_process.execFile(bin.command, ['--version'])` with no
`shell: true`. Windows can't `CreateProcess` a `.cmd`/`.bat` file directly
without a shell, so pointing `BYOK_PI_BIN` at one produces a structured probe
failure. Its `kind` reflects the OS
error (`not-found` for ENOENT, `not-executable` for EACCES/EPERM/ENOEXEC,
otherwise `probe-failed`); the SDK does not infer the cause from the extension.
This recipe's `smoke-test.sh` stub is a copy of `node.exe` (a genuine
`.exe`) for exactly this reason, not a `.cmd` script. This is a real,
pre-existing characteristic of `execFile`-without-`shell` on Windows that
would affect an unbundled Windows run identically — it is not a
packaging/bundling defect, just easy to trip over if your own real pi
binary (or a wrapper around it) happens to be a `.cmd`/`.bat` on Windows.

## What this actually guarantees (and what it doesn't)

Bundling a Node.js daemon into one file is not automatically safe. The pi
adapter normally resolves the exact required npm package, but SEA cannot embed
that external CLI. There is no automatic PATH fallback because it would
introduce an unversioned second authority. Production SEA deployments provide
the version-matched Node sidecar through `BYOK_PI_BIN`; this recipe proves the
missing and configured states under a real SEA binary.

Empirically confirmed while building this recipe (see `smoke-test.sh`'s two
assertions):

- **pi sidecar absent** (no `BYOK_PI_BIN`): `PiAdapter.detect()` reports
  `{ kind: 'probe-failed' }` when package resolution fails. An explicit
  override pointing to a missing executable reports `{ kind: 'not-found' }`. A product
  treats this as a missing core deployment dependency, not as a supported steady state.
- **pi picked up via override**: `BYOK_PI_BIN=/path/to/pi` short-circuits
  resolve-bin.ts straight past `import.meta.resolve` entirely, so a stub or
  version-matched Node 24.22.3+ pi binary at that path is detected correctly
  (`kind: 'available'`) even inside the SEA binary.

**claude and codex are never a hazard here.** Both adapters'
`resolve-bin.ts` (`packages/worker/src/adapters/{claude,codex}/`) only ever
do a bare PATH lookup for the user's own already-installed,
already-authenticated CLI (`claude` / `codex`) — nothing is bundled, so
there is nothing for a packaging smoke to prove for them. A product
distributing a SEA binary that dispatches to claude/codex still requires
the end user to have those CLIs installed and authenticated themselves,
exactly as today.

## What's explicitly out of scope

Per Decision-6, this SDK ships **only the npm library**. This recipe (and
the SDK) do not cover, and never will:

- Code signing or notarization of the compiled binary (beyond the ad-hoc
  macOS re-sign needed just to make the binary *launch* at all, and the
  optional Windows `signtool` step shown above for completeness).
- Distribution (download hosting, package registries, installers).
- Auto-update.

All of the above are your product's responsibility once you've compiled
your own launcher with this recipe.

## Verifying it yourself

```bash
templates/packaging/sea/smoke-test.sh
```

Builds the launcher, runs it from an isolated directory (no `node_modules`
of its own) with and without a stub `pi` on `BYOK_PI_BIN`, and asserts both
the missing-sidecar and pickup-works cases. This is exactly what CI runs on
every push (`.github/workflows/ci.yml`, `packageability-smoke` job) on
Linux and macOS; see that workflow's comments for the current Windows-SEA
status.

Both scenarios also require `daemonStatus.paired === false` and
`daemonStatus.lifecycle.phase === 'stopped'`, preserving real daemon construction and
status coverage alongside runtime detection. The absent-sidecar scenario
requires that the invoking environment has no `BYOK_PI_BIN` set.

To retain the exact intermediate bundles, metafiles, source maps, SEA binary
and scenario logs from one run, supply a new directory whose parent exists:

```bash
SEA_SMOKE_EVIDENCE_DIR=/absolute/path/outside-the-checkout/new-sea-evidence \
  templates/packaging/sea/smoke-test.sh
```

Use a location with no `node_modules` in its ancestor chain so the isolated
run remains representative. Existing paths (including symlinks) are refused;
the supplied directory is never removed by the script, even after failure.
Without this variable the original temporary-directory cleanup remains.
Each scenario records its output and exit code. Retain the build command's
own log as well when collecting gate evidence.
