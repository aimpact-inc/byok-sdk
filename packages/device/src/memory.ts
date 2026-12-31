import {
  AGENT_MEMORY_RECALL_TOOL_NAME,
  AGENT_MEMORY_SAVE_TOOL_NAME,
} from '@byok-sdk/runtime';
import { MOST_RESIDENT_BYTES } from '@byok-sdk/wire';
import type { AgentMemoryFilesystem } from './daemon/agent-memory-filesystem.js';
import {
  AGENT_MEMORY_MAX_SNAPSHOT_BYTES,
  AGENT_MEMORY_MAX_SNAPSHOT_FILES,
  agentMemoryHomeBinding,
  readAgentMemoryHomeInternalFile,
  type AgentMemoryHomeBinding,
} from './daemon/agent-memory.js';
import { readResidentMemory } from './resident-memory.js';

export type MemoryAccess = 'read' | 'read_write';

export interface AgentMemoryOptions {
  readonly homePath: string;
  readonly homeIdentity: AgentMemoryHomeBinding['homeIdentity'];
  readonly access: MemoryAccess;
  readonly project?: string;
  readonly filesystem?: AgentMemoryFilesystem;
}

/**
 * Rust-aligned `AgentMemory` facade over the 0.57.1 `MEMORY.md` / `notes/`
 * format and existing resident/snapshot memory readers.
 */
export class AgentMemory {
  static readonly RECALL = AGENT_MEMORY_RECALL_TOOL_NAME;
  static readonly SAVE = AGENT_MEMORY_SAVE_TOOL_NAME;
  static readonly MOST_RESIDENT_BYTES = MOST_RESIDENT_BYTES;
  static readonly MAX_SNAPSHOT_BYTES = AGENT_MEMORY_MAX_SNAPSHOT_BYTES;
  static readonly MAX_SNAPSHOT_FILES = AGENT_MEMORY_MAX_SNAPSHOT_FILES;

  readonly #binding: AgentMemoryHomeBinding;
  readonly #access: MemoryAccess;
  readonly #project: string | undefined;

  constructor(options: AgentMemoryOptions) {
    this.#binding = agentMemoryHomeBinding({
      canonicalHome: options.homePath,
      homeIdentity: options.homeIdentity,
      ...(options.filesystem === undefined ? {} : { filesystem: options.filesystem }),
    });
    this.#access = options.access;
    this.#project = options.project;
  }

  access(): MemoryAccess {
    return this.#access;
  }

  project(): string | undefined {
    return this.#project;
  }

  get binding(): AgentMemoryHomeBinding {
    return this.#binding;
  }

  async readResident() {
    return readResidentMemory(this.#binding.canonicalHome, this.#binding.homeIdentity);
  }

  async readInternalFile(fileName: string) {
    return readAgentMemoryHomeInternalFile(this.#binding, fileName);
  }
}
