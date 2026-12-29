import { runId } from '@byok-sdk/kernel';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGE_WORK, TENANT_A, createAppHarness, grant, polled, submitRun } from './support/harness';

const BASE = ['agent-memory-selection', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session'];
const { messageEgress: _, ...terms } = MESSAGE_WORK.offer;
const target = { lane: 'harness' as const, harnessId: 'pi', selection: { mode: 'device-default' as const } };
const offer = { ...terms, target, session: { mode: 'fresh' as const }, agentMemory: 'none' as const };
const TERMS = [
  ['agentMemoryCommit', 'agent-memory-commit-on-success', { agentMemoryCommit: 'on-success-if-advertised' }, 'on-success'],
  ['nativeSessions', 'native-sessions', { nativeSessions: { fromMs: 1, toMs: 2, ifAdvertised: true } }, { fromMs: 1, toMs: 2 }],
] as const;

describe.each(TERMS)('%s that the product only wants where the device has it', (field, capability, wanted, given) => {
  it.each([[true, true], [true, false], [false, true], [false, false]])(
    'follows the device at the submission that is stored (first %s, then %s)', async (first, then) => {
      const harness = createAppHarness();
      const device = await harness.pairDevice(TENANT_A);
      const advertise = (isAdvertised: boolean) => grant(harness, device, ...BASE, ...(isAdvertised ? [capability] : []));
      const submit = () => submitRun(harness, device, 'conditional', { offer: { ...offer, ...wanted } });
      await advertise(first);
      vi.spyOn(harness.runs.store, 'commit').mockRejectedValueOnce(new Error('the store is away'));
      await expect(submit()).rejects.toThrow('the store is away');
      expect(await harness.runs.get(TENANT_A, runId('conditional'))).toBeNull();

      await advertise(then);
      await submit();
      const [message] = await polled(harness, device);
      if (then) expect(message?.payload).toMatchObject({ [field]: given });
      else expect(message?.payload).not.toHaveProperty(field);
    },
  );
});
