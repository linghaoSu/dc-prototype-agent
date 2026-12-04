// #27 G2 §3.2 — run-start pre-resolution. The references the user wrote in this
// turn (instance URLs, ssh remotes, `…/suffix`, `group/proj#12`) are resolved
// AS the run's actor, through the same seam and the same per-run budget as the
// agent's own reads, and handed to the prompt as facts: readable (pinned sha),
// unreadable (this account cannot read it — 404 and 403 alike), or ambiguous
// (candidates). GitLab being slow or down only costs the facts, never the run:
// the whole step is bounded and failures other than those three are dropped
// (each lease already reported its `gitlab_read` diagnostic).
//
// The same gate decides whether the capability is rendered at all (§3.3): the
// seam's own `status(actor)` says reads are available (OD_AGENT_GITLAB_READ=on;
// multi-user: a GitLab instance and a signed-in actor, who must also carry a
// GitLab identity; single-user (G3): a configured glab / git-credential source),
// and the agent runs in the filesystem profile (a CLI child that can run `od`).

import { extractGitLabReferences, type ExecutionProfile, type GitLabReadPromptContext, type GitLabReferenceFact, type GitLabRepoRef } from '@open-design/contracts';

import type { RunActor } from '../../../auth/principal.js';
import { ProjectHistoryError } from '../../project-history/git.js';
import type { AgentGitLabRead } from './index.js';

export interface AgentGitLabReadPromptInput {
  service: Pick<AgentGitLabRead, 'status' | 'resolve'>;
  /** The instance reads go to (`agentGitLabReadUrl()`: hub URL, or the single-user configured URL). */
  gitlabUrl: string | null;
  multiUser: boolean;
  actor: RunActor | null;
  /** Null for an OD Next task frozen before its run exists (budget then keys on the user). */
  runId: string | null;
  projectId: string | null;
  /** The OD project's own repository (`metadata.gitlab`), if any. */
  ownRepository: { id: number; pathWithNamespace: string } | null;
  executionProfile: ExecutionProfile;
  /** The user-authored text of this turn. */
  userText: string;
  /** Whole-step budget; default 8 s. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 8_000;

function hostOf(gitlabUrl: string): string | null {
  try { return new URL(gitlabUrl).host.toLowerCase(); } catch { return null; }
}

export async function agentGitLabReadPromptContext(input: AgentGitLabReadPromptInput): Promise<GitLabReadPromptContext | null> {
  if (input.executionProfile !== 'filesystem' || !input.gitlabUrl) return null;
  if (!input.service.status(input.actor).available) return null;
  if (input.multiUser && !input.actor?.gitlab) return null;
  const gitlabHost = hostOf(input.gitlabUrl);
  if (!gitlabHost) return null;
  const context: GitLabReadPromptContext = {
    available: true,
    gitlabHost,
    ownRepository: input.ownRepository?.pathWithNamespace ?? null,
    referencedRepositories: [],
  };
  const references = extractGitLabReferences(input.userText, { gitlabUrl: input.gitlabUrl });
  if (references.length === 0) return context;
  const ctx = {
    actor: input.actor,
    runId: input.runId,
    projectId: input.projectId,
    ownRepositoryId: input.ownRepository?.id ?? null,
    preResolution: true,
  };
  const facts: Array<GitLabReferenceFact | null> = references.map(() => null);
  const budgetMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + budgetMs;
  const work = (async () => {
    // Sequential: they share the run's lease budget with everything after. No
    // new lease starts once the deadline passed (the prompt is already built).
    for (const [index, reference] of references.entries()) {
      if (Date.now() >= deadline) return;
      try {
        const resolution = await input.service.resolve(ctx, reference);
        facts[index] = {
          reference,
          state: 'readable',
          repository: resolution.repository.pathWithNamespace,
          ref: resolution.ref,
          sha: resolution.sha,
          isOwnProject: resolution.repository.isOwnProject,
        };
      } catch (err) {
        const code = err instanceof ProjectHistoryError ? err.code : null;
        if (code === 'GITLAB_REF_AMBIGUOUS') {
          const candidates = (err as ProjectHistoryError).details?.candidates;
          facts[index] = { reference, state: 'ambiguous', candidates: Array.isArray(candidates) ? (candidates as GitLabRepoRef[]).map((c) => c.pathWithNamespace) : [] };
        } else if (code === 'GITLAB_REPO_UNAVAILABLE' || code === 'GITLAB_REF_NOT_FOUND') {
          facts[index] = { reference, state: 'unreadable' };
        }
        // Anything else (another instance, GitLab down, rate limited, revoked
        // session): no fact — "your account cannot read it" would be untrue.
      }
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(resolve, budgetMs); })]);
  if (timer) clearTimeout(timer);
  context.referencedRepositories = facts.filter((fact): fact is GitLabReferenceFact => fact !== null);
  return context;
}
