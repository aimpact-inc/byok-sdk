import { beforeOutput, isLateChild } from './child-order.mjs';

// An OpenCode name corroborates OAR's class. Display text alone cannot authorize
// a model switch or tell the caller that its login or quota is invalid.
const quotaNames = new Set([
  'provider.free-limit', 'provider.go-limit', 'provider.budget-limit', 'provider.model-budget-limit', 'provider.quota',
]);

function supported(native, failure) {
  if (failure === 'runtime_exited') return native?.kind === 'process_exited';
  if (failure === 'auth') return native?.code === -32000;
  if (native?.code !== -32603) return false;
  const name = native.data?.errorName;
  if (failure === 'rate_limited') return name === 'provider.rate-limit';
  return failure === 'quota' && quotaNames.has(name);
}

function disposition(record) {
  if (isLateChild(record)) return 'late';
  if (record.kind !== 'frame' || record.body.type !== 'session/prompt/error') return;
  const { events, native } = record.body;
  const end = events.find(event => event.kind === 'turn_ended');
  if (end?.outcome.kind !== 'failed' || end.outcome.failure === 'unknown') return;
  if (!supported(native, end.outcome.failure)) return 'unknown';
  if (end.outcome.failure === 'rate_limited' && native.data[beforeOutput] === true) return 'pre-output';
}

// OAR can remove native payloads after live delivery. Retain just the decisions
// that differ from OAR, keyed by the original sequence number.
const decisions = new WeakMap();
export function indexOpenCodeRecords(session) {
  const index = new Map();
  decisions.set(session, index);
  session.rawEvents(record => {
    const action = disposition(record);
    if (action) index.set(record.seq, action);
  }, { sessionId: session.id, afterSeq: -1 });
}

export function openCodeRecord(record, session) {
  if (record.kind !== 'frame') return record;
  const { body } = record;
  const action = body.elided ? decisions.get(session)?.get(record.seq) : disposition(record);
  if (action === 'late') return { ...record, body: { ...body, type: body.type + '/after_answer', events: [] } };
  if (action === 'pre-output') return { ...record, body: { ...body, byokBeforeOutput: true } };
  if (action !== 'unknown') return record;
  const events = body.events.map(event => event.kind === 'turn_ended'
    ? { ...event, outcome: { kind: 'failed', failure: 'unknown', reason: event.outcome.reason } }
    : event);
  return { ...record, body: { ...body, events } };
}
