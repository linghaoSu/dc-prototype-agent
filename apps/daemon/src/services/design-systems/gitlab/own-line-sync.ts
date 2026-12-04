// F14h §3.2 — design-system edits land on the editor's own line. A catalogue
// edit of a GitLab-backed design system (rename, body save, accepted revision,
// token rebuild) is expressed as changes to specific files and applied to the
// requester's clone of `ds-<id>`: the clone's current content is the starting
// point, so an agent's newer work in the clone is never overwritten. The
// catalogue is never the source of a commit; it is updated from the committed
// content (`afterCommit`) or by the next refresh.
//
// Change kinds:
//   write     — whole-file content (text or binary) written as given
//   delete    — the file is removed and the deletion committed
//   merge     — three-way text merge of `mine` against `base` onto the clone;
//               a conflict refuses the whole edit with DS_CATALOGUE_STALE
//   transform — a field-level change computed from the clone's current text
//               (manifest `name`, the DESIGN.md first heading)
//
// Lock order (deadlock-free with the clone's after-fetch hook, which runs under
// the clone lock and then takes the catalogue lock): clone repo lock, then the
// per-design-system catalogue lock. The push runs after both are released.

import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { RunActor } from '../../../auth/principal.js';
import { writeManagedProjectFileNoFollow } from '../../execution-isolation/nofollow.js';
import type { OwnLineService } from '../../gitlab/own-line.js';
import { ProjectHistoryError, type GitTool } from '../../project-history/git.js';
import { formatCommitMessage } from '../../project-history/message.js';
import { readBlob } from '../../project-history/read.js';
import { changedLinesFor, commitStaged, readHead, stagePaths, withRepoLock, type RepoLimits } from '../../project-history/repo.js';
import type { DesignSystemGitLabRecord } from './layout.js';
import { mergeText } from './text-merge.js';

export type DesignSystemEditChange =
  | { path: string; op: 'write'; content: string | Buffer }
  | { path: string; op: 'delete' }
  | { path: string; op: 'merge'; base: string; mine: string }
  | { path: string; op: 'transform'; apply: (current: string | null) => string | null };

export interface DesignSystemEditOutcome {
  /** The own-line version recorded, or null when the clone already had this content. */
  sha: string | null;
  /** Final content of every changed path as committed (null = absent). */
  files: Map<string, Buffer | null>;
}

export interface DesignSystemOwnLineSyncDeps {
  git: GitTool;
  ownLine: Pick<OwnLineService, 'ensure' | 'push'>;
  limits: RepoLimits;
  /** The default-branch commit the catalogue was last refreshed from; null for a catalogue that never was. */
  catalogueBase: (ds: DesignSystemGitLabRecord) => Promise<string | null>;
  /** Fetches through the clone service so the after-fetch catalogue refresh runs (forced, unthrottled). */
  refreshCatalogue: (actor: RunActor, ds: DesignSystemGitLabRecord) => Promise<void>;
  /** The per-design-system catalogue lock shared by every catalogue writer and refresh. */
  withCatalogueLock: <T>(ds: DesignSystemGitLabRecord, fn: () => Promise<T>) => Promise<T>;
  now?: () => number;
  log?: (message: string) => void;
}

export interface DesignSystemEditInput {
  title: string;
  /** Computed under both locks, from the catalogue as it is at that moment. */
  plan: () => Promise<DesignSystemEditChange[]>;
  /** Runs under both locks after the commit; updates the catalogue from the committed content. */
  afterCommit?: (outcome: DesignSystemEditOutcome) => Promise<void>;
}

export interface DesignSystemOwnLineSync {
  applyEdit(actor: RunActor, ds: DesignSystemGitLabRecord, input: DesignSystemEditInput): Promise<DesignSystemEditOutcome>;
}

export function catalogueStale(message: string, details?: Record<string, unknown>): ProjectHistoryError {
  return new ProjectHistoryError('DS_CATALOGUE_STALE', 409, message, { retryable: false, ...(details ?? {}) });
}

function assertEditPath(rel: string): string[] {
  const parts = rel.split('/');
  if (!rel || rel.includes('\\') || rel.startsWith('/') || parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw new ProjectHistoryError('DS_PACKAGE_INVALID', 400, 'invalid design-system package path');
  }
  // Daemon-local catalogue state never enters the repository.
  if (parts[0] === 'revisions' || parts[0] === 'metadata.json' || parts.some((part) => part.startsWith('.od-'))) {
    throw new ProjectHistoryError('DS_PACKAGE_INVALID', 400, 'daemon-local design-system files are not part of the package');
  }
  return parts;
}

/** The clone work tree is agent-writable: never follow a symlink anywhere on the path. */
async function regularFileOrAbsent(root: string, parts: string[]): Promise<Buffer | null> {
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const st = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    });
    if (!st) return null;
    const last = index === parts.length - 1;
    if (st.isSymbolicLink() || (last ? !st.isFile() : !st.isDirectory())) {
      throw catalogueStale('a file of this design system changed shape in your copy; refresh and try again', { path: parts.join('/') });
    }
  }
  return fs.readFile(current);
}

async function mkdirNoFollow(root: string, parts: string[]): Promise<void> {
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const st = await fs.lstat(current).catch(() => null);
    if (st && (st.isSymbolicLink() || !st.isDirectory())) {
      throw catalogueStale('a folder of this design system changed shape in your copy; refresh and try again', { path: parts.join('/') });
    }
    if (!st) await fs.mkdir(current);
  }
}

export function createDesignSystemOwnLineSync(deps: DesignSystemOwnLineSyncDeps): DesignSystemOwnLineSync {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(m));

  async function applyEdit(actor: RunActor, ds: DesignSystemGitLabRecord, input: DesignSystemEditInput): Promise<DesignSystemEditOutcome> {
    // A catalogue that never recorded its team commit may predate the team
    // version; refresh it (outside the locks: the fetch hook takes them) first.
    if (!(await deps.catalogueBase(ds))) {
      await deps.refreshCatalogue(actor, ds);
    }
    const { repo, ref } = await deps.ownLine.ensure(actor, ds);
    let key = repo.gitDir;
    try { key = await fs.realpath(repo.gitDir); } catch { /* keep */ }
    const outcome = await withRepoLock(key, () => deps.withCatalogueLock(ds, async (): Promise<DesignSystemEditOutcome> => {
      if (!(await deps.catalogueBase(ds))) {
        throw catalogueStale('this design system is out of date with its team version; refresh it from the team and try again');
      }
      const head = await readHead(deps.git, repo);
      const changes = await input.plan();
      const files = new Map<string, Buffer | null>();
      const pending: Array<{ path: string; parts: string[]; next: Buffer | null }> = [];
      for (const change of changes) {
        const parts = assertEditPath(change.path);
        const currentBytes = await regularFileOrAbsent(repo.root, parts);
        const current = currentBytes ? currentBytes.toString('utf8') : null;
        let next: Buffer | null;
        if (change.op === 'write') {
          next = typeof change.content === 'string' ? Buffer.from(change.content, 'utf8') : change.content;
        } else if (change.op === 'delete') {
          next = null;
        } else if (change.op === 'transform') {
          const text = change.apply(current);
          next = text === null ? null : Buffer.from(text, 'utf8');
        } else if (current === null) {
          // Absent in the clone: a new file, or one the team removed meanwhile.
          if (change.base !== '' && change.mine !== change.base) {
            throw catalogueStale('this design system changed in your copy since this edit was prepared; refresh it from the team and try again', { path: change.path });
          }
          next = change.base === '' ? Buffer.from(change.mine, 'utf8') : null;
        } else {
          const merged = mergeText(change.base, change.mine, current);
          if (!merged.ok) {
            throw catalogueStale('this edit conflicts with newer changes to the design system; refresh it from the team and try again', { path: change.path });
          }
          next = Buffer.from(merged.text, 'utf8');
        }
        files.set(change.path, next);
        const same = next === null ? currentBytes === null : currentBytes !== null && currentBytes.equals(next);
        if (!same) pending.push({ path: change.path, parts, next });
      }
      if (pending.length === 0) {
        const unchanged = { sha: null, files };
        await input.afterCommit?.(unchanged);
        return unchanged;
      }
      const inHead = new Set<string>();
      if (head) {
        for (const p of pending) {
          const present = await readBlob(deps.git, repo, head, p.path).then(() => true, (err) => {
            if (err instanceof ProjectHistoryError && err.code === 'HISTORY_FILE_NOT_IN_VERSION') return false;
            throw err;
          });
          if (present) inHead.add(p.path);
        }
      }
      for (const p of pending) {
        const target = path.join(repo.root, ...p.parts);
        if (p.next === null) {
          await fs.rm(target, { force: true });
        } else {
          await mkdirNoFollow(repo.root, p.parts.slice(0, -1));
          await writeManagedProjectFileNoFollow(target, p.next);
        }
      }
      const staging = await stagePaths(deps.git, repo, pending.map((p) => p.path), deps.limits, inHead);
      const refused = staging.skipped.filter((s) => pending.some((p) => p.path === s.path));
      if (refused.length > 0) log(`[ds-gitlab] ${ds.designSystemId}: edit skipped ${refused.map((s) => `${s.path} (${s.reason})`).join(', ')}`);
      if (staging.staged.length === 0) {
        const unchanged = { sha: null, files };
        await input.afterCommit?.(unchanged);
        return unchanged;
      }
      const message = formatCommitMessage({ type: 'edit', title: input.title, kind: 'edit', actor: actor.hubUserId, work: ref.slug, changed: changedLinesFor(staging.staged) });
      const identity = { name: actor.displayName ?? actor.username, email: actor.email ?? `${actor.hubUserId}@users.noreply.localhost`, date: Math.floor(now() / 1000) };
      const out = await commitStaged(deps.git, { repo, staged: staging.staged, message, author: identity, committer: identity, parent: head, indexTag: 'ds-edit', ref: ref.ref });
      const result = { sha: out.kind === 'committed' ? out.sha : null, files };
      await input.afterCommit?.(result);
      return result;
    }));
    if (outcome.sha) {
      await deps.ownLine.push(actor, ds, { versionId: outcome.sha, trigger: 'edit', ref: ref.ref })
        .catch((err) => log(`[ds-gitlab] ${ds.designSystemId}: push after edit failed: ${err instanceof Error ? err.message : String(err)}`));
    }
    return outcome;
  }

  return { applyEdit };
}
