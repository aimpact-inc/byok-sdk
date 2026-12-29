#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { personId } from '@byok-sdk/bot-collaboration/next';
import { isTenantId, tenantId } from '@byok-sdk/kernel';
import { type ByokPool, PostgresQuotaStore, createByokPool } from '@byok-sdk/store/postgres';
import { HostScopes, type ScopeConfig, hostScopeDdl, toScopeConfig } from './host-scopes';
import { provisionEntitlement, provisionScope } from './operator-provision';

const USAGE = `Usage:
  node --import tsx src/operator-provision-cli.ts table
  node --import tsx src/operator-provision-cli.ts scope <scope> --owner <person-id> --config <scope-config.json>
  node --import tsx src/operator-provision-cli.ts entitlement <tenant>
Needs DATABASE_URL, with a role whose search_path is the schema of the SDK. "table" and "scope" also need HOST_SCHEMA.
"table" creates the table of the scopes. "scope" prints a new owner token, and the one before stops to work.`;

/** Its message is for the operator, and holds nothing of what he typed. */
class InvalidInput extends Error {}

type Command =
  | { readonly kind: 'table' }
  | { readonly kind: 'entitlement'; readonly tenant: string }
  | { readonly kind: 'scope'; readonly tenant: string; readonly owner: string; readonly file: string };

function commandOf(args: string[]): Command {
  const invalid = new InvalidInput('Invalid arguments. Use --help for usage.');
  let parsed;
  try {
    parsed = parseArgs({ args, options: { owner: { type: 'string' }, config: { type: 'string' } }, allowPositionals: true });
  } catch {
    throw invalid;
  }
  const { values: { owner, config }, positionals: [kind, tenant, ...others] } = parsed;
  if (others.length > 0 || (kind !== 'scope' && (owner !== undefined || config !== undefined))) throw invalid;
  if (kind === 'table' && tenant === undefined) return { kind };
  if (!tenant || (kind !== 'scope' && kind !== 'entitlement')) throw invalid;
  if (!isTenantId(tenant)) throw new InvalidInput('Invalid scope or tenant identifier.');
  if (kind === 'entitlement') return { kind, tenant };
  if (!owner || !config) throw invalid;
  return { kind, tenant, owner, file: config };
}

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new InvalidInput('DATABASE_URL is required.');
  if (!URL.canParse(url) || !['postgres:', 'postgresql:'].includes(new URL(url).protocol)) throw new InvalidInput('DATABASE_URL must be a Postgres URL.');
  return url;
}

function hostSchema(): string {
  const schema = process.env.HOST_SCHEMA;
  if (!schema || !/^[a-z_][a-z0-9_]{0,62}$/u.test(schema)) throw new InvalidInput('HOST_SCHEMA must be a valid schema name.');
  return schema;
}

async function readConfig(file: string): Promise<ScopeConfig> {
  try {
    return toScopeConfig(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    throw new InvalidInput('Cannot read a scope configuration with a model, limits and bots.');
  }
}

async function main(args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === '--help') {
    console.log(USAGE);
    return;
  }
  const command = commandOf(args);
  const connectionString = databaseUrl();
  // Everything that can be wrong with the input is found before the first connection.
  const act = await actOf(command);
  const pool = createByokPool({ connectionString, max: 1 });
  try {
    await act(pool);
  } finally {
    await pool.end();
  }
}

async function actOf(command: Command): Promise<(pool: ByokPool) => Promise<unknown>> {
  const quotaOf = (pool: ByokPool) => new PostgresQuotaStore(pool, { now: () => new Date() });
  switch (command.kind) {
    case 'table': {
      const ddl = hostScopeDdl(hostSchema());
      return pool => pool.query(ddl);
    }
    case 'entitlement': return pool => provisionEntitlement(quotaOf(pool), tenantId(command.tenant));
    case 'scope': {
      const schema = hostSchema();
      const scope = { tenant: tenantId(command.tenant), owner: personId(command.owner), config: await readConfig(command.file) };
      return async pool => console.log(await provisionScope(quotaOf(pool), new HostScopes(pool, schema), scope));
    }
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  // An error of the database or of a file can hold a password or what somebody typed.
  console.error(error instanceof InvalidInput ? error.message : 'Provisioning failed; check the database and the schema.');
  process.exitCode = 1;
});
