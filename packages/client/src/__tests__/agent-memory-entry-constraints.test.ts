/**
 * The `@byok-sdk/client/agent-memory` entry constraint list, made executable.
 *
 * This subpath exists for one reason: an embedded host — a product that runs
 * no daemon and owns no control socket — needs to compose the Agent-memory
 * service itself. Importing any memory symbol from the root entry instead
 * drags the daemon composition and transport layer in with it (the
 * root bundle is ~1.2 MB; this one is ~52 KB). That difference is not visible
 * in any behavioral test: it shows up as a host bundle that suddenly ships a
 * transport it never calls, or — much worse — as `connectControlClient`
 * becoming reachable and `shutdown`, approval resolution, and the raw task
 * event stream becoming public API in one line.
 *
 * So three properties are pinned here, at the source-module level:
 *
 * 1. The exact module graph reachable from the entry.
 * Runtime dependency policy is owned by api-surface/entries.json.
 * 3. The exact runtime export list of the entry.
 *
 * Each is an equality, not a subset check, on purpose: growing any of the
 * three should be a decision someone has to consciously reverse, not a side
 * effect of an unrelated import. `scripts/check-agent-memory-entry.mjs`
 * re-checks the same properties against the built bundle, where tree-shaking
 * and the tsup entry boundary — not this scan — decide what actually ships.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as agentMemoryEntry from '../agent-memory/index';
import { AgentMemoryError } from '@byok-sdk/protocol/agent-memory';

const SRC_ROOT = fileURLToPath(new URL('../', import.meta.url));
const ENTRY = path.join(SRC_ROOT, 'agent-memory', 'index.ts');

/** Drops comments so a scan sees declarations, not prose about declarations. */
function code(text: string): string {
  return text.replaceAll(/\/\*[\s\S]*?\*\//g, ' ').replaceAll(/(^|[^:])\/\/.*$/gm, '$1');
}

function resolveRelative(fromFile: string, specifier: string): string {
  const candidate = path.resolve(path.dirname(fromFile), specifier).replace(/\.js$/, '.ts');
  if (existsSync(candidate)) return candidate;
  throw new Error(`unresolved relative import ${specifier} from ${path.relative(SRC_ROOT, fromFile)}`);
}

interface ModuleGraph {
  readonly modules: readonly string[];
  readonly external: readonly string[];
  readonly sources: ReadonlyMap<string, string>;
}

function walkModuleGraph(entry: string): ModuleGraph {
  const sources = new Map<string, string>();
  const external = new Set<string>();
  const visit = (file: string): void => {
    const relative = path.relative(SRC_ROOT, file);
    if (sources.has(relative)) return;
    const text = code(readFileSync(file, 'utf8'));
    sources.set(relative, text);
    for (const [, specifier] of text.matchAll(/from\s+'([^']+)'/g)) {
      if (specifier === undefined) continue;
      if (specifier.startsWith('.')) visit(resolveRelative(file, specifier));
      else external.add(specifier);
    }
    for (const [, specifier] of text.matchAll(/import\(\s*'([^']+)'\s*\)/g)) {
      if (specifier === undefined) continue;
      if (specifier.startsWith('.')) visit(resolveRelative(file, specifier));
      else external.add(specifier);
    }
  };
  visit(entry);
  return { modules: [...sources.keys()].sort(), external: [...external].sort(), sources };
}

const GRAPH = walkModuleGraph(ENTRY);

describe('the embedded agent-memory entry module graph', () => {
  it('reaches exactly the memory authority, its filesystem backends, and the Agent-home constant', () => {
    // `mcp-server/*` is the SDK's single MCP server authority, reached because
    // `serveAgentMemoryMcpOverStdio` serves the two memory tools through it
    // instead of a fifth hand-rolled `node:readline` loop — which is why
    // `node:readline` left the external list below in the same change.
    //
    // `agent-home.ts` and its `path-mutation-gate` / `secure-dir` /
    // `exec-runner` tail are here for one value: `AGENT_HOME_INTERNAL_DIRECTORY`,
    // which `daemon/agent-memory.ts` imports to place its internal audit state.
    // They are inert at runtime for an embedded host — nothing on this entry
    // calls them — and splitting that constant into a leaf module would be a
    // change to the Agent-home boundary, not to this entry. If this list needs
    // to grow, say why in the same commit.
    //
    // `agent-home-readers.ts` joined that inert tail with #317: `agent-home.ts`
    // imports the reader run-directory name check from it. It adds no
    // external import, and nothing on this entry calls it.
    // #603 adds a data-only release pin: embedded helper verification must bind
    // copied assets to the same SDK build without importing daemon composition.
    // #1105 deleted `pruneReaderRuns`, so the reader-run retention policy
    // (`agent-home-reader-retention.ts`) left this tail.
    // #1058 reuses canonical memory tool names from `sdk-reserved-mcp.ts`
    // in the MCP server and adapter grants. That import-free name authority
    // adds no runtime dependency, I/O, or embedded public export.
    // #1099 moves the memory tool table to `agent-memory/tool-manifest.ts` so
    // the prepared capability and the stdio server share it without the lower
    // agent-memory layer importing the bin entry; `util/exec-runner.ts` carries
    // the shared `execFile` primitive under the same slice. #1244 moves the
    // stdio server itself into `agent-memory/mcp-server.ts`, so the entry no
    // longer reaches `bin/` at all. #1304: `util/exec-runner.ts` starts system
    // tools from `@byok-sdk/core/system-tool`, whose Node-only entry imports `node:fs` and `node:path`.
    // #1687: agent-home.ts folds configured roots through the leaf util/fold-name-aliases.ts.
    // #1759: agent-home.ts and path-mutation-gate.ts walk to the deepest existing ancestor through the leaf util/existing-ancestor.ts (node:fs/node:path only).
    // #2018: agent-home.ts releases its gates through the leaf util/with-release.ts, which imports only util/path-mutation-gate.ts.
    // #2200 splits the helper facade into its private implementation and probe
    // outcome/budget leaf. Both stay within memory filesystem authority.
    // The stdio server's frame ceiling is the import-free leaf mcp/frame-limit.ts, shared with the MCP client.
    // #2348: agent-home.ts records and judges lease writers through
    // agent-home-writer.ts, which reads the machine identifier through
    // util/machine-id.ts and runs its probes through the leaf
    // util/system-command.ts, moved out of the device credential store so no
    // credential surface comes along. Inert here like the rest of this tail.
    // #2396: mcp-server/index.ts imports call-frame.ts to encode tool results;
    // its only import is a type from the already-reachable dispatch.ts.
    // #3096: agent-home.ts splits its internal filesystem, lease-marker,
    // execution-lease, and projection helpers into sibling modules. All four
    // remain inert on this entry and add no external import or runtime code.
    // mcp-server/types.ts holds the transport-neutral MCP tool type aliases
    // extracted from mcp-server/index.ts; it emits no runtime code or imports.
    expect(GRAPH.modules).toEqual([
      'agent-home-execution.ts',
      'agent-home-fs.ts',
      'agent-home-lease-markers.ts',
      'agent-home-projection.ts',
      'agent-home-readers.ts',
      'agent-home-writer.ts',
      'agent-home.ts',
      'agent-memory/index.ts',
      'agent-memory/mcp-server.ts',
      'agent-memory/tool-manifest.ts',
      'daemon/agent-memory-filesystem.ts',
      'daemon/agent-memory-fs-helper-internal.ts',
      'daemon/agent-memory-fs-helper.ts',
      'daemon/agent-memory-helper-probe.ts',
      'daemon/agent-memory-home-check.ts',
      'daemon/agent-memory-start-record.ts',
      'daemon/agent-memory.ts',
      'daemon/memory-guidance.ts',
      'daemon/outbound-error.ts',
      'mcp-server/call-frame.ts',
      'mcp-server/dispatch.ts',
      'mcp-server/framing.ts',
      'mcp-server/index.ts',
      'mcp-server/types.ts',
      'mcp/frame-limit.ts',
      'resident-memory.ts',
      'sdk-reserved-mcp.ts',
      'util/agent-memory-helper-digest.ts',
      'util/agent-memory-helper-release-pin.ts',
      'util/agent-memory-helper-release.ts',
      'util/atomic-write.ts',
      'util/existing-ancestor.ts',
      'util/fold-name-aliases.ts',
      'util/machine-id.ts',
      'util/path-mutation-gate.ts',
      'util/private-unix-socket.ts',
      'util/system-command.ts',
      'util/with-release.ts',
    ]);
  });

  it('never reaches the daemon composition, the control client, or a transport', () => {
    const forbidden = [
      'create-daemon',
      'control-client',
      'control-server',
      'control-protocol',
      'long-poll-transport',
      'connection-manager',
      'http-client',
      'assertion-client',
      'task-runner',
      'auth-manager',
      'observer',
      'presence-publisher',
    ];
    for (const module of GRAPH.modules) {
      for (const name of forbidden) {
        expect(module, `${module} is a forbidden daemon module`).not.toContain(name);
      }
    }
  });

  it('names no control-client or daemon composition symbol in any reachable source', () => {
    for (const [module, text] of GRAPH.sources) {
      expect(text, module).not.toContain('connectControlClient');
      expect(text, module).not.toMatch(/\bControlClient\b/);
      expect(text, module).not.toContain('createDaemon');
      expect(text, module).not.toMatch(/from\s+'ws'/);
    }
  });

  it('scans a non-trivial graph', () => {
    // The equality assertions above prove nothing if the walker silently
    // stopped at the entry file.
    expect(GRAPH.modules.length).toBeGreaterThan(5);
    expect(GRAPH.sources.get('daemon/agent-memory.ts')).toContain('class AgentMemoryService');
  });
});

describe('the embedded agent-memory public surface', () => {
  it('exports exactly the composition set an embedded host needs', () => {
    expect(Object.keys(agentMemoryEntry).sort()).toEqual([
      'AGENT_MEMORY_GUIDANCE',
      'AGENT_MEMORY_RECALL_TOOL_NAME',
      'AGENT_MEMORY_SAVE_TOOL_NAME',
      'AgentMemoryRevisionConflictError',
      'AgentMemoryService',
      'captureAgentMemorySnapshot',
      'checkAgentMemoryHome',
      'isAgentMemoryFilesystemHelperSupported',
      'isAgentMemorySecureFilesystemAvailable',
      'openAgentMemoryFilesystemHelper',
      'prependAgentMemoryGuidance',
      'resolveAgentMemoryFilesystemHelper',
      'serveAgentMemoryMcpOverStdio',
    ]);
  });

  it('exposes no hosted-projection surface', () => {
    // Projection is a network surface and its credential-blind transport does
    // not exist yet. An embedded host gets `captureAgentMemorySnapshot` and no
    // way to send the result anywhere from this package.
    const entrySource = code(readFileSync(ENTRY, 'utf8'));
    for (const symbol of [
      'snapshotAndProjectAgentMemory',
      'AgentMemoryRedactedOutbox',
      'AgentMemoryHostedProjection',
      'AgentMemoryProjectionPort',
      'AgentMemoryProjectionGrant',
      'AgentMemoryRedactor',
      'AGENT_MEMORY_OUTBOX_FILENAME',
    ]) {
      expect(Object.keys(agentMemoryEntry), symbol).not.toContain(symbol);
      expect(entrySource, symbol).not.toContain(symbol);
    }
  });

  it('touches no provider credential surface', () => {
    // The credential-isolation invariant, restated where it is cheapest to
    // check: the memory surface never had a provider credential in it, and
    // this entry must not be the thing that introduces one.
    for (const [module, text] of GRAPH.sources) {
      expect(text, module).not.toMatch(/\bdevice-credential-store\b/);
      expect(text, module).not.toMatch(/\bproviderCredential\b/);
      expect(text, module).not.toMatch(/\bapiKey\b/);
    }
  });

  it('keeps the daemon platform gate exactly as the daemon uses it', () => {
    // Platform semantics are inherited, not restated: `win32` has a secure
    // backend only on x64 and only with a host-configured helper.
    const gate = GRAPH.sources.get('daemon/agent-memory.ts') ?? '';
    expect(gate).toContain("process.platform === 'linux'");
    expect(gate).toContain("process.platform === 'darwin'");
    expect(gate).toContain("(process.platform === 'win32' && process.arch === 'x64')");
    expect(typeof agentMemoryEntry.isAgentMemorySecureFilesystemAvailable(false)).toBe('boolean');
    if (process.platform === 'win32') {
      expect(agentMemoryEntry.isAgentMemorySecureFilesystemAvailable(false)).toBe(false);
      expect(agentMemoryEntry.isAgentMemorySecureFilesystemAvailable(true)).toBe(process.arch === 'x64');
    }
  });

  it('rejects an inexact task context before touching the filesystem', () => {
    const service = new agentMemoryEntry.AgentMemoryService({
      taskId: '',
      tenantId: 'tenant',
      deviceId: 'device',
      agentRef: { agentId: 'agent', profileRevision: 'rev' },
      sessionRef: 'session',
      runtimeId: 'runtime',
      canonicalHome: '/nonexistent/home',
      leaseId: 'lease',
      homeIdentity: { dev: 1n, ino: 2n },
    });
    return expect(service.recall({ path: 'MEMORY.md' })).rejects.toBeInstanceOf(AgentMemoryError);
  });
});
