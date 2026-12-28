import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ConfiguredPathLinkError } from '@byok-sdk/platform';
import { foldNameAliases } from '@byok-sdk/platform/internal';
import { AGENT_HOME_DIRECTORY, AGENT_HOME_INTERNAL_DIRECTORY } from './agent-home.js';
import {
  assertDaemonStoreQuiescent,
  DaemonOwnerActiveError,
} from './util/daemon-owner.js';
import { type PathMutationGate, PathMutationGateBusyError, acquirePathMutationGate } from '@byok-sdk/platform';
import { acquirePathMutationGates, resolvePathWithoutCreate } from '@byok-sdk/platform/internal';

export class LocalStateRelocationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LocalStateRelocationError';
  }
}

export class LocalStateRelocationBusyError extends LocalStateRelocationError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LocalStateRelocationBusyError';
  }
}

export class LocalStateRelocationIntegrityError extends LocalStateRelocationError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LocalStateRelocationIntegrityError';
  }
}

export interface LocalStateRelocationInput {
  readonly productId: string;
  readonly sourceStoreDir: string;
  readonly sourceHostStorageRoot: string;
  readonly destinationStoreDir: string;
  readonly destinationHostStorageRoot: string;
}

export interface LocalStateRelocationLease extends LocalStateRelocationInput {
  release(): Promise<void>;
}

function assertProductId(value: string): void {
  if (typeof value !== 'string' || value.trim() === '' || /[\x00\r\n]/u.test(value)) {
    throw new LocalStateRelocationIntegrityError('productId must be a non-empty string without NUL or line breaks');
  }
}

function assertAbsolutePath(value: string, label: string): void {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00\r\n]/u.test(value)) {
    throw new LocalStateRelocationIntegrityError(`${label} must be an absolute path without NUL or line breaks`);
  }
  const segments = process.platform === 'win32' ? value.split(/[\\/]/u) : value.split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new LocalStateRelocationIntegrityError(`${label} must not contain lexical . or .. path segments`);
  }
}

async function assertNoSymlinkComponents(input: string, label: string): Promise<void> {
  const resolved = path.resolve(input);
  const parsed = path.parse(resolved);
  const components = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cursor = parsed.root;
  for (const component of components) {
    cursor = path.join(cursor, component);
    let stat: import('node:fs').Stats;
    try {
      stat = await fs.lstat(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new LocalStateRelocationIntegrityError(`${label} contains a symlink component: ${cursor}`);
    }
    if (!stat.isDirectory()) {
      throw new LocalStateRelocationIntegrityError(`${label} contains a non-directory component: ${cursor}`);
    }
  }
}

async function assertRequestedPathsRemainCanonical(
  requested: Omit<Required<LocalStateRelocationInput>, 'productId'>,
  canonical: Omit<Required<LocalStateRelocationInput>, 'productId'>,
): Promise<void> {
  for (const label of Object.keys(requested) as Array<keyof typeof requested>) {
    const requestedPath = requested[label];
    await assertNoSymlinkComponents(requestedPath, label);
    const currentCanonical = await resolvePathWithoutCreate(requestedPath);
    if (currentCanonical !== canonical[label]) {
      throw new LocalStateRelocationIntegrityError(`${label} changed during relocation acquisition`);
    }
  }
}

async function assertAgentHomeRootQuiescent(hostStorageRoot: string): Promise<void> {
  const agentsRoot = path.join(hostStorageRoot, AGENT_HOME_DIRECTORY);
  let rootStat: import('node:fs').Stats;
  try {
    rootStat = await fs.lstat(agentsRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new LocalStateRelocationIntegrityError(`Agent-home root is not a real directory: ${agentsRoot}`);
  }

  const entries = await fs.readdir(agentsRoot, { withFileTypes: true });
  for (const entry of entries) {
    const agentHome = path.join(agentsRoot, entry.name);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new LocalStateRelocationIntegrityError(`unexpected object in Agent-home root: ${agentHome}`);
    }
    const internalDir = path.join(agentHome, AGENT_HOME_INTERNAL_DIRECTORY);
    let internalStat: import('node:fs').Stats;
    try {
      internalStat = await fs.lstat(internalDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (!internalStat.isDirectory() || internalStat.isSymbolicLink()) {
      throw new LocalStateRelocationIntegrityError(`Agent internal state is not a real directory: ${internalDir}`);
    }
    const marker = path.join(internalDir, 'agent-home.lease');
    try {
      await fs.lstat(marker);
      throw new LocalStateRelocationBusyError(`Agent home has an active or unknown writer lease: ${agentHome}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
}

async function releaseFailures(gates: readonly PathMutationGate[]): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const gate of [...gates].reverse()) {
    try {
      await gate.release();
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

async function releaseAll(gates: readonly PathMutationGate[]): Promise<void> {
  const failures = await releaseFailures(gates);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'failed to release every local-state relocation gate');
}

function mapRelocationError(error: unknown): never {
  if (error instanceof LocalStateRelocationError) throw error;
  // The cause keeps release failures a partial gate acquisition joined to the error (#2002).
  if (error instanceof PathMutationGateBusyError || error instanceof DaemonOwnerActiveError) {
    throw new LocalStateRelocationBusyError(error.message, { cause: error });
  }
  throw new LocalStateRelocationIntegrityError(
    `local-state relocation preflight failed: ${error instanceof Error ? error.message : String(error)}`,
    { cause: error },
  );
}

async function acquire(input: LocalStateRelocationInput): Promise<LocalStateRelocationLease> {
  assertProductId(input.productId);
  assertAbsolutePath(input.sourceStoreDir, 'sourceStoreDir');
  assertAbsolutePath(input.sourceHostStorageRoot, 'sourceHostStorageRoot');
  assertAbsolutePath(input.destinationStoreDir, 'destinationStoreDir');
  assertAbsolutePath(input.destinationHostStorageRoot, 'destinationHostStorageRoot');

  const foldRoot = (value: string, label: string): string => {
    try {
      return foldNameAliases(value);
    } catch (error) {
      if (error instanceof ConfiguredPathLinkError) {
        throw new LocalStateRelocationIntegrityError(`${label}: ${error.message}`);
      }
      throw error;
    }
  };
  const requested = {
    productId: input.productId,
    sourceStoreDir: foldRoot(input.sourceStoreDir, 'sourceStoreDir'),
    sourceHostStorageRoot: foldRoot(input.sourceHostStorageRoot, 'sourceHostStorageRoot'),
    destinationStoreDir: foldRoot(input.destinationStoreDir, 'destinationStoreDir'),
    destinationHostStorageRoot: foldRoot(input.destinationHostStorageRoot, 'destinationHostStorageRoot'),
  };

  const requestedPaths = {
    sourceStoreDir: requested.sourceStoreDir,
    sourceHostStorageRoot: requested.sourceHostStorageRoot,
    destinationStoreDir: requested.destinationStoreDir,
    destinationHostStorageRoot: requested.destinationHostStorageRoot,
  };
  for (const [label, value] of Object.entries(requestedPaths)) {
    await assertNoSymlinkComponents(value, label);
  }

  const canonical = {
    productId: input.productId,
    sourceStoreDir: await resolvePathWithoutCreate(requested.sourceStoreDir),
    sourceHostStorageRoot: await resolvePathWithoutCreate(requested.sourceHostStorageRoot),
    destinationStoreDir: await resolvePathWithoutCreate(requested.destinationStoreDir),
    destinationHostStorageRoot: await resolvePathWithoutCreate(requested.destinationHostStorageRoot),
  };
  if (canonical.sourceStoreDir === canonical.destinationStoreDir) {
    throw new LocalStateRelocationIntegrityError('sourceStoreDir and destinationStoreDir must be distinct');
  }
  if (canonical.sourceHostStorageRoot === canonical.destinationHostStorageRoot) {
    throw new LocalStateRelocationIntegrityError('sourceHostStorageRoot and destinationHostStorageRoot must be distinct');
  }

  const canonicalPaths = {
    sourceStoreDir: canonical.sourceStoreDir,
    sourceHostStorageRoot: canonical.sourceHostStorageRoot,
    destinationStoreDir: canonical.destinationStoreDir,
    destinationHostStorageRoot: canonical.destinationHostStorageRoot,
  };
  await assertRequestedPathsRemainCanonical(requestedPaths, canonicalPaths);

  let gates: readonly PathMutationGate[] | undefined;
  try {
    // `service-lifecycle` once, before every `store` gate: a managed service
    // install holds it while the daemon it starts takes `store`, so taking
    // `store` first could wait on that install (#1097).
    gates = [await acquirePathMutationGate({ scope: 'service-lifecycle' }, { waitMs: 0 })];
    gates = [...gates, ...await acquirePathMutationGates([
      { scope: 'store', targetPath: canonical.sourceStoreDir },
      { scope: 'store', targetPath: canonical.destinationStoreDir },
      { scope: 'agent-home-root', targetPath: path.join(canonical.sourceHostStorageRoot, AGENT_HOME_DIRECTORY) },
      { scope: 'agent-home-root', targetPath: path.join(canonical.destinationHostStorageRoot, AGENT_HOME_DIRECTORY) },
    ])];

    await assertRequestedPathsRemainCanonical(requestedPaths, canonicalPaths);
    await assertDaemonStoreQuiescent(canonical.sourceStoreDir);
    await assertDaemonStoreQuiescent(canonical.destinationStoreDir);
    await assertAgentHomeRootQuiescent(canonical.sourceHostStorageRoot);
    await assertAgentHomeRootQuiescent(canonical.destinationHostStorageRoot);
  } catch (error) {
    const failures = gates === undefined ? [] : await releaseFailures(gates);
    if (failures.length > 0) {
      throw new LocalStateRelocationIntegrityError(
        'local-state relocation refusal also failed to release every gate',
        { cause: new AggregateError([error, ...failures], 'local-state relocation refusal and its gate release failures') },
      );
    }
    mapRelocationError(error);
  }

  const acquiredGates = gates;
  if (acquiredGates === undefined) {
    throw new LocalStateRelocationIntegrityError('local-state relocation gates were not established');
  }
  let released = false;
  let releaseAttempt: Promise<void> | undefined;
  return Object.freeze({
    ...requested,
    release: () => {
      if (released) return Promise.resolve();
      if (releaseAttempt !== undefined) return releaseAttempt;
      releaseAttempt = releaseAll(acquiredGates)
        .then(() => {
          released = true;
        })
        .catch((error: unknown) => {
          releaseAttempt = undefined;
          throw error;
        });
      return releaseAttempt;
    },
  });
}

export const localStateRelocation = Object.freeze({ acquire });
