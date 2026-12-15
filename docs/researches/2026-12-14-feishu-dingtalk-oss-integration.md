# 飞书与钉钉开源接入调研及方案更新记录

关联议题：[#3062](https://github.com/aimpact-inc/byok-sdk/issues/3062)、[#3166](https://github.com/aimpact-inc/byok-sdk/issues/3166)、[#3172](https://github.com/aimpact-inc/byok-sdk/pull/3172)、[#3161](https://github.com/aimpact-inc/byok-sdk/issues/3161)、[#3223](https://github.com/aimpact-inc/byok-sdk/issues/3223)。本次为基于公开源码与文档摘要的只读调研，未使用真实飞书或钉钉账号实测，所有未经真机或官方原文核实的行为均标注“未核实”。

## 1. 调研对象与核对版本

### 飞书 / Lark

| 仓库 | 核对版本 / Commit | 关注范围 |
| --- | --- | --- |
| `larksuite/cli` | `ed12508`（`v1.0.101`，当前最新正式 tag） | `docs +create`、`drive +upload`、`im +messages-send`、多 profile、`whoami`、`event consume`、`api` |
| `larksuite/openclaw-lark` | `dde0be3`（`2026.7.9`） | device flow、token 存储、owner-only 策略、WebSocket 入站、卡片、MCP 建文档 |
| `larksuite/node-sdk` | `4f69725`（`1.77.0`） | OpenAPI schema（`im`/`docx`/`drive`）、`WSClient` ack 与重连 |
| `larksuite/lark-openapi-mcp` | `2192035`（`0.5.1`） | OpenAPI 生成的 `docx_v1` schema 与 `client_token` 参数 |
| `openclaw/openclaw` | `bacc332c1` | `extensions/feishu` 应用注册、磁盘去重、流式卡片、发消息 |
| `chenhg5/cc-connect` | `362fe1a` | `larkws` 入站异步处理、重试复用 `uuid`、`code 2200` 处理、应用注册 |
| `HKUDS/nanobot` | `bce951f` | `lark.ws.Client` 去重与 `allow_from` |
| `AstrBotDevs/AstrBot` | `5b91f88` | WS/webhook 入站、`event_id` 去重、应用注册 |
| `langbot-app/LangBot` | `2dfd48b` | 飞书适配器出站 `uuid` 写法 |
| `zhayujie/chatgpt-on-wechat` | `79911e2` | WS/webhook 入站、`ExpiredDict` 去重 |

### 钉钉 / DingTalk

| 仓库 | 核对版本 / Commit | 关注范围 |
| --- | --- | --- |
| `DingTalk-Real-AI/dingtalk-workspace-cli`（`dws`） | `f3d1119`（`v1.0.73-beta.2`），关键文件已对照 tag `v1.0.72` | `doc +create/+list`、`drive +upload/push`、`chat +messages-send`、认证、个人事件总线、`dev connect`/`runner` |
| `open-dingtalk/dingtalk-stream-sdk-nodejs` | `e7fe301` | Stream 建连、topic、ack 与重投语义 |
| `open-dingtalk/dingtalk-stream-sdk-python` | `8d8bb1c` | `ChatbotMessage` 字段、AI 卡片接口 |
| `open-dingtalk/dingtalk-stream-sdk-go` | `d8d6e1f` | Go Stream SDK 行为对照 |
| `DingTalk-Real-AI/dingtalk-openclaw-connector` | `88df00e`（`v0.8.27`） | 设备流注册、双 ID 去重、`batchSend`、文档写入 |
| `soimy/openclaw-channel-dingtalk` | `63956bc`（`v3.9.1`） | 设备流注册、`sessionWebhook` 过期余量、文档目录列举、主动推送风控 |
| `chenhg5/cc-connect` | `362fe1a` | Stream、`msgId` 去重、`sessionWebhook` 回退、AI 卡片 |
| `HKUDS/nanobot` | `bce951f` | Stream、`allow_from`、`batchSend` |
| `AstrBotDevs/AstrBot` | `5b91f88` | Stream、卡片回调、设备流注册 |
| `zhayujie/chatgpt-on-wechat` | `79911e2` | Stream、`msgId` 去重、`AICardReplier` |
| `langbot-app/LangBot` | 浅克隆 HEAD 异常，仅读取文件内容 | Stream 与卡片回调 topic |
| `open-dingtalk/dingtalk-mcp` | `12a87ec`（仓库仅余 `README.md`） | 凭据与 profile 说明 |

### Hermes Agent（飞书 / 企业微信 / 钉钉参照）

| 仓库 | 核对版本 / Commit | 关注范围 |
| --- | --- | --- |
| `NousResearch/hermes-agent` | `2843525`（`28435251c4148f3a2e22ad2e709c46eeb6db6e26`） | 核心 gateway 抽象、`BasePlatformAdapter`、delivery ledger、pairing、审批权限（MIT） |
| `NousResearch/hermes-official-plugins` | `a42a3b2`（`a42a3b2208a9`，catalog 钉 `a2cd37a`） | `feishu/` 官方插件（MIT） |
| `NousResearch/hermes-labs-plugins` | `99a5050`（`99a50507c449`，catalog 钉 `49f0c0f`） | `wecom/` 与 `dingtalk/` Labs 插件，标为 "not supported / likely not maintained"（MIT） |

### 企业微信官方开源包（2026-12-14 补查）

| 包 / 仓库 | 核对版本 / Commit | 关注范围 |
| --- | --- | --- |
| `@wecom/cli`（`WecomTeam/wecom-cli`） | npm `1.3.6` / git `53445ac` | 腾讯企业微信官方 Rust CLI（MIT）：默认扫码授权 `auth init`、`fetch_auth` 校验、`WECOM_CLI_CONFIG_DIR` 隔离、系统 keyring + AES-256-GCM 凭据加密、消息/文档/微盘等业务能力 |
| `@wecom/aibot-node-sdk`（`WecomTeam/aibot-node-sdk`） | npm `1.0.7` | 企业微信智能机器人官方 Node.js WebSocket 长连接 SDK（MIT） |
| `@wecom/wecom-openclaw-plugin`（`WecomTeam/wecom-openclaw-plugin`） | npm `2026.12.14` | 官方 OpenClaw 企微插件（MIT）：依赖 `@wecom/aibot-node-sdk` 与 `@wecom/cli`，支持 `button_interaction` 模板卡片回调与防踢保护 |
| `@wecom/wecom-openclaw-cli` | npm `1.1.1` | 官方安装脚手架（ISC）：`dist/utils/qrcode.js` 扫码绑定流程对照 |

## 2. 飞书发现

- **鉴权与应用注册**
  - `larksuite/cli` 通过自建应用加用户 device flow 授权，macOS 下 token 存于 Keychain 并按 `appId` + `userOpenId` 读取（`larksuite/cli` `internal/keychain/keychain_darwin.go`、`cmd/profile/list.go:100`）。
  - `openclaw-lark` 采用自建应用（`app_id`/`app_secret`）加用户 device flow（`src/core/device-flow.ts`），用户 token 在 macOS 存 Keychain、Linux/Windows 存 AES-GCM 加密文件（`src/core/token-store.ts:11-13`），owner-only 操作默认 fail-close（`src/core/owner-policy.ts`）。
  - `cc-connect`（`cmd/cc-connect/feishu.go:33-66,651`）与 `AstrBot`（`app_registration.py:9-46`）调用 `POST accounts.feishu.cn/oauth/v1/app/registration` 设备码流程创建应用，轮询返回 `client_id`、`client_secret` 以及创建者的 `user_info.open_id`。
- **入站事件（WebSocket 长连接）**
  - `larksuite/cli` 的 `lark-cli event consume <EventKey> --as bot` 通过后台 bus daemon 建立 WebSocket 长连接并输出 NDJSON，支持 `im.message.receive_v1`，按 `event_id` 去重（`cmd/event/consume.go:46-80`、`internal/event/adapter/lark/websocket/feishu.go`、`internal/event/bus/bus.go:70,180`、`shortcuts/event/subscribe.go:56`）。
  - `larksuite/node-sdk` 的 `WSClient` 在 `eventDispatcher.invoke` 的 `await` 返回后才发送 ack 帧，并带自动重连与 `pingTimeout`（`ws-client/index.ts:116-192,725-745`），因此事件处理器必须快速入队后返回。
  - `openclaw-lark` 仅实现 WebSocket 入站（`src/channel/monitor.ts:57-59`），处理顺序为：校验 `app_id`（`event-handlers.ts:60`）→ 丢弃 bot 自身消息 → 按 `message_id` 去重（12 小时 TTL，`src/messaging/inbound/dedup.ts`）→ 丢弃 `create_time` 超过 30 分钟的重放消息。
  - `openclaw/openclaw` 将去重表持久化到磁盘并采用 `claim → finalize` 两步（`extensions/feishu/src/dedup.ts`）；`cc-connect` 同步完成去重与过旧消息过滤后改用 goroutine 异步处理以尽快 ack，并对消息与卡片回调都做 `allow_from` 白名单检查（`platform/feishu/feishu.go:495,1126,2374-2388`）。
  - 其他客户端均以 WebSocket 为默认路径并做内存去重：`nanobot` 用 `OrderedDict` 按 `message_id` 去重（`nanobot/channels/feishu/runtime.py:1017-1207`）、`AstrBot` 按 `event_id` 带时间戳去重（`astrbot/core/platform/sources/lark/lark_adapter.py:96-118,536-543`）、`chatgpt-on-wechat` 用约 7.1 小时 `ExpiredDict`（`channel/feishu/feishu_channel.py:290,304`）。
  - 官方搜索摘要显示长连接仅支持企业自建应用、需在 3 秒内处理否则重推、每应用最多 50 个连接且多客户端按集群模式随机投递（原文未核实）。
- **出站消息与 `uuid` 幂等**
  - `POST /open-apis/im/v1/messages`（含 reply）支持 `uuid` 字段（`larksuite/node-sdk` `code-gen/projects/im.ts:604,922,1097`）；`lark-cli im +messages-send` 与 `+messages-reply` 已提供 `--idempotency-key`（≤50 字符）并映射到请求体 `uuid`（`larksuite/cli` `shortcuts/im/im_messages_send.go:34,93-94,249-250`）。
  - `openclaw-lark`（`src/tools/oapi/im/message.ts:58`）与 `cc-connect`（`platform/feishu/feishu.go:5087`）均记录 `uuid` 语义为相同 `uuid` 在 1 小时内至多成功发送一条（官方原文未核实）。
  - `cc-connect` 同一次逻辑发送的所有重试复用同一个 `uuid`，并明确将 `code 2200`（internal error）判为可能已送达（`ErrMaybeDelivered`）而不重发（`platform/feishu/feishu.go:5103-5125`）。反例：`openclaw/openclaw` 普通消息（`extensions/feishu/src/message-send.ts:21`）与 `LangBot`（`src/langbot/pkg/platform/adapters/lark/interaction.py:336,409`）每次调用重新生成随机 UUID，导致重试失去去重效果；`openclaw/openclaw` 流式卡片则使用了确定性 `c_${cardId}_${sequence}`（`src/streaming-card.ts:338,362,449`）。
- **Doc / Drive 写入与幂等**
  - `lark-cli docs +create` 调用 `POST /open-apis/docs_ai/v1/documents`（请求体含 `format`、`content`、`extra_param:{"open_create_async":true}`、`parent_token|parent_position`），返回 `task_id` 后轮询 `GET /open-apis/docs_ai/v1/async_tasks/<id>` 最多 10 分钟；无任何客户端幂等键，源码明确注释超时或取消时返回带类型错误而不重复写入、也不暴露任务恢复，仅保留 `log_id`（`larksuite/cli` `shortcuts/doc/docs_create_v2.go:25-26,88-152`、`docs_create_async.go:22,51-68`）。`docs_ai` 接口本身的幂等语义未核实。
  - `lark-cli docs +create` 在 `v1.0.101` 已支持 `--parent-token <folder|wiki node>` 与 `--parent-position my_library`（`shortcuts/doc/docs_create_v2.go:25-26,147-152`）。
  - `lark-cli drive +upload` 在 `v1.0.101` 小文件走 `upload_all`、超 20 MB 走分片上传，支持 `--folder-token`、`--wiki-token`、`--name`、`--file-token` 原地覆盖（`drive_upload.go:28-31,108-118`）；请求体无幂等键（`larksuite/node-sdk` `code-gen/projects/drive.ts:785-915`，全文件 `client_token` 出现 0 次）。
  - OpenAPI 层面：`POST docx/v1/documents` 仅接受 `folder_token` 与 `title`，无 `client_token`（`larksuite/node-sdk` `code-gen/projects/docx.ts:157`；`lark-openapi-mcp` `src/mcp-tool/tools/zh/gen-tools/zod/docx_v1.ts:17313-17326`）；但 `docx` 块级写入（`blocks/:block_id/children`、`descendant`、`batch_update`、`batch_delete`）支持 `document_revision_id` 与 `client_token`（`docx_v1.ts:6714-6778,11854-11915`）。`drive` 上传与 `import_tasks` 均无幂等键。
  - `GET /open-apis/drive/v1/files` 支持 `folder_token`、`order_by=CreatedTime|EditedTime`、`direction`（`larksuite/node-sdk` `code-gen/projects/drive.ts:335-345`），且 `lark-cli api <METHOD> <path>` 可直接发起任意接口调用（`larksuite/cli` `cmd/api/api.go:74-104`）。
- **多 profile 与用户槽位**
  - `larksuite/cli` 支持全局 `--profile`、环境变量 `LARKSUITE_CLI_PROFILE` 与配置目录隔离 `LARKSUITE_CLI_CONFIG_DIR`（`cmd/global_flags.go:24-38`、`cmd/root.go:75`）。
  - 一个 profile 对应一个应用且仅保存一个用户：`auth login` 直接将 `app.Users` 替换为单元素切片（`cmd/auth/login.go:658-666`），运行时取 `Users[0]`（`internal/core/config.go:342-344`）。
  - `lark-cli whoami` 输出 `identity`、`onBehalfOf.openId` 与 `tokenStatus`（`cmd/whoami/whoami.go:26-45`），可用于断言当前账户。

## 3. 钉钉发现

- **鉴权、应用注册与管理员审批**
  - `dws` 支持设备流或浏览器 OAuth，凭据存 Keychain 或 file-DEK；组织未开启 CLI 时支持用户在客户端点“立即申请”触发管理员审批卡片，或由管理员在 `open-dev.dingtalk.com` 的「CLI 访问管理」直接开通；亦提供 `--client-id/--client-secret` 自建应用模式（`dingtalk-workspace-cli` `README_zh.md:239-284,618-626`）。
  - `dingtalk-openclaw-connector`（`src/device-auth.ts:58-105`、`src/device-auth-config.ts`，source=`DING_DWS_CLAW`）、`soimy/openclaw-channel-dingtalk`（`src/platform/device-registration.ts`，source=`openClaw`）及 `AstrBot`（`astrbot/core/platform/sources/dingtalk/app_registration.py:8-115`，source=`DING_DWS_CLAW`）均调用 `oapi.dingtalk.com/app/registration/{init,begin,poll}` 扫码一键建机器人获取 `clientId`/`clientSecret`。该流程的管理员审批要求及第三方能否使用他人 `source` 值均未核实。
- **入站事件（Stream SDK、个人事件总线、ack 与去重）**
  - 企业内部应用 Stream 走 `POST https://api.dingtalk.com/v1.0/gateway/connections/open` WebSocket，无需公网 IP；机器人消息 topic 为 `/v1.0/im/bot/messages/get`，卡片回调 topic 为 `/v1.0/card/instances/callback`（`dingtalk-stream-sdk-nodejs` `src/constants.ts:1,6,9`）。
  - Stream SDK 通过 `socketCallBackResponse(messageId)` 回 ack，遇到 in-flight 重复或容量满时故意不 ack 等待重投（`dingtalk-stream-sdk-nodejs` `src/client.ts:212-260,804`）。
  - `dingtalk-openclaw-connector` 记录协议层 `headers.messageId` 与业务层 `data.msgId` 双 ID 并加 `accountId` 前缀去重（`src/core/connection.ts:595-660`、`src/utils/utils-legacy.ts:230-290`）：重投时协议层 `headers.messageId` 会变，业务层 `data.msgId` 不变，服务端未收到业务回复约 60 秒后重投。`soimy` 使用 `robotKey:msgId`（`src/gateway/channel-gateway.ts:452-480`），`cc-connect` 按 `msgId` 做 60 秒 TTL 去重（`core/dedup.go:13`、`dingtalk.go:275`）；上述开源实现均将去重表放在内存中。
  - 发送方身份取自 `senderStaffId || senderId`（`dingtalk-stream-sdk-python` `dingtalk_stream/chatbot.py:195-297`；`dingtalk-openclaw-connector` `message-handler.ts:952`；`soimy` `inbound-handler.ts:693`；`cc-connect` `dingtalk.go:288`；`nanobot` `nanobot/channels/dingtalk/runtime.py:84`）。
  - `dws` 另提供基于用户身份的个人事件总线，无需 AppKey/AppSecret：支持 `user_im_message_receive_o2o`（需 `--user` 或 `--open-dingtalk-id`）等事件（标为 Public / Enabled，`internal/event/personal/registry.go:43-58,162-215`），底层走 Go Stream SDK 的 PortalTicket 模式（`internal/event/source/dingtalk.go`），按 `event_id` 做容量 8192 的 LRU 去重（`internal/event/dedup/lru.go`），仅对可重试错误按 1–30 秒退避（`docs/event-subprocess-contract.md:205-210`）。
  - `dws dev connect` 可将企业机器人接到本地 agent 并带 `--allowed-users`、`--allowed-groups` 与审批卡片（`README_zh.md:755-760`、`connect_approval_card.go:30-37`）；`dws dev runner connect` 属 `1.0.73-beta.1` 且仅限 eligible users（`docs/local-runner.md`）。
- **出站消息、`sessionWebhook` 与幂等**
  - 机器人回复优先走 `sessionWebhook`，并在过期时间 `sessionWebhookExpiredTime` 前预留 30 秒余量；过期后回退到 `/v1.0/robot/oToMessages/batchSend`（单聊）或 `/v1.0/robot/groupMessages/send`（群聊）（`soimy` `src/messaging/reply-session-webhook.ts:2-7`、`src/messaging/send-service.ts:373`；`dingtalk-openclaw-connector` `src/services/messaging.ts:262-386`；`cc-connect` `dingtalk.go:885,977,1326-1330`）。`batchSend` 与 `groupMessages/send` 均无客户端幂等字段。
  - AI 卡片通过 `/v1.0/card/instances`、`/deliver`、`/createAndDeliver` 携带 `outTrackId` 与 `/v1.0/card/streaming` 更新（`dingtalk-stream-sdk-python` `card_replier.py:93-508`；`cc-connect` `platform/dingtalk/card.go:397`）；`outTrackId` 服务端去重语义未核实。
  - `dws chat +messages-send` 的 `--idempotency-key`（别名 `--uuid`）原样透传为 `send_personal_message` 的 `uuid`（`dingtalk-workspace-cli` `internal/helpers/chat.go:4321,4495,6035`）；服务端是否按 `uuid` 实际去重未核实。
  - 工作通知 `asyncsend_v2` 的每日去重与 500 条/人/日上限仅来自公开搜索摘要，未核实。
- **Doc / Drive 写入与幂等**
  - `dws doc +create` 声明为 `Idempotency:"unknown"`，调用 MCP `create_document`，支持 `--folder` 与 `--workspace`（`v1.0.72` 已有），无 `request-id` 或 `client-token`；失败时返回 `docUnknownWriteError`、`doc_create_missing_node_id`（提示不要直接重试）或 `doc_create_chunk_commit_unknown`（`internal/shortcut/doc/content_shortcuts.go:61-180`）。
  - `dws doc +list --folder <nodeId>`（`v1.0.72` 已有）调用 MCP `list_nodes` 列出直接子节点，支持分页，声明为 `Idempotency:"idempotent"`（`internal/shortcut/doc/doc.go:233-300`）。
  - `dws drive +upload` 声明为 `Idempotency:"unknown"`，走 `get_upload_info → OSS PUT → commit_upload` 再回读；仅显式 `--node` 才覆盖，`--folder` 与 `--node` 互斥（`catalog_operations.go:445-540`）。不带 `--node` 时疑似走默认重命名策略（`internal/helpers/drive_push.go:707-712` 推断，未核实）；钉盘 OpenAPI `commitFile` 的 `option.conflictStrategy`（搜索摘要，未核实）未被 `dws` 暴露。
  - `dws drive push --local-folder <abs> --remote-folder <dentryUuid> --if-exists skip|smart|overwrite`（`v1.0.72` 已有）按相对路径做只增不删的文件级镜像，需 `--yes`，部分失败时退出码非零（`internal/helpers/drive.go:4376-4400`）。
  - 机器人插件侧：`dingtalk-openclaw-connector` 调 `POST /v1.0/doc/spaces/{spaceId}/docs` 加 `blocks/root/children` 追加，无幂等与恢复（`src/docs.ts:180-215`）；`soimy` 用 `GET /v1.0/doc/spaces/{spaceId}/dentries?parentDentryId=` 列目录（`src/gateway/docs-service.ts:97-190`）。
  - `dws` 仅在 EC/Context 写操作（`CHANGELOG 1.0.72`）有显式幂等键；`v1.0.73-beta.2` 仍未为 `doc`/`drive` 添加幂等键。

## 4. 飞书与钉钉关键能力对比

| 维度 | 飞书（`@larksuite/cli@1.0.101` + OpenAPI） | 钉钉（`dingtalk-workspace-cli@1.0.72` + Stream/OpenAPI） |
| --- | --- | --- |
| 鉴权模式 | 自建应用（`config init --new`）+ 用户 device flow；macOS Keychain 存 token | 用户 device/浏览器 OAuth（`dws auth login`）；亦支持企业内部应用 `clientId/clientSecret` |
| 无公网入站 | WebSocket 长连接（`lark-cli event consume --as bot` / `WSClient`），需自建应用 | 个人事件总线（`dws event consume user_im_message_receive_o2o`，用户身份无需应用）或企业机器人 Stream |
| 出站消息幂等 | `im +messages-send --idempotency-key`（≤50 字符）→ `uuid`，1 小时去重（原文未核实） | `chat +messages-send --idempotency-key` → `uuid`（服务端去重未核实）；机器人 `batchSend` 无幂等键 |
| 文档/云盘首次创建幂等 | 无（`docs_ai` 异步任务、`docx/v1/documents`、`drive` 均无客户端幂等键；仅 `docx` 块操作有 `client_token`） | 无（`doc +create`、`drive +upload` 均标 `Idempotency:"unknown"`，无客户端幂等键） |
| 精确回读入口（已固定版本） | `--parent-token` / `--folder-token` + `lark-cli api GET /open-apis/drive/v1/files`（按 `folder_token` 列子节点） | `doc +create --folder` + `dws doc +list --folder <nodeId> --page-all`；`drive +upload --folder` + `drive +list`（备选 `drive push --if-exists skip`） |
| 管理员介入 | 创建自建应用与发布/开通事件权限时可能涉及企业租户审核（未核实） | 组织须一次性开启 CLI 访问（`needs_admin` → 审批卡片或「CLI 访问管理」）；企业机器人额外需建应用与权限审批 |

## 5. 对我们方案的影响

### D1 · 写入恢复与 `#3172` 重开条件（`#3166`、`#3172`、`#3161`）

- **结论**：
  - 保留 S4 既有裁定：**HostStore 维持 schema 18、Bridge 版本不变**。
  - 两家均无客户端幂等键，且调研范围内没有任何开源项目或官方 OpenAPI 为首次建文档/上传提供幂等，但两家**已固定版本**均已支持指定父文件夹与精确列举直接子节点。
  - 候选恢复方案改为：**Host 专属文件夹 + 名称中的 Host 尝试标记 + 子节点列表精确比对**，并配合**两段式创建**（先仅用带尝试标记的名称创建空文档 → 提交含 remote ID 的回执 → 再 overwrite 写入内容，把不确定窗口收窄到空文档创建）。
  - 这是在固定父节点下对确定 token 做精确相等匹配，**不是**按标题搜索，不违反“禁止按标题认领”的原则：命中 1 个则补写回执；命中 0 个仅在实测证明列表可见一致性后才允许重试一次；命中多于 1 个则停在待核对。
  - 发出请求前记录尝试并按账户保存 Host 专属文件夹 ID，正好落在 `#3172` schema 19 `deliveries` 预留的 trusted adapter reconcile 位置。因此重新打开 `#3172` 的条件从“等待上游 CLI 增加幂等键”调整为“**两家真实账号证明文件夹列表回读可行**”，通过后再按原门禁评估迁移与人工重试兜底。
  - 钉钉云盘的 `drive push --if-exists skip`（暂存文件名带尝试标记）仅作备选记录，不选用（需 `--yes` 并解析汇总输出）。
- **依据**：`larksuite/cli@ed12508` `docs_create_v2.go:25-26`、`docs_create_async.go:51-55`、`drive_upload.go:28-31`、`api.go:74-104`；`larksuite/node-sdk@4f69725` `drive.ts:335-345`；`dingtalk-workspace-cli@v1.0.72` `content_shortcuts.go:61-180`、`doc.go:233-300`、`drive.go:4376-4400`。
- **风险与待验证项**：新建后文件夹列表的最终一致性延迟未核实；用户手工改名或移出 Host 专属文件夹会破坏匹配；提交回执后能否安全改名去掉尝试标记未核实（若不可行需保留短标记如 `· a1b2c3`）；飞书 `--as user` 配合 `--parent-token` 建文档需真机确认。

### D2 · 飞书账户切换竞争（`#3166`）

- **结论**：不新增防护代码。`larksuite/cli` 虽然同一 profile 只有一个用户槽位且 `auth login` 会覆盖旧用户（`cmd/auth/login.go:658-666`），但桌面 Host 已按连接器隔离配置目录（`examples/desktop-bot-app/src/host/cli-connectors/cli.ts:80-83` 设置 `LARKSUITE_CLI_CONFIG_DIR` 与 `DWS_CONFIG_DIR`），且 `login` 与 `save` 串行于同一 `#queue`、登录期间 `#account` 会直接拒绝写入（`examples/desktop-bot-app/src/host/cli-connectors/service.ts`）。`2026-12-13-3166-s3-s4-evidence.md` §3 提到的“Feishu account binding”窗口仅在外部进程并发改写 Host 私有配置目录时才会发生，属推测性风险。
- **依据**：`larksuite/cli@ed12508` `cmd/auth/login.go:658-666`、`cmd/whoami/whoami.go:26-45`；本仓 `cli.ts:80-83`、`service.ts`。
- **风险与待验证项**：需在真机实测确认 macOS Keychain 条目（按 `appId`+`openId` 存取）不会跨 `LARKSUITE_CLI_CONFIG_DIR` 互相覆盖，并验证可用 `lark-cli whoami` 的 `onBehalfOf.openId` 核对账户。

### D3 · 手机推送通知（`#3062`、`ADR-0069 D7`）

- **结论**：
  - 参照 `docs/host-im-adapter.md` R3，后续实现中为两家 `sendToSelf` 统一传入由通知 ID 哈希截断（≤50 字符）生成的稳定 `--idempotency-key`：飞书映射为 `uuid`（1 小时去重），钉钉透传为 `send_personal_message` 的 `uuid`（服务端去重未核实）。因 D7 本身不自动重试，本次不写代码，记为后续低成本硬化项。
  - 飞书返回 `code 2200` 或超时一律按“可能已送达”处理、不重发，与 D7 一致。
  - 继续沿用 `#3062` 已有评论的 P3 约束：外送通知文字不得包含 Bot 写入的线程标题。
- **依据**：`larksuite/cli@ed12508` `shortcuts/im/im_messages_send.go:34,93-94`；`cc-connect@362fe1a` `platform/feishu/feishu.go:5103-5125`；`dingtalk-workspace-cli@v1.0.72` `internal/helpers/chat.go:4321,4495,6035`。
- **风险与待验证项**：owner 2026-12-14 决定：企业机器人随重构引入，见 [#3223](https://github.com/aimpact-inc/byok-sdk/issues/3223)；钉钉自发消息是否提醒仍列入实测，但已不再是前提。

### D4 · 通过飞书/钉钉聊天入站远程控制（`#3062`、`#3223`）

- **结论**：IM 入站（1:1 指令与审批）纳入 [#3223](https://github.com/aimpact-inc/byok-sdk/issues/3223) 的 B 阶段，A 阶段推送有真机证据后进入；技术基线同下。
- **未来若启动的技术基线**：
  - 飞书走 `lark-cli event consume im.message.receive_v1 --as bot`（WebSocket，需自建应用，同应用仅允许单消费者，事件须在 3 秒内 ack）。
  - 钉钉优先走 `dws event consume user_im_message_receive_o2o`（用户身份，无需应用），企业机器人 Stream 作为后备。
  - 严格遵守 `docs/host-im-adapter.md` R1–R7 与开源共识：按飞书 `message_id` 或钉钉 `data.msgId` **持久化**去重（钉钉重投时 `headers.messageId` 会变）；先入队并 ack 再异步执行；丢弃超过 30 分钟的旧消息；仅接受已绑定 owner（`open_id` / `senderStaffId`）的 1:1（`p2p`）消息。
  - 禁止复用其他厂商的钉钉设备注册 `source` 值（如 `DING_DWS_CLAW`、`openClaw`）。
- **依据**：`openclaw-lark@dde0be3` `event-handlers.ts:60`、`dedup.ts`；`openclaw/openclaw@bacc332c1` `dedup.ts`；`dingtalk-openclaw-connector@88df00e` `connection.ts:595-660`；`dws` `internal/event/personal/registry.go:43-58`。

### D5 · 接入门槛与 CLI 版本固定（`#3062`、`#3166`）

- **结论**：
  - 钉钉 `needs_admin` 提示文案记为后续 UI 改进项，补充管理员入口路径：`open-dev.dingtalk.com`「CLI 访问管理」（与客户端“立即申请 → 管理员审批卡片”并列）。
  - `examples/desktop-bot-app/src/host/cli-connectors/pins.json` 保持不动：`@larksuite/cli@1.0.101` 仍是最新正式版；`dingtalk-workspace-cli@1.0.73-beta.2` 未给 `doc`/`drive` 新增幂等键。
- **依据**：`dingtalk-workspace-cli` `README_zh.md:239-266`；`larksuite/cli` release tag。

## 6. 真实账号验证清单增补

本节作为 [`2026-12-13-3166-s3-s4-evidence.md`](2026-12-13-3166-s3-s4-evidence.md#7-live-account-verification-checklist--rollback) §7 的增补项，执行时每一步须记录飞书 `log_id` 或钉钉错误码：

1. **文件夹放置与列表可见延迟**：
   - 飞书：确认 `--as user` 搭配 `--parent-token <folder_token>` 创建文档及 `--folder-token` 上传文件可用，并在创建完成后立即调用 `lark-cli api GET /open-apis/drive/v1/files`（`folder_token`、`order_by=CreatedTime`、`direction=DESC`），记录可见延迟。
   - 钉钉：确认 `dws doc +create --folder <nodeId>` 后立即调用 `dws doc +list --folder <nodeId> --page-all`（及 `drive +upload --folder` 后 `drive +list`），记录可见延迟。
2. **改名与移动后的匹配边界**：将 Host 专属文件夹内带尝试标记的文档手工改名或移出目录，确认列表回读行为与预期（未命中或需人工核对）一致，不误匹配其他文档。
3. **回执提交后改名可行性**：测试创建空文档拿到 remote ID 并提交本地回执后，能否通过 CLI/API 改名去掉尝试标记；若不支持，确认保留短标记的可接受性。
4. **出站消息幂等键实测**：两家分别使用相同 `--idempotency-key` 发送两次相同消息，确认目标会话只收到一条。
5. **钉钉自发消息手机端提醒**：实测 `dws chat +messages-send --as user --user <user_id>` 发给自己时，钉钉手机端是否弹出推送通知。
6. **配置目录隔离与 Keychain 边界**：在两个独立的 `LARKSUITE_CLI_CONFIG_DIR` 下分别登录不同飞书账号，确认 macOS Keychain 条目不跨目录串号，并核对 `lark-cli whoami` 返回的 `onBehalfOf.openId`。
7. **企业微信官方扫码、`source` 与按钮卡片实测**：实测 `wecom-cli auth init --noninteractive --no-browser` 及 `work.weixin.qq.com/ai/qc/generate`（核对 `source` 参数是否校验白名单），验证「个人组建团队」与「免费未认证企业」扫码创建智能机器人的差异，以及 `@wecom/aibot-node-sdk` 的 `button_interaction` 审批回调。
8. **个人免费组织零审批路径与跨组织手机推送**：验证三家个人免费未认证组织下长连接机器人与推送是否零审批跑通，以及手机端处于其他组织时跨组织推送提醒是否正常弹出。
9. **组织策略受阻错误码与双引导**：核对飞书 `code 21001`、钉钉 `needs_admin`、企微成员无长连接权限的错误特征，确认触发「个人组织 / 联系管理员」双引导。

## 7. 未核实项清单

以下事项本次调研均无法从已核对源码直接证明，统一标注为**未核实**，不得作为自动重试或上线依据：

- 飞书 `POST /open-apis/docs_ai/v1/documents` 内部接口的幂等与重试语义（公开 SDK 未收录该接口）。
- 飞书 `drive/v1/files` 与钉钉 `doc +list` / `drive +list` 在首次创建后的最终一致性延迟。
- 飞书与钉钉提交回执后通过 CLI 改名去掉尝试标记的可行性。
- 飞书 `POST im/v1/messages` `uuid` 1 小时去重窗口、长连接 3 秒处理 / 50 连接限制及 5 QPS 限频数值的官方原文（目前分别来自第三方项目注释与公开搜索摘要）。
- 飞书企业租户创建自建应用及开通事件权限时的管理员审核阻碍。
- 钉钉 `send_personal_message` 服务端是否实际按 `uuid` 去重，以及 `--as user` 给自己发消息在手机端是否触发推送提醒。
- 钉钉 `drive +upload` 不带 `--node` 时的默认冲突策略，以及钉盘 OpenAPI `commitFile` `option.conflictStrategy` 的实际行为。
- 钉钉 AI 卡片 `outTrackId` 的服务端去重语义，以及工作通知 `asyncsend_v2` 的每日限额与去重规则。
- 钉钉设备流应用注册接口的管理员审批条件与第三方使用限制，以及 `dws event consume user_im_message_receive_o2o` 手机端给自己发消息是否触发事件。
- 飞书 macOS Keychain 条目在不同 `LARKSUITE_CLI_CONFIG_DIR` 之间是否共享。
- 企业微信 `work.weixin.qq.com/ai/qc/generate` 的 `source` 参数是否校验白名单（能否自定义品牌名，或须直接调用 `@wecom/cli`）。
- 企业微信「个人组建团队」与「免费未认证企业」在扫码建智能机器人上是否存在差异，以及三家手机端跨组织推送提醒行为。
- 钉钉 `oToMessages/batchSend` 的幂等语义与 `staffId` 映射（`dws` 返回的 `user_id` 是否即 `staffId`）。

## 8. Hermes Agent 参照

### 仓库、分层与许可

三个适配器均已移出 `NousResearch/hermes-agent@2843525` 核心网关：飞书位于官方插件仓 `NousResearch/hermes-official-plugins@a42a3b2`（`plugin-catalog/feishu.yaml:2-4`），属完整实现；企业微信与钉钉位于实验插件仓 `NousResearch/hermes-labs-plugins@99a5050`（`plugin-catalog/wecom.yaml`、`dingtalk.yaml:2-5`），均标为 "not supported, and likely not maintained going forward"，属部分实现。三个仓库均为 **MIT** 许可（各仓 `LICENSE:1-3`），参考或移植代码须保留版权声明。

### 共享架构（`hermes-agent` 核心）

- **适配器基类**：各平台继承 `BasePlatformAdapter`（`gateway/platforms/base.py:1755,2508-3780`），实现 `connect`、`disconnect`、`send`、`edit_message`、`send_exec_approval`、`handle_message`，通过 `ctx.register_platform()` 注册（`gateway/platforms/ADDING_A_PLATFORM.md:5-50`）。
- **重试与超时语义**：`SendResult` 携带 `retryable` / `error_kind`（`base.py:1547-1574`）；核心重试刻意跳过普通读写超时，注释说明“请求可能已到达服务端，重试会重复”（`base.py:1689-1693`）。
- **Delivery ledger**：状态为 `pending` / `attempting` / `delivered` / `failed`，模糊发送不静默重发（`gateway/delivery_ledger.py:1-10`），与我们的 `accepted`/`rejected`/`unknown` 接近。
- **凭据、配对与审批权限**：密钥明文存于 profile `.env` / `config.yaml`（`gateway/platforms/_shared.py:61`，无 OS keychain）；陌生私聊发 8 字符 1 小时一次性码并在 CLI 批准（`gateway/pairing.py:1-37`）；审批答复默认 `approvers: ["*"]` 允许任意已准入成员响应（`gateway/approval_actor.py:11-14,40-99`）。

### 三家适配器要点

- **飞书（`hermes-official-plugins` `feishu/adapter.py`，4716 行）**
  - 默认走 `lark-oapi` `ws.Client`，必须传 `extra_ua_tags=["channel"]` 否则群 `@` 事件不推送（`adapter.py:4077-4085`）；webhook 模式校验 300s 时间窗口与 timing-safe 签名但**拒绝加密 payload**（`:2864-2958`）。
  - 扫码建应用走 `/oauth/v1/app/registration`（`archetype=PersonalAgent`、`request_user_info=open_id`），返回 `app_id`/`app_secret` 与扫码者 `open_id`，随后执行 bot 探测并强制启用 WS（`:4306-4397,4517,4636`）。
  - 按 `message_id` 持久化到磁盘去重（`feishu_seen_message_ids.json`，24h TTL、2048 条，`:160-165,3719-3748`）；卡片点击 token 15 分钟去重（`:174,2518`）。
  - 每次逻辑发送生成单个 `uuid` 并在最多 3 次异常重试中复用（含超时，依赖 `uuid` 1 小时去重，`:154,3900-3904,4180-4192`）；主动推送走 `im.v1.message.create(receive_id_type=open_id)`（`:3896-3931,4538-4568`）。
  - 审批按钮校验（`cards/authz.py:20-133`）：匹配点击人三类 ID、校验回调会话等于卡片会话、会话类型缓存未命中按群聊 fail-closed、消费状态前二次校验。
- **企业微信（`hermes-labs-plugins` `wecom/`）**
  - 支持智能机器人 WebSocket（`wss://openws.work.weixin.qq.com`，`WECOM_BOT_ID`/`SECRET`，无公网 URL，`adapter.py:50,137-138`）与自建应用回调（本地 8645 端口、需公网 HTTPS 与 AES-CBC 解密，`callback_adapter.py:44-45,114-115`、`wecom_crypto.py:53-97`）；未使用群机器人 webhook。
  - 扫码建 bot 调用**未公开**控制台接口 `work.weixin.qq.com/ai/qc/generate` 与 `query_result`（`adapter.py:660-721`，源码注明可能变动）。
  - 单 bot 仅允许一条 WS 连接，第二条会踢掉第一条，因此收到 `disconnected_event` 停止重连（`:360-363,776-777`）；30s 心跳 ping **不能带 body**（`:320-331`，修 `d1076a8`）；每会话限流 30 条/分钟（24 普通 + 6 控制，`send_queue.py:1-34`）。
  - 被动回复走 `aibot_respond_msg`（带 `req_id`），主动推送走 `aibot_send_msg{chatid}` 且仅限已出现过的会话（`:609-610,636-638`）；流式尾帧 ack 超时被判作“已送达且不回退”（`streaming.py:17-32,120-125`）；无审批按钮，仅纯文本 `/approve`（`:460,618`）。
- **钉钉（`hermes-labs-plugins` `dingtalk/`）**
  - 入站走 `dingtalk-stream` `ChatbotHandler`（`adapter.py:254-266`），设备注册调 `/app/registration/{init,begin,poll}` 但硬编码 `source="openClaw"`（`dingtalk_auth.py:12-58,134`）。
  - **先回 ACK `STATUS_OK` 再 `create_task` 异步处理**，崩溃即丢消息（`adapter.py:845-863`）；内存 `msgId` 去重 1000 条 / 300s（`:233,481`）。
  - 回复仅走缓存的 `sessionWebhook`（过期前 5 分钟丢弃，`:529-532,586-593`）；**无 `oToMessages/batchSend`**，主动推送仅靠静态无签名的群机器人 webhook（`:872-903`）；无幂等键、无卡片按钮回调（`:266,551-564`）。

### Hermes 三家适配器对比

| 通道 | 传输 | 是否需要公网 | 推送到 Owner 的 API | 幂等 | 审批按钮 |
| --- | --- | --- | --- | --- | --- |
| 飞书（official） | `lark-oapi` WS（webhook 可选） | 否（WS） | `im.v1.message.create`（`receive_id_type=open_id`） | 逻辑发送复用 `uuid`（1h 窗口未核实） | 有，校验点击人（`cards/authz.py`） |
| 企业微信（labs） | 智能机器人 WS / 自建应用回调 | 否（WS）/ **是**（回调） | `aibot_send_msg{chatid}`（仅限已有会话）/ `cgi-bin/message/send` | 无（`req_id` 为回复路由） | 无（纯文本 `/approve`） |
| 钉钉（labs） | Stream WS | 否 | 无原生私聊推送（仅静态群 webhook） | 无 | 无 |

### 与 `docs/host-im-adapter.md` 的冲突（不可照搬）

- **密钥存储**：Hermes 明文写 `.env`（Feishu `:4632`、DingTalk `:926`、WeCom `:857`），冲突 R7；我们必须用 OS credential store（`@byok-sdk/keys`）或厂商 CLI 托管。
- **只发最终内容**：Hermes 默认流式（钉钉 AI Card `StreamingUpdate`、企业微信流式帧、飞书 `update`/`patch`），冲突 R4。
- **超时语义**：企业微信将尾帧 ack 超时视为已送达（`streaming.py:120-125`）；飞书对超时自动重试；冲突 R3，我们必须记 `unknown` 且不盲目重发。
- **回复与推送混用**：企业微信被动回复失败时回退主动推送（`adapter.py:629-635`）；钉钉主动推向静态群 webhook；冲突 R1。
- **主体与准入**：Hermes 允许空 allowlist 进入多人配对、默认 `approvers: ["*"]`、支持群聊与 `allow_bots`；冲突 R2 / R5 / R6（我们仅认 Owner、群与 bot 消息只审计、审批只认按钮回调）。
- **先 ACK 后处理与注册未探测**：Hermes 在入站持久化前先回 ACK 会导致崩溃丢消息；钉钉与企业微信扫码保存凭据未做真实探测（冲突 R7 的 `unverified` 门禁）。

### 可直接借鉴的工程加固

- 长连接端点 POST 超时 + supervisor 5→60s 退避重建连接（Hermes `84b5147`）与每 IP 4s failover（`ff8590a`）。
- 钉钉阻塞式 `open_connection` 移出事件循环（`b40eef9`）、懒加载 SDK 后重绑 handler（`9ad1ec1`）。
- 连续 5 次同类错误触发熔断（300s 冷却）叠加 SDK 日志限流，避免数百 MB 日志风暴（`42e3066` / `43f7a40`，`dingtalk/adapter.py:95-131,300-341`）。
- 飞书 `uuid` 必须按单次逻辑发送固定（避免 `36329fc` 每次重试换新 `uuid` 导致重复，也避免 `afd6af7` 按正文哈希误吞相同合法回复）。
- 飞书磁盘持久化 `message_id` 去重（24h）与 `cards/authz.py` 点击人二次校验、会话一致性校验及点击 token 去重。

### 2026-12-14 补正：腾讯企业微信官方开源栈与个人免费组织路径

上述 Hermes 章节中“企业微信扫码接口未公开”“企业微信无审批按钮”两条限制仅源于 `hermes-labs-plugins` 停更，经补查腾讯企业微信团队官方开源包（2026-12-14 发版）确认如下：

- **官方扫码授权与凭据探测**：`@wecom/cli@1.3.6`（`WecomTeam/wecom-cli@53445ac`，MIT）的 `wecom-cli auth init --noninteractive --no-browser`（可选 `--output-qrcode <PATH>`）官方默认即扫码绑定智能机器人，调用 `work.weixin.qq.com/ai/qc/generate?source=wecom_cli_external` → `query_result` 获取 `{botid, secret}`，随后通过 `fetch_auth` 完成真实凭证校验再以系统 keyring + AES-256-GCM 写入 `WECOM_CLI_CONFIG_DIR`（`crates/wecom-cli/src/auth/qrcode.rs:13-16`、`src/cmd/auth.rs:33-52,115-227`）。另提供非 TTY 隐藏参数 `--bot-id`/`--secret`，便于 Host 统一存 `@byok-sdk/keys` 后按需复用 `wecom-cli` 业务能力（消息、在线文档、微盘等）。
- **官方长连接 SDK 与按钮审批卡片**：`@wecom/aibot-node-sdk@1.0.7`（MIT）与 `@wecom/wecom-openclaw-plugin@2026.12.14`（MIT）基于 `wss://openws.work.weixin.qq.com` 原生支持 `button_interaction` 模板卡片及 `aibot_event_callback`（`template_card_event`，含 `event_key`/`task_id`），并内置收到 `event.disconnected_event` 后抑制自动重连的防踢逻辑（`dist/src/const.js:140-144`、`dist/src/monitor.js:748-750,851-862`）。
- **免公网 IP 白名单与个人免费组织双引导**：三家均采用出站长连接，均无需公网 IP 白名单，真正门槛在于组织管理员权限（飞书租户审核/`code 21001`、钉钉 CLI/应用审批、企微「智能机器人 → 权限管理」长连接成员白名单）。三家均支持个人免营业执照免费创建组织并自动成为超级管理员，可用于纯个人手机推送与远程指挥；仅当用户需要写入公司文档库时才须联系所在组织管理员开通。因此授权受阻统一呈现「创建个人免费组织自用 / 联系当前组织管理员开通」双引导（Owner 2026-12-14 批准）。
