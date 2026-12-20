#!/usr/bin/env node
import { connect } from 'node:net';

// OAR owns this stdio endpoint. The SDK owns the native process and its terminals.
const socket = connect(process.env.BYOK_GROK_PIPE);
socket.on('connect', () => {
  socket.write(JSON.stringify({ nonce: process.env.BYOK_GROK_NONCE, args: process.argv.slice(2) }) + '\n');
  process.stdin.pipe(socket).pipe(process.stdout);
});
socket.on('error', () => { process.exitCode = 1; });
socket.on('close', () => process.stdin.destroy());
process.stdin.on('end', () => socket.destroy());
