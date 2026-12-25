import { promises as fs } from 'node:fs';
import { createReadToolDefinition, type ExtensionFactory, type ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { folderEntries, folderListing } from '../../platform/folder-listing.js';

const LONG_LINE_BASH_HINT = /^(\[Line \d+ is [^,\]]+, exceeds [^,\]]+ limit)\. Use bash: sed -n '\d+p' [\s\S]* \| head -c \d+(\])$/u;

function stripLongLineBashHint(text: string): string {
  return text.replace(LONG_LINE_BASH_HINT, '$1$2');
}

function hasFirstLineLimit(details: unknown): boolean {
  if (!details || typeof details !== 'object') return false;
  const truncation = (details as { truncation?: unknown }).truncation;
  return Boolean(truncation && typeof truncation === 'object'
    && (truncation as { firstLineExceedsLimit?: unknown }).firstLineExceedsLimit === true);
}

/**
 * Lets Pi's own `read` list a folder, with the limits that it has for a file.
 * It answers after `read` failed on the folder, so the tool stays the one of
 * Pi and the tool list of a session does not change. A refused call never gets
 * here: Pi calls this only for a tool that ran.
 *
 * When commands are refused, this also strips the "Use bash: sed ..." hint on
 * lines over 50 KB so `read` does not suggest a command that will be refused.
 */
export function createPiFolderReadExtension(options: { readonly commandsRefused?: boolean } = {}): ExtensionFactory {
  return (pi) => {
    pi.on('tool_result', async (event, context) => {
      if (event.toolName !== 'read') return undefined;
      if (!event.isError) {
        if (options.commandsRefused !== true || !hasFirstLineLimit(event.details)) return undefined;
        let changed = false;
        const content = event.content.map(part => {
          if (part.type !== 'text') return part;
          const next = stripLongLineBashHint(part.text);
          if (next === part.text) return part;
          changed = true;
          return { ...part, text: next };
        });
        if (!changed) return undefined;
        const structuredContent = typeof event.structuredContent === 'string'
          ? stripLongLineBashHint(event.structuredContent)
          : undefined;
        return { content, ...(structuredContent === undefined ? {} : { structuredContent }) };
      }
      if (!event.content.some(part => part.type === 'text' && (part.text.includes('EISDIR') || (process.platform === 'win32' && part.text.includes('EPERM'))))) {
        return undefined;
      }
      let isFolder = false;
      const read = createReadToolDefinition(context.cwd, { operations: {
        access: async (targetPath) => {
          isFolder = (await fs.stat(targetPath)).isDirectory();
          if (!isFolder) throw new Error('not a folder');
        },
        readFile: async targetPath => Buffer.from(folderListing(await folderEntries(targetPath, context.signal))),
      } });
      try {
        // SAFETY: Pi validated this input for the call that failed.
        const result = await read.execute(event.toolCallId, event.input as Parameters<typeof read.execute>[1], context.signal, undefined, context as ExtensionToolContext);
        return {
          content: result.content,
          details: result.details,
          ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
          isError: false,
        };
      } catch (error) {
        return isFolder ? { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } : undefined;
      }
    });
  };
}
