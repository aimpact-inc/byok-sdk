import { DEFAULT_LIMITS } from '@byok-sdk/bot-collaboration/rules';
import { expect, it } from 'vitest';
import { toScopeConfig } from './host-scopes';

/** An id of the SDK has at most 128 bytes, and the main thread of a Bot is called `<bot>/main`. */
it.each([
  ['a'.repeat(123), true],
  ['a'.repeat(124), false],
  ['ä'.repeat(61), true],
  ['ä'.repeat(62), false],
])('takes a Bot whose main thread has a name that fits: %s', (id, fits) => {
  const read = () => toScopeConfig({ model: { id: 'default', harness: 'codex' }, limits: DEFAULT_LIMITS, bots: [{ id, name: 'Bot', instructions: '' }] });
  if (fits) expect(read().bots[0]?.id).toBe(id);
  else expect(read).toThrow();
});
