// F14f §5.2 — `reportReviewEvent`: after a GitLab review call succeeded, tell
// the hub so it can drop a targeted message-center row per recipient and one
// `workspace-event { type:'review-changed' }` for daemons showing other
// projects. Best-effort by construction (R8): a hub miss is logged, never
// surfaced into the action, and the daemon holds nothing between calls. The
// requester's control key rides the call (odc_), never a GitLab token.

import type { ReviewEventKind } from '@open-design/contracts';

import type { RunActor } from '../../auth/principal.js';
import type { GitLabProjectRecord } from './clone.js';
import type { PublishContext } from './publish.js';

export interface ReviewEventReport {
  iid: number;
  kind: ReviewEventKind;
  title: string;
  authorGitlabId: number;
  lineTitle: string;
  /** `merged`: the approvers proven for the merged head, so they are told too. */
  approverGitlabIds?: number[];
}

export interface ReviewEventHub {
  /** `POST /api/v1/collab/projects/:projectId/review-events` with `x-design-loom-workspace-id`. */
  postReviewEvent(controlKey: string, workspaceId: string, projectId: string, body: Record<string, unknown>): Promise<{ status: number; body?: unknown }>;
}

export interface ReviewEventReporterDeps {
  hub: ReviewEventHub | null;
  projectName: (projectId: string) => string;
  timeoutMs?: number;
  log?: (message: string) => void;
}

export type ReviewEventReporter = (actor: RunActor, project: GitLabProjectRecord, ctx: PublishContext, event: ReviewEventReport) => Promise<void>;

export function createReviewEventReporter(deps: ReviewEventReporterDeps): ReviewEventReporter {
  const log = deps.log ?? ((m: string) => console.warn(m));
  return async (actor, project, ctx, event) => {
    const workspaceId = project.metadata.gitlab.workspaceId ?? null;
    if (!deps.hub || !ctx.controlKey || !workspaceId) return;
    try {
      // The hub derives the actor from the control key's principal and templates the
      // CTA from `:projectId` + `iid`; only the labels the daemon owns travel, plus the
      // approver ids a merged notice also goes to (the hub keeps only workspace members).
      const result = await deps.hub.postReviewEvent(ctx.controlKey, workspaceId, project.id, {
        iid: event.iid,
        kind: event.kind,
        authorGitlabId: event.authorGitlabId,
        projectName: deps.projectName(project.id),
        lineTitle: event.lineTitle,
        reviewTitle: event.title,
        ...(event.approverGitlabIds ? { approverGitlabIds: event.approverGitlabIds } : {}),
      });
      if (result.status < 200 || result.status >= 300) log(`[gitlab-review] hub declined review event ${event.kind} for ${project.id}!${event.iid}: ${result.status}`);
    } catch (err) {
      log(`[gitlab-review] review event ${event.kind} for ${project.id}!${event.iid} not delivered: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}
