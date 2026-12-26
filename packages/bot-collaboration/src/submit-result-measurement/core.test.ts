// Pure parts of the #610 runner: corpus, digest, classification order,
// Wilson intervals and redaction. No daemon, no runtime.
import { expect, it } from 'vitest';
import { CORPUS, corpusCase, preflightCorpus } from './corpus';
import { resultDigest } from './digest';
import { classifyTrial, extractSubmissions, findHelperBody, type CallPredicate, type ObservedEvent, type TrialObservation } from './evidence';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CALIBRATION_CASE, distTreeSha256, plannedManifest, planTrials, RESERVED_CELL_KEYS, SDK_RUNTIME_PACKAGES, sdkBuild, trialTerminal } from './harness';
import { redact } from './records';
import { wilson } from './summary';

const at = '2026-10-23T00:00:00.000Z';
const confirmed: CallPredicate = { confirmed: true, label: { tool: 'submit_result' }, source: 'calibration:test' };
const staged = (receiptId: string) => ({ content: [{ type: 'text', text: JSON.stringify({ receiptId, state: 'staged' }) }] });
const rejected = { content: [{ type: 'text', text: JSON.stringify({ error: 'result_rejected', reason: 'schema-mismatch', issues: [], truncated: false }) }], isError: true };
const call = (id: string, input: unknown, output: unknown, isError = false): ObservedEvent[] => [
  { at, event: { type: 'tool_use', tool: 'submit_result', toolCallId: id, input } },
  { at, event: { type: 'tool_result', tool: 'submit_result', toolCallId: id, output, isError } },
];
const turnEnd: ObservedEvent = { at, event: { type: 'turn_end' } };
const observation = (overrides: Partial<TrialObservation>): TrialObservation => ({
  events: [], terminal: null, staged: null, deadlineExpired: false, infrastructure: null, operatorCancelled: false, ...overrides,
});
const fail = (reason: string) => ({ status: 'task.fail' as const, at, reason, hasDocument: false });
const complete = (document: unknown) => ({ status: 'task.complete' as const, at, reason: null, hasDocument: true, document });
const classify = (caseId: string, input: Partial<TrialObservation>, predicate: CallPredicate = confirmed) =>
  classifyTrial(observation(input), { corpusCase: corpusCase(caseId), predicate, capacityReasons: ['context_overflow'] });

it('keeps the frozen corpus bytes of the method doc and passes the pinned preflight', () => {
  expect(CORPUS.map(entry => entry.id)).toEqual(['C01-small', 'C02-scalars', 'C03-array', 'C04-union', 'C05-unicode', 'C06-large']);
  const sum = (pick: (entry: typeof CORPUS[number]) => number) => CORPUS.reduce((total, entry) => total + pick(entry), 0);
  expect(sum(entry => entry.bytes.instruction)).toBe(65_850);
  expect(corpusCase('C06-large').bytes.instruction).toBe(64_154);
  expect(sum(entry => entry.bytes.target)).toBe(64_992);
  expect(corpusCase('C06-large').bytes.target).toBe(64_011);
  expect(preflightCorpus()).toEqual({ ok: true, failures: [] });
  expect(preflightCorpus([{ ...corpusCase('C01-small'), target: { text: 'x'.repeat(65) } }]))
    .toEqual({ ok: false, failures: [expect.objectContaining({ caseId: 'C01-small', step: 'validateResultOutcome' })] });
});

it('compares documents by the key-sorted digest, not by JSON.stringify', () => {
  const target = corpusCase('C02-scalars').target;
  const reordered = { confirmed: false, count: 3, action: 'ask_user' };
  expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(target));
  expect(resultDigest(reordered)).toBe(corpusCase('C02-scalars').targetDigest);
  expect(resultDigest({ items: [{ id: 2 }, { id: 1 }] })).not.toBe(resultDigest({ items: [{ id: 1 }, { id: 2 }] }));
  expect(classify('C02-scalars', { events: [...call('a', reordered, staged('r1')), turnEnd], terminal: complete(reordered) }))
    .toMatchObject({ category: 'valid', exactTarget: true, firstCallValid: true });
});

it('reads the helper body from canonical MCP output and ignores a spilled preview', () => {
  expect(findHelperBody(staged('r1'))).toEqual({ kind: 'staged', receiptId: 'r1' });
  expect(findHelperBody({ content: [], structuredContent: { receiptId: 'r2', state: 'staged' } })).toEqual({ kind: 'staged', receiptId: 'r2' });
  expect(findHelperBody(rejected)).toEqual({ kind: 'rejected', reason: 'schema-mismatch' });
  expect(findHelperBody('plain text')).toBeUndefined();
  const spilled: ObservedEvent[] = [{ at, event: { type: 'tool_result', tool: 'submit_result', toolCallId: 's', output: staged('r3'), spill: { totalBytes: 1 } } }];
  expect(extractSubmissions(spilled, confirmed, null)).toEqual([expect.objectContaining({ validation: 'unknown' })]);
  // A canonical Codex MCP error call: the result carries `mcp`, `isError: true`, and an empty `content` array; no tool_use is required.
  const codex: ObservedEvent[] = [{ at, event: { type: 'tool_result', tool: 'mcp_tool_call', mcp: { server: 'byokagentresult', tool: 'submit_result' }, toolCallId: 'c', isError: true, output: { content: [] } } }];
  const codexPredicate: CallPredicate = { confirmed: true, label: { tool: 'mcp_tool_call', mcp: { server: 'byokagentresult', tool: 'submit_result' } }, source: 'test' };
  expect(extractSubmissions(codex, codexPredicate, null)).toEqual([expect.objectContaining({ validation: 'error', label: codexPredicate.label })]);
  expect(extractSubmissions(codex, confirmed, null)).toEqual([]);
  // Old non-canonical `output.status: 'failed'` without `isError: true` is no longer read as a failure.
  const staleStatusOnly: ObservedEvent[] = [{ at, event: { type: 'tool_result', tool: 'mcp_tool_call', mcp: { server: 'byokagentresult', tool: 'submit_result' }, toolCallId: 'c2', output: { status: 'failed', error: 'refused' } } }];
  expect(extractSubmissions(staleStatusOnly, codexPredicate, null)).toEqual([expect.objectContaining({ validation: 'unknown', label: codexPredicate.label })]);
  // Canonical `tool_use.input` is hashed whole without unwrapping a top-level `arguments` field.
  const documentWithArgs = { tool: 'report', arguments: { count: 1 } };
  const rawInputCall: ObservedEvent[] = [
    { at, event: { type: 'tool_use', tool: 'mcp_tool_call', mcp: { server: 'byokagentresult', tool: 'submit_result' }, toolCallId: 'c3', input: documentWithArgs } },
    { at, event: { type: 'tool_result', tool: 'mcp_tool_call', mcp: { server: 'byokagentresult', tool: 'submit_result' }, toolCallId: 'c3', isError: true, output: rejected } },
  ];
  expect(extractSubmissions(rawInputCall, codexPredicate, null)).toEqual([expect.objectContaining({
    validation: 'rejected',
    hash: resultDigest(documentWithArgs),
    byteCount: Buffer.byteLength(JSON.stringify(documentWithArgs), 'utf8'),
  })]);
});

it('assigns one category in the order of the method doc', () => {
  const capacity = fail('context_overflow: provider call 1');
  // The C06 capacity rule comes before every other category.
  expect(classify('C06-large', { terminal: capacity, infrastructure: { stage: 'host', code: 'lost' } }))
    .toMatchObject({ category: 'terminal_failure', cause: 'context_overflow: provider call 1' });
  // Only C06 classifies from the reason string.
  expect(classify('C05-unicode', { terminal: capacity, events: [turnEnd] })).toMatchObject({ category: 'missing' });
  expect(classify('C01-small', { operatorCancelled: true, terminal: complete({ text: 'measurement-ok' }) })).toMatchObject({ category: 'infrastructure_abort', cause: 'operator_cancelled' });
  expect(classify('C01-small', { infrastructure: { stage: 'daemon', code: 'stopped' } })).toMatchObject({ category: 'infrastructure_abort', cause: 'daemon:stopped' });
  expect(classify('C01-small', { deadlineExpired: true, events: call('a', { text: 'x' }, rejected, true) })).toMatchObject({ category: 'timeout', submissionSeen: true });
  expect(classify('C01-small', {})).toMatchObject({ category: 'unobservable' });
  expect(classify('C01-small', { terminal: complete({ text: 'measurement-ok' }), staged: { outcome: { text: 'other' }, contentHash: resultDigest({ text: 'other' }), byteCount: 16, receiptId: 'r', createdAt: at } }))
    .toMatchObject({ category: 'unobservable', cause: 'staged_record_differs_from_terminal' });
  expect(classify('C01-small', { terminal: fail('result_not_submitted: x'), events: [...call('a', { bad: 1 }, rejected, true), turnEnd] })).toMatchObject({ category: 'invalid' });
  expect(classify('C01-small', { terminal: fail('result_not_submitted: x'), events: [turnEnd] })).toMatchObject({ category: 'missing' });
  expect(classify('C01-small', { terminal: fail('result_not_submitted: x'), events: [turnEnd] }, { confirmed: false, label: null, source: 'none' }))
    .toMatchObject({ category: 'unobservable', cause: 'no_confirmed_call_predicate' });
  // No turn_end: the runtime failed before the reply decision, so no call is not `missing`.
  expect(classify('C01-small', { terminal: fail('runtime crashed') })).toMatchObject({ category: 'terminal_failure' });
  // A valid staged submission followed by an execution failure.
  const record = { outcome: { text: 'measurement-ok' }, contentHash: corpusCase('C01-small').targetDigest, byteCount: 25, receiptId: 'r1', createdAt: at };
  expect(classify('C01-small', { terminal: fail('runtime crashed'), staged: record, events: call('a', { text: 'measurement-ok' }, staged('r1')) }))
    .toMatchObject({ category: 'terminal_failure', submissionSeen: true });
});

it('reports exact-target and first-call-valid separately from valid', () => {
  const truncated = { text: 'x'.repeat(10) };
  expect(classify('C06-large', { terminal: complete(truncated), events: call('a', truncated, staged('r1')) }))
    .toMatchObject({ category: 'valid', exactTarget: false, firstCallValid: true });
  const target = corpusCase('C01-small').target;
  expect(classify('C01-small', { terminal: complete(target), events: [...call('a', { bad: 1 }, rejected, true), ...call('b', target, staged('r1'))] }))
    .toMatchObject({ category: 'valid', exactTarget: true, firstCallValid: false });
  expect(classify('C01-small', { terminal: complete(target), events: [] }, { confirmed: false, label: null, source: 'none' }))
    .toMatchObject({ category: 'valid', firstCallValid: null });
});

it('computes 95% Wilson intervals and N/A at n = 0', () => {
  expect(wilson(0, 0)).toEqual({ successes: 0, n: 0, rate: null, wilson95: null });
  const twenty = wilson(20, 20);
  expect(twenty.rate).toBe(1);
  expect(twenty.wilson95!.low).toBeCloseTo(0.8389, 4);
  expect(twenty.wilson95!.high).toBe(1);
  const half = wilson(10, 20);
  expect(half.wilson95!.low).toBeCloseTo(0.2993, 4);
  expect(half.wilson95!.high).toBeCloseTo(0.7007, 4);
});

it('plans one uncounted calibration trial, then C01-C06 for each round', () => {
  const plan = planTrials({ rounds: 2, caseIds: CORPUS.map(entry => entry.id), calibrate: true });
  expect(plan).toHaveLength(13);
  expect(plan[0]).toEqual({ trialId: 'calibration-1', caseId: 'C01-small', round: 0, counted: false });
  expect(plan.slice(1, 7).map(trial => trial.caseId)).toEqual(CORPUS.map(entry => entry.id));
  expect(plan[12]).toEqual({ trialId: 'r02-C06-large', caseId: 'C06-large', round: 2, counted: true });
});

it('replaces local paths in every string form before a file is written', () => {
  const root = 'C:\\Users\\someone\\run';
  const value = { reason: `failed in ${root}\\homes`, nested: [`/home/someone/x and ${root.replaceAll('\\', '/')}`, JSON.stringify({ path: root })] };
  const clean = redact(value, [[root, '<run-root>'], ['/home/someone', '<home>']]);
  expect(JSON.stringify(clean)).not.toContain('someone');
  expect(clean.reason).toBe('failed in <run-root>\\homes');
});

it('calibrates with C01 even when the counted cases exclude or reorder it', () => {
  const plan = planTrials({ rounds: 1, caseIds: ['C06-large', 'C02-scalars'], calibrate: true });
  expect(CALIBRATION_CASE).toBe('C01-small');
  expect(plan.map(trial => [trial.caseId, trial.counted])).toEqual([['C01-small', false], ['C06-large', true], ['C02-scalars', true]]);
});

it('keeps the digest of a terminal that arrives in the cancellation grace', () => {
  const document = corpusCase('C01-small').target;
  expect(trialTerminal({ status: 'task.complete', at, reason: null, hasDocument: true, document }, true))
    .toEqual({ status: 'task.complete', at, reason: null, errorCode: null, outcomeDigest: corpusCase('C01-small').targetDigest, afterDeadline: true });
  expect(trialTerminal({ status: 'task.cancelled', at, reason: 'measurement deadline', hasDocument: false }, true)).toMatchObject({ outcomeDigest: null, afterDeadline: true });
  expect(trialTerminal(null, false)).toBeNull();
});

const planned = (cell: Record<string, unknown>) => plannedManifest({
  runId: 'test', cellId: 'cell', mode: 'dry-run', runtime: 'pi', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, rounds: 1, deadlineMs: 1000, maxTrials: 6,
  capacityReasons: ['context_overflow'], calibrate: true, authorization: null, cell,
});

it('keeps generated cell facts over operator facts and reserves every generated key', () => {
  const manifest = planned({ model: 'm', platform: 'not-this-platform', concurrency: 9, note: 'kept' });
  expect(manifest.cell).toMatchObject({ model: 'm', platform: process.platform, concurrency: 1, note: 'kept', runtime: 'pi' });
  const generated = Object.keys(planned({}).cell);
  expect(generated.filter(key => !RESERVED_CELL_KEYS.includes(key))).toEqual([]);
});

it('records the SDK build identity in every cell', () => {
  const build = planned({}).cell.sdkBuild as { commit: string | null; dirty: boolean | null; packages: Record<string, { version: string; distSha256: string | null }> };
  expect(build).toEqual(sdkBuild());
  for (const name of ['cli', 'device', 'host', 'kernel', 'platform', 'runtime', 'store', 'wire', 'worker']) {
    const manifest = JSON.parse(readFileSync(new URL(`../../../../packages/${name}/package.json`, import.meta.url), 'utf8')) as { name: string; version: string };
    // The suite runs after `bun run build`, so each dist entry exists and has a hash.
    expect(build.packages[manifest.name]).toEqual({ version: manifest.version, distSha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  }
  if (build.commit !== null) expect(build.commit).toMatch(/^[0-9a-f]{40}$/);
});

it('records every SDK package the runner loads at runtime', () => {
  // The closure of @byok-sdk imports in the built dist of the packages the runner imports.
  const packagesRoot = fileURLToPath(new URL('../../../../packages/', import.meta.url));
  const seen = new Set<string>();
  const queue = ['cli', 'host', 'wire'];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const dist = path.join(packagesRoot, name, 'dist');
    for (const file of readdirSync(dist, { recursive: true, encoding: 'utf8' }).filter(entry => /\.[cm]?js$/.test(entry))) {
      for (const match of readFileSync(path.join(dist, file), 'utf8').matchAll(/(?:from|import\(|require\()\s*["']@byok-sdk\/([a-z-]+)/g)) queue.push(match[1]!);
    }
  }
  expect([...SDK_RUNTIME_PACKAGES].sort()).toEqual([...seen].sort());
  const build = sdkBuild() as { packages: Record<string, unknown> };
  expect(Object.keys(build.packages).sort()).toEqual(SDK_RUNTIME_PACKAGES.map(name => `@byok-sdk/${name}`).sort());
});

it('hashes the whole built dist, not only its entry', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'm610-dist-'));
  try {
    mkdirSync(path.join(root, 'bin'));
    writeFileSync(path.join(root, 'index.js'), 'export {};');
    writeFileSync(path.join(root, 'bin', 'helper.js'), 'console.log(1);');
    const first = distTreeSha256(root);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(path.join(root, 'index.js.map'), '{}');
    writeFileSync(path.join(root, 'index.d.ts'), 'export {};');
    expect(distTreeSha256(root)).toBe(first);
    writeFileSync(path.join(root, 'bin', 'helper.js'), 'console.log(2);');
    expect(distTreeSha256(root)).not.toBe(first);
    expect(distTreeSha256(path.join(root, 'missing'))).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
