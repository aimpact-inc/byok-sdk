// The Host sources have parameter properties, which type stripping cannot erase,
// so this loader transforms .ts files with esbuild, as the client's lifecycle
// tests do (Node 26 has no --experimental-transform-types). run.mjs imports it,
// and the harness passes it with --import to the effects runner child it starts.
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith('file:') || !url.endsWith('.ts')) return nextLoad(url, context);
    const source = readFileSync(fileURLToPath(url), 'utf8');
    return { format: 'module', source: transformSync(source, { loader: 'ts', format: 'esm', target: 'node24', sourcefile: fileURLToPath(url) }).code, shortCircuit: true };
  },
});
