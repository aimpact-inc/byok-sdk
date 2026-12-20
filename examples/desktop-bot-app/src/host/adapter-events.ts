/**
 * Every runtime event of every task, as its runtime session yields it: before the daemon spills, batches or coalesces
 * it for egress. A Host observer that must not miss an event (touched files, plugin tool results) wraps the composed
 * runtime adapters with {@link observeAdapterEvents}; the session passes each event on unchanged.
 */
import type { AgentEvent } from '@byok-sdk/protocol';
import type { RuntimeAdapter, Session } from '@byok-sdk/client';
import { delegateAdmissionDetection } from '@byok-sdk/client/adapters';

/** Sees each runtime event of task `taskId`; display-only message drafts are not runtime events and are not seen. */
export type AdapterEventObserver = (taskId: string, event: AgentEvent) => void;

function wrapSession(session: Session, taskId: string, observe: AdapterEventObserver): Session {
  const events: Session['events'] = {
    async *[Symbol.asyncIterator]() {
      for await (const event of session.events) {
        if (event.type !== 'message_draft_delta') observe(taskId, event);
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

/** Wraps a `RuntimeAdapter` so `observe` sees every runtime event of the sessions it starts. */
export function observeAdapterEvents(adapter: RuntimeAdapter, observe: AdapterEventObserver): RuntimeAdapter {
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
          start: async startInput => wrapSession(await operation.start(startInput), startInput.manifest.taskId, observe),
        },
      };
    },
  };
  delegateAdmissionDetection(wrapped, adapter);
  return wrapped;
}
