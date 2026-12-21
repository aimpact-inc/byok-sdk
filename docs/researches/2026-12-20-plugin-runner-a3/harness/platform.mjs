// Linux platform probe, cgroup budgets and launch commands for the A3 runner prototype (#3413).
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SANDBOX_UID = 65534;
const V1 = '/sys/fs/cgroup';

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 10_000 });
  return { ok: result.status === 0, status: result.status, out: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
}

/** A setpriv prefix that runs the rest as the unprivileged sandbox uid when the harness is root. */
export const asSandboxUser = () => (process.getuid() === 0
  ? ['setpriv', `--reuid=${SANDBOX_UID}`, `--regid=${SANDBOX_UID}`, '--clear-groups', '--inh-caps=-all']
  : []);

function landlockAbi() {
  // landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION) through the launcher's own probe path.
  const result = run('python3', ['-I', '-c', 'import ctypes;l=ctypes.CDLL(None,use_errno=True);print(l.syscall(444,None,0,1))']);
  return result.ok ? Number(result.out) : -1;
}

function osRelease() {
  const text = existsSync('/etc/os-release') ? readFileSync('/etc/os-release', 'utf8') : '';
  return Object.fromEntries(text.split('\n').filter(line => line.includes('=')).map(line => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1).replace(/^"|"$/g, '')];
  }));
}

/** Facts the evidence records for every run, and which backends this machine can use. */
export function probePlatform() {
  const release = osRelease();
  const status = readFileSync('/proc/self/status', 'utf8');
  const field = name => (status.match(new RegExp(`^${name}:\\s*(.*)$`, 'm')) ?? [])[1];
  const sysctl = file => (existsSync(file) ? readFileSync(file, 'utf8').trim() : 'absent');
  const sandbox = asSandboxUser();
  const userns = run(sandbox[0] ?? 'unshare', [...sandbox.slice(1), ...(sandbox.length ? ['unshare'] : []), '-Ur', 'true']);
  const bwrapPath = run('sh', ['-c', 'command -v bwrap']).out;
  const bwrap = bwrapPath ? run(sandbox[0] ?? bwrapPath, [...sandbox.slice(1), ...(sandbox.length ? [bwrapPath] : []), '--unshare-all', '--ro-bind', '/', '/', 'true']) : { ok: false, out: 'bwrap not found' };
  const lsm = existsSync('/sys/kernel/security/lsm') ? readFileSync('/sys/kernel/security/lsm', 'utf8').trim() : 'securityfs not mounted';
  const kernelConfig = existsSync('/proc/config.gz') ? execFileSync('sh', ['-c', 'zcat /proc/config.gz | grep -E "^(CONFIG_LSM|CONFIG_SECURITY_APPARMOR|CONFIG_SECURITY_LANDLOCK)=|^# CONFIG_SECURITY_APPARMOR is not set"'], { encoding: 'utf8' }).trim().split('\n') : [];
  return {
    os: `${release.PRETTY_NAME ?? 'unknown'}`,
    kernel: os.release(),
    arch: process.arch,
    machine: run('uname', ['-m']).out,
    harnessUid: process.getuid(),
    sandboxUid: process.getuid() === 0 ? SANDBOX_UID : process.getuid(),
    container: 'Firecracker microVM session sandbox, not a signed desktop install',
    pid1: readFileSync('/proc/1/comm', 'utf8').trim(),
    lsm,
    kernelConfig,
    apparmorRestrictUnprivilegedUserns: sysctl('/proc/sys/kernel/apparmor_restrict_unprivileged_userns'),
    maxUserNamespaces: sysctl('/proc/sys/user/max_user_namespaces'),
    seccomp: { actions: sysctl('/proc/sys/kernel/seccomp/actions_avail'), selfMode: field('Seccomp'), noNewPrivs: field('NoNewPrivs') },
    landlockAbi: landlockAbi(),
    unprivilegedUserns: { ok: userns.ok, detail: userns.out },
    bwrap: { path: bwrapPath || null, version: bwrapPath ? run(bwrapPath, ['--version']).out : null, unprivilegedRun: { ok: bwrap.ok, detail: bwrap.out } },
    cgroup: cgroupMode(),
  };
}

function cgroupMode() {
  const own = readFileSync('/proc/self/cgroup', 'utf8');
  const v2 = own.match(/^0::(.*)$/m)?.[1];
  const unifiedRoot = existsSync('/sys/fs/cgroup/cgroup.controllers') ? '/sys/fs/cgroup' : null;
  if (unifiedRoot && v2 !== undefined) {
    const scope = path.join(unifiedRoot, v2);
    const controllers = readFileSync(path.join(scope, 'cgroup.controllers'), 'utf8').trim().split(' ');
    if (['memory', 'pids', 'cpu'].every(name => controllers.includes(name))) return { mode: 'v2-delegated', scope, controllers };
  }
  if (process.getuid() === 0 && ['memory', 'pids', 'cpu', 'cpuacct'].every(name => existsSync(path.join(V1, name, 'tasks')))) {
    return { mode: 'v1-root', root: V1, controllers: ['memory', 'pids', 'cpu', 'cpuacct'] };
  }
  return { mode: null, detail: 'no cgroup v2 delegation with memory, pids and cpu, and no root cgroup v1' };
}

/**
 * One cgroup per instance, set up by the Host before the runner starts. v1-root is what this research VM
 * offers; v2-delegated is the stock Ubuntu desktop path through systemd's user delegation, run by
 * the desktop procedure on a hosted Ubuntu 24.04 runner.
 */
export class Budgets {
  constructor(cgroup, name) {
    this.cgroup = cgroup;
    this.name = name;
    if (cgroup.mode === 'v2-delegated') {
      // The no-internal-process rule: every process in the scope, the Host and whatever started it, moves
      // into a leaf before the scope enables controllers for its children (EBUSY otherwise).
      const supervisor = path.join(cgroup.scope, 'host');
      mkdirSync(supervisor, { recursive: true });
      const members = readFileSync(path.join(cgroup.scope, 'cgroup.procs'), 'utf8').split('\n').filter(Boolean);
      for (const pid of [...members, `${process.pid}`]) {
        try {
          writeFileSync(path.join(supervisor, 'cgroup.procs'), pid);
        } catch (error) {
          if (error.code !== 'ESRCH') throw error; // exited meanwhile
        }
      }
      writeFileSync(path.join(cgroup.scope, 'cgroup.subtree_control'), '+memory +pids +cpu');
    }
  }

  /** Creates the instance cgroup with its limits. */
  create(id, { memoryBytes, pids, cpuQuotaPercent }) {
    const { cgroup } = this;
    if (cgroup.mode === 'v1-root') {
      const dirs = this.v1Dirs(id);
      for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dirs.memory, 'memory.limit_in_bytes'), `${memoryBytes}`);
      writeFileSync(path.join(dirs.pids, 'pids.max'), `${pids}`);
      writeFileSync(path.join(dirs.cpu, 'cpu.cfs_period_us'), '100000');
      writeFileSync(path.join(dirs.cpu, 'cpu.cfs_quota_us'), `${cpuQuotaPercent * 1000}`);
    } else if (cgroup.mode === 'v2-delegated') {
      const dir = path.join(cgroup.scope, id);
      mkdirSync(dir);
      writeFileSync(path.join(dir, 'memory.max'), `${memoryBytes}`);
      writeFileSync(path.join(dir, 'memory.swap.max'), '0');
      writeFileSync(path.join(dir, 'pids.max'), `${pids}`);
      writeFileSync(path.join(dir, 'cpu.max'), `${cpuQuotaPercent * 1000} 100000`);
    } else {
      throw new Error('sandbox_unavailable: no cgroup backend for process budgets');
    }
    return this.handle(id);
  }

  v1Dirs(id) {
    return Object.fromEntries(this.cgroup.controllers.map(controller => [controller, path.join(this.cgroup.root, controller, this.name, id)]));
  }

  /** Reads and removes an existing instance cgroup, also one another Host process created. */
  handle(id) {
    const { cgroup } = this;
    if (cgroup.mode === 'v1-root') {
      const dirs = this.v1Dirs(id);
      const procs = Object.values(dirs).map(dir => path.join(dir, 'cgroup.procs'));
      return {
        id,
        // The shell joins every controller, then execs the sandbox chain, so no child starts outside.
        prefix: ['sh', '-c', `for f in ${procs.join(' ')}; do echo $$ > "$f"; done; exec "$@"`, 'sh'],
        read: () => ({
          peakBytes: Number(readFileSync(path.join(dirs.memory, 'memory.max_usage_in_bytes'), 'utf8')),
          memoryFailcnt: Number(readFileSync(path.join(dirs.memory, 'memory.failcnt'), 'utf8')),
          oomKills: Number((readFileSync(path.join(dirs.memory, 'memory.oom_control'), 'utf8').match(/oom_kill (\d+)/) ?? [0, 0])[1]),
          pidsMaxEvents: Number((readFileSync(path.join(dirs.pids, 'pids.events'), 'utf8').match(/max (\d+)/) ?? [0, 0])[1]),
          cpuNs: Number(readFileSync(path.join(dirs.cpuacct, 'cpuacct.usage'), 'utf8')),
          procs: readFileSync(path.join(dirs.pids, 'cgroup.procs'), 'utf8').trim().split('\n').filter(Boolean).length,
        }),
        // cgroup v1 has no cgroup.kill: signal every listed process; the caller repeats until none is left.
        killAll: () => killListed(path.join(dirs.pids, 'cgroup.procs')),
        remove: () => removeWhenReleased(Object.values(dirs)),
      };
    }
    const dir = path.join(cgroup.scope, id);
    const stat = (file, key) => Number((readFileSync(path.join(dir, file), 'utf8').match(new RegExp(`^${key} (\\d+)`, 'm')) ?? [0, 0])[1]);
    return {
      id,
      prefix: ['sh', '-c', `echo $$ > ${path.join(dir, 'cgroup.procs')}; exec "$@"`, 'sh'],
      read: () => ({
        peakBytes: Number(readFileSync(path.join(dir, 'memory.peak'), 'utf8')),
        memoryFailcnt: stat('memory.events', 'max'),
        oomKills: stat('memory.events', 'oom_kill'),
        pidsMaxEvents: stat('pids.events', 'max'),
        cpuNs: stat('cpu.stat', 'usage_usec') * 1000,
        procs: readFileSync(path.join(dir, 'cgroup.procs'), 'utf8').trim().split('\n').filter(Boolean).length,
      }),
      killAll: () => {
        writeFileSync(path.join(dir, 'cgroup.kill'), '1');
        return null;
      },
      remove: () => removeWhenReleased([dir]),
    };
  }

  /** Instance cgroups still present under this Host's root. */
  leftovers() {
    const root = this.cgroup.mode === 'v1-root' ? path.join(this.cgroup.root, 'memory', this.name) : this.cgroup.scope;
    if (!existsSync(root)) return [];
    return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name.startsWith('i-')).map(entry => entry.name);
  }

  removeRoot() {
    if (this.cgroup.mode === 'v1-root') {
      for (const controller of this.cgroup.controllers) {
        const dir = path.join(this.cgroup.root, controller, this.name);
        if (existsSync(dir)) rmdirSync(dir);
      }
    }
  }
}

function killListed(procsFile) {
  const pids = readFileSync(procsFile, 'utf8').trim().split('\n').filter(Boolean).map(Number);
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  return pids.length;
}

/**
 * Removes cgroup directories once the kernel has released them. Processes leave cgroup.procs as soon as
 * they start exiting, but rmdir answers EBUSY until the last of them is fully torn down, which for a
 * PID namespace whose init just died takes a moment. Resolves false if they are still held after 2 s.
 */
async function removeWhenReleased(dirs) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      for (const dir of dirs) if (existsSync(dir)) rmdirSync(dir);
      return true;
    } catch (error) {
      if (error.code !== 'EBUSY') throw error;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  return false;
}

/** The shared libraries a runner binary loads: the name the loader looks for and the real file, from ldd. */
export function sharedLibraries(binary) {
  const out = execFileSync('ldd', [binary], { encoding: 'utf8' });
  const libraries = [...out.matchAll(/(?:=>\s*)?(\/[^\s]+)\s+\(0x/g)].map(match => ({ name: match[1], file: realpathSync(match[1]) }));
  return [...new Map(libraries.map(library => [library.name, library])).values()];
}

// Node's OpenSSL start-up fails closed when its world-readable config exists but cannot be opened.
const OPENSSL_CONFIG = '/etc/ssl/openssl.cnf';

/**
 * The argv that starts `runner` under `backend`, and the snapshot root the runner sees.
 * none: the same uid with no confinement (the positive control, like today's stdio client).
 * ns: bubblewrap with user, mount, PID, network, IPC, UTS and cgroup namespaces, a minimal read-only view.
 * landlock: the launcher in sandbox/landlock-exec.c; no namespace at all.
 * landlock-abi4: the same launcher capped at Landlock ABI 4, the ABI of Ubuntu 24.04's 6.8 kernel.
 */
export function launchCommand({ backend, runner, snapshot, libraries, seccompFile, landlockExec, privateTmp }) {
  const sandboxUser = asSandboxUser();
  const loader = libraries.find(library => path.basename(library.name).startsWith('ld-linux'));
  if (backend === 'none') return { argv: [...sandboxUser, runner], snapshotRoot: snapshot, seccompFd: false };
  if (backend === 'ns') {
    const binds = libraries.flatMap(library => ['--ro-bind', library.file, library === loader ? '/lib64/ld-linux-x86-64.so.2' : path.join('/lib/x86_64-linux-gnu', path.basename(library.name))]);
    return {
      argv: [...sandboxUser, 'bwrap', '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--clearenv',
        '--ro-bind', runner, '/runner/runner', '--ro-bind', snapshot, '/snapshot', ...binds,
        '--proc', '/proc', '--dev', '/dev', ...(privateTmp ? ['--size', `${privateTmp}`, '--tmpfs', '/tmp'] : []),
        // bwrap's own root and /dev tmpfs are writable and executable by the sandbox user: a script could
        // write a shared object there and dlopen it. Both become read-only; bwrap 0.9 has no noexec tmpfs.
        '--remount-ro', '/', '--remount-ro', '/dev',
        '--chdir', '/', '--seccomp', '3', '/runner/runner'],
      snapshotRoot: '/snapshot',
      seccompFd: true,
    };
  }
  if (backend === 'landlock' || backend === 'landlock-abi4') {
    return {
      argv: [...sandboxUser, landlockExec, '--seccomp', seccompFile, ...(backend === 'landlock-abi4' ? ['--abi', '4'] : []),
        '--ro', snapshot, '--ro', '/etc/ld.so.cache',
        ...(existsSync(OPENSSL_CONFIG) ? ['--ro', OPENSSL_CONFIG] : []),
        ...libraries.filter(library => library !== loader).flatMap(library => ['--ro', library.file]), '--rx', loader.file, '--rx', runner,
        '--', runner],
      snapshotRoot: snapshot,
      seccompFd: false,
    };
  }
  throw new Error(`unknown backend ${backend}`);
}
