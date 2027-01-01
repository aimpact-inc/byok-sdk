// Run offline. Write a separate file so that an interrupted conversion never replaces the original.
import { constants, openSync, closeSync, readFileSync, writeFileSync, fstatSync, fsyncSync } from 'node:fs';

function rename(row, pairs, required = false) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error('expected an object');
  for (const [old, key] of Object.entries(pairs)) {
    if (Object.hasOwn(row, key)) throw Error('already migrated or conflicting keys');
    if (!Object.hasOwn(row, old)) {
      if (required) throw Error('missing ' + old);
      continue;
    }
    row[key] = row[old];
    delete row[old];
  }
  return row;
}

export function convert(kind, text) {
  const transform = line => {
    const row = JSON.parse(line);
    if (kind === 'accounts') {
      if (row.version !== 1 || !Array.isArray(row.accounts)) throw Error('expected version 1 accounts');
      for (const account of row.accounts) {
        if (!/^[a-z][a-z0-9-]{0,63}$/.test(account?.runtime ?? '')) throw Error('invalid account engine');
        rename(account, {runtime: 'brain'}, true);
      }
    } else if (kind === 'ledger') {
      if (row.version !== 1 || typeof row.runtimeId !== 'string' || !row.runtimeId) throw Error('expected version 1 session evidence');
      rename(row, {runtimeId: 'brainId'}, true);
    } else if (kind === 'versions') {
      if (row.schemaVersion !== 1) throw Error('expected version 1 baseline');
      rename(row, {runtimes: 'brains'}, true);
    } else if (kind === 'config') {
      rename(row, {runtimeAllowlist: 'brainAllowlist', runtimePreference: 'brainPreference',
        runtimeInstallRoot: 'brainInstallRoot', runtimeEnvironment: 'brainEnvironment', runtimes: 'brains'});
      if (row.toolAuthorization) rename(row.toolAuthorization, {byRuntime: 'byBrain'});
      const ttlMs = row.storage?.retention?.ttlMs;
      if (ttlMs) rename(ttlMs, {'exec-runtime': 'exec-brain'});
      const content = row.agentEgress?.contentRead;
      if (content) {
        rename(content, {runtimeAllowlistedRoots: 'brainAllowlistedRoots'});
        for (const surface of ['workspace', 'transcript', 'artifact']) {
          const root = content[surface]?.root;
          if (root?.kind === 'runtime-allowlisted') root.kind = 'brain-allowlisted';
        }
      }
      if (row.brains) for (const options of Object.values(row.brains)) {
        if (typeof options === 'object' && options !== null) rename(options, {runtimeEnvironment: 'brainEnvironment'});
      }
    } else throw Error('choose accounts, config, ledger or versions');
    return JSON.stringify(row, null, kind === 'ledger' ? 0 : 2);
  };
  return (kind === 'ledger' ? text.trimEnd().split('\n').map(transform).join('\n') : transform(text)) + '\n';
}

if (import.meta.main) {
  const [, , kind, source, target] = process.argv;
  if (process.argv.length !== 5) throw Error('usage: node brain-v10.mjs <kind> <input> <new-file>');
  const input = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(input).isFile()) throw Error('expected a regular file');
    let data;
    try { data = convert(kind, readFileSync(input, 'utf8')); }
    catch { throw Error('invalid or conflicting input for ' + kind); }
    const out = openSync(target, 'wx', 0o600);
    try { writeFileSync(out, data); fsyncSync(out); } finally { closeSync(out); }
  } finally { closeSync(input); }
}
