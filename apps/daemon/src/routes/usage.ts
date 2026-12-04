import type { Express, Request, Response } from 'express';
import {
  USAGE_MAX_BUCKETS, USAGE_PATH, UsageWorkspaceBudgetUpdateSchema, type UsageWorkspaceBudget, USAGE_RUNS_PATH, USAGE_SUMMARY_PATH, UsageBudgetUpdateSchema, UsagePriceQuoteInputSchema, UsageRunsQuerySchema, UsageSummaryQuerySchema,
  parseUsageTimeBound, type UsageBucket, type UsageResponse, type UsageRunsResponse, type UsageSummaryResponse, type UsageSummaryScope,
} from '@open-design/contracts';
import { requestPrincipal } from '../auth/principal.js';
import type { AuthorizeProjectRequest } from '../collab/project-request-authority.js';
import type { RunUsageLedger, UsageFilter } from '../services/usage-ledger.js';
import { usageMonth } from '../services/usage-ledger.js';
import { isGitLabBacked, isSafeId } from '../projects.js';

export interface UsageRouteDeps {
  ledger: RunUsageLedger;
  multiUser: boolean;
  getProject: (id: string) => { id: string; metadata?: Record<string, unknown> | null } | null | undefined;
  authorizeProjectRequest: AuthorizeProjectRequest;
  /** Fresh native GitLab/Hub authority, never a browser header or cached directory. */
  authorizeTeamProject: (req: Request, res: Response, projectId: string) => Promise<{ workspaceId: string } | null>;
  sendApiError: (res: Response, status: number, code: string, message: string) => unknown;
  now?: () => number;
  /** P4: `OD_ADMIN_USERS` membership (multi-user). Absent = nobody is an administrator. */
  isAdminUser?: (hubUserId: string) => boolean;
  /** P4: whom members ask to raise a workspace budget (`OD_ADMIN_CONTACT`); null when unset. */
  adminContact?: string | null;
  /** P4: fresh active membership of one team workspace; sends the error itself on refusal. */
  authorizeWorkspace?: (req: Request, res: Response, workspaceId: string) => Promise<boolean>;
}

const HOUR = 3_600_000;
const DEFAULT_WINDOW: Record<UsageBucket, number> = { day: 7 * 24 * HOUR, hour: 24 * HOUR };
const BUCKET_SPAN: Record<UsageBucket, number> = { day: 24 * HOUR, hour: HOUR };
type AttributionQuery = { from?: string | undefined; to?: string | undefined; scope?: 'mine' | 'all' | undefined; projectId?: string | undefined; workspaceId?: string | undefined };

export function registerUsageRoutes(app: Express, deps: UsageRouteDeps): void {
  const ownActor = (req: Request, res: Response): string | null | undefined => {
    const principal = requestPrincipal(req);
    if (principal.kind === 'user') return principal.hubUserId;
    if (!deps.multiUser && principal.kind === 'local-implicit') return null;
    deps.sendApiError(res, 403, 'PRINCIPAL_REQUIRED', 'Sign in to read your usage.');
    return undefined;
  };
  /**
   * P4 read authority. Everyone reads their own Runs; a project / workspace
   * filter widens to every member's Runs there only with current membership;
   * `scope=all` is `OD_ADMIN_USERS` (or the owner of a single-user daemon).
   */
  const attributionScope = async (req: Request, res: Response, query: AttributionQuery): Promise<{ scope: UsageSummaryScope; filter: UsageFilter; admin: boolean } | undefined> => {
    const actor = ownActor(req, res); if (actor === undefined) return undefined;
    const admin = !deps.multiUser || (actor !== null && deps.isAdminUser?.(actor) === true);
    const mine: UsageFilter = deps.multiUser ? { actorUserId: actor } : {};
    if (query.projectId && query.workspaceId) { deps.sendApiError(res, 400, 'BAD_REQUEST', 'Filter by a project or a workspace, not both.'); return undefined; }
    if (query.scope === 'all') {
      if (!admin) { deps.sendApiError(res, 403, 'FORBIDDEN', 'Daemon-wide usage needs an OD_ADMIN_USERS administrator.'); return undefined; }
      if (!query.projectId && !query.workspaceId) return { scope: 'all', filter: {}, admin };
    }
    if (query.projectId) {
      if (!isSafeId(query.projectId)) { deps.sendApiError(res, 400, 'BAD_REQUEST', 'Invalid project id.'); return undefined; }
      const project = deps.getProject(query.projectId);
      if (!project) { deps.sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'Project not found.'); return undefined; }
      if (!deps.multiUser || admin) return { scope: 'project', filter: { projectId: query.projectId }, admin };
      if (!await deps.authorizeProjectRequest(req, res, query.projectId, { mode: 'read' })) return undefined;
      // A personal project has no other members: the caller reads their own Runs in it.
      if (!isGitLabBacked(project.metadata)) return { scope: 'mine', filter: { ...mine, projectId: query.projectId }, admin };
      const authority = await deps.authorizeTeamProject(req, res, query.projectId);
      if (!authority) return undefined;
      return { scope: 'project', filter: { projectId: query.projectId, workspaceId: authority.workspaceId }, admin };
    }
    if (query.workspaceId) {
      if (!deps.multiUser || admin) return { scope: 'workspace', filter: { workspaceId: query.workspaceId }, admin };
      if (!deps.authorizeWorkspace || !await deps.authorizeWorkspace(req, res, query.workspaceId)) {
        if (!res.headersSent) deps.sendApiError(res, 403, 'WORKSPACE_ACCESS_DENIED', 'Workspace usage needs current membership.');
        return undefined;
      }
      return { scope: 'workspace', filter: { workspaceId: query.workspaceId }, admin };
    }
    return { scope: 'mine', filter: mine, admin };
  };
  const window = (res: Response, query: AttributionQuery, bucket: UsageBucket): { from: number; to: number } | undefined => {
    const now = (deps.now ?? Date.now)();
    const to = query.to ? parseUsageTimeBound(query.to, now) : now;
    const from = query.from ? parseUsageTimeBound(query.from, now) : (to ?? now) - DEFAULT_WINDOW[bucket];
    if (from === null || to === null || !(to > from)) { deps.sendApiError(res, 400, 'BAD_REQUEST', 'Use from < to, as epoch ms, ISO-8601, or a lookback such as 24h / 7d.'); return undefined; }
    if ((to - from) / BUCKET_SPAN[bucket] > USAGE_MAX_BUCKETS) { deps.sendApiError(res, 400, 'BAD_REQUEST', 'The window has too many buckets; narrow it or use day buckets.'); return undefined; }
    return { from, to };
  };
  app.get(USAGE_SUMMARY_PATH, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const query = UsageSummaryQuerySchema.safeParse(req.query);
    if (!query.success) { deps.sendApiError(res, 400, 'BAD_REQUEST', 'Use group=credential|user|project|workspace|agent and bucket=day|hour.'); return; }
    const range = window(res, query.data, query.data.bucket); if (!range) return;
    try {
      const authority = await attributionScope(req, res, query.data); if (!authority) return;
      const summary = deps.ledger.summarize({ filter: authority.filter, ...range, group: query.data.group, bucket: query.data.bucket });
      const body: UsageSummaryResponse = { group: query.data.group, bucket: query.data.bucket, scope: authority.scope, ...range, ...summary, canReadAll: authority.admin };
      res.json(body);
    } catch { if (!res.headersSent) deps.sendApiError(res, 503, 'HUB_UNAVAILABLE', 'Usage authority is temporarily unavailable.'); }
  });
  app.get(USAGE_RUNS_PATH, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const query = UsageRunsQuerySchema.safeParse(req.query);
    if (!query.success) { deps.sendApiError(res, 400, 'BAD_REQUEST', 'Invalid usage run filter.'); return; }
    const range = window(res, query.data, 'day'); if (!range) return;
    try {
      const authority = await attributionScope(req, res, query.data); if (!authority) return;
      // Narrowing filters only ever shrink an authorized scope.
      const filter: UsageFilter = { ...authority.filter,
        ...(query.data.credentialId ? { credentialId: query.data.credentialId } : {}),
        ...(query.data.agent ? { agentId: query.data.agent } : {}) };
      if (query.data.userId) {
        if (authority.filter.actorUserId !== undefined && authority.filter.actorUserId !== query.data.userId) { deps.sendApiError(res, 403, 'FORBIDDEN', 'You can only read your own runs here.'); return; }
        filter.actorUserId = query.data.userId;
      }
      const page = deps.ledger.listRuns({ filter, ...range, limit: query.data.limit, cursor: query.data.cursor ?? null });
      if (!page) { deps.sendApiError(res, 400, 'BAD_REQUEST', 'Invalid cursor.'); return; }
      const body: UsageRunsResponse = { scope: authority.scope, ...range, ...page };
      res.json(body);
    } catch { if (!res.headersSent) deps.sendApiError(res, 503, 'HUB_UNAVAILABLE', 'Usage authority is temporarily unavailable.'); }
  });
  // P4 workspace daily token budget: members read, administrators set.
  app.get(`${USAGE_PATH}/workspaces/:workspaceId/budget`, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const authority = await attributionScope(req, res, { workspaceId: req.params.workspaceId }); if (!authority) return;
      const body: UsageWorkspaceBudget = { ...deps.ledger.workspaceBudget(req.params.workspaceId, (deps.now ?? Date.now)()), canEdit: authority.admin, adminContact: deps.adminContact ?? null };
      res.json(body);
    } catch { if (!res.headersSent) deps.sendApiError(res, 503, 'HUB_UNAVAILABLE', 'Usage authority is temporarily unavailable.'); }
  });
  app.put(`${USAGE_PATH}/workspaces/:workspaceId/budget`, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const actor = ownActor(req, res); if (actor === undefined) return;
    if (deps.multiUser && (actor === null || deps.isAdminUser?.(actor) !== true)) { deps.sendApiError(res, 403, 'FORBIDDEN', 'Workspace budgets need an OD_ADMIN_USERS administrator.'); return; }
    const input = UsageWorkspaceBudgetUpdateSchema.safeParse(req.body);
    if (!input.success || !req.params.workspaceId || req.params.workspaceId.length > 200) { deps.sendApiError(res, 400, 'BAD_REQUEST', 'Use a non-negative whole daily token limit, or null to remove it.'); return; }
    deps.ledger.setWorkspaceBudget(req.params.workspaceId, input.data.dailyTokenLimit);
    const body: UsageWorkspaceBudget = { ...deps.ledger.workspaceBudget(req.params.workspaceId, (deps.now ?? Date.now)()), canEdit: true, adminContact: deps.adminContact ?? null };
    res.json(body);
  });
  app.get(USAGE_PATH, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const actor = ownActor(req, res); if (actor === undefined) return;
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    const scope = req.query.scope ?? 'personal';
    if (scope !== 'personal' && scope !== 'project' || scope === 'project' && !projectId || projectId && !isSafeId(projectId)) {
      deps.sendApiError(res, 400, 'BAD_REQUEST', 'Use a personal scope or an explicit GitLab project scope.'); return;
    }
    if (scope === 'personal' && projectId) { deps.sendApiError(res, 400, 'BAD_REQUEST', 'A project filter requires project scope.'); return; }
    try {
      let workspaceId: string | undefined;
      if (scope === 'project' && projectId) {
        const project = deps.getProject(projectId);
        if (!project || !isGitLabBacked(project.metadata)) { deps.sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'GitLab project not found.'); return; }
        if (!await deps.authorizeProjectRequest(req, res, projectId, { mode: 'read' })) return;
        const authority = await deps.authorizeTeamProject(req, res, projectId);
        if (!authority) return;
        workspaceId = authority.workspaceId;
      }
      const now = (deps.now ?? Date.now)();
      const period = usageMonth(now);
      const attempts = deps.ledger.list({ ...(scope === 'project' ? { projectId: projectId!, workspaceId: workspaceId! } : { actorUserId: actor }), ...period });
      const body: UsageResponse = { scope, ...period, attempts, totals: deps.ledger.totals(attempts),
        budget: scope === 'personal' ? deps.ledger.budget(actor, now) : null, prices: scope === 'personal' ? deps.ledger.prices(actor) : [] };
      res.json(body);
    } catch { deps.sendApiError(res, 503, 'HUB_UNAVAILABLE', 'Usage authority is temporarily unavailable.'); }
  });
  app.put(`${USAGE_PATH}/budget`, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const actor = ownActor(req, res); if (actor === undefined) return;
    const input = UsageBudgetUpdateSchema.safeParse(req.body);
    if (!input.success) { deps.sendApiError(res, 400, 'BAD_REQUEST', 'Use a non-negative monthly USD advisory budget, or null to disable it.'); return; }
    deps.ledger.setBudget(actor, input.data.monthlyLimitUsd);
    res.json(deps.ledger.budget(actor, (deps.now ?? Date.now)()));
  });
  app.put(`${USAGE_PATH}/prices`, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const actor = ownActor(req, res); if (actor === undefined) return;
    const input = UsagePriceQuoteInputSchema.safeParse(req.body);
    if (!input.success) { deps.sendApiError(res, 400, 'BAD_REQUEST', 'Provide a model price quote with its source and non-negative USD rates.'); return; }
    res.json(deps.ledger.setPrice(actor, input.data, (deps.now ?? Date.now)()));
  });
}
