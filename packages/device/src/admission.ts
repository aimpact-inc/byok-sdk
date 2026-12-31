import type { ToolGate } from '@byok-sdk/runtime';
import type { Download } from './blobs.js';
import type { Runtimes } from './runtimes.js';
import type { Skills } from './skills.js';
import type { TaskOutbox } from './tasks.js';
import type { Toolsets } from './toolsets.js';

export interface TaskAdmissionOptions {
  readonly runtimes: Runtimes;
  readonly env: Readonly<Record<string, string>>;
  readonly hostApproves: boolean;
  readonly blobs: Download;
  readonly outbox: TaskOutbox;
  readonly toolsets?: Toolsets;
  readonly skills?: Skills;
  readonly searchGate?: ToolGate;
}

const liveRuntimes = new WeakMap<TaskAdmission, () => Runtimes>();

/** Binds a dynamic runtime view (for live engine consent) without changing the public constructor. */
export function bindTaskAdmissionRuntimes(admission: TaskAdmission, getRuntimes: () => Runtimes): void {
  liveRuntimes.set(admission, getRuntimes);
}

/**
 * Rust-aligned `TaskAdmission` builder joining offers with configured runtimes,
 * toolsets, skills, environment, and search gate. Permissions stay unchanged
 * per #3610.
 */
export class TaskAdmission {
  readonly #options: TaskAdmissionOptions;

  constructor(options: TaskAdmissionOptions) {
    this.#options = { ...options, env: { ...options.env } };
  }

  get runtimes(): Runtimes {
    return liveRuntimes.get(this)?.() ?? this.#options.runtimes;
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
    const getter = liveRuntimes.get(this);
    if (getter !== undefined) liveRuntimes.set(next, getter);
    return next;
  }
}
