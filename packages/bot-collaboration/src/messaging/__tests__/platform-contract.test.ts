/** The contract of an adapter lets a careful one pass and names what a careless one does. */
import type { TenantId } from '@byok-sdk/kernel';
import { describe, expect, it } from 'vitest';
import type { Found, Outgoing, Platform, Sent } from '../../index.js';
import type { Content } from '../../rules/index.js';
import { type PlatformBehavior, type PlatformFixture, platformContract } from '../../testing.js';

/** A platform with an idempotency key. */
class Chat {
  behavior: PlatformBehavior = 'take';
  readonly arrived = new Map<string, string>();
  readonly #onTheWay: (() => void)[] = [];

  async post(key: string, text: string): Promise<{ readonly status: number; readonly id: string }> {
    switch (this.behavior) {
      case 'refuse_now': return { status: 429, id: '' };
      case 'refuse': return { status: 403, id: '' };
      case 'take':
        this.arrived.set(key, text);
        return { status: 200, id: 'p1' };
      case 'lose':
        this.arrived.set(key, text);
        throw new Error('the connection broke');
      case 'hang': return new Promise(() => { this.#onTheWay.push(() => this.arrived.set(key, text)); });
    }
  }

  release(): void {
    for (const arrives of this.#onTheWay.splice(0)) arrives();
  }
}

class Adapter implements Platform {
  readonly #unsure = new Set<string>();

  constructor(readonly chat: Chat) {}

  async send({ tenant, delivery, content, signal }: Outgoing): Promise<Sent> {
    if (signal.aborted) return { kind: 'unknown', why: 'too late' };
    const key = this.key(tenant, delivery);
    this.#unsure.add(key);
    const { status, id } = await this.chat.post(key, this.words(content));
    this.#unsure.delete(key);
    if (status === 200) return { kind: 'taken', message: id };
    return { kind: 'refused', code: String(status), words: 'The chat takes no messages.', again: status === 429 ? 1_000 : null };
  }

  async find(tenant: TenantId, _: string, delivery: string): Promise<Found> {
    const key = this.key(tenant, delivery);
    if (this.chat.arrived.has(key)) return 'there';
    return this.#unsure.has(key) ? 'unknown' : 'not_there';
  }

  protected key(tenant: TenantId, delivery: string): string {
    return `${tenant}/${delivery}`;
  }

  protected words(content: Content): string {
    switch (content.kind) {
      case 'answer':
      case 'question': return content.text;
      case 'card': return `May I? ${content.summary}`;
      case 'needs_you': return `${content.title} needs you.`;
    }
  }
}

const opens = (make: (chat: Chat) => Platform) => async (): Promise<PlatformFixture> => {
  const chat = new Chat();
  return {
    platform: make(chat), reopen: async () => make(chat), name: 'chat', to: { kind: 'push', target: 'direct' }, does: next => { chat.behavior = next; }, release: () => chat.release(),
    arrived: () => [...chat.arrived.values()], close: async () => {},
  };
};

describe('a careful adapter', () => {
  for (const { name, check } of platformContract(opens(chat => new Adapter(chat)))) it(name, check);
});

describe('a careless adapter', () => {
  it.each<[string, (chat: Chat) => Platform, string]>([
    ['that says nothing about threads that wait', chat => new class extends Adapter {
      protected override words(content: Content) { return content.kind === 'needs_you' ? '' : super.words(content); }
    }(chat), 'sends every kind of content in words that a person can read'],
    ['whose key has no tenant', chat => new class extends Adapter {
      protected override key(_: TenantId, delivery: string) { return delivery; }
    }(chat), 'finds what the platform took, and only for the tenant that sent it'],
    ['that would try a refused message for ever', chat => new class extends Adapter {
      override async send(message: Outgoing) {
        const sent = await super.send(message);
        return sent.kind === 'refused' ? { ...sent, again: 1_000 } : sent;
      }
    }(chat), 'says in words why the platform did not take a message: refuse'],
    ['that would not try again after a pause', chat => new class extends Adapter {
      override async send(message: Outgoing) {
        const sent = await super.send(message);
        return sent.kind === 'refused' ? { ...sent, again: null } : sent;
      }
    }(chat), 'says in words why the platform did not take a message: refuse_now'],
    ['that asks for a pause with a fraction', chat => new class extends Adapter {
      override async send(message: Outgoing) {
        const sent = await super.send(message);
        return sent.kind === 'refused' && sent.again !== null ? { ...sent, again: sent.again + 0.5 } : sent;
      }
    }(chat), 'says in words why the platform did not take a message: refuse_now'],
    ['that knows only in its memory what it sent', chat => new class extends Adapter {
      readonly #begun = new Set<string>();
      override send(message: Outgoing) {
        this.#begun.add(this.key(message.tenant, message.delivery));
        return super.send(message);
      }
      override async find(tenant: TenantId, name: string, delivery: string) {
        return this.#begun.has(this.key(tenant, delivery)) ? super.find(tenant, name, delivery) : 'not_there';
      }
    }(chat), 'still finds after a restart what arrived before it'],
    ['that takes a broken connection for a refusal', chat => new class extends Adapter {
      override send(message: Outgoing) {
        return super.send(message).catch((): Sent => ({ kind: 'refused', code: 'network', words: 'No connection.', again: 0 }));
      }
    }(chat), 'is not sure when the connection breaks'],
    ['that is sure of what it does not see', chat => new class extends Adapter {
      override async find(tenant: TenantId, name: string, delivery: string) {
        return await super.find(tenant, name, delivery) === 'there' ? 'there' : 'not_there';
      }
    }(chat), 'does not call a message lost that can still arrive after its time'],
    ['that does not look at the time', chat => new class extends Adapter {
      override send(message: Outgoing) { return super.send({ ...message, signal: new AbortController().signal }); }
    }(chat), 'sends nothing when the time is over'],
  ])('%s fails its case, and only that', async (_, make, broken) => {
    const failed: string[] = [];
    for (const { name, check } of platformContract(opens(make))) await check().catch(() => failed.push(name));
    expect(failed).toEqual([broken]);
  });
});
