import { decodeEnvelope, encodeEnvelope } from '@byok-sdk/wire';
import { EnvelopeSchema, isServerToDaemonType } from '@byok-sdk/wire/internal';

/**
 * Moves a stored server-to-daemon envelope to `seq` and returns its canonical
 * JSON. Pass it as `rebindEnvelopeSeq` to `PostgresCloudCleanup`, which cannot
 * read the wire format itself.
 */
export function rebindEnvelopeSeq(body: string, seq: number): string {
  const envelope = decodeEnvelope(body);
  if (!isServerToDaemonType(envelope.type)) {
    throw new Error(`Envelope type ${envelope.type} is not server-to-daemon.`);
  }
  return encodeEnvelope(EnvelopeSchema.parse({ ...envelope, seq }));
}
