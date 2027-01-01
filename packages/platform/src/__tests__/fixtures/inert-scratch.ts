import { promises as fs } from 'node:fs';
import type { ExecutionScratch } from '../../daemon/retention/scratch';
import { BrainDisposalFailure } from '../../platform/disposal-failure';
/** Process-ownership unit tests inject an inert resource port; real retention tests own filesystem coverage. */
export function inertScratch(sdkDir?: string): ExecutionScratch {
 let released=false;
 return { token: '000000000000', sdkDir: sdkDir ?? '/inert-config', brainDir:'/inert-brain', env:{TMPDIR:'/inert-brain',TEMP:'/inert-brain',TMP:'/inert-brain'},
  release: async()=>{if(released)return;try {if(sdkDir!==undefined)await fs.rm(sdkDir,{recursive:true,force:true});released=true;}catch(cause){throw new BrainDisposalFailure({stage:'cleanup',reason:'fixture scratch cleanup failed'},{cause});}} };
}
