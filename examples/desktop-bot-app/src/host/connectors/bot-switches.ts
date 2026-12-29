/** The handlers of the switches with which the owner gives the connectors of this computer to a Bot. */
import type { BotConnectorView, BotMethods } from '../../bridge/domains/bot.ts';
import { CLI_CONNECTORS } from '../../bridge/domains/cli-connectors.ts';
import type { MethodHandlers } from '../../bridge/domain.ts';
import type { BotsContext } from '../domains.ts';
import { isAutoSaveService } from './auto-save.ts';
import {
  checkConnectorSwitch, connectorsParams, connectorsView, driveConnection, MICROSOFT_CONNECTORS, microsoftConnection, notionConnection,
  setConnectorParams,
} from './view.ts';

export function connectorSwitches(
  { store, watches, google, microsoft, notion, cliConnectors, autoSave, changed }: BotsContext,
  /** The tools of the Bot are other ones now. */
  toolsChanged: (bot: string) => Promise<void>,
): MethodHandlers<Pick<BotMethods, 'bot.connectors' | 'bot.setConnector'>> {
  const connections = async (bot: string): Promise<readonly Omit<BotConnectorView, 'enabled'>[]> => {
    const cli = await Promise.all(CLI_CONNECTORS.map(async id => ({
      id, connection: await cliConnectors[id].view().then(view => view.state, () => 'interrupted' as const), watches: 0,
    })));
    return [
      ...(watches ? [{ id: 'cloudflare' as const, connection: watches.view().connection.state, watches: watches.liveWatches(bot).length }] : []),
      ...(google ? [{ id: 'google_drive' as const, connection: driveConnection(google.view()), watches: 0 }] : []),
      ...(microsoft ? MICROSOFT_CONNECTORS.map(id => ({ id, connection: microsoftConnection(microsoft.view(), id), watches: 0 })) : []),
      { id: 'notion' as const, connection: notionConnection(await notion.view()), watches: 0 },
      ...cli,
    ];
  };
  return {
    'bot.connectors': async params => {
      const { botId } = connectorsParams(params);
      return connectorsView(store, botId, await connections(botId));
    },
    'bot.setConnector': async params => {
      const { botId, connector, enabled } = setConnectorParams(params);
      const all = await connections(botId);
      checkConnectorSwitch(connector, all.find(({ id }) => id === connector)?.connection, enabled);
      store.setBotConnector(botId, connector, enabled);
      if (connector === 'cloudflare') await toolsChanged(botId);
      if (enabled && isAutoSaveService(connector)) autoSave?.trigger(connector);
      changed();
      return connectorsView(store, botId, all);
    },
  };
}
