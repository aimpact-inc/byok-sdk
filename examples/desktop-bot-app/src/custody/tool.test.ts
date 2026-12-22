import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLoginShellSnapshotSource } from '@byok-sdk/client/testing';
import { InMemorySecretStore, type ModelProviderSecretName } from '@byok-sdk/keys';
import { refusalReceipt, runCustody } from './child.ts';
import { runKeysCommand } from '../host/keys/commands.ts';
import * as stores from '../host/keys/secret-store.ts';
import * as programs from './tool-program.ts';
import { pluginSecrets } from '../host/plugins/toolsets.ts';
import { remoteSecrets } from '../host/tools/connections.ts';
import { deleteToolKey, runToolLauncher, toolCustodyEnvironment, toolKeyPresent, toolLauncherArgs } from './tool.ts';

const secret = 'synthetic-fixture-value';
const revision = 'b'.repeat(64);
const request = { op: 'tool_credential', revision, secret };
let root: string;
let keys: InMemorySecretStore<ModelProviderSecretName>;

async function submit(input = request) {
  return runCustody(Readable.from([Buffer.from(JSON.stringify(input))]), path.join(root, 'never.db'), keys);
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'tool-custody-test-'));
  keys = new InMemorySecretStore();
  vi.spyOn(stores, 'platformSecretStore').mockReturnValue(keys);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function fixture() {
  const binding = {
    toolsetId: 'brave-search-mcp', serverName: 'brave-search-mcp', node: process.execPath,
    command: path.join(root, 'fixture.mjs'), args: [], keyName: 'BRAVE_API_KEY', revision,
  };
  vi.spyOn(programs, 'braveBinding').mockResolvedValue(binding);
  return binding;
}

describe('tool custody', () => {
  it('sends the key only to the approved child, then refuses an old revision and a removed key', async () => {
    const binding = fixture();
    vi.stubEnv('UNRELATED_TEST_KEY', 'parent-only');
    const digest = createHash('sha256').update(secret).digest('hex');
    await writeFile(binding.command, `
      import { createHash } from 'node:crypto';
      if (process.env.UNRELATED_TEST_KEY || process.argv.length !== 2) process.exit(2);
      if (createHash('sha256').update(process.env.BRAVE_API_KEY).digest('hex') !== '${digest}') process.exit(3);
    `);
    const answer = await submit();
    expect(answer).toEqual({ status: { revision, stored: true } });
    expect(await keys.has(revision as ModelProviderSecretName)).toBe(false);
    const argv = toolLauncherArgs(revision);
    expect(JSON.stringify({ answer, argv, binding })).not.toContain(secret);
    expect(await runKeysCommand(argv, root, { secretServicePrefix: undefined })).toBe(0);
    expect(process.env.BRAVE_API_KEY).not.toBe(secret);
    vi.mocked(programs.braveBinding).mockResolvedValueOnce({ ...binding, revision: 'a'.repeat(64) });
    expect(await runKeysCommand(argv, root, { secretServicePrefix: undefined })).toBe(1);
    expect(await deleteToolKey(revision, undefined)).toBe(true);
    expect(await runKeysCommand(argv, root, { secretServicePrefix: undefined })).toBe(1);
    expect(await deleteToolKey(revision, undefined)).toBe(false);
  });

  it('rejects a namesake program and malformed changes before writing anything', async () => {
    await writeFile(path.join(root, 'brave-search-mcp-server'), 'unreviewed', { mode: 0o700 });
    setLoginShellSnapshotSource(async () => ({ status: { source: 'login-shell', shell: 'fixture', durationMs: 0 }, env: { PATH: root } }));
    await expect(submit()).rejects.toMatchObject({ code: 'tool_binding_changed' });
    for (const change of [{ ...request, secret: 'two\nlines' }, { ...request, revision: 'bad' }, { ...request, command: 'other' }]) {
      await expect(submit(change)).rejects.toMatchObject({ code: 'custody_request_invalid' });
    }
    expect(await deleteToolKey(revision, undefined)).toBe(false);
    const open = vi.fn();
    expect(await runToolLauncher(['launch', revision, 'other'], open)).toBe(1);
    expect(open).not.toHaveBeenCalled();
  });

  it('reports presence through a helper without passing unrelated parent values or swallowing errors', async () => {
    vi.stubEnv('UNRELATED_TEST_KEY', 'parent-only');
    vi.stubEnv('BYOK_PROFILE', 'staging');
    expect(toolCustodyEnvironment()).not.toHaveProperty('UNRELATED_TEST_KEY');
    expect(toolCustodyEnvironment()).toHaveProperty('BYOK_PROFILE', 'staging');
    const helper = { mode: 'self-executable', executable: process.execPath, entry: path.join(root, 'check.mjs') } as const;
    await writeFile(helper.entry, `
      if (process.env.UNRELATED_TEST_KEY || process.argv[3] !== 'present') process.exit(1);
      process.exit(process.argv[4] === '${revision}' ? 0 : 1);
    `);
    expect(await toolKeyPresent(revision, helper)).toBe(true);
    await expect(toolKeyPresent('c'.repeat(64), helper)).rejects.toMatchObject({ code: 'tool_store_unavailable' });
  });

  it('refuses a stale revision and redacts backend failures', async () => {
    fixture();
    await expect(submit({ ...request, revision: 'c'.repeat(64) })).rejects.toMatchObject({ code: 'tool_binding_changed' });
    vi.spyOn(keys, 'scope').mockImplementation(() => { throw new Error(secret); });
    const refusal = await submit().catch(refusalReceipt);
    expect(refusal).toMatchObject({ ok: false, code: 'tool_store_unavailable' });
    expect(JSON.stringify(refusal)).not.toContain(secret);
    expect(await runKeysCommand(toolLauncherArgs(revision), root, { secretServicePrefix: undefined })).toBe(1);
  });

  it('stores an access token for a server added by address where the Host reads it, and answers without it', async () => {
    const answer = await submit({ ...request, op: 'tool_token', secret: ` ${secret} ` });
    expect(answer).toEqual({ status: { revision, stored: true } });
    expect(await remoteSecrets(keys as unknown as InMemorySecretStore<string>).token(revision)).toBe(secret);
    await expect(submit({ ...request, op: 'tool_token', secret: 'two\nlines' })).rejects.toMatchObject({ code: 'custody_request_invalid' });
  });

  it('stores a plugin key where the Host reads plugin keys, and refuses a malformed entry, a multi-line key or a backend error', async () => {
    const plugin = { ...request, op: 'plugin_secret' };
    for (const change of [{ ...plugin, revision: 'B'.repeat(64) }, { ...plugin, secret: 'two\nlines' }, { ...plugin, host: 'elsewhere' }]) {
      await expect(submit(change)).rejects.toMatchObject({ code: 'custody_request_invalid' });
    }
    const host = keys as unknown as InMemorySecretStore<string>;
    expect(await pluginSecrets(host).has(revision)).toBe(false);
    expect(await submit(plugin)).toEqual({ status: { revision, stored: true } });
    expect(await pluginSecrets(host).get(revision)).toBe(secret);
    // An access token of the same name is another entry.
    expect(await remoteSecrets(host).token(revision)).toBeUndefined();

    vi.spyOn(keys, 'scope').mockImplementation(() => { throw new Error(secret); });
    const refusal = await submit(plugin).catch(refusalReceipt);
    expect(refusal).toMatchObject({ ok: false, code: 'tool_store_unavailable' });
    expect(JSON.stringify(refusal)).not.toContain(secret);
  });
});
