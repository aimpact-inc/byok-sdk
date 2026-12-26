import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const REPO_ROOT_URL = new URL('../../../../', import.meta.url);

function repoFile(relativePath: string): string {
  return readFileSync(new URL(relativePath, REPO_ROOT_URL), 'utf8');
}

function ciJob(workflow: string, name: string): string {
  const start = workflow.indexOf(`  ${name}:\n`);
  if (start === -1) throw new Error(`CI job ${name} is missing`);
  const followingJob = workflow.slice(start + 1).search(/^  [a-z][a-z0-9-]*:$/m);
  return followingJob === -1 ? workflow.slice(start) : workflow.slice(start, start + followingJob + 1);
}

describe('Agent memory filesystem helper CI P1 regression', () => {
  const workflow = repoFile('.github/workflows/ci.yml');

  it('builds each Rust helper on its native platform and runs the SDK qualification against those assets', () => {
    const producers = ciJob(workflow, 'agent-memory-helper-artifacts');
    for (const target of ['aarch64-apple-darwin', 'x86_64-apple-darwin', 'x86_64-pc-windows-msvc']) {
      expect(producers).toContain(`triple: ${target}`);
    }
    expect(producers).toContain('rustup toolchain install');
    expect(producers).toContain('scripts/build-agent-memory-helper.mjs --produce');
    expect(ciJob(workflow, 'agent-memory-helper-pin')).toContain('scripts/check-agent-memory-helper-build.mjs --write-pin');
    const helperJob = ciJob(workflow, 'agent-memory-helper');
    expect(helperJob).toContain('runs-on: ${{ matrix.os }}');
    expect(helperJob.match(/^    needs:.*$/gm)).toEqual(['    needs: [select, agent-memory-helper-pin]']);
    expect(helperJob).toContain("if: ${{ contains(fromJSON(needs.select.outputs.families), 'agent-memory-helper') }}");
    expect(helperJob).toMatch(/^        uses: actions\/checkout@[0-9a-f]{40} # v7\.\d+\.\d+$/m);
    expect(helperJob).toMatch(/^        uses: actions\/setup-node@[0-9a-f]{40} # v7\.\d+\.\d+$/m);
    expect(helperJob).toContain('node-version-file: .node-version');
    expect(helperJob).toMatch(/^        uses: oven-sh\/setup-bun@[0-9a-f]{40} # v2\.\d+\.\d+$/m);
    expect(helperJob).toContain('- *download-helper-inputs');
    expect(helperJob).toContain('run: bun ci');
    expect(helperJob).toContain('run: bun run build');
    expect(helperJob).toContain('run: bun run --filter @byok-sdk/platform build:agent-memory-helper');
    expect(helperJob).toContain('working-directory: packages/platform/native/agent-memory-fs');
    expect(helperJob).toContain('cargo test --locked -- --nocapture');
  });

  it('executes the TypeScript-to-Rust helper contract with the built helper binary', () => {
    const helperJob = ciJob(workflow, 'agent-memory-helper');
    expect(helperJob).toContain('agent-memory-commit.test.ts');
    expect(helperJob).toContain('daemon-conn-hello-capabilities.test.ts');
    expect(helperJob).toContain('node packages/platform/scripts/agent-memory-runtime-smoke.mjs');
    expect(helperJob).toContain('bun packages/platform/scripts/agent-memory-runtime-smoke.mjs');
    expect(helperJob).toContain('bun run check:release-pack');
    expect(helperJob).toContain(
      'bun run --filter @byok-sdk/device test -- src/__tests__/agent-memory-fs-helper.test.ts',
    );
  });
});
