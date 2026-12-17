---
schemaVersion: archcontext.adr/v1
title: 桌面应用从 cc-switch 与 Magpie 一次性导入 AI 服务商：密钥只在 custody 子进程里读和存
decidedAt: 2026-12-11
appliesTo:
  - capability.desktop.desktop-bot-app
---

# ADR-0071：从 cc-switch 与 Magpie 一次性导入 AI 服务商

> **来源**：Owner 2026-12-11 参考 Mira 设置页「Other ways」提出「多一个 import from cc-switch / Magpie」。方案经 Owner 认可后实施，PR 见本 ADR 所在提交。
> **承接**：[ADR-052](./ADR-0052-desktop-native-ui-nsh-mixed.md) D2 的进程隔离与凭据方案 A：密钥只经过 renderer → main → custody 子进程，Host 从不持有密钥。

## 1. 背景

不少用户已经在别的工具里配好了模型服务商：
- **cc-switch** 把 Claude Code、Codex 等 AI 的服务商存在 `~/.cc-switch/cc-switch.db` 的 `providers` 表里。每行的 `settings_config` 是 JSON，地址、模型和密钥放在一起：Claude Code 行在 `env.ANTHROPIC_BASE_URL`、`env.ANTHROPIC_AUTH_TOKEN`（或 `ANTHROPIC_API_KEY`）、`env.ANTHROPIC_MODEL`；Codex 行在 `auth.OPENAI_API_KEY` 和 TOML 字符串 `config` 的 `base_url`、`model`。
- **Magpie** 在本机跑模型网关：端口读 `~/.config/magpie/settings.json` 的 `port`（缺省 3425），`GET /api/hello` 认出是 Magpie，`GET /v1/models` 列出用户开启的模型。本机调用不需要密钥。

在应用里重新手填一遍，对普通人既麻烦又容易填错。

## 2. 决定

### D1. 一次性导入，不跟随

导入把当时的设置复制成我们自己的 provider profile，之后两边各管各的。不做 Mira 的「Follow cc-switch」（在 cc-switch 切换、这边默认模型跟着变）：那会让默认 AI 有两个写入方，互相覆盖。也不做「复制到另一台电脑」，因为它要把密钥导出到文件。

### D2. cc-switch 的密钥只在 custody 子进程里读，只发往原来的服务器

- 新增 main 方法 `keys.sources`：byok-shell 起一个 custody 子进程执行 `{ op: 'sources' }`，子进程以只读方式打开 cc-switch 数据库，只返回不含密钥的行：名字、地址、模型、`hasKey`、是否当前启用。
- `keys.submit` 新增 change `{ op: 'import', configuration, source: { app, id } }`。renderer 只给出 cc-switch 的 app 与 id；custody 子进程按 id 再读一次密钥，直接交给 `ProviderRegistry.configure`。
- custody 只在 `configuration.base_url` 的主机名与 cc-switch 里这个服务商的地址主机名相同时才保存，否则以 `import_host_mismatch` 拒绝。
- **保护的不变量**：密钥不出现在 renderer、Host、Bridge 载荷与日志里；导入的密钥不会被发给用户没发过的服务器。
- **下游怎么在约束内做同样的事**：要加别的导入来源（例如另一个切换工具），就在 custody 子进程里加一个读取器。它对外只返回不含密钥的行，导入时按 id 重读密钥，并做同样的主机名核对。不要在 Host 或 renderer 里打开含密钥的文件。

### D3. Magpie 由 Host 探测，按 `auth_mode: 'none'` 保存

Magpie 在本机不收密钥，所以 Host 直接探测：renderer 方法 `keys.magpie` 返回 `running`（地址、版本、聊天模型列表）、`not_running` 或 `not_installed`。用户勾选的每个模型存成一个 `custom`、`openai_compatible`、`auth_mode: 'none'` 的 profile，地址是 `http://127.0.0.1:<port>/v1`。模型调用不带密钥，Magpie 按 User-Agent 记用量。

### D4. 换算成 profile 的规则

renderer 用 `@byok-sdk/keys/model-route` 换算，规则和手填表单一致（`src/keys/import.ts`）：
- 服务商地址的主机名与目录里某个 vendor 相同时，用那个 vendor 和它自己的地址（例如 `api.z.ai` → `zai`，`api.deepseek.com` → `deepseek`），模型取目录里同名（忽略大小写）的条目。
- 其他地址存成 `custom`：Claude Code 的服务商走 `anthropic` 适配器，Codex 的走 `openai_compatible`。模型目录里没有的模型，用来源给出的上下文与输出上限，没有就用 128K / 16K，并按最朴素的 OpenAI 协议设 `compat`。
- AI 自己的登录（Claude Official、OpenAI Official）不导入，没有密钥或没写模型的也不导入，列表里都写明原因。已有同主机、同模型的 profile 显示为「已添加」。
- 新 profile 不抢默认；只有在原来没有默认 AI 时，第一个导入的才设为默认。

## 3. 不做

- 跟随 cc-switch 切换（D1）。
- 导出或在设备间复制密钥（D1）。
- Gemini 等其他 AI 的 cc-switch 服务商：我们的 profile 只有 Anthropic 与 OpenAI 兼容两种适配器。
