// Finds the newest main run whose Agent memory helper artifacts this commit can reuse: main verified the
// complete set, and no file that decides the helper bytes changed since. The committed pin still checks every
// reused binary (check-agent-memory-helper-build.mjs). Artifacts live for 90 days; the Actions cache evicts
// entries within hours once the repository passes its size limit.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { helperBuildScriptFiles } from '../../packages/platform/scripts/agent-memory-helper-source.mjs';

// The pin job uploads it only after all three native builds passed its checks.
const PIN_ARTIFACT = 'byok-helper-release-pin';
// Every run executes the check script itself, so an edit to it needs no new build.
export const helperInputs = ['native/agent-memory-fs', ...helperBuildScriptFiles.filter(file => file !== 'scripts/check-agent-memory-helper-build.mjs')]
  .map(file => `packages/platform/${file}`);

export function findVerifiedRun(artifacts, cwd = process.cwd()) {
  return artifacts
    .filter(({ expired, workflow_run: run }) => !expired && run.head_branch === 'main' && run.head_repository_id === run.repository_id)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .find(({ workflow_run: run }) => spawnSync('git', ['diff', '--quiet', run.head_sha, 'HEAD', '--', ...helperInputs], { cwd }).status === 0)
    ?.workflow_run.id;
}

if (import.meta.main) {
  const { artifacts } = JSON.parse(execFileSync('gh', ['api',
    `repos/${process.env.GITHUB_REPOSITORY}/actions/artifacts?name=${PIN_ARTIFACT}&per_page=100`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
  const run = findVerifiedRun(artifacts);
  console.log(run === undefined ? 'No main run to reuse: the helpers compile on their native targets' : `Reusing the helpers that main run ${run} verified`);
  if (run !== undefined) appendFileSync(process.env.GITHUB_OUTPUT, `run=${run}\n`);
}
