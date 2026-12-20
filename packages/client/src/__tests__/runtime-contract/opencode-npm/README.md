# OpenCode permission qualification with npm OAR

Run on macOS with Node 24.22.3 or later and one or more installed OpenCode CLIs.

```sh
bash packages/client/src/__tests__/runtime-contract/opencode-npm/verify.sh "$(command -v opencode)"
```

The runner installs pinned npm OAR and the ACP SDK in a temporary directory. Each CLI runs in its own disposable home. A loopback provider scripts the same shell operation in a fresh session and after resume. No provider account is needed. The test checks the marker file, the request ID and reply, and the original fixture configuration bytes.

## Why BYOK answers an ask

The [OpenCode adapter contract](../../../../../../docs/adapter-capabilities.md#opencode-implementation-and-qualification-1538) preserves native settings. The daemon's `all` mode adds no BYOK preflight. It does not represent the user's answer to a new native question. Only OpenCode determines which actions need that answer. The adapter still cannot promise per-call `auto` coverage.

| Native decision | Expected outcome in both turns |
| --- | --- |
| Allow | The tool writes the marker without intervention. |
| Ask | The BYOK process answers the ACP request with `cancelled` before it reaches OAR. No file is written. |
| Deny | The tested CLI omits the shell tool. There is no request for BYOK to answer and no file is written. |

The relay uses the public ACP stream and method definitions. OAR owns the isolated process group. No global spawn hook, post-execution filtering or modification of either npm package is involved. The fixture-only observer records the synthetic tool title, kind, request ID and reply inside the temporary home. Production configuration must never supply a receipt path.

The opt-in probe exercises the candidate for a future migration. The shipping SDK continues to use its existing vendored implementation. This relay costs one process per active OpenCode session and parses the ACP stream. Replace it with a native OAR refusal option when that option passes the same checks. A release that intentionally changes how a cancelled turn ends needs a fresh observation. Versions 1.19.5 and 1.19.6 continued to completion. Versions 2.3.0, 2.5.1 and 2.6.6 returned an aborted turn.
