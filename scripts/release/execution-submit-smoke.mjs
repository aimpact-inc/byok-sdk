/**
 * Packed smoke of one agent turn, run against INSTALLED tarballs from an isolated npm install (see
 * pack-and-smoke.mjs, which puts this file and the bundled SQLite composition next to `node_modules`).
 * No leg silently stands in for another:
 *
 * - **Many tenants on SQLite (always runs).** Submission and its repetition, read-back of the offer, a
 *   cancellation that is not a terminal of the device, and messages of an agent over the authenticated
 *   route: a paired device publishes `agent.message.publish`, the product decides, and
 *   `runs.agentMessage` returns the payload and the exact decision — accepted and held, after an outage
 *   behind the product's commit, after a cancellation, and never for another tenant, device, attempt,
 *   AgentRef or body. `App` and `Runs` are bundled from source with the stores of the SQLite Host here,
 *   because no package exports those stores for many tenants. The kernel, wire and store under them are
 *   the installed ones.
 * - **One product on SQLite (always runs).** The accepted and held messages end to end through the
 *   installed `openEmbeddedHost`. Its decisions must match those of the first leg.
 * - **Restart on Postgres (only when the dataplane substrate is configured).** The standard env pair
 *   (`BYOK_TEST_POSTGRES_URL` + `BYOK_TEST_S3_ENDPOINT`) selects the installed `App`, `Runs` and
 *   `@byok-sdk/store/postgres`. An independent process reads what this one stored, and an exact replay
 *   calls the product zero times. For the crash window one fresh process commits to the persistent
 *   ledger of the product and dies before it answers; a second one replays the same message against the
 *   same ledger and store: one committed body, one decision. `BYOK_REQUIRE_DATAPLANE=1` turns a missing
 *   substrate into a hard failure, because a leg that skipped would still print success.
 *
 * The product is a plain function over a ledger, and nothing here calls a real model. A green run is
 * evidence of the installed artifacts, not of a provider. It counts calls of the product, not what the
 * product then runs on its own.
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { attemptId, installationId, runConclusion, runId, tenantId } from '@byok-sdk/kernel';
import { App, Runs, createHmacTokenSigner, createWebCrypto } from '@byok-sdk/host';
import { VERSION, createEnvelope } from '@byok-sdk/wire';
import { openEmbeddedHost } from '@byok-sdk/host/node';
import { openSqliteApp } from './sqlite-app.mjs';

const ORIGIN = 'http://host.test';
const PRODUCT_ID = 'packed-recurring';
const AGENT_MESSAGE_CAPABILITIES = [
  'agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session', 'agent-message-egress',
];
const CODEX_INVENTORY = [{ id: 'codex', capabilities: { selectionModes: ['device-default'], effort: false } }];
const MESSAGE_CONTEXT = { destinationBinding: 'conversation', freshnessCursor: 'turn' };
const OUTAGE = 'injected outage after the product committed';

/** One run writes in the home of an agent at a time, so runs that overlap have agents of their own. */
const agent = (agentId) => ({ agentId, profileRevision: 'profile' });
const attemptOf = (run) => attemptId(`${run}.1`);

/**
 * The product. Its map is the durable deduplication that the contract of `consume` asks for: a message
 * can arrive more than once, and has one effect. So a second call is expected after an outage, and
 * asserted there.
 */
function createProductConsumer(outcomes = {}) {
  const calls = [];
  const committed = new Map();
  let failing = false;
  const consume = async ({ taskId, payload, context }) => {
    calls.push({ taskId, messageId: payload.messageId, context });
    if (!committed.has(payload.messageId)) committed.set(payload.messageId, outcomes[taskId] ?? { outcome: 'accepted' });
    if (failing) {
      failing = false;
      throw new Error(OUTAGE);
    }
    return committed.get(payload.messageId);
  };
  return { calls, committed, consume, failNext: () => { failing = true; } };
}

// ---------------------------------------------------------------------------
// Bounded PERSISTENT product ledger (fixture only): the stand-in for the
// product-owned durable dedup a real host commits its body transaction into.
// A JSON file keyed by full scoped identity (tenant, device, task, AgentRef,
// messageId), write-once — a second commit under the same identity is a bug
// and throws, so "the body is persisted exactly once" is enforced by the
// fixture itself, not only by post-hoc assertion. It survives process death
// by construction, which is the whole point of the crash-window leg.
// ---------------------------------------------------------------------------
function parseFixtureJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new Error(`Invalid JSON in ${label}`, { cause });
  }
}

function createPersistentProductLedger(filePath) {
  const read = () => (existsSync(filePath) ? parseFixtureJson(readFileSync(filePath, 'utf8'), 'the product ledger') : {});
  const scopeKey = ({ tenant, deviceId, taskId, agentRef, messageId }) =>
    [`${tenant}`, deviceId, taskId, `${agentRef.agentId}@${agentRef.profileRevision}`, messageId].join('|');
  return {
    scopeKey,
    lookup(identity) { return read()[scopeKey(identity)]; },
    size() { return Object.keys(read()).length; },
    commit(identity, body, context, outcome) {
      const entries = read();
      const key = scopeKey(identity);
      if (entries[key] !== undefined) throw new Error(`product ledger double commit for identity ${key}`);
      entries[key] = { body, context, outcome };
      writeFileSync(filePath, JSON.stringify(entries));
      return entries[key];
    },
  };
}

/** The outcomes of one request of a device, as `[status, ...outcomes]`. */
async function say(host, device, ...messages) {
  const response = await host.fetch(new Request(`${ORIGIN}/byok/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${device.accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messages }),
  }));
  const body = await response.json().catch(() => ({}));
  if (body.outcomes !== undefined) assert.deepEqual(body.outcomes.map(({ id }) => id), messages.map(({ id }) => id));
  return [response.status, ...(body.outcomes ?? []).map(({ outcome }) => outcome)];
}

/** Pairs over the route, and declares its capabilities with the hello of a real device. */
async function pairCapableDevice(host, code, deviceName) {
  const { publicKey } = generateKeyPairSync('ed25519');
  const devicePublicKey = publicKey.export({ format: 'jwk' }).x;
  if (typeof devicePublicKey !== 'string') throw new Error('ed25519 public key has no JWK x coordinate');
  const response = await host.fetch(new Request(`${ORIGIN}/byok/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pairingCode: code, deviceName, devicePublicKey, expectedDeviceDigest: null }),
  }));
  assert.equal(response.status, 200, `pairing failed: HTTP ${response.status}`);
  const { deviceId, accessToken } = await response.json();
  assert.equal(typeof deviceId, 'string');
  assert.equal(typeof accessToken, 'string');
  const device = { deviceId, accessToken };
  assert.deepEqual(await say(host, device, createEnvelope('conn.hello', {
    protocolVersions: [VERSION], harnesses: CODEX_INVENTORY, capabilities: AGENT_MESSAGE_CAPABILITIES, deviceId, productId: PRODUCT_ID,
  })), [200, 'accepted']);
  return device;
}

const offerFor = (agentRef, instruction) => ({
  instruction, agentRef, target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } }, session: { mode: 'fresh' },
  egressPolicy: { policyRevision: 'policy', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
    reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 8192 },
    transfers: { workspace: { maxBytes: 512, allowedMimeTypes: ['text/plain'] }, transcript: 'disabled', artifact: 'disabled' } },
  messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 1024 },
  terminalProjection: { mode: 'none' },
});

const submit = (runs, tenant, device, run, agentRef, instruction = `resolve ${run}`) => runs.submit(tenant, {
  run: runId(run), installation: installationId(device.deviceId), offer: offerFor(agentRef, instruction), messageContext: MESSAGE_CONTEXT,
  home: { access: 'writer' }, wait: 3_600_000n, retry: { delays: [], failures: false },
}, BigInt(Date.now()));

/** Submits a run and claims its first attempt: only an attempt that a device has can send a message. */
async function start(host, tenant, device, run, agentRef) {
  assert.equal(await submit(host.runs, tenant, device, run, agentRef), 'committed');
  const claim = createEnvelope('task.claim', { deviceId: device.deviceId, agentRef, executor: { id: 'codex' } }, { taskId: attemptOf(run) });
  assert.deepEqual(await say(host, device, claim), [200, 'accepted']);
  return attemptOf(run);
}

const MESSAGE_BODY = 'packed persisted reply body — read back through the installed tarball, not a stub';
const messagePayload = (agentRef) => ({
  agentRef,
  sessionRef: 'packed-session-1',
  contract: 'conversation-turn/v1',
  messageId: randomUUID(),
  cursor: 1,
  contentType: 'text/markdown',
  body: MESSAGE_BODY,
  contentHash: `sha256:${createHash('sha256').update(MESSAGE_BODY).digest('hex')}`,
  byteCount: Buffer.byteLength(MESSAGE_BODY, 'utf8'),
});
/** Built once and sent again as it is, because an exact replay has the same envelope. */
const publish = (attempt, payload) => createEnvelope('agent.message.publish', payload, { taskId: attempt });

function assertExactDisposition(receipt, payload, outcome, reasonCode) {
  assert.equal(receipt.outcome, outcome);
  if (reasonCode === undefined) assert.equal(receipt.reasonCode, undefined);
  else assert.equal(receipt.reasonCode, reasonCode);
  assert.deepEqual(
    { ...receipt, receiptId: undefined },
    { agentRef: payload.agentRef, sessionRef: payload.sessionRef, contract: payload.contract,
      messageId: payload.messageId, cursor: payload.cursor, contentHash: payload.contentHash,
      outcome, receiptId: undefined, ...(reasonCode === undefined ? {} : { reasonCode }) },
  );
  assert.match(receipt.receiptId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
}

/** The decision without the two ids that are new in each composition. The rest must match exactly between the legs. */
const decisionProjection = ({ messageId: _message, receiptId: _receipt, ...rest }) => rest;

async function decidedMessage(runs, tenant, attempt, payload, outcome, reasonCode) {
  const message = await runs.agentMessage(tenant, attempt);
  assert.deepEqual(message.payload, payload);
  assertExactDisposition(message.disposition, payload, outcome, reasonCode);
  return message;
}

/** The accepted and the held message of one Host, end to end. */
async function acceptedAndHeld(host, tenant, device, consumer) {
  const decided = [];
  for (const [run, outcome, reasonCode] of [['packed-accepted', 'accepted'], ['packed-held', 'held', 'product_queue_full']]) {
    const agentRef = agent(run);
    const attempt = await start(host, tenant, device, run, agentRef);
    const payload = messagePayload(agentRef);
    assert.equal(await host.runs.agentMessage(tenant, attempt), null);
    // The route takes a message that the product holds. Only the decision says that it is held.
    assert.deepEqual(await say(host, device, publish(attempt, payload)), [200, 'accepted']);
    const message = await decidedMessage(host.runs, tenant, attempt, payload, outcome, reasonCode);
    assert.deepEqual(consumer.calls.at(-1), { taskId: attempt, messageId: payload.messageId, context: MESSAGE_CONTEXT });
    decided.push({ attempt, payload, message });
  }
  assert.equal(consumer.calls.length, 2);
  return decided;
}

const HELD = { [attemptOf('packed-held')]: { outcome: 'held', reasonCode: 'product_queue_full' } };

const openSqlite = (file, consumer) => {
  const composed = openSqliteApp(file, { agentMessage: { consume: consumer.consume } });
  return { ...composed, fetch: composed.app.fetch };
};
const pairWithApp = async (host, tenant, name) =>
  pairCapableDevice(host, (await host.app.createPairingCode(tenant, { productId: PRODUCT_ID })).code, name);

// ---------------------------------------------------------------------------
// Child-process branches. Each runs INSTEAD of the legs below, is handed its
// state through a handoff file, and composes the installed Host over the SAME
// database.
// ---------------------------------------------------------------------------
const childArg = (flag) => {
  const index = process.argv.indexOf(flag);
  return index < 0 ? undefined : process.argv[index + 1];
};

async function openPostgres(pool, tokenSecret, objectStorage, consume) {
  const { createPostgresCloudStores, createPostgresCoreStores, PostgresProofReceiptRetentionAuthority, PostgresRunStore } = await import('@byok-sdk/store/postgres');
  const clock = { now: () => new Date() };
  const crypto = createWebCrypto();
  const stores = await createPostgresCloudStores({ rateLimit: { tokensPerSecond: 1_000, burst: 1_000 }, pool, clock, crypto, objectStorage });
  const core = createPostgresCoreStores({ pool, clock, objectStorage });
  const runs = new Runs(new PostgresRunStore(pool, clock), { devices: stores.devices, drafts: stores.agentMessageDraft, board: core.board, agentMessage: { consume } });
  const app = new App({
    runs, core, stores, crypto, clock,
    tokenSigner: createHmacTokenSigner(tokenSecret, clock),
    proofReceiptRetention: { authority: new PostgresProofReceiptRetentionAuthority(pool) },
  });
  return { app, runs, fetch: app.fetch };
}

/** A NEW pool and NEW objects over the database of the handoff. */
async function withReopened(handoffPath, label, consume, work) {
  const { createByokPool } = await import('@byok-sdk/store/postgres');
  const handoff = parseFixtureJson(readFileSync(handoffPath, 'utf8'), label);
  const pool = createByokPool({ connectionString: handoff.databaseUrl });
  try {
    const tokenSecret = new Uint8Array(Buffer.from(handoff.tokenSecretB64, 'base64'));
    await work(await openPostgres(pool, tokenSecret, handoff.objectStorage, (input) => consume(handoff, input)), handoff, tenantId(handoff.tenant));
  } finally {
    await pool.end();
  }
}

const ledgerIdentityOf = (input) => ({
  tenant: input.tenant,
  deviceId: input.deviceId,
  taskId: input.taskId,
  agentRef: input.payload.agentRef,
  messageId: input.payload.messageId,
});

// This process never saw the run: it recovers from the stored state alone.
const reopenHandoffPath = childArg('--recurring-reopen');
if (reopenHandoffPath !== undefined) {
  let calls = 0;
  const consume = async () => { calls += 1; return { outcome: 'accepted' }; };
  await withReopened(reopenHandoffPath, 'the reopen handoff', consume, async (host, { attempt, device, envelope, message }, tenant) => {
    assert.equal(message.payload.body.length > 0, true);
    assert.deepEqual(await host.runs.agentMessage(tenant, attempt), message);
    const before = await host.runs.attempt(tenant, attempt);
    // The same decision with the same receipt, and no call of the product.
    assert.deepEqual(await say(host, device, envelope), [200, 'duplicate']);
    assert.equal(calls, 0);
    assert.deepEqual(await host.runs.attempt(tenant, attempt), before);
    assert.deepEqual(await host.runs.agentMessage(tenant, attempt), message);
    console.log('[release-pack] recurring durable restart: read-back in a new process and replay without a call of the product passed');
  });
  process.exit(0);
}

// The product commits its own transaction, and the process dies before `consume` answers.
const crashCommitHandoffPath = childArg('--recurring-crash-commit');
if (crashCommitHandoffPath !== undefined) {
  const consume = async ({ ledgerPath }, input) => {
    createPersistentProductLedger(ledgerPath).commit(ledgerIdentityOf(input), input.payload.body, input.context, { outcome: 'accepted' });
    process.exit(86);
  };
  await withReopened(crashCommitHandoffPath, 'the crash-commit handoff', consume, async (host, { run, device, envelope }, tenant) => {
    await start(host, tenant, device, run, envelope.payload.agentRef);
    const answer = await say(host, device, envelope);
    throw new Error(`crash-commit child survived its message (${answer.join(' ')}) — the abrupt exit never happened`);
  });
}

// A second fresh process with the same ledger and store. The message still has no decision, and its
// exact replay gets the one that the ledger holds.
const crashReplayHandoffPath = childArg('--recurring-crash-replay');
if (crashReplayHandoffPath !== undefined) {
  const replays = [];
  const consume = async ({ ledgerPath }, input) => {
    replays.push(input);
    const entry = createPersistentProductLedger(ledgerPath).lookup(ledgerIdentityOf(input));
    if (entry === undefined) throw new Error('crash-replay consumer missed the ledger — the host commit did not persist across the crash');
    return entry.outcome;
  };
  await withReopened(crashReplayHandoffPath, 'the crash-replay handoff', consume, async (host, { attempt, device, envelope }, tenant) => {
    assert.deepEqual(await host.runs.agentMessage(tenant, attempt), { payload: envelope.payload });
    assert.deepEqual(await say(host, device, envelope), [200, 'accepted']);
    assert.equal(replays.length, 1);
    await decidedMessage(host.runs, tenant, attempt, envelope.payload, 'accepted');
    console.log('[release-pack] recurring crash window: a new process took the decision from the persistent ledger');
  });
  process.exit(0);
}

// ---------------------------------------------------------------------------
// SQLite legs (always).
// ---------------------------------------------------------------------------
const sqliteDir = mkdtempSync(path.join(os.tmpdir(), 'byok-execution-submit-sqlite-'));
{
  const tenant = tenantId('packed-recurring-msg');
  const otherTenant = tenantId('packed-recurring-other');
  const consumer = createProductConsumer(HELD);
  const host = openSqlite(path.join(sqliteDir, 'many.sqlite'), consumer);
  const { runs } = host;
  const device = await pairWithApp(host, tenant, 'packed-msg-device');

  const stopped = agent('packed-stopped');
  const attempt = attemptOf('packed-stopped');
  assert.equal(await submit(runs, tenant, device, 'packed-stopped', stopped), 'committed');
  assert.deepEqual(await runs.offer(tenant, attempt), offerFor(stopped, 'resolve packed-stopped'));
  assert.equal(await submit(runs, tenant, device, 'packed-stopped', stopped), 'replayed');
  await assert.rejects(submit(runs, tenant, device, 'packed-stopped', stopped, 'another instruction'));
  await runs.cancel(tenant, runId('packed-stopped'), 'packed stop', BigInt(Date.now()));
  assert.deepEqual(runConclusion(await runs.get(tenant, runId('packed-stopped'))), { kind: 'cancelled', reason: 'packed stop' });
  assert.equal(await runs.terminal(tenant, attempt), null);
  assert.equal(await runs.agentMessage(tenant, attempt), null);
  console.log('[release-pack] recurring submission, its repetition and a cancellation without a terminal of the device passed');

  const [accepted, held] = await acceptedAndHeld(host, tenant, device, consumer);

  // An outage after the product committed: the message has no decision yet, and its exact replay gets
  // one. The product is called again, and its ledger still holds one effect.
  const recoveryAgent = agent('packed-recovery');
  const recovery = await start(host, tenant, device, 'packed-recovery', recoveryAgent);
  const recoveryPayload = messagePayload(recoveryAgent);
  const recoveryEnvelope = publish(recovery, recoveryPayload);
  consumer.failNext();
  const [outage] = await say(host, device, recoveryEnvelope);
  assert.equal(outage >= 500, true, `an outage must surface as a failed response, got ${outage}`);
  assert.equal(consumer.committed.has(recoveryPayload.messageId), true);
  assert.deepEqual(await runs.agentMessage(tenant, recovery), { payload: recoveryPayload });
  assert.deepEqual(await say(host, device, recoveryEnvelope), [200, 'accepted']);
  assert.equal(consumer.calls.filter(({ messageId }) => messageId === recoveryPayload.messageId).length, 2);
  assert.deepEqual(consumer.committed.get(recoveryPayload.messageId), { outcome: 'accepted' });
  const recovered = await decidedMessage(runs, tenant, recovery, recoveryPayload, 'accepted');
  assert.deepEqual(await say(host, device, recoveryEnvelope), [200, 'duplicate']);
  assert.equal(consumer.calls.length, 4);
  assert.deepEqual(await runs.agentMessage(tenant, recovery), recovered);

  // A cancellation keeps the decision, and is no terminal of the device.
  await runs.cancel(tenant, runId('packed-accepted'), 'packed stop after accept', BigInt(Date.now()));
  assert.deepEqual(await runs.agentMessage(tenant, accepted.attempt), accepted.message);
  assert.equal(await runs.terminal(tenant, accepted.attempt), null);

  // Nobody else gets at a message, and nothing takes its place.
  assert.equal(await runs.agentMessage(otherTenant, held.attempt), null);
  assert.equal(await runs.agentMessage(tenant, attemptOf('packed-absent')), null);
  const otherDevice = await pairWithApp(host, tenant, 'packed-other-device');
  assert.deepEqual(await say(host, otherDevice, publish(held.attempt, held.payload)), [200, 'rejected']);
  for (const forged of [
    { ...held.payload, body: 'x'.repeat(held.payload.byteCount) },
    { ...held.payload, messageId: randomUUID() },
    { ...held.payload, agentRef: agent('other') },
    { ...held.payload, agentRef: { ...held.payload.agentRef, profileRevision: 'other' } },
  ]) assert.deepEqual(await say(host, device, publish(held.attempt, forged)), [200, 'rejected']);
  assert.deepEqual(await runs.agentMessage(tenant, held.attempt), held.message);
  assert.equal(consumer.calls.length, 4);
  await host.close();
  console.log('[release-pack] recurring message round-trip: accepted and held decisions, recovery after an outage, cancellation and isolation passed');

  const embeddedConsumer = createProductConsumer(HELD);
  const options = { productId: PRODUCT_ID, keepMs: 604_800_000n };
  const embedded = await openEmbeddedHost({ ...options, path: path.join(sqliteDir, 'embedded.sqlite'), agentMessage: { consume: embeddedConsumer.consume } });
  try {
    const embeddedDevice = await pairCapableDevice(embedded, (await embedded.createPairingCode()).code, 'packed-embedded-device');
    const decided = await acceptedAndHeld(embedded, embedded.tenant, embeddedDevice, embeddedConsumer);
    assert.deepEqual(decided.map(({ message }) => decisionProjection(message.disposition)),
      [accepted, held].map(({ message }) => decisionProjection(message.disposition)));
  } finally {
    await embedded.close();
  }
  // Without a consumer the message is kept for the product.
  const mute = await openEmbeddedHost({ ...options, path: path.join(sqliteDir, 'mute.sqlite') });
  try {
    const muteDevice = await pairCapableDevice(mute, (await mute.createPairingCode()).code, 'packed-mute-device');
    const muteAttempt = await start(mute, mute.tenant, muteDevice, 'packed-mute', agent('packed-mute'));
    const payload = messagePayload(agent('packed-mute'));
    assert.deepEqual(await say(mute, muteDevice, publish(muteAttempt, payload)), [200, 'accepted']);
    await decidedMessage(mute.runs, mute.tenant, muteAttempt, payload, 'held', 'consumer_unavailable');
  } finally {
    await mute.close();
  }
  console.log('[release-pack] recurring embedded Host round-trip: pairing, capabilities, and the same decisions as the Host of many tenants passed');
}
rmSync(sqliteDir, { recursive: true, force: true });

// ---------------------------------------------------------------------------
// Durable restart leg — only on a configured dataplane substrate, fail-closed
// under BYOK_REQUIRE_DATAPLANE.
// ---------------------------------------------------------------------------
const POSTGRES_URL_ENV = 'BYOK_TEST_POSTGRES_URL';
const S3_ENDPOINT_ENV = 'BYOK_TEST_S3_ENDPOINT';
const REQUIRE_DATAPLANE_ENV = 'BYOK_REQUIRE_DATAPLANE';
const postgresUrl = process.env[POSTGRES_URL_ENV];
const s3Endpoint = process.env[S3_ENDPOINT_ENV];
const dataplaneRequired = process.env[REQUIRE_DATAPLANE_ENV] === '1';
const substrateConfigured = Boolean(postgresUrl) && Boolean(s3Endpoint);
if (Boolean(postgresUrl) !== Boolean(s3Endpoint)) {
  throw new Error(`${POSTGRES_URL_ENV} and ${S3_ENDPOINT_ENV} are one substrate and must be configured together; a half-configured dataplane is a hard failure, not a SQLite fallback.`);
}
if (dataplaneRequired && !substrateConfigured) {
  throw new Error(
    `${REQUIRE_DATAPLANE_ENV}=1 but the substrate is missing. The durable restart leg must run against a real store; start it with:\n` +
    `  docker compose -f docker-compose.test.yml up -d --wait\n` +
    `  export ${POSTGRES_URL_ENV}=postgres://byok:byok@127.0.0.1:5433/byok_test\n` +
    `  export ${S3_ENDPOINT_ENV}=http://127.0.0.1:9100`,
  );
}

if (substrateConfigured) {
  const self = fileURLToPath(import.meta.url);
  const { createByokPool } = await import('@byok-sdk/store/postgres');
  const { migrate, migrationsDir } = await import('@byok-sdk/store/postgres/migrate');
  const durableTenantName = 'packed-recurring-durable';
  const durableTenant = tenantId(durableTenantName);
  const durableDatabase = `byok_smoke_${randomUUID().replaceAll('-', '')}`;

  // The stores need an object storage, and this leg never touches its bytes. Credentials are the
  // compose substrate's own public throwaway pair (docker-compose.test.yml), not a secret.
  const objectStorage = {
    endpoint: s3Endpoint.replace(/\/+$/, ''),
    bucket: 'byok-smoke-bytes-never-touched',
    accessKeyId: 'byokminio',
    secretAccessKey: 'byokminio',
    region: 'us-east-1',
  };
  const tokenSecret = globalThis.crypto.getRandomValues(new Uint8Array(32));

  let pool;
  let adminPool;
  try {
    adminPool = createByokPool({ connectionString: postgresUrl, max: 1 });
    await adminPool.query(`CREATE DATABASE "${durableDatabase}"`);
    const databaseUrl = new URL(postgresUrl);
    databaseUrl.pathname = `/${durableDatabase}`;
    pool = createByokPool({ connectionString: databaseUrl.toString() });
    // Migrate from the INSTALLED tarball's own migration files — a consumer
    // installing from npm has no source checkout, and neither does this smoke.
    await migrate(pool, migrationsDir());

    const consumer = createProductConsumer();
    const host = await openPostgres(pool, tokenSecret, objectStorage, consumer.consume);
    const device = await pairWithApp(host, durableTenant, 'packed-durable-device');
    const durableRef = agent('packed-durable');
    const attempt = await start(host, durableTenant, device, 'packed-durable', durableRef);
    const payload = messagePayload(durableRef);
    const envelope = publish(attempt, payload);
    assert.equal(await host.runs.agentMessage(durableTenant, attempt), null);
    assert.deepEqual(await say(host, device, envelope), [200, 'accepted']);
    const message = await decidedMessage(host.runs, durableTenant, attempt, payload, 'accepted');
    assert.equal(consumer.calls.length, 1);

    // The secret of the signer and the token of the device travel in the handoff file.
    const shared = {
      databaseUrl: databaseUrl.toString(), objectStorage, tokenSecretB64: Buffer.from(tokenSecret).toString('base64'), tenant: durableTenantName, device,
    };
    const handoffDir = mkdtempSync(path.join(os.tmpdir(), 'byok-execution-submit-restart-'));
    const handoffPath = path.join(handoffDir, 'handoff.json');
    writeFileSync(handoffPath, JSON.stringify({ ...shared, attempt, envelope, message }));
    const child = spawnSync(process.execPath, [self, '--recurring-reopen', handoffPath], {
      cwd: path.dirname(self),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    rmSync(handoffDir, { recursive: true, force: true });
    if (child.status !== 0) {
      throw new Error(`reopened-process durable restart check failed (${child.status})\n${child.stdout}\n${child.stderr}`);
    }
    for (const line of child.stdout.split('\n').filter((line) => line.startsWith('[release-pack]'))) {
      console.log(line);
    }

    // The ledger is the state of the product, and survives the crash by design.
    const crashDir = mkdtempSync(path.join(os.tmpdir(), 'byok-recurring-crash-'));
    try {
      const ledgerPath = path.join(crashDir, 'product-ledger.json');
      const crashHandoffPath = path.join(crashDir, 'handoff.json');
      const crashRun = 'packed-crash-window';
      const crashAttempt = attemptOf(crashRun);
      const crashRef = agent(crashRun);
      const crashPayload = messagePayload(crashRef);
      const crashIdentity = {
        tenant: durableTenant, deviceId: device.deviceId, taskId: crashAttempt, agentRef: crashRef, messageId: crashPayload.messageId,
      };
      writeFileSync(crashHandoffPath, JSON.stringify({
        ...shared, run: crashRun, attempt: crashAttempt, envelope: publish(crashAttempt, crashPayload), ledgerPath,
      }));
      const crashChild = spawnSync(process.execPath, [self, '--recurring-crash-commit', crashHandoffPath], {
        cwd: path.dirname(self),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (crashChild.status !== 86) {
        throw new Error(`crash-commit child must die by its own abrupt exit 86, got ${crashChild.status}\n${crashChild.stdout}\n${crashChild.stderr}`);
      }
      assert.deepEqual(await host.runs.agentMessage(durableTenant, crashAttempt), { payload: crashPayload }); // no decision before the crash
      const ledger = createPersistentProductLedger(ledgerPath);
      assert.equal(ledger.size(), 1); // the product committed exactly once
      const committed = ledger.lookup(crashIdentity);
      assert.notEqual(committed, undefined);
      assert.deepEqual(committed, { body: crashPayload.body, context: MESSAGE_CONTEXT, outcome: { outcome: 'accepted' } });
      const replayChild = spawnSync(process.execPath, [self, '--recurring-crash-replay', crashHandoffPath], {
        cwd: path.dirname(self),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (replayChild.status !== 0) {
        throw new Error(`crash-replay child failed (${replayChild.status})\n${replayChild.stdout}\n${replayChild.stderr}`);
      }
      for (const line of replayChild.stdout.split('\n').filter((line) => line.startsWith('[release-pack]'))) {
        console.log(line);
      }
      assert.equal(ledger.size(), 1); // still exactly one committed body after the replay
      assert.deepEqual(ledger.lookup(crashIdentity), committed); // identical outcome, nothing re-materialized
    } finally {
      rmSync(crashDir, { recursive: true, force: true });
    }
    console.log(`[release-pack] durable substrate: postgres=${new URL(postgresUrl).host}/${durableDatabase} s3=${objectStorage.endpoint} fixture=deterministic-synthetic-consumer provider-calls=0 node=${process.version} platform=${process.platform}-${process.arch}`);
  } finally {
    if (pool !== undefined) await pool.end();
    if (adminPool !== undefined) {
      await adminPool.query(`DROP DATABASE IF EXISTS "${durableDatabase}" WITH (FORCE)`);
      await adminPool.end();
    }
  }
}
