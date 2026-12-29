import { type AgentRef, AgentRefSchema } from '@byok-sdk/wire';
import { uuidFromSha256 } from '@byok-sdk/wire/internal';

/**
 * Exact, unambiguous storage identity for one Agent-scoped reliability fact.
 *
 * The device remains explicit because one Agent is placed on at most one
 * device today, while one device may run many Agents. JSON supplies a stable
 * length-delimited encoding without inventing a Placement authority.
 */
export function agentReliabilityKey(
  domain: string,
  deviceId: string,
  agentRef: AgentRef,
  id: string,
): string {
  const exact = AgentRefSchema.parse(agentRef);
  return `${domain}:${JSON.stringify([deviceId, exact.agentId, exact.profileRevision, id])}`;
}

export async function taskOfferMessageId(tenant: string, taskId: string, deviceId: string, agentRef: AgentRef,
  sha256: (bytes: Uint8Array) => Promise<string>): Promise<string> {
  return uuidFromSha256(await sha256(new TextEncoder().encode(JSON.stringify({ domain: 'byok:task-offer', tenant, taskId, deviceId, agentRef }))));
}

/** The id of a message that says the same thing each time that it is sent. */
export async function hashedId(identity: { readonly domain: string; readonly [member: string]: unknown }): Promise<string> {
  return uuidFromSha256(await hashOfferBytes(new TextEncoder().encode(JSON.stringify(identity))));
}

export async function hashOfferBytes(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)));
  return `sha256:${Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')}`;
}
