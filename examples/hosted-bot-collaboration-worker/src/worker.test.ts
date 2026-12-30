/** The operator's command line, and the whole Worker on local workerd with one device process. */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tenantId } from '@byok-sdk/kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDeviceSimulator } from '../../../packages/testkit/src/index';
import { OWNER, POSTGRES_URL, type Substrate, botOf, configOf, openSubstrate, until } from './substrate.test-support';
import { type Home, RUN, openHome } from './worker.test-support';

/** Runs the command line of the operator. */
function provision(env: { readonly DATABASE_URL: string; readonly HOST_SCHEMA: string }, ...args: readonly string[]) {
  const script = fileURLToPath(new URL('./operator-provision-cli.ts', import.meta.url));
  const tsx = createRequire(import.meta.url).resolve('tsx');
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', tsx, script, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { status, stdout, stderr };
}

describe('the command line of the operator', () => {
  it.each([
    { args: ['scope'], says: 'Invalid arguments' },
    { args: ['scope', 'secret-scope', '--owner', 'owner'], says: 'Invalid arguments' },
    { args: ['entitlement', 'tenant', '--unknown'], says: 'Invalid arguments' },
    { args: ['entitlement', ' invalid'], says: 'Invalid scope or tenant identifier' },
    { args: ['entitlement', 'tenant'], says: 'DATABASE_URL is required' },
    { args: ['scope', 'scope', '--owner', 'owner', '--config', 'x.json'], url: 'postgres://localhost/db', says: 'HOST_SCHEMA must be a valid schema name' },
    { args: ['scope', 'scope', '--owner', 'owner', '--config', '/nowhere.json'], url: 'postgres://localhost/db', schema: 'host', says: 'Cannot read a scope configuration' },
  ])('says what is wrong with $args, and does not repeat it', ({ args, url = '', schema = '', says }) => {
    const { status, stdout, stderr } = provision({ DATABASE_URL: url, HOST_SCHEMA: schema }, ...args);
    expect([status, stdout]).toEqual([1, '']);
    expect(stderr).toContain(says);
    expect(stderr).not.toContain('secret-scope');
  });

  describe.skipIf(POSTGRES_URL === undefined)('over Postgres', () => {
    let substrate: Substrate;
    let directory: string;
    beforeAll(async () => {
      substrate = await openSubstrate();
      directory = mkdtempSync(join(tmpdir(), 'hw-provision-'));
    });
    afterAll(async () => {
      await substrate?.dispose();
      if (directory) rmSync(directory, { recursive: true, force: true });
    });

    it('writes a scope, gives it a quota once, and replaces the token of its owner', async () => {
      const env = { DATABASE_URL: substrate.connectionString, HOST_SCHEMA: substrate.hostSchema };
      const tenant = tenantId(`provision-${randomUUID()}`);
      const file = join(directory, 'scope.json');
      const config = configOf(botOf('main'));
      writeFileSync(file, JSON.stringify(config));
      // The table is there already.
      expect(provision(env, 'table')).toEqual({ status: 0, stdout: '', stderr: '' });
      const tokens = [1, 2].map(() => {
        const result = provision(env, 'scope', tenant, '--owner', OWNER, '--config', file);
        expect(result).toEqual({ status: 0, stdout: expect.stringMatching(/^[0-9a-f]{48}\n$/u), stderr: '' });
        return result.stdout.trim();
      });
      expect(provision(env, 'entitlement', tenant)).toEqual({ status: 0, stdout: '', stderr: '' });
      expect(await substrate.scopes.ofOwner(tokens[0]!)).toBeNull();
      expect(await substrate.scopes.ofOwner(tokens[1]!)).toEqual({ tenant, owner: OWNER, config });
      const { rows } = await substrate.pool.query<{ row: string }>(`SELECT host_scope::text AS row FROM "${substrate.hostSchema}".host_scope`);
      expect(rows.map(({ row }) => row).join()).not.toContain(tokens[1]);
      expect((await substrate.core.quota.readEntitlement(tenant))?.version).toBe(1n);
    });
  });
});

describe.skipIf(!RUN)('the Worker on local workerd', () => {
  let h: Home;
  beforeAll(async () => { h = await openHome(); });
  afterAll(async () => { await h?.close(); });

  const post = (route: string, token: string, body: unknown) => fetch(`${h.worker.base}${route}`, {
    method: 'POST', body: JSON.stringify(body), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  });

  it('runs one turn of the owner on the device, and shows its answer', async () => {
    const turn = await h.input();
    const task = await h.task(turn);
    await h.device.waitForStart(task);
    await h.device.finish(task, { status_note: 'all done' });
    expect((await h.ended(turn)).end?.ending).toEqual({ kind: 'succeeded', note: 'all done' });
    expect(await h.attempts(turn)).toEqual([task]);
    const { text } = (await h.turn(turn)).answer!;
    const shown = await (await post('/host/threads', h.token, {})).json() as { bots: readonly unknown[] };
    expect(shown.bots).toMatchObject([{ profile: { bot: 'main' }, main: { status: { kind: 'idle' }, words: text }, latest: { answer: { text } } }]);
  });

  it('answers 401 without a session of an owner, and writes nothing', async () => {
    const before = await h.turns();
    expect((await h.worker.input('not-a-session', 'main/main', 'k', 'Hello')).status).toBe(401);
    expect((await post('/host/threads', 'not-a-session', {})).status).toBe(401);
    expect(await h.turns()).toEqual(before);
  });

  it('streams a row of the board that comes after the stream began: the connections stay as long as the body', async () => {
    // A scope of its own: with a second device the Bot of the home would wait for a choice.
    const scope = tenantId(`worker-board-${randomUUID()}`);
    await h.substrate.provision(scope, configOf(botOf('main')));
    const { code } = await h.worker.admin<{ code: string }>('/host/pairing-code', { scope });
    const { accessToken } = await (await createDeviceSimulator({ baseUrl: h.worker.base })).pair(code);
    const abort = new AbortController();
    const response = await fetch(`${h.worker.base}/byok/board/stream`, { headers: { authorization: `Bearer ${accessToken}` }, signal: abort.signal });
    try {
      expect([response.status, response.headers.get('content-type')]).toEqual([200, 'text/event-stream; charset=utf-8']);
      // The headers are here, so the call of the Worker has returned. Only now somebody writes a row.
      const itemId = `item-${randomUUID()}`;
      await h.substrate.core.board.create(scope, { itemId, channel: 'worker', title: 'After the headers' });
      const reader = response.body!.getReader(), decoder = new TextDecoder();
      let text = '';
      for (const deadline = Date.now() + 30_000; !text.includes(itemId);) {
        if (Date.now() > deadline) throw new Error(`no board event for ${itemId}:\n${text}`);
        const { done, value } = await reader.read();
        if (done) throw new Error(`the stream ended before the board event:\n${text}`);
        text += decoder.decode(value, { stream: true });
      }
      const event = text.split('\n\n').find(block => block.includes(itemId))!;
      expect(event).toMatch(/^event: board\nid: \d+\ndata: /);
      expect(JSON.parse(event.slice(event.indexOf('data: ') + 'data: '.length))).toMatchObject({ itemId, channel: 'worker' });
    } finally {
      abort.abort();
    }
  });

  it('does the work at an alarm, and the cron leaves a clock alone that has one', async () => {
    const worker = await h.restart({ fault: 'drop-request' });
    // A request can have set the alarm before the first cron. `host.test.ts` has a clock without one.
    await worker.armClock();
    const turn = await h.input();
    await h.device.waitForStart(await h.task(turn));
    await worker.armClock();
    await until(async () => worker.lines('[clock] cron').length === 2 || undefined);
    expect(worker.lines('[clock] cron')[1]).toContain('found an alarm');
  });
});
