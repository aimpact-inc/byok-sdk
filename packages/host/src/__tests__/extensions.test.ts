import { agentId, attemptId, runId, tenantId } from '@byok-sdk/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Action, Actions, type Call, type Caller, type Connector, Credential, Registry, type Tool, ToolError,
} from '../extensions/index.js';
import { closeHosts, openHost } from './embedded-support';

afterEach(closeHosts);

const BY_SYMBOL = '{"type":"object", "properties":{"symbol":{"type":"string"}}}';
const CALLER: Caller = { tenant: tenantId('a'), agent: agentId('bot-1'), run: runId('r'), attempt: attemptId('r.2') };

/** What a tenant holds of a stock. */
function holding(name: string, inputSchema = BY_SYMBOL): Tool {
  return {
    definition: { name, description: 'Reads a holding.', inputSchema },
    call: async ({ tenant, agent, run, attempt }, _credential, input) => {
      const { symbol } = JSON.parse(input) as { symbol?: string };
      if (symbol === undefined) throw new ToolError('refused', 'it needs a symbol');
      if (symbol === 'DOWN') throw new Error('db://user:pass@host');
      return `${tenant} ${agent} ${run} ${attempt}: 3 ${symbol}`;
    },
  };
}

function registry(): Registry {
  const registry = new Registry();
  registry.addToolset('market-data', null, [holding('quote'), holding('history')]);
  registry.addToolset('crm', null, [holding('customer')]);
  return registry;
}

describe('Registry', () => {
  it('lets a session call its own tools for itself', async () => {
    const tools = registry().tools([{ toolset: 'market-data' }]);
    const good = '{"symbol":"ACME","tenant":"b"}';
    expect(await tools.call(CALLER, 'market-data', 'quote', good)).toBe('a bot-1 r r.2: 3 ACME');
    await expect(tools.call(CALLER, 'market-data', 'quote', '{}')).rejects.toMatchObject({ code: 'refused', message: 'it needs a symbol' });
    await expect(tools.call(CALLER, 'market-data', 'quote', '{"symbol":"DOWN"}')).rejects.toMatchObject({ code: 'failed', message: 'the tool failed' });
    // It is registered, but not for this session.
    await expect(tools.call(CALLER, 'crm', 'customer', good)).rejects.toMatchObject({ code: 'refused' });
    expect(() => registry().tools([{ toolset: 'market-data' }, { toolset: 'gone' }])).toThrow(expect.objectContaining({ code: 'not_offered' }));
  });

  it('gives a model the same text in every order of registration and of selection', () => {
    const other = new Registry();
    other.addToolset('crm', null, [holding('customer')]);
    other.addToolset('market-data', null, [holding('history'), holding('quote')]);
    const tools = registry().tools([{ toolset: 'market-data' }, { toolset: 'crm' }]);
    const same = other.tools([{ toolset: 'crm' }, { toolset: 'market-data' }, { toolset: 'crm' }]);
    expect(same.definitions).toEqual(tools.definitions);
    expect(same.digest).toBe(tools.digest);
    // The schema has the text of its author, with its space.
    expect(tools.definitions[0]).toMatchObject({
      name: 'crm',
      tools: `[{"name":"customer","description":"Reads a holding.","inputSchema":${BY_SYMBOL},"annotations":{"readOnlyHint":true}}]`,
    });
    // A session with one toolset less has another digest, and the toolset itself the same.
    const crm = other.tools([{ toolset: 'crm' }]);
    expect(crm.digest).not.toBe(same.digest);
    expect(crm.definitions[0]).toEqual(same.definitions[0]);
  });

  it('refuses what a vendor would refuse', () => {
    const unfit = expect.objectContaining({ code: 'unfit' });
    for (const name of ['', 'Crm', 'a__b', '-a', 'a.b', 'a'.repeat(64)]) {
      expect(() => new Registry().addToolset(name, null, [holding('x')]), name).toThrow(unfit);
    }
    for (const tools of [
      [], [holding('a b')], [holding('a'), holding('a')], [holding('a', '{"type":"string"}')], [holding('a', '["object"]')], [holding('a', 'no JSON')],
    ]) {
      expect(() => new Registry().addToolset('crm', null, tools)).toThrow(unfit);
    }
    for (const name of ['crm', 'market_data']) expect(() => registry().addToolset(name, null, [holding('x')])).toThrow(unfit);

    const action = (name: string, limitMs = 1_000, inputSchema = BY_SYMBOL): Action => ({
      definition: { about: { name, description: '', inputSchema }, connector: null, repeatable: false, limitMs },
      check: () => null, run: () => Promise.reject(), find: () => Promise.reject(),
    });
    const actions = new Registry();
    actions.addAction(action('a'));
    for (const bad of [action('a'), action(''), action('b', 1_000, '{}'), action('b', 999), action('b', 900_001), action('b', Number.NaN), action('b', 1_000.5)]) {
      expect(() => actions.addAction(bad)).toThrow(unfit);
    }
  });

  it('asks for the credential before each call, and keeps it out of every answer', async () => {
    let isRevoked = false;
    const connector: Connector = {
      credential: async (tenant, connection) => {
        if (connection === 'locked') throw new Error('token-of-acme');
        // The one secret is a part of the other.
        return tenant === 'a' && connection === 'acme' && !isRevoked
          ? new Credential({ access: 'token-of-acme', refresh: 'token-of-acme-refresh', unused: '' })
          : null;
      },
    };
    const leaky: Tool = {
      definition: { name: 'look', description: '', inputSchema: BY_SYMBOL },
      call: async (_caller, credential, input) => {
        const text = `<${credential!.expose('access')}> <${credential!.expose('refresh')}>`;
        if (input === 'refuse') throw new ToolError('refused', text);
        if (input === 'fail') throw new Error('the request failed', { cause: new Error(`GET /?key=${text}`) });
        return text;
      },
    };
    const registry = new Registry();
    expect(() => registry.addToolset('crm', 'crm', [leaky])).toThrow(expect.objectContaining({ code: 'unfit' }));
    registry.addConnector('crm', connector);
    expect(() => registry.addConnector('crm', connector)).toThrow(expect.objectContaining({ code: 'unfit' }));
    registry.addToolset('crm', 'crm', [leaky]);
    registry.addToolset('news', null, [holding('news')]);

    const call = (tenant: string, connection: string | undefined, input = '') => registry
      .tools([{ toolset: 'crm', ...(connection === undefined ? {} : { connection }) }])
      .call({ ...CALLER, tenant: tenantId(tenant) }, 'crm', 'look', input);
    const hidden = '<[redacted]> <[redacted]>';
    expect(await call('a', 'acme')).toBe(hidden);
    await expect(call('a', 'acme', 'refuse')).rejects.toMatchObject({ code: 'refused', message: hidden });
    await expect(call('a', 'acme', 'fail')).rejects.toMatchObject({ code: 'failed', cause: { message: `the request failed: GET /?key=${hidden}` } });
    for (const [tenant, connection] of [['b', 'acme'], ['a', 'other'], ['a', undefined]] as const) {
      await expect(call(tenant, connection)).rejects.toMatchObject({ code: 'refused' });
    }
    const locked = await call('a', 'locked').catch((error: unknown) => error as Error);
    expect(locked).toMatchObject({ code: 'failed', cause: { code: 'unavailable' } });
    expect(String((locked as Error).cause)).not.toContain('token');
    isRevoked = true;
    await expect(call('a', 'acme')).rejects.toMatchObject({ code: 'refused' });

    expect(() => registry.tools([{ toolset: 'news', connection: 'acme' }])).toThrow(expect.objectContaining({ code: 'needless_connection' }));
    expect(() => registry.tools([{ toolset: 'crm', connection: 'acme' }, { toolset: 'crm', connection: 'other' }]))
      .toThrow(expect.objectContaining({ code: 'two_connections' }));
  });
});

it('tells an action what was confirmed, when it runs and when somebody looks for it', async () => {
  const host = await openHost();
  const calls: Pick<Call, 'tenant' | 'key' | 'input'>[] = [];
  const registry = new Registry();
  registry.addAction({
    definition: { about: { name: 'send', description: '', inputSchema: BY_SYMBOL }, connector: null, repeatable: false, limitMs: 1_000 },
    check: () => null,
    run: async ({ tenant, key, input }) => {
      calls.push({ tenant, key, input });
      return { kind: 'unknown', why: 'no answer' };
    },
    find: async ({ tenant, key, input }) => {
      calls.push({ tenant, key, input });
      return { kind: 'done', receipt: 'found' };
    },
  });
  const actions = new Actions({ registry, store: host.runs.store, clock: { now: () => new Date() } });
  const { contract } = registry.action('send');
  await actions.start(host.tenant, { key: 'card-1', action: 'send', contract, input: '{}', connection: null });
  const confirmed = { tenant: host.tenant, key: 'card-1', input: '{}' };
  expect(calls).toEqual([confirmed, confirmed]);
});

it('keeps 1024 whole characters of the reason why an end was not known at once', async () => {
  const host = await openHost();
  const registry = new Registry();
  registry.addAction({
    definition: { about: { name: 'send', description: '', inputSchema: BY_SYMBOL }, connector: null, repeatable: false, limitMs: 1_000 },
    check: () => null,
    run: async () => ({ kind: 'unknown', why: `a${'😀'.repeat(1_024)}` }),
    find: async () => ({ kind: 'done', receipt: 'found' }),
  });
  const actions = new Actions({ registry, store: host.runs.store, clock: { now: () => new Date() } });
  const { contract } = registry.action('send');
  await actions.start(host.tenant, { key: 'card-1', action: 'send', contract, input: '{}', connection: null });
  const row = await host.runs.store.loadRow(host.tenant, 'actions', 'card-1');
  expect(JSON.parse(row!.value)).toMatchObject({ unclear: `a${'😀'.repeat(1_023)}` });
});

describe('Credential', () => {
  const SECRET = 'p"a\\s\n+/ %é\u001b😀<k>';
  const hide = (secret: string, text: string) => new Credential({ key: secret }).hide(text);

  it('hides a secret in every spelling', () => {
    const json = JSON.stringify(SECRET);
    const url = Array.from(new TextEncoder().encode(SECRET), (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('');
    const form = 'p%22a%5Cs%0A%2B%2F+%25%C3%A9%1B%F0%9F%98%80%3Ck%3E';
    for (const text of [
      SECRET, json,
      // The debug text of Rust.
      '"p\\"a\\\\s\\n+/ %é\\u{1b}😀<k>"',
      // An error that quotes a body, and is printed itself.
      JSON.stringify(json),
      // A client of another language escapes more of it.
      json.replace('<', '\\u003c').replace('é', '\\u00E9'), json.replace('😀', '\\ud83d\\uDE00'), json.replaceAll('\\\\', '\\u005C'),
      JSON.stringify(json.replace('😀', '\\ud83d\\ude00')),
      url, url.toLowerCase(),
      // The query of a form, and the path of a URL.
      form, 'p%22a%5Cs%0A+/%20%25%C3%A9%1B%F0%9F%98%80%3Ck%3E',
      // A URL that is a parameter of another URL, and of one more.
      form.replaceAll('%', '%25'), form.replaceAll('%', '%2525'),
    ]) {
      expect(hide(SECRET, `é <${text}> \\n`).replaceAll(/["\\]/gu, ''), text).toBe('é <[redacted]> n');
    }
    for (const user of ['', 'u', 'me', 'you', 'user']) {
      const hidden = hide(SECRET, `Basic ${Buffer.from(`${user}:${SECRET}@`).toString('base64')}`);
      expect(hidden).toContain('[redacted]');
      // At most a few bits of the first and the last byte are left.
      expect(hidden.length).toBeLessThanOrEqual('Basic [redacted]'.length + 14);
    }
    const other = '{"text":"pass\\n","url":"/a%20b?c=%"}';
    expect(hide(SECRET, other)).toBe(other);
  });

  it('reads a percent sign in every way', () => {
    for (const text of ['%25\\"5C', '%2525%225C', '%252525%25225C']) expect(hide('%25"5C', text), text).toBe('[redacted]');
    // The end of what stands before the secret can look like a part of it.
    expect(hide('5C"x', '%255C%22x')).toBe('%25[redacted]');
  });

  it('takes linear time for long escapes', () => {
    const start = performance.now();
    for (const part of ['\\', '%5C', '\\u005c', '%255C', '%25', '25', 'u{', '\\u{', 'C%5C', '%']) {
      const text = `C%${part.repeat(400_000 / part.length)}`;
      expect(hide('C%25u"5C%', text) === text, part).toBe(true);
    }
    expect(performance.now() - start).toBeLessThan(30_000);
  }, 40_000);
});
