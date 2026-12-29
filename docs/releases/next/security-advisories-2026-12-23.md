## Dependency overrides for domutils and hono (2026-12-23)

The SDK workspace adds `"domutils": "4.1.2"` to its root `package.json` `overrides` (also updating `dom-serializer` to `3.2.0`) and refreshes `@modelcontextprotocol/sdk`'s nested `hono` entry in `bun.lock` from `4.13.18` to `4.13.28`:

- **`domutils` `4.1.2`** clears six denial-of-service advisories affecting `domutils <= 4.0.2` (GHSA-42h4-gpjh-8xhf, GHSA-5pwf-qwq7-cwxj, GHSA-67qx-9g9r-35qr, GHSA-f3vc-4w2g-4762, GHSA-pvqx-4ghw-x6gp, and GHSA-qx47-vpjg-465w). Upstream provides no fix on `domutils` 3.x, and the latest `pi-web-access` (`0.49.0`), `defuddle` (`0.19.13`), and `linkedom` (`0.18.15`) releases still pull `htmlparser2` 9/10 and `css-select` 5 (`domutils ^3.x`), so a root override is required until upstream migrates.
- **`hono` `4.13.28`** clears GHSA-fchq-xxfc-3c5m (fixed in `4.13.26`) under `@modelcontextprotocol/sdk@1.32.1`, whose `"hono": "^4.11.4"` range already admits `4.13.28` without an override. `@byok-sdk/host` uses Hono 5 (`hono ^5.0.0`), which is unaffected.

Neither issue is reachable through shipped `@byok-sdk/*` code: `linkedom` supplies its own `css-select` adapter and imports only `htmlparser2.Parser` (never calling `domutils`), and `@modelcontextprotocol/sdk` never loads Hono's AWS Lambda or Lambda@Edge adapters.

Workspace-root `overrides` do not propagate through published packages. If your product installs `@byok-sdk/worker` or `@byok-sdk/cli` (0.57: `@byok-sdk/client`) and your dependency scanner flags `domutils <= 4.0.2` (or a locked `hono < 4.13.26` under `@modelcontextprotocol/sdk`), merge the `domutils` override into the Host root `package.json`, refresh the lockfile (which also updates nested `hono` within `^4.11.4`), verify the resolved tree, and rebuild shipped artifacts:

| Manager | Setting | Verification |
| --- | --- | --- |
| npm | `"overrides": { "domutils": "4.1.2" }` | `npm ls domutils --all` and `npm ls hono --all` |
| Bun | `"overrides": { "domutils": "4.1.2" }` | `bun pm why domutils` and `bun pm why hono` |
| pnpm | `"pnpm": { "overrides": { "domutils": "4.1.2" } }` | `pnpm why -r domutils` and `pnpm why -r hono` |
| Yarn | `"resolutions": { "domutils": "4.1.2" }` | `yarn why domutils` and `yarn why hono` |

Do not set a global `hono` override to `4.x` in the Host root: `@byok-sdk/host` requires `hono ^5.0.0`.
