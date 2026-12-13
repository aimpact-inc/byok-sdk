// Desktop preview only (#3166). No execution entry, credential or tool configuration is required.
const binding = {
  location: ['device', 'host', 'service'],
  protocol: ['mcp', 'cli', 'http', 'internal'],
  custody: ['none', 'device', 'host', 'service'],
  effect: ['read', 'write'],
} as const;

type Binding = { readonly extensionId: string; readonly id: string } & { readonly [K in keyof typeof binding]: (typeof binding)[K][number] };
const dependencies = ['cli', 'renderer', 'filesystem', 'runtime'] as const;
const recoveries = ['retry', 'read-back', 'confirm'] as const;
const sources = ['product', 'user', 'tenant'] as const;
type Dependency = (typeof dependencies)[number];
type Entry = 'person' | 'bot' | 'routine';

export interface Operation extends Binding {
  readonly needs: readonly Dependency[];
  readonly recovery: (typeof recoveries)[number];
}

/** The Host supplies its own reviewed binding and current facts for one account and target. */
export interface HostEvidence extends Binding {
  readonly source: (typeof sources)[number];
  readonly available: boolean;
  readonly enabled: boolean;
  readonly environment: readonly Dependency[];
  readonly grants: Readonly<Partial<Record<Entry, boolean>>>;
}

interface Blocker {
  readonly reason: 'disabled' | 'unavailable' | 'binding-mismatch' | `missing-${Dependency}`;
  readonly resolver: 'owner' | 'operator';
}

// Validate plain data before reading it. Even the validation error must omit untrusted keys and values.
function check(valid: boolean): asserts valid {
  if (!valid) throw new TypeError('Invalid operation preview');
}

function fields(data: object, keys: string[], optional = false) {
  check(data !== null && typeof data === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(data)));
  const own = Reflect.ownKeys(data);
  check(optional || own.length === keys.length);
  for (const key of own) {
    const field = Object.getOwnPropertyDescriptor(data, key);
    check(typeof key === 'string' && keys.includes(key) && field?.enumerable === true && 'value' in field);
  }
}

export function logicalId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u.test(value);
}

function values<T extends string>(list: readonly T[], valid: (value: T) => boolean): Set<T> {
  check(Array.isArray(list) && Reflect.ownKeys(list).length === list.length + 1);
  const result = new Set<T>();
  for (let i = 0; i < list.length; i++) {
    const field = Object.getOwnPropertyDescriptor(list, i);
    check(field?.enumerable === true && 'value' in field && valid(field.value));
    result.add(field.value);
  }
  return result;
}

const bindingKeys = ['extensionId', 'id', ...Object.keys(binding)];

// Match ToolsetIdSchema's logical ids without pulling the SDK into a standalone starter.
function checkBinding(data: Binding) {
  check(logicalId(data.extensionId) && logicalId(data.id)
    && binding.location.includes(data.location) && binding.protocol.includes(data.protocol)
    && binding.custody.includes(data.custody) && binding.effect.includes(data.effect));
}

/** Validate an untrusted declaration and return a frozen copy. Personal and SaaS Hosts both register operations here. */
export function readOperation(operation: Operation): Operation {
  fields(operation, [...bindingKeys, 'needs', 'recovery']);
  checkBinding(operation);
  const { extensionId, id, location, protocol, custody, effect, recovery } = operation;
  check(recoveries.includes(recovery) && !(effect === 'write' && recovery === 'retry'));
  const needs = values(operation.needs, value => dependencies.includes(value));
  if (protocol === 'cli') needs.add('cli');
  return Object.freeze({
    extensionId, id, location, protocol, custody, effect, needs: Object.freeze([...needs]), recovery,
  });
}

/** A tool name is scoped to the reviewed product, even in a dry run. */
export function declareReadToolset<const Names extends readonly string[]>(
  selection: { readonly id: string; readonly mcpToolset: Names },
) {
  fields(selection, ['id', 'mcpToolset']);
  const { id, mcpToolset } = selection;
  check(logicalId(id));
  const names = values(mcpToolset, logicalId);
  check(names.size > 0 && names.size === mcpToolset.length);
  const operations = [...names].map(name => Object.freeze({
    extensionId: id, id: name, location: 'device', protocol: 'mcp', custody: 'none', effect: 'read',
    needs: Object.freeze(['runtime'] as const), recovery: 'retry',
  } as const satisfies Operation));
  return Object.freeze({
    id, mcpToolset: Object.freeze(operations) as { readonly [K in keyof Names]: Operation & { readonly id: Names[K] } },
  });
}

/**
 * Inspect plain data. A ready entry is advisory. A real call must freshly check the caller,
 * operation, account, target and task with the Host, even after a successful preview.
 */
export function inspectOperation(operation: Operation, host: HostEvidence) {
  const declared = readOperation(operation);
  fields(host, [...bindingKeys, 'source', 'enabled', 'available', 'environment', 'grants']);
  checkBinding(host);
  const { extensionId, id, location, protocol, custody, effect, needs } = declared;
  const { source, enabled, available, grants } = host;
  fields(grants, ['person', 'bot', 'routine'], true);
  check(Object.values(grants).every(value => typeof value === 'boolean'));
  check(sources.includes(source) && typeof enabled === 'boolean' && typeof available === 'boolean');
  const environment = values(host.environment, value => dependencies.includes(value));

  const blockers: Blocker[] = [];
  const bound = extensionId === host.extensionId && id === host.id && location === host.location && protocol === host.protocol
    && custody === host.custody && effect === host.effect;
  if (!bound) blockers.push({ reason: 'binding-mismatch', resolver: 'operator' });
  if (!enabled) blockers.push({ reason: 'disabled', resolver: source === 'tenant' ? 'operator' : 'owner' });
  if (!available) blockers.push({ reason: 'unavailable', resolver: custody === 'device' ? 'owner' : 'operator' });
  for (const need of needs) {
    if (!environment.has(need)) {
      blockers.push({ reason: `missing-${need}`, resolver: location === 'device' ? 'owner' : 'operator' });
    }
  }

  function entry(from: Entry) {
    const visible = bound && Object.hasOwn(grants, from) && grants[from] === true;
    return { visible, ready: visible && blockers.length === 0 };
  }
  return {
    dryRun: true as const,
    operation: declared,
    source, blockers,
    entries: { person: entry('person'), bot: entry('bot'), routine: entry('routine') },
  };
}
