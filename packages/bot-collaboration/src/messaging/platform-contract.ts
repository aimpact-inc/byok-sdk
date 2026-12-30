/** What the Host relies on when it works with an adapter, as cases for the tests of that adapter. */
import { type TenantId, tenantId } from '@byok-sdk/kernel';
import { cardId, questionId, threadId } from '../ids.js';
import type { Content } from '../rules/index.js';
import type { Outgoing, Platform, Sent, To } from './platform.js';

/**
 * What the platform does with the next messages:
 * - `take`: it takes them and says so.
 * - `refuse_now`: it takes none for a while, for example because there were too many.
 * - `refuse`: it will never take them, for example because the person blocked the Bot.
 * - `lose`: it takes them, and the connection breaks before it says so.
 * - `hang`: they stay on their way until {@link PlatformFixture.release}, and nobody says anything.
 */
export type PlatformBehavior = 'take' | 'refuse_now' | 'refuse' | 'lose' | 'hang';

/** An adapter, with a platform that the test controls at the other end of its line. */
export interface PlatformFixture {
  readonly platform: Platform;
  /** Another adapter for the same platform, as after a restart of the Host. It has only what the first one stored. */
  reopen(): Promise<Platform>;
  /** The name that the adapter has for this platform, and an address on it. */
  readonly name: string;
  readonly to: To;
  does(next: PlatformBehavior): void;
  /** What is still on its way arrives now, unless the adapter stopped it. */
  release(): void;
  /** The messages that arrived, as a person reads them. The oldest first. */
  arrived(): readonly string[];
  close(): Promise<void>;
}

export interface PlatformCase {
  readonly name: string;
  /** It fails with an error that says what the adapter did wrong. */
  check(): Promise<void>;
}

const TENANT = tenantId('tenant');
const TEXT = 'The report is ready.';
const ANSWER: Content = { kind: 'answer', text: TEXT };
/** Every kind of content, with the words that have to be in the message. */
const CONTENTS: readonly (readonly [content: Content, words: string])[] = [
  [ANSWER, TEXT],
  [{ kind: 'question', question: questionId('question'), text: 'Which one?' }, 'Which one?'],
  [{ kind: 'card', card: cardId('card'), summary: 'Send the mail' }, 'Send the mail'],
  [{ kind: 'needs_you', thread: threadId('thread'), title: 'Search', why: 'question' }, 'Search'],
];

/**
 * The cases for one adapter. `open` makes a new one for each. Any test runner can take them:
 *
 * ```ts
 * for (const { name, check } of platformContract(open)) it(name, check);
 * ```
 */
export function platformContract(open: () => Promise<PlatformFixture>): readonly PlatformCase[] {
  const cased = (name: string, check: (fixture: PlatformFixture) => Promise<void>): PlatformCase => ({
    name,
    check: async () => {
      const fixture = await open();
      try {
        await check(fixture);
      } finally {
        await fixture.close();
      }
    },
  });
  return [
    cased('sends every kind of content in words that a person can read', async fixture => {
      for (const [index, [content, words]] of CONTENTS.entries()) {
        const sent = await send(fixture, { delivery: `d${index}`, content });
        demand(sent.kind === 'taken', `the platform took a message of the kind ${content.kind}, and the adapter said ${sent.kind}`);
        demand(sent.message !== '', 'the id of a message is `null` when the platform tells none');
        const arrived = fixture.arrived();
        demand(arrived.length === index + 1, `${index + 1} messages were sent, and ${arrived.length} arrived`);
        demand(arrived.at(-1)?.includes(words) === true, `the message for the kind ${content.kind} does not say ${JSON.stringify(words)}`);
      }
    }),
    cased('finds what the platform took, and only for the tenant that sent it', async fixture => {
      await send(fixture);
      demand(await find(fixture) !== 'not_there', 'a message that arrived is `not_there`, so the Host would send it twice');
      demand(await find(fixture, 'another') !== 'there', 'a message that nobody sent is `there`, so the Host would never send it');
      demand(await find(fixture, 'd', tenantId('another')) !== 'there', 'a message of another tenant is `there`');
    }),
    ...(['refuse_now', 'refuse'] as const).map(behavior => cased(`says in words why the platform did not take a message: ${behavior}`, async fixture => {
      fixture.does(behavior);
      const sent = await send(fixture);
      demand(sent.kind === 'refused', `the platform took nothing, and the adapter said ${sent.kind}`);
      demand(sent.words.trim() !== '', 'the owner has no words to read');
      if (behavior === 'refuse') demand(sent.again === null, 'it asks for another attempt, and that is no use');
      else demand(sent.again !== null && sent.again >= 0 && Number.isSafeInteger(sent.again), 'it does not say in whole milliseconds when to try again');
      demand(await find(fixture) !== 'there', 'a message that was refused is `there`');
    })),
    cased('is not sure when the connection breaks', async fixture => {
      fixture.does('lose');
      const sent = await send(fixture);
      demand(sent.kind !== 'refused', 'a message that arrived is refused, so the Host would send it twice');
      demand(await find(fixture) !== 'not_there', 'a message that arrived is `not_there`, so the Host would send it twice');
    }),
    cased('still finds after a restart what arrived before it', async fixture => {
      for (const behavior of ['take', 'lose'] as const) {
        fixture.does(behavior);
        await send(fixture, { delivery: behavior });
      }
      const platform = await fixture.reopen();
      for (const delivery of ['take', 'lose']) {
        demand(await find({ platform, name: fixture.name }, delivery) !== 'not_there', 'a message that arrived is `not_there` after a restart, so the Host would send it twice');
      }
    }),
    cased('does not call a message lost that can still arrive after its time', async fixture => {
      fixture.does('hang');
      const stop = new AbortController();
      let sent: Sent | null = null;
      // Nobody waits for it, as in the Host.
      void send(fixture, { signal: stop.signal }).then(it => { sent = it; });
      await soon();
      stop.abort();
      const found = await find(fixture);
      fixture.release();
      await soon();
      if (fixture.arrived().length === 0) return;
      demand(found !== 'not_there', 'a message was `not_there` and arrived after that, so the Host would send it twice');
      demand((sent as Sent | null)?.kind !== 'refused', 'a message was refused and arrived after that, so the Host would send it twice');
    }),
    cased('sends nothing when the time is over', async fixture => {
      await send(fixture, { signal: AbortSignal.abort() });
      await soon();
      demand(fixture.arrived().length === 0, 'a message went out after its time');
    }),
  ];
}

/** An error says the same as `unknown`. */
async function send({ platform, name, to }: PlatformFixture, more: Partial<Outgoing> = {}): Promise<Sent> {
  const message: Outgoing = { tenant: TENANT, delivery: 'd', platform: name, to, content: ANSWER, signal: new AbortController().signal, ...more };
  try {
    return await platform.send(message);
  } catch (error) {
    return { kind: 'unknown', why: String(error) };
  }
}

/** So does an error here. */
function find({ platform, name }: Pick<PlatformFixture, 'platform' | 'name'>, delivery = 'd', tenant: TenantId = TENANT) {
  return platform.find(tenant, name, delivery).catch(() => 'unknown' as const);
}

function demand(isKept: boolean, broken: string): asserts isKept {
  if (!isKept) throw new Error(broken);
}

/** Lets an adapter do what it does without a wait for the platform. */
function soon(): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, 20); });
}
