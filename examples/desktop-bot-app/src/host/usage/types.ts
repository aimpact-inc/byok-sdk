import type { Brain } from '@byok-sdk/brain';
import type { TerminalInferenceUsage } from '@byok-sdk/wire';

type BrainAccountUsage = Awaited<ReturnType<NonNullable<Brain['accountUsage']>>>;

export interface BrainQuotaView {
  readonly brainId: string;
  readonly label: string;
  readonly usage: BrainAccountUsage;
  readonly fetchedAt: string;
}

export interface ProductMeterRow {
  readonly label: string;
  readonly used: number;
  readonly pending: number;
  readonly limit: number | null;
  readonly unit: string;
  readonly reset: string | null;
}

export type ProductMeterView =
  | { readonly status: 'available'; readonly title?: string; readonly planLabel?: string;
      readonly rows: readonly ProductMeterRow[]; readonly fetchedAt: string }
  | { readonly status: 'disconnected' }
  | { readonly status: 'unavailable'; readonly reasonCode: string; readonly message: string; readonly fetchedAt: string };

export interface ProductMeterProvider {
  readonly managePlanUrl?: string;
  read(signal: AbortSignal): Promise<ProductMeterView>;
}

export interface TurnUsageReport {
  readonly botId: string;
  readonly threadId: string | null;
  readonly turnId: string;
  readonly taskId: string;
  readonly terminalState: 'complete' | 'failed' | 'cancelled';
  readonly usage: TerminalInferenceUsage | null;
}

export interface TurnUsageSink {
  /** The projection outbox may retry a report. Deduplicate by taskId. */
  recordTurnUsage(report: TurnUsageReport): void | Promise<void>;
}

export interface UsageOptions {
  readonly productMeter?: ProductMeterProvider;
  readonly turnUsageSink?: TurnUsageSink;
}

export interface UsageView {
  readonly brains: readonly BrainQuotaView[];
  readonly productMeter: ProductMeterView | null;
  readonly billingUrl: string | null;
}
