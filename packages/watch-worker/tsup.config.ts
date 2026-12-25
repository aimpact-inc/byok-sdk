import { defineConfig } from 'tsup';

// Strict platform separation between Worker/portable entries and the Node Host plugin entry:
//
// 1. Neutral-platform build (`.`, `./contract`, `./inbox`, `./custody`):
//    - `.` is the Worker itself (`createWatchWorker`, `WatchHub`), deployed into the end user's
//      Cloudflare account (ADR-059 D5).
//    - `./contract` is the portable watch contract (config, calendar, conditions, usage, wire parsers).
//    - `./inbox` and `./custody` speak HTTP through `fetch` only.
//    On the neutral platform no Node builtin is external, so esbuild fails the build immediately if
//    any of these entries reaches a Node builtin or `./host`.
//
// 2. Node-platform build (`./host`):
//    - Host-side watch rules, isolated SQLite store (`watch.sqlite`), and crash-safe hit-confirm-once
//      bridge. Never imported by the Worker or portable entries, and never imports `@byok-sdk/bot-collaboration`.
export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      contract: 'src/contract.ts',
      inbox: 'src/inbox.ts',
      custody: 'src/custody.ts',
    },
    format: ['esm'],
    target: 'es2022',
    platform: 'neutral',
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: false,
    treeshake: true,
    minifyWhitespace: true,
    esbuildOptions(options) {
      options.legalComments = 'inline';
    },
  },
  {
    entry: {
      host: 'src/host.ts',
    },
    format: ['esm'],
    target: 'es2022',
    platform: 'node',
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: false,
    treeshake: true,
    minifyWhitespace: true,
    esbuildOptions(options) {
      options.legalComments = 'inline';
    },
  },
]);
