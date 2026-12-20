import { open } from 'node:fs/promises';
import path from 'node:path';
import type { ToolAuthorizationGate, ToolAuthorizationVerdict, ToolCall } from '../../tool-authorization.js';
import type { NativeArtifactHost } from '../../types.js';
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
const ADMISSION_TIMEOUT_MS = 30_000;
const ONE_FILE = 'Write one self-contained page to a local .html file and publish it with file_path (add url to update an existing artifact).'
  + ' Artifact types, extra files and edits are not available here.';

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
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
  /** The task's own gate, when it has one, with the artifact rules in front of it. */
  readonly gate: ToolAuthorizationGate;

  constructor(host: NativeArtifactHost, taskGate?: ToolAuthorizationGate) {
    this.#host = host;
    this.gate = {
      timeoutMs: taskGate?.timeoutMs ?? ADMISSION_TIMEOUT_MS,
      authorize: async (call, resolveMcpIdentity) => {
        // `quickstart` publishes nothing: it returns Claude's own page rules.
        const page = call.toolName === CLAUDE_ARTIFACT_TOOL && call.input.action !== 'quickstart' ? await this.#admit(call) : undefined;
        if (page !== undefined && 'decision' in page) return page;
        const verdict = await taskGate?.authorize(call, resolveMcpIdentity) ?? { decision: 'allow' };
        if (page !== undefined && verdict.decision === 'allow') this.#publishing.set(call.toolCallId, page);
        return verdict;
      },
    };
  }

  /** The page Claude may publish, or the refusal it reads. */
  async #admit({ input, cwd }: ToolCall): Promise<{ readonly file: string; readonly html: string } | ToolAuthorizationVerdict> {
    const { action, file_path: target } = input;
    if ((action !== undefined && action !== 'publish') || typeof target !== 'string' || !/\.html?$/i.test(target)
      || ['type_url', 'files', 'edits'].some(key => input[key] !== undefined)) return deny(ONE_FILE);
    const file = path.resolve(cwd, target);
    let html: string;
    try {
      html = await readPage(file);
    } catch (error) {
      return deny(`The page could not be read: ${errorMessage(error)}`);
    }
    const url = typeof input.url === 'string' ? input.url : this.#urls.get(file);
    const refusal = await this.#host.admit({ html, ...(url === undefined ? {} : { url }) });
    return refusal === undefined ? { file, html } : deny(refusal);
  }

  /** Reports a finished publish. A Host failure leaves the Turn running: the page is already on claude.ai. */
  async observe(message: ClaudeStreamMessage): Promise<void> {
    const content = message.type === 'user' ? (message.message as { content?: unknown } | undefined)?.content : undefined;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!record(block) || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
      const page = this.#publishing.get(block.tool_use_id);
      if (page === undefined) continue;
      this.#publishing.delete(block.tool_use_id);
      if (block.is_error === true) continue;
      const result = message.tool_use_result;
      try {
        if (!record(result) || typeof result.url !== 'string' || typeof result.title !== 'string') {
          throw new Error('Claude reported no artifact URL');
        }
        this.#urls.set(page.file, result.url);
        await this.#host.published({ html: page.html, url: result.url, title: result.title });
      } catch (error) {
        console.error(`[byok/client] a published Claude artifact was not handed to the Host: ${errorMessage(error)}`);
      }
    }
  }
}
