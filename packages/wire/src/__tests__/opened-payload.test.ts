import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeEnvelope } from '../codec';
import { plainOffer, plainSteer } from '../opened-payload';
import { TASK_STEER_TEXT_MAX_BYTES } from '../messages-task-lifecycle';

const offers = readFileSync(new URL('./golden/v10.envelopes.ndjson', import.meta.url), 'utf8').trimEnd().split('\n')
  // Version 1 sealed contents are release evidence that no decoder reads.
  .filter((line) => (JSON.parse(line) as { payload: { sealed?: { v?: unknown } } }).payload.sealed?.v !== 1)
  .map((line) => decodeEnvelope(line))
  .flatMap((envelope) => (envelope.type === 'task.offer' && envelope.payload.sealing !== undefined ? [envelope.payload] : []));
const sealedInput = offers.find((offer) => offer.sealed !== undefined)!;
const plainInput = offers.find((offer) => offer.sealed === undefined)!;
const { sealing: _sealing, sealed: _sealed, routineRef: _routineRef, ...terms } = sealedInput;

const blobRef = { blobId: 'b', size: 1, contentType: 'text/plain', contentHash: `sha256:${'0'.repeat(64)}` };

describe('plainOffer', () => {
  it('gives the terms of the sealed offer with the opened instruction', () => {
    expect(plainOffer(sealedInput, { instruction: 'opened' })).toEqual({ ok: true, offer: { ...terms, instruction: 'opened' } });
  });

  it('gives the offer without its policy when the task seals only its output', () => {
    const { sealing: _policy, ...offer } = plainInput;
    expect(plainOffer(plainInput)).toEqual({ ok: true, offer });
  });

  it.each([
    ['content that is missing', sealedInput, undefined, 'sealed_open_failed'],
    ['content of a task that does not seal its input', plainInput, { instruction: 'opened' }, 'sealed_open_failed'],
    ['a field that a sealed input does not have', sealedInput, { instruction: 'opened', session: { mode: 'fresh' } }, 'sealed_open_failed'],
    ['content without an instruction', sealedInput, {}, 'sealed_open_failed'],
    ['an instruction in a blob, whose bytes nothing seals', sealedInput, { instruction: { blobRef } }, 'sealing_policy_mismatch'],
  ] as const)('refuses %s', (_name, offer, opened, code) => {
    expect(plainOffer(offer, opened)).toEqual({ ok: false, code });
  });
});

describe('plainSteer', () => {
  it('gives the text, which has no limit of its own', () => {
    const text = 'x'.repeat(TASK_STEER_TEXT_MAX_BYTES + 1);
    expect(plainSteer({ text })).toEqual({ ok: true, steer: { text } });
  });

  it.each([
    ['no text', {}],
    ['a field that a steer does not have', { text: 'a', steerId: 'b' }],
    ['images that are not image references', { text: 'a', images: [{ url: 'https://example.invalid' }] }],
  ])('refuses %s', (_name, opened) => {
    expect(plainSteer(opened)).toEqual({ ok: false, code: 'sealed_open_failed' });
  });
});
