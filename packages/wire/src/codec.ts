import type { ZodError, core, z } from 'zod';
import { EnvelopeSchema, type Envelope } from './envelope.js';
import { MESSAGE_TYPES, MESSAGE_PAYLOAD_SCHEMAS, type MessageType } from './messages.js';
import { VERSION } from './version.js';
import { type DecodeCause, DecodeError, PayloadError } from './errors.js';

const MESSAGE_TYPE_SET = new Set<string>(MESSAGE_TYPES);

function decodeText(input: string | Uint8Array): string {
  return typeof input === 'string' ? input : new TextDecoder('utf-8').decode(input);
}

/** The members that only the sealed form of a payload has. */
const SEALED_FORM_MEMBERS: readonly PropertyKey[] = ['sealing', 'sealed', 'contentMac'];

/** The first broken rule of a payload. Of a payload with a clear and a sealed form, it is one of the form that the sender used. */
function brokenRule(payload: unknown, issue: core.$ZodIssue): core.$ZodIssue {
  if (issue.code !== 'invalid_union' || issue.path.length > 1) return issue;
  const given = (typeof payload === 'object' && payload !== null ? payload : {}) as Readonly<Record<PropertyKey, unknown>>;
  const isSealed = SEALED_FORM_MEMBERS.some((member) => given[member] !== undefined);
  // The clear form refuses a member of the sealed one with `never`, and the sealed form misses its own.
  const isOtherForm = ({ path, ...rule }: core.$ZodIssue) => path.length === 1 && SEALED_FORM_MEMBERS.includes(path[0]!)
    && (!isSealed || (rule.code === 'invalid_type' && rule.expected === 'never'));
  const [first] = issue.errors.find((issues) => !issues.some(isOtherForm)) ?? [];
  return first ? { ...first, path: [...issue.path, ...first.path] } : issue;
}

/**
 * The first rule that `data` breaks, in the order of `byok_wire`: the version, the type, the shape of the frame, its
 * rules, the payload. The messages hold no text of the payload; the `cause` has the details.
 */
function refusalOf(data: unknown, cause: ZodError): DecodeError | PayloadError {
  const refuse = (code: DecodeCause, message: string) => new DecodeError(code, message, { cause });
  const frame = (typeof data === 'object' && data !== null ? data : {}) as Readonly<Record<string, unknown>>;
  const { v, type } = frame;
  if (!Number.isInteger(v) || (v as number) < 0) return refuse('json', 'The value is not a frame of the wire protocol');
  if (v !== VERSION) return refuse('version', `Unsupported protocol version ${String(v)}`);
  if (typeof type !== 'string') return refuse('json', '`type` is not a text');
  if (!MESSAGE_TYPE_SET.has(type)) return refuse('type', `Unknown message type: ${type}`);

  const { id, ts, task_id: taskId, session_ref: sessionRef, seq, payload } = frame;
  if (typeof id !== 'string') return refuse('json', '`id` is not a text');
  if (typeof ts !== 'string') return refuse('json', '`ts` is not a text');
  if (taskId !== undefined && typeof taskId !== 'string') return refuse('json', '`task_id` is not a text');
  if (sessionRef !== undefined && typeof sessionRef !== 'string') return refuse('json', '`session_ref` is not a text');
  if (seq !== undefined && !Number.isInteger(seq)) return refuse('json', '`seq` is not an integer');
  if (payload === undefined) return refuse('json', 'The frame has no `payload`');

  const issueOf = (field: string) => cause.issues.find(({ path }) => path[0] === field);
  if (issueOf('id')) return refuse('id', '`id` is not a UUID');
  if (issueOf('ts')) return refuse('timestamp', '`ts` is not an ISO 8601 date-time with an offset');
  const taskIdIssue = issueOf('task_id');
  if (taskIdIssue?.code === 'invalid_type' && taskIdIssue.expected === 'never') return refuse('task_id_forbidden', `\`${type}\` must not carry \`task_id\``);
  if (taskIdIssue) return refuse('task_id_missing', `\`${type}\` requires \`task_id\``);
  if (issueOf('seq')) return seq === undefined ? refuse('seq_missing', `\`${type}\` requires \`seq\``) : refuse('seq_range', '`seq` is not a safe integer');

  const broken = brokenRule(payload, issueOf('payload')!);
  return new PayloadError(`The payload of \`${type}\` breaks a rule (${broken.code})`, { cause, path: broken.path.slice(1).map(String).join('.') });
}

/**
 * The envelope that an already parsed value is.
 *
 * @throws {DecodeError} when the frame is not one of this wire major. With the
 * code `type` the sender can be newer than this version, so a receiver skips
 * the message.
 * @throws {PayloadError} when the payload breaks a rule of its message type.
 */
export function parseMessage(data: unknown): Envelope {
  const result = EnvelopeSchema.safeParse(data);
  if (!result.success) throw refusalOf(data, result.error);
  return result.data;
}

/** {@link parseMessage} of one line of JSON, as text or as bytes. */
export function decodeEnvelope(line: string | Uint8Array): Envelope {
  const text = decodeText(line).replace(/[\r\n]+$/, '');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (cause) {
    throw new DecodeError('json', 'Envelope line is not valid JSON', { cause });
  }
  return parseMessage(json);
}

/** Encode an {@link Envelope} as a single-line NDJSON string (trailing `\n` included). */
export function encodeEnvelope(env: Envelope): string {
  return `${JSON.stringify(env)}\n`;
}

// ---------------------------------------------------------------------------
// createEnvelope — finding F1: `taskId`/`seq` used to be uniformly optional
// regardless of `type`, so e.g. `createEnvelope('task.offer', payload)` (no
// `taskId`, no `seq`) type-checked cleanly and only failed much later, at
// runtime, wherever the resulting envelope happened to get decoded — often
// on the *other* side of the wire, several hops from the actual mistake.
//
// `EnvelopeShapeOptions` is the per-type source of truth for `taskId`/`seq`
// requiredness, deliberately parallel to `envelope.ts`'s own
// `envelopeShape()` calls (which encode the identical rule at the schema
// level — see docs/protocol.md §1.1/§1.2): every `task.*` type requires
// `taskId`; every type the *server* sends to the daemon additionally
// requires `seq`. `createEnvelope`'s `opts` parameter is conditionally
// required/optional per `T` from this map (`RequiredKeys`/`CreateEnvelopeArgs`
// below), so a call site missing a required field is a compile error, not a
// runtime surprise. The constructed envelope is also validated against
// {@link EnvelopeSchema} before being returned — a second, runtime-level net
// for whatever the type system can't catch (e.g. a payload widened via `as`).
// ---------------------------------------------------------------------------

interface EnvelopeShapeOptions {
  'conn.hello': { taskId?: string; seq?: number };
  'task.offer': { taskId: string; seq: number };
  'agent.egress.ack': { taskId?: string; seq: number };
  'agent.message.disposition': { taskId: string; seq: number };
  'agent.content.read': { taskId?: string; seq: number };
  'agent.home.projection': { taskId?: never; seq: number };
  'agent.input.preparation': { taskId?: never; seq: number };
  'provider.provisioning.available': { taskId?: never; seq: number };
  'agent.memory.intent.available': { taskId?: never; seq: number };
  'task.approve': { taskId: string; seq: number };
  'task.reject': { taskId: string; seq: number };
  'task.cancel': { taskId: string; seq: number };
  'task.steer': { taskId: string; seq: number };
  'e2ee.key_package.available': { taskId?: never; seq: number };
  'task.claim': { taskId: string; seq?: number };
  'task.started': { taskId: string; seq?: number };
  'task.decline': { taskId: string; seq?: number };
  'task.progress': { taskId: string; seq?: number };
  'task.artifact': { taskId: string; seq?: number };
  'task.await_approval': { taskId: string; seq?: number };
  'task.complete': { taskId: string; seq?: number };
  'task.fail': { taskId: string; seq?: number };
  'task.cancelled': { taskId: string; seq?: number };
  'task.approval_resolved': { taskId: string; seq?: number };
  'task.steer_refused': { taskId: string; seq?: number };
  'agent.egress.reliable': { taskId?: string; seq?: number };
  'agent.message.draft': { taskId: string; seq?: number };
  'agent.message.publish': { taskId: string; seq?: number };
  'agent.content.receipt': { taskId?: string; seq?: number };
}

interface EnvelopeCommonOptions {
  id?: string;
  ts?: string;
  v?: number;
  /** Always optional regardless of `type` (docs/protocol.md §1.3). */
  sessionRef?: string;
}

/** Public options shape for `createEnvelope<T>` — conditionally required `taskId`/`seq` per `EnvelopeShapeOptions[T]`, plus the always-optional common fields. Defaults to the full `MessageType` union (a loose, all-optional-ish shape) when `T` isn't pinned, which is also what `createEnvelope`'s own implementation uses internally to read `opts` without fighting the per-call-site conditional. */
export type CreateEnvelopeOptions<T extends MessageType = MessageType> = EnvelopeCommonOptions &
  EnvelopeShapeOptions[T];

/** `never` unless every key of `T` is optional — i.e. whether `createEnvelope`'s `opts` argument can be omitted entirely for a given message type. */
type RequiredKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? never : K }[keyof T];

/** The rest-parameter shape for `createEnvelope`'s 3rd argument: present-and-optional when `T` needs nothing, present-and-required when it needs `taskId` and/or `seq`. */
type CreateEnvelopeArgs<T extends MessageType> = RequiredKeys<EnvelopeShapeOptions[T]> extends never
  ? [opts?: CreateEnvelopeOptions<T>]
  : [opts: CreateEnvelopeOptions<T>];

type PayloadOf<T extends MessageType> = z.infer<(typeof MESSAGE_PAYLOAD_SCHEMAS)[T]>;

/**
 * Build a well-formed {@link Envelope}, filling `v`/`id`/`ts` with defaults.
 * `opts` (`taskId`/`seq`) is required or optional depending on `type` — see
 * the module doc above — and the constructed envelope is validated against
 * {@link EnvelopeSchema} before being returned.
 *
 * @throws {DecodeError | PayloadError} as {@link parseMessage} does.
 */
export function createEnvelope<T extends MessageType>(
  type: T,
  payload: PayloadOf<T>,
  ...rest: CreateEnvelopeArgs<T>
): Extract<Envelope, { type: T }> {
  // `rest[0]`'s precise per-T type doesn't survive being read back out
  // inside a generic function body (a well-known TS limitation, not a
  // soundness gap: every concrete instantiation of `T` at the call site was
  // already checked against `CreateEnvelopeArgs<T>` above) — `opts` is
  // treated as the loose, common shape here, and the schema validation below
  // is what actually guards this function's output either way.
  const opts = (rest[0] ?? {}) as CreateEnvelopeOptions;
  const envelope = {
    v: opts.v ?? VERSION,
    id: opts.id ?? crypto.randomUUID(),
    ts: opts.ts ?? new Date().toISOString(),
    type,
    ...(opts.taskId !== undefined ? { task_id: opts.taskId } : {}),
    ...(opts.sessionRef !== undefined ? { session_ref: opts.sessionRef } : {}),
    ...(opts.seq !== undefined ? { seq: opts.seq } : {}),
    payload,
  };

  const result = EnvelopeSchema.safeParse(envelope);
  if (!result.success) throw refusalOf(envelope, result.error);
  return result.data as Extract<Envelope, { type: T }>;
}
