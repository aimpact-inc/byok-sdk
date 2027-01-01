import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  ControlError,
  MAX_TOOL_TEXT,
  OpenError,
  ProviderKey,
  WITHOUT_ASKING,
  applyAccountEnv,
  boundToolText,
  checkProviderCaCert,
  checkProviderHeaders,
  open,
  probe,
  sameAccount,
  type Descriptor,
  type Launch,
  type Provider,
  type Session,
  type ToolCall,
  type ToolGate,
  type Verdict,
} from '../index.js';
import { ScriptedBrain, checkBrain, scriptedLaunch } from '../testing/stub-runtime.js';

const denyAll: ToolGate = {
  async authorize(_call: ToolCall): Promise<Verdict> {
    return { kind: 'deny', reason: 'test' };
  },
};

function withProvider(overrides: Partial<Provider> = {}, model?: string): Launch {
  return scriptedLaunch({
    ...(model === undefined ? {} : { model }),
    provider: {
      protocol: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      model: 'm',
      contextTokens: 2,
      outputTokens: 1,
      ...overrides,
    },
  });
}

function withFileScope(toolGate?: ToolGate): Launch {
  return scriptedLaunch({
    ...(toolGate === undefined ? {} : { toolGate }),
    fileScope: [{ path: '/workspace', writable: true }],
  });
}

describe('byok-brain contract', () => {
  it('passes checkBrain with ScriptedBrain.plain()', async () => {
    await checkBrain(ScriptedBrain.plain(), scriptedLaunch(), {
      short: 'hello',
      endless: 'endless',
    });
  });

  it('refuses every unsupported option in probe and open without leaking secrets', async () => {
    const cases: Array<readonly [string, Launch]> = [
      ['resume', scriptedLaunch({ resume: 's' })],
      ['mcp_servers', scriptedLaunch({ mcpServers: [{ name: 'tools', url: 'http://127.0.0.1:1/secret-path' }] })],
      ['tool_gate', scriptedLaunch({ toolGate: denyAll })],
      ['provider_key', scriptedLaunch({ providerKey: new ProviderKey('sk-secret') })],
      ['effort', scriptedLaunch({ effort: 'high' })],
      ['instructions', scriptedLaunch({ instructions: 'be brief' })],
      ['file_scope', withFileScope()],
      ['read_only', scriptedLaunch({ readOnly: true })],
      ['provider', withProvider()],
      ['subscription', scriptedLaunch({ subscription: true })],
      ['images', scriptedLaunch({ images: true })],
      ['skills', scriptedLaunch({ skills: [{ id: 'review', name: 'Review', dir: '/scratch/skills/0-review' }] })],
      ['prepare_input', scriptedLaunch({
        prepared: {
          sessionId: 'sess-1',
          history: [{ role: 'user', text: 'hi' }],
          expectedRequestBodySha256: 'a'.repeat(64),
          hideBuiltInTools: true,
        },
      })],
    ];
    for (const [option, launch] of cases) {
      if (launch.providerKey !== undefined) {
        expect(inspect(launch.providerKey)).not.toContain('secret');
        expect(JSON.stringify(launch.providerKey)).not.toContain('secret');
      }

      await expect(probe(ScriptedBrain.plain(), launch)).rejects.toMatchObject({
        name: 'OpenError',
        kind: 'unsupported',
        detail: option,
      });
      await expect(open(ScriptedBrain.plain(), launch)).rejects.toMatchObject({
        name: 'OpenError',
        kind: 'unsupported',
        detail: option,
      });
    }
  });

  it('requires a finite provider temperature', async () => {
    const brain = new ScriptedBrain({
      ...ScriptedBrain.plain().descriptor(),
      provider: true,
    });
    await expect(open(brain, withProvider({ temperature: 0.2 }))).resolves.toBeDefined();
    for (const temperature of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const expected = { kind: 'unsupported', detail: 'temperature: must be a finite number' };
      await expect(open(brain, withProvider({ temperature }))).rejects.toMatchObject(expected);
      await expect(probe(brain, withProvider({ temperature }))).rejects.toMatchObject(expected);
    }
  });

  it('enforces fileScope requires toolGate', async () => {
    const brain = new ScriptedBrain({
      ...ScriptedBrain.plain().descriptor(),
      toolGate: true,
      fileScope: true,
    });
    await expect(open(brain, withFileScope(denyAll))).resolves.toBeDefined();
    await expect(open(brain, withFileScope())).rejects.toMatchObject({
      kind: 'missing',
      detail: 'tool_gate',
    });
  });

  it('enforces provider and model exclusivity', async () => {
    const brain = new ScriptedBrain({
      ...ScriptedBrain.plain().descriptor(),
      provider: true,
    });
    await expect(open(brain, withProvider())).resolves.toBeDefined();
    await expect(open(brain, withProvider({}, 'n'))).rejects.toMatchObject({
      kind: 'unsupported',
      detail: 'model',
    });
    await expect(open(brain, scriptedLaunch())).rejects.toMatchObject({
      kind: 'missing',
      detail: 'provider',
    });
  });

  it('enforces onlyWithoutAsking refuses readOnly and requires withoutAsking', async () => {
    const brain = new ScriptedBrain({
      ...ScriptedBrain.plain().descriptor(),
      readOnly: true,
      onlyWithoutAsking: true,
    });
    await expect(open(brain, scriptedLaunch({ readOnly: true, withoutAsking: true }))).rejects.toMatchObject({
      kind: 'unsupported',
      detail: 'read_only',
    });
    await expect(open(brain, scriptedLaunch({ withoutAsking: false }))).rejects.toMatchObject({
      kind: 'missing',
      detail: WITHOUT_ASKING,
    });
    await expect(open(brain, scriptedLaunch({ withoutAsking: true }))).resolves.toBeDefined();
  });

  it('applies account config env case-insensitively and matches account identity', () => {
    const cfg = { configDirEnv: 'BRAIN_CONFIG_DIR', usageProbe: true };
    expect(() => applyAccountEnv(cfg, { brain_config_dir: '/old' }, 'relative/dir')).toThrow(OpenError);
    const updated = applyAccountEnv(cfg, { brain_config_dir: '/old', PATH: '/usr/bin' }, '/isolated/dir');
    expect(updated).toEqual({ PATH: '/usr/bin', BRAIN_CONFIG_DIR: '/isolated/dir' });

    expect(sameAccount(
      { email: 'User@Example.com', organization: 'org-1' },
      { email: 'user@example.com', organization: 'org-1', organizationName: 'Org', plan: 'pro' },
    )).toBe(true);
    expect(sameAccount(
      { email: 'user@example.com', organization: 'org-1' },
      { email: 'user@example.com', organization: 'org-2' },
    )).toBe(false);
  });

  it('checks provider headers, CA cert path, and ToolText', () => {
    const key = new ProviderKey('secret-token');
    expect(checkProviderHeaders({ headers: { 'X-Title': 'byok' } }, key)).toBeUndefined();
    expect(checkProviderHeaders({ headers: { Authorization: 'Bearer x' } }, key)).toBeDefined();
    expect(checkProviderHeaders({ headers: { 'X-Leak': 'prefix secret-token' } }, key)).toBeDefined();
    expect(checkProviderCaCert({ caCertPath: '/etc/ssl/ca.pem' })).toBeUndefined();
    expect(checkProviderCaCert({ caCertPath: 'relative.pem' })).toBeDefined();

    const cut = boundToolText('x'.repeat(MAX_TOOL_TEXT + 10));
    expect(cut.kind).toBe('cut');
    if (cut.kind === 'cut') {
      expect(cut.total).toBe(MAX_TOOL_TEXT + 10);
      expect(cut.head.length + cut.tail.length).toBe(MAX_TOOL_TEXT);
    }

    const sessionCheck: Session = {
      control: {
        sessionRef: () => 's',
        async prompt() {},
        async steer() {},
        async followUp() {},
        async interrupt() {},
        async close() {},
      },
      events: (async function* () {})(),
    };
    expect(sessionCheck.control.sessionRef()).toBe('s');
  });

  it('denies tool calls through ScriptedBrain toolGate', async () => {
    const descriptor: Descriptor = {
      ...ScriptedBrain.plain().descriptor(),
      toolGate: true,
    };
    const { control, events } = await open(new ScriptedBrain(descriptor), scriptedLaunch({ toolGate: denyAll }));
    await control.prompt({ text: 'tool', images: [] });
    const seen = [];
    for await (const event of events) {
      seen.push(event);
      if (event.kind === 'turn_ended') break;
    }
    expect(seen).toContainEqual(expect.objectContaining({
      kind: 'tool_ended',
      failed: true,
      output: { kind: 'whole', text: 'test' },
    }));
    await control.close();
  });

  it('rejects steer when unsupported on ScriptedBrain', async () => {
    const { control } = await open(ScriptedBrain.plain(), scriptedLaunch());
    await expect(control.steer({ text: 'hi', images: [] })).rejects.toBeInstanceOf(ControlError);
    await control.close();
  });
});
