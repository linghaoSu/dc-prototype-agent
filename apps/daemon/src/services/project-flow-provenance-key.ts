import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';

/** Daemon-only provenance, rooted in the already resolved runtime data root.
 * Never projected to agents, returned by an API, or used as a credential. */
export async function loadProjectFlowProvenanceKey(runtimeDataDir: string): Promise<Buffer> {
  const invalid = () => new Error('FLOW_PROVENANCE_KEY_INVALID');
  if (!path.isAbsolute(runtimeDataDir)) throw invalid();
  await mkdir(runtimeDataDir, { recursive: true, mode: 0o700 });
  const root = await realpath(runtimeDataDir);
  const file = path.join(root, 'flow-provenance.key');
  const read = async () => {
    const entry = await lstat(file);
    if (!entry.isFile()) throw invalid();
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== 32 || stat.dev !== entry.dev || stat.ino !== entry.ino || process.platform !== 'win32'
        && ((stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.())) throw invalid();
      const key = Buffer.alloc(33);
      if ((await handle.read(key, 0, key.length, 0)).bytesRead !== 32) throw invalid();
      return key.subarray(0, 32);
    } finally { await handle.close(); }
  };
  try { return await read(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw invalid(); }

  const stage = path.join(root, `.flow-provenance.${randomBytes(12).toString('hex')}.tmp`);
  let created = false;
  try {
    const handle = await open(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    created = true;
    try {
      await handle.chmod(0o600);
      await handle.writeFile(randomBytes(32));
      await handle.sync();
    } finally { await handle.close(); }
    // Publish complete bytes without replacing an existing key. Concurrent
    // initializers all read the same winner; malformed winners fail closed.
    try { await link(stage, file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (process.platform !== 'win32') {
      const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | (constants.O_NOFOLLOW ?? 0));
      try { await directory.sync(); } finally { await directory.close(); }
    }
    return await read();
  } catch { throw invalid(); }
  finally { if (created) await unlink(stage); }
}
