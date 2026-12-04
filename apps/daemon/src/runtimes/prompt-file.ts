import { promises as fs, constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RuntimeAgentDef } from './types.js';

export type PreparedPromptFile = {
  path: string;
  cleanup: () => Promise<void>;
};

/**
 * Write the composed prompt for an agent that reads it from a file.
 *
 * F13c: `opts.baseDir` places the temp directory under the run's
 * execution-isolation `runTmpDir` (host side) so the file is bind-mounted
 * into an isolated subject; the default stays `os.tmpdir()` (process mode,
 * unchanged). The file is created `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW`, mode
 * 0600: a symlink planted at the path by an agent-writable tree can never
 * redirect the daemon's write, and a pre-existing file is refused rather than
 * overwritten.
 */
export async function preparePromptFileForAgent(
  def: RuntimeAgentDef | null | undefined,
  prompt: string,
  label: string,
  opts: { baseDir?: string } = {},
): Promise<PreparedPromptFile | null> {
  if (!def?.promptViaFile) return null;

  const safeLabel = label.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 80) || 'prompt';
  const dir = await fs.mkdtemp(path.join(opts.baseDir ?? os.tmpdir(), `od-${def.id}-${safeLabel}-`));
  const filePath = path.join(dir, 'prompt.md');
  await writeNoFollowExclusive(filePath, prompt);

  return {
    path: filePath,
    cleanup: async () => {
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

/** `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW`, 0600. Throws `EEXIST`/`ELOOP` instead of following a planted link. */
export async function writeNoFollowExclusive(filePath: string, contents: string, mode = 0o600): Promise<void> {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await fs.open(filePath, flags, mode);
  try {
    await handle.writeFile(contents, { encoding: 'utf8' });
  } finally {
    await handle.close();
  }
}
