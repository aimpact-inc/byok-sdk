import type { LoginShellSnapshot, WindowsLogonRegistry, WindowsRegistryString } from '@byok-sdk/platform';

/**
 * Pure setup helpers loaded by `setup-runtime-environment.ts` before any test
 * file's `vi.mock()` calls execute. Must NEVER statically import workspace
 * barrels or `node:child_process`.
 */
export const TEST_LOGIN_SHELL_SNAPSHOT: LoginShellSnapshot = Object.freeze({
  status: Object.freeze({ source: 'login-shell', shell: 'test', durationMs: 0 }),
  get env() { return process.env; },
});

export function testWindowsLogonRegistry(live: Readonly<Record<string, string | undefined>> = process.env): WindowsLogonRegistry {
  return {
    source: 'registry',
    get machine() {
      const machine = new Map<string, WindowsRegistryString>();
      for (const [name, value] of Object.entries(live)) {
        const upper = name.toUpperCase();
        if (value !== undefined && (upper === 'PATH' || upper === 'PATHEXT')) machine.set(upper, { expand: false, value });
      }
      return machine;
    },
    user: new Map(),
  };
}

export const TEST_LEASE_WRITER_IDENTITY = {
  host: '0'.repeat(64),
  boot: process.platform === 'win32' ? '1700000000' : '00000000-0000-4000-8000-000000000000',
  pidNamespace: 'pid:[4026531836]',
} as const;

export async function installTestLeaseWriterProbe(): Promise<void> {
  // Imported here, not at the top: the setup file loads this module before a
  // test file's vi.mock calls apply, and a static import would bind the
  // writer's command runner to the unmocked node:child_process.
  const { setAgentHomeLeaseWriterProbeForTests, systemAgentHomeLeaseWriterProbe } = await import('../../agent-home-writer');
  setAgentHomeLeaseWriterProbeForTests({
    ...systemAgentHomeLeaseWriterProbe,
    host: async () => TEST_LEASE_WRITER_IDENTITY.host,
    boot: async () => TEST_LEASE_WRITER_IDENTITY.boot,
    pidNamespace: async () => TEST_LEASE_WRITER_IDENTITY.pidNamespace,
  });
}
