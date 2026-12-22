/** The plugins bridge domain (#3411): checks each call's parameters and hands it to the plugin service. */
import path from 'node:path';
import { z } from 'zod';
import type { PluginsMethods } from '../../bridge/domains/plugins.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import type { HostContext, HostDomain } from '../domains.ts';
import type { PluginService } from './service.ts';

const pluginId = z.strictObject({ pluginId: z.string().min(1).max(256) });
const removeKey = z.strictObject({ pluginId: z.string().min(1).max(256), entry: z.string().regex(/^[0-9a-f]{64}$/u) });
const writeId = z.strictObject({ writeId: z.uuid() });
const source = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('folder'), path: z.string().min(1).max(4096).refine(value => path.isAbsolute(value)) }),
  z.strictObject({ kind: z.literal('bundled'), name: z.string().min(1).max(64) }),
  z.strictObject({ kind: z.literal('creator'), lineageId: z.uuid() }),
]);
const approve = z.strictObject({ reviewId: z.uuid(), bots: z.array(z.string().min(1).max(128)).max(64) });
const uninstall = z.strictObject({ pluginId: z.string().min(1).max(256), deleteData: z.boolean() });

function parse<T>(schema: z.ZodType<T>, raw: unknown, method: string): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new BridgeError('invalid_params', `Invalid ${method} parameters`);
  return parsed.data;
}

export function pluginsDomain(plugins: PluginService): HostDomain<PluginsMethods> {
  return {
    handlers: {
      'plugins.list': () => plugins.view(),
      'plugins.install': async raw => plugins.install(parse(source, raw, 'plugins.install')),
      'plugins.inspect': async raw => plugins.inspect(parse(pluginId, raw, 'plugins.inspect').pluginId),
      'plugins.approve': async raw => plugins.approve(parse(approve, raw, 'plugins.approve')),
      'plugins.upgrade': async raw => plugins.upgrade(parse(pluginId, raw, 'plugins.upgrade').pluginId),
      'plugins.revoke': async raw => plugins.revoke(parse(pluginId, raw, 'plugins.revoke').pluginId),
      'plugins.uninstall': async raw => plugins.uninstall(parse(uninstall, raw, 'plugins.uninstall')),
      'plugins.checkKeys': async raw => plugins.checkKeys(parse(pluginId, raw, 'plugins.checkKeys').pluginId),
      'plugins.removeKey': async raw => {
        const key = parse(removeKey, raw, 'plugins.removeKey');
        return plugins.removeKey(key.pluginId, key.entry);
      },
      'plugins.checkAgain': async raw => plugins.checkAgain(parse(writeId, raw, 'plugins.checkAgain').writeId),
      'plugins.dismissWrite': async raw => plugins.dismissWrite(parse(writeId, raw, 'plugins.dismissWrite').writeId),
      'plugins.metrics': () => plugins.metrics(),
    },
  };
}

export async function createPluginsDomain(context: HostContext): Promise<HostDomain<PluginsMethods>> {
  return pluginsDomain(context.plugins);
}
