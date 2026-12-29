import type { InputImageBlobRef } from '@byok-sdk/wire';
import { expect, it } from 'vitest';
import { personId, threadId, turnId } from '../ids.js';
import { DIRECT_OWNER } from './messaging.js';
import { IMAGES_PER_TURN, type Message, type Turn, joinTurn, messageAuthority, toCoalesce } from './turn.js';

const owner = personId('owner');
const image: InputImageBlobRef = {
  blob: { blobId: 'image', contentHash: `sha256:${'0'.repeat(64)}`, size: 1, contentType: 'image/png' },
  mediaType: 'image/png',
};
const message: Message = { id: 'm', text: 'text', quoted: [], images: [], receivedAt: 0 };
const turn: Turn = {
  id: turnId('t1'),
  thread: threadId('main'),
  root: turnId('t1'),
  ordinal: 1,
  authority: 'owner',
  audience: DIRECT_OWNER,
  source: { kind: 'owner', sender: owner, messages: [message] },
};
const limits = toCoalesce({ windowMs: 10_000, maxMessages: 2, maxBytes: 1024 }, 32_768);

it.each<[string, Partial<Message>, boolean]>([
  ['as many images as wire allows', { images: Array.from({ length: IMAGES_PER_TURN }, () => image) }, true],
  ['one image more', { images: Array.from({ length: IMAGES_PER_TURN + 1 }, () => image) }, false],
  ['a text that is too long', { text: 'x'.repeat(1025) }, false],
  // 4 bytes are in the turn already. Each of these letters has 2.
  ['the last byte', { text: 'é'.repeat(510) }, true],
  ['one letter more', { text: 'é'.repeat(511) }, false],
  ['a question about a quote', { text: 'What is this?', quoted: ['x'.repeat(9)] }, true],
  ['a quote that is too long', { text: 'What is this?', quoted: ['x'.repeat(1025)] }, false],
  // It asks for nothing, so it does not come into a turn that may do everything.
  ['a quote without a word', { text: ' ', quoted: ['x'.repeat(9)] }, false],
])('a message with %s', (_, part, joins) => {
  expect(joinTurn(turn, owner, DIRECT_OWNER, { ...message, ...part }, limits) !== null).toBe(joins);
});

it('gives a quote without a word no authority, and an image that of the owner', () => {
  expect(messageAuthority({ ...message, text: ' ', quoted: ['words'] })).toBe('outside');
  expect(messageAuthority({ ...message, text: '', images: [image] })).toBe('owner');
});

it('gives the message of another person a turn of its own', () => {
  expect(joinTurn(turn, personId('somebody'), DIRECT_OWNER, message, limits)).toBeNull();
});

it('takes no more messages than the limit', () => {
  const both = joinTurn(turn, owner, DIRECT_OWNER, message, limits);
  if (!both) throw new Error('it did not join');
  expect(both.source).toEqual({ kind: 'owner', sender: owner, messages: [message, message] });
  expect(joinTurn(both, owner, DIRECT_OWNER, message, limits)).toBeNull();
});
