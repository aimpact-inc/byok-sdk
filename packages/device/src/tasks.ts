import {
  AGENT_HOME_PROJECTION_CAPABILITY,
  AGENT_HOME_READERS_CAPABILITY,
  AGENT_MEMORY_SELECTION_CAPABILITY,
  EXTENDED_TOOLSET_SELECTION_CAPABILITY,
} from '@byok-sdk/wire/internal';
import {
  AGENT_EGRESS_FRESH_SESSION_CAPABILITY,
  AGENT_EGRESS_POLICY_CAPABILITY,
  AGENT_EGRESS_RELIABLE_ACK_CAPABILITY,
  AGENT_INPUT_PREPARATION_CAPABILITY,
  AGENT_MESSAGE_EGRESS_CAPABILITY,
  SKILL_SELECTION_CAPABILITY,
} from '@byok-sdk/wire';
import type { Upload } from './blobs.js';
import type { Profiles } from './profiles.js';

export const SEALED_CAPABILITY = 'sealed-v1';

export const CAPABILITIES = [
  AGENT_HOME_PROJECTION_CAPABILITY,
  AGENT_HOME_READERS_CAPABILITY,
  AGENT_MEMORY_SELECTION_CAPABILITY,
  AGENT_MESSAGE_EGRESS_CAPABILITY,
  AGENT_EGRESS_POLICY_CAPABILITY,
  AGENT_EGRESS_FRESH_SESSION_CAPABILITY,
  AGENT_EGRESS_RELIABLE_ACK_CAPABILITY,
  EXTENDED_TOOLSET_SELECTION_CAPABILITY,
  SKILL_SELECTION_CAPABILITY,
] as const;

export function capabilities(): readonly string[] {
  return [...CAPABILITIES];
}

export function capabilitiesWithPrepared(): readonly string[] {
  return [...CAPABILITIES, AGENT_INPUT_PREPARATION_CAPABILITY];
}

export interface Assignment {
  readonly agentId?: string;
  readonly profileRevision?: string;
  readonly runtimeId?: string;
  readonly requiredToolsets?: readonly string[];
  readonly requiredSkills?: readonly string[];
  readonly homeAccess?: 'memory-writer' | 'memory-reader';
  readonly memoryMode?: 'none' | 'read' | 'read-write';
  readonly readOnly?: boolean;
  readonly project?: string;
}

export class TaskOutbox {
  readonly #upload: Upload | undefined;
  readonly #profiles: Profiles;

  constructor(profiles: Profiles, upload?: Upload) {
    this.#profiles = profiles;
    this.#upload = upload;
  }

  get profiles(): Profiles {
    return this.#profiles;
  }

  get upload(): Upload | undefined {
    return this.#upload;
  }
}

export interface TasksSnapshotSource {
  tasks(): readonly unknown[];
  subscribe(listener: (event: unknown) => void): () => void;
}

/**
 * Rust-aligned `Tasks` facade routing live task snapshots and events from the
 * device execution engine while keeping `TaskOutbox` and `Profiles` connected.
 */
export class Tasks {
  readonly #outbox: TaskOutbox;
  readonly #source: TasksSnapshotSource;

  constructor(outbox: TaskOutbox, source: TasksSnapshotSource) {
    this.#outbox = outbox;
    this.#source = source;
  }

  get outbox(): TaskOutbox {
    return this.#outbox;
  }

  list(): readonly unknown[] {
    return this.#source.tasks();
  }

  subscribe(listener: (event: unknown) => void): () => void {
    return this.#source.subscribe(listener);
  }
}
