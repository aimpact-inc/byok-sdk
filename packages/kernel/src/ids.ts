/**
 * The IDs of `byok_kernel::ids`. Each is a string that its own function has
 * checked, so one cannot stand in for another. A caller checks a string once,
 * where it arrives, and passes the ID on.
 *
 * An ID that wire v10 limits has the same limit here, so that no code that got
 * one refuses it later.
 */
import { ByokCoreError } from './errors.js';

function checked(name: string, value: string, max = Infinity, unit = 'bytes'): string {
  const length = unit === 'bytes' ? new TextEncoder().encode(value).length : value.length;
  // Postgres has no text with a NUL byte.
  if (length < 1 || length > max || value.includes('\0')) {
    const size = max === Infinity ? 'at least 1 byte' : `1 to ${max} ${unit}`;
    throw new ByokCoreError('id_invalid', `${name} must have ${size} and no NUL byte`);
  }
  return value;
}

/** One request of a user. The product chooses it, so a repeated request names the same run. */
export type RunId = string & { readonly __byokRunId: unique symbol };

/** @throws {ByokCoreError} code `id_invalid`. */
export function runId(value: string): RunId {
  return checked('RunId', value, 480) as RunId;
}

/** One dispatch of work to one installation. Wire v10 calls it `taskId` and does not limit it. */
export type AttemptId = string & { readonly __byokAttemptId: unique symbol };

/** @throws {ByokCoreError} code `id_invalid`. */
export function attemptId(value: string): AttemptId {
  return checked('AttemptId', value) as AttemptId;
}

/** One enrollment of a product on one machine. Wire v10 calls it `deviceId`. */
export type InstallationId = string & { readonly __byokInstallationId: unique symbol };

/** @throws {ByokCoreError} code `id_invalid`. */
export function installationId(value: string): InstallationId {
  return checked('InstallationId', value, 64, 'UTF-16 units') as InstallationId;
}

/** The Agent that owns the home and the sessions. */
export type AgentId = string & { readonly __byokAgentId: unique symbol };

/** @throws {ByokCoreError} code `id_invalid`. */
export function agentId(value: string): AgentId {
  return checked('AgentId', value, 160) as AgentId;
}

/** The brain that claimed an attempt, for example `codex`. */
export type Executor = string & { readonly __byokExecutor: unique symbol };

/** @throws {ByokCoreError} code `id_invalid`. */
export function executor(value: string): Executor {
  return checked('Executor', value, 128) as Executor;
}

/** Runs that only read the home of their Agent and must follow each other, for example those of one conversation. */
export type Lane = string & { readonly __byokLane: unique symbol };

/** @throws {ByokCoreError} code `id_invalid`. */
export function lane(value: string): Lane {
  return checked('Lane', value, 128) as Lane;
}

/** The digest of content that is stored elsewhere: at most `sha256:` and 64 digits. */
export type Digest = string & { readonly __byokDigest: unique symbol };

/** @throws {ByokCoreError} code `id_invalid`. */
export function digest(value: string): Digest {
  return checked('Digest', value, 71) as Digest;
}
