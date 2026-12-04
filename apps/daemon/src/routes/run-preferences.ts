/**
 * `/api/run-preferences*` — the team layers of the run-preference chain
 * (`specs/current/run-preferences.md`, DTOs in `@open-design/contracts`
 * `api/run-preferences.ts`).
 *
 *   GET /api/run-preferences?scope=project:<id>|workspace:<id>|system
 *   PUT /api/run-preferences            {scope, preferences}   (replaces the layer)
 *   GET /api/run-preferences/effective?projectId=&agent=
 *
 * Authority is the credential-binding rule, so whoever may bind a runner
 * credential at a scope may also say which runner / model it runs:
 *
 *   read   project: project read authority · workspace: member (the hub answers the
 *          binding list) · system: every signed-in user.
 *   write  project / workspace: the hub's `canBind` for that scope (Developer+ in the
 *          governing workspace) and, on a GitLab-backed project, GitLab Developer+;
 *          system: `OD_ADMIN_USERS`.
 *   single-user: everything is the machine owner's; writes need same-origin.
 */
import express, { type Express, type Request, type Response } from 'express';
import {
  RUN_PREFERENCES_EFFECTIVE_PATH,
  RUN_PREFERENCES_PATH,
  formatCredentialScope,
  parseCredentialScope,
  parseRunPreferences,
  resolveRunPreferences,
  type AppConfigPrefs,
  type EffectiveRunPreferencesResponse,
  type ParsedCredentialScope,
  type RunPreferenceLayerInput,
  type RunPreferences,
  type RunPreferencesResponse,
} from '@open-design/contracts';

import { sendApiError } from '../http/api-errors.js';
import type { HubTargetOutcome } from '../auth/hub-target.js';
import {
  appConfigPartialForSystemPreferences,
  systemRunPreferences,
  type RunPreferencesStore,
  type StoredRunPreferences,
} from '../services/run-preferences.js';

const DEVELOPER = 30;

export interface RunPreferencesProjectContext {
  workspaceId: string | null;
  /** GitLab access of the requester on a GitLab-backed project; null otherwise. */
  gitlabAccessLevel: number | null;
}

export interface ProviderRouteSummary {
  credentialId: string;
  credentialName: string;
  layer: string;
}

export interface RegisterRunPreferencesRoutesDeps {
  multiUser: boolean;
  store: RunPreferencesStore;
  hubTargetFor: (req: Request) => HubTargetOutcome;
  isLocalSameOrigin: (req: Request) => boolean;
  isAdminUser: (hubUserId: string) => boolean;
  /** Project read authority (writes its own error response); resolves the governing workspace. */
  projectContext: (req: Request, res: Response, projectId: string) => Promise<RunPreferencesProjectContext | null>;
  readAppConfig: () => Promise<AppConfigPrefs>;
  writeAppConfig: (partial: Record<string, unknown>) => Promise<AppConfigPrefs>;
  /** Multi-user: the caller's own defaults (hub user settings); null in single-user or when unknown. */
  personalPreferences: (req: Request) => Promise<RunPreferences | null>;
  /** Copilot / custom route for (project, workspace, agent), or null (native route, no binding, scopes off, unknown). */
  providerRoute: (req: Request, input: { projectId: string | null; workspaceId: string | null; agent: string }) => Promise<ProviderRouteSummary | null>;
}

export function registerRunPreferencesRoutes(app: Express, deps: RegisterRunPreferencesRoutesDeps): void {
  const json = express.json({ limit: '32kb' });

  /** Signed-in user (multi-user) or the machine owner; writes the error itself. */
  function principal(req: Request, res: Response, write: boolean): { hubUserId: string | null; outcome: HubTargetOutcome | null } | null {
    res.setHeader('Cache-Control', 'no-store');
    if (!deps.multiUser) {
      if (write && !deps.isLocalSameOrigin(req)) {
        res.status(403).json({ error: 'cross-origin request rejected' });
        return null;
      }
      return { hubUserId: null, outcome: null };
    }
    const outcome = deps.hubTargetFor(req);
    if (!outcome.ok) {
      sendApiError(res, outcome.status, outcome.code, outcome.message);
      return null;
    }
    return { hubUserId: outcome.target.hubUserId, outcome };
  }

  /** Hub `canBind` for a team scope; null = hub could not answer (error written). */
  async function hubCanBind(res: Response, outcome: HubTargetOutcome, scope: string, workspaceId: string | null): Promise<boolean | null> {
    if (!outcome.ok) return false;
    const api = outcome.target.hub.credentials;
    if (!api) return false;
    const result = await api.bindings(outcome.target.controlKey, scope, workspaceId);
    if (result.status === 403 || result.status === 404) {
      sendApiError(res, 403, 'FORBIDDEN', 'not a member of this workspace');
      return null;
    }
    if (result.status < 200 || result.status >= 300) {
      sendApiError(res, 503, 'HUB_UNAVAILABLE', 'workspace membership could not be checked; retry', { retryable: true });
      return null;
    }
    const body = (result as { body?: unknown }).body;
    return Boolean(body && typeof body === 'object' && (body as { canBind?: unknown }).canBind === true);
  }

  /** Read authority + whether the caller may edit `scope`. null = error already sent. */
  async function authority(req: Request, res: Response, scope: ParsedCredentialScope, write: boolean): Promise<{ canEdit: boolean; hubUserId: string | null } | null> {
    const who = principal(req, res, write);
    if (!who) return null;
    if (scope.kind === 'system') {
      return { canEdit: !deps.multiUser || (who.hubUserId !== null && deps.isAdminUser(who.hubUserId)), hubUserId: who.hubUserId };
    }
    if (!deps.multiUser) {
      if (scope.kind === 'workspace') {
        sendApiError(res, 404, 'NOT_AVAILABLE_IN_LOCAL_MODE', 'workspace preferences need a multi-user daemon');
        return null;
      }
      const project = await deps.projectContext(req, res, scope.ref);
      return project ? { canEdit: true, hubUserId: null } : null;
    }
    if (scope.kind === 'workspace') {
      const canBind = await hubCanBind(res, who.outcome!, formatCredentialScope(scope), null);
      return canBind === null ? null : { canEdit: canBind, hubUserId: who.hubUserId };
    }
    const project = await deps.projectContext(req, res, scope.ref);
    if (!project) return null;
    let canEdit = project.gitlabAccessLevel === null || project.gitlabAccessLevel >= DEVELOPER;
    if (canEdit && project.workspaceId) {
      const canBind = await hubCanBind(res, who.outcome!, formatCredentialScope(scope), project.workspaceId);
      if (canBind === null) return null;
      canEdit = canBind;
    }
    return { canEdit, hubUserId: who.hubUserId };
  }

  async function readLayer(scope: ParsedCredentialScope): Promise<StoredRunPreferences> {
    if (scope.kind === 'system') return { preferences: systemRunPreferences(await deps.readAppConfig()), updatedAt: null, updatedBy: null };
    return deps.store.get(formatCredentialScope(scope));
  }

  app.get(RUN_PREFERENCES_PATH, async (req, res) => {
    const scope = parseCredentialScope(req.query.scope);
    if (!scope) return sendApiError(res, 400, 'VALIDATION_FAILED', 'scope must be project:<id>, workspace:<id> or system');
    const auth = await authority(req, res, scope, false);
    if (!auth) return;
    const stored = await readLayer(scope);
    const response: RunPreferencesResponse = { scope: formatCredentialScope(scope), ...stored, canEdit: auth.canEdit };
    res.json(response);
  });

  app.put(RUN_PREFERENCES_PATH, json, async (req, res) => {
    const input = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const scope = parseCredentialScope(input.scope);
    if (!scope) return sendApiError(res, 400, 'VALIDATION_FAILED', 'scope must be project:<id>, workspace:<id> or system');
    const preferences = parseRunPreferences(input.preferences ?? {});
    if (!preferences) return sendApiError(res, 400, 'VALIDATION_FAILED', 'preferences must be {runner?, agents?: {<agent>: {model?, reasoningEffort?}}}');
    const auth = await authority(req, res, scope, true);
    if (!auth) return;
    if (!auth.canEdit) {
      return sendApiError(res, 403, 'FORBIDDEN', scope.kind === 'system'
        ? 'system run preferences need an OD_ADMIN_USERS administrator'
        : 'changing run preferences here needs Developer access or higher');
    }
    let stored: StoredRunPreferences;
    if (scope.kind === 'system') {
      const existing = await deps.readAppConfig();
      const written = await deps.writeAppConfig(appConfigPartialForSystemPreferences(existing, preferences));
      stored = { preferences: systemRunPreferences(written), updatedAt: new Date().toISOString(), updatedBy: auth.hubUserId };
    } else {
      stored = deps.store.put(formatCredentialScope(scope), preferences, auth.hubUserId);
    }
    const response: RunPreferencesResponse = { scope: formatCredentialScope(scope), ...stored, canEdit: true };
    res.json(response);
  });

  app.get(RUN_PREFERENCES_EFFECTIVE_PATH, async (req, res) => {
    const who = principal(req, res, false);
    if (!who) return;
    const projectId = typeof req.query.projectId === 'string' && req.query.projectId ? req.query.projectId : null;
    const requestedAgent = typeof req.query.agent === 'string' && req.query.agent ? req.query.agent : null;
    let workspaceId: string | null = null;
    if (projectId) {
      const project = await deps.projectContext(req, res, projectId);
      if (!project) return;
      workspaceId = project.workspaceId;
    }
    const [system, personal] = await Promise.all([
      deps.readAppConfig().then(systemRunPreferences),
      deps.multiUser ? deps.personalPreferences(req).catch(() => null) : Promise.resolve(null),
    ]);
    const layers: RunPreferenceLayerInput[] = [
      ...deps.store.teamLayers({ projectId, workspaceId }),
      { layer: 'personal', preferences: personal },
      { layer: 'system', preferences: system },
    ];
    const first = resolveRunPreferences(layers, { agentOverride: requestedAgent });
    const providerRoute = first.agent
      ? await deps.providerRoute(req, { projectId, workspaceId, agent: first.agent }).catch(() => null)
      : null;
    const resolved = providerRoute ? resolveRunPreferences(layers, { agentOverride: requestedAgent, providerRouted: true }) : first;
    const response: EffectiveRunPreferencesResponse = {
      projectId,
      workspaceId,
      agent: resolved.agent,
      runner: resolved.runner,
      model: resolved.model,
      reasoningEffort: resolved.reasoningEffort,
      providerRoute,
    };
    res.json(response);
  });
}
