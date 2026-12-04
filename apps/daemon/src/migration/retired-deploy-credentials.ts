// Removes the provider tokens the retired Vercel / Cloudflare Pages deploy
// feature stored (removed 2026-11-13). That feature kept them in
// `<OD_USER_STATE_DIR or ~/.open-design>/{vercel,cloudflare-pages}.json`,
// outside the daemon data root. Nothing reads those files any more, so a
// stale API token would otherwise sit on disk forever.
//
// This is a deletion of a retired feature's leftovers, not a data path: the
// location is spelled here only so the files can be found and removed, and
// nothing may ever be written to it (AGENTS.md, "Daemon data directory
// contract"). Idempotent: running it again finds nothing and stays silent.

import { rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const RETIRED_DEPLOY_CREDENTIAL_FILES = ['vercel.json', 'cloudflare-pages.json'] as const;

export interface RetiredDeployCredentialsInput {
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  log?: (line: string) => void;
}

/** The directory the removed feature resolved, exactly as it did. */
export function retiredDeployCredentialsDir(env: NodeJS.ProcessEnv, homedir: () => string): string {
  return env.OD_USER_STATE_DIR || path.join(homedir(), '.open-design');
}

/** Deletes whichever of the two files exist. Logs one line when it removed something; never throws. */
export async function removeRetiredDeployCredentials(input: RetiredDeployCredentialsInput = {}): Promise<string[]> {
  const log = input.log ?? ((line: string) => console.log(line));
  try {
    const dir = retiredDeployCredentialsDir(input.env ?? process.env, input.homedir ?? os.homedir);
    const removed: string[] = [];
    for (const name of RETIRED_DEPLOY_CREDENTIAL_FILES) {
      const file = path.join(dir, name);
      try {
        if (!(await stat(file)).isFile()) continue;
        await rm(file, { force: true });
        removed.push(file);
      } catch {
        // Absent or unreadable: nothing to remove.
      }
    }
    if (removed.length > 0) {
      log(`[od] removed stored credentials of the retired deploy feature: ${removed.map((file) => path.basename(file)).join(', ')}`);
    }
    return removed;
  } catch {
    return [];
  }
}
