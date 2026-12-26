import type { AgentMemoryTaskContext } from '../agent-memory.js';
import { openAgentMemoryFilesystemHelper } from '../agent-memory-fs-helper.js';
import type { TaskRunnerContext } from './context.js';

export async function bindAgentMemoryFilesystem(
  ctx: TaskRunnerContext,
  context: AgentMemoryTaskContext,
): Promise<AgentMemoryTaskContext> {
  const helperBin = ctx.deps.resolveAgentMemoryFilesystemHelperBin?.();
  if (helperBin === undefined) return context;
  let filesystem = ctx.memoryFilesystemByTask.get(context.taskId);
  if (filesystem === undefined) {
    filesystem = openAgentMemoryFilesystemHelper({
      helperBin,
      assetRoot: ctx.deps.agentMemoryHelperAssetRoot,
      ancestorRoot: ctx.tasks.get(context.taskId)!.agentBinding.resolution.hostStorageRoot,
      canonicalHome: context.canonicalHome,
      homeIdentity: context.homeIdentity,
    });
    ctx.memoryFilesystemByTask.set(context.taskId, filesystem);
    void filesystem.catch(() => {
      if (ctx.memoryFilesystemByTask.get(context.taskId) === filesystem) {
        ctx.memoryFilesystemByTask.delete(context.taskId);
      }
    });
  }
  return Object.freeze({ ...context, filesystem: await filesystem });
}

export async function closeAgentMemoryFilesystem(
  ctx: TaskRunnerContext,
  taskId: string,
): Promise<void> {
  const filesystem = ctx.memoryFilesystemByTask.get(taskId);
  ctx.memoryFilesystemByTask.delete(taskId);
  if (filesystem === undefined) return;
  await filesystem.then((authority) => authority.close()).catch(() => {});
}
