import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parsePiProviderLauncherOptions } from '@byok-sdk/cli';
import { startPiProvider } from '../../../../cli/src/pi-provider-launcher-core.js';
import { parseModelProviderProfile } from '@byok-sdk/runtime';
import {
  assertExactProviderProfileBinding,
} from '../../../../runtime/src/provider-profile-binding.js';
import { InMemoryProviderProfileStore } from '@byok-sdk/device';
import { InMemorySecretStore } from '@byok-sdk/platform';
import { modelProviderSecretName } from '@byok-sdk/device';
// Deliberately only in launcher memory; not daemon config/env/argv or on-disk execution state.
const SENTINEL = 'BYOK_KNIFE3_PROVIDER_SECRET_SENTINEL';
const options = parsePiProviderLauncherOptions(process.argv.slice(2));
const fixture = JSON.parse(readFileSync(options.profileDbPath,'utf8')) as {profile:unknown;controlDir:string;workerEntry?:string};
const profile = parseModelProviderProfile(fixture.profile);
if (options.expectedBinding) assertExactProviderProfileBinding(profile, options.expectedBinding);
if (options.validateOnly) process.exit(0);
const profiles = new InMemoryProviderProfileStore(); await profiles.save(profile);
const secrets = new InMemorySecretStore();
await secrets.scope(profiles.credentialNamespaceId).set(modelProviderSecretName(profile.profile_ref), SENTINEL);
const launched = await startPiProvider(profile,options,{ambient:process.env,profiles,createSecretStore:()=>secrets,
  spawn:(command,args,spawnOptions) => {
    const effectiveArgs = fixture.workerEntry && args[0]?.endsWith('byok-pi-durable.js') ? [fixture.workerEntry, ...args.slice(1)] : args;
    const configPath = effectiveArgs.at(-1)!;
    const config = JSON.parse(readFileSync(configPath,'utf8'));
    const child = spawn(command,effectiveArgs,{...spawnOptions,stdio:['inherit','pipe','pipe','ipc']});
    child.on('message', value => appendFileSync(path.join(fixture.controlDir,'ipc-events.jsonl'),JSON.stringify({phase:'request',type:(value as {type?:unknown}).type})+'\n'));
    let ipcClosed=false;
    child.on('disconnect',()=>{ipcClosed=true;appendFileSync(path.join(fixture.controlDir,'ipc-events.jsonl'),JSON.stringify({phase:'disconnect'})+'\n');});
    appendFileSync(path.join(fixture.controlDir,'launches.jsonl'),JSON.stringify({launcherPid:process.pid,workerPid:child.pid,taskId:config.replica.taskId,args,env:spawnOptions.env,configPath})+'\n');
    let frames='';
    child.stdout!.on('data',chunk => { frames+=String(chunk);for(;;){const split=frames.indexOf('\n');if(split<0)break;const frame=JSON.parse(frames.slice(0,split));frames=frames.slice(split+1);if(frame.type==='tool_intent')appendFileSync(path.join(fixture.controlDir,'ipc-events.jsonl'),JSON.stringify({phase:'before-tool',ipcClosed})+'\n');} appendFileSync(path.join(fixture.controlDir,'worker-rpc.log'),chunk); process.stdout.write(chunk); });
    child.stderr!.on('data',chunk => { appendFileSync(path.join(fixture.controlDir,'worker-stderr.log'),chunk); process.stderr.write(chunk); });
    return child;
  },
});
const code = await new Promise<number>(resolve => launched.child.once('close', code => resolve(code ?? 1)));
await launched.cleanup(); process.exitCode=code;
