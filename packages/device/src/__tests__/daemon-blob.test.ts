import { daemonMemoryInstruction, freshTestAgentRef, testAgentHomeConfig } from './fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { createHash } from 'node:crypto';
import { existsSync, promises as fs, symlinkSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type InputImageBlobRef, createEnvelope } from '@byok-sdk/wire';
import { MOST_IMAGE_BYTES } from '@byok-sdk/wire/internal';
import { ClaudeAdapter } from '@byok-sdk/worker/claude';
import { type Daemon } from '../daemon/create-daemon';
import type { RuntimeAdapter } from '@byok-sdk/runtime/internal';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from './fixtures/test-server';
import { FRESH_OFFER } from './fixtures/fresh-offer';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { createTestDaemonWithAdapters, toDriverAdapter } from './fixtures/test-device';

const FAKE_CLAUDE_PATH = fileURLToPath(new URL('../../../worker/src/__tests__/fixtures/fake-claude.mjs', import.meta.url));

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe('blob client (protocol §7)', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;

  beforeEach(async () => {
    server = await TestServer.start();
  });

  afterEach(async () => {
    await daemon?.stop();
    await server.close();
  });

  async function setupDaemon(...adapters: RuntimeAdapter[]): Promise<Daemon> {
    const storeDir = await tmpDir('byok-client-store-');
    daemon = createTestDaemonWithAdapters(
      {agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY }, storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'test-product', serverUrl: server.url, storeDir },
      adapters,
    );
    await daemon.pair('code');
    await daemon.start();
    return daemon;
  }

  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
  const inputImage: InputImageBlobRef = { mediaType: 'image/png', blob: { blobId: 'image-1', contentType: 'image/png',
    size: imageBytes.length, contentHash: 'sha256:' + createHash('sha256').update(imageBytes).digest('hex') } };

  it.each(['complete', 'cancel'] as const)('delivers verified task and steer images and removes their files on %s', async terminal => {
    const adapter = new StubRuntimeAdapter();
    adapter.decorateSession = session => { session.capabilities = { images: true }; };
    server.seedBlob(inputImage.blob.blobId, imageBytes, inputImage.mediaType);
    await setupDaemon(toDriverAdapter(adapter));
    const taskId = 'image-task';
    server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },
      instruction: 'see the image', images: [inputImage] }, { taskId, seq: server.nextSeq() }));
    await server.waitFor(e => e.type === 'task.started' && e.task_id === taskId);
    const first = adapter.startCalls[0]!.task.images![0]!.path;
    expect(await fs.readFile(first)).toEqual(imageBytes);
    if (process.platform !== 'win32') {
      expect((await fs.stat(path.dirname(first))).mode & 0o777).toBe(0o700);
      expect((await fs.stat(first)).mode & 0o777).toBe(0o600);
    }
    const active = adapter.sessions[0]!;
    server.send(createEnvelope('task.steer', { text: 'compare this', images: [inputImage] }, { taskId, seq: server.nextSeq() }));
    await vi.waitFor(() => expect(active.steerImageCalls).toHaveLength(1));
    const second = active.steerImageCalls[0]![0]!.path;
    expect(second).not.toBe(first);
    expect(path.dirname(second)).toBe(path.dirname(first));
    expect(await fs.readFile(second)).toEqual(imageBytes);
    if (terminal === 'complete') active.emit({ type: 'turn_end' });
    else server.send(createEnvelope('task.cancel', {}, { taskId, seq: server.nextSeq() }));
    await server.waitFor(e => e.type === (terminal === 'complete' ? 'task.complete' : 'task.cancelled') && e.task_id === taskId);
    await vi.waitFor(() => expect(existsSync(path.dirname(first))).toBe(false));
    expect(JSON.stringify(server.received)).not.toContain(imageBytes.toString('base64'));
  });

  it('rejects a task whose image does not match its SHA-256 before invoking the runtime', async () => {
    const adapter = new StubRuntimeAdapter();
    server.seedBlob(inputImage.blob.blobId, Buffer.alloc(imageBytes.length, 42), inputImage.mediaType);
    await setupDaemon(toDriverAdapter(adapter));
    const taskId = 'image-integrity';
    server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },
      instruction: 'see the image', images: [inputImage] }, { taskId, seq: server.nextSeq() }));
    const failed = await server.waitFor(e => e.type === 'task.fail' && e.task_id === taskId);
    expect(failed.payload).toMatchObject({ retryable: false, failure: { class: 'invalid_request' } });
    expect(adapter.startCalls).toHaveLength(0);
  });

  it.each([
    { size: MOST_IMAGE_BYTES + 1, fetches: false },
    { size: imageBytes.length - 1, fetches: true },
  ])('rejects image size $size without invoking the runtime', async ({ size, fetches }) => {
    const adapter = new StubRuntimeAdapter();
    server.seedBlob(inputImage.blob.blobId, imageBytes, inputImage.mediaType);
    await setupDaemon(toDriverAdapter(adapter));
    const taskId = 'image-size';
    server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },
      instruction: 'see the image', images: [{ ...inputImage, blob: { ...inputImage.blob, size } }] },
    { taskId, seq: server.nextSeq() }));
    const failed = await server.waitFor(e => e.type === 'task.fail' && e.task_id === taskId);
    expect(failed.payload).toMatchObject({ retryable: false, failure: { class: 'invalid_request' } });
    expect(adapter.startCalls).toHaveLength(0);
    expect(server.httpRequests.some(req => req.pathname.includes(inputImage.blob.blobId))).toBe(fetches);
  });

  it('declines before claim when the selected installation declares no image support', async () => {
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available', sessionCapabilities: { images: false } });
    await setupDaemon(adapter, new StubRuntimeAdapter('codex', { kind: 'available', sessionCapabilities: { images: true } }));
    const taskId = 'image-runtime-unsupported';
    server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
      instruction: 'see this', images: [inputImage] }, { taskId, seq: server.nextSeq() }));
    const declined = await server.waitFor(e => e.type === 'task.decline' && e.task_id === taskId);
    expect(declined.payload).toMatchObject({ retryable: false, code: 'bad_request', reason: 'selected execution lane does not support image input' });
    expect(adapter.startCalls).toHaveLength(0);
    expect(server.received.some(e => e.type === 'task.claim' && e.task_id === taskId)).toBe(false);
    expect(server.httpRequests.some(req => req.pathname.includes(inputImage.blob.blobId))).toBe(false);
  });

  it('refuses image steers with no session image support before downloading a blob', async () => {
    const adapter = new StubRuntimeAdapter();
    adapter.decorateSession = session => { session.capabilities = { images: false }; };
    await setupDaemon(toDriverAdapter(adapter));
    const taskId = 'image-steer-unsupported';
    server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },
      instruction: 'text only' }, { taskId, seq: server.nextSeq() }));
    await server.waitFor(e => e.type === 'task.started' && e.task_id === taskId);
    const steer = createEnvelope('task.steer', { text: 'see this', images: [inputImage] }, { taskId, seq: server.nextSeq() });
    server.send(steer);
    expect((await server.waitFor(e => e.type === 'task.steer_refused')).payload).toEqual({ steerMessageId: steer.id, reason: 'steer_unsupported' });
    expect(adapter.sessions[0]!.steerAttempts).toBe(0);
    expect(server.httpRequests.some(req => req.pathname.includes(inputImage.blob.blobId))).toBe(false);
  });

  it('resolves an instruction blobRef via GET /byok/blobs/:id/url + fetch, instead of failing closed', async () => {
    const bigInstruction = 'do the big thing: '.repeat(1000); // large enough to plausibly need a blob
    server.seedBlob('instr-blob-1', bigInstruction, 'text/plain');
    const instructionHash = `sha256:${createHash('sha256').update(bigInstruction).digest('hex')}`;

    const adapter = new StubRuntimeAdapter();
    await setupDaemon(toDriverAdapter(adapter));

    server.send(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },
          instruction: {
            blobRef: {
              blobId: 'instr-blob-1',
              contentHash: instructionHash,
              size: bigInstruction.length,
              contentType: 'text/plain',
            },
          },
        },
        { taskId: 'task-blob-instr', seq: server.nextSeq() },
      ),
    );

    await server.waitFor((e) => e.type === 'task.started');
    await vi.waitFor(() => expect(adapter.startCalls).toHaveLength(1));
    expect(adapter.startCalls[0]?.task.instruction).toBe(daemonMemoryInstruction(bigInstruction));
  });

  it('admits a blobRef through a bundled prepared adapter, resolves it after claim, and starts with the resolved string', async () => {
    const resolvedInstruction = 'run the blob-backed prepared operation';
    const taskId = 'task-blob-bundled-prepared';
    server.seedBlob('instr-blob-bundled-prepared', resolvedInstruction, 'text/plain');
    const instructionHash = `sha256:${createHash('sha256').update(resolvedInstruction).digest('hex')}`;
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: FAKE_CLAUDE_PATH, source: 'path' }),
    });
    await setupDaemon(toDriverAdapter(adapter));

    server.send(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } },
          instruction: {
            blobRef: {
              blobId: 'instr-blob-bundled-prepared',
              contentHash: instructionHash,
              size: Buffer.byteLength(resolvedInstruction),
              contentType: 'text/plain',
            },
          },
        },
        { taskId, seq: server.nextSeq() },
      ),
    );

    await server.waitFor((event) => event.type === 'task.claim' && event.task_id === taskId);
    expect(server.received.some((event) => event.type === 'task.decline' && event.task_id === taskId)).toBe(false);
    await server.waitFor((event) => event.type === 'task.started' && event.task_id === taskId);
    // The fake runtime echoes its instruction. The Agent egress lane of a fresh offer may coalesce that
    // progress batch away, so the terminal summary, which records the whole run's text, carries the echo.
    const completed = await server.waitFor((event) => event.type === 'task.complete' && event.task_id === taskId);
    if (completed.type !== 'task.complete' || completed.payload.sealed !== undefined) throw new Error('expected a plaintext task.complete');
    expect(completed.payload.summary).toContain(`reply-1:${daemonMemoryInstruction(resolvedInstruction)}`);
    expect(server.httpRequests.some((request) => request.method === 'GET' && request.pathname === '/byok/blobs/instr-blob-bundled-prepared/url')).toBe(true);
  });

  it('fails the task (not a pre-claim decline) if the referenced blob cannot be resolved', async () => {
    const adapter = new StubRuntimeAdapter();
    await setupDaemon(toDriverAdapter(adapter));

    server.send(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },
          instruction: {
            blobRef: {
              blobId: 'no-such-blob',
              contentHash: `sha256:${'b2'.repeat(32)}`, // finding F9: must be 64 lowercase hex chars
              size: 1,
              contentType: 'text/plain',
            },
          },
        },
        { taskId: 'task-blob-missing', seq: server.nextSeq() },
      ),
    );

    // The runtime/policy checks already passed (this is a legitimate,
    // available device) — claiming happens before the blob is even fetched,
    // so a resolution failure is a post-claim task.fail, not a decline.
    await server.waitFor((e) => e.type === 'task.claim' && e.task_id === 'task-blob-missing');
    const fail = await server.waitFor((e) => e.type === 'task.fail' && e.task_id === 'task-blob-missing');
    expect(fail.payload).toMatchObject({ retryable: true });
    expect(adapter.startCalls).toHaveLength(0);
  });

  it('fails closed when downloaded bytes do not match the BlobRef digest', async () => {
    server.seedBlob('instr-blob-tampered', 'tampered bytes', 'text/plain');
    const adapter = new StubRuntimeAdapter();
    await setupDaemon(toDriverAdapter(adapter));

    server.send(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },
          instruction: {
            blobRef: {
              blobId: 'instr-blob-tampered',
              contentHash: `sha256:${'ab'.repeat(32)}`,
              size: Buffer.byteLength('tampered bytes'),
              contentType: 'text/plain',
            },
          },
        },
        { taskId: 'task-blob-tampered', seq: server.nextSeq() },
      ),
    );

    const fail = await server.waitFor(
      (e) => e.type === 'task.fail' && e.task_id === 'task-blob-tampered',
    );
    expect(fail.payload).toMatchObject({ retryable: true });
    expect(adapter.startCalls).toHaveLength(0);
  });

  it('sends a small artifact inline (base64), without ever calling POST /byok/blobs', async () => {
    const adapter = new StubRuntimeAdapter();
    await setupDaemon(toDriverAdapter(adapter));

    server.send(
      createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },  instruction: 'x' }, { taskId: 'task-artifact-small', seq: server.nextSeq() }),
    );
    await server.waitFor((e) => e.type === 'task.started');
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
    const session = adapter.sessions[0]!;
    const workspaceDir = adapter.startCalls[0]!.ctx.workspaceDir;

    const smallContent = 'hello artifact';
    await fs.writeFile(path.join(workspaceDir, 'small.txt'), smallContent, 'utf8');
    session.emit({ type: 'artifact', name: 'small.txt', contentType: 'text/plain' });
    session.emit({ type: 'turn_end' });

    const artifact = await server.waitFor((e) => e.type === 'task.artifact' && e.task_id === 'task-artifact-small');
    const payload = artifact.payload as { name: string; contentType: string; inline?: string; blobRef?: unknown };
    expect(payload.blobRef).toBeUndefined();
    expect(payload.inline).toBe(Buffer.from(smallContent, 'utf8').toString('base64'));
    expect(server.httpRequests.some((r) => r.pathname === '/byok/blobs')).toBe(false);
  });

  it('uploads an artifact >64KB via POST /byok/blobs + PUT, and reports task.artifact with a sha-256 blobRef', async () => {
    const adapter = new StubRuntimeAdapter();
    await setupDaemon(toDriverAdapter(adapter));

    server.send(
      createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },  instruction: 'x' }, { taskId: 'task-artifact-big', seq: server.nextSeq() }),
    );
    await server.waitFor((e) => e.type === 'task.started');
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
    const session = adapter.sessions[0]!;
    const workspaceDir = adapter.startCalls[0]!.ctx.workspaceDir;

    const bigContent = Buffer.from('x'.repeat(64 * 1024 + 100), 'utf8'); // just over the 64KB inline limit
    const expectedHash = `sha256:${createHash('sha256').update(bigContent).digest('hex')}`;
    await fs.writeFile(path.join(workspaceDir, 'big.bin'), bigContent);
    server.dropNextFinalizeResponse();
    session.emit({ type: 'artifact', name: 'big.bin', contentType: 'application/octet-stream' });
    session.emit({ type: 'turn_end' });

    const artifact = await server.waitFor((e) => e.type === 'task.artifact' && e.task_id === 'task-artifact-big');
    const payload = artifact.payload as {
      name: string;
      contentType: string;
      inline?: string;
      blobRef?: { blobId: string; contentHash: string; size: number; contentType: string };
    };
    expect(payload.inline).toBeUndefined();
    expect(payload.blobRef).toBeDefined();
    expect(payload.blobRef?.contentHash).toBe(expectedHash);
    expect(payload.blobRef?.size).toBe(bigContent.length);

    // The full round trip actually happened, not just a well-formed payload.
    expect(server.httpRequests.some((r) => r.method === 'POST' && r.pathname === '/byok/blobs')).toBe(true);
    expect(
      server.httpRequests.filter(
        (r) => r.method === 'POST' && /^\/byok\/blobs\/[^/]+\/finalize$/.test(r.pathname),
      ),
    ).toHaveLength(2);
    const uploaded = server.blobContent(payload.blobRef!.blobId);
    expect(uploaded).toBeDefined();
    expect(uploaded?.equals(bigContent)).toBe(true);
  });

  /** Finding F7/N5: artifact path traversal, TOCTOU symlink race, + swallowed failures. */
  describe('artifact path safety and failure visibility (finding F7/N5)', () => {
    it('rejects a "../../etc"-style traversal name — never reads or sends the escaped file, and surfaces a loud error event', async () => {
      const adapter = new StubRuntimeAdapter();
      await setupDaemon(toDriverAdapter(adapter));

      server.send(
        createEnvelope(
          'task.offer',
          { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },  instruction: 'x' },
          { taskId: 'task-artifact-traversal', seq: server.nextSeq() },
        ),
      );
      await server.waitFor((e) => e.type === 'task.started');
      await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
      const session = adapter.sessions[0]!;

      // Deep enough to escape the workspace regardless of its nesting depth
      // under the OS tmp dir; /etc/hosts is a real, readable file on every
      // POSIX test runner this suite targets — a convincing, concrete
      // exfiltration target rather than a path that merely doesn't exist.
      const traversalName = '../../../../../../../../../../etc/hosts';
      session.emit({ type: 'artifact', name: traversalName, contentType: 'text/plain' });
      session.emit({ type: 'turn_end' });

      await server.waitFor((e) => e.type === 'task.complete' && e.task_id === 'task-artifact-traversal');

      expect(server.received.some((e) => e.type === 'task.artifact' && e.task_id === 'task-artifact-traversal')).toBe(
        false,
      );
      expect(server.httpRequests.some((r) => r.pathname === '/byok/blobs')).toBe(false);

      const progressWithError = server.received.find(
        (e) =>
          e.type === 'task.progress' &&
          e.task_id === 'task-artifact-traversal' &&
          (e.payload as { events: Array<{ type: string; message?: string }> }).events.some(
            (ev) => ev.type === 'error' && ev.message?.includes(traversalName),
          ),
      );
      expect(progressWithError).toBeDefined();
    });

    it('rejects an absolute artifact name — path.resolve would otherwise let it override the workspace base entirely', async () => {
      const adapter = new StubRuntimeAdapter();
      await setupDaemon(toDriverAdapter(adapter));

      server.send(
        createEnvelope(
          'task.offer',
          { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },  instruction: 'x' },
          { taskId: 'task-artifact-absolute', seq: server.nextSeq() },
        ),
      );
      await server.waitFor((e) => e.type === 'task.started');
      await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
      const session = adapter.sessions[0]!;

      // A real, readable file — same rationale as the traversal test above:
      // a convincing exfiltration target, not merely a nonexistent path.
      const absoluteName = '/etc/hosts';
      session.emit({ type: 'artifact', name: absoluteName, contentType: 'text/plain' });
      session.emit({ type: 'turn_end' });

      await server.waitFor((e) => e.type === 'task.complete' && e.task_id === 'task-artifact-absolute');

      expect(server.received.some((e) => e.type === 'task.artifact' && e.task_id === 'task-artifact-absolute')).toBe(
        false,
      );
      expect(server.httpRequests.some((r) => r.pathname === '/byok/blobs')).toBe(false);

      const progressWithError = server.received.find(
        (e) =>
          e.type === 'task.progress' &&
          e.task_id === 'task-artifact-absolute' &&
          (e.payload as { events: Array<{ type: string; message?: string }> }).events.some(
            (ev) => ev.type === 'error' && ev.message?.includes(absoluteName),
          ),
      );
      expect(progressWithError).toBeDefined();
    });

    it('surfaces a failed artifact upload as a loud error event instead of swallowing it — the task still completes', async () => {
      const adapter = new StubRuntimeAdapter();
      await setupDaemon(toDriverAdapter(adapter));
      server.setFailBlobUploads(true);

      server.send(
        createEnvelope(
          'task.offer',
          { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },  instruction: 'x' },
          { taskId: 'task-artifact-upload-fail', seq: server.nextSeq() },
        ),
      );
      await server.waitFor((e) => e.type === 'task.started');
      await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
      const session = adapter.sessions[0]!;
      const workspaceDir = adapter.startCalls[0]!.ctx.workspaceDir;

      const bigContent = Buffer.from('y'.repeat(64 * 1024 + 100), 'utf8'); // forces the blob-upload path
      await fs.writeFile(path.join(workspaceDir, 'big-fail.bin'), bigContent);
      session.emit({ type: 'artifact', name: 'big-fail.bin', contentType: 'application/octet-stream' });
      session.emit({ type: 'turn_end' });

      // Task still reaches Complete — an artifact failure doesn't fail the task.
      const complete = await server.waitFor(
        (e) => e.type === 'task.complete' && e.task_id === 'task-artifact-upload-fail',
      );
      expect(complete).toBeDefined();

      expect(
        server.received.some((e) => e.type === 'task.artifact' && e.task_id === 'task-artifact-upload-fail'),
      ).toBe(false);

      const progressWithError = server.received.find(
        (e) =>
          e.type === 'task.progress' &&
          e.task_id === 'task-artifact-upload-fail' &&
          (e.payload as { events: Array<{ type: string; message?: string }> }).events.some(
            (ev) => ev.type === 'error' && ev.message?.includes('big-fail.bin'),
          ),
      );
      expect(progressWithError).toBeDefined();
    });

    it('still uploads a normal in-workspace regular-file artifact correctly (blobRef + sha-256 contentHash) — the open-then-verify fix does not regress the happy path', async () => {
      const adapter = new StubRuntimeAdapter();
      await setupDaemon(toDriverAdapter(adapter));

      server.send(
        createEnvelope(
          'task.offer',
          { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },  instruction: 'x' },
          { taskId: 'task-artifact-regular-ok', seq: server.nextSeq() },
        ),
      );
      await server.waitFor((e) => e.type === 'task.started');
      await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
      const session = adapter.sessions[0]!;
      const workspaceDir = adapter.startCalls[0]!.ctx.workspaceDir;

      // Force the blob-upload path (>64KB) so both `blobRef` and
      // `contentHash` are exercised, not just the inline path.
      const content = Buffer.from('ok-artifact-'.repeat(6000), 'utf8');
      const expectedHash = `sha256:${createHash('sha256').update(content).digest('hex')}`;
      await fs.writeFile(path.join(workspaceDir, 'regular.bin'), content);
      session.emit({ type: 'artifact', name: 'regular.bin', contentType: 'application/octet-stream' });
      session.emit({ type: 'turn_end' });

      const artifact = await server.waitFor((e) => e.type === 'task.artifact' && e.task_id === 'task-artifact-regular-ok');
      const payload = artifact.payload as {
        blobRef?: { blobId: string; contentHash: string; size: number };
      };
      expect(payload.blobRef).toBeDefined();
      expect(payload.blobRef?.contentHash).toBe(expectedHash);
      expect(payload.blobRef?.size).toBe(content.length);

      const uploaded = server.blobContent(payload.blobRef!.blobId);
      expect(uploaded?.equals(content)).toBe(true);
    });

    describe('TOCTOU symlink race (finding F7/N5) — open-then-verify-on-fd', () => {
      // POSIX-only assertions: these prove rejection by the O_NOFOLLOW
      // final-component guard / the symlink-resolving containment checks,
      // and fs.constants.O_NOFOLLOW is undefined on Windows — there the
      // `?? 0` in `openArtifact` (task-runner.ts) no-ops the flag and the
      // same rejections would pass vacuously (e.g. ENOENT on a nonexistent
      // `/etc/hosts` target) instead of proving the guard. Gated per-test
      // rather than per-describe so any non-symlink test added under this
      // describe keeps running on every platform.
      it.skipIf(process.platform === 'win32')('rejects an artifact name that is already a symlink pointing outside the workspace', async () => {
        const adapter = new StubRuntimeAdapter();
        await setupDaemon(toDriverAdapter(adapter));

        server.send(
          createEnvelope(
            'task.offer',
            { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },  instruction: 'x' },
            { taskId: 'task-artifact-symlink-outside', seq: server.nextSeq() },
          ),
        );
        await server.waitFor((e) => e.type === 'task.started');
        await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
        const session = adapter.sessions[0]!;
        const workspaceDir = adapter.startCalls[0]!.ctx.workspaceDir;

        const linkName = 'evil-link.txt';
        await fs.symlink('/etc/hosts', path.join(workspaceDir, linkName));
        session.emit({ type: 'artifact', name: linkName, contentType: 'text/plain' });
        session.emit({ type: 'turn_end' });

        await server.waitFor((e) => e.type === 'task.complete' && e.task_id === 'task-artifact-symlink-outside');

        expect(
          server.received.some((e) => e.type === 'task.artifact' && e.task_id === 'task-artifact-symlink-outside'),
        ).toBe(false);
        expect(server.httpRequests.some((r) => r.pathname === '/byok/blobs')).toBe(false);

        const progressWithError = server.received.find(
          (e) =>
            e.type === 'task.progress' &&
            e.task_id === 'task-artifact-symlink-outside' &&
            (e.payload as { events: Array<{ type: string; message?: string }> }).events.some(
              (ev) => ev.type === 'error' && ev.message?.includes(linkName),
            ),
        );
        expect(progressWithError).toBeDefined();
      });

      it.skipIf(process.platform === 'win32')('rejects an artifact name whose INTERMEDIATE directory component is a symlink pointing outside the workspace (finding P4/Codex) — a lexical containment check alone would wrongly pass this', async () => {
        const adapter = new StubRuntimeAdapter();
        await setupDaemon(toDriverAdapter(adapter));

        server.send(
          createEnvelope(
            'task.offer',
            { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },  instruction: 'x' },
            { taskId: 'task-artifact-intermediate-symlink', seq: server.nextSeq() },
          ),
        );
        await server.waitFor((e) => e.type === 'task.started');
        await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
        const session = adapter.sessions[0]!;
        const workspaceDir = adapter.startCalls[0]!.ctx.workspaceDir;

        // A real, readable secret file in a directory the runtime should
        // never be able to reach.
        const outsideDir = await tmpDir('byok-outside-secret-');
        const secretPath = path.join(outsideDir, 'secret.txt');
        await fs.writeFile(secretPath, 'top secret, outside the workspace', 'utf8');

        // The INTERMEDIATE path component ("sublink") is a symlink to that
        // outside directory, created inside the workspace — exactly what a
        // runtime could do on its own. The FINAL component ("secret.txt"),
        // once the symlink is followed, is a perfectly ordinary regular
        // file — `O_NOFOLLOW` (which POSIX only applies to the final path
        // component) has nothing to reject here. Only a containment check
        // that resolves the WHOLE candidate path (not just the workspace
        // root) catches this — a purely lexical `path.resolve` +
        // string-prefix check would wrongly pass it, since
        // `<workspace>/sublink/secret.txt` lexically starts with
        // `<workspace>/` regardless of what `sublink` actually points at.
        await fs.symlink(outsideDir, path.join(workspaceDir, 'sublink'));
        const artifactName = 'sublink/secret.txt';

        session.emit({ type: 'artifact', name: artifactName, contentType: 'text/plain' });
        session.emit({ type: 'turn_end' });

        await server.waitFor((e) => e.type === 'task.complete' && e.task_id === 'task-artifact-intermediate-symlink');

        expect(
          server.received.some(
            (e) => e.type === 'task.artifact' && e.task_id === 'task-artifact-intermediate-symlink',
          ),
        ).toBe(false);
        expect(server.httpRequests.some((r) => r.pathname === '/byok/blobs')).toBe(false);

        const progressWithError = server.received.find(
          (e) =>
            e.type === 'task.progress' &&
            e.task_id === 'task-artifact-intermediate-symlink' &&
            (e.payload as { events: Array<{ type: string; message?: string }> }).events.some(
              (ev) => ev.type === 'error' && ev.message?.includes(artifactName),
            ),
        );
        expect(progressWithError).toBeDefined();
      });

      it.skipIf(process.platform === 'win32')('rejects an artifact swapped from a regular file to an outside-pointing symlink inside openArtifact\'s own internal gap — the narrowest TOCTOU window the fix leaves, still closed by O_NOFOLLOW', async () => {
        const adapter = new StubRuntimeAdapter();
        await setupDaemon(toDriverAdapter(adapter));

        server.send(
          createEnvelope(
            'task.offer',
            { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },  instruction: 'x' },
            { taskId: 'task-artifact-toctou-swap', seq: server.nextSeq() },
          ),
        );
        await server.waitFor((e) => e.type === 'task.started');
        await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
        const session = adapter.sessions[0]!;
        const workspaceDir = adapter.startCalls[0]!.ctx.workspaceDir;

        const swapName = 'swap-target.txt';
        const swapPath = path.join(workspaceDir, swapName);
        // The artifact starts life as a perfectly benign regular file —
        // exactly what a legitimately-behaving runtime would have written.
        await fs.writeFile(swapPath, 'benign content, at least at first', 'utf8');

        // `openArtifact` now calls `fs.realpath` TWICE (finding P4/Codex):
        // once on `workspaceDir` (unchanged), and once on the full candidate
        // path (the new intermediate-symlink containment check). That
        // second call closes what used to be the only remaining gap — a
        // *static* intermediate symlink is now caught before `fs.open()` is
        // ever reached. The one gap the fix still leaves (documented in
        // task-runner.ts) is narrower still: an intermediate directory
        // swapped to a symlink *after* that second realpath call resolves
        // but *before* the subsequent `fs.open()`. Spy on `fs.realpath` so
        // the swap lands deterministically inside exactly that gap — the
        // first call (workspaceDir) behaves normally, the second call (the
        // candidate) is where the swap is injected, right after it resolves
        // — instead of guessing microtask timing from outside. This proves
        // the actual security boundary for this narrowest window is the
        // `O_NOFOLLOW` open, not either realpath step: a swap timed exactly
        // here is still rejected. The Agent home resolves paths with realpath
        // too, so the spy picks the candidate call by its path, not by order.
        const originalRealpath = fs.realpath as (p: unknown) => Promise<string>;
        const candidate = path.resolve(await originalRealpath(workspaceDir), swapName);
        let candidateCalls = 0;
        const realpathSpy = vi.spyOn(fs, 'realpath').mockImplementation(async (p: Parameters<typeof fs.realpath>[0]) => {
          const result = await originalRealpath(p);
          if (p === candidate) {
            candidateCalls += 1;
            unlinkSync(swapPath);
            symlinkSync('/etc/hosts', swapPath);
          }
          return result;
        });

        session.emit({ type: 'artifact', name: swapName, contentType: 'text/plain' });
        session.emit({ type: 'turn_end' });

        await server.waitFor((e) => e.type === 'task.complete' && e.task_id === 'task-artifact-toctou-swap');
        // The candidate was resolved once, and the swap landed right after
        // it, exactly as targeted.
        expect(realpathSpy).toHaveBeenCalledWith(workspaceDir);
        expect(candidateCalls).toBe(1);
        realpathSpy.mockRestore();

        expect(
          server.received.some((e) => e.type === 'task.artifact' && e.task_id === 'task-artifact-toctou-swap'),
        ).toBe(false);
        expect(server.httpRequests.some((r) => r.pathname === '/byok/blobs')).toBe(false);

        const progressWithError = server.received.find(
          (e) =>
            e.type === 'task.progress' &&
            e.task_id === 'task-artifact-toctou-swap' &&
            (e.payload as { events: Array<{ type: string; message?: string }> }).events.some(
              (ev) => ev.type === 'error' && ev.message?.includes(swapName),
            ),
        );
        expect(progressWithError).toBeDefined();
      });
    });
  });
});
