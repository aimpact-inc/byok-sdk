import { afterEach, expect, it } from 'vitest';
import type { ExecutionTemplate } from '@byok-sdk/host';
import { HostLedger } from '@byok-sdk/host/node';
import { botLedgerOptions } from './compaction';
import { BotCollaboration, type BotOptions } from './host';
import { template } from './k4-fixtures.test-support';
import { testProviderOptions } from './provider-options.test-support';
import { COORDINATOR_SYSTEM_PROMPT } from './rules/schema';

const device = 'device';
const server = {
  executions: { submit: async () => ({}) },
  tasks: { offer: async () => undefined, deviceTerminal: async () => undefined, attempt: async () => undefined, cancel: async () => undefined },
  wakes: { pending: async () => [], schedule: async () => undefined, cancel: async () => undefined },
  enqueueAgentHomeProjection: async () => undefined,
  readAgentHomeProjection: async () => undefined,
} as unknown as ConstructorParameters<typeof BotCollaboration>[0];

let ledger: HostLedger | undefined;
let host: BotCollaboration | undefined;
afterEach(async () => {
  await host?.close();
  ledger?.close();
  host = ledger = undefined;
});

function open(options: Partial<BotOptions> = {}): BotCollaboration {
  ledger ??= new HostLedger(':memory:', 'tenant', botLedgerOptions);
  host = new BotCollaboration(server, ledger, {
    ...testProviderOptions(), botId: 'main', execution: template(device), team: 'external', persona: 'external',
    connector: { start: () => {} }, dreaming: false, ...options,
  });
  return host;
}

function withInstruction(instruction: ExecutionTemplate['payload']['instruction']): ExecutionTemplate {
  const base = template(device);
  return { ...base, payload: { ...base.payload, instruction } };
}

const PRESENTATION = 'Show figures with the render_widget tool.';

it("puts the template's instruction after the role prompt of every frozen Bot Turn, and setModels changes it for later Turns", async () => {
  const bot = open({ models: { default: withInstruction(PRESENTATION) } });
  await bot.applyTeam({ revision: 1, bots: [{ id: 'main', name: 'main', role: 'Helper', persona: 'Persona', model: 'default', mainBot: true, profileRevision: '1' }] });
  await bot.personaReady('main', '1');
  const first = await bot.input('first', 'HSI today?', { threadId: bot.mainThreadId('main') });
  const instruction = String(bot.core.intent(first)?.execution.payload.instruction);
  expect(instruction.startsWith(`${COORDINATOR_SYSTEM_PROMPT}\n\n${PRESENTATION}\n\nRequest:\nHSI today?`)).toBe(true);

  await bot.setModels({ default: withInstruction('Answer in short sentences.') });
  const second = await bot.input('second', 'And now?', { threadId: bot.mainThreadId('main') });
  const next = String(bot.core.intent(second)?.execution.payload.instruction);
  expect(next).toContain('\n\nAnswer in short sentences.\n\nRequest:\n');
  expect(next).not.toContain(PRESENTATION);
});

it('refuses a template whose instruction is a blob reference or too long for instructionMaxBytes', async () => {
  const blob = { blobRef: { blobId: 'b', contentHash: `sha256:${'0'.repeat(64)}`, size: 1, contentType: 'text/plain' } };
  expect(() => open({ models: { default: withInstruction(blob) } })).toThrow('The instruction of model default must be text');
  ledger?.close(); ledger = undefined; host = undefined;
  const bot = open({ models: { default: withInstruction(PRESENTATION) } });
  await expect(bot.setModels({ default: withInstruction('x'.repeat(70_000)) })).rejects.toThrow('The instruction of model default needs instructionMaxBytes');
  await expect(bot.setModels({ default: withInstruction(blob) })).rejects.toThrow('must be text');
});
