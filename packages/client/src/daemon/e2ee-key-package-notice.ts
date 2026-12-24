/**
 * The task-free `e2ee.key_package.available` notice (#654 E2d-2; E2c-3,
 * design §7.4 notice-and-fetch). Like `provider.provisioning.available`, it
 * is consumed before the journal append and never journaled.
 *
 * Resolving acknowledges the notice. Only a Host read that failed or timed out
 * throws, which keeps the mailbox row and the cursor. A final Host answer, any
 * 4xx other than 429 and every other end resolve with a log line, and the
 * first open or seal at that epoch fetches again on its cache miss. A
 * member that still resumes has no such miss yet, so its notice is
 * acknowledged too: the resume has no time limit, and a kept row would hold
 * the cursor of every other task.
 */
import type { E2eeKeyPackageAvailablePayload } from '@byok-sdk/protocol';
import type { DeviceMemberLog } from './device-member.js';
import type { DeviceMemberKeyring, ScopeKeyFetchResult } from './e2ee-keyring.js';
import { E2eeMemberClientError } from './e2ee-member-client.js';

/** This run's member: still resuming, none, or the verified keyring. */
export type DeviceMemberStatus = 'resuming' | 'none' | DeviceMemberKeyring;

export async function processE2eeKeyPackageNotice(
  payload: E2eeKeyPackageAvailablePayload,
  member: DeviceMemberStatus,
  log: DeviceMemberLog,
): Promise<void> {
  const at = `epoch ${payload.epoch} of scope ${JSON.stringify(payload.scopeId)}`;
  if (member === 'resuming') return log(`a key package notice for ${at} came while the E2EE member resumes; the first use fetches the package`);
  if (member === 'none') return log(`a key package notice for ${at} reached a device that is no E2EE member; ignored`);
  let result: ScopeKeyFetchResult;
  try {
    result = await member.fetch(payload.scopeId, payload.epoch);
  } catch (error) {
    if (!(error instanceof E2eeMemberClientError)) throw error;
    // Wider than `final`: a kept row holds the cursor of every other task, and nothing is lost without it.
    const refused = error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 429;
    if (!error.final && !refused) throw error;
    // No scope id: the line holds only the checked epoch and client text (a status, a bounded Host code, or a cap).
    return log(`a key package notice for epoch ${payload.epoch} was acknowledged without its package; the first use fetches it again (${error.message})`);
  }
  if (!result.ok) log(`the key package for ${at} was not opened (${result.reason})`);
}
