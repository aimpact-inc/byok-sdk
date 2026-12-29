/**
 * A hosted database holds no plaintext of a sealed task.
 *
 * A member seals every text of four runs. The device also sends most of them in plain form, and the product
 * a plain steer, which the Host has to refuse. All hold one canary. The same runs then go through without sealing and with another
 * canary, so a zero hit means something: the scan finds that one in each place that has a ciphertext.
 * The member also opens what the Host gives back. The second test plants a canary in a new column of each
 * table and in a new table, and the scan finds it without a list of tables or columns.
 *
 * Not here: the reasons that a user gives for a cancellation or a rejected approval. They have no sealed form.
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attemptId, runConclusion, runId, tenantId } from '@byok-sdk/kernel';
import {
  type BlobRef, type Envelope, SEALED_INLINE_MAX_PADDED_LENGTH, SEALED_PAYLOAD_MAX_CONTENT_LENGTH,
} from '@byok-sdk/wire';
import { SEALED_SPLIT_TABLE, type SealableMessageType, type SealedSplitEntry } from '@byok-sdk/wire/internal';
import { MemberKeys, type SealedBinding, ScopeKey } from '@byok-sdk/wire/sealed-payload';
import type { SealInput } from '../../../wire/src/__tests__/support/content-parts';
import { openParts, sealParts } from '../../../wire/src/__tests__/support/seal-signer';
import { AGENT, DAY, type Device, EXECUTOR, KEEP, about, claim, started } from '../../../conformance/src/rules/app-device';
import { createMutableClock } from '../clock.js';
import { migrate } from '../migrate';
import {
  type Canary, type ContentHost, MESSAGE_OFFER, createCanary, objectKey, pairContentDevice, progress, publish, submit, uploadObject,
} from './support/content-flow';
import { type DataplaneScope, type ObjectStorageScope, SKIP_DATAPLANE, SKIP_REASON, createDataplaneScope, createObjectStorageScope } from './support/dataplane';
import { type Hits, type Needle, TENANT_TABLES_SQL, objectLocation, readObjects, readTenantRows, record } from './support/plaintext-scan';
import { openPostgresHost } from './support/run-host';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const SECURITY_DOC = fileURLToPath(new URL('../../../../docs/security.md', import.meta.url));
const TENANT = tenantId('tenant-sealed-inventory');
const SEALING = { scopeId: 'scope-sealed-inventory', epoch: 1, categories: ['task-input', 'agent-message', 'task-output'] } as const;
/** Sealed content of this length does not fit into its message, so it travels as an object. */
const LARGE = '.'.repeat(SEALED_INLINE_MAX_PADDED_LENGTH);
const OBJECT = 'r2:tenants/<tenant>/objects/sha256/<hex>';

/** Where each sealed content is while its run has its content. Progress and a small file are not stored. */
const EXPECTED_CIPHERTEXT = {
  'agent.message.publish': ['extension_rows.body'],
  'task.artifact': [],
  'task.artifact as object': [OBJECT],
  'task.await_approval': ['extension_rows.body'],
  'task.cancelled': ['extension_rows.body'],
  'task.complete as object': [OBJECT],
  'task.decline': ['extension_rows.body'],
  'task.fail': ['extension_rows.body'],
  'task.offer': ['requests.body'],
  'task.offer as object': [OBJECT],
  'task.progress': [],
  'task.steer': ['extension_rows.body'],
};

type Fields = Readonly<Record<string, unknown>>;

/** Writes the payloads of a run, and reads what the Host gives back. */
interface Writer {
  readonly canary: Canary;
  readonly isSealing: boolean;
  write(type: SealableMessageType, attempt: string, plain: Fields): Promise<Fields>;
  read(type: SealableMessageType, attempt: string, payload: object): Promise<string>;
}

const plainWriter = (canary: Canary): Writer => ({
  canary, isSealing: false, write: async (_type, _attempt, plain) => plain, read: async (_type, _attempt, payload) => JSON.stringify(payload),
});

const pick = (from: Fields, isPicked: (field: string) => boolean): Fields =>
  Object.fromEntries(Object.entries(from).filter(([field]) => isPicked(field)));

/**
 * The user and the device in one, with the real sealing. The split table says which fields go into the
 * ciphertext, as it does for a device. `needles` finds each ciphertext, under the name of its message.
 */
async function sealingWriter(world: World, canary: Canary): Promise<Writer & { readonly needles: readonly Needle[]; readonly sealed: ReadonlySet<string> }> {
  const { host, device, storage } = world;
  const keys = await MemberKeys.generate({ tenantId: device.tenant });
  const { signingPublicJwk } = await keys.bundle();
  const scopeKey = ScopeKey.generate();
  const needles: Needle[] = [];
  const sealedNames = new Set<string>();
  const binding = (type: SealableMessageType, attempt: string, payload: Fields): SealedBinding => {
    const { category, identity }: SealedSplitEntry = SEALED_SPLIT_TABLE[type];
    return {
      tenantId: device.tenant,
      family: type,
      direction: category === 'task-input' ? 'server-to-daemon' : 'daemon-to-server',
      identity: { taskId: attempt, ...pick(payload, (field) => identity.includes(field)) as SealedBinding['identity'] },
      deviceId: device.id,
      agentRef: AGENT,
      categories: SEALING.categories,
      notAfter: null,
    };
  };
  return {
    canary,
    isSealing: true,
    needles,
    sealed: sealedNames,
    write: async (type, attempt, plain) => {
      const { category, marker, moved, forbidden }: SealedSplitEntry = SEALED_SPLIT_TABLE[type];
      const { header, ciphertext } = await sealParts({
        scopeKey,
        scope: { id: SEALING.scopeId, epoch: SEALING.epoch },
        chainHead: { seq: 1, hash: `sha256:${'c'.repeat(64)}` },
        sender: keys.signer,
        category,
        binding: binding(type, attempt, plain),
        plaintext: pick(plain, (field) => moved.includes(field)) as SealInput<ScopeKey>['plaintext'],
        maxContentLength: SEALED_PAYLOAD_MAX_CONTENT_LENGTH,
      });
      const isObject = header.paddedLength > SEALED_INLINE_MAX_PADDED_LENGTH;
      const text = Buffer.from(ciphertext).toString('base64url');
      const name = isObject ? `${type} as object` : type;
      sealedNames.add(name);
      needles.push({ form: name, text: text.slice(8, 72), bytes: Buffer.from(ciphertext.subarray(16, 64)) });
      return {
        ...pick(plain, (field) => !moved.includes(field) && !forbidden.includes(field)),
        ...(marker === 'sealing' ? { sealing: SEALING } : {}),
        sealed: {
          ...header,
          ...(isObject ? { ciphertextRef: await uploadObject(host, device, ciphertext, 'application/octet-stream') } : { ciphertext: text }),
        },
      };
    },
    read: async (type, attempt, payload) => {
      const { sealed: { ciphertext = '', ciphertextRef, ...header } } = payload as { sealed: { ciphertext?: string; ciphertextRef?: BlobRef } & Fields };
      // The Host has only an address for the bytes of an object, so they come from the bucket.
      const bytes = ciphertextRef === undefined
        ? Buffer.from(ciphertext, 'base64url')
        : (await readObjects(storage)).get(objectKey(device.tenant, ciphertextRef.contentHash))!;
      const opened = await openParts({
        header,
        ciphertext: bytes,
        senderSigningPublicJwk: signingPublicJwk,
        scopeKey: async () => scopeKey,
        binding: binding(type, attempt, payload as Fields),
        sealing: { scopeId: SEALING.scopeId, epoch: SEALING.epoch },
        maxContentLength: SEALED_PAYLOAD_MAX_CONTENT_LENGTH,
      });
      if (!opened.ok) throw new Error(`The member cannot open ${type}: ${opened.reason}`);
      return JSON.stringify(opened.plaintext);
    },
  };
}

interface World {
  readonly pool: DataplaneScope['pool'];
  readonly storage: ObjectStorageScope;
  readonly host: ContentHost;
  readonly device: Device;
  /** What the Host gave to the product: each message that it took or refused, and each Agent message. */
  readonly told: readonly object[];
  readonly console: () => readonly unknown[][];
}

/** The rows of every table and every other relation that the scan of the tenant tables leaves out. */
const OTHER_RELATIONS_SQL = `SELECT quote_ident(c.relname) AS name
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p', 'm', 'f') AND c.relname NOT IN (${TENANT_TABLES_SQL})`;

/** Records in `hits` where each needle is now. */
async function scan(
  { pool, storage, device, told, console }: World,
  ...searches: readonly { readonly needles: readonly Needle[]; readonly hits: Hits }[]
): Promise<void> {
  const look = (location: string, value: unknown) => {
    for (const { needles, hits } of searches) record(hits, location, value, needles);
  };
  const { rows } = await readTenantRows(pool);
  for (const { table, columns, values } of rows) values.forEach((value, index) => look(`${table}.${columns[index]}`, value));
  for (const { name } of (await pool.query<{ name: string }>(OTHER_RELATIONS_SQL)).rows) {
    for (const { row } of (await pool.query<{ row: string }>(`SELECT t::text AS row FROM ${name} t`)).rows) look(name, row);
  }
  for (const [key, bytes] of await readObjects(storage)) look(objectLocation(key, device.tenant), bytes);
  for (const message of told) look('told', JSON.stringify(message));
  for (const args of console()) look('console', format(...args));
}

const places = (hits: Hits): readonly string[] => [...hits.keys()].sort();
const forms = (hits: Hits): Record<string, readonly string[]> => Object.fromEntries([...hits].map(([place, found]) => [place, [...found].sort()]));

/** The cells of each row of a marked table in `docs/security.md`, without its head. */
async function documented(name: string): Promise<string[][]> {
  const doc = await readFile(SECURITY_DOC, 'utf8');
  const [, table] = doc.split(new RegExp(`<!-- ${name}:(?:start|end) -->`));
  if (table === undefined) throw new Error(`docs/security.md has no table ${name}`);
  return table.split('\n').filter((line) => line.startsWith('| `')).map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
}

describe('docs/security.md', () => {
  it('lists what each message of a sealed task seals', async () => {
    const code = (fields: readonly string[]) => fields.map((field) => `\`${field}\``).join(', ');
    expect(await documented('sealed-split')).toEqual(
      Object.entries<SealedSplitEntry>(SEALED_SPLIT_TABLE).map(([type, { category, moved, movedWith = {}, forbidden }]) => [
        code([type]),
        code([category]),
        [code(moved), ...Object.entries(movedWith).map(([with_, more]) => `with ${code([with_])} also ${code(more)}`)].join('; '),
        forbidden.length === 0 ? '—' : code(forbidden),
      ]),
    );
  });

  it('lists each place that holds ciphertext', async () => {
    const listed = (await documented('hosted-sealed-inventory')).map(([place]) => place!.replaceAll('`', ''));
    expect(listed.sort()).toEqual([...new Set(Object.values(EXPECTED_CIPHERTEXT).flat())].sort());
  });
});

describe.skipIf(SKIP_DATAPLANE)(`hosted sealed inventory — ${SKIP_REASON}`, () => {
  const open: DataplaneScope[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const scope of open.splice(0)) await scope.dispose();
  });

  async function createWorld(deviceName?: string): Promise<World> {
    const spies = (['debug', 'info', 'log', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level));
    const scope = await createDataplaneScope();
    open.push(scope);
    await migrate(scope.pool, DEPLOY_SQL);
    const storage = await createObjectStorageScope();
    const told: object[] = [];
    const accept = async (input: object) => {
      told.push(input);
      return { outcome: 'accepted' as const };
    };
    const clock = createMutableClock();
    const host = {
      ...await openPostgresHost(scope.pool, clock, storage.config, {
        agentMessage: { consume: accept, consumeSealed: accept },
        observer: { onInboundCommitted: (input) => { told.push(input); }, onInboundRefused: (input) => { told.push(input); } },
      }),
      clock,
      consumed: [],
    };
    const device = await pairContentDevice(host, TENANT, deviceName);
    return { pool: scope.pool, storage, host, device, told, console: () => spies.flatMap((spy) => spy.mock.calls) };
  }

  it('holds only ciphertext of a sealed task in every table, object, log line and call of the product', async () => {
    const plain = createCanary('plain');
    // A device name has at most 64 characters; the core alone is a needle.
    const world = await createWorld(`device ${plain.core}`);
    const { host, device } = world;
    const sealing = await sealingWriter(world, createCanary('sealed'));
    const found = { sealed: new Map() as Hits, plain: new Map() as Hits, ciphertext: new Map() as Hits };
    const scanAll = async (hits = found) => {
      await scan(
        world,
        { needles: sealing.canary.needles, hits: hits.sealed },
        { needles: plain.needles, hits: hits.plain },
        { needles: sealing.needles, hits: hits.ciphertext },
      );
      expect(forms(hits.sealed)).toEqual({});
      return hits;
    };
    const now = () => BigInt(host.clock.now().getTime());

    /** The work of one writer: a run with everything in it, and one run for each other end. */
    async function work(name: string, writer: Writer): Promise<void> {
      const { text } = writer.canary;
      const large = writer.isSealing ? LARGE : '';
      const say = async (type: SealableMessageType, attempt: string, payload: Fields) =>
        device.say(host, about(type, attempt, await writer.write(type, attempt, payload) as never));
      const reads = async (type: SealableMessageType, attempt: string, payload: object | undefined) =>
        expect(await writer.read(type, attempt, payload!), type).toContain(writer.canary.core);
      const mail = async (type: SealableMessageType, attempt: string) =>
        (await device.poll(host)).body.events.find((event) => event.type === type && event.task_id === attempt)?.payload;
      const offer = async (run: string, instruction: string) => {
        const attempt = attemptId(`${run}.1`);
        await submit(host, device, run, await writer.write('task.offer', attempt, { ...MESSAGE_OFFER, instruction }) as never);
        await reads('task.offer', attempt, await mail('task.offer', attempt));
        return attempt;
      };
      const terminal = async (attempt: ReturnType<typeof attemptId>) => (await host.runs.terminal(TENANT, attempt))?.envelope;
      /** The device says in plain form what the run seals. */
      const refuses = async (...messages: readonly Envelope[]) => {
        if (!writer.isSealing) return;
        await device.say(host, ...messages);
        await scanAll();
        expect(world.told.slice(-messages.length)).toEqual(messages.map(({ id, type }) => expect.objectContaining({
          envelopeId: id, type, reason: type === 'agent.message.draft' ? 'agent_message_draft_invalid' : 'sealed_output_required',
        })));
      };

      const run = `${name}-complete`;
      const attempt = await offer(run, `instruction ${text}`);
      await scanAll();
      expect(await device.say(host, claim(device, attempt), started(attempt))).toEqual(['accepted', 'accepted']);
      const draft = about('agent.message.draft', attempt, { agentRef: AGENT, revision: 1, offset: 0, text: `draft ${text}` });
      const end = { executor: EXECUTOR, agentRef: AGENT };
      const failure = { ...end, reason: `reason ${text}`, retryable: false };
      await refuses(
        draft,
        progress(attempt, 1, text),
        about('task.artifact', attempt, { name: 'notes.txt', contentType: 'text/plain', inline: `file ${text}` }),
        about('task.await_approval', attempt, { approvalId: 'plain', summary: `question ${text}` }),
        await publish(attempt, text),
        about('task.complete', attempt, { ...end, sessionRef: 'session', summary: `summary ${text}` }),
        about('task.fail', attempt, failure),
        about('task.cancelled', attempt, { ...end, reason: `reason ${text}` }),
      );
      if (writer.isSealing) {
        const steered = await host.runs.steer(TENANT, attempt, { text: `steer ${text}` }, now()).catch((error: unknown) => error);
        await scanAll();
        expect(steered).toMatchObject({ code: 'coordination_input_invalid' });
      } else {
        expect(await device.say(host, draft)).toEqual(['accepted']);
      }

      await host.runs.steer(TENANT, attempt, await writer.write('task.steer', attempt, { steerId: randomUUID(), text: `steer ${text}` }) as never, now());
      await reads('task.steer', attempt, await mail('task.steer', attempt));

      for (const filler of ['', large]) {
        expect(await say('task.artifact', attempt, {
          artifactId: randomUUID(), name: 'notes.txt', contentType: 'text/plain', inline: `file ${text}${filler}`,
        })).toEqual(['accepted']);
      }
      expect(await say('task.progress', attempt, progress(attempt, 1, text).payload as Fields)).toEqual(['accepted']);
      expect(await say('agent.message.publish', attempt, (await publish(attempt, text)).payload as Fields)).toEqual(['accepted']);
      expect(await say('task.await_approval', attempt, { approvalId: 'question', summary: `question ${text}` })).toEqual(['accepted']);
      await scanAll();
      await reads('task.await_approval', attempt, (await host.runs.approval(TENANT, attempt))?.request);
      expect(await host.runs.decideApproval(TENANT, attempt, 'question', { decision: 'approve' }, now())).toBe('committed');
      await reads('agent.message.publish', attempt, (await host.runs.agentMessage(TENANT, attempt))?.payload);
      for (const type of ['task.progress', 'task.artifact'] as const) {
        const told = (world.told as readonly { envelope?: Envelope }[])
          .flatMap(({ envelope }) => (envelope?.type === type && envelope.task_id === attempt ? [envelope.payload] : []));
        expect(told).toHaveLength(type === 'task.artifact' ? 2 : 1);
        for (const payload of told) await reads(type, attempt, payload);
      }

      const artifactRefs = writer.isSealing ? [] : [await uploadObject(host, device, new TextEncoder().encode(`file ${text}`), 'text/plain')];
      expect(await say('task.complete', attempt, {
        ...end, sessionRef: 'session', summary: `summary ${text}`, finalMessage: `final ${text}${large}`, document: { note: `document ${text}` }, artifactRefs,
      })).toEqual(['accepted']);
      await scanAll();
      await reads('task.complete', attempt, (await terminal(attempt))?.payload);

      const declined = await offer(`${name}-decline`, `instruction ${text}${large}`);
      await refuses(about('task.decline', declined, { reason: `reason ${text}`, agentRef: AGENT }));
      expect(await say('task.decline', declined, { reason: `reason ${text}`, agentRef: AGENT })).toEqual(['accepted']);
      const failed = await offer(`${name}-fail`, `instruction ${text}`);
      expect(await device.say(host, claim(device, failed), started(failed))).toEqual(['accepted', 'accepted']);
      expect(await say('task.fail', failed, failure)).toEqual(['accepted']);
      const cancelled = await offer(`${name}-cancel`, `instruction ${text}`);
      expect(await device.say(host, claim(device, cancelled), started(cancelled))).toEqual(['accepted', 'accepted']);
      // The Host writes this reason itself, so it is plain in both.
      await host.runs.cancel(TENANT, runId(`${name}-cancel`), writer.isSealing ? 'stopped by the user' : text, now());
      expect(await say('task.cancelled', cancelled, { ...end, reason: `reason ${text}` })).toEqual(['accepted']);
      await scanAll();
      for (const [type, id] of [['task.decline', declined], ['task.fail', failed], ['task.cancelled', cancelled]] as const) {
        const said = await terminal(id);
        expect(said?.type).toBe(type);
        await reads(type, id, said?.payload);
      }
      expect(runConclusion((await host.runs.get(TENANT, runId(run)))!)).toMatchObject({ kind: 'completed' });
    }

    await work('sealed', sealing);
    expect(places(found.plain)).toEqual(['device.device_name', 'device_request_receipts.body']);
    await work('plain', plainWriter(plain));

    const ciphertextPlaces = Object.fromEntries([...sealing.sealed].map((name) => [
      name, places(found.ciphertext).filter((place) => place !== 'told' && found.ciphertext.get(place)!.has(name)),
    ]));
    expect(ciphertextPlaces).toEqual(EXPECTED_CIPHERTEXT);
    expect(places(found.ciphertext).filter((place) => !found.plain.has(place))).toEqual([]);
    expect(places(found.plain)).toEqual([
      'agent_message_draft.text', 'device.device_name', 'device_request_receipts.body', 'extension_rows.body', 'mailbox.body', OBJECT,
      'requests.body', 'runs.body', 'told',
    ]);

    // What a redaction and the daily cleaning leave has neither text nor ciphertext.
    const left = async (which: 'ciphertext' | 'plain') => {
      const { told: _, ...stored } = forms((await scanAll({ sealed: new Map(), plain: new Map(), ciphertext: new Map() }))[which]);
      return stored;
    };
    for (const name of ['sealed', 'plain']) expect(await host.runs.redact(TENANT, runId(`${name}-complete`))).toBe(true);
    expect((await left('ciphertext'))['extension_rows.body']).toEqual(['task.cancelled', 'task.decline', 'task.fail']);
    host.clock.advance(Number(KEEP) + DAY);
    expect(await host.runs.clean(KEEP, now())).toEqual({ next: null, failed: [] });
    // An object goes a day after its last run let go of it.
    host.clock.advance(DAY + 1_000);
    await host.app.runMaintenance({ tenant: TENANT, now: host.clock.now().toISOString() });
    expect(await left('ciphertext')).toEqual({});
    expect(Object.keys(await left('plain')).sort()).toEqual(['device.device_name', 'device_request_receipts.body']);
  }, 60_000);

  it('finds a canary in a new column of every table with a row, in a new table and in a new object', async () => {
    const world = await createWorld();
    const { host, device, pool } = world;
    const canary = createCanary('planted');
    const writer = await sealingWriter(world, canary);
    await submit(host, device, 'run', await writer.write('task.offer', 'run.1', { ...MESSAGE_OFFER, instruction: canary.text }) as never);
    const hits: Hits = new Map();
    await scan(world, { needles: canary.needles, hits });
    expect(forms(hits)).toEqual({});

    const planted: string[] = [];
    for (const { name } of (await pool.query<{ name: string }>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'",
    )).rows) {
      if ((await pool.query(`SELECT 1 FROM "${name}" LIMIT 1`)).rows.length === 0) continue;
      await pool.query(`ALTER TABLE "${name}" ADD COLUMN planted text DEFAULT '${canary.text}'`);
      // The tables that belong to no tenant are read row by row.
      planted.push(['byok_schema_migration', 'byok_wire_epoch'].includes(name) ? name : `${name}.planted`);
    }
    expect(planted).toEqual(expect.arrayContaining(['device.planted', 'mailbox.planted', 'requests.planted', 'runs.planted']));
    await pool.query('CREATE TABLE new_table (bytes bytea, document jsonb, list text[])');
    await pool.query('INSERT INTO new_table VALUES ($1, $2, $3)', [Buffer.from(canary.text), JSON.stringify({ deep: [canary.text] }), [canary.text]]);
    await pool.query(`CREATE MATERIALIZED VIEW new_view AS SELECT encode(bytes, 'base64') AS text FROM new_table`);
    await uploadObject(host, device, new TextEncoder().encode(canary.text), 'text/plain');

    await scan(world, { needles: canary.needles, hits });
    expect(places(hits)).toEqual([...planted, 'new_table.bytes', 'new_table.document', 'new_table.list', 'new_view', OBJECT].sort());
  }, 60_000);
});
