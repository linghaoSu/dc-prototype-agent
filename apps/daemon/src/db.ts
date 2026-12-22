// SQLite-backed persistence for projects, conversations, messages, and the
// per-project set of open workspace tabs. The on-disk project folder under
// .od/projects/<id>/ is still the single owner of the user's actual files
// (HTML artifacts, sketches, uploads); this database tracks the metadata
// that used to live in localStorage.

import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import type {
  ChatMessage,
  NativeHubComment,
  OdNextDevicePlatformV1,
  PublicGitLabCommentWriteRequest,
  ProjectBrowserWorkspaceTab,
  ProjectTabsState,
} from '@open-design/contracts';
import {
  API_ERROR_CODES,
  eventsEndedWithUnfinishedWork,
  isTodoWriteToolName,
  latestTodoWriteInputFromEvents,
  normalizePrototypeTabStates,
  stripArtifactFocusMarkers,
  stripDoneMarkers,
  stripNextStepMarkers,
} from '@open-design/contracts';
import { migrateCommentRelayOutbox } from './collab/comment-relay-outbox.js';
import { migrateDesignRuntimeStore } from './storage/design-runtime-store.js';
import {
  collapseWorkspaceProjectHomes,
  type WorkspaceProjectHomeRow,
} from './collab/workspace-project-home.js';
import { scrubDsmlToolProtocolTail } from './artifacts/text-suppression.js';
import {
  listMessageArtifactRows,
  migrateChatArtifacts,
  replaceMessageArtifacts,
} from './chat-artifacts/store.js';
import {
  projectChatArtifactRefs,
  projectConversationChatArtifactRefs,
} from './chat-artifacts/refs.js';
import type { ChatArtifactRef } from './chat-artifacts/types.js';
import { migrateDaemonSessions } from './auth/session-store.js';
import { migratePreviewScopes } from './services/preview-scope-store.js';
import { migrateWorkbenchTables } from './storage/workbench-store.js';
import { migrateCritique } from './critique/persistence.js';
import { migrateMediaTasks } from './media/tasks.js';
import { migrateLibrary } from './library-store.js';
import { migratePlugins } from './plugins/persistence.js';
import { migrateProjectScenarioBindings } from './plugins/scenario-binding.js';
import { emittedRenderableQuestionForm } from './question-form-detect.js';
import {
  RUN_EVENT_JSON_BUDGET_BYTES,
  boundPersistedAgentEvent,
  boundPersistedAgentEvents,
  serializeRunEventsForStorage,
} from './runtimes/run-event-payload-budget.js';
import { migrateStrategyTaskStore } from './strategies/task-store.js';
import { observeRead } from './services/daemon-health.js';

type SqliteDb = Database.Database;
type DbRow = Record<string, any>;
type JsonObject = Record<string, unknown>;
type ChatSessionMode = 'design' | 'chat' | 'plan';

let dbInstance: SqliteDb | null = null;
let dbFile: string | null = null;

function row(value: unknown): DbRow | null {
  return value && typeof value === 'object' ? value as DbRow : null;
}

function rows(value: unknown[]): DbRow[] {
  return value.map((item) => row(item) ?? {});
}

export function openDatabase(projectRoot: string, { dataDir }: { dataDir?: string } = {}): SqliteDb {
  const dir = dataDir ? path.resolve(dataDir) : path.join(projectRoot, '.od');
  const file = path.join(dir, 'app.sqlite');
  if (dbInstance && dbFile === file) return dbInstance;
  if (dbInstance) closeDatabase();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  dbInstance = db;
  dbFile = file;
  return db;
}

export function closeDatabase() {
  if (!dbInstance) return;
  dbInstance.close();
  dbInstance = null;
  dbFile = null;
}

function migrate(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      skill_id TEXT,
      design_system_id TEXT,
      pending_prompt TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workbench_fig_groups (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      req_id TEXT NOT NULL, digest TEXT NOT NULL, revision INTEGER NOT NULL, plan TEXT NOT NULL,
      PRIMARY KEY(project_id,req_id,digest)
    );

    CREATE TABLE IF NOT EXISTS workbench_fig_versions (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      req_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      source TEXT NOT NULL,
      source_digest TEXT NOT NULL,
      title TEXT NOT NULL,
      document BLOB NOT NULL,
      overrides TEXT NOT NULL,
      PRIMARY KEY (project_id, req_id, revision)
    );

    CREATE TABLE IF NOT EXISTS workbench_fig_library_releases (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      summary TEXT NOT NULL,
      affected TEXT NOT NULL,
      document BLOB NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workbench_fig_deliveries (
      project_id TEXT NOT NULL,
      req_id TEXT NOT NULL,
      id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      summary TEXT NOT NULL,
      components TEXT NOT NULL,
      PRIMARY KEY (project_id, req_id, id),
      FOREIGN KEY (project_id, req_id, revision)
        REFERENCES workbench_fig_versions(project_id, req_id, revision) ON DELETE CASCADE
    );

    -- A project belongs to exactly ONE workspace, so project_id is the key.
    -- See collab/workspace-project-home.ts for the ruling and the repair path.
    CREATE TABLE IF NOT EXISTS workspace_projects (
      project_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      visibility TEXT NOT NULL CHECK (visibility IN ('personal', 'team')),
      resource_state TEXT NOT NULL CHECK (resource_state IN ('active', 'frozen', 'deleted')),
      created_by_workspace_member_id TEXT,
      updated_by_workspace_member_id TEXT,
      resource_hub_resource_id TEXT,
      cloud_tombstoned_at INTEGER,
      sync_state TEXT,
      metadata_refresh_pending INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_workspace_projects_workspace_visibility
      ON workspace_projects(workspace_id, visibility, updated_at DESC);

    CREATE TABLE IF NOT EXISTS team_project_materializations (
      workspace_id TEXT NOT NULL,
      resource_team_id TEXT NOT NULL,
      viewer_member_id TEXT NOT NULL,
      owner_member_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      ref TEXT NOT NULL CHECK (ref = 'published'),
      version INTEGER NOT NULL,
      version_id TEXT NOT NULL,
      manifest_digest TEXT NOT NULL,
      lifecycle_state TEXT NOT NULL CHECK (lifecycle_state = 'active'),
      authorized_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, project_id),
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    -- The design system a new project in a workspace starts with. One row per
    -- workspace, shared by every member; identity only (the version is
    -- resolved when a project is created). See
    -- packages/contracts/src/api/workspace-design-system-default.ts.
    CREATE TABLE IF NOT EXISTS workspace_design_system_defaults (
      workspace_id TEXT PRIMARY KEY,
      design_system_id TEXT NOT NULL,
      updated_by TEXT,
      updated_at INTEGER NOT NULL
    );

    -- The generic workspace-binding table for resource types that do NOT get
    -- their own dedicated table (plugin today; skill / design system are
    -- planned follow-ups — see specs/current for the phased rollout). Same
    -- "binding envelope" columns as workspace_projects, parameterized by
    -- resource_type so one CRUD layer (see getWorkspaceResource and friends
    -- below) and one mutation gate (collab/workspace-resource-mutation.ts)
    -- serve every resource type instead of forking per type.
    --
    -- Unlike workspace_projects, resource_id has no FOREIGN KEY here: which
    -- table it points at depends on resource_type, and SQLite has no
    -- polymorphic foreign key. Callers that delete a resource's underlying
    -- record MUST also delete its workspace_resources row (by resource_type +
    -- resource_id) themselves, or it becomes an orphan binding — the same
    -- failure mode workspace_projects_legacy_single_project once hit.
    CREATE TABLE IF NOT EXISTS workspace_resources (
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      visibility TEXT NOT NULL CHECK (visibility IN ('personal', 'team')),
      resource_state TEXT,
      created_by_workspace_member_id TEXT,
      updated_by_workspace_member_id TEXT,
      resource_hub_resource_id TEXT,
      cloud_tombstoned_at INTEGER,
      sync_state TEXT,
      version INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (resource_type, resource_id)
    );

    CREATE INDEX IF NOT EXISTS idx_workspace_resources_type_workspace
      ON workspace_resources(resource_type, workspace_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      source_project_id TEXT,
      files_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT,
      session_mode TEXT NOT NULL DEFAULT 'design',
      intent_signals_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_conv_project
      ON conversations(project_id, updated_at DESC);

    -- Home overview: "which conversations moved recently" without a scan.
    CREATE INDEX IF NOT EXISTS idx_conv_updated
      ON conversations(updated_at);

    CREATE TABLE IF NOT EXISTS agent_sessions (
      conversation_id TEXT NOT NULL,
      agent_id        TEXT NOT NULL,
      session_id      TEXT NOT NULL,
      stable_prompt_hash TEXT,
      -- Per-section digests of the stable prefix inputs behind
      -- stable_prompt_hash, as JSON (see prompts/stable-sections.ts). Purely
      -- diagnostic: when the hash moves, diffing this against the current turn
      -- names WHICH input drifted. Never gates a re-send -- stable_prompt_hash
      -- stays the only source of truth for that.
      stable_prompt_sections TEXT,
      -- Resume identity guard: the session is only safe to resume when the
      -- conversation has not changed shape under it. model/cwd are the runtime
      -- identity the upstream session was created with; a change forces a fresh
      -- session. last_message_id is the assistant message this session produced
      -- on its last turn -- if it is no longer the latest completed assistant
      -- turn (another agent ran in between, or it was edited away), the session
      -- is behind and we reseed the full transcript.
      model           TEXT,
      cwd             TEXT,
      last_message_id TEXT,
      -- Last provider-reported effective input usage for this exact session.
      -- Observability only: never used to admit, reject, compact, or roll over.
      last_input_tokens INTEGER,
      updated_at      INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, agent_id),
      FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      agent_id TEXT,
      agent_name TEXT,
      result_delivery_state TEXT,
      events_json TEXT,
      attachments_json TEXT,
      produced_files_json TEXT,
      trace_object_files_json TEXT,
      feedback_json TEXT,
      pre_turn_file_names_json TEXT,
      history_version_id TEXT,
      session_mode TEXT,
      run_context_json TEXT,
      task_analytics_json TEXT,
      applied_plugin_snapshot_json TEXT,
      telemetry_finalized_at INTEGER,
      started_at INTEGER,
      ended_at INTEGER,
      position INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_messages_conv
      ON messages(conversation_id, position);

    -- Agent streams write small immutable batches while a run is active. The
    -- batches are folded into messages.events_json once, at the terminal
    -- boundary, so a long thinking stream never rewrites its full history on
    -- every flush window.
    CREATE TABLE IF NOT EXISTS message_event_batches (
      id INTEGER PRIMARY KEY,
      message_id TEXT NOT NULL,
      events_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_message_event_batches_message
      ON message_event_batches(message_id, id);

    -- One row per one-time data maintenance pass that has run to completion
    -- (e.g. the heal of run events stored before the payload budget existed),
    -- so a finished pass is not re-scanned on every daemon start.
    CREATE TABLE IF NOT EXISTS daemon_maintenance_passes (
      name TEXT PRIMARY KEY,
      completed_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS preview_comments (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      element_id TEXT NOT NULL,
      selector TEXT NOT NULL,
      label TEXT NOT NULL,
      text TEXT NOT NULL,
      position_json TEXT NOT NULL,
      html_hint TEXT NOT NULL,
      selection_kind TEXT,
      member_count INTEGER,
      pod_members_json TEXT,
      style_json TEXT,
      attachments_json TEXT,
      slide_index INTEGER,
      slide_key INTEGER NOT NULL DEFAULT -1,
      note TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      anchor_state TEXT,
      anchored_version INTEGER,
      author_member_id TEXT,
      last_good_position_json TEXT,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_preview_comments_conversation
      ON preview_comments(project_id, conversation_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_preview_comments_conversation_created
      ON preview_comments(project_id, conversation_id, created_at ASC);

    -- Comments on the GitLab-backed public surface are deliberately isolated
    -- from internal preview/team comments. Their author key is never returned
    -- by the public API and is used only for owner edit/delete checks.
    CREATE TABLE IF NOT EXISTS public_gitlab_comments (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      provider_url TEXT NOT NULL,
      gitlab_project_id INTEGER NOT NULL,
      author_user_id TEXT NOT NULL,
      input_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_public_gitlab_comments_project
      ON public_gitlab_comments(
        project_id, provider_url, gitlab_project_id, created_at ASC
      );

    CREATE TABLE IF NOT EXISTS tabs (
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      position INTEGER NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(project_id, name),
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS tabs_state (
      project_id TEXT PRIMARY KEY,
      updated_at INTEGER NOT NULL,
      state_json TEXT,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_tabs_project
      ON tabs(project_id, position);

    -- Open tabs per PERSON (multi-user daemon). The project-keyed tabs /
    -- tabs_state rows above stay the single-user store and the daemon's
    -- creation seed; they are never copied into a user's row.
    CREATE TABLE IF NOT EXISTS user_tabs_state (
      project_id TEXT NOT NULL,
      owner_key TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      state_json TEXT NOT NULL,
      PRIMARY KEY(project_id, owner_key),
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS deployments (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      url TEXT NOT NULL,
      deployment_id TEXT,
      deployment_count INTEGER NOT NULL DEFAULT 1,
      target TEXT NOT NULL DEFAULT 'preview',
      status TEXT NOT NULL DEFAULT 'ready',
      status_message TEXT,
      reachable_at INTEGER,
      provider_metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(project_id, file_name, provider_id),
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_deployments_project
      ON deployments(project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS routines (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule_kind TEXT NOT NULL,
      schedule_value TEXT NOT NULL,
      schedule_json TEXT,
      project_mode TEXT NOT NULL,
      project_id TEXT,
      skill_id TEXT,
      agent_id TEXT,
      context_json TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      owner_hub_user_id TEXT,
      owner_user_json TEXT,
      owner_claimed_at INTEGER,
      last_skip_at INTEGER,
      last_skip_slot_at INTEGER,
      last_skip_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS routine_runs (
      id TEXT PRIMARY KEY,
      routine_id TEXT NOT NULL,
      trigger TEXT NOT NULL,
      status TEXT NOT NULL,
      project_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      agent_run_id TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      summary TEXT,
      error TEXT,
      error_code TEXT,
      actor_user_id TEXT,
      FOREIGN KEY(routine_id) REFERENCES routines(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS routine_schedule_claims (
      routine_id TEXT NOT NULL,
      slot_at INTEGER NOT NULL,
      claimed_at INTEGER NOT NULL,
      PRIMARY KEY(routine_id, slot_at),
      FOREIGN KEY(routine_id) REFERENCES routines(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_routine_runs_routine
      ON routine_runs(routine_id, started_at DESC);

    -- F14c per-user GitLab clone state (status chip, fetch throttle, quota).
    CREATE TABLE IF NOT EXISTS project_gitlab_sync (
      project_id           TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      user_id              TEXT NOT NULL,
      current_ref          TEXT,
      last_fetch_at        INTEGER,
      last_push_at         INTEGER,
      last_push_version_id TEXT,
      push_failures        INTEGER NOT NULL DEFAULT 0,
      last_error_code      TEXT,
      clone_bytes          INTEGER NOT NULL DEFAULT 0,
      updated_at           INTEGER NOT NULL,
      PRIMARY KEY (project_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_project_gitlab_sync_user ON project_gitlab_sync(user_id);

    -- Batch 1 item 4: the line head each reviewer approved THROUGH Design Loom
    -- (GitLab CE keeps approvals across pushes and records no head for them).
    CREATE TABLE IF NOT EXISTS project_review_approvals (
      project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      iid         INTEGER NOT NULL,
      gitlab_id   INTEGER NOT NULL,
      head        TEXT NOT NULL,
      approved_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, iid, gitlab_id)
    );

    -- F14d §3.2 scaffold state machine (persisted authority; metadata.gitlab.scaffold is the read model).
    CREATE TABLE IF NOT EXISTS project_gitlab_scaffold (
      project_id            TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      state                 TEXT NOT NULL,
      step                  TEXT NOT NULL,
      attempt               INTEGER NOT NULL DEFAULT 1,
      gitlab_project_id     INTEGER,
      path_with_namespace   TEXT,
      bootstrap_sha         TEXT,
      bootstrap_claimed_at  INTEGER,
      last_error_code       TEXT,
      input_json            TEXT,
      updated_at            INTEGER NOT NULL
    );

    -- GitLab transfer intent. The row is the mutation lock and recovery
    -- authority from the last local CAS until the verified remote result and
    -- local workspace rebind commit in one transaction.
    CREATE TABLE IF NOT EXISTS project_gitlab_relocations (
      project_id                       TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE RESTRICT,
      gitlab_project_id                INTEGER NOT NULL UNIQUE,
      actor_hub_user_id                TEXT NOT NULL,
      source_gitlab_json               TEXT NOT NULL,
      source_workspace_id              TEXT NOT NULL,
      destination_workspace_id         TEXT NOT NULL,
      destination_workspace_member_id  TEXT NOT NULL,
      destination_group_id             INTEGER NOT NULL,
      created_at                       INTEGER NOT NULL,
      updated_at                       INTEGER NOT NULL,
      CHECK (gitlab_project_id > 0),
      CHECK (destination_group_id > 0)
    );

    -- F14g §4.2 clash-resolution sessions (one live per project × user × own line).
    CREATE TABLE IF NOT EXISTS project_resolve_sessions (
      id                   TEXT PRIMARY KEY,
      project_id           TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      hub_user_id          TEXT NOT NULL,
      own_ref              TEXT NOT NULL,
      own_head             TEXT NOT NULL,
      team_head            TEXT NOT NULL,
      merge_base           TEXT NOT NULL,
      raw_merged_tree      TEXT NOT NULL,
      clashes_json         TEXT NOT NULL,
      bodies_json          TEXT NOT NULL DEFAULT '{}',
      auto_kept_json       TEXT NOT NULL,
      picks_json           TEXT NOT NULL,
      staging              TEXT,
      state                TEXT NOT NULL,
      accepted_version_id  TEXT,
      extra_writes_json    TEXT,
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL,
      expires_at           INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_project_resolve_live
      ON project_resolve_sessions(project_id, hub_user_id, own_ref) WHERE state IN ('picking', 'combining', 'ready');
    CREATE INDEX IF NOT EXISTS idx_project_resolve_project ON project_resolve_sessions(project_id, state);

    -- F14h §2.3 design systems in GitLab: the repo record + latest version (tag) per design system.
    CREATE TABLE IF NOT EXISTS design_system_gitlab (
      design_system_id     TEXT PRIMARY KEY,
      gitlab_project_id    INTEGER NOT NULL,
      path_with_namespace  TEXT NOT NULL,
      default_branch       TEXT NOT NULL,
      workspace_id         TEXT NOT NULL,
      latest_version       TEXT,
      latest_tag           TEXT,
      latest_commit        TEXT,
      latest_digest        TEXT,
      latest_at            INTEGER,
      latest_stale         INTEGER NOT NULL DEFAULT 0,
      updated_at           INTEGER NOT NULL
    );
    -- H1 gate memory: a version proposal (merge request) and whether the daemon turned it into a tag.
    CREATE TABLE IF NOT EXISTS design_system_version_proposals (
      design_system_id     TEXT NOT NULL,
      version              TEXT NOT NULL,
      mr_iid               INTEGER NOT NULL,
      proposer_hub_user_id TEXT NOT NULL,
      state                TEXT NOT NULL,
      tag_commit           TEXT,
      error_code           TEXT,
      updated_at           INTEGER NOT NULL,
      PRIMARY KEY (design_system_id, version)
    );
    -- F16 version contract: every version tag the daemon has seen, with the commit
    -- recorded the first time (never re-pointed). A removed or moved tag flips to
    -- 'retracted' (row kept); 'invalid' tags are never a version.
    CREATE TABLE IF NOT EXISTS design_system_versions (
      design_system_id     TEXT NOT NULL,
      tag                  TEXT NOT NULL,
      version              TEXT NOT NULL,
      commit_sha           TEXT NOT NULL,
      digest               TEXT,
      state                TEXT NOT NULL,
      reason               TEXT,
      discovered_at        INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL,
      PRIMARY KEY (design_system_id, tag)
    );
    CREATE INDEX IF NOT EXISTS idx_ds_versions_version ON design_system_versions(design_system_id, version);
    -- Bulk-upgrade jobs (one per design system × version × project).
    CREATE TABLE IF NOT EXISTS design_system_upgrade_jobs (
      id                     TEXT PRIMARY KEY,
      design_system_id       TEXT NOT NULL,
      version                TEXT NOT NULL,
      project_id             TEXT NOT NULL,
      requester_hub_user_id  TEXT NOT NULL,
      phase                  TEXT NOT NULL,
      impact                 TEXT,
      review_json            TEXT,
      mr_iid                 INTEGER,
      own_head               TEXT,
      error_code             TEXT,
      updated_at             INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ds_upgrade_jobs_ds ON design_system_upgrade_jobs(design_system_id, version);
    CREATE INDEX IF NOT EXISTS idx_ds_upgrade_jobs_project ON design_system_upgrade_jobs(project_id);
  `);
  // Prelaunch hard cut: rows written by an intermediate local build without
  // an immutable provider binding are unsafe to expose after reassociation.
  // Drop them instead of guessing or migrating.
  const publicCommentCols = db.prepare(`PRAGMA table_info(public_gitlab_comments)`).all() as DbRow[];
  const publicCommentColumnNames = new Set(publicCommentCols.map((column) => String(column.name)));
  if (!['provider_url', 'gitlab_project_id'].every((name) => publicCommentColumnNames.has(name))
    || publicCommentColumnNames.has('namespace_kind') || publicCommentColumnNames.has('namespace_id')) {
    db.exec(`
      DROP TABLE public_gitlab_comments;
      CREATE TABLE public_gitlab_comments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        provider_url TEXT NOT NULL,
        gitlab_project_id INTEGER NOT NULL,
        author_user_id TEXT NOT NULL,
        input_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_public_gitlab_comments_project
        ON public_gitlab_comments(
          project_id, provider_url, gitlab_project_id, created_at ASC
        );
    `);
  }
  // F14d: `project_gitlab_sync.open_mr_iid` (the requester's open review of their line).
  const gitlabSyncCols = db.prepare(`PRAGMA table_info(project_gitlab_sync)`).all() as DbRow[];
  if (!gitlabSyncCols.some((c: DbRow) => c.name === 'open_mr_iid')) {
    db.exec(`ALTER TABLE project_gitlab_sync ADD COLUMN open_mr_iid INTEGER`);
  }
  // F14d: the create input (namespace, slug, deferred template snapshot) so a retry after a daemon restart rebuilds the same bootstrap.
  const scaffoldCols = db.prepare(`PRAGMA table_info(project_gitlab_scaffold)`).all() as DbRow[];
  if (!scaffoldCols.some((c: DbRow) => c.name === 'input_json')) {
    db.exec(`ALTER TABLE project_gitlab_scaffold ADD COLUMN input_json TEXT`);
  }
  // Forward-compatible column add for databases created before metadata_json.
  // SQLite has no IF NOT EXISTS for ALTER, so we check pragma_table_info.
  const cols = db.prepare(`PRAGMA table_info(projects)`).all() as DbRow[];
  if (!cols.some((c: DbRow) => c.name === 'metadata_json')) {
    db.exec(`ALTER TABLE projects ADD COLUMN metadata_json TEXT`);
  }
  if (!cols.some((c: DbRow) => c.name === 'custom_instructions')) {
    db.exec(`ALTER TABLE projects ADD COLUMN custom_instructions TEXT`);
  }
  const workspaceProjectCols = db.prepare(`PRAGMA table_info(workspace_projects)`).all() as DbRow[];
  if (!workspaceProjectCols.some((c: DbRow) => c.name === 'resource_hub_resource_id')) {
    db.exec(`ALTER TABLE workspace_projects ADD COLUMN resource_hub_resource_id TEXT`);
  }
  if (!workspaceProjectCols.some((c: DbRow) => c.name === 'cloud_tombstoned_at')) {
    db.exec(`ALTER TABLE workspace_projects ADD COLUMN cloud_tombstoned_at INTEGER`);
  }
  migrateWorkspaceProjectsSingleHome(db);
  const migratedWorkspaceProjectCols = db
    .prepare(`PRAGMA table_info(workspace_projects)`)
    .all() as DbRow[];
  if (!migratedWorkspaceProjectCols.some((c: DbRow) => c.name === 'metadata_refresh_pending')) {
    db.exec(
      `ALTER TABLE workspace_projects ADD COLUMN metadata_refresh_pending INTEGER NOT NULL DEFAULT 0`,
    );
  }
  const conversationCols = db.prepare(`PRAGMA table_info(conversations)`).all() as DbRow[];
  if (!conversationCols.some((c: DbRow) => c.name === 'session_mode')) {
    db.exec(`ALTER TABLE conversations ADD COLUMN session_mode TEXT NOT NULL DEFAULT 'design'`);
  }
  if (!conversationCols.some((c: DbRow) => c.name === 'intent_signals_json')) {
    db.exec(`ALTER TABLE conversations ADD COLUMN intent_signals_json TEXT`);
  }
  // Conversation ownership (multi-user team projects): the hub user who owns
  // the conversation and may change it. Nullable and additive — legacy rows
  // stay NULL until `collab/conversation-ownership.ts` backfills them lazily
  // from the starter of the conversation's first run.
  if (!conversationCols.some((c: DbRow) => c.name === 'owner_user_id')) {
    db.exec(`ALTER TABLE conversations ADD COLUMN owner_user_id TEXT`);
  }
  if (!conversationCols.some((c: DbRow) => c.name === 'owner_name')) {
    db.exec(`ALTER TABLE conversations ADD COLUMN owner_name TEXT`);
  }
  const messageCols = db.prepare(`PRAGMA table_info(messages)`).all() as DbRow[];
  if (!messageCols.some((c: DbRow) => c.name === 'agent_id')) {
    db.exec(`ALTER TABLE messages ADD COLUMN agent_id TEXT`);
  }
  if (!messageCols.some((c: DbRow) => c.name === 'agent_name')) {
    db.exec(`ALTER TABLE messages ADD COLUMN agent_name TEXT`);
  }
  if (!messageCols.some((c: DbRow) => c.name === 'run_id')) {
    db.exec(`ALTER TABLE messages ADD COLUMN run_id TEXT`);
  }
  if (!messageCols.some((c: DbRow) => c.name === 'run_status')) {
    db.exec(`ALTER TABLE messages ADD COLUMN run_status TEXT`);
  }
  if (!messageCols.some((c: DbRow) => c.name === 'result_delivery_state')) {
    db.exec(`ALTER TABLE messages ADD COLUMN result_delivery_state TEXT`);
  }
  if (!messageCols.some((c: DbRow) => c.name === 'last_run_event_id')) {
    db.exec(`ALTER TABLE messages ADD COLUMN last_run_event_id TEXT`);
  }
  if (!messageCols.some((c: DbRow) => c.name === 'comment_attachments_json')) {
    db.exec(`ALTER TABLE messages ADD COLUMN comment_attachments_json TEXT`);
  }
  if (!messageCols.some((c: DbRow) => c.name === 'feedback_json')) {
    db.exec(`ALTER TABLE messages ADD COLUMN feedback_json TEXT`);
  }
  if (!messageCols.some((c: DbRow) => c.name === 'pre_turn_file_names_json')) {
    db.exec(`ALTER TABLE messages ADD COLUMN pre_turn_file_names_json TEXT`);
  }
  // F13e: the project version recorded for the run behind this assistant
  // message. Daemon-written only (`setMessageHistoryVersionId`); client saves
  // never touch it.
  if (!messageCols.some((c: DbRow) => c.name === 'history_version_id')) {
    db.exec(`ALTER TABLE messages ADD COLUMN history_version_id TEXT`);
  }
  if (!messageCols.some((c: DbRow) => c.name === 'trace_object_files_json')) {
    db.exec(`ALTER TABLE messages ADD COLUMN trace_object_files_json TEXT`);
  }
  if (!messageCols.some((c: DbRow) => c.name === 'session_mode')) {
    db.exec(`ALTER TABLE messages ADD COLUMN session_mode TEXT`);
  }
  if (!messageCols.some((c: DbRow) => c.name === 'run_context_json')) {
    db.exec(`ALTER TABLE messages ADD COLUMN run_context_json TEXT`);
  }
  if (!messageCols.some((c: DbRow) => c.name === 'task_analytics_json')) {
    db.exec(`ALTER TABLE messages ADD COLUMN task_analytics_json TEXT`);
  }
  if (!messageCols.some((c: DbRow) => c.name === 'applied_plugin_snapshot_json')) {
    db.exec(`ALTER TABLE messages ADD COLUMN applied_plugin_snapshot_json TEXT`);
  }
  if (!messageCols.some((c: DbRow) => c.name === 'telemetry_finalized_at')) {
    db.exec(`ALTER TABLE messages ADD COLUMN telemetry_finalized_at INTEGER`);
  }
  // Fork divider (delivered design, cell 38): the marker that says "this turn
  // was forked, and here is the title the new conversation inherited". It has
  // to be a stored column, not a client-side flag — the divider is only
  // honest if it is still there after a reload.
  if (!messageCols.some((c: DbRow) => c.name === 'forked_into_json')) {
    db.exec(`ALTER TABLE messages ADD COLUMN forked_into_json TEXT`);
  }
  // Who stopped this turn (delivered design, cell 81). `runStatus: 'canceled'`
  // alone cannot tell a user's Stop from a daemon shutdown / project cleanup,
  // so the pause line would lie after a daemon restart. The origin has to be a
  // stored column for the same reason the fork divider is: the line is only
  // honest if it still says the same thing after a reload.
  if (!messageCols.some((c: DbRow) => c.name === 'cancel_origin')) {
    db.exec(`ALTER TABLE messages ADD COLUMN cancel_origin TEXT`);
  }
  const routineRunCols = db.prepare(`PRAGMA table_info(routine_runs)`).all() as DbRow[];
  if (!routineRunCols.some((c: DbRow) => c.name === 'error_code')) {
    db.exec(`ALTER TABLE routine_runs ADD COLUMN error_code TEXT`);
  }
  // F13b: audit column — hub user whose key the run used (NULL on a local daemon).
  if (!routineRunCols.some((c: DbRow) => c.name === 'actor_user_id')) {
    db.exec(`ALTER TABLE routine_runs ADD COLUMN actor_user_id TEXT`);
  }

  const previewCommentCols = db.prepare(`PRAGMA table_info(preview_comments)`).all() as DbRow[];
  if (!previewCommentCols.some((c: DbRow) => c.name === 'selection_kind')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN selection_kind TEXT`);
  }
  if (!previewCommentCols.some((c: DbRow) => c.name === 'member_count')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN member_count INTEGER`);
  }
  if (!previewCommentCols.some((c: DbRow) => c.name === 'pod_members_json')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN pod_members_json TEXT`);
  }
  if (!previewCommentCols.some((c: DbRow) => c.name === 'style_json')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN style_json TEXT`);
  }
  if (!previewCommentCols.some((c: DbRow) => c.name === 'attachments_json')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN attachments_json TEXT`);
  }
  if (!previewCommentCols.some((c: DbRow) => c.name === 'slide_index')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN slide_index INTEGER`);
  }
  migratePreviewCommentsSlideKey(db);
  // Team collaboration anchor columns — added after the slide-key rebuild so a legacy
  // table rebuild cannot drop them.
  const previewCommentAnchorCols = db.prepare(`PRAGMA table_info(preview_comments)`).all() as DbRow[];
  if (!previewCommentAnchorCols.some((c: DbRow) => c.name === 'anchor_state')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN anchor_state TEXT`);
  }
  if (!previewCommentAnchorCols.some((c: DbRow) => c.name === 'anchored_version')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN anchored_version INTEGER`);
  }
  if (!previewCommentAnchorCols.some((c: DbRow) => c.name === 'author_member_id')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN author_member_id TEXT`);
  }
  if (!previewCommentAnchorCols.some((c: DbRow) => c.name === 'last_good_position_json')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN last_good_position_json TEXT`);
  }
  // Multiple comments per element: edit by explicit id; creating another note
  // on the same element inserts a new row.
  migratePreviewCommentsAllowMultiplePerElement(db);
  // Stable canvas pin numbering + persisted sidebar order (recvq5BVsolIxi).
  // Added after the multi-per-element rebuild so a legacy table rebuild can
  // never drop them (same reasoning as the anchor columns above).
  const previewCommentPinCols = db.prepare(`PRAGMA table_info(preview_comments)`).all() as DbRow[];
  if (!previewCommentPinCols.some((c: DbRow) => c.name === 'pin_seq')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN pin_seq INTEGER`);
  }
  if (!previewCommentPinCols.some((c: DbRow) => c.name === 'pin_seq_confirmed')) {
    // 1 = final (no reconciliation pending). A NEW comment on a team-shared
    // project starts at 0 until the native-hub push confirms the real
    // cloud-assigned seq (see confirmPreviewCommentPinSeq) — see this file's
    // upsertPreviewComment for why a locally-computed pin_seq can otherwise
    // collide across two devices creating a comment in the same poll window.
    db.exec(`ALTER TABLE preview_comments ADD COLUMN pin_seq_confirmed INTEGER NOT NULL DEFAULT 1`);
  }
  if (!previewCommentPinCols.some((c: DbRow) => c.name === 'sort_key')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN sort_key REAL`);
  }
  backfillPreviewCommentPinSeqAndSortKey(db);
  // F14e K5: comments belong to (project, ref). NULL = default line / legacy.
  if (!previewCommentPinCols.some((c: DbRow) => c.name === 'ref')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN ref TEXT`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_preview_comments_ref ON preview_comments(project_id, ref, updated_at DESC)`);
  // Review kinds: what the reviewer is asking for, and a proposed replacement
  // text. NULL kind = a comment made before kinds existed (read as `change`).
  if (!previewCommentPinCols.some((c: DbRow) => c.name === 'kind')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN kind TEXT`);
  }
  if (!previewCommentPinCols.some((c: DbRow) => c.name === 'suggestion')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN suggestion TEXT`);
  }
  // Comments follow the page: the line / version a reviewer was LOOKING AT in
  // the read-only viewer (team version, teammate's line). NULL = own work.
  if (!previewCommentPinCols.some((c: DbRow) => c.name === 'viewed_ref')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN viewed_ref TEXT`);
  }
  if (!previewCommentPinCols.some((c: DbRow) => c.name === 'viewed_version')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN viewed_version TEXT`);
  }
  // H2 component annotations: `{ lib, name, displayName?, libDisplayName? }`
  // of the design-system component the anchor sits in; NULL when none.
  if (!previewCommentPinCols.some((c: DbRow) => c.name === 'component_json')) {
    db.exec(`ALTER TABLE preview_comments ADD COLUMN component_json TEXT`);
  }
  // Annotation lifecycle (part 1): every send of an annotation to the agent
  // and every visible lifecycle step. Additive tables only — no column is added
  // to preview_comments and no existing row is rewritten.
  db.exec(ANNOTATION_LIFECYCLE_SCHEMA_SQL);
  const annotationSendCols = db.prepare(`PRAGMA table_info(preview_comment_sends)`).all() as DbRow[];
  if (!annotationSendCols.some((c: DbRow) => c.name === 'page_missing')) {
    db.exec(`ALTER TABLE preview_comment_sends ADD COLUMN page_missing INTEGER`);
  }
  const deploymentCols = db.prepare(`PRAGMA table_info(deployments)`).all() as DbRow[];
  if (!deploymentCols.some((c: DbRow) => c.name === 'status')) {
    db.exec(`ALTER TABLE deployments ADD COLUMN status TEXT NOT NULL DEFAULT 'ready'`);
  }
  if (!deploymentCols.some((c: DbRow) => c.name === 'status_message')) {
    db.exec(`ALTER TABLE deployments ADD COLUMN status_message TEXT`);
  }
  if (!deploymentCols.some((c: DbRow) => c.name === 'reachable_at')) {
    db.exec(`ALTER TABLE deployments ADD COLUMN reachable_at INTEGER`);
  }
  if (!deploymentCols.some((c: DbRow) => c.name === 'provider_metadata_json')) {
    db.exec(`ALTER TABLE deployments ADD COLUMN provider_metadata_json TEXT`);
  }
  // schedule_json holds the full RoutineSchedule object (kind discriminator
  // plus kind-specific fields like time/timezone/weekday). The legacy
  // schedule_kind/schedule_value columns are kept populated for query
  // convenience and as a fallback when reading rows written before this
  // column existed.
  const routineCols = db.prepare(`PRAGMA table_info(routines)`).all() as DbRow[];
  if (routineCols.length > 0 && !routineCols.some((c: DbRow) => c.name === 'schedule_json')) {
    db.exec(`ALTER TABLE routines ADD COLUMN schedule_json TEXT`);
  }
  if (routineCols.length > 0 && !routineCols.some((c: DbRow) => c.name === 'context_json')) {
    db.exec(`ALTER TABLE routines ADD COLUMN context_json TEXT`);
  }
  // F13b: routine owner binding + one-slot-deep skip state. NULL owner =
  // unowned (local mode; legacy multi-user rows — no backfill).
  const routineOwnerAdds: Array<[string, string]> = [
    ['owner_hub_user_id', 'TEXT'],
    ['owner_user_json', 'TEXT'],
    ['owner_claimed_at', 'INTEGER'],
    ['last_skip_at', 'INTEGER'],
    ['last_skip_slot_at', 'INTEGER'],
    ['last_skip_reason', 'TEXT'],
  ];
  for (const [column, type] of routineOwnerAdds) {
    if (routineCols.length > 0 && !routineCols.some((c: DbRow) => c.name === column)) {
      db.exec(`ALTER TABLE routines ADD COLUMN ${column} ${type}`);
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_routines_owner ON routines(owner_hub_user_id)`);
  const agentSessionCols = db.prepare(`PRAGMA table_info(agent_sessions)`).all() as DbRow[];
  if (agentSessionCols.length > 0 && !agentSessionCols.some((c: DbRow) => c.name === 'stable_prompt_hash')) {
    db.exec(`ALTER TABLE agent_sessions ADD COLUMN stable_prompt_hash TEXT`);
  }
  // Drift attribution (see agent_sessions CREATE TABLE comment). Rows written
  // before this column exists read back null and report `unattributed` for one
  // turn, then self-heal on the next write.
  if (agentSessionCols.length > 0 && !agentSessionCols.some((c: DbRow) => c.name === 'stable_prompt_sections')) {
    db.exec(`ALTER TABLE agent_sessions ADD COLUMN stable_prompt_sections TEXT`);
  }
  // Resume identity guard columns (see agent_sessions CREATE TABLE comment).
  if (agentSessionCols.length > 0 && !agentSessionCols.some((c: DbRow) => c.name === 'model')) {
    db.exec(`ALTER TABLE agent_sessions ADD COLUMN model TEXT`);
  }
  if (agentSessionCols.length > 0 && !agentSessionCols.some((c: DbRow) => c.name === 'cwd')) {
    db.exec(`ALTER TABLE agent_sessions ADD COLUMN cwd TEXT`);
  }
  if (agentSessionCols.length > 0 && !agentSessionCols.some((c: DbRow) => c.name === 'last_message_id')) {
    db.exec(`ALTER TABLE agent_sessions ADD COLUMN last_message_id TEXT`);
  }
  if (agentSessionCols.length > 0 && !agentSessionCols.some((c: DbRow) => c.name === 'last_input_tokens')) {
    db.exec(`ALTER TABLE agent_sessions ADD COLUMN last_input_tokens INTEGER`);
  }
  // F11c resume identity: the hub actor a session was driven under. Rows
  // written before this column read back null; on a multi-user daemon the
  // null/actor mismatch reseeds once (`actor_changed`), single-user compares
  // null/null and is unchanged.
  if (agentSessionCols.length > 0 && !agentSessionCols.some((c: DbRow) => c.name === 'actor_user_id')) {
    db.exec(`ALTER TABLE agent_sessions ADD COLUMN actor_user_id TEXT`);
  }
  const tabsStateCols = db.prepare(`PRAGMA table_info(tabs_state)`).all() as DbRow[];
  if (tabsStateCols.length > 0 && !tabsStateCols.some((c: DbRow) => c.name === 'state_json')) {
    db.exec(`ALTER TABLE tabs_state ADD COLUMN state_json TEXT`);
  }
  migrateCritique(db);
  migrateMediaTasks(db);
  migrateLibrary(db);
  migratePlugins(db);
  migrateProjectScenarioBindings(db);
  migrateStrategyTaskStore(db);
  migrateChatArtifacts(db);
  // Legacy hub-shared project lane digest cache (retired in Q-A, 2026-11-16).
  // Nothing reads or writes it any more; the table is kept so existing data
  // is never dropped.
  db.exec(`
    CREATE TABLE IF NOT EXISTS collab_sync_snapshots (
      face TEXT NOT NULL,
      account_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      digest_token TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (face, account_id, workspace_id)
    );
  `);
  migrateCommentRelayOutbox(db);
  migrateDesignRuntimeStore(db);
  migrateDaemonSessions(db);
  migratePreviewScopes(db);
  migrateWorkbenchTables(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_tickets (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      req_id TEXT NOT NULL,
      version_label TEXT NOT NULL DEFAULT 'draft',
      provider TEXT NOT NULL CHECK (provider IN ('gitlab_issue', 'feishu_project')),
      module_tag TEXT NOT NULL DEFAULT 'backend' CHECK (module_tag IN ('frontend', 'backend', 'qa')),
      key TEXT NOT NULL,
      external_id TEXT NOT NULL,
      title TEXT NOT NULL,
      title_json TEXT,
      description TEXT,
      url TEXT,
      status TEXT NOT NULL CHECK (status IN ('todo', 'in_progress', 'in_review', 'done')),
      external_status TEXT NOT NULL,
      sync_direction TEXT NOT NULL CHECK (sync_direction IN ('pushed', 'pulled', 'synced')),
      gitlab_project_id INTEGER,
      gitlab_issue_iid INTEGER,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      synced_at INTEGER NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_dev_tickets_project_req
      ON dev_tickets(project_id, req_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS feishu_bot_configs (
      project_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      webhook_url TEXT,
      webhook_secret TEXT,
      chat_id TEXT,
      events_json TEXT NOT NULL DEFAULT '["review_ready","prototype_outdated","comment_mention"]',
      notify_on_review_ready INTEGER NOT NULL DEFAULT 1,
      notify_on_prototype_outdated INTEGER NOT NULL DEFAULT 1,
      notify_on_comment_mention INTEGER NOT NULL DEFAULT 1,
      enable_bot_chat_command INTEGER NOT NULL DEFAULT 0,
      intake_bound_at INTEGER,
      updated_by TEXT,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS feishu_notifications (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      title TEXT NOT NULL,
      title_json TEXT,
      body TEXT NOT NULL,
      summary_json TEXT,
      target TEXT,
      status TEXT NOT NULL CHECK (status IN ('sent', 'failed', 'unconfigured', 'disabled')),
      error TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_feishu_notifications_project
      ON feishu_notifications(project_id, created_at DESC);
  `);
  const botConfigCols = db.prepare('PRAGMA table_info(feishu_bot_configs)').all() as DbRow[];
  if (!botConfigCols.some((column) => column.name === 'intake_bound_at')) {
    db.transaction(() => db.exec(`
      ALTER TABLE feishu_bot_configs ADD COLUMN intake_bound_at INTEGER;
      UPDATE feishu_bot_configs SET intake_bound_at = updated_at WHERE chat_id IN (
        SELECT chat_id FROM feishu_bot_configs
        WHERE enabled = 1 AND enable_bot_chat_command = 1 AND chat_id IS NOT NULL
        GROUP BY chat_id HAVING COUNT(*) = 1
      ) AND enabled = 1 AND enable_bot_chat_command = 1;
    `))();
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_feishu_intake_chat
    ON feishu_bot_configs(chat_id) WHERE intake_bound_at IS NOT NULL;`);
}

/**
 * Bind every project to exactly ONE workspace, and make any other state
 * unrepresentable.
 *
 * Product ruling (2026-07-21): a project is created in a workspace and lives
 * there; sharing flips `visibility` within that workspace rather than projecting
 * the project into a second one. See collab/workspace-project-home.ts for the
 * full statement and for the rule that picks the surviving row.
 *
 * Two steps, in this order, inside one transaction:
 *   1. collapse the duplicate rows an older build's blanket back-fill wrote —
 *      on the dogfood database 23 of 31 projects had rows in 2-4 workspaces;
 *   2. narrow the primary key from `(workspace_id, project_id)` back to
 *      `project_id`, which is what it was before a migration widened it (the
 *      table it renamed was called `workspace_projects_legacy_single_project`).
 *
 * The order matters: the rebuild's INSERT would fail on the narrowed key if the
 * duplicates were still there. Step 1 therefore runs on every startup, not just
 * on the one that narrows the key, so a row that predates this build is repaired
 * even if the key was already narrow. It is idempotent and costs one indexed
 * scan.
 *
 * A migration rather than the startup reconciliation used for impossible team
 * shares (server.ts `reconcileImpossibleTeamShares`): that one needs the
 * workspace DIRECTORY to decide, which is a signed-in network fact, so it cannot
 * run before the first read. This one decides from the table alone, so it can —
 * and it must, because the read path below now assumes at most one row.
 */
function migrateWorkspaceProjectsSingleHome(db: SqliteDb): void {
  const collapse = db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT project_id AS projectId,
                workspace_id AS workspaceId,
                visibility,
                created_by_workspace_member_id AS createdByWorkspaceMemberId,
                created_at AS createdAt
           FROM workspace_projects`,
      )
      .all() as WorkspaceProjectHomeRow[];
    const decisions = collapseWorkspaceProjectHomes(rows);
    if (decisions.length === 0) return 0;
    const drop = db.prepare(
      `DELETE FROM workspace_projects WHERE workspace_id = ? AND project_id = ?`,
    );
    let dropped = 0;
    for (const decision of decisions) {
      for (const row of decision.drop) {
        drop.run(row.workspaceId, row.projectId);
        dropped += 1;
      }
    }
    return dropped;
  });
  const dropped = collapse();
  if (dropped > 0) {
    console.warn(
      `[od] bound ${dropped} duplicated workspace project row(s) to a single workspace each. ` +
        'A project belongs to one workspace; the extras came from an older blanket back-fill.',
    );
  }

  const cols = db.prepare(`PRAGMA table_info(workspace_projects)`).all() as DbRow[];
  const projectPk = cols.find((c: DbRow) => c.name === 'project_id')?.pk ?? 0;
  const workspacePk = cols.find((c: DbRow) => c.name === 'workspace_id')?.pk ?? 0;
  if (projectPk === 1 && workspacePk === 0) return;

  db.exec(`
    DROP INDEX IF EXISTS idx_workspace_projects_workspace_visibility;
    ALTER TABLE workspace_projects RENAME TO workspace_projects_legacy_multi_workspace;
    CREATE TABLE workspace_projects (
      project_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      visibility TEXT NOT NULL CHECK (visibility IN ('personal', 'team')),
      resource_state TEXT NOT NULL CHECK (resource_state IN ('active', 'frozen', 'deleted')),
      created_by_workspace_member_id TEXT,
      updated_by_workspace_member_id TEXT,
      resource_hub_resource_id TEXT,
      cloud_tombstoned_at INTEGER,
      sync_state TEXT,
      metadata_refresh_pending INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    INSERT INTO workspace_projects
      (project_id, workspace_id, visibility, resource_state,
       created_by_workspace_member_id, updated_by_workspace_member_id,
       resource_hub_resource_id, cloud_tombstoned_at,
       sync_state, version, created_at, updated_at)
    SELECT project_id, workspace_id, visibility, resource_state,
           created_by_workspace_member_id, updated_by_workspace_member_id,
           resource_hub_resource_id, cloud_tombstoned_at,
           sync_state, version, created_at, updated_at
      FROM workspace_projects_legacy_multi_workspace;
    DROP TABLE workspace_projects_legacy_multi_workspace;
    CREATE INDEX IF NOT EXISTS idx_workspace_projects_workspace_visibility
      ON workspace_projects(workspace_id, visibility, updated_at DESC);
  `);
}

function migratePreviewCommentsSlideKey(db: SqliteDb): void {
  const table = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'preview_comments'`)
    .get() as DbRow | undefined;
  const tableSql = String(table?.sql ?? '');
  const hasSlideKey = /\bslide_key\b/i.test(tableSql);
  const hasLegacyUnique = /UNIQUE\s*\(\s*project_id\s*,\s*conversation_id\s*,\s*file_path\s*,\s*element_id\s*\)/i
    .test(tableSql);
  if (hasSlideKey && !hasLegacyUnique) return;

  db.exec(`
    CREATE TABLE preview_comments_next (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      element_id TEXT NOT NULL,
      selector TEXT NOT NULL,
      label TEXT NOT NULL,
      text TEXT NOT NULL,
      position_json TEXT NOT NULL,
      html_hint TEXT NOT NULL,
      selection_kind TEXT,
      member_count INTEGER,
      pod_members_json TEXT,
      style_json TEXT,
      attachments_json TEXT,
      slide_index INTEGER,
      slide_key INTEGER NOT NULL DEFAULT -1,
      note TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    INSERT INTO preview_comments_next
      (id, project_id, conversation_id, file_path, element_id, selector, label,
       text, position_json, html_hint, selection_kind, member_count, pod_members_json,
       style_json, attachments_json, slide_index, slide_key, note, status, created_at, updated_at)
    SELECT id, project_id, conversation_id, file_path, element_id, selector, label,
       text, position_json, html_hint, selection_kind, member_count, pod_members_json,
       style_json, attachments_json, slide_index, COALESCE(slide_index, -1), note, status, created_at, updated_at
      FROM preview_comments;

    DROP TABLE preview_comments;
    ALTER TABLE preview_comments_next RENAME TO preview_comments;
    CREATE INDEX IF NOT EXISTS idx_preview_comments_conversation
      ON preview_comments(project_id, conversation_id, updated_at DESC);
  `);
}

/**
 * Rebuild `preview_comments` so comments are keyed by `id` only.
 *
 * Older schemas had a natural unique key on project/conversation/file/element/
 * slide/author. That prevented multiple notes by the same member on one
 * element. Editing now requires the caller to send an explicit comment id.
 */
function migratePreviewCommentsAllowMultiplePerElement(db: SqliteDb): void {
  const table = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'preview_comments'`)
    .get() as DbRow | undefined;
  const tableSql = String(table?.sql ?? '');
  const hasNaturalUnique = /UNIQUE\s*\([^)]*\bproject_id\b[^)]*\belement_id\b[^)]*\)/i.test(tableSql);
  if (!hasNaturalUnique) return;

  db.exec(`
    CREATE TABLE preview_comments_multi_next (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      element_id TEXT NOT NULL,
      selector TEXT NOT NULL,
      label TEXT NOT NULL,
      text TEXT NOT NULL,
      position_json TEXT NOT NULL,
      html_hint TEXT NOT NULL,
      selection_kind TEXT,
      member_count INTEGER,
      pod_members_json TEXT,
      style_json TEXT,
      attachments_json TEXT,
      slide_index INTEGER,
      slide_key INTEGER NOT NULL DEFAULT -1,
      note TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      anchor_state TEXT,
      anchored_version INTEGER,
      author_member_id TEXT,
      last_good_position_json TEXT,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    INSERT INTO preview_comments_multi_next
      (id, project_id, conversation_id, file_path, element_id, selector, label,
       text, position_json, html_hint, selection_kind, member_count, pod_members_json,
       style_json, attachments_json, slide_index, slide_key, note, status, created_at, updated_at,
       anchor_state, anchored_version, author_member_id, last_good_position_json)
    SELECT id, project_id, conversation_id, file_path, element_id, selector, label,
       text, position_json, html_hint, selection_kind, member_count, pod_members_json,
       style_json, attachments_json, slide_index, slide_key, note, status, created_at, updated_at,
       anchor_state, anchored_version, author_member_id, last_good_position_json
      FROM preview_comments;

    DROP TABLE preview_comments;
    ALTER TABLE preview_comments_multi_next RENAME TO preview_comments;
    CREATE INDEX IF NOT EXISTS idx_preview_comments_conversation
      ON preview_comments(project_id, conversation_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_preview_comments_conversation_created
      ON preview_comments(project_id, conversation_id, created_at ASC);
  `);
}

/**
 * Backfill `pin_seq`/`sort_key` for rows written before those columns
 * existed. Cheap no-op once every row is backfilled (the WHERE clause skips
 * already-assigned rows), so it is safe to call on every startup.
 *
 * `pin_seq` is assigned per (project_id, file_path), ordered exactly like the
 * pre-existing canvas numbering (`created_at ASC, rowid ASC` — see
 * `listPreviewComments`), so an already-open project's pin numbers do not
 * visibly change the moment this migration lands.
 *
 * `sort_key` backfills to `created_at` so the new sort-by-sort_key-descending
 * default (see FileViewer's `visibleSideComments`) reproduces "newest first"
 * for every pre-existing comment too, not just ones created after this ships.
 */
function backfillPreviewCommentPinSeqAndSortKey(db: SqliteDb): void {
  const pending = db
    .prepare(
      `SELECT id, project_id AS projectId, file_path AS filePath, created_at AS createdAt
         FROM preview_comments
        WHERE pin_seq IS NULL
        ORDER BY project_id ASC, file_path ASC, created_at ASC, rowid ASC`,
    )
    .all() as DbRow[];
  if (pending.length === 0) return;
  const setPinSeq = db.prepare(`UPDATE preview_comments SET pin_seq = ? WHERE id = ?`);
  const setSortKey = db.prepare(
    `UPDATE preview_comments SET sort_key = ? WHERE id = ? AND sort_key IS NULL`,
  );
  // Seed each scope's counter from whatever is already assigned there (belt
  // and suspenders — in the normal flow this backfill clears every NULL row in
  // one pass at the first startup after the migration lands, so there is
  // nothing already-assigned to seed from, but a partial prior run must not
  // renumber from 1 and collide with rows that already have a real pin_seq).
  const alreadyAssigned = db
    .prepare(
      `SELECT project_id AS projectId, file_path AS filePath, MAX(pin_seq) AS maxSeq
         FROM preview_comments
        WHERE pin_seq IS NOT NULL
        GROUP BY project_id, file_path`,
    )
    .all() as DbRow[];
  const nextPinSeqByScope = new Map<string, number>();
  for (const row of alreadyAssigned) {
    nextPinSeqByScope.set(`${row.projectId} ${row.filePath}`, Number(row.maxSeq) || 0);
  }
  const backfill = db.transaction(() => {
    for (const row of pending) {
      const scopeKey = `${row.projectId} ${row.filePath}`;
      const nextSeq = (nextPinSeqByScope.get(scopeKey) ?? 0) + 1;
      nextPinSeqByScope.set(scopeKey, nextSeq);
      setPinSeq.run(nextSeq, row.id);
      setSortKey.run(row.createdAt, row.id);
    }
  });
  backfill();
}

// ---------- deployments ----------

// The `deployments` table (schema + migrations above) is kept for existing
// data; the Vercel / Cloudflare Pages deploy feature that read and wrote it
// was removed from this fork, so there are no query helpers.

// ---------- projects ----------

const PROJECT_COLS = `id, name, skill_id AS skillId,
  design_system_id AS designSystemId,
  pending_prompt AS pendingPrompt,
  metadata_json AS metadataJson,
  applied_plugin_snapshot_id AS appliedPluginSnapshotId,
  custom_instructions AS customInstructions,
  created_at AS createdAt,
  updated_at AS updatedAt`;

/**
 * F14h: a GitLab design system keeps a hidden `projects` row (`ds-<id>`,
 * `metadata.kind:'design-system'`) so the F14c clone/sync tables' foreign keys
 * hold; it is never a catalogue project. Every list query excludes it.
 */
export const NOT_DESIGN_SYSTEM_ROW_SQL = `(metadata_json IS NULL OR json_extract(metadata_json, '$.kind') IS NOT 'design-system')`;

export function listProjects(db: SqliteDb) {
  const rows = db
    .prepare(
      `SELECT ${PROJECT_COLS}
         FROM projects
        WHERE ${NOT_DESIGN_SYSTEM_ROW_SQL}
        ORDER BY updated_at DESC`,
    )
    .all() as DbRow[];
  return rows.map(normalizeProject);
}

/**
 * Every project with NO `workspace_projects` binding row at all — the "no
 * scope" catalog `GET /api/projects` must actually serve (spec 04 §10.2#1).
 * `listProjects` above stays the unfiltered form other internal callers
 * (library-sync's inventory scan, `listProjectIds` for the design-run
 * cross-reference) legitimately still want; this is the ONE new consumer that
 * needs the join. A project bound to ANY workspace — personal or team — is
 * someone's claimed resource and must not leak into a headerless read.
 */
export function listUnboundProjects(db: SqliteDb) {
  const rows = db
    .prepare(
      `SELECT p.id, p.name, p.skill_id AS skillId,
              p.design_system_id AS designSystemId,
              p.pending_prompt AS pendingPrompt,
              p.metadata_json AS metadataJson,
              p.applied_plugin_snapshot_id AS appliedPluginSnapshotId,
              p.custom_instructions AS customInstructions,
              p.created_at AS createdAt,
              p.updated_at AS updatedAt
         FROM projects p
         LEFT JOIN workspace_projects wp ON wp.project_id = p.id
        WHERE wp.project_id IS NULL
          AND ${NOT_DESIGN_SYSTEM_ROW_SQL}
        ORDER BY p.updated_at DESC`,
    )
    .all() as DbRow[];
  return rows.map(normalizeProject);
}

export function getWorkspaceProject(db: SqliteDb, workspaceId: string, projectId: string) {
  return db
    .prepare(
      `SELECT project_id AS projectId,
              workspace_id AS workspaceId,
              visibility,
              resource_state AS resourceState,
              created_by_workspace_member_id AS createdByWorkspaceMemberId,
              updated_by_workspace_member_id AS updatedByWorkspaceMemberId,
              resource_hub_resource_id AS resourceHubResourceId,
              cloud_tombstoned_at AS cloudTombstonedAt,
              sync_state AS syncState,
              version,
              created_at AS createdAt,
              updated_at AS updatedAt
         FROM workspace_projects
        WHERE workspace_id = ? AND project_id = ?`,
    )
    .get(workspaceId, projectId) as DbRow | undefined;
}

export function listWorkspaceProjects(db: SqliteDb, workspaceId: string) {
  return db
    .prepare(
      `SELECT p.id,
              p.name,
              p.skill_id AS skillId,
              p.design_system_id AS designSystemId,
              p.pending_prompt AS pendingPrompt,
              p.metadata_json AS metadataJson,
              p.applied_plugin_snapshot_id AS appliedPluginSnapshotId,
              p.custom_instructions AS customInstructions,
              p.created_at AS createdAt,
              p.updated_at AS updatedAt,
              wp.project_id AS workspaceProjectId,
              wp.workspace_id AS workspaceId,
              wp.visibility AS workspaceVisibility,
              wp.resource_state AS resourceState,
              wp.created_by_workspace_member_id AS createdByWorkspaceMemberId,
              wp.updated_by_workspace_member_id AS updatedByWorkspaceMemberId,
              wp.resource_hub_resource_id AS resourceHubResourceId,
              wp.cloud_tombstoned_at AS cloudTombstonedAt,
              wp.sync_state AS syncState,
              wp.version AS workspaceVersion,
              wp.created_at AS workspaceCreatedAt,
              wp.updated_at AS workspaceUpdatedAt
         FROM workspace_projects wp
         JOIN projects p ON p.id = wp.project_id
        WHERE wp.workspace_id = ?
          AND ${NOT_DESIGN_SYSTEM_ROW_SQL}
        ORDER BY MAX(p.updated_at, wp.updated_at) DESC`,
    )
    .all(workspaceId) as DbRow[];
}

/**
 * Every project's workspace, as one map. The bulk form of
 * {@link getWorkspaceProjectByProjectId}, for list endpoints that would
 * otherwise issue one lookup per project on a hot path.
 */
export function listWorkspaceProjectBindings(db: SqliteDb): Map<string, string> {
  const rows = db
    .prepare(`SELECT project_id AS projectId, workspace_id AS workspaceId FROM workspace_projects`)
    .all() as Array<{ projectId: string; workspaceId: string }>;
  return new Map(rows.map((row) => [row.projectId, row.workspaceId]));
}

export function listTeamWorkspaceProjectShares(db: SqliteDb) {
  return db
    .prepare(
      `SELECT project_id AS projectId,
              workspace_id AS workspaceId,
              visibility,
              created_by_workspace_member_id AS createdByWorkspaceMemberId,
              updated_by_workspace_member_id AS updatedByWorkspaceMemberId,
              sync_state AS syncState,
              metadata_refresh_pending AS metadataRefreshPending
         FROM workspace_projects
        WHERE visibility = 'team'
          AND resource_state != 'deleted'`,
    )
    .all() as DbRow[];
}

/**
 * Durable metadata-only catalog repair marker. This is intentionally separate
 * from `sync_state`: a failed rename upsert does not mean the project's
 * published content failed to sync.
 */
export function setWorkspaceProjectMetadataRefreshPending(
  db: SqliteDb,
  workspaceId: string,
  projectId: string,
  pending: boolean,
): void {
  db.prepare(
    `UPDATE workspace_projects
        SET metadata_refresh_pending = ?
      WHERE workspace_id = ? AND project_id = ?`,
  ).run(pending ? 1 : 0, workspaceId, projectId);
}

/**
 * The workspace a project belongs to, looked up by project alone.
 *
 * A project has exactly one workspace (see collab/workspace-project-home.ts), so
 * this — not `getWorkspaceProject(db, workspaceId, projectId)` — is the question
 * to ask before binding a project anywhere. Asking the two-key form and getting
 * nothing back means "not in THIS workspace", which an older build mistook for
 * "not bound anywhere" and answered by writing another row.
 */
export function getWorkspaceProjectByProjectId(db: SqliteDb, projectId: string) {
  return db
    .prepare(
      `SELECT project_id AS projectId,
              workspace_id AS workspaceId,
              visibility,
              resource_state AS resourceState,
              created_by_workspace_member_id AS createdByWorkspaceMemberId,
              updated_by_workspace_member_id AS updatedByWorkspaceMemberId,
              resource_hub_resource_id AS resourceHubResourceId,
              cloud_tombstoned_at AS cloudTombstonedAt,
              sync_state AS syncState,
              version,
              created_at AS createdAt,
              updated_at AS updatedAt
         FROM workspace_projects
        WHERE project_id = ?`,
    )
    .get(projectId) as DbRow | undefined;
}

/**
 * The `updatedAt` a writer passes when its write is SYNC, not a local person's
 * change: keep the row's existing answer instead of stamping "now".
 *
 * A project's `updated_at` answers exactly one question for the UI — when did a
 * person last change this project's conversations, files, or name? The project
 * card renders it as one relative time and the list sorts by it, folding the
 * project row and its `workspace_projects` binding together with
 * `MAX(p.updated_at, wp.updated_at)` (see `listWorkspaceProjects` below and
 * `normalizeWorkspaceProjectRow` in routes/project/index.ts). So BOTH rows have
 * to answer it, and only a local action may answer it with `Date.now()`.
 *
 * Sync writes rows without anything having changed: materializing a teammate's
 * pulled content, clearing a revocation or placeholder flag once that pull
 * lands, advancing `sync_state` after a background upload, reconciling a
 * binding against the team catalog. A writer on one of those paths must either
 * carry the ORIGIN's timestamp when it has one (as `materializePulledTeamMirror`
 * does) or pass this marker. Letting them fall through to "now" is what made a
 * member's card read 「刚刚更新」 hours after a background pull they never asked
 * for — the reported bug.
 */
export const SYNC_KEEPS_UPDATED_AT = '__od.sync-keeps-updated-at__' as const;

/**
 * Resolve a patch's `updatedAt` for a row that already exists: an explicit
 * number wins, {@link SYNC_KEEPS_UPDATED_AT} keeps `existing`, and anything
 * else (a patch that simply omits it) stamps now.
 */
function nextUpdatedAt(patched: unknown, existing: unknown): number {
  if (typeof patched === 'number') return patched;
  if (patched === SYNC_KEEPS_UPDATED_AT && typeof existing === 'number') {
    return existing;
  }
  return Date.now();
}

/**
 * Bind a project to a workspace, or return the binding it already has.
 *
 * Deliberately keyed on the PROJECT, not on `(workspace, project)`: a project
 * already bound elsewhere is returned as-is rather than bound a second time.
 * That is what makes the caller's "ensure" idempotent across workspaces instead
 * of one back-fill per workspace visited — and it is also what the narrowed
 * primary key now enforces, so an accidental second insert throws instead of
 * silently duplicating.
 *
 * A fresh binding's `updated_at` falls back to the PROJECT's own `updated_at`,
 * not to now: the project list reports `MAX(p.updated_at, wp.updated_at)` as one
 * "last changed" time, so a binding written while syncing an old project must
 * not claim the project just changed (see {@link SYNC_KEEPS_UPDATED_AT}). A
 * caller that genuinely means "now" — a brand-new project — gets the same answer
 * either way, because its project row was stamped now a moment ago.
 */
export function ensureWorkspaceProject(db: SqliteDb, input: DbRow) {
  const now = Date.now();
  const existing = getWorkspaceProjectByProjectId(db, input.projectId);
  if (existing) return existing;
  const boundProjectUpdatedAt = getProject(db, input.projectId)?.updatedAt;
  const insertedUpdatedAt = typeof input.updatedAt === 'number'
    ? input.updatedAt
    : typeof boundProjectUpdatedAt === 'number'
      ? boundProjectUpdatedAt
      : now;
  db.prepare(
    `INSERT INTO workspace_projects
       (project_id, workspace_id, visibility, resource_state,
        created_by_workspace_member_id, updated_by_workspace_member_id,
        resource_hub_resource_id, cloud_tombstoned_at,
        sync_state, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.projectId,
    input.workspaceId,
    input.visibility ?? 'personal',
    input.resourceState ?? 'active',
    input.createdByWorkspaceMemberId ?? null,
    input.updatedByWorkspaceMemberId ?? input.createdByWorkspaceMemberId ?? null,
    input.resourceHubResourceId ?? null,
    input.cloudTombstonedAt ?? null,
    input.syncState ?? 'local_only',
    input.version ?? 1,
    input.createdAt ?? now,
    insertedUpdatedAt,
  );
  return getWorkspaceProject(db, input.workspaceId, input.projectId);
}

export function updateWorkspaceProject(db: SqliteDb, workspaceId: string, projectId: string, patch: DbRow) {
  assertNoProjectGitLabRelocation(db, projectId);
  const existing = getWorkspaceProject(db, workspaceId, projectId);
  if (!existing) return null;
  const next: DbRow = {
    ...existing,
    ...patch,
    resourceHubResourceId: patch.resourceHubResourceId === undefined
      ? existing.resourceHubResourceId
      : patch.resourceHubResourceId,
    cloudTombstonedAt: patch.cloudTombstonedAt === undefined
      ? existing.cloudTombstonedAt
      : patch.cloudTombstonedAt,
    updatedAt: nextUpdatedAt(patch.updatedAt, existing.updatedAt),
  };
  db.prepare(
    `UPDATE workspace_projects
        SET workspace_id = ?,
            visibility = ?,
            resource_state = ?,
            created_by_workspace_member_id = ?,
            updated_by_workspace_member_id = ?,
            resource_hub_resource_id = ?,
            cloud_tombstoned_at = ?,
            sync_state = ?,
            version = ?,
            updated_at = ?
      WHERE workspace_id = ? AND project_id = ?`,
  ).run(
    workspaceId,
    next.visibility,
    next.resourceState,
    next.createdByWorkspaceMemberId ?? null,
    next.updatedByWorkspaceMemberId ?? null,
    next.resourceHubResourceId ?? null,
    next.cloudTombstonedAt ?? null,
    next.syncState ?? null,
    next.version ?? 1,
    next.updatedAt,
    workspaceId,
    projectId,
  );
  return getWorkspaceProject(db, workspaceId, projectId);
}

/**
 * Update a project's `workspace_projects` row by project alone, reassigning
 * `workspace_id` to whatever the caller passes — the one case where the row's
 * CURRENT workspace is allowed to differ from the workspace this event is
 * asserting.
 *
 * `updateWorkspaceProject` requires the caller to already know the row's
 * current `workspace_id` (its lookup and its `WHERE` both key on it), which is
 * right for callers acting on a row they just read. It is wrong for a remote
 * team-share notification: the local row can predate the share (a personal
 * draft the user made before ever joining the team it just got shared into),
 * so it sits under an unrelated, stale `workspace_id`. Asking
 * `updateWorkspaceProject(db, newWorkspaceId, ...)` in that case finds nothing
 * — same shape of mistake `getWorkspaceProjectByProjectId`'s own doc comment
 * warns about — and the row is silently never migrated: visibility and
 * sync_state stay frozen at whatever they were, so the project never starts
 * pulling the sharer's updates.
 */
export function rebindWorkspaceProject(
  db: SqliteDb,
  projectId: string,
  patch: DbRow,
  options: { allowGitLabRelocation?: boolean } = {},
) {
  if (!options.allowGitLabRelocation) assertNoProjectGitLabRelocation(db, projectId);
  const existing = getWorkspaceProjectByProjectId(db, projectId);
  if (!existing) return null;
  const workspaceId = typeof patch.workspaceId === 'string' ? patch.workspaceId : existing.workspaceId;
  const next: DbRow = {
    ...existing,
    ...patch,
    workspaceId,
    resourceHubResourceId: patch.resourceHubResourceId === undefined
      ? existing.resourceHubResourceId
      : patch.resourceHubResourceId,
    cloudTombstonedAt: patch.cloudTombstonedAt === undefined
      ? existing.cloudTombstonedAt
      : patch.cloudTombstonedAt,
    updatedAt: nextUpdatedAt(patch.updatedAt, existing.updatedAt),
  };
  db.prepare(
    `UPDATE workspace_projects
        SET workspace_id = ?,
            visibility = ?,
            resource_state = ?,
            created_by_workspace_member_id = ?,
            updated_by_workspace_member_id = ?,
            resource_hub_resource_id = ?,
            cloud_tombstoned_at = ?,
            sync_state = ?,
            version = ?,
            updated_at = ?
      WHERE project_id = ?`,
  ).run(
    workspaceId,
    next.visibility,
    next.resourceState,
    next.createdByWorkspaceMemberId ?? null,
    next.updatedByWorkspaceMemberId ?? null,
    next.resourceHubResourceId ?? null,
    next.cloudTombstonedAt ?? null,
    next.syncState ?? null,
    next.version ?? 1,
    next.updatedAt,
    projectId,
  );
  return getWorkspaceProjectByProjectId(db, projectId);
}

export function deleteWorkspaceProject(db: SqliteDb, workspaceId: string, projectId: string): void {
  assertNoProjectGitLabRelocation(db, projectId);
  db.prepare(
    `DELETE FROM workspace_projects
      WHERE workspace_id = ? AND project_id = ?`,
  ).run(workspaceId, projectId);
}

/**
 * The workspace a project's TEAM projection lives in — the project's pinned
 * scope for hub-facing calls (presence, comments). A project shared to (or
 * pulled from) a team has exactly one team-visibility row; personal drafts
 * have none and resolve to null so callers fall back to the local selection.
 */
export function findTeamWorkspaceIdForProject(db: SqliteDb, projectId: string): string | null {
  const row = db.prepare(
    `SELECT workspace_id AS workspaceId
       FROM workspace_projects
      WHERE project_id = ? AND visibility = 'team'
      LIMIT 1`,
  ).get(projectId) as { workspaceId?: string } | undefined;
  const workspaceId = typeof row?.workspaceId === 'string' ? row.workspaceId.trim() : '';
  return workspaceId || null;
}

export function countWorkspaceProjectRefs(db: SqliteDb, projectId: string): number {
  const row = db.prepare(
    `SELECT COUNT(*) AS count
       FROM workspace_projects
      WHERE project_id = ?`,
  ).get(projectId) as { count?: number } | undefined;
  return Number(row?.count ?? 0);
}

const WORKSPACE_RESOURCE_SELECT_COLUMNS = `
              resource_type AS resourceType,
              resource_id AS resourceId,
              workspace_id AS workspaceId,
              visibility,
              resource_state AS resourceState,
              created_by_workspace_member_id AS createdByWorkspaceMemberId,
              updated_by_workspace_member_id AS updatedByWorkspaceMemberId,
              resource_hub_resource_id AS resourceHubResourceId,
              cloud_tombstoned_at AS cloudTombstonedAt,
              sync_state AS syncState,
              version,
              created_at AS createdAt,
              updated_at AS updatedAt`;

/**
 * The generic counterpart of {@link getWorkspaceProject}, parameterized by
 * `resourceType` ('plugin' | 'skill' | 'design_system' — 'project' itself
 * stays on the dedicated `workspace_projects` table above). Returns null when
 * the resource is unbound OR bound to a DIFFERENT workspace than the one
 * asked about — same "wrong workspace reads as absent" contract as
 * `getWorkspaceProject`.
 */
export function getWorkspaceResource(
  db: SqliteDb,
  resourceType: string,
  workspaceId: string,
  resourceId: string,
) {
  return db
    .prepare(
      `SELECT ${WORKSPACE_RESOURCE_SELECT_COLUMNS}
         FROM workspace_resources
        WHERE resource_type = ? AND workspace_id = ? AND resource_id = ?`,
    )
    .get(resourceType, workspaceId, resourceId) as DbRow | undefined;
}

/**
 * The workspace a resource belongs to, looked up by resource alone (mirrors
 * {@link getWorkspaceProjectByProjectId}). Because `(resource_type,
 * resource_id)` is the table's primary key, a resource can only ever have
 * ONE binding row — this is the question to ask before binding a resource
 * anywhere, not the two-key form above.
 */
export function getWorkspaceResourceByResourceId(
  db: SqliteDb,
  resourceType: string,
  resourceId: string,
) {
  return db
    .prepare(
      `SELECT ${WORKSPACE_RESOURCE_SELECT_COLUMNS}
         FROM workspace_resources
        WHERE resource_type = ? AND resource_id = ?`,
    )
    .get(resourceType, resourceId) as DbRow | undefined;
}

export function listWorkspaceResources(db: SqliteDb, resourceType: string, workspaceId: string) {
  return db
    .prepare(
      `SELECT ${WORKSPACE_RESOURCE_SELECT_COLUMNS}
         FROM workspace_resources
        WHERE resource_type = ? AND workspace_id = ?
        ORDER BY updated_at DESC`,
    )
    .all(resourceType, workspaceId) as DbRow[];
}

/** Workspace ids that still own a live Team resource binding.
 *
 * Background reconciliation uses this persisted witness after restarts. It
 * deliberately returns ids only; callers must resolve each id against the
 * current authoritative Workspace directory before touching the resource hub.
 */
export function listTeamWorkspaceResourceWorkspaceIds(db: SqliteDb): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT workspace_id AS workspaceId
         FROM workspace_resources
        WHERE visibility = 'team'
          AND resource_state != 'deleted'
        ORDER BY workspace_id`,
    )
    .all() as Array<{ workspaceId: string }>;
  return rows.map((row) => row.workspaceId);
}

/**
 * Bind a resource to a workspace, or return the binding it already has.
 *
 * Deliberately keyed on `(resourceType, resourceId)`, not on `(workspace,
 * resource)` — see {@link ensureWorkspaceProject}'s doc comment for why: a
 * resource already bound elsewhere is returned as-is rather than bound a
 * second time, which is what makes this idempotent across workspaces and
 * what the `(resource_type, resource_id)` primary key enforces physically.
 */
export function ensureWorkspaceResource(
  db: SqliteDb,
  resourceType: string,
  workspaceId: string,
  resourceId: string,
  input: DbRow = {},
) {
  const now = Date.now();
  const existing = getWorkspaceResourceByResourceId(db, resourceType, resourceId);
  if (existing) return existing;
  db.prepare(
    `INSERT INTO workspace_resources
       (resource_type, resource_id, workspace_id, visibility, resource_state,
        created_by_workspace_member_id, updated_by_workspace_member_id,
        resource_hub_resource_id, cloud_tombstoned_at,
        sync_state, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    resourceType,
    resourceId,
    workspaceId,
    input.visibility ?? 'personal',
    input.resourceState ?? null,
    input.createdByWorkspaceMemberId ?? null,
    input.updatedByWorkspaceMemberId ?? input.createdByWorkspaceMemberId ?? null,
    input.resourceHubResourceId ?? null,
    input.cloudTombstonedAt ?? null,
    input.syncState ?? null,
    input.version ?? 1,
    input.createdAt ?? now,
    input.updatedAt ?? now,
  );
  return getWorkspaceResource(db, resourceType, workspaceId, resourceId);
}

export function updateWorkspaceResource(
  db: SqliteDb,
  resourceType: string,
  workspaceId: string,
  resourceId: string,
  patch: DbRow,
) {
  const existing = getWorkspaceResource(db, resourceType, workspaceId, resourceId);
  if (!existing) return null;
  const next: DbRow = {
    ...existing,
    ...patch,
    resourceHubResourceId: patch.resourceHubResourceId === undefined
      ? existing.resourceHubResourceId
      : patch.resourceHubResourceId,
    cloudTombstonedAt: patch.cloudTombstonedAt === undefined
      ? existing.cloudTombstonedAt
      : patch.cloudTombstonedAt,
    updatedAt: typeof patch.updatedAt === 'number' ? patch.updatedAt : Date.now(),
  };
  db.prepare(
    `UPDATE workspace_resources
        SET workspace_id = ?,
            visibility = ?,
            resource_state = ?,
            created_by_workspace_member_id = ?,
            updated_by_workspace_member_id = ?,
            resource_hub_resource_id = ?,
            cloud_tombstoned_at = ?,
            sync_state = ?,
            version = ?,
            updated_at = ?
      WHERE resource_type = ? AND workspace_id = ? AND resource_id = ?`,
  ).run(
    workspaceId,
    next.visibility,
    next.resourceState ?? null,
    next.createdByWorkspaceMemberId ?? null,
    next.updatedByWorkspaceMemberId ?? null,
    next.resourceHubResourceId ?? null,
    next.cloudTombstonedAt ?? null,
    next.syncState ?? null,
    next.version ?? 1,
    next.updatedAt,
    resourceType,
    workspaceId,
    resourceId,
  );
  return getWorkspaceResource(db, resourceType, workspaceId, resourceId);
}

/**
 * Move the single authoritative binding for a non-project resource.
 *
 * The `(resource_type, resource_id)` primary key guarantees there is only one
 * row to move. Callers must perform their provider/resource CAS and invoke
 * this inside the same transaction as the rest of the relocation finalize.
 */
export function rebindWorkspaceResource(
  db: SqliteDb,
  resourceType: string,
  resourceId: string,
  patch: DbRow,
) {
  const existing = getWorkspaceResourceByResourceId(db, resourceType, resourceId);
  if (!existing) return null;
  const workspaceId = typeof patch.workspaceId === 'string'
    ? patch.workspaceId
    : existing.workspaceId;
  const next: DbRow = {
    ...existing,
    ...patch,
    workspaceId,
    resourceHubResourceId: patch.resourceHubResourceId === undefined
      ? existing.resourceHubResourceId
      : patch.resourceHubResourceId,
    cloudTombstonedAt: patch.cloudTombstonedAt === undefined
      ? existing.cloudTombstonedAt
      : patch.cloudTombstonedAt,
    updatedAt: nextUpdatedAt(patch.updatedAt, existing.updatedAt),
  };
  db.prepare(
    `UPDATE workspace_resources
        SET workspace_id = ?,
            visibility = ?,
            resource_state = ?,
            created_by_workspace_member_id = ?,
            updated_by_workspace_member_id = ?,
            resource_hub_resource_id = ?,
            cloud_tombstoned_at = ?,
            sync_state = ?,
            version = ?,
            updated_at = ?
      WHERE resource_type = ? AND resource_id = ?`,
  ).run(
    workspaceId,
    next.visibility,
    next.resourceState ?? null,
    next.createdByWorkspaceMemberId ?? null,
    next.updatedByWorkspaceMemberId ?? null,
    next.resourceHubResourceId ?? null,
    next.cloudTombstonedAt ?? null,
    next.syncState ?? null,
    next.version ?? 1,
    next.updatedAt,
    resourceType,
    resourceId,
  );
  return getWorkspaceResourceByResourceId(db, resourceType, resourceId);
}

export function deleteWorkspaceResource(
  db: SqliteDb,
  resourceType: string,
  workspaceId: string,
  resourceId: string,
): void {
  db.prepare(
    `DELETE FROM workspace_resources
      WHERE resource_type = ? AND workspace_id = ? AND resource_id = ?`,
  ).run(resourceType, workspaceId, resourceId);
}

/**
 * Delete a resource's binding row regardless of which workspace it is
 * currently bound to. Callers that delete the resource's underlying record
 * (e.g. plugin uninstall) MUST call this — there is no ON DELETE CASCADE for
 * this table (see the table's doc comment in `migrate()`), so skipping this
 * leaves an orphan `workspace_resources` row pointing at nothing.
 */
export function deleteWorkspaceResourceByResourceId(
  db: SqliteDb,
  resourceType: string,
  resourceId: string,
): void {
  db.prepare(
    `DELETE FROM workspace_resources
      WHERE resource_type = ? AND resource_id = ?`,
  ).run(resourceType, resourceId);
}

/**
 * Each project's latest run status, for `GET /api/projects`.
 *
 * The latest run row per project is chosen in SQLite, so the listing never
 * loads any run's event log just to order rows; only a winning `succeeded` row
 * is then inspected, through {@link completenessEventsOfMessage}.
 */
export function listLatestProjectRunStatuses(db: SqliteDb) {
  // Low-frequency, historically the largest read (full-history events before
  // #8170): always leave an in-flight marker so an OOM inside it is attributable.
  return observeRead('project_run_statuses', () => listLatestProjectRunStatusesUnobserved(db), {
    mark: 'always',
    rows: (result) => result.size,
  });
}

function listLatestProjectRunStatusesUnobserved(db: SqliteDb) {
  const rows = db
    .prepare(
      `SELECT projectId, messageId, runId, status, updatedAt
         FROM (
           SELECT c.project_id AS projectId,
                  m.id AS messageId,
                  m.run_id AS runId,
                  m.run_status AS status,
                  COALESCE(m.ended_at, m.started_at, m.created_at) AS updatedAt,
                  ROW_NUMBER() OVER (
                    PARTITION BY c.project_id
                    ORDER BY COALESCE(m.ended_at, m.started_at, m.created_at) DESC
                  ) AS rn
             FROM messages m
             JOIN conversations c ON c.id = m.conversation_id
            WHERE m.run_status IS NOT NULL
         )
        WHERE rn = 1`,
    )
    .all() as DbRow[];
  const latestByProject = new Map<string, DbRow>();
  const completenessEvents = completenessEventsStatement(db);
  for (const row of rows) {
    latestByProject.set(row.projectId, {
      value: projectDisplayStatusForRunRow(completenessEvents, row.status, String(row.messageId)),
      updatedAt: Number(row.updatedAt),
      runId: row.runId ?? undefined,
    });
  }
  return latestByProject;
}

// A terminal `succeeded` run whose PERSISTED events show unfinished declared
// work (a non-`completed` TodoWrite task) projects as `incomplete`, never
// `succeeded`, so the project pill can't read "Completed" for a run whose work
// is not actually done (#1247 / #1060). Derived from the same events the chat
// footer reads, so the two surfaces cannot disagree, and it survives reload
// because the events were persisted per-event as the run streamed.
function projectDisplayStatusForRunRow(
  completenessEvents: Database.Statement,
  status: unknown,
  messageId: string,
) {
  const normalized = normalizeProjectRunStatus(status);
  if (normalized !== 'succeeded') return normalized;
  const events = completenessEventsOfMessage(completenessEvents, messageId);
  return eventsEndedWithUnfinishedWork(events) ? 'incomplete' : normalized;
}

/**
 * The persisted events of one message that `eventsEndedWithUnfinishedWork`
 * can read, in order — and nothing else.
 *
 * Invariant: that predicate's verdict depends only on `usage` (stop reason),
 * `done_key`, `text` (done conclusion, question form) and TodoWrite-shaped
 * `tool_use` events; every other event — raw lines, tool results, statuses,
 * thinking — is skipped by it. So the verdict over this subset is the verdict
 * over the whole log, and selecting the subset inside SQLite keeps a run's tool
 * payloads out of JS entirely. The tool-name filter is a superset of
 * `isTodoWriteToolName` (every name it accepts contains `todo` or is
 * `update_plan`); the predicate itself still decides exactly.
 */
function completenessEventsStatement(db: SqliteDb): Database.Statement {
  return db.prepare(
    `SELECT event.value AS value
       FROM messages AS m,
            json_each(
              CASE
                WHEN json_valid(m.events_json) AND json_type(m.events_json) = 'array'
                  THEN m.events_json
                ELSE '[]'
              END
            ) AS event
      WHERE m.id = ?
        AND event.type = 'object'
        AND (
          json_extract(event.value, '$.kind') IN ('usage', 'done_key', 'text')
          OR (
            json_extract(event.value, '$.kind') = 'tool_use'
            AND (
              lower(json_extract(event.value, '$.name')) LIKE '%todo%'
              OR lower(json_extract(event.value, '$.name')) = 'update_plan'
            )
          )
        )
      ORDER BY CAST(event.key AS INTEGER)`,
  );
}

function completenessEventsOfMessage(statement: Database.Statement, messageId: string): unknown[] {
  const rows = statement.all(messageId) as Array<{ value: string }>;
  const events: unknown[] = [];
  for (const row of rows) {
    const event = parseJsonOrUndef(row.value);
    if (event !== undefined) events.push(event);
  }
  return events;
}

export function listLatestConversationRunStatuses(db: SqliteDb) {
  const rows = db
    .prepare(
      `SELECT m.conversation_id AS conversationId,
              m.run_id AS runId,
              m.run_status AS status,
              COALESCE(m.ended_at, m.started_at, m.created_at) AS updatedAt,
              m.position AS position
         FROM messages m
        WHERE m.run_status IS NOT NULL
        ORDER BY updatedAt DESC, m.position DESC`,
    )
    .all() as DbRow[];
  const latestByConversation = new Map<string, DbRow>();
  for (const row of rows) {
    if (!latestByConversation.has(row.conversationId)) {
      latestByConversation.set(row.conversationId, {
        value: normalizeProjectRunStatus(row.status),
        updatedAt: Number(row.updatedAt),
        runId: row.runId ?? undefined,
      });
    }
  }
  return latestByConversation;
}

export function listFirstConversationRunStatuses(db: SqliteDb) {
  const rows = db
    .prepare(
      `SELECT m.conversation_id AS conversationId,
              m.run_id AS runId,
              m.run_status AS status,
              COALESCE(m.ended_at, m.started_at, m.created_at) AS updatedAt,
              m.position AS position
         FROM messages m
        WHERE m.run_status IS NOT NULL
          AND m.run_id IS NOT NULL
        ORDER BY m.position ASC`,
    )
    .all() as DbRow[];
  const firstByConversation = new Map<string, DbRow>();
  for (const row of rows) {
    if (!firstByConversation.has(row.conversationId)) {
      firstByConversation.set(row.conversationId, {
        value: normalizeProjectRunStatus(row.status),
        updatedAt: Number(row.updatedAt),
        runId: row.runId ?? undefined,
      });
    }
  }
  return firstByConversation;
}

export function listLatestRunStatuses(db: SqliteDb) {
  const rows = db
    .prepare(
      `SELECT m.run_id AS runId,
              m.run_status AS status,
              COALESCE(m.ended_at, m.started_at, m.created_at) AS updatedAt,
              m.position AS position
         FROM messages m
        WHERE m.run_status IS NOT NULL
          AND m.run_id IS NOT NULL
        ORDER BY updatedAt DESC, m.position DESC`,
    )
    .all() as DbRow[];
  const latestByRun = new Map<string, DbRow>();
  for (const row of rows) {
    if (!latestByRun.has(row.runId)) {
      latestByRun.set(row.runId, {
        value: normalizeProjectRunStatus(row.status),
        updatedAt: Number(row.updatedAt),
        runId: row.runId ?? undefined,
      });
    }
  }
  return latestByRun;
}

/**
 * Cheap SQL prefilter for the awaiting-input latch.
 *
 * Only a prefilter: every renderable form necessarily contains one of these
 * substrings, so the predicate is a strict superset of the real answer and
 * cannot drop a genuine form. `ask-question` is an accepted alias for
 * `question-form` (UI parser + daemon detector), so an alias-form turn must be
 * a candidate too. The authoritative test is `emittedRenderableQuestionForm`,
 * applied to the candidate content in JS.
 */
const AWAITING_INPUT_MARKER_PREFILTER = `(
                LOWER(m.content) LIKE '%<question-form%'
                OR LOWER(m.content) LIKE '%<ask-question%'
              )`;

interface AwaitingInputCandidate {
  partitionKey: string;
  conversationId: string;
  createdAt: number;
  position: number;
  content: string;
}

type AwaitingInputWinner = Omit<AwaitingInputCandidate, 'partitionKey' | 'content'>;

/**
 * Which partitions are still waiting on an answer to a form the user can see?
 *
 * The invariant this preserves, unchanged from the single-statement query it
 * replaces: within each partition take the NEWEST form-bearing assistant
 * message (`created_at DESC, position DESC`), then report the partition only if
 * that message's own conversation has no later user message. A partition whose
 * newest form was already answered is not awaiting input, even when an older
 * unanswered form exists elsewhere in it.
 *
 * The strict check has to run BEFORE the newest-per-partition pick, not after
 * it. Post-filtering the winning rows would silently change which message is
 * considered latest: a stray, unrenderable marker emitted after a real
 * unanswered form would win the partition, fail the check, and drop a project
 * that is genuinely waiting on the user. So the pick happens here, over rows
 * already reduced to those that actually render.
 */
function listPartitionsAwaitingInput(
  db: SqliteDb,
  candidates: Iterable<AwaitingInputCandidate>,
): Set<string> {
  // Streamed, and the winner keeps no `content`: this runs on every
  // `GET /api/projects`, and the candidate set is every form-bearing assistant
  // message the database has ever stored. Materializing those turns' full text
  // would grow the cost of listing projects with the length of the history.
  const winners = new Map<string, AwaitingInputWinner>();
  for (const candidate of candidates) {
    if (winners.has(candidate.partitionKey)) continue;
    if (!emittedRenderableQuestionForm(candidate.content)) continue;
    winners.set(candidate.partitionKey, {
      conversationId: candidate.conversationId,
      createdAt: candidate.createdAt,
      position: candidate.position,
    });
  }
  // The loop above drains the row iterator before this point, so no statement
  // executes while it is still open.
  const laterUserReply = db.prepare(
    `SELECT 1
       FROM messages reply
      WHERE reply.conversation_id = ?
        AND reply.role = 'user'
        AND (
          reply.created_at > ?
          OR (reply.created_at = ? AND reply.position > ?)
        )
      LIMIT 1`,
  );
  const awaiting = new Set<string>();
  for (const [partitionKey, winner] of winners) {
    const answered = laterUserReply.get(
      winner.conversationId,
      winner.createdAt,
      winner.createdAt,
      winner.position,
    );
    if (!answered) awaiting.add(partitionKey);
  }
  return awaiting;
}

export function listProjectsAwaitingInput(db: SqliteDb) {
  const rows = db
    .prepare(
      `SELECT c.project_id AS partitionKey,
              m.conversation_id AS conversationId,
              m.created_at AS createdAt,
              m.position AS position,
              m.content AS content
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
        WHERE m.role = 'assistant'
          AND ${AWAITING_INPUT_MARKER_PREFILTER}
        ORDER BY m.created_at DESC, m.position DESC`,
    )
    .iterate() as Iterable<AwaitingInputCandidate>;
  return listPartitionsAwaitingInput(db, rows);
}

/** One conversation whose newest turn is a question the user has not answered. */
export interface RecentAwaitingInput {
  projectId: string;
  conversationId: string;
  /** The run that asked, when the message recorded it. */
  runId: string | null;
  /** When the question was asked (ms). */
  askedAt: number;
}

/**
 * Conversations active since `sinceMs` whose latest question form has no user
 * reply after it — the home overview's 等你回复 rows.
 *
 * Bounded on purpose, unlike {@link listProjectsAwaitingInput}: it is read on
 * every overview refresh, so it starts from the conversations that moved inside
 * the window (`idx_conv_updated`) and reads only the messages after each one's
 * last user turn (`idx_messages_conv`), never the whole message history.
 */
export function listRecentConversationsAwaitingInput(
  db: SqliteDb,
  sinceMs: number,
): RecentAwaitingInput[] {
  const conversations = db
    .prepare(
      `SELECT id, project_id AS projectId
         FROM conversations
        WHERE updated_at >= ?
        ORDER BY updated_at DESC
        LIMIT 500`,
    )
    .all(sinceMs) as Array<{ id: string; projectId: string }>;
  if (conversations.length === 0) return [];
  const tail = db.prepare(
    `SELECT m.run_id AS runId, m.created_at AS createdAt, m.content AS content
       FROM messages m
      WHERE m.conversation_id = ?
        AND m.role = 'assistant'
        AND m.created_at >= ?
        AND m.position > COALESCE(
          (SELECT MAX(u.position) FROM messages u
            WHERE u.conversation_id = ? AND u.role = 'user'),
          -1)
        AND ${AWAITING_INPUT_MARKER_PREFILTER}
      ORDER BY m.position DESC`,
  );
  const out: RecentAwaitingInput[] = [];
  for (const conversation of conversations) {
    const rows = tail.all(conversation.id, sinceMs, conversation.id) as Array<{
      runId: string | null;
      createdAt: number;
      content: string;
    }>;
    const asked = rows.find((row) => emittedRenderableQuestionForm(row.content));
    if (!asked) continue;
    out.push({
      projectId: conversation.projectId,
      conversationId: conversation.id,
      runId: typeof asked.runId === 'string' && asked.runId ? asked.runId : null,
      askedAt: asked.createdAt,
    });
  }
  return out;
}

export function listConversationsAwaitingInput(db: SqliteDb) {
  const rows = db
    .prepare(
      `SELECT m.conversation_id AS partitionKey,
              m.conversation_id AS conversationId,
              m.created_at AS createdAt,
              m.position AS position,
              m.content AS content
         FROM messages m
        WHERE m.role = 'assistant'
          AND ${AWAITING_INPUT_MARKER_PREFILTER}
        ORDER BY m.created_at DESC, m.position DESC`,
    )
    .iterate() as Iterable<AwaitingInputCandidate>;
  return listPartitionsAwaitingInput(db, rows);
}

export interface WorkspaceDesignSystemDefaultRow {
  workspaceId: string;
  designSystemId: string;
  updatedBy: string | null;
  updatedAt: number;
}

export function getWorkspaceDesignSystemDefault(
  db: SqliteDb,
  workspaceId: string,
): WorkspaceDesignSystemDefaultRow | null {
  const row = db
    .prepare(
      `SELECT workspace_id AS workspaceId, design_system_id AS designSystemId,
              updated_by AS updatedBy, updated_at AS updatedAt
         FROM workspace_design_system_defaults WHERE workspace_id = ?`,
    )
    .get(workspaceId) as WorkspaceDesignSystemDefaultRow | undefined;
  return row ?? null;
}

/** Set (or with `designSystemId: null`, clear) a workspace's default design system. */
export function setWorkspaceDesignSystemDefault(
  db: SqliteDb,
  input: { workspaceId: string; designSystemId: string | null; updatedBy: string | null; now: number },
): WorkspaceDesignSystemDefaultRow | null {
  if (input.designSystemId === null) {
    db.prepare('DELETE FROM workspace_design_system_defaults WHERE workspace_id = ?').run(input.workspaceId);
    return null;
  }
  db.prepare(
    `INSERT INTO workspace_design_system_defaults (workspace_id, design_system_id, updated_by, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET
       design_system_id = excluded.design_system_id,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  ).run(input.workspaceId, input.designSystemId, input.updatedBy, input.now);
  return getWorkspaceDesignSystemDefault(db, input.workspaceId);
}

export function getProject(db: SqliteDb, id: string) {
  const row = db
    .prepare(`SELECT ${PROJECT_COLS} FROM projects WHERE id = ?`)
    .get(id) as DbRow | undefined;
  return row ? normalizeProject(row) : null;
}

export function insertProject(db: SqliteDb, p: DbRow) {
  db.prepare(
    `INSERT INTO projects
       (id, name, skill_id, design_system_id, pending_prompt,
        metadata_json, custom_instructions, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    p.id,
    p.name,
    p.skillId ?? null,
    p.designSystemId ?? null,
    p.pendingPrompt ?? null,
    p.metadata ? JSON.stringify(p.metadata) : null,
    p.customInstructions ?? null,
    p.createdAt,
    p.updatedAt,
  );
  return getProject(db, p.id);
}

export function updateProject(
  db: SqliteDb,
  id: string,
  patch: DbRow,
  options: { allowGitLabRelocationMetadata?: boolean } = {},
) {
  const existing = getProject(db, id);
  if (!existing) return null;
  if (Object.prototype.hasOwnProperty.call(patch, 'metadata')
    && !options.allowGitLabRelocationMetadata) {
    assertNoProjectGitLabRelocation(db, id);
  }
  const merged = {
    ...existing,
    ...patch,
    updatedAt: nextUpdatedAt(patch.updatedAt, existing.updatedAt),
  };
  db.prepare(
    `UPDATE projects
        SET name = ?,
            skill_id = ?,
            design_system_id = ?,
            pending_prompt = ?,
            metadata_json = ?,
            custom_instructions = ?,
            updated_at = ?
      WHERE id = ?`,
  ).run(
    merged.name,
    merged.skillId ?? null,
    merged.designSystemId ?? null,
    merged.pendingPrompt ?? null,
    merged.metadata ? JSON.stringify(merged.metadata) : null,
    merged.customInstructions ?? null,
    merged.updatedAt,
    id,
  );
  return getProject(db, id);
}

export function deleteProject(db: SqliteDb, id: string) {
  assertNoProjectGitLabRelocation(db, id);
  // ON DELETE CASCADE covers project_gitlab_sync only when foreign keys are on; be explicit.
  db.prepare(`DELETE FROM project_gitlab_sync WHERE project_id = ?`).run(id);
  db.prepare(`DELETE FROM project_review_approvals WHERE project_id = ?`).run(id);
  db.prepare(`DELETE FROM project_gitlab_scaffold WHERE project_id = ?`).run(id);
  db.prepare(`DELETE FROM projects WHERE id = ?`).run(id);
}

// ---------------------------------------------------------------------------
// F14c — project_gitlab_sync (per user × project)
// ---------------------------------------------------------------------------

export interface ProjectGitLabSyncRow {
  projectId: string;
  userId: string;
  currentRef: string | null;
  lastFetchAt: number | null;
  lastPushAt: number | null;
  lastPushVersionId: string | null;
  pushFailures: number;
  lastErrorCode: string | null;
  cloneBytes: number;
  /** F14d: iid of the requester's open review of their line; null when none is known. */
  openMrIid: number | null;
  updatedAt: number;
}

const API_ERROR_CODE_SET: ReadonlySet<string> = new Set<string>(API_ERROR_CODES);

/** Store boundary (I10): `last_error_code` accepts `API_ERROR_CODES` members only, never a message. */
export function assertGitLabSyncErrorCode(code: string | null | undefined): string | null {
  if (code === null || code === undefined) return null;
  if (typeof code !== 'string' || !API_ERROR_CODE_SET.has(code)) throw new Error('project_gitlab_sync.last_error_code must be an API error code');
  return code;
}

function normalizeGitLabSync(row: DbRow): ProjectGitLabSyncRow {
  return {
    projectId: String(row.project_id),
    userId: String(row.user_id),
    currentRef: row.current_ref === null || row.current_ref === undefined ? null : String(row.current_ref),
    lastFetchAt: row.last_fetch_at === null || row.last_fetch_at === undefined ? null : Number(row.last_fetch_at),
    lastPushAt: row.last_push_at === null || row.last_push_at === undefined ? null : Number(row.last_push_at),
    lastPushVersionId: row.last_push_version_id === null || row.last_push_version_id === undefined ? null : String(row.last_push_version_id),
    pushFailures: Number(row.push_failures ?? 0),
    lastErrorCode: row.last_error_code === null || row.last_error_code === undefined ? null : String(row.last_error_code),
    cloneBytes: Number(row.clone_bytes ?? 0),
    openMrIid: row.open_mr_iid === null || row.open_mr_iid === undefined ? null : Number(row.open_mr_iid),
    updatedAt: Number(row.updated_at),
  };
}

// Batch 1 item 4 — project_review_approvals (per project × review × reviewer)
export interface ProjectReviewApprovalRow { gitlabId: number; head: string; approvedAt: number }

export function listProjectReviewApprovals(db: SqliteDb, projectId: string, iid: number): ProjectReviewApprovalRow[] {
  const rows = db.prepare(`SELECT gitlab_id, head, approved_at FROM project_review_approvals WHERE project_id = ? AND iid = ?`).all(projectId, iid) as DbRow[];
  return rows.map((r) => ({ gitlabId: Number(r.gitlab_id), head: String(r.head), approvedAt: Number(r.approved_at) }));
}

export function recordProjectReviewApproval(db: SqliteDb, projectId: string, iid: number, gitlabId: number, head: string, approvedAt: number): void {
  db.prepare(
    `INSERT INTO project_review_approvals (project_id, iid, gitlab_id, head, approved_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (project_id, iid, gitlab_id) DO UPDATE SET head = excluded.head, approved_at = excluded.approved_at`,
  ).run(projectId, iid, gitlabId, head, approvedAt);
}

export function deleteProjectReviewApproval(db: SqliteDb, projectId: string, iid: number, gitlabId: number): void {
  db.prepare(`DELETE FROM project_review_approvals WHERE project_id = ? AND iid = ? AND gitlab_id = ?`).run(projectId, iid, gitlabId);
}

export function getProjectGitLabSync(db: SqliteDb, projectId: string, userId: string): ProjectGitLabSyncRow | null {
  const row = db.prepare(`SELECT * FROM project_gitlab_sync WHERE project_id = ? AND user_id = ?`).get(projectId, userId) as DbRow | undefined;
  return row ? normalizeGitLabSync(row) : null;
}

export function upsertProjectGitLabSync(
  db: SqliteDb,
  input: { projectId: string; userId: string; updatedAt: number } & Partial<Omit<ProjectGitLabSyncRow, 'projectId' | 'userId' | 'updatedAt'>>,
): ProjectGitLabSyncRow {
  const existing = getProjectGitLabSync(db, input.projectId, input.userId);
  const merged = {
    currentRef: input.currentRef !== undefined ? input.currentRef : existing?.currentRef ?? null,
    lastFetchAt: input.lastFetchAt !== undefined ? input.lastFetchAt : existing?.lastFetchAt ?? null,
    lastPushAt: input.lastPushAt !== undefined ? input.lastPushAt : existing?.lastPushAt ?? null,
    lastPushVersionId: input.lastPushVersionId !== undefined ? input.lastPushVersionId : existing?.lastPushVersionId ?? null,
    pushFailures: input.pushFailures !== undefined ? input.pushFailures : existing?.pushFailures ?? 0,
    lastErrorCode: assertGitLabSyncErrorCode(input.lastErrorCode !== undefined ? input.lastErrorCode : existing?.lastErrorCode ?? null),
    cloneBytes: input.cloneBytes !== undefined ? input.cloneBytes : existing?.cloneBytes ?? 0,
    openMrIid: input.openMrIid !== undefined ? input.openMrIid : existing?.openMrIid ?? null,
  };
  if (merged.lastPushVersionId !== null && !/^[0-9a-f]{40}$/u.test(merged.lastPushVersionId)) throw new Error('last_push_version_id must be a 40-hex object id');
  db.prepare(
    `INSERT INTO project_gitlab_sync
       (project_id, user_id, current_ref, last_fetch_at, last_push_at, last_push_version_id, push_failures, last_error_code, clone_bytes, open_mr_iid, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, user_id) DO UPDATE SET
       current_ref = excluded.current_ref,
       last_fetch_at = excluded.last_fetch_at,
       last_push_at = excluded.last_push_at,
       last_push_version_id = excluded.last_push_version_id,
       push_failures = excluded.push_failures,
       last_error_code = excluded.last_error_code,
       clone_bytes = excluded.clone_bytes,
       open_mr_iid = excluded.open_mr_iid,
       updated_at = excluded.updated_at`,
  ).run(
    input.projectId,
    input.userId,
    merged.currentRef,
    merged.lastFetchAt,
    merged.lastPushAt,
    merged.lastPushVersionId,
    merged.pushFailures,
    merged.lastErrorCode,
    merged.cloneBytes,
    merged.openMrIid,
    input.updatedAt,
  );
  return getProjectGitLabSync(db, input.projectId, input.userId)!;
}

export function sumUserCloneBytes(db: SqliteDb, userId: string): number {
  const row = db.prepare(`SELECT COALESCE(SUM(clone_bytes), 0) AS total FROM project_gitlab_sync WHERE user_id = ?`).get(userId) as DbRow | undefined;
  return Number(row?.total ?? 0);
}

export function deleteProjectGitLabSync(db: SqliteDb, projectId: string, userId?: string): number {
  const result = userId === undefined
    ? db.prepare(`DELETE FROM project_gitlab_sync WHERE project_id = ?`).run(projectId)
    : db.prepare(`DELETE FROM project_gitlab_sync WHERE project_id = ? AND user_id = ?`).run(projectId, userId);
  return Number(result.changes ?? 0);
}

export function listProjectGitLabSyncUsers(db: SqliteDb, projectId: string): string[] {
  return (db.prepare(`SELECT user_id FROM project_gitlab_sync WHERE project_id = ?`).all(projectId) as DbRow[]).map((r) => String(r.user_id));
}

// ---------------------------------------------------------------------------
// F14d — project_gitlab_scaffold (one row per GitLab-backed project)
// ---------------------------------------------------------------------------

export interface ProjectGitLabScaffoldRow {
  projectId: string;
  state: 'pending' | 'ready' | 'failed';
  step: string;
  attempt: number;
  gitlabProjectId: number | null;
  pathWithNamespace: string | null;
  bootstrapSha: string | null;
  bootstrapClaimedAt: number | null;
  lastErrorCode: string | null;
  /** The create input as JSON (`ScaffoldInput`), persisted so a retry survives a daemon restart. */
  inputJson: string | null;
  updatedAt: number;
}

function normalizeScaffold(row: DbRow): ProjectGitLabScaffoldRow {
  const opt = (v: unknown) => (v === null || v === undefined ? null : v);
  return {
    projectId: String(row.project_id),
    state: String(row.state) as ProjectGitLabScaffoldRow['state'],
    step: String(row.step),
    attempt: Number(row.attempt ?? 1),
    gitlabProjectId: opt(row.gitlab_project_id) === null ? null : Number(row.gitlab_project_id),
    pathWithNamespace: opt(row.path_with_namespace) === null ? null : String(row.path_with_namespace),
    bootstrapSha: opt(row.bootstrap_sha) === null ? null : String(row.bootstrap_sha),
    bootstrapClaimedAt: opt(row.bootstrap_claimed_at) === null ? null : Number(row.bootstrap_claimed_at),
    lastErrorCode: opt(row.last_error_code) === null ? null : String(row.last_error_code),
    inputJson: opt(row.input_json) === null ? null : String(row.input_json),
    updatedAt: Number(row.updated_at),
  };
}

export function getProjectGitLabScaffold(db: SqliteDb, projectId: string): ProjectGitLabScaffoldRow | null {
  const row = db.prepare(`SELECT * FROM project_gitlab_scaffold WHERE project_id = ?`).get(projectId) as DbRow | undefined;
  return row ? normalizeScaffold(row) : null;
}

export function upsertProjectGitLabScaffold(
  db: SqliteDb,
  input: { projectId: string; updatedAt: number } & Partial<Omit<ProjectGitLabScaffoldRow, 'projectId' | 'updatedAt'>>,
): ProjectGitLabScaffoldRow {
  const existing = getProjectGitLabScaffold(db, input.projectId);
  const merged = {
    state: input.state ?? existing?.state ?? 'pending',
    step: input.step ?? existing?.step ?? 'verify_access',
    attempt: input.attempt ?? existing?.attempt ?? 1,
    gitlabProjectId: input.gitlabProjectId !== undefined ? input.gitlabProjectId : existing?.gitlabProjectId ?? null,
    pathWithNamespace: input.pathWithNamespace !== undefined ? input.pathWithNamespace : existing?.pathWithNamespace ?? null,
    bootstrapSha: input.bootstrapSha !== undefined ? input.bootstrapSha : existing?.bootstrapSha ?? null,
    bootstrapClaimedAt: input.bootstrapClaimedAt !== undefined ? input.bootstrapClaimedAt : existing?.bootstrapClaimedAt ?? null,
    lastErrorCode: assertGitLabSyncErrorCode(input.lastErrorCode !== undefined ? input.lastErrorCode : existing?.lastErrorCode ?? null),
    inputJson: input.inputJson !== undefined ? input.inputJson : existing?.inputJson ?? null,
  };
  if (merged.bootstrapSha !== null && !/^[0-9a-f]{40}$/u.test(merged.bootstrapSha)) throw new Error('bootstrap_sha must be a 40-hex object id');
  db.prepare(
    `INSERT INTO project_gitlab_scaffold
       (project_id, state, step, attempt, gitlab_project_id, path_with_namespace, bootstrap_sha, bootstrap_claimed_at, last_error_code, input_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET
       state = excluded.state, step = excluded.step, attempt = excluded.attempt,
       gitlab_project_id = excluded.gitlab_project_id, path_with_namespace = excluded.path_with_namespace,
       bootstrap_sha = excluded.bootstrap_sha, bootstrap_claimed_at = excluded.bootstrap_claimed_at,
       last_error_code = excluded.last_error_code, input_json = excluded.input_json, updated_at = excluded.updated_at`,
  ).run(input.projectId, merged.state, merged.step, merged.attempt, merged.gitlabProjectId, merged.pathWithNamespace, merged.bootstrapSha, merged.bootstrapClaimedAt, merged.lastErrorCode, merged.inputJson, input.updatedAt);
  return getProjectGitLabScaffold(db, input.projectId)!;
}

/**
 * F14d J1 — the single-use bootstrap claim: one UPDATE with a CAS on
 * `state='pending' AND step='bootstrap'`. Returns the claim time, or null when
 * the row is at any other state (the ticket can no longer be minted).
 */
export function claimProjectGitLabBootstrap(db: SqliteDb, projectId: string, now: number): number | null {
  const r = db.prepare(`UPDATE project_gitlab_scaffold SET bootstrap_claimed_at = ?, updated_at = ? WHERE project_id = ? AND state = 'pending' AND step = 'bootstrap'`).run(now, now, projectId);
  return Number(r.changes ?? 0) === 1 ? now : null;
}

export function listPendingProjectGitLabScaffolds(db: SqliteDb): ProjectGitLabScaffoldRow[] {
  return (db.prepare(`SELECT * FROM project_gitlab_scaffold WHERE state = 'pending'`).all() as DbRow[]).map(normalizeScaffold);
}

export function deleteProjectGitLabScaffold(db: SqliteDb, projectId: string): void {
  db.prepare(`DELETE FROM project_gitlab_scaffold WHERE project_id = ?`).run(projectId);
}

// ---------------------------------------------------------------------------
// GitLab relocation intent (one active transfer per local/remote project)
// ---------------------------------------------------------------------------

export interface ProjectGitLabRelocationRow {
  projectId: string;
  gitlabProjectId: number;
  actorHubUserId: string;
  sourceGitLab: Record<string, unknown>;
  sourceWorkspaceId: string;
  destinationWorkspaceId: string;
  destinationWorkspaceMemberId: string;
  destinationGroupId: number;
  createdAt: number;
  updatedAt: number;
}

function normalizeProjectGitLabRelocation(row: DbRow): ProjectGitLabRelocationRow {
  const sourceGitLab = JSON.parse(String(row.source_gitlab_json ?? 'null')) as unknown;
  if (!sourceGitLab || typeof sourceGitLab !== 'object' || Array.isArray(sourceGitLab)) {
    throw new Error('project_gitlab_relocations.source_gitlab_json is invalid');
  }
  return {
    projectId: String(row.project_id),
    gitlabProjectId: Number(row.gitlab_project_id),
    actorHubUserId: String(row.actor_hub_user_id),
    sourceGitLab: sourceGitLab as Record<string, unknown>,
    sourceWorkspaceId: String(row.source_workspace_id),
    destinationWorkspaceId: String(row.destination_workspace_id),
    destinationWorkspaceMemberId: String(row.destination_workspace_member_id),
    destinationGroupId: Number(row.destination_group_id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getProjectGitLabRelocation(
  db: SqliteDb,
  projectId: string,
): ProjectGitLabRelocationRow | null {
  const row = db.prepare(`SELECT * FROM project_gitlab_relocations WHERE project_id = ?`).get(projectId) as DbRow | undefined;
  return row ? normalizeProjectGitLabRelocation(row) : null;
}

export function getProjectGitLabRelocationByRemoteId(
  db: SqliteDb,
  gitlabProjectId: number,
): ProjectGitLabRelocationRow | null {
  const row = db.prepare(`SELECT * FROM project_gitlab_relocations WHERE gitlab_project_id = ?`).get(gitlabProjectId) as DbRow | undefined;
  return row ? normalizeProjectGitLabRelocation(row) : null;
}

export function insertProjectGitLabRelocation(
  db: SqliteDb,
  input: ProjectGitLabRelocationRow,
): ProjectGitLabRelocationRow {
  if (!Number.isSafeInteger(input.gitlabProjectId) || input.gitlabProjectId <= 0) throw new Error('gitlabProjectId must be a positive integer');
  if (!Number.isSafeInteger(input.destinationGroupId) || input.destinationGroupId <= 0) throw new Error('destinationGroupId must be a positive integer');
  db.prepare(
    `INSERT INTO project_gitlab_relocations
       (project_id, gitlab_project_id, actor_hub_user_id, source_gitlab_json,
        source_workspace_id, destination_workspace_id,
        destination_workspace_member_id, destination_group_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.projectId,
    input.gitlabProjectId,
    input.actorHubUserId,
    JSON.stringify(input.sourceGitLab),
    input.sourceWorkspaceId,
    input.destinationWorkspaceId,
    input.destinationWorkspaceMemberId,
    input.destinationGroupId,
    input.createdAt,
    input.updatedAt,
  );
  return getProjectGitLabRelocation(db, input.projectId)!;
}

export function deleteProjectGitLabRelocation(db: SqliteDb, projectId: string): boolean {
  const result = db.prepare(`DELETE FROM project_gitlab_relocations WHERE project_id = ?`).run(projectId);
  return Number(result.changes ?? 0) === 1;
}

export function assertNoProjectGitLabRelocation(db: SqliteDb, projectId: string): void {
  if (getProjectGitLabRelocation(db, projectId)) {
    throw new Error('GITLAB_TRANSFER_IN_PROGRESS');
  }
}

// ---------------------------------------------------------------------------
// F14h — design_system_gitlab / design_system_version_proposals / design_system_upgrade_jobs
// ---------------------------------------------------------------------------

export interface DesignSystemGitLabRow {
  designSystemId: string;
  gitlabProjectId: number;
  pathWithNamespace: string;
  defaultBranch: string;
  workspaceId: string;
  latestVersion: string | null;
  latestTag: string | null;
  latestCommit: string | null;
  latestDigest: string | null;
  latestAt: number | null;
  /** Set by the hub event handler; cleared by the next requester's fetch (no token is leased on an event). */
  latestStale: boolean;
  updatedAt: number;
}

function normalizeDesignSystemGitLab(row: DbRow): DesignSystemGitLabRow {
  const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
  return {
    designSystemId: String(row.design_system_id),
    gitlabProjectId: Number(row.gitlab_project_id),
    pathWithNamespace: String(row.path_with_namespace),
    defaultBranch: String(row.default_branch),
    workspaceId: String(row.workspace_id),
    latestVersion: str(row.latest_version),
    latestTag: str(row.latest_tag),
    latestCommit: str(row.latest_commit),
    latestDigest: str(row.latest_digest),
    latestAt: row.latest_at === null || row.latest_at === undefined ? null : Number(row.latest_at),
    latestStale: Number(row.latest_stale ?? 0) === 1,
    updatedAt: Number(row.updated_at),
  };
}

export function getDesignSystemGitLab(db: SqliteDb, designSystemId: string): DesignSystemGitLabRow | null {
  const row = db.prepare(`SELECT * FROM design_system_gitlab WHERE design_system_id = ?`).get(designSystemId) as DbRow | undefined;
  return row ? normalizeDesignSystemGitLab(row) : null;
}

export function listDesignSystemGitLab(db: SqliteDb, workspaceId?: string): DesignSystemGitLabRow[] {
  const rows = (workspaceId
    ? db.prepare(`SELECT * FROM design_system_gitlab WHERE workspace_id = ? ORDER BY design_system_id`).all(workspaceId)
    : db.prepare(`SELECT * FROM design_system_gitlab ORDER BY design_system_id`).all()) as DbRow[];
  return rows.map(normalizeDesignSystemGitLab);
}

export function findDesignSystemGitLabByProjectId(db: SqliteDb, gitlabProjectId: number): DesignSystemGitLabRow | null {
  const row = db.prepare(`SELECT * FROM design_system_gitlab WHERE gitlab_project_id = ?`).get(gitlabProjectId) as DbRow | undefined;
  return row ? normalizeDesignSystemGitLab(row) : null;
}

export function upsertDesignSystemGitLab(
  db: SqliteDb,
  input: { designSystemId: string; updatedAt: number } & Partial<Omit<DesignSystemGitLabRow, 'designSystemId' | 'updatedAt'>>,
): DesignSystemGitLabRow {
  const existing = getDesignSystemGitLab(db, input.designSystemId);
  const pick = <K extends keyof DesignSystemGitLabRow>(key: K, fallback: DesignSystemGitLabRow[K]): DesignSystemGitLabRow[K] =>
    (input[key] !== undefined ? (input[key] as DesignSystemGitLabRow[K]) : existing ? existing[key] : fallback);
  const merged = {
    gitlabProjectId: pick('gitlabProjectId', 0),
    pathWithNamespace: pick('pathWithNamespace', ''),
    defaultBranch: pick('defaultBranch', 'main'),
    workspaceId: pick('workspaceId', ''),
    latestVersion: pick('latestVersion', null),
    latestTag: pick('latestTag', null),
    latestCommit: pick('latestCommit', null),
    latestDigest: pick('latestDigest', null),
    latestAt: pick('latestAt', null),
    latestStale: pick('latestStale', false),
  };
  if (merged.latestCommit !== null && !/^[0-9a-f]{40}$/u.test(merged.latestCommit)) throw new Error('latest_commit must be a 40-hex object id');
  db.prepare(
    `INSERT INTO design_system_gitlab
       (design_system_id, gitlab_project_id, path_with_namespace, default_branch, workspace_id, latest_version, latest_tag, latest_commit, latest_digest, latest_at, latest_stale, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(design_system_id) DO UPDATE SET
       gitlab_project_id = excluded.gitlab_project_id, path_with_namespace = excluded.path_with_namespace,
       default_branch = excluded.default_branch, workspace_id = excluded.workspace_id,
       latest_version = excluded.latest_version, latest_tag = excluded.latest_tag, latest_commit = excluded.latest_commit,
       latest_digest = excluded.latest_digest, latest_at = excluded.latest_at, latest_stale = excluded.latest_stale,
       updated_at = excluded.updated_at`,
  ).run(input.designSystemId, merged.gitlabProjectId, merged.pathWithNamespace, merged.defaultBranch, merged.workspaceId, merged.latestVersion, merged.latestTag, merged.latestCommit, merged.latestDigest, merged.latestAt, merged.latestStale ? 1 : 0, input.updatedAt);
  return getDesignSystemGitLab(db, input.designSystemId)!;
}

export function deleteDesignSystemGitLab(db: SqliteDb, designSystemId: string): void {
  db.prepare(`DELETE FROM design_system_gitlab WHERE design_system_id = ?`).run(designSystemId);
  db.prepare(`DELETE FROM design_system_version_proposals WHERE design_system_id = ?`).run(designSystemId);
  db.prepare(`DELETE FROM design_system_upgrade_jobs WHERE design_system_id = ?`).run(designSystemId);
  db.prepare(`DELETE FROM design_system_versions WHERE design_system_id = ?`).run(designSystemId);
}

export type DesignSystemVersionProposalState = 'open' | 'merged' | 'tagged' | 'closed' | 'failed';

export interface DesignSystemVersionProposalRow {
  designSystemId: string;
  version: string;
  mrIid: number;
  proposerHubUserId: string;
  state: DesignSystemVersionProposalState;
  tagCommit: string | null;
  errorCode: string | null;
  updatedAt: number;
}

function normalizeProposal(row: DbRow): DesignSystemVersionProposalRow {
  return {
    designSystemId: String(row.design_system_id),
    version: String(row.version),
    mrIid: Number(row.mr_iid),
    proposerHubUserId: String(row.proposer_hub_user_id),
    state: String(row.state) as DesignSystemVersionProposalState,
    tagCommit: row.tag_commit === null || row.tag_commit === undefined ? null : String(row.tag_commit),
    errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
    updatedAt: Number(row.updated_at),
  };
}

export function getDesignSystemVersionProposal(db: SqliteDb, designSystemId: string, version: string): DesignSystemVersionProposalRow | null {
  const row = db.prepare(`SELECT * FROM design_system_version_proposals WHERE design_system_id = ? AND version = ?`).get(designSystemId, version) as DbRow | undefined;
  return row ? normalizeProposal(row) : null;
}

export function listDesignSystemVersionProposals(db: SqliteDb, designSystemId: string): DesignSystemVersionProposalRow[] {
  return (db.prepare(`SELECT * FROM design_system_version_proposals WHERE design_system_id = ? ORDER BY updated_at DESC`).all(designSystemId) as DbRow[]).map(normalizeProposal);
}

export function upsertDesignSystemVersionProposal(
  db: SqliteDb,
  input: { designSystemId: string; version: string; updatedAt: number } & Partial<Omit<DesignSystemVersionProposalRow, 'designSystemId' | 'version' | 'updatedAt'>>,
): DesignSystemVersionProposalRow {
  const existing = getDesignSystemVersionProposal(db, input.designSystemId, input.version);
  const merged = {
    mrIid: input.mrIid ?? existing?.mrIid ?? 0,
    proposerHubUserId: input.proposerHubUserId ?? existing?.proposerHubUserId ?? '',
    state: input.state ?? existing?.state ?? 'open',
    tagCommit: input.tagCommit !== undefined ? input.tagCommit : existing?.tagCommit ?? null,
    errorCode: assertGitLabSyncErrorCode(input.errorCode !== undefined ? input.errorCode : existing?.errorCode ?? null),
  };
  if (merged.tagCommit !== null && !/^[0-9a-f]{40}$/u.test(merged.tagCommit)) throw new Error('tag_commit must be a 40-hex object id');
  db.prepare(
    `INSERT INTO design_system_version_proposals
       (design_system_id, version, mr_iid, proposer_hub_user_id, state, tag_commit, error_code, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(design_system_id, version) DO UPDATE SET
       mr_iid = excluded.mr_iid, proposer_hub_user_id = excluded.proposer_hub_user_id, state = excluded.state,
       tag_commit = excluded.tag_commit, error_code = excluded.error_code, updated_at = excluded.updated_at`,
  ).run(input.designSystemId, input.version, merged.mrIid, merged.proposerHubUserId, merged.state, merged.tagCommit, merged.errorCode, input.updatedAt);
  return getDesignSystemVersionProposal(db, input.designSystemId, input.version)!;
}

/**
 * H1 — the ONLY transition into `tagged`: a CAS on `state='merged'` that also
 * records `latest_*` on the design-system row in the same transaction. Returns
 * false when the proposal was not `merged` (nothing written).
 */
export function markDesignSystemVersionTagged(
  db: SqliteDb,
  input: { designSystemId: string; version: string; tag: string; commit: string; digest: string; at: number },
): boolean {
  if (!/^[0-9a-f]{40}$/u.test(input.commit)) throw new Error('commit must be a 40-hex object id');
  const tx = db.transaction(() => {
    const r = db.prepare(`UPDATE design_system_version_proposals SET state = 'tagged', tag_commit = ?, error_code = NULL, updated_at = ? WHERE design_system_id = ? AND version = ? AND state = 'merged'`).run(input.commit, input.at, input.designSystemId, input.version);
    if (Number(r.changes ?? 0) !== 1) return false;
    db.prepare(`UPDATE design_system_gitlab SET latest_version = ?, latest_tag = ?, latest_commit = ?, latest_digest = ?, latest_at = ?, latest_stale = 0, updated_at = ? WHERE design_system_id = ?`)
      .run(input.version, input.tag, input.commit, input.digest, input.at, input.at, input.designSystemId);
    // F16: the version this daemon created is a known tag from the start (never re-pointed). A row that
    // was only ever `invalid` (seen at another commit, never a version) takes the verified facts.
    db.prepare(
      `INSERT INTO design_system_versions (design_system_id, tag, version, commit_sha, digest, state, reason, discovered_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'current', NULL, ?, ?)
       ON CONFLICT(design_system_id, tag) DO UPDATE SET
         version = excluded.version, commit_sha = excluded.commit_sha, digest = excluded.digest,
         state = 'current', reason = NULL, updated_at = excluded.updated_at
       WHERE design_system_versions.state = 'invalid'`,
    ).run(input.designSystemId, input.tag, input.version, input.commit, input.digest, input.at, input.at);
    return true;
  });
  return tx();
}

// F16 — design_system_versions: the version tags the daemon has seen.
export type DesignSystemVersionRowState = 'current' | 'retracted' | 'invalid';

export interface DesignSystemVersionRow {
  designSystemId: string;
  tag: string;
  version: string;
  commit: string;
  digest: string | null;
  state: DesignSystemVersionRowState;
  reason: string | null;
  discoveredAt: number;
  updatedAt: number;
}

function normalizeDesignSystemVersionRow(row: DbRow): DesignSystemVersionRow {
  return {
    designSystemId: String(row.design_system_id),
    tag: String(row.tag),
    version: String(row.version),
    commit: String(row.commit_sha),
    digest: row.digest === null || row.digest === undefined ? null : String(row.digest),
    state: String(row.state) as DesignSystemVersionRowState,
    reason: row.reason === null || row.reason === undefined ? null : String(row.reason),
    discoveredAt: Number(row.discovered_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listDesignSystemVersionRows(db: SqliteDb, designSystemId: string): DesignSystemVersionRow[] {
  return (db.prepare(`SELECT * FROM design_system_versions WHERE design_system_id = ? ORDER BY discovered_at ASC, tag ASC`).all(designSystemId) as DbRow[]).map(normalizeDesignSystemVersionRow);
}

export function getDesignSystemVersionRow(db: SqliteDb, designSystemId: string, tag: string): DesignSystemVersionRow | null {
  const row = db.prepare(`SELECT * FROM design_system_versions WHERE design_system_id = ? AND tag = ?`).get(designSystemId, tag) as DbRow | undefined;
  return row ? normalizeDesignSystemVersionRow(row) : null;
}

/**
 * Inserts a newly seen tag. Never re-points an existing row: a second insert of
 * the same tag is a no-op (returns false), so the recorded commit is the first
 * one ever observed.
 */
export function insertDesignSystemVersionRow(db: SqliteDb, input: Omit<DesignSystemVersionRow, 'updatedAt'> & { updatedAt?: number }): boolean {
  if (!/^[0-9a-f]{40}$/u.test(input.commit)) throw new Error('commit must be a 40-hex object id');
  const r = db.prepare(
    `INSERT INTO design_system_versions (design_system_id, tag, version, commit_sha, digest, state, reason, discovered_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(design_system_id, tag) DO NOTHING`,
  ).run(input.designSystemId, input.tag, input.version, input.commit, input.digest, input.state, input.reason, input.discoveredAt, input.updatedAt ?? input.discoveredAt);
  return Number(r.changes ?? 0) === 1;
}

/**
 * F16 — an `invalid` row (never a version, so nobody can be pinned to it) whose
 * tag now names another commit is re-evaluated from scratch. Refuses any other
 * state: a `current` or `retracted` row's commit never changes.
 */
export function repointInvalidDesignSystemVersionRow(
  db: SqliteDb,
  input: { designSystemId: string; tag: string; commit: string; digest: string | null; state: DesignSystemVersionRowState; reason: string | null; at: number },
): boolean {
  if (!/^[0-9a-f]{40}$/u.test(input.commit)) throw new Error('commit must be a 40-hex object id');
  const r = db.prepare(`UPDATE design_system_versions SET commit_sha = ?, digest = ?, state = ?, reason = ?, updated_at = ? WHERE design_system_id = ? AND tag = ? AND state = 'invalid'`)
    .run(input.commit, input.digest, input.state, input.reason, input.at, input.designSystemId, input.tag);
  return Number(r.changes ?? 0) === 1;
}

/** State transition of a known tag; the recorded commit never changes. */
export function setDesignSystemVersionRowState(
  db: SqliteDb,
  input: { designSystemId: string; tag: string; state: DesignSystemVersionRowState; reason: string | null; digest?: string | null; at: number },
): void {
  if (input.digest !== undefined) {
    db.prepare(`UPDATE design_system_versions SET state = ?, reason = ?, digest = ?, updated_at = ? WHERE design_system_id = ? AND tag = ?`)
      .run(input.state, input.reason, input.digest, input.at, input.designSystemId, input.tag);
  } else {
    db.prepare(`UPDATE design_system_versions SET state = ?, reason = ?, updated_at = ? WHERE design_system_id = ? AND tag = ?`)
      .run(input.state, input.reason, input.at, input.designSystemId, input.tag);
  }
}

export type DesignSystemUpgradeJobPhase = 'review' | 'apply' | 'published' | 'needs-regeneration' | 'failed';

export interface DesignSystemUpgradeJobRow {
  id: string;
  designSystemId: string;
  version: string;
  projectId: string;
  requesterHubUserId: string;
  phase: DesignSystemUpgradeJobPhase;
  impact: 'none' | 'recipes' | 'needs-regeneration' | null;
  reviewJson: string | null;
  mrIid: number | null;
  ownHead: string | null;
  errorCode: string | null;
  updatedAt: number;
}

function normalizeUpgradeJob(row: DbRow): DesignSystemUpgradeJobRow {
  const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
  return {
    id: String(row.id),
    designSystemId: String(row.design_system_id),
    version: String(row.version),
    projectId: String(row.project_id),
    requesterHubUserId: String(row.requester_hub_user_id),
    phase: String(row.phase) as DesignSystemUpgradeJobPhase,
    impact: str(row.impact) as DesignSystemUpgradeJobRow['impact'],
    reviewJson: str(row.review_json),
    mrIid: row.mr_iid === null || row.mr_iid === undefined ? null : Number(row.mr_iid),
    ownHead: str(row.own_head),
    errorCode: str(row.error_code),
    updatedAt: Number(row.updated_at),
  };
}

export function getDesignSystemUpgradeJob(db: SqliteDb, id: string): DesignSystemUpgradeJobRow | null {
  const row = db.prepare(`SELECT * FROM design_system_upgrade_jobs WHERE id = ?`).get(id) as DbRow | undefined;
  return row ? normalizeUpgradeJob(row) : null;
}

export function findDesignSystemUpgradeJob(db: SqliteDb, designSystemId: string, version: string, projectId: string): DesignSystemUpgradeJobRow | null {
  const row = db.prepare(`SELECT * FROM design_system_upgrade_jobs WHERE design_system_id = ? AND version = ? AND project_id = ? ORDER BY updated_at DESC LIMIT 1`).get(designSystemId, version, projectId) as DbRow | undefined;
  return row ? normalizeUpgradeJob(row) : null;
}

export function listDesignSystemUpgradeJobs(db: SqliteDb, designSystemId: string, version?: string): DesignSystemUpgradeJobRow[] {
  const rows = (version
    ? db.prepare(`SELECT * FROM design_system_upgrade_jobs WHERE design_system_id = ? AND version = ? ORDER BY updated_at DESC`).all(designSystemId, version)
    : db.prepare(`SELECT * FROM design_system_upgrade_jobs WHERE design_system_id = ? ORDER BY updated_at DESC`).all(designSystemId)) as DbRow[];
  return rows.map(normalizeUpgradeJob);
}

export function upsertDesignSystemUpgradeJob(
  db: SqliteDb,
  input: { id: string; designSystemId: string; version: string; projectId: string; requesterHubUserId: string; updatedAt: number } & Partial<Omit<DesignSystemUpgradeJobRow, 'id' | 'designSystemId' | 'version' | 'projectId' | 'requesterHubUserId' | 'updatedAt'>>,
): DesignSystemUpgradeJobRow {
  const existing = getDesignSystemUpgradeJob(db, input.id);
  const merged = {
    phase: input.phase ?? existing?.phase ?? 'review',
    impact: input.impact !== undefined ? input.impact : existing?.impact ?? null,
    reviewJson: input.reviewJson !== undefined ? input.reviewJson : existing?.reviewJson ?? null,
    mrIid: input.mrIid !== undefined ? input.mrIid : existing?.mrIid ?? null,
    ownHead: input.ownHead !== undefined ? input.ownHead : existing?.ownHead ?? null,
    errorCode: assertGitLabSyncErrorCode(input.errorCode !== undefined ? input.errorCode : existing?.errorCode ?? null),
  };
  if (merged.ownHead !== null && !/^[0-9a-f]{40}$/u.test(merged.ownHead)) throw new Error('own_head must be a 40-hex object id');
  db.prepare(
    `INSERT INTO design_system_upgrade_jobs
       (id, design_system_id, version, project_id, requester_hub_user_id, phase, impact, review_json, mr_iid, own_head, error_code, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       phase = excluded.phase, impact = excluded.impact, review_json = excluded.review_json, mr_iid = excluded.mr_iid,
       own_head = excluded.own_head, error_code = excluded.error_code, requester_hub_user_id = excluded.requester_hub_user_id, updated_at = excluded.updated_at`,
  ).run(input.id, input.designSystemId, input.version, input.projectId, input.requesterHubUserId, merged.phase, merged.impact, merged.reviewJson, merged.mrIid, merged.ownHead, merged.errorCode, input.updatedAt);
  return getDesignSystemUpgradeJob(db, input.id)!;
}

function normalizeProject(row: DbRow) {
  let metadata;
  if (row.metadataJson) {
    try {
      metadata = JSON.parse(row.metadataJson);
    } catch {
      metadata = undefined;
    }
  }
  return {
    id: row.id,
    name: row.name,
    skillId: row.skillId,
    designSystemId: row.designSystemId,
    pendingPrompt: row.pendingPrompt ?? undefined,
    metadata,
    appliedPluginSnapshotId: row.appliedPluginSnapshotId ?? undefined,
    customInstructions: row.customInstructions ?? undefined,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

function normalizeProjectRunStatus(status: unknown) {
  if (status === 'starting') return 'running';
  if (status === 'cancelled') return 'canceled';
  if (
    status === 'queued' ||
    status === 'running' ||
    status === 'succeeded' ||
    status === 'failed' ||
    status === 'canceled'
  ) {
    return status;
  }
  return 'not_started';
}

// ---------- templates ----------

export function listTemplates(db: SqliteDb) {
  return (db
    .prepare(
      `SELECT id, name, description, source_project_id AS sourceProjectId,
              files_json AS filesJson, created_at AS createdAt
         FROM templates
        ORDER BY created_at DESC`,
    )
    .all() as DbRow[])
    .map(normalizeTemplate);
}

export function getTemplate(db: SqliteDb, id: string) {
  const row = db
    .prepare(
      `SELECT id, name, description, source_project_id AS sourceProjectId,
              files_json AS filesJson, created_at AS createdAt
         FROM templates WHERE id = ?`,
    )
    .get(id) as DbRow | undefined;
  return row ? normalizeTemplate(row) : null;
}

export function findTemplateByNameAndProject(
  db: SqliteDb,
  name: string,
  sourceProjectId: string,
) {
  const row = db
    .prepare(
      `SELECT id, name, description, source_project_id AS sourceProjectId,
              files_json AS filesJson, created_at AS createdAt
         FROM templates
        WHERE name = ? AND source_project_id = ?`,
    )
    .get(name, sourceProjectId) as DbRow | undefined;
  return row ? normalizeTemplate(row) : null;
}

export function insertTemplate(db: SqliteDb, t: DbRow) {
  db.prepare(
    `INSERT INTO templates (id, name, description, source_project_id, files_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    t.id,
    t.name,
    t.description ?? null,
    t.sourceProjectId ?? null,
    JSON.stringify(t.files ?? []),
    t.createdAt,
  );
  return getTemplate(db, t.id);
}

export function updateTemplate(
  db: SqliteDb,
  id: string,
  t: { description: string | null; files: unknown[] },
) {
  db.prepare(
    `UPDATE templates SET description = ?, files_json = ? WHERE id = ?`,
  ).run(t.description, JSON.stringify(t.files), id);
  return getTemplate(db, id);
}

export function deleteTemplate(db: SqliteDb, id: string) {
  db.prepare(`DELETE FROM templates WHERE id = ?`).run(id);
}

function normalizeTemplate(row: DbRow) {
  let files = [];
  try {
    files = JSON.parse(row.filesJson || '[]');
  } catch {
    files = [];
  }
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? undefined,
    sourceProjectId: row.sourceProjectId ?? undefined,
    files,
    createdAt: Number(row.createdAt),
  };
}

// ---------- conversations ----------

export function listConversations(db: SqliteDb, projectId: string) {
  const listed = rows(db
    .prepare(
      `WITH project_conversations AS (
          SELECT id, project_id AS projectId, title, session_mode AS sessionMode,
                 created_at AS createdAt, updated_at AS updatedAt,
                 owner_user_id AS ownerUserId, owner_name AS ownerName
           FROM conversations
           WHERE project_id = ?
             AND id NOT LIKE 'comment-anchor-%'
        ),
        latest_runs AS (
          SELECT conversation_id AS conversationId,
                 run_status AS latestRunStatus,
                 started_at AS latestRunStartedAt,
                 ended_at AS latestRunEndedAt,
                 id AS latestRunMessageId
            FROM (
              SELECT m.conversation_id,
                     m.run_status,
                     m.started_at,
                     m.ended_at,
                     m.id,
                     ROW_NUMBER() OVER (
                       PARTITION BY m.conversation_id
                       ORDER BY m.position DESC
                     ) AS rn
                FROM messages m
                JOIN project_conversations c ON c.id = m.conversation_id
               WHERE m.role = 'assistant'
                 AND m.run_status IS NOT NULL
            )
           WHERE rn = 1
        ),
        message_counts AS (
          SELECT m.conversation_id AS conversationId,
                 COUNT(*) AS messageCount
            FROM messages m
            JOIN project_conversations c ON c.id = m.conversation_id
           GROUP BY m.conversation_id
        ),
        total_run_durations AS (
          SELECT m.conversation_id AS conversationId,
                 SUM(${terminalRunDurationSql('m')}) AS totalDurationMs
            FROM messages m
            JOIN project_conversations c ON c.id = m.conversation_id
           WHERE m.role = 'assistant'
             AND m.run_status IN ('succeeded', 'failed', 'canceled')
           GROUP BY m.conversation_id
        )
        SELECT c.id, c.projectId, c.title, c.sessionMode, c.createdAt, c.updatedAt,
               c.ownerUserId, c.ownerName,
               COALESCE(mc.messageCount, 0) AS messageCount,
               lr.latestRunStatus, lr.latestRunStartedAt,
               lr.latestRunEndedAt, lr.latestRunMessageId,
               trd.totalDurationMs
          FROM project_conversations c
          LEFT JOIN latest_runs lr ON lr.conversationId = c.id
          LEFT JOIN message_counts mc ON mc.conversationId = c.id
          LEFT JOIN total_run_durations trd ON trd.conversationId = c.id
         ORDER BY c.updatedAt DESC`,
    )
    .all(projectId));
  return attachLatestRunEvents(db, listed).map(normalizeConversation);
}

/**
 * Resolve `latestRunEventsJson` for the rows that actually need it.
 *
 * The summary only reads the event log to recover a `durationMs` from the run's
 * last `usage` event, and only when the run's timestamps cannot supply one (see
 * `conversationRunSummaryFromRow`). Selecting `events_json` inside the
 * `latest_runs` window function instead forces SQLite to materialize the full
 * event log of every assistant message in the project just to order them —
 * unbounded work for a field the common path never looks at, since event logs
 * grow with tool output (image tool results carry inline base64).
 *
 * So the query carries only the message id, and the log is fetched here for the
 * few rows whose timestamps are incomplete. A project whose runs all ended
 * normally reads no event logs at all.
 */
function attachLatestRunEvents(db: SqliteDb, listed: DbRow[]): DbRow[] {
  // Mirror `conversationRunSummaryFromRow`'s own nullish handling exactly: it
  // maps a null timestamp to `undefined` before the finiteness check, so a null
  // column means "no duration available from timestamps". Testing
  // `Number.isFinite(Number(value))` instead would treat null as 0 — a finite
  // number — and silently skip the fetch for precisely the rows that need it.
  const hasBothTimestamps = (row: DbRow) =>
    row.latestRunStartedAt != null
    && row.latestRunEndedAt != null
    && Number.isFinite(Number(row.latestRunStartedAt))
    && Number.isFinite(Number(row.latestRunEndedAt));

  const pending = listed.filter(
    (row) => row.latestRunMessageId != null && !hasBothTimestamps(row),
  );
  if (pending.length === 0) return listed;

  const statement = db.prepare(
    `SELECT events_json AS eventsJson FROM messages WHERE id = ?`,
  );
  for (const row of pending) {
    const found = statement.get(row.latestRunMessageId) as DbRow | undefined;
    row.latestRunEventsJson = found?.eventsJson ?? null;
  }
  return listed;
}

/**
 * Return the conversation that was inserted first for a project.
 *
 * Project creation seeds this row before any side conversations exist.
 * `created_at` normally identifies it, while `rowid` preserves insertion
 * order when two conversations are created within the same millisecond.
 * Keep this separate from `listConversations`, whose updated-at ordering is a
 * user-facing recency contract.
 */
/** The earliest conversation of a project that `ownerUserId` owns (multi-user headless runs). */
export function getFirstProjectConversationOwnedBy(db: SqliteDb, projectId: string, ownerUserId: string) {
  const result = db
    .prepare(
      `SELECT id
         FROM conversations
        WHERE project_id = ? AND owner_user_id = ?
          AND id NOT LIKE 'comment-anchor-%'
          AND id NOT LIKE 'workbench-%'
        ORDER BY created_at ASC, rowid ASC
        LIMIT 1`,
    )
    .get(projectId, ownerUserId) as { id?: unknown } | undefined;
  return typeof result?.id === 'string' ? getConversation(db, result.id) : null;
}

export function getFirstProjectConversation(db: SqliteDb, projectId: string) {
  const result = db
    .prepare(
      `SELECT id
         FROM conversations
        WHERE project_id = ? AND id NOT LIKE 'workbench-%'
        ORDER BY created_at ASC, rowid ASC
        LIMIT 1`,
    )
    .get(projectId) as { id?: unknown } | undefined;
  return typeof result?.id === 'string'
    ? getConversation(db, result.id)
    : null;
}

export function getConversation(db: SqliteDb, id: string) {
  const r = db
    .prepare(
      `SELECT id, project_id AS projectId, title, session_mode AS sessionMode,
              created_at AS createdAt, updated_at AS updatedAt,
              owner_user_id AS ownerUserId, owner_name AS ownerName,
              (SELECT COUNT(*) FROM messages WHERE conversation_id = conversations.id) AS messageCount
         FROM conversations WHERE id = ?`,
    )
    .get(id) as DbRow | undefined;
  if (!r) return null;
  return {
    ...normalizeConversation(r),
    latestRun: latestConversationRunSummary(db, r.id) ?? undefined,
    ...numberProperty('totalDurationMs', totalConversationRunDurationMs(db, r.id)),
  };
}

function normalizeConversation(r: DbRow) {
  const latestRun = conversationRunSummaryFromRow({
    runStatus: r.latestRunStatus,
    startedAt: r.latestRunStartedAt,
    endedAt: r.latestRunEndedAt,
    eventsJson: r.latestRunEventsJson,
  });
  return {
    id: r.id,
    projectId: r.projectId,
    title: r.title ?? null,
    sessionMode: normalizeConversationSessionMode(r.sessionMode),
    messageCount: Number(r.messageCount ?? 0),
    createdAt: Number(r.createdAt),
    updatedAt: Number(r.updatedAt),
    ...numberProperty('totalDurationMs', r.totalDurationMs),
    latestRun: latestRun ?? undefined,
    // Absent (not null) on an ownerless row so legacy DTO shapes stay byte-identical.
    ...(typeof r.ownerUserId === 'string' && r.ownerUserId
      ? { owner: { userId: r.ownerUserId as string, name: typeof r.ownerName === 'string' && r.ownerName ? r.ownerName as string : null } }
      : {}),
  };
}

export function normalizeConversationSessionMode(value: unknown): ChatSessionMode {
  return value === 'chat' || value === 'plan' ? value : 'design';
}

function numberProperty(key: string, value: unknown) {
  const n = value == null ? undefined : Number(value);
  return typeof n === 'number' && Number.isFinite(n) ? { [key]: n } : {};
}

function latestConversationRunSummary(db: SqliteDb, conversationId: string) {
  const row = db
    .prepare(
      `SELECT run_status AS runStatus,
              started_at AS startedAt,
              ended_at AS endedAt,
              events_json AS eventsJson
         FROM messages
        WHERE conversation_id = ?
          AND role = 'assistant'
          AND run_status IS NOT NULL
        ORDER BY position DESC
        LIMIT 1`,
    )
    .get(conversationId) as DbRow | undefined;
  return conversationRunSummaryFromRow(row);
}

function totalConversationRunDurationMs(db: SqliteDb, conversationId: string): number | undefined {
  const row = db
    .prepare(
      `SELECT SUM(${terminalRunDurationSql()}) AS totalDurationMs
         FROM messages
        WHERE conversation_id = ?
          AND role = 'assistant'
          AND run_status IN ('succeeded', 'failed', 'canceled')`,
    )
    .get(conversationId) as DbRow | undefined;
  return row?.totalDurationMs == null ? undefined : Number(row.totalDurationMs);
}

function terminalRunDurationSql(alias?: string) {
  const p = alias ? `${alias}.` : '';
  return `CASE
            WHEN ${p}started_at IS NOT NULL AND ${p}ended_at IS NOT NULL THEN
              CASE
                WHEN CAST(${p}ended_at AS INTEGER) >= CAST(${p}started_at AS INTEGER)
                  THEN CAST(${p}ended_at AS INTEGER) - CAST(${p}started_at AS INTEGER)
                ELSE 0
              END
            ELSE (
              SELECT CASE
                       WHEN json_extract(usage_event.value, '$.durationMs') >= 0
                         THEN json_extract(usage_event.value, '$.durationMs')
                       ELSE 0
                     END
                FROM json_each(
                  CASE
                    WHEN json_valid(${p}events_json) AND json_type(${p}events_json) = 'array'
                      THEN ${p}events_json
                    ELSE '[]'
                  END
                ) AS usage_event
               WHERE usage_event.type = 'object'
                 AND json_extract(usage_event.value, '$.kind') = 'usage'
                 AND json_type(usage_event.value, '$.durationMs') IN ('integer', 'real')
               ORDER BY CAST(usage_event.key AS INTEGER) DESC
               LIMIT 1
            )
          END`;
}

function conversationRunSummaryFromRow(row: DbRow | undefined) {
  if (!row || typeof row.runStatus !== 'string') return null;
  const startedAt = row.startedAt == null ? undefined : Number(row.startedAt);
  const endedAt = row.endedAt == null ? undefined : Number(row.endedAt);
  const usageDurationMs = latestUsageDurationMs(row.eventsJson);
  const durationMs =
    Number.isFinite(startedAt) && Number.isFinite(endedAt)
      ? Math.max(0, (endedAt as number) - (startedAt as number))
      : usageDurationMs;
  return {
    status: row.runStatus,
    ...(Number.isFinite(startedAt) ? { startedAt } : {}),
    ...(Number.isFinite(endedAt) ? { endedAt } : {}),
    ...(typeof durationMs === 'number' && Number.isFinite(durationMs)
      ? { durationMs }
      : {}),
  };
}

function latestUsageDurationMs(eventsJson: unknown): number | undefined {
  if (typeof eventsJson !== 'string' || eventsJson.length === 0) return undefined;
  try {
    const events = JSON.parse(eventsJson);
    if (!Array.isArray(events)) return undefined;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (
        event &&
        typeof event === 'object' &&
        event.kind === 'usage' &&
        typeof event.durationMs === 'number' &&
        Number.isFinite(event.durationMs)
      ) {
        return Math.max(0, event.durationMs);
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function insertConversation(db: SqliteDb, c: DbRow) {
  const ownerUserId = typeof c.ownerUserId === 'string' && c.ownerUserId ? c.ownerUserId : null;
  db.prepare(
    `INSERT INTO conversations
       (id, project_id, title, session_mode, created_at, updated_at, owner_user_id, owner_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    c.id,
    c.projectId,
    c.title ?? null,
    normalizeConversationSessionMode(c.sessionMode),
    c.createdAt,
    c.updatedAt,
    ownerUserId,
    ownerUserId && typeof c.ownerName === 'string' && c.ownerName ? c.ownerName : null,
  );
  return getConversation(db, c.id);
}

/**
 * Record a conversation's owner once. A row that already has an owner is
 * never re-pointed (`WHERE owner_user_id IS NULL`), so a lazy backfill or a
 * first-run claim racing another one keeps whichever landed first.
 * Returns the owner the row holds afterwards.
 */
export function claimConversationOwner(
  db: SqliteDb,
  conversationId: string,
  ownerUserId: string,
  ownerName: string | null,
): { userId: string; name: string | null } | null {
  db.prepare(
    `UPDATE conversations SET owner_user_id = ?, owner_name = ?
      WHERE id = ? AND owner_user_id IS NULL`,
  ).run(ownerUserId, ownerName, conversationId);
  const row = db.prepare(
    `SELECT owner_user_id AS ownerUserId, owner_name AS ownerName FROM conversations WHERE id = ?`,
  ).get(conversationId) as DbRow | undefined;
  if (!row || typeof row.ownerUserId !== 'string' || !row.ownerUserId) return null;
  return { userId: row.ownerUserId, name: typeof row.ownerName === 'string' && row.ownerName ? row.ownerName : null };
}

/** Hub users who drove a conversation's native agent sessions (F11c `actor_user_id`). */
export function listConversationAgentSessionActors(db: SqliteDb, conversationId: string): string[] {
  return (db.prepare(
    `SELECT DISTINCT actor_user_id AS actorUserId FROM agent_sessions
      WHERE conversation_id = ? AND actor_user_id IS NOT NULL AND actor_user_id <> ''`,
  ).all(conversationId) as DbRow[]).map((row) => String(row.actorUserId));
}

/**
 * The display name a hub user last signed in with, from their newest daemon
 * session (`user_json`). Null when they never signed in on this daemon.
 */
export function lookupHubUserDisplayName(db: SqliteDb, hubUserId: string): string | null {
  try {
    const row = db.prepare(
      `SELECT user_json AS userJson FROM daemon_sessions WHERE hub_user_id = ? ORDER BY last_seen_at DESC LIMIT 1`,
    ).get(hubUserId) as DbRow | undefined;
    if (!row || typeof row.userJson !== 'string') return null;
    const user = JSON.parse(row.userJson) as { name?: unknown; email?: unknown; gitlab?: { username?: unknown } };
    if (typeof user.name === 'string' && user.name.trim()) return user.name.trim();
    if (typeof user.gitlab?.username === 'string' && user.gitlab.username) return user.gitlab.username;
    return typeof user.email === 'string' && user.email ? user.email : null;
  } catch {
    return null;
  }
}

export function updateConversation(db: SqliteDb, id: string, patch: DbRow) {
  const existing = getConversation(db, id);
  if (!existing) return null;
  const merged = {
    ...existing,
    ...patch,
    sessionMode: Object.prototype.hasOwnProperty.call(patch, 'sessionMode')
      ? normalizeConversationSessionMode(patch.sessionMode)
      : existing.sessionMode,
    updatedAt: typeof patch.updatedAt === 'number' ? patch.updatedAt : Date.now(),
  };
  db.prepare(
    `UPDATE conversations
        SET title = ?, session_mode = ?, updated_at = ? WHERE id = ?`,
  ).run(merged.title ?? null, merged.sessionMode, merged.updatedAt, id);
  return getConversation(db, id);
}

export function deleteConversation(db: SqliteDb, id: string) {
  db.prepare(`DELETE FROM conversations WHERE id = ?`).run(id);
}

// ---------- conversation intent signals ----------

// Latched per-conversation intent detections (deck / media / platform).
// These gate stable-region prompt blocks; the latch keeps a signal from
// flipping OFF when the visible transcript is trimmed (agent switch) or the
// client never resends prior turns. Keyed by conversation only — intent
// belongs to the conversation, not the agent.
export interface ConversationIntentSignals {
  deck: boolean;
  media: boolean;
  platform: boolean;
  /**
   * Which handheld shell the user's own words asked for (OD Next prototype
   * tasks). Latches like the booleans: the first resolved platform holds for
   * the conversation so a later "make the button blue" turn keeps quoting the
   * same shell and the stable context does not flip.
   */
  devicePlatform: OdNextDevicePlatformV1 | null;
}

const NO_INTENT_SIGNALS: ConversationIntentSignals = {
  deck: false,
  media: false,
  platform: false,
  devicePlatform: null,
};

function normalizeDevicePlatform(value: unknown): OdNextDevicePlatformV1 | null {
  return value === 'ios' || value === 'android' || value === 'mobile-neutral' ? value : null;
}

/**
 * Read the conversation's latched intent signals. A missing row, NULL
 * column, or unparsable value all read as all-false (pre-hotfix
 * conversations and fresh rows).
 */
export function readConversationIntentSignals(
  db: SqliteDb,
  conversationId: string,
): ConversationIntentSignals {
  const row = db
    .prepare(`SELECT intent_signals_json AS intentSignalsJson FROM conversations WHERE id = ?`)
    .get(conversationId) as DbRow | undefined;
  return normalizeIntentSignals(row?.intentSignalsJson);
}

function normalizeIntentSignals(value: unknown): ConversationIntentSignals {
  if (typeof value !== 'string' || value.length === 0) return { ...NO_INTENT_SIGNALS };
  try {
    const parsed = JSON.parse(value) as Record<string, unknown> | null;
    return {
      deck: parsed?.deck === true,
      media: parsed?.media === true,
      platform: parsed?.platform === true,
      devicePlatform: normalizeDevicePlatform(parsed?.devicePlatform),
    };
  } catch {
    return { ...NO_INTENT_SIGNALS };
  }
}

/**
 * Latch this turn's fresh intent detections onto the conversation:
 * `effective = stored OR fresh`, persisted only when it changes. Signals
 * only ever turn ON for the life of a conversation (monotonic), so a
 * genuine mid-conversation activation costs exactly one stable-prompt miss
 * and a later signal-free turn cannot flip it back OFF. A conversationId
 * without a persisted row degrades to fresh detection (nothing to latch on).
 *
 * The read+merge+write runs inside a BEGIN IMMEDIATE transaction: the write
 * lock is taken before the read, so no other connection can commit between
 * them and clobber a previously latched bit. Within one daemon process the
 * sequence is already non-interleavable (better-sqlite3 is synchronous and
 * there is no await point between read and write); the transaction pins the
 * monotonic guarantee against future refactors and multi-connection writers.
 */
export function latchConversationIntentSignals(
  db: SqliteDb,
  conversationId: string,
  fresh: ConversationIntentSignals,
): ConversationIntentSignals {
  const latch = db.transaction((): ConversationIntentSignals => {
    const stored = readConversationIntentSignals(db, conversationId);
    const effective: ConversationIntentSignals = {
      deck: stored.deck || fresh.deck,
      media: stored.media || fresh.media,
      platform: stored.platform || fresh.platform,
      devicePlatform: stored.devicePlatform ?? fresh.devicePlatform ?? null,
    };
    if (
      effective.deck !== stored.deck ||
      effective.media !== stored.media ||
      effective.platform !== stored.platform ||
      effective.devicePlatform !== stored.devicePlatform
    ) {
      db.prepare(`UPDATE conversations SET intent_signals_json = ? WHERE id = ?`).run(
        JSON.stringify(effective),
        conversationId,
      );
    }
    return effective;
  });
  return latch.immediate();
}

// ---------- agent sessions ----------

export function getAgentSession(
  db: SqliteDb,
  conversationId: string,
  agentId: string,
): string | null {
  const row = db
    .prepare(
      `SELECT session_id FROM agent_sessions
        WHERE conversation_id = ? AND agent_id = ?`,
    )
    .get(conversationId, agentId) as DbRow | undefined;
  return row && typeof row.session_id === 'string' ? row.session_id : null;
}

export function upsertAgentSession(
  db: SqliteDb,
  input: {
    conversationId: string;
    agentId: string;
    sessionId: string;
    stablePromptHash?: string | null;
    stablePromptSections?: string | null;
    model?: string | null;
    cwd?: string | null;
    lastMessageId?: string | null;
    lastInputTokens?: number | null;
    /** F11c: hub actor the session was driven under; null on single-user daemons. */
    actorUserId?: string | null;
  },
): void {
  const lastInputTokens =
    typeof input.lastInputTokens === 'number' &&
    Number.isSafeInteger(input.lastInputTokens) &&
    input.lastInputTokens >= 0 &&
    input.lastInputTokens <= 1_000_000_000
      ? input.lastInputTokens
      : null;
  db.prepare(
    `INSERT INTO agent_sessions
       (conversation_id, agent_id, session_id, stable_prompt_hash, stable_prompt_sections,
        model, cwd, last_message_id, last_input_tokens, actor_user_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(conversation_id, agent_id)
       DO UPDATE SET session_id = excluded.session_id,
                     stable_prompt_hash = excluded.stable_prompt_hash,
                     stable_prompt_sections = excluded.stable_prompt_sections,
                     model = excluded.model,
                     cwd = excluded.cwd,
                     last_message_id = excluded.last_message_id,
                     actor_user_id = excluded.actor_user_id,
                     last_input_tokens = CASE
                       WHEN excluded.session_id = agent_sessions.session_id
                         THEN COALESCE(excluded.last_input_tokens, agent_sessions.last_input_tokens)
                       ELSE excluded.last_input_tokens
                     END,
                     updated_at = excluded.updated_at`,
  ).run(
    input.conversationId,
    input.agentId,
    input.sessionId,
    input.stablePromptHash ?? null,
    input.stablePromptSections ?? null,
    input.model ?? null,
    input.cwd ?? null,
    input.lastMessageId ?? null,
    lastInputTokens,
    input.actorUserId ?? null,
    Date.now(),
  );
}

export function getAgentSessionRecord(
  db: SqliteDb,
  conversationId: string,
  agentId: string,
): {
  sessionId: string;
  stablePromptHash: string | null;
  stablePromptSections: string | null;
  model: string | null;
  cwd: string | null;
  lastMessageId: string | null;
  lastInputTokens: number | null;
  actorUserId: string | null;
} | null {
  const row = db
    .prepare(
      `SELECT session_id, stable_prompt_hash, stable_prompt_sections, model, cwd, last_message_id,
              last_input_tokens, actor_user_id
         FROM agent_sessions
        WHERE conversation_id = ? AND agent_id = ?`,
    )
    .get(conversationId, agentId) as DbRow | undefined;
  if (!row || typeof row.session_id !== 'string') return null;
  return {
    sessionId: row.session_id,
    stablePromptHash:
      typeof row.stable_prompt_hash === 'string' ? row.stable_prompt_hash : null,
    stablePromptSections:
      typeof row.stable_prompt_sections === 'string' ? row.stable_prompt_sections : null,
    model: typeof row.model === 'string' ? row.model : null,
    cwd: typeof row.cwd === 'string' ? row.cwd : null,
    lastMessageId: typeof row.last_message_id === 'string' ? row.last_message_id : null,
    lastInputTokens:
      typeof row.last_input_tokens === 'number' &&
      Number.isSafeInteger(row.last_input_tokens) &&
      row.last_input_tokens >= 0 &&
      row.last_input_tokens <= 1_000_000_000
        ? row.last_input_tokens
        : null,
    actorUserId: typeof row.actor_user_id === 'string' ? row.actor_user_id : null,
  };
}

// Conversation cursor for the resume identity guard: the id of the latest
// COMPLETED assistant message in the conversation, EXCLUDING the current run's
// in-flight placeholder (`excludeMessageId`). At resolve time the session is in
// sync iff this equals the assistant message the session last produced —
// otherwise another agent completed a turn in between, or the session's own last
// message was edited/removed, and the session is behind. Returns null when there
// is no prior completed assistant turn.
//
// "Completed" means run_status = 'succeeded' — a run stamps its assistant
// message with the terminal status on finish (server.ts), so an intervening
// agent run that FAILED or was CANCELED leaves a placeholder that produced no
// completed turn; counting it as advancement would force a needless cold reseed
// (silently disabling the resume perf path) even though the stored session is
// still the latest completed turn. In-flight placeholders have a null run_status
// and are likewise excluded.
//
// `resumableMessageId` is the one allowed exception: the resume-on-failure path
// persists a session whose own last assistant turn FAILED transiently (the CLI
// session already committed a tool/artifact block and is resumable). That stored
// id is admitted through the filter so the session it owns still matches its
// cursor — while a DIFFERENT later failed/canceled turn (a different id) stays
// excluded, so genuine advancement by a later succeeded turn is still detected.
export function latestCompletedAssistantMessageId(
  db: SqliteDb,
  conversationId: string,
  excludeMessageId: string,
  resumableMessageId: string | null = null,
): string | null {
  const row = db
    .prepare(
      // `excludeMessageId` keeps the caller's in-flight placeholder — which the
      // stored session has never seen — from counting as advancement. When that
      // placeholder IS the stored cursor (a daemon-internal restart re-entering
      // with the same message), the session did produce it, so the exclusion
      // must not apply: that is what `resumableMessageId` is for, and the
      // exclusion used to consume the row before the admission could.
      // Advancement detection is unaffected — any later `succeeded` message
      // still wins on `position DESC` and still fails the cursor comparison.
      `SELECT id FROM messages
        WHERE conversation_id = ? AND role = 'assistant'
          AND (id != ? OR id = ?)
          AND (run_status = 'succeeded' OR id = ?)
        ORDER BY position DESC LIMIT 1`,
    )
    .get(
      conversationId,
      excludeMessageId,
      resumableMessageId,
      resumableMessageId,
    ) as DbRow | undefined;
  return row && typeof row.id === 'string' ? row.id : null;
}

/**
 * The user request that produced `assistantMessageId` — i.e. what the upstream
 * session that ended on that assistant turn was working on.
 *
 * Anchored on the stored resume cursor rather than "the newest user message",
 * because by prompt-composition time the current turn's own user row is already
 * seeded (`seedRunUserMessage`) and would win a naive lookup. Returns null when
 * the anchor row is gone or nothing precedes it — the caller must then
 * synthesize no context at all rather than guess at one.
 */
export function userRequestBeforeAssistantMessage(
  db: SqliteDb,
  conversationId: string,
  assistantMessageId: string,
): string | null {
  const row = db
    .prepare(
      // A missing anchor makes the subquery NULL, so `position < NULL` matches
      // nothing and the caller correctly gets null instead of the latest turn.
      `SELECT content FROM messages
        WHERE conversation_id = ? AND role = 'user'
          AND position < (SELECT position FROM messages WHERE id = ?)
        ORDER BY position DESC LIMIT 1`,
    )
    .get(conversationId, assistantMessageId) as DbRow | undefined;
  const content = row && typeof row.content === 'string' ? row.content.trim() : '';
  return content.length > 0 ? content : null;
}

/**
 * How far back a run start looks for the conversation's last declared task
 * list. A plan is recalled from the RECENT past, not from the whole
 * conversation — and the bound is also the cost ceiling: 21 of the 27 runtimes
 * never emit a task list at all, so without it every one of their run starts
 * would read every assistant message's `events_json` blob in the conversation.
 */
const TODO_RECALL_MESSAGE_LOOKBACK = 8;

/**
 * The conversation's most recently declared task list — the raw TodoWrite
 * `input` — walking back from the newest assistant turn, or `null` when none of
 * the recent turns declared one.
 *
 * Deliberately NOT `latestCompletedAssistantMessageId`'s `run_status =
 * 'succeeded'` filter: a turn that was interrupted or failed is precisely the
 * turn most likely to have left work open, and it is the one we most want to
 * hand back. Only `excludeMessageId` — the current run's own in-flight
 * placeholder — is skipped.
 *
 * Walking PAST a turn that declared no list is intentional: an unrelated
 * question answered in between does not close the outstanding plan.
 */
export function latestTodoWriteInputForConversation(
  db: SqliteDb,
  conversationId: string,
  excludeMessageId: string,
): unknown | null {
  const rows = db
    .prepare(
      `SELECT id, events_json AS eventsJson FROM messages
        WHERE conversation_id = ? AND role = 'assistant' AND id != ?
        ORDER BY position DESC LIMIT ?`,
    )
    .all(conversationId, excludeMessageId, TODO_RECALL_MESSAGE_LOOKBACK) as DbRow[];
  for (const row of rows) {
    const events = materializeMessageAgentEvents(db, String(row.id), row.eventsJson).events;
    const input = latestTodoWriteInputFromEvents(events);
    if (input != null) return input;
  }
  return null;
}

export function updateAgentSessionStableHash(
  db: SqliteDb,
  conversationId: string,
  agentId: string,
  stablePromptHash: string,
): void {
  db.prepare(
    `UPDATE agent_sessions SET stable_prompt_hash = ?, updated_at = ?
      WHERE conversation_id = ? AND agent_id = ?`,
  ).run(stablePromptHash, Date.now(), conversationId, agentId);
}

export function clearAgentSession(
  db: SqliteDb,
  conversationId: string,
  agentId: string,
): void {
  db.prepare(
    `DELETE FROM agent_sessions WHERE conversation_id = ? AND agent_id = ?`,
  ).run(conversationId, agentId);
}

// ---------- messages ----------

/**
 * Number of messages in a conversation.
 *
 * For emptiness checks prefer this over `listMessages(...).length`: the latter
 * loads and parses every message's JSON columns — including the event log,
 * which grows with tool output — to answer a question `COUNT(*)` answers
 * without touching them.
 */
export function countMessages(db: SqliteDb, conversationId: string): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS count FROM messages WHERE conversation_id = ?`)
    .get(conversationId) as DbRow | undefined;
  return Number(row?.count ?? 0);
}

/**
 * The `done_key` every OTHER assistant row of a conversation was recorded with
 * — the Run identities `excludeMessageId` must never be allowed to absorb (see
 * the PUT guard in `routes/project/conversations.ts`).
 *
 * Each physical Run mints exactly one key and emits it before any model output,
 * so a row's FIRST well-formed `done_key` event is that row's Run identity;
 * later keys in the same list are the damage the guard exists to stop, so only
 * the first one counts and an already-damaged sibling cannot re-export the key
 * it absorbed.
 *
 * Invariant: each sibling's key is read inside SQLite. This runs on every
 * message PUT, and a sibling's event log can hold any amount of tool output, so
 * no sibling event log is ever materialized or parsed in JS here.
 */
export function listSiblingRunDoneKeys(
  db: SqliteDb,
  conversationId: string,
  excludeMessageId: string,
): Set<string> {
  const rows = db
    .prepare(
      `SELECT (
          SELECT json_extract(event.value, '$.key')
            FROM json_each(m.events_json) AS event
           WHERE event.type = 'object'
             AND json_extract(event.value, '$.kind') = 'done_key'
             AND json_type(event.value, '$.key') = 'text'
             AND json_extract(event.value, '$.key') <> ''
           ORDER BY CAST(event.key AS INTEGER)
           LIMIT 1
        ) AS doneKey
         FROM messages AS m
        WHERE m.conversation_id = ?
          AND m.role = 'assistant'
          AND m.id <> ?
          AND m.events_json IS NOT NULL
          AND m.events_json LIKE '%"done_key"%'
          AND json_valid(m.events_json)
          AND json_type(m.events_json) = 'array'`,
    )
    .all(conversationId, excludeMessageId) as Array<{ doneKey: unknown }>;
  const keys = new Set<string>();
  for (const row of rows) {
    if (typeof row.doneKey === 'string' && row.doneKey) keys.add(row.doneKey);
  }
  return keys;
}

export function listMessages(db: SqliteDb, conversationId: string) {
  return observeRead('conversation_messages', () => listMessagesUnobserved(db, conversationId), {
    rows: (result) => result.length,
  });
}

function listMessagesUnobserved(db: SqliteDb, conversationId: string) {
  const messages = db
    .prepare(
      `SELECT id, role, content, agent_id AS agentId, agent_name AS agentName,
              run_id AS runId, run_status AS runStatus,
              result_delivery_state AS resultDeliveryState,
              last_run_event_id AS lastRunEventId,
              events_json AS eventsJson,
              attachments_json AS attachmentsJson,
              comment_attachments_json AS commentAttachmentsJson,
              produced_files_json AS producedFilesJson,
              trace_object_files_json AS traceObjectFilesJson,
              feedback_json AS feedbackJson,
              pre_turn_file_names_json AS preTurnFileNamesJson,
              history_version_id AS historyVersionId,
              session_mode AS sessionMode,
              run_context_json AS runContextJson,
              task_analytics_json AS taskAnalyticsJson,
              applied_plugin_snapshot_json AS appliedPluginSnapshotJson,
              forked_into_json AS forkedIntoJson,
              cancel_origin AS cancelOrigin,
              created_at AS createdAt, started_at AS startedAt, ended_at AS endedAt,
              position
         FROM messages
        WHERE conversation_id = ?
        ORDER BY position ASC`,
    );
  const eventBatches = readConversationMessageEventBatches(db, conversationId);
  // One query for the whole conversation. A per-message lookup here would be a
  // straight N+1 on every transcript read.
  const artifactRefs = conversationChatArtifactRefs(db, conversationId);
  // Rows are normalized one at a time, so only one row's stored event log is
  // held at full size at once: rows written before the run-event payload
  // budget can be MBs each, and normalizing bounds them (see
  // `normalizeMessage`). Nothing below runs another statement while the
  // iterator is open — batches and artifact refs were read above. Lightweight
  // adapters that model only `all()` (see `hasMessageEventBatchStorage`) get
  // the same rows in one step.
  const rows = typeof messages.iterate === 'function'
    ? (messages.iterate(conversationId) as Iterable<DbRow>)
    : (messages.all(conversationId) as DbRow[]);
  const normalized = [];
  for (const message of rows) {
    normalized.push(normalizeMessage(
      db,
      message,
      eventBatches.get(String(message.id)) ?? [],
      artifactRefs.get(String(message.id)) ?? [],
    ));
  }
  return normalized;
}

function projectIdForConversation(db: SqliteDb, conversationId: string): string | null {
  const row = db
    .prepare(`SELECT project_id AS projectId FROM conversations WHERE id = ?`)
    .get(conversationId) as DbRow | undefined;
  return typeof row?.projectId === 'string' ? row.projectId : null;
}

function conversationChatArtifactRefs(
  db: SqliteDb,
  conversationId: string,
): Map<string, ChatArtifactRef[]> {
  try {
    const projectId = projectIdForConversation(db, conversationId);
    if (!projectId) return new Map();
    return projectConversationChatArtifactRefs(db, projectId, conversationId);
  } catch {
    // A snapshot store problem must never make a conversation unreadable.
    //
    // The owning-project lookup is INSIDE this guard, not in front of it. It
    // reads a different table than the refs themselves, so it can fail on its
    // own — and when it did, the throw travelled all the way out of
    // `listMessages` and the transcript came back empty. Artifact refs decorate
    // a conversation; nothing about them is worth losing its messages over.
    return new Map();
  }
}

export function getMessage(db: SqliteDb, id: string, conversationId?: string) {
  const row = db
    .prepare(
      `SELECT id, role, content, agent_id AS agentId, agent_name AS agentName,
              run_id AS runId, run_status AS runStatus,
              result_delivery_state AS resultDeliveryState,
              last_run_event_id AS lastRunEventId,
              events_json AS eventsJson,
              attachments_json AS attachmentsJson,
              comment_attachments_json AS commentAttachmentsJson,
              produced_files_json AS producedFilesJson,
              trace_object_files_json AS traceObjectFilesJson,
              feedback_json AS feedbackJson,
              pre_turn_file_names_json AS preTurnFileNamesJson,
              history_version_id AS historyVersionId,
              session_mode AS sessionMode,
              run_context_json AS runContextJson,
              applied_plugin_snapshot_json AS appliedPluginSnapshotJson,
              forked_into_json AS forkedIntoJson,
              cancel_origin AS cancelOrigin,
              created_at AS createdAt, started_at AS startedAt, ended_at AS endedAt,
              position
         FROM messages
        WHERE id = ?${conversationId ? ' AND conversation_id = ?' : ''}`,
    )
    .get(conversationId ? [id, conversationId] : id) as DbRow | undefined;
  if (!row) return null;
  return normalizeMessage(db, row, undefined, messageChatArtifactRefs(db, String(row.id)));
}

function messageChatArtifactRefs(db: SqliteDb, messageId: string): ChatArtifactRef[] {
  const owner = db
    .prepare(
      `SELECT c.project_id AS projectId FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
        WHERE m.id = ?`,
    )
    .get(messageId) as DbRow | undefined;
  if (typeof owner?.projectId !== 'string') return [];
  try {
    return projectChatArtifactRefs(db, owner.projectId, messageId);
  } catch {
    // A snapshot store problem must never make a message unreadable.
    return [];
  }
}

/**
 * Materialize artifact refs for a message that has none yet.
 *
 * This is what makes CONVERSATION FORK work: the fork copies each source
 * message under a fresh id, and the copy re-seeds its own `message_artifacts`
 * rows pointing at the SAME immutable snapshots. Blobs are shared, never
 * duplicated, and the two branches count independently — deleting one branch's
 * message cannot take the other branch's evidence with it.
 *
 * Refs are only seeded when the message has none. A browser PUT that echoes a
 * stale projection back must not be able to overwrite refs the daemon wrote at
 * the run's terminal chokepoint.
 */
function seedMessageArtifactRefsIfAbsent(
  db: SqliteDb,
  messageId: string,
  refs: unknown,
): void {
  if (!Array.isArray(refs) || refs.length === 0) return;
  try {
    if (listMessageArtifactRows(db, messageId).length > 0) return;
    const inputs = refs.flatMap((raw) => {
      const ref = raw as Partial<ChatArtifactRef>;
      if (
        typeof ref?.label !== 'string' ||
        typeof ref.kind !== 'string' ||
        (ref.displayPolicy !== 'immutable_snapshot' &&
          ref.displayPolicy !== 'latest_with_static_preview')
      ) return [];
      return [{
        label: ref.label,
        kind: ref.kind,
        displayPolicy: ref.displayPolicy,
        snapshotId: typeof ref.snapshotId === 'string' ? ref.snapshotId : null,
        workspaceArtifactId:
          typeof ref.workspaceArtifactId === 'string' ? ref.workspaceArtifactId : null,
        // `html_version_id` is daemon-internal lineage that never crosses the
        // wire, so a fork rebuilt from the DTO cannot carry it. It is optional
        // diagnostics; the snapshot itself is what the fork actually needs.
      }];
    });
    if (inputs.length === 0) return;
    replaceMessageArtifacts(db, messageId, inputs);
  } catch (error) {
    // A fork that cannot carry its refs still forks. The copy simply shows no
    // cards rather than blocking the branch.
    console.warn('[db] failed to seed message artifact refs', error);
  }
}

/** F13e: stamps the project version a run recorded onto its assistant message. */
export function setMessageHistoryVersionId(db: SqliteDb, messageId: string, versionId: string): void {
  db.prepare(`UPDATE messages SET history_version_id = ? WHERE id = ?`).run(versionId, messageId);
}

export function conversationTurnIndexForRun(
  db: SqliteDb,
  conversationId: string,
  runId: string,
): number | null {
  const row = db
    .prepare(
      `SELECT (
          SELECT COUNT(*)
            FROM messages AS previous
           WHERE previous.conversation_id = current.conversation_id
             AND previous.role = 'assistant'
             AND previous.run_id IS NOT NULL
             AND previous.position < current.position
        ) AS conversationTurnIndex
         FROM messages AS current
        WHERE current.conversation_id = ?
          AND current.role = 'assistant'
          AND current.run_id = ?
        ORDER BY current.position ASC
        LIMIT 1`,
    )
    .get(conversationId, runId) as DbRow | undefined;
  const index = row?.conversationTurnIndex;
  return typeof index === 'number' && Number.isInteger(index) && index >= 0
    ? index
    : null;
}

export function upsertMessage(db: SqliteDb, conversationId: string, m: DbRow) {
  const persistedEvents = Array.isArray(m.events)
    ? compactAdjacentMessageAgentEvents(m.events)
    : m.events;
  const eventBatchProjection = hasMessageEventBatchStorage(db)
    ? `EXISTS(
                SELECT 1 FROM message_event_batches AS batch
                 WHERE batch.message_id = messages.id
              )`
    : '0';
  const existing = db
    .prepare(
      `SELECT position, run_id AS runId, run_status AS runStatus,
              content, events_json AS eventsJson,
              task_analytics_json AS taskAnalyticsJson,
              ${eventBatchProjection} AS hasEventBatches
         FROM messages WHERE id = ?`,
    )
    .get(m.id) as DbRow | undefined;
  const now = Date.now();
  if (existing) {
    // While the daemon owns an active run, its append-only batches are the
    // event source of truth. Browser PUT snapshots can arrive between two
    // daemon flushes; writing that whole snapshot here would duplicate the
    // same events when the next batch is read or finalized.
    const incomingRunIsTerminal = isTerminalMessageRunStatus(m.runStatus);
    const preserveDaemonEventSnapshot =
      existing.hasEventBatches === 1 ||
      (typeof existing.runId === 'string' &&
        (existing.runStatus === 'queued' || existing.runStatus === 'running') &&
        !incomingRunIsTerminal);
    const nextEventsJson = preserveDaemonEventSnapshot
      ? existing.eventsJson ?? null
      : persistedEvents
        ? serializeRunEventsForStorage(persistedEvents)
        : null;
    const nextContent = preserveDaemonEventSnapshot
      ? existing.content ?? ''
      : m.content;
    // A turn's recovery lineage is written once, by whoever owns the turn. A
    // rewrite that carries no opinion about it — above all the run-create seed,
    // which rebuilds this row from the request that won the claim — must not
    // erase it, or an accepted answer loses the logical task it belongs to
    // after a reload. An explicit null still clears it.
    const nextTaskAnalyticsJson =
      m.taskAnalytics === undefined
        ? ((existing.taskAnalyticsJson as string | null) ?? null)
        : m.taskAnalytics
          ? JSON.stringify(m.taskAnalytics)
          : null;
    db.prepare(
      `UPDATE messages
          SET role = ?, content = ?, agent_id = ?, agent_name = ?,
              run_id = ?, run_status = ?, result_delivery_state = ?, last_run_event_id = ?,
              events_json = ?, attachments_json = ?, comment_attachments_json = ?,
              produced_files_json = ?, trace_object_files_json = ?, feedback_json = ?,
              pre_turn_file_names_json = ?,
              session_mode = ?, run_context_json = ?, task_analytics_json = ?,
              applied_plugin_snapshot_json = ?, forked_into_json = ?,
              cancel_origin = ?,
              telemetry_finalized_at = CASE
                WHEN ? THEN COALESCE(telemetry_finalized_at, ?)
                ELSE telemetry_finalized_at
              END,
              started_at = ?, ended_at = ?
        WHERE id = ?`,
    ).run(
      m.role,
      nextContent,
      m.agentId ?? null,
      m.agentName ?? null,
      m.runId ?? null,
      m.runStatus ?? null,
      normalizeResultDeliveryStateForStorage(m.resultDeliveryState),
      m.lastRunEventId ?? null,
      nextEventsJson,
      m.attachments ? JSON.stringify(m.attachments) : null,
      m.commentAttachments ? JSON.stringify(m.commentAttachments) : null,
      m.producedFiles ? JSON.stringify(m.producedFiles) : null,
      m.traceObjectFiles ? JSON.stringify(m.traceObjectFiles) : null,
      m.feedback ? JSON.stringify(m.feedback) : null,
      m.preTurnFileNames ? JSON.stringify(m.preTurnFileNames) : null,
      normalizeMessageSessionModeForStorage(m.sessionMode),
      m.runContext ? JSON.stringify(m.runContext) : null,
      nextTaskAnalyticsJson,
      m.appliedPluginSnapshot ? JSON.stringify(m.appliedPluginSnapshot) : null,
      normalizeForkedIntoForStorage(m.forkedInto),
      normalizeCancelOriginForStorage(m.cancelOrigin),
      m.telemetryFinalized === true ? 1 : 0,
      now,
      m.startedAt ?? null,
      m.endedAt ?? null,
      m.id,
    );
  } else {
    const max = db
      .prepare(
        `SELECT COALESCE(MAX(position), -1) AS m FROM messages WHERE conversation_id = ?`,
      )
      .get(conversationId) as DbRow | undefined;
    const position = (max?.m ?? -1) + 1;
    const createdAt = typeof m.createdAt === 'number' && Number.isFinite(m.createdAt)
      ? m.createdAt
      : now;
    // 28 values: id, conversation_id, role, content, agent_id, agent_name,
    // run_id, run_status, result_delivery_state, last_run_event_id, events_json, attachments_json,
    // comment_attachments_json, produced_files_json, trace_object_files_json,
    // feedback_json, pre_turn_file_names_json, session_mode, run_context_json,
    // task_analytics_json, applied_plugin_snapshot_json, forked_into_json,
    // cancel_origin, telemetry_finalized_at, started_at, ended_at, position,
    // created_at.
    db.prepare(
      `INSERT INTO messages
         (id, conversation_id, role, content, agent_id, agent_name,
          run_id, run_status, result_delivery_state, last_run_event_id, events_json,
          attachments_json, comment_attachments_json, produced_files_json,
          trace_object_files_json, feedback_json, pre_turn_file_names_json,
          session_mode, run_context_json, task_analytics_json,
          applied_plugin_snapshot_json, forked_into_json, cancel_origin,
          telemetry_finalized_at, started_at, ended_at, position, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      m.id,
      conversationId,
      m.role,
      m.content,
      m.agentId ?? null,
      m.agentName ?? null,
      m.runId ?? null,
      m.runStatus ?? null,
      normalizeResultDeliveryStateForStorage(m.resultDeliveryState),
      m.lastRunEventId ?? null,
      persistedEvents ? serializeRunEventsForStorage(persistedEvents) : null,
      m.attachments ? JSON.stringify(m.attachments) : null,
      m.commentAttachments ? JSON.stringify(m.commentAttachments) : null,
      m.producedFiles ? JSON.stringify(m.producedFiles) : null,
      m.traceObjectFiles ? JSON.stringify(m.traceObjectFiles) : null,
      m.feedback ? JSON.stringify(m.feedback) : null,
      m.preTurnFileNames ? JSON.stringify(m.preTurnFileNames) : null,
      normalizeMessageSessionModeForStorage(m.sessionMode),
      m.runContext ? JSON.stringify(m.runContext) : null,
      m.taskAnalytics ? JSON.stringify(m.taskAnalytics) : null,
      m.appliedPluginSnapshot ? JSON.stringify(m.appliedPluginSnapshot) : null,
      normalizeForkedIntoForStorage(m.forkedInto),
      normalizeCancelOriginForStorage(m.cancelOrigin),
      m.telemetryFinalized === true ? now : null,
      m.startedAt ?? null,
      m.endedAt ?? null,
      position,
      createdAt,
    );
  }
  seedMessageArtifactRefsIfAbsent(db, String(m.id), m.artifactRefs);
  // Bump conversation activity so the sidebar's recency sort works.
  db.prepare(`UPDATE conversations SET updated_at = ? WHERE id = ?`).run(
    now,
    conversationId,
  );
  const row = db
    .prepare(
      `SELECT id, role, content, agent_id AS agentId, agent_name AS agentName,
              run_id AS runId, run_status AS runStatus,
              result_delivery_state AS resultDeliveryState,
              last_run_event_id AS lastRunEventId,
              events_json AS eventsJson,
              attachments_json AS attachmentsJson,
              comment_attachments_json AS commentAttachmentsJson,
              produced_files_json AS producedFilesJson,
              trace_object_files_json AS traceObjectFilesJson,
              feedback_json AS feedbackJson,
              pre_turn_file_names_json AS preTurnFileNamesJson,
              history_version_id AS historyVersionId,
              session_mode AS sessionMode,
              run_context_json AS runContextJson,
              task_analytics_json AS taskAnalyticsJson,
              applied_plugin_snapshot_json AS appliedPluginSnapshotJson,
              forked_into_json AS forkedIntoJson,
              cancel_origin AS cancelOrigin,
              created_at AS createdAt, started_at AS startedAt, ended_at AS endedAt,
              position
         FROM messages WHERE id = ?`,
    )
    .get(m.id) as DbRow | undefined;
  return row ? normalizeMessage(db, row) : null;
}

export function getMessageTelemetryFinalizationState(db: SqliteDb, messageId: string) {
  const row = db
    .prepare(
      `SELECT telemetry_finalized_at AS telemetryFinalizedAt
         FROM messages
        WHERE id = ?`,
    )
    .get(messageId) as DbRow | undefined;
  if (!row) {
    return {
      exists: false,
      finalizedAt: null,
    };
  }
  return {
    exists: true,
    finalizedAt:
      typeof row.telemetryFinalizedAt === 'number' ? row.telemetryFinalizedAt : null,
  };
}

export function appendMessageStatusEvent(db: SqliteDb, messageId: string, event: DbRow) {
  const label = typeof event?.label === 'string' ? event.label.trim() : '';
  const detail = typeof event?.detail === 'string' ? event.detail.trim() : '';
  if (!label) return null;
  // Status events are written outside the high-volume run stream (for
  // example, routine completion). Fold any crash-left batches first so this
  // update cannot strand or overwrite them.
  finalizeMessageAgentEvents(db, messageId);
  const row = db
    .prepare(`SELECT events_json AS eventsJson FROM messages WHERE id = ?`)
    .get(messageId) as DbRow | undefined;
  if (!row) return null;
  const parsed = parseJsonOrUndef(row.eventsJson);
  const events = Array.isArray(parsed) ? parsed : [];
  const last = events[events.length - 1];
  if (last?.kind === 'status' && last.label === label && (last.detail ?? '') === detail) {
    return events;
  }
  const nextEvent = detail
    ? { kind: 'status', label, detail }
    : { kind: 'status', label };
  const next = [...events, nextEvent];
  db.prepare(`UPDATE messages SET events_json = ? WHERE id = ?`)
    .run(serializeRunEventsForStorage(next), messageId);
  return next;
}

export function compactAdjacentMessageAgentEvents(
  incomingEvents: readonly DbRow[],
): DbRow[] {
  const events: DbRow[] = [];
  let lastNonDeltaJson: string | undefined;
  for (const event of incomingEvents) {
    const kind = typeof event?.kind === 'string' ? event.kind : '';
    const last = events[events.length - 1];
    const isMergeableDelta =
      (kind === 'text' || kind === 'thinking') && typeof event?.text === 'string';
    if (isMergeableDelta && last?.kind === kind && typeof last.text === 'string') {
      events[events.length - 1] = { ...last, text: last.text + event.text };
      lastNonDeltaJson = undefined;
      continue;
    }

    if (isMergeableDelta) {
      events.push(event);
      lastNonDeltaJson = undefined;
      continue;
    }

    // TodoWrite is a state-replacement snapshot, not an activity log. Stream
    // reconnects and whole-message browser snapshots can replay the exact same
    // state thousands of times; those byte-equal adjacent copies carry no UI
    // meaning. Ordinary tool/status/result events remain untouched even when
    // equal, and changed Todo snapshots still survive.
    const comparableSnapshots =
      last?.kind === 'tool_use'
      && kind === 'tool_use'
      && isTodoWriteToolName(last.name)
      && isTodoWriteToolName(event.name)
      && last.id === event.id
      && last.name === event.name;
    if (comparableSnapshots) {
      if (last === event) continue;
      const eventJson = JSON.stringify(event);
      const previousJson = lastNonDeltaJson ?? JSON.stringify(last);
      if (eventJson === previousJson) {
        lastNonDeltaJson = previousJson;
        continue;
      }
      events.push(event);
      lastNonDeltaJson = eventJson;
      continue;
    }
    events.push(event);
    lastNonDeltaJson = undefined;
  }
  return events;
}

function mergeMessageAgentEvents(
  existingEvents: readonly DbRow[],
  incomingEvents: readonly DbRow[],
): DbRow[] {
  const events = compactAdjacentMessageAgentEvents(existingEvents);
  for (const event of incomingEvents) {
    if (!event || typeof event !== 'object') continue;
    const kind = typeof event.kind === 'string' ? event.kind : '';
    if (!kind) continue;
    const last = events[events.length - 1];
    const isMergeableDelta =
      (kind === 'text' || kind === 'thinking') && typeof event.text === 'string';
    if (isMergeableDelta && last?.kind === kind && typeof last.text === 'string') {
      last.text += event.text;
      continue;
    }
    if (!isMergeableDelta && last && JSON.stringify(last) === JSON.stringify(event)) {
      continue;
    }
    events.push(event);
  }
  return events;
}

const messageEventBatchStorageByDb = new WeakMap<SqliteDb, boolean>();

function hasMessageEventBatchStorage(db: SqliteDb): boolean {
  const cached = messageEventBatchStorageByDb.get(db);
  if (cached !== undefined) return cached;
  let exists = false;
  try {
    exists = Boolean(
      db.prepare(
        `SELECT 1
           FROM sqlite_master
          WHERE type = 'table' AND name = 'message_event_batches'`,
      ).get(),
    );
  } catch {
    // A few integration boundaries deliberately expose only the prepared
    // statements they consume. Treat those lightweight DB adapters like a
    // pre-batch schema and preserve the legacy snapshot behavior.
  }
  messageEventBatchStorageByDb.set(db, exists);
  return exists;
}

export function clearMessageAgentEventBatches(db: SqliteDb, messageId: string): void {
  if (!hasMessageEventBatchStorage(db)) return;
  db.prepare(`DELETE FROM message_event_batches WHERE message_id = ?`).run(messageId);
}

function readMessageEventBatches(db: SqliteDb, messageId: string): DbRow[][] {
  if (!hasMessageEventBatchStorage(db)) return [];
  const rows = db.prepare(
    `SELECT events_json AS eventsJson
       FROM message_event_batches
      WHERE message_id = ?
      ORDER BY id ASC`,
  ).all(messageId) as DbRow[];
  return rows.flatMap((batch) => {
    const parsed = parseJsonOrUndef(batch.eventsJson);
    return Array.isArray(parsed) ? [parsed] : [];
  });
}

function readConversationMessageEventBatches(
  db: SqliteDb,
  conversationId: string,
): Map<string, DbRow[][]> {
  if (!hasMessageEventBatchStorage(db)) return new Map();
  const rows = db.prepare(
    `SELECT batch.message_id AS messageId, batch.events_json AS eventsJson
       FROM message_event_batches AS batch
       JOIN messages AS message ON message.id = batch.message_id
      WHERE message.conversation_id = ?
      ORDER BY batch.id ASC`,
  ).all(conversationId) as DbRow[];
  const batches = new Map<string, DbRow[][]>();
  for (const row of rows) {
    const parsed = parseJsonOrUndef(row.eventsJson);
    if (!Array.isArray(parsed)) continue;
    const messageId = String(row.messageId);
    const messageBatches = batches.get(messageId) ?? [];
    messageBatches.push(parsed);
    batches.set(messageId, messageBatches);
  }
  return batches;
}

function materializeMessageAgentEvents(
  db: SqliteDb,
  messageId: string,
  eventsJson: unknown,
  eventBatches?: DbRow[][],
): { events: DbRow[]; batchCount: number; baseEventCount: number; textDelta: string } {
  const parsed = parseJsonOrUndef(eventsJson);
  const baseEvents = Array.isArray(parsed) ? parsed : [];
  let events = compactAdjacentMessageAgentEvents(baseEvents);
  const batches = eventBatches ?? readMessageEventBatches(db, messageId);
  let textDelta = '';
  for (const batch of batches) {
    for (const event of batch) {
      /*
       * The turn-completion marker rides the text stream (that is how the chat
       * client finds the process/conclusion boundary) but must not survive into
       * the message body. `content` is what copy-to-clipboard, exports, title
       * fallbacks and the legacy events-less render path read, and a raw
       * `<od-done key="…"/>` in any of those is a protocol tag on screen — the
       * exact failure `<od-title>` already shipped once.
       */
      /*
       * `<od-next key="…" .../>` (or the legacy paired form) and `<od-focus key="…"/>` are stripped from the live stream before
       * anything is persisted, so this is belt-and-braces: the body is the one
       * surface a future path could reach without passing the stream stripper,
       * and the cost of being wrong there is a protocol tag in an export.
       */
      if (event?.kind === 'text' && typeof event.text === 'string') {
        textDelta += stripArtifactFocusMarkers(stripNextStepMarkers(stripDoneMarkers(event.text)));
      }
    }
    events = mergeMessageAgentEvents(events, batch);
  }
  return {
    events,
    batchCount: batches.length,
    baseEventCount: baseEvents.length,
    textDelta,
  };
}

export function appendMessageAgentEvents(
  db: SqliteDb,
  messageId: string,
  incomingEvents: readonly DbRow[],
): DbRow[] | null {
  if (incomingEvents.length === 0) return null;
  const events = mergeMessageAgentEvents([], incomingEvents);
  if (events.length === 0) return null;
  if (!hasMessageEventBatchStorage(db)) {
    const row = db
      .prepare(`SELECT events_json AS eventsJson FROM messages WHERE id = ?`)
      .get(messageId) as DbRow | undefined;
    if (!row) return null;
    const parsed = parseJsonOrUndef(row.eventsJson);
    const existingEvents = Array.isArray(parsed) ? parsed : [];
    const materializedEvents = mergeMessageAgentEvents(existingEvents, events);
    const textDelta = events
      .filter((event) => event?.kind === 'text' && typeof event.text === 'string')
      .map((event) => event.text)
      .join('');
    db.prepare(
      `UPDATE messages
          SET content = COALESCE(content, '') || ?, events_json = ?
        WHERE id = ?`,
    ).run(textDelta, serializeRunEventsForStorage(materializedEvents), messageId);
    return materializedEvents;
  }
  const inserted = db.prepare(
    `INSERT INTO message_event_batches (message_id, events_json, created_at)
     SELECT ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM messages WHERE id = ?)`,
  ).run(messageId, serializeRunEventsForStorage(events), Date.now(), messageId);
  return inserted.changes > 0 ? events : null;
}

export function finalizeMessageAgentEvents(
  db: SqliteDb,
  messageId: string,
): DbRow[] | null {
  return db.transaction(() => {
    const row = db.prepare(
      `SELECT events_json AS eventsJson FROM messages WHERE id = ?`,
    ).get(messageId) as DbRow | undefined;
    if (!row) return null;
    const materialized = materializeMessageAgentEvents(db, messageId, row.eventsJson);
    if (materialized.batchCount === 0 || !hasMessageEventBatchStorage(db)) {
      return materialized.events;
    }
    db.prepare(
      `UPDATE messages
          SET content = COALESCE(content, '') || ?, events_json = ?
        WHERE id = ?`,
    ).run(materialized.textDelta, serializeRunEventsForStorage(materialized.events), messageId);
    clearMessageAgentEventBatches(db, messageId);
    return materialized.events;
  })();
}

/**
 * Retire the unfinished prose an interrupted attempt left on this message.
 *
 * A turn only gets another attempt because the previous one never terminated,
 * so whatever text the superseded attempt streamed after its last committed
 * boundary was never closed upstream either — and the next attempt writes that
 * passage again. Appending it a second time is how one conclusion ends up in
 * the transcript twice (OPEND-2566): the event stream is append-only and
 * adjacent text is concatenated, so nothing downstream can tell a re-written
 * answer from a longer one.
 *
 * Only the trailing delta run goes. Prose that a tool row already closed is
 * committed in the agent's own session — a resumed attempt continues past it
 * instead of repeating it — so it has to survive, and the last tool row is the
 * boundary the resume itself is anchored on.
 *
 * `content` is corrected by removing exactly the suffix those deltas
 * contributed, and only when it really is that suffix; a row whose body came
 * from somewhere else is left alone rather than rewritten on a guess.
 *
 * Returns how many events were dropped.
 */
export function dropTrailingMessageAgentDeltas(
  db: SqliteDb,
  messageId: string,
): number {
  const events = finalizeMessageAgentEvents(db, messageId);
  if (!events || events.length === 0) return 0;
  // How the attempt ended is bookkeeping, not body: an interrupted attempt
  // signs off with its own `status` rows (the terminal error above all), and
  // they sit AFTER the passage that was cut off. Step over them to reach the
  // prose, then leave them where they are — they are what makes the seam
  // legible once the duplicate is gone.
  let end = events.length;
  while (end > 0 && events[end - 1]?.kind === 'status') end -= 1;
  let cut = end;
  while (cut > 0) {
    const event = events[cut - 1];
    const kind = typeof event?.kind === 'string' ? event.kind : '';
    if ((kind === 'text' || kind === 'thinking') && typeof event?.text === 'string') {
      cut -= 1;
      continue;
    }
    break;
  }
  if (cut === end) return 0;
  const dropped = events.slice(cut, end);
  const kept = [...events.slice(0, cut), ...events.slice(end)];
  const droppedText = dropped
    .filter((event) => event?.kind === 'text' && typeof event.text === 'string')
    .map((event) =>
      stripArtifactFocusMarkers(stripNextStepMarkers(stripDoneMarkers(String(event.text)))),
    )
    .join('');
  const row = db
    .prepare(`SELECT content FROM messages WHERE id = ?`)
    .get(messageId) as DbRow | undefined;
  if (!row) return 0;
  const content = typeof row.content === 'string' ? row.content : '';
  const nextContent =
    droppedText && content.endsWith(droppedText)
      ? content.slice(0, content.length - droppedText.length)
      : content;
  db.prepare(`UPDATE messages SET content = ?, events_json = ? WHERE id = ?`)
    .run(nextContent, serializeRunEventsForStorage(kept), messageId);
  return dropped.length;
}

export function appendMessageAgentEvent(
  db: SqliteDb,
  messageId: string,
  event: DbRow,
): DbRow[] | null {
  return appendMessageAgentEvents(db, messageId, [event]);
}

export function deleteMessage(db: SqliteDb, id: string) {
  db.prepare(`DELETE FROM messages WHERE id = ?`).run(id);
}

// ---------- preview comments ----------

const PREVIEW_COMMENT_STATUSES = new Set([
  'open',
  'attached',
  'applying',
  'needs_review',
  'resolved',
  'failed',
  'verified',
  'reopened',
]);

/**
 * Annotation lifecycle tables. `preview_comment_sends` holds one row per
 * (run, annotation) — written when the run starts, completed when it ends —
 * and `preview_comment_events` the visible history (sent, outcome, verify,
 * reopen, resolve). Owned by `services/annotations/lifecycle.ts`.
 */
export const ANNOTATION_LIFECYCLE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS preview_comment_sends (
    id TEXT PRIMARY KEY,
    comment_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    conversation_id TEXT,
    user_message_id TEXT,
    assistant_message_id TEXT,
    started_by_user_id TEXT,
    started_by_name TEXT,
    line_ref TEXT,
    sent_at INTEGER NOT NULL,
    outcome TEXT,
    outcome_reason TEXT,
    outcome_at INTEGER,
    version_id TEXT,
    base_version_id TEXT,
    related_files_json TEXT,
    page_changed INTEGER,
    page_missing INTEGER,
    FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_preview_comment_sends_comment
    ON preview_comment_sends(comment_id, sent_at DESC);
  CREATE INDEX IF NOT EXISTS idx_preview_comment_sends_run
    ON preview_comment_sends(run_id);
  CREATE INDEX IF NOT EXISTS idx_preview_comment_sends_project_version
    ON preview_comment_sends(project_id, version_id);
  CREATE INDEX IF NOT EXISTS idx_preview_comment_sends_pending
    ON preview_comment_sends(sent_at) WHERE outcome IS NULL;
  CREATE TABLE IF NOT EXISTS preview_comment_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    comment_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT,
    actor_member_id TEXT,
    actor_user_id TEXT,
    actor_name TEXT,
    run_id TEXT,
    version_id TEXT,
    note TEXT,
    at INTEGER NOT NULL,
    FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_preview_comment_events_comment
    ON preview_comment_events(comment_id, at);
  -- The recovery sweep's stale-applying scan (partial: only in-flight rows).
  CREATE INDEX IF NOT EXISTS idx_preview_comments_applying
    ON preview_comments(updated_at) WHERE status = 'applying';
`;

/** F14e K5: the default branch or a Design Loom work line (`od/<id>-<user>/<slug>`); anything else is not a ref. */
export const PREVIEW_COMMENT_REF_RE = /^(main|od\/\d+-[a-z0-9._-]+\/[a-z0-9][a-z0-9-]{0,62})$/u;

export function normalizePreviewCommentRef(value: unknown): string | null {
  return typeof value === 'string' && PREVIEW_COMMENT_REF_RE.test(value) ? value : null;
}

/** An opaque version token the read-only viewer showed; only its shape is checked. */
const PREVIEW_COMMENT_VIEWED_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export function normalizePreviewCommentViewedVersion(value: unknown): string | null {
  return typeof value === 'string' && PREVIEW_COMMENT_VIEWED_VERSION_RE.test(value) ? value : null;
}

/**
 * F14e: `ref` undefined → every line; a string → comments ABOUT that line
 * (`viewed_ref`, else the line the comment was left on); `null` → legacy /
 * default rows (neither set).
 */
export interface ListPreviewCommentsOptions {
  ref?: string | null;
}

function previewCommentRefClause(options: ListPreviewCommentsOptions): { sql: string; params: unknown[] } {
  if (options.ref === undefined) return { sql: '', params: [] };
  return { sql: ' AND COALESCE(viewed_ref, ref) IS ?', params: [options.ref] };
}

export function listPreviewComments(db: SqliteDb, projectId: string, conversationId: string, options: ListPreviewCommentsOptions = {}) {
  const refClause = previewCommentRefClause(options);
  return (db
    .prepare(
      `SELECT id, project_id AS projectId, conversation_id AS conversationId,
              file_path AS filePath, element_id AS elementId, selector, label,
              text, position_json AS positionJson, html_hint AS htmlHint,
              selection_kind AS selectionKind, member_count AS memberCount,
              pod_members_json AS podMembersJson, style_json AS styleJson,
              attachments_json AS attachmentsJson,
              slide_index AS slideIndex,
              anchor_state AS anchorState, anchored_version AS anchoredVersion,
              author_member_id AS authorMemberId, last_good_position_json AS lastGoodPositionJson,
              pin_seq AS pinSeq, sort_key AS sortKey, ref, viewed_ref AS viewedRef, viewed_version AS viewedVersion, kind, suggestion, component_json AS componentJson,
              note, status, created_at AS createdAt, updated_at AS updatedAt
         FROM preview_comments
        WHERE project_id = ? AND conversation_id = ?${refClause.sql}
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(projectId, conversationId, ...refClause.params) as DbRow[])
    .map(normalizePreviewComment);
}

// ---------- GitLab-backed public comments ----------

export interface PublicGitLabCommentRow {
  id: string;
  projectId: string;
  authorUserId: string;
  input: PublicGitLabCommentWriteRequest;
  createdAt: number;
  updatedAt: number;
}

export interface PublicGitLabCommentBinding {
  providerUrl: string;
  gitlabProjectId: number;
}

function normalizePublicGitLabComment(row: DbRow | undefined): PublicGitLabCommentRow | null {
  if (!row) return null;
  const input = parseJsonOrUndef(row.inputJson);
  if (!input || typeof input !== 'object') return null;
  return {
    id: String(row.id),
    projectId: String(row.projectId),
    authorUserId: String(row.authorUserId),
    input: input as PublicGitLabCommentWriteRequest,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

export function listPublicGitLabComments(
  db: SqliteDb,
  projectId: string,
  binding: PublicGitLabCommentBinding,
  limit: number,
): PublicGitLabCommentRow[] {
  return (db.prepare(
    `SELECT id, project_id AS projectId, author_user_id AS authorUserId,
            input_json AS inputJson, created_at AS createdAt, updated_at AS updatedAt
       FROM public_gitlab_comments
      WHERE project_id = ? AND provider_url = ? AND gitlab_project_id = ?
      ORDER BY created_at ASC, rowid ASC
      LIMIT ?`,
  ).all(
    projectId,
    binding.providerUrl,
    binding.gitlabProjectId,
    limit,
  ) as DbRow[])
    .map(normalizePublicGitLabComment)
    .filter((comment): comment is PublicGitLabCommentRow => comment !== null);
}

export function getPublicGitLabComment(
  db: SqliteDb,
  projectId: string,
  commentId: string,
  binding: PublicGitLabCommentBinding,
): PublicGitLabCommentRow | null {
  return normalizePublicGitLabComment(db.prepare(
    `SELECT id, project_id AS projectId, author_user_id AS authorUserId,
            input_json AS inputJson, created_at AS createdAt, updated_at AS updatedAt
       FROM public_gitlab_comments
      WHERE project_id = ? AND id = ? AND provider_url = ? AND gitlab_project_id = ?
      `,
  ).get(
    projectId,
    commentId,
    binding.providerUrl,
    binding.gitlabProjectId,
  ) as DbRow | undefined);
}

export function createPublicGitLabComment(
  db: SqliteDb,
  projectId: string,
  binding: PublicGitLabCommentBinding,
  authorUserId: string,
  input: PublicGitLabCommentWriteRequest,
  limits: { perAuthor: number; total: number },
): PublicGitLabCommentRow | 'author-limit' | 'project-limit' | null {
  return db.transaction(() => {
    const counts = db.prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN author_user_id = ? THEN 1 ELSE 0 END), 0) AS mine
         FROM public_gitlab_comments
        WHERE project_id = ? AND provider_url = ? AND gitlab_project_id = ?`,
    ).get(authorUserId, projectId, binding.providerUrl, binding.gitlabProjectId) as { total?: unknown; mine?: unknown } | undefined;
    if (Number(counts?.total ?? 0) >= limits.total) return 'project-limit' as const;
    if (Number(counts?.mine ?? 0) >= limits.perAuthor) return 'author-limit' as const;
    const id = `public-comment-${randomUUID()}`;
    const now = Date.now();
    db.prepare(
      `INSERT INTO public_gitlab_comments
         (id, project_id, provider_url, gitlab_project_id,
          author_user_id, input_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      projectId,
      binding.providerUrl,
      binding.gitlabProjectId,
      authorUserId,
      JSON.stringify(input),
      now,
      now,
    );
    return getPublicGitLabComment(db, projectId, id, binding);
  })();
}

export function updatePublicGitLabComment(
  db: SqliteDb,
  projectId: string,
  commentId: string,
  binding: PublicGitLabCommentBinding,
  input: PublicGitLabCommentWriteRequest,
): PublicGitLabCommentRow | null {
  const result = db.prepare(
    `UPDATE public_gitlab_comments
        SET input_json = ?, updated_at = ?
      WHERE project_id = ? AND id = ? AND provider_url = ? AND gitlab_project_id = ?
      `,
  ).run(
    JSON.stringify(input),
    Date.now(),
    projectId,
    commentId,
    binding.providerUrl,
    binding.gitlabProjectId,
  );
  return result.changes > 0 ? getPublicGitLabComment(db, projectId, commentId, binding) : null;
}

export function deletePublicGitLabComment(
  db: SqliteDb,
  projectId: string,
  commentId: string,
  binding: PublicGitLabCommentBinding,
): boolean {
  return db.prepare(
    `DELETE FROM public_gitlab_comments
      WHERE project_id = ? AND id = ? AND provider_url = ? AND gitlab_project_id = ?
      `,
  ).run(
    projectId,
    commentId,
    binding.providerUrl,
    binding.gitlabProjectId,
  ).changes > 0;
}

/**
 * Team preview annotations are project resources, not chat transcript rows.
 * Different daemons intentionally use different local conversation ids as the
 * SQLite foreign-key anchor, so shared reads must not filter on that local id.
 */
export function listProjectPreviewComments(db: SqliteDb, projectId: string, options: ListPreviewCommentsOptions = {}) {
  const refClause = previewCommentRefClause(options);
  return (db
    .prepare(
      `SELECT id, project_id AS projectId, conversation_id AS conversationId,
              file_path AS filePath, element_id AS elementId, selector, label,
              text, position_json AS positionJson, html_hint AS htmlHint,
              selection_kind AS selectionKind, member_count AS memberCount,
              pod_members_json AS podMembersJson, style_json AS styleJson,
              attachments_json AS attachmentsJson,
              slide_index AS slideIndex,
              anchor_state AS anchorState, anchored_version AS anchoredVersion,
              author_member_id AS authorMemberId, last_good_position_json AS lastGoodPositionJson,
              pin_seq AS pinSeq, sort_key AS sortKey, ref, viewed_ref AS viewedRef, viewed_version AS viewedVersion, kind, suggestion, component_json AS componentJson,
              note, status, created_at AS createdAt, updated_at AS updatedAt
         FROM preview_comments
        WHERE project_id = ?${refClause.sql}
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(projectId, ...refClause.params) as DbRow[])
    .map(normalizePreviewComment);
}

export interface UpsertPreviewCommentOptions {
  /**
   * True when this project currently syncs comments to the Native Hub (see
   * `shouldSyncProjectComments`), so a genuinely NEW comment's `pin_seq`
   * starts unconfirmed (0) instead of final (1). Ignored on the edit branch —
   * `pin_seq`/`pin_seq_confirmed`/`sort_key` are assigned exactly once, at
   * creation, and never revisited by an edit. Only meaningful together with a
   * later `confirmPreviewCommentPinSeq` call once the cloud push resolves.
   */
  pinPendingCloudConfirm?: boolean;
}

export function upsertPreviewComment(
  db: SqliteDb,
  projectId: string,
  conversationId: string,
  input: DbRow,
  options: UpsertPreviewCommentOptions = {},
) {
  const target = input?.target ?? {};
  const note = typeof input?.note === 'string' ? input.note.trim() : '';
  const attachmentsProvided = Object.prototype.hasOwnProperty.call(input ?? {}, 'attachments');
  const incomingAttachments = normalizePreviewCommentAttachments(input?.attachments);
  const filePath = cleanRequiredString(target.filePath, 'filePath');
  const elementId = cleanRequiredString(target.elementId, 'elementId');
  const selector = cleanRequiredString(target.selector, 'selector');
  const label = cleanRequiredString(target.label, 'label');
  const text = typeof target.text === 'string' ? compactWhitespace(target.text).slice(0, 160) : '';
  const htmlHint = typeof target.htmlHint === 'string' ? compactWhitespace(target.htmlHint).slice(0, 180) : '';
  const position = normalizePosition(target.position);
  const selectionKind = target.selectionKind === 'pod' ? 'pod' : 'element';
  const podMembers = selectionKind === 'pod' ? normalizePodMembers(target.podMembers) : [];
  const style = normalizeAnnotationStyle(target.style);
  const memberCount = selectionKind === 'pod'
    ? (podMembers.length > 0
        ? podMembers.length
        : Number.isFinite(target.memberCount)
          ? Math.max(0, Math.round(target.memberCount))
          : 0)
    : 0;
  const slideIndex = Number.isFinite(target.slideIndex) ? Math.max(0, Math.round(target.slideIndex)) : null;
  const slideKey = slideIndex ?? -1;
  // Team collaboration creation metadata. anchor_state / last_good_position stay null at
  // creation — the drift ladder resolves and writes them back (updatePreviewCommentAnchor).
  const anchoredVersion = Number.isFinite(target.anchoredVersion)
    ? Math.max(0, Math.round(target.anchoredVersion))
    : null;
  const authorMemberId =
    typeof input?.authorMemberId === 'string' && input.authorMemberId.trim()
      ? input.authorMemberId.trim()
      : null;
  // F14e K5: the route resolves `ref` (body or current line) before the upsert;
  // an edit without `ref` keeps the stored line (COALESCE below).
  const refProvided = Object.prototype.hasOwnProperty.call(input ?? {}, 'ref');
  const ref = refProvided ? normalizePreviewCommentRef(input.ref) : null;
  // What the author was looking at; written once on create, never by an edit.
  const viewedRef = normalizePreviewCommentRef(input?.viewedRef);
  const viewedVersion = normalizePreviewCommentViewedVersion(input?.viewedVersion);
  // Review kind: absent on a legacy client → stored NULL (read as `change`);
  // an edit without `kind` keeps the stored one (COALESCE below).
  const kindProvided = typeof input?.kind === 'string';
  const kind = kindProvided ? normalizePreviewCommentKindValue(input.kind) : null;
  const suggestion = typeof input?.suggestion === 'string' && input.suggestion.trim()
    ? input.suggestion.trim().slice(0, 4000)
    : null;
  const component = normalizePreviewCommentComponent(target.component);
  const requestedId =
    typeof input?.id === 'string' && input.id.trim()
      ? input.id.trim()
      : null;
  const now = Date.now();
  const existing = requestedId
    ? db
        .prepare(
          `SELECT id, created_at AS createdAt, attachments_json AS attachmentsJson
             FROM preview_comments
            WHERE id = ? AND project_id = ? AND conversation_id = ?`,
        )
        .get(requestedId, projectId, conversationId) as DbRow | undefined
    : undefined;
  const id = existing?.id ?? requestedId ?? randomCommentId();
  const createdAt = existing?.createdAt ?? now;
  const existingAttachments = normalizePreviewCommentAttachments(parseJsonOrUndef(existing?.attachmentsJson));
  const attachments = attachmentsProvided ? incomingAttachments : existingAttachments;
  // A comment must carry either a note or at least one image attachment.
  if (!note && attachments.length === 0) throw new Error('comment note required');
  // pin_seq / pin_seq_confirmed / sort_key are assigned exactly once, on the
  // INSERT branch, and are absent from the ON CONFLICT SET clause below so an
  // edit (existing !== undefined) never rewrites them — see
  // recvq5BVsolIxi / UpsertPreviewCommentOptions above. Computed against THIS
  // db file only: safe as the initial guess even when a sibling device
  // concurrently computes the same number for its own new comment, because a
  // team-shared project's pin_seq_confirmed=0 row gets reconciled to the
  // native-hub's globally-serialized seq by confirmPreviewCommentPinSeq
  // once its push resolves (never by recomputing locally again).
  let pinSeq: number | null = null;
  let sortKey: number | null = null;
  let pinSeqConfirmed = 1;
  if (!existing) {
    const pinScope = db
      .prepare(
        `SELECT COALESCE(MAX(pin_seq), 0) AS maxPinSeq
           FROM preview_comments
          WHERE project_id = ? AND file_path = ?`,
      )
      .get(projectId, filePath) as DbRow;
    pinSeq = Number(pinScope?.maxPinSeq ?? 0) + 1;
    const sortScope = db
      .prepare(
        `SELECT COALESCE(MAX(sort_key), 0) AS maxSortKey
           FROM preview_comments
          WHERE project_id = ? AND file_path = ?`,
      )
      .get(projectId, filePath) as DbRow;
    sortKey = Number(sortScope?.maxSortKey ?? 0) + 1;
    pinSeqConfirmed = options.pinPendingCloudConfirm ? 0 : 1;
  }
  db.prepare(
    `INSERT INTO preview_comments
       (id, project_id, conversation_id, file_path, element_id, selector, label,
        text, position_json, html_hint, selection_kind, member_count, pod_members_json,
        style_json, attachments_json, slide_index, slide_key, note, status, created_at, updated_at,
        anchored_version, author_member_id, pin_seq, pin_seq_confirmed, sort_key, ref, kind, suggestion,
        viewed_ref, viewed_version, component_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       selector = excluded.selector,
       label = excluded.label,
       text = excluded.text,
       position_json = excluded.position_json,
       html_hint = excluded.html_hint,
       selection_kind = excluded.selection_kind,
       member_count = excluded.member_count,
       pod_members_json = excluded.pod_members_json,
       style_json = excluded.style_json,
       attachments_json = excluded.attachments_json,
       slide_index = excluded.slide_index,
       note = excluded.note,
       status = 'open',
       anchored_version = excluded.anchored_version,
       author_member_id = excluded.author_member_id,
       ref = CASE WHEN ? THEN excluded.ref ELSE preview_comments.ref END,
       kind = COALESCE(excluded.kind, preview_comments.kind),
       suggestion = CASE WHEN ? THEN excluded.suggestion ELSE preview_comments.suggestion END,
       component_json = COALESCE(excluded.component_json, preview_comments.component_json),
       updated_at = excluded.updated_at
     WHERE preview_comments.project_id = excluded.project_id
       AND preview_comments.conversation_id = excluded.conversation_id`,
  ).run(
    id,
    projectId,
    conversationId,
    filePath,
    elementId,
    selector,
    label,
    text,
    JSON.stringify(position),
    htmlHint,
    selectionKind,
    selectionKind === 'pod' ? memberCount : null,
    selectionKind === 'pod' ? JSON.stringify(podMembers) : null,
    style ? JSON.stringify(style) : null,
    attachments.length > 0 ? JSON.stringify(attachments) : null,
    slideIndex,
    slideKey,
    note,
    'open',
    createdAt,
    now,
    anchoredVersion,
    authorMemberId,
    pinSeq,
    pinSeqConfirmed,
    sortKey,
    ref,
    kind,
    suggestion,
    viewedRef,
    viewedVersion,
    component ? JSON.stringify(component) : null,
    refProvided ? 1 : 0,
    kindProvided ? 1 : 0,
  );
  return getPreviewComment(db, projectId, conversationId, id);
}

/**
 * Reconcile a comment's provisional `pin_seq` to the native-hub's
 * confirmed, globally-serialized push `seq` — the step that closes the
 * cross-device race: two daemons that each computed the same local
 * `MAX(pin_seq)+1` for a comment created in the same ~5s poll window
 * converge to distinct numbers once their own push resolves, because the
 * guard below only ever applies ONCE per comment (idempotent — a later edit's
 * push resolving after the create's is a harmless no-op here). Returns false
 * when the row was already confirmed (nothing to do) or does not exist.
 */
export function confirmPreviewCommentPinSeq(
  db: SqliteDb,
  projectId: string,
  id: string,
  seq: number,
): boolean {
  if (!Number.isFinite(seq)) return false;
  const result = db
    .prepare(
      `UPDATE preview_comments
          SET pin_seq = ?, pin_seq_confirmed = 1
        WHERE id = ? AND project_id = ? AND pin_seq_confirmed = 0`,
    )
    .run(Math.round(seq), id, projectId);
  return result.changes > 0;
}

/**
 * Persist the dragged comment's new sidebar position (Phase 2 of
 * recvq5BVsolIxi). The client computes `sortKey` itself (a midpoint between
 * the dragged item's new neighbors) — this is a single-row write, never a
 * table-wide renumber, and never touches `pin_seq`.
 */
export function reorderPreviewComment(
  db: SqliteDb,
  projectId: string,
  conversationId: string,
  id: string,
  sortKey: number,
) {
  db.prepare(
    `UPDATE preview_comments
        SET sort_key = ?
      WHERE id = ? AND project_id = ? AND conversation_id = ?`,
  ).run(sortKey, id, projectId, conversationId);
  return getPreviewComment(db, projectId, conversationId, id);
}

export function updatePreviewCommentStatus(db: SqliteDb, projectId: string, conversationId: string, id: string, status: string) {
  if (!PREVIEW_COMMENT_STATUSES.has(status)) throw new Error('invalid comment status');
  const now = Date.now();
  db.prepare(
    `UPDATE preview_comments
        SET status = ?, updated_at = ?
      WHERE id = ? AND project_id = ? AND conversation_id = ?`,
  ).run(status, now, id, projectId, conversationId);
  return getPreviewComment(db, projectId, conversationId, id);
}

/**
 * Team collaboration drift-ladder write-back: persist how a comment resolved this render.
 * `lastGoodPosition`/`anchoredVersion` are COALESCEd so a `lost` resolve (which omits
 * them) keeps the last known-good values instead of wiping them. Does not bump
 * `updated_at` — anchor resolution is a derived read, not a content edit.
 */
export function updatePreviewCommentAnchor(
  db: SqliteDb,
  projectId: string,
  conversationId: string,
  id: string,
  input: DbRow,
) {
  const anchorState = typeof input?.anchorState === 'string' ? input.anchorState : null;
  const lastGoodPosition = input?.lastGoodPosition ? normalizePosition(input.lastGoodPosition) : null;
  const anchoredVersion = Number.isFinite(input?.anchoredVersion)
    ? Math.max(0, Math.round(input.anchoredVersion))
    : null;
  db.prepare(
    `UPDATE preview_comments
        SET anchor_state = ?,
            last_good_position_json = COALESCE(?, last_good_position_json),
            anchored_version = COALESCE(?, anchored_version)
      WHERE id = ? AND project_id = ? AND conversation_id = ?`,
  ).run(
    anchorState,
    lastGoodPosition ? JSON.stringify(lastGoodPosition) : null,
    anchoredVersion,
    id,
    projectId,
    conversationId,
  );
  return getPreviewComment(db, projectId, conversationId, id);
}

export function deletePreviewComment(db: SqliteDb, projectId: string, conversationId: string, id: string) {
  const result = db
    .prepare(
      `DELETE FROM preview_comments
        WHERE id = ? AND project_id = ? AND conversation_id = ?`,
    )
    .run(id, projectId, conversationId);
  if (result.changes > 0) {
    // The annotation's lifecycle rows go with it (no FK to preview_comments).
    db.prepare(`DELETE FROM preview_comment_sends WHERE comment_id = ? AND project_id = ?`).run(id, projectId);
    db.prepare(`DELETE FROM preview_comment_events WHERE comment_id = ? AND project_id = ?`).run(id, projectId);
  }
  return result.changes > 0;
}

/** Return the most-recently updated local conversation for a project. */
export function getLatestConversationIdForProject(
  db: SqliteDb,
  projectId: string,
  excludeConversationId: string | null = null,
): string | null {
  const row = db
    .prepare(
      `SELECT id FROM conversations
        WHERE project_id = ?
          AND id NOT LIKE ?
          AND (? IS NULL OR id != ?)
        ORDER BY updated_at DESC, rowid DESC
        LIMIT 1`,
    )
    .get(
      projectId,
      `${PROJECT_COMMENT_ANCHOR_PREFIX}%`,
      excludeConversationId,
      excludeConversationId,
    ) as DbRow | undefined;
  return row && typeof row.id === 'string' ? row.id : null;
}

const PROJECT_COMMENT_ANCHOR_PREFIX = 'comment-anchor-';

export function isProjectCommentAnchorConversationId(
  conversationId: string,
): boolean {
  return conversationId.startsWith(PROJECT_COMMENT_ANCHOR_PREFIX);
}

/**
 * Return the daemon-local conversation reserved for Team preview comments.
 *
 * Synced comments are project resources, while conversation ids are private to
 * each daemon. A dedicated empty conversation gives those rows a stable FK that
 * does not follow whichever chat happened to be updated most recently.
 */
export function getProjectCommentAnchorConversationId(
  db: SqliteDb,
  projectId: string,
  excludeConversationId: string | null = null,
): string | null {
  const row = db
    .prepare(
      `SELECT id FROM conversations
        WHERE project_id = ?
          AND id LIKE ?
          AND (? IS NULL OR id != ?)
        ORDER BY created_at ASC, rowid ASC
        LIMIT 1`,
    )
    .get(
      projectId,
      `${PROJECT_COMMENT_ANCHOR_PREFIX}%`,
      excludeConversationId,
      excludeConversationId,
    ) as DbRow | undefined;
  return row && typeof row.id === 'string' ? row.id : null;
}

/**
 * Ensure a Team project has one dedicated LOCAL conversation row that preview
 * comments can use as their stable foreign-key anchor.
 *
 * Conversation ids and chat transcripts are daemon-local; Team project
 * materialization deliberately does not copy the owner's private conversations
 * or messages. A member mirror can therefore have zero conversations even
 * after every shared file is present. Preview comments still need a local
 * conversation FK, so the materializer creates one empty reserved thread exactly
 * once. Ordinary chat conversations never become comment anchors.
 */
export function ensureProjectCommentAnchorConversation(
  db: SqliteDb,
  projectId: string,
  now = Date.now(),
  excludeConversationId: string | null = null,
): { conversationId: string; created: boolean } | null {
  const existing = getProjectCommentAnchorConversationId(
    db,
    projectId,
    excludeConversationId,
  );
  if (existing) return { conversationId: existing, created: false };
  if (!getProject(db, projectId)) return null;

  const conversationId = `${PROJECT_COMMENT_ANCHOR_PREFIX}${randomUUID()}`;
  insertConversation(db, {
    id: conversationId,
    projectId,
    title: null,
    sessionMode: 'design',
    createdAt: now,
    updatedAt: now,
  });
  return { conversationId, created: true };
}

/**
 * Ensure a normal daemon-local conversation exists for UI/comment HTTP
 * routing. The internal comment anchor is deliberately excluded: it must never
 * become the user's active chat, but a read-only Team mirror with no private
 * chat still needs one routable conversation to create and read comments.
 */
export function ensureProjectCommentRoutingConversation(
  db: SqliteDb,
  projectId: string,
  now = Date.now(),
  excludeConversationId: string | null = null,
): { conversationId: string; created: boolean } | null {
  const existing = getLatestConversationIdForProject(
    db,
    projectId,
    excludeConversationId,
  );
  if (existing) return { conversationId: existing, created: false };
  if (!getProject(db, projectId)) return null;

  const conversationId = `conversation-${randomUUID()}`;
  insertConversation(db, {
    id: conversationId,
    projectId,
    title: null,
    sessionMode: 'design',
    createdAt: now,
    updatedAt: now,
  });
  return { conversationId, created: true };
}

export function ensureTeamProjectCommentConversations(
  db: SqliteDb,
  projectId: string,
  now = Date.now(),
  excludeConversationId: string | null = null,
): { anchorCreated: boolean; routingCreated: boolean } {
  return {
    anchorCreated:
      ensureProjectCommentAnchorConversation(
        db,
        projectId,
        now,
        excludeConversationId,
      )?.created === true,
    routingCreated:
      ensureProjectCommentRoutingConversation(
        db,
        projectId,
        now,
        excludeConversationId,
      )?.created === true,
  };
}

/**
 * Repair the comment-anchor invariant for historical active Team projects.
 *
 * Older databases can contain Team bindings created before pulled mirrors and
 * Team shares seeded a local conversation. Comments are project-scoped in the
 * collaboration protocol but still need a daemon-local conversation FK. Run
 * this once at startup instead of mutating the database from a comments GET.
 * Personal and deleted bindings intentionally keep their existing behavior.
 */
export function repairTeamProjectCommentAnchorConversations(
  db: SqliteDb,
  now = Date.now(),
): { checked: number; created: number } {
  const rows = db
    .prepare(
      `SELECT project_id AS projectId
         FROM workspace_projects
        WHERE visibility = 'team'
          AND resource_state != 'deleted'`,
    )
    .all() as Array<{ projectId: string }>;

  let created = 0;
  const repair = db.transaction(() => {
    for (const row of rows) {
      if (ensureTeamProjectCommentConversations(db, row.projectId, now).anchorCreated) {
        created += 1;
      }
    }
  });
  repair();
  return { checked: rows.length, created };
}

/**
 * Delete one validated project conversation while preserving Team comments.
 * A dedicated anchor is established and attached comments are moved to it
 * before the conversation delete can trigger its FK cascade. The whole repair
 * and delete is one SQLite transaction. Personal projects retain the existing
 * cascade-delete behavior.
 */
export function deleteConversationAndRepairTeamCommentAnchor(
  db: SqliteDb,
  projectId: string,
  conversationId: string,
  now = Date.now(),
): { anchorCreated: boolean } {
  let anchorCreated = false;
  const remove = db.transaction(() => {
    const binding = getWorkspaceProjectByProjectId(db, projectId);
    if (binding?.visibility === 'team' && binding.resourceState !== 'deleted') {
      const repaired = ensureTeamProjectCommentConversations(
        db,
        projectId,
        now,
        conversationId,
      );
      anchorCreated = repaired.anchorCreated;
      const anchorConversationId = getProjectCommentAnchorConversationId(
        db,
        projectId,
        conversationId,
      );
      if (anchorConversationId) {
        db.prepare(
          `UPDATE preview_comments
              SET conversation_id = ?
            WHERE project_id = ? AND conversation_id = ?`,
        ).run(anchorConversationId, projectId, conversationId);
      }
    }
    deleteConversation(db, conversationId);
  });
  remove();
  return { anchorCreated };
}

/**
 * Delete a synced comment by its global id (the author daemon's own id). Used to
 * apply an inbound tombstone. Scoped by project so a stray id can't reach across
 * projects. Returns true when a row was removed.
 */
export function deleteSyncedPreviewComment(
  db: SqliteDb,
  projectId: string,
  id: string,
): boolean {
  const result = db
    .prepare(`DELETE FROM preview_comments WHERE id = ? AND project_id = ?`)
    .run(id, projectId);
  return result.changes > 0;
}

/**
 * Merge one native-hub comment into local `preview_comments`. The cloud
 * comment's id is used verbatim as the local id (it is the author daemon's own
 * id — a global dedup key), so a comment's whole lifecycle keys off that id:
 *
 * - Tombstone (`deleted: true`): delete the local row by id. Delete wins
 *   unconditionally (it does not compare `updatedAt`).
 * - Create/edit: UPSERT by id. A brand-new id inserts; an existing id updates
 *   IN PLACE only when the incoming `updatedAt` is strictly newer
 *   (last-writer-wins), so a re-pull of an unchanged comment is a no-op and a
 *   stale edit never overwrites a fresher local one. Comments are keyed by id,
 *   so multiple notes on the same element coexist, including from the same
 *   member.
 *
 * `conversationId` is the LOCAL project comment anchor (see
 * getProjectCommentAnchorConversationId);
 * the cloud comment's own conversationId is not a valid FK here. It is only used
 * when inserting a new row — an in-place update keeps the row's existing
 * conversation. Returns true when local state changed (insert, update, or delete).
 */
export function mergeSyncedPreviewComment(
  db: SqliteDb,
  projectId: string,
  conversationId: string,
  comment: NativeHubComment,
): boolean {
  if (comment.deleted) {
    return deleteSyncedPreviewComment(db, projectId, comment.id);
  }
  const now = Date.now();
  const slideIndex = Number.isFinite(comment.slideIndex)
    ? Math.max(0, Math.round(comment.slideIndex as number))
    : null;
  const slideKey = slideIndex ?? -1;
  const selectionKind = comment.selectionKind === 'pod' ? 'pod' : 'element';
  const podMembers = selectionKind === 'pod' && Array.isArray(comment.podMembers)
    ? comment.podMembers
    : null;
  const memberCount = selectionKind === 'pod'
    ? (podMembers?.length ?? (Number.isFinite(comment.memberCount) ? comment.memberCount : 0))
    : null;
  const status = PREVIEW_COMMENT_STATUSES.has(comment.status) ? comment.status : 'open';
  const attachments = Array.isArray(comment.attachments) && comment.attachments.length > 0
    ? comment.attachments
    : null;
  const anchorState = typeof comment.anchorState === 'string' ? comment.anchorState : null;
  const anchoredVersion = Number.isFinite(comment.anchoredVersion)
    ? Math.max(0, Math.round(comment.anchoredVersion as number))
    : null;
  // F14e K5: a wire `ref` moves the line; a wire without one keeps the stored line.
  const refProvided = typeof comment.ref === 'string';
  const ref = refProvided ? normalizePreviewCommentRef(comment.ref) : null;
  const viewedRef = normalizePreviewCommentRef(comment.viewedRef);
  const viewedVersion = normalizePreviewCommentViewedVersion(comment.viewedVersion);
  const syncedComponent = normalizePreviewCommentComponent((comment as { component?: unknown }).component);
  const updatedAt = Number.isFinite(comment.updatedAt) ? (comment.updatedAt as number) : now;
  const existing = db
    .prepare(`SELECT updated_at AS updatedAt FROM preview_comments WHERE id = ? AND project_id = ?`)
    .get(comment.id, projectId) as DbRow | undefined;
  if (existing) {
    // Last-writer-wins: only apply a strictly-newer edit. Keeps the existing
    // row's conversation/created_at/author identity; refreshes mutable content,
    // status, and drift-ladder anchor state.
    if (updatedAt <= Number(existing.updatedAt ?? 0)) return false;
    db.prepare(
      `UPDATE preview_comments SET
         selector = ?, label = ?, text = ?, position_json = ?, html_hint = ?,
         selection_kind = ?, member_count = ?, pod_members_json = ?, style_json = ?,
         attachments_json = ?, slide_index = ?, slide_key = ?, note = ?, status = ?,
         anchor_state = ?, anchored_version = ?, last_good_position_json = ?, updated_at = ?,
         ref = CASE WHEN ? THEN ? ELSE ref END,
         viewed_ref = COALESCE(?, viewed_ref), viewed_version = COALESCE(?, viewed_version),
         component_json = COALESCE(?, component_json)
       WHERE id = ? AND project_id = ?`,
    ).run(
      comment.selector,
      comment.label,
      typeof comment.text === 'string' ? comment.text : '',
      JSON.stringify(comment.position ?? { x: 0, y: 0, width: 0, height: 0 }),
      typeof comment.htmlHint === 'string' ? comment.htmlHint : '',
      selectionKind,
      memberCount,
      podMembers ? JSON.stringify(podMembers) : null,
      comment.style ? JSON.stringify(comment.style) : null,
      attachments ? JSON.stringify(attachments) : null,
      slideIndex,
      slideKey,
      typeof comment.note === 'string' ? comment.note : '',
      status,
      anchorState,
      anchoredVersion,
      comment.lastGoodPosition ? JSON.stringify(comment.lastGoodPosition) : null,
      updatedAt,
      refProvided ? 1 : 0,
      ref,
      viewedRef,
      viewedVersion,
      syncedComponent ? JSON.stringify(syncedComponent) : null,
      comment.id,
      projectId,
    );
    return true;
  }
  // New comment. INSERT OR IGNORE guards against a rare id collision without
  // throwing.
  //
  // pin_seq is taken straight from the wire's `seq` — the native-hub's own
  // globally-serialized push sequence for this project (see
  // NativeHubComment.seq) — rather than recomputed as a local MAX+1. That
  // is what makes a comment PULLED from a peer land on the exact same number
  // the peer's own device converged to via confirmPreviewCommentPinSeq: both
  // sides end up keyed off the one authoritative cloud value, never off a
  // second independent local count. Already confirmed (pin_seq_confirmed=1)
  // since the cloud is the source of truth here, not a local guess awaiting
  // reconciliation. Falls back to a local MAX+1 only for a comment that
  // somehow carries no real seq (e.g. an older relay build) so the row still
  // gets a usable number instead of a permanent NULL.
  const createdAt = Number.isFinite(comment.createdAt) ? comment.createdAt : now;
  const hasWireSeq = Number.isFinite(comment.seq) && comment.seq > 0;
  let pinSeq = hasWireSeq ? Math.round(comment.seq) : null;
  if (!hasWireSeq) {
    const pinScope = db
      .prepare(
        `SELECT COALESCE(MAX(pin_seq), 0) AS maxPinSeq
           FROM preview_comments
          WHERE project_id = ? AND file_path = ?`,
      )
      .get(projectId, comment.filePath) as DbRow;
    pinSeq = Number(pinScope?.maxPinSeq ?? 0) + 1;
  }
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO preview_comments
         (id, project_id, conversation_id, file_path, element_id, selector, label,
          text, position_json, html_hint, selection_kind, member_count, pod_members_json,
          style_json, attachments_json, slide_index, slide_key, note, status, created_at, updated_at,
          anchor_state, anchored_version, author_member_id, last_good_position_json,
          pin_seq, pin_seq_confirmed, sort_key, ref, viewed_ref, viewed_version, component_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      comment.id,
      projectId,
      conversationId,
      comment.filePath,
      comment.elementId,
      comment.selector,
      comment.label,
      typeof comment.text === 'string' ? comment.text : '',
      JSON.stringify(comment.position ?? { x: 0, y: 0, width: 0, height: 0 }),
      typeof comment.htmlHint === 'string' ? comment.htmlHint : '',
      selectionKind,
      memberCount,
      podMembers ? JSON.stringify(podMembers) : null,
      comment.style ? JSON.stringify(comment.style) : null,
      attachments ? JSON.stringify(attachments) : null,
      slideIndex,
      slideKey,
      typeof comment.note === 'string' ? comment.note : '',
      status,
      createdAt,
      updatedAt,
      anchorState,
      anchoredVersion,
      typeof comment.memberId === 'string' ? comment.memberId : null,
      comment.lastGoodPosition ? JSON.stringify(comment.lastGoodPosition) : null,
      pinSeq,
      1,
      createdAt,
      ref,
      viewedRef,
      viewedVersion,
      syncedComponent ? JSON.stringify(syncedComponent) : null,
    );
  return result.changes > 0;
}

export function getPreviewComment(db: SqliteDb, projectId: string, conversationId: string, id: string) {
  const row = db
    .prepare(
      `SELECT id, project_id AS projectId, conversation_id AS conversationId,
              file_path AS filePath, element_id AS elementId, selector, label,
              text, position_json AS positionJson, html_hint AS htmlHint,
              selection_kind AS selectionKind, member_count AS memberCount,
              pod_members_json AS podMembersJson, style_json AS styleJson,
              attachments_json AS attachmentsJson,
              slide_index AS slideIndex,
              anchor_state AS anchorState, anchored_version AS anchoredVersion,
              author_member_id AS authorMemberId, last_good_position_json AS lastGoodPositionJson,
              pin_seq AS pinSeq, sort_key AS sortKey, ref, viewed_ref AS viewedRef, viewed_version AS viewedVersion, kind, suggestion, component_json AS componentJson,
              note, status, created_at AS createdAt, updated_at AS updatedAt
         FROM preview_comments
        WHERE id = ? AND project_id = ? AND conversation_id = ?`,
    )
    .get(id, projectId, conversationId) as DbRow | undefined;
  return row ? normalizePreviewComment(row) : null;
}

/** Resolve a Team annotation independently from its daemon-local FK anchor. */
export function getProjectPreviewComment(db: SqliteDb, projectId: string, id: string) {
  const row = db
    .prepare(
      `SELECT id, project_id AS projectId, conversation_id AS conversationId,
              file_path AS filePath, element_id AS elementId, selector, label,
              text, position_json AS positionJson, html_hint AS htmlHint,
              selection_kind AS selectionKind, member_count AS memberCount,
              pod_members_json AS podMembersJson, style_json AS styleJson,
              attachments_json AS attachmentsJson,
              slide_index AS slideIndex,
              anchor_state AS anchorState, anchored_version AS anchoredVersion,
              author_member_id AS authorMemberId, last_good_position_json AS lastGoodPositionJson,
              pin_seq AS pinSeq, sort_key AS sortKey, ref, viewed_ref AS viewedRef, viewed_version AS viewedVersion, kind, suggestion, component_json AS componentJson,
              note, status, created_at AS createdAt, updated_at AS updatedAt
         FROM preview_comments
        WHERE id = ? AND project_id = ?`,
    )
    .get(id, projectId) as DbRow | undefined;
  return row ? normalizePreviewComment(row) : null;
}

function normalizePreviewComment(row: DbRow) {
  const podMembers = parseJsonOrUndef(row.podMembersJson);
  const normalizedPodMembers = Array.isArray(podMembers) ? podMembers : undefined;
  return {
    id: row.id,
    projectId: row.projectId,
    conversationId: row.conversationId,
    filePath: row.filePath,
    elementId: row.elementId,
    selector: row.selector,
    label: row.label,
    text: row.text,
    position: parseJsonOrUndef(row.positionJson) ?? { x: 0, y: 0, width: 0, height: 0 },
    htmlHint: row.htmlHint,
    style: normalizeAnnotationStyle(parseJsonOrUndef(row.styleJson)),
    selectionKind: row.selectionKind === 'pod' ? 'pod' : 'element',
    memberCount:
      normalizedPodMembers && normalizedPodMembers.length > 0
        ? normalizedPodMembers.length
        : Number.isFinite(row.memberCount)
          ? row.memberCount
          : undefined,
    podMembers: normalizedPodMembers,
    slideIndex: Number.isFinite(row.slideIndex) ? row.slideIndex : undefined,
    note: row.note,
    attachments: normalizePreviewCommentAttachments(parseJsonOrUndef(row.attachmentsJson)),
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    anchorState: typeof row.anchorState === 'string' ? row.anchorState : undefined,
    anchoredVersion: Number.isFinite(row.anchoredVersion) ? row.anchoredVersion : undefined,
    authorMemberId: typeof row.authorMemberId === 'string' ? row.authorMemberId : undefined,
    lastGoodPosition: parseJsonOrUndef(row.lastGoodPositionJson),
    pinSeq: Number.isFinite(row.pinSeq) ? row.pinSeq : undefined,
    sortKey: Number.isFinite(row.sortKey) ? row.sortKey : undefined,
    // F14e: absent (not null) when the row has no line, so pre-F14e readers see identical objects.
    ...(typeof row.ref === 'string' ? { ref: row.ref } : {}),
    ...(typeof row.viewedRef === 'string' ? { viewedRef: row.viewedRef } : {}),
    ...(typeof row.viewedVersion === 'string' ? { viewedVersion: row.viewedVersion } : {}),
    ...(typeof row.kind === 'string' ? { kind: normalizePreviewCommentKindValue(row.kind) } : {}),
    ...(typeof row.suggestion === 'string' && row.suggestion ? { suggestion: row.suggestion } : {}),
    ...(() => {
      const component = normalizePreviewCommentComponent(parseJsonOrUndef(row.componentJson));
      return component ? { component } : {};
    })(),
  };
}

/** `{ lib, name }` plus optional designer-facing names; anything else is "no component". */
function normalizePreviewCommentComponent(
  value: unknown,
): { lib: string; name: string; displayName?: string; libDisplayName?: string } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const lib = typeof record.lib === 'string' ? record.lib.trim().slice(0, 120) : '';
  const name = typeof record.name === 'string' ? record.name.trim().slice(0, 120) : '';
  if (!lib || !name) return null;
  const displayName = typeof record.displayName === 'string' && record.displayName.trim() ? record.displayName.trim().slice(0, 160) : undefined;
  const libDisplayName = typeof record.libDisplayName === 'string' && record.libDisplayName.trim() ? record.libDisplayName.trim().slice(0, 160) : undefined;
  return {
    lib,
    name,
    ...(displayName ? { displayName } : {}),
    ...(libDisplayName ? { libDisplayName } : {}),
  };
}

function normalizePreviewCommentKindValue(value: unknown): 'question' | 'change' | 'delete' | 'replace' {
  return value === 'question' || value === 'delete' || value === 'replace' ? value : 'change';
}

function normalizePreviewCommentAttachments(input: unknown) {
  if (!Array.isArray(input)) return [];
  return input
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const path = typeof (item as DbRow).path === 'string' ? (item as DbRow).path.trim() : '';
      if (!path) return null;
      const rawName = typeof (item as DbRow).name === 'string' ? (item as DbRow).name.trim() : '';
      return { path, name: rawName || path.split('/').pop() || path };
    })
    .filter(Boolean)
    .slice(0, 20);
}

function cleanRequiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} required`);
  return value.trim();
}

function normalizePodMembers(input: unknown) {
  if (!Array.isArray(input)) return [];
  return input
    .map((member) => {
      if (!member || typeof member !== 'object') return null;
      const elementId = cleanRequiredString(member.elementId, 'podMember.elementId');
      const selector = cleanRequiredString(member.selector, 'podMember.selector');
      const label = cleanRequiredString(member.label, 'podMember.label');
      return {
        elementId,
        selector,
        label,
        text:
          typeof member.text === 'string'
            ? compactWhitespace(member.text).slice(0, 160)
            : '',
        position: normalizePosition(member.position),
        htmlHint:
          typeof member.htmlHint === 'string'
            ? compactWhitespace(member.htmlHint).slice(0, 180)
            : '',
        style: normalizeAnnotationStyle(member.style),
      };
    })
    .filter(Boolean);
}

function normalizeAnnotationStyle(input: unknown) {
  if (!input || typeof input !== 'object') return undefined;
  const raw = input as DbRow;
  const style: DbRow = {};
  for (const key of ANNOTATION_STYLE_KEYS) {
    const value = raw[key];
    if (typeof value !== 'string') continue;
    const trimmed = compactWhitespace(value);
    if (trimmed) style[key] = trimmed.slice(0, 120);
  }
  return Object.keys(style).length > 0 ? style : undefined;
}

const ANNOTATION_STYLE_KEYS = [
  'color',
  'backgroundColor',
  'fontSize',
  'fontWeight',
  'lineHeight',
  'textAlign',
  'fontFamily',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderRadius',
] as const;

function compactWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function normalizePosition(input: unknown) {
  const value: DbRow = input && typeof input === 'object' ? input as DbRow : {};
  return {
    x: finiteNumber(value.x),
    y: finiteNumber(value.y),
    width: finiteNumber(value.width),
    height: finiteNumber(value.height),
  };
}

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 0;
}

function randomCommentId(): string {
  return `cmt_${randomUUID().slice(0, 8)}`;
}

const LEGACY_MESSAGE_EVENT_COMPACTION_MIN_CHARS = 256 * 1024;
const MESSAGE_EVENT_MAINTENANCE_QUEUE_LIMIT = 1;

type MessageEventMaintenanceJob =
  | {
      kind: 'compact_legacy';
      messageId: string;
      expectedEventsJson: string;
      events: DbRow[];
    }
  | {
      kind: 'finalize_batches';
      messageId: string;
    }
  | {
      kind: 'heal_oversized_payloads';
      messageId: string;
    };

type MessageEventMaintenanceState = {
  queue: MessageEventMaintenanceJob[];
  queuedMessageIds: Set<string>;
  scheduled: boolean;
  running: boolean;
};

const messageEventMaintenanceStates = new WeakMap<SqliteDb, MessageEventMaintenanceState>();

function isTerminalMessageRunStatus(value: unknown): boolean {
  return value === 'succeeded' || value === 'failed' || value === 'canceled';
}

function scheduleMessageEventMaintenance(
  db: SqliteDb,
  job: MessageEventMaintenanceJob,
): void {
  let state = messageEventMaintenanceStates.get(db);
  if (!state) {
    state = {
      queue: [],
      queuedMessageIds: new Set(),
      scheduled: false,
      running: false,
    };
    messageEventMaintenanceStates.set(db, state);
  }
  if (
    state.queuedMessageIds.has(job.messageId) ||
    state.queuedMessageIds.size >= MESSAGE_EVENT_MAINTENANCE_QUEUE_LIMIT
  ) return;
  state.queue.push(job);
  state.queuedMessageIds.add(job.messageId);
  scheduleNextMessageEventMaintenance(db, state);
}

function scheduleNextMessageEventMaintenance(
  db: SqliteDb,
  state: MessageEventMaintenanceState,
): void {
  if (state.scheduled || state.running || state.queue.length === 0) return;
  state.scheduled = true;
  const immediate = setImmediate(() => {
    state.scheduled = false;
    const job = state.queue.shift();
    if (!job) return;
    state.running = true;
    try {
      if (!db.open) return;
      if (job.kind === 'finalize_batches') {
        finalizeMessageAgentEvents(db, job.messageId);
      } else if (job.kind === 'heal_oversized_payloads') {
        healOversizedMessageEvents(db, job.messageId);
      } else {
        const compactedJson = serializeRunEventsForStorage(job.events);
        if (compactedJson.length < job.expectedEventsJson.length) {
          const noPendingBatches = hasMessageEventBatchStorage(db)
            ? `AND NOT EXISTS (
                  SELECT 1 FROM message_event_batches AS batch
                   WHERE batch.message_id = messages.id
                )`
            : '';
          db.prepare(
            `UPDATE messages
                SET events_json = ?
              WHERE id = ?
                AND events_json = ?
                AND run_status IN ('succeeded', 'failed', 'canceled')
                ${noPendingBatches}`,
          ).run(compactedJson, job.messageId, job.expectedEventsJson);
        }
      }
    } catch (error) {
      console.warn('[db] message event maintenance failed', error);
    } finally {
      state.running = false;
      state.queuedMessageIds.delete(job.messageId);
      scheduleNextMessageEventMaintenance(db, state);
    }
  });
  immediate.unref?.();
}

// ---------- run event payload heal ----------
//
// I3 — rows written before the run-event payload budget existed are healed
// once. The pass itself (scheduling, yielding, reporting) lives in
// `storage/message-event-payload-heal.ts`; these are its row-level primitives.
// Each call rewrites at most ONE row, inside its own transaction, streaming the
// row's events out of SQLite one element at a time — a stored event log is
// never materialized whole in JS, and a crash leaves every row either as it was
// or fully healed.

export type RunEventPayloadHealOutcome =
  | { status: 'rewritten'; bytesBefore: number; bytesAfter: number }
  | { status: 'unchanged' | 'missing' | 'active' | 'malformed' };

function isActiveMessageRunStatus(value: unknown): boolean {
  return value === 'queued' || value === 'running';
}

/**
 * True when some stored event in `column` (a JSON array) is a record, is not
 * `text`/`thinking`, and exceeds the per-event budget — the exact shape
 * `boundPersistedAgentEvent` rewrites. Evaluated inside SQLite.
 */
function oversizedEventExistsSql(column: string): string {
  return `EXISTS (
            SELECT 1
              FROM json_each(${column}) AS event
             WHERE event.type = 'object'
               AND octet_length(event.value) > ${RUN_EVENT_JSON_BUDGET_BYTES}
               AND COALESCE(json_extract(event.value, '$.kind'), '') NOT IN ('text', 'thinking')
          )`;
}

function healedEventsJson(
  elements: Iterable<{ type: string; value: unknown }>,
): { json: string; changed: boolean } {
  const parts: string[] = [];
  let changed = false;
  for (const element of elements) {
    let value: unknown;
    switch (element.type) {
      case 'object':
      case 'array':
        value = JSON.parse(String(element.value));
        break;
      case 'true':
        value = true;
        break;
      case 'false':
        value = false;
        break;
      case 'null':
        value = null;
        break;
      default:
        value = element.value;
    }
    const bounded = boundPersistedAgentEvent(value);
    if (bounded !== value) changed = true;
    parts.push(JSON.stringify(bounded) ?? 'null');
  }
  return { json: `[${parts.join(',')}]`, changed };
}

/** Messages whose stored event log is larger than one event's budget, by rowid. */
export function listRunEventHealMessageCandidates(
  db: SqliteDb,
  afterRowid: number,
  limit: number,
): Array<{ rowid: number; id: string }> {
  return db
    .prepare(
      `SELECT rowid AS rowid, id
         FROM messages
        WHERE rowid > ?
          AND octet_length(events_json) > ?
        ORDER BY rowid
        LIMIT ?`,
    )
    .all(afterRowid, RUN_EVENT_JSON_BUDGET_BYTES, limit) as Array<{ rowid: number; id: string }>;
}

/** Event batches larger than one event's budget, by id. */
export function listRunEventHealBatchCandidates(
  db: SqliteDb,
  afterId: number,
  limit: number,
): Array<{ id: number }> {
  if (!hasMessageEventBatchStorage(db)) return [];
  return db
    .prepare(
      `SELECT id
         FROM message_event_batches
        WHERE id > ?
          AND octet_length(events_json) > ?
        ORDER BY id
        LIMIT ?`,
    )
    .all(afterId, RUN_EVENT_JSON_BUDGET_BYTES, limit) as Array<{ id: number }>;
}

/**
 * Rewrite one message's stored events so every event fits the payload budget.
 * Skips (`active`) a row whose run is still queued or running: its writer owns
 * it. A row that is already bounded is left untouched (`unchanged`), so
 * healing is idempotent.
 */
export function healOversizedMessageEvents(
  db: SqliteDb,
  messageId: string,
): RunEventPayloadHealOutcome {
  return db.transaction((): RunEventPayloadHealOutcome => {
    const row = db
      .prepare(
        `SELECT run_status AS runStatus,
                octet_length(events_json) AS bytes,
                (json_valid(events_json) AND json_type(events_json) = 'array') AS isArray
           FROM messages
          WHERE id = ?`,
      )
      .get(messageId) as DbRow | undefined;
    if (!row || row.bytes == null) return { status: 'missing' };
    if (isActiveMessageRunStatus(row.runStatus)) return { status: 'active' };
    if (Number(row.bytes) <= RUN_EVENT_JSON_BUDGET_BYTES) return { status: 'unchanged' };
    if (row.isArray !== 1) return { status: 'malformed' };
    const needsHeal = db
      .prepare(`SELECT ${oversizedEventExistsSql('m.events_json')} AS needed FROM messages AS m WHERE m.id = ?`)
      .get(messageId) as { needed: number } | undefined;
    if (needsHeal?.needed !== 1) return { status: 'unchanged' };
    const healed = healedEventsJson(
      db
        .prepare(
          `SELECT event.type AS type, event.value AS value
             FROM messages AS m, json_each(m.events_json) AS event
            WHERE m.id = ?
            ORDER BY CAST(event.key AS INTEGER)`,
        )
        .iterate(messageId) as Iterable<{ type: string; value: unknown }>,
    );
    if (!healed.changed) return { status: 'unchanged' };
    db.prepare(`UPDATE messages SET events_json = ? WHERE id = ?`).run(healed.json, messageId);
    return {
      status: 'rewritten',
      bytesBefore: Number(row.bytes),
      bytesAfter: Buffer.byteLength(healed.json, 'utf8'),
    };
  }).immediate();
}

/** {@link healOversizedMessageEvents} for one `message_event_batches` row. */
export function healOversizedMessageEventBatch(
  db: SqliteDb,
  batchId: number,
): RunEventPayloadHealOutcome {
  if (!hasMessageEventBatchStorage(db)) return { status: 'missing' };
  return db.transaction((): RunEventPayloadHealOutcome => {
    const row = db
      .prepare(
        `SELECT message.run_status AS runStatus,
                octet_length(batch.events_json) AS bytes,
                (json_valid(batch.events_json) AND json_type(batch.events_json) = 'array') AS isArray
           FROM message_event_batches AS batch
           LEFT JOIN messages AS message ON message.id = batch.message_id
          WHERE batch.id = ?`,
      )
      .get(batchId) as DbRow | undefined;
    if (!row || row.bytes == null) return { status: 'missing' };
    if (isActiveMessageRunStatus(row.runStatus)) return { status: 'active' };
    if (Number(row.bytes) <= RUN_EVENT_JSON_BUDGET_BYTES) return { status: 'unchanged' };
    if (row.isArray !== 1) return { status: 'malformed' };
    const needsHeal = db
      .prepare(
        `SELECT ${oversizedEventExistsSql('batch.events_json')} AS needed
           FROM message_event_batches AS batch WHERE batch.id = ?`,
      )
      .get(batchId) as { needed: number } | undefined;
    if (needsHeal?.needed !== 1) return { status: 'unchanged' };
    const healed = healedEventsJson(
      db
        .prepare(
          `SELECT event.type AS type, event.value AS value
             FROM message_event_batches AS batch, json_each(batch.events_json) AS event
            WHERE batch.id = ?
            ORDER BY CAST(event.key AS INTEGER)`,
        )
        .iterate(batchId) as Iterable<{ type: string; value: unknown }>,
    );
    if (!healed.changed) return { status: 'unchanged' };
    db.prepare(`UPDATE message_event_batches SET events_json = ? WHERE id = ?`).run(healed.json, batchId);
    return {
      status: 'rewritten',
      bytesBefore: Number(row.bytes),
      bytesAfter: Buffer.byteLength(healed.json, 'utf8'),
    };
  }).immediate();
}

export function hasCompletedDaemonMaintenancePass(db: SqliteDb, name: string): boolean {
  return Boolean(
    db.prepare(`SELECT 1 FROM daemon_maintenance_passes WHERE name = ?`).get(name),
  );
}

export function recordCompletedDaemonMaintenancePass(
  db: SqliteDb,
  name: string,
  completedAt = Date.now(),
): void {
  db.prepare(
    `INSERT INTO daemon_maintenance_passes (name, completed_at) VALUES (?, ?)
       ON CONFLICT(name) DO UPDATE SET completed_at = excluded.completed_at`,
  ).run(name, completedAt);
}

function normalizeMessage(
  db: SqliteDb,
  row: DbRow,
  eventBatches?: DbRow[][],
  artifactRefs?: ChatArtifactRef[],
) {
  const eventsJson = typeof row.eventsJson === 'string' ? row.eventsJson : null;
  const materializedEvents = materializeMessageAgentEvents(
    db,
    String(row.id),
    eventsJson,
    eventBatches,
  );
  // I2: a loaded conversation never carries unbounded run-event payloads, even
  // for rows written before the payload budget existed and not yet healed by
  // the background pass. A row this small cannot hold an oversized event
  // (each UTF-16 unit is at most 3 UTF-8 bytes), so only larger rows pay for
  // the per-event check.
  const mayHoldOversizedEvents =
    materializedEvents.batchCount > 0
    || (eventsJson !== null && eventsJson.length * 3 > RUN_EVENT_JSON_BUDGET_BYTES);
  const boundedEvents = mayHoldOversizedEvents
    ? (boundPersistedAgentEvents(materializedEvents.events) as DbRow[])
    : materializedEvents.events;
  if (isTerminalMessageRunStatus(row.runStatus)) {
    if (materializedEvents.batchCount > 0) {
      // A terminal row with batches means the daemon stopped between its last
      // append and terminal folding. Recover only when that conversation is
      // actually read; startup never scans or parses every historical row.
      scheduleMessageEventMaintenance(db, {
        kind: 'finalize_batches',
        messageId: String(row.id),
      });
    } else if (
      eventsJson &&
      eventsJson.length >= LEGACY_MESSAGE_EVENT_COMPACTION_MIN_CHARS &&
      materializedEvents.events.length < materializedEvents.baseEventCount
    ) {
      scheduleMessageEventMaintenance(db, {
        kind: 'compact_legacy',
        messageId: String(row.id),
        expectedEventsJson: eventsJson,
        events: materializedEvents.events,
      });
    } else if (boundedEvents !== materializedEvents.events) {
      // The stored row predates the budget: rewrite it once, off the request
      // path, so the next read does not pay for bounding it again.
      scheduleMessageEventMaintenance(db, {
        kind: 'heal_oversized_payloads',
        messageId: String(row.id),
      });
    }
  }
  const scrubProtocolTail = row.role === 'assistant'
    ? scrubDsmlToolProtocolTail
    : (text: string) => text;
  const visibleEvents = row.role === 'assistant'
    ? scrubDsmlToolProtocolTailFromEvents(boundedEvents)
    : boundedEvents;
  return {
    id: row.id,
    role: row.role,
    content: scrubProtocolTail(
      `${typeof row.content === 'string' ? row.content : ''}${materializedEvents.textDelta}`,
    ),
    agentId: row.agentId ?? undefined,
    agentName: row.agentName ?? undefined,
    runId: row.runId ?? undefined,
    runStatus: row.runStatus ?? undefined,
    resultDeliveryState: normalizeResultDeliveryState(row.resultDeliveryState),
    lastRunEventId: row.lastRunEventId ?? undefined,
    events:
      eventsJson !== null || materializedEvents.batchCount > 0
        ? visibleEvents
        : undefined,
    attachments: parseJsonOrUndef(row.attachmentsJson),
    commentAttachments: parseJsonOrUndef(row.commentAttachmentsJson),
    producedFiles: parseJsonOrUndef(row.producedFilesJson),
    // Normalized artifact refs. `producedFiles` stays exactly as it was for
    // transcripts and older clients; new cards read this instead.
    artifactRefs: artifactRefs && artifactRefs.length > 0 ? artifactRefs : undefined,
    traceObjectFiles: parseJsonOrUndef(row.traceObjectFilesJson),
    feedback: parseJsonOrUndef(row.feedbackJson),
    preTurnFileNames: parseJsonOrUndef(row.preTurnFileNamesJson),
    ...(typeof row.historyVersionId === 'string' && row.historyVersionId ? { historyVersionId: row.historyVersionId } : {}),
    sessionMode: normalizeMessageSessionMode(row.sessionMode),
    runContext: parseJsonOrUndef(row.runContextJson),
    taskAnalytics: parseJsonOrUndef(row.taskAnalyticsJson),
    appliedPluginSnapshot: parseJsonOrUndef(row.appliedPluginSnapshotJson),
    forkedInto: normalizeForkedInto(parseJsonOrUndef(row.forkedIntoJson)),
    cancelOrigin: normalizeCancelOrigin(row.cancelOrigin),
    createdAt: row.createdAt ?? undefined,
    startedAt: row.startedAt ?? undefined,
    endedAt: row.endedAt ?? undefined,
  };
}

const DSML_PROTOCOL_TAIL_EVENT_LOOKBACK = 512;

/**
 * Historical agent_message_chunk deltas can be separated by diagnostic or
 * tool events, so adjacent-text compaction is not sufficient. Treat only the
 * concatenated visible text suffix as a stream, then remove the matched tail
 * backwards from its source events while leaving non-text events untouched.
 */
function scrubDsmlToolProtocolTailFromEvents(events: readonly DbRow[]): DbRow[] {
  let suffix = '';
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.kind !== 'text' || typeof event.text !== 'string') continue;
    const remaining = DSML_PROTOCOL_TAIL_EVENT_LOOKBACK - suffix.length;
    if (remaining <= 0) break;
    suffix = `${event.text.slice(-remaining)}${suffix}`;
  }

  const visibleSuffix = scrubDsmlToolProtocolTail(suffix);
  let charsToRemove = suffix.length - visibleSuffix.length;
  if (charsToRemove <= 0) return [...events];

  const visibleEvents = [...events];
  const emptiedTextEventIndexes = new Set<number>();
  for (let index = visibleEvents.length - 1; index >= 0 && charsToRemove > 0; index -= 1) {
    const event = visibleEvents[index];
    if (event?.kind !== 'text' || typeof event.text !== 'string') continue;
    if (charsToRemove >= event.text.length) {
      charsToRemove -= event.text.length;
      emptiedTextEventIndexes.add(index);
      continue;
    }
    visibleEvents[index] = {
      ...event,
      text: event.text.slice(0, event.text.length - charsToRemove),
    };
    charsToRemove = 0;
  }
  return visibleEvents.filter((_, index) => !emptiedTextEventIndexes.has(index));
}

function normalizeMessageSessionMode(value: unknown): ChatSessionMode | undefined {
  return value === 'chat' || value === 'design' || value === 'plan' ? value : undefined;
}

function normalizeResultDeliveryState(
  value: unknown,
): 'delivered' | 'no_result' | 'delivery_failed' | undefined {
  return value === 'delivered' || value === 'no_result' || value === 'delivery_failed'
    ? value
    : undefined;
}

function normalizeResultDeliveryStateForStorage(
  value: unknown,
): 'delivered' | 'no_result' | 'delivery_failed' | null {
  return normalizeResultDeliveryState(value) ?? null;
}

function normalizeMessageSessionModeForStorage(value: unknown): ChatSessionMode | null {
  return value === 'chat' || value === 'design' || value === 'plan' ? value : null;
}

/**
 * The fork divider marker is only meaningful when it carries the title the
 * divider prints. A shape without a usable title would render an empty line
 * between two hairlines, so it is stored as "not forked" instead.
 */
function normalizeForkedInto(
  value: unknown,
): { title: string; conversationId?: string } | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const candidate = value as { title?: unknown; conversationId?: unknown };
  if (typeof candidate.title !== 'string' || !candidate.title) return undefined;
  return {
    title: candidate.title,
    ...(typeof candidate.conversationId === 'string' && candidate.conversationId
      ? { conversationId: candidate.conversationId }
      : {}),
  };
}

function normalizeForkedIntoForStorage(value: unknown): string | null {
  const normalized = normalizeForkedInto(value);
  return normalized ? JSON.stringify(normalized) : null;
}

/**
 * Who cancelled this turn. Enum mirrors `RunCancelOrigin`; anything else is
 * dropped rather than stored verbatim, because the UI reads this field as
 * PROOF ("the user pressed Stop") and an unrecognized value must not be able
 * to masquerade as one of the four known origins.
 */
const CANCEL_ORIGINS = new Set([
  'user_stop',
  'project_cleanup',
  'daemon_shutdown',
  'isolation_destroyed',
  'credential_revoked',
  'unknown',
]);

function normalizeCancelOrigin(value: unknown): ChatMessage['cancelOrigin'] {
  return typeof value === 'string' && CANCEL_ORIGINS.has(value)
    ? (value as NonNullable<ChatMessage['cancelOrigin']>)
    : undefined;
}

function normalizeCancelOriginForStorage(value: unknown): string | null {
  return normalizeCancelOrigin(value) ?? null;
}

function parseJsonOrUndef(s: unknown): any {
  if (typeof s !== 'string' || !s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

// ---------- routines ----------

const ROUTINE_COLS = `id, name, prompt,
  schedule_kind AS scheduleKind, schedule_value AS scheduleValue,
  schedule_json AS scheduleJson,
  project_mode AS projectMode, project_id AS projectId,
  skill_id AS skillId, agent_id AS agentId,
  context_json AS contextJson,
  enabled, created_at AS createdAt, updated_at AS updatedAt,
  owner_hub_user_id AS ownerHubUserId, owner_user_json AS ownerUserJson,
  owner_claimed_at AS ownerClaimedAt,
  last_skip_at AS lastSkipAt, last_skip_slot_at AS lastSkipSlotAt,
  last_skip_reason AS lastSkipReason`;

const ROUTINE_RUN_COLS = `id, routine_id AS routineId, trigger, status,
  project_id AS projectId, conversation_id AS conversationId,
  agent_run_id AS agentRunId, started_at AS startedAt,
  completed_at AS completedAt, summary, error, error_code AS errorCode,
  actor_user_id AS actorUserId`;

export type RoutineSkipReasonDb = 'no_owner' | 'owner_signed_out';

export function listRoutines(db: SqliteDb) {
  return (db
    .prepare(`SELECT ${ROUTINE_COLS} FROM routines ORDER BY created_at ASC`)
    .all() as DbRow[])
    .map(normalizeRoutine);
}

export function getRoutine(db: SqliteDb, id: string) {
  const r = db
    .prepare(`SELECT ${ROUTINE_COLS} FROM routines WHERE id = ?`)
    .get(id) as DbRow | undefined;
  return r ? normalizeRoutine(r) : null;
}

export function insertRoutine(db: SqliteDb, r: DbRow) {
  db.prepare(
    `INSERT INTO routines
       (id, name, prompt, schedule_kind, schedule_value, schedule_json,
        project_mode, project_id, skill_id, agent_id, context_json, enabled,
        created_at, updated_at,
        owner_hub_user_id, owner_user_json, owner_claimed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    r.id,
    r.name,
    r.prompt,
    r.scheduleKind,
    r.scheduleValue,
    r.scheduleJson ?? null,
    r.projectMode,
    r.projectId ?? null,
    r.skillId ?? null,
    r.agentId ?? null,
    r.contextJson ?? null,
    r.enabled ? 1 : 0,
    r.createdAt,
    r.updatedAt,
    r.ownerHubUserId ?? null,
    r.ownerUserJson ?? null,
    r.ownerClaimedAt ?? null,
  );
  return getRoutine(db, r.id);
}

export function updateRoutine(db: SqliteDb, id: string, patch: DbRow) {
  const existing = getRoutine(db, id);
  if (!existing) return null;
  const merged = {
    ...existing,
    ...patch,
    updatedAt: typeof patch.updatedAt === 'number' ? patch.updatedAt : Date.now(),
  };
  db.prepare(
    `UPDATE routines
        SET name = ?, prompt = ?,
            schedule_kind = ?, schedule_value = ?, schedule_json = ?,
            project_mode = ?, project_id = ?,
            skill_id = ?, agent_id = ?, context_json = ?,
            enabled = ?, updated_at = ?,
            owner_hub_user_id = ?, owner_user_json = ?, owner_claimed_at = ?,
            last_skip_at = ?, last_skip_slot_at = ?, last_skip_reason = ?
      WHERE id = ?`,
  ).run(
    merged.name,
    merged.prompt,
    merged.scheduleKind,
    merged.scheduleValue,
    merged.scheduleJson ?? null,
    merged.projectMode,
    merged.projectId ?? null,
    merged.skillId ?? null,
    merged.agentId ?? null,
    merged.contextJson ?? null,
    merged.enabled ? 1 : 0,
    merged.updatedAt,
    merged.ownerHubUserId ?? null,
    merged.ownerUserJson ?? null,
    merged.ownerClaimedAt ?? null,
    merged.lastSkipAt ?? null,
    merged.lastSkipSlotAt ?? null,
    merged.lastSkipReason ?? null,
    id,
  );
  return getRoutine(db, id);
}

// F13b narrow writers used on the scheduler hot path and by `/claim`. They
// touch only their own columns so a concurrent name/prompt edit is never
// clobbered by a merge-then-full-UPDATE.
export function setRoutineOwner(
  db: SqliteDb,
  id: string,
  owner: { hubUserId: string; userJson: string; claimedAt: number },
): void {
  db.prepare(
    `UPDATE routines
        SET owner_hub_user_id = ?, owner_user_json = ?, owner_claimed_at = ?
      WHERE id = ?`,
  ).run(owner.hubUserId, owner.userJson, owner.claimedAt, id);
}

/** F13b §4: refresh only the owner snapshot; a no-op when the owner has changed meanwhile. */
export function refreshRoutineOwnerUser(
  db: SqliteDb,
  id: string,
  owner: { hubUserId: string; userJson: string },
): void {
  db.prepare(
    `UPDATE routines
        SET owner_user_json = ?
      WHERE id = ? AND owner_hub_user_id = ?`,
  ).run(owner.userJson, id, owner.hubUserId);
}

export function recordRoutineSkip(
  db: SqliteDb,
  id: string,
  skip: { at: number; slotAt: number; reason: RoutineSkipReasonDb },
): void {
  db.prepare(
    `UPDATE routines
        SET last_skip_at = ?, last_skip_slot_at = ?, last_skip_reason = ?
      WHERE id = ?`,
  ).run(skip.at, skip.slotAt, skip.reason, id);
}

export function clearRoutineLastSkip(db: SqliteDb, id: string): void {
  db.prepare(
    `UPDATE routines
        SET last_skip_at = NULL, last_skip_slot_at = NULL, last_skip_reason = NULL
      WHERE id = ?`,
  ).run(id);
}

export function deleteRoutine(db: SqliteDb, id: string): boolean {
  const result = db.prepare(`DELETE FROM routines WHERE id = ?`).run(id);
  return result.changes > 0;
}

function normalizeRoutine(row: DbRow) {
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    scheduleKind: row.scheduleKind,
    scheduleValue: row.scheduleValue,
    scheduleJson: row.scheduleJson ?? null,
    projectMode: row.projectMode,
    projectId: row.projectId ?? null,
    skillId: row.skillId ?? null,
    agentId: row.agentId ?? null,
    contextJson: row.contextJson ?? null,
    enabled: Number(row.enabled) === 1,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    ownerHubUserId: row.ownerHubUserId ?? null,
    ownerUserJson: row.ownerUserJson ?? null,
    ownerClaimedAt: row.ownerClaimedAt == null ? null : Number(row.ownerClaimedAt),
    lastSkipAt: row.lastSkipAt == null ? null : Number(row.lastSkipAt),
    lastSkipSlotAt: row.lastSkipSlotAt == null ? null : Number(row.lastSkipSlotAt),
    lastSkipReason: (row.lastSkipReason ?? null) as RoutineSkipReasonDb | null,
  };
}

export function listRoutineRuns(db: SqliteDb, routineId: string, limit = 20) {
  return (db
    .prepare(
      `SELECT ${ROUTINE_RUN_COLS}
         FROM routine_runs
        WHERE routine_id = ?
        ORDER BY started_at DESC
        LIMIT ?`,
    )
    .all(routineId, limit) as DbRow[])
    .map(normalizeRoutineRun);
}

export function getLatestRoutineRun(db: SqliteDb, routineId: string) {
  const r = db
    .prepare(
      `SELECT ${ROUTINE_RUN_COLS}
         FROM routine_runs
        WHERE routine_id = ?
        ORDER BY started_at DESC
        LIMIT 1`,
    )
    .get(routineId) as DbRow | undefined;
  return r ? normalizeRoutineRun(r) : null;
}

export function getRoutineRun(db: SqliteDb, id: string) {
  const r = db
    .prepare(`SELECT ${ROUTINE_RUN_COLS} FROM routine_runs WHERE id = ?`)
    .get(id) as DbRow | undefined;
  return r ? normalizeRoutineRun(r) : null;
}

export function insertRoutineRun(db: SqliteDb, r: DbRow) {
  db.prepare(
    `INSERT INTO routine_runs
       (id, routine_id, trigger, status, project_id, conversation_id,
        agent_run_id, started_at, completed_at, summary, error, error_code,
        actor_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    r.id,
    r.routineId,
    r.trigger,
    r.status,
    r.projectId,
    r.conversationId,
    r.agentRunId,
    r.startedAt,
    r.completedAt ?? null,
    r.summary ?? null,
    r.error ?? null,
    r.errorCode ?? null,
    r.actorUserId ?? null,
  );
  return getRoutineRun(db, r.id);
}

export function insertScheduledRoutineRun(db: SqliteDb, r: DbRow, slotAt: number) {
  const insertClaim = db.prepare(
    `INSERT OR IGNORE INTO routine_schedule_claims
       (routine_id, slot_at, claimed_at)
     VALUES (?, ?, ?)`,
  );
  const insertRun = db.prepare(
    `INSERT INTO routine_runs
       (id, routine_id, trigger, status, project_id, conversation_id,
        agent_run_id, started_at, completed_at, summary, error, error_code,
        actor_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const tx = db.transaction(() => {
    const claim = insertClaim.run(r.routineId, slotAt, Date.now());
    if (claim.changes === 0) return false;
    insertRun.run(
      r.id,
      r.routineId,
      r.trigger,
      r.status,
      r.projectId,
      r.conversationId,
      r.agentRunId,
      r.startedAt,
      r.completedAt ?? null,
      r.summary ?? null,
      r.error ?? null,
      r.errorCode ?? null,
      r.actorUserId ?? null,
    );
    return true;
  });
  if (!tx()) return null;
  return getRoutineRun(db, r.id);
}

export function updateRoutineRun(db: SqliteDb, id: string, patch: DbRow) {
  const existing = getRoutineRun(db, id);
  if (!existing) return null;
  const merged = {
    ...existing,
    ...patch,
  };
  db.prepare(
    `UPDATE routine_runs
        SET status = ?, project_id = ?, conversation_id = ?, agent_run_id = ?,
            completed_at = ?, summary = ?, error = ?, error_code = ?
      WHERE id = ?`,
  ).run(
    merged.status,
    merged.projectId,
    merged.conversationId,
    merged.agentRunId,
    merged.completedAt ?? null,
    merged.summary ?? null,
    merged.error ?? null,
    merged.errorCode ?? null,
    id,
  );
  return getRoutineRun(db, id);
}

function normalizeRoutineRun(row: DbRow) {
  return {
    id: row.id,
    routineId: row.routineId,
    trigger: row.trigger,
    status: row.status,
    projectId: row.projectId,
    conversationId: row.conversationId,
    agentRunId: row.agentRunId,
    startedAt: Number(row.startedAt),
    completedAt: row.completedAt == null ? null : Number(row.completedAt),
    summary: row.summary ?? null,
    error: row.error ?? null,
    errorCode: row.errorCode ?? null,
    actorUserId: row.actorUserId ?? null,
  };
}

// ---------- tabs ----------

function normalizeBrowserWorkspaceTab(value: unknown): ProjectBrowserWorkspaceTab | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || !record.id.trim()) return null;
  if (typeof record.label !== 'string' || !record.label.trim()) return null;
  const tab: ProjectBrowserWorkspaceTab = {
    id: record.id,
    label: record.label,
  };
  if (record.insertAfter === null) tab.insertAfter = null;
  else if (typeof record.insertAfter === 'string') tab.insertAfter = record.insertAfter;
  if (typeof record.title === 'string' && record.title.trim()) tab.title = record.title;
  if (typeof record.url === 'string' && record.url.trim()) tab.url = record.url;
  if (typeof record.iconUrl === 'string' && record.iconUrl.trim()) tab.iconUrl = record.iconUrl;
  return tab;
}

function normalizeProjectTabsState(value: unknown): ProjectTabsState | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.tabs) || !record.tabs.every((tab) => typeof tab === 'string')) {
    return null;
  }
  const browserTabs = Array.isArray(record.browserTabs)
    ? record.browserTabs
        .map(normalizeBrowserWorkspaceTab)
        .filter((tab): tab is ProjectBrowserWorkspaceTab => Boolean(tab))
    : [];
  const state: ProjectTabsState = {
    tabs: record.tabs.slice(),
    active: typeof record.active === 'string' ? record.active : null,
  };
  if (browserTabs.length > 0) state.browserTabs = browserTabs;
  const prototypeStates = normalizePrototypeTabStates(record.prototypeStates, state.tabs);
  if (prototypeStates.length) state.prototypeStates = prototypeStates;
  return state;
}

function parseProjectTabsStateJson(value: unknown): ProjectTabsState | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    return normalizeProjectTabsState(JSON.parse(value));
  } catch {
    return null;
  }
}

/**
 * Whose open-tab set a call reads or writes. `null` is the project-shared set
 * (single-user daemon, and the creation seed); a string is one person's own
 * set on a multi-user daemon (`tabsOwnerKey`). The key comes from the verified
 * request principal, never from the client.
 */
export type TabsOwner = string | null;

/** The owner key for a verified hub user. */
export function tabsOwnerKey(hubUserId: string): string {
  return `user:${hubUserId}`;
}

export interface SetTabsOptions {
  owner?: TabsOwner;
  /**
   * Daemon-written creation default (imported entry file, brand kit). Lands in
   * the project-shared row with a marker, so a person who has no tab set of
   * their own yet starts from it. A shared row a CLIENT wrote (the pre-per-user
   * tab list, every teammate's tabs mixed together) carries no marker and is
   * never inherited.
   */
  seed?: boolean;
}

function readSharedTabs(db: SqliteDb, projectId: string) {
  const rows = db
    .prepare(
      `SELECT name, position, is_active AS isActive
         FROM tabs WHERE project_id = ? ORDER BY position ASC`,
    )
    .all(projectId) as DbRow[];
  const state = db
    .prepare(`SELECT project_id, updated_at AS updatedAt, state_json AS stateJson FROM tabs_state WHERE project_id = ? LIMIT 1`)
    .get(projectId) as DbRow | undefined;
  return { rows, state };
}

function isSeededTabsStateJson(value: unknown): boolean {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const parsed = JSON.parse(value) as { seed?: unknown } | null;
    return Boolean(parsed && typeof parsed === 'object' && parsed.seed === true);
  } catch {
    return false;
  }
}

export function listTabs(db: SqliteDb, projectId: string, owner: TabsOwner = null) {
  if (owner !== null) {
    const own = db
      .prepare(`SELECT updated_at AS updatedAt, state_json AS stateJson FROM user_tabs_state WHERE project_id = ? AND owner_key = ? LIMIT 1`)
      .get(projectId, owner) as DbRow | undefined;
    const ownState = parseProjectTabsStateJson(own?.stateJson);
    if (ownState) {
      return { ...ownState, hasSavedState: true, updatedAt: Number(own?.updatedAt ?? Date.now()) };
    }
    // First open by this person: start from the daemon's creation seed when
    // there is one, otherwise from nothing (the workspace opens the primary
    // page / Design Files). The legacy shared list is deliberately ignored.
    const { state } = readSharedTabs(db, projectId);
    const seeded = isSeededTabsStateJson(state?.stateJson) ? parseProjectTabsStateJson(state?.stateJson) : null;
    if (seeded) return { ...seeded, hasSavedState: true, updatedAt: 0 };
    return { tabs: [] as string[], active: null as string | null, hasSavedState: false };
  }
  const { rows, state } = readSharedTabs(db, projectId);
  const savedState = parseProjectTabsStateJson(state?.stateJson);
  if (savedState) {
    return {
      ...savedState,
      hasSavedState: true,
      updatedAt: Number(state?.updatedAt ?? Date.now()),
    };
  }
  const active = (rows as DbRow[]).find((r: DbRow) => r.isActive) ?? null;
  return {
    tabs: (rows as DbRow[]).map((r: DbRow) => r.name),
    active: active ? active.name : null,
    hasSavedState: rows.length > 0 || Boolean(state),
    updatedAt: state ? Number(state.updatedAt ?? Date.now()) : undefined,
  };
}

export function setTabs(
  db: SqliteDb,
  projectId: string,
  stateOrNames: ProjectTabsState | string[],
  activeName: string | null = null,
  options: SetTabsOptions = {},
) {
  const owner = options.owner ?? null;
  const state = normalizeProjectTabsState(
    Array.isArray(stateOrNames)
      ? { tabs: stateOrNames, active: activeName }
      : stateOrNames,
  ) ?? { tabs: [], active: null };
  if (owner !== null) {
    db.prepare(
      `INSERT INTO user_tabs_state (project_id, owner_key, updated_at, state_json)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id, owner_key) DO UPDATE SET
         updated_at = excluded.updated_at,
         state_json = excluded.state_json`,
    ).run(projectId, owner, Date.now(), JSON.stringify(state));
    return listTabs(db, projectId, owner);
  }
  const stored = options.seed ? { ...state, seed: true } : state;
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO tabs_state (project_id, updated_at, state_json)
       VALUES (?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         updated_at = excluded.updated_at,
         state_json = excluded.state_json`,
    ).run(projectId, Date.now(), JSON.stringify(stored));
    db.prepare(`DELETE FROM tabs WHERE project_id = ?`).run(projectId);
    const ins = db.prepare(
      `INSERT INTO tabs (project_id, name, position, is_active)
       VALUES (?, ?, ?, ?)`,
    );
    state.tabs.forEach((name: string, i: number) => {
      ins.run(projectId, name, i, name === state.active ? 1 : 0);
    });
  });
  tx();
  return listTabs(db, projectId);
}

// ---------------------------------------------------------------------------
// F14g — project_resolve_sessions
// ---------------------------------------------------------------------------

export interface ProjectResolveSessionRow {
  id: string;
  projectId: string;
  hubUserId: string;
  ownRef: string;
  ownHead: string;
  teamHead: string;
  mergeBase: string;
  rawMergedTree: string;
  /** JSON `ResolutionClash[]` — exactly the wire shape. */
  clashesJson: string;
  /** JSON `Record<path, { mine: string | null; theirs: string | null }>` — verbatim prompt bodies, daemon-side only (never on the wire). */
  bodiesJson: string;
  autoKeptJson: string;
  picksJson: string;
  staging: string | null;
  state: 'picking' | 'combining' | 'ready' | 'accepted' | 'discarded' | 'stale' | 'expired' | 'failed';
  acceptedVersionId: string | null;
  extraWritesJson: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

const RESOLVE_LIVE_STATES = ['picking', 'combining', 'ready'] as const;

function normalizeResolveSession(row: DbRow): ProjectResolveSessionRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    hubUserId: String(row.hub_user_id),
    ownRef: String(row.own_ref),
    ownHead: String(row.own_head),
    teamHead: String(row.team_head),
    mergeBase: String(row.merge_base),
    rawMergedTree: String(row.raw_merged_tree),
    clashesJson: String(row.clashes_json),
    bodiesJson: row.bodies_json === null || row.bodies_json === undefined ? '{}' : String(row.bodies_json),
    autoKeptJson: String(row.auto_kept_json),
    picksJson: String(row.picks_json),
    staging: row.staging === null || row.staging === undefined ? null : String(row.staging),
    state: String(row.state) as ProjectResolveSessionRow['state'],
    acceptedVersionId: row.accepted_version_id === null || row.accepted_version_id === undefined ? null : String(row.accepted_version_id),
    extraWritesJson: row.extra_writes_json === null || row.extra_writes_json === undefined ? null : String(row.extra_writes_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    expiresAt: Number(row.expires_at),
  };
}

export function insertProjectResolveSession(db: SqliteDb, row: ProjectResolveSessionRow): void {
  db.prepare(
    `INSERT INTO project_resolve_sessions
       (id, project_id, hub_user_id, own_ref, own_head, team_head, merge_base, raw_merged_tree, clashes_json, bodies_json, auto_kept_json, picks_json, staging, state, accepted_version_id, extra_writes_json, created_at, updated_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.projectId, row.hubUserId, row.ownRef, row.ownHead, row.teamHead, row.mergeBase, row.rawMergedTree, row.clashesJson, row.bodiesJson, row.autoKeptJson, row.picksJson, row.staging, row.state, row.acceptedVersionId, row.extraWritesJson, row.createdAt, row.updatedAt, row.expiresAt);
}

export function updateProjectResolveSession(
  db: SqliteDb,
  id: string,
  patch: Partial<Pick<ProjectResolveSessionRow, 'picksJson' | 'staging' | 'state' | 'acceptedVersionId' | 'extraWritesJson'>> & { updatedAt: number },
): void {
  const sets: string[] = ['updated_at = ?'];
  const values: unknown[] = [patch.updatedAt];
  if (patch.picksJson !== undefined) { sets.push('picks_json = ?'); values.push(patch.picksJson); }
  if (patch.staging !== undefined) { sets.push('staging = ?'); values.push(patch.staging); }
  if (patch.state !== undefined) { sets.push('state = ?'); values.push(patch.state); }
  if (patch.acceptedVersionId !== undefined) { sets.push('accepted_version_id = ?'); values.push(patch.acceptedVersionId); }
  if (patch.extraWritesJson !== undefined) { sets.push('extra_writes_json = ?'); values.push(patch.extraWritesJson); }
  values.push(id);
  db.prepare(`UPDATE project_resolve_sessions SET ${sets.join(', ')} WHERE id = ?`).run(...values);
}

export function getProjectResolveSession(db: SqliteDb, id: string): ProjectResolveSessionRow | null {
  const row = db.prepare(`SELECT * FROM project_resolve_sessions WHERE id = ?`).get(id) as DbRow | undefined;
  return row ? normalizeResolveSession(row) : null;
}

/** The one live (`picking|combining|ready`) session for (project, user, own line). */
export function getLiveProjectResolveSession(db: SqliteDb, projectId: string, hubUserId: string, ownRef: string): ProjectResolveSessionRow | null {
  const row = db.prepare(
    `SELECT * FROM project_resolve_sessions WHERE project_id = ? AND hub_user_id = ? AND own_ref = ? AND state IN (${RESOLVE_LIVE_STATES.map(() => '?').join(', ')}) LIMIT 1`,
  ).get(projectId, hubUserId, ownRef, ...RESOLVE_LIVE_STATES) as DbRow | undefined;
  return row ? normalizeResolveSession(row) : null;
}

export function listLiveProjectResolveSessions(db: SqliteDb, projectId?: string): ProjectResolveSessionRow[] {
  const rows = (projectId
    ? db.prepare(`SELECT * FROM project_resolve_sessions WHERE project_id = ? AND state IN (${RESOLVE_LIVE_STATES.map(() => '?').join(', ')})`).all(projectId, ...RESOLVE_LIVE_STATES)
    : db.prepare(`SELECT * FROM project_resolve_sessions WHERE state IN (${RESOLVE_LIVE_STATES.map(() => '?').join(', ')})`).all(...RESOLVE_LIVE_STATES)) as DbRow[];
  return rows.map(normalizeResolveSession);
}

/** Sessions of a project whose staging ref may still exist (any state; the sweeper reconciles refs against this). */
export function listProjectResolveSessionsForUser(db: SqliteDb, projectId: string, hubUserId: string): ProjectResolveSessionRow[] {
  const rows = db.prepare(`SELECT * FROM project_resolve_sessions WHERE project_id = ? AND hub_user_id = ?`).all(projectId, hubUserId) as DbRow[];
  return rows.map(normalizeResolveSession);
}

// ---------------------------------------------------------------------------
// External Integrations: Dev Tickets & Feishu Bot Config / Notification Logs
// ---------------------------------------------------------------------------

export interface DevTicketRow {
  id: string;
  projectId: string;
  reqId: string;
  versionLabel: string;
  provider: 'gitlab_issue' | 'feishu_project';
  moduleTag: 'frontend' | 'backend' | 'qa';
  key: string;
  externalId: string;
  title: string;
  titleJson: string | null;
  description: string | null;
  url: string | null;
  status: 'todo' | 'in_progress' | 'in_review' | 'done';
  externalStatus: string;
  syncDirection: 'pushed' | 'pulled' | 'synced';
  gitlabProjectId: number | null;
  gitlabIssueIid: number | null;
  createdBy: string | null;
  createdAt: number;
  syncedAt: number;
}

function normalizeDevTicketRow(row: DbRow): DevTicketRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    reqId: String(row.req_id),
    versionLabel: String(row.version_label ?? 'draft'),
    provider: String(row.provider) as DevTicketRow['provider'],
    moduleTag: String(row.module_tag ?? 'backend') as DevTicketRow['moduleTag'],
    key: String(row.key),
    externalId: String(row.external_id),
    title: String(row.title),
    titleJson: row.title_json === null || row.title_json === undefined ? null : String(row.title_json),
    description: row.description === null || row.description === undefined ? null : String(row.description),
    url: row.url === null || row.url === undefined ? null : String(row.url),
    status: String(row.status) as DevTicketRow['status'],
    externalStatus: String(row.external_status),
    syncDirection: String(row.sync_direction) as DevTicketRow['syncDirection'],
    gitlabProjectId: row.gitlab_project_id === null || row.gitlab_project_id === undefined ? null : Number(row.gitlab_project_id),
    gitlabIssueIid: row.gitlab_issue_iid === null || row.gitlab_issue_iid === undefined ? null : Number(row.gitlab_issue_iid),
    createdBy: row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
    createdAt: Number(row.created_at),
    syncedAt: Number(row.synced_at),
  };
}

export function listDevTickets(db: SqliteDb, projectId: string, reqId?: string): DevTicketRow[] {
  const rows = (reqId
    ? db.prepare(`SELECT * FROM dev_tickets WHERE project_id = ? AND req_id = ? ORDER BY created_at DESC, id DESC`).all(projectId, reqId)
    : db.prepare(`SELECT * FROM dev_tickets WHERE project_id = ? ORDER BY created_at DESC, id DESC`).all(projectId)) as DbRow[];
  return rows.map(normalizeDevTicketRow);
}

export function getDevTicket(db: SqliteDb, projectId: string, ticketId: string): DevTicketRow | null {
  const row = db.prepare(`SELECT * FROM dev_tickets WHERE project_id = ? AND id = ?`).get(projectId, ticketId) as DbRow | undefined;
  return row ? normalizeDevTicketRow(row) : null;
}

export function insertDevTicket(db: SqliteDb, row: DevTicketRow): void {
  db.prepare(
    `INSERT INTO dev_tickets
       (id, project_id, req_id, version_label, provider, module_tag, key, external_id, title, title_json, description, url, status, external_status, sync_direction, gitlab_project_id, gitlab_issue_iid, created_by, created_at, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.projectId,
    row.reqId,
    row.versionLabel,
    row.provider,
    row.moduleTag,
    row.key,
    row.externalId,
    row.title,
    row.titleJson,
    row.description,
    row.url,
    row.status,
    row.externalStatus,
    row.syncDirection,
    row.gitlabProjectId,
    row.gitlabIssueIid,
    row.createdBy,
    row.createdAt,
    row.syncedAt,
  );
}

export function updateDevTicketSync(
  db: SqliteDb,
  projectId: string,
  ticketId: string,
  patch: {
    status?: DevTicketRow['status'];
    externalStatus?: string;
    syncDirection?: DevTicketRow['syncDirection'];
    title?: string;
    url?: string | null;
    syncedAt: number;
  },
): DevTicketRow | null {
  const sets: string[] = ['synced_at = ?'];
  const values: unknown[] = [patch.syncedAt];
  if (patch.status !== undefined) { sets.push('status = ?'); values.push(patch.status); }
  if (patch.externalStatus !== undefined) { sets.push('external_status = ?'); values.push(patch.externalStatus); }
  if (patch.syncDirection !== undefined) { sets.push('sync_direction = ?'); values.push(patch.syncDirection); }
  if (patch.title !== undefined) { sets.push('title = ?'); values.push(patch.title); }
  if (patch.url !== undefined) { sets.push('url = ?'); values.push(patch.url); }
  values.push(projectId, ticketId);
  db.prepare(`UPDATE dev_tickets SET ${sets.join(', ')} WHERE project_id = ? AND id = ?`).run(...values);
  return getDevTicket(db, projectId, ticketId);
}

export interface FeishuBotConfigRow {
  projectId: string;
  enabled: boolean;
  webhookUrl: string | null;
  webhookSecret: string | null;
  chatId: string | null;
  eventsJson: string;
  notifyOnReviewReady: boolean;
  notifyOnPrototypeOutdated: boolean;
  notifyOnCommentMention: boolean;
  enableBotChatCommand: boolean;
  updatedBy: string | null;
  updatedAt: number;
}

function normalizeFeishuBotConfigRow(row: DbRow): FeishuBotConfigRow {
  return {
    projectId: String(row.project_id),
    enabled: Number(row.enabled) === 1,
    webhookUrl: row.webhook_url === null || row.webhook_url === undefined ? null : String(row.webhook_url),
    webhookSecret: row.webhook_secret === null || row.webhook_secret === undefined ? null : String(row.webhook_secret),
    chatId: row.chat_id === null || row.chat_id === undefined ? null : String(row.chat_id),
    eventsJson: String(row.events_json ?? '["review_ready","prototype_outdated","comment_mention"]'),
    notifyOnReviewReady: Number(row.notify_on_review_ready ?? 1) === 1,
    notifyOnPrototypeOutdated: Number(row.notify_on_prototype_outdated ?? 1) === 1,
    notifyOnCommentMention: Number(row.notify_on_comment_mention ?? 1) === 1,
    enableBotChatCommand: Number(row.enable_bot_chat_command ?? 0) === 1,
    updatedBy: row.updated_by === null || row.updated_by === undefined ? null : String(row.updated_by),
    updatedAt: Number(row.updated_at),
  };
}

export function getFeishuBotConfig(db: SqliteDb, projectId: string): FeishuBotConfigRow | null {
  const row = db.prepare(`SELECT * FROM feishu_bot_configs WHERE project_id = ?`).get(projectId) as DbRow | undefined;
  return row ? normalizeFeishuBotConfigRow(row) : null;
}

export interface FeishuIntakeBinding {
  projectId: string;
  chatId: string;
  boundAt: number;
}

export function listFeishuIntakeBindings(db: SqliteDb): FeishuIntakeBinding[] {
  return db.prepare(`
    SELECT project_id AS projectId, chat_id AS chatId, intake_bound_at AS boundAt
    FROM feishu_bot_configs
    WHERE enabled = 1 AND enable_bot_chat_command = 1 AND chat_id IS NOT NULL AND intake_bound_at IS NOT NULL
    ORDER BY chat_id
  `).all() as FeishuIntakeBinding[];
}

export function upsertFeishuBotConfig(db: SqliteDb, row: FeishuBotConfigRow): FeishuBotConfigRow {
  db.prepare(
    `INSERT INTO feishu_bot_configs
       (project_id, enabled, webhook_url, webhook_secret, chat_id, events_json, notify_on_review_ready, notify_on_prototype_outdated, notify_on_comment_mention, enable_bot_chat_command, intake_bound_at, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET
       enabled = excluded.enabled,
       webhook_url = excluded.webhook_url,
       webhook_secret = excluded.webhook_secret,
       chat_id = excluded.chat_id,
       events_json = excluded.events_json,
       notify_on_review_ready = excluded.notify_on_review_ready,
       notify_on_prototype_outdated = excluded.notify_on_prototype_outdated,
       notify_on_comment_mention = excluded.notify_on_comment_mention,
       enable_bot_chat_command = excluded.enable_bot_chat_command,
       intake_bound_at = CASE
         WHEN excluded.intake_bound_at IS NULL THEN NULL
         WHEN excluded.chat_id = feishu_bot_configs.chat_id
           THEN COALESCE(feishu_bot_configs.intake_bound_at, excluded.intake_bound_at)
         ELSE excluded.intake_bound_at
       END,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  ).run(
    row.projectId,
    row.enabled ? 1 : 0,
    row.webhookUrl,
    row.webhookSecret,
    row.chatId,
    row.eventsJson,
    row.notifyOnReviewReady ? 1 : 0,
    row.notifyOnPrototypeOutdated ? 1 : 0,
    row.notifyOnCommentMention ? 1 : 0,
    row.enableBotChatCommand ? 1 : 0,
    row.enabled && row.enableBotChatCommand && row.chatId ? row.updatedAt : null,
    row.updatedBy,
    row.updatedAt,
  );
  return getFeishuBotConfig(db, row.projectId)!;
}

export interface FeishuNotificationRow {
  id: string;
  projectId: string;
  eventType: string;
  title: string;
  titleJson: string | null;
  body: string;
  summaryJson: string | null;
  target: string | null;
  status: 'sent' | 'failed' | 'unconfigured' | 'disabled';
  error: string | null;
  createdAt: number;
}

function normalizeFeishuNotificationRow(row: DbRow): FeishuNotificationRow {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    eventType: String(row.event_type),
    title: String(row.title),
    titleJson: row.title_json === null || row.title_json === undefined ? null : String(row.title_json),
    body: String(row.body),
    summaryJson: row.summary_json === null || row.summary_json === undefined ? null : String(row.summary_json),
    target: row.target === null || row.target === undefined ? null : String(row.target),
    status: String(row.status) as FeishuNotificationRow['status'],
    error: row.error === null || row.error === undefined ? null : String(row.error),
    createdAt: Number(row.created_at),
  };
}

export function insertFeishuNotification(db: SqliteDb, row: FeishuNotificationRow): void {
  db.prepare(
    `INSERT INTO feishu_notifications
       (id, project_id, event_type, title, title_json, body, summary_json, target, status, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.projectId,
    row.eventType,
    row.title,
    row.titleJson,
    row.body,
    row.summaryJson,
    row.target,
    row.status,
    row.error,
    row.createdAt,
  );
}

export function listFeishuNotifications(db: SqliteDb, projectId: string, limit = 50): FeishuNotificationRow[] {
  const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
  const rows = db
    .prepare(`SELECT * FROM feishu_notifications WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(projectId, safeLimit) as DbRow[];
  return rows.map(normalizeFeishuNotificationRow);
}
