import { connect } from 'node:net';

/** Connects OAR's side of one command to the SDK, which owns the real CLI. Resolves once the SDK has hung up. */
export async function runAcpRelay(args = process.argv.slice(2)): Promise<void> {
  const reads = process.env.BYOK_AGY_READS;
  const channel = reads ? JSON.parse(reads)[(args[0] === '-p' ? args[1] : args[0]) ?? '']
    : { pipe: process.env.BYOK_ACP_PIPE, nonce: process.env.BYOK_ACP_NONCE };
  if (!channel?.pipe || !channel.nonce) throw new Error('No owned runtime channel');
  const socket = connect(channel.pipe);
  const closed = new Promise<void>(resolve => { socket.once('close', () => resolve()); });
  socket.on('error', () => { process.exitCode = 1; });
  socket.on('connect', () => {
    socket.write(JSON.stringify({ nonce: channel.nonce, args }) + '\n');
    if (!reads || args[0] === 'acp') {
      process.stdin.pipe(socket).pipe(process.stdout);
      socket.on('close', () => process.stdin.destroy());
      process.stdin.on('end', () => socket.destroy());
      return;
    }
    // Native command output is bounded by the SDK before crossing this pipe.
    let reply = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => { reply += chunk; });
    socket.on('end', () => {
      const { stdout, stderr, exitCode } = JSON.parse(reply);
      process.stdout.write(stdout);
      process.stderr.write(stderr);
      process.exitCode = exitCode ?? 1;
    });
  });
  await closed;
}
