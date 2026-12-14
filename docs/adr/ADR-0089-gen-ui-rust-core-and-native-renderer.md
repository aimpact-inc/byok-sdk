---
schemaVersion: archcontext.adr/v1
title: "gen-ui 切换至 Rust 单核心、原生 NSH 渲染器与 WASM Host"
decidedAt: 2026-12-14
appliesTo:
  - capability.sdk.sdk-root
  - capability.desktop.desktop-bot-app
  - component.desktop.nsh-app
  - component.desktop.host
---

# ADR-0089：gen-ui 切换至 Rust 单核心、原生 NSH 渲染器与 WASM Host

> **实施跟踪**：[aimpact-inc/byok-sdk#3224](https://github.com/aimpact-inc/byok-sdk/issues/3224)（`#3225` 桌面渲染器、`#3226` WASM Host） · 上游主路线：[aimpact-inc/gen-ui#61](https://github.com/aimpact-inc/gen-ui/issues/61) · 并行设计系统路线：[aimpact-inc/nsh-design#11](https://github.com/aimpact-inc/nsh-design/issues/11) · 金融目录：[aimpact-inc/fin-ui#87](https://github.com/aimpact-inc/fin-ui/issues/87)。
> **修订**：修订 [ADR-0068](./ADR-0068-gen-ui-a2ui.md) 中 O2（校验与渲染层核心来源）及 §5 关于 gen-ui 无 Rust 实现的条目；ADR-0068 其余有效裁定（D1–D7 分层与绑定语义、O1(b) 模型面工具翻译、O3 Host 入口归属、O4 AiphaBee 协调）全部保留。

## 1. 背景

[ADR-0068](./ADR-0068-gen-ui-a2ui.md) 确立了基于 A2UI v1.0 的开源渲染包 `gen-ui` 与无 UI Host 入口 `@aimpact-inc/gen-ui-host`，当时以 TypeScript 实现。随后出现的纯 Rust、Zero QuickJS 消费者（`Ancienttwo/excelrs`）已落地 14 个标准与 D-G2 表单组件，并与 `@aimpact-inc/gen-ui-host@0.1.2` 在重复/共享子节点、两阶段延迟引用与 `@path` 数据模型绑定上产生实际语义分叉。

同时，NSH 0.9.0 原生支持 Rust `#[component]`、`Prop<Children>`、`Prop<Style>`、`Callback::call_async` 与 `Renderer<T>`，使得「一份 Rust 权威实现同时服务纯 Rust 应用、TSX 应用与 JS/WASM Host」成为可行且唯一的无分叉架构。

## 2. 决定

### D1. 采用四层单权威架构与五层生态分工

`byok-sdk` 消费上游 [aimpact-inc/gen-ui](https://github.com/aimpact-inc/gen-ui) 的 Rust 单权威体系，不再依赖独立维护的 TypeScript A2UI 协议解释器：

- **`gen-ui-core`（Rust）**：唯一 A2UI v1.0 协议、两阶段校验、拓扑、Data Model（含 `@path` 双向绑定）、表达式、`visibleWhen` 与 `ReaderState` 语义来源；语义裁决严格服从 `A2UI v1.0 规范 -> 上游 Blueprint/Conformance -> gen-ui 扩展契约 -> 领域 Catalog -> 应用 AdmissionPolicy`。
- **`gen-ui-host` + `gen-ui-wasm`（Rust -> npm `@aimpact-inc/gen-ui-host`）**：统一承接准入策略、`com_aimpact_genui` Host 绑定、呈现配额、升级投影与研报语义，通过 WASM 服务 Node、Bun 与 Cloudflare Workers（`workerd`）。
- **`gen-ui-nsh`（Rust -> NSH `nsh-gen-ui`）**：原生渲染标准目录与 surface，通过可选机制衔接 Rust-first `nsh-design`（[aimpact-inc/nsh-design#11](https://github.com/aimpact-inc/nsh-design/issues/11)）基础控件。
- **应用层边界不变**：`byok-sdk` 桌面应用业务 UI 继续保持 TSX；`nsh-dev-ui` 保持 TSX-first；模型面四个工具参数形状、翻译器、resolver、可信来源、`thread.act` / `thread.retryReportBlock` 与存储契约全部留在 `byok-sdk`。

### D2. 桌面端切换至纯数据进、事件出的 `<GenUiSurface>`

- 桌面端 `examples/desktop-bot-app/nsh-app/src/features/conversation/genui/` 不再把异步 `source.read` 传进渲染器内部。
- Host 异步读取（如 `Details.tsx` 的 `resource()`）、过期响应丢弃、`acceptedActions` 独立投影与外链白名单（`openAllowedExternalUrl` 在首次 `await` 前触发）留在 TSX 应用控制器；`<GenUiSurface>` 只接收已提交的 `surface`、`projection`（`rev`、`acceptedActions`）与外置 `readerState` 句柄，向外发出 `onAction`、`onRetry`、`onDiagnostic` 事件。

### D3. 外置 `ReaderStateStore` 与统一打印 `visibleWhen`

- `ReaderStateStore` 生命周期外置于单个 `<GenUiSurface>` 挂载实例之外（底层由 Rust `gen-ui-nsh` 持有并通过不透明句柄 / `packages/nsh` 薄包装传入），保证列表滚动回收后保留 tab/filter（跨 `rev` 重校验）与同 `rev` `/ui` 草稿（换 `rev` 重置）。
- 桌面端手动打印（`Details.tsx` → `export.ts`，使用当前读者筛选）与自动保存 PDF（`reports.ts`，使用默认筛选）统一调用 `gen-ui-nsh` 导出的同步 Rust `visibleWhen` 计算，不维护第二份 TypeScript 筛选实现。

### D4. 混合目录边界与 `fin-ui` 降级保留

- `gen-ui-nsh` 的混合 TSX 目录（基于 NSH `Renderer<T>`）限定为**叶子领域组件 + 组件级错误回退槽位**；容器递归与表达式求值留在 Rust。
- 桌面端 `withDataFallback`（金融图表绘制失败回退至 `<DataView>` 数据表）通过组件级回退槽位保留；在 `fin-ui` 完成原生 Rust 目录注册（[aimpact-inc/fin-ui#89](https://github.com/aimpact-inc/fin-ui/issues/89)）前，`fin-ui` 卡片通过 TSX 叶子目录路径运行，不互相阻塞。

### D5. Host WASM 门禁与单权威切换

- `@aimpact-inc/gen-ui-host` 切换至 WASM 版本前须满足真实负载门禁（含标准目录、schema/拓扑校验与表单夹具）：Node、Bun 与 `workerd` 零运行时代码生成，记录并验收 Cloudflare Workers 未压缩包体、冷启动耗时、大 surface 校验耗时及桌面 Host 打包资产闭环。
- 桌面端与 Host 各自切换后，在同一 PR 删除旧的 TSX 渲染器接线与旧版本锁定，不保留双引擎开关。

## 3. 对下游的约束

| 约束 | 保护的不变量 | 下游怎么在约束内做同一件事 |
|---|---|---|
| `<GenUiSurface>` 不接收跨 FFI 异步 `read` 回调 | 避免 Rust 与 QuickJS 之间出现异步竞态与过期响应覆盖，保持渲染器无传输耦合 | 在 TSX 或 Host 控制器中用 `resource()` / 状态存储拉取已提交 `surface` 并丢弃过期返回，再以响应式 prop 传给 `<GenUiSurface>` |
| TSX 自定义目录仅限叶子组件与组件级错误回退槽位 | 避免在 NSH `Renderer<T>` 的 commit 后占位模型上引入脆弱的 `Rust -> TSX -> Rust` 递归树与信号桥接 | 布局容器、标签页、筛选与表达式使用标准目录；普通业务卡片用 TSX 叶子组件实现，复杂容器目录用 Rust 实现 |
| 打印与自动 PDF 导出必须调用 `gen-ui-nsh` 导出的 Rust `visibleWhen` | 保证屏幕可见块、手动打印与自动 PDF 导出对同一筛选状态结果一致 | 通过外置 `ReaderStateStore` 读取当前 `FilterSelection`（或传入默认筛选）并调用同步 `selectVisibleIds` |
| 不在 `byok-sdk` 内保留 TS/WASM 双校验器或新旧渲染器回退开关 | 维持单一协议与准入权威，避免不同路径产出不同错误码或渲染结果 | 仅在门禁全部通过后一次切版，问题通过 `git revert` 回退而非运行期降级开关 |

## 4. 已退役选项

- **ADR-0068 O2 的纯 TypeScript `gen-ui` 核心与渲染器**：作为长期唯一实现退役，由 Rust `gen-ui-core` + `gen-ui-nsh` + WASM `@aimpact-inc/gen-ui-host` 取代。
- **TS 与 Rust 双完整版并行供用户自选**：因已观察到真实语义分叉且双倍放大目录与一致性维护成本而退役。
- **将 `byok-sdk` 桌面应用或 `nsh-dev-ui` 整包重写为 Rust**：桌面业务代码与 `nsh-dev-ui` 无协议分裂或纯 Rust 消费需求，维持 TSX-first。
