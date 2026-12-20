// The public listModels API owns its children and accepts a timeout but no caller
// signal. A separate Node process lets OAR run its exit cleanup on cancellation.
import { opencodeRuntime } from '@botiverse/oar/runtimes/opencode';

process.once('disconnect', () => process.exit(1));
process.once('message', async ({ installation, env, timeoutMs, maxBytes }) => {
  try {
    const catalog = await opencodeRuntime.listModels(installation, { env, timeoutMs });
    if (Buffer.byteLength(JSON.stringify(catalog)) > maxBytes) process.exit(1);
    process.send(catalog, error => process.exit(error ? 1 : 0));
  } catch {
    // Do not forward native exception text, stderr or causes across the reader boundary.
    process.exit(1);
  }
});
