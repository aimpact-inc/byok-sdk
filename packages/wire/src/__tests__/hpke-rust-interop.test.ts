/**
 * Live two-way HPKE interoperability against the independent Rust `hpke` crate
 * (`packages/core/tests/rust-hpke-interop`, `hpke = 0.15.2`):
 *   - TypeScript (`@byok-sdk/core/crypto` `hpkeSealBase`) -> `rust-hpke` open
 *   - `rust-hpke` seal -> TypeScript (`@byok-sdk/core/crypto` `hpkeOpenBase`)
 *
 * Mirrors `hpke-bun.test.ts`: when `BYOK_REQUIRE_RUST_HPKE=1` (set by CI),
 * absence of the oracle binary or Cargo is a hard failure, never a skip.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { hpkeOpenBase, hpkeSealBase } from '../crypto';
import rustHpkeVectors from './fixtures/rust-hpke-interop-vectors.json';
import { fromHex, importP256PrivateKeyPkcs8, toHex } from './support/hpke-conformance';

const MANIFEST_PATH = fileURLToPath(new URL('../../tests/rust-hpke-interop/Cargo.toml', import.meta.url));
const REQUIRE_RUST_HPKE = process.env.BYOK_REQUIRE_RUST_HPKE === '1';

function isFile(candidate: string | undefined): candidate is string {
  if (!candidate) return false;
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function resolveCargo(): string | undefined {
  const candidates = [
    process.env.CARGO,
    path.join(os.homedir(), '.cargo/bin/cargo'),
    '/opt/homebrew/bin/cargo',
    '/usr/local/bin/cargo',
    '/usr/bin/cargo',
  ];
  const direct = candidates.find(isFile);
  if (direct !== undefined) return direct;
  const probe = spawnSync('cargo', ['--version'], { encoding: 'utf8', timeout: 10_000 });
  return probe.status === 0 ? 'cargo' : undefined;
}

function buildRustOracle(cargo: string): string {
  const result = spawnSync(
    cargo,
    ['build', '--locked', '--manifest-path', MANIFEST_PATH, '--message-format=json'],
    { encoding: 'utf8', timeout: 180_000 },
  );
  if (result.status !== 0) {
    throw new Error(`cargo build for rust-hpke-interop failed (exit ${result.status}): ${result.stderr}`);
  }
  let executable: string | undefined;
  for (const line of result.stdout.split('\n')) {
    if (!line.trim()) continue;
    const message = JSON.parse(line) as {
      reason?: string;
      target?: { name?: string };
      executable?: string | null;
    };
    if (
      message.reason === 'compiler-artifact'
      && message.target?.name === 'byok-rust-hpke-interop'
      && typeof message.executable === 'string'
    ) {
      executable = message.executable;
    }
  }
  if (!isFile(executable)) {
    throw new Error('cargo build succeeded but did not report a runnable byok-rust-hpke-interop executable');
  }
  return executable;
}

function resolveRustOracle(): string | undefined {
  const explicit = process.env.BYOK_RUST_HPKE_BIN?.trim();
  if (explicit) {
    if (!isFile(explicit)) {
      throw new Error(`BYOK_RUST_HPKE_BIN=${explicit} is missing or not a file`);
    }
    return explicit;
  }
  const cargo = resolveCargo();
  if (cargo === undefined) {
    if (REQUIRE_RUST_HPKE) {
      throw new Error('BYOK_REQUIRE_RUST_HPKE=1 but neither BYOK_RUST_HPKE_BIN nor cargo is available');
    }
    return undefined;
  }
  return buildRustOracle(cargo);
}

const oracleBin = resolveRustOracle();

type RustRequest =
  | { readonly op: 'keygen' }
  | { readonly op: 'seal'; readonly recipient_pk_hex: string; readonly info_hex: string; readonly aad_hex: string; readonly pt_hex: string }
  | { readonly op: 'open'; readonly recipient_sk_hex: string; readonly enc_hex: string; readonly info_hex: string; readonly aad_hex: string; readonly ct_hex: string };

function runRustOracle(request: RustRequest): { status: number | null; stdout: string; stderr: string } {
  if (oracleBin === undefined) throw new Error('rust-hpke oracle binary is unavailable');
  const result = spawnSync(oracleBin, [], {
    input: JSON.stringify(request),
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

function callRustOracle<T>(request: RustRequest): T {
  const result = runRustOracle(request);
  if (result.status !== 0) {
    throw new Error(`rust-hpke oracle failed (exit ${result.status}): ${result.stderr}`);
  }
  return JSON.parse(result.stdout) as T;
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/gu, '+').replace(/_/gu, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

const INTEROP_CASES: ReadonlyArray<{
  readonly name: string;
  readonly info: Uint8Array;
  readonly aad: Uint8Array;
  readonly plaintext: Uint8Array;
}> = [
  {
    name: 'empty plaintext, empty info and aad',
    info: new Uint8Array(0),
    aad: new Uint8Array(0),
    plaintext: new Uint8Array(0),
  },
  {
    name: 'UTF-8 plaintext, info and aad',
    info: new TextEncoder().encode('byok-sdk.live-rust-hpke.v1'),
    aad: new TextEncoder().encode('aad-é中'),
    plaintext: new TextEncoder().encode('two-way live interop payload — 日本語'),
  },
  {
    name: 'all 256 byte values',
    info: new TextEncoder().encode('binary-info'),
    aad: Uint8Array.of(0x00, 0x01, 0xfe, 0xff),
    plaintext: Uint8Array.from({ length: 256 }, (_, index) => index),
  },
  {
    name: 'multi-block 1 KiB payload',
    info: new TextEncoder().encode('multi-block-info'),
    aad: new TextEncoder().encode('multi-block-aad'),
    plaintext: new TextEncoder().encode('0123456789abcdef'.repeat(64)),
  },
];

describe('two-way HPKE interop with rust-hpke (test-only Rust oracle)', () => {
  it.skipIf(oracleBin === undefined)('seals in TypeScript (@byok-sdk/core/crypto) and opens in rust-hpke across key sources and cases', async () => {
    const rustRecipient = callRustOracle<{ sk_hex: string; pk_hex: string }>({ op: 'keygen' });
    const webRecipient = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const webPkRaw = new Uint8Array(await crypto.subtle.exportKey('raw', webRecipient.publicKey));
    const webJwk = await crypto.subtle.exportKey('jwk', webRecipient.privateKey);
    const webSkHex = toHex(decodeBase64Url(webJwk.d!));

    const recipients = [
      { label: 'rust-generated keypair', skHex: rustRecipient.sk_hex, pkRaw: fromHex(rustRecipient.pk_hex) },
      { label: 'WebCrypto-generated keypair', skHex: webSkHex, pkRaw: webPkRaw },
    ];

    for (const recipient of recipients) {
      for (const tc of INTEROP_CASES) {
        const sealed = await hpkeSealBase({
          recipientPublicKey: recipient.pkRaw,
          info: tc.info,
          aad: tc.aad,
          plaintext: tc.plaintext,
        });
        const opened = callRustOracle<{ pt_hex: string }>({
          op: 'open',
          recipient_sk_hex: recipient.skHex,
          enc_hex: toHex(sealed.enc),
          info_hex: toHex(tc.info),
          aad_hex: toHex(tc.aad),
          ct_hex: toHex(sealed.ciphertext),
        });
        expect(opened.pt_hex, `${recipient.label}: ${tc.name}`).toBe(toHex(tc.plaintext));
      }
    }

    // Negative controls: rust-hpke must fail closed on tampered tag, AAD, info, or wrong key.
    const sample = INTEROP_CASES[1]!;
    const sealed = await hpkeSealBase({
      recipientPublicKey: fromHex(rustRecipient.pk_hex),
      info: sample.info,
      aad: sample.aad,
      plaintext: sample.plaintext,
    });
    const flippedCt = new Uint8Array(sealed.ciphertext);
    flippedCt[flippedCt.byteLength - 1]! ^= 1;
    const otherRecipient = callRustOracle<{ sk_hex: string; pk_hex: string }>({ op: 'keygen' });

    for (const bad of [
      { recipient_sk_hex: rustRecipient.sk_hex, enc_hex: toHex(sealed.enc), info_hex: toHex(sample.info), aad_hex: toHex(sample.aad), ct_hex: toHex(flippedCt) },
      { recipient_sk_hex: rustRecipient.sk_hex, enc_hex: toHex(sealed.enc), info_hex: toHex(sample.info), aad_hex: `${toHex(sample.aad)}00`, ct_hex: toHex(sealed.ciphertext) },
      { recipient_sk_hex: rustRecipient.sk_hex, enc_hex: toHex(sealed.enc), info_hex: `${toHex(sample.info)}00`, aad_hex: toHex(sample.aad), ct_hex: toHex(sealed.ciphertext) },
      { recipient_sk_hex: otherRecipient.sk_hex, enc_hex: toHex(sealed.enc), info_hex: toHex(sample.info), aad_hex: toHex(sample.aad), ct_hex: toHex(sealed.ciphertext) },
    ]) {
      expect(runRustOracle({ op: 'open', ...bad }).status).not.toBe(0);
    }
  });

  it.skipIf(oracleBin === undefined)('seals in rust-hpke and opens in TypeScript (@byok-sdk/core/crypto) across key sources and cases', async () => {
    const webRecipient = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const webPkRaw = new Uint8Array(await crypto.subtle.exportKey('raw', webRecipient.publicKey));
    const rustRecipient = callRustOracle<{ sk_hex: string; pk_hex: string }>({ op: 'keygen' });
    const rustPrivKey = await importP256PrivateKeyPkcs8(rustRecipient.sk_hex);
    const rustPkRaw = fromHex(rustRecipient.pk_hex);

    const recipients = [
      { label: 'WebCrypto-generated keypair', privateKey: webRecipient.privateKey, publicKey: webPkRaw },
      { label: 'rust-generated keypair', privateKey: rustPrivKey, publicKey: rustPkRaw },
    ];

    for (const recipient of recipients) {
      for (const tc of INTEROP_CASES) {
        const sealed = callRustOracle<{ enc_hex: string; ct_hex: string }>({
          op: 'seal',
          recipient_pk_hex: toHex(recipient.publicKey),
          info_hex: toHex(tc.info),
          aad_hex: toHex(tc.aad),
          pt_hex: toHex(tc.plaintext),
        });
        const opened = await hpkeOpenBase({
          recipientPrivateKey: recipient.privateKey,
          recipientPublicKey: recipient.publicKey,
          enc: fromHex(sealed.enc_hex),
          info: tc.info,
          aad: tc.aad,
          ciphertext: fromHex(sealed.ct_hex),
        });
        expect(toHex(opened), `${recipient.label}: ${tc.name}`).toBe(toHex(tc.plaintext));
      }
    }

    // Negative controls: TypeScript hpkeOpenBase must fail closed on tampered tag, AAD, info, or wrong key.
    const sample = INTEROP_CASES[1]!;
    const sealed = callRustOracle<{ enc_hex: string; ct_hex: string }>({
      op: 'seal',
      recipient_pk_hex: toHex(webPkRaw),
      info_hex: toHex(sample.info),
      aad_hex: toHex(sample.aad),
      pt_hex: toHex(sample.plaintext),
    });
    const ct = fromHex(sealed.ct_hex);
    const flippedCt = new Uint8Array(ct);
    flippedCt[flippedCt.byteLength - 1]! ^= 1;
    const otherRecipient = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);

    for (const overrides of [
      { ciphertext: flippedCt },
      { aad: new TextEncoder().encode('tampered-aad') },
      { info: new TextEncoder().encode('tampered-info') },
      { recipientPrivateKey: otherRecipient.privateKey },
    ]) {
      await expect(hpkeOpenBase({
        recipientPrivateKey: webRecipient.privateKey,
        recipientPublicKey: webPkRaw,
        enc: fromHex(sealed.enc_hex),
        info: sample.info,
        aad: sample.aad,
        ciphertext: ct,
        ...overrides,
      })).rejects.toMatchObject({ code: 'sealed_secret_open_failed' });
    }
  });

  it.skipIf(oracleBin === undefined)('confirms rust-hpke opens every committed rust-hpke-interop-vectors.json fixture entry', () => {
    for (const vector of rustHpkeVectors.vectors) {
      const opened = callRustOracle<{ pt_hex: string }>({
        op: 'open',
        recipient_sk_hex: vector.skRm,
        enc_hex: vector.enc,
        info_hex: vector.info,
        aad_hex: vector.aad,
        ct_hex: vector.ct,
      });
      expect(opened.pt_hex, vector.name).toBe(vector.pt);
    }
  });

  it('is wired into CI targeted and build-test jobs with BYOK_REQUIRE_RUST_HPKE=1', () => {
    const workflow = readFileSync(new URL('../../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const targeted = workflow.slice(workflow.indexOf('\n  targeted:'), workflow.indexOf('\n  build-test:'));
    const buildTest = workflow.slice(workflow.indexOf('\n  build-test:'), workflow.indexOf('\n  macos-client:'));
    expect(targeted).toContain('BYOK_REQUIRE_RUST_HPKE=1');
    expect(targeted).toContain('BYOK_RUST_HPKE_BIN=');
    expect(buildTest).toContain('*setup-rust-hpke-oracle');
  });
});
