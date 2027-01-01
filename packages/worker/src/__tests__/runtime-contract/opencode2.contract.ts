import { CONTRACT_OPENCODE_V2_VERSION } from '../../adapters/opencode/opencode-version';
import { defineBrainCases, defineBrainContract } from './contract';
import { openCodeContract } from './opencode-contract';
import { openCodeChildCases } from './opencode-child-contract';

const contract = openCodeContract('opencode2', 'opencode 2.x', CONTRACT_OPENCODE_V2_VERSION);
const { title, descriptor, plan, lifecycle } = contract;
defineBrainContract(title, descriptor, plan, {});
defineBrainCases(lifecycle.title, lifecycle.cases);
defineBrainCases('opencode2 background child contract', openCodeChildCases(contract));
