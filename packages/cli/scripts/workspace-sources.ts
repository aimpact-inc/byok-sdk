import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Options } from 'tsup';

const packages = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Bundles the sources of the SDK packages, so an entry keeps only the modules that it uses. The built root of a package
 * is one file, and its schemas hold zod and the MCP client in every bundle that imports one name from it.
 * A lazy SDK import stays external: only the Pi kinds load the Pi runtime host.
 */
export function workspaceSources(): NonNullable<Options['esbuildPlugins']>[number] {
  return {
    name: 'workspace-sources',
    setup(build) {
      build.onResolve({ filter: /^@byok-sdk\// }, args => {
        if (args.kind === 'dynamic-import') return { path: args.path, external: true };
        const [, name, ...subpath] = args.path.split('/') as [string, string, ...string[]];
        const { exports } = JSON.parse(readFileSync(path.join(packages, name, 'package.json'), 'utf8')) as {
          exports: Record<string, { import?: string; default?: string }>;
        };
        const entry = exports[['.', ...subpath].join('/')];
        const target = entry?.import ?? entry?.default;
        if (target === undefined) throw new Error(`${args.path} has no import target`);
        const source = target.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts');
        return { path: path.join(packages, name, source), sideEffects: false };
      });
    },
  };
}
