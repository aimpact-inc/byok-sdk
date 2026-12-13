/** Offline dry run. The bundled example uses simulated Host facts, never the owner's live credentials. */
import { readFileSync } from 'node:fs';
import { inspectOperation, type HostEvidence } from '@byok-sdk/protocol/extension-preview';

const example: HostEvidence = {
  extensionId: 'example-renewals', id: 'renewals_due', location: 'device', protocol: 'mcp', custody: 'none', effect: 'read',
  source: 'product', available: true, enabled: true, environment: ['runtime'],
  grants: { person: true, bot: false, routine: false },
};
const args = process.argv.slice(2);
try {
  if (args.length === 0) {
    const { renewals } = await import('./starter.ts');
    console.log(JSON.stringify({ example: true, ...inspectOperation(renewals, example) }, null, 2));
  } else if (args.length === 1 && args[0] === '--stdin') {
    const data: unknown = JSON.parse(readFileSync(0, 'utf8'));
    if (!Array.isArray(data) || data.length !== 2) throw new TypeError();
    console.log(JSON.stringify(inspectOperation(data[0], data[1]), null, 2));
  } else {
    console.error('Usage: node extensions/inspect.ts [--stdin]');
    process.exitCode = 2;
  }
} catch {
  console.error('Invalid preview. Supply a JSON array of [operation, hostEvidence] without secrets or commands.');
  process.exitCode = 2;
}
