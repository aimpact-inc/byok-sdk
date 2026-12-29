/**
 * Which files the Bots of a topic work on, for the check for conflicts between topics. The session of the runtime tells
 * each use of a tool here, because the progress that the device sends to the Host leaves out short ones.
 */
import { BotError } from '@byok-sdk/bot-collaboration/next';
import { attemptId } from '@byok-sdk/kernel';
import type { RuntimeAdapter, Session } from '@byok-sdk/runtime';
import { delegateAdmissionDetection } from '@byok-sdk/runtime';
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

/** The same adapter, whose sessions also tell the files that each use of a tool names. */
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
