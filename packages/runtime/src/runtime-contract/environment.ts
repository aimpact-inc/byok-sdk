/**
 * Runtime environment policy and report contract types (`runtime`).
 * Building concrete OS environments stays in `../runtime/environment.ts` (`worker`).
 */

/**
 * Which environment a runtime adapter gives its children (#1095). `pass` names
 * variables taken from the live `process.env` at every build, for a Host that
 * sets them after it starts. Names never match `CLAUDECODE` or `BYOK_*`. A
 * `login-shell` base takes `HOME` from the live `process.env`, not the snapshot
 * (#2084); `PATH`, `XDG_*` and other values the user's rc derived from its own
 * `HOME` stay as the snapshot has them, so a Host that needs them to agree with
 * `HOME` passes them as well or uses `allowlist`.
 */
export type RuntimeEnvironmentPolicy =
  | { readonly base?: 'login-shell'; readonly pass?: readonly string[] }
  | { readonly base: 'allowlist'; readonly allow?: readonly string[]; readonly pass?: readonly string[] };

/**
 * An adapter's conflict rule: given the names `pass` actually supplied, the
 * names (or `*` prefixes) to remove from the base. On win32 the supplied
 * names arrive in upper case and the removed names match case-insensitively.
 */
export type RuntimeEnvironmentConflictRule = (passed: ReadonlySet<string>) => readonly string[];

/**
 * Where a runtime environment name came from: the base (`login-shell`,
 * `windows-session` or `allowlist`), the policy's `pass`, or `sdk` for the
 * `NO_PROXY`/`no_proxy` this module writes, the live `HOME` it pins over a
 * `login-shell` snapshot (#2084) and the `PI_PACKAGE_DIR` the Pi adapter
 * writes from `packageDir`.
 */
export type RuntimeEnvironmentSource = 'login-shell' | 'windows-session' | 'allowlist' | 'pass' | 'sdk';

/** The rule that kept a name out: the shared deny or the adapter's conflict rule. */
export type RuntimeEnvironmentRemovalRule = 'deny' | 'conflict';

/**
 * A launch lane that narrows the runtime environment. An `sdk` lane lists the
 * names it removes; the keys launcher's fixed list lives in `@byok-sdk/keys`,
 * so its lane is reported by name only.
 */
export type RuntimeEnvironmentLaneReport =
  | { readonly lane: 'pi-prepared'; readonly narrowedBy: 'sdk'; readonly removed: readonly string[] }
  | { readonly lane: 'pi-keys-profile'; readonly narrowedBy: 'keys-launcher' };

/**
 * The names of one runtime environment, sorted, never their values. `removed`
 * lists the names a base or `pass` admitted and a rule then kept out, so a
 * name is in exactly one of the two lists.
 */
export interface RuntimeEnvironmentReport {
  readonly names: readonly { readonly name: string; readonly source: RuntimeEnvironmentSource }[];
  readonly removed: readonly { readonly name: string; readonly rule: RuntimeEnvironmentRemovalRule }[];
  /** Launch lanes that give the runtime less than `names`; absent when the adapter has none. */
  readonly lanes?: readonly RuntimeEnvironmentLaneReport[];
}

/** One build: the environment and its {@link RuntimeEnvironmentReport}. `env` is a fresh object. */
export interface RuntimeEnvironment {
  readonly env: Record<string, string>;
  readonly report: RuntimeEnvironmentReport;
}

const HARD_DENY_PATTERNS: readonly string[] = [
  'CLAUDECODE',
  'BYOK_*',
];

function matchesPattern(name: string, pattern: string, caseInsensitive: boolean): boolean {
  const candidateName = caseInsensitive ? name.toUpperCase() : name;
  const candidatePattern = caseInsensitive ? pattern.toUpperCase() : pattern;
  return candidatePattern.endsWith('*')
    ? candidateName.startsWith(candidatePattern.slice(0, -1))
    : candidateName === candidatePattern;
}

function matchesAny(name: string, patterns: readonly string[], caseInsensitive: boolean): boolean {
  return patterns.some((pattern) => matchesPattern(name, pattern, caseInsensitive));
}

function assertNames(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array of variable names`);
  for (const name of value) {
    if (typeof name !== 'string' || name.length === 0 || /[=\0]/.test(name) || name.slice(0, -1).includes('*') || name === '*') {
      throw new TypeError(`${label} entries must be variable names or *-suffixed prefixes`);
    }
    if (matchesAny(name, HARD_DENY_PATTERNS, true)) throw new TypeError(`${label} must not name CLAUDECODE or BYOK_*`);
  }
  return Object.freeze([...value as string[]]);
}

/** Validates a policy at the adapter or daemon boundary and returns a frozen copy. */
export function assertRuntimeEnvironmentPolicy(value: unknown, label: string): RuntimeEnvironmentPolicy {
  if (value === undefined) return Object.freeze({});
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  const policy = value as Record<string, unknown>;
  const base = policy.base ?? 'login-shell';
  if (base !== 'login-shell' && base !== 'allowlist') throw new TypeError(`${label}.base must be login-shell or allowlist`);
  const known = base === 'allowlist' ? ['base', 'allow', 'pass'] : ['base', 'pass'];
  const unknown = Object.keys(policy).find((key) => !known.includes(key));
  if (unknown !== undefined) throw new TypeError(`${label}.${unknown} is not a ${base} policy field`);
  const pass = policy.pass === undefined ? undefined : assertNames(policy.pass, `${label}.pass`);
  if (base === 'allowlist') {
    const allow = policy.allow === undefined ? undefined : assertNames(policy.allow, `${label}.allow`);
    return Object.freeze({ base, ...(allow === undefined ? {} : { allow }), ...(pass === undefined ? {} : { pass }) });
  }
  return Object.freeze({ ...(policy.base === undefined ? {} : { base }), ...(pass === undefined ? {} : { pass }) });
}
