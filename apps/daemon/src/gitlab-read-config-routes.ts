// #27 G3 — the local half of agent GitLab reads (specs/current/agent-gitlab-access.md §4):
//   GET  /api/gitlab/read-status   whether reads are available to the caller now
//                                  (web entry points; the same gate as the prompt)
//   GET  /api/gitlab/read-config   single-user: the saved read source
//   PUT  /api/gitlab/read-config   single-user: `{ url, source }` or `{ clear: true }`
//   POST /api/gitlab/read-config/check  single-user: try the chosen tool's login once
// The config is a source CHOICE (glab / git credential helper + instance URL),
// never a token. A multi-user daemon reads with each user's hub sign-in and
// answers the config routes 409 GITLAB_READ_CONFIG_LOCAL_ONLY. A request that
// carries a run's tool token may ask for the status but is refused the config
// write. That is hygiene, not a security boundary: on a single-user daemon the
// agent runs as the same OS user and could call the route without its token
// (spec §4), which is also why the UI and `od gitlab config --help` say so.

import type { Express, Request, Response } from 'express';
import {
  parseGitLabReadLocalConfig,
  type GitLabReadCheckResponse,
  type GitLabReadConfigResponse,
  type GitLabReadLocalConfig,
} from '@open-design/contracts';

import { projectActorFromPrincipal, requestPrincipal } from './auth/principal.js';
import { bearerTokenFromRequest } from './http/tool-request-auth.js';
import type { AgentGitLabRead } from './services/gitlab/agent-read/index.js';

export interface GitLabReadConfigRouteDeps {
  service: Pick<AgentGitLabRead, 'status' | 'check'>;
  multiUser: boolean;
  sendApiError: (res: Response, status: number, code: string, message: string, init?: Record<string, unknown>) => unknown;
  readConfig: () => Promise<GitLabReadLocalConfig | null>;
  writeConfig: (value: GitLabReadLocalConfig | null) => Promise<void>;
  /**
   * Whether a bearer is a run tool token known to this daemon. Needed because a
   * single-user daemon's request pipeline does not resolve tool tokens into
   * `req.toolGrant` (loopback requests pass straight through).
   */
  isToolToken: (token: string) => boolean;
}

const TOOL_TOKEN_PREFIX = 'odtt_';

/** A request made with a run's tool token (resolved by the pipeline, known to the registry, or tool-token shaped). */
function carriesToolToken(req: Request, isToolToken: (token: string) => boolean): boolean {
  if (req.toolGrant) return true;
  const bearer = bearerTokenFromRequest(req);
  return typeof bearer === 'string' && (bearer.startsWith(TOOL_TOKEN_PREFIX) || isToolToken(bearer));
}

export function registerGitLabReadConfigRoutes(app: Express, deps: GitLabReadConfigRouteDeps): void {
  const { sendApiError } = deps;

  app.get('/api/gitlab/read-status', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(deps.service.status(projectActorFromPrincipal(requestPrincipal(req))));
  });

  function localOnly(res: Response): boolean {
    if (!deps.multiUser) return false;
    sendApiError(res, 409, 'GITLAB_READ_CONFIG_LOCAL_ONLY', 'a team Design Loom reads GitLab with each user\'s own sign-in; there is no local read source to configure');
    return true;
  }

  app.get('/api/gitlab/read-config', async (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (localOnly(res)) return;
    res.json({ config: await deps.readConfig() } satisfies GitLabReadConfigResponse);
  });

  app.post('/api/gitlab/read-config/check', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (localOnly(res)) return;
    const result: GitLabReadCheckResponse = await deps.service.check({ actor: projectActorFromPrincipal(requestPrincipal(req)), runId: null, projectId: null, ownRepositoryId: null });
    res.json(result);
  });

  app.put('/api/gitlab/read-config', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (localOnly(res)) return;
    if (carriesToolToken(req, deps.isToolToken)) {
      sendApiError(res, 403, 'TOOL_OPERATION_DENIED', 'an agent run cannot change where GitLab reads come from');
      return;
    }
    const body = req.body as unknown;
    if (body && typeof body === 'object' && !Array.isArray(body) && (body as Record<string, unknown>).clear === true && Object.keys(body).length === 1) {
      await deps.writeConfig(null);
      res.json({ config: null } satisfies GitLabReadConfigResponse);
      return;
    }
    const parsed = parseGitLabReadLocalConfig(body);
    if (!parsed.ok) {
      const message = parsed.reason === 'url'
        ? 'url must be the https address of your GitLab (plain http only on localhost), without credentials or query'
        : parsed.reason === 'source'
          ? 'source must be glab or git-credential'
          : 'send exactly { url, source } or { clear: true }; a token is never stored';
      sendApiError(res, 400, 'BAD_REQUEST', message);
      return;
    }
    await deps.writeConfig(parsed.value);
    res.json({ config: parsed.value } satisfies GitLabReadConfigResponse);
  });
}
