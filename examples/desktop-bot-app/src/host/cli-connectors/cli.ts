import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CliConnectorId } from '../../bridge/domains/cli-connectors.ts';
import { npmNodeInvocation } from '../../watch/cf-cli.ts';
import pins from './pins.json' with { type: 'json' };

export const FEISHU_CLI_SKILL_MD = `---
name: lark-cli
description: Use the Host-managed Feishu (Lark) CLI for documents, Drive and messages.
---
Use \`lark-cli\` for the connected Feishu account.

- Read-only operations such as listing and inspecting documents are allowed.
- Never run \`config init\`, \`auth login\` or \`auth logout\`, or read credentials. Direct the owner to Settings › Connections › Feishu.
- Ask the owner before any mutation, including creating or replacing a document, uploading a file, or sending a message.
`;

export const DINGTALK_CLI_SKILL_MD = `---
name: dws-cli
description: Use the Host-managed DingTalk Workspace CLI for documents, Drive and messages.
---
Use \`dws\` for the connected DingTalk account.

- Read-only operations such as listing and inspecting documents are allowed.
- Never run \`auth login\` or \`auth logout\`, or read credentials. Direct the owner to Settings › Connections › DingTalk.
- Ask the owner before any mutation, including creating or replacing a document, uploading a file, or sending a message.
`;

interface RunOptions {
  readonly signal: AbortSignal;
  readonly input?: string;
  readonly cwd?: string;
  readonly onStderr?: (line: string) => void;
}

export interface CliResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export type RunCli = (args: readonly string[], options: RunOptions) => Promise<CliResult>;

function execute(command: string, args: readonly string[], env: NodeJS.ProcessEnv, options: RunOptions): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    let result!: CliResult;
    const child = execFile(command, [...args], {
      env, cwd: options.cwd, signal: options.signal, windowsHide: true, maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      result = { ok: error === null, stdout, stderr };
    });
    // execFile reports an abort before the child exits. Wait until the CLI can no longer write its login state.
    child.once('close', () => {
      if (options.signal.aborted) reject(options.signal.reason);
      else resolve(result);
    });
    if (options.onStderr) {
      let pending = '';
      child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop()!;
        for (const line of lines) options.onStderr!(line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').trim());
      });
    }
    child.stdin!.on('error', () => { /* Child exit supplies the authoritative result. */ });
    child.stdin!.end(options.input);
  });
}

/**
 * Builds the `npm install --global` argument list for a pinned connector CLI.
 * Passes `--allow-scripts=<pkg>@<version>` so npm 12.2.3+ runs the pinned package's binary-download
 * `postinstall` without enabling lifecycle scripts for transitive dependencies.
 */
export function connectorInstallArgs(
  prefix: string,
  pin: { readonly package: string; readonly version: string },
): readonly string[] {
  const spec = `${pin.package}@${pin.version}`;
  return [
    'install', '--global', '--prefix', prefix,
    '--no-audit', '--no-fund', '--no-progress',
    `--allow-scripts=${spec}`,
    spec,
  ];
}

export interface ManagedCliOptions {
  readonly npm?: () => { readonly command: string; readonly args: readonly string[] };
}

export function managedCli(root: string, id: CliConnectorId, options?: ManagedCliOptions) {
  const pin = pins[id];
  const windows = process.platform === 'win32';
  const prefix = path.join(root, 'host', 'tools', pin.binary);
  const pkg = path.join(prefix, ...(windows ? [] : ['lib']), 'node_modules', pin.package);
  // The npm launchers spawn a second process. Invoke the pinned native binary so cancel stops the actual login.
  const executable = path.join(pkg, pin.nativeDirectory, pin.binary + (windows ? '.exe' : ''));
  const config = path.join(prefix, 'config');
  const env = id === 'feishu'
    ? { ...process.env, LARKSUITE_CLI_CONFIG_DIR: config, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1' }
    : { ...process.env, DWS_CONFIG_DIR: config, DWS_LANG: 'zh', DWS_NO_UPDATE_CHECK: '1', DWS_NO_SKILLS: '1' };
  const present = async () => {
    try {
      await access(executable, windows ? constants.F_OK : constants.X_OK);
      return JSON.parse(await readFile(path.join(pkg, 'package.json'), 'utf8')).version === pin.version;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  };
  const run: RunCli = (args, runOptions) => execute(executable, args, env, runOptions);
  return {
    present, run,
    async provision(signal: AbortSignal): Promise<void> {
      if (!await present()) {
        await mkdir(prefix, { recursive: true, mode: 0o700 });
        const npm = (options?.npm ?? npmNodeInvocation)();
        const install = await execute(
          npm.command,
          [...npm.args, ...connectorInstallArgs(prefix, pin)],
          env,
          { signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]) },
        );
        if (!install.ok || !await present()) throw new Error('Connector installation failed');
      }
      const skill = path.join(root, 'host', 'skills', id === 'feishu' ? 'lark-cli' : 'dws-cli');
      await mkdir(skill, { recursive: true, mode: 0o700 });
      await writeFile(path.join(skill, 'SKILL.md'), id === 'feishu' ? FEISHU_CLI_SKILL_MD : DINGTALK_CLI_SKILL_MD, { mode: 0o600 });
    },
  };
}
