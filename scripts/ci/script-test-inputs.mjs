// The credential and model routing sources used to share a single directory.
// Their checks still follow each owner after the package split.
export const credentialSources = Object.freeze([
  /^examples\/desktop-bot-app\/src\/keys\//,
  /^packages\/cli\/src\/(?:bin\/pi-provider-launcher|pi-provider-launcher-|pi-projection-windows)/,
  /^packages\/device\/src\/(?:__tests__\/acl-evidence|index\.ts$|anthropic-client|credential-namespace|custody|fixtures\/|headers|http|model-discovery|openai-client|profile-store|provider-|registry|sqlite-|store-compatibility|windows-credential)/,
  /^packages\/platform\/src\/(?:command-runner|errors|fixtures\/|linux-secret-service|macos-keychain|platform\/(?:os-credential-entry|scratch(?:-held-login)?|win32-credential-api)|secret-|windows-credential)/,
  /^packages\/runtime\/src\/(?:fixtures\/|pi-api|pi-model-config|provider-profile|url\.)/,
  /^packages\/worker\/src\/pi-(?:image-models|provider-projection)/,
]);
export const desktopModules = /^examples\/desktop-bot-app\/src\/(?:host\/(?:keys\/model-profiles|personal-host)|keys\/|reports\/layout\/)/;

// Repository inputs consumed by conditional script tests, including inputs
// copied into temporary fixtures and source authorities for built outputs.
// These declarations add readers; they never admit an otherwise unmapped path.
export const scriptTestInputs = Object.freeze({
  'scripts/release/check-upgrade-manifest.test.mjs': { inputs: [
    /^api-surface\//,
    /^packages\/[^/]+\/package\.json$/,
    /^packages\/(?:device\/daemon-config\.schema|cli\/upgrade-manifest)\.json$/,
    /^packages\/cli\/upgrade-history\/(?:0\.31\.0-0\.32\.0|0\.32\.0-0\.33\.0|0\.33\.0-0\.34\.0)\.json$/,
    /^packages\/store\/src\/stores\/sqlite\/index\.ts$/,
    /^packages\/(?:cli|device|kernel|platform|runtime|worker)\/src\/(?:daemon\/journal\/sqlite-journal|util\/path-mutation-gate)\.ts$/,
    ...credentialSources,
    /^packages\/(?:cli\/src\/personal-host-device|device\/src\/persona)\.ts$/,
    /^examples\/desktop-bot-app\/src\/host\/personal-host\.ts$/,
    /^deploy\/sql\//,
    /^examples\/host-execution-core\/(?:package\.json$|src\/)/,
    /^packages\/bot-collaboration\/src\//,
    /^scripts\/release\/(?:check-upgrade-manifest\.mjs$|upgrade-manifest\/)/,
  ] },
  'scripts/release/install-matrix.test.mjs': { inputs: [
    /^README\.md$/, /^packages\/[^/]+\/package\.json$/,
  ] },
  'scripts/release/pack-and-smoke.test.mjs': { inputs: [
    /^\.node-version$/, /^bun\.lock$/, /^LICENSE$/, /^package\.json$/,
    /^(?:packages|examples)\/[^/]+\/package\.json$/,
    /^packages\/[^/]+\/(?:README\.md|LICENSE)$/,
    /^packages\/worker\/tsup\.config\.ts$/,
    /^packages\/worker\/src\/adapters\/pi\/official-pi-(?:installation\.mjs|closure\.json)$/,
    /^scripts\/release\/[^/]+\.mjs$/, /^scripts\/architecture\/(?:dependency-graph\.mjs|package-(?:directions|homes)\.mjs|byok-rust-architecture\.toml)$/,
    /^scripts\/api-surface\/module-scan\.mjs$/,
  ] },
  'scripts/release/beta-release.test.mjs': { inputs: [
    /^scripts\/release\/[^/]+\.mjs$/, /^scripts\/ci\/release-artifact\.mjs$/,
    /^packages\/worker\/src\/adapters\/pi\/official-pi-(?:installation\.mjs|closure\.json)$/,
  ] },
  'scripts/release/agent-memory-helper-source.test.mjs': { inputs: [
    /^(?:package\.json|packages\/platform\/package\.json)$/,
    /^scripts\/release\/(?:publish|pack-and-smoke)\.mjs$/,
    /^packages\/platform\/scripts\/(?:build-agent-memory-helper|check-agent-memory-helper-build|agent-memory-helper-source)\.mjs$/,
    /^packages\/platform\/src\/util\/agent-memory-helper-(?:digest|release-pin)\.ts$/,
    /^packages\/platform\/native\/agent-memory-fs\/(?:Cargo\.(?:toml|lock)|rust-toolchain\.toml|src\/.+\.rs)$/,
    /^\.gitattributes$/,
  ] },
  'scripts/release/registry-contract.test.mjs': { inputs: [/^scripts\/release\/registry-expectations\.json$/] },
  'scripts/release/publish.test.mjs': { inputs: [/^scripts\/release\/publish\.mjs$/] },
  'scripts/release/publish-recovery.test.mjs': { inputs: [/^scripts\/release\/publish\.mjs$/] },
  'scripts/docs/device-setup.test.mjs': { inputs: [
    /^docs\/device-setup\.md$/,
    /^packages\/(?:device\/daemon-config\.schema|cli\/upgrade-manifest)\.json$/,
    /^packages\/(?:cli|device|kernel|platform|runtime|worker)\/src\/daemon\/(?:setup-error-catalog\.json|daemon-(?:errors|lifecycle)\.ts|config-schema\/(?:validate|errors|removed-fields)\.ts)$/,
    /^scripts\/docs\/device-setup\.mjs$/,
  ] },
  'scripts/api-surface/check-oar-bridge.test.mjs': { install: true, inputs: [
    /^packages\/(?:device|worker|platform|runtime|cli|kernel|wire|store|host|bot-collaboration)\/(?:src\/|package\.json$)/,
    desktopModules,
    /^bun\.lock$/,
    /^scripts\/api-surface\/(?:oar-bridge-types\.ts|tsconfig\.oar-bridge\.json)$/,
    /^tsconfig\.json$/,
  ] },
  'scripts/api-surface/check-api-surface.test.mjs': { install: true, inputs: [
    /^api-surface\//,
    /^scripts\/api-surface\/(?:check-api-surface\.mjs|public-name-map\.(?:mjs|tsv)|byok-rust-api\.tsv)$/,
  ] },
  'scripts/api-surface/check-version-authority.test.mjs': { inputs: [
    /^scripts\/api-surface\/check-version-authority\.mjs$/,
  ] },
  'scripts/ci/permanent-skips.test.mjs': { inputs: [
    /^(?:scripts|examples)\/.*\.[cm]?[jt]s$/,
    /^packages\/[^/]+\/(?:scripts|src)\/.*\.[cm]?[jt]s$/,
  ] },
  'scripts/architecture/dependency-graph.test.mjs': { inputs: [
    desktopModules,
    /^scripts\/architecture\/(?:dependency-(?:graph\.mjs|baseline\.json)|package-(?:directions(?:\.mjs|-baseline\.json)|homes\.mjs)|byok-rust-architecture\.toml)$/,
    /^packages\/[^/]+\/(?:package\.json$|src\/(?!.*(?:\/__tests__\/|\.test\.|\.spec\.)))/,
  ] },
});

/** One resolution supplies selector qualification, install planning and execution. */
export function resolveScriptChecks(paths, sourceRoutes, inputs = scriptTestInputs) {
  const tests = new Set(), families = new Set();
  let install = false;
  for (const path of paths) {
    const route = sourceRoutes[path];
    if (!route) continue;
    for (const test of route.tests) tests.add(test);
    for (const family of route.families ?? []) families.add(family);
    install ||= route.install === true;
  }
  for (const [test, declaration] of Object.entries(inputs)) {
    if (!paths.some(path => path === test || declaration.inputs.some(pattern => pattern.test(path)))) continue;
    tests.add(test);
  }
  // Requirements belong to the selected tests, including ones selected by a
  // source route rather than their artifact patterns.
  for (const test of tests) install ||= inputs[test]?.install === true || sourceRoutes[test]?.install === true;
  return { tests: [...tests].sort(), families: [...families].sort(), install };
}
