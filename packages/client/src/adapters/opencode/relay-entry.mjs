#!/usr/bin/env node
import { runOpenCode } from './relay.mjs';

const command = process.env.BYOK_OC_BIN;
delete process.env.BYOK_OC_BIN;
try {
  process.exitCode = await runOpenCode(command, process.argv.slice(2));
} catch {
  console.error('OpenCode ACP session transport stopped');
  process.exitCode = 1;
}
