# desktop/desktop-bot-app 架構文檔

<!-- BEGIN ARCHCONTEXT:generated target="projection_target.entity.capability-desktop-desktop-bot-app" rendererVersion="archcontext.docs-renderer/v6" outputDigest="sha256:9403474ed41d207ecc1d2b40f3176b16020d153bfa8e222acef75f925ae7cf97" -->
> **狀態**:`active`
> **Capability ID**:`capability.desktop.desktop-bot-app`(kind `capability`)
> **Matched Prefixes**:`examples/desktop-bot-app/**`
> **Local Contracts**:`examples/desktop-bot-app/AGENTS.md`、`examples/desktop-bot-app/CLAUDE.md`
> **事實優先級**:倉庫當前狀態 > 本文檔機器區 > 本文檔人工區。機器區(引言、§1、§2)由 ArchContext 從架構模型與源碼度量投影生成,手改會在下次投影被覆蓋。本文檔不記錄出處;本次投影所驗證的 commit 見 `docs/architecture/.projection-manifest.json`。

The private desktop reference app that SaaS teams fork: a native NSH shell that supervises a BYOK Host child process and talks to it over a versioned stdio bridge.

## 1. P1:能力架構地圖

### 1.1 架構圖

```mermaid
flowchart LR
  p1_capability_desktop_desktop_bot_app_e98f29df["Desktop Bot app"]:::component
  p1_component_desktop_bridge_7b12a457["Shell–Host bridge"]:::component
  p1_component_desktop_host_d9d466b8["Host child process"]:::component
  p1_component_desktop_nsh_app_254ae4af["NSH UI"]:::component
  p1_component_desktop_shell_6956357a["Native shell"]:::component
  p1_component_desktop_host_d9d466b8 -->|"Serve the bridge protocol#44; join the domain method handlers and push state events."| p1_component_desktop_bridge_7b12a457
  p1_component_desktop_nsh_app_254ae4af -->|"Use the bridge method types and turn refusals into BridgeCallError by code."| p1_component_desktop_bridge_7b12a457
  p1_component_desktop_nsh_app_254ae4af -->|"Call ByokShell for bridge methods and read the views again after each bare state hint."| p1_component_desktop_shell_6956357a
  p1_component_desktop_shell_6956357a -->|"Read the generated bridge contract for method routing and the expected bridge version."| p1_component_desktop_bridge_7b12a457
  p1_component_desktop_shell_6956357a -->|"Start and supervise the Host child and forward the contract rendererMethods to it over stdio#44; one JSON message per line."| p1_component_desktop_host_d9d466b8
  classDef actor fill:#111827,color:#ffffff,stroke:#f9fafb,stroke-width:2px
  classDef component fill:#075985,color:#ffffff,stroke:#bae6fd,stroke-width:2px
  classDef datastore fill:#3f6212,color:#ffffff,stroke:#d9f99d,stroke-width:2px
  classDef external fill:#7c2d12,color:#ffffff,stroke:#fed7aa,stroke-width:2px
```

- Proof: `proven` (`sha256:bad806fe2e96c10dec9ad460b848c58ea543947e34f205dc488d258e49194904`).
- Semantic nodes: `5`; declared relations: `5`.

### 1.2 模組職責表

- 未宣告 `source.entrypoints`,入口清單無法從架構模型推導。

組件入口:

| 組件 | 宣告入口 | 錨點 | 職責 |
| --- | --- | --- | --- |
| `component.desktop.host` | `host.supervise` | `examples/desktop-bot-app/src/host/launch.ts#superviseHost` | `bridge.serve` → `examples/desktop-bot-app/src/bridge/server.ts#serveBridge` |
| `component.desktop.host` | `host.supervise` | `examples/desktop-bot-app/src/host/launch.ts#compose` | `bridge.join-handlers` → `examples/desktop-bot-app/src/bridge/domain.ts#joinHandlers` |
| `component.desktop.host` | `host.supervise` | `examples/desktop-bot-app/src/host/launch.ts#emit` | `bridge.encode-message` → `examples/desktop-bot-app/src/bridge/protocol.ts#encodeMessage` |

### 1.3 規模信號

- 規模量級:`500–1000` 個文件 / `100k–200k` 行
- 匹配前綴:`examples/desktop-bot-app/**`
- 推導:掃描 `source.include` 減 `source.exclude`,跳過 `.git/` 與 `node_modules/`,再按 1–2–5 階梯分桶。精確計數不入本文檔:量級足以回答「這個能力有多大」,而逐行計數會讓覆蓋範圍內任何一次源碼改動都改寫本文檔。

### 1.4 依賴邊界

出向關係:

- 無。

入向關係:

- 無。

組件出向關係:

- `component.desktop.bridge`:
  - 無。
- `component.desktop.host`:
  - `depends-on` → `module.sdk.bot-collaboration` — Run Bot collaboration, team and thread domains in the Host.
  - `depends-on` → `component.desktop.bridge` — Serve the bridge protocol, join the domain method handlers and push state events.
  - `depends-on` → `module.sdk.client` — Compose the device daemon, the Host layout and SDK hosting for the local Host.
  - `depends-on` → `module.sdk.keys` — Hold provider keys through the key custody package.
  - `depends-on` → `module.sdk.market-data` — Run market data tools on the device and offer their fin-ui snapshots through direct tool observations.
  - `depends-on` → `module.sdk.server` — Build the Host on the embedded server execution core.
- `component.desktop.nsh-app`:
  - `depends-on` → `component.desktop.bridge` — Use the bridge method types and turn refusals into BridgeCallError by code.
  - `calls` → `component.desktop.shell` — Call ByokShell for bridge methods and read the views again after each bare state hint.
- `component.desktop.shell`:
  - `depends-on` → `component.desktop.bridge` — Read the generated bridge contract for method routing and the expected bridge version.
  - `calls` → `component.desktop.host` — Start and supervise the Host child and forward the contract rendererMethods to it over stdio, one JSON message per line.

### 1.5 組件結構

| 組件 | 名稱 | 規模量級 | 宣告入口 |
| --- | --- | --- | --- |
| `component.desktop.bridge` | Shell–Host bridge | `20–50` 個文件 / `2000–5000` 行 | 未宣告 |
| `component.desktop.host` | Host child process | `200–500` 個文件 / `50k–100k` 行 | `host.supervise` |
| `component.desktop.nsh-app` | NSH UI | `200–500` 個文件 / `50k–100k` 行 | 未宣告 |
| `component.desktop.shell` | Native shell | `20–50` 個文件 / `10k–20k` 行 | 未宣告 |

## 2. P2:端到端數據流

> **Proof**: `proven` (`sha256:bad806fe2e96c10dec9ad460b848c58ea543947e34f205dc488d258e49194904`); selectors `3/3`.

```mermaid
%%{init: {"theme":"base","themeVariables":{"background":"#0d1117","actorBkg":"#312e81","actorBorder":"#c4b5fd","actorTextColor":"#ffffff","signalColor":"#e5e7eb","signalTextColor":"#e5e7eb","labelBoxBkgColor":"#4c1d95","labelBoxBorderColor":"#c4b5fd","labelTextColor":"#ffffff","noteBkgColor":"#78350f","noteBorderColor":"#fcd34d","noteTextColor":"#ffffff","sequenceNumberColor":"#ffffff"}}}%%
sequenceDiagram
  autonumber
  participant p2_host_e62c1c09 as Host child process
  participant p2_bridge_5b3f874c as Shell–Host bridge
  p2_host_e62c1c09->>p2_bridge_5b3f874c: Serve the stdio bridge#59; the first call must be hello with the same bridge version
  alt After hello the Host composes and its stores open
  p2_host_e62c1c09->>p2_bridge_5b3f874c: Join the domain handlers into the bridge method table
    Note over p2_host_e62c1c09: Push the running state#59; domain methods answer until shutdown
  else The Host store or enrollment is refused
  p2_host_e62c1c09->>p2_bridge_5b3f874c: Push the stopped state with its reason as one JSON line
    Note over p2_host_e62c1c09: Only status and settings.exportDiagnostics stay callable
  end
```
<!-- END ARCHCONTEXT:generated target="projection_target.entity.capability-desktop-desktop-bot-app" -->

## 3. P3:設計決策與不變量

## 4. 歷史決策記錄(append-only)

## Optimization Backlog
