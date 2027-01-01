/**
 * Opt-in smoke test against a real agent-browser and Chrome for Testing; skipped unless both paths are given:
 *
 *   BYOK_EFFECTS_SMOKE_AGENT_BROWSER=/abs/agent-browser BYOK_EFFECTS_SMOKE_CHROME=/abs/chrome npx vitest run agent-browser.smoke
 *
 * It needs direct HTTPS access to example.com (the backend gets no proxy settings).
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Runner } from './test/harness.ts';

const executable = process.env.BYOK_EFFECTS_SMOKE_AGENT_BROWSER;
const chromeExecutable = process.env.BYOK_EFFECTS_SMOKE_CHROME;

describe.skipIf(!executable || !chromeExecutable)('byok-effects-runner with agent-browser', () => {
  it('opens, observes, rejects forbidden override args, and closes the session', { timeout: 120_000 }, async () => {
    // A short root keeps the daemon socket under the 104-byte sun_path limit.
    const root = mkdtempSync(path.join(tmpdir(), 'fx-'));
    const runner = new Runner();
    try {
      expect(await runner.open({
        backend: 'agent-browser', executable: executable!, chromeExecutable: chromeExecutable!, session: 'bot-smoke',
        profileDir: path.join(root, 'profile'), stateDir: path.join(root, 'run'), runtimeDir: path.join(root, 'rt'),
      })).toMatchObject({ type: 'ready', backend: 'agent-browser' });
      const opened = await runner.call('agent_browser_open', { url: 'https://example.com/' }, { grants: [] });
      expect(opened.prompts).toHaveLength(1);
      expect(opened.report.ok, opened.report.text).toBe(true);
      const snap = await runner.call('agent_browser_snapshot', {}, { grants: ['https://example.com'] });
      expect(snap.report.ok).toBe(true);
      expect(snap.report.text).toContain('https://example.com');
      const rejected = await runner.call('agent_browser_open', { url: 'https://example.com/', session: 'other' }, { grants: ['https://example.com'] });
      expect(rejected.report).toMatchObject({ ok: false, code: 'invalid_arguments' });
    } finally {
      // Always close: the daemon calls setsid(), so killing the runner would leave it until its idle timeout.
      expect(await runner.close()).toBe(0);
    }
  });
});
