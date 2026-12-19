## Logical model helium and DeepSeek Flash high

`@byok-sdk/protocol` replaces the built-in `hydrogen` logical model profile in `LOGICAL_MODEL_IDS` and `MODEL_PROFILES` with `helium` (`agy` route `gemini-helium` at `xhigh` effort and `pi` route `google-ai-ultra/gemini-helium` at `xhigh` effort, `tier: 'fast'`, `quotaAccount: 'agy_gemini'`, capabilities `coding`, `vision`, `long_context`, `reasoning`, `tool_reliability`), and updates `deepseek-v4.1-flash` (`pi` route `magpie/group/deepseek-v4.1-flash`) to default `high` effort with `long_context` and `reasoning` capabilities.

- **Host steps:** Replace any Host template `logicalModelId: 'hydrogen'` reference with `'helium'`, and update any persisted provider overlay or thread configuration keying `'agy:hydrogen'` to `'agy:helium'`. Hosts deriving `<runtime>:<logicalModelId>` templates from `MODEL_PROFILES` now emit `agy:helium` automatically.
