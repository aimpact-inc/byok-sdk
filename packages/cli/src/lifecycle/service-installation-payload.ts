import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  collidingPayloadPaths,
  isJsonObject,
  isPayloadPath,
  listPayloadFiles,
  SERVICE_PAYLOAD_MANIFEST,
  sha256File,
  SHA256_HEX,
  VERSION_ID,
  type ServicePayloadManifest,
} from '../service-payload-manifest.js';
import type { ServiceInstallationOptions } from './service-installation.js';
import {
  deepFreeze,
  exists,
  makePayloadFileError,
  type ServiceInstallationErrorCtor,
} from './service-installation-errors.js';

/** The payload's manifest and its exact bytes; every file it lists must exist and no other file may. */
export async function readPayload(
  payloadDir: string,
  Err: ServiceInstallationErrorCtor,
): Promise<{ manifest: ServicePayloadManifest; bytes: Uint8Array }> {
  let bytes: Uint8Array;
  let manifest: Partial<ServicePayloadManifest>;
  try {
    bytes = await fs.readFile(path.join(payloadDir, SERVICE_PAYLOAD_MANIFEST));
    manifest = JSON.parse(Buffer.from(bytes).toString('utf8')) as Partial<ServicePayloadManifest>;
  } catch {
    throw new Err('payload_invalid');
  }
  if (!isJsonObject(manifest)) throw new Err('payload_invalid');
  const files = manifest.files;
  const valid = manifest.format === 'byok-service-payload' && manifest.version === 1
    && typeof manifest.id === 'string' && VERSION_ID.test(manifest.id)
    && typeof files === 'object' && files !== null && Object.keys(files).length > 0
    && Object.entries(files).every(([relative, digest]) => isPayloadPath(relative) && typeof digest === 'string' && SHA256_HEX.test(digest))
    && (manifest.meta === undefined || isJsonObject(manifest.meta));
  if (!valid) throw new Err('payload_invalid');
  const colliding = collidingPayloadPaths(Object.keys(files!));
  if (colliding !== undefined) {
    const error = new Err('payload_name_collision');
    error.message = `${error.message} ${colliding[0]} and ${colliding[1]}.`;
    throw error;
  }
  const present = (await listFiles(payloadDir, Err)).filter((relative) => relative !== SERVICE_PAYLOAD_MANIFEST);
  if (!sameNames(present, Object.keys(files!))) throw new Err('payload_invalid');
  return { manifest: manifest as ServicePayloadManifest, bytes };
}

/**
 * Copies the payload into `versions/<id>`, checking every file against the manifest.
 * `created` is true only when this call renamed its staging into `versions/<id>`.
 */
export async function stagePayload(
  payloadDir: string,
  { manifest, bytes }: { manifest: ServicePayloadManifest; bytes: Uint8Array },
  versionsDir: string,
  verifyPayload: ServiceInstallationOptions['verifyPayload'],
  Err: ServiceInstallationErrorCtor,
): Promise<{ id: string; created: boolean }> {
  const payloadFileError = makePayloadFileError(Err);
  const id = manifest.id;
  const target = path.join(versionsDir, id);
  const installed = await exists(target);
  if (installed && !(await matchesManifest(target, manifest, bytes, Err))) throw new Err('version_conflict');
  const staging = path.join(versionsDir, `.staging-${randomUUID()}`);
  await fs.mkdir(staging, { recursive: true });
  try {
    for (const [relative, digest] of Object.entries(manifest.files)) {
      const destination = path.join(staging, ...relative.split('/'));
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.copyFile(path.join(payloadDir, ...relative.split('/')), destination);
      if ((await sha256File(destination, payloadFileError)) !== digest) throw new Err('payload_invalid');
      const mode = (await fs.stat(path.join(payloadDir, ...relative.split('/')))).mode & 0o777;
      await fs.chmod(destination, mode);
    }
    // The parsed bytes, not a second read: a manifest swapped after the check never lands in `versions/`.
    await fs.writeFile(path.join(staging, SERVICE_PAYLOAD_MANIFEST), bytes);
    await verifyStagedPayload(staging, manifest, verifyPayload, Err);
    // Checked again after the hook, which may have changed or removed the copy (#1962).
    const matched = await matchesManifest(staging, manifest, bytes, Err).catch((error: unknown) => {
      throw error instanceof Err ? error : payloadFileError(staging, error);
    });
    if (!matched) throw payloadFileError(staging);
    if (!installed) await fs.rename(staging, target);
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
  if (installed) await fs.rm(staging, { recursive: true, force: true });
  return { id, created: !installed };
}

async function verifyStagedPayload(
  dir: string,
  manifest: ServicePayloadManifest,
  verifyPayload: ServiceInstallationOptions['verifyPayload'],
  Err: ServiceInstallationErrorCtor,
): Promise<void> {
  if (verifyPayload === undefined) return;
  try {
    // A frozen copy: the hook reads the manifest and cannot change what stage uses.
    await verifyPayload(dir, deepFreeze(structuredClone(manifest)));
  } catch (error) {
    throw new Err('payload_invalid', undefined, { cause: error });
  }
}

/**
 * Whether `dir` holds exactly the manifest's files, by the names its listing
 * returns, and the same manifest bytes. Comparing names, not a count, means
 * no extra file can stand in for one a volume merged or renamed (#1962).
 */
async function matchesManifest(
  dir: string,
  manifest: ServicePayloadManifest,
  bytes: Uint8Array,
  Err: ServiceInstallationErrorCtor,
): Promise<boolean> {
  const payloadFileError = makePayloadFileError(Err);
  if (!sameNames(await listFiles(dir, Err), [...Object.keys(manifest.files), SERVICE_PAYLOAD_MANIFEST])) return false;
  if (!Buffer.from(bytes).equals(await fs.readFile(path.join(dir, SERVICE_PAYLOAD_MANIFEST)))) return false;
  for (const [relative, digest] of Object.entries(manifest.files)) {
    if ((await sha256File(path.join(dir, ...relative.split('/')), payloadFileError)) !== digest) return false;
  }
  return true;
}

/** Whether two lists of distinct names hold the same names. */
function sameNames(found: readonly string[], expected: readonly string[]): boolean {
  const names = new Set(expected);
  return found.length === names.size && found.every((name) => names.has(name));
}

/** Every regular file under `dir`; a symlink or other entry fails the payload. */
function listFiles(dir: string, Err: ServiceInstallationErrorCtor): Promise<string[]> {
  return listPayloadFiles(dir, () => new Err('payload_invalid'));
}
