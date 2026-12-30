/**
 * The Worker of the watches on Cloudflare, as 0.57 and this version speak to it. `run.mjs` builds it with the code of
 * both, so it imports neither. What it has lies in a file, where the next start of the app finds it.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

export interface WorkerBinding {
  readonly url: string;
  readonly bindingId: string;
  readonly generation: number;
  readonly inboxKey: string;
}

/** The app of `phase.ts`, its Worker, and the one watch that runs there. */
export const PRODUCT = 'byok-way-back';
export const BINDING: WorkerBinding = { url: 'https://watches.example.test', bindingId: 'wayback01', generation: 1, inboxKey: 'I'.repeat(43) };
export const WATCH = {
  botId: 'watcher', id: 'a'.repeat(64), version: 1,
  config: {
    title: 'Euro above 1.2', source: { id: 'fx-rate', params: { base: 'EUR', quote: 'USD' } }, condition: { op: 'gt', value: 1.2 },
    every: 'release', window: 'source', sustain: 1, cooldown: '1d',
  },
};

interface Inbox {
  readonly hits: readonly { readonly seq: number }[];
  /** The last hit that the app does not need again. */
  readonly acked: number;
}

/** What `composeHost` needs for the watches. It cannot deploy a Worker, and nothing here asks for that. */
export const WATCH_PARTS = {
  template: { bytes: new TextEncoder().encode('export default {};'), compatibilityDate: '2026-11-25' },
  custody: { command: process.execPath, args: ['-e', '0'] },
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

export class FakeWorker {
  constructor(private readonly file: string, private readonly binding: WorkerBinding) {}

  get acked(): number {
    return this.#inbox.acked;
  }

  /** A value came for which the owner waits. */
  hit(seq: number, watchId: string, version: number, value: number): void {
    const { hits, acked } = this.#inbox;
    const hit = { generation: this.binding.generation, seq, watchId, version, checkedAt: Date.now(), asOf: Date.now(), value, previous: 1.19 };
    this.#keep({ hits: [...hits, hit], acked });
  }

  /**
   * Answers what this process asks at the address of the binding, until the returned function is called. The template on it
   * is the one of an older app, as after every update, and the app still reads its inbox. The bell never rings, because the
   * app reads the inbox when it starts.
   */
  listen(): () => void {
    const { fetch, WebSocket } = globalThis;
    const { host } = new URL(this.binding.url);
    const isHere = (url: string | URL | Request) => new URL(url instanceof Request ? url.url : url).host === host;
    globalThis.fetch = (input, init) => isHere(input) ? this.#answer(new Request(input, init)) : fetch(input, init);
    globalThis.WebSocket = new Proxy(WebSocket, {
      construct: (target, [url, ...more]: [string, ...unknown[]]) => isHere(url) ? { addEventListener: () => {}, close: () => {} } : Reflect.construct(target, [url, ...more]) as WebSocket,
    });
    return () => { Object.assign(globalThis, { fetch, WebSocket }); };
  }

  async #answer(request: Request): Promise<Response> {
    const { bindingId, generation, inboxKey } = this.binding;
    const { pathname, searchParams } = new URL(request.url);
    if (request.headers.get('authorization') !== `Bearer ${inboxKey}`) return json({ error: 'unauthorized', message: 'no' }, 401);
    const { hits, acked } = this.#inbox;
    switch (pathname) {
      case '/v1/status':
        return json({
          inboxProtocol: 1, templateDigest: '0'.repeat(64), bindingId, generation, day: '2026-12-01', usage: { checks: 1, rowWrites: 1, alarms: 1 }, watches: [],
        });
      case '/v1/inbox': {
        const after = Number(searchParams.get('after'));
        return json({ inboxProtocol: 1, bindingId, generation, hits: hits.filter(({ seq }) => seq > after), latestSeq: hits.at(-1)?.seq ?? acked });
      }
      case '/v1/inbox/ack': {
        const { through } = await request.json() as { through: number };
        const left = hits.filter(({ seq }) => seq > through);
        this.#keep({ hits: left, acked: Math.max(acked, through) });
        return json({ through, pending: left.length });
      }
      default: return json({ error: 'not_found', message: 'no' }, 404);
    }
  }

  get #inbox(): Inbox {
    return existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as Inbox : { hits: [], acked: 0 };
  }

  #keep(inbox: Inbox): void {
    writeFileSync(this.file, JSON.stringify(inbox));
  }
}
