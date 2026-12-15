## Desktop Bridge 33

`examples/desktop-bot-app` moves `BRIDGE_VERSION` / `EXPECTED_BRIDGE_VERSION` from **32** to **33** (`bridge-contract.json`, `byok-shell` `contract.rs`, `bridge.rs`, and `custody.rs`; `#3223`, `#3265`). Rebuild and ship the JavaScript Host and native Rust shell (`byok-shell`) together so the bridge contract matches.

- **Removed methods:** `dingtalk.sendToSelf` (`#3223`, replaced by enterprise internal app robot push + durable `ImPushOutbox`) and `settings.saveToolset` (`#3265`; neither the renderer nor a paired phone can save a command toolset — Host code saves one in process via `ComposedHost.toolsets.saveToolset`).
- **Added methods & push events:** `tools.prepareAddress` (`#3265`), `dingtalkRobot.{view,connect,probe,cancel,disconnect,sendToSelf}`, `imPush.{view,enable,revoke,resend}`, and the `dingtalkRobot.auth` push event (`#3223`, desktop-owner-only on remote bridges).
- **Changed method routing:** `feishu.sendToSelf` now takes `{ deliveryId, text }` and routes through `ImPushOutbox` with a deterministic `--idempotency-key`, returning `ImPushDeliveryResult`.
