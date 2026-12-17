---
schemaVersion: archcontext.adr/v1
title: Desktop Feishu and DingTalk connectors through vendor CLIs
decidedAt: 2026-12-11
appliesTo:
  - capability.desktop.desktop-bot-app
---

# ADR-0077 · Desktop Feishu and DingTalk connectors through vendor CLIs

The owner approved native CLI sign-in for Feishu and DingTalk in [#3062](https://github.com/aimpact-inc/byok-sdk/issues/3062). This applies the tool-auth rule in [ADR-0058 D5](./ADR-0058-external-effect-tools.md). The vendor CLI manages its own configuration, credentials, refresh and revocation. The Host uses separate CLI configuration directories per connector and keeps account identifiers and remote artifact receipts in its store. Authentication pushes use the same envelope as `watch.auth` and add a step. Starting and challenge events include the mode. Challenges carry the HTTPS approval link and the user-facing code when available. The device polling code, CLI output and local paths stay on the Host.

## Installation

**Composition boundary, 2026-12-12 · [ADR-0088](ADR-0088-sdk-capability-extensions.md).** The Host exposes operations such as saving a document. The [vendor adapter](../../examples/desktop-bot-app/src/host/cli-connectors/vendors.ts) owns the mapping to commands, account selection and response parsing. A downstream can implement the same operation with another vendor while retaining Host authorization and receipts. An owner button and an authorized automatic save can share the operation without exposing a general command runner to the Bot.

The Host provisions the exact pins from `src/host/cli-connectors/pins.json` on first Connect using Node's `npm install --global --prefix <host-tool-prefix> <package>@<version>`. It invokes the installed native binary directly so cancel can stop the process that polls or writes login state. DingTalk is installed with `DWS_NO_SKILLS=1` to keep the vendor installer from modifying external Agent skill directories. The Host installs its own usage notes covering read-only use, owner approval for mutations, and sign-in/out from Settings. The notes are available for the later Bot tool integration. Cloudflare can adopt the shared provisioning and process module in a later change.

The command contracts were checked against the npm tarball READMEs, CLI help and pinned vendor source for [`@larksuite/cli@1.0.101`](https://github.com/larksuite/cli/tree/v1.0.101) and [`dingtalk-workspace-cli@1.0.72`](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/tree/v1.0.72).

## Feishu

| Operation | Command and output |
| --- | --- |
| Create the app | `lark-cli config init --new --brand feishu --lang en` skips the terminal brand chooser. Stderr prints an HTTPS `/page/cli?user_code=…` link on its own line before the process polls. Success writes `{appId, appSecret: "****", brand}` to stdout. Only an unconfigured CLI enters `create_app`. |
| Start authorization | `lark-cli auth login --recommend --no-wait --json` returns `{verification_url, device_code, expires_in, hint}`. Host forwards the URL unchanged and exposes the public `user_code` when embedded in it. |
| Resume authorization | `lark-cli auth login --device-code <device_code> --json` blocks while it polls and writes the login after approval. Both of these calls use step `authorize`. |
| Observe or end the login | `lark-cli auth status --json` reads `appId` and `identities.user.{available,status,openId}`. An unconfigured home returns `error.subtype = "not_configured"`. `lark-cli auth logout --json` revokes/removes the user credential and reports `{ok, loggedOut}`. App registration remains available for the next Connect. |
| Create or replace a report | `lark-cli docs +create --title <title> --as user --doc-format markdown --content -` reads stdin and returns `{ok,data:{document:{document_id,url}}}`. Repeat saves use `lark-cli docs +update --doc <document_id> --command overwrite --as user --doc-format markdown --content -`. |
| Upload or replace HTML/PDF | `lark-cli drive +upload --as user --file <staged-file> --name <name>` returns `{ok,data:{file_token,url?}}`. Repeat saves pass `--file-token <file_token>` to overwrite in place. |
| Send to the owner | `lark-cli im +messages-send --as bot --user-id <open_id> --text -` sends plain text from the self-built app to the signed-in user's `openId` from auth status. Success exposes `data.message_id`. The app needs bot messaging capability and visibility to that user. |

## DingTalk

| Operation | Command and output |
| --- | --- |
| Start and poll | `dws auth login --device --no-browser --format json` prints the one-time code and the complete HTTPS link to stderr, then polls in the same process. `dws auth login --format json` opens the browser and prints a link for the desktop loopback flow. Stdout reports `{success,corp_id?,user_id?}` after approval. The Host fixes the CLI locale to Chinese for the published stderr labels. |
| Await administrator | The CLI reports the organization access denial on stderr. The Host publishes `needs_admin` during a native browser application flow and keeps the state if the attempt ends without approval. In the browser flow the owner can use DingTalk's Apply Now page. The device CLI can identify the administrator and direct the owner to request access. After approval, Connect retries the native flow. |
| Observe or end the login | `dws auth status --readonly --format json` returns `{success,authenticated,corp_id?,user_id?,reason?}`. When auth status has no usable token, `dws profile list --format json` distinguishes an expired or revoked current profile from no login. `dws auth logout` revokes/removes logins in this connector's isolated CLI configuration. |
| Create or replace a report | `dws doc +create --name <title> --doc-format markdown --content - --profile <corp_id>:<user_id> --format json` reads stdin and returns the operation envelope `{ok,complete,data:{nodeId,result}}`. Repeat saves use `dws doc +update --node <nodeId> --command overwrite --yes --doc-format markdown --content - --profile <profile> --format json`. |
| Upload or replace HTML/PDF | `dws drive +upload --file <staged-file> --file-name <name> --yes --profile <profile> --format json` returns `{success,nodeId,file}` after readback. Repeat saves pass `--node <nodeId>`. |
| Send to the owner | *(Retired in `0.55.0`, [#3223](https://github.com/aimpact-inc/byok-sdk/issues/3223) / [#3246](https://github.com/aimpact-inc/byok-sdk/pull/3246))* `dingtalk.sendToSelf` (`dws chat +messages-send --as user --user <user_id> --text=<text> --yes --profile <profile> --format json`) was retired in favor of the DingTalk enterprise robot channel (`dingtalkRobot.*`) routed through `ImPushOutbox` (`imPush.*`); see [ADR-0069 D7](./ADR-0069-desktop-ask-notifications.md). |

## Artifact and bridge contract

The owner selects a rendered Markdown report, HTML page or base64 PDF. The bridge takes the stable artifact ID, format, title and content. The Host creates private staging files when the vendor needs a file, then removes them. A save receipt is keyed by connector, vendor account, artifact ID and export format. A repeat save replaces the mapped remote resource in place. Serializing writes within a connector prevents two concurrent save requests from creating two resources for the same mapping. The renderer gets a receipt with the vendor HTTPS URL when returned by the CLI. A vendor write that ends without a receipt is an unknown outcome.

The methods and auth pushes fold into unreleased desktop bridge 31. Desktop Host store schema 16 adds the new Bot switches and account-scoped save receipts. Start fresh handles schema 15 and older stores under [ADR-0057 D9](./ADR-0057-bot-threads.md). Each Bot switch defaults to off. Host-side report revision tracking and autonomous report saving under per-Bot switches are defined in [ADR-0087](./ADR-0087-connector-switches-act-by-themselves.md).

**Revision (`0.55.0`–`0.56.0`, [#3223](https://github.com/aimpact-inc/byok-sdk/issues/3223) / [#3246](https://github.com/aimpact-inc/byok-sdk/pull/3246) / [#3286](https://github.com/aimpact-inc/byok-sdk/pull/3286)):** Settings UI, report `SaveMenu` cloud save, and [ADR-0087](./ADR-0087-connector-switches-act-by-themselves.md) autonomous report auto-save have shipped. In `0.55.0` (`#3223`/`#3246`), `dingtalk.sendToSelf` (`dws chat +messages-send --as user`) was retired in favor of `dingtalkRobot.*` + `ImPushOutbox`. In `0.56.0` (`#3286`), 3-vendor `needs_admin` dual guidance was unified across Feishu, DingTalk, and WeCom. Bot CLI toolset exposure (`botToolsetExposure: 'forbidden'`), HTML/PDF cloud save UI triggers, and `#3223` Stage B inbound 1:1 / approval cards remain deferred/tracked.
