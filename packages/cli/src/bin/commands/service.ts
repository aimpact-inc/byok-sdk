import path from 'node:path';
import type { DeviceEngineOptions } from '@byok-sdk/device';
import {
  type ServiceDefinition,
  type Service,
  createService,
} from '@byok-sdk/platform';
import { agentHomeLeaseRelease, agentServiceDefinition, agentServiceInstallation } from '../../lifecycle/agent-service.js';
import { createServiceInstallation, releaseStoreLeasesForUninstall, ServiceInstallationError, type ServiceInstallation } from '../../lifecycle/service-installation.js';
import { readServiceInstallationRecord } from '@byok-sdk/platform/internal';
import type { ManagedService } from '@byok-sdk/platform';
import { readLastLifecycleRecord } from '@byok-sdk/device/internal';
import { argValue, hasFlag, resolveStoreDir } from '../config.js';
import { formatLifecycle, formatLifecycleRemedy } from '../../diagnostics/format.js';

export interface ServiceCommandDeps {
  log?: (line: string) => void;
  /** DI for tests: drive a pre-built lifecycle instead of the real platform-dispatched `createService`. */
  lifecycle?: Service;
  /** DI for tests: drive a pre-built payload installation. */
  installation?: ServiceInstallation;
}

/** The lifecycle owner `byok-agent install` records (#1097). An App of the same product records its own. */
export const CLI_SERVICE_OWNER = 'cli';

/** `install --replace-unmarked`: replace a unit this SDK did not generate (a 0.31 unit, or a hand-written one). */
export const REPLACE_UNMARKED_FLAG = '--replace-unmarked';

/** `install --payload <dir> --install-root <dir>`: install a `byok-agent` payload as a versioned installation (#1097). */
export const PAYLOAD_FLAG = '--payload';
export const INSTALL_ROOT_FLAG = '--install-root';

/**
 * The CLI's arguments for {@link agentServiceDefinition}, the library
 * implementation an embedded Host calls too. `--name`/`--agent-bin`/
 * `--node-bin`/`--winsw-bin`/`--winsw-install-dir` override its defaults.
 * `agentBin` defaults to `process.argv[1]`, the script Node is running —
 * see `lifecycle/create-service-lifecycle.ts`'s doc comment for why this
 * module family never resolves it itself.
 */
export function cliServiceDefinition(config: Omit<DeviceEngineOptions, 'resolveOfferOptions'>, configPath: string, rest: string[]): ServiceDefinition {
  const winswBin = argValue(rest, '--winsw-bin');
  const installDir = argValue(rest, '--winsw-install-dir');
  return agentServiceDefinition({
    config,
    configPath,
    agentBin: argValue(rest, '--agent-bin') ?? process.argv[1] ?? 'byok-agent',
    nodeBin: argValue(rest, '--node-bin') ?? process.execPath,
    owner: CLI_SERVICE_OWNER,
    ...(argValue(rest, '--name') === undefined ? {} : { name: argValue(rest, '--name') }),
    ...(winswBin ? { windows: installDir ? { winswBin, installDir } : { winswBin } } : {}),
  });
}

/**
 * The payload installation this store records (`<storeDir>/service/installation.json`),
 * built from `installRoot` when given (install) or from the record.
 */
export async function cliServiceInstallation(
  config: DeviceEngineOptions, configPath: string, rest: string[], deps: ServiceCommandDeps, installRoot?: string,
): Promise<ServiceInstallation | undefined> {
  if (deps.installation) return deps.installation;
  const root = installRoot ?? (await readServiceInstallationRecord(resolveStoreDir(config)))?.installRoot;
  if (root === undefined) return undefined;
  const definition = cliServiceDefinition(config, configPath, rest);
  return createServiceInstallation(agentServiceInstallation({
    config,
    configPath,
    installRoot: path.resolve(root),
    nodeBin: argValue(rest, '--node-bin') ?? process.execPath,
    owner: CLI_SERVICE_OWNER,
    name: definition.name,
    ...(definition.windows ? { windows: definition.windows } : {}),
  }));
}

/** A store with a payload installation is served by that installation's lifecycle, whose program runs `current`. */
async function buildLifecycle(config: DeviceEngineOptions, configPath: string, rest: string[], deps: ServiceCommandDeps): Promise<Service> {
  if (deps.lifecycle) return deps.lifecycle;
  const installation = await cliServiceInstallation(config, configPath, rest, deps);
  return installation?.lifecycle ?? createService(cliServiceDefinition(config, configPath, rest));
}

function serviceNameFor(config: DeviceEngineOptions, rest: string[]): string {
  return argValue(rest, '--name') ?? config.productId;
}

/**
 * Writes the unit and its stable launcher, registers them with the OS
 * service manager, and starts the service — see
 * `lifecycle/create-service-lifecycle.ts` for the per-platform mechanics.
 * Refuses a unit this SDK did not generate unless `--replace-unmarked`.
 * On Windows, `--winsw-bin <path>` is required (the product-bundled WinSW
 * executable — Decision-6: this SDK never bundles/downloads it itself; see
 * `templates/service/winsw/README.md`).
 */
export async function runInstallCommand(config: DeviceEngineOptions, configPath: string, rest: string[], deps: ServiceCommandDeps = {}): Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const installOpts = hasFlag(rest, REPLACE_UNMARKED_FLAG) ? { replaceUnmarked: true } : {};
  const payload = argValue(rest, PAYLOAD_FLAG);
  if (payload !== undefined) {
    const installRoot = argValue(rest, INSTALL_ROOT_FLAG);
    if (installRoot === undefined) throw new Error(`${PAYLOAD_FLAG} requires ${INSTALL_ROOT_FLAG} <dir>`);
    const installation = (await cliServiceInstallation(config, configPath, rest, deps, installRoot))!;
    try {
      await installation.install(path.resolve(payload), installOpts);
    } catch (error) {
      if (error instanceof ServiceInstallationError && error.code === 'install_health_check_failed') {
        const causes: unknown[] = error.cause instanceof AggregateError ? error.cause.errors : [error.cause];
        error.message += ` Cause: ${causes.map((cause) => cause instanceof Error ? cause.message : String(cause)).join('; ')}. For an unpaired daemon, enable serviceEnrollment in the config or pair first.`;
      }
      throw error;
    }
    log(`service installed and started: ${serviceNameFor(config, rest)} version=${await installation.currentVersion()}`);
    return;
  }
  const lifecycle = await buildLifecycle(config, configPath, rest, deps);
  await lifecycle.install(installOpts);
  log(`service installed and started: ${serviceNameFor(config, rest)}`);
}

/** Stops (if running) and fully removes the service registration + generated definition file. Safe to call when not installed. */
export async function runUninstallCommand(config: DeviceEngineOptions, configPath: string, rest: string[], deps: ServiceCommandDeps = {}): Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const installation = deps.lifecycle ? undefined : await cliServiceInstallation(config, configPath, rest, deps);
  let kept: number;
  if (installation) {
    kept = (await installation.uninstall()).keptAgentHomeLeases;
  } else {
    // As a payload installation does (#2333): the store's lease markers are
    // released between the lifecycle's own stop and the unit's removal, so a
    // refusal removes nothing. Every platform lifecycle is a managed one.
    const lifecycle = await buildLifecycle(config, configPath, rest, deps) as Service & Partial<ManagedService>;
    if (lifecycle.owned === undefined) throw new Error('service uninstall needs a managed service lifecycle');
    kept = await lifecycle.owned(async (held) => {
      await held.deactivate();
      const released = await releaseStoreLeasesForUninstall(agentHomeLeaseRelease(config));
      await held.removeFiles();
      return released;
    });
  }
  log(`service uninstalled: ${serviceNameFor(config, rest)}`);
  if (kept > 0) log(`agent-home-leases: ${kept} lease markers remain that could not be proved free; run byok-agent doctor to see each and what clears it`);
}

/** Starts an already-installed service (named so it never collides with the existing `start`, which runs the daemon in the foreground — see `byok-agent.ts`'s header comment). */
export async function runServiceStartCommand(config: DeviceEngineOptions, configPath: string, rest: string[], deps: ServiceCommandDeps = {}): Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const lifecycle = await buildLifecycle(config, configPath, rest, deps);
  await lifecycle.start();
  log(`service started: ${serviceNameFor(config, rest)}`);
}

/** Stops a running service without uninstalling it. */
export async function runServiceStopCommand(config: DeviceEngineOptions, configPath: string, rest: string[], deps: ServiceCommandDeps = {}): Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const lifecycle = await buildLifecycle(config, configPath, rest, deps);
  await lifecycle.stop();
  log(`service stopped: ${serviceNameFor(config, rest)}`);
}

/** Reports installed/running state straight from the platform's own service manager. */
export async function runServiceStatusCommand(config: DeviceEngineOptions, configPath: string, rest: string[], deps: ServiceCommandDeps = {}): Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const lifecycle = await buildLifecycle(config, configPath, rest, deps);
  const status = await lifecycle.status();
  log(`installed: ${status.installed ? 'yes' : 'no'}`);
  // Finding P1 #2 (residual, round 3): a plain `running: no` would misreport
  // an INDETERMINATE query (manager unreachable/permission denied — see
  // `ServiceStatusResult.determinate`) as a confirmed "not running" result.
  // Said so explicitly instead; the raw `detail` line right after still
  // carries the underlying tool output for diagnosis.
  const runningLabel = status.running ? 'yes' : status.determinate ? 'no' : 'unknown (could not query the service manager)';
  log(`running: ${runningLabel}`);
  log(`detail: ${status.detail.trim() || '(none)'}`);
  // #1097: how the installed unit compares with the one install writes.
  log(`unit: ${status.unit.state} path=${status.unit.unitPath}${status.unit.owner === undefined ? '' : ` owner=${status.unit.owner}`}`);
  log(`launcher: ${status.unit.launcherPath}`);
  log(`logs: ${status.logs.dir} ${status.logs.status} totalBytes=${status.logs.totalBytes}`);
  for (const file of status.logs.files) log(`log-file: ${file.name} kind=${file.kind} bytes=${file.sizeBytes}`);
  // Issue #394: a halted service exits 0 and stays stopped; its last
  // lifecycle event says why and what to do.
  let last: Awaited<ReturnType<typeof readLastLifecycleRecord>>;
  try {
    last = await readLastLifecycleRecord(resolveStoreDir(config));
  } catch (err) {
    log(`lifecycle: unknown (audit log unreadable: ${err instanceof Error ? err.message : String(err)})`);
    return;
  }
  log(last ? `lifecycle: last-known ${formatLifecycle(last.lifecycle)} at=${last.ts}` : 'lifecycle: unknown (no lifecycle event yet)');
  const remedy = last ? formatLifecycleRemedy(last.lifecycle) : undefined;
  if (remedy !== undefined) log(`lifecycle-remedy: ${remedy}`);
}
