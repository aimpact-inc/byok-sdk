import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function filesUnder(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root)) {
    const full = path.join(root, entry);
    if (statSync(full).isDirectory()) out.push(...filesUnder(full));
    else out.push(full);
  }
  return out;
}

describe('local listeners', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const packagesRoot = path.resolve(here, '../../..');
  const clientStackSrcs = ['platform', 'runtime', 'worker', 'device', 'cli'].map((pkg) => path.join(packagesRoot, pkg, 'src'));
  const LISTENER = /\bcreateServer\s*\(|\.listen\s*\(/u;

  function productionSources(root: string): string[] {
    return filesUnder(root).filter(
      (file) => file.endsWith('.ts') && !file.includes(`${path.sep}__tests__${path.sep}`) && !file.endsWith('.test.ts'),
    );
  }

  function matchingSources(pattern: RegExp) {
    return clientStackSrcs.flatMap(productionSources)
      .filter(file => pattern.test(readFileSync(file, 'utf8')))
      .map(file => path.relative(packagesRoot, file).split(path.sep).join('/'))
      .sort();
  }

  it('limits listeners to local control, ownership, private IPC, loopback MCP, OAuth redirect and the agy Gemini proxy', () => {
    expect(matchingSources(LISTENER)).toEqual([
      'device/src/daemon/control-server.ts',
      'device/src/mcp/loopback-fronts.ts',
      'device/src/mcp/loopback-gateway.ts',
      'device/src/mcp/oauth-loopback.ts',
      'device/src/util/daemon-owner.ts',
      'platform/src/util/path-mutation-gate.ts',
      'platform/src/util/private-unix-socket.ts',
      'worker/src/adapters/antigravity/agy-gemini-proxy.ts',
      'worker/src/tool-authorization-ipc.ts',
    ]);
  });

  it('confines the single-use private pipe to owned runtime relays, agy reads and DSH catalog reads', () => {
    expect(matchingSources(/\bopenPrivatePipe\s*\(/u)).toEqual([
      'platform/src/util/private-unix-socket.ts',
      'worker/src/adapters/npm-acp/transport.ts',
    ]);
    expect(matchingSources(/\bopenCommandPipe\s*\(/u)).toEqual([
      'worker/src/adapters/antigravity/readers.ts',
      'worker/src/adapters/claude/stream-session.ts',
      'worker/src/adapters/codex/transport.ts',
      'worker/src/adapters/dsh/dsh-adapter.ts',
      'worker/src/adapters/npm-acp/transport.ts',
    ]);
  });
});
