import { describe, expect, it } from 'vitest';
import type { DaemonEvent, DaemonTaskInfo } from '@byok-sdk/device';
import {
  formatAgentEvent,
  formatApprovalsListLines,
  formatDaemonEventLine,
  formatLiveStatusLines,
  formatRuntimeEnvironmentLines,
  formatRuntimeLines,
  formatRunWithoutAsking,
  formatStatusLines,
  formatTaskLine,
  formatTaskListLines,
  formatToolsetsReloadReceiptLines,
  type StatusView,
} from '../diagnostics/format';
import type { PendingApproval } from '@byok-sdk/device';
import type { ControlStatusResult } from '@byok-sdk/device/internal/cli-control';
import type { RuntimeObservation } from '@byok-sdk/runtime';

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\[/;

describe('diagnostics/format: formatAgentEvent', () => {
  it('renders every known AgentEvent type as plain, single-line text', () => {
    expect(formatAgentEvent({ type: 'progress', text: 'doing the thing' })).toBe('progress: "doing the thing"');
    expect(formatAgentEvent({ type: 'tool_use', tool: 'bash' })).toBe('tool_use: bash');
    expect(formatAgentEvent({ type: 'tool_result', tool: 'bash' })).toBe('tool_result: bash');
    expect(formatAgentEvent({ type: 'artifact', name: 'out.txt', contentType: 'text/plain' })).toBe(
      'artifact: out.txt (text/plain)',
    );
    expect(formatAgentEvent({ type: 'turn_end' })).toBe('turn_end');
    expect(formatAgentEvent({ type: 'error', message: 'boom' })).toBe('error: "boom"');
    expect(formatAgentEvent({ type: 'usage', inputTokens: 10, outputTokens: 5, totalTokens: 15 })).toBe(
      'usage: in=10 out=5 total=15',
    );
    expect(formatAgentEvent({ type: 'usage' })).toBe('usage: (no fields reported)');
  });

  it('escapes embedded quotes/newlines so a progress line never breaks onto a second physical line', () => {
    const line = formatAgentEvent({ type: 'progress', text: 'line one\nline "two"' });
    expect(line.includes('\n')).toBe(false);
    expect(line).toBe('progress: "line one\\nline \\"two\\""');
  });
});

describe('diagnostics/format: formatDaemonEventLine', () => {
  it('quotes a retention failure task id, which the protocol does not constrain', () => {
    expect(formatDaemonEventLine({ kind: 'retention-failure', ts: 'T', trigger: 'periodic', classId: 'confirmed-journal', code: 'sweep_failed', count: 1, taskId: 'a\n\u001b[2Jb' }))
      .toBe('[T] retention-failure trigger=periodic class=confirmed-journal count=1 code=sweep_failed taskId="a\\n\\u001b[2Jb"');
  });
  it('F6 renders suppressed built-in risk codes on local decision and reminder lines', () => {
    expect(formatDaemonEventLine({ kind: 'tool-authorization', ts: 'T', taskId: 't', toolName: 'bash',
      decision: 'allow', authorization: { source: 'rule', ruleIds: ['push-origin'] }, reasons: [], suppressedReasons: ['destructive-git'] }))
      .toBe('[T] tool-authorization taskId="t" tool="bash" decision=allow source=rule ruleIds=["push-origin"] reasons= suppressedReasons=destructive-git');
    expect(formatDaemonEventLine({ kind: 'tool-reminder', ts: 'T', taskId: 't', toolName: 'bash',
      authorization: { source: 'rule', ruleIds: ['ask-push'] }, reasons: ['custom-rule'], suppressedReasons: ['destructive-git'], summary: 'review' }))
      .toBe('[T] tool-reminder taskId="t" tool="bash" source=rule ruleIds=["ask-push"] reasons=custom-rule suppressedReasons=destructive-git summary="review"');
  });

  it('renders file-scope deny and adoption audit without paths', () => {
    expect(formatDaemonEventLine({ kind: 'file-scope', ts: 'T', taskId: 't1', decision: 'deny', lane: 'rpc',
      homeAccess: 'writer', scope: { source: 'host', mode: 'workspaces', digest: 'd1' }, rootId: 'repo',
      access: 'write', code: 'file_scope_unavailable', reason: 'symlink' }))
      .toBe('[T] file-scope taskId="t1" decision=deny lane=rpc homeAccess=writer mode=workspaces digest=d1 rootId="repo" access=write code=file_scope_unavailable reason=symlink');
    expect(formatDaemonEventLine({ kind: 'file-scope', ts: 'T', taskId: 't2', decision: 'policy-adoption', lane: 'rpc',
      homeAccess: 'writer', scope: { source: 'host', mode: 'home', digest: 'd2' }, rootIds: ['home'] }))
      .toBe('[T] file-scope taskId="t2" decision=policy-adoption lane=rpc homeAccess=writer mode=home digest=d2 rootIds=["home"]');
  });

  it('renders local rule decisions and reminder provenance without additional input content', () => {
    expect(formatDaemonEventLine({ kind: 'tool-authorization', ts: 'T', taskId: 't1', toolName: 'bash', toolCallId: 'c1',
      decision: 'allow', authorization: { source: 'rule', ruleIds: ['push-origin'] }, reasons: [] }))
      .toBe('[T] tool-authorization taskId="t1" tool="bash" decision=allow source=rule ruleIds=["push-origin"] reasons=');
    expect(formatDaemonEventLine({ kind: 'tool-reminder', ts: 'T', taskId: 't1', toolName: 'read',
      authorization: { source: 'floor', ruleIds: [] }, reasons: ['sensitive-path'], summary: 'protected path' }))
      .toBe('[T] tool-reminder taskId="t1" tool="read" source=floor ruleIds=[] reasons=sensitive-path summary="protected path"');
  });
  it('renders each DaemonEvent kind on one plain line prefixed with its timestamp', () => {
    const cases: DaemonEvent[] = [
      { kind: 'offered', ts: 'T', taskId: 't1', runtime: 'pi' },
      { kind: 'claimed', ts: 'T', taskId: 't1' },
      { kind: 'claimed', ts: 'T', taskId: 't1', claimedRuntime: 'pi' },
      { kind: 'started', ts: 'T', taskId: 't1' },
      { kind: 'progress', ts: 'T', taskId: 't1', event: { type: 'turn_end' } },
      { kind: 'artifact', ts: 'T', taskId: 't1', name: 'out.txt', contentType: 'text/plain' },
      { kind: 'awaiting-approval', ts: 'T', taskId: 't1', summary: 'needs a human' },
      { kind: 'awaiting-approval', ts: 'T', taskId: 't1', summary: 'needs a human', approvalId: 'appr-1' },
      { kind: 'completed', ts: 'T', taskId: 't1', summary: 'done', sessionRef: 'sess-1' },
      { kind: 'failed', ts: 'T', taskId: 't1', reason: 'boom', retryable: false },
      { kind: 'failed', ts: 'T', taskId: 't1', reason: 'declined', retryable: false, preClaim: true },
      { kind: 'cancelled', ts: 'T', taskId: 't1', reason: 'user cancelled' },
      { kind: 'cancelled', ts: 'T', taskId: 't1' },
      { kind: 'lifecycle', ts: 'T', lifecycle: { phase: 'running', connection: 'open' } },
      { kind: 'paired', ts: 'T', deviceId: 'dev-1' },
      { kind: 'unpaired', ts: 'T' },
      { kind: 'runtimes-detected', ts: 'T', runtimes: ['pi', 'claude'].map(id => ({ id, present: true, outcome: 'available' as const, steer: true, resume: true })) },
      { kind: 'shutdown-complete', ts: 'T', reason: 'operator' },
      { kind: 'shutdown-complete', ts: 'T', reason: 'operator', undeliveredOutboxCount: 0 },
      { kind: 'shutdown-complete', ts: 'T', reason: 'operator', undeliveredOutboxCount: 2 },
    ];

    expect(cases.map((event) => formatDaemonEventLine(event))).toEqual([
      '[T] offered taskId="t1" runtime=pi',
      '[T] claimed taskId="t1"',
      '[T] claimed taskId="t1" claimedRuntime=pi',
      '[T] started taskId="t1"',
      '[T] progress taskId="t1" turn_end',
      '[T] artifact taskId="t1" name=out.txt contentType=text/plain',
      '[T] awaiting-approval taskId="t1" summary="needs a human"',
      '[T] awaiting-approval taskId="t1" approvalId=appr-1 summary="needs a human"',
      '[T] completed taskId="t1" sessionRef=sess-1 summary="done"',
      '[T] failed taskId="t1" retryable=false reason="boom"',
      '[T] failed taskId="t1" retryable=false preClaim=true reason="declined"',
      '[T] cancelled taskId="t1" reason="user cancelled"',
      '[T] cancelled taskId="t1"',
      '[T] lifecycle phase=running connection=open',
      '[T] paired deviceId=dev-1',
      '[T] unpaired',
      '[T] runtimes-detected ids=pi,claude',
      '[T] shutdown-complete reason="operator"',
      '[T] shutdown-complete reason="operator" undeliveredOutboxCount=0',
      '[T] shutdown-complete reason="operator" undeliveredOutboxCount=2',
    ]);
  });

  it('never emits ANSI escape sequences (plain/headless-safe by construction)', () => {
    const events: DaemonEvent[] = [
      { kind: 'offered', ts: 'T', taskId: 't1', runtime: 'pi' },
      { kind: 'progress', ts: 'T', taskId: 't1', event: { type: 'progress', text: 'hi' } },
      { kind: 'lifecycle', ts: 'T', lifecycle: { phase: 'stopped' } },
    ];
    for (const line of events.map((event) => formatDaemonEventLine(event))) {
      expect(line).not.toMatch(ANSI_ESCAPE_RE);
    }
  });
});

describe('diagnostics/format: formatTaskLine / formatTaskListLines', () => {
  it('renders a full task with every optional field present', () => {
    const task: DaemonTaskInfo = {
      taskId: 't1',
      state: 'Complete',
      runtime: 'pi',
      claimedRuntime: 'claude',
      summary: 'all done',
      sessionRef: 'sess-1',
      declined: true,
      updatedAt: 'T',
    };
    expect(formatTaskLine(task)).toBe('"t1" Complete runtime=pi claimedRuntime=claude updatedAt=T sessionRef=sess-1 declined=true summary="all done"');
  });

  it('renders a minimal task with no optional fields', () => {
    const task: DaemonTaskInfo = { taskId: 't2', state: 'Offered', updatedAt: 'T' };
    expect(formatTaskLine(task)).toBe('"t2" Offered updatedAt=T');
  });

  it('renders a recorded task (from the audit log) with its summary size, never text', () => {
    expect(formatTaskLine({ taskId: 't1', state: 'Complete', updatedAt: 'T', sessionRef: 's', summaryBytes: 42 })).toBe(
      '"t1" Complete updatedAt=T sessionRef=s summaryBytes=42',
    );
  });

  it('formatTaskListLines shows a placeholder line for an empty list', () => {
    expect(formatTaskListLines([])).toEqual(['(no tasks observed yet)']);
  });

  it('formatTaskListLines renders one line per task', () => {
    const tasks: DaemonTaskInfo[] = [
      { taskId: 't1', state: 'Running', updatedAt: 'T' },
      { taskId: 't2', state: 'Complete', updatedAt: 'T' },
    ];
    expect(formatTaskListLines(tasks)).toEqual(['"t1" Running updatedAt=T', '"t2" Complete updatedAt=T']);
  });

});

describe('diagnostics/format: formatRuntimeLines', () => {
  it('shows a placeholder for an empty runtime list', () => {
    expect(formatRuntimeLines([])).toEqual(['(no runtimes configured — check runtimeAllowlist)']);
  });

  it('renders an absent runtime minimally', () => {
    const runtimes: RuntimeObservation[] = [{ id: 'claude', present: false, outcome: 'not-found', steer: true, resume: true }];
    expect(formatRuntimeLines(runtimes)).toEqual(['claude: not-found']);
  });

  it('renders a present runtime with full detail', () => {
    const runtimes: RuntimeObservation[] = [
      { id: 'pi', present: true, outcome: 'available', version: '1.2.3', authPresent: true, steer: true, resume: true },
    ];
    expect(formatRuntimeLines(runtimes)).toEqual([
      'pi: present version=1.2.3 authPresent=true capabilities=steer,resume',
    ]);
  });

  it('renders a below-minimum refusal with required upgrade advice and a Host block verdict', () => {
    const runtimes: RuntimeObservation[] = [
      {
        id: 'codex',
        present: false,
        outcome: 'refused',
        reason: 'version_unsupported',
        unsupportedVersion: { installedVersion: '0.161.0', requiredVersion: '0.175.0' },
        upgrade: { state: 'required', installedVersion: '0.161.0', minimumVersion: '0.175.0', command: 'byok-agent runtime upgrade codex' },
        steer: true,
        resume: true,
      },
      {
        id: 'claude',
        present: true,
        outcome: 'available',
        version: '2.1.340',
        versionVerdict: { state: 'block', minimumVersion: '2.1.336', matched: '2.1.340' },
        steer: true,
        resume: true,
      },
    ];
    expect(formatRuntimeLines(runtimes)).toEqual([
      'codex: refused:version_unsupported installedVersion=0.161.0 requiredVersion=0.175.0 upgrade=required minimum=0.175.0 action="byok-agent runtime upgrade codex"',
      'claude: present version=2.1.340 versionVerdict=block blockedBy=device-version-policy(matched=2.1.340,minimum=2.1.336) capabilities=steer,resume',
    ]);
  });

  it('renders (none) for capabilities when they are empty', () => {
    const runtimes: RuntimeObservation[] = [{ id: 'codex', present: true, outcome: 'available', steer: false, resume: false }];
    expect(formatRuntimeLines(runtimes)).toEqual(['codex: present capabilities=(none)']);
  });
});

describe('diagnostics/format: formatStatusLines', () => {
  function baseView(overrides: Partial<StatusView> = {}): StatusView {
    return {
      productName: 'Acme',
      productId: 'acme-product',
      localAgentRelease: { version: '1.2.3', buildId: 'build-a' },
      paired: false,
      runtimes: [],
      taskCounts: { total: 0, Offered: 0, Claimed: 0, Running: 0, AwaitApproval: 0, Complete: 0, Failed: 0, Cancelled: 0 },
      auditLogPath: '/store/audit.jsonl',
      auditLogRecordCount: 0,
      ...overrides,
    };
  }

  it('prefers branding.displayName over productName, and includes supportUrl when set', () => {
    const lines = formatStatusLines(
      baseView({ branding: { displayName: 'Acme Coder', supportUrl: 'https://acme.example/support' } }),
    );
    expect(lines[0]).toBe('product: Acme Coder (acme-product)');
    expect(lines).toContain('support: https://acme.example/support');
  });

  it('falls back to productName with no branding, and omits the support line', () => {
    const lines = formatStatusLines(baseView());
    expect(lines[0]).toBe('product: Acme (acme-product)');
    expect(lines.some((l) => l.startsWith('support:'))).toBe(false);
  });

  it('renders the invoking CLI release in the persisted status section', () => {
    expect(formatStatusLines(baseView())).toContain('local-agent-release: 1.2.3 buildId=build-a');
  });

  it('shows paired + deviceId', () => {
    const lines = formatStatusLines(baseView({ paired: true, deviceId: 'dev-1' }));
    expect(lines).toContain('paired: yes deviceId=dev-1');
  });

  it('shows an honest "unknown" lifecycle line when no lifecycle event has been observed', () => {
    const lines = formatStatusLines(baseView());
    expect(lines.some((l) => l.startsWith('lifecycle: unknown'))).toBe(true);
  });

  it('shows the last-known lifecycle + timestamp when available', () => {
    const lines = formatStatusLines(baseView({ lifecycle: { lifecycle: { phase: 'running', connection: 'open' }, ts: '2026-01-01T00:00:00.000Z' } }));
    expect(lines).toContain('lifecycle: last-known phase=running connection=open at=2026-01-01T00:00:00.000Z');
  });

  it('#394: a halted lifecycle shows its reason and the remedy', () => {
    const lines = formatStatusLines(baseView({
      lifecycle: { lifecycle: { phase: 'halted', reason: 'device_revoked', at: '2026-01-01T00:00:00.000Z' }, ts: '2026-01-01T00:00:00.000Z' },
    }));
    expect(lines).toContain('lifecycle: last-known phase=halted reason=device_revoked at=2026-01-01T00:00:00.000Z');
    expect(lines.some((l) => l.startsWith('lifecycle-remedy: device revoked — re-pair needed'))).toBe(true);
  });

  it('a refused wire major shows the hello HTTP status, and a 404 remedy names the base URL and the messages route', () => {
    const at = '2026-01-01T00:00:00.000Z';
    const halted = (httpStatus: number) => formatStatusLines(baseView({
      lifecycle: { lifecycle: { phase: 'halted', reason: 'protocol_negotiation_failed', httpStatus, at }, ts: at },
    }));
    const missingRoute = halted(404);
    expect(missingRoute).toContain(`lifecycle: last-known phase=halted reason=protocol_negotiation_failed httpStatus=404 at=${at}`);
    const remedy = missingRoute.find((l) => l.startsWith('lifecycle-remedy: '));
    expect(remedy).toMatch(/server base URL/);
    expect(remedy).toMatch(/messages route/);
    const otherMajor = halted(400);
    expect(otherMajor).toContain(`lifecycle: last-known phase=halted reason=protocol_negotiation_failed httpStatus=400 at=${at}`);
    expect(otherMajor.find((l) => l.startsWith('lifecycle-remedy: '))).toMatch(/HTTP 400.*wire protocol major/);
  });

  it('summarizes runtimes as presence and failure outcomes', () => {
    const lines = formatStatusLines(
      baseView({
        runtimesDetectedAt: 'T',
        runtimes: [
          { id: 'pi', present: true, outcome: 'available', steer: true, resume: true },
          { id: 'claude', present: false, outcome: 'not-found', steer: true, resume: true },
        ],
      }),
    );
    expect(lines).toContain('runtimes: last-known pi=available claude=not-found at=T');
  });

  it('renders full task counts', () => {
    const lines = formatStatusLines(
      baseView({
        taskCounts: { total: 3, Offered: 0, Claimed: 1, Running: 1, AwaitApproval: 0, Complete: 1, Failed: 0, Cancelled: 0 },
      }),
    );
    expect(lines).toContain(
      'tasks: total=3 offered=0 claimed=1 running=1 awaitApproval=0 complete=1 failed=0 cancelled=0',
    );
  });

  it('renders the audit log path + record count, singular vs plural', () => {
    expect(formatStatusLines(baseView({ auditLogRecordCount: 1 }))).toContain('audit-log: /store/audit.jsonl (1 record)');
    expect(formatStatusLines(baseView({ auditLogRecordCount: 2 }))).toContain('audit-log: /store/audit.jsonl (2 records)');
  });

  it('never emits ANSI escape sequences', () => {
    const lines = formatStatusLines(
      baseView({
        branding: { displayName: 'Acme Coder', supportUrl: 'https://acme.example/support' },
        paired: true,
        deviceId: 'dev-1',
        lifecycle: { lifecycle: { phase: 'running', connection: 'open' }, ts: 'T' },
        runtimes: [{ id: 'pi', present: true, outcome: 'available', version: '1.0', authPresent: true, steer: true, resume: true }],
      }),
    );
    for (const line of lines) expect(line).not.toMatch(ANSI_ESCAPE_RE);
  });
});

describe('diagnostics/format: formatLiveStatusLines', () => {
  function baseLive(overrides: Partial<ControlStatusResult> = {}): ControlStatusResult {
    return {
      storage: { measuredAt: null, usedBytes: 0, freeBytes: null, classes: [], lastSweep: null },
      pid: 123,
      uptimeMs: 4567,
      localAgentRelease: { version: '1.1.0', buildId: 'live-build' },
      paired: true,
      lifecycle: { phase: 'running', connection: 'open' },
      activeTasks: [],
      runtimes: [{ id: 'pi', present: true, outcome: 'available', steer: true, resume: true }],
      environment: { source: 'inherited' },
      queueWatermarks: [],
      approvals: [],
      approvalsPending: 0,
      toolsets: { revision: `sha256:${'0'.repeat(64)}`, toolsets: [] },
      operationalHealth: {
        availability: 'available',
        state: 'healthy',
        failureCount: 0,
        failureThreshold: 3,
        windowMs: 60_000,
        crashCount: 0,
      },
      outbound: { accepted: 0, duplicate: 0, rejected: 0, rejectedByReason: {}, rejectedTerminals: 0, droppedEphemeral: 0 },
      ...overrides,
    };
  }

  it('renders each storage class with whether its measurement was truncated', () => {
    const lines = formatLiveStatusLines(baseLive({ storage: { measuredAt: 'T', usedBytes: 5, freeBytes: 9, lastSweep: null,
      classes: [{ classId: 'terminal-evidence', protected: false, measured: true, truncated: true, bytes: 5, entries: 1, oldestAgeMs: 0 }] } }));
    expect(lines).toContain('live-storage-class: terminal-evidence bytes=5 entries=1 protected=false measured=true truncated=true');
  });

  it('renders pid/uptime/lifecycle, paired+deviceId, and runtimes on their own lines', () => {
    const lines = formatLiveStatusLines(baseLive({ deviceId: 'dev-1', runtimes: ['pi', 'claude'].map(id => ({ id, present: true, outcome: 'available' as const, steer: true, resume: true })) }));
    expect(lines).toContain('live: pid=123 uptimeMs=4567 phase=running connection=open');
    expect(lines).toContain('live-paired: yes deviceId=dev-1');
    expect(lines).toContain('live-runtimes: pi=available claude=available');
    expect(lines).toContain('live-local-agent-release: 1.1.0 buildId=live-build');
  });

  it('renders a live daemon that predates lifecycle (it reports transport) as lifecycle unknown instead of failing', () => {
    const { lifecycle: _omitted, ...older } = baseLive();
    const lines = formatLiveStatusLines({ ...older, transport: 'open' } as unknown as ControlStatusResult);
    expect(lines).toContain('live: pid=123 uptimeMs=4567 lifecycle unknown (daemon predates lifecycle)');
    expect(lines).toContain('live-paired: yes');
  });

  it('renders a crashed live daemon', () => {
    const lines = formatLiveStatusLines(baseLive({ lifecycle: { phase: 'crashed', at: '2026-10-14T00:00:00.000Z' } }));
    expect(lines).toContain('live: pid=123 uptimeMs=4567 phase=crashed');
  });

  it('renders explicit toolset observations and marks absent evidence unobserved without executable bytes', () => {
    const revision = `sha256:${'1'.repeat(64)}`;
    const lines = formatLiveStatusLines(
      baseLive({
        toolsets: {
          revision,
          toolsets: [
            { id: 'crm', serverCount: 1, definitionRevision: revision },
            {
              id: 'mail',
              serverCount: 2,
              definitionRevision: revision,
              observation: {
                state: 'degraded',
                observedAt: '2026-08-21T15:00:00.000Z',
                version: '1.2.3',
                reasonCode: 'provider.timeout',
              },
            },
          ],
        },
      }),
    );
    expect(lines).toContain(`live-toolsets: revision=${revision} count=2`);
    expect(lines).toContain(`live-toolset: crm servers=1 definitionRevision=${revision} state=unobserved`);
    expect(lines).toContain(
      `live-toolset: mail servers=2 definitionRevision=${revision} state=degraded version="1.2.3" observedAt=2026-08-21T15:00:00.000Z reasonCode=provider.timeout`,
    );
  });

  it('renders an older live control peer with no release identity as unknown', () => {
    expect(formatLiveStatusLines(baseLive({ localAgentRelease: undefined }))).toContain(
      'live-local-agent-release: unknown',
    );
  });

  it('renders operational health without event details or payloads', () => {
    const lines = formatLiveStatusLines(baseLive({
      operationalHealth: {
        availability: 'available',
        state: 'degraded',
        failureCount: 3,
        failureThreshold: 3,
        windowMs: 60_000,
        crashCount: 2,
        lastCrashAt: '2026-08-09T00:00:00.000Z',
      },
    }));
    expect(lines).toContain('live-operational-health: state=degraded failures=3/3 windowMs=60000 crashes=2 lastCrashAt=2026-08-09T00:00:00.000Z');
    expect(lines.join('\n')).not.toMatch(/prompt|secret|token/);
  });

  it('renders corrupt health state as explicitly unavailable', () => {
    const lines = formatLiveStatusLines(baseLive({
      operationalHealth: { availability: 'unavailable', reason: 'operational health state is corrupt JSON' },
    }));
    expect(lines).toContain('live-operational-health: unavailable reason="operational health state is corrupt JSON"');
  });

  it('shows a placeholder for no active tasks, and one line per active task otherwise', () => {
    expect(formatLiveStatusLines(baseLive())).toContain('live-active-tasks: (none)');
    const lines = formatLiveStatusLines(baseLive({ activeTasks: [{ taskId: 't1', state: 'Running' }] }));
    expect(lines).toContain('live-active-task: "t1" Running');
    expect(lines).not.toContain('live-active-tasks: (none)');
  });

  it('renders approvalsPending as its own line', () => {
    expect(formatLiveStatusLines(baseLive({ approvalsPending: 0 }))).toContain('live-approvals-pending: 0');
    expect(formatLiveStatusLines(baseLive({ approvalsPending: 3 }))).toContain('live-approvals-pending: 3');
  });

  // Finding F4: `status`'s live section must surface actual approvalIds,
  // not just a count — otherwise an operator still has no way to learn one
  // short of the dedicated `approvals` command.
  it('shows a placeholder for no pending approvals, and one line per approval (with its approvalId) otherwise', () => {
    expect(formatLiveStatusLines(baseLive())).toContain('live-approvals: (none)');

    const lines = formatLiveStatusLines(
      baseLive({
        approvals: [{ approvalId: 'appr-1', taskId: 't1', kind: 'task-terminal', summary: 'Bash: rm -rf /tmp/x', createdAt: '2026-01-01T00:00:00.000Z' }],
        approvalsPending: 1,
      }),
    );
    expect(lines).toContain('live-approval: appr-1 taskId="t1" summary="Bash: rm -rf /tmp/x"');
    expect(lines).not.toContain('live-approvals: (none)');
  });

  it('truncates a long approval summary in the live section (display-width concern, not redaction)', () => {
    const longSummary = 'x'.repeat(100);
    const lines = formatLiveStatusLines(
      baseLive({
        approvals: [{ approvalId: 'appr-2', taskId: 't2', kind: 'task-terminal', summary: longSummary, createdAt: '2026-01-01T00:00:00.000Z' }],
      }),
    );
    expect(lines.some((l) => l.startsWith('live-approval: appr-2') && l.includes('…') && !l.includes(longSummary))).toBe(true);
  });

  it('renders "(no summary)" for a pending approval with no summary at all', () => {
    const lines = formatLiveStatusLines(
      baseLive({ approvals: [{ approvalId: 'appr-3', taskId: 't3', kind: 'task-terminal', createdAt: '2026-01-01T00:00:00.000Z' }] }),
    );
    expect(lines).toContain('live-approval: appr-3 taskId="t3" summary="(no summary)"');
  });

  it('shows a placeholder for no queue watermarks, and one line per task otherwise (M4 Phase 4, part B.3)', () => {
    expect(formatLiveStatusLines(baseLive())).toContain('live-queue-watermarks: (none)');

    const lines = formatLiveStatusLines(
      baseLive({
        queueWatermarks: [
          { taskId: 't1', progressBatcherPending: 4, pendingApprovals: 2 },
          { taskId: 't2', progressBatcherPending: 0, pendingApprovals: 0 },
        ],
      }),
    );
    expect(lines).toContain('live-queue-watermark: "t1" progressBatcherPending=4 pendingApprovals=2');
    expect(lines).toContain('live-queue-watermark: "t2" progressBatcherPending=0 pendingApprovals=0');
    expect(lines).not.toContain('live-queue-watermarks: (none)');
  });

  it('never emits ANSI escape sequences', () => {
    const lines = formatLiveStatusLines(
      baseLive({
        deviceId: 'dev-1',
        activeTasks: [{ taskId: 't1', state: 'Running' }],
        queueWatermarks: [{ taskId: 't1', progressBatcherPending: 1, pendingApprovals: 1 }],
        approvals: [{ approvalId: 'appr-1', taskId: 't1', kind: 'task-terminal', summary: 'Bash: echo hi', createdAt: '2026-01-01T00:00:00.000Z' }],
        approvalsPending: 1,
      }),
    );
    for (const line of lines) expect(line).not.toMatch(ANSI_ESCAPE_RE);
  });
});

describe('diagnostics/format: formatToolsetsReloadReceiptLines', () => {
  it('renders only redacted registry metadata', () => {
    const previousRevision = `sha256:${'1'.repeat(64)}`;
    const revision = `sha256:${'2'.repeat(64)}`;
    const lines = formatToolsetsReloadReceiptLines({
      previousRevision,
      revision,
      changed: true,
      toolsets: [{ id: 'mail', serverCount: 1, definitionRevision: revision }],
    });
    expect(lines).toEqual([
      `toolsets-reload: changed=yes previousRevision=${previousRevision} revision=${revision}`,
      `toolset: mail servers=1 definitionRevision=${revision} state=unobserved`,
    ]);
  });
});

describe('diagnostics/format: formatApprovalsListLines (finding F4)', () => {
  function approval(overrides: Partial<PendingApproval> = {}): PendingApproval {
    return { approvalId: 'appr-1', taskId: 't1', kind: 'task-terminal', summary: 'Bash: rm -rf /tmp/x', createdAt: '2026-01-01T00:00:00.000Z', ...overrides };
  }

  it('shows a placeholder for an empty list', () => {
    expect(formatApprovalsListLines([], Date.now())).toEqual(['(no pending approvals)']);
  });

  it('renders approvalId, taskId, age, and a quoted summary excerpt — one line per pending approval', () => {
    const nowMs = Date.parse('2026-01-01T00:01:30.000Z'); // 90s after createdAt
    const lines = formatApprovalsListLines([approval()], nowMs);
    expect(lines).toEqual(['appr-1 taskId="t1" age=1m summary="Bash: rm -rf /tmp/x"']);
  });

  it('renders one line per entry, preserving order', () => {
    const nowMs = Date.parse('2026-01-01T00:00:10.000Z');
    const lines = formatApprovalsListLines(
      [approval({ approvalId: 'appr-1', taskId: 't1' }), approval({ approvalId: 'appr-2', taskId: 't2' })],
      nowMs,
    );
    expect(lines).toEqual([
      'appr-1 taskId="t1" age=10s summary="Bash: rm -rf /tmp/x"',
      'appr-2 taskId="t2" age=10s summary="Bash: rm -rf /tmp/x"',
    ]);
  });

  it('renders ages in seconds/minutes/hours/days at their natural thresholds', () => {
    const created = '2026-01-01T00:00:00.000Z';
    expect(formatApprovalsListLines([approval({ createdAt: created })], Date.parse(created) + 45_000)[0]).toContain('age=45s');
    expect(formatApprovalsListLines([approval({ createdAt: created })], Date.parse(created) + 5 * 60_000)[0]).toContain('age=5m');
    expect(formatApprovalsListLines([approval({ createdAt: created })], Date.parse(created) + 3 * 3_600_000)[0]).toContain('age=3h');
    expect(formatApprovalsListLines([approval({ createdAt: created })], Date.parse(created) + 2 * 86_400_000)[0]).toContain('age=2d');
  });

  it('renders "(no summary)" when summary is absent', () => {
    const lines = formatApprovalsListLines([approval({ summary: undefined })], Date.now());
    expect(lines[0]).toContain('summary="(no summary)"');
  });

  it('truncates a long summary with an ellipsis rather than wrapping the table', () => {
    const longSummary = 'y'.repeat(200);
    const lines = formatApprovalsListLines([approval({ summary: longSummary })], Date.now());
    expect(lines[0]).toContain('…');
    expect(lines[0]).not.toContain(longSummary);
  });

  it('never emits ANSI escape sequences', () => {
    const lines = formatApprovalsListLines([approval()], Date.now());
    for (const line of lines) expect(line).not.toMatch(ANSI_ESCAPE_RE);
  });
});

describe('diagnostics/format: live view and environment', () => {
  it('tasks --follow (the authenticated live view) renders full fidelity', () => {
    expect(formatDaemonEventLine({ kind: 'progress', ts: 'T', taskId: 't1', event: { type: 'progress', text: 'doing the thing' } })).toBe(
      '[T] progress taskId="t1" progress: "doing the thing"',
    );
    expect(formatDaemonEventLine({ kind: 'completed', ts: 'T', taskId: 't1', summary: 'done', sessionRef: 's' })).toBe(
      '[T] completed taskId="t1" sessionRef=s summary="done"',
    );
  });

  it('status renders the environment record with closed values only, or unknown', () => {
    const view: StatusView = {
      localAgentRelease: { version: '1.0.0' },
      productName: 'Acme',
      productId: 'acme',
      paired: true,
      deviceId: 'dev-1',
      runtimes: [],
      taskCounts: { total: 0, Offered: 0, Claimed: 0, Running: 0, AwaitApproval: 0, Complete: 0, Failed: 0, Cancelled: 0 },
      auditLogPath: '/x/audit.jsonl',
      auditLogRecordCount: 0,
    };
    expect(formatStatusLines(view)).toContain('environment: unknown (no environment-resolved record yet)');
    const at = '2026-10-13T00:00:00.000Z';
    expect(formatStatusLines({ ...view, environment: { ts: at, status: { source: 'login-shell', shell: 'zsh', durationMs: 530 } } })).toContain(
      `environment: login-shell shell=zsh durationMs=530 at=${at}`,
    );
    expect(formatStatusLines({ ...view, environment: { ts: at, status: { source: 'unavailable', code: 'timeout' } } })).toContain(
      `environment: unavailable code=timeout at=${at}`,
    );
    expect(formatStatusLines({ ...view, environment: { ts: at, status: { source: 'inherited' } } })).toContain(`environment: inherited at=${at}`);
  });

  it('prints one line per runtime environment lane after the removed names', () => {
    expect(formatRuntimeEnvironmentLines({ status: 'known', runtimes: [{
      runtimeId: 'pi', status: 'built', names: [{ name: 'PI_OFFLINE', source: 'pass' }], removed: [],
      lanes: [{ lane: 'pi-prepared', narrowedBy: 'sdk', removed: ['PI_OFFLINE', 'TERM'] }, { lane: 'pi-keys-profile', narrowedBy: 'keys-launcher' }],
    }] })).toEqual([
      'runtime-environment pi: 1 names, 0 removed',
      '  PI_OFFLINE (pass)',
      '  lane pi-prepared removes PI_OFFLINE, TERM',
      '  lane pi-keys-profile: the keys launcher passes only its fixed names; runtimeEnvironment.pass names do not reach Pi',
    ]);
  });

  it('formatRunWithoutAsking reflects that runWithoutAsking covers Pi too (#3559)', () => {
    expect(formatRunWithoutAsking(true, [{ id: 'pi' }])).toEqual([
      'run without asking: on. The agents work without asking you, as the config file says.',
    ]);
    expect(formatRunWithoutAsking(false, [{ id: 'pi' }, { id: 'agy', onlyWithoutAsking: true }])).toEqual([
      'run without asking: off. Your own rules for each agent decide, and what an agent would ask is refused.',
      'agy is not used for tasks: it can run a tool call that your own rules do not allow. Set runWithoutAsking to use it.',
    ]);
  });
});
