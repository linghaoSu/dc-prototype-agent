// #27 G2 — a fetched snapshot without a network: a local bare repository with
// one commit, shaped like `fetchSnapshot`'s result, so the isolation suites can
// materialise into each kind's real run scratch dir and check `release`.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAgentReadGitTool } from '../../../src/services/gitlab/agent-read/git-tool.js';
import type { FetchedSnapshot } from '../../../src/services/gitlab/agent-read/clone.js';
import { prepareGitHome, type GitTool } from '../../../src/services/project-history/git.js';

export async function localSnapshot(files: Record<string, string> = { 'README.md': '# app\n', 'src/App.tsx': 'export {};\n' }): Promise<{ git: GitTool; sha: string; fetched: FetchedSnapshot; root: string }> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'od-snapshot-fixture-'));
  const gitDir = path.join(root, 'snapshot.git');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: root, GIT_AUTHOR_NAME: 's', GIT_AUTHOR_EMAIL: 's@x', GIT_COMMITTER_NAME: 's', GIT_COMMITTER_EMAIL: 's@x' };
  const g = (args: string[], input?: string) => execFileSync('git', args, { cwd: gitDir, env, ...(input !== undefined ? { input } : {}) }).toString('utf8').trim();
  execFileSync('git', ['init', '--bare', '--quiet', gitDir], { env });
  const index = path.join(root, 'index');
  for (const [file, content] of Object.entries(files)) {
    const blob = g(['hash-object', '-w', '--stdin'], content);
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { cwd: gitDir, env: { ...env, GIT_INDEX_FILE: index } });
  }
  const tree = execFileSync('git', ['write-tree'], { cwd: gitDir, env: { ...env, GIT_INDEX_FILE: index } }).toString('utf8').trim();
  const sha = g(['commit-tree', tree, '-m', 'fixture']);
  const home = await prepareGitHome(path.join(root, 'data'), { warn: () => {} });
  return {
    git: createAgentReadGitTool({ config: { gitBin: 'git', ...home } }),
    sha,
    root,
    fetched: { gitDir, discard: async () => { rmSync(gitDir, { recursive: true, force: true }); } },
  };
}
