import { closeSync, constants, fstatSync, openSync, readFileSync, mkdirSync, statSync, lstatSync, writeFileSync, fsyncSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { CliAuthError, resolveCliSessionCookie } from '../cli-auth.js';
import type { DaemonCliSessionDocument } from '@open-design/contracts';

/** Read only an owned, private regular file; never accept stdin or a symlink. */
export function readCliSessionFile(file: string): string {
  if (file === '-') throw new CliAuthError('CLI sessions require a private file; stdin is not accepted', 2);
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) throw Error('shape');
    if (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())) throw Error('permissions');
    return readFileSync(fd, 'utf8');
  } catch { throw new CliAuthError('CLI session file must be an owned private regular file (mode 0600)', 2); }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** An explicit login destination cannot overwrite another kind of private file. */
export function prepareCliSessionDestination(file: string, daemonOrigin: string): string {
  if (!file || file === '-') throw new CliAuthError('--session-file requires a private file path', 2);
  const path = resolve(file), parent = dirname(path);
  try {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const stat = statSync(parent);
    if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0))) throw Error('directory');
    let previousStat;
    try { previousStat = lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (previousStat) {
      if (previousStat.isSymbolicLink()) throw Error('symlink');
      const previous = resolveCliSessionCookie({ OD_SESSION_COOKIE_FILE: path }, readCliSessionFile);
      if (previous?.daemonOrigin !== daemonOrigin) throw Error('origin');
    }
    return path;
  } catch { throw new CliAuthError('session destination must be in an owned directory and may replace only a private session for this daemon', 2); }
}

/** Stage mode 0600 bytes, flush and rename. Never follow a destination symlink. */
export function writeCliSessionFile(file: string, session: DaemonCliSessionDocument): void {
  const path = prepareCliSessionDestination(file, session.daemonOrigin);
  const stage = join(dirname(path), `.${basename(path)}.${randomBytes(12).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    writeFileSync(fd, JSON.stringify(session) + '\n'); fsyncSync(fd); closeSync(fd); fd = undefined;
    renameSync(stage, path);
  } catch { throw new CliAuthError('could not persist the private daemon session file', 2); }
  finally { if (fd !== undefined) closeSync(fd); try { unlinkSync(stage); } catch { /* already renamed */ } }
}
