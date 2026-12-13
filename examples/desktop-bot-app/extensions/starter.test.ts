import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { handleRenewals, renewals } from './starter.ts';

function run(args: string[], input = '') {
  const result = spawnSync(process.execPath, args, {
    input, cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 12_000,
  });
  if (result.error) throw result.error;
  return result;
}

describe('optional TypeScript example', () => {
  it('honors task cancellation before returning a result', async () => {
    const reason = new Error('Task ended');
    await expect(handleRenewals({ name: renewals.id, arguments: { days: 7 }, signal: AbortSignal.abort(reason) }))
      .rejects.toBe(reason);
  });

  it('previews simulated grants without installing a tool, and never echoes invalid JSON', () => {
    const demo = run(['extensions/inspect.ts']);
    expect(demo.status, demo.stderr).toBe(0);
    expect(JSON.parse(demo.stdout)).toMatchObject({
      example: true, dryRun: true, operation: { id: 'renewals_due' },
      entries: { person: { ready: true }, bot: { visible: false }, routine: { visible: false } },
    });
    const op = JSON.parse(demo.stdout).operation;
    const preview = run(['extensions/inspect.ts', '--stdin'], JSON.stringify([op, {
      extensionId: op.extensionId, id: op.id, location: 'device', protocol: 'mcp', custody: 'none', effect: 'read',
      source: 'tenant', available: true, enabled: true, environment: ['runtime'], grants: { routine: true },
    }]));
    expect(preview.status, preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({
      dryRun: true, source: 'tenant',
      entries: { person: { visible: false }, bot: { visible: false }, routine: { ready: true } },
    });
    for (const input of ['private text', '[{"command":"private text"},{}]']) {
      const rejected = run(['extensions/inspect.ts', '--stdin'], input);
      expect(rejected.status).toBe(2);
      expect(rejected.stdout).toBe('');
      expect(rejected.stderr).not.toContain('private text');
    }
  });

  it('lists and invokes only the selected read operation over stdio', () => {
    const input = [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list', params: {} },
      { id: 3, method: 'tools/call', params: { name: 'renewals_due', arguments: { days: 7 } } },
      { id: 4, method: 'tools/call', params: { name: 'renewals_due', arguments: { days: -1 } } },
      { id: 5, method: 'tools/call', params: { name: 'other_tool', arguments: {} } },
    ].map(message => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n';
    const probe = run(['--input-type=module', '-e', `
      import extension, { renewals } from './extensions/starter.ts';
      import assert from 'node:assert/strict';
      assert.deepEqual({
        extensionId: renewals.extensionId, id: renewals.id,
        location: renewals.location, protocol: renewals.protocol, custody: renewals.custody, effect: renewals.effect,
      }, {
        extensionId: 'example-renewals', id: 'renewals_due',
        location: 'device', protocol: 'mcp', custody: 'none', effect: 'read',
      });
      for (const entry of ['host.cjs', undefined]) {
        const created = extension.createExtensions({helperHost: {executable: 'host', entry}});
        assert.deepEqual(Object.keys(created), ['productToolsets']);
        const { productToolsets: [spec] } = created;
        assert.equal(spec.attachment, 'selectable');
        assert.equal(spec.defaultSelected, false);
        const command = spec.config.mcpServers[spec.id];
        assert.deepEqual(command.args, [...(entry ? [entry] : []), 'example-renewals-mcp']);
        assert.deepEqual(command.approveTools, ['renewals_due']);
      }
      assert.equal(extension.runArgvRole({args: ['other']}), undefined);
      assert.equal(extension.runArgvRole({args: ['example-renewals-mcp', 'extra']}), 1);
      process.exitCode = await extension.runArgvRole({args: ['example-renewals-mcp']});
    `], input);
    expect(probe.status, probe.stderr).toBe(0);
    const responses = probe.stdout.trim().split('\n').map(line => JSON.parse(line));
    expect(responses.find(r => r.id === 2).result.tools).toMatchObject([{
      name: 'renewals_due', annotations: { readOnlyHint: true, openWorldHint: false },
    }]);
    expect(responses.find(r => r.id === 3).result.structuredContent).toEqual({ contracts: [{ reference: 'DEMO-01', daysLeft: 5 }] });
    expect(responses.find(r => r.id === 4).error.code).toBe(-32602);
    expect(responses.find(r => r.id === 5).error.code).toBe(-32602);
  });
});
