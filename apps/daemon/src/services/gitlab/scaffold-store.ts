// F14d §3.2/§3.5 — SQLite accessors for the scaffold state machine and the
// single-use `BootstrapTicket`. `claimBootstrapTicket` is the ONLY minter of
// the ticket brand (guard G8), and it succeeds only while the row is at
// `state='pending' AND step='bootstrap'` — one SQL CAS, no in-memory flag.

import type { GitLabScaffoldStatus, GitLabScaffoldStep } from '@open-design/contracts';

import {
  claimProjectGitLabBootstrap,
  deleteProjectGitLabScaffold,
  getProject,
  getProjectGitLabScaffold,
  getDesignSystemGitLab,
  listPendingProjectGitLabScaffolds,
  updateProject,
  upsertProjectGitLabScaffold,
  upsertDesignSystemGitLab,
  type ProjectGitLabScaffoldRow,
} from '../../db.js';
import { ProjectHistoryError } from '../project-history/git.js';
import { patchScaffoldMetadata } from './connect.js';
import { designSystemIdFromCloneId } from '../design-systems/gitlab/layout.js';

declare const ticketBrand: unique symbol;
/** Proof that the scaffold row was at step `bootstrap` when the push was requested. */
export type BootstrapTicket = { readonly projectId: string; readonly claimedAt: number; readonly [ticketBrand]: true };

/** Tickets minted by `claimBootstrapTicket` in this process; a structurally identical object forged elsewhere is not in it. */
const minted = new WeakSet<object>();

/** J1: only a ticket the store minted (its SQL CAS succeeded) is accepted by `GitRemote.pushBootstrap`. */
export function isMintedBootstrapTicket(ticket: unknown): ticket is BootstrapTicket {
  return typeof ticket === 'object' && ticket !== null && minted.has(ticket);
}

export class ScaffoldStoreError extends ProjectHistoryError {
  constructor(code: 'GITLAB_BOOTSTRAP_CLOSED' | 'SCAFFOLD_IN_PROGRESS' | 'PROJECT_SCAFFOLD_PENDING', status: 409, message: string, details?: Record<string, unknown>) {
    super(code, status, message, details);
    this.name = 'ScaffoldStoreError';
  }
}

export interface ScaffoldStore {
  get(projectId: string): ProjectGitLabScaffoldRow | null;
  /** Creates the row at `pending/verify_access` (attempt 1) or returns the existing one. `input` (the create body + template snapshot) is persisted for retries after a restart. */
  begin(projectId: string, now: number, input?: unknown): ProjectGitLabScaffoldRow;
  /** The persisted create input, or null (pre-persistence rows). */
  input<T>(projectId: string): T | null;
  /** F14i: a connect retry re-preflights; the fresh input replaces the persisted one (same row, same step). */
  replaceInput(projectId: string, input: unknown): void;
  /** Moves to `pending/<step>`, also writing the read model into `metadata.gitlab.scaffold`. */
  setStep(projectId: string, step: GitLabScaffoldStep, now: number, patch?: Partial<Pick<ProjectGitLabScaffoldRow, 'gitlabProjectId' | 'pathWithNamespace' | 'bootstrapSha'>>): ProjectGitLabScaffoldRow;
  fail(projectId: string, step: GitLabScaffoldStep, code: string, now: number): ProjectGitLabScaffoldRow;
  ready(projectId: string, now: number, warnings?: string[]): ProjectGitLabScaffoldRow;
  /** `state='failed'` → `pending` at the same step, attempt+1. */
  retry(projectId: string, now: number): ProjectGitLabScaffoldRow;
  /** UPDATE … WHERE state='pending' AND step='bootstrap'; 0 rows → GITLAB_BOOTSTRAP_CLOSED. */
  claimBootstrapTicket(projectId: string): BootstrapTicket;
  /** Every `pending` row older than `olderThanMs` that `orphaned(id)` confirms → `failed{step, DAEMON_RESTARTED}`. */
  failStalePending(now: number, olderThanMs: number, orphaned?: (projectId: string) => boolean): string[];
  remove(projectId: string): void;
  /** The read model as it should appear in `metadata.gitlab.scaffold`. */
  readModel(row: ProjectGitLabScaffoldRow, warnings?: string[]): GitLabScaffoldStatus;
}

export interface ScaffoldStoreDeps {
  db: Parameters<typeof getProjectGitLabScaffold>[0];
  now?: () => number;
}

export function createScaffoldStore(deps: ScaffoldStoreDeps): ScaffoldStore {
  const { db } = deps;
  const now = deps.now ?? Date.now;

  function readModel(row: ProjectGitLabScaffoldRow, warnings?: string[]): GitLabScaffoldStatus {
    return {
      state: row.state,
      step: row.step as GitLabScaffoldStep,
      code: row.state === 'failed' ? row.lastErrorCode : null,
      attempt: row.attempt,
      updatedAt: row.updatedAt,
      ...(warnings && warnings.length > 0 ? { warnings } : {}),
    };
  }

  /** Mirrors the row into `metadata.gitlab.scaffold` (daemon-written read model). */
  function mirror(row: ProjectGitLabScaffoldRow, extra: Record<string, unknown> = {}, warnings?: string[]): void {
    const project = getProject(db, row.projectId);
    if (!project) return;
    const metadata = (project.metadata ?? {}) as Record<string, unknown>;
    const next = patchScaffoldMetadata(metadata, { ...extra, scaffold: readModel(row, warnings) });
    if (!next) return;
    updateProject(db, row.projectId, {
      metadata: next,
      updatedAt: row.updatedAt,
    });
  }

  return {
    get: (projectId) => getProjectGitLabScaffold(db, projectId),
    begin(projectId, at, input) {
      const existing = getProjectGitLabScaffold(db, projectId);
      if (existing) {
        if (input !== undefined && existing.inputJson === null) return upsertProjectGitLabScaffold(db, { projectId, inputJson: JSON.stringify(input), updatedAt: existing.updatedAt });
        return existing;
      }
      const row = upsertProjectGitLabScaffold(db, { projectId, state: 'pending', step: 'verify_access', attempt: 1, updatedAt: at, ...(input !== undefined ? { inputJson: JSON.stringify(input) } : {}) });
      mirror(row);
      return row;
    },
    input<T>(projectId: string): T | null {
      const raw = getProjectGitLabScaffold(db, projectId)?.inputJson;
      if (!raw) return null;
      try { return JSON.parse(raw) as T; } catch { return null; }
    },
    replaceInput(projectId, input) {
      const existing = getProjectGitLabScaffold(db, projectId);
      if (!existing) return;
      upsertProjectGitLabScaffold(db, { projectId, inputJson: JSON.stringify(input), updatedAt: existing.updatedAt });
    },
    setStep(projectId, step, at, patch = {}) {
      const row = upsertProjectGitLabScaffold(db, { projectId, state: 'pending', step, lastErrorCode: null, updatedAt: at, ...patch });
      const extra: Record<string, unknown> = {};
      if (patch.gitlabProjectId !== undefined && patch.gitlabProjectId !== null) extra.projectId = patch.gitlabProjectId;
      if (patch.pathWithNamespace) extra.pathWithNamespace = patch.pathWithNamespace;
      mirror(row, extra);
      return row;
    },
    fail(projectId, step, code, at) {
      const row = upsertProjectGitLabScaffold(db, { projectId, state: 'failed', step, lastErrorCode: code, updatedAt: at });
      mirror(row);
      return row;
    },
    ready(projectId, at, warnings) {
      return db.transaction(() => {
        const row = upsertProjectGitLabScaffold(db, { projectId, state: 'ready', step: 'probe_pages', lastErrorCode: null, updatedAt: at });
        mirror(row, {}, warnings);
        const designSystemId = designSystemIdFromCloneId(projectId);
        if (designSystemId && getDesignSystemGitLab(db, designSystemId) && row.gitlabProjectId && row.pathWithNamespace) {
          upsertDesignSystemGitLab(db, { designSystemId, gitlabProjectId: row.gitlabProjectId, pathWithNamespace: row.pathWithNamespace, updatedAt: at });
        }
        return row;
      })();
    },
    retry(projectId, at) {
      const existing = getProjectGitLabScaffold(db, projectId);
      if (!existing) throw new ProjectHistoryError('PROJECT_NOT_GITLAB', 404, 'this project has no team-space setup to retry');
      if (existing.state === 'pending') throw new ScaffoldStoreError('SCAFFOLD_IN_PROGRESS', 409, 'the team space is still being set up');
      if (existing.state === 'ready') throw new ScaffoldStoreError('SCAFFOLD_IN_PROGRESS', 409, 'the team space is already set up');
      const row = upsertProjectGitLabScaffold(db, { projectId, state: 'pending', step: existing.step as GitLabScaffoldStep, attempt: existing.attempt + 1, lastErrorCode: null, bootstrapClaimedAt: null, updatedAt: at });
      mirror(row);
      return row;
    },
    claimBootstrapTicket(projectId) {
      const claimedAt = claimProjectGitLabBootstrap(db, projectId, now());
      if (claimedAt === null) throw new ScaffoldStoreError('GITLAB_BOOTSTRAP_CLOSED', 409, 'the team version has already been started; nothing may be pushed to it directly', { projectId });
      const ticket = Object.freeze({ projectId, claimedAt }) as unknown as BootstrapTicket;
      minted.add(ticket);
      return ticket;
    },
    failStalePending(at, olderThanMs, orphaned = () => true) {
      const flipped: string[] = [];
      for (const row of listPendingProjectGitLabScaffolds(db)) {
        if (at - row.updatedAt < olderThanMs) continue;
        if (!orphaned(row.projectId)) continue;
        const failed = upsertProjectGitLabScaffold(db, { projectId: row.projectId, state: 'failed', step: row.step, lastErrorCode: 'DAEMON_RESTARTED', updatedAt: at });
        mirror(failed);
        flipped.push(row.projectId);
      }
      return flipped;
    },
    remove: (projectId) => deleteProjectGitLabScaffold(db, projectId),
    readModel,
  };
}
