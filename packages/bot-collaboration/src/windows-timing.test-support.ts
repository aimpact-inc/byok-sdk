// Temporary observation in the diagnostic PR only. No bodies, URLs, file names, task IDs or error text.
import { channel } from 'node:diagnostics_channel';
import { appendFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { ChildProcess } from 'node:child_process';
import type { Daemon } from '@byok-sdk/client';

let daemon: Daemon;
if (process.env.K8_OBSERVE) channel('tests.k8').subscribe(value => { daemon = value as Daemon; });
export function measure(kind: 'routine' | 'history', source = daemon) {
  const output = process.env.K8_OBSERVE;
  if (!output) return;
  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  const rows: string[] = [];
  let start = performance.now(), polls = 0, posts = 0, checks = 0, maxDrain = 0;
  const elapsed = () => Math.round(performance.now() - start);
  const events: string[] = [];
  const mark = (s: string) => { if (events.length < 35) events.push(s + elapsed()); };
  const unsubscribe = source.subscribe(event => {
    switch (event.kind) {
      case 'offered': mark('O'); break;
      case 'claimed': {
        const a = event.admission;
        mark('C[' + [a?.totalMs,a?.agentHomeWaitMs,a?.messageHelperPreflightMs,a?.resultHelperPreflightMs,a?.toolsetProbeMs,a?.runtimeLaunchMs].join('/') + ']'); break;
      }
      case 'started': mark('S'); break;
      case 'failed': mark(event.preClaim ? 'D' : 'F'); break;
      case 'lifecycle': mark('L'); break;
      case 'completed': mark('T'); break;
    }
  });
  const spawn = channel('tracing:child_process.spawn:start'), headers = channel('undici:request:headers');
  const child = (data: unknown) => {
    const { process: proc, options } = data as { process: ChildProcess; options: { file: string } };
    const code = /node(\.exe)?$/i.test(options.file) ? 'N' : /icacls/i.test(options.file) ? 'A' : 'X';
    const began = performance.now();
    mark(code);
    proc.once('close', () => { if (code === 'N' || performance.now() - began > 80) mark(code.toLowerCase()); });
  };
  const http = (data: unknown) => {
    const { request, response } = data as { request: { method: string }; response: { statusCode: number } };
    if (request.method === 'GET') polls++; else posts++;
    if (response.statusCode >= 400) mark('E' + response.statusCode + '-');
  };
  spawn.subscribe(child); headers.subscribe(http);
  let active = false;
  const record = (end: string) => {
    if (active) rows.push([end + elapsed(), checks, maxDrain, polls, posts, Math.round(lag.max/1e6), ...events].join(' '));
    active = false;
  };
  return {
    begin() { start = performance.now(); lag.reset(); events.length = 0; polls = posts = checks = maxDrain = 0; active = true; },
    drain(t: number) { checks++; maxDrain = Math.max(maxDrain, Math.round(performance.now() - t)); },
    done() { record('P'); },
    close() {
      record('!'); unsubscribe(); spawn.unsubscribe(child); headers.unsubscribe(http); lag.disable();
      if (rows.length > 0) appendFileSync(output, kind + ' ' + rows.join(' | ') + '\n');
    },
  };
}
