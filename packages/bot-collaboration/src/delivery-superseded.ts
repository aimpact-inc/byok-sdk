import type { Delivery } from './channel.js';
/** Manual replacements keep their predecessors as history, with acceptance still unknown (`GK4B4-006`). */
export function supersededDeliveryIds(deliveries: Readonly<Record<string, Delivery>>): Set<string> {
  const ids = new Set<string>();
  for (const row of Object.values(deliveries)) {
    if (row.resendOf !== undefined) ids.add(row.resendOf);
    if (row.supersededBy !== undefined) ids.add(row.id);
  }
  return ids;
}
