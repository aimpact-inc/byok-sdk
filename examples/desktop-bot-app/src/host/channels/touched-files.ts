/**
 * Which files the Bots of a topic work on, for the check for conflicts between topics. The session of the runtime tells
 * each use of a tool here, because the progress that the device sends to the Host leaves out short ones.
 */
import { BotError } from '@byok-sdk/bot-collaboration';
import { attemptId } from '@byok-sdk/kernel';
import type { Runtime } from '@byok-sdk/runtime';
import { type BotsHost, OWNER, purposeOf } from '../bots/contract.ts';
import type { HostStore } from '../store/store.ts';

const FILE_PATH_KEYS = [
  'path', 'file', 'file_path', 'filePath', 'target_file', 'targetFile', 'filename', 'old_path', 'new_path', 'TargetFile', 'AbsolutePath',
] as const;
const FILE_LIST_KEYS = ['paths', 'files', 'file_paths', 'filePaths'] as const;

export type TaskFileRecorder = (taskId: string, paths: readonly string[]) => void;

export interface LateTaskFileSink {
  readonly record: TaskFileRecorder;
  bind(recorder: TaskFileRecorder): void;
}

function isFilePath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed !== '' && !trimmed.startsWith('http://') && !trimmed.startsWith('https://');
}

/** The paths of files in the input of a tool, each once. A URL is none. */
export function filesFromToolInput(input: unknown): string[] {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return [];
  const record = input as Record<string, unknown>;
  const files = new Set<string>();
  for (const key of FILE_PATH_KEYS) {
    const value = record[key];
    if (isFilePath(value)) files.add(value.trim());
  }
  for (const key of FILE_LIST_KEYS) {
    const list = record[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) if (isFilePath(entry)) files.add(entry.trim());
  }
  return [...files];
}

/** Writes the files down for the topic to which a task belongs. Files of other work are left out. */
export function topicFileRecorder({ host, store }: {
  readonly host: Pick<BotsHost, 'tenant' | 'views'>;
  readonly store: Pick<HostStore, 'recordTopicFiles'>;
}): TaskFileRecorder {
  const record = async (taskId: string, paths: readonly string[]): Promise<void> => {
    const { thread } = await host.views.locate(host.tenant, OWNER, { attempt: attemptId(taskId) });
    const purpose = purposeOf(thread);
    if (purpose.kind === 'topic') store.recordTopicFiles(purpose.topic, paths);
  };
  return (taskId, paths) => {
    void record(taskId, paths).catch((error: unknown) => {
      if (error instanceof BotError && error.code === 'not_found') return;
      console.error('The files of a topic could not be written down:', error);
    });
  };
}

/** Keeps what comes before {@link LateTaskFileSink.bind}, because the adapters exist before the Bots. */
export function lateTaskFileSink(): LateTaskFileSink {
  let bound: TaskFileRecorder | undefined;
  const pending: Array<{ readonly taskId: string; readonly paths: readonly string[] }> = [];
  return {
    record(taskId, paths) {
      if (!paths.length) return;
      if (bound) {
        bound(taskId, paths);
        return;
      }
      pending.push({ taskId, paths: [...paths] });
    },
    bind(recorder) {
      if (bound !== undefined) throw new Error('Touched-files recorder is already bound');
      bound = recorder;
      for (const entry of pending.splice(0)) recorder(entry.taskId, entry.paths);
    },
  };
}

function wrapPreparedSession<T extends { readonly events: AsyncIterable<unknown> }>(
  session: T,
  taskId: string,
  onFiles: TaskFileRecorder,
): T {
  const events = {
    async *[Symbol.asyncIterator]() {
      for await (const event of session.events) {
        if (event !== null && typeof event === 'object') {
          const rec = event as { readonly kind?: unknown; readonly type?: unknown; readonly input?: unknown };
          if (rec.kind === 'tool_started' && rec.input !== null && typeof rec.input === 'object' && (rec.input as { kind?: unknown }).kind === 'whole') {
            let parsed: unknown;
            try { parsed = JSON.parse(String((rec.input as { text?: unknown }).text ?? '')); } catch { parsed = undefined; }
            const paths = filesFromToolInput(parsed);
            if (paths.length) onFiles(taskId, paths);
          } else if (rec.type === 'tool_use') {
            const paths = filesFromToolInput(rec.input);
            if (paths.length) onFiles(taskId, paths);
          }
        }
        yield event;
      }
    },
  };
  return Object.create(session, {
    events: { value: events, enumerable: true, configurable: true },
  }) as T;
}

type DriverHostLike = {
  readonly driverDescriptor?: unknown;
  readonly detect?: (signal?: AbortSignal) => Promise<unknown>;
  readonly runtimeEnvironment?: () => Promise<unknown>;
  readonly projectMcpEnvironment?: (env: Readonly<Record<string, string>>) => Readonly<Record<string, string>>;
  readonly listModels?: (options?: { signal?: AbortSignal }) => Promise<unknown>;
};

/** The same runtime, whose sessions also tell the files that each use of a tool names. */
export function observeAdapterFiles(runtime: Runtime, onFiles: TaskFileRecorder): Runtime {
  const host = runtime as Runtime & DriverHostLike;
  const wrapped: Runtime & DriverHostLike = {
    descriptor: () => runtime.descriptor(),
    probe: launch => runtime.probe(launch),
    ...(host.driverDescriptor === undefined ? {} : { driverDescriptor: host.driverDescriptor }),
    ...(host.detect === undefined ? {} : { detect: host.detect.bind(runtime) }),
    ...(host.runtimeEnvironment === undefined ? {} : { runtimeEnvironment: host.runtimeEnvironment.bind(runtime) }),
    ...(host.projectMcpEnvironment === undefined ? {} : { projectMcpEnvironment: host.projectMcpEnvironment.bind(runtime) }),
    ...(host.listModels === undefined ? {} : { listModels: host.listModels.bind(runtime) }),
    ...(runtime.accountStatus === undefined ? {} : { accountStatus: runtime.accountStatus.bind(runtime) }),
    ...(runtime.accountUsage === undefined ? {} : { accountUsage: runtime.accountUsage.bind(runtime) }),
    // Pure Runtime.Launch carries no attempt id; driver hosts supply taskId in prepare().start().
    start: (launch, signal) => runtime.start(launch, signal),
    ...(runtime.prepare === undefined ? {} : {
      async prepare(input) {
        const prepared = await runtime.prepare!(input);
        if (prepared.kind !== 'prepared') return prepared;
        const { operation } = prepared;
        return {
          ...prepared,
          operation: {
            ...(operation.acquireSessionLease === undefined ? {} : { acquireSessionLease: operation.acquireSessionLease.bind(operation) }),
            ...(operation.resolveRuntimeLaunch === undefined ? {} : { resolveRuntimeLaunch: operation.resolveRuntimeLaunch.bind(operation) }),
            start: async startInput => wrapPreparedSession(await operation.start(startInput), startInput.manifest.taskId, onFiles),
          },
        };
      },
    }),
  };
  return wrapped;
}
