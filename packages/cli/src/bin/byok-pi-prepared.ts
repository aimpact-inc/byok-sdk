#!/usr/bin/env node
// #700: Node's own undici loads before Pi's npm copy (see `loadNodeUndici` in
// `sdk-reserved-helper-command.ts`).
Reflect.get(globalThis, 'Headers');
(async () => {
  const a = process.argv.slice(2);
  if (!a[0]?.startsWith('--config-digest=') && await (await import('../lifecycle/sdk-reserved-helper-command.js')).runSdkReservedHelperCommand(a)) return;
  await (await import('@byok-sdk/worker/pi-runtime-host')).runPiPreparedHost(a);
})().catch((error: unknown) => {
  process.stderr.write(`byok-pi-prepared: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
