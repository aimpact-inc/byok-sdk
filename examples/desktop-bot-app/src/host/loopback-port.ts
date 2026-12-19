import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { link, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { LoopbackPortStore } from '@byok-sdk/server';

/**
 * The loopback port, claimed once and kept beside the Host stores; a damaged file stops the Host. A claim writes and
 * syncs a private temp file, then publishes it with a hard link, which never replaces a published port; an interrupted
 * claim leaves at most a temp file, never an empty port file (#3335).
 */
export function filePortStore(file: string, damaged = (message: string) => new Error(message)): LoopbackPortStore {
  const read = async (): Promise<number | null> => {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const port = Number(text);
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) throw damaged(`Loopback port file ${file} is damaged`);
    return port;
  };
  return {
    read,
    claim: async candidate => {
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        const handle = await open(temp, 'wx', 0o600);
        try {
          await handle.writeFile(String(candidate));
          await handle.sync();
        } finally {
          await handle.close();
        }
        try {
          await link(temp, file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          const port = await read();
          if (port === null) throw damaged(`Loopback port file ${file} vanished during claim`);
          return port;
        }
        await syncDirectory(path.dirname(file));
        return candidate;
      } finally {
        await rm(temp, { force: true });
      }
    },
  };
}

/** Makes a new directory entry durable; Windows cannot open a directory for sync and needs none. */
async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}


/** A short-lived browser flow uses a kernel-assigned port and never persists it. */
export async function listenEphemeralLoopback(handler: RequestListener) {
  const server = createServer(handler);
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
