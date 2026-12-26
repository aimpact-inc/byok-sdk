import { expect, it } from 'vitest';
import { hash } from '@byok-sdk/kernel';
import { classifyInbound, inboundKey, isOwner, type InboundMessage, type Principal } from './channel';
const owner: Principal = { id: 'owner', kind: 'human' };
const member: Principal = { id: 'im:member', kind: 'human' };
const otherBot: Principal = { id: 'im:other-bot', kind: 'bot' };
function message(fields: Partial<InboundMessage> & { group?: boolean } = {}): InboundMessage {
  const { group, ...rest } = fields;
  return { channel: 'fake', platformMessageId: 'm1', conversation: group ? { kind: 'group', id: 'r' } : { kind: 'direct', id: 'main' },
    sender: owner, text: 'Hello', ...rest };
}

it('classifies inbound messages in the guide order', () => {
  const rows: Array<[InboundMessage, string]> = [
    [message({ sender: undefined }), 'unverified_sender'],
    [message({ group: true, sender: undefined }), 'unverified_sender'],
    [message({ sender: otherBot }), 'bot_audit'],
    [message({ group: true, sender: otherBot }), 'group_unsupported'],
    [message(), 'owner_input'],
    [message({ sender: member }), 'not_owner'],
    [message({ group: true, sender: member }), 'group_unsupported'],
    [message({ group: true }), 'group_unsupported'],
    // A bot account with the owner id is still a bot.
    [message({ sender: { id: 'owner', kind: 'bot' } }), 'bot_audit'],
  ];
  for (const [inbound, kind] of rows) expect(classifyInbound(inbound, 'owner')).toBe(kind);
});

it('refuses a sender without a non-empty id and a known kind as unverified', () => {
  const malformed = [{ id: '', kind: 'human' }, { id: 'owner', kind: 'admin' }, { id: 42, kind: 'human' }, { kind: 'human' }, null];
  for (const sender of malformed) {
    for (const group of [false, true]) expect(classifyInbound(message({ group, sender: sender as unknown as Principal }), 'owner')).toBe('unverified_sender');
  }
});

it('gives owner authority only to the human principal with the owner id', () => {
  expect(isOwner(owner, 'owner')).toBe(true);
  expect(isOwner({ id: 'owner', kind: 'bot' }, 'owner')).toBe(false);
  expect(isOwner(member, 'owner')).toBe(false);
  expect(isOwner(member, 'im:member')).toBe(true);
  expect(classifyInbound(message(), 'im:member')).toBe('not_owner');
  expect(classifyInbound(message({ sender: member }), 'im:member')).toBe('owner_input');
});

it('derives the input key from channel, conversation and platform message id only', () => {
  const key = inboundKey(message());
  expect(key).toBe(hash(['fake', 'direct', 'main', 'm1']));
  expect(inboundKey(message({ text: 'Edited', sender: member }))).toBe(key);
  expect(inboundKey(message({ channel: 'other' }))).not.toBe(key);
  expect(inboundKey(message({ conversation: { kind: 'direct', id: 'b1' } }))).not.toBe(key);
  expect(inboundKey(message({ conversation: { kind: 'group', id: 'main' } }))).not.toBe(key);
  expect(inboundKey(message({ platformMessageId: 'm2' }))).not.toBe(key);
});
