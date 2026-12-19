This Host reads schema 20 directly (including `turns` execution/terminal columns and the `turns_task` index, plus `routine_grants`, `remote_phones`, and `meta.mobile_remote_enabled`). There is no automatic 17→18, 18→19, or 19→20 SQLite store converter; heterogeneous schema-20 stores (such as `#3172` stores with `deliveries`, old schema-19 `turns` columns, or missing required tables/columns/indexes) are also refused unchanged.

Schema 19, schema 18, schema 17, pre-release schema 16, v0.52.0 schema 15, and the `store-v2.sqlite` fixture are all refused unchanged. For an explicit **Start fresh** (ADR-0057 D11), take a snapshot with the old app first. The action moves the original stores, including snapshots and permissions, aside. The new Host creates schema 20 directly. Keep the old app and its matching data for rollback.

`store-v2.sqlite` was created by `HostStore` at `fa287bc6d` with Node 24.22.1 and the script below. It seeds two Bots, one with toolsets and one archived. The transcript has a retained Turn, a clear, a failed Turn and an unbound input. `close()` left no `-wal` or `-shm` file. SHA-256: `bd1945aa9da1a4b4b6eb1b12009e280ed8b5259adeb4040811e2281c3e0e400f`.

Run it from `examples/desktop-bot-app` at that commit, with the built workspace packages: `node seed.mjs store-v2.sqlite`.

```js
import { HostStore } from './src/host/store/store.ts';

let at = 1000;
const store = HostStore.open(process.argv[2], () => at++);
const bot = (id, name, extra) => ({ id, name, role: `${name} role`, persona: `${name} persona`, model: 'pi', ...extra });
const turn = (id, botId, conclusion) => ({
  id, root: id, botId, owner: botId, source: 'user', request: `request ${id}`, status: conclusion ?? 'processing',
  ...(conclusion ? { conclusion } : {}),
});
store.saveBot(bot('writer', 'Writer', { toolsets: ['notes', 'calendar'] }), () => {});
store.saveBot(bot('critic', 'Critic'), () => {});
store.recordInput('input-1', 'writer', 'first question');
store.bindInput('input-1', 'turn-1');
store.recordTurn(turn('turn-1', 'writer', 'succeeded'), { taskId: 'task-1', text: 'first answer' });
store.markRetained('turn-1');
store.recordClear('clear-1', 'writer');
store.recordInput('input-2', 'writer', 'second question');
store.bindInput('input-2', 'turn-2');
store.recordTurn(turn('turn-2', 'writer', 'failed'));
store.recordInput('input-3', 'critic', 'unbound question');
store.archiveBot('critic');
store.close();
```

`../../k8/conversation.test.ts` and `../../host.test.ts` check that a store of any other schema (this fixture, schemas 6–19 from fixed SQL, heterogeneous schema 20, and future schema 21) is refused with its file unchanged. The v2 SQLite fixture retains its original bytes.
