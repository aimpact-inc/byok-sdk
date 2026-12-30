import { runConclusion, runId } from '@byok-sdk/kernel';
import type { Envelope } from '@byok-sdk/wire';
import { expect, it } from 'vitest';
import { TASK_FAIL_REASON_MAX_BYTES } from '../../../../wire/src/failure-reason.js';
import { TENANT_A, createAppHarness, failOf, grant, runningRun, say } from './support/harness';

const KEY = ['sk', 'proj', 'Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6'].join('-');
const BEARER = 'opaqueBearerValue0123456789';

it('keeps no secret and no long text of a failure, also when the device did not shorten it', async () => {
  const seen: Envelope[] = [];
  const harness = createAppHarness({ observer: { onInboundCommitted: ({ envelope }) => { if (envelope.type === 'task.fail') seen.push(envelope); } } });
  const device = await harness.pairDevice(TENANT_A);
  await grant(harness, device);
  const task = await runningRun(harness, device, 'work');
  const long = `app-server exited (code=1); stderr: Authorization: Bearer ${BEARER} OPENAI_API_KEY=${KEY} ${'e'.repeat(64 * 1_024)}`;
  const failure = failOf(task);
  // `createEnvelope` would already shorten it.
  expect(await say(harness, device, { ...failure, payload: { ...failure.payload, reason: long } } as Envelope)).toEqual(['accepted']);

  const ended = runConclusion((await harness.runs.get(TENANT_A, runId('work')))!);
  if (ended?.kind !== 'failed') throw new Error('the run did not fail');
  expect(ended.reason).toMatch(/^app-server exited \(code=1\); stderr: Authorization: \[redacted\] OPENAI_API_KEY=\[redacted\] e+\u2026\[truncated \d+ bytes\]$/u);
  expect(Buffer.byteLength(ended.reason)).toBeLessThanOrEqual(TASK_FAIL_REASON_MAX_BYTES);
  const terminal = await harness.runs.terminal(TENANT_A, task);
  expect(terminal?.envelope.payload).toMatchObject({ reason: ended.reason });
  expect(seen).toEqual([terminal?.envelope]);
});
