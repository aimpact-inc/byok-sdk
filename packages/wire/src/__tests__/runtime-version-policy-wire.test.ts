import { describe, expect, it } from 'vitest';
import * as previousRelease from 'byok-protocol-previous';
import { RUNTIME_UNAVAILABLE_CAUSES } from '../protocol-values';
import { PresencePublishRequestSchema } from '../http-api';
import { HarnessIdSchema } from '../messages-common';
import { RuntimeVersionPolicyProjectionSchema } from '../messages-conn';
import { VERSION } from '../version';
import { ConnHelloPayloadSchema, RuntimeUnavailableEntrySchema } from '../messages-conn';

const helloBase = {
  protocolVersions: [VERSION], capabilities: [], deviceId: 'device-1', productId: 'product-1', harnesses: [],
};
const capabilities = { selectionModes: ['device-default'], effort: false };
const harnesses = [
  { id: 'claude', version: '2.1.336', capabilities, versionPolicy: { state: 'allow', minimumVersion: '2.1.336' } },
  { id: 'codex', version: '0.174.0', capabilities, versionPolicy: { state: 'block', minimumVersion: '0.174.0' } },
  { id: 'grok', version: '1.0.100', capabilities, authPresent: true },
];
const unavailable = Array.from({ length: 65 }, (_, index) => ({
  id: HarnessIdSchema.parse(`harness-${index}`), cause: 'not_installed', retryable: true,
}));

describe('executor discovery on conn.hello and presence', () => {
  it('retains observed versions, minimum-version policies and authentication fields', () => {
    expect(ConnHelloPayloadSchema.parse({ ...helloBase, harnesses }).harnesses).toEqual(harnesses);
    expect(PresencePublishRequestSchema.parse({ level: 'online', harnesses }).harnesses).toEqual(harnesses);
  });

  it('keeps a block verdict with minimumVersion as diagnostic evidence', () => {
    expect(RuntimeVersionPolicyProjectionSchema.parse({ state: 'block', minimumVersion: '1.2.3' })).toEqual({ state: 'block', minimumVersion: '1.2.3' });
  });

  it('retains an unrecognized unavailable cause', () => {
    const runtimeUnavailable = [{ id: 'grok', cause: 'invented_cause', retryable: false }];
    expect(ConnHelloPayloadSchema.parse({ ...helloBase, runtimeUnavailable }).runtimeUnavailable).toEqual(runtimeUnavailable);
    expect(PresencePublishRequestSchema.parse({ level: 'online', runtimeUnavailable }).runtimeUnavailable).toEqual(runtimeUnavailable);
  });

  it('recognizes needs_user_consent and older presence schemas accept it verbatim', () => {
    expect(RUNTIME_UNAVAILABLE_CAUSES).toContain('needs_user_consent');
    const runtimeUnavailable = [
      { id: 'agy', cause: 'needs_user_consent', retryable: false },
      { id: 'grok', cause: 'needs_user_consent', retryable: false },
      { id: 'opencode', cause: 'needs_user_consent', retryable: false },
    ];
    expect(ConnHelloPayloadSchema.parse({ ...helloBase, runtimeUnavailable }).runtimeUnavailable).toEqual(runtimeUnavailable);
    expect(PresencePublishRequestSchema.parse({ level: 'online', runtimeUnavailable }).runtimeUnavailable).toEqual(runtimeUnavailable);
    expect(previousRelease.RUNTIME_UNAVAILABLE_CAUSES).not.toContain('needs_user_consent');
    expect(previousRelease.PresencePublishRequestSchema.parse({ level: 'online', runtimeUnavailable }).runtimeUnavailable).toEqual(runtimeUnavailable);
  });

  it('accepts 64 unavailable entries in hello and presence', () => {
    const runtimeUnavailable = unavailable.slice(0, 64);
    expect(ConnHelloPayloadSchema.parse({ ...helloBase, runtimeUnavailable }).runtimeUnavailable).toEqual(runtimeUnavailable);
    expect(PresencePublishRequestSchema.parse({ level: 'online', runtimeUnavailable }).runtimeUnavailable).toEqual(runtimeUnavailable);
  });

  it('rejects duplicate unavailable identities', () => {
    const runtimeUnavailable = [unavailable[0], unavailable[0]];
    expect(() => ConnHelloPayloadSchema.parse({ ...helloBase, runtimeUnavailable })).toThrow(/duplicate runtime-unavailable/);
  });

  it('rejects 65 unavailable entries in hello and presence', () => {
    expect(ConnHelloPayloadSchema.safeParse({ ...helloBase, runtimeUnavailable: unavailable }).success).toBe(false);
    expect(PresencePublishRequestSchema.safeParse({ level: 'online', runtimeUnavailable: unavailable }).success).toBe(false);
  });

  it.each([
    { state: 'warn', minimumVersion: '1.2.3' },
    { state: 'allow', qualifiedVersion: '1.2.3' },
    { state: 'allow', minimumVersion: '' },
    { state: 'block', minimumVersion: 'x'.repeat(257) },
  ])('rejects an invalid version policy on hello and presence: %j', versionPolicy => {
    const inventory = [{ ...harnesses[0], versionPolicy }];
    expect(ConnHelloPayloadSchema.safeParse({ ...helloBase, harnesses: inventory }).success).toBe(false);
    expect(PresencePublishRequestSchema.safeParse({ level: 'online', harnesses: inventory }).success).toBe(false);
  });

  it('rejects a missing retry hint', () => {
    expect(() => RuntimeUnavailableEntrySchema.parse({ id: 'pi', cause: 'not_installed' })).toThrow(/retryable/);
  });

  it('strips unknown presence fields while keeping absence of observations', () => {
    expect(PresencePublishRequestSchema.parse({ level: 'online', futureDiscovery: { state: 'allow' } })).toEqual({ level: 'online' });
  });
});
