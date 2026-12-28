import {
  type ByokCloud,
  type ByokCloudOptions,
  createByokCloud,
  createHmacTokenSigner,
} from '@byok-sdk/host';
import { createInProcessMailboxWake } from '@byok-sdk/store';

/** What a composition contributes to a Host: its stores and what they were built with. */
export type ConformanceHostOptions = Pick<
  ByokCloudOptions,
  'core' | 'cloud' | 'proofReceiptRetention' | 'capabilities' | 'blobContentProxy' | 'clock' | 'crypto'
>;

export interface ConformanceHost extends ConformanceHostOptions {
  readonly byok: ByokCloud;
  readonly mailboxWake: ByokCloudOptions['mailboxWake'];
}

/** A Host over the composition under test, for the cases that a device's own requests or the inbound gate drive. */
export function createConformanceHost(options: ConformanceHostOptions): ConformanceHost {
  const mailboxWake = createInProcessMailboxWake();
  const tokenSigner = createHmacTokenSigner(globalThis.crypto.getRandomValues(new Uint8Array(32)), options.clock);
  return { ...options, mailboxWake, byok: createByokCloud({ ...options, mailboxWake, tokenSigner }) };
}
