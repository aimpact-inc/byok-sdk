import type { ToolGate } from '@byok-sdk/brain';
import type { Download } from './blobs.js';
import type { Brains } from './runtimes.js';
import type { Skills } from './skills.js';
import type { TaskOutbox } from './tasks.js';
import type { Toolsets } from './toolsets.js';

export interface TaskAdmissionOptions {
  readonly brains: Brains;
  readonly env: Readonly<Record<string, string>>;
  readonly hostApproves: boolean;
  readonly blobs: Download;
  readonly outbox: TaskOutbox;
  readonly toolsets?: Toolsets;
  readonly skills?: Skills;
  readonly searchGate?: ToolGate;
}

const liveBrains = new WeakMap<TaskAdmission, () => Brains>();

/** Binds a dynamic brain view (for live engine consent) without changing the public constructor. */
export function bindTaskAdmissionBrains(admission: TaskAdmission, getBrains: () => Brains): void {
  liveBrains.set(admission, getBrains);
}

/**
 * Rust-aligned `TaskAdmission` builder joining offers with configured brains,
 * toolsets, skills, environment, and search gate. Permissions stay unchanged
 * per #3610.
 */
export class TaskAdmission {
  readonly #options: TaskAdmissionOptions;

  constructor(options: TaskAdmissionOptions) {
    this.#options = { ...options, env: { ...options.env } };
  }

  get brains(): Brains {
    return liveBrains.get(this)?.() ?? this.#options.brains;
  }

  get env(): Readonly<Record<string, string>> {
    return this.#options.env;
  }

  get hostApproves(): boolean {
    return this.#options.hostApproves;
  }

  get blobs(): Download {
    return this.#options.blobs;
  }

  get outbox(): TaskOutbox {
    return this.#options.outbox;
  }

  get toolsets(): Toolsets | undefined {
    return this.#options.toolsets;
  }

  get skills(): Skills | undefined {
    return this.#options.skills;
  }

  get searchGate(): ToolGate | undefined {
    return this.#options.searchGate;
  }

  withSearchGate(gate: ToolGate): TaskAdmission {
    return this.#derive({ ...this.#options, searchGate: gate });
  }

  withToolsets(toolsets: Toolsets): TaskAdmission {
    return this.#derive({ ...this.#options, toolsets });
  }

  withSkills(skills: Skills): TaskAdmission {
    return this.#derive({ ...this.#options, skills });
  }

  #derive(options: TaskAdmissionOptions): TaskAdmission {
    const next = new TaskAdmission(options);
    const getter = liveBrains.get(this);
    if (getter !== undefined) liveBrains.set(next, getter);
    return next;
  }
}
