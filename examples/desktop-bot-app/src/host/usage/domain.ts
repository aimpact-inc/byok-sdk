import { addAbortListener } from 'node:events';
import { z } from 'zod';
import brand from '../../../brand.config.ts';
import type { UsageMethods } from '../../bridge/domains/usage.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import type { HostContext, HostDomain } from '../domains.ts';
import { parseHostExternalUrl } from '../external-url.ts';
import type { ProductMeterView, RuntimeQuotaView, UsageView } from './types.ts';

const RUNTIME_READ_TIMEOUT_MS = 30_000;
const USAGE_TTL_MS = 60_000;
const isoDate = z.string().refine(value => {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
});
const meterSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('available'), title: z.string().optional(), planLabel: z.string().optional(), fetchedAt: isoDate,
    rows: z.array(z.object({
      label: z.string().min(1).max(80), used: z.number().nonnegative(), pending: z.number().nonnegative(),
      limit: z.number().positive().nullable(), unit: z.string().min(1).max(24), reset: isoDate.nullable(),
    })).max(16) }),
  z.object({ status: z.literal('disconnected') }),
  z.object({ status: z.literal('unavailable'), reasonCode: z.string(), message: z.string(), fetchedAt: isoDate }),
]);

function cachedRead<T>(read: () => Promise<T>): (refresh: boolean) => Promise<T> {
  let active: Promise<T> | undefined;
  let last: { value: T; expires: number } | undefined;
  return refresh => {
    if (active) return active;
    if (!refresh && last && last.expires > Date.now()) return Promise.resolve(last.value);
    active = read().then(value => {
      last = { value, expires: Date.now() + USAGE_TTL_MS };
      return value;
    }).finally(() => { active = undefined; });
    return active;
  };
}

async function readWithDeadline<T>(read: (signal: AbortSignal) => Promise<T>, shutdown?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(RUNTIME_READ_TIMEOUT_MS);
  const signal = shutdown ? AbortSignal.any([timeout, shutdown]) : timeout;
  signal.throwIfAborted();
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    subscription = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    return await Promise.race([aborted, Promise.resolve().then(() => read(signal))]);
  } finally {
    subscription?.[Symbol.dispose]();
  }
}

const meterUnavailable = (invalid: boolean): ProductMeterView => ({
  status: 'unavailable',
  reasonCode: invalid ? 'invalid_meter_payload' : 'meter_read_failed',
  message: invalid ? 'Product meter returned invalid data' : 'Product meter is unavailable',
  fetchedAt: new Date().toISOString(),
});

const viewParams = z.strictObject({ refresh: z.boolean().optional() });
const refreshParams = z.union([
  z.strictObject({ target: z.enum(['all', 'runtimes', 'productMeter']).optional() }),
  z.strictObject({ target: z.literal('runtime'), runtimeId: z.string().min(1) }),
]);
type RefreshTarget = UsageMethods['usage.refresh']['params'];

export async function createUsageDomain(context: HostContext): Promise<HostDomain<UsageMethods>> {
  const meter = context.usage?.productMeter;
  const billingUrl = typeof meter?.managePlanUrl === 'string' ? parseHostExternalUrl(meter.managePlanUrl, brand.externalOrigins) : null;
  const runtimes = context.adapters.map(adapter => {
    const runtimeId = adapter.descriptor().id;
    const label = (Object.hasOwn(brand.models, runtimeId) ? brand.models[runtimeId]?.label : undefined) ?? runtimeId;
    return { runtimeId, read: cachedRead(async (): Promise<RuntimeQuotaView> => {
      let usage: RuntimeQuotaView['usage'] = { kind: 'unsupported', reason: 'capability_unavailable' };
      if (adapter.accountUsage) {
        try {
          usage = await readWithDeadline(signal => adapter.accountUsage!({ signal }), context.shutdownSignal);
        } catch {
          usage = { kind: 'unsupported', reason: 'quota_unavailable' };
        }
      }
      return { runtimeId, label, usage, fetchedAt: new Date().toISOString() };
    }) };
  });
  const productMeter = cachedRead(async (): Promise<ProductMeterView | null> => {
    if (!meter) return null;
    try {
      const read = await readWithDeadline(signal => meter.read(signal), context.shutdownSignal);
      const parsed = meterSchema.safeParse(read);
      return parsed.success ? parsed.data : meterUnavailable(true);
    } catch {
      return meterUnavailable(false);
    }
  });
  const view = async (refresh?: RefreshTarget): Promise<UsageView> => {
    const target = refresh?.target;
    const rereads = (runtimeId: string) => target === 'all' || target === 'runtimes'
      || (refresh?.target === 'runtime' && refresh.runtimeId === runtimeId);
    const [runtimeRows, meterView] = await Promise.all([
      Promise.all(runtimes.map(runtime => runtime.read(rereads(runtime.runtimeId)))),
      productMeter(target === 'all' || target === 'productMeter')]);
    if (context.shutdownSignal?.aborted) throw new BridgeError('method_failed', 'Host is shutting down');
    return { runtimes: runtimeRows, productMeter: meterView, billingUrl };
  };
  return {
    handlers: {
      'usage.view': raw => {
        const parsed = viewParams.safeParse(raw ?? {});
        if (!parsed.success) throw new BridgeError('invalid_params', 'usage.view expects optional { refresh }');
        return view(parsed.data.refresh ? { target: 'all' } : undefined);
      },
      'usage.refresh': raw => {
        const parsed = refreshParams.safeParse(raw ?? {});
        if (!parsed.success) throw new BridgeError('invalid_params', 'usage.refresh expects optional { target } or { target: "runtime", runtimeId }');
        return view(parsed.data.target === undefined ? { target: 'all' } : parsed.data);
      },
    },
  };
}
