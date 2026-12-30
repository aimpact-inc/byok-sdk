import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PiAdapter } from '@byok-sdk/worker/pi';
import { startPreparedOperation } from '../../../worker/src/__tests__/fixtures/prepared-operation';
import { exactProviderProfileBinding } from '@byok-sdk/runtime';
import { parseModelProviderProfile } from '@byok-sdk/runtime';
import { buildPiProviderArgs } from '@byok-sdk/worker/internal';
import { parsePiProviderLauncherOptions, buildPiProviderChildEnvironment } from '../pi-provider-launcher-core';
import { PI_MODEL_FIXTURE } from '../../../runtime/src/fixtures/pi-model-config';

describe('Pi adapter / credential launcher composition', () => {
  it.each(['env', 'package'] as const)('%s preserves SDK host config and committed environment without forwarding ambient credentials', async (source) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pi-launcher-composition-'));
    let captured: { args: string[]; env: NodeJS.ProcessEnv } | undefined;
    try {
      const profile = parseModelProviderProfile({
        adapter: 'openai_compatible', auth_mode: 'none', base_url: 'http://127.0.0.1:9191/v1',
        capabilities: [], created_at: '2026-09-10T00:00:00.000Z', updated_at: '2026-09-10T00:00:00.000Z',
        display_name: 'Synthetic', enabled: true, kind: 'model', model: 'glm-5.3-flash',
        profile_ref: 'test-zai', provider_kind: 'custom', pi_model: PI_MODEL_FIXTURE,
      });
      const binding = exactProviderProfileBinding(profile);
      const providerProfile = { ...binding, requiredCapabilities: [...binding.requiredCapabilities] };
      const adapter = new PiAdapter({
        resolveBin: () => ({ command: path.join(dir, 'pi'), source }),
        byokLauncher: { command: path.join(dir, 'launcher'), profileDbPath: path.join(dir, 'profiles.db'), sessionDir: path.join(dir, 'sessions') },
        validateProviderProfileBinding: async admitted => { expect(admitted).toEqual(providerProfile); },
        spawnFn: ((_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
          captured = { args, env: options.env }; throw new Error('capture only');
        }) as never,
      });
      await expect(startPreparedOperation(adapter, {
        instruction: 'Synthetic input',
        target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'byok-profile', providerProfile } },
      }, { workspaceDir: dir, env: { ZAI_API_KEY: 'must-not-forward', UNRELATED: 'must-not-forward' } })).rejects.toThrow();
      expect(captured).toBeDefined();
      const options = parsePiProviderLauncherOptions(captured!.args);
      expect(options.runtimeEntry).toBe('pi-rpc');
      expect(options.piBin).toBe(source === 'package' ? process.execPath : path.join(dir, 'pi'));
      expect(options.piEntry).toBe(source === 'package' ? path.join(dir, 'pi') : undefined);
      expect(buildPiProviderArgs(profile, options.piArgs)).toEqual([
        ...options.piArgs, '--provider', 'byok-sdk-test-zai', '--model', 'glm-5.3-flash', '--thinking', 'low',
      ]);
      expect(options.piArgs).toContain('--config');
      expect(options.piArgs).not.toContain('--extension');
      const env = buildPiProviderChildEnvironment({ ambient: captured!.env, projectionDir: options.piProjectionDir!, sessionDir: options.sessionDir });
      expect(env.BYOK_PI_MCP_CONFIG_PATH).toBeUndefined();
      expect(env.BYOK_PI_PERMISSION_MODE).toBeUndefined();
      expect(env.ZAI_API_KEY).toBeUndefined();
      expect(env.UNRELATED).toBeUndefined();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
