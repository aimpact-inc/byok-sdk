import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as previousRelease from 'byok-protocol-previous';
import * as currentModule from '../http-api';
import { TerminalResidentMemoryOverLimitSchema } from '../messages-task-terminal';
import { pairDeviceDigest } from '../pair-device-digest';
import {
  AGENT_MEMORY_START_REFUSALS,
  EXTENDED_TOOLSET_SELECTION_CAPABILITY,
} from '../capability-constants';
import { createEnvelope, decodeEnvelope, encodeEnvelope, parseMessage } from '../codec';
import { EnvelopeSchema, isServerToDaemonType } from '../envelope';
import { type DecodeCause, DecodeError, PayloadError } from '../errors';
import { MESSAGE_PAYLOAD_SCHEMAS, MESSAGE_TYPES, type MessageType } from '../messages';
import { offerSelectionViolation } from '../messages-task-offer';
import { readTaskFailure } from '../messages-task-terminal';
import { steerRefusalEnvelopeId } from '../steer-refusal';
import { CAPABILITY_FLAGS, VERSION } from '../version';
import { WIRE_ADDITIONS, requiredReceiverCapabilities } from '../wire-additions';
import { AgentMemorySelectionSchema } from '../messages-task-offer';
import { type WireAddition } from '../wire-additions';

/** Frozen former majors, v9 corpus coverage, and the published v8 rejection oracle. */

const require = createRequire(import.meta.url);
const goldenDir = fileURLToPath(new URL('./golden/', import.meta.url));

function readGolden(name: string): string {
  return readFileSync(`${goldenDir}${name}`, 'utf8');
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Keeps empty lines: silently filtering them would hide a byte mutation. */
function ndjsonLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function packageVersion(specifier: string): string {
  return (JSON.parse(readFileSync(require.resolve(`${specifier}/package.json`), 'utf8')) as { version: string }).version;
}

function prefixHash(lines: readonly string[], length: number): { lines: number; sha256: string } {
  return { lines: length, sha256: sha256(lines.slice(0, length).map((line) => `${line}\n`).join('')) };
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

interface ReleaseEntry {
  readonly version: string;
  readonly envelopes: { readonly lines: number; readonly sha256: string };
  readonly http?: { readonly lines: number; readonly sha256: string };
}

interface CorpusLine {
  readonly index: number;
  readonly raw: string;
  readonly type: MessageType;
  readonly payload: Record<string, unknown>;
}

function corpusOf(lines: readonly string[]): CorpusLine[] {
  return lines.map((raw, index) => {
    const parsed = JSON.parse(raw) as { type: MessageType; payload: Record<string, unknown> };
    return { index, raw, type: parsed.type, payload: parsed.payload };
  });
}

type HttpSurface = 'ChallengeRequest' | 'ChallengeResponse' | 'TokenRequest' | 'TokenResponse'
  | 'PairRequest' | 'PairResponse' | 'EventsPollQuery' | 'EventsPollResponse' | 'MessagesSendRequest' | 'MessagesSendResponse'
  | 'PresencePublishRequest' | 'PairSupersededResponse' | 'PairingCodeInvalidResponse'
  | 'InputPreparationCompletionRequest' | 'InputPreparationReadback';

interface HttpCorpusLine {
  readonly index: number;
  readonly surface: HttpSurface;
  /** Literal wire body; the expected value is authored independently. */
  readonly body: string;
  readonly value: Record<string, unknown>;
  readonly batchLength?: number;
}

function httpCorpusOf(lines: readonly string[]): HttpCorpusLine[] {
  return lines.map((raw, index) => ({ ...(JSON.parse(raw) as Omit<HttpCorpusLine, 'index'>), index }));
}

function httpSchema(module: object, surface: HttpSurface): { safeParse(input: unknown): { success: boolean; data?: unknown }; parse(input: unknown): Record<string, unknown> } {
  const schema = (module as Record<string, unknown>)[`${surface}Schema`];
  if (schema === undefined) throw new Error(`missing HTTP schema: ${surface}`);
  return schema as ReturnType<typeof httpSchema>;
}

/** HTTP bodies that carry envelopes, and therefore a wire major. */
function carriesEnvelopes(line: HttpCorpusLine): boolean {
  const envelopes = line.value.events ?? line.value.messages;
  return Array.isArray(envelopes) && envelopes.length > 0;
}

/**
 * The HTTP bodies whose envelopes their own schema leaves undecoded. #386: the
 * events page schema carries `events` as `unknown[]`; the client decodes each
 * entry on its own with `parseMessage`, so one unknown or invalid entry stalls
 * only its own sequence. #1121, wire v7: the batch frame reads only each
 * entry's positive `v` and `id`, so an entry of another major is answered on
 * its own. Every envelope assertion on such a body therefore runs
 * `parseMessage` over each entry. Pinned: any other surface still decodes its
 * envelopes in the body schema.
 */
const ENTRY_DECODED_ENVELOPES: Readonly<Partial<Record<HttpSurface, 'events' | 'messages'>>> = {
  EventsPollResponse: 'events',
  MessagesSendRequest: 'messages',
};

function undecodedEntries(line: HttpCorpusLine, decoded: Record<string, unknown>): readonly unknown[] | undefined {
  const key = ENTRY_DECODED_ENVELOPES[line.surface];
  if (key === undefined) return undefined;
  const entries = decoded[key];
  if (!Array.isArray(entries)) throw new Error(`${line.surface}.${key} did not decode to an array`);
  return entries;
}

/** What a decode throws, or `undefined`. */
function errorOf(decode: () => unknown): unknown {
  try {
    decode();
    return undefined;
  } catch (error) {
    return error;
  }
}

/** The version is read before the type and the payload, so a line of another major is refused for its version. */
function expectVersionRejected(decode: () => unknown, message?: string): void {
  const error = errorOf(decode);
  expect(error, message).toBeInstanceOf(DecodeError);
  expect((error as DecodeError).code, message).toBe('version' satisfies DecodeCause);
}

// ---------------------------------------------------------------------------
// 1. Retired v2 evidence: frozen bytes, negative oracle
// ---------------------------------------------------------------------------

const V2_ENVELOPES = readGolden('v2.envelopes.ndjson');
const V2_HTTP = readGolden('v2.http.ndjson');
const V2_REGISTRY = readGolden('releases.json');
const v2Lines = ndjsonLines(V2_ENVELOPES);
const v2Corpus = corpusOf(v2Lines);
const v2HttpCorpus = httpCorpusOf(ndjsonLines(V2_HTTP));
const v2Registry = JSON.parse(V2_REGISTRY) as { readonly floor: string; readonly releases: readonly ReleaseEntry[] };

/** The v2 releases, pinned literally. v2 shipped no HTTP prefix; none may be invented. */
const V2_RELEASES: readonly ReleaseEntry[] = [
  { version: '0.25.0', envelopes: { lines: 32, sha256: '56f21c931838d41dd18a89ea360b4b48ff5712add5e43871f65b3b2fb0356e04' } },
  { version: '0.26.0', envelopes: { lines: 32, sha256: '56f21c931838d41dd18a89ea360b4b48ff5712add5e43871f65b3b2fb0356e04' } },
  { version: '0.26.1', envelopes: { lines: 32, sha256: '56f21c931838d41dd18a89ea360b4b48ff5712add5e43871f65b3b2fb0356e04' } },
];

describe('compat: retired v2 evidence is frozen', () => {
  it('the v2 corpora and the v2 release registry are byte-identical to the v2 cut', () => {
    expect(sha256(V2_ENVELOPES), 'golden/v2.envelopes.ndjson is retired v2 evidence and read-only').toBe(
      'ba572f88a4254f5d155caa090aa12084c51e5187e2c8ed4a2ebed4d666a33680',
    );
    expect(sha256(V2_HTTP), 'golden/v2.http.ndjson is retired v2 evidence and read-only').toBe(
      'cba040218806666329351ee577f63a062b6268deb8b8c5f880358020c1a1cd63',
    );
    expect(sha256(V2_REGISTRY), 'golden/releases.json is the retired v2 registry and read-only').toBe(
      '086cdb1035de6fe32aeace87f69528edd9b5db88f63b50757244928148ca67da',
    );
  });

  it('the v2 registry still pins the prefixes v2 releases shipped with', () => {
    expect(v2Registry.floor).toBe('0.25.0');
    expect(v2Registry.releases).toEqual(V2_RELEASES);
    for (const entry of v2Registry.releases) {
      expect(prefixHash(v2Lines, entry.envelopes.lines), `v2 lines 1-${entry.envelopes.lines} shipped with ${entry.version}`).toEqual(entry.envelopes);
    }
  });
});

describe('compat: the current decoder rejects every v2 envelope on its protocol version', () => {
  it.each(v2Corpus.map((line) => [line.index + 1, line.type, line] as const))(
    'v2 line %i (%s) is rejected at the retired wire-major boundary',
    (_n, _type, line) => expectVersionRejected(() => decodeEnvelope(line.raw), 'there is no v2 reader'),
  );

  it.each(v2HttpCorpus.filter(carriesEnvelopes).map((line) => [line.index + 1, line.surface, line] as const))(
    'v2 HTTP line %i (%s) carries v2 envelopes and is rejected by the current HTTP decoder',
    (_n, surface, line) => {
      const page = httpSchema(currentModule, surface).safeParse(JSON.parse(line.body));
      const entries = page.success ? undecodedEntries(line, page.data as Record<string, unknown>) : undefined;
      if (entries === undefined) {
        expect(page.success, 'the body schema decodes its envelopes').toBe(false);
        return;
      }
      // The page carries its entries undecoded; each v2 entry is rejected on its own.
      expect(entries.length).toBeGreaterThan(0);
      for (const entry of entries) {
        expectVersionRejected(() => parseMessage(entry), 'there is no v2 reader');
      }
    },
  );
});

// ---------------------------------------------------------------------------
// 2. Retired v3 evidence: frozen bytes, negative oracle
// ---------------------------------------------------------------------------

const V3_ENVELOPES = readGolden('v3.envelopes.ndjson');
const V3_HTTP = readGolden('v3.http.ndjson');
const V3_REGISTRY = readGolden('v3.releases.json');
const v3Lines = ndjsonLines(V3_ENVELOPES);
const v3Corpus = corpusOf(v3Lines);
const v3HttpCorpus = httpCorpusOf(ndjsonLines(V3_HTTP));
const v3Registry = JSON.parse(V3_REGISTRY) as { readonly floor: string; readonly releases: readonly ReleaseEntry[] };

describe('compat: retired v3 evidence is frozen', () => {
  it('the v3 corpora and the v3 release registry are byte-identical to the last v3 release (0.30.2)', () => {
    expect(sha256(V3_ENVELOPES), 'golden/v3.envelopes.ndjson is retired v3 evidence and read-only').toBe(
      '3d31c5d4c539d09cac4de2b481501bec30bf83cbad7d1857b41e2eb9c0df4102',
    );
    expect(sha256(V3_HTTP), 'golden/v3.http.ndjson is retired v3 evidence and read-only').toBe(
      'c24f0d3e67aa8712a8f2c5f651363bcc87d62744c0e946122d47dfd39a95e43d',
    );
    expect(sha256(V3_REGISTRY), 'golden/v3.releases.json is the retired v3 registry and read-only').toBe(
      '6803cb12d6c3e3e170ad87b4943bb9827fcc105bb4296c52ea71a3305367e941',
    );
  });

  it('the v3 registry still pins the prefixes v3 releases shipped with', () => {
    expect(v3Registry.floor).toBe('0.27.0');
    expect(v3Registry.releases.at(-1)?.version).toBe('0.30.2');
    for (const entry of v3Registry.releases) {
      expect(prefixHash(v3Lines, entry.envelopes.lines), `v3 envelope lines shipped with ${entry.version}`).toEqual(entry.envelopes);
      expect(prefixHash(ndjsonLines(V3_HTTP), entry.http!.lines), `v3 HTTP lines shipped with ${entry.version}`).toEqual(entry.http);
    }
  });
});

describe('compat: the current decoder rejects every v3 envelope on its protocol version', () => {
  it.each(v3Corpus.map((line) => [line.index + 1, line.type, line] as const))(
    'v3 line %i (%s) is rejected at the retired wire-major boundary',
    (_n, _type, line) => expectVersionRejected(() => decodeEnvelope(line.raw), 'there is no v3 reader'),
  );

  it.each(v3HttpCorpus.filter(carriesEnvelopes).map((line) => [line.index + 1, line.surface, line] as const))(
    'v3 HTTP line %i (%s) carries v3 envelopes and is rejected by the current decoder',
    (_n, surface, line) => {
      const decoded = httpSchema(currentModule, surface).safeParse(JSON.parse(line.body));
      if (!decoded.success) return;
      // The page carries its entries undecoded; each v3 entry is rejected on its own.
      const entries = undecodedEntries(line, decoded.data as Record<string, unknown>);
      expect(entries, `${surface} decoded v3 envelopes in its body schema`).toBeDefined();
      for (const entry of entries!) expect(() => parseMessage(entry), 'there is no v3 reader').toThrow();
    },
  );
});

// ---------------------------------------------------------------------------
// 3. Retired v4 evidence: frozen bytes, negative oracle
// ---------------------------------------------------------------------------

const V4_ENVELOPES = readGolden('v4.envelopes.ndjson');
const V4_HTTP = readGolden('v4.http.ndjson');
const V4_REGISTRY = readGolden('v4.releases.json');
const v4Lines = ndjsonLines(V4_ENVELOPES);
const v4HttpLines = ndjsonLines(V4_HTTP);
const v4Corpus = corpusOf(v4Lines);
const v4HttpCorpus = httpCorpusOf(v4HttpLines);
const v4Registry = JSON.parse(V4_REGISTRY) as { readonly releases: readonly ReleaseEntry[] };

describe('compat: retired v4 evidence is frozen', () => {
  it('the v4 corpora and the v4 release registry are byte-identical to the last v4 release (0.33.0)', () => {
    expect(sha256(V4_ENVELOPES), 'golden/v4.envelopes.ndjson is retired v4 evidence and read-only').toBe(
      'd6c25dfac976b70e6198e17acb923068af44d6d3920d5866aab484412b81dfa9',
    );
    expect(sha256(V4_HTTP), 'golden/v4.http.ndjson is retired v4 evidence and read-only').toBe(
      'd43f16848d9f5ce4c90e62f3134b0bdf56796043f9c9de5fa5a8960f2f6778bc',
    );
    expect(sha256(V4_REGISTRY), 'golden/v4.releases.json is the retired v4 registry and read-only').toBe(
      'd7607330580d305b2ad4287b584ec12385ce263597a29ade2ad7157ecacdd632',
    );
  });

  it('the v4 registry still pins the prefixes v4 releases shipped with, and the corpora end at the last one', () => {
    expect(Object.keys(v4Registry)).toEqual(['releases']);
    expect(v4Registry.releases.map((entry) => entry.version)).toEqual(['0.31.0', '0.32.0', '0.33.0']);
    for (const entry of v4Registry.releases) {
      expect(prefixHash(v4Lines, entry.envelopes.lines), `v4 envelope lines shipped with ${entry.version}`).toEqual(entry.envelopes);
      expect(prefixHash(v4HttpLines, entry.http!.lines), `v4 HTTP lines shipped with ${entry.version}`).toEqual(entry.http);
    }
    expect(v4Lines.length).toBe(v4Registry.releases.at(-1)!.envelopes.lines);
    expect(v4HttpLines.length).toBe(v4Registry.releases.at(-1)!.http!.lines);
  });
});

describe('compat: the current decoder rejects every v4 envelope on its protocol version', () => {
  it.each(v4Corpus.map((line) => [line.index + 1, line.type, line] as const))(
    'v4 line %i (%s) is rejected at the retired wire-major boundary',
    (_n, _type, line) => expectVersionRejected(() => decodeEnvelope(line.raw), 'there is no v4 reader'),
  );

  it.each(v4HttpCorpus.filter(carriesEnvelopes).map((line) => [line.index + 1, line.surface, line] as const))(
    'v4 HTTP line %i (%s) carries v4 envelopes and is rejected by the current decoder',
    (_n, surface, line) => {
      const decoded = httpSchema(currentModule, surface).safeParse(JSON.parse(line.body));
      if (!decoded.success) return;
      const entries = undecodedEntries(line, decoded.data as Record<string, unknown>);
      expect(entries, `${surface} decoded v4 envelopes in its body schema`).toBeDefined();
      for (const entry of entries!) expect(() => parseMessage(entry), 'there is no v4 reader').toThrow();
    },
  );
});

// ---------------------------------------------------------------------------
// 4. Retired v5 evidence: frozen bytes, negative oracle
// ---------------------------------------------------------------------------

const V5_ENVELOPES = readGolden('v5.envelopes.ndjson');
const V5_HTTP = readGolden('v5.http.ndjson');
const V5_REGISTRY = readGolden('v5.releases.json');
const v5Lines = ndjsonLines(V5_ENVELOPES);
const v5HttpLines = ndjsonLines(V5_HTTP);
const v5Corpus = corpusOf(v5Lines);
const v5HttpCorpus = httpCorpusOf(v5HttpLines);
const v5Registry = JSON.parse(V5_REGISTRY) as { readonly releases: readonly ReleaseEntry[] };

describe('compat: retired v5 evidence is frozen', () => {
  it('the v5 corpora and the v5 release registry are byte-identical to the last v5 release (0.40.0)', () => {
    expect(sha256(V5_ENVELOPES), 'golden/v5.envelopes.ndjson is retired v5 evidence and read-only').toBe(
      '613a3b8ba8c443317a40781e449ec1ed3a8fc6c944bd32b8c487ec5bf100b5b5',
    );
    expect(sha256(V5_HTTP), 'golden/v5.http.ndjson is retired v5 evidence and read-only').toBe(
      '5dec1f41cbc7ad90b2633bc7887149adf3ba54af72f83b166e6e5ecbe6124ca6',
    );
    expect(sha256(V5_REGISTRY), 'golden/v5.releases.json is the retired v5 registry and read-only').toBe(
      'de372c4b65e21aaff7e3b19bd43c51fb058cd6fd5642bab88f35eb24f60c410c',
    );
  });

  it('the v5 registry still pins the prefixes v5 releases shipped with, and the corpora end at the last one', () => {
    expect(Object.keys(v5Registry)).toEqual(['releases']);
    expect(v5Registry.releases.map((entry) => entry.version)).toEqual(['0.34.0', '0.35.0', '0.36.0', '0.37.0', '0.38.0', '0.39.0', '0.40.0']);
    for (const entry of v5Registry.releases) {
      expect(prefixHash(v5Lines, entry.envelopes.lines), `v5 envelope lines shipped with ${entry.version}`).toEqual(entry.envelopes);
      expect(prefixHash(v5HttpLines, entry.http!.lines), `v5 HTTP lines shipped with ${entry.version}`).toEqual(entry.http);
    }
    expect(v5Lines.length).toBe(v5Registry.releases.at(-1)!.envelopes.lines);
    expect(v5HttpLines.length).toBe(v5Registry.releases.at(-1)!.http!.lines);
  });
});

describe('compat: the current decoder rejects every v5 envelope on its protocol version', () => {
  it.each(v5Corpus.map((line) => [line.index + 1, line.type, line] as const))(
    'v5 line %i (%s) is rejected at the retired wire-major boundary',
    (_n, _type, line) => expectVersionRejected(() => decodeEnvelope(line.raw), 'there is no v5 reader'),
  );

  it.each(v5HttpCorpus.filter(carriesEnvelopes).map((line) => [line.index + 1, line.surface, line] as const))(
    'v5 HTTP line %i (%s) carries v5 envelopes and is rejected by the current decoder',
    (_n, surface, line) => {
      const decoded = httpSchema(currentModule, surface).safeParse(JSON.parse(line.body));
      if (!decoded.success) return;
      const entries = undecodedEntries(line, decoded.data as Record<string, unknown>);
      expect(entries, `${surface} decoded v5 envelopes in its body schema`).toBeDefined();
      for (const entry of entries!) expect(() => parseMessage(entry), 'there is no v5 reader').toThrow();
    },
  );
});

// ---------------------------------------------------------------------------
// 5. Retired v6 evidence: frozen bytes, negative oracle
// ---------------------------------------------------------------------------

const V6_ENVELOPES = readGolden('v6.envelopes.ndjson');
const V6_HTTP = readGolden('v6.http.ndjson');
const V6_REGISTRY = readGolden('v6.releases.json');
const v6Lines = ndjsonLines(V6_ENVELOPES);
const v6HttpLines = ndjsonLines(V6_HTTP);
const v6Corpus = corpusOf(v6Lines);
const v6HttpCorpus = httpCorpusOf(v6HttpLines);
const v6Registry = JSON.parse(V6_REGISTRY) as { readonly releases: readonly ReleaseEntry[] };

describe('compat: retired v6 evidence is frozen', () => {
  it('the v6 corpora and the v6 release registry are byte-identical to the last v6 release (0.43.0)', () => {
    expect(sha256(V6_ENVELOPES), 'golden/v6.envelopes.ndjson is retired v6 evidence and read-only').toBe(
      'd7b0eaf2b81a4020d7eb62bb2e46de8f1f794fb3e7238f9af60f1b5461e26c52',
    );
    expect(sha256(V6_HTTP), 'golden/v6.http.ndjson is retired v6 evidence and read-only').toBe(
      'bfc841bc83e0acd8bf3a4107b96c3141b82a5007affc710cf896543a822aa145',
    );
    expect(sha256(V6_REGISTRY), 'golden/v6.releases.json is the retired v6 registry and read-only').toBe(
      '304daaeaf1c0f43247f04703a1df7057a806167170a059d553950d6fd176b855',
    );
  });

  it('the v6 registry still pins the prefixes v6 releases shipped with, and the corpora end at the last one', () => {
    expect(Object.keys(v6Registry)).toEqual(['releases']);
    expect(v6Registry.releases.map((entry) => entry.version)).toEqual(['0.41.0', '0.42.0', '0.43.0']);
    for (const entry of v6Registry.releases) {
      expect(prefixHash(v6Lines, entry.envelopes.lines), `v6 envelope lines shipped with ${entry.version}`).toEqual(entry.envelopes);
      expect(prefixHash(v6HttpLines, entry.http!.lines), `v6 HTTP lines shipped with ${entry.version}`).toEqual(entry.http);
    }
    expect(v6Lines.length).toBe(v6Registry.releases.at(-1)!.envelopes.lines);
    expect(v6HttpLines.length).toBe(v6Registry.releases.at(-1)!.http!.lines);
  });
});

describe('compat: the current decoder rejects every v6 envelope on its protocol version', () => {
  it.each(v6Corpus.map((line) => [line.index + 1, line.type, line] as const))(
    'v6 line %i (%s) is rejected at the retired wire-major boundary',
    (_n, _type, line) => expectVersionRejected(() => decodeEnvelope(line.raw), 'there is no v6 reader'),
  );

  it.each(v6HttpCorpus.filter(carriesEnvelopes).map((line) => [line.index + 1, line.surface, line] as const))(
    'v6 HTTP line %i (%s) carries v6 envelopes and is rejected by the current decoder',
    (_n, surface, line) => {
      const decoded = httpSchema(currentModule, surface).safeParse(JSON.parse(line.body));
      if (!decoded.success) return;
      const entries = undecodedEntries(line, decoded.data as Record<string, unknown>);
      expect(entries, `${surface} decoded v6 envelopes in its body schema`).toBeDefined();
      for (const entry of entries!) expect(() => parseMessage(entry), 'there is no v6 reader').toThrow();
    },
  );
});

// ---------------------------------------------------------------------------
// 6. Frozen wire v7
// ---------------------------------------------------------------------------

const v7Lines = ndjsonLines(readGolden('v7.envelopes.ndjson'));
const v7Corpus = corpusOf(v7Lines);
const v7HttpText = readGolden('v7.http.ndjson');
const v7HttpLines = ndjsonLines(v7HttpText);
const v7HttpCorpus = httpCorpusOf(v7HttpLines);
const v7Registry = JSON.parse(readGolden('v7.releases.json')) as { readonly releases: readonly ReleaseEntry[] };

describe('compat v7: frozen evidence rejected by the current decoder', () => {
  it('freezes both corpora and the release registry at the wire cut', () => {
    expect(sha256(readGolden('v7.envelopes.ndjson'))).toBe('b06a3ec81a6b49b554d9ebaa48af4aeede1c4f4b6e642e608cc1162b458fa5cc');
    expect(sha256(v7HttpText)).toBe('50767259e6a512375c87794c284bd6e1a1a434d3069ed77fd57804b6c3cd8bfd');
    expect(sha256(readGolden('v7.releases.json'))).toBe('5e2db034fa8a3b027ae6daf2589fc15d46b817bb8120814d0cba67d411493490');
  });

  it.each(v7Corpus)('rejects v7 envelope $index ($type)', line => {
    expectVersionRejected(() => decodeEnvelope(line.raw));
  });

  it.each(v7HttpCorpus.filter(carriesEnvelopes))('refuses v7 payloads in $surface $index', line => {
    const decoded = httpSchema(currentModule, line.surface).safeParse(JSON.parse(line.body));
    if (!decoded.success) return;
    for (const entry of undecodedEntries(line, decoded.data as Record<string, unknown>)!) {
      expect(() => parseMessage(entry)).toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// 7. Retired v8 evidence: frozen bytes, negative oracle
// ---------------------------------------------------------------------------

const V8_ENVELOPES = readGolden('v8.envelopes.ndjson');
const V8_HTTP = readGolden('v8.http.ndjson');
const V8_REGISTRY = readGolden('v8.releases.json');
const v8Registry = JSON.parse(V8_REGISTRY) as { readonly releases: readonly ReleaseEntry[] };

describe('compat v8: frozen evidence rejected by v9', () => {
  it('the v8 corpora and release registry are byte-identical to the retired evidence', () => {
    expect(sha256(V8_ENVELOPES)).toBe('d10419f93fe1e5cef4febb6c3831a79a2576e8632d9b297c7edde1e825c9c7dc');
    expect(sha256(V8_HTTP)).toBe('e43b3c5705492a74b721aa9e3a6b4df2f49550fe78af745dee8fd9feed86357b');
    expect(sha256(V8_REGISTRY)).toBe('67c9b75c45a0535fd49537676246e79c9abbe9610d0cba8b64c0b7d992da76b5');
  });

  it.each(corpusOf(ndjsonLines(V8_ENVELOPES)))('rejects v8 line $index ($type)', line => {
    expectVersionRejected(() => decodeEnvelope(line.raw), `v8 line ${line.index + 1} (${line.type})`);
  });

  it.each(httpCorpusOf(ndjsonLines(V8_HTTP)).filter(carriesEnvelopes))('rejects v8 envelopes in $surface $index', line => {
    const decoded = httpSchema(currentModule, line.surface).parse(JSON.parse(line.body));
    for (const entry of undecodedEntries(line, decoded)!) {
      expectVersionRejected(() => parseMessage(entry));
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Wire v9 corpus and the initial v9 baseline
// ---------------------------------------------------------------------------

const v9Lines = ndjsonLines(readGolden('v9.envelopes.ndjson'));
/** Lines with a version 1 sealed content are release evidence; version 2 replaced it within the major. */
const carriesRetiredContent = (line: CorpusLine) => (line.payload.sealed as { v?: unknown } | undefined)?.v === 1;
const v9AllLines = corpusOf(v9Lines);


const v9HttpText = readGolden('v9.http.ndjson');
const v9HttpLines = ndjsonLines(v9HttpText);

const v9Registry = JSON.parse(readGolden('v9.releases.json')) as { readonly releases: readonly ReleaseEntry[] };

describe('compat v9 registry', () => {
  it('preserves the initial v9 envelope and HTTP baseline', () => {
    expect(prefixHash(v9Lines, 538)).toEqual({
      lines: 538, sha256: '83a329213c31351532e26e6863239db2a854dbf832db1ae257c0da60b697135e',
    });
    expect(prefixHash(v9HttpLines, 44)).toEqual({
      lines: 44, sha256: '8a7234d32cac8a7df0ea9984933329ded6e1168a4ca73d0fc682769932fffe2d',
    });
  });

  it('the v9 registry has releases only, and no floor until a v9 release is supported', () => {
    expect(Object.keys(v9Registry)).toEqual(['releases']);
    expect(Array.isArray(v9Registry.releases)).toBe(true);
    expect(v9Registry.releases.map((entry) => entry.version).filter((version) =>
      V2_RELEASES.some((v2) => v2.version === version) || v3Registry.releases.some((v3) => v3.version === version)
      || v4Registry.releases.some((v4) => v4.version === version) || v5Registry.releases.some((v5) => v5.version === version)
      || v6Registry.releases.some((v6) => v6.version === version) || v7Registry.releases.some((v7) => v7.version === version)
      || v8Registry.releases.some((v8) => v8.version === version)),
    'a retired wire release is never v9 evidence').toEqual([]);
  });

  it('registered v9 releases are stable, ascending, pin both corpora, and their prefixes are unchanged', () => {
    let previous: ReleaseEntry | undefined;
    for (const entry of v9Registry.releases) {
      expect(entry.version, 'prereleases are not registered').toMatch(/^\d+\.\d+\.\d+$/);
      if (previous !== undefined) {
        expect(compareVersions(previous.version, entry.version)).toBeLessThan(0);
        expect(entry.envelopes.lines).toBeGreaterThanOrEqual(previous.envelopes.lines);
        expect(entry.http!.lines).toBeGreaterThanOrEqual(previous.http!.lines);
      }
      expect(entry.http, `HTTP prefix required for ${entry.version}`).toBeDefined();
      expect(prefixHash(v9Lines, entry.envelopes.lines), `v9 envelope lines shipped with ${entry.version} are append-only`).toEqual(entry.envelopes);
      expect(prefixHash(v9HttpLines, entry.http!.lines), `v9 HTTP lines shipped with ${entry.version} are append-only`).toEqual(entry.http);
      previous = entry;
    }
  });

  it('the current stable package version is registered in v9, unless the manifest still names a v8 release', () => {
    const version = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
    if (!/^\d+\.\d+\.\d+$/.test(version)) return;
    // Feature PRs leave the manifest at the current train; v9 bytes have not
    // been released while it still names a v8 release.
    if (v8Registry.releases.some((entry) => entry.version === version)) return;
    expect(
      v9Registry.releases.find((entry) => entry.version === version),
      `@byok-sdk/protocol ${version} is not in golden/v9.releases.json. Append this entry: ${JSON.stringify({
        version, envelopes: prefixHash(v9Lines, v9Lines.length), http: prefixHash(v9HttpLines, v9HttpLines.length),
      })}`,
    ).toBeDefined();
  });
});

describe('retired wire v9', () => {
  it.each(v9AllLines)('refuses v9 envelope $index', line => {
    expectVersionRejected(() => decodeEnvelope(line.raw), 'v9');
  });
});

const v10Lines = ndjsonLines(readGolden('v10.envelopes.ndjson'));
const v10AllLines = corpusOf(v10Lines);
const v10Retired = v10AllLines.filter(carriesRetiredContent);
const v10Corpus = v10AllLines.filter((line) => !carriesRetiredContent(line));
const v10HttpText = readGolden('v10.http.ndjson');
const v10HttpLines = ndjsonLines(v10HttpText);
const v10HttpCorpus = httpCorpusOf(v10HttpLines);
const v10Registry = JSON.parse(readGolden('v10.releases.json')) as { readonly releases: readonly ReleaseEntry[] };

describe('compat v10 registry', () => {
  it('preserves the initial v10 envelope and HTTP baseline', () => {
    expect(prefixHash(v10Lines, 772)).toEqual({
      lines: 772, sha256: 'f51a86d75d3ae6081cad98481b89064aeb71a21958999fb88c4fc7417b7b6b04',
    });
    expect(prefixHash(v10HttpLines, 119)).toEqual({
      lines: 119, sha256: '59dc28dce93910e30ca16bc2716200d21c2d7240f14653a159da825bb15e79f1',
    });
  });

  it('the v10 registry has releases only, and no floor until a v10 release is supported', () => {
    expect(Object.keys(v10Registry)).toEqual(['releases']);
    expect(Array.isArray(v10Registry.releases)).toBe(true);
    expect(v10Registry.releases.map((entry) => entry.version).filter((version) =>
      V2_RELEASES.some((v2) => v2.version === version) || v3Registry.releases.some((v3) => v3.version === version)
      || v4Registry.releases.some((v4) => v4.version === version) || v5Registry.releases.some((v5) => v5.version === version)
      || v6Registry.releases.some((v6) => v6.version === version) || v7Registry.releases.some((v7) => v7.version === version)
      || v9Registry.releases.some((v8) => v8.version === version)),
    'a retired wire release is never v10 evidence').toEqual([]);
  });

  it('registered v10 releases are stable, ascending, pin both corpora, and their prefixes are unchanged', () => {
    let previous: ReleaseEntry | undefined;
    for (const entry of v10Registry.releases) {
      expect(entry.version, 'prereleases are not registered').toMatch(/^\d+\.\d+\.\d+$/);
      if (previous !== undefined) {
        expect(compareVersions(previous.version, entry.version)).toBeLessThan(0);
        expect(entry.envelopes.lines).toBeGreaterThanOrEqual(previous.envelopes.lines);
        expect(entry.http!.lines).toBeGreaterThanOrEqual(previous.http!.lines);
      }
      expect(entry.http, `HTTP prefix required for ${entry.version}`).toBeDefined();
      expect(prefixHash(v10Lines, entry.envelopes.lines), `v10 envelope lines shipped with ${entry.version} are append-only`).toEqual(entry.envelopes);
      expect(prefixHash(v10HttpLines, entry.http!.lines), `v10 HTTP lines shipped with ${entry.version} are append-only`).toEqual(entry.http);
      previous = entry;
    }
  });

  it('the current stable package version is registered in v10, unless the manifest still names a v9 release', () => {
    const version = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
    if (!/^\d+\.\d+\.\d+$/.test(version)) return;
    // Feature PRs leave the manifest at the current train; v10 bytes have not
    // been released while it still names a v9 release.
    if (v9Registry.releases.some((entry) => entry.version === version)) return;
    expect(
      v10Registry.releases.find((entry) => entry.version === version),
      `@byok-sdk/protocol ${version} is not in golden/v10.releases.json. Append this entry: ${JSON.stringify({
        version, envelopes: prefixHash(v10Lines, v10Lines.length), http: prefixHash(v10HttpLines, v10HttpLines.length),
      })}`,
    ).toBeDefined();
  });
});

describe('compat v10: the current decoder reads every v10 corpus line exactly', () => {
  it.each(v10Corpus.map((line) => [line.index + 1, line.type, line] as const))(
    'v10 line %i (%s) decodes, round-trips and deep-equals the committed JSON',
    (_n, _type, line) => {
      const decoded = decodeEnvelope(line.raw);
      expect(decoded.v).toBe(10);
      expect(decodeEnvelope(encodeEnvelope(decoded))).toEqual(decoded);
      expect(decoded, 'the current decoder dropped or changed a committed field').toEqual(JSON.parse(line.raw));
    },
  );

  it.each(v10Retired.map((line) => [line.index + 1, line.type, line] as const))(
    'v10 line %i (%s) carries a version 1 sealed content and is refused on its version',
    (_n, _type, line) => {
      const error = errorOf(() => decodeEnvelope(line.raw));
      expect(error).toBeInstanceOf(PayloadError);
      expect((error as PayloadError).path).toBe('sealed.v');
    },
  );

  it('every sealed type with a version 1 line has a version 2 line', () => {
    const readable = new Set(v10Corpus.filter((line) => line.payload.sealed !== undefined).map((line) => line.type));
    expect([...new Set(v10Retired.map((line) => line.type))].filter((type) => !readable.has(type))).toEqual([]);
  });

  it('reads each Agent-memory start refusal of the corpus as its own class (#1843)', () => {
    for (const refusal of AGENT_MEMORY_START_REFUSALS) {
      const line = v10Corpus.find((candidate) => candidate.type === 'task.fail' && (candidate.payload.failure as { class?: string } | undefined)?.class === refusal);
      expect(line, refusal).toBeDefined();
      const decoded = decodeEnvelope(line!.raw) as Extract<ReturnType<typeof decodeEnvelope>, { type: 'task.fail' }>;
      expect(readTaskFailure(decoded.payload.failure!)).toEqual({ class: refusal });
    }
  });

  it('every approval request and decision names its approval', () => {
    for (const type of ['task.await_approval', 'task.approve', 'task.reject'] as const) {
      const lines = v10Corpus.filter((line) => line.type === type);
      expect(lines.length, type).toBeGreaterThan(0);
      for (const line of lines) expect(typeof line.payload.approvalId, `${type} line ${line.index + 1}`).toBe('string');
      expect(MESSAGE_PAYLOAD_SCHEMAS[type].safeParse({ summary: 'x', reason: 'x' }).success, `${type} without approvalId`).toBe(false);
    }
  });
});

/** The values at a `a[].b.c` field path; `[]` steps into every array element. */
function fieldValues(root: unknown, field: string): unknown[] {
  return field.split('.').reduce<unknown[]>((parents, segment) => parents.flatMap(parent => {
    if (parent === null || typeof parent !== 'object') return [];
    const array = segment.endsWith('[]');
    const value = (parent as Record<string, unknown>)[array ? segment.slice(0, -2) : segment];
    return array ? (Array.isArray(value) ? value : []) : [value];
  }), [root]);
}

function carries(line: Pick<CorpusLine, 'type' | 'payload'>, entry: WireAddition): boolean {
  if (line.type !== entry.surface) return false;
  if (entry.when !== undefined && !fieldValues(line.payload, entry.when.field).includes(entry.when.value)) return false;
  if (entry.field === undefined) return true;
  const value = fieldValues(line.payload, entry.field).find(value => value !== undefined);
  if (value === undefined) return false;
  if (entry.arrayLengthGreaterThan !== undefined) {
    return Array.isArray(value) && value.length > entry.arrayLengthGreaterThan;
  }
  return entry.value === undefined || (Array.isArray(value) ? value.includes(entry.value) : value === entry.value);
}

/** The four Agent offer lanes of `task.offer`, by payload. */
const OFFER_LANE = {
  resume: (payload: Record<string, unknown>) => (payload.session as { mode: string }).mode === 'resume' && payload.egressPolicy === undefined,
  'resume with egress': (payload: Record<string, unknown>) => (payload.session as { mode: string }).mode === 'resume' && payload.egressPolicy !== undefined,
  fresh: (payload: Record<string, unknown>) => (payload.session as { mode: string }).mode === 'fresh' && payload.preparation === undefined,
  prepared: (payload: Record<string, unknown>) => payload.preparation !== undefined,
} as const;
const OFFER_LANES = Object.keys(OFFER_LANE) as (keyof typeof OFFER_LANE)[];

/** Whether a corpus prepared offer still parses with `agentMemory` replaced. */
function preparedWithMemory(agentMemory: string): boolean {
  const prepared = v10Corpus.find((line) => line.type === 'task.offer' && OFFER_LANE.prepared(line.payload))!;
  expect(MESSAGE_PAYLOAD_SCHEMAS['task.offer'].safeParse(prepared.payload).success).toBe(true);
  return MESSAGE_PAYLOAD_SCHEMAS['task.offer'].safeParse({ ...prepared.payload, agentMemory }).success;
}

describe('compat v10: corpus coverage and WIRE_ADDITIONS', () => {
  it('gates no daemon-to-server surface: every v10 server reads them all', () => {
    expect(WIRE_ADDITIONS.filter(entry => !isServerToDaemonType(entry.surface))).toEqual([]);
    expect(requiredReceiverCapabilities('task.steer_refused', { steerMessageId: '00000000-0000-4000-8000-000000000007', reason: 'task_not_active' })).toEqual([]);
    expect(requiredReceiverCapabilities('agent.message.draft', {})).toEqual([]);
    expect(requiredReceiverCapabilities('task.fail', { failure: { class: 'quota', scope: 'model' } })).toEqual([]);
    expect(requiredReceiverCapabilities('task.decline', { code: 'native_sessions_unsupported' })).toEqual([]);
  });

  it('every message type appears in the v10 corpus', () => {
    const seen = new Set(v10Corpus.map((line) => line.type));
    expect(MESSAGE_TYPES.filter((type) => !seen.has(type))).toEqual([]);
  });

  it('every Agent offer lane carrying terminalProjection has a result-document line with a schema, and a task.complete carries a document', () => {
    for (const lane of OFFER_LANES) {
      expect(v10Corpus.some((line) => {
        const projection = line.payload.terminalProjection as { mode?: string; schema?: unknown } | undefined;
        return line.type === 'task.offer' && OFFER_LANE[lane](line.payload) && projection?.mode === 'result-document' && projection.schema !== undefined;
      }), `${lane} result-document line`).toBe(true);
    }
    expect(v10Corpus.some((line) => line.type === 'task.complete' && line.payload.document !== undefined)).toBe(true);
  });

  it('every entry names a current message type and a device capability', () => {
    for (const entry of WIRE_ADDITIONS) {
      expect(MESSAGE_TYPES).toContain(entry.surface);
      expect(CAPABILITY_FLAGS).toContain(entry.capability);
    }
  });

  it('every task.steer_refused line carries the envelope id its refused steer derives (#2009)', async () => {
    const refusals = v10Corpus.filter((line) => line.type === 'task.steer_refused');
    expect(refusals.length).toBeGreaterThan(0);
    for (const line of refusals) {
      expect((JSON.parse(line.raw) as { id: string }).id, `line ${line.index + 1}`).toBe(await steerRefusalEnvelopeId(line.payload.steerMessageId as string));
    }
  });

  it('declines agentMemoryCommit on a memory-reader offer by the selection rule, not the decoder (#1440, #1757)', () => {
    const line = v10Corpus.find((candidate) => candidate.type === 'task.offer' && candidate.payload.agentMemoryCommit !== undefined)!;
    expect(MESSAGE_PAYLOAD_SCHEMAS['task.offer'].safeParse(line.payload).success).toBe(true);
    const reader = { ...line.payload, homeAccess: 'memory-reader' };
    expect(MESSAGE_PAYLOAD_SCHEMAS['task.offer'].safeParse(reader).success).toBe(true);
    expect(offerSelectionViolation(reader as never)?.rule).toBe('agent_memory_selection_invalid');
  });

  it('every entry is exercised by a v10 corpus line', () => {
    const unused = WIRE_ADDITIONS.filter((entry) => !v10Corpus.some((line) => carries(line, entry))).map(
      (entry) => `${entry.surface}${entry.field === undefined ? '' : `.${entry.field}`}${entry.value === undefined ? '' : `=${entry.value}`}`,
    );
    expect(unused, 'append a v10 corpus line that carries each of these (golden/v10.envelopes.ndjson is append-only)').toEqual([]);
  });

  it.each(['task.offer', 'agent.input.preparation'] as const)('gates 17 toolsets on %s while keeping 16 compatible', (type) => {
    const extended = v10Corpus.find((line) => line.type === type
      && requiredReceiverCapabilities(type, line.payload).includes(EXTENDED_TOOLSET_SELECTION_CAPABILITY))!;
    const requiredToolsets = (extended.payload.requiredToolsets as string[]).slice(0, 16);
    const legacy = { ...JSON.parse(extended.raw), payload: { ...extended.payload, requiredToolsets } };

    expect(requiredReceiverCapabilities(type, extended.payload)).toContain(EXTENDED_TOOLSET_SELECTION_CAPABILITY);
    expect(requiredReceiverCapabilities(type, legacy.payload)).not.toContain(EXTENDED_TOOLSET_SELECTION_CAPABILITY);
    expect(parseMessage(legacy)).toEqual(legacy);
    expect(decodeEnvelope(extended.raw)).toEqual(JSON.parse(extended.raw));
  });

  it('gates the per-task agentMemory selection on every offer that carries it (#614)', () => {
    for (const agentMemory of ['none', 'read', 'read-write'] as const) {
      expect(requiredReceiverCapabilities('task.offer', { agentMemory }), agentMemory).toContain('agent-memory-selection');
    }
    expect(requiredReceiverCapabilities('task.offer', {})).not.toContain('agent-memory-selection');
    // Since v4 there is one offer type, so a prepared offer's required selection takes the same gate. A daemon
    // advertises agent-memory-selection with agent-home-contract, so admission does not change.
    const prepared = v10Corpus.find((line) => line.type === 'task.offer' && OFFER_LANE.prepared(line.payload))!;
    expect(requiredReceiverCapabilities('task.offer', prepared.payload)).toContain('agent-memory-selection');
  });

  it('gates agentMemory read-if-admitted on its own flag, on the ordinary Agent offers only (#815)', () => {
    expect(requiredReceiverCapabilities('task.offer', { agentMemory: 'read-if-admitted' }))
      .toEqual(expect.arrayContaining(['agent-memory-selection', 'agent-memory-read-if-admitted']));
    for (const agentMemory of ['none', 'read', 'read-write'] as const) {
      expect(requiredReceiverCapabilities('task.offer', { agentMemory }), agentMemory).not.toContain('agent-memory-read-if-admitted');
    }
    expect(AgentMemorySelectionSchema.options).toEqual(['none', 'read', 'read-write', 'read-if-admitted', 'read-write-if-admitted']);
    // The prepared offer keeps the three prepared modes.
    expect(preparedWithMemory('read-if-admitted')).toBe(false);
  });

  it('gates agentMemory read-write-if-admitted on its own flag, on the plain and sealed ordinary Agent offers only (#833)', () => {
    const sealing = v10Corpus.find((line) => line.type === 'task.offer' && line.payload.sealing !== undefined)!.payload.sealing;
    for (const extra of [{}, { sealing }]) {
      const required = requiredReceiverCapabilities('task.offer', { ...extra, agentMemory: 'read-write-if-admitted' });
      expect(required).toEqual(expect.arrayContaining(['agent-memory-selection', 'agent-memory-read-write-if-admitted']));
      expect(required).not.toContain('agent-memory-read-if-admitted');
      for (const agentMemory of ['none', 'read', 'read-write', 'read-if-admitted'] as const) {
        expect(requiredReceiverCapabilities('task.offer', { ...extra, agentMemory }), agentMemory).not.toContain('agent-memory-read-write-if-admitted');
      }
    }
    // The prepared offer keeps the three prepared modes.
    expect(preparedWithMemory('read-write-if-admitted')).toBe(false);
  });

  it('residentMemoryOverLimit is baseline on every terminal type; the schema does not compare byteCount with the limit (#1439)', () => {
    const residentMemoryOverLimit = { byteCount: 12288 };
    for (const type of ['task.complete', 'task.fail', 'task.cancelled'] as const) {
      expect(requiredReceiverCapabilities(type, { residentMemoryOverLimit }), type).toEqual([]);
    }
    const schema = TerminalResidentMemoryOverLimitSchema;
    expect(schema.safeParse({ byteCount: 0 }).success).toBe(true);
    for (const bad of [{}, { byteCount: -1 }, { byteCount: 1.5 }, { byteCount: 12288, path: 'MEMORY.md' }]) {
      expect(schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('requiredReceiverCapabilities derives field and value gates from the table; document and the optional discovery fields need none', () => {
    expect(requiredReceiverCapabilities('task.offer', { homeAccess: 'memory-reader' })).toEqual([
      'agent-home-contract',
      'agent-home-readers',
    ]);
    expect(requiredReceiverCapabilities('task.offer', {})).toEqual(['agent-home-contract']);
    expect(requiredReceiverCapabilities('agent.content.read', { surface: 'transcript' })).toContain('agent-content-transcript-read');
    expect(requiredReceiverCapabilities('agent.content.read', { surface: 'transcript' })).not.toContain('agent-content-workspace-read');
    expect(requiredReceiverCapabilities('task.progress', {})).toEqual([]);
    expect(requiredReceiverCapabilities('task.progress', { events: [
      { type: 'tool_use', tool: 'mcp__server__tool', mcp: { server: 'server', tool: 'tool' } },
      { type: 'tool_result', tool: 'mcp__server__tool', mcp: { server: 'server', tool: 'tool' } },
    ] })).toEqual([]);
    expect(requiredReceiverCapabilities('task.complete', { document: {}, finalMessage: 'x' })).toEqual([]);
    expect(requiredReceiverCapabilities('task.decline', { code: 'agent_home_writer_busy' })).toEqual([]);
  });
});

function assertBatchCounts(line: HttpCorpusLine, decoded: Record<string, unknown>): void {
  if (line.surface !== 'MessagesSendResponse') return;
  expect((decoded.accepted as number) + (decoded.rejected === undefined ? 0 : decoded.rejected as number),
    'accepted + rejected must account for the entire submitted batch').toBe(line.batchLength);
  const outcomes = decoded.outcomes as readonly { readonly outcome: string }[];
  // Outcomes are required and must agree with the authoritative counts.
  expect(outcomes.length, 'outcomes must correlate every submitted envelope').toBe(line.batchLength);
  expect(outcomes.filter((entry) => entry.outcome !== 'rejected').length,
    'accepted counts accepted and duplicate outcomes').toBe(decoded.accepted);
  expect(outcomes.filter((entry) => entry.outcome === 'rejected').length,
    'rejected counts rejected outcomes').toBe(decoded.rejected ?? 0);
}

function assertCurrentHttp(line: HttpCorpusLine): void {
  const decoded = httpSchema(currentModule, line.surface).parse(JSON.parse(line.body));
  expect(decoded, 'the current HTTP decoder dropped or changed the independently committed value').toEqual(line.value);
  for (const entry of undecodedEntries(line, decoded) ?? []) {
    if ((entry as { v: number }).v !== VERSION) {
      // The frame carries an entry of another major; the entry alone is refused at the version boundary.
      expect(line.surface).toBe('MessagesSendRequest');
      expectVersionRejected(() => parseMessage(entry));
      continue;
    }
    expect(parseMessage(entry), 'the current envelope decoder dropped or changed a committed page entry').toEqual(entry);
  }
  assertBatchCounts(line, decoded);
}

describe('compat v10: HTTP corpus', () => {
  it('covers all fifteen scoped HTTP route schemas with owned bodies and independent expected values', () => {
    const surfaces: readonly HttpSurface[] = ['ChallengeRequest', 'ChallengeResponse', 'TokenRequest', 'TokenResponse',
      'PairRequest', 'PairResponse', 'EventsPollQuery', 'EventsPollResponse', 'MessagesSendRequest', 'MessagesSendResponse',
      'PresencePublishRequest', 'PairSupersededResponse', 'PairingCodeInvalidResponse',
      'InputPreparationCompletionRequest', 'InputPreparationReadback'];
    expect([...new Set(v10HttpCorpus.map((line) => line.surface))].sort()).toEqual([...surfaces].sort());
    expect(v10HttpText.endsWith('\n'), 'literal corpus lines must be newline terminated').toBe(true);
    for (const line of v10HttpCorpus) {
      expect(typeof line.body).toBe('string');
      expect(JSON.parse(line.body)).toEqual(line.value);
      if (line.surface === 'MessagesSendResponse') {
        expect(Number.isSafeInteger(line.batchLength)).toBe(true);
        expect(line.batchLength).toBeGreaterThanOrEqual(0);
      } else expect(line.batchLength).toBeUndefined();
    }
  });

  it.each(v10HttpCorpus.map((line) => [line.index + 1, line.surface, line] as const))(
    'v10 HTTP line %i (%s) deep-equals its independent expected value and accounts for its batch',
    (_index, _surface, line) => assertCurrentHttp(line),
  );

  it('pins the generator\'s pairing digest to pairDeviceDigest', async () => {
    const request = v10HttpCorpus.find((entry) => entry.surface === 'PairRequest' && entry.value.expectedDeviceDigest !== null)!;
    expect(request.value.expectedDeviceDigest).toBe(await pairDeviceDigest({
      tenantId: 'tenant-golden',
      productId: 'acme-agent',
      deviceId: 'dev_00000000-0000-4000-8000-000000002045',
    }));
  });

  it('detects a changed literal body independently of the expected value', () => {
    const line = v10HttpCorpus.find((entry) => entry.surface === 'ChallengeResponse')!;
    expect(() => assertCurrentHttp({ ...line, body: JSON.stringify({ nonce: 'changed-nonce' }) })).toThrow('independently committed');
  });

  it('rejects unaccounted batch members', () => {
    const line = v10HttpCorpus.find((entry) => entry.surface === 'MessagesSendResponse' && entry.batchLength === 2)!;
    expect(() => assertCurrentHttp({ ...line, batchLength: 3 })).toThrow('entire submitted batch');
  });
});

// ---------------------------------------------------------------------------
// 9. Published rejection oracle: a published v8 decoder cannot read v10 bytes
// ---------------------------------------------------------------------------

describe('compat: published 0.48.0 (byok-protocol-previous) is the v10 rejection oracle', () => {
  it('the alias pins a registered v8 release and never enters the v10 registry', () => {
    const version = packageVersion('byok-protocol-previous');
    expect(version).toBe('0.48.0');
    expect(v8Registry.releases.some((entry) => entry.version === version)).toBe(true);
    expect(v10Registry.releases.some((entry) => entry.version === version)).toBe(false);
    expect(previousRelease.PROTOCOL_VERSION).toBe(8);
  });

  it.each(v10Corpus.map((line) => [line.index + 1, line.type, line] as const))(
    'rejects v10 line %i (%s)',
    (_n, _type, line) => {
      if ((previousRelease.MESSAGE_TYPES as readonly string[]).includes(line.type)) {
        expect(() => previousRelease.decodeEnvelope(line.raw)).toThrow(previousRelease.EnvelopeValidationError);
      } else {
        // A type added after 0.48.0 is unknown to it before its version is read.
        expect(() => previousRelease.decodeEnvelope(line.raw)).toThrow(previousRelease.UnknownMessageTypeError);
      }
    },
  );

  it('rejects a v10 conn.hello: a v8 server cannot admit a v10 daemon', () => {
    const hello = createEnvelope('conn.hello', {
      protocolVersions: [VERSION],
      harnesses: [],
      capabilities: [],
      deviceId: 'device-v10',
      productId: 'acme-agent',
    });
    expect(hello.v).toBe(10);
    expect(() => previousRelease.decodeEnvelope(encodeEnvelope(hello))).toThrow(previousRelease.EnvelopeValidationError);
  });

  it.each(v10HttpCorpus.filter(carriesEnvelopes).map((line) => [line.index + 1, line.surface, line] as const))(
    'rejects v10 HTTP line %i (%s), which carries v10 envelopes',
    (_n, surface, line) => {
      const decoded = httpSchema(previousRelease, surface).safeParse(JSON.parse(line.body));
      if (!decoded.success) return;
      const entries = undecodedEntries(line, decoded.data as Record<string, unknown>);
      expect(entries, `${surface} decoded v10 envelopes in its body schema`).toBeDefined();
      for (const entry of entries!) expect(() => previousRelease.parseMessage(entry)).toThrow();
    },
  );

  it('reads the frozen cross-version refusal of a lone hello as a refused handshake', () => {
    const line = v10HttpCorpus.find((entry) => entry.surface === 'MessagesSendResponse'
      && (entry.value.outcomes as readonly { reason?: string }[]).some((outcome) => outcome.reason === 'protocol_version_unsupported'))!;
    expect(line.value).toEqual({ accepted: 0, rejected: 1, outcomes: [{ id: expect.any(String), outcome: 'rejected', reason: 'protocol_version_unsupported' }] });
    expect(previousRelease.MessagesSendResponseSchema.parse(JSON.parse(line.body))).toEqual(line.value);
  });
});
// ---------------------------------------------------------------------------
// Corpus completeness: every recursive path and every enum/literal value
// ---------------------------------------------------------------------------

/**
 * Paths are derived from the real current schemas (`z.toJSONSchema`, input
 * mode), never hand-maintained. Segments: `.key` for a property, `[]` for array
 * items, `.*` for record values, `|i` for union branch `i` (anyOf/oneOf), and
 * `#name` for a shared/recursive definition, which is enumerated once and
 * covered by every value that reaches it. `path=<json>` is an enum or literal
 * value. A value counts toward the first union branch that structurally
 * accepts it (types, literals, required keys, patterns and bounds; refinements
 * are not representable), mirroring zod's ordered union decoding.
 */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function jsonSchema(schema: unknown): Json {
  return z.toJSONSchema(schema as z.ZodType, { io: 'input', unrepresentable: 'any' }) as Json;
}

interface SchemaCoverage {
  readonly paths: Set<string>;
  readonly values: Set<string>;
}

type SchemaNode = { [key: string]: Json };

function schemaNode(node: Json | undefined): SchemaNode | undefined {
  return node !== null && typeof node === 'object' && !Array.isArray(node) ? node : undefined;
}

function definition(root: SchemaNode, ref: Json): { name: string; node: SchemaNode } {
  const match = typeof ref === 'string' ? /^#\/\$defs\/(.+)$/.exec(ref) : null;
  const node = match === null ? undefined : schemaNode(schemaNode(root.$defs)?.[match[1]!]);
  if (match === null || node === undefined) throw new Error(`unresolvable $ref ${JSON.stringify(ref)}`);
  return { name: match[1]!, node };
}

function recordValues(node: SchemaNode): SchemaNode | undefined {
  const values = schemaNode(node.additionalProperties);
  if (values === undefined) return undefined;
  return 'propertyNames' in node || Object.keys(values).length > 0 ? values : undefined;
}

function branches(node: SchemaNode): readonly SchemaNode[] {
  return [...(Array.isArray(node.anyOf) ? node.anyOf : []), ...(Array.isArray(node.oneOf) ? node.oneOf : [])]
    .map((branch) => schemaNode(branch)!);
}

function literalValues(node: SchemaNode): readonly Json[] | undefined {
  return 'const' in node ? [node.const!] : Array.isArray(node.enum) ? node.enum : undefined;
}

/** Zod's discriminated unions have a required, disjoint literal in each pair of branches. */
function hasDisjointDiscriminator(left: SchemaNode, right: SchemaNode): boolean {
  const rightRequired = Array.isArray(right.required) ? right.required : [];
  const leftProperties = schemaNode(left.properties);
  const rightProperties = schemaNode(right.properties);
  return Array.isArray(left.required) && left.required.some((key) => {
    if (typeof key !== 'string' || !rightRequired.includes(key)) return false;
    const leftValues = literalValues(schemaNode(leftProperties?.[key]) ?? {});
    const rightValues = literalValues(schemaNode(rightProperties?.[key]) ?? {});
    return leftValues !== undefined && rightValues !== undefined
      && leftValues.every((value) => !rightValues.some((other) => isDeepStrictEqual(value, other)));
  });
}

const COMPARED_SCHEMA_KEYS = new Set([
  '$schema', '$defs', '$ref', 'title', 'description', 'default', 'examples',
  'properties', 'required', 'type', 'const', 'enum', 'anyOf', 'oneOf', 'allOf',
  'items', 'additionalProperties', 'propertyNames', 'minimum', 'exclusiveMinimum',
  'minLength', 'minItems', 'minProperties', 'maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties',
]);

/** Conservative structural inclusion for the emitted wire schemas. */
function schemaAcceptsReleased(released: SchemaNode, current: SchemaNode, oldRoot = released, newRoot = current, seen = new Set<string>()): boolean {
  const acceptsReleased = (old: SchemaNode, next: SchemaNode) => schemaAcceptsReleased(old, next, oldRoot, newRoot, seen);
  if (current.$ref !== undefined) {
    if (typeof released.$ref !== 'string' || typeof current.$ref !== 'string') return false;
    const pair = JSON.stringify([released.$ref, current.$ref]);
    if (!seen.has(pair) && !schemaAcceptsReleased(
      definition(oldRoot, released.$ref).node, definition(newRoot, current.$ref).node, oldRoot, newRoot, new Set([...seen, pair]),
    )) return false;
  }
  const oldBranches = branches(released);
  const newBranches = branches(current);
  if (newBranches.length && (!oldBranches.length || !oldBranches.every((old) => newBranches.some((next) =>
    acceptsReleased(old, next) && (current.oneOf === undefined || newBranches.every((other) => other === next || hasDisjointDiscriminator(old, other))),
  )))) return false;

  const oldParts = Array.isArray(released.allOf) ? released.allOf : [];
  if (Array.isArray(current.allOf) && !current.allOf.every((part) =>
    oldParts.some((old) => acceptsReleased(schemaNode(old)!, schemaNode(part)!)),
  )) return false;

  const oldProperties = schemaNode(released.properties) ?? {};
  const newProperties = schemaNode(current.properties) ?? {};
  for (const [key, value] of Object.entries(oldProperties)) {
    const next = schemaNode(newProperties[key]);
    if (!next || !acceptsReleased(schemaNode(value)!, next)) return false;
  }
  const oldRequired = Array.isArray(released.required) ? released.required : [];
  if (Array.isArray(current.required) && !current.required.every((key) => oldRequired.includes(key))) return false;
  const oldValues = literalValues(released);
  const newValues = literalValues(current);
  if (newValues && !oldValues?.every((value) => newValues.some((candidate) => isDeepStrictEqual(value, candidate)))) return false;
  const oldTypes = Array.isArray(released.type) ? released.type : [released.type];
  const newTypes: readonly (Json | undefined)[] = Array.isArray(current.type) ? current.type : [current.type];
  if (current.type !== undefined && !oldTypes.every((type) =>
    newTypes.includes(type) || (type === 'integer' && newTypes.includes('number')),
  )) return false;
  for (const key of ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties'] as const) {
    const next = current[key];
    const old = released[key];
    if (typeof next === 'number' && (typeof old !== 'number' || next > old)) return false;
  }
  for (const key of ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties'] as const) {
    const next = current[key];
    const old = released[key];
    if (typeof next === 'number' && (typeof old !== 'number' || next < old)) return false;
  }
  for (const key of ['items', 'additionalProperties', 'propertyNames'] as const) {
    if (current[key] === false && released[key] !== false) return false;
    const next = schemaNode(current[key]);
    const old = schemaNode(released[key]);
    if (next && released[key] !== false && (!old || !acceptsReleased(old, next))) return false;
  }
  return Object.entries(current).every(([key, value]) => COMPARED_SCHEMA_KEYS.has(key) || isDeepStrictEqual(value, released[key]));
}

it('the released schema comparison detects narrower constraints and ambiguous discriminators', () => {
  const shape = { type: 'object', properties: { mode: { enum: ['a', 'b'] } }, required: ['mode'] };
  const narrowings: SchemaNode[] = [
    { ...shape, properties: { mode: { const: 'a' } } },
    { ...shape, properties: { mode: { ...shape.properties.mode, pattern: '^a' } } },
    { ...shape, required: ['mode', 'extra'] },
    { ...shape, additionalProperties: false },
  ];
  for (const narrowed of narrowings) expect(schemaAcceptsReleased(shape, narrowed)).toBe(false);
  expect(schemaAcceptsReleased(shape, { ...shape, properties: { ...shape.properties, extra: { type: 'string' } } })).toBe(true);
  const nullable = { type: ['string', 'null'] };
  expect(schemaAcceptsReleased(nullable, { type: 'string' })).toBe(false);
  expect(schemaAcceptsReleased(nullable, { type: ['string', 'null', 'number'] })).toBe(true);

  const ref = { $ref: '#/$defs/value' };
  const original = { ...ref, $defs: { value: { type: 'array', items: { type: 'string' } } } };
  const narrowed = { ...ref, $defs: { value: { type: 'array', items: { type: 'string', minLength: 1 } } } };
  expect(schemaAcceptsReleased(original, narrowed)).toBe(false);

  const branch = (mode: string) => ({ ...shape, properties: { mode: { const: mode } } });
  const union = { oneOf: [branch('a'), branch('b')] };
  expect(schemaAcceptsReleased(union, { oneOf: [branch('a')] })).toBe(false);
  expect(schemaAcceptsReleased(union, { oneOf: [...union.oneOf, branch('a')] })).toBe(false);
  expect(schemaAcceptsReleased(union, { oneOf: [...union.oneOf, branch('c')] })).toBe(true);
});

function requiredCoverage(root: SchemaNode, prefix: string, exempt: (path: string) => boolean): SchemaCoverage {
  const required: SchemaCoverage = { paths: new Set(), values: new Set() };
  const visit = (node: SchemaNode, path: string): void => {
    // An exempt subtree is not enumerated, so neither are definitions only it reaches.
    if (exempt(path)) return;
    // A field that accepts no value (`z.never()`, for example a sealed member
    // on a plaintext type) cannot appear in a valid line, so it needs no line.
    if (Object.keys(node).length === 1 && JSON.stringify(node.not) === '{}') return;
    required.paths.add(path);
    if (node.$ref !== undefined) {
      const { name, node: target } = definition(root, node.$ref);
      const canonical = `${prefix}#${name}`;
      if (!required.paths.has(canonical)) visit(target, canonical);
    }
    for (const part of Array.isArray(node.allOf) ? node.allOf : []) visit(schemaNode(part)!, path);
    branches(node).forEach((branch, index) => visit(branch, `${path}|${index}`));
    if ('const' in node) required.values.add(`${path}=${JSON.stringify(node.const)}`);
    if (Array.isArray(node.enum)) for (const member of node.enum) required.values.add(`${path}=${JSON.stringify(member)}`);
    for (const [key, property] of Object.entries(schemaNode(node.properties) ?? {})) visit(schemaNode(property)!, `${path}.${key}`);
    const items = schemaNode(node.items);
    if (items !== undefined) visit(items, `${path}[]`);
    const values = recordValues(node);
    if (values !== undefined) visit(values, `${path}.*`);
  };
  visit(root, prefix);
  return required;
}

/** Structural acceptance, used only to attribute a value to union branches. */
function accepts(root: SchemaNode, node: SchemaNode, value: unknown): boolean {
  // A field that accepts no value marks the other branch, for example `sealed` on a plaintext branch.
  if (Object.keys(node).length === 1 && JSON.stringify(node.not) === '{}') return false;
  if (node.$ref !== undefined && !accepts(root, definition(root, node.$ref).node, value)) return false;
  if (Array.isArray(node.allOf) && !node.allOf.every((part) => accepts(root, schemaNode(part)!, value))) return false;
  const options = branches(node);
  if (options.length > 0 && !options.some((branch) => accepts(root, branch, value))) return false;
  if ('const' in node && JSON.stringify(node.const) !== JSON.stringify(value)) return false;
  if (Array.isArray(node.enum) && !node.enum.some((member) => JSON.stringify(member) === JSON.stringify(value))) return false;
  if (typeof node.type === 'string') {
    const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    const ok = node.type === 'integer' ? Number.isInteger(value) : node.type === 'number' ? typeof value === 'number' : node.type === kind;
    if (!ok) return false;
  }
  if (typeof value === 'string') {
    if (typeof node.pattern === 'string' && !new RegExp(node.pattern, 'u').test(value)) return false;
    if (typeof node.minLength === 'number' && [...value].length < node.minLength) return false;
    if (typeof node.maxLength === 'number' && [...value].length > node.maxLength) return false;
  }
  if (typeof value === 'number') {
    if (typeof node.minimum === 'number' && value < node.minimum) return false;
    if (typeof node.maximum === 'number' && value > node.maximum) return false;
    if (typeof node.exclusiveMinimum === 'number' && value <= node.exclusiveMinimum) return false;
    if (typeof node.exclusiveMaximum === 'number' && value >= node.exclusiveMaximum) return false;
  }
  if (Array.isArray(value)) {
    if (typeof node.minItems === 'number' && value.length < node.minItems) return false;
    if (typeof node.maxItems === 'number' && value.length > node.maxItems) return false;
    const items = schemaNode(node.items);
    if (items !== undefined && !value.every((item) => accepts(root, items, item))) return false;
  } else if (value !== null && typeof value === 'object') {
    const fields = value as Record<string, unknown>;
    if (Array.isArray(node.required) && !node.required.every((key) => typeof key === 'string' && key in fields)) return false;
    const properties = schemaNode(node.properties) ?? {};
    for (const [key, field] of Object.entries(fields)) {
      const property = schemaNode(properties[key]);
      if (property !== undefined) {
        if (!accepts(root, property, field)) return false;
      } else if (node.additionalProperties === false) {
        return false;
      } else {
        const values = schemaNode(node.additionalProperties);
        if (values !== undefined && !accepts(root, values, field)) return false;
      }
    }
  }
  return true;
}

function observedCoverage(root: SchemaNode, prefix: string, samples: readonly unknown[]): SchemaCoverage {
  const seen: SchemaCoverage = { paths: new Set(), values: new Set() };
  const visit = (node: SchemaNode, value: unknown, path: string): void => {
    seen.paths.add(path);
    if (node.$ref !== undefined) {
      const { name, node: target } = definition(root, node.$ref);
      visit(target, value, `${prefix}#${name}`);
    }
    for (const part of Array.isArray(node.allOf) ? node.allOf : []) visit(schemaNode(part)!, value, path);
    // zod tries union options in order, so a value exercises the first accepting branch.
    const options = branches(node);
    const chosen = options.findIndex((branch) => accepts(root, branch, value));
    if (chosen >= 0) visit(options[chosen]!, value, `${path}|${chosen}`);
    if (('const' in node || Array.isArray(node.enum)) && accepts(root, { ...node, anyOf: [], oneOf: [] }, value)) {
      seen.values.add(`${path}=${JSON.stringify(value)}`);
    }
    if (Array.isArray(value)) {
      const items = schemaNode(node.items);
      if (items !== undefined) for (const item of value) visit(items, item, `${path}[]`);
    } else if (value !== null && typeof value === 'object') {
      const properties = schemaNode(node.properties) ?? {};
      const values = recordValues(node);
      for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
        const property = schemaNode(properties[key]);
        if (property !== undefined) visit(property, field, `${path}.${key}`);
        else if (values !== undefined) visit(values, field, `${path}.*`);
      }
    }
  };
  for (const sample of samples) visit(root, sample, prefix);
  return seen;
}

/**
 * Subtrees no corpus line of this surface needs to carry. Each names the exact
 * required path whose descendants it exempts (the path itself stays required)
 * and why. The reason is enforced mechanically, not trusted: the test pins the
 * exact set of exempted paths, requires the JSON Schema node at each one (and
 * the definitions it resolves against) to deep-equal the `EnvelopeSchema`
 * derivation, and requires the envelope corpus to cover every payload path
 * and value (per message type) and every header path and value (the
 * `envelope-header` surface). An exemption that prunes nothing also fails.
 */
const COMPLETENESS_EXEMPTIONS: readonly { readonly below: string; readonly reason: string }[] = [];

const EXPECTED_EXEMPTION_PATHS: readonly string[] = [];

const HEADER_PREFIX = 'envelope-header';

/** Resolve a `.key` / `[]` path (the only segments exemptions use) inside a surface schema. */
function nodeAtPath(root: SchemaNode, relative: string): SchemaNode {
  let node = root;
  for (const segment of relative.match(/\.[^.[\]|#]+|\[\]/g) ?? []) {
    const next = segment === '[]' ? schemaNode(node.items) : schemaNode(schemaNode(node.properties)?.[segment.slice(1)]);
    if (next === undefined) throw new Error(`exemption path does not resolve at ${segment}`);
    node = next;
  }
  return node;
}

/** Exemptions whose stated reason ("the node is exactly EnvelopeSchema") does not hold. */
function exemptionMismatches(): string[] {
  const { $schema: _schema, $defs: envelopeDefs, ...envelopeNode } = jsonSchema(EnvelopeSchema) as SchemaNode;
  const problems: string[] = [];
  for (const entry of COMPLETENESS_EXEMPTIONS) {
    const match = /^http:([A-Za-z]+)(.*)$/.exec(entry.below);
    if (match === null || (match[2] ?? '') === '') {
      problems.push(`${entry.below}: not an http surface sub-path`);
      continue;
    }
    const root = schemaNode(jsonSchema(httpSchema(currentModule, match[1]! as HttpSurface)))!;
    let node: SchemaNode;
    try {
      node = nodeAtPath(root, match[2]!);
    } catch (error) {
      problems.push(`${entry.below}: ${(error as Error).message}`);
      continue;
    }
    if (JSON.stringify(node) !== JSON.stringify(envelopeNode)) problems.push(`${entry.below}: node differs from the EnvelopeSchema JSON Schema`);
    if (JSON.stringify(root.$defs) !== JSON.stringify(envelopeDefs)) problems.push(`${entry.below}: definitions differ from the EnvelopeSchema JSON Schema`);
  }
  return problems;
}

/**
 * The envelope header (every EnvelopeSchema field except `payload`, which is
 * covered per message type) as one object schema. Branch headers differ only
 * in `type` (merged into one enum) and in `task_id` requiredness/forbiddance
 * (a forbidden `task_id` can never be present, so it is not a path to carry).
 */
function envelopeHeaderRoot(): SchemaNode {
  const schema = schemaNode(jsonSchema(EnvelopeSchema))!;
  const properties: Record<string, Json[]> = {};
  for (const branch of branches(schema)) {
    for (const [key, property] of Object.entries(schemaNode(branch.properties) ?? {})) {
      if (key === 'payload' || JSON.stringify(property) === '{"not":{}}') continue;
      (properties[key] ??= []).push(property);
    }
  }
  const merged: Record<string, Json> = {};
  for (const [key, nodes] of Object.entries(properties)) {
    if (key === 'type') {
      merged[key] = { enum: nodes.map((node) => schemaNode(node)!.const!) };
      continue;
    }
    const distinct = [...new Map(nodes.map((node) => [JSON.stringify(node), node])).values()];
    merged[key] = distinct.length === 1 ? distinct[0]! : { anyOf: distinct };
  }
  return { type: 'object', properties: merged };
}

function isBelow(path: string, ancestor: string): boolean {
  return path.length > ancestor.length && path.startsWith(ancestor) && '.|[#'.includes(path[ancestor.length]!);
}

function completeness(): { missingPaths: string[]; missingValues: string[]; unusedExemptions: string[] } {
  const required: SchemaCoverage = { paths: new Set(), values: new Set() };
  const seen: SchemaCoverage = { paths: new Set(), values: new Set() };
  const used = new Set<number>();
  const exempt = (path: string): boolean => {
    const index = COMPLETENESS_EXEMPTIONS.findIndex((entry) => isBelow(path, entry.below));
    if (index >= 0) used.add(index);
    return index >= 0;
  };
  const merge = (into: SchemaCoverage, from: SchemaCoverage) => {
    for (const path of from.paths) into.paths.add(path);
    for (const value of from.values) into.values.add(value);
  };
  for (const type of MESSAGE_TYPES) {
    const root = schemaNode(jsonSchema(MESSAGE_PAYLOAD_SCHEMAS[type]))!;
    const prefix = `envelope:${type}`;
    merge(required, requiredCoverage(root, prefix, exempt));
    merge(seen, observedCoverage(root, prefix, v10Corpus.filter((line) => line.type === type).map((line) => line.payload)));
  }
  const header = envelopeHeaderRoot();
  merge(required, requiredCoverage(header, HEADER_PREFIX, () => false));
  merge(seen, observedCoverage(header, HEADER_PREFIX, v10Corpus.map((line) => {
    const { payload: _payload, ...fields } = JSON.parse(line.raw) as Record<string, unknown>;
    return fields;
  })));
  for (const surface of [...new Set(v10HttpCorpus.map((line) => line.surface))]) {
    const root = schemaNode(jsonSchema(httpSchema(currentModule, surface)))!;
    const prefix = `http:${surface}`;
    merge(required, requiredCoverage(root, prefix, exempt));
    merge(seen, observedCoverage(root, prefix, v10HttpCorpus.filter((line) => line.surface === surface).map((line) => JSON.parse(line.body) as unknown)));
  }
  return {
    missingPaths: [...required.paths].filter((path) => !seen.paths.has(path)).sort(),
    missingValues: [...required.values].filter((value) => !seen.values.has(value)).sort(),
    unusedExemptions: COMPLETENESS_EXEMPTIONS.filter((_, index) => !used.has(index)).map((entry) => entry.below),
  };
}

describe('compat: corpus completeness', () => {
  it('every recursive payload/header/body path and every enum or literal value appears in at least one corpus line', () => {
    const result = completeness();
    expect(COMPLETENESS_EXEMPTIONS.map((entry) => entry.below), 'the exempted subtrees are pinned; adding one needs a reviewed change here').toEqual(EXPECTED_EXEMPTION_PATHS);
    expect(exemptionMismatches(), 'an exempted node must be exactly the envelope schema the envelope corpus proves').toEqual([]);
    expect(result.unusedExemptions, 'a completeness exemption no longer matches any required path; delete it').toEqual([]);
    expect(result.missingPaths, 'append a corpus line carrying each path (both corpora are append-only)').toEqual([]);
    expect(result.missingValues, 'append a corpus line carrying each enum/literal value').toEqual([]);
  });

  it('the events page and the batch frame are the only bodies carrying undecoded entries (#386, #1121)', () => {
    expect(ENTRY_DECODED_ENVELOPES, 'adding an undecoded envelope path needs a reviewed change here').toEqual({ EventsPollResponse: 'events', MessagesSendRequest: 'messages' });
    const frame = schemaNode(jsonSchema(httpSchema(currentModule, 'MessagesSendRequest')))!;
    expect(nodeAtPath(frame, '.messages[]'), 'the frame reads only a positive wire major and the correlation id').toMatchObject({
      type: 'object',
      properties: { v: { type: 'integer', exclusiveMinimum: 0 }, id: { type: 'string', format: 'uuid' } },
      required: ['v', 'id'],
    });
    const root = schemaNode(jsonSchema(httpSchema(currentModule, 'EventsPollResponse')))!;
    expect(nodeAtPath(root, '.events[]'), 'the page schema must not decode, narrow or default its entries').toEqual({});
    expect(root.required, 'events stays a required page field').toContain('events');
    expect(nodeAtPath(root, '.events'), 'events is a plain array: no default, bound or other constraint').toEqual({ type: 'array', items: {} });
  });
});
