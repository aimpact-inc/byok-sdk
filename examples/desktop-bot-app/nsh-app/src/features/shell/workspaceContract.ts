import { addTranslations } from "nsh/i18n";
import type { BotConnectorsView, BotResourcesView } from "../../../../src/bridge/domains/bot.ts";
import type { RoleLocale } from "../../../../src/host/conversation/catalog.ts";
import type { BotLibrary, BotView } from "../../../../src/host/conversation/view.ts";
import type { ThreadGroup, ThreadSummary } from "../../../../src/host/threads/project.ts";

const en = {
  "workspaceContract.region": "Workspace contract",
  "workspaceContract.inputs.title": "Inputs",
  "workspaceContract.inputs.watches": "Watches",
  "workspaceContract.inputs.routines": "Routines",
  "workspaceContract.inputs.empty": "No active inputs yet.",
  "workspaceContract.inputs.openThread": "Open %{kind}: %{title}",
  "workspaceContract.capabilities.title": "Capabilities",
  "workspaceContract.capabilities.resources": "Resources",
  "workspaceContract.capabilities.resourcesEmpty": "No linked folders or files.",
  "workspaceContract.capabilities.resourcesUnsupported": "File resources are unavailable for this model.",
  "workspaceContract.capabilities.kind.folder": "Folder",
  "workspaceContract.capabilities.kind.file": "File",
  "workspaceContract.capabilities.access.read": "Read",
  "workspaceContract.capabilities.access.write": "Read & write",
  "workspaceContract.capabilities.unavailable": "Unavailable",
  "workspaceContract.capabilities.actions": "Confirmable actions",
  "workspaceContract.capabilities.actionsEmpty": "No external actions enabled.",
  "workspaceContract.capabilities.action.cloudflareWatches": "Cloudflare watches",
  "workspaceContract.capabilities.action.toolset": "Toolset: %{name}",
  "workspaceContract.capabilities.action.skill": "Skill: %{name}",
  "workspaceContract.outputs.title": "Outputs",
  "workspaceContract.outputs.reports.one": "%{count} report",
  "workspaceContract.outputs.reports.other": "%{count} reports",
  "workspaceContract.outputs.widgets.one": "%{count} widget",
  "workspaceContract.outputs.widgets.other": "%{count} widgets",
  "workspaceContract.outputs.summary": "%{reports} · %{widgets}",
  "workspaceContract.outputs.emptySummary": "Artifacts & reports",
};

/** Feature-local translations registered via `addTranslations(...)` with identical keys across all app locales. */
export const workspaceContractTranslations: Readonly<Record<RoleLocale, Record<keyof typeof en, string>>> = {
  en,
  "zh-Hans": {
    "workspaceContract.region": "工作区契约",
    "workspaceContract.inputs.title": "输入",
    "workspaceContract.inputs.watches": "监测",
    "workspaceContract.inputs.routines": "定时任务",
    "workspaceContract.inputs.empty": "暂无活跃输入。",
    "workspaceContract.inputs.openThread": "打开%{kind}：%{title}",
    "workspaceContract.capabilities.title": "能力",
    "workspaceContract.capabilities.resources": "资源",
    "workspaceContract.capabilities.resourcesEmpty": "未关联文件夹或文件。",
    "workspaceContract.capabilities.resourcesUnsupported": "当前模型不支持文件资源。",
    "workspaceContract.capabilities.kind.folder": "文件夹",
    "workspaceContract.capabilities.kind.file": "文件",
    "workspaceContract.capabilities.access.read": "只读",
    "workspaceContract.capabilities.access.write": "可读写",
    "workspaceContract.capabilities.unavailable": "不可用",
    "workspaceContract.capabilities.actions": "可确认操作",
    "workspaceContract.capabilities.actionsEmpty": "未启用外部操作。",
    "workspaceContract.capabilities.action.cloudflareWatches": "Cloudflare 监测",
    "workspaceContract.capabilities.action.toolset": "工具集：%{name}",
    "workspaceContract.capabilities.action.skill": "技能：%{name}",
    "workspaceContract.outputs.title": "输出",
    "workspaceContract.outputs.reports.one": "%{count} 份报告",
    "workspaceContract.outputs.reports.other": "%{count} 份报告",
    "workspaceContract.outputs.widgets.one": "%{count} 个组件",
    "workspaceContract.outputs.widgets.other": "%{count} 个组件",
    "workspaceContract.outputs.summary": "%{reports} · %{widgets}",
    "workspaceContract.outputs.emptySummary": "产出与报告",
  },
  "zh-Hant": {
    "workspaceContract.region": "工作區契約",
    "workspaceContract.inputs.title": "輸入",
    "workspaceContract.inputs.watches": "監測",
    "workspaceContract.inputs.routines": "排程任務",
    "workspaceContract.inputs.empty": "尚無活躍輸入。",
    "workspaceContract.inputs.openThread": "開啟%{kind}：%{title}",
    "workspaceContract.capabilities.title": "能力",
    "workspaceContract.capabilities.resources": "資源",
    "workspaceContract.capabilities.resourcesEmpty": "未關聯資料夾或檔案。",
    "workspaceContract.capabilities.resourcesUnsupported": "目前模型不支援檔案資源。",
    "workspaceContract.capabilities.kind.folder": "資料夾",
    "workspaceContract.capabilities.kind.file": "檔案",
    "workspaceContract.capabilities.access.read": "唯讀",
    "workspaceContract.capabilities.access.write": "可讀寫",
    "workspaceContract.capabilities.unavailable": "無法使用",
    "workspaceContract.capabilities.actions": "可確認操作",
    "workspaceContract.capabilities.actionsEmpty": "未啟用外部操作。",
    "workspaceContract.capabilities.action.cloudflareWatches": "Cloudflare 監測",
    "workspaceContract.capabilities.action.toolset": "工具集：%{name}",
    "workspaceContract.capabilities.action.skill": "技能：%{name}",
    "workspaceContract.outputs.title": "輸出",
    "workspaceContract.outputs.reports.one": "%{count} 份報告",
    "workspaceContract.outputs.reports.other": "%{count} 份報告",
    "workspaceContract.outputs.widgets.one": "%{count} 個元件",
    "workspaceContract.outputs.widgets.other": "%{count} 個元件",
    "workspaceContract.outputs.summary": "%{reports} · %{widgets}",
    "workspaceContract.outputs.emptySummary": "產出與報告",
  },
};

export function loadWorkspaceContractTranslations(): void {
  addTranslations(workspaceContractTranslations);
}

loadWorkspaceContractTranslations();

export type WorkspaceInputOrigin = "watch" | "routine";

export interface WorkspaceInputItem {
  readonly threadId: string;
  readonly title: string | null;
  readonly origin: WorkspaceInputOrigin;
  readonly status: ThreadSummary["status"];
}

/** Read-only resource summary for Profile › Workspace. Host-local `path` and any stray fields are unconditionally stripped. */
export interface WorkspaceResourceItem {
  readonly id: string;
  readonly name: string;
  readonly kind: "folder" | "file";
  readonly access: "read" | "write";
  readonly available: boolean;
}

export interface WorkspaceConfirmableAction {
  readonly id: string;
  readonly kind: "connector" | "toolset" | "skill";
  readonly name: string;
  readonly labelKey?: keyof typeof en;
}

export interface WorkspaceOutputsSummary {
  readonly artifacts: number;
  readonly reports: number;
  readonly widgets: number;
}

export interface WorkspaceContractModel {
  readonly inputs: {
    readonly watches: readonly WorkspaceInputItem[];
    readonly routines: readonly WorkspaceInputItem[];
  };
  readonly capabilities: {
    readonly resourcesSupported: boolean | null;
    readonly resources: readonly WorkspaceResourceItem[];
    readonly confirmableActions: readonly WorkspaceConfirmableAction[];
  };
  readonly outputs: WorkspaceOutputsSummary;
}

export interface WorkspaceContractInput {
  readonly bot: Pick<BotView, "id" | "toolsets" | "skills">;
  readonly threadGroups?: readonly ThreadGroup[] | null;
  readonly resourcesView?: BotResourcesView | null;
  readonly connectorsView?: BotConnectorsView | null;
  readonly library?: BotLibrary | null;
}

function distinctStrings(values: readonly string[] | undefined): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Pure projection of a Bot's read-only Workspace contract (`Inputs -> Capabilities -> Outputs`):
 * - Inputs derive solely from `threadGroups` (`origin`: `watch` | `routine`), avoiding extra bridge calls.
 * - Capabilities unconditionally strip Host-local `path` and never carry secrets or settings switches.
 * - Outputs summarize artifacts/reports/widgets when `library` belongs to this Bot.
 */
export function buildWorkspaceContract(input: WorkspaceContractInput): WorkspaceContractModel {
  const watches: WorkspaceInputItem[] = [];
  const routines: WorkspaceInputItem[] = [];
  const seenThreads = new Set<string>();

  if (Array.isArray(input.threadGroups)) {
    for (const group of input.threadGroups) {
      if (!group || !Array.isArray(group.threads)) continue;
      for (const thread of group.threads) {
        if (!thread || thread.botId !== input.bot.id || seenThreads.has(thread.id)) continue;
        seenThreads.add(thread.id);
        if (thread.origin === "watch") {
          watches.push({ threadId: thread.id, title: thread.title, origin: "watch", status: thread.status });
        } else if (thread.origin === "routine") {
          routines.push({ threadId: thread.id, title: thread.title, origin: "routine", status: thread.status });
        }
      }
    }
  }

  const resourcesView = input.resourcesView && typeof input.resourcesView === "object" ? input.resourcesView : null;
  const resourcesSupported = resourcesView !== null && typeof resourcesView.supported === "boolean" ? resourcesView.supported : null;
  const resources: WorkspaceResourceItem[] = [];
  if (resourcesView !== null && Array.isArray(resourcesView.resources)) {
    for (const entry of resourcesView.resources) {
      if (!entry || typeof entry.id !== "string" || typeof entry.name !== "string") continue;
      resources.push({
        id: entry.id,
        name: entry.name,
        kind: entry.kind === "file" ? "file" : "folder",
        access: entry.access === "write" ? "write" : "read",
        available: Boolean(entry.available),
      });
    }
  }

  const confirmableActions: WorkspaceConfirmableAction[] = [];
  const connectorsView = input.connectorsView && typeof input.connectorsView === "object" ? input.connectorsView : null;
  if (connectorsView !== null && Array.isArray(connectorsView.connectors)) {
    const seenConnectors = new Set<string>();
    for (const connector of connectorsView.connectors) {
      if (!connector || !connector.enabled || connector.connection !== "connected" || typeof connector.id !== "string") continue;
      if (seenConnectors.has(connector.id)) continue;
      seenConnectors.add(connector.id);
      confirmableActions.push(
        connector.id === "cloudflare"
          ? { id: "connector:cloudflare", kind: "connector", name: "cloudflare", labelKey: "workspaceContract.capabilities.action.cloudflareWatches" }
          : { id: `connector:${connector.id}`, kind: "connector", name: connector.id },
      );
    }
  }
  for (const name of distinctStrings(input.bot.toolsets)) {
    confirmableActions.push({ id: `toolset:${name}`, kind: "toolset", name });
  }
  for (const name of distinctStrings(input.bot.skills)) {
    confirmableActions.push({ id: `skill:${name}`, kind: "skill", name });
  }

  let reports = 0;
  let widgets = 0;
  if (input.library && input.library.botId === input.bot.id && Array.isArray(input.library.threads)) {
    for (const thread of input.library.threads) {
      if (!thread || !Array.isArray(thread.artifacts)) continue;
      for (const item of thread.artifacts) {
        if (item.kind === "report") reports += 1;
        else if (item.kind === "widget") widgets += 1;
      }
    }
  }

  return {
    inputs: { watches, routines },
    capabilities: { resourcesSupported, resources, confirmableActions },
    outputs: { artifacts: reports + widgets, reports, widgets },
  };
}
