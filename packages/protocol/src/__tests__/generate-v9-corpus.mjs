#!/usr/bin/env node
/** Regenerate the synthesized v9 corpus rows, preserving independently appended lines. */
import { readFileSync, writeFileSync } from 'node:fs';

const golden = name => new URL(`./golden/${name}`, import.meta.url);
const readLines = name => readFileSync(golden(name), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
const writeLines = (name, rows) => writeFileSync(golden(name), `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);

const policyByHarness = {
  claude: { state: 'allow', minimumVersion: '2.1.336' },
  codex: { state: 'block', minimumVersion: '0.174.0' },
  grok: { state: 'allow', minimumVersion: '1.0.100' },
  other: { state: 'block', minimumVersion: '1.0.0' },
};

function discovery(payload) {
  const next = { ...payload };
  if (next.protocolVersions !== undefined) next.protocolVersions = next.protocolVersions.map(v => v === 8 ? 9 : v);
  if (next.harnesses !== undefined) {
    next.harnesses = next.harnesses.map(({ versionPolicy, ...harness }) => {
      const policy = versionPolicy === undefined ? undefined : policyByHarness[harness.id];
      if (policy === undefined) return harness;
      return {
        ...harness,
        ...(policy.state === 'allow' ? { version: policy.minimumVersion } : {}),
        versionPolicy: policy,
      };
    });
  }
  return next;
}

function envelope(previous) {
  return { ...previous, v: 9, payload: previous.type === 'conn.hello' ? discovery(previous.payload) : previous.payload };
}

function httpValue(surface, value) {
  if (surface === 'PresencePublishRequest') return discovery(value);
  if (surface === 'MessagesSendRequest') return { ...value, messages: value.messages.map(envelope) };
  if (surface === 'EventsPollResponse') return { ...value, events: value.events.map(envelope) };
  return value;
}

const agyExecutor = { id: 'agy' };
const agyUsage = {
  runtime: agyExecutor.id,
  promptTokens: 120,
  completionTokens: 45,
  clientVersion: '0.49.0',
  reportedAt: '2026-01-02T00:05:00.000Z',
};
const agyContent = {
  requestId: '00000000-0000-4000-8000-000000004211',
  surface: 'workspace',
  actor: { kind: 'user', id: 'golden-1' },
  agentRef: { agentId: 'golden-1', profileRevision: 'golden-1' },
  sessionRef: 'agy-session-golden',
  runtime: agyExecutor.id,
  cwd: '/workspace/golden',
  policyRevision: 'golden-1',
  target: 'golden-1',
  mimeType: 'text/plain',
  decodeAs: 'bytes',
};
const agyReceipt = { ...agyContent, eventId: agyContent.requestId, cursor: 1 };
const contentHash = `sha256:${'c'.repeat(64)}`;
const v8Envelopes = readLines('v8.envelopes.ndjson');
const agySealedTerminals = ['task.complete', 'task.fail', 'task.cancelled'].map(type => {
  const template = v8Envelopes.find(row => row.type === type && row.payload.sealed && row.payload.usage?.runtime === 'codex');
  return [type, { ...template.payload, executor: agyExecutor, usage: agyUsage }, { task_id: template.task_id }];
});
const agyEnvelopes = [
  ['task.claim', { deviceId: 'golden-1', executor: agyExecutor }, { task_id: 'task-golden-agy-complete' }],
  ['task.complete', { executor: agyExecutor, summary: 'done', sessionRef: agyContent.sessionRef, usage: agyUsage }, { task_id: 'task-golden-agy-complete' }],
  ['task.fail', { executor: agyExecutor, reason: 'runtime failed', retryable: false, usage: agyUsage }, { task_id: 'task-golden-agy-fail' }],
  ['task.cancelled', { executor: agyExecutor, reason: 'operator cancelled', usage: agyUsage }, { task_id: 'task-golden-agy-cancelled' }],
  ['agent.content.read', { ...agyContent, policy: { maxBytes: 1, allowedMimeTypes: ['text/plain'] } }, { seq: 1 }],
  ['agent.content.receipt', {
    ...agyReceipt,
    decision: 'allowed',
    byteCount: 1,
    contentHash,
    blobRef: { blobId: 'golden-1', contentHash, size: 1, contentType: 'text/plain' },
  }, {}],
  ['agent.content.receipt', { ...agyReceipt, decision: 'denied', byteCount: 0, reason: 'byte-limit' }, {}],
  ...agySealedTerminals,
].map(([type, payload, routing], index) => ({
  v: 9,
  id: `00000000-0000-4000-8000-${String(4201 + index).padStart(12, '0')}`,
  ts: agyUsage.reportedAt,
  type,
  ...routing,
  payload,
}));

const sealedDecline = v8Envelopes.find(row => row.type === 'task.decline' && row.payload.sealed && row.payload.code === 'agent_home_reader_busy');
const readerDeclines = [
  { reason: 'Reader handoff is unavailable', retryable: false, code: 'reader_session_unavailable' },
  { ...sealedDecline.payload, retryable: false, code: 'reader_session_unavailable' },
].map((payload, index) => ({
  ...envelope(sealedDecline), id: `00000000-0000-4000-8000-00000000421${2 + index}`, payload,
}));
const writerOffer = v8Envelopes.find(row => row.type === 'task.offer' && row.payload.instruction
  && row.payload.sealing === undefined && row.payload.homeAccess === undefined && row.payload.session.mode === 'fresh');
const coordinatorTask = { task_id: 'task-golden-coordinator' };
const coordinatorRows = [
  { ...envelope(writerOffer), ...coordinatorTask, id: '00000000-0000-4000-8000-000000004214',
    payload: { ...writerOffer.payload, coordinator: true } },
  { ...envelope(sealedDecline), ...coordinatorTask, id: '00000000-0000-4000-8000-000000004215',
    payload: { reason: 'Runtime does not support coordinator offers', retryable: false, code: 'coordinator_unsupported' } },
  { ...envelope(sealedDecline), id: '00000000-0000-4000-8000-000000004216',
    payload: { ...sealedDecline.payload, retryable: false, code: 'coordinator_unsupported' } },
];
const envelopes = new Map(readLines('v9.envelopes.ndjson').map(row => [row.id, row]));
const readerHarness = { id: 'pi', readerResourceFolders: true, capabilities: { resume: true, selectionModes: ['device-default'], effort: false } };
const readerDiscovery = { harnesses: [readerHarness] };
const hello = v8Envelopes.find(row => row.type === 'conn.hello');
const readerHello = {
  ...envelope(hello),
  id: '00000000-0000-4000-8000-000000004217',
  payload: { ...discovery(hello.payload), ...readerDiscovery },
};
for (const row of [...v8Envelopes.map(envelope), ...agyEnvelopes, ...readerDeclines, ...coordinatorRows, readerHello]) {
  envelopes.set(row.id, row);
}
writeLines('v9.envelopes.ndjson', [...envelopes.values()]);

const hex = digit => digit.repeat(64);
const preparationIds = {
  requestId: '00000000-0000-4000-8000-000000004301',
  agentRef: { agentId: 'golden-1', profileRevision: 'golden-1' },
  profileId: 'profile-golden',
  policyRevision: 'limits-golden',
};
const preparationTarget = { endpoint: 'https://provider.example/v1', modelId: 'model-golden' };
/** An npm package closure, and a runtime that is one program. */
const packageRuntime = {
  packageName: '@earendil-works/pi-coding-agent',
  packageVersion: '1.9.1',
  tarballIntegrity: 'sha512-Z29sZGVu',
  provenanceDigest: hex('a'),
  closureDigest: hex('b'),
  upstreamCommit: '1'.repeat(40),
  envelopeFormat: 'byok.pi.prepared-input',
  requestFormat: 'byok.pi.openai-completions.request',
  compilerVersion: 4,
};
const programRuntime = { name: 'pi-runtime', version: '0.1.0', commit: '2'.repeat(40) };
const residual = ['constant', 'boolean', 'bounded_integer', 'bounded_number', 'finite_number', 'closed_enum',
  'nonempty_string', 'object_shape'].map(valueClass => ({ key: `key_${valueClass}`, valueClass }));
const rulingFor = ruledRuntime => ({
  revision: 'ruling-golden', ruledRuntime, ruledTarget: preparationTarget, ruledResidualKeys: [],
});
const accountingPolicyRef = rulingFor(`${programRuntime.name}@${programRuntime.version}+${programRuntime.commit}`);
const packageRuling = {
  ...rulingFor(`${packageRuntime.packageName}@${packageRuntime.packageVersion}+${packageRuntime.closureDigest}.compiler-${packageRuntime.compilerVersion}`),
  ruledResidualKeys: residual.map(({ key }) => key),
};
const preparedArtifact = {
  requestDigest: hex('c'), envelopeDigest: hex('d'), toolManifestDigest: hex('e'), requestBytes: 1024, projectionBytes: 1024,
  projection: { version: 3, kind: 'content_complete', digest: hex('c') },
  residual: [], observationDigest: hex('e'), toolBindingDigest: hex('e'), toolNames: ['mcp__golden__read'],
};
const residualArtifact = {
  ...preparedArtifact, projectionBytes: 900, projection: { ...preparedArtifact.projection, digest: hex('8') }, residual,
};
const preparedCounter = {
  method: 'provider-count', methodVersion: '1', authority: 'provider', value: 256, coverage: { covered: true },
  providerEvidence: {
    projectionDigest: hex('8'), ...preparationTarget,
    asserted: { httpStatus: 200, usageFields: { prompt_tokens: 256 }, responseDigest: hex('f') },
  },
  target: preparationTarget, calledAt: '2026-01-02T00:00:01.000Z', completedAt: '2026-01-02T00:00:02.000Z',
};
function preparationReceipt({ state = 'prepared', reasons = [], binding = {}, ...rest }) {
  return {
    reference: 'preparation-golden',
    state,
    binding: {
      agentMemory: 'none', scopeId: 'scope-golden', deviceId: 'device-golden', agentRef: preparationIds.agentRef.agentId,
      profileId: preparationIds.profileId, profileRevision: preparationIds.agentRef.profileRevision,
      source: { revision: 'source-golden', digest: hex('0') }, target: preparationTarget,
      policyRevision: preparationIds.policyRevision, runtime: programRuntime, requestDigest: hex('9'), ...binding,
    },
    ...rest,
    ready: reasons.length === 0,
    readinessReasons: reasons,
    artifactExpiresAt: '2026-01-02T00:10:00.000Z',
  };
}
const projections = [...new Map(v8Envelopes.flatMap(row => row.payload.terminalProjection ?? [])
  .map(selection => [JSON.stringify(selection), selection])).values()];
const packageBinding = { runtime: packageRuntime, accountingPolicyRef: packageRuling };
/** A receipt names every reason that applies, in the order in which a device finds them. */
const preparationReceipts = [
  { binding: { accountingPolicyRef }, artifact: preparedArtifact },
  { binding: packageBinding, artifact: residualArtifact, counter: preparedCounter },
  { state: 'reserved', reasons: ['not_prepared'], binding: { ...packageBinding, agentMemory: 'read' } },
  {
    state: 'counting', reasons: ['not_prepared'], binding: { ...packageBinding, agentMemory: 'read-write' },
    artifact: residualArtifact,
  },
  { state: 'cancelled', reasons: ['cancelled', 'not_prepared'], binding: packageBinding },
  {
    state: 'failed', reasons: ['failed', 'not_prepared'], binding: packageBinding, detail: 'interrupted_before_counter',
  },
  { state: 'counter_interrupted', reasons: ['counter_interrupted'], binding: packageBinding, artifact: residualArtifact },
  {
    reasons: ['counter_authority_not_production', 'counter_coverage_incomplete'], binding: packageBinding,
    artifact: residualArtifact,
    counter: { ...preparedCounter, authority: 'test_fixture', coverage: { covered: false, reason: 'fixture' } },
  },
  {
    reasons: ['projection_unknown', 'accounting_policy_missing'], binding: { runtime: packageRuntime },
    artifact: { ...residualArtifact, projection: { ...residualArtifact.projection, kind: 'unknown' }, residual: [] },
  },
  {
    reasons: ['request_content_not_text', 'residual_not_ruled', 'artifact_expired'],
    binding: { ...packageBinding, accountingPolicyRef: { ...packageRuling, ruledResidualKeys: ['key_constant'] } },
    artifact: residualArtifact,
  },
  {
    reasons: ['runtime_contract_superseded', 'accounting_policy_inapplicable'],
    binding: { ...packageBinding, runtime: { ...packageRuntime, compilerVersion: 3 } }, artifact: residualArtifact,
  },
  {
    reasons: ['accounting_policy_inapplicable'],
    binding: { accountingPolicyRef: { ...accountingPolicyRef, ruledRuntime: `pi-runtime@0.0.9+${'3'.repeat(40)}` } },
    artifact: preparedArtifact,
  },
  ...projections.map(terminalProjection => ({
    binding: { accountingPolicyRef, terminalProjection }, artifact: preparedArtifact,
  })),
].map(preparationReceipt);
const preparationRejections = ['input_preparation_unconfigured', 'bad_request', 'authority_unavailable', 'scope_denied',
  'policy_revision_mismatch', 'runtime_identity_unavailable', 'unsupported_input', 'limit_exceeded', 'request_conflict',
  'not_found', 'counter_unavailable', 'counter_interrupted', 'durable_write_failed', 'cancelled', 'context_unresolvable',
  'context_hash_mismatch', 'toolsets_unobservable', 'deadline_elapsed', 'observation_drift', 'rpc_frame_too_large',
  'input_preparation_record_log_unsupported'];
const preparationReadback = { tenantId: 'tenant-golden', deviceId: 'device-golden', ...preparationIds };
const completedAt = '2026-01-02T00:00:03.000Z';

const http = new Map();
const addHttp = line => http.set(`${line.surface} ${line.body}`, line);
const addBody = (surface, value) => addHttp({ surface, body: JSON.stringify(value), value });
for (const line of readLines('v9.http.ndjson')) addHttp(line);
for (const line of readLines('v8.http.ndjson')) {
  addHttp({
    ...line,
    body: JSON.stringify(httpValue(line.surface, JSON.parse(line.body))),
    value: httpValue(line.surface, line.value),
  });
}
addBody('PresencePublishRequest', { level: 'online', ...readerDiscovery });
for (const receipt of preparationReceipts) {
  addBody('InputPreparationCompletionRequest', { outcome: 'prepared', ...preparationIds, receipt });
}
for (const reason of preparationRejections) {
  addBody('InputPreparationCompletionRequest', { outcome: 'rejected', ...preparationIds, reason });
}
addBody('InputPreparationReadback', { ...preparationReadback, status: 'pending' });
for (const receipt of preparationReceipts) {
  addBody('InputPreparationReadback', { ...preparationReadback, status: 'prepared', receipt, completedAt });
}
for (const reason of preparationRejections) {
  addBody('InputPreparationReadback', { ...preparationReadback, status: 'rejected', reason, completedAt });
}
writeLines('v9.http.ndjson', [...http.values()]);
