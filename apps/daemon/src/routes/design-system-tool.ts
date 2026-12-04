import type { Express, Request, Response } from 'express';

import type { ToolTokenGrant } from '../tool-tokens.js';
import {
  designSystemCatalogueMissing,
  readDesignSystemAssetBundle,
  readDesignSystemPullFile,
} from '../design-systems/index.js';
import { NativeWorkspaceAuthorityError } from '../services/native-workspace-authority.js';

type ProjectRecord = {
  id: string;
  designSystemId?: string | null;
};

type SendApiError = (
  res: Response,
  status: number,
  code: string,
  message: string,
  extras?: Record<string, unknown>,
) => void;

export type RegisterDesignSystemToolRoutesDeps = {
  auth: {
    authorizeToolRequest: (req: Request, res: Response, operation: string) => ToolTokenGrant | null;
    /**
     * Whether the granting run's actor can see `designSystemId` in the same
     * catalogue partition the run's prompt resolved it from, and the
     * user-installed root that partition reads from. `null` = not visible.
     * The project row naming a design system is not authority on its own: on
     * a multi-user daemon it can name a resource only another member sees.
     * May throw `NativeWorkspaceAuthorityError` when that cannot be verified.
     */
    authorizeDesignSystemRead: (
      grant: ToolTokenGrant,
      designSystemId: string,
    ) => Promise<{ userRoot: string } | null>;
  };
  /**
   * F14h: a design system that lives in GitLab has no catalogue until its
   * first fetch lands. While that is the case a missing file is "not yet",
   * not "not there": the route answers 503 DESIGN_SYSTEM_PREPARING and asks
   * the host to start (or join) the materialization for the run's actor.
   */
  gitlab?: {
    livesInGitLab: (designSystemId: string) => boolean;
    warmCatalogue: (grant: ToolTokenGrant, designSystemId: string) => void;
  };
  http: {
    sendApiError: SendApiError;
  };
  paths: {
    DESIGN_SYSTEMS_DIR: string;
    USER_DESIGN_SYSTEMS_DIR: string;
  };
  projects: {
    getProject: (id: string) => ProjectRecord | null | undefined;
  };
};

/** Seconds the CLI tells the agent to wait before asking again. */
export const DESIGN_SYSTEM_PREPARING_RETRY_AFTER_SEC = 5;

export function registerDesignSystemToolRoutes(
  app: Express,
  ctx: RegisterDesignSystemToolRoutesDeps,
): void {
  const { authorizeToolRequest } = ctx.auth;
  const { sendApiError } = ctx.http;

  /**
   * Shared head of both tool routes: the grant, the project's active design
   * system, the id check and visibility. Returns the roots to read from, or
   * null once a response has been sent.
   */
  async function resolveActiveDesignSystem(
    req: Request,
    res: Response,
  ): Promise<{ grant: ToolTokenGrant; designSystemId: string; userRoot: string } | null> {
    const grant = authorizeToolRequest(req, res, 'design-systems:read');
    if (!grant) return null;

    const project = ctx.projects.getProject(grant.projectId);
    const activeDesignSystemId = project?.designSystemId;
    if (!activeDesignSystemId) {
      sendApiError(res, 404, 'DESIGN_SYSTEM_NOT_FOUND', 'project has no active design system');
      return null;
    }

    const requestedDesignSystemId = typeof req.body?.designSystemId === 'string'
      ? req.body.designSystemId
      : undefined;
    if (requestedDesignSystemId !== undefined && requestedDesignSystemId !== activeDesignSystemId) {
      sendApiError(res, 403, 'DESIGN_SYSTEM_DENIED', 'designSystemId is derived from the tool token project', {
        details: { requestedDesignSystemId, activeDesignSystemId },
      });
      return null;
    }

    const visible = await ctx.auth.authorizeDesignSystemRead(grant, activeDesignSystemId);
    if (!visible) {
      sendApiError(res, 403, 'DESIGN_SYSTEM_DENIED', 'design system is not visible to this run');
      return null;
    }
    return { grant, designSystemId: activeDesignSystemId, userRoot: visible.userRoot };
  }

  /** True (and answered) when the design system is still being materialized. */
  async function answerIfPreparing(
    res: Response,
    active: { grant: ToolTokenGrant; designSystemId: string; userRoot: string },
  ): Promise<boolean> {
    if (!ctx.gitlab?.livesInGitLab(active.designSystemId)) return false;
    if (!(await designSystemCatalogueMissing(active.userRoot, active.designSystemId))) return false;
    ctx.gitlab.warmCatalogue(active.grant, active.designSystemId);
    sendApiError(
      res,
      503,
      'DESIGN_SYSTEM_PREPARING',
      'this design system is still being prepared from GitLab; try again in a few seconds',
      { retryable: true, details: { retryable: true, retryAfterSec: DESIGN_SYSTEM_PREPARING_RETRY_AFTER_SEC } },
    );
    return true;
  }

  function answerError(res: Response, error: unknown): void {
    if (error instanceof NativeWorkspaceAuthorityError) {
      return error.status === 403
        ? sendApiError(res, 403, 'DESIGN_SYSTEM_DENIED', 'design system is not visible to this run')
        : sendApiError(res, 503, 'HUB_UNAVAILABLE', error.message, { retryable: true });
    }
    if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'DESIGN_SYSTEM_ASSETS_TOO_LARGE') {
      return sendApiError(res, 413, 'DESIGN_SYSTEM_ASSETS_TOO_LARGE', (error as Error).message);
    }
    sendApiError(res, 500, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
  }

  app.post('/api/tools/design-systems/read', async (req, res) => {
    try {
      const active = await resolveActiveDesignSystem(req, res);
      if (!active) return;

      const requestedPath = typeof req.body?.path === 'string' ? req.body.path : '';
      if (!requestedPath) {
        return sendApiError(res, 400, 'INVALID_INPUT', 'path is required');
      }

      const file = await readActiveDesignSystemPullFile(
        ctx.paths.DESIGN_SYSTEMS_DIR,
        active.userRoot,
        active.designSystemId,
        requestedPath,
      );
      if (!file) {
        if (await answerIfPreparing(res, active)) return;
        return sendApiError(
          res,
          404,
          'DESIGN_SYSTEM_FILE_NOT_FOUND',
          'design system file was not found or is not declared in manifest.json',
          { details: { path: requestedPath } },
        );
      }

      res.json({ file });
    } catch (error) {
      answerError(res, error);
    }
  });

  // The binary half of the package — fonts, logos, the stylesheets that bind
  // them — in one answer, for `od tools design-systems copy-assets` to write
  // into the project. Text reads stay on `/read`.
  app.post('/api/tools/design-systems/assets', async (req, res) => {
    try {
      const active = await resolveActiveDesignSystem(req, res);
      if (!active) return;
      const bundle = await readActiveDesignSystemAssetBundle(
        ctx.paths.DESIGN_SYSTEMS_DIR,
        active.userRoot,
        active.designSystemId,
      );
      if (!bundle) {
        if (await answerIfPreparing(res, active)) return;
        return sendApiError(res, 404, 'DESIGN_SYSTEM_NOT_FOUND', 'design system package was not found');
      }
      res.json({ designSystemId: active.designSystemId, ...bundle });
    } catch (error) {
      answerError(res, error);
    }
  });
}

async function readActiveDesignSystemAssetBundle(
  builtInRoot: string,
  userRoot: string,
  designSystemId: string,
) {
  if (designSystemId.startsWith('user:')) {
    return readDesignSystemAssetBundle(userRoot, designSystemId);
  }
  return (
    (await readDesignSystemAssetBundle(builtInRoot, designSystemId))
    ?? (await readDesignSystemAssetBundle(userRoot, designSystemId))
  );
}

async function readActiveDesignSystemPullFile(
  builtInRoot: string,
  userRoot: string,
  designSystemId: string,
  relativePath: string,
) {
  if (designSystemId.startsWith('user:')) {
    return readDesignSystemPullFile(userRoot, designSystemId, relativePath);
  }

  return (
    (await readDesignSystemPullFile(builtInRoot, designSystemId, relativePath))
    ?? (await readDesignSystemPullFile(userRoot, designSystemId, relativePath))
  );
}
