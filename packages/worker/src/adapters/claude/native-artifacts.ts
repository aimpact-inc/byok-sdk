import { open } from 'node:fs/promises';
import path from 'node:path';
import type { ToolAuthorizationGate, ToolAuthorizationVerdict } from '@byok-sdk/runtime';
import type { ToolAuthorizationCall } from '@byok-sdk/runtime/internal';
import type { NativeArtifactHost } from '@byok-sdk/runtime';
import { record } from '../shared-rules.js';
import type { ClaudeStreamMessage } from './projection.js';

export const CLAUDE_ARTIFACT_TOOL = 'Artifact';

/**
 * Claude Code offers `Artifact` under `-p` only with the first variable. The other two keep the CLI from opening a
 * browser and from changing the file inside the publish call, after {@link ClaudeNativeArtifacts} has read it.
 */
export const CLAUDE_ARTIFACT_ENV = {
  CLAUDE_CODE_ARTIFACT: '1',
  CLAUDE_CODE_ARTIFACT_AUTO_OPEN: '0',
  CLAUDE_CODE_ARTIFACT_PUBLISH_EDITS: '0',
} as const;

/** The other artifact tools serve typed artifacts, whose content never exists as a local HTML file. */
const CLAUDE_TYPED_ARTIFACT_TOOLS = ['ArtifactComments', 'ArtifactData', 'ArtifactCheck'] as const;

/**
 * The artifact tools a task is denied. A Host that keeps published pages must see every publish, so a task it cannot
 * serve loses `Artifact` too, even when the user's own Claude settings turn it on.
 */
export function deniedArtifactTools(host: NativeArtifactHost | undefined, artifacts: ClaudeNativeArtifacts | undefined): readonly string[] {
  if (host === undefined) return [];
  return artifacts === undefined ? [CLAUDE_ARTIFACT_TOOL, ...CLAUDE_TYPED_ARTIFACT_TOOLS] : CLAUDE_TYPED_ARTIFACT_TOOLS;
}

/** Claude's own limit for a published page. */
const MAX_PAGE_BYTES = 16 * 1024 * 1024;
/** Time the artifact rules may add after the task's own gate has decided. */
const ADMISSION_TIMEOUT_MS = 30_000;
const PUBLISH_WAIT_MS = 10_000;
const ONE_FILE = 'Write one self-contained page to a local .html file and publish it with file_path (add url to update an existing artifact).'
  + ' Artifact types, extra files and edits are not available here.';

/** Claude Code also uploads the local image that this `<link rel>` names, and the Host never sees that image. */
const THUMBNAIL_REL = /artifact-thumbnail/i;

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
/** They send no page to claude.ai; `quickstart` returns Claude's own page rules. Any other action, known or not, must be one page. */
const READ_ACTIONS: ReadonlySet<unknown> = new Set([
  'quickstart', 'list', 'list_types', 'list_files', 'list_assets', 'describe_type', 'read', 'read_file', 'read_asset', 'status',
]);

const deny = (reason: string): ToolAuthorizationVerdict => ({ decision: 'deny', code: 'tool_authorization_denied', reason });

async function readPage(file: string): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_PAGE_BYTES) throw new Error(`it must be a regular file of at most ${MAX_PAGE_BYTES} bytes`);
    return new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile());
  } finally {
    await handle.close();
  }
}

/**
 * Hands the pages Claude publishes with its own `Artifact` tool to the Host. The page is read once, in the PreToolUse
 * hook, so the Host keeps the bytes it admitted even when Claude edits the file again.
 */
export class ClaudeNativeArtifacts {
  readonly #host: NativeArtifactHost;
  readonly #publishing = new Map<string, { readonly file: string; readonly html: string }>();
  /** Claude republishes a file to the same address without naming it, so the Host is told which page that is. */
  readonly #urls = new Map<string, string>();
  /** The publish between its admission and its save. The next one waits, so the Host never admits two for one free slot. */
  #current: { readonly id: string; readonly settled: Promise<void>; readonly settle: () => void } | undefined;
  /** The task's own gate, when it has one, then the artifact rules for a call it allows. */
  readonly gate: ToolAuthorizationGate;

  constructor(host: NativeArtifactHost, taskGate?: ToolAuthorizationGate) {
    this.#host = host;
    this.gate = {
      timeoutMs: ADMISSION_TIMEOUT_MS + (taskGate?.timeoutMs ?? 0),
      authorize: async (call, resolveMcpIdentity) => {
        // The page is read after any approval wait, so the Host decides on what Claude is about to upload.
        const verdict = await taskGate?.authorize(call, resolveMcpIdentity) ?? { decision: 'allow' };
        if (verdict.decision !== 'allow' || call.toolName !== CLAUDE_ARTIFACT_TOOL) return verdict;
        const granted: ToolAuthorizationVerdict = { ...verdict, granted: true };
        if (READ_ACTIONS.has(call.input.action)) return granted;
        if (!await this.#claim(call.toolCallId)) return deny('Another page is still being published. Publish one page at a time.');
        let allowed = false;
        try {
          const page = await this.#admit(call);
          if ('decision' in page) return page;
          allowed = true;
          this.#publishing.set(call.toolCallId, page);
          return granted;
        } finally {
          if (!allowed) this.#release(call.toolCallId);
        }
      },
    };
  }

  async #claim(id: string): Promise<boolean> {
    const deadline = Date.now() + PUBLISH_WAIT_MS;
    while (this.#current !== undefined) {
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<true>(resolve => { timer = setTimeout(resolve, deadline - Date.now(), true); });
      const late = await Promise.race([this.#current.settled, expired]);
      clearTimeout(timer);
      if (late) return false;
    }
    const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
    this.#current = { id, settled, settle };
    return true;
  }

  /** Without an id, releases whatever publish the Turn left behind. */
  #release(id?: string): void {
    if (this.#current === undefined || (id !== undefined && this.#current.id !== id)) return;
    this.#current.settle();
    this.#current = undefined;
  }

  /** The page Claude may publish, or the refusal it reads. */
  async #admit({ input, cwd }: ToolAuthorizationCall): Promise<{ readonly file: string; readonly html: string } | ToolAuthorizationVerdict> {
    const { action, file_path: target } = input;
    if ((action !== undefined && action !== 'publish') || typeof target !== 'string' || !/\.html?$/i.test(target)
      || ['type_url', 'files', 'edits', 'asset', 'from_url'].some(key => input[key] !== undefined)) return deny(ONE_FILE);
    const file = path.resolve(cwd, target);
    let html: string;
    try {
      html = await readPage(file);
    } catch (error) {
      return deny(`The page could not be read: ${errorMessage(error)}`);
    }
    if (THUMBNAIL_REL.test(html)) return deny('A custom thumbnail is an extra file. Remove the artifact-thumbnail link from the page and publish it again.');
    const url = typeof input.url === 'string' ? input.url : this.#urls.get(file);
    const refusal = await this.#host.admit({ html, ...(url === undefined ? {} : { url }) });
    return refusal === undefined ? { file, html } : deny(refusal);
  }

  /** Reports a finished publish. A Host failure leaves the Turn running: the page is already on claude.ai. */
  async observe(message: ClaudeStreamMessage): Promise<void> {
    if (message.type === 'result') this.#release();
    const content = message.type === 'user' ? (message.message as { content?: unknown } | undefined)?.content : undefined;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!record(block) || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
      const page = this.#publishing.get(block.tool_use_id);
      if (page === undefined) continue;
      this.#publishing.delete(block.tool_use_id);
      const result = message.tool_use_result;
      try {
        if (block.is_error === true) continue;
        if (!record(result) || typeof result.url !== 'string') throw new Error('Claude reported no artifact URL');
        this.#urls.set(page.file, result.url);
        await this.#host.published({ html: page.html, url: result.url, ...(typeof result.title === 'string' ? { title: result.title } : {}) });
      } catch (error) {
        console.error(`[byok/client] a published Claude artifact was not handed to the Host: ${errorMessage(error)}`);
      } finally {
        this.#release(block.tool_use_id);
      }
    }
  }
}
