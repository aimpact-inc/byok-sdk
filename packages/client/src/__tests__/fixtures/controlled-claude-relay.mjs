#!/usr/bin/env node
// Controlled OAR relay fixture for deterministic event-order tests (no sleeps).
import { connect } from 'node:net';
import { StringDecoder } from 'node:string_decoder';

const args = process.argv.slice(2);
const pipe = process.env.BYOK_ACP_PIPE;
const nonce = process.env.BYOK_ACP_NONCE;
const ctrlPath = process.env.BYOK_TEST_RELAY_CTRL;
if (!pipe || !nonce || !ctrlPath) process.exit(2);

let holdToByok = process.env.BYOK_TEST_RELAY_HOLD_TO_BYOK === '1';
let holdToOar = process.env.BYOK_TEST_RELAY_HOLD_TO_OAR === '1';
let ignoreSigterm = process.env.BYOK_TEST_RELAY_IGNORE_SIGTERM === '1';
const autoConnect = process.env.BYOK_TEST_RELAY_AUTO_CONNECT !== '0';

const toByokQueue = [];
const toOarQueue = [];
let byokSocket = null;
let byokSocketEnded = false;
let oarStdinEnded = false;
let connected = false;
let exiting = false;

const ctrl = connect(ctrlPath);
const emitCtrl = (event) => {
  if (!ctrl.destroyed && ctrl.writable) ctrl.write(`${JSON.stringify(event)}\n`);
};

function exitNow(code = 0) {
  if (exiting) return;
  exiting = true;
  byokSocket?.destroy();
  ctrl.destroy();
  process.exit(code);
}

process.on('SIGTERM', () => {
  emitCtrl({ event: 'sigterm' });
  if (!ignoreSigterm) exitNow(0);
});

function flushToByok(count = Infinity) {
  if (!connected || !byokSocket || byokSocket.destroyed) return;
  while (count > 0 && toByokQueue.length > 0) {
    byokSocket.write(`${toByokQueue.shift()}\n`);
    count -= 1;
  }
  if (oarStdinEnded && toByokQueue.length === 0 && !holdToByok) {
    byokSocket.destroy();
  }
}

function flushToOar(count = Infinity) {
  while (count > 0 && toOarQueue.length > 0) {
    process.stdout.write(`${toOarQueue.shift()}\n`);
    count -= 1;
  }
  if (byokSocketEnded && toOarQueue.length === 0 && !holdToOar) {
    process.stdout.write('', () => exitNow(0));
  }
}

function connectToByok() {
  if (byokSocket) return;
  const socket = connect(pipe);
  byokSocket = socket;
  let socketBuf = '';
  const socketDecoder = new StringDecoder('utf8');
  socket.on('error', () => {
    emitCtrl({ event: 'socketError' });
    if (!ignoreSigterm) exitNow(1);
  });
  socket.on('connect', () => {
    connected = true;
    socket.write(`${JSON.stringify({ nonce, args })}\n`);
    emitCtrl({ event: 'connected' });
    if (!holdToByok) flushToByok();
  });
  socket.on('data', chunk => {
    socketBuf += socketDecoder.write(chunk);
    const lines = socketBuf.split('\n');
    socketBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (line.length === 0) continue;
      if (holdToOar) {
        toOarQueue.push(line);
        emitCtrl({ event: 'byokLineBuffered', line });
      } else {
        process.stdout.write(`${line}\n`);
      }
    }
  });
  socket.on('end', () => {
    byokSocketEnded = true;
    emitCtrl({ event: 'byokSocketEnd' });
    if (!holdToOar && toOarQueue.length === 0) {
      process.stdout.write('', () => exitNow(0));
    }
  });
  socket.on('close', () => {
    emitCtrl({ event: 'byokSocketClose' });
    if (!holdToOar && toOarQueue.length === 0 && !ignoreSigterm) {
      process.stdout.write('', () => exitNow(0));
    }
  });
}

let stdinBuf = '';
const stdinDecoder = new StringDecoder('utf8');
process.stdin.on('data', chunk => {
  stdinBuf += stdinDecoder.write(chunk);
  const lines = stdinBuf.split('\n');
  stdinBuf = lines.pop() ?? '';
  for (const line of lines) {
    if (line.length === 0) continue;
    if (holdToByok || !connected) {
      toByokQueue.push(line);
      emitCtrl({ event: 'oarLineBuffered', line });
    } else {
      byokSocket.write(`${line}\n`);
    }
  }
});
process.stdin.on('end', () => {
  oarStdinEnded = true;
  emitCtrl({ event: 'oarStdinEnd' });
  if (!holdToByok && toByokQueue.length === 0) byokSocket?.destroy();
});

let ctrlBuf = '';
const ctrlDecoder = new StringDecoder('utf8');
ctrl.on('connect', () => {
  emitCtrl({ event: 'started', args });
  if (autoConnect) connectToByok();
});
ctrl.on('data', chunk => {
  ctrlBuf += ctrlDecoder.write(chunk);
  const lines = ctrlBuf.split('\n');
  ctrlBuf = lines.pop() ?? '';
  for (const raw of lines) {
    if (!raw) continue;
    const msg = JSON.parse(raw);
    if (msg.cmd === 'connect') {
      connectToByok();
      emitCtrl({ event: 'ack', id: msg.id });
    } else if (msg.cmd === 'holdToByok') {
      holdToByok = Boolean(msg.value);
      if (!holdToByok) flushToByok();
      emitCtrl({ event: 'ack', id: msg.id });
    } else if (msg.cmd === 'flushToByok') {
      flushToByok(msg.count ?? Infinity);
      emitCtrl({ event: 'ack', id: msg.id });
    } else if (msg.cmd === 'holdToOar') {
      holdToOar = Boolean(msg.value);
      if (!holdToOar) flushToOar();
      emitCtrl({ event: 'ack', id: msg.id });
    } else if (msg.cmd === 'flushToOar') {
      flushToOar(msg.count ?? Infinity);
      emitCtrl({ event: 'ack', id: msg.id });
    } else if (msg.cmd === 'ignoreSigterm') {
      ignoreSigterm = Boolean(msg.value);
      emitCtrl({ event: 'ack', id: msg.id });
    } else if (msg.cmd === 'exit') {
      exitNow(msg.code ?? 0);
    }
  }
});
ctrl.on('close', () => exitNow(0));
