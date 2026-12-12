/**
 * Lossless touched-file observer for cross-topic conflict checks (#3049 item 8).
 *
 * Activity egress coalesces each <=250 ms progress batch to its latest event, dropping fast
 * `tool_use` -> `tool_result` bursts before they reach `server.tasks.timeline`. Wrapping each
 * `RuntimeAdapter`'s started `Session.events` observes every `tool_use` directly on the Host before
 * spill, batching, or egress coalescing, and persists touched file paths into `HostStore.topic_files`.
 */
import type { RuntimeAdapter, Session } from '@byok-sdk/client';
import { delegateAdmissionDetection } from '@byok-sdk/client/adapters';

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

/** Extracts distinct, non-URL file paths from a runtime `tool_use` input object. */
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

/**
 * Buffers touched-file reports emitted before the k8 domain binds the `Conversation` recorder,
 * then flushes them once on `bind` and forwards all later calls synchronously.
 */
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

function wrapSession(session: Session, taskId: string, onFiles: TaskFileRecorder): Session {
  const events: Session['events'] = {
    async *[Symbol.asyncIterator]() {
      for await (const event of session.events) {
        if (event.type === 'tool_use') {
          const paths = filesFromToolInput(event.input);
          if (paths.length) onFiles(taskId, paths);
        }
        yield event;
      }
    },
  };
  return {
    get sessionRef() { return session.sessionRef; },
    set sessionRef(value: string) { session.sessionRef = value; },
    events,
    steer: session.steer.bind(session),
    followUp: session.followUp.bind(session),
    interrupt: session.interrupt.bind(session),
    close: session.close.bind(session),
    ...(session.interactions === undefined ? {} : { interactions: session.interactions }),
    ...(session.capabilities === undefined ? {} : { capabilities: session.capabilities }),
    ...(typeof session.progressStartsMessage === 'function'
      ? { progressStartsMessage: session.progressStartsMessage.bind(session) } : {}),
    ...(typeof session.evidence === 'function' ? { evidence: session.evidence.bind(session) } : {}),
  };
}

/** Wraps a `RuntimeAdapter` so every `tool_use` on its started sessions reports touched file paths losslessly. */
export function observeAdapterFiles(adapter: RuntimeAdapter, onFiles: TaskFileRecorder): RuntimeAdapter {
  const wrapped: RuntimeAdapter = {
    descriptor: adapter.descriptor,
    detect: adapter.detect.bind(adapter),
    runtimeEnvironment: adapter.runtimeEnvironment.bind(adapter),
    ...(adapter.listModels === undefined ? {} : { listModels: adapter.listModels.bind(adapter) }),
    ...(adapter.accountUsage === undefined ? {} : { accountUsage: adapter.accountUsage.bind(adapter) }),
    ...(adapter.projectMcpEnvironment === undefined ? {} : { projectMcpEnvironment: adapter.projectMcpEnvironment.bind(adapter) }),
    async prepare(input) {
      const prepared = await adapter.prepare(input);
      if (prepared.kind !== 'prepared') return prepared;
      const { operation } = prepared;
      return {
        ...prepared,
        operation: {
          ...(operation.acquireSessionLease === undefined ? {} : { acquireSessionLease: operation.acquireSessionLease.bind(operation) }),
          ...(operation.resolveRuntimeLaunch === undefined ? {} : { resolveRuntimeLaunch: operation.resolveRuntimeLaunch.bind(operation) }),
          start: async startInput => wrapSession(await operation.start(startInput), startInput.manifest.taskId, onFiles),
        },
      };
    },
  };
  delegateAdmissionDetection(wrapped, adapter);
  return wrapped;
}
