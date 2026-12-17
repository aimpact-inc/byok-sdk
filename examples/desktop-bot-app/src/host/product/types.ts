/**
 * Product methods (#3290, ADR-0091 D2): Host-side methods a fork declares in `extensions/host.ts` so its own sidebar
 * pages can read and change the product's data through one bridge method, `product.call`. The Host serves only what is
 * declared here; a remote client (web relay) reaches a method only when it says `remote: true`, and a phone never does.
 */
import type { JsonValue } from '@byok-sdk/core';

/** What `thread.prepare` takes (#3291, ADR-0091 D1), as a product method or a fork page passes it. */
export interface PrepareConversationInput {
  /** Reused on retry: the key of the new thread, and of the send when `send` is true. */
  readonly requestId: string;
  readonly botId: string;
  /** An existing thread of the Bot. Leave out with `newThreadTitle` to open one, or both for `main`. */
  readonly threadId?: string;
  /** Opens a new thread with this title (1 to 80 code points). Not with `threadId`. */
  readonly newThreadTitle?: string;
  /** The message, put in the composer for the owner to send. */
  readonly text: string;
  /** Sends it at once instead (the owner's quota is spent now). */
  readonly send?: boolean;
}

export interface PrepareConversationResult {
  readonly threadId: string;
  /** The Turn `send: true` started, else null. */
  readonly turnId: string | null;
}

/** What a product method runs with. */
export interface ProductMethodContext {
  /** Who called: the owner's desktop window, or a remote web client of the product relay. */
  readonly caller: 'desktop' | 'web';
  /** Aborted when the Host shuts down. */
  readonly signal: AbortSignal;
  /** Brings the window forward on a Bot's thread with a message ready, or sends it (`thread.prepare`). */
  prepareConversation(input: PrepareConversationInput): Promise<PrepareConversationResult>;
}

export interface ProductMethod {
  /** Lets a remote web client of the product relay call it. Phones never can. Default false. */
  readonly remote?: boolean;
  /** Validates `params` itself and answers JSON. A throw answers `method_failed` with its message. */
  readonly handler: (params: JsonValue | undefined, context: ProductMethodContext) => JsonValue | Promise<JsonValue>;
}

/** One product extension's methods, named `[a-z][A-Za-z0-9]*`. */
export interface ProductMethodsExtension {
  /** Lowercase logical id (`acme-skills`); not `byok`, `host`, `system`, `watch`, `k8`, `rule`, `bot` or `remote`. */
  readonly extensionId: string;
  readonly methods: Readonly<Record<string, ProductMethod>>;
}

const EXTENSION_ID = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
const METHOD_NAME = /^[a-z][A-Za-z0-9]{0,63}$/u;
const RESERVED_PREFIXES = new Set(['byok', 'host', 'system', 'watch', 'k8', 'rule', 'bot', 'remote']);

/** Refuses the Host's start on a malformed declaration, before any store opens. */
export function validateProductMethods(extensions: readonly ProductMethodsExtension[] | undefined): void {
  if (extensions === undefined) return;
  if (!Array.isArray(extensions)) throw new TypeError('productMethods must be an array');
  const seen = new Set<string>();
  for (const extension of extensions) {
    const { extensionId, methods } = extension;
    if (typeof extensionId !== 'string' || extensionId.length > 128 || !EXTENSION_ID.test(extensionId)) {
      throw new TypeError(`productMethods: invalid extensionId ${JSON.stringify(extensionId)}`);
    }
    if (RESERVED_PREFIXES.has(extensionId.split(/[._-]/u)[0]!)) throw new TypeError(`productMethods: ${extensionId} uses a reserved prefix`);
    if (seen.has(extensionId)) throw new TypeError(`productMethods: ${extensionId} is declared twice`);
    seen.add(extensionId);
    if (typeof methods !== 'object' || methods === null || Array.isArray(methods)) throw new TypeError(`productMethods: ${extensionId} needs methods`);
    const names = Object.keys(methods);
    if (names.length === 0) throw new TypeError(`productMethods: ${extensionId} declares no method`);
    for (const name of names) {
      const method = methods[name]!;
      if (!METHOD_NAME.test(name)) throw new TypeError(`productMethods: ${extensionId} has an invalid method name ${JSON.stringify(name)}`);
      if (typeof method?.handler !== 'function') throw new TypeError(`productMethods: ${extensionId}.${name} needs a handler`);
      if (method.remote !== undefined && typeof method.remote !== 'boolean') throw new TypeError(`productMethods: ${extensionId}.${name} remote must be a boolean`);
    }
  }
}
