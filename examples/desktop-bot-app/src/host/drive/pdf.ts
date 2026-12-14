import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { backendEnvironment, stateDirectories } from '../../effects/runner/environment.ts';
import type { EffectsTools } from '../effects/tools.ts';
import { listenEphemeralLoopback } from '../loopback-port.ts';

const execute = promisify(execFile);

export type DrivePdfRenderer = (html: string) => Promise<Uint8Array<ArrayBuffer>>;

/** Browser setup and process failures may include local paths, command arguments or stderr. */
export async function renderReportPdf(render: DrivePdfRenderer, html: string): Promise<Uint8Array<ArrayBuffer>> {
  try {
    return await render(html);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('PDF rendering was cancelled.');
    throw new Error('The desktop PDF renderer is unavailable. Try saving again or use Print to save a PDF in your browser.');
  }
}

export async function renderDrivePdf(tools: EffectsTools, html: string): Promise<Uint8Array<ArrayBuffer>> {
  const { agentBrowser, chrome } = await tools.ensure('browser');
  const dir = await mkdtemp(path.join(tmpdir(), 'byok-drive-'));
  const route = '/' + randomBytes(24).toString('base64url');
  try {
    await Promise.all(stateDirectories(dir).map(name => mkdir(name, { recursive: true, mode: 0o700 })));
    const env = backendEnvironment({ stateDir: dir, set: { AGENT_BROWSER_SOCKET_DIR: dir } });
    const pdf = path.join(dir, 'report.pdf');
    const run = (args: string[]) => execute(agentBrowser, ['--session', 'drive-print', '--executable-path', chrome, ...args], {
      env, cwd: dir, timeout: 30_000, windowsHide: true,
    });
    const listener = await listenEphemeralLoopback((request, response) => {
      if (request.method !== 'GET' || request.url !== route) { response.writeHead(404).end(); return; }
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
        'Cache-Control': 'no-store',
      }).end(html);
    });
    try {
      await run(['open', listener.url + route]);
      await run(['pdf', pdf]);
      return await readFile(pdf);
    } finally {
      try { await run(['close']); }
      finally { await listener.close(); }
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}
