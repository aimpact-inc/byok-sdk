# Stores of 0.57.1

`0.57.1/` is what a user of 0.57.1 has on the disk: `host/` is `<hostStorageRoot>/host`, `sdk/` is the `storeDir` of the SDK. The code of the tag
`v0.57.1` wrote every row (`seed-0.57.1.mjs`), so do not edit the files by hand. The data are invented, and the key of the device is not a real one.

It has three Bots, one of them archived; a main chat with bound, waiting and refused messages; another thread; widgets with a press that has a turn and
one that has none; a report in two revisions; pages, one of them older than any message; a channel with a topic; and one row or more in every other table.
The ledger `k8.sqlite` has settings of the AI services with two that are off, five watches, and hits that are told, that a Bot works on, and that wait. Beside
it lie the binding of the watches and the files with what the owner has forbidden.

To make it again, in an empty folder outside of the repository:

```sh
git -C <repository> archive v0.57.1 | tar -x
bun install --frozen-lockfile --ignore-scripts
bun run --filter './packages/*' --if-present build
cd examples/desktop-bot-app
cp <repository>/examples/desktop-bot-app/src/host/upgrade/fixtures/seed-0.57.1.mjs seed.mjs
node_modules/.bin/esbuild seed.mjs --bundle --platform=node --format=esm --packages=external --outfile=seed.out.mjs
node seed.out.mjs <repository>/examples/desktop-bot-app/src/host/upgrade/fixtures/0.57.1
```

Git ignores `*.sqlite` and `*.db`, so add the files with `git add -f`. Delete this folder together with `../from-057.ts`.
