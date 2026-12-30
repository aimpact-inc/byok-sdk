/**
 * An extension that saves one version of a report into a folder of the owner, after he confirmed it. The name of the file and
 * the mark in its last line come from the Bot, the report and the version, so a file that is there already can be told from a
 * strange one, and nothing is ever written over.
 */
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { logicalId } from '@byok-sdk/host';
import type { ActionDefinition, Call, Outcome } from '@byok-sdk/host/extensions';
import { hash } from '@byok-sdk/kernel';
import { reportMarkdown, type ReportBlockMarkdownRenderer } from '../../widgets/report-markdown.ts';
import { notDone } from '../bots/action-registry.ts';
import type { ConfirmableExtension } from '../bots/contract.ts';
import type { CardFailureCode, ExtensionCardRisk, ExtensionCardSubject } from '../conversation/card-types.ts';
import { REPORT_ID_PATTERN, sanitizeCardDisplayText } from '../conversation/card-sanitize.ts';
import { failureText, receiptOf } from '../conversation/cards.ts';
import type { ReportRecord } from '../store/types.ts';

export const LOCAL_REPORT_SAVE_FORMAT = 'markdown' as const;
export type LocalReportSaveFormat = typeof LOCAL_REPORT_SAVE_FORMAT;
export const LOCAL_REPORT_SAVE_RUN_DEADLINE_MS = 30_000;

export interface LocalReportSaveDraft {
  readonly reportId: string;
  readonly rev: number;
  readonly format: LocalReportSaveFormat;
}

export interface LocalReportSaveCorrelationInput {
  readonly botId: string;
  readonly reportId: string;
  readonly rev: number;
  readonly format: LocalReportSaveFormat;
}

export interface LocalReportSaveResult {
  readonly status: 'saved' | 'already_saved';
  readonly correlationKey: string;
  readonly fileName: string;
  readonly reportId: string;
  readonly rev: number;
  readonly reconciled: boolean;
}

export interface ParsedCorrelationTrailer {
  readonly key: string;
  readonly reportId: string;
  readonly rev: number;
}

export interface LocalReportSaveHooks {
  /** Optional test hook invoked after temp file fsync and before atomic link commit. */
  readonly beforeCommit?: (info: {
    readonly cardId: string;
    readonly tmpPath: string;
    readonly targetPath: string;
    readonly correlationKey: string;
    readonly signal: AbortSignal;
  }) => Promise<void> | void;
  /** Optional test hook invoked after atomic commit and before the receipt is given, for example to lose it. */
  readonly afterCommit?: (info: {
    readonly cardId: string;
    readonly targetPath: string;
    readonly correlationKey: string;
    readonly signal: AbortSignal;
  }) => Promise<void> | void;
}

export interface LocalReportSaveExtensionOptions {
  /** Logical extension id (e.g. `'example-renewals'`). Must pass `logicalId` and avoid reserved Host prefixes. */
  readonly extensionId: string;
  /** Logical action id (defaults to `'save_local_report'`). Combined into `${extensionId}/${actionId}`. */
  readonly actionId?: string;
  /** Absolute controlled output directory where approved report revisions are saved. */
  readonly outputDir: string;
  /** Sanitized human label for the target destination shown on cards (never a raw local path). */
  readonly targetLabel?: string;
  /** Card title shown to the owner (defaults to `'Save report locally'`). */
  readonly title?: string;
  /** Card risk level (defaults to `'medium'`). */
  readonly risk?: ExtensionCardRisk;
  /** How long a save may take, in ms (defaults to `30_000`). */
  readonly runDeadlineMs?: number;
  /** Optional guidance appended to Bot executor instructions. */
  readonly guidance?: string;
  /** Optional custom Markdown renderer for report blocks. */
  readonly renderBlock?: ReportBlockMarkdownRenderer;
  /** Optional deterministic lifecycle hooks for testing cancel/deadline/crash/lost-receipt paths. */
  readonly hooks?: LocalReportSaveHooks;
}

const TRAILER_PATTERN = /^<!-- byok-save-correlation: v1 key=([0-9a-f]{64}) reportId=(r[1-9]\d*) rev=([1-9]\d*) -->$/;
const FALLBACK_LINK_ERRNOS = new Set(['EXDEV', 'ENOTSUP', 'ENOSYS', 'EPERM']);

/** Its words are made here and name no folder. */
class SaveFailed extends Error {
  constructor(readonly code: CardFailureCode, readonly words: string) {
    super(`${code}: ${words}`);
  }
}
/** Why this save wrote nothing. After any other error a file can be there. */
class SaveRefused extends SaveFailed {}

const errnoOf = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined;

/** The mark of a save: 64 lowercase hex characters. */
export function localReportSaveCorrelationKey(input: LocalReportSaveCorrelationInput): string {
  assertValidReportRef(input.reportId, input.rev, input.format);
  if (typeof input.botId !== 'string' || input.botId.trim() === '') {
    throw new SaveFailed('local_save_invalid_input', 'botId must be a non-empty string');
  }
  return hash({
    kind: 'local_report_save',
    botId: input.botId,
    reportId: input.reportId,
    rev: input.rev,
    format: input.format,
  });
}

/** Deterministic single-file basename `<reportId>-rev<rev>-<key16>.md` (no sidecar). */
export function localReportSaveFilename(reportId: string, rev: number, correlationKey: string): string {
  assertValidReportRef(reportId, rev, LOCAL_REPORT_SAVE_FORMAT);
  if (!/^[0-9a-f]{64}$/.test(correlationKey)) {
    throw new SaveFailed('local_save_invalid_input', 'correlationKey must be 64 lowercase hex characters');
  }
  return `${reportId}-rev${rev}-${correlationKey.slice(0, 16)}.md`;
}

/** Single-line EOF correlation trailer embedded in the saved Markdown artifact. */
export function formatCorrelationTrailer(correlationKey: string, reportId: string, rev: number): string {
  assertValidReportRef(reportId, rev, LOCAL_REPORT_SAVE_FORMAT);
  if (!/^[0-9a-f]{64}$/.test(correlationKey)) {
    throw new SaveFailed('local_save_invalid_input', 'correlationKey must be 64 lowercase hex characters');
  }
  return `<!-- byok-save-correlation: v1 key=${correlationKey} reportId=${reportId} rev=${rev} -->`;
}

/** Parses and validates the exact EOF correlation trailer from saved file content. */
export function parseCorrelationTrailer(content: string): ParsedCorrelationTrailer | undefined {
  const trimmedEnd = content.replace(/[\r\n]+$/u, '');
  const lastNewline = trimmedEnd.lastIndexOf('\n');
  const lastLine = (lastNewline === -1 ? trimmedEnd : trimmedEnd.slice(lastNewline + 1)).replace(/\r$/u, '');
  const match = TRAILER_PATTERN.exec(lastLine);
  if (!match) return undefined;
  const rev = Number(match[3]);
  if (!Number.isSafeInteger(rev) || rev < 1) return undefined;
  return { key: match[1]!, reportId: match[2]!, rev };
}

function assertValidReportRef(reportId: string, rev: number, format: string): void {
  if (typeof reportId !== 'string' || !REPORT_ID_PATTERN.test(reportId)) {
    throw new SaveFailed('local_save_invalid_input', `reportId must match ${REPORT_ID_PATTERN.source}`);
  }
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) {
    throw new SaveFailed('local_save_invalid_input', 'rev must be a safe positive integer');
  }
  if (format !== LOCAL_REPORT_SAVE_FORMAT) {
    throw new SaveFailed('local_save_invalid_input', `unsupported format ${format}`);
  }
}

function assertNoTraversal(outputDir: string): void {
  if (!path.isAbsolute(outputDir)) {
    throw new SaveFailed('invalid_output_dir', 'Controlled output directory must be an absolute path');
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(outputDir)) {
    throw new SaveFailed('invalid_output_dir', 'Controlled output directory must not contain path traversal segments');
  }
}

/**
 * Resolves the controlled output directory fail-closed: requires an absolute path without traversal,
 * refuses symlinks at `outputDir` or newly created leaf components, and returns `realpath(outputDir)`.
 */
async function ensureControlledOutputDir(outputDir: string): Promise<string> {
  assertNoTraversal(outputDir);
  const normalized = path.resolve(outputDir);
  try {
    const stats = await lstat(normalized);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new SaveRefused('invalid_output_dir', 'Controlled output directory must be a real directory (symlinks refused)');
    }
    return await realpath(normalized);
  } catch (error) {
    if (errnoOf(error) !== 'ENOENT') throw error;
  }
  // Find the deepest existing ancestor; reject symlinks along the uncreated tail, then create non-recursively step by step.
  const missing: string[] = [];
  let cursor = normalized;
  while (true) {
    try {
      const stats = await lstat(cursor);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new SaveRefused('invalid_output_dir', 'Controlled output directory ancestor is not a real directory');
      }
      break;
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT') throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw new SaveRefused('invalid_output_dir', 'Controlled output directory root does not exist');
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
  let current = await realpath(cursor);
  for (let i = missing.length - 1; i >= 0; i--) {
    const segment = missing[i]!;
    if (segment === '' || segment === '.' || segment === '..') {
      throw new SaveRefused('invalid_output_dir', 'Controlled output directory contains invalid path segment');
    }
    current = path.join(current, segment);
    try {
      await mkdir(current, { mode: 0o700 });
    } catch (error) {
      if (errnoOf(error) !== 'EEXIST') throw error;
    }
    const stats = await lstat(current);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new SaveRefused('invalid_output_dir', 'Controlled output directory must be a real directory (symlinks refused)');
    }
  }
  return await realpath(current);
}

/**
 * Inspects an existing target path for reconciliation without modifying disk.
 * Returns `undefined` when absent, a reconciled result when its EOF trailer matches, or throws `correlation_mismatch`.
 */
async function readAndReconcileTarget(
  targetPath: string,
  expected: { readonly correlationKey: string; readonly reportId: string; readonly rev: number; readonly fileName: string },
): Promise<LocalReportSaveResult | undefined> {
  let stats;
  try {
    stats = await lstat(targetPath);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new SaveFailed('correlation_mismatch', `Existing target ${expected.fileName} is not a regular file`);
  }
  const content = await readFile(targetPath, 'utf8');
  const parsed = parseCorrelationTrailer(content);
  if (
    parsed === undefined
    || parsed.key !== expected.correlationKey
    || parsed.reportId !== expected.reportId
    || parsed.rev !== expected.rev
  ) {
    throw new SaveFailed('correlation_mismatch', `Existing file ${expected.fileName} does not match expected correlation key`);
  }
  return {
    status: 'already_saved',
    correlationKey: expected.correlationKey,
    fileName: expected.fileName,
    reportId: expected.reportId,
    rev: expected.rev,
    reconciled: true,
  };
}

/** Serializes writes to the same `(canonicalDir, fileName)` within a single lock table. */
type PathLockTable = Map<string, Promise<unknown>>;

async function withPathLock<T>(locks: PathLockTable, key: string, work: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = prev.then(() => gate, () => gate);
  locks.set(key, tail);
  await prev.catch(() => {});
  try {
    return await work();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}

export interface WriteLocalReportAtomicOptions {
  readonly outputDir: string;
  readonly botId: string;
  readonly reportId: string;
  readonly rev: number;
  readonly format: LocalReportSaveFormat;
  readonly cardId: string;
  readonly readReport: () => ReportRecord | undefined;
  readonly renderBlock?: ReportBlockMarkdownRenderer;
  readonly signal: AbortSignal;
  readonly hooks?: LocalReportSaveHooks;
  /** Optional lock table of the extension; defaults to an isolated call-local table. */
  readonly pathLocks?: PathLockTable;
}

/**
 * Executes one controlled, idempotent, single-file local report save:
 * 1. Computes deterministic correlation key and `<reportId>-rev<rev>-<key16>.md`.
 * 2. Reconciles any existing file via EOF trailer read-back (refuses duplicate save / overwrite).
 * 3. Re-checks the pinned `(reportId, rev)` in HostStore before writing.
 * 4. Writes sibling temp (`O_CREAT|O_EXCL|O_WRONLY`, `0o600`), `fsync`s, commits via fail-if-exists `link`+`unlink`,
 *    cleans up temp in `finally`, and reads back the committed trailer.
 */
export async function writeLocalReportAtomic(options: WriteLocalReportAtomicOptions): Promise<LocalReportSaveResult> {
  const { outputDir, botId, reportId, rev, format, cardId, readReport, renderBlock, signal, hooks } = options;
  assertValidReportRef(reportId, rev, format);
  if (signal.aborted) {
    throw new SaveRefused('cancelled', 'It was stopped before local save started');
  }
  const correlationKey = localReportSaveCorrelationKey({ botId, reportId, rev, format });
  const fileName = localReportSaveFilename(reportId, rev, correlationKey);
  const trailer = formatCorrelationTrailer(correlationKey, reportId, rev);

  const canonicalDir = await ensureControlledOutputDir(outputDir)
    .catch((error: unknown) => { const { code, words } = saveFailure(error); throw new SaveRefused(code, words); });
  const targetPath = path.join(canonicalDir, fileName);
  if (path.dirname(targetPath) !== canonicalDir || path.basename(targetPath) !== fileName) {
    throw new SaveRefused('invalid_output_dir', 'Target filename escaped controlled output directory');
  }

  const locks = options.pathLocks ?? new Map<string, Promise<unknown>>();
  const committedResult = await withPathLock(locks, `${canonicalDir}\0${fileName}`, async () => {
    if (signal.aborted) {
      throw new SaveRefused('cancelled', 'It was stopped before local save started');
    }
    const existing = await readAndReconcileTarget(targetPath, { correlationKey, reportId, rev, fileName })
      .catch((error: unknown) => { const { code, words } = saveFailure(error); throw new SaveRefused(code, words); });
    if (existing !== undefined) return existing;

    const report = readReport();
    if (!report) {
      throw new SaveRefused('report_not_found', `Report ${reportId} not found`);
    }
    if (report.record.rev !== rev) {
      throw new SaveRefused('report_revision_changed', `Report ${reportId} is at rev ${report.record.rev}, expected rev ${rev}`);
    }

    const rendered = reportMarkdown(report, renderBlock === undefined ? undefined : { renderBlock });
    const body = rendered.markdown.trimEnd();
    const heading = rendered.title.trim() === '' ? reportId : rendered.title.replace(/[\r\n]+/gu, ' ').trim();
    const payload = body === ''
      ? `# ${heading}\n\n${trailer}\n`
      : `# ${heading}\n\n${body}\n\n${trailer}\n`;

    if (signal.aborted) {
      throw new SaveRefused('cancelled', 'It was stopped before local save write');
    }

    const tmpPath = path.join(canonicalDir, `.${fileName}.${randomBytes(8).toString('hex')}.tmp`);
    let fh: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fh = await open(tmpPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      await fh.writeFile(payload, 'utf8');
      await fh.sync();
      await fh.close();
      fh = undefined;

      await hooks?.beforeCommit?.({ cardId, tmpPath, targetPath, correlationKey, signal });
      if (signal.aborted) {
        throw new SaveRefused('cancelled', 'It was stopped before local save commit');
      }

      let committed = false;
      try {
        await link(tmpPath, targetPath);
        committed = true;
      } catch (error) {
        const code = errnoOf(error);
        if (code === 'EEXIST') {
          // Never overwrite via rename(): reconcile existing artifact via EOF trailer read-back.
          const raced = await readAndReconcileTarget(targetPath, { correlationKey, reportId, rev, fileName });
          if (raced !== undefined) return raced;
          throw new SaveFailed('correlation_mismatch', `Existing file ${fileName} disappeared during reconciliation`);
        }
        if (code !== undefined && FALLBACK_LINK_ERRNOS.has(code)) {
          // Non-overwriting fallback only when link() is unsupported on the filesystem.
          let directFh: Awaited<ReturnType<typeof open>> | undefined;
          try {
            directFh = await open(targetPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
            await directFh.writeFile(payload, 'utf8');
            await directFh.sync();
            await directFh.close();
            directFh = undefined;
            committed = true;
          } catch (fallbackError) {
            if (directFh !== undefined) await directFh.close().catch(() => {});
            if (errnoOf(fallbackError) === 'EEXIST') {
              const raced = await readAndReconcileTarget(targetPath, { correlationKey, reportId, rev, fileName });
              if (raced !== undefined) return raced;
            }
            throw fallbackError;
          }
        } else {
          throw error;
        }
      }

      if (committed) {
        await unlink(tmpPath).catch(() => {});
        const verified = await readAndReconcileTarget(targetPath, { correlationKey, reportId, rev, fileName });
        if (verified === undefined) {
          throw new SaveFailed('correlation_mismatch', `Committed file ${fileName} could not be verified on read-back`);
        }
      }
      return {
        status: 'saved' as const,
        correlationKey,
        fileName,
        reportId,
        rev,
        reconciled: false,
      };
    } finally {
      if (fh !== undefined) await fh.close().catch(() => {});
      await unlink(tmpPath).catch(() => {});
    }
  });

  if (committedResult.status === 'saved') {
    await hooks?.afterCommit?.({ cardId, targetPath, correlationKey, signal });
  }
  return committedResult;
}

const saveFailure = (error: unknown): SaveFailed =>
  error instanceof SaveFailed ? error : new SaveFailed('local_save_failed', failureText('The report could not be saved', error));

/**
 * What the folder says about a save: the saved file, `absent`, or `unclear` when the folder is not there or holds something
 * else under this name. It waits for a save that still writes, and it creates nothing.
 */
async function lookForSave(outputDir: string, botId: string, draft: LocalReportSaveDraft, pathLocks: PathLockTable): Promise<LocalReportSaveResult | 'absent' | 'unclear'> {
  const { reportId, rev } = draft;
  const correlationKey = localReportSaveCorrelationKey({ botId, ...draft });
  const fileName = localReportSaveFilename(reportId, rev, correlationKey);
  try {
    const folder = path.resolve(outputDir);
    if (!(await lstat(folder)).isDirectory()) return 'unclear';
    const canonicalDir = await realpath(folder);
    return await withPathLock(pathLocks, `${canonicalDir}\0${fileName}`, async () =>
      await readAndReconcileTarget(path.join(canonicalDir, fileName), { correlationKey, reportId, rev, fileName }) ?? 'absent');
  } catch {
    return 'unclear';
  }
}

/** Saves one version of a report into one folder, at most once. */
export function createLocalReportSaveExtension(options: LocalReportSaveExtensionOptions): ConfirmableExtension {
  const { extensionId, outputDir } = options;
  const actionId = options.actionId ?? 'save_local_report';
  if (!logicalId(extensionId) || !logicalId(actionId)) {
    throw new Error('Local report save extensionId and actionId must be valid logical ids');
  }
  assertNoTraversal(outputDir);
  const title = sanitizeCardDisplayText(options.title ?? 'Save report locally', 120);
  const targetLabel = sanitizeCardDisplayText(options.targetLabel ?? 'Local exports', 120);
  if (title === undefined || targetLabel === undefined) {
    throw new Error('Local report save title and targetLabel must be sanitized display text without local paths');
  }
  const action = `${extensionId}/${actionId}`;
  const definition: ActionDefinition = {
    about: {
      name: action,
      description: 'Saves one version of a report as a Markdown file on the computer of the owner.',
      inputSchema: JSON.stringify({
        type: 'object',
        additionalProperties: false,
        required: ['reportId', 'rev', 'format'],
        properties: {
          reportId: { type: 'string', minLength: 2, maxLength: 32 },
          rev: { type: 'integer', minimum: 1, maximum: 1_000_000 },
          format: { type: 'string', enum: [LOCAL_REPORT_SAVE_FORMAT] },
        },
      }),
    },
    connector: null,
    repeatable: false,
    limitMs: options.runDeadlineMs ?? LOCAL_REPORT_SAVE_RUN_DEADLINE_MS,
  };

  return {
    extensionId,
    actions: ({ store, changed, askedBy }) => {
      const pathLocks: PathLockTable = new Map();

      const look = async (botId: string, draft: LocalReportSaveDraft, absent: SaveFailed): Promise<Outcome> => {
        const found = await lookForSave(outputDir, botId, draft, pathLocks);
        if (found === 'absent') return notDone(absent.code, absent.words);
        if (found === 'unclear') return { kind: 'unknown', why: 'the folder does not say if the report was saved' };
        return { kind: 'done', receipt: JSON.stringify(found) };
      };

      const run = async (call: Call): Promise<Outcome> => {
        const asker = await askedBy(call);
        if (asker === null) return notDone('card_gone', 'The card is not there any more');
        const draft = JSON.parse(call.input) as LocalReportSaveDraft;
        try {
          const saved = await writeLocalReportAtomic({
            outputDir, botId: asker.bot, ...draft, cardId: call.key, signal: call.signal, pathLocks,
            readReport: () => store.report(asker.bot, draft.reportId),
            ...(options.renderBlock === undefined ? {} : { renderBlock: options.renderBlock }),
            ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
          });
          changed();
          return { kind: 'done', receipt: JSON.stringify(saved) };
        } catch (error) {
          const failure = saveFailure(error);
          return failure instanceof SaveRefused ? notDone(failure.code, failure.words) : look(asker.bot, draft, failure);
        }
      };

      return {
        actions: [{
          definition,
          check: input => REPORT_ID_PATTERN.test((JSON.parse(input) as LocalReportSaveDraft).reportId)
            ? null
            : 'This is no id of a report. It is an r with a number, for example r1.',
          run,
          find: async call => {
            const asker = await askedBy(call);
            return asker === null
              ? { kind: 'unknown', why: 'nobody knows which Bot asked' }
              : look(asker.bot, JSON.parse(call.input) as LocalReportSaveDraft, new SaveFailed('local_save_failed', 'The report was not saved'));
          },
        }],
        offer: () => ({ names: [action], draftChoices: {} }),
        face: ({ proposal }, end, botId) => {
          if (proposal.kind !== 'action' || proposal.action.name !== action) return null;
          const { reportId, rev, format } = JSON.parse(proposal.draft) as LocalReportSaveDraft;
          const fileName = localReportSaveFilename(reportId, rev, localReportSaveCorrelationKey({ botId, reportId, rev, format }));
          const spec = store.report(botId, reportId)?.spec;
          const root = spec?.elements.find(element => element.id === spec.root);
          const reportTitle = sanitizeCardDisplayText(root?.type === 'report_root' ? root.props.title : undefined, 100) ?? reportId;
          const receipt = end === null ? null : receiptOf(end);
          const subject: ExtensionCardSubject = {
            kind: 'extension', extensionId, action, title, target: fileName, report: { reportId, rev },
            fields: [
              { label: 'Report', value: `${reportTitle} (${reportId}, rev ${rev})` },
              { label: 'Format', value: format },
              { label: 'Destination', value: targetLabel },
              { label: 'File', value: fileName },
            ],
            risk: options.risk ?? 'medium',
            ...(receipt === null ? {} : { resultSummary: summaryOf(JSON.parse(receipt) as LocalReportSaveResult) }),
          };
          return { subject, undoability: 'not-undoable' };
        },
        guidance: options.guidance
          ?? `When the owner should approve saving a verified report revision locally, propose confirmable_action ${action} with { reportId, rev, format: "markdown" }.`,
      };
    },
  };
}

const summaryOf = ({ reconciled, reportId, rev, fileName }: LocalReportSaveResult): string =>
  `${reconciled ? 'Already saved' : 'Saved'} ${reportId} rev ${rev} (${fileName})`;
