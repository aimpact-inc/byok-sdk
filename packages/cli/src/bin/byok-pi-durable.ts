#!/usr/bin/env node
// #700: Node's own undici loads before Pi's npm copy (see `loadNodeUndici` in
// `sdk-reserved-helper-command.ts`).
Reflect.get(globalThis, 'Headers');
(async () => {
  const a = process.argv.slice(2);
  if (!a[0]?.startsWith('--config-digest=') && await (await import('../lifecycle/sdk-reserved-helper-command.js')).runSdkReservedHelperCommand(a)) return;
  const [h, s] = await Promise.all([import('@byok-sdk/worker/pi-runtime-host'), import('@byok-sdk/store/sqlite')]);
  await h.runPiDurableHost(a, s.sqliteFileProbe);
})().catch(() => { process.stderr.write('byok-pi-durable: launch failed\n'); process.exit(78); });
