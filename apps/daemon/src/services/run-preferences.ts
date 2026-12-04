/**
 * Run preferences (`specs/current/run-preferences.md`): the stored team layers
 * of the chain `explicit > project > workspace > personal > system`.
 *
 * - `project:<id>` / `workspace:<id>` layers live in the daemon SQLite table
 *   `run_preferences` (one JSON document per scope). The daemon is the only
 *   writer; the hub is not involved beyond the permission answer the route asks it.
 * - `system` is the daemon app-config (`agentId`, `agentModels[agent].model /
 *   .reasoning`). It is translated here, not duplicated.
 *
 * Pure translation + storage only: who may read or write a scope is the route's
 * job (`routes/run-preferences.ts`), and the run start consumes
 * `teamLayers()` through `resolveRunPreferences` from contracts.
 */
import type Database from 'better-sqlite3';
import {
  parseRunPreferences,
  type AgentModelPrefs,
  type AppConfigPrefs,
  type RunPreferenceLayerInput,
  type RunPreferences,
} from '@open-design/contracts';

export interface StoredRunPreferences {
  preferences: RunPreferences;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface RunPreferencesStore {
  get(scope: string): StoredRunPreferences;
  put(scope: string, preferences: RunPreferences, updatedBy: string | null): StoredRunPreferences;
  /** project / workspace layers, nearest first, for one run. */
  teamLayers(input: { projectId: string | null; workspaceId: string | null }): RunPreferenceLayerInput[];
}

const EMPTY: StoredRunPreferences = { preferences: {}, updatedAt: null, updatedBy: null };

export function createRunPreferencesStore(db: Database.Database, now: () => Date = () => new Date()): RunPreferencesStore {
  db.exec(`CREATE TABLE IF NOT EXISTS run_preferences (
    scope TEXT PRIMARY KEY,
    doc TEXT NOT NULL,
    updated_by TEXT,
    updated_at TEXT NOT NULL
  )`);
  const read = db.prepare('SELECT doc, updated_by, updated_at FROM run_preferences WHERE scope = ?');
  const upsert = db.prepare(`INSERT INTO run_preferences (scope, doc, updated_by, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET doc = excluded.doc, updated_by = excluded.updated_by, updated_at = excluded.updated_at`);
  const remove = db.prepare('DELETE FROM run_preferences WHERE scope = ?');

  function get(scope: string): StoredRunPreferences {
    const row = read.get(scope) as { doc: string; updated_by: string | null; updated_at: string } | undefined;
    if (!row) return EMPTY;
    let parsed: RunPreferences | null = null;
    try { parsed = parseRunPreferences(JSON.parse(row.doc)); } catch { parsed = null; }
    return { preferences: parsed ?? {}, updatedAt: row.updated_at, updatedBy: row.updated_by };
  }

  return {
    get,
    put(scope, preferences, updatedBy) {
      const cleaned = parseRunPreferences(preferences) ?? {};
      if (!cleaned.runner && !cleaned.agents) {
        remove.run(scope);
        return EMPTY;
      }
      const at = now().toISOString();
      upsert.run(scope, JSON.stringify(cleaned), updatedBy, at);
      return { preferences: cleaned, updatedAt: at, updatedBy };
    },
    teamLayers({ projectId, workspaceId }) {
      return [
        { layer: 'project', preferences: projectId ? get(`project:${projectId}`).preferences : null },
        { layer: 'workspace', preferences: workspaceId ? get(`workspace:${workspaceId}`).preferences : null },
      ];
    },
  };
}

/** `agentId` + `agentModels` → a layer document (`reasoning` ⇄ `reasoningEffort`). */
export function runPreferencesFromAgentModels(agentId: string | null | undefined, agentModels: Record<string, AgentModelPrefs> | null | undefined): RunPreferences {
  const agents: NonNullable<RunPreferences['agents']> = {};
  for (const [agent, prefs] of Object.entries(agentModels ?? {})) {
    if (!prefs || typeof prefs !== 'object') continue;
    const entry: { model?: string; reasoningEffort?: string } = {};
    if (typeof prefs.model === 'string' && prefs.model) entry.model = prefs.model;
    if (typeof prefs.reasoning === 'string' && prefs.reasoning) entry.reasoningEffort = prefs.reasoning;
    if (entry.model || entry.reasoningEffort) agents[agent] = entry;
  }
  return parseRunPreferences({ runner: agentId ?? null, agents }) ?? {};
}

export function systemRunPreferences(appConfig: Pick<AppConfigPrefs, 'agentId' | 'agentModels'>): RunPreferences {
  return runPreferencesFromAgentModels(appConfig.agentId, appConfig.agentModels);
}

/**
 * The app-config partial that stores `preferences` as the system layer. The
 * layer is replaced as a whole (an agent missing from it loses its model and
 * reasoning); other per-agent fields such as `serviceTier` are kept.
 */
export function appConfigPartialForSystemPreferences(
  existing: Pick<AppConfigPrefs, 'agentModels'>,
  preferences: RunPreferences,
): { agentId: string | null; agentModels: Record<string, AgentModelPrefs> } {
  const agentModels: Record<string, AgentModelPrefs> = {};
  for (const [agent, prefs] of Object.entries(existing.agentModels ?? {})) {
    if (prefs && typeof prefs.serviceTier === 'string' && prefs.serviceTier) agentModels[agent] = { serviceTier: prefs.serviceTier };
  }
  for (const [agent, entry] of Object.entries(preferences.agents ?? {})) {
    const next: AgentModelPrefs = { ...(agentModels[agent] ?? {}) };
    if (entry.model) next.model = entry.model;
    if (entry.reasoningEffort) next.reasoning = entry.reasoningEffort;
    agentModels[agent] = next;
  }
  return { agentId: preferences.runner ?? null, agentModels };
}

/**
 * The PERSONAL layer from a hub `GET /me/settings` body (`{settings:
 * {defaultAgentId, agentModels}}`). Null when the body is not a settings
 * answer. Shared by the effective answer and a run that names no runner, so
 * both resolve the same chain.
 */
export function personalRunPreferencesFromHubSettings(body: unknown): RunPreferences | null {
  const settings = (body as { settings?: unknown } | null | undefined)?.settings;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
  const doc = settings as { defaultAgentId?: unknown; agentModels?: unknown };
  return runPreferencesFromAgentModels(
    typeof doc.defaultAgentId === 'string' ? doc.defaultAgentId : null,
    doc.agentModels && typeof doc.agentModels === 'object' ? doc.agentModels as Record<string, AgentModelPrefs> : null,
  );
}
