// Public-GitHub design-system import. F14h §10.4: the `execFile('git', …)`
// this module carried is retired into the F13e/F14c seam
// (`services/project-history/git.ts`): a temporary repo is `init`ed, the
// requested ref is fetched with the seam's neutralized argv (https only, no
// credential), and the tree is materialized through `ls-tree` + `cat-file`
// (never `clone`/`checkout`). `gitBin` stays as a test seam only.

import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { containsSymlink } from '../library-install.js';
import { GIT_TIMEOUTS, GitCommandError, createGitTool, prepareGitHome, type GitTool } from '../services/project-history/git.js';
import { listTreeEntries } from '../services/project-history/read.js';
import { repoRunOpts, type RepoHandle } from '../services/project-history/repo.js';
import {
  LocalDesignSystemImportError,
  type LocalDesignSystemImportOptions,
  type LocalDesignSystemImportResult,
  importLocalDesignSystemProject,
} from './import.js';

export type GitHubDesignSystemImportOptions = Pick<
  LocalDesignSystemImportOptions,
  'craftApplies' | 'importMode' | 'name' | 'now' | 'reservedIds'
> & {
  branch?: string;
  /** Test seam: a fake `git` binary. Production passes `git` (or a seam-owned `GitTool`). */
  gitBin?: string;
  /** Production: the daemon's seam tool (shares `git-home`, CA bundle and neutralization). */
  git?: GitTool;
};

export type ParsedGitHubRepoUrl = {
  cloneUrl: string;
  owner: string;
  repo: string;
};

const SHA_RE = /^[0-9a-f]{40}$/u;

async function toolFor(options: GitHubDesignSystemImportOptions, tmpRoot: string): Promise<GitTool> {
  if (options.git) return options.git;
  const home = await prepareGitHome(path.join(tmpRoot, 'github-import-git-home'), { warn: () => {} });
  return createGitTool({ config: { gitBin: options.gitBin ?? 'git', ...home } });
}

export async function importGitHubDesignSystemProject(
  githubUrl: string,
  tmpRoot: string,
  userDesignSystemsRoot: string,
  options: GitHubDesignSystemImportOptions = {},
): Promise<LocalDesignSystemImportResult> {
  const parsed = parseGitHubRepoUrl(githubUrl);
  const importedAt = (options.now ?? new Date()).toISOString();
  const cloneRoot = path.join(tmpRoot, 'github-design-system-imports');
  await mkdir(cloneRoot, { recursive: true });
  const cloneDir = path.join(
    cloneRoot,
    `${parsed.owner}-${parsed.repo}-${importedAt.replace(/[^0-9a-z]/gi, '')}`,
  );
  const gitDir = `${cloneDir}.git`;
  const branch = cleanBranch(options.branch);

  try {
    const git = await toolFor(options, tmpRoot);
    await mkdir(cloneDir, { recursive: true });
    await mkdir(gitDir, { recursive: true });
    const repo: RepoHandle = { root: cloneDir, gitDir, layout: 'external' };
    await git.run('init', ['-q', '--bare', '--', gitDir], { cwd: cloneRoot, timeoutMs: GIT_TIMEOUTS.commit });
    // Which ref: the named branch, or the remote HEAD (`ls-remote --symref`).
    let ref = branch ? `refs/heads/${branch}` : null;
    if (!ref) {
      const ls = await git.run('ls-remote', ['--symref', '--', parsed.cloneUrl, 'HEAD'], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.lsRemote });
      const m = /^ref: (refs\/heads\/\S+)\tHEAD$/mu.exec(ls.stdout.toString('utf8'));
      ref = m ? m[1]! : 'refs/heads/main';
    }
    await git.run('fetch', ['--no-tags', '--no-write-fetch-head', '--', parsed.cloneUrl, `+${ref}:refs/remotes/origin/import`], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.fetchFull });
    const commit = (await git.run('rev-parse', ['--verify', '--end-of-options', 'refs/remotes/origin/import^{commit}'], repoRunOpts(repo))).stdout.toString('utf8').trim();
    if (!SHA_RE.test(commit)) throw new LocalDesignSystemImportError('BAD_REQUEST', 'could not resolve the repository head');
    // Materialize (plumbing path); a committed symlink is refused up front — the readers follow symlinks.
    const entries = await listTreeEntries(git, repo, commit);
    for (const entry of entries.values()) {
      if (entry.type === 'blob' && entry.mode === '120000') {
        throw new LocalDesignSystemImportError('BAD_REQUEST', 'repository contains symbolic links, which are not allowed');
      }
    }
    for (const entry of entries.values()) {
      if (entry.type !== 'blob' || !(entry.mode === '100644' || entry.mode === '100755')) continue;
      const rel = entry.path.replace(/\\/gu, '/');
      if (rel.split('/').some((seg) => seg === '..' || seg === '.git' || seg === '')) continue;
      const blob = await git.run('cat-file', ['blob', '--end-of-options', entry.sha], { ...repoRunOpts(repo), timeoutMs: GIT_TIMEOUTS.read });
      const target = path.join(cloneDir, rel);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, blob.stdout, { mode: entry.mode === '100755' ? 0o755 : 0o644 });
    }
    if (await containsSymlink(cloneDir)) {
      throw new LocalDesignSystemImportError('BAD_REQUEST', 'repository contains symbolic links, which are not allowed');
    }
    const sourceBranch = branch ?? normalizeDetachedBranch(ref.replace(/^refs\/heads\//u, ''));
    return await importLocalDesignSystemProject(cloneDir, userDesignSystemsRoot, {
      now: new Date(importedAt),
      fallbackName: parsed.repo,
      ...(options.name ? { name: options.name } : {}),
      ...(options.reservedIds ? { reservedIds: options.reservedIds } : {}),
      ...(options.importMode ? { importMode: options.importMode } : {}),
      ...(options.craftApplies ? { craftApplies: options.craftApplies } : {}),
      source: {
        type: 'github',
        url: parsed.cloneUrl,
        commit,
        importedAt,
        ...(sourceBranch ? { branch: sourceBranch } : {}),
      },
    });
  } catch (err) {
    await rm(cloneDir, { recursive: true, force: true });
    if (err instanceof LocalDesignSystemImportError) throw err;
    throw new LocalDesignSystemImportError(
      'BAD_REQUEST',
      `could not import public GitHub repository: ${formatGitError(err)}`,
    );
  } finally {
    await rm(gitDir, { recursive: true, force: true });
  }
}

export function parseGitHubRepoUrl(input: string): ParsedGitHubRepoUrl {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new LocalDesignSystemImportError('BAD_REQUEST', 'GitHub URL must be a valid https://github.com URL');
  }

  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') {
    throw new LocalDesignSystemImportError('BAD_REQUEST', 'only public https://github.com repositories are supported');
  }

  const parts = url.pathname.split('/').filter(Boolean);
  const owner = parts[0];
  const rawRepo = parts[1];
  if (!owner || !rawRepo || parts.length > 2) {
    throw new LocalDesignSystemImportError('BAD_REQUEST', 'GitHub URL must point to a repository root');
  }

  const repo = rawRepo.replace(/\.git$/i, '');
  if (!isGitHubPathSegment(owner) || !isGitHubPathSegment(repo)) {
    throw new LocalDesignSystemImportError('BAD_REQUEST', 'GitHub repository owner/name contains unsupported characters');
  }

  return {
    owner,
    repo,
    cloneUrl: `https://github.com/${owner}/${repo}.git`,
  };
}

function cleanBranch(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (!/^[A-Za-z0-9._/-]+$/.test(trimmed) || trimmed.includes('..') || trimmed.startsWith('/')) {
    throw new LocalDesignSystemImportError('BAD_REQUEST', 'GitHub branch contains unsupported characters');
  }
  return trimmed;
}

function normalizeDetachedBranch(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'HEAD') return undefined;
  return trimmed;
}

function isGitHubPathSegment(value: string): boolean {
  return /^[A-Za-z0-9_.-]+$/.test(value) && !value.startsWith('.') && !value.endsWith('.');
}

function formatGitError(err: unknown): string {
  if (err instanceof GitCommandError) return err.stderr.trim().split('\n').slice(-1)[0] ?? err.message;
  if (typeof err === 'object' && err !== null) {
    const stderr = (err as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string' && stderr.trim()) return stderr.trim().split('\n').slice(-1)[0] ?? stderr.trim();
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  return String(err);
}
