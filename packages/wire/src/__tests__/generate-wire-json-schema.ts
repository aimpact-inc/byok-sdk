#!/usr/bin/env bun
// Generates the wire v9 JSON Schema golden from @byok-sdk/protocol Zod schemas.
// Zod remains the single source of truth; this derived artifact is a wire-shape
// drift gate and does not replace runtime Zod validation (.refine() and
// .superRefine() rules do not appear in JSON Schema).
//
// Usage:
//   bun packages/protocol/src/__tests__/generate-wire-json-schema.ts          write golden
//   bun packages/protocol/src/__tests__/generate-wire-json-schema.ts --check  exit 1 if missing or stale

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { EnvelopeSchema } from '../envelope.js';
import { MESSAGE_TYPES } from '../messages.js';
import { VERSION } from '../version.js';

export const WIRE_SCHEMA_RELATIVE_PATH = `packages/protocol/src/__tests__/golden/wire-v${VERSION}.schema.json`;
export const WIRE_SCHEMA_GOLDEN_URL = new URL(`./golden/wire-v${VERSION}.schema.json`, import.meta.url);

export const WIRE_JSON_SCHEMA_OPTIONS = {
  target: 'draft-2020-12',
  io: 'input',
  unrepresentable: 'throw',
  reused: 'ref',
} as const;

export function generateWireJsonSchema(): Record<string, unknown> {
  const { $schema, ...body } = z.toJSONSchema(EnvelopeSchema, WIRE_JSON_SCHEMA_OPTIONS) as Record<string, unknown>;
  return {
    $schema: $schema ?? 'https://json-schema.org/draft/2020-12/schema',
    title: `BYOK SDK Wire v${VERSION} Envelope`,
    description:
      `Derived JSON Schema (draft 2020-12) for all ${MESSAGE_TYPES.length} wire v${VERSION} message envelopes, `
      + 'generated from @byok-sdk/protocol Zod schemas with { io: "input", unrepresentable: "throw" }. '
      + 'This schema is a wire-shape drift gate and does not replace runtime Zod validation '
      + '(.refine() and .superRefine() checks do not appear in JSON Schema).',
    'x-byok-protocolVersion': VERSION,
    ...body,
  };
}

export function renderWireJsonSchema(): string {
  return `${JSON.stringify(generateWireJsonSchema(), null, 2)}\n`;
}

export function readCommittedWireJsonSchema(): string | undefined {
  try {
    return readFileSync(WIRE_SCHEMA_GOLDEN_URL, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function main(argv: readonly string[]): void {
  const check = argv.includes('--check');
  const rendered = renderWireJsonSchema();
  const current = readCommittedWireJsonSchema();
  if (current === rendered) return;
  if (check) {
    process.stderr.write(
      `stale or missing wire JSON Schema golden: ${WIRE_SCHEMA_RELATIVE_PATH}\n`
      + 'run: bun packages/protocol/src/__tests__/generate-wire-json-schema.ts\n',
    );
    process.exitCode = 1;
    return;
  }
  const goldenPath = fileURLToPath(WIRE_SCHEMA_GOLDEN_URL);
  mkdirSync(path.dirname(goldenPath), { recursive: true });
  writeFileSync(goldenPath, rendered, 'utf8');
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
