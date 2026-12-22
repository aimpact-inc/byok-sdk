import { z } from 'zod';
import type { PluginsMethods } from '../../bridge/domains/plugins.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import type { HostContext, HostDomain } from '../domains.ts';
import type { PluginsService } from './service.ts';

const addFolderParams = z.strictObject({ path: z.string().min(1).max(4096) });
const setEnabledParams = z.strictObject({ name: z.string().min(1).max(128), enabled: z.boolean() });
const removeParams = z.strictObject({ name: z.string().min(1).max(128) });
const prepareServerParams = z.strictObject({ name: z.string().min(1).max(128), server: z.string().min(1).max(128) });

function parse<T>(schema: z.ZodType<T>, raw: unknown, message: string): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new BridgeError('invalid_params', message);
  return parsed.data;
}

export function pluginsDomain(service: PluginsService): HostDomain<PluginsMethods> {
  return {
    handlers: {
      'plugins.list': () => service.list(),
      'plugins.addFolder': raw => service.install(parse(addFolderParams, raw, 'plugins.addFolder needs { path }').path),
      'plugins.setEnabled': raw => {
        const { name, enabled } = parse(setEnabledParams, raw, 'plugins.setEnabled needs { name, enabled }');
        return service.setEnabled(name, enabled);
      },
      'plugins.remove': raw => service.remove(parse(removeParams, raw, 'plugins.remove needs { name }').name),
      'plugins.prepareServer': raw => service.prepareServer(
        parse(prepareServerParams, raw, 'plugins.prepareServer needs { name, server }'),
      ),
    },
  };
}

export async function createPluginsDomain(context: HostContext): Promise<HostDomain<PluginsMethods>> {
  return pluginsDomain(context.plugins);
}
