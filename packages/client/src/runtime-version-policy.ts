import type { RuntimeVersionPolicyProjection } from './runtime-contract/types.js';
import { compareRuntimeSemver } from './runtime/compare-runtime-semver.js';
import type {
  RuntimeDetectResult,
  RuntimeVersionPolicy,
  RuntimeVersionSpec,
  RuntimeVersionVerdict,
} from './types.js';

export type RuntimeVersionPolicyIssueReason =
  | 'invalid_policy'
  | 'invalid_minimum_version'
  | 'invalid_spec'
  | 'duplicate_spec'
  | 'block_requires_host';

/** One reason a policy is unusable. Shared by resolver construction and `config check`. */
export interface RuntimeVersionPolicyIssue {
  readonly reason: RuntimeVersionPolicyIssueReason;
  /** Dotted path within the candidate, for example `versionPolicy.block[0].prefix`. */
  readonly path: string;
  readonly message: string;
}

/** A descriptor default, adapter option or daemon policy failed validation (#1103, #2772). */
export class InvalidRuntimeVersionPolicyError extends Error {
  readonly code = 'invalid_version_policy' as const;

  constructor(readonly issues: readonly RuntimeVersionPolicyIssue[]) {
    super(issues.map((issue) => issue.message).join('; '));
    this.name = 'InvalidRuntimeVersionPolicyError';
  }
}

const ALLOWED_POLICY_KEYS: ReadonlySet<string> = new Set(['minimumVersion', 'block']);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function matchedText(spec: RuntimeVersionSpec): string {
  return spec.kind === 'exact' ? spec.version : spec.prefix;
}

function matches(spec: RuntimeVersionSpec, token: string): boolean {
  return spec.kind === 'exact' ? token === spec.version : token.startsWith(spec.prefix);
}

function matchedIn(specs: readonly RuntimeVersionSpec[] | undefined, token: string): RuntimeVersionSpec | undefined {
  return specs?.find((spec) => matches(spec, token));
}

/**
 * Validate one complete policy candidate (#2772). `hostLayer: false` rejects a
 * descriptor default that carries a `block` list: known-bad release blocks are
 * Host-only (ADR-044 D1, ADR-060).
 */
export function runtimeVersionPolicyIssues(
  input: unknown,
  options: { readonly path: string; readonly hostLayer: boolean },
): RuntimeVersionPolicyIssue[] {
  const { path, hostLayer } = options;
  const issues: RuntimeVersionPolicyIssue[] = [];
  if (!isObject(input)) {
    return [{ reason: 'invalid_policy', path, message: `${path} must be a complete version policy object` }];
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_POLICY_KEYS.has(key)) {
      issues.push({ reason: 'invalid_policy', path: `${path}.${key}`, message: `${path}.${key} is not a valid runtime version policy field` });
    }
  }
  const minimumVersion = input.minimumVersion;
  if (typeof minimumVersion !== 'string' || minimumVersion.length === 0 || compareRuntimeSemver(minimumVersion, minimumVersion) === null) {
    issues.push({ reason: 'invalid_minimum_version', path: `${path}.minimumVersion`, message: `${path}.minimumVersion must be a valid SemVer version` });
  }
  const block = input.block;
  if (block !== undefined) {
    const listPath = `${path}.block`;
    if (!Array.isArray(block)) {
      issues.push({ reason: 'invalid_policy', path: listPath, message: `${listPath} must be an array of version specs` });
    } else {
      const seen = new Set<string>();
      block.forEach((raw, index) => {
        const specPath = `${listPath}[${index}]`;
        if (!isObject(raw)) {
          issues.push({ reason: 'invalid_spec', path: specPath, message: `${specPath} must be an exact or prefix version spec` });
          return;
        }
        let key: string;
        if (raw.kind === 'exact') {
          if (typeof raw.version !== 'string' || raw.version.length === 0) {
            issues.push({ reason: 'invalid_spec', path: `${specPath}.version`, message: `${specPath}.version must be a non-empty exact version` });
            return;
          }
          key = `exact:${raw.version}`;
        } else if (raw.kind === 'prefix') {
          if (typeof raw.prefix !== 'string' || raw.prefix.length === 0) {
            issues.push({ reason: 'invalid_spec', path: `${specPath}.prefix`, message: `${specPath}.prefix must be a non-empty version prefix` });
            return;
          }
          if (!raw.prefix.endsWith('.')) {
            issues.push({ reason: 'invalid_spec', path: `${specPath}.prefix`, message: `${specPath}.prefix must end with "." so it matches whole version components` });
            return;
          }
          key = `prefix:${raw.prefix}`;
        } else {
          issues.push({ reason: 'invalid_spec', path: specPath, message: `${specPath}.kind must be "exact" or "prefix"` });
          return;
        }
        if (seen.has(key)) {
          issues.push({ reason: 'duplicate_spec', path: specPath, message: `${specPath} duplicates a spec already listed in block` });
        } else {
          seen.add(key);
        }
      });
    }
  }
  if (!hostLayer && Array.isArray(block) && block.length > 0) {
    issues.push({
      reason: 'block_requires_host',
      path: `${path}.block`,
      message: `${path}.block must be empty in a descriptor default; configure a version block through the adapter option or DaemonConfig.runtimes.<id>.versionPolicy (block_requires_host)`,
    });
  }
  return issues;
}

/** Deep, frozen copy of a validated policy. Never retains the caller's arrays. */
export function freezeRuntimeVersionPolicy(policy: RuntimeVersionPolicy): RuntimeVersionPolicy {
  const freezeSpec = (spec: RuntimeVersionSpec): RuntimeVersionSpec => spec.kind === 'exact'
    ? Object.freeze({ kind: 'exact' as const, version: spec.version })
    : Object.freeze({ kind: 'prefix' as const, prefix: spec.prefix });
  return Object.freeze({
    minimumVersion: policy.minimumVersion,
    ...(policy.block === undefined ? {} : { block: Object.freeze(policy.block.map(freezeSpec)) }),
  });
}

/**
 * The ONLY precedence function for version policies (#1103 O5, #2772).
 * `adapterOption > descriptor`, wholesale replacement, with every present
 * candidate validated. No caller may merge policies itself.
 */
export function resolveRuntimeVersionPolicy(
  descriptor: RuntimeVersionPolicy | undefined,
  hostPolicy: RuntimeVersionPolicy | undefined,
): RuntimeVersionPolicy | undefined {
  const issues: RuntimeVersionPolicyIssue[] = [
    ...(descriptor === undefined ? [] : runtimeVersionPolicyIssues(descriptor, { path: 'descriptor.versionPolicy', hostLayer: false })),
    ...(hostPolicy === undefined ? [] : runtimeVersionPolicyIssues(hostPolicy, { path: 'adapterOption.versionPolicy', hostLayer: true })),
  ];
  if (issues.length > 0) throw new InvalidRuntimeVersionPolicyError(issues);
  const chosen = hostPolicy ?? descriptor;
  return chosen === undefined ? undefined : freezeRuntimeVersionPolicy(chosen);
}

/**
 * The one verdict evaluator (#2772). Order: Host `block`, semver comparison
 * against `minimumVersion` (`null` -> `'unreadable'`, `< 0` -> `<${minimumVersion}`),
 * otherwise `allow`. An absent token yields no verdict, preserving a custom
 * adapter's behavior.
 */
export function runtimeVersionVerdict(
  policy: RuntimeVersionPolicy | undefined,
  token: string | undefined,
): RuntimeVersionVerdict | undefined {
  if (policy === undefined || token === undefined || token.length === 0) return undefined;
  const blocked = matchedIn(policy.block, token);
  if (blocked !== undefined) return { state: 'block', minimumVersion: policy.minimumVersion, matched: matchedText(blocked) };
  const order = compareRuntimeSemver(token, policy.minimumVersion);
  if (order === null) return { state: 'block', minimumVersion: policy.minimumVersion, matched: 'unreadable' };
  if (order < 0) return { state: 'block', minimumVersion: policy.minimumVersion, matched: `<${policy.minimumVersion}` };
  return { state: 'allow', minimumVersion: policy.minimumVersion };
}

/**
 * Detection refusal when a readable installed version is strictly below
 * `policy.minimumVersion` (#2772). Unreadable tokens return `undefined` here
 * so `runtimeVersionVerdict` reports `block` / `'unreadable'`.
 */
export function runtimeVersionFloorRefusal(
  policy: RuntimeVersionPolicy | undefined,
  token: string | undefined,
): Extract<RuntimeDetectResult, { kind: 'refused'; reason: 'version_unsupported' }> | undefined {
  if (policy === undefined || token === undefined || token.length === 0) return undefined;
  const order = compareRuntimeSemver(token, policy.minimumVersion);
  if (order === null || order >= 0) return undefined;
  return {
    kind: 'refused',
    reason: 'version_unsupported',
    unsupportedVersion: { installedVersion: token, requiredVersion: policy.minimumVersion },
  };
}

/**
 * Maps an internal OAR native floor refusal to `version_unsupported`, keeping
 * the SDK `minimumVersion` as the single floor a Host sees whenever it is at or
 * above OAR's floor (#2772).
 */
export function runtimeNativeVersionRefusal(
  policy: RuntimeVersionPolicy | undefined,
  native: { readonly installedVersion?: string; readonly requiredVersion: string },
): Extract<RuntimeDetectResult, { kind: 'refused'; reason: 'version_unsupported' }> {
  const requiredVersion = policy !== undefined
    && (compareRuntimeSemver(policy.minimumVersion, native.requiredVersion) ?? -1) >= 0
    ? policy.minimumVersion
    : native.requiredVersion;
  return {
    kind: 'refused',
    reason: 'version_unsupported',
    unsupportedVersion: {
      ...(native.installedVersion === undefined ? {} : { installedVersion: native.installedVersion }),
      requiredVersion,
    },
  };
}

/**
 * The one wire projection of a verdict (#1103 D8, #2772). `matched` and the
 * policy's block list stay local: presence and hello carry only `state` and
 * `minimumVersion`. Absence of a verdict projects to `undefined` (unknown),
 * never to `allow`.
 */
export function runtimeVersionPolicyProjection(
  verdict: RuntimeVersionVerdict | undefined,
): RuntimeVersionPolicyProjection | undefined {
  return verdict === undefined
    ? undefined
    : { state: verdict.state, minimumVersion: verdict.minimumVersion };
}

/** The `available` detect field for one token: the verdict, omitted when the adapter declares no policy. */
export function runtimeVersionDetectionFields(
  policy: RuntimeVersionPolicy | undefined,
  token: string | undefined,
): { readonly versionVerdict?: RuntimeVersionVerdict } {
  const verdict = runtimeVersionVerdict(policy, token);
  return verdict === undefined ? {} : { versionVerdict: verdict };
}
