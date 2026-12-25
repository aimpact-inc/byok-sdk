import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * State rules that `aimpact-inc/byok-rust` exports from its kernel
 * (`crates/byok-kernel/rules`). A file here is a byte-identical copy. To update
 * one, copy it again and change its pin; never edit it by hand.
 */
const PINS = {
  'attempt.json': {
    commit: 'c293858ed4ba20159de57cab0882cadd3b8442c4',
    sha256: '7ae2096bd2ce4ab712ce156200b07825abb8c2a6d0a0491b895dc384569d67f2',
  },
  'run.json': {
    commit: '051168eb6774e8efc2295b82abe4c1e90dbdf222',
    sha256: '3008ec6f2c0c341ee203c60f58db450bd2ac0c9c54c2177e056a9f4df553cb0e',
  },
  'device.json': {
    commit: '051168eb6774e8efc2295b82abe4c1e90dbdf222',
    sha256: '55fa93db52356934012ebbb69f25f3a090726e46bb81f258f2ed0af2896f5746',
  },
} as const;

/** Reads one rules file. A copy that is not the pinned one, or a new file format, is an error. */
export function readRules(name: keyof typeof PINS): unknown {
  const bytes = readFileSync(new URL(name, import.meta.url));
  const { commit, sha256 } = PINS[name];
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha256) {
    throw new Error(`${name} has the SHA-256 ${actual}, not ${sha256} of byok-rust@${commit}`);
  }
  const rules = JSON.parse(bytes.toString('utf8')) as { readonly format: number };
  if (rules.format !== 1) throw new Error(`${name} has the unknown format ${String(rules.format)}`);
  return rules;
}
