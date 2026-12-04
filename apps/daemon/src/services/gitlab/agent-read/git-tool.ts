// #27 §1.3 #2 — the read seam's git tool. Built from `createGitTool` with a
// narrowed verb set, so `push` / `tag` / `update-ref` / `remote` cannot be
// called on it at all (they answer "not allowlisted" without spawning). G2's
// clone-ro materialisation uses exactly these verbs: `init` a throwaway git
// dir, `fetch --depth 1 <url> <sha>` with the leased credential, read the tree
// back with `ls-tree` / `cat-file`.

import { createGitTool, type CreateGitToolOptions, type GitSubcommand, type GitTool } from '../../project-history/git.js';

export const AGENT_READ_GIT_SUBCOMMANDS = ['init', 'fetch', 'ls-remote', 'ls-tree', 'cat-file', 'rev-parse'] as const satisfies readonly GitSubcommand[];

/** Verbs that write refs, objects or remotes; none may ever join the read set. */
const WRITE_GIT_SUBCOMMANDS: ReadonlySet<GitSubcommand> = new Set<GitSubcommand>([
  'push', 'tag', 'update-ref', 'remote', 'commit-tree', 'symbolic-ref', 'update-index', 'read-tree', 'write-tree',
  'hash-object', 'unpack-objects', 'pack-objects', 'gc', 'merge-tree',
]);

export function createAgentReadGitTool(options: Omit<CreateGitToolOptions, 'subcommands'> & { subcommands?: readonly GitSubcommand[] }): GitTool {
  const subcommands = options.subcommands ?? AGENT_READ_GIT_SUBCOMMANDS;
  const writes = subcommands.filter((verb) => WRITE_GIT_SUBCOMMANDS.has(verb) || !(AGENT_READ_GIT_SUBCOMMANDS as readonly string[]).includes(verb));
  if (writes.length > 0) throw new Error(`the GitLab read seam may not use git ${writes.join(', ')}`);
  return createGitTool({ ...options, subcommands });
}
