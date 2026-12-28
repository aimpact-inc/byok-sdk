import { describe, expect, it, vi } from 'vitest';
import type { ByokPool } from '../pool';
import { tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '../clock.js';
import { PostgresPresenceStore } from '../stores/core/presence';

describe('presence upsert SQL binding contract', () => {
  it.each([0, 10_000])('binds a zero-only bypass while retaining clock-derived TTL and threshold: %s', async minimumIntervalMs => {
    const clock = createMutableClock();
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const store = new PostgresPresenceStore({ query } as unknown as ByokPool, clock);
    clock.advance(-5_000);
    await expect(store.publish(tenantId('sql-presence'), {
      deviceId: 'device', level: 'working', ttlMs: 60_000, minimumIntervalMs,
    })).rejects.toMatchObject({ code: 'hint_rate_limited' }); // Empty RETURNING still has the same typed refusal.
    const [sql, values] = query.mock.calls[0]!;
    expect(sql).toMatch(/WHERE device_presence\.expires_at <= EXCLUDED\.observed_at\s+OR device_presence\.observed_at <= \$12\s+OR \$13::boolean/);
    expect(values[9]).toBe(clock.now().toISOString());
    expect(values[10]).toBe(new Date(clock.now().getTime() + 60_000).toISOString());
    expect(values[11]).toBe(new Date(clock.now().getTime() - minimumIntervalMs).toISOString());
    expect(values[12]).toBe(minimumIntervalMs === 0);
  });

  it('stores and returns the runtime capability matrix with only its known keys (#1103)', async () => {
    const clock = createMutableClock();
    const matrix = {
      steer: true, resume: true, toolAuthorizationAuto: true, preparedLane: true, selectionModes: ['byok-profile'], effort: false,
      isolation: { userInstructions: true, userOutputStyle: true, userMemory: false, userSkills: true, userHookContext: false, userMcpServers: false, sessionPersistence: false },
    };
    const executor = { id: 'pi', version: '1.4.0', readerResourceFolders: true, capabilities: matrix };
    const runtimeUnavailable = [{ id: 'codex', cause: 'version_blocked', retryable: false }];
    const row = {
      tenant_id: 'sql-presence', device_id: 'device', level: 'online', detail: null, configured_toolsets: null, client_version: null,
      protocol_versions: null, harnesses: [executor], runtime_unavailable: runtimeUnavailable,
      observed_at: clock.now().toISOString(), expires_at: new Date(clock.now().getTime() + 60_000).toISOString(),
    };
    const query = vi.fn().mockResolvedValue({ rows: [row] });
    const store = new PostgresPresenceStore({ query } as unknown as ByokPool, clock);
    const hint = await store.publish(tenantId('sql-presence'), {
      deviceId: 'device', level: 'online', ttlMs: 60_000, minimumIntervalMs: 0,
      harnesses: [{ ...executor, capabilities: { ...matrix, isolation: { ...matrix.isolation, extra: true } as typeof matrix.isolation, extra: true } as typeof matrix }],
      runtimeUnavailable,
    });
    const [, values] = query.mock.calls[0]!;
    expect(JSON.parse(values[7])).toEqual([executor]);
    expect(JSON.parse(values[8])).toEqual(runtimeUnavailable);
    expect(hint.harnesses).toEqual([executor]);
    expect(hint.runtimeUnavailable).toEqual(runtimeUnavailable);
    expect(Object.isFrozen(hint.harnesses?.[0]?.capabilities?.isolation)).toBe(true);
  });
});
