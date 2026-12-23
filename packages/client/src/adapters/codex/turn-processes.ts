import {
  descendantsOf,
  observeProcessTable,
  signalEntries,
  type ProcessEntry,
  type ProcessTable,
  type ProcessTableObservation,
  type ProcessTableSource,
} from '../../runtime/process-table.js';

interface ProcessTableReading {
  readonly table: ProcessTable;
  readonly source: ProcessTableSource;
}

const identity = (entry: ProcessEntry): string => `${String(entry.pid)}/${entry.start}`;

function identities(table: ProcessTable): ReadonlySet<string> {
  return new Set([...table.values()].map(entry => identity(entry)));
}

/**
 * Codex places each `exec_command` in its own process group while keeping its own
 * helpers in the root app-server's group, so root-group entries stay alive on turn abort.
 */
function inRootGroup(root: number, table: ProcessTable, entry: ProcessEntry): boolean {
  const group = table.get(root)?.pgid;
  return group !== undefined && group > 1 && entry.pgid === group;
}

/**
 * Descendants below `root` in `snapshot` outside root's group and absent from `baseline`.
 * Processes started before the turn outside root's group (such as persistent stdio MCP servers)
 * and their entire subtrees are spared.
 */
function turnEntries(root: number, baseline: ProcessTable, snapshot: ProcessTableReading): readonly ProcessEntry[] {
  const earlier = identities(baseline);
  const below = descendantsOf(snapshot.table, root, snapshot.source);
  const spared = new Set<number>();
  for (const entry of below) {
    if (earlier.has(identity(entry)) && !inRootGroup(root, snapshot.table, entry)) {
      for (const child of descendantsOf(snapshot.table, entry.pid, snapshot.source)) {
        spared.add(child.pid);
      }
    }
  }
  return below.filter(entry =>
    entry.pid !== root
    && !spared.has(entry.pid)
    && !inRootGroup(root, snapshot.table, entry)
    && !earlier.has(identity(entry)));
}

/**
 * Signal every still-live target (revalidated by pid+start in `fresh`) and any non-root-group
 * descendants it spawned since the snapshot. A process group is signalled only when every
 * member in `fresh` is a target.
 */
function endTurnEntries(root: number, targets: readonly ProcessEntry[], baseline: ProcessTable, fresh: ProcessTableReading): void {
  const earlier = identities(baseline);
  const entries = new Map<number, ProcessEntry>();
  for (const target of targets) {
    if (fresh.table.get(target.pid)?.start === target.start && target.pid !== root && target.pid !== process.pid) {
      entries.set(target.pid, target);
      for (const child of descendantsOf(fresh.table, target.pid, fresh.source)) {
        if (child.pid !== root && child.pid !== process.pid && !inRootGroup(root, fresh.table, child) && !earlier.has(identity(child))) {
          entries.set(child.pid, child);
        }
      }
    }
  }
  const everyMemberTargeted = (group: number): boolean =>
    [...fresh.table.values()].every(entry => entry.pgid !== group || entries.has(entry.pid));
  signalEntries(entries.values(), fresh.table, everyMemberTargeted);
}

interface PromptedTurn {
  readonly baseline: ProcessTableObservation;
  turnId: string | null;
}

interface AbortSnapshot {
  readonly turnId: string;
  readonly baseline: ProcessTableObservation | null;
  readonly snapshot: ProcessTableObservation;
}

/**
 * Tracks the real `codex app-server` process tree across turns on POSIX so an aborted turn
 * reaps detached turn commands while sparing pre-turn MCP servers and codex's own group.
 * Windows has no per-turn process groups and relies on whole-tree Job Object disposal on close.
 */
export class CodexTurnProcessTracker {
  private prompted: PromptedTurn | null = null;
  private readonly aborts = new Map<string, AbortSnapshot>();

  constructor(
    private readonly rootPid: () => number | undefined,
    private readonly readTable: () => ProcessTableObservation = () => observeProcessTable('ps'),
  ) {}

  beforePrompt(): void {
    if (process.platform === 'win32') return;
    this.prompted = { baseline: this.readTable(), turnId: null };
  }

  turnStarted(turnId: string): void {
    if (this.prompted !== null && this.prompted.turnId === null) {
      this.prompted.turnId = turnId;
    }
  }

  promptFailed(): void {
    if (this.prompted !== null && this.prompted.turnId === null) {
      this.prompted = null;
    }
  }

  beforeInterrupt(turnId: string): void {
    if (process.platform === 'win32' || turnId === '' || this.aborts.has(turnId)) return;
    const baseline = this.prompted !== null && (this.prompted.turnId === null || this.prompted.turnId === turnId)
      ? this.prompted.baseline
      : null;
    this.aborts.set(turnId, { turnId, baseline, snapshot: this.readTable() });
  }

  interruptRefused(turnId: string): void {
    this.aborts.delete(turnId);
  }

  turnCompleted(turnId: string | undefined, status: string | undefined): void {
    if (turnId !== undefined && this.prompted?.turnId === turnId) {
      this.prompted = null;
    }
    if (process.platform === 'win32') return;
    const matched = turnId !== undefined ? this.aborts.get(turnId) : undefined;
    if (turnId !== undefined) this.aborts.delete(turnId);
    else this.aborts.clear();
    if (matched === undefined || status !== 'interrupted') return;
    const root = this.rootPid();
    const { baseline, snapshot } = matched;
    if (root === undefined || baseline === null || !baseline.ok || !snapshot.ok) return;
    const held = baseline.table.get(root);
    if (held === undefined || snapshot.table.get(root)?.start !== held.start) return;
    const targets = turnEntries(root, baseline.table, snapshot);
    if (targets.length === 0) return;
    const fresh = this.readTable();
    if (!fresh.ok) return;
    endTurnEntries(root, targets, baseline.table, fresh);
  }

  clear(): void {
    this.prompted = null;
    this.aborts.clear();
  }
}
