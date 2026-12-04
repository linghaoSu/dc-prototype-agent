/**
 * No-follow writes into agent-writable trees (F13c invariant 7).
 *
 * The daemon writes a handful of files into directories an agent child can
 * also write (`<cwd>/.mcp.json`, the prompt file, `.od-skills`/`.od-frames`
 * staging, the agy log). A child that plants a symlink at one of those paths
 * must never redirect the daemon's write elsewhere. Two primitives:
 *
 * - `writeNoFollowExclusive` (in `runtimes/prompt-file.ts`) for files that are
 *   created fresh: `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW`.
 * - `writeManagedProjectFileNoFollow` here for files the daemon legitimately
 *   rewrites in place (`.mcp.json`): `lstat` refuses a symlink, then
 *   `O_WRONLY|O_CREAT|O_TRUNC|O_NOFOLLOW`.
 */
import { constants as fsConstants, promises as fs } from 'node:fs';

export class SymlinkRefusedError extends Error {
  constructor(filePath: string) {
    super(`refusing to write through a symlink at ${filePath}`);
    this.name = 'SymlinkRefusedError';
  }
}

export async function writeManagedProjectFileNoFollow(filePath: string, contents: string | Buffer, mode = 0o644): Promise<void> {
  const existing = await fs.lstat(filePath).catch(() => null);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw new SymlinkRefusedError(filePath);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await fs.open(filePath, flags, mode);
  try {
    if (typeof contents === 'string') await handle.writeFile(contents, { encoding: 'utf8' });
    else await handle.writeFile(contents);
  } finally {
    await handle.close();
  }
}
