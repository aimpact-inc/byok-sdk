import type { AgentHomeLease } from '../agent-home.js';
import type { AgentMemoryFilesystem } from './agent-memory-filesystem.js';
import { openAgentMemoryFilesystemHelper } from './agent-memory-fs-helper.js';
import { verifyAgentMemoryFilesystemHelper } from '../util/agent-memory-helper-release.js';

/**
 * What one memory filesystem backend has PROVEN. A missing proof fails closed:
 * without `strictLedgerBarrier` the daemon does not advertise commit on success.
 */
export interface AgentMemoryBackend {
  /** Omitted for the native Linux descriptor backend. */
  readonly openFilesystem?: (lease: Pick<AgentHomeLease, 'canonicalHome' | 'homeIdentity'>) => Promise<AgentMemoryFilesystem>;
  /**
   * A successful write proves durable bytes, metadata and name changes.
   * Linux requires temp fsync, rename and directory fsync. Windows requires
   * model S proof for ledger, memory replace/delete and new parent directories
   * under process crash, OS crash and power loss. File flush alone is not B,
   * so the Windows helper backend reports `false`.
   */
  readonly strictLedgerBarrier: boolean;
}

/**
 * Native Linux descriptor backend: the memory CAS and the ledger writes use the
 * strict directory-fsync variant.
 */
export const NATIVE_AGENT_MEMORY_BACKEND: AgentMemoryBackend = Object.freeze({
  strictLedgerBarrier: true,
});

/**
 * SDK release helper: verified Mach-O or PE code and pre-rename CAS. Only the
 * macOS helper has the strict barrier proof. Windows has no OS-crash or
 * power-loss proof.
 */
export function helperAgentMemoryBackend(helperBin: string, ancestorRoot: string, assetRoot?: string): AgentMemoryBackend {
  const verifiedBin = verifyAgentMemoryFilesystemHelper(helperBin, assetRoot);
  return Object.freeze<AgentMemoryBackend>({
    openFilesystem: (lease) => openAgentMemoryFilesystemHelper({
      helperBin: verifiedBin,
      assetRoot,
      ancestorRoot,
      canonicalHome: lease.canonicalHome,
      homeIdentity: lease.homeIdentity,
    }),
      strictLedgerBarrier: process.platform !== 'win32',
  });
}
