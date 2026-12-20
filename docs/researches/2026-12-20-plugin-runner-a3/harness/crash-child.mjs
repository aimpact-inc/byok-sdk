// A Host that starts one instance and then waits to be killed, for the host-crash case (#3413).
// The parent kills this process with SIGKILL and checks that the runner tree went with it.
import { readFileSync } from 'node:fs';
import { Host } from './host.mjs';
import { Budgets } from './platform.mjs';

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const budgets = new Budgets(config.cgroup, config.cgroupName);
const host = new Host({ ...config.host, budgets, upstream: { port: 0 } });
const snapshot = host.snapshot(config.plugin);
const instance = await host.launch({ runner: config.runner, backend: config.backend, snapshot, grant: host.approve(snapshot) });
process.stdout.write(`${JSON.stringify({ ready: instance.readyAt !== undefined, cgroupId: instance.cgroup.id, startError: instance.startError ?? null })}\n`);
setInterval(() => {}, 1000);
