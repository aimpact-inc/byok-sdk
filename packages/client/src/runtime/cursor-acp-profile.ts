import { RequestError } from '@agentclientprotocol/sdk';
import {
  ModelConfirmationError,
  acpReportedModel,
  acpSession,
  asRecord,
  requireByokHost,
  runWithByokOarHost,
  type AcpSessionProfile,
  type StartSession,
} from './acp-vendor.js';

/** Cursor reads the nested outcome for blocking requests. A malformed plan reply triggers a local file write. */
export const CURSOR_SESSIONLESS_REPLIES = Object.freeze({
  'cursor/create_plan': Object.freeze({ outcome: Object.freeze({ outcome: 'rejected' }) }),
  'cursor/ask_question': Object.freeze({ outcome: Object.freeze({ outcome: 'skipped' }) }),
  'cursor/update_todos': Object.freeze({}),
  'cursor/task': Object.freeze({}),
  'cursor/generate_image': Object.freeze({}),
} as const);
export type CursorSessionlessMethod = keyof typeof CURSOR_SESSIONLESS_REPLIES;
export const CURSOR_SESSIONLESS_REQUEST_METHODS = Object.keys(CURSOR_SESSIONLESS_REPLIES) as readonly CursorSessionlessMethod[];
export const CURSOR_ASK_QUESTION_SKIP_OPTION_ID = '__ask_question_skip__';

export function isCursorSessionlessMethod(method: unknown): method is CursorSessionlessMethod {
  return typeof method === 'string' && Object.hasOwn(CURSOR_SESSIONLESS_REPLIES, method);
}

export const CURSOR_ACP_ARGS = ['--force', 'acp'] as const;
export const CURSOR_ACP_CLIENT_META = Object.freeze({ parameterizedModelPicker: true });

const normalizeCursorModel = (model: string): string => (model === 'auto' ? 'default' : model);
const normalizeCursorEffort = (effort: string): string => (effort === 'xhigh' ? 'extra-high' : effort);

const cursorProfile: AcpSessionProfile = {
  args: CURSOR_ACP_ARGS,
  capabilities: { queue: { durable: false }, attribution: 'opaque' },
  requestTimeoutMs: 30_000,
  terminalCapability: false,
  extensionNotifications: CURSOR_SESSIONLESS_REQUEST_METHODS,
  clientCapabilitiesMeta: () => CURSOR_ACP_CLIENT_META,
  // ACP startup discovers existing CLI login. Sending authenticate can start browser login.
  modelViaConfigOption: true,
  async configureModel({ options, setModel, setEffort }) {
    const requestedModel = options.model === undefined ? undefined : normalizeCursorModel(options.model);
    const response = requestedModel === undefined ? undefined : await setModel(requestedModel);
    if (requestedModel !== undefined) {
      const reported = acpReportedModel(response ?? null);
      if (reported !== requestedModel) {
        throw new ModelConfirmationError('Cursor ACP returned a different model', { requested: requestedModel, reported });
      }
    }
    if (options.effort !== undefined) await setEffort(normalizeCursorEffort(options.effort), response);
    return response;
  },
};

const start = acpSession(cursorProfile);

function interceptSessionlessRequest(line: string): { readonly reply: string; readonly notification: string } | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { return undefined; }
  const frame = asRecord(parsed);
  if (frame === null || !isCursorSessionlessMethod(frame.method)) return undefined;
  if (!Object.hasOwn(frame, 'id') || frame.id === undefined) return undefined;
  const params = asRecord(frame.params) ?? {};
  return {
    reply: `${JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: CURSOR_SESSIONLESS_REPLIES[frame.method] })}\n`,
    notification: JSON.stringify({ jsonrpc: '2.0', method: frame.method, params }),
  };
}

/** Cursor runs shell tools itself. A reverse terminal request cannot start a Host process. */
export const cursorSession: StartSession = (installation, options, context) => {
  const host = requireByokHost('cursorSession');
  if (host.spawnLineProcess === undefined) {
    throw new Error('BYOK OAR host scope required for spawnLineProcess');
  }
  const baseSpawn = host.spawnLineProcess;
  const basePermission = host.onAcpPermission;
  return runWithByokOarHost({
    spawnLineProcess(command, args, spawnOptions) {
      const child = baseSpawn(command, args, spawnOptions);
      return {
        ...child,
        onLine(handler) {
          child.onLine((line) => {
            const intercepted = interceptSessionlessRequest(line);
            if (intercepted === undefined) {
              handler(line);
              return;
            }
            handler(intercepted.notification);
            try {
              if (child.writeAcknowledged !== undefined) {
                void child.writeAcknowledged(intercepted.reply).catch(() => {});
              } else {
                child.write(intercepted.reply);
              }
            } catch {
              // Child may already be closed/unwritable when a trailing line drains.
            }
          });
        },
      };
    },
    spawnTerminal() { throw RequestError.methodNotFound('terminal/create'); },
    onAcpPermission(request) {
      if (basePermission !== undefined) return basePermission(request);
      const skip = request.options.find(option => option.optionId === CURSOR_ASK_QUESTION_SKIP_OPTION_ID);
      if (skip !== undefined) return { outcome: { outcome: 'selected', optionId: skip.optionId } };
      return { outcome: { outcome: 'cancelled' } };
    },
  }, () => start(installation, options, context));
};
