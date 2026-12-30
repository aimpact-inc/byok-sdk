import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as childProcess from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureProcessIdentity, expectProcessNotLive, processGroupSnapshotDenied } from './support/process-liveness';
import {
  adoptOwnedProcessTree,
  attachOwnedProcessGroupLedger,
  currentBootId,
  ownedProcessGroupRuns,
  win32ProcessStart,
  readBootId,
  disposeOwnedProcessTree,
  reapOwnedProcessGroups,
  requestOwnedProcessTreeTermination,
  withOwnedProcessTree,
  type OwnedProcessGroupRecord,
} from '../adapters/process-tree';
import {
  disposeDurableShellGroups,
} from '../../../worker/src/adapters/pi-durable/process-groups.js';
import { isLiveProcessState, processSignalState, readProcessGroupRows } from '../util/process-signal-state';
import { OwnedProcessLedger, OwnedProcessResidueError } from '@byok-sdk/device/internal';
import { OWNED_PROCESSES_DIRECTORY } from '../../../device/src/daemon/owned-process-ledger.js';
import { readProcessTable, type ProcessEntry } from '../runtime/process-table.js';

vi.mock('node:child_process', { spy: true });

/**
 * #384 item 3 / #393: what a SIGKILLed daemon's owned runtime groups leave
 * behind on POSIX, and how the next owner of the store ends them. Every tree
 * here is a real process group.
 */

const spawned: ChildProcess[] = [];
const orphanGroups: number[] = [];
const detachers: Array<() => void> = [];
const forkingGroups = new Set<number>();
let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-owned-pgroup-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  // Independent of the disposer under test: also clean up when old code leaks a fork.
  for (const pgid of forkingGroups) {
    await expect.poll(() => {
      try { process.kill(-pgid, 'SIGKILL'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      return readProcessGroupRows().some(row => Number(row[2]) === pgid && isLiveProcessState(row[3]!));
    }, { timeout: 5000, interval: 20 }).toBe(false);
  }
  forkingGroups.clear();
  for (const detach of detachers.splice(0)) detach();
  await disposeDurableShellGroups(new Set([
    ...spawned.splice(0).flatMap(child => child.pid === undefined ? [] : [child.pid]),
    ...orphanGroups.splice(0),
  ]));
  await fs.rm(root, { recursive: true, force: true });
});

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    if (processSignalState(error, pgid) === 'gone') return false;
    throw error;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

/** The in-group tool shell runs `sleep 600; :`, so the sleep is the root's grandchild. */
const TOOL_SHELL = `sh -c 'sleep 600; :' &`;

/** A runtime tree this process owns: a detached group leader with an in-group tool shell. */
async function spawnOwnedTree(): Promise<{ child: ChildProcess; pgid: number; closed: Promise<void> }> {
  const child = spawn('/bin/sh', ['-c', `${TOOL_SHELL} echo $!; cat >/dev/null; wait`], withOwnedProcessTree({ stdio: ['pipe', 'pipe', 'ignore'] }));
  spawned.push(child);
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once('data', () => resolve());
    child.once('error', reject);
  });
  return { child, pgid: child.pid!, closed };
}

/**
 * What a dead daemon leaves: a group leader that is no longer this process's
 * child (re-parented, as after the daemon's SIGKILL), with an in-group tool
 * shell and a child in a session of its own. The root ignores stdin EOF.
 */
async function spawnOrphanedTree(): Promise<{ pgid: number; toolPid: number; sessionPid: number }> {
  const pids = path.join(root, `tree-${Math.random().toString(16).slice(2)}.json`);
  const rootScript = `${TOOL_SHELL} tool=$!; perl -MPOSIX -e 'POSIX::setsid(); exec "sleep", "600"' & printf '{"pgid":%d,"toolPid":%d,"sessionPid":%d}' $$ $tool $! > "$0.tmp"; mv "$0.tmp" "$0"; wait`;
  const launcher = spawn('/bin/sh', ['-c', `perl -e 'setpgrp(0, 0); exec @ARGV' /bin/sh -c "$1" "$2" </dev/null >/dev/null 2>&1 &`, 'launcher', rootScript, pids], { stdio: 'ignore' });
  await new Promise<void>((resolve) => launcher.once('exit', () => resolve()));
  for (;;) {
    try {
      const tree = JSON.parse(await fs.readFile(pids, 'utf8')) as { pgid: number; toolPid: number; sessionPid: number };
      orphanGroups.push(tree.pgid, tree.sessionPid);
      return tree;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

/** A dead writer: no process holds this pid with this start time. */
const DEAD_WRITER = { writerPid: 999_999, writerStart: 'not a start time' };

/** What a SIGKILLed daemon's ledger holds for `pgid`. */
function recordFor(pgid: number): OwnedProcessGroupRecord {
  const entry = readProcessTable().get(pgid);
  if (entry === undefined) throw new Error('fixture root is not in the process table');
  return { pgid, rootStart: entry.start, bootId: currentBootId(), ...DEAD_WRITER };
}

/** A start time later than any process now running, in this platform's table format. */
const FUTURE_START = process.platform === 'linux' ? '999999999999999' : 'Fri Jan  1 00:00:00 2100';

function synthetic(pgid: number, rootStart: string, bootId = 'fixture-boot'): OwnedProcessGroupRecord {
  return { pgid, rootStart, bootId, ...DEAD_WRITER };
}

const NOTHING = { found: 0, terminated: 0, survived: 0, liveWriter: 0, survivors: [] };

function attachRecorder(): { adopted: OwnedProcessGroupRecord[]; disposed: OwnedProcessGroupRecord[] } {
  const seen = { adopted: [] as OwnedProcessGroupRecord[], disposed: [] as OwnedProcessGroupRecord[] };
  detachers.push(attachOwnedProcessGroupLedger({
    adopted: async (record) => { seen.adopted.push(record); },
    disposed: async (record) => { seen.disposed.push(record); },
  }));
  return seen;
}

async function ledgerFiles(): Promise<string[]> {
  try {
    return await fs.readdir(path.join(root, OWNED_PROCESSES_DIRECTORY));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

describe('boot identity (#393)', () => {
  const fail = (): never => { throw new Error('unexpected source'); };

  it('darwin reads the per-boot kern.bootsessionuuid, never the clock-adjusted kern.boottime', () => {
    const keys: string[] = [];
    expect(readBootId('darwin', { readFile: fail, sysctl: (key) => { keys.push(key); return 'A1B2C3D4-0000-4000-8000-000000000000\n'; } }))
      .toBe('A1B2C3D4-0000-4000-8000-000000000000');
    expect(keys).toEqual(['kern.bootsessionuuid']);
  });

  it('linux reads boot_id', () => {
    const files: string[] = [];
    expect(readBootId('linux', { sysctl: fail, readFile: (file) => { files.push(file); return 'f00d\n'; } })).toBe('f00d');
    expect(files).toEqual(['/proc/sys/kernel/random/boot_id']);
  });

  it('fails closed when the identity is unreadable, empty or oversized', () => {
    expect(() => readBootId('darwin', { readFile: fail, sysctl: () => { throw new Error('no sysctl'); } })).toThrow('the boot identity could not be read');
    expect(() => readBootId('darwin', { readFile: fail, sysctl: () => '\n' })).toThrow('the boot identity could not be read');
    expect(() => readBootId('darwin', { readFile: fail, sysctl: () => 'x'.repeat(65) })).toThrow('the boot identity could not be read');
  });

  it.skipIf(process.platform !== 'darwin')('on this darwin host it is the kernel\u2019s boot session uuid', () => {
    expect(currentBootId()).toBe(execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' }).trim());
  });
});

describe.skipIf(process.platform === 'win32')('owned runtime process groups after a daemon SIGKILL (#384, #393)', () => {
  // A live fixture's cleanup must confirm real group quiescence via /bin/ps.
  const nativeTest = it.skipIf(processGroupSnapshotDenied());

  nativeTest('adoption records only the group id and root start time, and the disposal receipt removes it', async () => {
    const seen = attachRecorder();
    const tree = await spawnOwnedTree();
    await adoptOwnedProcessTree({ child: tree.child, label: 'fixture' });
    const table = readProcessTable();
    expect(seen.adopted).toEqual([{
      pgid: tree.pgid, rootStart: table.get(tree.pgid)!.start, bootId: currentBootId(),
      writerPid: process.pid, writerStart: table.get(process.pid)!.start,
    }]);
    expect(seen.disposed).toEqual([]);

    const options = { child: tree.child, waitClosed: () => tree.closed, isClosed: () => tree.child.exitCode !== null || tree.child.signalCode !== null, label: 'fixture' };
    await requestOwnedProcessTreeTermination(options);
    await disposeOwnedProcessTree(options);
    expect(groupAlive(tree.pgid)).toBe(false);
    expect(seen.disposed).toEqual(seen.adopted);
  });

  nativeTest('durable disposal reaps members born while the group continuously forks', async () => {
    for (let attempt = 0; attempt < 20; attempt++) {
      const child = spawn('/bin/sh', ['-c', 'echo ready; while :; do sleep 600 & done'],
        withOwnedProcessTree({ cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }));
      const pgid = child.pid!;
      forkingGroups.add(pgid);
      await new Promise<void>((resolve, reject) => {
        child.stdout!.once('data', () => resolve());
        child.once('error', reject);
      });
      const groups = new Set([pgid]);
      await disposeDurableShellGroups(groups);
      expect(groups.size).toBe(0);
      expect(readProcessGroupRows().filter(row => Number(row[2]) === pgid && isLiveProcessState(row[3]!))).toEqual([]);
    }
  }, 30_000);

  nativeTest('startup reclaim reaps members born while the group continuously forks', async () => {
    const marker = path.join(root, 'reclaim-forked');
    const script = `process.on('SIGUSR2', () => require('node:child_process').spawn('/bin/sh', ['-c', 'sleep 600 & echo ready > "$1"; while :; do sleep 600 & sleep 0.01; done', 'forker', ${JSON.stringify(marker)}], { stdio: 'ignore' })); console.log('ready'); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['-e', script],
      withOwnedProcessTree({ cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'] }));
    const pgid = child.pid!;
    forkingGroups.add(pgid);
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('error', reject);
    });
    const record = recordFor(pgid);
    const nativeKill = process.kill.bind(process);
    let first = true;
    let late: ProcessEntry[] = [];
    const signals = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (Math.abs(pid) === pgid && signal === 'SIGKILL' && first) {
        first = false;
        // Real births after reclaim's first snapshot, missed by its first delivery.
        nativeKill(pgid, 'SIGUSR2');
        execFileSync('/bin/sh', ['-c', 'while ! test -f "$1"; do sleep 0.01; done', 'wait', marker], { timeout: 2000 });
        late = [...readProcessTable().values()].filter(entry => entry.pgid === pgid && entry.pid !== pgid);
        expect(late.length).toBeGreaterThan(0);
        return nativeKill(pgid, 'SIGKILL');
      }
      return nativeKill(pid, signal);
    });
    expect(await reapOwnedProcessGroups([record])).toEqual({ ...NOTHING, found: 1, terminated: 1, ended: [record] });
    expect(first).toBe(false);
    late.forEach(expectProcessNotLive);
    expect(readProcessGroupRows().filter(row => Number(row[2]) === pgid && isLiveProcessState(row[3]!))).toEqual([]);
    expect(signals.mock.calls.some(([pid, signal]) => signal === 'SIGKILL' && late.some(entry => entry.pid === pid))).toBe(true);
  });

  nativeTest('an unreadable process table fails the adoption instead of skipping the record', async () => {
    attachRecorder();
    const tree = await spawnOwnedTree();
    await expect(adoptOwnedProcessTree({ child: tree.child, label: 'fixture', readProcessTableFn: () => new Map() }))
      .rejects.toThrow('the process table is unreadable');
  });

  nativeTest('a running root missing from the table fails the adoption; an exited one records nothing', async () => {
    const seen = attachRecorder();
    const running = await spawnOwnedTree();
    const withoutRoot = () => new Map([...readProcessTable()].filter(([pid]) => pid !== running.pgid));
    await expect(adoptOwnedProcessTree({ child: running.child, label: 'fixture', readProcessTableFn: withoutRoot }))
      .rejects.toThrow('its root is missing from the process table');

    const exited = spawn('/bin/sh', ['-c', 'exit 0'], withOwnedProcessTree({ stdio: 'ignore' }));
    await new Promise<void>((resolve) => exited.once('exit', () => resolve()));
    await adoptOwnedProcessTree({ child: exited, label: 'fixture' });
    expect(seen.adopted).toEqual([]);
  });

  nativeTest('a ledger write failure fails the adoption', async () => {
    detachers.push(attachOwnedProcessGroupLedger({
      adopted: async () => { throw new Error('ledger unavailable'); },
      disposed: async () => {},
    }));
    const tree = await spawnOwnedTree();
    await expect(adoptOwnedProcessTree({ child: tree.child, label: 'fixture' })).rejects.toThrow('ledger unavailable');
  });

  nativeTest('the store ledger writes one 0600 file per group with no path or command, and removes it on disposal', async () => {
    const ledger = new OwnedProcessLedger(root);
    detachers.push(attachOwnedProcessGroupLedger(ledger));
    const tree = await spawnOwnedTree();
    await adoptOwnedProcessTree({ child: tree.child, label: 'fixture' });
    const [name] = await ledgerFiles();
    const file = path.join(root, OWNED_PROCESSES_DIRECTORY, name!);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    const raw = await fs.readFile(file, 'utf8');
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['bootId', 'pgid', 'recordedAt', 'rootStart', 'version', 'writerPid', 'writerStart']);
    expect(raw).not.toContain(root);
    expect(raw).not.toMatch(/sleep|\/bin\/sh|fixture/u);

    const options = { child: tree.child, waitClosed: () => tree.closed, isClosed: () => tree.child.exitCode !== null || tree.child.signalCode !== null, label: 'fixture' };
    await requestOwnedProcessTreeTermination(options);
    await disposeOwnedProcessTree(options);
    expect(await ledgerFiles()).toEqual([]);
  });

  nativeTest('reconcile ends a crashed run’s group — in-group grandchild and own-session child included — and empties the ledger', async () => {
    const tree = await spawnOrphanedTree();
    const ledger = new OwnedProcessLedger(root);
    await ledger.adopted(recordFor(tree.pgid));
    // The root ignored EOF and is not this process's child: nothing here owns it.
    expect(readProcessTable().get(tree.pgid)?.ppid).not.toBe(process.pid);
    const descendants = [tree.toolPid, tree.sessionPid].map(captureProcessIdentity);

    expect(await ledger.reconcile()).toEqual({ recorded: 1, found: 1, terminated: 1, survived: 0, liveWriter: 0 });
    expect(groupAlive(tree.pgid)).toBe(false);
    descendants.forEach(expectProcessNotLive);
    expect(await ledgerFiles()).toEqual([]);
  });

  nativeTest('ends what still carries the pgid after the root itself is gone', async () => {
    const tree = await spawnOrphanedTree();
    const record = recordFor(tree.pgid);
    process.kill(tree.pgid, 'SIGKILL');
    await expect.poll(() => readProcessTable().has(tree.pgid)).toBe(false);
    expect(processAlive(tree.toolPid)).toBe(true);
    expect(groupAlive(tree.pgid)).toBe(true);

    expect(await reapOwnedProcessGroups([record])).toEqual({ ...NOTHING, found: 1, terminated: 1, ended: [record] });
    expect(groupAlive(tree.pgid)).toBe(false);
  });

  nativeTest('a leaderless group holding a process older than the recorded root is not ours: no signal', async () => {
    const tree = await spawnOrphanedTree();
    process.kill(tree.pgid, 'SIGKILL');
    await expect.poll(() => readProcessTable().has(tree.pgid)).toBe(false);
    // The recorded root claims to have started after every process now in the group.
    const record = synthetic(tree.pgid, FUTURE_START, currentBootId());
    const signals = vi.spyOn(process, 'kill');
    expect(await reapOwnedProcessGroups([record])).toEqual({ ...NOTHING, ended: [record] });
    expect(signals.mock.calls.filter(([, signal]) => signal === 'SIGKILL')).toEqual([]);
    expect(processAlive(tree.toolPid)).toBe(true);
    expect(groupAlive(tree.pgid)).toBe(true);
  });

  nativeTest('a record from an earlier boot is declared ended without any signal', async () => {
    const tree = await spawnOrphanedTree();
    const record = { ...recordFor(tree.pgid), bootId: 'an-earlier-boot' };
    const ledger = new OwnedProcessLedger(root);
    await ledger.adopted(record);
    expect(await ledger.reconcile()).toEqual({ recorded: 1, found: 0, terminated: 0, survived: 0, liveWriter: 0 });
    expect(processAlive(tree.pgid)).toBe(true);
    expect(processAlive(tree.toolPid)).toBe(true);
    expect(await ledgerFiles()).toEqual([]);
  });

  nativeTest('signals nothing when the leader pid now belongs to a different process', async () => {
    const tree = await spawnOrphanedTree();
    // Same pid, different start time: what a reused pid looks like.
    const reused = synthetic(tree.pgid, 'Thu Jan  1 00:00:00 1970', currentBootId());
    expect(await reapOwnedProcessGroups([reused])).toEqual({ ...NOTHING, ended: [reused] });
    expect(processAlive(tree.pgid)).toBe(true);
    expect(processAlive(tree.toolPid)).toBe(true);
    expect(processAlive(tree.sessionPid)).toBe(true);
  });

  nativeTest('a record whose writer process still runs is left alone and kept, even in another store\u2019s ledger', async () => {
    const tree = await spawnOrphanedTree();
    const table = readProcessTable();
    const live = { ...recordFor(tree.pgid), writerPid: process.pid, writerStart: table.get(process.pid)!.start };
    const ledger = new OwnedProcessLedger(root);
    await ledger.adopted(live);
    expect(await ledger.reconcile()).toEqual({ recorded: 1, found: 0, terminated: 0, survived: 0, liveWriter: 1 });
    expect(groupAlive(tree.pgid)).toBe(true);
    expect(await ledgerFiles()).toHaveLength(1);
  });

  nativeTest('a group that is already gone is confirmed ended and its record dropped', async () => {
    const tree = await spawnOrphanedTree();
    const ledger = new OwnedProcessLedger(root);
    await ledger.adopted(recordFor(tree.pgid));
    process.kill(-tree.pgid, 'SIGKILL');
    await expect.poll(() => groupAlive(tree.pgid)).toBe(false);
    expect(await ledger.reconcile()).toEqual({ recorded: 1, found: 0, terminated: 0, survived: 0, liveWriter: 0 });
    expect(await ledgerFiles()).toEqual([]);
  });

  it('a surviving group refuses reconciliation and keeps every record for the next attempt', async () => {
    const records = [synthetic(4242, 'Tue Oct 13 10:00:00 2026'), synthetic(4343, 'Tue Oct 13 10:00:01 2026')];
    const refusing = new OwnedProcessLedger(root, {
      reap: async () => ({ found: 2, terminated: 1, survived: 1, liveWriter: 0, ended: [records[0]!], survivors: [records[1]!] }),
    });
    for (const record of records) await refusing.adopted(record);
    const before = (await ledgerFiles()).sort();
    const refusal = await refusing.reconcile().catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(OwnedProcessResidueError);
    // The message names the surviving record by full path and the operator remedy.
    expect((refusal as Error).message).toContain(path.join(root, OWNED_PROCESSES_DIRECTORY));
    expect((refusal as Error).message).toContain('Verify the processes are gone, then delete');
    expect((await ledgerFiles()).sort()).toEqual(before);

    const reaped: Array<readonly OwnedProcessGroupRecord[]> = [];
    const next = new OwnedProcessLedger(root, {
      reap: async (groups) => { reaped.push(groups); return { ...NOTHING, ended: [...groups] }; },
    });
    expect(await next.reconcile()).toEqual({ recorded: 2, found: 0, terminated: 0, survived: 0, liveWriter: 0 });
    expect([...reaped[0]!].sort((a, b) => a.pgid - b.pgid)).toEqual(records);
    expect(await ledgerFiles()).toEqual([]);
  });

  it('damaged records fail closed, after the groups of all others are ended', async () => {
    const reaped: Array<readonly OwnedProcessGroupRecord[]> = [];
    const ledger = new OwnedProcessLedger(root, {
      reap: async (groups) => { reaped.push(groups); return { ...NOTHING, ended: [...groups] }; },
    });
    await ledger.adopted(synthetic(4242, 'Tue Oct 13 10:00:00 2026'));
    const [corrupt] = await ledgerFiles();
    const file = path.join(root, OWNED_PROCESSES_DIRECTORY, corrupt!);
    await fs.writeFile(file, '{"pgid":4242}');
    const folder = path.join(root, OWNED_PROCESSES_DIRECTORY, `${'0'.repeat(32)}.json`);
    await fs.mkdir(folder);
    const readable = synthetic(4343, 'Tue Oct 13 10:00:01 2026');
    await ledger.adopted(readable);

    const refusal = await ledger.reconcile().catch((error: unknown) => error as Error);
    expect((refusal as Error).message).toContain(`${file} is corrupt; verify the recorded processes are gone, then delete ${file}`);
    expect((refusal as Error).message).toContain(`${folder} is not a regular file`);
    expect(reaped).toEqual([[readable]]);
    expect((await ledgerFiles()).sort()).toEqual([path.basename(folder), corrupt].sort());
  });

  nativeTest('win32 is unchanged: adoption records nothing and the reaper signals nothing', async () => {
    const seen = attachRecorder();
    const tree = await spawnOwnedTree();
    const assigned: number[] = [];
    await adoptOwnedProcessTree({
      child: tree.child,
      label: 'fixture',
      platform: 'win32',
      jobObject: { assign: async (pid) => { assigned.push(pid); return { release() {} }; } },
    });
    expect(assigned).toEqual([tree.pgid]);
    expect(seen.adopted).toEqual([]);
    const orphan = await spawnOrphanedTree();
    expect(await reapOwnedProcessGroups([recordFor(orphan.pgid)], { platform: 'win32' })).toEqual({ ...NOTHING, ended: [] });
    expect(groupAlive(orphan.pgid)).toBe(true);
  });
});

describe('a recorded migrate group (#2011)', () => {
  it.skipIf(process.platform === 'win32')('has ended only in an earlier boot or on ESRCH; any other answer counts as running', () => {
    // The native boot read has its own test. This case varies the recorded boot and signal result.
    const sysctl = process.platform === 'darwin'
      ? vi.spyOn(childProcess, 'execFileSync').mockReturnValue('11111111-2222-3333-4444-555555555555\n')
      : undefined;
    try {
      const group = { pgid: 4242, rootStart: '1', bootId: currentBootId(), writerPid: process.pid, writerStart: '' };
      const kill = (code?: string) => () => { if (code !== undefined) throw Object.assign(new Error(code), { code }); };
      expect(ownedProcessGroupRuns({ ...group, bootId: 'an earlier boot' }, 'linux', kill())).toBe(false);
      expect(ownedProcessGroupRuns(group, 'linux', kill('ESRCH'))).toBe(false);
      expect(ownedProcessGroupRuns(group, 'linux', kill('EPERM'))).toBe(true);
      expect(ownedProcessGroupRuns(group, 'linux', kill())).toBe(true);
    } finally {
      sysctl?.mockRestore();
    }
  });

  it('win32 reads the root start in ticks, none for a missing pid, and throws on anything else', () => {
    const answer = (status: number, stdout: string) => (() => ({ status, stdout })) as never;
    expect(win32ProcessStart(7, answer(0, '638000000000000000\r\n'))).toBe('638000000000000000');
    expect(win32ProcessStart(7, answer(0, 'none'))).toBeUndefined();
    expect(() => win32ProcessStart(7, answer(0, ''))).toThrow(/process 7/);
    expect(() => win32ProcessStart(7, answer(1, 'none'))).toThrow(/process 7/);
  });
});
