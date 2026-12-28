import { execFileSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Test fixtures depend on downstream packages. Including devDependencies in the
// build graph puts consumers in the same cycle as the dist files they import.
// An optional peer is resolved at run time, so it is no build input either.
export function buildLayers(manifests) {
  const pending = new Map(manifests.filter(pkg => pkg.scripts?.build).map(pkg => [
    pkg.name, Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })
      .filter(name => pkg.peerDependenciesMeta?.[name]?.optional !== true),
  ]));
  const layers = [];
  while (pending.size) {
    const ready = [...pending].filter(([, deps]) => !deps.some(dep => pending.has(dep))).map(([name]) => name).sort();
    if (!ready.length) throw new Error('Workspace build dependency cycle among ' + [...pending.keys()].sort().join(', '));
    layers.push(ready);
    for (const name of ready) pending.delete(name);
  }
  return layers;
}

if (import.meta.main) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const read = file => JSON.parse(readFileSync(resolve(root, file), 'utf8'));
  const files = globSync(read('package.json').workspaces.map(dir => dir + '/package.json'), { cwd: root });
  for (const names of buildLayers(files.map(read))) {
    execFileSync('bun', ['run', ...names.flatMap(name => ['--filter', name]), 'build'], { cwd: root, stdio: 'inherit' });
  }
}
