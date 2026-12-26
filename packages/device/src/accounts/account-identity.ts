import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RuntimeAccountIdentity } from './account-store.js';

/**
 * Who a runtime is signed in as, read from the files the runtime itself writes at sign-in (ADR-066 D1). No credential
 * is read: Claude Code keeps the account in `.claude.json`; Codex's `auth.json` holds tokens, of which only the
 * id token's identity claims are decoded (never verified or used). `configDir` undefined reads the default sign-in.
 */
export type AccountIdentityReader = (configDir: string | undefined, home?: string) => Promise<RuntimeAccountIdentity | undefined>;

async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^﻿/u, ''));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

function identityOf(email: string | undefined, organization: string | undefined, organizationName: string | undefined): RuntimeAccountIdentity | undefined {
  if (email === undefined) return undefined;
  return Object.freeze({
    email,
    ...(organization === undefined ? {} : { organization }),
    ...(organizationName === undefined ? {} : { organizationName }),
  });
}

/** Claude Code: `oauthAccount` in `<configDir>/.claude.json`, or `~/.claude.json` for the default sign-in. */
export const readClaudeAccountIdentity: AccountIdentityReader = async (configDir, home = os.homedir()) => {
  const file = configDir === undefined ? path.join(home, '.claude.json') : path.join(configDir, '.claude.json');
  const account = (await readJson(file))?.oauthAccount as Record<string, unknown> | undefined;
  if (account === undefined || account === null || typeof account !== 'object') return undefined;
  return identityOf(text(account.emailAddress), text(account.organizationUuid), text(account.organizationName));
};

function jwtClaims(token: unknown): Record<string, unknown> | undefined {
  if (typeof token !== 'string') return undefined;
  const payload = token.split('.')[1];
  if (payload === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** Codex: the ChatGPT id token's email and workspace in `<configDir>/auth.json`, or `~/.codex/auth.json`. */
export const readCodexAccountIdentity: AccountIdentityReader = async (configDir, home = os.homedir()) => {
  const dir = configDir ?? path.join(home, '.codex');
  const tokens = (await readJson(path.join(dir, 'auth.json')))?.tokens as Record<string, unknown> | undefined;
  const claims = jwtClaims(tokens?.id_token);
  if (claims === undefined) return undefined;
  const auth = claims['https://api.openai.com/auth'] as Record<string, unknown> | undefined;
  return identityOf(text(claims.email), text(auth?.chatgpt_account_id) ?? text(tokens?.account_id), undefined);
};

export const ACCOUNT_IDENTITY_READERS: Readonly<Record<string, AccountIdentityReader>> = Object.freeze({
  claude: readClaudeAccountIdentity,
  codex: readCodexAccountIdentity,
});

/** Two sign-ins are the same account when email and organization match (case-insensitive email). */
export function sameAccount(a: RuntimeAccountIdentity | undefined, b: RuntimeAccountIdentity | undefined): boolean {
  return a?.email !== undefined && b?.email !== undefined
    && a.email.toLowerCase() === b.email.toLowerCase() && (a.organization ?? '') === (b.organization ?? '');
}
