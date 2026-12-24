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
  const clientSrc = path.resolve(here, '..');
  const keysSrc = path.resolve(here, '../../../keys/src');
  const LISTENER = /\bcreateServer\s*\(|\.listen\s*\(/u;

  function productionSources(root: string): string[] {
    return filesUnder(root).filter(
      (file) => file.endsWith('.ts') && !file.includes(`${path.sep}__tests__${path.sep}`) && !file.endsWith('.test.ts'),
    );
  }

  function matchingSources(pattern: RegExp) {
    return [...productionSources(clientSrc), ...productionSources(keysSrc)]
      .filter(file => pattern.test(readFileSync(file, 'utf8')))
      .map(file => path.relative(path.resolve(here, '../../..'), file).split(path.sep).join('/'))
      .sort();
  }

  it('limits listeners to local control, ownership, private IPC, loopback MCP, OAuth redirect and the agy Gemini proxy', () => {
    expect(matchingSources(LISTENER)).toEqual([
      'client/src/adapters/antigravity/agy-gemini-proxy.ts',
      'client/src/daemon/control-server.ts',
      'client/src/mcp/loopback-fronts.ts',
      'client/src/mcp/loopback-gateway.ts',
      'client/src/mcp/oauth-loopback.ts',
      'client/src/tool-authorization-ipc.ts',
      'client/src/util/daemon-owner.ts',
      'client/src/util/path-mutation-gate.ts',
      'client/src/util/private-unix-socket.ts',
    ]);
  });

  it('confines the single-use private pipe to owned runtime relays, agy reads and DSH catalog reads', () => {
    expect(matchingSources(/\bopenPrivatePipe\s*\(/u)).toEqual(['client/src/adapters/npm-acp/transport.ts', 'client/src/util/private-unix-socket.ts']);
    expect(matchingSources(/\bopenCommandPipe\s*\(/u)).toEqual([
      'client/src/adapters/antigravity/readers.ts',
      'client/src/adapters/claude/stream-session.ts',
      'client/src/adapters/codex/transport.ts',
      'client/src/adapters/dsh/dsh-adapter.ts',
      'client/src/adapters/npm-acp/transport.ts',
    ]);
  });
});
