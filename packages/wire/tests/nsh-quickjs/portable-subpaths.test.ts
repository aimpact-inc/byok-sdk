import { describe, expect, test } from 'nsh/test';

// Exercise the same built targets the export maps point to. This isolated
// NSH project has no runtime dependencies on the other SDK packages.
// core-constraints.test.ts requires this list to equal the portable entries.
import * as kernel from '../../../kernel/dist/index.js';
import * as approval from '../../../kernel/dist/approval.js';
import * as attempt from '../../../kernel/dist/attempt.js';
import * as internal from '../../../kernel/dist/internal.js';
import * as run from '../../../kernel/dist/run.js';
import * as providerProfile from '../../../runtime/dist/provider-profile-entry.js';
import * as watchWorker from '../../../watch-worker/dist/index.js';
import * as watchContract from '../../../watch-worker/dist/contract.js';
import * as watchCustody from '../../../watch-worker/dist/custody.js';
import * as watchInbox from '../../../watch-worker/dist/inbox.js';
import * as memory from '../../dist/agent-memory.js';
import * as constants from '../../dist/constants.js';
import * as cryptoEntry from '../../dist/crypto.js';
import * as directChannel from '../../dist/direct-channel/index.js';
import * as sealed from '../../dist/sealed-payload/index.js';

describe('Portable SDK entries under hardened QuickJS', () => {
  test('runs under Policy::harden', () => {
    expect(typeof (globalThis as { eval?: unknown }).eval).toBe('undefined');
    expect(() => new Function('return 1')).toThrow('the Function constructor is disabled');
    expect(Object.isFrozen(Object.prototype)).toBe(true);
    expect(Object.isFrozen(Array.prototype)).toBe(true);
  });

  test('loads the public runtime exports', () => {
    for (const entry of [
      kernel, approval, attempt, internal, run, providerProfile, watchWorker, watchContract, watchCustody, watchInbox,
      memory, constants, cryptoEntry, directChannel, sealed,
    ]) {
      expect(Object.keys(entry).length > 0).toBe(true);
    }
  });

  test('loads the task state rules without a Node runtime', () => {
    expect(kernel.TASK_TRANSITIONS.Offered).toEqual(['Claimed', 'Cancelled', 'Failed']);
    expect(kernel.TASK_TRANSITIONS.Complete).toEqual([]);
  });

  test('canonicalizes and hashes JSON deterministically under Policy::harden', () => {
    const canonical = kernel.canonical({ b: 2, a: 1 });
    expect(canonical).toBe('{"a":1,"b":2}');
    expect(constants.DEFAULT_MAX_INLINE_EVENT_BYTES).toBeGreaterThan(0);
    expect(typeof memory.validateAgentMemoryPath).toBe('function');
  });
});
