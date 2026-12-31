import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createEnvelope } from '@byok-sdk/wire';
import { type Daemon, createDaemonWithAdapters } from '@byok-sdk/device/internal';
import { FRESH_DAEMON_EGRESS, FRESH_OFFER } from '../../../device/src/__tests__/fixtures/fresh-offer';
import { SqliteLocalTaskJournal } from '@byok-sdk/device';
import { DurableRecovery } from '../adapters/pi-durable/recovery';
import type {
  RuntimeAdapterPrepareInput,
  RuntimeAdapterPrepareResult,
  RuntimeOperationStartInput,
} from '@byok-sdk/runtime';
import { StubRuntimeAdapter } from './fixtures/stub-adapter';
import { TestServer } from '../../../device/src/__tests__/fixtures/test-server';
const roots: string[] = [];
let daemon: Daemon | undefined, journal: SqliteLocalTaskJournal | undefined, server: TestServer | undefined;
let release: (() => void) | undefined;
afterEach(async () => { release?.(); await daemon?.stop(); await journal?.close(); await server?.close(); vi.restoreAllMocks(); for (const root of roots.splice(0)) await rm(root,{recursive:true,force:true}); });
// Windows durable config is intentionally refused pending Job Object parent-death verification.
it.skipIf(process.platform === 'win32')('TaskRunner waits for the real durable journal commit before ACK and leaves recoverable interrupted work', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(),'byok-durable-journal-')); roots.push(root);
  const storeDir = path.join(root,'store'); journal = new SqliteLocalTaskJournal({storeDir});
  const write = journal.recordTransition.bind(journal);
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = false, acknowledged = false, captured: RuntimeOperationStartInput | undefined;
  vi.spyOn(journal,'recordTransition').mockImplementation(async record => {
    if (record.detail && JSON.parse(record.detail).kind === 'tool-intent') { entered = true; await gate; }
    await write(record);
  });
  class Adapter extends StubRuntimeAdapter {
    override async prepare(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> {
      const base = await super.prepare(input); if (base.kind !== 'prepared') throw new Error('fixture refused');
      return {kind:'prepared',operation:{
        resolveRuntimeLaunch: async () => ({kind:'pi-durable',release:async()=>{}} as never),
        start: async resources => {
          captured = resources;
          if (!resources.durableContext) throw new Error('TaskRunner omitted durable lifecycle');
          const recovery = new DurableRecovery(resources.durableContext.lifecycle);
          await recovery.beforeTool('tool-id'); acknowledged = true;
          await recovery.committedTool('tool-id'); await recovery.crash();
          return base.operation.start(resources);
        },
      }};
    }
  }
  // The daemon wires the durable journal from the declared lane, not from config.
  const adapter = new Adapter('pi', undefined, { steer: false, resume: false, approvalInteractive: true, mcpToolsets: true, durableLane: true }); server = await TestServer.start();
  daemon = createDaemonWithAdapters({ storage: { scratchRoot: testScratchRoot() },  localAgentRelease:{version:'0.0.0-test'},productName:'Test',productId:'durable-wiring',serverUrl:server.url,
    storeDir, agentHome:{hostStorageRoot:path.join(root,'home')},agentEgress:FRESH_DAEMON_EGRESS,
    piByokLauncher:{command:'unused-custody',profileDbPath:path.join(root,'profiles'),sessionDir:path.join(root,'sessions')},
  },[adapter],{journal});
  const record = await daemon.pair('pairing-code'); await daemon.start();
  server.send(createEnvelope('task.offer',{instruction:'Host input',target:{ lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },agentRef:{agentId:'durable-agent',profileRevision:'1'},...FRESH_OFFER},{taskId:'durable-wiring-task',seq:server.nextSeq()}));
  await vi.waitFor(() => expect(entered).toBe(true));
  expect(acknowledged).toBe(false);
  const db = new DatabaseSync(path.join(storeDir,'daemon.db'),{readOnly:true});
  try {
    expect(db.prepare('SELECT count(*) AS n FROM journal_transition').get()).toEqual({n:0});
    expect(db.prepare('SELECT local_state FROM journal_task').get()).toEqual({local_state:'admitted'});
    release!(); await server.waitFor(event => event.type === 'task.started' && event.task_id === 'durable-wiring-task');
    expect(acknowledged).toBe(true);
    const rows = db.prepare('SELECT detail,to_state,from_state FROM journal_transition ORDER BY rowid').all() as Array<{detail:string;to_state:string;from_state:string|null}>;
    expect(rows.map(row => JSON.parse(row.detail).kind)).toEqual(['tool-intent','tool-committed','respawn-intent']);
    expect(rows.map(row => JSON.parse(row.detail).leaseId)).toEqual(Array(3).fill(captured!.manifest.lease!.leaseId));
    expect(rows.map(row => row.to_state)).toEqual(['running','running','running']);
    expect(rows.map(row => row.from_state)).toEqual([null,null,null]);
    const recovery = await journal.listRecoveryTasks({tenantId:'tenant-test',productId:'durable-wiring',deviceId:record.deviceId});
    expect(recovery).toMatchObject([{taskId:'durable-wiring-task',localState:'running',claimedRuntime:'pi'}]);
    expect(JSON.parse(recovery[0]!.envelopeBytes).payload.agentRef).toEqual({agentId:'durable-agent',profileRevision:'1'});
  } finally { db.close(); }
});
