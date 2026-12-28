import type { McpRemoteClient } from '@byok-sdk/runtime';
import { z } from 'zod';

const page = z.object({ id: z.string().min(1), url: z.url({ protocol: /^https$/ }) });
const created = z.object({ pages: z.tuple([page]) });
const uploadTicket = z.object({ upload_url: z.url(), upload_headers: z.record(z.string(), z.string()) });
const uploaded = z.object({ status: z.literal('uploaded'), suggested_markdown: z.string().min(1) });

const CREATE_PAGE = 'notion-create-pages';
const UPDATE_PAGE = 'notion-update-page';
const CREATE_UPLOAD = 'notion-create-file-upload';

/** Notion reports the target page as deleted, archived or not found. */
export class NotionPageGoneError extends Error {}

export class NotionApi {
  private constructor(private readonly client: McpRemoteClient, private readonly uploadOrigins: ReadonlySet<string>,
    private readonly tools: Awaited<ReturnType<McpRemoteClient['listTools']>>) {}

  static async connect(client: McpRemoteClient, uploadOrigins: ReadonlySet<string>): Promise<NotionApi> {
    return new NotionApi(client, uploadOrigins, await client.listTools());
  }

  async createPage(title: string, content?: string, parent?: string): Promise<z.infer<typeof page>> {
    const result = await this.#call(CREATE_PAGE, {
      ...(parent === undefined ? {} : { parent: { page_id: parent } }),
      allow_async: false,
      pages: [{ properties: { title }, ...(content === undefined ? {} : { content }) }],
    });
    return created.parse(result).pages[0];
  }

  async replaceContent(pageId: string, content: string): Promise<void> {
    const result = await this.#call(UPDATE_PAGE, { page_id: pageId, command: 'replace_content', new_str: content, allow_async: false });
    if (typeof result === 'object' && result !== null && ('async_task' in result || ('type' in result && result.type === 'async_task'))) {
      throw new Error('Notion returned a background task for a synchronous update');
    }
  }

  async uploadHtml(artifactKey: string, html: string): Promise<string> {
    const filename = `${artifactKey}.html`;
    const ticket = uploadTicket.parse(await this.#call(CREATE_UPLOAD, { filename, content_type: 'text/html' }));
    const target = new URL(ticket.upload_url);
    if (!this.uploadOrigins.has(target.origin) || target.username || target.password) {
      throw new Error('Notion returned an invalid upload URL');
    }
    const body = new FormData();
    body.set('file', new Blob([html], { type: 'text/html' }), filename);
    const response = await fetch(target, {
      method: 'POST', headers: ticket.upload_headers, body, redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Notion could not upload the HTML file (HTTP ${response.status})`);
    }
    return uploaded.parse(await response.json()).suggested_markdown;
  }

  async #call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const toolDefinition = this.tools.find(tool => tool.name === name);
    if (toolDefinition === undefined) throw new Error(`Notion did not advertise ${name}`);
    const result = await this.client.callTool(name, args, { toolDefinition });
    const item = result.content[0];
    if (result.isError) {
      if (item?.type === 'text' && /object_not_found|archived/i.test(item.text)) {
        throw new NotionPageGoneError(`Notion reports the page for ${name} is gone`);
      }
      throw new Error(`Notion refused ${name}`);
    }
    if (item?.type !== 'text') throw new Error(`Notion returned no JSON result for ${name}`);
    return JSON.parse(item.text);
  }
}
