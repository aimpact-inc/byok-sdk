import type { AgentEgressPolicy, InputImageBlobRef } from '@byok-sdk/wire';
import { botId, personId, threadId, turnId } from '../../ids.js';
import { DIRECT_OWNER } from '../../rules/messaging.js';
import type { Authority, Message, Source, Turn } from '../../rules/turn.js';
import { type Envelope, type FrozenOpening, type Opening, type Proposable, type TurnContent, freezeOpening, makeOffer } from '../index.js';

export const mail: Proposable = { name: 'mail/send', description: 'Sends a mail', inputSchema: '{"type":"object"}', hasAccount: true, isRepeatable: true };

export const opening: Opening = {
  bot: botId('bot'),
  role: 'worker',
  memory: 'read',
  hasTaskTools: false,
  target: { lane: 'auto' },
  toolsets: null,
  skills: null,
  toolsVersion: '1',
  actions: [mail],
  messageEgress: null,
  maxDurationMs: null,
};

const egress: AgentEgressPolicy = {
  policyRevision: 'one',
  activity: { delivery: 'latest-value', maxCoalesceMs: 1, maxEventBytes: 1 },
  reliable: { maxPendingEventsPerAgent: 1, maxPendingBytesPerAgent: 1, maxPendingBytesPerTenant: 1 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
};
export const envelope: Envelope = { profileRevision: '1', egress };

export const nothingNew: TurnContent = { plan: { kind: 'fresh', reset: null }, earlier: [], message: '', images: [] };
export const offerOf = (of: FrozenOpening | Partial<Opening>, content: Partial<TurnContent> = {}) =>
  makeOffer('opening' in of ? of : freezeOpening({ ...opening, ...of }, null), { ...nothingNew, ...content }, envelope);

export const image: InputImageBlobRef = {
  blob: { blobId: 'image', contentHash: `sha256:${'0'.repeat(64)}`, size: 1, contentType: 'image/png' },
  mediaType: 'image/png',
};
export const said = (text: string, more: Partial<Message> = {}): Message =>
  ({ id: `id of ${text}`, text, quoted: [], images: [], receivedAt: 0, ...more });
export const turnOf = (source: Source, authority: Authority = 'owner', more: Partial<Turn> = {}): Turn =>
  ({ id: turnId('turn'), thread: threadId('thread'), root: turnId('turn'), ordinal: 1, authority, audience: DIRECT_OWNER, source, ...more });
export const ownerTurn = (...messages: readonly Message[]): Turn => turnOf({ kind: 'owner', sender: personId('owner'), messages });
