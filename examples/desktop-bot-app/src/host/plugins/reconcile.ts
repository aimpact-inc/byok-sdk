/**
 * Plugin writes whose outcome is unknown (manifest proposal D3 item 2, PRD §6.2 step 5). The Host records each write
 * before it sends it. When the call ends without the service's answer (revoked, cut off, timed out), the record stays
 * and the Host reads the write back through the connection it used, with its idempotency key: the same account and
 * the same target. A write is never sent again from here; when the read-back cannot run, a person checks it.
 */
import type { McpRemoteClient } from '@byok-sdk/client';
import type { CompiledPluginWriteBinding } from '@byok-sdk/client/plugin-profile';

type CallToolResult = Awaited<ReturnType<McpRemoteClient['callTool']>>;

/** Where plugin writes are recorded. The service keeps it in the installed-plugin record. */
export interface PluginWriteJournal {
  /** Record the attempt before it is sent. If it cannot be recorded this throws, and the write is not sent. */
  begin(write: CompiledPluginWriteBinding, args: Readonly<Record<string, unknown>>): Promise<string>;
  /** The service answered, with a result or a refusal: the outcome is known. */
  answered(id: string): Promise<void>;
  /** The call ended without the service's answer. */
  unanswered(id: string): Promise<void>;
}

/**
 * The client the task gateway gets for one plugin binding, with each declared write recorded around its call. Reads
 * pass through untouched.
 */
export function journaledClient(
  client: McpRemoteClient, writes: readonly CompiledPluginWriteBinding[], journal: PluginWriteJournal,
): McpRemoteClient {
  return {
    serverInfo: () => client.serverInfo(),
    listTools: signal => client.listTools(signal),
    close: () => client.close(),
    async callTool(name, args, options) {
      const write = writes.find(candidate => candidate.tool === name);
      if (write === undefined) return client.callTool(name, args, options);
      const id = await journal.begin(write, args ?? {});
      let result: CallToolResult;
      try {
        result = await client.callTool(name, args, options);
      } catch (error) {
        await journal.unanswered(id);
        throw error;
      }
      await journal.answered(id);
      return result;
    },
  };
}

/** The part of a write's arguments the record keeps: its idempotency key, when it has one. */
export function writeKey(
  write: CompiledPluginWriteBinding, args: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string | number | boolean>> | undefined {
  const field = write.idempotencyKeyField;
  if (field === undefined) return undefined;
  const value = args[field];
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? { [field]: value } : undefined;
}

/** The longest read-back answer the record keeps for the person to read. */
const ANSWER_MAX = 4000;

/** What the service's read-back said, as the plain text it answered. */
export function readBackAnswer(result: CallToolResult): string {
  const text = (result.content as readonly { readonly type: string; readonly text?: unknown }[])
    .flatMap(block => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
    .join('\n')
    .trim();
  return text.length > ANSWER_MAX ? `${text.slice(0, ANSWER_MAX - 1)}…` : text;
}

/**
 * Read one unknown write back. `answered` carries the service's own words; `unknown` means the read-back could not
 * run or failed, and a person has to check with the service. Nothing here sends the write.
 */
export async function reconcileWrite(
  readBack: (write: CompiledPluginWriteBinding, args: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<CallToolResult>,
  attempt: { readonly write: CompiledPluginWriteBinding; readonly key?: Readonly<Record<string, string | number | boolean>> },
  signal: AbortSignal,
): Promise<{ readonly outcome: 'answered'; readonly answer: string } | { readonly outcome: 'unknown'; readonly error?: unknown }> {
  if (attempt.write.recovery !== 'read-back' || attempt.key === undefined) return { outcome: 'unknown' };
  try {
    const result = await readBack(attempt.write, attempt.key, signal);
    if (result.isError === true) return { outcome: 'unknown', error: new Error(readBackAnswer(result)) };
    return { outcome: 'answered', answer: readBackAnswer(result) };
  } catch (error) {
    return { outcome: 'unknown', error };
  }
}
