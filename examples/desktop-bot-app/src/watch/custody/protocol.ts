/**
 * The `byok-cloudflare-custody` role (ADR-058 D5; ADR-059 D5, D6): the Host executable re-entered under this argv
 * command reads one request on stdin, runs one Cloudflare `cf` CLI or Worker admin operation with the data-source
 * secrets and Worker admin key it reads from the OS credential store, and prints one receipt line. No Cloudflare
 * account token is stored or handled here (`cf` manages its own native login). No request carries a secret, and no
 * receipt has a field that can hold one.
 */
import type { WatchAdminPut, WatchGenerationState } from '@byok-sdk/watch-worker/contract';

/** The argv command under which the Host executable re-enters as the Cloudflare custody role. */
export const CLOUDFLARE_CUSTODY_COMMAND = 'byok-cloudflare-custody';

/** The OS credential store namespace of every watch credential: the keys custody child writes it, the role reads it. */
export const WATCH_CREDENTIAL_NAMESPACE = 'cloudflare-watch';

/**
 * A data-source API secret the owner enters (ADR-058 D5) through the keys custody flow, by its catalog name.
 * Cloudflare account credentials stay inside `cf` (native login) and are never stored in custody.
 */
export type WatchCredential = `source:${string}`;

const SOURCE_SECRET = /^[A-Z][A-Z0-9_]{0,63}$/;

/** The OS store entry of a data-source secret. Entry names are `[a-z0-9_-]` (`@byok-sdk/keys` `SECRET_NAME_PATTERN`). */
export function credentialEntry(credential: WatchCredential): string {
  if (typeof credential !== 'string' || !credential.startsWith('source:')) {
    throw new TypeError('A source credential is source:<CATALOG_SECRET_NAME>');
  }
  const name = credential.slice('source:'.length);
  if (!SOURCE_SECRET.test(name)) throw new TypeError('A source credential is source:<CATALOG_SECRET_NAME>');
  return `source-${name.toLowerCase()}`;
}
/** The OS store entry of the Worker admin key, which the role generates at connect and never hands out. */
export const ADMIN_KEY_ENTRY = 'watch-admin-key';

/** Cloudflare account ids are 32 hex characters. */
export const ACCOUNT_ID = /^[0-9a-f]{32}$/;

/** Where the role finds the account and the Worker of the Host's binding. */
export interface BindingRef { readonly accountId: string; readonly bindingId: string }

export type CloudflareCustodyRequest =
  /** Which credentials the store holds, by presence only. */
  | { readonly op: 'status'; readonly sources: readonly string[] }
  /** `cloudflare_connect`: deploys through `cf`, generates and keeps the admin key, writes key hashes as Worker secrets. */
  | ({ readonly op: 'connect'; readonly inboxKeyHash: string } & BindingRef)
  /** `cloudflare_put_secret`: a data-source secret from custody written into the Worker through `cf`. */
  | ({ readonly op: 'put_secret'; readonly name: string } & BindingRef)
  /** Removes a retired data or push-rotation secret from the Worker via `cf` and from local custody (ADR-063 D2.3). */
  | ({ readonly op: 'delete_secret'; readonly name: string } & BindingRef)
  /** `cloudflare_rotate_inbox_key`: the new inbox key's hash replaces the old one through `cf`. */
  | ({ readonly op: 'rotate_inbox_key'; readonly inboxKeyHash: string } & BindingRef)
  /** A watch card: the Worker copy of the ledger's `(watchId, version)` (ADR-059 D1). */
  | { readonly op: 'write_watch'; readonly url: string; readonly watchId: string; readonly put: WatchAdminPut }
  | { readonly op: 'remove_watch'; readonly url: string; readonly watchId: string }
  /** ADR-059 D5 step 1: the old generation's hub stops checking; its answer's `latestSeq` is final. */
  | { readonly op: 'seal_generation'; readonly url: string; readonly generation: number }
  /** D5 step 3: deploys the embedded template as `generation` through `cf` once the previous one is drained. */
  | ({ readonly op: 'upgrade_template'; readonly url: string; readonly generation: number } & BindingRef)
  /** A switch that did not happen: the sealed generation checks again. */
  | { readonly op: 'resume_generation'; readonly url: string; readonly generation: number }
  /** `cloudflare_disconnect`: deletes the Worker admin key; the data secrets stay the owner's. */
  | { readonly op: 'disconnect' };

export type CloudflareCustodyOp = CloudflareCustodyRequest['op'];

export interface CredentialPresence {
  readonly adminKey: boolean;
  /** By catalog secret name: whether custody holds a value. */
  readonly sources: Readonly<Record<string, boolean>>;
}

/** What each op answers. Every field is an id, a URL, a digest, a number, a time or a flag. */
export interface CloudflareCustodyResults {
  status: CredentialPresence;
  connect: { scriptName: string; url: string; templateDigest: string; generation: number; deployedAt: string };
  put_secret: { scriptName: string; name: string; writtenAt: string };
  delete_secret: { scriptName: string; name: string; deletedAt: string };
  rotate_inbox_key: { scriptName: string; rotatedAt: string };
  write_watch: { watchId: string; version: number; state: string };
  remove_watch: { watchId: string; removed: true };
  seal_generation: WatchGenerationState;
  upgrade_template: { scriptName: string; templateDigest: string; generation: number; deployedAt: string };
  resume_generation: WatchGenerationState;
  disconnect: { deleted: readonly string[] };
}

export type CloudflareCustodyReceipt =
  | { readonly ok: true; readonly result: CloudflareCustodyResults[CloudflareCustodyOp] }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** A refusal of the role, with a code the Host shows. */
export class CloudflareCustodyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CloudflareCustodyError';
    this.code = code;
  }
}
