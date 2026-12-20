import { readFileSync } from 'node:fs';

const client = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8'));
export const manifest = {
  name: 'byok-opencode-probe', version: '0.0.0', private: true, type: 'module', exports: './adapter.mjs',
  dependencies: { '@botiverse/oar': '0.155.4', '@agentclientprotocol/sdk': client.dependencies['@agentclientprotocol/sdk'] },
};
