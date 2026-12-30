import type { ToolFileScope } from '@byok-sdk/runtime/internal';
import type { MemoryFileScope } from '@byok-sdk/runtime/internal';
import {
  FileScopeGuardError,
  resolveFileScopeGrant,
  type FileScopeGrant,
  type FileScopeIo,
} from './file-scope-guard.js';
import type { SerializedFileScopeGrant } from './file-scope-serialization.js';

export {
  parseSerializedFileScopeGrant,
  serializeFileScopeGrant,
  type SerializedFileScopeGrant,
  type SerializedFileScopeRoot,
} from './file-scope-serialization.js';

export interface VerifySerializedFileScopeGrantOptions {
  readonly platform?: NodeJS.Platform;
  readonly io?: FileScopeIo;
}

/**
 * Re-resolve every serialized root before a session exists and prove the
 * resulting grant still has the exact digest the daemon admitted. A missing,
 * replaced, symlinked or cross-platform root fails closed here; the host never
 * creates a session with a scope it could not verify.
 *
 * This is the only part of the launch format that touches the filesystem; the
 * adapter serializes grants through file-scope-serialization.ts, which is
 * deliberately free of fs imports.
 */
export async function verifySerializedFileScopeGrant(
  serialized: SerializedFileScopeGrant,
  options: VerifySerializedFileScopeGrantOptions = {},
): Promise<FileScopeGrant> {
  const fileScope: ToolFileScope | MemoryFileScope = serialized.mode === 'workspaces'
    ? { mode: 'workspaces', roots: serialized.roots.map((root) => Object.freeze({ id: root.id, path: root.lexicalPath, access: root.access })) }
    : { mode: serialized.mode };
  let grant: FileScopeGrant;
  try {
    grant = await resolveFileScopeGrant({
      fileScope,
      home: { path: serialized.home.lexicalPath, identity: { dev: BigInt(serialized.home.dev), ino: BigInt(serialized.home.ino) } },
      attempt: serialized.run === undefined
        ? { homeAccess: 'writer' }
        : { homeAccess: 'memory-reader', cwd: serialized.run.lexicalPath },
      ...(serialized.skills === undefined ? {} : { skillsRoot: serialized.skills.lexicalPath }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      ...(options.io === undefined ? {} : { io: options.io }),
    });
  } catch (error) {
    if (error instanceof FileScopeGuardError) throw error;
    throw new FileScopeGuardError('file_scope_unavailable', 'io_error', { cause: error });
  }
  if (serialized.skills !== undefined
    && (grant.skills?.path !== serialized.skills.path || grant.skills.lexicalPath !== serialized.skills.lexicalPath
      || grant.skills.identity.dev.toString() !== serialized.skills.dev || grant.skills.identity.ino.toString() !== serialized.skills.ino)) {
    throw new FileScopeGuardError('file_scope_unavailable', 'root_identity_changed', { rootId: 'skills' });
  }
  if (grant.digest !== serialized.digest
    || grant.home.path !== serialized.home.path
    || grant.home.lexicalPath !== serialized.home.lexicalPath
    || grant.roots.length !== serialized.roots.length) {
    throw new FileScopeGuardError('file_scope_unavailable', 'root_identity_changed', { rootId: 'home' });
  }
  if (serialized.run !== undefined
    && (grant.run?.path !== serialized.run.path || grant.run.lexicalPath !== serialized.run.lexicalPath)) {
    throw new FileScopeGuardError('file_scope_unavailable', 'root_identity_changed', { rootId: 'run' });
  }
  for (let index = 0; index < grant.roots.length; index += 1) {
    const actual = grant.roots[index]!;
    const expected = serialized.roots[index]!;
    if (actual.id !== expected.id || actual.path !== expected.path || actual.lexicalPath !== expected.lexicalPath
      || actual.access !== expected.access) {
      throw new FileScopeGuardError('file_scope_unavailable', 'root_identity_changed', { rootId: expected.id });
    }
  }
  return grant;
}
