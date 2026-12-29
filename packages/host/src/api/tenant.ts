import type { ByokCloud, ByokCloudOptions } from '../cloud.js';
import type { ControlPlanePrincipal, TenantId } from '@byok-sdk/kernel';
import {
  DEFAULT_BOARD_CHANNEL_MAX_BYTES,
  DEFAULT_BOARD_TITLE_MAX_BYTES,
  assertBoardLabels,
} from '@byok-sdk/store/internal';
import { type CloudRootStores, tenantStoresFor } from '@byok-sdk/store';
import { parseCanonicalTerminalReceipt } from '../terminal-result.js';

interface Dependencies {
  root: CloudRootStores;
  controlPlane: (tenant: TenantId) => ControlPlanePrincipal;
  options: ByokCloudOptions;
}

export function createTenantApi({ root, controlPlane, options }: Dependencies): Pick<ByokCloud,
  | 'listDevices'
  | 'revokeDevice'
  | 'createBoardItem'
  | 'listPresence'
  | 'readTenantReadiness'
> {
  return {
    listDevices(tenant) {
      return tenantStoresFor(controlPlane(tenant), root).devices.list();
    },

    revokeDevice(tenant, deviceId) {
      return tenantStoresFor(controlPlane(tenant), root).devices.revoke(deviceId, {
        parseTerminalReceipt: parseCanonicalTerminalReceipt,
      });
    },

    createBoardItem(tenant, input) {
      assertBoardLabels(input.channel, input.title, {
        channelMaxBytes: options.boardChannelMaxBytes ?? DEFAULT_BOARD_CHANNEL_MAX_BYTES,
        titleMaxBytes: options.boardTitleMaxBytes ?? DEFAULT_BOARD_TITLE_MAX_BYTES,
      });
      return tenantStoresFor(controlPlane(tenant), root).board.create(input);
    },

    listPresence(tenant) {
      return tenantStoresFor(controlPlane(tenant), root).presence.list();
    },

    readTenantReadiness(tenant) {
      return tenantStoresFor(controlPlane(tenant), root).devices.readiness();
    },
  };
}
