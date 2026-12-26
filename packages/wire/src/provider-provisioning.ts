import { z } from 'zod';

/**
 * Server -> daemon: a Host held a provider key request for this device. No
 * Host sends the notice and no device advertises its capability any more; wire
 * v9 keeps the type. The payload stays `.strict()`, so a mailbox row or a
 * journal line never holds more than an opaque request id.
 */
export const ProviderProvisioningAvailablePayloadSchema = z
  .object({
    requestId: z.uuid(),
  })
  .strict();
export type ProviderProvisioningAvailablePayload = z.infer<typeof ProviderProvisioningAvailablePayloadSchema>;
