import { client, methods, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import { acpThoughtLevelOption, asRecord, asRecordList, startAcpProcess, withAcpDeadline } from './acp-vendor.js';
import { CURSOR_ACP_ARGS, CURSOR_ACP_CLIENT_META } from './cursor-acp-profile.js';
import type { ModelReader } from './oar-reader-contract.js';
import type { RuntimeModelEntry } from './runtime-reader-types.js';

const LIST_MODELS = 'cursor/list_available_models';

function modelEntry(model: Readonly<Record<string, unknown>>): RuntimeModelEntry[] {
  const id = model.value;
  if (typeof id !== 'string' || !id.trim()) return [];
  const displayName = typeof model.name === 'string' && model.name.trim() && model.name !== id ? model.name : undefined;
  const effort = acpThoughtLevelOption({ configOptions: model.configOptions });
  const effortLevels = asRecordList(effort?.options).flatMap(option => typeof option.value === 'string' && option.value.trim() ? [option.value] : []);
  const defaultEffort = typeof effort?.currentValue === 'string' && effortLevels.includes(effort.currentValue) ? effort.currentValue : undefined;
  return [{ id, ...(displayName === undefined ? {} : { displayName }),
    ...(effortLevels.length === 0 ? {} : { effortLevels }), ...(defaultEffort === undefined ? {} : { defaultEffort }) }];
}

export const cursorListModels: ModelReader = async (installation, reader = {}) => {
  // The host owns and awaits process-tree disposal on success, failure, and cancellation.
  const timeoutMs = reader.timeoutMs ?? 30_000;
  const env = reader.env === undefined ? undefined : Object.fromEntries(
    Object.entries(reader.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
  const runtime = startAcpProcess(installation.command, CURSOR_ACP_ARGS, client({ name: 'byok' }), {
    ...(env === undefined ? {} : { env }),
  });
  try {
    const initialize = methods.agent.initialize;
    await withAcpDeadline(runtime, initialize, timeoutMs, options => runtime.connection.agent.request(initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, _meta: CURSOR_ACP_CLIENT_META },
    }, options));
    const result = await withAcpDeadline(runtime, LIST_MODELS, timeoutMs,
      options => runtime.connection.agent.request(LIST_MODELS, {}, options));
    return { kind: 'ok', models: asRecordList(asRecord(result)?.models).flatMap(modelEntry) };
  } catch (error) {
    if (error instanceof RequestError && error.code === -32_000) return { kind: 'unauthenticated' };
    if (error instanceof RequestError && error.code === -32_601) return { kind: 'unsupported', reason: 'Cursor ACP model catalog unavailable' };
    throw error;
  }
};
