export type ExtensionErrorCode =
  /** A mistake in the product: it cannot be registered. It should stop the start. */
  | 'unfit'
  /** The Host does not offer it, or not any more. */
  | 'not_offered'
  /** A connection was given to something that works with no account. Whoever chose it expects something else. */
  | 'needless_connection'
  /** A toolset is asked for twice, with different connections. */
  | 'two_connections'
  /** The action means something else than what was confirmed. */
  | 'contract_changed'
  /** The tenant has no such connection now. */
  | 'not_connected'
  /** The credentials cannot be read now. */
  | 'unavailable'
  /** The key is already used for a different action. */
  | 'key_reused';

export class ExtensionError extends Error {
  constructor(readonly code: ExtensionErrorCode, message: string) {
    super(message);
    this.name = 'ExtensionError';
  }
}

export function unfit(name: string, why: string): ExtensionError {
  return new ExtensionError('unfit', `${JSON.stringify(name)} cannot be registered: ${why}`);
}

export function needlessConnection(name: string): ExtensionError {
  return new ExtensionError('needless_connection', `${JSON.stringify(name)} works with no connection`);
}

/** What went wrong, with all of its causes. */
export function reasonOf(error: unknown): string {
  const causes: string[] = [];
  for (let cause = error; cause !== undefined && causes.length < 8; cause = cause instanceof Error ? cause.cause : undefined) {
    causes.push(cause instanceof Error ? cause.message : String(cause));
  }
  return causes.join(': ');
}
