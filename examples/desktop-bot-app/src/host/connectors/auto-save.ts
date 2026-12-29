import type { CliConnectorId, CliSaveParams } from '../../bridge/domains/cli-connectors.ts';
import type { NotionArtifactRef, NotionView } from '../../bridge/domains/notion.ts';
import { reportMarkdown, type ReportBlockMarkdownRenderer } from '../../widgets/report-markdown.ts';
import { CliAutoSaveSkipped, type CliSaveOptions } from '../cli-connectors/service.ts';
import type { HostStore, PendingReport } from '../store/store.ts';
import type { BotConnector } from '../store/types.ts';

export const AUTO_SAVE_SERVICES = ['notion', 'feishu', 'dingtalk'] as const;
export type AutoSaveService = (typeof AUTO_SAVE_SERVICES)[number];

export function isAutoSaveService(connector: BotConnector): connector is AutoSaveService {
  return (AUTO_SAVE_SERVICES as readonly string[]).includes(connector);
}

export interface QueuedReport extends PendingReport {
  readonly account?: string;
}

export interface AutoSaveRunnerOptions {
  readonly service: AutoSaveService;
  readonly pending: (signal: AbortSignal) => Promise<readonly QueuedReport[]> | readonly QueuedReport[];
  readonly save: (report: QueuedReport, signal: AbortSignal) => Promise<void>;
  readonly shutdownSignal?: AbortSignal;
  readonly logError?: (message: string) => void;
}

/**
 * One serial Host queue for a connector service (ADR-0087): drains pending reports in order, coalesces concurrent
 * triggers into a follow-up pass, skips a failed report until its rev changes or the Host restarts, and aborts on
 * shutdown. Error logs never include paths, tokens, or raw provider messages.
 */
export class ReportAutoSaveRunner {
  readonly #options: AutoSaveRunnerOptions;
  readonly #abort = new AbortController();
  readonly #signal: AbortSignal;
  readonly #failed = new Map<string, number>();
  readonly #log: (message: string) => void;
  #running: Promise<void> | undefined;
  #rerun = false;

  constructor(options: AutoSaveRunnerOptions) {
    this.#options = options;
    this.#signal = options.shutdownSignal ? AbortSignal.any([this.#abort.signal, options.shutdownSignal]) : this.#abort.signal;
    this.#log = options.logError ?? (message => console.error(message));
  }

  trigger(): void {
    if (this.#signal.aborted) return;
    if (this.#running) {
      this.#rerun = true;
      return;
    }
    this.#running = this.#drain();
  }

  async idle(): Promise<void> {
    while (this.#running) await this.#running;
  }

  async close(): Promise<void> {
    this.#abort.abort();
    await this.#running;
  }

  async #drain(): Promise<void> {
    try {
      do {
        this.#rerun = false;
        if (this.#signal.aborted) break;
        let reports: readonly QueuedReport[];
        try {
          reports = await this.#options.pending(this.#signal);
        } catch {
          if (!this.#signal.aborted) this.#log(`Auto-save pending check failed for ${this.#options.service}`);
          break;
        }
        for (const report of reports) {
          if (this.#signal.aborted) break;
          const id = JSON.stringify([report.account, report.botId, report.key]);
          if (this.#failed.get(id) === report.rev) continue;
          try {
            await this.#options.save(report, this.#signal);
            this.#failed.delete(id);
          } catch (error) {
            if (this.#signal.aborted) break;
            if (error instanceof CliAutoSaveSkipped) continue;
            this.#failed.set(id, report.rev);
            this.#log(`Auto-save failed for ${this.#options.service} report ${report.key} (rev ${report.rev})`);
          }
        }
      } while (this.#rerun && !this.#signal.aborted);
    } finally {
      this.#running = undefined;
    }
  }
}

export interface AutoSaveNotion {
  view(): Promise<NotionView>;
  save(ref: NotionArtifactRef): Promise<unknown>;
}

export interface AutoSaveCliConnector {
  connectedAccount(): Promise<string | undefined>;
  save(input: CliSaveParams, options?: CliSaveOptions): Promise<unknown>;
}

export interface ReportAutoSaveOptions {
  readonly store: Pick<HostStore, 'report' | 'notionPending' | 'hasConnectorReports' | 'cliPending' | 'botConnectors'>;
  readonly notion: AutoSaveNotion;
  readonly cliConnectors: Readonly<Record<CliConnectorId, AutoSaveCliConnector>>;
  readonly changed: () => void;
  readonly renderBlockMarkdown?: ReportBlockMarkdownRenderer;
  readonly shutdownSignal?: AbortSignal;
  readonly logError?: (message: string) => void;
}

export interface ReportAutoSave {
  trigger(service: AutoSaveService): void;
  triggerAll(): void;
  idle(): Promise<void>;
  close(): Promise<void>;
}

/** One serial auto-save queue each for Notion, Feishu, and DingTalk (reports only; pages stay manual). */
export function createReportAutoSave(options: ReportAutoSaveOptions): ReportAutoSave {
  const { store, notion, cliConnectors, changed, renderBlockMarkdown, shutdownSignal, logError } = options;
  const common = {
    ...(shutdownSignal === undefined ? {} : { shutdownSignal }),
    ...(logError === undefined ? {} : { logError }),
  };
  const cliRunner = (id: CliConnectorId) => new ReportAutoSaveRunner({
    ...common,
    service: id,
    pending: async () => {
      if (!store.hasConnectorReports(id)) return [];
      const account = await cliConnectors[id].connectedAccount();
      return account === undefined ? [] : store.cliPending(id, account).map(row => ({ ...row, account }));
    },
    save: async ({ botId, key, account }) => {
      if (account === undefined) return;
      const report = store.report(botId, key);
      if (!report) return;
      const { title, markdown } = reportMarkdown(
        report,
        renderBlockMarkdown === undefined ? undefined : { renderBlock: renderBlockMarkdown },
      );
      try {
        await cliConnectors[id].save({
          artifactId: `${botId}/${key}`,
          format: 'markdown',
          title,
          content: markdown,
          rev: report.record.rev,
        }, {
          expectedAccount: account,
          enabled: () => {
            try {
              return store.botConnectors(botId).includes(id);
            } catch {
              return false;
            }
          },
          skipIfSavedRev: true,
        });
      } catch (error) {
        if (error instanceof CliAutoSaveSkipped) return;
        throw error;
      }
      changed();
    },
  });
  const runners: Readonly<Record<AutoSaveService, ReportAutoSaveRunner>> = {
    notion: new ReportAutoSaveRunner({
      ...common,
      service: 'notion',
      pending: async () => {
        const rows = store.notionPending();
        if (rows.length === 0) return [];
        return (await notion.view()).state === 'connected' ? rows : [];
      },
      save: async ({ botId, key }) => {
        // The owner can turn the connector off while an earlier report is saved.
        if (!store.botConnectors(botId).includes('notion')) return;
        await notion.save({ botId, artifactKey: key, kind: 'report' });
      },
    }),
    feishu: cliRunner('feishu'),
    dingtalk: cliRunner('dingtalk'),
  };
  return {
    trigger: service => runners[service].trigger(),
    triggerAll: () => {
      for (const service of AUTO_SAVE_SERVICES) runners[service].trigger();
    },
    idle: async () => {
      await Promise.all(AUTO_SAVE_SERVICES.map(service => runners[service].idle()));
    },
    close: async () => {
      await Promise.all(AUTO_SAVE_SERVICES.map(service => runners[service].close()));
    },
  };
}
