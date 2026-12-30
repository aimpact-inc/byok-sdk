/**
 * The table of the product: one row for each scope, which is one tenant of the SDK with one owner.
 *
 * It stands in for the user and settings tables of a real product. Node writes it, see `operator-provision.ts`, and the
 * Worker only reads it.
 */
import { type TenantId, tenantId } from '@byok-sdk/kernel';
import { type PersonId, type ThreadId, botId, personId, threadId } from '@byok-sdk/bot-collaboration';
import { type Limits, toLimits } from '@byok-sdk/bot-collaboration/rules';

/** A pool of `pg`, or of `createByokPool`. */
export interface Queryable {
  query<Row extends object>(text: string, values?: unknown[]): Promise<{ readonly rows: Row[] }>;
}

export interface ScopeBot {
  readonly id: string;
  readonly name: string;
  readonly instructions: string;
  /** The id of the device on which it works. `null`: the only device of the scope. */
  readonly device: string | null;
}

export interface ScopeConfig {
  /** `harness` is the id of a runtime on the device, for example `codex`. The device chooses the model itself. */
  readonly model: { readonly id: string; readonly harness: string };
  /** For each request of the owner, with everything that follows from it. */
  readonly limits: Limits;
  readonly bots: readonly ScopeBot[];
}

export interface HostScope {
  readonly tenant: TenantId;
  readonly owner: PersonId;
  readonly config: ScopeConfig;
}

/** The main thread of a Bot. Its id follows from the Bot, so nobody has to store it. */
export const mainThread = (bot: string): ThreadId => threadId(`${bot}/main`);

/**
 * Reads a configuration that somebody wrote by hand.
 *
 * @throws {Error} for one that does not fit. Its message has no text of the input.
 */
export function toScopeConfig(value: unknown): ScopeConfig {
  const { model, limits, bots } = object(value);
  const { id, harness } = object(model);
  const { ms, tokens } = object(limits);
  if (!Array.isArray(bots) || bots.length === 0) throw unfit();
  const config: ScopeConfig = {
    model: { id: text(id), harness: text(harness) },
    limits: toLimits({ ms: numberOrNull(ms), tokens: numberOrNull(tokens) }),
    bots: bots.map(toBot),
  };
  if (new Set(config.bots.map(bot => bot.id)).size !== bots.length) throw unfit();
  return config;
}

function toBot(value: unknown): ScopeBot {
  const { id: given, name, instructions, device = null } = object(value);
  if (typeof instructions !== 'string') throw unfit();
  const id = botId(text(given));
  // The id of its main thread is longer, and has a limit too.
  mainThread(id);
  return { id, name: text(name), instructions, device: device === null ? null : text(device) };
}

const unfit = () => new Error('The configuration of the scope does not fit.');

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw unfit();
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw unfit();
  return value;
}

function numberOrNull(value: unknown): number | null {
  if (value !== null && typeof value !== 'number') throw unfit();
  return value;
}

interface Row {
  readonly scope: string;
  readonly owner: string;
  readonly config: ScopeConfig;
}

function table(schema: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(schema)) throw new Error('HOST_SCHEMA is not the name of a schema');
  return `"${schema}".host_scope`;
}

export const hostScopeDdl = (schema: string): string => `CREATE TABLE IF NOT EXISTS ${table(schema)} (
  scope text PRIMARY KEY, owner_token_sha256 text NOT NULL UNIQUE, owner text NOT NULL, config jsonb NOT NULL)`;

/** The scopes of this deployment. */
export class HostScopes {
  readonly #table: string;

  constructor(private readonly pool: Queryable, schema: string) {
    this.#table = table(schema);
  }

  get(tenant: TenantId): Promise<HostScope | null> {
    return this.#one('scope = $1', tenant);
  }

  /** The scope whose owner has this session token. */
  async ofOwner(token: string): Promise<HostScope | null> {
    return this.#one('owner_token_sha256 = $1', await sha256Hex(token));
  }

  async tenants(): Promise<readonly TenantId[]> {
    const { rows } = await this.pool.query<Pick<Row, 'scope'>>(`SELECT scope FROM ${this.#table} ORDER BY scope`);
    return rows.map(({ scope }) => tenantId(scope));
  }

  /** Writes the row. Only the hash of the token is stored, and an earlier token stops to work. */
  async put({ tenant, owner, config }: HostScope, token: string): Promise<void> {
    await this.pool.query(`INSERT INTO ${this.#table} (scope, owner_token_sha256, owner, config) VALUES ($1, $2, $3, $4)
      ON CONFLICT (scope) DO UPDATE SET owner_token_sha256 = EXCLUDED.owner_token_sha256, owner = EXCLUDED.owner, config = EXCLUDED.config`,
    [tenant, await sha256Hex(token), owner, JSON.stringify(config)]);
  }

  async #one(where: string, value: string): Promise<HostScope | null> {
    const { rows: [row] } = await this.pool.query<Row>(`SELECT scope, owner, config FROM ${this.#table} WHERE ${where}`, [value]);
    return row ? { tenant: tenantId(row.scope), owner: personId(row.owner), config: row.config } : null;
  }
}

/** Lowercase hex, with WebCrypto, which Node and workerd both have. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
