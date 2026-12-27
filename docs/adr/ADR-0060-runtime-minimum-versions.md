---
schemaVersion: archcontext.adr/v1
title: "运行时版本改为最低版本下限（>= X）而非固定限定版本"
decidedAt: 2026-12-05
appliesTo:
  - capability.sdk.sdk-root
  - component.sdk.client-execution
  - module.sdk.wire
  - module.sdk.runtime
---
# ADR-060：运行时版本改为最低版本下限（`>= X`）而非固定限定版本

> **来源**：issue [#2772](https://github.com/Ancienttwo/byok-sdk/issues/2772)；owner 决定于 2026-12-05。
> **取代范围**：本 ADR **取代 [ADR-044](ADR-0044-version-policy-and-runtime-unavailable.md) §2.2、§2.3 与 D3**（固定 `qualifiedVersion`、无 `min` 比较、`allow[]`/`warn[]`/`unqualified` 及 `warn` 判定）。保留 ADR-044 D1（唯一解析器 `resolveRuntimeVersionPolicy`、整体替换不合并、`block` 仅 Host 层配置）、D4（`block` 仅在本地准入生效）、D5（重启版本变化本地提示）、D6/D7（`runtime_unavailable` 类型化原因与 `retryable` 缺省值）。

## 1. 背景与动机

各外部 agent CLI 发布频繁。在 ADR-044 的固定限定版本模型下，每个内置 adapter 声明 `QUALIFIED_<X>_VERSION` 且默认策略带 `unqualified: 'warn'`：只要用户自动更新到更新版本（例如 `agy 1.5.25` 对 `1.5.22`），`Daemon.status()`、`doctor`、桌面端 Agents 面板和 AiphaBee 的 `version_advisory` 就会误报"未测试版本"告警。

实际上，SDK 对外部运行时的依赖是**最低版本下限（`>= X`）**，而不是锁死单个版本号：

- **大于等于下限（`>= minimumVersion`）**：无提示直接允许（`state: 'allow'`），除非 Host 在 `block` 中显式封禁某个已知损坏的版本或前缀。
- **低于下限（`< minimumVersion`）**：视作未满足的运行时依赖直接拒绝，给出升级命令，而非带着隐患继续运行。
- **提升下限是刻意的 PR**（例如新能力依赖新 CLI），不再追着每个上游小版本反复刷 pin。

## 2. 核心决定

### D1：每个内置运行时保留单一最低版本常量 `MINIMUM_<X>_VERSION`

用 `MINIMUM_<X>_VERSION` 取代所有 `QUALIFIED_<X>_VERSION` 常量，初始值沿用原限定值，作为 PR CI 契约套件测试的版本下限：

| Runtime | 常量 | 初始下限 |
| --- | --- | --- |
| `agy` | `MINIMUM_AGY_VERSION` | `1.5.22` |
| `claude` | `MINIMUM_CLAUDE_VERSION` | `2.1.336` |
| `codex` | `MINIMUM_CODEX_VERSION` | `0.175.0` |
| `dsh` | `MINIMUM_DSH_VERSION` | `0.2.2-rc.1` |
| `grok` | `MINIMUM_GROK_VERSION` | `1.0.100` |
| `opencode` | `MINIMUM_OPENCODE_VERSION` | `1.19.5`（1.x 与 2.x 两条线都受支持；2.x 由 `opencode2` 腿在 `CONTRACT_OPENCODE_V2_VERSION` 2.3.0 测试） |
| `pi` | `MINIMUM_PI_VERSION` | `byok.piRuntimePin`（`packages/client/package.json` 单一权威） |

`CursorAdapter` 现阶段不设默认最低版本，仅在 Host 显式传入 `versionPolicy` 时参与校验。（修订注，#3438：`CursorAdapter` 及 Cursor CalVer 版本比较已在 #3438 移除，Cursor 订阅改经由 `GrokAdapter` 登录使用。）

### D2：`RuntimeVersionPolicy` 与 `RuntimeVersionVerdict`（取代 ADR-044 §2.2/§2.3 与 D3）

```ts
export interface RuntimeVersionPolicy {
  readonly minimumVersion: string;
  /** 仅 Host 层允许配置：用于封禁已知损坏的特定版本或组件边界前缀。 */
  readonly block?: readonly RuntimeVersionSpec[];
}

export type RuntimeVersionVerdict =
  | { readonly state: 'allow'; readonly minimumVersion: string }
  | { readonly state: 'block'; readonly minimumVersion: string; readonly matched: string };
```

- 移除 `qualifiedVersion`、`unqualified`、`allow[]`、`warn[]`、`warn` 判定状态及 `runtime_version_unqualified` advisory，无兼容回退或别名。
- 比较复用仓库已有的 `compareRuntimeSemver`（支持 prerelease 排序，不新增外部依赖）。
- 判定顺序固定：
  1. 命中 Host `block`（`exact` 全等或以 `.` 结尾的 `prefix`）→ `{ state: 'block', minimumVersion, matched: spec }`；
  2. `compareRuntimeSemver(token, minimumVersion) === null`（无法排序的版本 token）→ `{ state: 'block', minimumVersion, matched: 'unreadable' }`；
  3. `< 0` → `{ state: 'block', minimumVersion, matched: `<${minimumVersion}` }`；
  4. `>= 0` → `{ state: 'allow', minimumVersion }`。
- **保留 ADR-044 D1 限制**：`block` 仅允许由 Host 层（adapter 构造参数或 `DaemonConfig.runtimes.<id>.versionPolicy`）配置，descriptor 缺省策略携带非空 `block` 仍报 `invalid_version_policy`（`block_requires_host`）。
  - *保护的不变量*：SDK 发版不会在未征得 Host 同意时静默封禁特定线上版本；唯一解析器 `resolveRuntimeVersionPolicy` 仍整体替换、不合并字段。
  - *下游如何在限制内完成需求*：Host 遇到某个已知损坏的新版本（例如 `2.1.340`）时，通过 `DaemonConfig.runtimes.<id>.versionPolicy` 或 adapter `versionPolicy` 构造参数提供完整 `{ minimumVersion, block: [{ kind: 'exact', version: '2.1.340' }] }`，立刻在本地准入阶段生效，无需等待 SDK 发版。

### D3：低于下限时检测拒绝并给出必填升级建议

- 当已安装版本的归一化 token 可按 semver 解析且严格低于 `policy.minimumVersion` 时，内置 adapter 的 `detect()` 直接返回：
  ```ts
  {
    kind: 'refused',
    reason: 'version_unsupported',
    unsupportedVersion: { installedVersion, requiredVersion: policy.minimumVersion },
  }
  ```
- 本地 `Daemon.status()`、`runtimes`、`doctor` 为该条目附带升级建议 `{ state: 'required', installedVersion?, minimumVersion, command }`；移除原 `upgrade.state: 'available'`（已满足下限时不提示升级）。
- `runtimeUnavailableForDetection` 将 `version_unsupported` 映射为 `{ cause: 'version_blocked' }`（`retryable: false`），与 Host `block` 共享同一不可重试的准入拒绝分类。
- **OAR 内部原生物理下限**：已发布 `@botiverse/oar` 包内声明的 native floor（各 runtime 的 `minVersion`，如 Antigravity `1.5.0`、DSH `0.2.1-rc.5`）保持由上游定义；client 测试 `suggested-runtime-versions.test.ts` 保证 SDK `MINIMUM_*_VERSION >= runtime.minVersion`，且 adapter 包装 OAR 拒绝时统一向上投影为 `version_unsupported` 并取 `max(policy.minimumVersion, nativeFloor)`，确保默认配置下 Host 仅看到 SDK 单一最低版本。

### D4：`upgradeRuntime` 托管升级策略

- 对托管 npm 运行时（`claude`、`codex`、`dsh`、`opencode`），`upgradeRuntime` 改为安装 `<package>@latest` 到临时暂存目录，探测版本与启动存活检查，**仅当探测版本 `>= release.minimumVersion`** 时才原子切换 `current.json`（若已激活的 `current` 已是同一版本且健康则返回 `current`）；低于下限或探测失败时以 `version_mismatch` / `probe_failed` 拒绝发布，保持现有可用版本不变。
- `agy`、`grok` 继续返回厂商升级命令；`pi` 随 SDK 打包分发。

### D5：Wire v9 发现投影（#2780）

- Daemon 在 `conn.hello.harnesses[].versionPolicy` 与 `PUT /byok/presence` 中发送可选投影 `{ state: 'allow' | 'block', minimumVersion }`。`matched` 与 `block` 列表保留在本地。
- Wire v9 移除 `warn` 与 `qualifiedVersion`。投影存在时，`minimumVersion` 必填，长度为 1–256 个字符。SDK 的 `PresenceHarnessFact` 使用同一字段约定。Wire v8 与 v9 按 [Freeze Rule](../protocol.md#freeze-rule) 在信封版本边界互相拒绝。

### D6：CI 契约矩阵与下游影响

- **PR CI（`.github/workflows/ci.yml`）**：`runtime-contract`（及 Windows `agy`/`opencode`、macOS `host-toolset-qualification`）模式由 `qualified` 改为 `minimum`，安装各 adapter 的 `MINIMUM_*_VERSION`（`agy` 沿用 1.5.22 官方归档与 SHA-512；`opencode1` 安装 `MINIMUM_OPENCODE_VERSION`，`opencode2` 安装 `CONTRACT_OPENCODE_V2_VERSION`，两条腿都用缺省策略）。
- **Nightly（`.github/workflows/runtime-contract-nightly.yml`）**：继续以 `latest` 模式运行同一契约套件，所有 `>= minimumVersion` 的最新版本均预期 `versionVerdict: { state: 'allow', minimumVersion }`。
- **下游**：
  - 桌面示例 Host 投影（`examples/desktop-bot-app/src/host/settings`）移除 `qualifiedVersion` 与 `verdict: 'warn'`，改为暴露 `minimumVersion` 与 `unsupportedVersion`；桌面 UI（`nsh-app`）按独立变更迁移。
  - AiphaBee 后续 PR 移除 `versionVerdict.state === 'warn'` 到 `runtime_version_unqualified` 的映射，直接展示 SDK 的 `version_unsupported` / `block` 与 `upgrade.state === 'required'`。
