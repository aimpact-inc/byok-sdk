# @byok-sdk/watch-worker

Cloudflare Worker template for numeric watches, deployed into the end user's
own Cloudflare account. The root entry builds the Worker (`createWatchWorker`)
and its `WatchHub` Durable Object, which schedules checks with Durable Object
alarms and keeps hits in the fixed `watch-inbox.v1` inbox; `./inbox` is the
Host's outbound inbox reader. The custody role uses `./custody` for the deployed
Worker's admin routes and the Host-installed `cf` CLI for deployment and secret
writes. The design is
[ADR-059](../../docs/adr/ADR-0059-watch-triggers.md).

AGPL-3.0-only licensed. Node.js 24.22.3 or newer.

Runtime dependencies and size budgets: [entry dependency contract](../../README.md#entry-dependencies).

[Commercial licensing](https://github.com/aimpact-inc/byok-sdk/blob/main/COMMERCIAL.md)
