#!/usr/bin/env node
// @ts-nocheck
import { createOfficialServiceDisabledError } from '@open-design/contracts';
import { DESIGN_LOOM_PRODUCT } from '@open-design/release';
import { readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { runDaemonCliStartup, startDaemonRuntime } from './daemon-startup.js';
import { runLiveArtifactsMcpServer } from './mcp-live-artifacts-server.js';
import { runArtifactsCli } from './artifacts-cli.js';
import { runResource } from './resource-cli.js';
import { runUsageCli } from './cli/usage.js';
import { runPrefsCli } from './cli/prefs.js';
import { runProviderCli } from './cli/providers.js';
import { runCommentCli, runProjectCommentsCli } from './cli/comments.js';
import { runGitLabCli } from './cli/gitlab.js';
import { runHandoffCli } from './cli/handoff.js';
import { readCliSessionFile } from './cli/session-file.js';
import { runProjectHandoff } from './handoff-cli.js';
import { runDesignIntakeToolCli } from './tools-design-intake-cli.js';
import { runDesignSystemsToolCli } from './tools-design-systems-cli.js';
import { runSketchToolCli } from './tools-sketch-cli.js';
import { DESIGN_SYSTEMS_USAGE, isDesignSystemsHelpArg } from './cli-help/index.js';
import { BRAND_USAGE, isBrandHelpArg } from './cli-help/index.js';
import { defaultPushEnv, fingerprintTailOf, formatKiB, localLoginSources, readClaudeKeychain, readLocalLogin } from './cli/auth-push-sources.js';
import { parseDesignSystemRenameArgs } from './design-systems/rename-args.js';
import { runLiveArtifactsToolCli } from './tools-live-artifacts-cli.js';
import { runDeliverableSyntaxToolCli } from './tools-deliverable-syntax-cli.js';
import { splitResearchSubcommand } from './research/cli-args.js';
import { resolveDaemonUrl } from './daemon-url.js';
import { resolveArchifyBin } from './services/archify-runtime.js';
import {
  CliAuthError,
  KEY_NOT_STORED_NOTE,
  formatGitLabAccess,
  formatGitLabGroups,
  formatMergePolicy,
  formatWhoami,
  formatWorkspaceSettings,
  installCliDaemonAuth,
  installCliDaemonSessionAuth,
  resolveCliBearer,
  resolveCliSessionCookie,
  signInOptionsText,
} from './cli-auth.js';
import { SidecarFactory } from '@open-design/sidecar';
import { APP_KEYS, SIDECAR_MESSAGES } from '@open-design/sidecar-proto';
import { applyOpenTabsCloseAction, CHAT_ATTACHMENTS_DIR, isGitLabVisibility, normalizeGitLabProjectCreationLevel, ownReviewStatus, projectCreationRefusal, CREDENTIAL_ENV_NAMES, EXPORT_FORMATS, EXPORT_IMAGE_FORMATS, mediaFailureNextStep, normalizeWorkspaceMergePolicy, parseMaskedCredentialPlaceholder, buildSpecDocGenerationPrompt, defaultSpecDocPath, SPEC_DOC_SKILL_ID, WORKSPACE_DESIGN_SYSTEM_DEFAULT_PATH } from '@open-design/contracts';
import type { ArtifactLintFinding, DesignConformanceReport, DesignConformanceSources, LintArtifactCliResultEnvelope, LintArtifactRequest, LintArtifactResponse, LintFailOn, OwnReviewStatusSummary, ProjectFileConformanceResponse } from '@open-design/contracts';
import type {
  CopyPagesResult,
  WorkUpdateResult,
  ProjectHistoryCompareResponse,
  ProjectHistoryResponse,
  ProjectVersionDetail,
  ProjectVersionFilesResponse,
  ProjectVersionSummary,
  ProjectWorkResponse,
  ResolutionSession,
  ResolveAcceptResult,
  ResolveCombineResponse,
  RestoreProjectVersionResponse,
  WorkLine,
} from '@open-design/contracts';
import { formatDependents, formatDsFinish, formatDsPublishResult, formatDsRepairCheck, formatDsRepairResult, formatUpdates, formatUpgradeJobs, formatVersions } from './services/design-systems/gitlab/cli-format.js';
import { formatAnnotateResult, formatPageComponents } from './services/design-components/cli-format.js';
import { formatBasedOn, formatTemplatePages } from './services/design-templates/cli-format.js';
import { formatVariantAxes, formatVariantPlan, formatVariantSnapshotResult, formatVariantsIndex } from './services/variant-expansion/cli-format.js';
import { SCAFFOLD_STEP_COPY, formatBranches, formatCompare, formatConnectPlan, formatConnectResult, formatHistory, formatPreflight, formatPublishResult, formatRestorePlan, formatReview, formatReviewActionResult, formatReviewList, formatReviewMergePlan, formatResolveAcceptPlan, formatResolveAcceptResult, formatResolveStatus, formatScaffoldStatus, formatVersionFiles, formatVersionRow, formatWork, formatWorkLine, workLineName } from './services/project-history/cli-format.js';
import { buildExportCliRequestBody, buildExportCliResultEnvelope, resolveExportCliDeckMode } from './export-cli-request.js';
import { exportRoutePath } from './export-cli-routing.js';
import {
  AGENT_SLUGS,
  isAgentSlug,
  planAgentInstall,
  applyJsonInstall,
  removeJsonInstall,
} from './mcp-agent-install.js';
import { resolveMcpWorkspaceContext } from './mcp-workspace-context.js';

const argv = process.argv.slice(2);

const RESUME_CONTINUE_PROMPT =
  'The previous turn was interrupted by a transient failure. ' +
  'If your last response was cut off, continue it from where you left off ' +
  'and keep any work already completed; otherwise complete the original ' +
  'request. Inspect the current project files as needed before making ' +
  'further changes.';

// ---- Subcommand router ----------------------------------------------------
//
// `od` is two CLIs glued together:
//   - default mode: starts the daemon + opens the web UI.
//   - `od media …`: a thin client that POSTs to the running daemon. This
//     is what the code agent invokes from inside a chat to actually
//     produce image / video / audio bytes (the unifying contract).
//
// We dispatch on the first positional argument so flags like --port keep
// working unchanged. Subcommand routing is keyword-based; flags are
// parsed inside each handler.

// Flags accepted by `od media generate`. Whitelisted so a hallucinated
// `--length 5` from the LLM fails fast instead of silently no-op'ing
// while we route a bogus body to the daemon.
//
// Hoisted to the top of the module *before* the subcommand dispatch
// below: top-level `await SUBCOMMAND_MAP[first](rest)` runs runMedia
// synchronously during module evaluation, and runMedia references these
// `const` Sets — leaving them at the bottom of the file would hit the
// TDZ ("Cannot access 'MEDIA_GENERATE_STRING_FLAGS' before
// initialization") and crash every `od media …` invocation.
const MEDIA_GENERATE_STRING_FLAGS = new Set([
  'project',
  'workspace',
  'workspace-member',
  'surface',
  'model',
  'prompt',
  'prompt-file',
  'output',
  'aspect',
  'quality',
  'resolution',
  'length',
  'duration',
  'prompt-influence',
  'voice',
  'audio-kind',
  'composition-dir',
  'image',
  'daemon-url',
  'language',
]);
const MEDIA_GENERATE_BOOLEAN_FLAGS = new Set([
  'help',
  'h',
  'loop',
]);
const MEDIA_SCAFFOLD_STRING_FLAGS = new Set([
  'project',
  'workspace',
  'workspace-member',
  'composition-dir',
  'daemon-url',
]);
const MEDIA_SCAFFOLD_BOOLEAN_FLAGS = new Set(['help', 'h', 'json']);

const MCP_STRING_FLAGS = new Set([
  'daemon-url',
]);
const MCP_BOOLEAN_FLAGS = new Set([
  'help',
  'h',
]);

// Hoisted next to MCP_*_FLAGS for the same TDZ reason as the MEDIA flags
// above: `od mcp install <agent>` dispatches through SUBCOMMAND_MAP during
// top-level module evaluation, and runMcpInstall references these `const`
// Sets — defining them next to runMcpInstall lower in the file would hit
// the TDZ.
const MCP_INSTALL_STRING_FLAGS = new Set([
  'daemon-url',
  'name',
]);
const MCP_INSTALL_CLI_PROBE_FLAG = 'open-design-cli-probe';
const MCP_INSTALL_CLI_PROBE_TOKEN = 'open-design-cli:mcp-install:v1';
const MCP_INSTALL_BOOLEAN_FLAGS = new Set([
  'help',
  'h',
  MCP_INSTALL_CLI_PROBE_FLAG,
  'json',
  'print',
  'dry-run',
  'uninstall',
  'remove',
]);

const RESEARCH_SEARCH_STRING_FLAGS = new Set([
  'query',
  'max-sources',
  'daemon-url',
]);
const RESEARCH_SEARCH_BOOLEAN_FLAGS = new Set([
  'help',
  'h',
  'json',
]);

const PLUGIN_STRING_FLAGS = new Set([
  'daemon-url',
  'source',
  'inputs',
  'project',
  'conversation',
  'message',
  'agent',
  'model',
  'snapshot-id',
  'capabilities',
  'grant-caps',
  'before',
  'trust',
  'tag',
  'policy',
  'version',
  'reason',
  'catalog',
  'host',
  'name',
  'workspace',
  'workspace-member',
]);
const PLUGIN_PROJECT_RESOURCE_STRING_FLAGS = new Set([
  ...PLUGIN_STRING_FLAGS,
  'workspace',
  'workspace-member',
]);
const PLUGIN_BOOLEAN_FLAGS = new Set([
  'help',
  'h',
  'json',
  'revoke',
  'follow',
  'strict',
]);

// Hoist flag set bindings consumed by handlers reachable through
// the top-of-file dispatcher. The dispatch block runs synchronously
// during module load; any const declared further down the file is
// still in TDZ when the handler executes, so `od status` /
// `od atoms list` / etc. would crash with `Cannot access X before
// initialization`.
const DAEMON_STRING_FLAGS = new Set([
  'daemon-url', 'port', 'host',
]);
const DAEMON_BOOLEAN_FLAGS = new Set([
  'help', 'h', 'json', 'headless', 'serve-web', 'no-open',
]);
const LIBRARY_STRING_FLAGS = new Set([
  'daemon-url', 'query', 'tag', 'workspace', 'workspace-member',
]);
const LIBRARY_BOOLEAN_FLAGS = new Set(['help', 'h', 'json']);
// `od library …` (OD Library asset registry). Hoisted so the dispatcher can
// parse flags without hitting a temporal-dead-zone on these sets.
const LIBRARY_ASSET_STRING_FLAGS = new Set([
  'daemon-url', 'kind', 'tag', 'source', 'date', 'query', 'project', 'label', 'out', 'dir',
  'workspace', 'workspace-member',
]);
const LIBRARY_ASSET_BOOLEAN_FLAGS = new Set(['help', 'h', 'json']);
const DIAGNOSTICS_STRING_FLAGS = new Set(['daemon-url', 'output']);
const DIAGNOSTICS_BOOLEAN_FLAGS = new Set(['help', 'h', 'json']);
const CONFIG_STRING_FLAGS = new Set(['daemon-url', 'value', 'value-json', 'value-file']);
const CONFIG_BOOLEAN_FLAGS = new Set(['help', 'h', 'json']);
const AUTH_STRING_FLAGS = new Set(['daemon-url', 'key-file', 'min-access-level', 'from', 'session-file']);
const AUTH_BOOLEAN_FLAGS = new Set(['help', 'h', 'json', 'no-open', 'from-keychain', 'dry-run', 'cancel', 'device']);
const LOGIN_FILE_AGENTS = new Set(['codex', 'claude', 'cursor-agent', 'antigravity']);
/** Mirrors contracts `AGENT_LOGIN_AGENTS` (interactive login in a login Pod). */
const AGENT_LOGIN_CLI_AGENTS = new Set(['codex', 'claude', 'cursor-agent', 'antigravity']);
// F12a: `od settings | secret | keys` (per-user hub account, `/api/user/*`).
const HUB_USER_STRING_FLAGS = new Set(['daemon-url', 'json-file', 'value-file', 'revision', 'retries']);
const HUB_USER_BOOLEAN_FLAGS = new Set(['help', 'h', 'json', 'replace']);
// P1 `od credential …` (declared up here: SUBCOMMAND_MAP dispatches during module evaluation).
const CREDENTIAL_CLI_STRING_FLAGS = new Set([
  'daemon-url', 'secret-file', 'name', 'kind', 'agents', 'env-name', 'settings-file', 'scope', 'runner',
  'project', 'workspace', 'credential', 'model-mapping-file', 'limit', 'agent',
]);
const CREDENTIAL_CLI_BOOLEAN_FLAGS = new Set(['help', 'h', 'json']);
const COLLAB_STRING_FLAGS = new Set([
  'daemon-url', 'project', 'member', 'name', 'role', 'client-id', 'sequence', 'design-system',
  'workspace', 'workspace-member',
]);
const COLLAB_BOOLEAN_FLAGS = new Set(['help', 'h', 'json']);
const MESSAGE_CENTER_STRING_FLAGS = new Set([
  'daemon-url',
  'locale',
  'filter',
  'limit',
  'cursor',
]);
const MESSAGE_CENTER_BOOLEAN_FLAGS = new Set(['help', 'h', 'json']);
const PROJECT_STRING_FLAGS = new Set([
  'daemon-url', 'name', 'skill', 'design-system', 'plugin', 'metadata-json',
  'pending-prompt', 'project', 'conversation', 'message', 'prompt',
  'prompt-file', 'task-execution', 'path', 'dir', 'as', 'url',
  'client-request-id',
  'agent', 'model', 'service-tier', 'snapshot-id', 'inputs', 'grant-caps', 'editor',
  'title', 'label', 'against', 'seed-from', 'fork-after', 'mode',
  'source', 'out', 'limit', 'cursor', 'expect-current',
  'gitlab-group', 'slug', 'note-file', 'note', 'kind', 'suggestion', 'resolve', 'reopen',
  'from', 'line',
  'existing-repository', 'expected-local-version', 'expected-remote-version', 'search',
  'expect-head',
  'ds-version', 'ds-notes-file',
]);
const FLOW_STRING_FLAGS = new Set(['project', 'id', 'request-file', 'expected-revision', 'daemon-url', 'workspace', 'workspace-member', 'member', 'entry', 'file', 'max-elements', 'time-budget-ms', 'html']);
const FLOW_BOOLEAN_FLAGS = new Set(['force', 'json', 'help', 'observe', 'auto']);
const PROJECT_RESOURCE_STRING_FLAGS = new Set([
  ...PROJECT_STRING_FLAGS,
  'request-file',
  'workspace',
  'workspace-member',
  // 引用: `od run start --quote <conversationId>[:<messageId>][,…]`.
  'quote',
]);
const PROJECT_BOOLEAN_FLAGS = new Set(['help', 'h', 'json', 'follow', 'thumbnail', 'yes', 'force', 'gitlab-personal', 'wait', 'dry-run', 'preview', 'files']);
/** `od files`: the project flags plus `upload --attachment`. */
const FILES_BOOLEAN_FLAGS = new Set([...PROJECT_BOOLEAN_FLAGS, 'attachment']);
// `od page …` (H2 component annotations). Declared here, above
// SUBCOMMAND_MAP, because dispatch runs during module evaluation.
const PAGE_STRING_FLAGS = new Set(['daemon-url', 'workspace', 'workspace-member', 'template', 'design-system', 'agent', 'model', 'prompt', 'prompt-file', 'message', 'conversation', 'axis', 'max', 'states', 'state', 'spec-state', 'viewport']);
const PAGE_BOOLEAN_FLAGS = new Set(['help', 'h', 'json', 'dev', 'follow', 'plan', 'generate', 'copy']);
// F14h `od ds …` — declared beside the other flag sets: the dispatch at the top of the module runs before later `const`s initialize.
const DS_STRING_FLAGS = new Set(['daemon-url', 'workspace', 'workspace-member', 'version', 'notes-file', 'project', 'to', 'group', 'title', 'slug', 'source']);
const DS_BOOLEAN_FLAGS = new Set(['help', 'h', 'json', 'all', 'review', 'apply', 'refresh', 'follow', 'pin', 'check', 'yes', 'clear']);
const WORKSPACE_STRING_FLAGS = new Set([
  'model',
  'daemon-url', 'workspace', 'view', 'visibility', 'owner', 'project', 'name', 'path',
  'member', 'role', 'username', 'access-role', 'app-user', 'lifecycle-state',
  'member-status', 'can-share-projects', 'can-write-synced-files',
  'workspace-type', 'approvals', 'key-file', 'group', 'parent',
]);
const WORKSPACE_BOOLEAN_FLAGS = new Set(['help', 'h', 'json', 'force']);
// `od templates …` mirrors NewProjectPanel / ExamplesTab. Same surface,
// same /api/templates store. The CLI form is the embeddability contract:
// external agents (hermes-agent, openclaw, ...) can snapshot, list, or
// remove user-saved project templates without going through the web UI.
const TEMPLATES_STRING_FLAGS = new Set([
  'daemon-url', 'name', 'description',
]);
const TEMPLATES_BOOLEAN_FLAGS = new Set(['help', 'h', 'json']);
// `od automation …` mirrors the Automations tab. Same surface, same
// /api/routines store. The CLI form is the embeddability contract:
// external agents (hermes-agent, openclaw, etc.) can drive OpenDesign
// automations headlessly without going through the web UI.
const AUTOMATION_STRING_FLAGS = new Set([
  'daemon-url', 'name', 'prompt', 'prompt-file', 'schedule', 'target',
  'project', 'skill', 'agent', 'limit', 'plugin',
  'status', 'reason', 'template', 'source-kind', 'source-ref', 'title',
  'body', 'body-file', 'compression', 'sensitivity', 'account',
  'candidate-sinks', 'memory-type',
]);
const AUTOMATION_BOOLEAN_FLAGS = new Set([
  'help', 'h', 'json', 'disabled', 'enabled',
]);
const MEMORY_STRING_FLAGS = new Set([
  'daemon-url', 'name', 'description', 'type', 'body', 'body-file',
  // `od memory profile set` reads structured fields verbatim and/or a prose
  // body; `--field "Label=Value"` is repeatable (scanned manually below since
  // parseFlags collapses duplicate keys). `--prompt-file <path|->` mirrors the
  // long-prose embeddability contract used by `od automation`/`od brand`.
  'field', 'prompt-file', 'assertion', 'check', 'rationale',
  // `od memory rule suggest` distils annotations into rule proposals: a single
  // `--note` plus optional target context, or a `--prompt-file` carrying a JSON
  // array of annotations / newline-separated notes.
  'note', 'target', 'file', 'current-text',
  // `od memory config` toggles accept true|false values (string, not boolean)
  // so an agent can set OR clear a hook in one shape: `--profile false`.
  'enabled', 'profile', 'rewrite', 'verify', 'extraction',
]);
const MEMORY_BOOLEAN_FLAGS = new Set([
  'help', 'h', 'json',
]);
const SHARE_STRING_FLAGS = new Set([
  'daemon-url', 'url', 'title', 'text', 'copy-text', 'locale', 'platform',
]);
const SHARE_BOOLEAN_FLAGS = new Set([
  'help', 'h', 'json',
]);
// Defined near the top because `runFigma` is reachable through the
// top-of-file SUBCOMMAND_MAP dispatch during module evaluation; a `const`
// further down would still be in TDZ when the handler reads it.
const FIGMA_STRING_FLAGS = new Set([
  'daemon-url', 'project', 'file', 'figma-url', 'notes', 'prompt', 'prompt-file',
]);
const FIGMA_PROJECT_RESOURCE_STRING_FLAGS = new Set([
  ...FIGMA_STRING_FLAGS,
  'workspace',
  'workspace-member',
]);
const FIGMA_BOOLEAN_FLAGS = new Set([
  'help', 'h', 'json', 'build',
]);
// `od brand …` mirrors the Brands library + New Brand modal. Same surface,
// same /api/brands store. The CLI form is the embeddability contract: an
// external agent (hermes-agent, openclaw, scripted job) can extract, list,
// inspect, and remove brands headlessly without rendering the web UI.
// Hoisted next to the other dispatch-touched flag sets because runBrand is
// reachable through the top-of-file SUBCOMMAND_MAP dispatch, which runs during
// module evaluation — a const declared further down would still be in TDZ.
const BRAND_STRING_FLAGS = new Set([
  'daemon-url', 'prompt-file', 'project', 'locale',
  'html-file', 'css-file', 'base-url',
]);
const BRAND_BOOLEAN_FLAGS = new Set([
  'help', 'h', 'json',
]);
const AGENT_STRING_FLAGS = new Set(['daemon-url', 'key-file']);
const AGENT_BOOLEAN_FLAGS = new Set(['help', 'h', 'json']);
const STRATEGY_STRING_FLAGS = new Set(['daemon-url']);
const STRATEGY_BOOLEAN_FLAGS = new Set(['help', 'h', 'json']);
// Hoisted because `runAutomation` is reachable through the top-of-file
// SUBCOMMAND_MAP dispatch, which runs during module evaluation —
// any `const` declared further down would still be in TDZ when
// `parseScheduleFlag` reads this map. Same reason the other dispatch-
// touched constants live near the top.
const AUTOMATION_WEEKDAY_TOKENS = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};
const RECOVERABLE_EXIT_CODES = {
  'daemon-not-running':       64,
  'plugin-not-found':         65,
  'snapshot-not-found':       65,
  'capabilities-required':    66,
  'missing-input':            67,
  'project-not-found':        68,
  'run-not-found':            69,
  'provider-not-configured':  70,
  'plugin-requires-daemon':   71,
  'snapshot-stale':           72,
  'desktop-auth-pending':     74,
  'desktop-import-token-rejected': 75,
};
const PLUGIN_LIST_FILTER_FLAGS = new Set([
  ...PLUGIN_STRING_FLAGS,
  'task-kind', 'mode', 'tag', 'trust',
]);
const PLUGIN_LIST_BOOLEAN_FLAGS = new Set([
  ...PLUGIN_BOOLEAN_FLAGS,
  'bundled', 'no-bundled',
]);

const SUBCOMMAND_MAP = {
  agent: runAgent,
  artifacts: runArtifacts,
  media: runMedia,
  mcp: runMcp,
  usage: async (args) => { process.exitCode = await runUsageCli(args, { baseUrl: cliDaemonBaseUrl, readFile: (file) => readFile(file, 'utf8') }); },
  prefs: async (args) => { process.exitCode = await runPrefsCli(args, { baseUrl: cliDaemonBaseUrl }); },
  // P2: GitHub Copilot / custom gateway credentials, same routes as the web settings.
  provider: async (args) => { process.exitCode = await runProviderCli(args, { baseUrl: cliDaemonBaseUrl, readFile: readCliKeyFile }); },
  auth: runAuth,
  // B10: team comments, same routes as the web comment panel.
  comment: async (args) => { process.exitCode = await runCommentCli(args, { baseUrl: cliDaemonBaseUrl, readBody: async (file) => readCliKeyFile(file) }); },
  comments: async (args) => { process.exitCode = await runCommentCli(args, { baseUrl: cliDaemonBaseUrl, readBody: async (file) => readCliKeyFile(file) }); },
  collab: runCollab,
  'message-center': runMessageCenter,
  research: runResearch,
  // #27: read other repositories on the configured GitLab as the signed-in user (read-only).
  gitlab: async (args) => { process.exitCode = await runGitLabCli(args, { baseUrl: cliDaemonBaseUrl }); },
  // docs/next/feishu.md: the caller's own Feishu link, same routes as Settings → Account & keys.
  // Loaded on use so `od --help` keeps its cold-start budget.
  feishu: async (args) => {
    const { runFeishuCli } = await import('./cli/feishu.js');
    process.exitCode = await runFeishuCli(args, {
      baseUrl: cliDaemonBaseUrl,
      confirm: async (question) => {
        const { createInterface } = await import('node:readline/promises');
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        try {
          return /^y(es)?$/i.test((await rl.question(question)).trim());
        } finally {
          rl.close();
        }
      },
    });
  },
  // H6: the developer handoff package, same read as MCP get_handoff and the "开发交付包" export.
  handoff: async (args) => { process.exitCode = await runHandoffCli(args, { baseUrl: cliDaemonBaseUrl }); },
  plugin: runPlugin,
  marketplace: runMarketplace,
  share: runShare,
  brand: runBrand,
  brands: runBrand,
  project: runProject,
  workbench: async (args) => {
    const { runWorkbenchCli } = await import('./cli/workbench.js');
    const code = await runWorkbenchCli(args, {
      baseUrl: cliDaemonBaseUrl,
      readRequestFile: readCliKeyFile,
    });
    await flushStreamsAndExit(code);
  },
  page: async (a) => { const code = await runPage(a); if (code !== 0) process.exitCode = code; },
  strategy: runStrategy,
  workspace: runWorkspace,
  automation: runAutomation,
  automations: runAutomation,
  memory: runMemory,
  run: runRun,
  files: runFiles,
  templates: runTemplates,
  conversation: runConversation,
  chat: runChat,
  daemon: runDaemon,
  atoms: runAtoms,
  skill: runSkills,
  skills: runSkills,
  'design-systems': runDesignSystems,
  ds: async (a) => { const code = await runDs(a); if (code !== 0) process.exitCode = code; },
  resource: runResource,
  craft: runCraft,
  diagnostics: runDiagnostics,
  export: runExport,
  lint: runLint,
  doc: runDoc,
  diagram: runDiagram,
  status: runStatus,
  version: runVersion,
  'whats-new': runWhatsNew,
  doctor: runDoctor,
  config: runConfig,
  library: runLibrary,
  figma: runFigma,
  settings: (a) => runHubUser('settings', a),
  secret: (a) => runHubUser('secret', a),
  keys: (a) => runHubUser('keys', a),
  credential: (a) => runCredential(a),
  credentials: (a) => runCredential(a),
};

function printStrategyHelp() {
  console.log(publicCliHelp(`Usage:
  od strategy rollout status [--json] [--daemon-url <url>]

Report which OD Next mode this daemon is running and which authority chose it.

OD Next runs by default; this installation opts out of it here:

  od config set odNextStrategyMode off       Opt out; takes effect next run.
  od config set odNextStrategyMode active    Opt back in.

Status names the authority in effect (env / app_config / default), which the
mode alone does not: leaving it unset and saving 'off' produce opposite routes.

Options:
  --json                   Emit the daemon response as JSON.
  --daemon-url <url>       Override the Open Design daemon HTTP base.`));
}

function printStrategyRolloutStatus(status) {
  console.log(`Strategy\t${status.strategyId}`);
  console.log(`Scope\t${status.scope}`);
  console.log(`Requested mode\t${status.requestedMode}`);
  if (status.requestedModeSource) console.log(`Requested by\t${status.requestedModeSource}`);
  console.log(`Effective mode\t${status.effectiveMode}`);
}

async function runStrategy(args) {
  if (
    args.length === 0
    || args[0] === 'help'
    || args.includes('--help')
    || args.includes('-h')
  ) {
    printStrategyHelp();
    process.exit(args.length === 0 ? 2 : 0);
  }
  const [area, action = 'status', ...rest] = args;
  // `reset` cleared the stop latch, and the latch is gone: nothing can disable
  // OD Next for an installation any more except that installation saving `off`.
  // Named here rather than left to the usage dump, because it has shipped in
  // every release since 0.21.0 and an operator who scripted it deserves to be
  // told what happened rather than shown a list it is missing from.
  //
  // It fails instead of succeeding as a no-op. The command meant "recover this
  // machine's rollout"; reporting success for a recovery that neither happened
  // nor can happen is the same lie the latch itself told, and this release is
  // removing that lie rather than relocating it.
  if (area === 'rollout' && action === 'reset') {
    console.error(
      'od strategy rollout reset was removed: the daemon-instance stop latch it '
      + 'cleared no longer exists, so there is nothing to reset.\n'
      + 'OD Next now runs unless this installation opts out. To opt out:\n'
      + '  od config set odNextStrategyMode off\n'
      + 'To check which authority decides the mode:\n'
      + '  od strategy rollout status',
    );
    process.exit(2);
  }
  if (area !== 'rollout' || action !== 'status') {
    printStrategyHelp();
    process.exit(2);
  }
  const flags = parseFlags(rest, {
    string: STRATEGY_STRING_FLAGS,
    boolean: STRATEGY_BOOLEAN_FLAGS,
  });
  const base = (await cliDaemonUrl(flags)).replace(/\/$/, '');
  const readStatus = async () => {
    let response;
    try {
      response = await fetch(`${base}/api/strategies/od-next/rollout`);
    } catch (error) {
      surfaceFetchError(error, base);
      process.exit(3);
    }
    if (!response.ok) return structuredHttpFailure(response);
    return response.json();
  };
  const payload = await readStatus();
  if (flags.json) return process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  printStrategyRolloutStatus(payload.status);
}

function printAgentHelp() {
  console.log(publicCliHelp(`Usage: od agent access [--json] [--daemon-url <url>]

The agents are a fixed list: Codex, Claude and Cursor. \`access\` shows, for
you, whether each is connected (not_connected | connected | login_expired),
how (api_key, login, provider, shared, local), and whether any is usable.
A run started with no usable agent is refused with AGENT_NOT_CONNECTED.

Connect an agent with your own key (od credential add --kind native-api-key),
login file (od auth push <agent>), interactive login
(od auth agent-login <codex|claude|cursor-agent|antigravity>) or gateway
(od credential add --kind custom-provider; Codex or Claude only).

Exit codes: 0 usable, 3 no usable agent, 2 usage.

Options:
  --json                  Print the AgentAccessResponse.
  --key-file <path>       Read the control key from a file.
  --daemon-url <url>      Override daemon URL.`));
}

async function runAgent(args) {
  let flags;
  try {
    flags = parseFlags(args, { string: AGENT_STRING_FLAGS, boolean: AGENT_BOOLEAN_FLAGS });
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  const positional = positionalArgs(args, AGENT_STRING_FLAGS);
  if (flags.help || flags.h || positional[0] === 'help') {
    printAgentHelp();
    return;
  }
  if (positional[0] !== 'access' || positional.length !== 1) {
    printAgentHelp();
    process.exit(2);
  }
  const base = await cliDaemonBaseUrl(flags);
  // Same bearer rule as the other per-user commands: inside a run the run's
  // tool token, otherwise the control key / key file / session the CLI resolves.
  const headers = { accept: 'application/json' };
  if (process.env.OD_TOOL_TOKEN) {
    headers.authorization = `Bearer ${process.env.OD_TOOL_TOKEN}`;
  } else {
    let bearer = null;
    try {
      bearer = await resolveAuthBearerFromArgs(args, flags);
    } catch (error) {
      if (error instanceof CliAuthError) {
        if (flags.json) process.stdout.write(`${JSON.stringify({ ok: false, error: { code: 'invalid-control-key', message: error.message } }, null, 2)}\n`);
        else console.error(error.message);
        process.exit(error.exitCode);
      }
      throw error;
    }
    if (bearer) headers.authorization = `Bearer ${bearer.token}`;
  }
  let response;
  try {
    response = await fetch(`${base}/api/agents/access`, { headers, cache: 'no-store' });
  } catch (error) {
    surfaceFetchError(error, base);
    process.exit(3);
  }
  if (!response.ok) {
    const failure = await peekApiFailure(response);
    if (failure.status === 404 && failure.code === 'HUB_LOGIN_REQUIRED') {
      console.error(hubLoginRequiredCliText());
      process.exit(2);
    }
    if (failure.status === 401 && failure.code === 'PRINCIPAL_REQUIRED') {
      console.error(signInOptionsText(base));
      process.exit(4);
    }
    return structuredHttpFailure(failure.response);
  }
  const body = await response.json();
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
  } else {
    for (const entry of body.agents ?? []) {
      const how = entry.via?.length ? ` via ${entry.via.join(', ')}` : '';
      const problem = entry.loginProblem ? ` (${entry.loginProblem})` : '';
      console.log(`${entry.agent.padEnd(13)} ${entry.state}${how}${problem}`);
    }
    if (!body.usable) {
      console.log(body.complete === false
        ? 'could not read every credential source; try again'
        : 'no usable agent: connect Codex, Claude or Cursor (od agent --help)');
    }
  }
  if (!body.usable && body.complete !== false) process.exit(3);
}

const EXPORT_STRING_FLAGS = new Set([
  'daemon-url', 'project', 'format', 'out', 'output', 'image-format', 'title', 'file',
  // Backwards-compatible no-ops. Older scripts may still pass these, but
  // export authority is derived from the project id by the daemon.
  'workspace', 'workspace-member',
]);
const EXPORT_BOOLEAN_FLAGS = new Set(['help', 'h', 'json', 'deck', 'page', 'no-deck']);
// EXPORT_FORMATS / EXPORT_IMAGE_FORMATS are the shared contract DTO (single
// source of truth for the web/daemon/CLI export surface), imported above.

function printExportHelp() {
  console.log(publicCliHelp(`Usage:
  od export <file> --project <id> --format <fmt> [options]

Programmatic export of an HTML/deck artifact to standalone HTML, PDF, image,
or PPTX. Runs without model/agent calls. Standalone HTML works in a headless
daemon; visual formats require the desktop runtime's bundled Chromium.

Formats:  ${EXPORT_FORMATS.join(', ')}

Options:
  --project <id>           Project id (required)
  --format <fmt>           One of: ${EXPORT_FORMATS.join(' | ')} (required)
  --out <path>             Write the file here (defaults to the suggested name)
  --image-format <fmt>     png | jpeg (for --format image)
  --deck                   Treat the artifact as a multi-slide deck
  --page, --no-deck        Treat the artifact as a normal scrollable page
  --title <title>          Title used for metadata / default filename
  --json                   Print a machine-readable result envelope
  --daemon-url <url>       Override daemon URL

Examples:
  od export index.html --project p1 --format pdf --out page.pdf
  od export index.html --project p1 --format html --out standalone.html
  od export slide.html --project p1 --format image --image-format png --out slide.png
  od export deck.html --project p1 --format pptx --out deck.pptx`));
}

async function runExport(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    printExportHelp();
    process.exit(args.length === 0 ? 2 : 0);
  }
  let flags;
  try {
    flags = parseFlags(args, { string: EXPORT_STRING_FLAGS, boolean: EXPORT_BOOLEAN_FLAGS });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const pos = positionalArgs(args, EXPORT_STRING_FLAGS);
  const file = flags.file || pos[0];
  const projectId = flags.project || process.env.OD_PROJECT_ID;
  const format = flags.format;
  if (!file || !projectId || !format) {
    printExportHelp();
    process.exit(2);
  }
  if (!(EXPORT_FORMATS as readonly string[]).includes(format)) {
    console.error(`invalid --format: ${format} (expected ${EXPORT_FORMATS.join(' | ')})`);
    process.exit(2);
  }
  if (flags['image-format'] && !(EXPORT_IMAGE_FORMATS as readonly string[]).includes(flags['image-format'])) {
    console.error(`invalid --image-format: ${flags['image-format']} (expected ${EXPORT_IMAGE_FORMATS.join(' | ')})`);
    process.exit(2);
  }
  if (flags['image-format'] && format !== 'image') {
    console.error('--image-format is only valid with --format image');
    process.exit(2);
  }
  const base = await cliDaemonBaseUrl(flags);
  const token = process.env.OD_TOOL_TOKEN;
  const requestHeaders = token
    ? { authorization: `Bearer ${token}` }
    : {};
  // Visual formats rasterize through the desktop screenshot renderer so the
  // CLI matches the UI exactly. In particular `pdf` uses `/export/pdf-image`
  // (one raster page per deck slide / per viewport for a page) — NOT the generic
  // `/export` vector `printToPDF` path, which drops CJK glyphs in the packaged
  // runtime and is the bug this feature exists to avoid.
  const exportPath = exportRoutePath(format);
  let deckMode;
  try {
    deckMode = resolveExportCliDeckMode({
      format,
      deck: flags.deck === true,
      page: flags.page === true,
      noDeck: flags['no-deck'] === true,
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  const requestBody = buildExportCliRequestBody({
    fileName: file,
    format,
    deck: deckMode,
    ...(format === 'image' && flags['image-format'] ? { imageFormat: flags['image-format'] } : {}),
    ...(flags.title ? { title: flags.title } : {}),
  });
  let resp;
  try {
    resp = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/${exportPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...requestHeaders },
      body: JSON.stringify(requestBody),
    });
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const buffer = Buffer.from(await resp.arrayBuffer());
  let out = flags.out || flags.output;
  if (!out) {
    const cd = resp.headers.get('content-disposition') || '';
    const star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    const plain = /filename="([^"]+)"/i.exec(cd);
    if (star && star[1]) {
      try { out = decodeURIComponent(star[1]); } catch { out = plain && plain[1] ? plain[1] : null; }
    } else if (plain && plain[1]) {
      out = plain[1];
    }
    if (!out) {
      const ext = format === 'image'
        ? (flags['image-format'] === 'jpeg' ? 'jpg' : 'png')
        : format === 'pptx' ? 'pptx' : format === 'html' ? 'html' : 'pdf';
      out = `artifact.${ext}`;
    }
  }
  const { writeFile } = await import('node:fs/promises');
  await writeFile(out, buffer);
  if (flags.json) {
    return process.stdout.write(
      JSON.stringify(buildExportCliResultEnvelope({ path: out, bytes: buffer.length, format }), null, 2) + '\n',
    );
  }
  console.log(`wrote ${out} (${buffer.length} bytes)`);
}

const LINT_STRING_FLAGS = new Set(['daemon-url', 'file', 'html-file', 'fail-on', 'design-system', 'project']);
const LINT_BOOLEAN_FLAGS = new Set(['help', 'h', 'json', 'agent-message']);
const LINT_FAIL_ON_VALUES = ['p0', 'p1', 'p2', 'none'];

function printLintHelp() {
  console.log(publicCliHelp(`Usage:
  od lint <file.html|-> [options]

Run the daemon's anti-slop artifact linter (the same checks applied on
artifact save) against an HTML file, or stdin when the file is \`-\`.
Runs without model/agent calls; works against a headless daemon.

Exit codes: 0 clean at threshold · 1 findings at/above --fail-on ·
2 usage · 3 daemon unreachable.

Options:
  --file, --html-file <p>  Input path (alternative to the positional; \`-\` = stdin)
  --fail-on <sev>          p0 | p1 | p2 | none — exit 1 threshold (default p0)
  --design-system <id|dir> Also check design conformance (tokens, components,
                           :root contract) against a design system — by id as
                           the daemon knows it, or a local package folder with
                           tokens.css. The report is printed after the findings
                           and included as \`conformance\` in --json output.
  --project <id>           Resolve the design system from a project's binding
  --agent-message          Also print the <artifact-lint> block for agent splicing
  --json                   Print a machine-readable result envelope
  --daemon-url <url>       Override daemon URL

Design-conformance \`error\` issues also fail the command (exit 1) unless
--fail-on is \`none\`; \`warning\` issues never do.

Examples:
  od lint artifact.html
  od lint - < artifact.html --json
  od lint report.html --fail-on p1 --agent-message
  od lint page.html --design-system dce6-cloud-console --json
  od lint page.html --design-system ./design-systems/example`));
}

// CLI half of POST /api/artifacts/lint. The endpoint has been live since the
// linter landed, but without a subcommand it was unreachable from external
// agents — the exact gap the dual-track rule in AGENTS.md exists to prevent.
const DIAGRAM_TYPES = ['lifecycle', 'workflow', 'sequence', 'architecture', 'dataflow'];

async function runDiagram(args) {
  const [sub, type, input, output] = args.filter((a) => !a.startsWith('--'));
  const json = args.includes('--json');
  if (!sub || sub === 'help' || args.includes('--help') || args.includes('-h') || sub !== 'render' || !type || !input) {
    console.log(publicCliHelp(`Usage:
  od diagram render <${DIAGRAM_TYPES.join('|')}> <in.json> [out.html] [--json]

Renders Archify JSON (https://github.com/tt-a1i/archify) to a self-contained,
interactive HTML diagram. Validation errors are printed with a fix hint and
exit 1. Output defaults to <in>.html next to the input.`));
    process.exit(sub === 'help' || args.includes('--help') || args.includes('-h') ? 0 : 2);
  }
  if (!DIAGRAM_TYPES.includes(type)) {
    console.error(`unknown diagram type: ${type} (expected ${DIAGRAM_TYPES.join(' | ')})`);
    process.exit(2);
  }
  const bin = await resolveArchifyBin();
  if (!bin) {
    console.error('bundled Archify renderer not found (skills/prototype-spec-doc/vendor/archify); set OD_ARCHIFY_BIN');
    process.exit(3);
  }
  const path = await import('node:path');
  const out = output || input.replace(/\.json$/i, '') + '.html';
  const { spawnSync } = await import('node:child_process');
  // Archify resolves meta.output against cwd and insists it is relative:
  // run it from the input's directory with a relative output path.
  const cwd = path.dirname(path.resolve(input));
  const relOut = path.relative(cwd, path.resolve(out));
  const result = spawnSync(process.execPath, [bin, 'render', type, path.resolve(input), relOut], {
    cwd,
    encoding: 'utf8',
  });
  if (result.status === 0) {
    const { lstat, realpath, open, link, rename, unlink } = await import('node:fs/promises');
    const { randomUUID } = await import('node:crypto');
    const { parsePersistedManifest, validateArtifactManifestInput } = await import('./artifacts/manifest.js');
    const outputPath = await realpath(path.resolve(out));
    const projectRoot = await realpath(path.resolve(process.env.OD_PROJECT_DIR || process.cwd()));
    const relativeEntry = path.relative(projectRoot, outputPath).split(path.sep).join('/');
    const entry = relativeEntry && !relativeEntry.startsWith('../') && !path.isAbsolute(relativeEntry) ? relativeEntry : path.basename(outputPath);
    const target = `${outputPath}.artifact.json`;
    const existingStat = await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (existingStat && !existingStat.isFile()) throw new Error('Rendered diagram manifest must be a regular file');
    const previousBytes = await readFile(target, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    const previous = previousBytes === null ? null : parsePersistedManifest(previousBytes, entry);
    if (previousBytes !== null && !previous) throw new Error('Existing diagram manifest is invalid; preserving its bytes');
    // Preserve authored title, source/primary hints and custom metadata. The
    // producer owns only the new rendering semantics and standard exports.
    const manifest = validateArtifactManifestInput({ ...previous, version: 1, kind: 'diagram', renderer: 'html',
      title: previous?.title ?? path.basename(outputPath), entry, status: 'complete',
      exports: [...new Set([...(previous?.exports ?? []), 'html', 'pdf', 'zip'])],
      metadata: { ...previous?.metadata, generator: 'archify', diagramType: type, inferred: false } }, entry);
    if (!manifest.ok || !manifest.value) throw new Error('Could not register rendered diagram manifest');
    const pending = path.join(path.dirname(target), `.od-artifact-manifest-${randomUUID()}.tmp`);
    try {
      const file = await open(pending, 'wx', existingStat?.mode);
      try { await file.writeFile(JSON.stringify(manifest.value, null, 2)); await file.sync(); }
      finally { await file.close(); }
      if (previousBytes === null) await link(pending, target); // No-clobber creation.
      else {
        const currentBytes = await readFile(target, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
        if (currentBytes !== previousBytes) throw new Error('Diagram manifest changed during registration');
        await rename(pending, target);
      }
    } finally { await unlink(pending).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }
  const text = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  if (json) {
    process.stdout.write(JSON.stringify({ ok: result.status === 0, output: path.resolve(out), log: text }, null, 2) + '\n');
  } else if (text) {
    (result.status === 0 ? console.log : console.error)(text);
  }
  process.exitCode = result.status === 0 ? 0 : 1;
}

const DOC_STRING_FLAGS = new Set([
  'project', 'doc', 'id', 'notes', 'agent', 'daemon-url', 'workspace', 'workspace-member', 'member',
  'section', 'screen', 'status', 'answer', 'sections', 'model', 'conversation', 'retry',
]);
const DOC_BOOLEAN_FLAGS = new Set(['json', 'force', 'follow', 'yes', 'help', 'refresh', 'all', 'outdated', 'migrate']);

function printDocHelp() {
  console.log(publicCliHelp(`Usage:
  od doc generate --project <id> <page.html>... [--doc <path>] [--notes "<text>"]
                  [--agent <id>] [--follow] [--json]
      Start a run that writes a document-style prototype for the given pages
      (default path docs/<first-page>.spec.html). Same request as the viewer's
      "Spec doc" button.
  od doc snapshots status --project <id> --doc <path> [--json]
      List every snapshot reference as fresh / stale / missing / broken.
      Exits 3 when any row is not fresh.
  od doc snapshots sync --project <id> --doc <path> [--id <id>[,<id>...]] [--force] [--json]
      Re-render snapshot pictures from the prototype. Without --id only the
      non-fresh rows are rendered. Exits 1 when any row failed.
  od doc spec show --project <id> [--section <id> | --screen <id>] [--json]
      Print the requirement spec (docs/project.spec.json), a screen or one section.
      Exits 3 when the project only has an old-style project.spec.html.
  od doc spec outdated --project <id> [--refresh] [--json]
      Which sections a page or Flow change made stale. Exits 3 when any section is outdated.
  od doc spec update --project <id> (--all | --sections <id,…> | --outdated | --retry <runId>)
                     [--agent <id>] [--model <id>] [--conversation <id>] [--migrate] [--follow] [--json] [--yes]
      Start a run that (re)generates the requirement spec: --all writes the whole
      document, --sections only the named sections, --outdated the sections the
      current report lists (plus its new pages). --migrate turns an old-style
      docs/project.spec.html into the 2.0 spec (keeps it as project.spec.v1.html).
      Without --yes on a non-TTY it prints the plan and exits 2; --follow waits for
      the run and prints its delivery verdict. Exits 3 when --outdated finds nothing.
      --retry re-issues an ended document run's own request (the retry button).
  od doc spec remove-screen --project <id> <screenId> [--yes] [--json]
      Drop a screen whose page is gone (recorded as an edit version).
  od doc spec question --project <id> <qid> --status <open|answered|dropped> [--answer <text|->] [--json]
      Close or answer a question by hand (recorded as an edit version).
  od doc req digest --workspace <id> [--json]
      Every project of the department: requirements in review, pages to update, runs in progress.
  od doc req <list|new|rename|archive|unarchive> --project <id> [...]
  od doc req pages --project <id> [--page <file>] [--json]
      Without a requirement id: every linked page of the project, per requirement.
  od doc req [<req>] <status|versions|show|confirm|withdraw|draft|pages|align|write|design|sync|feishu> --project <id> [...]
  od doc req <req> reid --project <id> [--to <newId>] [--yes] [--json]
      Move your requirement to a new id (the way out of REQ_ID_COLLISION).
      The project's requirements (many per project, each with its own draft,
      review, confirmation and versions; \`main\` = docs/requirements.md): write
      one before any page, confirm it, design pages from one or several, see
      which pages a newer version made stale. \`od doc req --help\`.`));
}

function printSpecSummary(spec) {
  const lines = [`${spec.meta.title} · ${spec.meta.status} · ${spec.screens.length} screens · ${spec.fingerprint.slice(0, 12)}`];
  const sectionLine = (section) => `    ${section.kind.padEnd(13)} ${section.id}`;
  lines.push(`  flow: ${spec.flow.body.steps.length} steps`);
  for (const screen of spec.screens) {
    lines.push(`  ${screen.title} (${screen.file})${screen.retired ? ' [retired]' : ''}`);
    for (const kind of ['purpose', 'entryExit', 'annotations', 'stateMachine', 'fields', 'rules', 'acceptance', 'questions']) {
      if (screen.sections[kind]) lines.push(sectionLine(screen.sections[kind]));
    }
  }
  if (spec.questions) lines.push(`  questions: ${spec.questions.body.items.filter((q) => q.status === 'open').length} open`);
  console.log(lines.join('\n'));
}

function describeOutdatedReason(reason) {
  switch (reason.kind) {
    case 'page-changed': return `${reason.file} changed (${(reason.fromVersion ?? 'no version').slice(0, 8)} → ${(reason.toVersion ?? 'working').slice(0, 8)})`;
    case 'element-missing': return `${reason.file}: missing ${reason.elementIds.join(', ')}`;
    case 'page-missing': return `${reason.file} is gone`;
    case 'flow-changed': return 'Flow changed';
    case 'state-missing': return `${reason.file} state ${reason.state || '(default)'} retired`;
    case 'section-rejected': return `last regeneration rejected: ${reason.issue}`;
    case 'question-answered': return `answered: ${reason.questionIds.join(', ')}`;
    default: return reason.kind;
  }
}

async function runDocSpec(action, positionals, flags, base, headers, projectPath) {
  const specPath = `${projectPath}/spec`;
  const fail = async (resp, label) => {
    if (resp.status === 404) {
      const body = await resp.json().catch(() => null);
      if (body?.error?.code === 'SPEC_NOT_FOUND') {
        if (flags.json) process.stdout.write(JSON.stringify(body, null, 2) + '\n');
        else console.error(body.legacyHtml ? 'this project has an old-style docs/project.spec.html only; generate the 2.0 spec to use `od doc spec`' : 'this project has no requirement spec yet');
        process.exit(3);
      }
      if (body?.error?.code === 'SPEC_SECTION_NOT_FOUND' || body?.error?.code === 'SPEC_SCREEN_NOT_FOUND' || body?.error?.code === 'SPEC_QUESTION_NOT_FOUND') {
        if (flags.json) process.stdout.write(JSON.stringify(body, null, 2) + '\n');
        else console.error(`${body.error.message}; run \`od doc spec show --project ${flags.project}\` to list sections, screens and questions`);
        process.exit(4);
      }
    }
    return structuredHttpFailure(resp, label);
  };
  const getJson = async (url, label) => {
    let resp;
    try { resp = await fetch(url, { headers }); }
    catch (err) { surfaceFetchError(err, base); process.exit(3); }
    if (!resp.ok) return fail(resp, label);
    return resp.json();
  };
  if (action === 'show') {
    const query = flags.section ? `?section=${encodeURIComponent(flags.section)}` : flags.screen ? `?screen=${encodeURIComponent(flags.screen)}` : '';
    const data = await getJson(`${base}${specPath}${query}`, 'spec-show-failed');
    if (!data) return;
    if (flags.json || query) process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    else printSpecSummary(data);
    return;
  }
  if (action === 'outdated') {
    const data = await getJson(`${base}${specPath}/outdated${flags.refresh ? '?refresh=1' : ''}`, 'spec-outdated-failed');
    if (!data) return;
    if (flags.json) process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    else {
      if (data.sections.length === 0) console.log('every section is up to date');
      for (const row of data.sections) {
        console.log(`${row.id}\t${row.reasons.map(describeOutdatedReason).join('; ')}${row.suggestedWith?.length ? `\t(suggest: ${row.suggestedWith.join(', ')})` : ''}`);
      }
      for (const screen of data.newScreens) console.log(`new page\t${screen.file}\t${screen.title}`);
    }
    if (data.sections.length > 0) process.exitCode = 3;
    return;
  }
  if (action === 'update') {
    const selectors = [flags.all ? 'all' : null, flags.sections ? 'sections' : null, flags.outdated ? 'outdated' : null, flags.retry ? 'retry' : null].filter(Boolean);
    if (selectors.length !== 1) { console.error('usage: od doc spec update --project <id> (--all | --sections <id,…> | --outdated | --retry <runId>) [--migrate] [--follow] [--json] [--yes]'); process.exit(2); }
    if (flags.migrate && !flags.all) { console.error('--migrate is a full generation: pass it with --all'); process.exit(2); }
    const body = { mode: 'full', baseFingerprint: null };
    let planLines = [];
    if (flags.retry) {
      // The daemon re-issues that run's own request against the current spec.
      body.retryOfRunId = String(flags.retry);
      planLines = [`retry the requirement-spec run ${flags.retry} with its original request`];
    } else if (flags.outdated || flags.sections) {
      const report = await getJson(`${base}${specPath}/outdated`, 'spec-outdated-failed');
      if (!report) return;
      body.mode = 'sections';
      body.baseFingerprint = report.specFingerprint;
      if (flags.outdated) {
        body.sectionIds = report.sections.map((row) => row.id);
        if (report.newScreens.length > 0) body.newScreens = report.newScreens;
        body.reason = report.sections.map((row) => ({ sectionId: row.id, reasons: row.reasons }));
        if (body.sectionIds.length === 0 && report.newScreens.length === 0) {
          if (flags.json) process.stdout.write(JSON.stringify({ upToDate: true, specFingerprint: report.specFingerprint }, null, 2) + '\n');
          else console.log('every section is up to date; nothing to regenerate');
          process.exit(3);
        }
        planLines = report.sections.map((row) => `${row.id}\t${row.reasons.map(describeOutdatedReason).join('; ')}`);
        for (const screen of report.newScreens) planLines.push(`new page\t${screen.file}\t${screen.title}`);
      } else {
        body.sectionIds = String(flags.sections).split(',').map((v) => v.trim()).filter(Boolean);
        if (body.sectionIds.length === 0) { console.error('--sections needs at least one section id'); process.exit(2); }
        body.reason = report.sections.filter((row) => body.sectionIds.includes(row.id)).map((row) => ({ sectionId: row.id, reasons: row.reasons }));
        planLines = body.sectionIds.map((id) => { const row = report.sections.find((r) => r.id === id); return `${id}\t${row ? row.reasons.map(describeOutdatedReason).join('; ') : 'up to date (regenerate anyway)'}`; });
      }
    } else {
      // --all: an existing spec is the base (CAS); a missing one needs null; an old HTML document is migrated with --migrate.
      let resp;
      try { resp = await fetch(`${base}${specPath}`, { headers }); }
      catch (err) { surfaceFetchError(err, base); process.exit(3); }
      if (resp.ok) {
        const spec = await resp.json();
        body.baseFingerprint = spec.fingerprint;
        if (flags.migrate) { console.error('this project already has a 2.0 spec; run without --migrate'); process.exit(2); }
        planLines = [`regenerate the whole spec (${spec.screens.length} screens, base ${String(spec.fingerprint).slice(0, 12)})`];
      } else if (resp.status === 404) {
        const notFound = await resp.json().catch(() => null);
        if (notFound?.error?.code !== 'SPEC_NOT_FOUND') return fail(resp, 'spec-update-failed');
        if (notFound.legacyHtml && !flags.migrate) console.error('note: this project has an old-style docs/project.spec.html; pass --migrate to keep its snapshot ids (it is kept as docs/project.spec.v1.html)');
        if (flags.migrate && !notFound.legacyHtml) { console.error('nothing to migrate: docs/project.spec.html does not exist'); process.exit(2); }
        if (flags.migrate) body.migrateFrom = 'docs/project.spec.html';
        planLines = [flags.migrate ? 'migrate docs/project.spec.html into the 2.0 spec' : 'generate the requirement spec'];
      } else {
        return fail(resp, 'spec-update-failed');
      }
    }
    if (flags.agent) body.agentId = flags.agent;
    if (flags.model) body.model = flags.model;
    if (flags.conversation) body.conversationId = flags.conversation;
    if (!flags.yes && !process.stdin.isTTY) {
      console.error(`would start a requirement-spec run (${body.mode}):`);
      for (const line of planLines) console.error(`  ${line}`);
      console.error('pass --yes to confirm');
      process.exit(2);
    }
    let resp;
    try {
      resp = await fetch(`${base}${specPath}/update`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    } catch (err) { surfaceFetchError(err, base); process.exit(3); }
    if (!resp.ok) {
      if (resp.status === 409) {
        const conflict = await resp.json().catch(() => null);
        if (conflict?.error?.code === 'SPEC_BASE_STALE' || conflict?.error?.code === 'SPEC_UPDATE_BUSY') {
          if (flags.json) process.stdout.write(JSON.stringify(conflict, null, 2) + '\n');
          else console.error(conflict.error.code === 'SPEC_UPDATE_BUSY' ? `a requirement-spec run is already in progress (${conflict.runId ?? 'unknown run'}); wait for it or follow it with od run watch` : 'the spec changed since the report was computed; run again to use the fresh report');
          process.exit(4);
        }
      }
      return fail(resp, 'spec-update-failed');
    }
    const data = await resp.json();
    if (flags.json && !flags.follow) { process.stdout.write(JSON.stringify({ ...data, request: body }, null, 2) + '\n'); return; }
    // With --json the whole of stdout is machine-readable; the progress line goes to stderr.
    (flags.json ? console.error : console.log)(`[doc] started ${data.runId} (${body.mode}${body.sectionIds ? `, ${body.sectionIds.length} sections` : ''})`);
    if (flags.follow) {
      await streamRunEvents(base, data.runId, headers);
      let status;
      try { status = await (await fetch(`${base}/api/runs/${encodeURIComponent(data.runId)}`, { headers })).json(); }
      catch { status = null; }
      const delivery = status?.projectDocumentDelivery ?? null;
      // One line, like the event lines before it, so a pipe can take the last line as the verdict.
      if (flags.json) process.stdout.write(JSON.stringify({ ...data, request: body, status: status?.status ?? null, projectDocumentDelivery: delivery }) + '\n');
      else if (delivery) {
        console.log(`[doc] ${delivery.status}${delivery.issues.length ? ` (${delivery.issues.join(', ')})` : ''}`);
        for (const row of delivery.sections ?? []) console.log(`  ${row.outcome.padEnd(9)}\t${row.id}${row.issue ? `\t${row.issue}` : ''}`);
        for (const file of delivery.written ?? []) console.log(`  wrote\t${file}`);
      } else {
        console.log(`[doc] run ${status?.status ?? 'ended'} without a delivery verdict`);
      }
      if (!delivery || delivery.status === 'incomplete') process.exitCode = 1;
    }
    return;
  }
  if (action === 'remove-screen') {
    const screenId = positionals[0];
    if (!screenId) { console.error('usage: od doc spec remove-screen --project <id> <screenId> [--yes]'); process.exit(2); }
    if (!flags.yes && !process.stdin.isTTY) {
      console.error(`would remove screen ${screenId} from the requirement spec; pass --yes to confirm`);
      process.exit(2);
    }
    let resp;
    try { resp = await fetch(`${base}${specPath}/screens/${encodeURIComponent(screenId)}`, { method: 'DELETE', headers }); }
    catch (err) { surfaceFetchError(err, base); process.exit(3); }
    if (!resp.ok) return fail(resp, 'spec-remove-screen-failed');
    const data = await resp.json();
    if (flags.json) process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    else console.log(`removed ${screenId}; ${data.screens.length} screens remain`);
    return;
  }
  if (action === 'question') {
    const qid = positionals[0];
    if (!qid || !flags.status) { console.error('usage: od doc spec question --project <id> <qid> --status <open|answered|dropped> [--answer <text|->]'); process.exit(2); }
    let answer = flags.answer;
    if (answer === "-") answer = (await readStdinUtf8()).trim();
    let resp;
    try {
      resp = await fetch(`${base}${specPath}/questions/${encodeURIComponent(qid)}`, {
        method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ status: flags.status, ...(answer !== undefined ? { answer } : {}) }),
      });
    } catch (err) { surfaceFetchError(err, base); process.exit(3); }
    if (!resp.ok) return fail(resp, 'spec-question-failed');
    const data = await resp.json();
    if (flags.json) process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    else console.log(`question ${qid} → ${flags.status}`);
    return;
  }
  console.error(`unknown subcommand: od doc spec ${action ?? ''}`);
  process.exit(2);
}

function printSnapshotRows(rows) {
  for (const row of rows) {
    const where = [row.ref.src, row.ref.state ? `state=${row.ref.state}` : null, row.ref.selector].filter(Boolean).join(' ');
    console.log(`${row.status.padEnd(8)}\t${row.ref.id}\t${where}`);
  }
}

async function runDoc(args) {
  // Document-first: `od doc req …` (the requirements document) parses its own flags and help; loaded lazily for the cold-start budget.
  if (args[0] === 'req' || args[0] === 'requirements') {
    const { runRequirementsCli } = await import('./cli/requirements.js');
    process.exitCode = await runRequirementsCli(args.slice(1), { baseUrl: cliDaemonBaseUrl });
    return;
  }
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    printDocHelp();
    process.exit(args.length === 0 ? 2 : 0);
  }
  const [sub, ...rest] = args;
  let flags;
  try {
    flags = parseFlags(sub === 'snapshots' || sub === 'spec' ? rest.slice(1) : rest, { string: DOC_STRING_FLAGS, boolean: DOC_BOOLEAN_FLAGS });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (!flags.project && process.env.OD_PROJECT_ID) flags.project = process.env.OD_PROJECT_ID;
  if (!flags.project) {
    console.error('--project <projectId> is required');
    process.exit(2);
  }
  const base = await cliDaemonBaseUrl(flags);
  // Inside a run the daemon-injected tool bearer carries the run's actor.
  const headers = {
    ...(process.env.OD_TOOL_TOKEN ? { authorization: `Bearer ${process.env.OD_TOOL_TOKEN}` } : {}),
    ...(workspaceHeadersFromExplicitFlags(flags) ?? {}),
  };
  const projectPath = `/api/projects/${encodeURIComponent(flags.project)}`;

  if (sub === 'generate') {
    const pages = positionalArgs(rest, DOC_STRING_FLAGS);
    if (pages.length === 0) {
      console.error(publicCliHelp('pass at least one prototype page, e.g. od doc generate --project <id> pages/list.html'));
      process.exit(2);
    }
    const doc = flags.doc || defaultSpecDocPath(pages);
    const body = {
      projectId: flags.project,
      message: buildSpecDocGenerationPrompt({ pages, doc, notes: flags.notes ?? null }),
      skillId: SPEC_DOC_SKILL_ID,
      skillIds: [SPEC_DOC_SKILL_ID],
      ...(flags.agent ? { agentId: flags.agent } : {}),
    };
    const data = await postJsonToDaemon(base, '/api/runs', body, headers);
    if (flags.json && !flags.follow) {
      process.stdout.write(JSON.stringify({ ...data, doc }, null, 2) + '\n');
      return;
    }
    console.log(`[doc] started ${data.runId} → ${doc}`);
    if (flags.follow) await streamRunEvents(base, data.runId, headers);
    return;
  }

  if (sub === 'snapshots') {
    const action = rest[0];
    if (!flags.doc) {
      console.error('--doc <path> is required');
      process.exit(2);
    }
    if (action === 'status') {
      let resp;
      try {
        resp = await fetch(`${base}${projectPath}/spec-snapshots?doc=${encodeURIComponent(flags.doc)}`, { headers });
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      if (!resp.ok) return structuredHttpFailure(resp, 'spec-snapshots-failed');
      const data = await resp.json();
      if (flags.json) process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      else {
        printSnapshotRows(data.rows);
        if (!data.captureAvailable) console.error('note: no system browser found; sync is unavailable on this daemon');
      }
      if (data.rows.some((row) => row.status !== 'fresh')) process.exitCode = 3;
      return;
    }
    if (action === 'sync') {
      const ids = typeof flags.id === 'string' ? flags.id.split(',').map((v) => v.trim()).filter(Boolean) : undefined;
      const data = await postJsonToDaemon(base, `${projectPath}/spec-snapshots/sync`, {
        doc: flags.doc,
        ...(ids && ids.length > 0 ? { ids } : {}),
        ...(flags.force ? { force: true } : {}),
      }, headers);
      if (flags.json) process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      else {
        console.log(`[doc] rendered ${data.captured.length}, failed ${data.failed.length}${data.docUpdated ? ', document updated' : ''}`);
        for (const f of data.failed) console.error(`failed\t${f.id}\t${f.message}`);
        printSnapshotRows(data.rows);
      }
      if (data.failed.length > 0) process.exitCode = 1;
      return;
    }
    console.error(`unknown subcommand: od doc snapshots ${action ?? ''}`);
    process.exit(2);
  }

  if (sub === 'spec') {
    return runDocSpec(rest[0], positionalArgs(rest.slice(1), DOC_STRING_FLAGS), flags, base, headers, projectPath);
  }

  console.error(`unknown subcommand: od doc ${sub}`);
  process.exit(2);
}

async function runLint(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    printLintHelp();
    process.exit(args.length === 0 ? 2 : 0);
  }
  let flags;
  try {
    flags = parseFlags(args, { string: LINT_STRING_FLAGS, boolean: LINT_BOOLEAN_FLAGS });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const pos = positionalArgs(args, LINT_STRING_FLAGS);
  const file = flags.file || flags['html-file'] || pos[0];
  if (!file) {
    printLintHelp();
    process.exit(2);
  }
  const failOn = (flags['fail-on'] || 'p0') as LintFailOn;
  if (!LINT_FAIL_ON_VALUES.includes(failOn)) {
    console.error(`invalid --fail-on: ${failOn} (expected ${LINT_FAIL_ON_VALUES.join(' | ')})`);
    process.exit(2);
  }
  let html;
  try {
    if (file === '-') {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      html = Buffer.concat(chunks).toString('utf8');
    } else {
      const { readFile } = await import('node:fs/promises');
      html = await readFile(file, 'utf8');
    }
  } catch (err) {
    console.error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (html.length === 0) {
    console.error(`empty input: ${file}`);
    process.exit(2);
  }
  const lintRequest: LintArtifactRequest = { html };
  const conformanceRequested = Boolean((typeof flags['design-system'] === 'string' && flags['design-system'].trim()) || (typeof flags.project === 'string' && flags.project.trim()));
  if (conformanceRequested && file !== '-') lintRequest.path = file;
  if (typeof flags['design-system'] === 'string' && flags['design-system'].trim()) {
    const designSystem = flags['design-system'].trim();
    const localSources = await readLocalDesignSystemSources(designSystem);
    if (localSources) {
      lintRequest.designSystemSources = localSources;
      lintRequest.designSystemId = designSystem.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || designSystem;
    } else {
      lintRequest.designSystemId = designSystem;
    }
  }
  if (typeof flags.project === 'string' && flags.project.trim()) lintRequest.projectId = flags.project.trim();
  const base = await cliDaemonBaseUrl(flags);
  let resp;
  try {
    resp = await fetch(`${base}/api/artifacts/lint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(lintRequest),
    });
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const { findings, agentMessage, conformance } = (await resp.json()) as LintArtifactResponse;
  if ((lintRequest.designSystemId || lintRequest.designSystemSources || lintRequest.projectId) && !conformance) {
    console.error(`design system not found: ${lintRequest.designSystemId ?? lintRequest.projectId ?? ''} (no tokens.css resolved; conformance skipped)`);
  }
  const counts = { p0: 0, p1: 0, p2: 0 };
  for (const f of findings) {
    if (f.severity === 'P0') counts.p0 += 1;
    else if (f.severity === 'P1') counts.p1 += 1;
    else counts.p2 += 1;
  }
  // `--fail-on none` means "never fail"; otherwise an error-severity design
  // deviation fails the command at every threshold.
  const failed =
    failOn === 'none'
      ? false
      : (failOn === 'p0' ? counts.p0 > 0
        : failOn === 'p1' ? counts.p0 + counts.p1 > 0
        : findings.length > 0)
        || (conformance ? !conformance.summary.ok : false);
  if (flags.json) {
    const envelope: LintArtifactCliResultEnvelope = {
      ok: !failed, file, failOn, counts, findings, agentMessage,
      ...(conformance ? { conformance } : {}),
    };
    process.stdout.write(JSON.stringify(envelope, null, 2) + '\n');
  } else {
    for (const f of findings as ArtifactLintFinding[]) {
      console.log(`[${f.severity}] ${f.id} — ${f.message}`);
      if (f.snippet) console.log(`      ${f.snippet}`);
      console.log(`      fix: ${f.fix}`);
    }
    const summary = `${findings.length} finding${findings.length === 1 ? '' : 's'} (P0 ${counts.p0} · P1 ${counts.p1} · P2 ${counts.p2})`;
    console.log(findings.length ? summary : `clean — ${summary}`);
    if (conformance) {
      console.log('');
      printConformanceReport(conformance);
    }
    if (flags['agent-message'] && agentMessage) console.log(`\n${agentMessage}`);
  }
  if (failed) process.exitCode = 1;
}

/**
 * `--design-system <dir>`: a local design-system package folder (anything
 * with a `tokens.css`) is read here and sent inline, so the CLI can check a
 * page against a package the daemon has never seen. Returns null when the
 * argument is not such a folder, in which case it is treated as an id.
 */
async function readLocalDesignSystemSources(candidate: string): Promise<DesignConformanceSources | null> {
  const { readFile, stat } = await import('node:fs/promises');
  const path = await import('node:path');
  try {
    if (!(await stat(candidate)).isDirectory()) return null;
  } catch {
    return null;
  }
  const optional = async (name: string) => {
    try { return await readFile(path.join(candidate, name), 'utf8'); } catch { return undefined; }
  };
  const tokensCss = await optional('tokens.css');
  if (tokensCss === undefined) {
    console.error(`${candidate} is a directory without tokens.css; not a design-system package`);
    process.exit(2);
  }
  const [designTokensJson, componentsManifestJson, componentsHtml] = await Promise.all([
    optional('design-tokens.json'), optional('components.manifest.json'), optional('components.html'),
  ]);
  return {
    tokensCss,
    ...(designTokensJson !== undefined ? { designTokensJson } : {}),
    ...(componentsManifestJson !== undefined ? { componentsManifestJson } : {}),
    ...(componentsHtml !== undefined ? { componentsHtml } : {}),
  };
}

if (argv[0] === 'mcp' && argv[1] === 'live-artifacts') {
  try {
    const { exitCode } = await runLiveArtifactsMcpServer();
    process.exit(exitCode);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${JSON.stringify({ ok: false, error: { message } })}\n`);
    process.exit(1);
  }
}

const first = argv.find((a) => !a.startsWith('-'));
if (first && SUBCOMMAND_MAP[first]) {
  const idx = argv.indexOf(first);
  const rest = [...argv.slice(0, idx), ...argv.slice(idx + 1)];
  // F10c: when a control key is resolvable from the environment, decorate
  // same-origin daemon fetches with `Authorization: Bearer`. Explicit
  // `authorization` headers (OD_TOOL_TOKEN sites) win; other origins are
  // untouched; no-op when nothing resolves. `od auth …` reads argv flags
  // itself, so only env-derived keys are installed here.
  if (first !== 'auth') {
    let cliBearer = null;
    try {
      cliBearer = resolveCliBearer(process.env, {
        readFile: readCliKeyFile,
      });
    } catch (error) {
      if (process.env.OD_SESSION_COOKIE_FILE?.trim()) {
        console.error('invalid CLI bearer credentials; session fallback is refused');
        process.exit(2);
      }
      // A broken OD_CONTROL_KEY / OD_CONTROL_KEY_FILE must
      // not take down an unrelated subcommand (`od daemon start`, `od project
      // list`, …): warn and continue without the bearer. Only `od auth …`,
      // whose subject IS the key, keeps the hard exit-2. Never echo the value.
      const detail = error instanceof CliAuthError
        ? error.message
        : `could not read the configured control key (${error?.code ?? error?.message ?? error})`;
      console.error(`warning: ignoring CLI control key from ${describeCliBearerSource(process.env)}: ${detail}`);
    }
    if (cliBearer) {
      try {
        installCliDaemonAuth(await cliDaemonBaseUrl({ 'daemon-url': daemonUrlFlagValue(rest) }), cliBearer);
      } catch {
        // A daemon URL that cannot be resolved yet is the subcommand's problem, not ours.
      }
    } else if (process.env.OD_SESSION_COOKIE_FILE?.trim()) {
      try {
        const session = resolveCliSessionCookie(process.env, readCliSessionFile);
        if (session) installCliDaemonSessionAuth(await cliDaemonBaseUrl({ 'daemon-url': daemonUrlFlagValue(rest) }), session);
      } catch {
        console.error('could not authenticate with the private CLI session file');
        process.exit(2);
      }
    }
  }
  await SUBCOMMAND_MAP[first](rest);
  // Respect a non-zero exit code a handler set via process.exitCode (e.g. a
  // failed `od resource get`); default to 0 when it left it unset.
  process.exit(process.exitCode ?? 0);
}

if (argv[0] === 'tools' && argv[1] === 'live-artifacts') {
  runLiveArtifactsToolCli(argv.slice(2))
    .then(({ exitCode }) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${JSON.stringify({ ok: false, error: { message } })}\n`);
      process.exitCode = 1;
    });
} else if (argv[0] === 'tools' && argv[1] === 'deliverable-syntax') {
  runDeliverableSyntaxToolCli(argv.slice(2))
    .then(({ exitCode }) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${JSON.stringify({ ok: false, error: { message } })}\n`);
      process.exitCode = 1;
    });
} else if (argv[0] === 'tools' && (argv[1] === 'design-intake' || argv[1] === 'connectors')) {
  // `connectors` is the pre-rename name, kept as a hidden alias for one release.
  runDesignIntakeToolCli(argv.slice(2))
    .then(({ exitCode }) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${JSON.stringify({ ok: false, error: { message } })}\n`);
      process.exitCode = 1;
    });
} else if (argv[0] === 'tools' && argv[1] === 'directions') {
  // Agent-facing pull layer for the direction library: the slim prompt
  // carries only an id+label index and the agent fetches the chosen
  // direction's full spec (palette, font stacks, posture) here.
  runDirectionsToolCli(argv.slice(2));
} else if (argv[0] === 'tools' && argv[1] === 'sketch') {
  // Local, daemon-free: deterministic Sketch extraction and extract diffs
  // for repeatable design-system updates (docs/design-systems.md).
  runSketchToolCli(argv.slice(2))
    .then(({ exitCode }) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${JSON.stringify({ ok: false, error: { message } })}\n`);
      process.exitCode = 1;
    });
} else if (argv[0] === 'tools' && argv[1] === 'design-systems') {
  runDesignSystemsToolCli(argv.slice(2))
    .then(({ exitCode }) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${JSON.stringify({ ok: false, error: { message } })}\n`);
      process.exitCode = 1;
    });
} else {
  await runDaemonCliStartup(argv, { printHelp: printRootHelp });
}

async function runDirectionsToolCli(args) {
  const { DESIGN_DIRECTIONS, formatDirectionSpecText } = await import(
    './prompts/directions.js'
  );
  const wantJson = args.includes('--json');
  // Agents call this command straight from the prompt contract, so malformed
  // invocations must fail fast instead of falling through to the full list
  // or swallowing the next flag as the value.
  const readFlagValue = (flag: string): string | null => {
    const idx = args.indexOf(flag);
    if (idx === -1) return null;
    if (args.indexOf(flag, idx + 1) !== -1) {
      console.error(`duplicate ${flag} flag`);
      process.exit(1);
    }
    const value = args[idx + 1];
    if (value === undefined || value.startsWith('--')) {
      console.error(`missing value for ${flag}`);
      process.exit(1);
    }
    return value;
  };
  const idValue = readFlagValue('--id');
  const labelValue = readFlagValue('--label');
  if (idValue !== null && labelValue !== null) {
    console.error('pass either --id or --label, not both');
    process.exit(1);
  }
  const needle = idValue ?? labelValue;
  if (needle) {
    if (wantJson) {
      const match = DESIGN_DIRECTIONS.find(
        (d) =>
          d.id.toLowerCase() === String(needle).trim().toLowerCase() ||
          d.label.toLowerCase() === String(needle).trim().toLowerCase(),
      );
      if (!match) {
        console.error(`unknown direction: ${needle}`);
        process.exit(1);
      }
      process.stdout.write(JSON.stringify(match) + '\n');
      return;
    }
    const spec = formatDirectionSpecText(String(needle));
    if (!spec) {
      console.error(
        `unknown direction: ${needle}\nRun \`od tools directions\` to list ids.`,
      );
      process.exit(1);
    }
    process.stdout.write(spec + '\n');
    return;
  }
  if (wantJson) {
    process.stdout.write(
      JSON.stringify(DESIGN_DIRECTIONS.map(({ id, label }) => ({ id, label }))) + '\n',
    );
    return;
  }
  for (const d of DESIGN_DIRECTIONS) {
    console.log(`${d.id}\t${d.label}`);
  }
}

function publicCliHelp(text) {
  return text.replace(/\bOpenDesign\b/g, DESIGN_LOOM_PRODUCT.name).replace(/\bod(?=\s)/g, DESIGN_LOOM_PRODUCT.cliName);
}

function printRootHelp() {
  console.log(publicCliHelp(`Usage:
  od [--port <n>] [--host <addr>] [--no-open]
      Start the local daemon and open the web UI.

  od tools live-artifacts <create|list|update|refresh> [options]
      Manage live artifacts through daemon wrapper commands.

  od tools deliverable-syntax check [--json]
      Check the current deliverable syntax through the daemon wrapper.

  od tools directions [--id <id> | --label <label>] [--json]
      List the built-in design directions, or print one direction's full
      palette / font stacks / posture spec for binding into :root.

  od artifacts create --name <path> --input <file> [--project <id-or-name>]
      Create a normal project artifact through the local daemon.

  od tools design-intake <github-design-context|local-design-context|design-system-package-audit> [options]
      Design-system intake (GitHub repo / local folder evidence) and package audit.

  od tools design-systems read --path <manifest-declared-path>
      Read active design-system pull-layer files through daemon wrapper commands.

  od tools design-systems copy-assets [--to <dir>] [--from <page-dir>] [--force]
      Copy the active design system's icon font, logos and binding stylesheets into the project.

  od tools design-systems lint [--path <dir>] [--extract <x.sketch-extract.json>] [--strict] [--json]
      Check components.manifest.json: libs[], component lib refs, Sketch provenance, implementation.

  od tools design-systems link-sketch --ds <dir> --extract <x.sketch-extract.json> [--write] [--json]
      Propose (and with --write record) which Sketch symbols each manifest component came from.

  od tools design-systems sketch-impact --ds <dir> --diff <diff.json> [--extract <new.json>] [--json]
      Map a Sketch diff onto the package: affected components, tokens, preview and template pages, unmapped families.

  od tools sketch extract --file <design.sketch> [--label <name>] [--out <dir|file>] [--json]
      Write a deterministic JSON extraction of a Sketch file (symbols, styles, swatches, values in use).

  od tools sketch diff --from <old.json> --to <new.json> [--json]
      Compare two Sketch extractions by id: added, removed, renamed and changed symbols, styles and values.

  od tools sketch index --extract <x.json> --out <file> [--json]
      Write a small committable digest of an extraction that later diffs can compare against.

  od mcp live-artifacts
      Start the MCP server exposing live-artifact tools.

  od research search --query <text> [--max-sources 5] [--daemon-url <url>]
      Run agent-callable Tavily research through the local daemon.

  od gitlab <resolve|repos|refs|tree|read|clone-ro|issue|mr|reads> [args] [--json]
      Read other repositories on your GitLab with your own account (read-only).

  od feishu <status|link|unlink|authorize> [--method qr|oauth] [--relink] [--no-wait] [--yes] [--json]
      Link your Feishu (Lark) account (not a sign-in method); link shows a QR
      code to scan with the Feishu app and waits for the result; authorize is
      the second scan that allows access to your requirement documents.
  od feishu doc <op> [flags] [--dry-run] [--json]
      Run one Feishu document operation as you (debug; see od feishu --help).
  od feishu target <projectId> [--space <id> --parent <node>] [--json]
      Show or set where a project's requirement documents live in Feishu.
  od feishu admin allowlist [list|add|remove] [--space <id>] [--parent <node>] [--json]
      Hub admins: where this server may write in Feishu (empty = nowhere).

  od handoff bundle <projectId> [--out <dir> | --json] [--variants none|indexed|all]
      Write the developer handoff package for a coding agent: spec, component
      map, design tokens, DESIGN-HANDOFF.md, per-page screenshots and the
      pages' named states (indexed ones by default).

  od plugin <list|info|install|uninstall|apply|doctor|replay|trust> [args]
      Discover, install, and apply plugins through the local daemon.
  od plugin publish-repo <folder>
      Create/update the author's GitHub repo for a local plugin folder.

  od automation <list|get|create|update|run|runs|pause|resume|claim|delete> [args]
      Drive the Automations surface headlessly. Same store as the UI's
      Automations tab, so an external agent (hermes, openclaw, ...) can
      schedule, trigger, or harvest results from a routine without
      opening the web UI.

  od message-center <list|read|read-all> [args]
      Read and acknowledge message-center inbox items through the same
      daemon endpoints the bell UI uses.

  od usage [--project <id>] [--json]
      Read your own provider usage or current GitLab team project totals.
      Budget limits are advisory; missing accounting evidence stays unknown.

  od prefs <get|set> --scope <project:<id>|workspace:<id>|system> [args]
      Run preferences (runner, model, reasoning) per scope, and the
      effective result for a project (\`od prefs get --effective\`).

  od agent access [--json]
      Your integration state for Codex, Claude and Cursor and whether any is
      usable (exit 3 when none is). \`od agent --help\` for the ways to connect.

  od provider <copilot login|models|map|custom test|custom save> [args]
      Connect GitHub Copilot (device code), list a credential's models,
      set a Runner binding's model mapping, or test/save a custom
      OpenAI/Anthropic-compatible gateway. \`od provider --help\` for details.

  od comment <list|show|add|verify|reopen|resolve|delete> <projectId> [args]
      Team comments (review annotations) on a project's files, through the
      same routes as the comment panel. list shows every work line; --line
      narrows to comments about one line (main = the team version); --status,
      --mine, --run, --version filter by lifecycle. show prints the sends,
      the fix version and the history; verify / reopen review a fix.

  od memory tree <list|view|edit|move> [args]
      Inspect and edit the memory tree that is injected into agent prompts.

  od workbench <fig|feature-groups|checkpoints|pins|share-links|memory|tickets|feishu-bot> [args]
      Manage saved Workbench data through the project API. Run \`od workbench --help\`
      for operations and JSON request files.

  od share url [options]
      Build localized social-share targets for your project URL.
      Use --json for scripted integrations.

  od chat new --project <id> [--seed-from <cid>] [--fork-after <mid>] [--title "<t>"] [--json]
      Create a Side Chat: a new conversation that inherits another
      conversation's context by copying its messages (--seed-from), optionally
      stopping at one message (--fork-after). Mirrors the web chat fork action.

  od diagnostics export [<path>] [--json]
      Bundle daemon/web/desktop logs, machine info, and recent crash reports
      into a zip for support tickets. Same output as Settings → About →
      Export diagnostics.

  od export <file> --project <id> --format <html|pdf|image|pptx> [--out <path>]
      Programmatically export an HTML/deck artifact to HTML, PDF, image, or PPTX
      (no model/agent calls). Mirrors the web Download menu; rasterization uses
      the desktop runtime's bundled Chromium.

  od diagram render <lifecycle|workflow|sequence|architecture|dataflow> <in.json> [out.html]
      Render a state machine / flow / architecture diagram from Archify JSON
      into a self-contained HTML file (bundled Archify, no model calls).

  od doc <generate|snapshots|spec> [args]
      Generate a document-style prototype (flow, states, notes) from prototype
      pages and keep its pictures in sync with them. Mirrors the viewer's
      "Spec doc" button and the snapshot sync bar.

  od lint <file.html|-> [--fail-on <p0|p1|p2|none>] [--json]
      Run the daemon's anti-slop artifact linter against an HTML file or stdin
      (no model/agent calls; headless-safe). Exits 1 when findings meet the
      --fail-on threshold, so it can gate cron/CI render pipelines.

  "$OD_NODE_BIN" "$OD_BIN" tools ...
      Recommended agent-runtime form; avoids relying on user PATH for od or node.

  od media generate --surface <image|video|audio> --model <id> [opts]
      Generate a media artifact and write it into the active project.
      Designed to be invoked by a code agent - picks up OD_DAEMON_URL
      and OD_PROJECT_ID from the env that the daemon injected on spawn.

  od media scaffold --composition-dir .hyperframes-cache/<id>
      Create a deterministic HyperFrames composition without npx or global
      skill installation, before dispatching it through media generate.

  od mcp [--daemon-url <url>]
      Run a stdio MCP server that proxies project tool calls to a
      running OpenDesign daemon. Wire it into a coding agent
      (Claude Code, Cursor, VS Code, Zed, Windsurf) in another repo
      to pull files from a local OpenDesign project and create
      project-scoped artifacts without exporting a zip.

Options:
  --port <n>       Port to listen on (default: 7456, env: OD_PORT).
  --host <addr>    Interface address to bind to (default: 127.0.0.1, env: OD_BIND_HOST).
                   Set to a specific IP (e.g. a Tailscale address) to restrict access
                   to that interface only.
  --no-open        Do not open the browser after start.

What the daemon does:
  * scans PATH for the shipped agent CLIs (codex, claude, cursor-agent, antigravity)
  * serves the chat UI at http://<host>:<port>
  * proxies messages (text + images) to the selected agent via child-process spawn
  * exposes project-scoped media scaffold/generate APIs — the unified path
     that the agent calls via \`od media scaffold\` and \`od media generate\`.`));
}

function readCliKeyFile(pathOrDash) {
  if (pathOrDash === '-') return readFileSync(0, 'utf8');
  return readFileSync(pathOrDash, 'utf8');
}

/** Which env var the implicit CLI bearer would come from, for warnings (never the value). */
function describeCliBearerSource(env) {
  if (env.OD_CONTROL_KEY?.trim()) return 'OD_CONTROL_KEY';
  if (env.OD_CONTROL_KEY_FILE?.trim()) return 'OD_CONTROL_KEY_FILE';
  return 'environment';
}

/**
 * Resolve the CLI bearer for `od auth …` from argv + env. Never accepts a
 * `--control-key <value>` flag: secrets do not belong in argv. Native device
 * login uses `OD_SESSION_COOKIE_FILE`.
 */
async function resolveAuthBearerFromArgs(rest, flags) {
  const keyFile = flags['key-file'] ?? null;
  return resolveCliBearer(process.env, {
    keyFile,
    readFile: readCliKeyFile,
  });
}

/** `--daemon-url <url>` / `--daemon-url=<url>` anywhere in argv, else undefined. */
function daemonUrlFlagValue(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--daemon-url') return args[i + 1];
    if (typeof a === 'string' && a.startsWith('--daemon-url=')) return a.slice('--daemon-url='.length);
  }
  return undefined;
}

async function fetchAuthMe(base, bearer) {
  const headers = { accept: 'application/json' };
  if (bearer) headers.authorization = `Bearer ${bearer.token}`;
  const resp = await fetch(`${base}/api/auth/me`, { headers, cache: 'no-store' });
  let body = null;
  try {
    body = await resp.json();
  } catch {
    body = null;
  }
  return { status: resp.status, body };
}

/**
 * F14b — shared failure → exit-code map for the GitLab-gated passthrough
 * routes (`od auth gitlab groups`, `od workspace merge-policy`), mirroring
 * `od auth gitlab status`: 1 forbidden, 3 scope consent needed, 4 key rejected,
 * 5 hub unavailable, 6 revision conflict. Returns null when `resp` is 2xx so
 * the caller reads the body; otherwise prints and returns the exit code.
 */
async function gitlabPassthroughExit(resp, flags, emit) {
  if (resp.ok) return null;
  let body = {};
  try {
    body = await resp.clone().json();
  } catch {
    body = {};
  }
  const code = body?.error?.code;
  const report = (exitCode, cliCode, message, extra = {}) => {
    if (flags.json) emit({ ok: false, error: { code: cliCode, message, ...(code ? { daemonCode: code } : {}) }, ...extra });
    else console.error(message);
    return exitCode;
  };
  if (resp.status === 503) return report(5, 'hub-unavailable', 'hub unavailable');
  if (resp.status === 401) return report(4, 'key-rejected', 'key rejected');
  if (resp.status === 428) {
    return report(3, 'gitlab-consent-required', `${DESIGN_LOOM_PRODUCT.name} needs wider access to your GitLab projects; run \`${DESIGN_LOOM_PRODUCT.cliName} auth gitlab reconsent\``, { reconsentPath: body?.error?.details?.reconsentPath ?? null });
  }
  if (resp.status === 409 && code === 'WORKSPACE_SETTINGS_CONFLICT') {
    const revision = body?.error?.details?.revision;
    return report(6, 'revision-conflict', `someone else changed this setting (live revision ${revision ?? '?'}); re-run to review, or pass --force`, { revision: revision ?? null });
  }
  if (resp.status === 409 && code === 'WORKSPACE_PERSONAL_FIXED_POLICY') return report(1, 'personal-workspace-fixed', 'a personal workspace always publishes directly');
  if (resp.status === 403 || resp.status === 404) return report(resp.status === 404 && code === 'NOT_AVAILABLE_IN_LOCAL_MODE' ? 2 : 1, code === 'NOT_AVAILABLE_IN_LOCAL_MODE' ? 'single-user' : 'forbidden', body?.error?.message ?? (resp.status === 404 ? 'not available' : 'forbidden'));
  await structuredHttpFailure(resp);
  return 1;
}

async function runAuth(args) {
  const sub = args[0];
  const wantsHelp = !sub || sub === 'help' || args.includes('--help') || args.includes('-h');
  if (wantsHelp) {
    console.log(publicCliHelp(`Usage:
  od auth login [--key-file <path|->] [--json]
  od auth login --device --session-file <path> [--json]
  od auth whoami [--json]
  od auth capabilities [--json]             What you may administer here (system admin = OD_ADMIN_USERS on this daemon AND HUB_ADMIN_USERS on the hub)
  od auth logout [--json]
  od auth gitlab status [--json]            GitLab access this hub holds for you (exit 1 = needs consent)
  od auth gitlab reconsent [--no-open] [--json]  Ask for wider GitLab access; opens the consent page
  od auth gitlab groups [--min-access-level <n>] [--json]  Teams you can create projects in, with their publishing policy
  od auth push <codex|claude|cursor-agent|antigravity> [--from <path>] [--from-keychain] [--dry-run] [--json]
                                            Upload your LOCAL agent login files to your hub account (used by runs on this daemon).
  od auth agent-login <codex|claude|cursor-agent|antigravity> [--cancel] [--json]
                                            Sign an agent in ON the daemon: runs the agent's own login (device code)
                                            in an isolated container and saves the result to your hub account.
  od auth files list [--json]               Login files your hub account holds (names, sizes, fingerprint tails).
  od auth files rm <agent> [<fileKey>] [--json]  Remove one (or every) login file of an agent from your hub account.

Device sign-in writes an opaque daemon session to a private mode 0600 file.
Set OD_SESSION_COOKIE_FILE to that path for later commands and runs.
Explicit control-key authentication takes precedence. Resolution order:
  OD_CONTROL_KEY  →  OD_CONTROL_KEY_FILE (path or -)
The key is never stored by od; --key-file - reads it from stdin.
Signed in? Manage your account with: od settings get · od secret list · od keys list · od credential list

Options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --json               Emit raw JSON.`));
    process.exit(sub === 'help' || args.includes('--help') || args.includes('-h') ? 0 : 2);
  }
  const rest = args.slice(1);
  const parseable = rest;
  const flags = parseFlags(parseable, { string: AUTH_STRING_FLAGS, boolean: AUTH_BOOLEAN_FLAGS });
  const base = await cliDaemonBaseUrl(flags);
  const emit = (value) => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  let bearer;
  try {
    bearer = await resolveAuthBearerFromArgs(rest, flags);
  } catch (error) {
    if (error instanceof CliAuthError) {
      if (flags.json) emit({ ok: false, error: { code: 'invalid-control-key', message: error.message } });
      else console.error(error.message);
      process.exit(error.exitCode);
    }
    throw error;
  }

  if (!bearer && process.env.OD_SESSION_COOKIE_FILE?.trim()) {
    const session = resolveCliSessionCookie(process.env, readCliSessionFile);
    if (session) installCliDaemonSessionAuth(base, session);
  }

  switch (sub) {
    case 'login': {
      if (flags.device) {
        if (bearer || flags['key-file']) throw new CliAuthError('device sign-in requires no explicit control key; unset control-key inputs first', 2);
        const { loginWithDevice } = await import('./cli/device-login.js');
        const file = await loginWithDevice(base, flags['session-file'], (authorization) => {
          console.error(`Open ${authorization.verificationUriComplete ?? authorization.verificationUri}\nCode: ${authorization.userCode}`);
        });
        if (flags.json) emit({ ok: true, sessionFile: file });
        else console.log(`Signed in. Set OD_SESSION_COOKIE_FILE to ${file} for later commands.`);
        return;
      }
      const anonymous = await fetchAuthMe(base, null);
      if (anonymous.status === 200 && anonymous.body?.mode === 'local') {
        if (flags.json) emit({ ok: false, mode: 'local', error: { code: 'single-user', message: 'daemon is single-user; od auth is not needed' } });
        else console.log(publicCliHelp('daemon is single-user; od auth is not needed'));
        process.exit(2);
      }
      if (!bearer) {
        if (flags.json) emit({ ok: false, error: { code: 'no-control-key', message: 'no control key resolvable' }, options: signInOptionsText(base) });
        else console.log(signInOptionsText(base));
        process.exit(2);
      }
      const me = await fetchAuthMe(base, bearer);
      if (me.status === 503) {
        if (flags.json) emit({ ok: false, error: { code: 'hub-unavailable', message: 'hub unavailable' } });
        else console.error('hub unavailable');
        process.exit(5);
      }
      if (me.status !== 200 || !me.body) return structuredHttpFailure(new Response(JSON.stringify(me.body ?? {}), { status: me.status }));
      const principal = me.body.principal;
      if (!principal || principal.kind !== 'user') {
        if (flags.json) emit({ ok: false, error: { code: 'key-rejected', message: 'key rejected' }, me: me.body });
        else console.error('key rejected');
        process.exit(4);
      }
      if (flags.json) return emit({ ok: true, source: bearer.source, me: me.body, note: KEY_NOT_STORED_NOTE });
      console.log(`Signed in as ${principal.user?.email || principal.user?.id} (${principal.hubUserId}) · mode ${me.body.mode} · isolation ${me.body.isolation?.kind}`);
      console.log(KEY_NOT_STORED_NOTE);
      return;
    }
    case 'whoami': {
      const me = await fetchAuthMe(base, bearer);
      if (me.status === 503) {
        if (flags.json) emit({ ok: false, error: { code: 'hub-unavailable', message: 'hub unavailable' } });
        else console.error('hub unavailable');
        process.exit(5);
      }
      if (me.status !== 200 || !me.body) return structuredHttpFailure(new Response(JSON.stringify(me.body ?? {}), { status: me.status }));
      if (flags.json) emit(me.body);
      else console.log(formatWhoami(me.body));
      if (me.body.principal === null) {
        if (!flags.json) console.log('not signed in');
        process.exit(1);
      }
      return;
    }
    case 'capabilities': {
      const resp = await fetch(`${base}/api/auth/capabilities`, {
        headers: { ...(bearer ? { authorization: `Bearer ${bearer.token}` } : {}), accept: 'application/json' },
      });
      if (!resp.ok) return structuredHttpFailure(resp);
      const caps = await resp.json();
      if (flags.json) return emit(caps);
      const flag = (value) => (value === true ? 'yes' : value === false ? 'no' : 'unknown');
      console.log(`system administrator: ${flag(caps?.isSystemAdmin)} (daemon OD_ADMIN_USERS: ${flag(caps?.daemonAdmin)}, hub HUB_ADMIN_USERS: ${flag(caps?.hubAdmin)})`);
      return;
    }
    case 'logout': {
      if (!bearer && !process.env.OD_SESSION_COOKIE_FILE?.trim()) {
        if (flags.json) emit({ ok: true, revoked: null, message: 'nothing to log out' });
        else console.log('nothing to log out');
        return;
      }
      const resp = await fetch(`${base}/api/auth/logout`, {
        method: 'POST',
        headers: { ...(bearer ? { authorization: `Bearer ${bearer.token}` } : {}), 'content-type': 'application/json' },
        body: '{}',
      });
      if (!resp.ok) return structuredHttpFailure(resp);
      const result = await resp.json();
      if (flags.json) return emit({ ...result, source: bearer?.source ?? 'session-file' });
      console.log(`revoked.hub: ${result?.revoked?.hub ?? '-'}`);
      return;
    }
    case 'push':
    case 'files': {
      // F15 §4 — UI/CLI dual track over the daemon passthrough
      // PUT/DELETE /api/user/credential-files/:agent/:fileKey (+ GET /api/user/settings).
      // The CLI never learns the hub URL; the daemon forwards the user's odc_ key.
      const positional = positionalArgs(parseable, AUTH_STRING_FLAGS);
      const jsonOut = Boolean(flags.json);
      const fail = (code, message, exitCode, extra = {}) => {
        if (jsonOut) emit({ ok: false, error: { code, message }, ...extra });
        else console.error(message);
        process.exit(exitCode);
      };
      let agent = null;
      let filesAction = null;
      let filesKey = null;
      if (sub === 'push') {
        agent = positional[0] ?? null;
        if (!agent || !LOGIN_FILE_AGENTS.has(agent) || positional.length !== 1) fail('usage', 'usage: od auth push <codex|claude|cursor-agent|antigravity> [--from <path>] [--from-keychain] [--dry-run] [--json]', 2);
        if (flags['from-keychain'] && agent !== 'claude') fail('usage', '--from-keychain applies to `od auth push claude` only', 2);
      } else {
        filesAction = positional[0] ?? null;
        if (filesAction !== 'list' && filesAction !== 'rm') fail('usage', 'usage: od auth files list [--json] | od auth files rm <agent> [<fileKey>] [--json]', 2);
        if (filesAction === 'rm') {
          agent = positional[1] ?? null;
          filesKey = positional[2] ?? null;
          if (!agent || !LOGIN_FILE_AGENTS.has(agent) || positional.length > 3) fail('usage', 'usage: od auth files rm <codex|claude|cursor-agent|antigravity> [<fileKey>] [--json]', 2);
        } else if (positional.length !== 1) fail('usage', 'usage: od auth files list [--json]', 2);
      }
      const anonymous = await fetchAuthMe(base, null);
      if (anonymous.status === 200 && anonymous.body?.mode === 'local') {
        fail('single-user', 'daemon is single-user; agent logins are read from your home directory', 2, { mode: 'local' });
      }
      if (!bearer) fail('no-control-key', `no control key resolvable (PRINCIPAL_REQUIRED)\n${signInOptionsText(base)}`, 4);
      const headers = { authorization: `Bearer ${bearer.token}`, accept: 'application/json' };
      const api = async (method, urlPath, body) => {
        const resp = await fetch(`${base}${urlPath}`, {
          method,
          headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          cache: 'no-store',
        });
        if (resp.ok) {
          const text = await resp.text();
          return text ? JSON.parse(text) : null;
        }
        const failure = await peekApiFailure(resp);
        if (failure.status === 503 && failure.code === 'HUB_UNAVAILABLE') fail('hub-unavailable', 'hub unavailable', 5);
        if (failure.status === 429) {
          const wait = typeof failure.details?.retryAfterSec === 'number' ? failure.details.retryAfterSec : null;
          fail('rate-limited', wait !== null ? `too many pushes; retry in ${wait}s` : 'too many pushes; retry later', 1, wait !== null ? { retryAfterSec: wait } : {});
        }
        if (failure.status === 401 && (failure.code === 'PRINCIPAL_REQUIRED' || failure.code === 'UNAUTHORIZED')) fail(failure.code, `key rejected (${failure.code})`, 4);
        if (failure.status === 404 && failure.code === 'HUB_LOGIN_REQUIRED') fail(failure.code, hubLoginRequiredCliText(), 2);
        if (failure.code === 'VALIDATION_FAILED' && failure.details?.hubError) fail(failure.details.hubError, `validation failed: ${failure.details.hubError}`, 2);
        if (failure.status === 409) fail(failure.details?.hubError ?? 'conflict', `refused by the hub: ${failure.details?.hubError ?? 'conflict'}`, 1);
        return structuredHttpFailure(failure.response);
      };
      const describeRow = (row) => `${row.agent} · ${row.fileKey} · ••••${row.fingerprintTail ?? ''} · ${formatKiB(row.bytes ?? 0)}`;

      if (sub === 'files' && filesAction === 'list') {
        const snapshot = await api('GET', '/api/user/settings');
        const rows = Array.isArray(snapshot?.credentialFiles) ? snapshot.credentialFiles : [];
        if (jsonOut) return emit({ ok: true, credentialFiles: rows });
        if (rows.length === 0) {
          console.log(publicCliHelp('no agent logins on your hub account; push one with: od auth push codex'));
          return;
        }
        for (const row of rows) {
          console.log(`${describeRow(row)} · rev ${row.revision} · ${row.updatedBy === 'run' ? 'refreshed by a run' : 'pushed by you'} · ${row.updatedAt ?? '-'}${row.disabledReason ? ` · DISABLED (${row.disabledReason})` : ''}`);
        }
        return;
      }
      if (sub === 'files') {
        const sources = localLoginSources(agent, defaultPushEnv()).filter((sSpec) => !filesKey || sSpec.fileKey === filesKey);
        if (sources.length === 0) fail('unknown_login_file', `unknown login file for ${agent}: ${filesKey}`, 2);
        const removed = [];
        for (const src of sources) {
          await api('DELETE', `/api/user/credential-files/${encodeURIComponent(agent)}/${encodeURIComponent(src.fileKey)}`);
          removed.push(`${agent}/${src.fileKey}`);
        }
        if (jsonOut) return emit({ ok: true, removed });
        for (const name of removed) console.log(`removed ${name}`);
        return;
      }

      // push
      const pushEnv = defaultPushEnv();
      const sources = localLoginSources(agent, pushEnv);
      const staged = [];
      for (const src of sources) {
        let outcome;
        if (src.method === 'oauth_file' && flags['from-keychain']) {
          outcome = await readClaudeKeychain();
          if (outcome.kind === 'missing') fail('keychain-missing', 'no Claude Code login found in the macOS keychain; run `claude` and sign in first', 2);
        } else {
          const override = src.method === 'oauth_file' && typeof flags.from === 'string' ? flags.from : undefined;
          outcome = await readLocalLogin(src, override);
        }
        if (outcome.kind === 'missing') {
          if (src.method === 'config') continue; // config files are optional companions
          if (src.keychain && pushEnv.platform === 'darwin') {
            fail('keychain-required', 'Claude Code stores its login in the macOS keychain; run: od auth push claude --from-keychain', 2);
          }
          if (agent === 'cursor-agent' && pushEnv.platform === 'darwin') fail('login-missing', 'Cursor keeps its macOS login in the keychain; sign in with `AGENT_CLI_CREDENTIAL_STORE=file cursor-agent login`, use `od auth agent-login cursor-agent`, or add a CURSOR_API_KEY credential', 2);
          if (agent === 'antigravity') fail('login-missing', 'Antigravity CLI keeps its default login in the OS keyring; sign in with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --no-browser`, use `od auth agent-login antigravity`, or pass --from <path>', 2);
          fail('login-missing', `no ${agent} login found on this machine; sign in with the ${agent} CLI first (or pass --from <path>)`, 2);
        }
        if (outcome.kind === 'jsonc_hint') fail('jsonc', `${src.fileKey}c is not accepted: convert it to plain ${src.fileKey} (strip comments) and re-push`, 2);
        if (outcome.kind === 'too_large') fail('login_file_too_large', `${agent} ${src.fileKey} is ${formatKiB(outcome.bytes)}; the limit is 64.0 KiB`, 2);
        if (outcome.kind === 'not_json') fail('login_file_not_json', `${agent} ${src.fileKey} is not valid JSON`, 2);
        staged.push({ src, value: outcome.value, bytes: outcome.bytes });
      }
      if (staged.length === 0) fail('login-missing', `no ${agent} login found on this machine`, 2);
      if (flags['dry-run']) {
        const rows = staged.map(({ src, value, bytes }) => ({ agent, fileKey: src.fileKey, method: src.method, bytes, fingerprintTail: fingerprintTailOf(value) }));
        if (jsonOut) return emit({ ok: true, dryRun: true, files: rows });
        for (const row of rows) console.log(`${describeRow(row)} · ${row.method} (dry run, nothing uploaded)`);
        return;
      }
      if (!jsonOut) console.log(`This uploads your ${agent} login to this daemon's hub; agents you run there act as your account.`);
      const results = [];
      for (const { src, value } of staged) {
        const meta = await api('PUT', `/api/user/credential-files/${encodeURIComponent(agent)}/${encodeURIComponent(src.fileKey)}`, { value, method: src.method });
        results.push(meta);
      }
      if (jsonOut) return emit({ ok: true, files: results });
      for (const row of results) console.log(`${describeRow(row)} · ${row.created ? 'created' : 'updated'} (rev ${row.revision})`);
      return;
    }
    case 'agent-login': {
      // UI/CLI dual track over POST|DELETE /api/user/agent-logins/:agent,
      // GET …/stream (SSE) and POST …/input — the same session the Logins
      // "Sign in" dialog drives.
      const positional = positionalArgs(parseable, AUTH_STRING_FLAGS);
      const agent = positional[0] ?? null;
      const jsonOut = Boolean(flags.json);
      const fail = (code, message, exitCode) => {
        if (jsonOut) emit({ ok: false, error: { code, message } });
        else console.error(message);
        process.exit(exitCode);
      };
      if (!AGENT_LOGIN_CLI_AGENTS.has(agent) || positional.length !== 1) fail('usage', `usage: od auth agent-login <${[...AGENT_LOGIN_CLI_AGENTS].join('|')}> [--cancel] [--json]`, 2);
      if (!bearer) fail('no-control-key', `no control key resolvable (PRINCIPAL_REQUIRED)\n${signInOptionsText(base)}`, 4);
      const headers = { authorization: `Bearer ${bearer.token}`, accept: 'application/json' };
      const url = `${base}/api/user/agent-logins/${agent}`;
      const call = async (method, suffix = '', body) => {
        const resp = await fetch(`${url}${suffix}`, { method, headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store' });
        if (resp.ok) { const text = await resp.text(); return text ? JSON.parse(text) : null; }
        const failure = await peekApiFailure(resp);
        if (failure.code === 'NOT_AVAILABLE_IN_LOCAL_MODE') fail('single-user', 'interactive agent login is available on a multi-user daemon only; sign in with the agent CLI on this machine', 2);
        if (failure.code === 'ISOLATION_UNSUPPORTED_SURFACE') fail(failure.code, 'this daemon does not run agents in containers; use: od auth push ' + agent, 2);
        if (failure.status === 401) fail(failure.code ?? 'key-rejected', `key rejected (${failure.code})`, 4);
        if (failure.status === 404 && method !== 'POST') return null;
        return structuredHttpFailure(failure.response);
      };
      if (flags.cancel) {
        const view = await call('DELETE');
        if (jsonOut) return emit({ ok: true, session: view });
        console.log(view ? `login ${view.status}` : 'no login session');
        return;
      }
      let view = await call('POST', '', process.stdout.isTTY ? { cols: process.stdout.columns, rows: Math.max(10, (process.stdout.rows ?? 24) - 4) } : {});
      if (!jsonOut) console.log(`Signing ${agent} in on the daemon. Follow the prompts below; the login is saved to your account when it completes.\n`);
      const interactive = !jsonOut && process.stdin.isTTY;
      if (interactive) {
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.on('data', (buf) => {
          const text = buf.toString('utf8');
          if (text === '\u0003') { void call('DELETE').finally(() => process.exit(130)); return; }
          void call('POST', '/input', { data: text }).catch(() => {});
        });
      }
      let lastId = 0;
      const done = new Set(['succeeded', 'failed', 'cancelled', 'expired']);
      while (!done.has(view?.status)) {
        const resp = await fetch(`${url}/stream`, { headers: { ...headers, accept: 'text/event-stream', ...(lastId ? { 'last-event-id': String(lastId) } : {}) } }).catch(() => null);
        if (!resp || !resp.ok || !resp.body) { await new Promise((r) => setTimeout(r, 1000)); view = await call('GET'); continue; }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { value, done: eof } = await reader.read();
          if (eof) break;
          buffer += decoder.decode(value, { stream: true });
          let sep;
          while ((sep = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            let event = 'message'; let id = null; const data = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('event: ')) event = line.slice(7);
              else if (line.startsWith('id: ')) id = Number(line.slice(4));
              else if (line.startsWith('data: ')) data.push(line.slice(6));
            }
            if (!data.length) continue;
            const payload = JSON.parse(data.join('\n'));
            if (event === 'data') { if (id) lastId = id; if (!jsonOut) process.stdout.write(payload.data); }
            else if (event === 'status') view = payload;
          }
        }
        if (!view) break;
      }
      if (interactive) { process.stdin.setRawMode(false); process.stdin.pause(); }
      if (jsonOut) return emit({ ok: view?.status === 'succeeded', session: view });
      if (view?.status === 'succeeded') {
        console.log(`\n\n${agent} signed in · saved to your account${view.file ? ` (••••${view.file.fingerprintTail})` : ''}. Runs on this daemon use it from now on.`);
        return;
      }
      console.error(`\n\nlogin ${view?.status ?? 'ended'}${view?.failure ? `: ${view.failure.message}` : ''}`);
      process.exit(1);
    }
    case 'gitlab': {
      // F14a — UI/CLI dual track over GET /api/auth/gitlab + POST /api/auth/gitlab/reconsent.
      // The action is the first positional; flags (and their values) may precede or follow it.
      const action = positionalArgs(parseable, AUTH_STRING_FLAGS)[0] ?? 'status';
      if (action !== 'status' && action !== 'reconsent' && action !== 'groups') {
        console.error(`unknown subcommand: ${DESIGN_LOOM_PRODUCT.cliName} auth gitlab ${action}`);
        process.exit(2);
      }
      const anonymous = await fetchAuthMe(base, null);
      if (anonymous.status === 200 && anonymous.body?.mode === 'local') {
        if (flags.json) emit({ ok: false, mode: 'local', error: { code: 'single-user', message: 'daemon is single-user; od auth is not needed' } });
        else console.log(publicCliHelp('daemon is single-user; od auth is not needed'));
        process.exit(2);
      }
      if (!bearer) {
        if (flags.json) emit({ ok: false, error: { code: 'no-control-key', message: 'no control key resolvable' }, options: signInOptionsText(base) });
        else console.log(signInOptionsText(base));
        process.exit(2);
      }
      const headers = { authorization: `Bearer ${bearer.token}`, accept: 'application/json' };
      if (action === 'status') {
        const resp = await fetch(`${base}/api/auth/gitlab`, { headers, cache: 'no-store' });
        if (resp.status === 503) {
          if (flags.json) emit({ ok: false, error: { code: 'hub-unavailable', message: 'hub unavailable' } });
          else console.error('hub unavailable');
          process.exit(5);
        }
        if (resp.status === 401) {
          if (flags.json) emit({ ok: false, error: { code: 'key-rejected', message: 'key rejected' } });
          else console.error('key rejected');
          process.exit(4);
        }
        if (!resp.ok) return structuredHttpFailure(resp);
        const body = await resp.json();
        if (flags.json) emit(body);
        else console.log(formatGitLabAccess(body));
        process.exit(body.scopeSufficient ? 0 : 1);
      }
      if (action === 'groups') {
        // F14b — GET /api/gitlab/groups (behind the scope gate: 428 → exit 3 with the consent hint).
        const params = new URLSearchParams();
        if (flags['min-access-level'] !== undefined) {
          if (!/^\d+$/.test(String(flags['min-access-level']))) {
            console.error('--min-access-level must be a non-negative integer');
            process.exit(2);
          }
          params.set('minAccessLevel', String(flags['min-access-level']));
        }
        const qs = params.toString();
        const resp = await fetch(`${base}/api/gitlab/groups${qs ? `?${qs}` : ''}`, { headers, cache: 'no-store' });
        const exit = await gitlabPassthroughExit(resp, flags, emit);
        if (exit !== null) process.exit(exit);
        const body = await resp.json();
        if (flags.json) emit(body);
        else console.log(formatGitLabGroups(body));
        process.exit(0);
      }
      const resp = await fetch(`${base}/api/auth/gitlab/reconsent`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' });
      if (resp.status === 503) {
        if (flags.json) emit({ ok: false, error: { code: 'hub-unavailable', message: 'hub unavailable' } });
        else console.error('hub unavailable');
        process.exit(5);
      }
      if (!resp.ok) return structuredHttpFailure(resp);
      const body = await resp.json();
      const shouldOpen = !flags.json && !flags['no-open'] && Boolean(process.stdout.isTTY);
      if (flags.json) emit({ ...body, opened: false });
      else {
        console.log('Open this link to grant Design Loom access to your GitLab projects:');
        console.log(body.authorizationUrl);
        console.log(`GitLab will ask for: ${(body.scope ?? []).join(' ')}`);
      }
      if (shouldOpen) {
        const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
        const { spawn } = await import('node:child_process');
        spawn(opener, [body.authorizationUrl], { detached: true, stdio: 'ignore' }).unref();
      }
      return;
    }
    default:
      console.error(`unknown subcommand: ${DESIGN_LOOM_PRODUCT.cliName} auth ${sub}`);
      process.exit(2);
  }
}

// ---------------------------------------------------------------------------
// Subcommand: od collab …  (team-edition collaboration)
// ---------------------------------------------------------------------------

function workspaceHeadersFromExplicitFlags(flags, required = false) {
  const workspaceId =
    typeof flags?.workspace === 'string' ? flags.workspace.trim() : '';
  const workspaceMemberId =
    typeof flags?.['workspace-member'] === 'string'
      ? flags['workspace-member'].trim()
      : typeof flags?.member === 'string'
        ? flags.member.trim()
        : '';
  if (workspaceId && workspaceMemberId) {
    return {
      'x-od-workspace-id': workspaceId,
      'x-od-workspace-member-id': workspaceMemberId,
    };
  }
  if (required || workspaceId || workspaceMemberId) {
    exitWithStructuredError({
      code: 'workspace-context-required',
      message: 'pass --workspace <id> and --workspace-member <id>',
    });
  }
  return null;
}

function printCollabHelp() {
  console.log(publicCliHelp(`Usage:
  od collab status <projectId> --workspace <id> --workspace-member <id> [--json]
  od collab presence <projectId> --workspace <id> --workspace-member <id> [--json]
  od collab heartbeat <projectId> --workspace <id> --workspace-member <id> --member <id> [--client-id <id> --sequence <n>] [--name <name>] [--role owner|admin|member] [--json]
  od collab leave <projectId> --workspace <id> --workspace-member <id> --member <id> [--client-id <id> --sequence <n>] [--json]
  od collab share-resource <design-systems|plugins|skills> <id> --workspace <id> --workspace-member <id> [--json]
  od collab team-resources <design-systems|plugins|skills> --workspace <id> --workspace-member <id> [--json]
  od collab share-design-system <designSystemId> --workspace <id> --workspace-member <id> [--json]
  od collab team-design-systems --workspace <id> --workspace-member <id> [--json]

Team-edition collaboration: presence overlay and project status (sync state and
the GitLab write answer). A GitLab-backed team project refreshes with
\`od project gitlab fetch <id>\`. \`share-resource <kind> <id>\` promotes a personal design
system, plugin, or skill into the team scope through the resource hub, and
\`team-resources <kind>\` lists the ones already shared (the \`*-design-system\`
forms are kept as aliases).

Options:
  --project <id>          Project id (alternative to the positional argument).
  --design-system <id>    Design system id for share-design-system.
  --workspace <id>        Explicit workspace id for request authorization.
  --workspace-member <id> Explicit workspace member id for request authorization.
  --member <id>           Member id for the presence heartbeat / leave.
  --client-id <id>        Stable id for one presence session.
  --sequence <n>          Positive monotonic operation number for --client-id.
  --name <name>           Display name attached to a heartbeat.
  --role <role>           owner | admin | member.
  --json                  Emit raw JSON.
  --daemon-url <url>      Override daemon URL.

Examples:
  od collab presence p1 --workspace team-1 --workspace-member m-42 --json
  od collab heartbeat p1 --workspace team-1 --workspace-member m-42 --member m-42 --name "Ma Shu" --role member
  od collab share-resource plugins my-plugin --workspace team-1 --workspace-member m-42 --json
  od collab team-resources skills --workspace team-1 --workspace-member m-42 --json
  od collab share-design-system user:palette-x --workspace team-1 --workspace-member m-42 --json
  od collab status p1 --workspace team-1 --workspace-member m-42 --json`));
}

async function runCollab(args) {
  const sub = args[0];
  if (!sub || sub === 'help' || args.includes('--help') || args.includes('-h')) {
    printCollabHelp();
    process.exit(!sub ? 2 : 0);
  }
  const rest = args.slice(1);
  let flags;
  try {
    flags = parseFlags(rest, { string: COLLAB_STRING_FLAGS, boolean: COLLAB_BOOLEAN_FLAGS });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  // Team resource sharing (design systems / plugins / skills) is workspace-scoped
  // — it takes a resource id, not a project id — so it runs before the project-id
  // requirement below. `share-resource <kind> <id>` / `team-resources <kind>` are
  // the generic forms; the design-system aliases are kept for compatibility.
  const RESOURCE_BASE_PATHS = new Set(['design-systems', 'plugins', 'skills']);
  if (
    sub === 'share-resource' ||
    sub === 'team-resources' ||
    sub === 'share-design-system' ||
    sub === 'team-design-systems'
  ) {
    const base = await cliDaemonBaseUrl(flags);
    const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags, true);
    const emit = (payload, plain) =>
      flags.json ? process.stdout.write(JSON.stringify(payload, null, 2) + '\n') : plain();
    const wsRequest = async (method, path, body) => {
      let resp;
      try {
        resp = await fetch(`${base}${path}`, {
          method,
          headers: {
            ...workspaceHeaders,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      if (!resp.ok) return structuredHttpFailure(resp);
      return resp.json();
    };

    // Resolve the resource kind (URL base path), whether this lists or shares,
    // and the target id — from either the aliases or the generic <kind> <id>.
    const positionals = positionalArgs(rest, COLLAB_STRING_FLAGS);
    let basePath;
    let isList;
    let resourceId;
    if (sub === 'team-design-systems') {
      basePath = 'design-systems';
      isList = true;
    } else if (sub === 'share-design-system') {
      basePath = 'design-systems';
      isList = false;
      resourceId = flags['design-system'] || positionals[0];
    } else {
      basePath = positionals[0];
      if (!RESOURCE_BASE_PATHS.has(basePath)) {
        console.error('kind must be one of: design-systems | plugins | skills');
        process.exit(2);
      }
      isList = sub === 'team-resources';
      resourceId = positionals[1];
    }

    if (isList) {
      const body = await wsRequest('GET', `/api/workspace/${basePath}/team`);
      return emit(body, () => {
        const ids = Array.isArray(body?.ids) ? body.ids : [];
        if (ids.length === 0) return console.log(`no shared ${basePath}`);
        for (const id of ids) console.log(id);
      });
    }
    if (!resourceId) {
      console.error('missing <id>');
      process.exit(2);
    }
    const body = await wsRequest(
      'POST',
      `/api/workspace/${basePath}/${encodeURIComponent(resourceId)}/share`,
    );
    return emit(body, () =>
      console.log(`shared=${body?.shared ?? false}\tversion=${body?.version ?? '-'}`),
    );
  }

  const projectId =
    flags.project || positionalArgs(rest, COLLAB_STRING_FLAGS)[0] || process.env.OD_PROJECT_ID;
  if (!projectId) {
    console.error('missing <projectId> (positional, --project, or OD_PROJECT_ID)');
    process.exit(2);
  }
  const base = await cliDaemonBaseUrl(flags);
  const encoded = encodeURIComponent(projectId);
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags, true);

  const request = async (method, path, body) => {
    let resp;
    try {
      resp = await fetch(`${base}/api/projects/${encoded}${path}`, {
        method,
        headers: {
          ...workspaceHeaders,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      surfaceFetchError(err, base);
      process.exit(3);
    }
    if (!resp.ok) return structuredHttpFailure(resp);
    return resp.json();
  };

  const emit = (payload, plain) => {
    if (flags.json) return process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    return plain();
  };

  switch (sub) {
    case 'status': {
      const body = await request('GET', '/collab/status');
      return emit(body, () => {
        console.log(`publishedVersion\t${body?.publishedVersion ?? '-'}`);
        console.log(`syncState\t${body?.syncState ?? '-'}`);
        if (body?.ownLineWriter === true) console.log('ownLineWriter\ttrue');
        if (body?.readOnlyReason) console.log(`readOnlyReason\t${body.readOnlyReason}`);
      });
    }
    case 'presence': {
      const body = await request('GET', '/presence');
      return emit(body, () => {
        const present = Array.isArray(body?.present) ? body.present : [];
        if (present.length === 0) return console.log('no members present');
        for (const m of present) console.log(`${m.memberId}\t${m.name ?? '-'}\t${m.role ?? '-'}`);
      });
    }
    case 'heartbeat': {
      if (!flags.member) {
        console.error('missing --member <id>');
        process.exit(2);
      }
      const presenceSession = readCollabPresenceSessionFlags(flags);
      const memberBody = {
        memberId: flags.member,
        ...presenceSession,
        ...(flags.name ? { name: flags.name } : {}),
        ...(flags.role ? { role: flags.role } : {}),
      };
      const body = await request('POST', '/presence/heartbeat', memberBody);
      return emit(body, () => {
        const present = Array.isArray(body?.present) ? body.present : [];
        console.log(`ok\t${present.length} present`);
      });
    }
    case 'leave': {
      if (!flags.member) {
        console.error('missing --member <id>');
        process.exit(2);
      }
      const body = await request('POST', '/presence/leave', {
        memberId: flags.member,
        ...readCollabPresenceSessionFlags(flags),
      });
      return emit(body, () => console.log('left'));
    }
    default:
      console.error(`unknown subcommand: od collab ${sub}`);
      process.exit(2);
  }
}

function readCollabPresenceSessionFlags(flags) {
  const clientId = typeof flags['client-id'] === 'string'
    ? flags['client-id'].trim()
    : '';
  const rawSequence = typeof flags.sequence === 'string'
    ? flags.sequence.trim()
    : '';
  if (!rawSequence) return clientId ? { clientId } : {};
  if (!clientId) {
    console.error('--sequence requires --client-id <id>');
    process.exit(2);
  }
  const sequence = Number(rawSequence);
  if (!Number.isSafeInteger(sequence) || sequence <= 0) {
    console.error('--sequence must be a positive safe integer');
    process.exit(2);
  }
  return { clientId, sequence };
}
// Subcommand: od message-center …
// ---------------------------------------------------------------------------

async function runMessageCenter(args) {
  const sub = args[0];
  if (!sub || sub === 'help' || args.includes('--help') || args.includes('-h')) {
    printMessageCenterHelp();
    process.exit(sub === 'help' || args.includes('--help') || args.includes('-h') ? 0 : 2);
  }
  const rest = args.slice(1);
  let flags;
  try {
    flags = parseFlags(rest, {
      string: MESSAGE_CENTER_STRING_FLAGS,
      boolean: MESSAGE_CENTER_BOOLEAN_FLAGS,
    });
  } catch (err) {
    console.error(err.message);
    printMessageCenterHelp();
    process.exit(2);
  }
  const base = await cliDaemonBaseUrl(flags);
  switch (sub) {
    case 'list':
      return runMessageCenterList(rest, flags, base);
    case 'read':
      return runMessageCenterRead(rest, flags, base);
    case 'read-all':
      return runMessageCenterReadAll(flags, base);
    default:
      console.error(`unknown subcommand: od message-center ${sub}`);
      printMessageCenterHelp();
      process.exit(2);
  }
}

async function runMessageCenterList(rawArgs, flags, base) {
  const limit = flags.limit == null ? 100 : Number(flags.limit);
  if (!Number.isInteger(limit) || limit <= 0) {
    console.error('--limit must be a positive integer');
    process.exit(2);
  }
  const filter = flags.filter == null ? 'all' : String(flags.filter);
  if (filter !== 'all' && filter !== 'unread' && filter !== 'read') {
    console.error('--filter must be one of: all | unread | read');
    process.exit(2);
  }
  const query = new URLSearchParams({
    locale: messageCenterApiLocale(flags.locale == null ? 'en' : String(flags.locale)),
    filter,
    limit: String(limit),
  });
  if (typeof flags.cursor === 'string' && flags.cursor.length > 0) query.set('cursor', flags.cursor);
  let resp;
  try {
    resp = await fetch(`${base}/api/message-center/messages?${query}`);
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const payload = await resp.json();
  if (flags.json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    return;
  }
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  if (messages.length === 0) {
    console.log('No message-center messages.');
    return;
  }
  for (const message of messages) {
    const status = message?.readAt ? 'read' : 'unread';
    const id = typeof message?.id === 'string' ? message.id : '(missing-id)';
    const typeName = typeof message?.typeName === 'string' ? message.typeName : '-';
    const publishedAt = typeof message?.publishedAt === 'string' ? message.publishedAt : '-';
    const title = typeof message?.title === 'string' ? message.title : '';
    console.log(`${id}\t${status}\t${typeName}\t${publishedAt}\t${title}`);
  }
  if (payload?.nextCursor) console.log(`nextCursor\t${payload.nextCursor}`);
  if (typeof payload?.unreadCount === 'number') console.log(`unreadCount\t${payload.unreadCount}`);
}

async function runMessageCenterRead(rawArgs, flags, base) {
  const id = positionalArgs(rawArgs, MESSAGE_CENTER_STRING_FLAGS)[0];
  if (!id) {
    console.error(publicCliHelp('Usage: od message-center read <id> [--json] [--daemon-url <url>]'));
    process.exit(2);
  }
  let resp;
  try {
    resp = await fetch(`${base}/api/message-center/messages/${encodeURIComponent(id)}/read`, {
      method: 'POST',
    });
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const bodyText = await resp.text();
  const payload = bodyText ? safeJsonParse(bodyText) : null;
  if (flags.json) {
    process.stdout.write(
      JSON.stringify(payload ?? { ok: true, id }, null, 2) + '\n',
    );
    return;
  }
  console.log(`Marked message as read\t${id}`);
}

async function runMessageCenterReadAll(flags, base) {
  let resp;
  try {
    resp = await fetch(`${base}/api/message-center/read-all`, {
      method: 'POST',
    });
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const bodyText = await resp.text();
  const payload = bodyText ? safeJsonParse(bodyText) : null;
  if (flags.json) {
    process.stdout.write(
      JSON.stringify(payload ?? { ok: true }, null, 2) + '\n',
    );
    return;
  }
  console.log('Marked all message-center messages as read');
}

function printMessageCenterHelp() {
  console.log(publicCliHelp(`Usage:
  od message-center list [--locale <locale>] [--filter <all|unread|read>] [--limit <n>] [--cursor <token>] [--json] [--daemon-url <url>]
  od message-center read <id> [--json] [--daemon-url <url>]
  od message-center read-all [--json] [--daemon-url <url>]

Mirrors the message-center inbox surface exposed in the web UI through the
same /api/message-center daemon routes.

Options:
  --locale <locale>     Defaults to en. Mapped to the daemon API locale shape.
  --filter <value>      all | unread | read (default: all).
  --limit <n>           Positive integer page size (default: 100).
  --cursor <token>      Forward a server pagination cursor for list.
  --json                Emit raw JSON for scripts and external agents.
  --daemon-url <url>    OpenDesign daemon HTTP base.`));
}

function messageCenterApiLocale(locale) {
  const mapping = { en: 'en-US', 'es-ES': 'es', 'pt-BR': 'pt' };
  return mapping[locale] ?? locale;
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Subcommand: od research …
// ---------------------------------------------------------------------------

async function runResearch(args) {
  const { sub, subArgs } = splitResearchSubcommand(args);
  if (!sub || sub === 'help' || args.includes('--help') || args.includes('-h')) {
    printResearchHelp();
    process.exit(sub === 'help' || args.includes('--help') || args.includes('-h') ? 0 : 2);
  }
  if (sub !== 'search') {
    console.error(`unknown subcommand: od research ${sub}`);
    printResearchHelp();
    process.exit(2);
  }
  return runResearchSearch(subArgs);
}

async function runResearchSearch(rawArgs) {
  let flags;
  try {
    flags = parseFlags(rawArgs, {
      string: RESEARCH_SEARCH_STRING_FLAGS,
      boolean: RESEARCH_SEARCH_BOOLEAN_FLAGS,
    });
  } catch (err) {
    console.error(err.message);
    printResearchHelp();
    process.exit(2);
  }
  const query = typeof flags.query === 'string' ? flags.query.trim() : '';
  if (!query) {
    console.error('--query required');
    process.exit(2);
  }
  const daemonUrl = await cliDaemonUrl(flags);
  const maxSources =
    flags['max-sources'] == null ? undefined : Number(flags['max-sources']);
  const url = `${daemonUrl.replace(/\/$/, '')}/api/research/search`;
  // F13a §3 #18: inside a run the tool token names the RUN's actor, so a
  // multi-user daemon resolves that user's `MEDIA_API_KEY:tavily` (mirror of
  // `od media generate`). Without it the request rides the caller's session.
  const token = process.env.OD_TOOL_TOKEN;
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        query,
        ...(Number.isFinite(maxSources) ? { maxSources } : {}),
      }),
    });
  } catch (err) {
    surfaceFetchError(err, daemonUrl);
    process.exit(3);
  }
  if (!resp.ok) {
    const text = await resp.text();
    if (flags.json === true) {
      // Parity with `od media`: a machine-readable {error} envelope on stdout.
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      const error = parsed && typeof parsed === 'object' && 'error' in parsed
        ? parsed.error
        : { code: 'RESEARCH_FAILED', message: text };
      process.stdout.write(`${JSON.stringify({ error: typeof error === 'string' ? { code: 'RESEARCH_FAILED', message: error } : error })}\n`);
    } else {
      console.error(`daemon ${resp.status}: ${text}`);
    }
    process.exit(4);
  }
  process.stdout.write(`${await resp.text()}\n`);
}

async function runArtifacts(args) {
  const { exitCode } = await runArtifactsCli(args);
  process.exit(exitCode);
}

function printResearchHelp() {
  console.log(publicCliHelp(`Usage:
  od research search --query <text> [--max-sources 5] [--daemon-url <url>]

Runs Tavily-backed shallow research through the local OpenDesign daemon.
Output is JSON only on stdout:
  { "query": "...", "summary": "...", "sources": [...], "provider": "tavily", "depth": "shallow", "fetchedAt": 0 }

Flags:
  --query        Required search query.
  --max-sources  Optional source cap. Defaults to 5, clamped to Tavily's max.
  --json         On failure, print the daemon's {"error":{code,message,details?}} envelope on stdout (exit 4).
  --daemon-url   Local daemon URL. Defaults to OD_DAEMON_URL, inherited sidecar discovery, or http://127.0.0.1:7456.

Inside a run the OD_TOOL_TOKEN bearer is sent automatically so a multi-user
daemon resolves the run owner's MEDIA_API_KEY:tavily (od secret set MEDIA_API_KEY:tavily --value-file -).`));
}

// ---------------------------------------------------------------------------
// Subcommand: od media …
// ---------------------------------------------------------------------------

async function runMedia(args) {
  const sub = args.find((a) => !a.startsWith('-')) || '';
  if (sub === 'help' || sub === '-h' || sub === '--help' || sub === '') {
    printMediaHelp();
    return;
  }
  if (sub !== 'generate' && sub !== 'wait' && sub !== 'scaffold') {
    console.error(`unknown subcommand: od media ${sub}`);
    printMediaHelp();
    process.exit(1);
  }

  const idx = args.indexOf(sub);
  const subArgs = [...args.slice(0, idx), ...args.slice(idx + 1)];
  if (sub === 'wait') return runMediaWait(subArgs);
  if (sub === 'scaffold') return runMediaScaffold(subArgs);
  return runMediaGenerate(subArgs);
}

async function runMediaScaffold(rawArgs) {
  let flags;
  try {
    flags = parseFlags(rawArgs, {
      string: MEDIA_SCAFFOLD_STRING_FLAGS,
      boolean: MEDIA_SCAFFOLD_BOOLEAN_FLAGS,
    });
  } catch (err) {
    console.error(err.message);
    printMediaHelp();
    process.exit(2);
  }
  if (flags.help || flags.h) {
    printMediaHelp();
    return;
  }

  const daemonUrl = await cliDaemonUrl(flags);
  const projectId = flags.project || process.env.OD_PROJECT_ID;
  const token = process.env.OD_TOOL_TOKEN;
  if (!projectId && !token) {
    console.error('project id required. Pass --project <id> or set OD_PROJECT_ID.');
    process.exit(2);
  }
  const compositionDir = flags['composition-dir'];
  if (!compositionDir) {
    console.error('--composition-dir required (expected .hyperframes-cache/<id>)');
    process.exit(2);
  }

  const url = token
    ? `${daemonUrl.replace(/\/$/, '')}/api/tools/media/hyperframes/scaffold`
    : `${daemonUrl.replace(/\/$/, '')}/api/projects/${encodeURIComponent(projectId)}/media/hyperframes/scaffold`;
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(token ? {} : workspaceHeadersFromExplicitFlags(flags) ?? {}),
      },
      body: JSON.stringify({ compositionDir }),
    });
  } catch (err) {
    surfaceFetchError(err, daemonUrl);
    process.exit(3);
  }
  if (!resp.ok) {
    const responseText = await resp.text();
    console.error(`daemon ${resp.status}: ${responseText}`);
    process.exit(4);
  }
  process.stdout.write(`${JSON.stringify(await resp.json())}\n`);
}

async function runMediaGenerate(rawArgs) {
  let flags;
  try {
    flags = parseFlags(rawArgs, {
      string: MEDIA_GENERATE_STRING_FLAGS,
      boolean: MEDIA_GENERATE_BOOLEAN_FLAGS,
    });
  } catch (err) {
    console.error(err.message);
    printMediaHelp();
    process.exit(2);
  }
  if (flags.help || flags.h) {
    printMediaHelp();
    return;
  }

  const daemonUrl = await cliDaemonUrl(flags);
  const projectId = flags.project || process.env.OD_PROJECT_ID;
  const token = process.env.OD_TOOL_TOKEN;
  const workspaceHeaders = token
    ? {}
    : workspaceHeadersFromExplicitFlags(flags) ?? {};
  if (!projectId && !token) {
    console.error(
      'project id required. Pass --project <id> or set OD_PROJECT_ID. The daemon injects this when it spawns the code agent.',
    );
    process.exit(2);
  }

  const surface = flags.surface;
  if (!surface || !['image', 'video', 'audio'].includes(surface)) {
    console.error('--surface must be one of: image | video | audio');
    process.exit(2);
  }
  if (!flags.model) {
    console.error('--model required (see http://<daemon>/api/media/models)');
    process.exit(2);
  }
  const images = repeatableFlagValues(rawArgs, 'image');

  // Long-form media prompts (detailed image/video descriptions, program-
  // generated prompts) arrive via --prompt-file <path|-> (stdin) per the CLI
  // contract; readPromptFromFlags prefers an inline --prompt and otherwise reads
  // the file/stdin, matching od run / od brand / od automation.
  const prompt = await readPromptFromFlags(flags);

  const body = {
    surface,
    model: flags.model,
    prompt,
    output: flags.output,
    aspect: flags.aspect,
    quality: flags.quality,
    resolution: flags.resolution,
    voice: flags.voice,
    audioKind: flags['audio-kind'],
    compositionDir: flags['composition-dir'],
    image: images[0],
    images,
    language: flags.language,
  };
  if (flags.length != null) body.length = Number(flags.length);
  if (flags.duration != null) body.duration = Number(flags.duration);
  if (flags['prompt-influence'] != null) body.promptInfluence = Number(flags['prompt-influence']);
  if (flags.loop === true) body.loop = true;

  const url = token
    ? `${daemonUrl.replace(/\/$/, '')}/api/tools/media/generate`
    : `${daemonUrl.replace(/\/$/, '')}/api/projects/${encodeURIComponent(projectId)}/media/generate`;
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...workspaceHeaders,
      },
      body: JSON.stringify(body),
    });
  } catch {
    await exitWithMediaError({
      code: 'MEDIA_DISPATCHER_UNREACHABLE',
      message: 'local media dispatcher could not be reached',
    }, 3);
  }
  if (!resp.ok) {
    await exitWithMediaHttpFailure(resp);
  }
  const accepted = await resp.json();
  const { taskId } = accepted;
  if (!taskId) {
    console.error('daemon did not return a taskId');
    process.exit(4);
  }
  console.error(`task ${taskId} queued (${accepted.status || 'queued'})`);
  await pollUntilDoneOrBudget(daemonUrl, taskId, 0, {
    stillRunningExitCode: 0,
    requestHeaders: token
      ? { authorization: `Bearer ${token}` }
      : workspaceHeaders,
  });
}

// The CLI speaks the public `ProjectMediaTaskError` contract: `code`, the
// user-facing `message`, `retryable`, and the F13a names-only `details`
// (`{name:'MEDIA_API_KEY:<id>', providerId}`) that let the agent point the
// user at Account & keys. Anything else the daemon attaches is an internal
// diagnostic (paths, run ids, provider payloads) and never reaches stderr.
function publicMediaErrorDetails(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const details = {};
  if (typeof raw.name === 'string' && raw.name.trim()) details.name = raw.name;
  if (typeof raw.providerId === 'string' && raw.providerId.trim()) details.providerId = raw.providerId;
  return Object.keys(details).length > 0 ? details : undefined;
}

// A dispatch that never produced a media task still has to answer "so what
// now?" -- the caller reads the same `nextStep` here as it does off a failed
// task snapshot, so one branch in the agent covers both shapes.
async function exitWithMediaError(error, exitCode) {
  const details = publicMediaErrorDetails(error.details);
  const safeError = {
    code: error.code,
    message: error.message,
    ...(typeof error.retryable === 'boolean' ? { retryable: error.retryable } : {}),
    ...(details ? { details } : {}),
    nextStep: mediaFailureNextStep({
      code: error.code,
      message: error.message,
      retryable: typeof error.retryable === 'boolean' ? error.retryable : undefined,
      details,
    }),
  };
  process.stderr.write(JSON.stringify({ error: safeError }) + '\n');
  await flushStreamsAndExit(exitCode);
}

async function exitWithMediaHttpFailure(resp) {
  let parsed = null;
  try {
    parsed = await resp.json();
  } catch {
    // Non-JSON daemon responses are operational diagnostics, not public copy.
  }
  const error = parsed?.error;
  if (
    error
    && typeof error === 'object'
    && typeof error.code === 'string'
    && error.code.trim()
    && typeof error.message === 'string'
    && error.message.trim()
  ) {
    await exitWithMediaError(error, 4);
  }
  await exitWithMediaError({
    code: 'MEDIA_DISPATCH_FAILED',
    message: 'media dispatcher failed before generation started',
  }, 4);
}

async function runMediaWait(rawArgs) {
  const stringFlags = new Set([
    'since',
    'daemon-url',
    'workspace',
    'workspace-member',
  ]);
  let flags;
  try {
    flags = parseFlags(rawArgs, {
      string: stringFlags,
      boolean: new Set(['help', 'h']),
    });
  } catch (err) {
    console.error(err.message);
    printMediaHelp();
    process.exit(2);
  }
  const taskId = positionalArgs(rawArgs, stringFlags)[0];
  if (!taskId) {
    console.error(
      publicCliHelp('usage: od media wait <taskId> [--since <n>] [--workspace <id> --workspace-member <id>] [--daemon-url <url>]'),
    );
    process.exit(2);
  }
  const daemonUrl = await cliDaemonUrl(flags);
  const since = Number.isFinite(Number(flags.since))
    ? Number(flags.since)
    : 0;
  const token = process.env.OD_TOOL_TOKEN;
  await pollUntilDoneOrBudget(daemonUrl, taskId, since, {
    totalBudgetMs: 120_000,
    requestHeaders: token
      ? { authorization: `Bearer ${token}` }
      : workspaceHeadersFromExplicitFlags(flags) ?? {},
  });
}

// Flush stdout and stderr before exiting. process.exit() terminates the
// process without waiting for pending async writes; when stdout is a pipe
// (Windows named pipes, or large/backpressured output on any platform) the
// final JSON line can be dropped, leaving the caller with exit 0 and empty
// output. Writing an empty chunk with a callback resolves only after every
// previously queued write has been flushed. The resolve callback
// deliberately ignores the error argument (EPIPE and similar still exit
// with the requested code).
async function flushStreamsAndExit(code) {
  await Promise.all([
    new Promise((resolve) => process.stdout.write('', resolve)),
    new Promise((resolve) => process.stderr.write('', resolve)),
  ]);
  process.exit(code);
}

async function pollUntilDoneOrBudget(daemonUrl, taskId, sinceStart, options = {}) {
  const totalBudgetMs = typeof options.totalBudgetMs === 'number' ? options.totalBudgetMs : 25_000;
  const perCallTimeoutMs = 4_000;
  const stillRunningExitCode =
    typeof options.stillRunningExitCode === 'number'
      ? options.stillRunningExitCode
      : 2;
  const requestHeaders =
    options.requestHeaders && typeof options.requestHeaders === 'object'
      ? options.requestHeaders
      : {};
  const startedAt = Date.now();
  const url = `${daemonUrl.replace(/\/$/, '')}/api/media/tasks/${encodeURIComponent(taskId)}/wait`;

  let since = Number.isFinite(sinceStart) ? sinceStart : 0;
  let lastSnapshot = null;

  while (Date.now() - startedAt < totalBudgetMs) {
    const remaining = totalBudgetMs - (Date.now() - startedAt);
    const callTimeout = Math.max(500, Math.min(perCallTimeoutMs, remaining));
    let resp;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...requestHeaders },
        body: JSON.stringify({ since, timeoutMs: callTimeout }),
      });
    } catch (err) {
      surfaceFetchError(err, daemonUrl);
      await flushStreamsAndExit(3);
    }
    if (resp.status === 404) {
      console.error(`task ${taskId} not found (expired or never queued)`);
      await flushStreamsAndExit(4);
    }
    if (!resp.ok) {
      const text = await resp.text();
      console.error(`daemon ${resp.status}: ${text}`);
      await flushStreamsAndExit(4);
    }
    let snap;
    try {
      snap = await resp.json();
    } catch {
      console.error('daemon returned non-JSON for /wait');
      await flushStreamsAndExit(4);
    }
    lastSnapshot = snap;
    if (Array.isArray(snap.progress)) {
      for (const line of snap.progress) {
        process.stderr.write(line + '\n');
        process.stdout.write(`# ${line}\n`);
      }
    }
    if (typeof snap.nextSince === 'number') since = snap.nextSince;

    if (snap.status === 'done') {
      const file = snap.file || {};
      const warnings = Array.isArray(file.warnings) ? file.warnings : [];
      for (const w of warnings) {
        if (typeof w === 'string' && w) console.error(`WARN: ${w}`);
      }
      if (file.providerError) {
        const provider = file.providerId || 'provider';
        console.error(
          `WARN: ${provider} call failed — wrote stub fallback (${file.size} bytes) to ${file.name}`,
        );
        console.error(`WARN: reason: ${file.providerError}`);
        console.error(
          'WARN: surface this verbatim to the user. Do NOT claim the stub is the final result.',
        );
      }
      process.stdout.write(JSON.stringify({ file }) + '\n');
      await flushStreamsAndExit(file.providerError ? 5 : 0);
    }
    if (snap.status === 'failed') {
      const msg = snap.error?.message || 'task failed';
      console.error(`task failed: ${msg}`);
      process.stdout.write(
        JSON.stringify({ taskId, status: 'failed', error: snap.error || {} }) + '\n',
      );
      await flushStreamsAndExit(snap.error?.status || 5);
    }
    if (snap.status === 'interrupted') {
      const msg = snap.error?.message || 'task interrupted';
      console.error(`task interrupted: ${msg}`);
      process.stdout.write(
        JSON.stringify({ taskId, status: 'interrupted', error: snap.error || {} }) + '\n',
      );
      await flushStreamsAndExit(snap.error?.status || 5);
    }
  }

  const handoff = {
    taskId,
    status: lastSnapshot?.status || 'running',
    nextSince: since,
    elapsed: Math.round((Date.now() - startedAt) / 1000),
  };
  process.stdout.write(JSON.stringify(handoff) + '\n');
  const stillRunningHint =
    stillRunningExitCode === 0
      ? 'This is a successful queued/running handoff, not a failure.'
      : `exit code ${stillRunningExitCode} = still running.`;
  process.stderr.write(
    `task ${taskId} still running after ${handoff.elapsed}s. ` +
      `Run \`"$OD_NODE_BIN" "$OD_BIN" media wait ${taskId} --since ${since}\` to continue in an agent runtime ` +
      `(${stillRunningHint}).\n`,
  );
  await flushStreamsAndExit(stillRunningExitCode);
}

function surfaceFetchError(err, daemonUrl) {
  const cause = err && typeof err === 'object' ? err.cause : null;
  const code =
    cause && typeof cause === 'object' && typeof cause.code === 'string'
      ? cause.code
      : null;
  const causeMsg =
    cause && typeof cause === 'object' && typeof cause.message === 'string'
      ? cause.message
      : '';
  let detail = err && err.message ? err.message : String(err);
  if (code) detail = `${code}${causeMsg ? ` — ${causeMsg}` : ''}`;
  else if (causeMsg) detail = causeMsg;
  console.error(`failed to reach daemon at ${daemonUrl}: ${detail}`);
  if (code === 'EPERM' || code === 'ENETUNREACH') {
    console.error(
      'hint: outbound connect was denied by a sandbox. If you launched ' +
        'this command from a code agent, check the agent\'s sandbox / ' +
        'network policy. The OpenDesign daemon itself is unaffected - it can be ' +
        'reached from a regular shell.',
    );
  }
}

function parseFlags(argv, opts = {}) {
  const stringFlags = opts.string instanceof Set ? opts.string : new Set();
  const booleanFlags = opts.boolean instanceof Set ? opts.boolean : new Set();
  const knownFlags = new Set([...stringFlags, ...booleanFlags]);
  // Positionals collected silently; callers that take `<id>` style
  // positional args (e.g. `od plugin info <id>`) re-scan `argv`
  // themselves to pick them up. Strict positional rejection here
  // would break those commands, so we only enforce strict-flag
  // semantics for things that *are* prefixed with `--`.
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a || !a.startsWith('--')) {
      // Positional — let the caller decide what to do with it.
      continue;
    }
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if (knownFlags.size > 0 && !knownFlags.has(key)) {
      throw new Error(
        `unknown flag: --${key}. Run with --help for the list of accepted flags.`,
      );
    }
    if (eq >= 0) {
      out[key] = a.slice(eq + 1);
      continue;
    }
    if (booleanFlags.has(key)) {
      out[key] = true;
      continue;
    }
    if (stringFlags.has(key)) {
      const next = argv[i + 1];
      if (next == null) {
        throw new Error(`flag --${key} requires a value`);
      }
      out[key] = next;
      i++;
      continue;
    }
    const next = argv[i + 1];
    if (next != null && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function positionalArgs(argv, stringFlags = new Set()) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a) continue;
    if (!a.startsWith('--')) {
      out.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if (eq < 0 && stringFlags.has(key)) i++;
  }
  return out;
}

function repeatableFlagValues(argv, name) {
  const values = [];
  const prefix = `--${name}=`;
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (typeof item !== 'string') continue;
    if (item.startsWith(prefix)) {
      const value = item.slice(prefix.length).trim();
      if (value) values.push(value);
      continue;
    }
    if (item === `--${name}`) {
      const value = typeof argv[i + 1] === 'string' ? argv[i + 1].trim() : '';
      if (value && !value.startsWith('--')) values.push(value);
      i++;
    }
  }
  return values;
}

async function cliDaemonUrl(flags) {
  return resolveDaemonUrl({ flagUrl: flags?.['daemon-url'] });
}

async function cliDaemonBaseUrl(flags) {
  return (await cliDaemonUrl(flags)).replace(/\/$/, '');
}

function printMediaHelp() {
  console.log(publicCliHelp(`Usage: od media scaffold --composition-dir .hyperframes-cache/<id> [opts]
       od media generate --surface <image|video|audio> --model <id> [opts]
       "$OD_NODE_BIN" "$OD_BIN" media generate --surface <image|video|audio> --model <id> [opts]

Scaffold:
  Creates hyperframes.json, meta.json, and index.html without running
  HyperFrames init or installing global skills. The target must be new and
  live directly under .hyperframes-cache.
  --json is accepted for consistency; scaffold output is always one JSON line.

Generate required:
  --surface  image | video | audio
  --model    Model id from /api/media/models (e.g. gpt-image-2, seedance-2, suno-v5).
  --project  Project id. Auto-resolved from OD_PROJECT_ID when invoked by the daemon.
  --workspace <id>         Explicit Workspace id for a bound project.
  --workspace-member <id>  Explicit Workspace member id for a bound project.

Common options:
  --prompt "<text>"         Generation prompt. ElevenLabs SFX prompts must stay under 450 characters.
  --prompt-file <path|->     Read the prompt from a file, or - for stdin (for long-form prompts).
  --output <filename>       File to write under the project. Auto-named if omitted.
  --aspect 1:1|16:9|9:16|4:3|3:4
  --length <seconds>        Video length.
  --duration <seconds>      Audio duration.
  --prompt-influence <0-1>  ElevenLabs SFX prompt adherence. Higher values follow the prompt more closely.
  --loop                    ElevenLabs SFX only: request a seamless loop.
  --voice <voice-id>        Speech / TTS voice.
  --language <lang>         Language boost for TTS (e.g. Chinese,Yue for Cantonese).
  --audio-kind music|speech|sfx
  --composition-dir <path>  hyperframes-html only — project-relative path
                            to the dir containing hyperframes.json /
                            meta.json / index.html. Use \`media scaffold\` to
                            create it; the daemon renders it with its pinned
                            HyperFrames runtime.
  --image <path>            Project-relative reference image; repeat for
                            providers that support multiple references.
                            The first video image is the first frame; the rest
                            are references. Existing providers still receive
                            the first image through the legacy single-image field.
  --daemon-url <url>

Output: a single line of JSON: {"file": { name, size, kind, mime, ... }}
  Slow models return {"taskId": "...", "nextSince": n} with exit 0 instead —
  a successful queued handoff, not a failure. Poll with \`media wait\`:
  exit 0 = done ({"file": ...} on stdout), exit 2 = still running (re-run
  the wait command stderr prints, carrying forward nextSince), 5 = failed.
  Standalone wait calls accept the same Workspace pair. Tool-token calls retain
  their injected authorization proof automatically through every poll.

Worked generate→wait loop (POSIX bash — do NOT translate to PowerShell;
parse JSON with python3, not jq):

  out=\$("\$OD_NODE_BIN" "\$OD_BIN" media generate --project "\$OD_PROJECT_ID" \\
    --surface image --model flux-pro-ultra --prompt "..." --aspect 16:9)
  last=\$(printf '%s\\n' "\$out" | tail -1)
  task_id=\$(printf '%s\\n' "\$last" | python3 -c "import sys,json; print(json.load(sys.stdin).get('taskId',''))" 2>/dev/null)
  since=\$(printf '%s\\n' "\$last" | python3 -c "import sys,json; print(json.load(sys.stdin).get('nextSince',0))" 2>/dev/null)
  while [ -n "\$task_id" ]; do
    out=\$("\$OD_NODE_BIN" "\$OD_BIN" media wait "\$task_id" --since "\${since:-0}")
    ec=\$?
    last=\$(printf '%s\\n' "\$out" | tail -1)
    since=\$(printf '%s\\n' "\$last" | python3 -c "import sys,json; print(json.load(sys.stdin).get('nextSince',0))" 2>/dev/null)
    if [ "\$ec" -eq 0 ]; then task_id=""; elif [ "\$ec" -ne 2 ]; then echo "\$out" >&2; exit "\$ec"; fi
  done
  printf '%s\\n' "\$last"

Skills should call this and then reference the returned filename in their
artifact / message body. The daemon writes the bytes into the project's
files folder so the FileViewer can preview them immediately.

Multi-user daemons take provider keys from your hub account:
  od secret set MEDIA_API_KEY:<provider> --value-file -
A failed task then names the missing key ({"code":"SECRET_MISSING","details":{"name":"MEDIA_API_KEY:<provider>"},"nextStep":"add-account-key"}).`));
}

// ---------------------------------------------------------------------------
// Subcommand: od mcp
// ---------------------------------------------------------------------------

async function runMcp(args) {
  if (args[0] === 'install') {
    return runMcpInstall(args.slice(1));
  }
  let flags;
  try {
    flags = parseFlags(args, {
      string: MCP_STRING_FLAGS,
      boolean: MCP_BOOLEAN_FLAGS,
    });
  } catch (err) {
    console.error(err.message);
    printMcpHelp();
    process.exit(2);
  }
  if (flags.help || flags.h) {
    printMcpHelp();
    return;
  }

  const { ensureMcpDaemonUrl } = await import('./mcp-bootstrap.js');
  const daemonUrl = await ensureMcpDaemonUrl({
    flagUrl: flags['daemon-url'],
  });

  const { runMcpStdio } = await import('./mcp.js');
  await runMcpStdio({
    daemonUrl,
    ...(flags['daemon-url']
      ? {}
      : {
          resolveDaemonUrl: async () => await ensureMcpDaemonUrl({}),
        }),
  });
}

function printMcpHelp() {
  console.log(`Usage: od mcp [--daemon-url <url>]

Run a stdio MCP (Model Context Protocol) server that proxies project
tool calls to a running OpenDesign daemon. Wire it into a coding agent
in another repo so the agent can pull files from a local OpenDesign
project and create project-scoped artifacts without exporting a zip
every iteration.

Options:
  --daemon-url <url>   OpenDesign daemon HTTP base URL. Resolution
                       order: this flag, OD_DAEMON_URL, inherited sidecar status,
                       then http://127.0.0.1:7456. Each new MCP spawn
                       discovers the live daemon URL at startup, so
                       MCP client configs stay valid across daemon
                       restarts even when the port is ephemeral. A
                       packaged install also starts the signed Open
                       Design app in --headless mode when its daemon
                       is stopped; no Electron window is opened. The
                       MCP server re-discovers the registered runtime
                       before calls and safely retries reads when the
                       daemon changes ports, so an existing task can
                       survive an OpenDesign restart.

Environment:
  OD_MCP_STDIO_IDLE_EXIT_MS
                       Milliseconds without MCP activity before this
                       stdio process exits. Defaults to 1800000 (30
                       minutes), is capped at 86400000 (24 hours), and
                       can be set to 0 to keep the process alive until
                       the MCP client disconnects.

Tools exposed:
  list_projects                  list every OpenDesign project
  get_active_context             what project/file the user has open right now
  get_artifact([project, entry]) bundle: entry file + every referenced sibling
  get_project([project])         single project metadata
  get_file([project, path])      file contents (textual mimes only for now)
  search_files(query[, project]) literal substring search across textual files
  list_files([project])          project files + artifactManifest sidecars
  create_artifact(name, content) create one normal artifact entry file

When project is omitted, get_artifact / get_project / get_file /
search_files / list_files / create_artifact default to the project the
user has open in OpenDesign; get_artifact and get_file additionally
default to the active file. The response stamps usedActiveContext so
callers can see which project/file got resolved.

For the copy-paste, per-client snippet (with absolute paths resolved
for your machine, plus a one-click deeplink for Cursor), open Settings
→ MCP server in the OpenDesign app. The daemon must be running locally
for tool calls to succeed.

To register this server into a coding agent's own config automatically:
  od mcp install <agent> [--uninstall] [--print] [--json] [--daemon-url <url>]
  Agents: ${AGENT_SLUGS.join(' ')}`);
}

// ---------------------------------------------------------------------------
// Subcommand: od mcp install <agent>
//
// Wires this daemon's stdio MCP server into a coding agent's own config.
// The pure planner (mcp-agent-install.ts) maps a resolved launch spec onto
// one of three strategies — drive the agent's own `mcp add/remove` CLI,
// deep-merge a JSON config file, or (for unverified formats) print a
// ready-to-paste snippet. This executor performs the IO the planner avoids.
// ---------------------------------------------------------------------------

// Resolve the canonical launch spec from the running daemon's
// /api/mcp/install-info (the same payload the Settings → MCP panel and the
// Codex one-click install use), so every install path configures byte-for-
// byte the same command. Falls back to a minimal `od mcp --daemon-url`
// spec when the daemon is unreachable.
async function resolveMcpLaunchSpec(flags) {
  const base = await cliDaemonBaseUrl(flags);
  try {
    const resp = await fetch(`${base}/api/mcp/install-info`);
    if (resp.ok) {
      const info = await resp.json();
      if (info && typeof info.command === 'string' && Array.isArray(info.args)) {
        return {
          command: info.command,
          args: info.args,
          env: info.env && typeof info.env === 'object' ? info.env : {},
        };
      }
    }
  } catch {
    // daemon not running / unreachable — fall through to the minimal spec
  }
  return {
    command: 'od',
    args: ['mcp', '--daemon-url', base],
    env: {},
  };
}

function emitInstallResult(useJson, result) {
  if (useJson) {
    console.log(JSON.stringify(result));
    return;
  }
  if (result.ok) {
    console.log(`✓ ${result.message}`);
  } else {
    console.error(`✗ ${result.message}`);
  }
}

async function runMcpInstall(args) {
  let flags;
  try {
    flags = parseFlags(args, {
      string: MCP_INSTALL_STRING_FLAGS,
      boolean: MCP_INSTALL_BOOLEAN_FLAGS,
    });
  } catch (err) {
    console.error(err.message);
    printMcpInstallHelp();
    process.exit(2);
  }
  if (flags[MCP_INSTALL_CLI_PROBE_FLAG]) {
    console.log(MCP_INSTALL_CLI_PROBE_TOKEN);
    return;
  }
  if (flags.help || flags.h) {
    printMcpInstallHelp();
    return;
  }

  const slug = positionalArgs(args, MCP_INSTALL_STRING_FLAGS)[0];
  const useJson = Boolean(flags.json);
  if (!slug) {
    console.error('missing agent slug');
    printMcpInstallHelp();
    process.exit(2);
  }
  if (!isAgentSlug(slug)) {
    const msg = `unknown agent: ${slug} (expected one of: ${AGENT_SLUGS.join(' ')})`;
    emitInstallResult(useJson, { ok: false, agent: slug, message: msg });
    process.exit(2);
  }

  const uninstall = Boolean(flags.uninstall || flags.remove);
  const dryRun = Boolean(flags.print || flags['dry-run']);
  const serverName = flags.name || 'open-design';

  const os = await import('node:os');
  const spec = await resolveMcpLaunchSpec(flags);
  const plan = planAgentInstall(slug, spec, {
    home: os.homedir(),
    platform: process.platform,
    serverName,
  });

  if (plan.kind === 'manual') {
    const result = {
      ok: false,
      agent: slug,
      kind: 'manual',
      ...(dryRun ? { launchSpec: spec } : {}),
      configPath: plan.configPath,
      format: plan.format,
      snippet: plan.snippet,
      message: `${slug}: manual setup required. ${plan.reason}`,
    };
    if (useJson) {
      console.log(JSON.stringify(result));
    } else {
      console.error(`› ${result.message}`);
      if (plan.configPath) console.error(`  Config: ${plan.configPath}`);
      console.error(`  Add this ${plan.format} block:\n`);
      console.log(plan.snippet);
    }
    return;
  }

  if (plan.kind === 'cli') {
    const argv = uninstall ? plan.removeArgv : plan.addArgv;
    if (dryRun) {
      emitInstallResult(useJson, {
        ok: true,
        agent: slug,
        kind: 'cli',
        launchSpec: spec,
        command: `${plan.bin} ${argv.join(' ')}`,
        message: `would run: ${plan.bin} ${argv.join(' ')}`,
      });
      return;
    }
    const { spawn } = await import('node:child_process');
    const code = await new Promise((resolve) => {
      const child = spawn(plan.bin, argv, { stdio: 'inherit' });
      child.on('error', (err) => {
        console.error(`✗ failed to run ${plan.bin}: ${err.message}`);
        resolve(127);
      });
      child.on('exit', (c) => resolve(c ?? 0));
    });
    if (code !== 0) {
      emitInstallResult(useJson, {
        ok: false,
        agent: slug,
        kind: 'cli',
        message: `${plan.bin} exited with code ${code}`,
      });
      process.exit(code || 1);
    }
    emitInstallResult(useJson, {
      ok: true,
      agent: slug,
      kind: 'cli',
      message: uninstall
        ? `removed ${serverName} from ${slug}`
        : `installed ${serverName} into ${slug}`,
    });
    return;
  }

  // plan.kind === 'json'
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  let existing = null;
  try {
    existing = await fs.readFile(plan.configPath, 'utf8');
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }

  if (uninstall) {
    const next = removeJsonInstall(existing, plan);
    if (next == null) {
      emitInstallResult(useJson, {
        ok: true,
        agent: slug,
        kind: 'json',
        configPath: plan.configPath,
        message: `${serverName} not present in ${plan.configPath} — nothing to remove`,
      });
      return;
    }
    if (dryRun) {
      emitInstallResult(useJson, {
        ok: true,
        agent: slug,
        kind: 'json',
        configPath: plan.configPath,
        preview: next,
        message: `would update ${plan.configPath}`,
      });
      return;
    }
    await fs.writeFile(plan.configPath, next, 'utf8');
    emitInstallResult(useJson, {
      ok: true,
      agent: slug,
      kind: 'json',
      configPath: plan.configPath,
      message: `removed ${serverName} from ${plan.configPath}`,
    });
    return;
  }

  const next = applyJsonInstall(existing, plan);
  if (dryRun) {
    emitInstallResult(useJson, {
      ok: true,
      agent: slug,
      kind: 'json',
      launchSpec: spec,
      configPath: plan.configPath,
      preview: next,
      message: `would write ${plan.configPath}`,
    });
    return;
  }
  await fs.mkdir(path.dirname(plan.configPath), { recursive: true });
  await fs.writeFile(plan.configPath, next, 'utf8');
  emitInstallResult(useJson, {
    ok: true,
    agent: slug,
    kind: 'json',
    configPath: plan.configPath,
    message: `installed ${serverName} into ${plan.configPath}`,
  });
}

function printMcpInstallHelp() {
  console.log(`Usage: od mcp install <agent> [options]

Register OpenDesign's stdio MCP server into a coding agent's own config.

Agents:
  ${AGENT_SLUGS.join(' ')}

Options:
  --uninstall, --remove   Remove the OpenDesign MCP server instead.
  --print, --dry-run      Show what would change; write nothing.
  --json                  Machine-readable result (dry runs include launchSpec).
  --name <name>           MCP server name in the agent config (default: open-design).
  --daemon-url <url>      Daemon URL used to resolve the launch command.

The launch command is resolved from the running daemon's
/api/mcp/install-info, so the installed entry matches the Settings → MCP
panel snippet byte-for-byte. Start the daemon first for an exact match;
otherwise a minimal \`od mcp --daemon-url <url>\` command is used.`);
}

// ---------------------------------------------------------------------------
// Subcommand: od plugin …
// ---------------------------------------------------------------------------

// Plan §3.B1 / spec §12.4: CLI structured error helper. Maps a daemon
// HTTP error envelope (or a synthetic local error) to a stable exit
// code + a JSON envelope on stderr. Code agents read these to decide
// whether the failure is recoverable (re-grant capabilities, prompt
// the user, retry with --grant-caps, etc.).
function exitWithStructuredError({ code, message, data }) {
  const exit = RECOVERABLE_EXIT_CODES[code] ?? 1;
  const envelope = { error: { code, message, data: data ?? {} } };
  process.stderr.write(JSON.stringify(envelope) + '\n');
  process.exit(exit);
}

// Map a daemon HTTP response into the exit-code envelope. Returns the
// parsed body (so the caller can keep going if it doesn't want to exit).
//
// Daemon error envelopes come in two shapes in practice:
//   { error: { code, message, ... } }  — newer routes using sendApiError
//   { error: '<message>' }             — older flat-string routes
//                                         (e.g. POST /api/templates at
//                                         routes/project/index.ts)
// Normalize so a flat-string body still surfaces its message to the
// structured envelope instead of collapsing to `HTTP <status>: `, which
// would drop the only diagnostic the daemon actually returned to a
// headless caller.
async function structuredHttpFailure(resp, fallbackCode = 'daemon-not-running') {
  let raw = '';
  let parsed;
  try {
    raw = await resp.text();
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    parsed = {};
  }
  const errorObj =
    typeof parsed?.error === 'string'
      ? { message: parsed.error }
      : parsed?.error;
  const errCode = normalizeRecoverableErrorCode(errorObj?.code, errorObj?.message);
  if (errCode) {
    exitWithStructuredError({
      code:    errCode,
      message: errorObj?.message ?? `HTTP ${resp.status}`,
      data:    structuredErrorData(errorObj),
    });
  }
  exitWithStructuredError({
    code:    fallbackCode,
    message: errorObj?.message ?? `HTTP ${resp.status}${raw ? `: ${raw}` : ''}`,
    data:    structuredErrorData(errorObj),
  });
}

function normalizeRecoverableErrorCode(code, message) {
  if (code === 'DESKTOP_AUTH_PENDING') return 'desktop-auth-pending';
  if (code === 'FORBIDDEN' && /desktop import token rejected/i.test(String(message ?? ''))) {
    return 'desktop-import-token-rejected';
  }
  return code;
}

function structuredErrorData(error) {
  if (!error || typeof error !== 'object') return undefined;
  const data = {};
  if ('data' in error && error.data !== undefined) Object.assign(data, error.data);
  if ('details' in error && error.details !== undefined) data.details = error.details;
  if (typeof error.retryable === 'boolean') data.retryable = error.retryable;
  return Object.keys(data).length > 0 ? data : undefined;
}

async function runPlugin(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    printPluginHelp();
    process.exit(args.length === 0 ? 2 : 0);
  }
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case 'list':      return runPluginList(rest);
    case 'search':    return runPluginSearch(rest);
    case 'stats':     return runPluginStats(rest);
    case 'sources':   return runPluginSources(rest);
    case 'info':      return runPluginInfo(rest);
    case 'manifest':  return runPluginManifest(rest);
    case 'install':   return runPluginInstall(rest);
    case 'upgrade':   return runPluginUpgrade(rest);
    case 'uninstall': return runPluginUninstall(rest);
    case 'apply':     return runPluginApply(rest);
    case 'duplicate': return runPluginDuplicate(rest);
    case 'canon':     return runPluginCanon(rest);
    case 'diff':      return runPluginDiff(rest);
    case 'doctor':    return runPluginDoctor(rest);
    case 'replay':    return runPluginReplay(rest);
    case 'trust':     return runPluginTrust(rest);
    case 'snapshots': return runPluginSnapshots(rest);
    case 'simulate':  return runPluginSimulate(rest);
    case 'verify':    return runPluginVerify(rest);
    case 'events':    return runPluginEvents(rest);
    case 'run':       return runPluginRun(rest);
    case 'scaffold': return runPluginScaffold(rest);
    case 'validate': return runPluginValidate(rest);
    case 'pack':     return runPluginPack(rest);
    case 'candidates': return runPluginCandidates(rest);
    case 'login':    return runPluginLogin(rest);
    case 'whoami':   return runPluginWhoami(rest);
    case 'export':   return runPluginExport(rest);
    case 'publish':  return runPluginPublish(rest);
    case 'publish-repo': return runPluginPublishRepo(rest);
    case 'open-design-pr': return runPluginOpenDesignPr(rest);
    case 'yank':     return runPluginYank(rest);
    default:
      console.error(`unknown subcommand: od plugin ${sub}`);
      printPluginHelp();
      process.exit(2);
  }
}

// Phase 4 / spec §14.1 — `od plugin scaffold` interactive starter.
//
// Side-effect: writes a SKILL.md + open-design.json starter under
// `<targetDir>/<id>/`. Default targetDir is process.cwd() so a code
// agent can drop the scaffold into the current repo root.
async function runPluginScaffold(rest) {
  const flags = parseFlags(rest, {
    string: new Set([
      'id', 'title', 'description', 'task-kind', 'mode', 'scenario', 'out',
    ]),
    boolean: new Set(['help', 'h', 'json', 'with-claude-plugin']),
  });
  if (rest.length === 0 || flags.help || flags.h) {
    console.log(publicCliHelp(`Usage:
  od plugin scaffold --id <id> [--title "<title>"] [--description "<text>"]
                     [--task-kind new-generation|code-migration|figma-migration|tune-collab]
                     [--mode <mode>] [--scenario <scenario>]
                     [--out <dir>] [--with-claude-plugin]

Writes <out|cwd>/<id>/{SKILL.md,open-design.json,README.md}.`));
    process.exit(rest.length === 0 ? 2 : 0);
  }
  const id = typeof flags.id === 'string' && flags.id.length > 0
    ? flags.id
    : rest.find((a) => !a.startsWith('-'));
  if (!id) {
    console.error(publicCliHelp('Usage: od plugin scaffold --id <id>'));
    process.exit(2);
  }
  const targetDir = typeof flags.out === 'string' && flags.out.length > 0
    ? flags.out
    : process.cwd();
  const { scaffoldPlugin, ScaffoldError } = await import('./plugins/scaffold.js');
  try {
    const input = {
      targetDir,
      id,
      ...(flags.title       ? { title: flags.title }             : {}),
      ...(flags.description ? { description: flags.description } : {}),
      ...(flags['task-kind']
        ? { taskKind: flags['task-kind'] }
        : {}),
      ...(flags.mode        ? { mode: flags.mode }               : {}),
      ...(flags.scenario    ? { scenario: flags.scenario }       : {}),
      withClaudePlugin: Boolean(flags['with-claude-plugin']),
    };
    const result = await scaffoldPlugin(input);
    if (flags.json) return process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    console.log(`[scaffold] ${result.folder}`);
    for (const file of result.files) console.log(`  ${file}`);
    console.log(`\nNext: od plugin install ${result.folder}`);
  } catch (err) {
    if (err instanceof ScaffoldError) {
      console.error(`[scaffold] ${err.message}`);
      process.exit(2);
    }
    throw err;
  }
}

// Phase 4 / spec §11.5 / plan §3.W1 — `od plugin validate <folder>`.
//
// Pre-install lint pass against an author's working dir. Optionally
// fetches the daemon's registry view so skill / DS / atom refs in
// the manifest can be checked too; falls back to an empty registry
// when --no-daemon is set or the daemon is unreachable.
async function runPluginValidate(rest) {
  const flags = parseFlags(rest, {
    string:  new Set(['daemon-url']),
    boolean: new Set(['help', 'h', 'json', 'no-daemon']),
  });
  if (flags.help || flags.h || rest.length === 0 || rest[0]?.startsWith('-')) {
    console.log(publicCliHelp(`Usage:
  od plugin validate <folder> [--json] [--no-daemon] [--daemon-url <url>]

Runs the plugin doctor against an unfinished plugin folder before
install. Validates manifest shape, atom ids, until expressions, and
context refs against the live daemon registry (skip with --no-daemon).

Exit codes:
  0  doctor.ok = true
  4  doctor.ok = false (errors present)
  2  CLI usage error / folder unreadable`));
    process.exit(rest.length === 0 ? 2 : 0);
  }
  const folder = rest[0];

  // Try to load the daemon's registry view; the validator works
  // offline too — emits warnings instead of errors for refs we
  // can't resolve.
  let registry;
  if (!flags['no-daemon']) {
    const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
    try {
      const designSystemWorkspaceHeaders =
        workspaceHeadersFromExplicitFlags(flags);
      const [skillsResp, dsResp, atomsResp] = await Promise.all([
        fetch(`${base}/api/skills`).catch(() => null),
        fetch(`${base}/api/design-systems`, {
          ...(designSystemWorkspaceHeaders
            ? { headers: designSystemWorkspaceHeaders }
            : {}),
        }).catch(() => null),
        fetch(`${base}/api/atoms`).catch(() => null),
      ]);
      const skills = (skillsResp?.ok ? (await skillsResp.json())?.skills : []) ?? [];
      const designSystems = (dsResp?.ok ? (await dsResp.json())?.designSystems : []) ?? [];
      const atoms = (atomsResp?.ok ? (await atomsResp.json())?.atoms : []) ?? [];
      registry = {
        skills:        skills.map((s) => ({ id: s.id, title: s.name ?? s.title, description: s.description })),
        designSystems: designSystems.map((d) => ({ id: d.id, title: d.title })),
        craft:         [],
        atoms:         atoms.map((a) => ({ id: a.id, label: a.label })),
      };
    } catch {
      registry = undefined;
    }
  }

  let result;
  try {
    const { validatePluginFolder, flattenValidationDiagnostics } = await import('./plugins/validate.js');
    result = await validatePluginFolder({ folder, ...(registry ? { registry } : {}) });
    if (flags.json) {
      const flat = flattenValidationDiagnostics(result);
      process.stdout.write(JSON.stringify({
        ok:      result.ok,
        folder:  result.folder,
        ...(result.doctor ? { freshDigest: result.doctor.freshDigest, pluginId: result.doctor.pluginId } : {}),
        diagnostics: flat,
      }, null, 2) + '\n');
    } else {
      console.log(`[validate] folder: ${result.folder}`);
      if (result.doctor) {
        console.log(`[validate] pluginId: ${result.doctor.pluginId}`);
        console.log(`[validate] freshDigest: ${result.doctor.freshDigest.slice(0, 12)}\u2026`);
      }
      const diagnostics = (await import('./plugins/validate.js')).flattenValidationDiagnostics(result);
      const errors = diagnostics.filter((d) => d.severity === 'error');
      const warnings = diagnostics.filter((d) => d.severity === 'warning');
      const infos = diagnostics.filter((d) => d.severity === 'info');
      for (const d of errors)   console.error(`  [error]   ${d.code}: ${d.message}`);
      for (const d of warnings) console.warn (`  [warning] ${d.code}: ${d.message}`);
      for (const d of infos)    console.log  (`  [info]    ${d.code}: ${d.message}`);
      if (errors.length === 0 && warnings.length === 0 && infos.length === 0) {
        console.log('[validate] no issues');
      }
      console.log(`[validate] ok=${result.ok}`);
    }
  } catch (err) {
    console.error(`[validate] failed: ${err?.message ?? err}`);
    process.exit(2);
  }
  process.exit(result.ok ? 0 : 4);
}

// Phase 4 / spec §14 / plan §3.X1 — `od plugin pack <folder>`.
//
// Produces a gzip-compressed tar archive ready to install via the
// installer's HTTPS-tarball path. The output path is folder-base +
// version when the manifest exposes a version, otherwise folder-base.
async function runPluginPack(rest) {
  const flags = parseFlags(rest, {
    string:  new Set(['out']),
    boolean: new Set(['help', 'h', 'json']),
  });
  if (flags.help || flags.h || rest.length === 0 || rest[0]?.startsWith('-')) {
    console.log(publicCliHelp(`Usage:
  od plugin pack <folder> [--out <path>] [--json]

Builds a gzip-compressed tar archive of <folder> at --out (default
'<folder>/../<basename>-<manifest.version>.tgz'). The archive is the
exact shape \`od plugin install --source <https://...>\` consumes.

Skipped when packing:
  node_modules / .git / .next / dist / build / out / coverage /
  .turbo / .cache / .pnpm-store / .parcel-cache / .svelte-kit /
  .nuxt / .astro / .vercel / .vscode / .DS_Store / Thumbs.db
  (matches the installer's tarball-extract skiplist).
Symlinks are rejected at pack time (consistent with extract-time
rejection at install).

Exit codes:
  0  archive written
  2  CLI usage error
  4  pack-time error (missing open-design.json, invalid JSON, etc)`));
    process.exit(rest.length === 0 ? 2 : 0);
  }
  const folder = rest[0];
  try {
    const { packPlugin, PackPluginError } = await import('./plugins/pack.js');
    let result;
    try {
      result = await packPlugin({
        folder,
        ...(typeof flags.out === 'string' ? { out: flags.out } : {}),
      });
    } catch (err) {
      if (err instanceof PackPluginError) {
        if (flags.json) {
          process.stdout.write(JSON.stringify({ ok: false, error: err.message }, null, 2) + '\n');
        } else {
          console.error(`[pack] ${err.message}`);
        }
        process.exit(4);
      }
      throw err;
    }
    if (flags.json) {
      process.stdout.write(JSON.stringify({
        ok:            true,
        outPath:       result.outPath,
        bytes:         result.bytes,
        fileCount:     result.files.length,
        pluginId:      result.pluginId,
        pluginVersion: result.pluginVersion,
      }, null, 2) + '\n');
    } else {
      const idStr = result.pluginVersion
        ? `${result.pluginId ?? 'plugin'}@${result.pluginVersion}`
        : result.pluginId ?? 'plugin';
      console.log(`[pack] packed ${idStr}`);
      console.log(`[pack] out:    ${result.outPath}`);
      console.log(`[pack] files:  ${result.files.length}`);
      console.log(`[pack] bytes:  ${result.bytes}`);
      console.log(`\nNext: od plugin install --source ${result.outPath}`);
    }
  } catch (err) {
    console.error(`[pack] failed: ${err?.message ?? err}`);
    process.exit(2);
  }
}

async function runPluginLogin(rest) {
  const flags = parseFlags(rest, {
    string: new Set(['host']),
    boolean: new Set(['help', 'h']),
  });
  if (flags.help || flags.h) {
    console.log(publicCliHelp(`Usage:
  od plugin login [--host github.com]

Wraps GitHub CLI auth for OpenDesign registry publishing. The token stays in gh.`));
    return;
  }
  const host = typeof flags.host === 'string' ? flags.host : 'github.com';
  const version = await execGhBuffered(['--version'], { timeout: 10_000 });
  if (!version.ok) {
    console.error('[plugin login] GitHub CLI is required. Install gh from https://cli.github.com/ and retry.');
    process.exit(1);
  }
  const result = await spawnGhPassthrough(['auth', 'login', '--hostname', host, '--web']);
  process.exit(result.code ?? 0);
}

async function runPluginWhoami(rest) {
  const flags = parseFlags(rest, {
    string: new Set(['host']),
    boolean: new Set(['help', 'h', 'json']),
  });
  if (flags.help || flags.h) {
    console.log(publicCliHelp(`Usage:
  od plugin whoami [--host github.com] [--json]

Shows the GitHub account gh will use for OpenDesign registry publishing.`));
    return;
  }
  const host = typeof flags.host === 'string' ? flags.host : 'github.com';
  const auth = await execGhBuffered(['auth', 'status', '--hostname', host], { timeout: 10_000 });
  if (!auth.ok) {
    if (flags.json) {
      process.stdout.write(JSON.stringify({
        ok: false,
        host,
        message: 'GitHub CLI is not authenticated for this host.',
        log: auth.stderr || auth.stdout,
      }, null, 2) + '\n');
      return;
    }
    console.error(`[plugin whoami] gh is not authenticated for ${host}. Run: od plugin login --host ${host}`);
    if (auth.stderr || auth.stdout) console.error(auth.stderr || auth.stdout);
    process.exit(1);
  }
  const user = await execGhBuffered(['api', 'user', '--hostname', host], { timeout: 10_000 });
  let login = '';
  let name = '';
  try {
    const parsed = JSON.parse(user.stdout || '{}');
    login = typeof parsed.login === 'string' ? parsed.login : '';
    name = typeof parsed.name === 'string' ? parsed.name : '';
  } catch {
    // Keep the auth status useful even if gh api output is unavailable.
  }
  const payload = {
    ok: true,
    host,
    login,
    name,
    auth: auth.stderr || auth.stdout,
  };
  if (flags.json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  } else {
    console.log(`[plugin whoami] ${login || 'authenticated'}${name ? ` (${name})` : ''} @ ${host}`);
  }
}

async function execFileBuffered(command, args, opts = {}) {
  const { execFile } = await import('node:child_process');
  return new Promise((resolve) => {
    execFile(command, args, {
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      ...opts,
    }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error?.code,
        stdout: String(stdout ?? '').trim(),
        stderr: String(stderr ?? '').trim(),
        error,
      });
    });
  });
}

function quotePosixShellArg(value) {
  const text = String(value ?? '');
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function buildGhShellCommand(args) {
  return ['gh', ...args].map(quotePosixShellArg).join(' ');
}

function buildLoginShellCommand(innerCommand) {
  return `export PATH=${quotePosixShellArg(process.env.PATH ?? '')}; ${innerCommand}`;
}

async function execGhBuffered(args, opts = {}) {
  if (process.platform === 'win32') return execFileBuffered('gh', args, opts);
  const shell = process.env.SHELL && process.env.SHELL.trim() ? process.env.SHELL.trim() : '/bin/zsh';
  return execFileBuffered(shell, ['-c', buildLoginShellCommand(buildGhShellCommand(args))], {
    env: process.env,
    ...opts,
  });
}

async function spawnPassthrough(command, args, opts = {}) {
  const { spawn } = await import('node:child_process');
  return await new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'inherit', ...opts });
    child.on('error', (error) => resolve({ code: 1, error }));
    child.on('close', (code) => resolve({ code }));
  });
}

async function spawnGhPassthrough(args) {
  if (process.platform === 'win32') return spawnPassthrough('gh', args);
  const shell = process.env.SHELL && process.env.SHELL.trim() ? process.env.SHELL.trim() : '/bin/zsh';
  return spawnPassthrough(shell, ['-c', buildLoginShellCommand(buildGhShellCommand(args))], {
    env: process.env,
  });
}

function inferGithubHost(target) {
  if (!target || target === 'github.com') return 'github.com';
  try {
    const parsed = new URL(target);
    return parsed.hostname || 'github.com';
  } catch {
    // Marketplace ids are not URLs; v1 GitHub-backed auth defaults to github.com.
    return 'github.com';
  }
}

// Phase 4 / spec §14 — `od plugin export <projectId> --as <target>`.
//
// Produces a publish-ready folder from the AppliedPluginSnapshot
// behind a given project (or directly from a snapshot id). Three
// targets: 'od', 'claude-plugin', 'agent-skill'.
async function runPluginExport(rest) {
  const flags = parseFlags(rest, {
    string: new Set([
      'daemon-url',
      'as',
      'out',
      'snapshot-id',
      'project',
      'workspace',
      'workspace-member',
    ]),
    boolean: new Set(['help', 'h', 'json']),
  });
  if (rest.length === 0 || flags.help || flags.h) {
    console.log(publicCliHelp(`Usage:
  od plugin export <projectId> --as od|claude-plugin|agent-skill --out <dir>
  od plugin export --snapshot-id <id> --as od|claude-plugin|agent-skill --out <dir>

The export resolves through the daemon HTTP \`POST /api/applied-plugins/export\`
endpoint so the running daemon's installed_plugins / applied_plugin_snapshots
view is the single source of truth.`));
    process.exit(rest.length === 0 ? 2 : 0);
  }
  const positional = rest.find((a) => !a.startsWith('-'));
  const projectId = flags.project ?? positional ?? null;
  const snapshotId = typeof flags['snapshot-id'] === 'string' ? flags['snapshot-id'] : null;
  if (!projectId && !snapshotId) {
    console.error(publicCliHelp('Usage: od plugin export <projectId> --as <target> --out <dir>'));
    process.exit(2);
  }
  const target = String(flags.as ?? 'od');
  if (target !== 'od' && target !== 'claude-plugin' && target !== 'agent-skill') {
    console.error(`--as must be one of: od, claude-plugin, agent-skill (got "${target}")`);
    process.exit(2);
  }
  const out = typeof flags.out === 'string' && flags.out.length > 0
    ? flags.out
    : process.cwd();
  const base = (await pluginDaemonUrl(flags)).replace(/\/$/, '');
  const resp = await pluginFetch(flags, `${base}/api/applied-plugins/export`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify({
      ...(snapshotId ? { snapshotId } : { projectId }),
      target,
      outDir: out,
    }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    console.error(`POST /api/applied-plugins/export failed: ${resp.status} ${JSON.stringify(data)}`);
    process.exit(1);
  }
  if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  console.log(`[export] ${data.folder} (snapshot ${data.snapshotId})`);
  for (const f of data.files ?? []) console.log(`  ${f}`);
}

// Plan §3.B4 / spec §6: `od marketplace …` minimum verbs. Add / list /
// refresh / remove / trust. The Phase 3 follow-up wires
// `od plugin install <name>` resolution through these catalogs.
async function runMarketplace(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od marketplace add     <url> [--trust trusted|restricted]   Register a federated catalog.
  od marketplace list                                         List registered marketplaces.
  od marketplace info    <id>                                 Inspect one marketplace + cached manifest.
  od marketplace plugins <id> [--json]                        List cached plugin entries for one marketplace.
  od marketplace search  <query> [--json]                     Search cached marketplace entries.
  od marketplace doctor  [id] [--strict] [--json]             Validate cached marketplace entries.
  od marketplace login   <id|url> [--host github.com]         Authenticate gh for private GitHub catalogs.
  od marketplace refresh <id>                                 Re-fetch the manifest.
  od marketplace remove  <id>                                 Forget a marketplace.
  od marketplace trust   <id> [--trust trusted|restricted|official]
                                                              Update the marketplace trust tier.

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base (default OD_DAEMON_URL, inherited sidecar discovery, or http://127.0.0.1:7456).
  --json               Emit raw JSON (suitable for scripts).`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const sub = args[0];
  const rest = args.slice(1);
  const flags = parseFlags(rest, { string: PLUGIN_STRING_FLAGS, boolean: PLUGIN_BOOLEAN_FLAGS });
  const base = (await pluginDaemonUrl(flags)).replace(/\/$/, '');
  switch (sub) {
    case 'list': {
      const resp = await fetch(`${base}/api/marketplaces`);
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) return structuredHttpFailure(resp);
      if (flags.json) {
        process.stdout.write(JSON.stringify(data, null, 2) + '\n');
        return;
      }
      const rows = data?.marketplaces ?? [];
      if (rows.length === 0) {
        console.log(publicCliHelp('No marketplaces registered. Run `od marketplace add <url>`.'));
        return;
      }
      for (const m of rows) {
        console.log(`${m.id}  version=${m.version ?? 'unknown'}  spec=${m.specVersion ?? 'unknown'}  trust=${m.trust}  url=${m.url}`);
      }
      return;
    }
    case 'search': {
      // Plan §3.H4 / spec §12 — marketplace catalog query. Walks
      // every configured marketplace's plugins[] entry and matches
      // by substring on name + description + tags.
      const query = (rest.find((a) => !a.startsWith('-')) ?? '').toLowerCase();
      if (!query) {
        console.error(publicCliHelp('Usage: od marketplace search "<query>" [--tag <tag>]'));
        process.exit(2);
      }
      const tag = typeof flags.tag === 'string' ? flags.tag.toLowerCase() : null;
      const resp = await fetch(`${base}/api/marketplaces`);
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      const matches = [];
      for (const mp of data?.marketplaces ?? []) {
        const plugins = mp.manifest?.plugins ?? [];
        for (const p of plugins) {
          const haystack = [
            p.name ?? '',
            p.description ?? '',
            ...(Array.isArray(p.tags) ? p.tags : []),
          ].join(' ').toLowerCase();
          if (!haystack.includes(query)) continue;
          if (tag && !(Array.isArray(p.tags) && p.tags.map((t) => t.toLowerCase()).includes(tag))) continue;
          matches.push({
            marketplaceId:  mp.id,
            marketplaceUrl: mp.url,
            marketplaceVersion: mp.version,
            name:           p.name,
            version:        p.version,
            source:         p.source,
            description:    p.description ?? '',
            tags:           p.tags ?? [],
          });
        }
      }
      if (flags.json) {
        process.stdout.write(JSON.stringify({ matches }, null, 2) + '\n');
        return;
      }
      if (matches.length === 0) {
        console.log(`No matches for "${query}"`);
        return;
      }
      for (const m of matches) {
        console.log(`${m.name}@${m.version}\t${m.source}\t${m.marketplaceId}@${m.marketplaceVersion}\t${m.description}`);
      }
      return;
    }
    case 'plugins': {
      const id = rest.find((a) => !a.startsWith('-'));
      if (!id) {
        console.error(publicCliHelp('Usage: od marketplace plugins <id> [--json]'));
        process.exit(2);
      }
      const resp = await fetch(`${base}/api/marketplaces/${encodeURIComponent(id)}/plugins`);
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        console.error(`plugins failed: ${resp.status} ${JSON.stringify(data)}`);
        process.exit(1);
      }
      const plugins = Array.isArray(data?.plugins) ? data.plugins : [];
      if (flags.json) {
        process.stdout.write(JSON.stringify({ marketplaceId: id, plugins }, null, 2) + '\n');
        return;
      }
      if (plugins.length === 0) {
        console.log(`No plugins in marketplace ${id}.`);
        return;
      }
      for (const p of plugins) {
        console.log(`${p.name}@${p.version}\t${p.source}\t${p.description ?? ''}`);
      }
      return;
    }
    case 'doctor': {
      const strict = flags.strict === true;
      const id = rest.find((a) => !a.startsWith('-'));
      const resp = id
        ? await fetch(`${base}/api/marketplaces/${encodeURIComponent(id)}`)
        : await fetch(`${base}/api/marketplaces`);
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        console.error(`doctor failed: ${resp.status} ${JSON.stringify(data)}`);
        process.exit(1);
      }
      const rows = id ? [data] : (data?.marketplaces ?? []);
      const { doctorMarketplace } = await import('./plugins/marketplace-doctor.js');
      const reports = [];
      for (const row of rows) {
        reports.push(await doctorMarketplace({
          id: row.id,
          trust: row.trust,
          manifest: row.manifest,
          strict,
        }));
      }
      const ok = reports.every((report) => report.ok);
      if (flags.json) {
        process.stdout.write(JSON.stringify({ ok, reports }, null, 2) + '\n');
      } else {
        for (const report of reports) {
          console.log(`[marketplace doctor] ${report.backendId}: ${report.ok ? 'ok' : 'issues'} (${report.entriesChecked} entries)`);
          for (const issue of report.issues) {
            console.log(`  [${issue.severity}] ${issue.code}${issue.pluginName ? ` ${issue.pluginName}` : ''}: ${issue.message}`);
          }
        }
      }
      process.exit(ok ? 0 : 1);
    }
    case 'login': {
      const target = rest.find((a) => !a.startsWith('-'));
      const host = typeof flags.host === 'string'
        ? flags.host
        : inferGithubHost(target ?? 'github.com');
      const version = await execFileBuffered('gh', ['--version'], { timeout: 10_000 });
      if (!version.ok) {
        console.error('[marketplace login] GitHub CLI is required. Install gh from https://cli.github.com/ and retry.');
        process.exit(1);
      }
      console.log(`[marketplace login] authenticating gh for ${host}. Tokens stay in gh, not OpenDesign.`);
      const result = await spawnPassthrough('gh', ['auth', 'login', '--hostname', host, '--web']);
      process.exit(result.code ?? 0);
    }
    case 'add': {
      const url = rest.find((a) => !a.startsWith('-'));
      if (!url) {
        console.error(publicCliHelp('Usage: od marketplace add <url> [--trust trusted|restricted]'));
        process.exit(2);
      }
      const trust = flags.trust ?? 'restricted';
      const resp = await fetch(`${base}/api/marketplaces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, trust }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        console.error(`add failed: ${resp.status} ${JSON.stringify(data)}`);
        process.exit(1);
      }
      console.log(`[marketplace] added ${data.id} (${data.url}) trust=${data.trust}`);
      return;
    }
    case 'info':
    case 'refresh':
    case 'remove':
    case 'trust': {
      const id = rest.find((a) => !a.startsWith('-')
        && a !== flags.trust);
      if (!id) {
        console.error(`Usage: od marketplace ${sub} <id>`);
        process.exit(2);
      }
      let url;
      let method = 'GET';
      let body;
      if (sub === 'info')         url = `${base}/api/marketplaces/${encodeURIComponent(id)}`;
      else if (sub === 'refresh') { url = `${base}/api/marketplaces/${encodeURIComponent(id)}/refresh`; method = 'POST'; }
      else if (sub === 'remove')  { url = `${base}/api/marketplaces/${encodeURIComponent(id)}`; method = 'DELETE'; }
      else if (sub === 'trust') {
        const trust = flags.trust ?? 'trusted';
        url = `${base}/api/marketplaces/${encodeURIComponent(id)}/trust`;
        method = 'POST';
        body = JSON.stringify({ trust });
      }
      const resp = await fetch(url, {
        method,
        ...(body ? { headers: { 'content-type': 'application/json' }, body } : {}),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        console.error(`${sub} failed: ${resp.status} ${JSON.stringify(data)}`);
        process.exit(1);
      }
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      return;
    }
    default:
      console.error(`unknown subcommand: od marketplace ${sub}`);
      process.exit(2);
  }
}

// Plan §3.A5 / spec §16 Phase 5: operator escape hatch for snapshot GC.
// Two subcommands:
//   - `od plugin snapshots list [--project <id>]` — list snapshots
//   - `od plugin snapshots prune [--before <ts>]` — force-delete expired
//     (and optionally older-than-cutoff unreferenced) rows.
async function runPluginSnapshots(args) {
  const sub = args[0];
  if (!sub || sub === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od plugin snapshots list  [--project <id>] [--workspace <id> --workspace-member <id>]
                                                               List applied plugin snapshots.
  od plugin snapshots show  <snapshotId> [--json]          Print one snapshot's full contents.
  od plugin snapshots diff  <id-a> <id-b> [--json]         Compare two snapshots field-by-field.
  od plugin snapshots prune [--before <unix-ms>]           Delete expired (or older-than-cutoff) snapshots.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const snapshotStringFlags =
    sub === 'list' ? PLUGIN_PROJECT_RESOURCE_STRING_FLAGS : PLUGIN_STRING_FLAGS;
  const flags = parseFlags(args.slice(1), {
    string: snapshotStringFlags,
    boolean: PLUGIN_BOOLEAN_FLAGS,
  });
  const base = (await pluginDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};
  if (sub === 'show') {
    const positional = args.slice(1).filter((a) => !a.startsWith('-'));
    const id = positional[0];
    if (!id) {
      console.error(publicCliHelp('Usage: od plugin snapshots show <snapshotId>'));
      process.exit(2);
    }
    const url = `${base}/api/applied-plugins/${encodeURIComponent(id)}`;
    const resp = await pluginFetch(flags, url);
    if (resp.status === 404) {
      console.error(`snapshot ${id} not found`);
      process.exit(72);
    }
    if (!resp.ok) {
      console.error(`GET ${url} failed: ${resp.status} ${await resp.text()}`);
      process.exit(1);
    }
    const data = await resp.json();
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  if (sub === 'diff') {
    const positional = args.slice(1).filter((a) => !a.startsWith('-'));
    if (positional.length < 2) {
      console.error(publicCliHelp('Usage: od plugin snapshots diff <id-a> <id-b>'));
      process.exit(2);
    }
    const [idA, idB] = positional;
    const [respA, respB] = await Promise.all([
      pluginFetch(flags, `${base}/api/applied-plugins/${encodeURIComponent(idA)}`),
      pluginFetch(flags, `${base}/api/applied-plugins/${encodeURIComponent(idB)}`),
    ]);
    if (respA.status === 404) { console.error(`snapshot ${idA} not found`); process.exit(72); }
    if (respB.status === 404) { console.error(`snapshot ${idB} not found`); process.exit(72); }
    if (!respA.ok || !respB.ok) {
      console.error(`fetch failed: ${respA.status} / ${respB.status}`);
      process.exit(1);
    }
    const a = await respA.json();
    const b = await respB.json();
    const { diffSnapshots } = await import('./plugins/snapshot-diff.js');
    const report = diffSnapshots({ a, b });
    if (flags.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      return;
    }
    const digestNote = report.digestEqual
      ? '\u2713 manifestSourceDigest equal (e2e-2 invariant holds)'
      : '\u2717 manifestSourceDigest DIFFERS (replay would diverge)';
    console.log(`[snapshots diff] ${idA} \u2194 ${idB}`);
    console.log(`  ${digestNote}`);
    console.log(`  ${report.added} added, ${report.removed} removed, ${report.changed} changed`);
    if (report.entries.length === 0) {
      console.log('  (no field-level differences)');
      return;
    }
    for (const e of report.entries) {
      const tag = e.kind === 'added' ? '+' : e.kind === 'removed' ? '-' : '~';
      if (e.summary) {
        console.log(`  ${tag} ${e.field}  (${e.summary})`);
      } else if (e.kind === 'changed') {
        console.log(`  ${tag} ${e.field}: ${e.before ?? ''} \u2192 ${e.after ?? ''}`);
      } else if (e.kind === 'added') {
        console.log(`  ${tag} ${e.field}: ${e.after ?? ''}`);
      } else {
        console.log(`  ${tag} ${e.field}: ${e.before ?? ''}`);
      }
    }
    return;
  }
  if (sub === 'list') {
    const url = flags.project
      ? `${base}/api/projects/${encodeURIComponent(flags.project)}/applied-plugins`
      : `${base}/api/applied-plugins`;
    const resp = await fetch(url, { headers: workspaceHeaders });
    if (!resp.ok) {
      console.error(`GET ${url} failed: ${resp.status} ${await resp.text()}`);
      process.exit(1);
    }
    const data = await resp.json();
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  if (sub === 'prune') {
    const url = `${base}/api/applied-plugins/prune`;
    const before = flags.before ? Number(flags.before) : undefined;
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(before ? { before } : {}),
    });
    if (!resp.ok) {
      console.error(`POST ${url} failed: ${resp.status} ${await resp.text()}`);
      process.exit(1);
    }
    const data = await resp.json();
    if (flags.json) {
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      return;
    }
    console.log(`[snapshots] pruned ${data.removed ?? 0} snapshot(s)`);
    return;
  }
  console.error(`unknown subcommand: od plugin snapshots ${sub}`);
  process.exit(2);
}

// Plan §3.B3: `od plugin run <id>` shorthand. Today this is a thin
// wrapper around `od plugin apply` + `POST /api/runs` so a code agent
// can drive the apply→start→follow loop without two hops.
async function runPluginRun(rest) {
  const flags = parseFlags(rest, {
    string: PLUGIN_PROJECT_RESOURCE_STRING_FLAGS,
    boolean: PLUGIN_BOOLEAN_FLAGS,
  });
  const id = positionalArgs(rest, PLUGIN_PROJECT_RESOURCE_STRING_FLAGS)[0];
  if (!id) {
    console.error(publicCliHelp('Usage: od plugin run <id> --project <projectId> [--inputs <json>] [--agent <id>] [--message "<text>"] [--grant-caps a,b] [--follow]'));
    process.exit(2);
  }
  if (!flags.project) {
    console.error('--project <projectId> is required (Phase 1.5 will add the auto-create wrapper)');
    process.exit(2);
  }
  const inputs = flags.inputs ? safeParseJson(flags.inputs) ?? {} : {};
  const grantCaps = typeof flags['grant-caps'] === 'string' && flags['grant-caps'].length > 0
    ? flags['grant-caps'].split(',').map((c) => c.trim()).filter(Boolean)
    : [];
  const base = (await pluginDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};
  // 1. Apply (returns ApplyResult + manifestSourceDigest).
  const applyResp = await fetch(`${base}/api/plugins/${encodeURIComponent(id)}/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...workspaceHeaders },
    body: JSON.stringify({ inputs, grantCaps, projectId: flags.project }),
  });
  const applyData = await applyResp.json().catch(() => ({}));
  if (!applyResp.ok) {
    console.error(`apply failed: ${applyResp.status} ${JSON.stringify(applyData)}`);
    process.exit(applyResp.status === 422 ? 67 : 1);
  }
  // 2. Start the run with pluginId so the daemon resolver pins the
  //    snapshot to the run object.
  const runResp = await fetch(`${base}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...workspaceHeaders },
    body: JSON.stringify({
      projectId:        flags.project,
      pluginId:         id,
      pluginInputs:     inputs,
      grantCaps,
      ...(flags.conversation ? { conversationId: flags.conversation } : {}),
      ...(flags.message ? { message: flags.message } : {}),
      ...(flags.agent ? { agentId: flags.agent } : {}),
      ...(flags.model ? { model: flags.model } : {}),
      ...(flags['snapshot-id'] ? { appliedPluginSnapshotId: flags['snapshot-id'] } : {}),
    }),
  });
  const runData = await runResp.json().catch(() => ({}));
  if (!runResp.ok) {
    if (runResp.status === 409 && runData?.error?.code === 'capabilities-required') {
      const missing = (runData.error.data?.missing ?? []).join(',');
      console.error(`[run] capabilities required: ${missing}`);
      console.error(`[run] retry with --grant-caps ${missing} or run \`od plugin trust ${id} --capabilities ${missing}\``);
      process.exit(66);
    }
    console.error(`run failed: ${runResp.status} ${JSON.stringify(runData)}`);
    process.exit(1);
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify({ apply: applyData, run: runData }, null, 2) + '\n');
    if (flags.follow) await streamRunEvents(base, runData.runId, workspaceHeaders);
    return;
  }
  console.log(`[run] started run ${runData.runId} (snapshot ${runData.appliedPluginSnapshotId ?? applyData?.appliedPlugin?.snapshotId ?? 'n/a'})`);
  if (flags.follow) {
    await streamRunEvents(base, runData.runId, workspaceHeaders);
  }
}

async function pluginDaemonUrl(flags) {
  return cliDaemonUrl(flags);
}

function pluginFetch(flags, input, init = {}) {
  const scoped = workspaceHeadersFromExplicitFlags(flags) ?? {};
  const headers = {
    ...scoped,
    ...(init.headers ?? {}),
  };
  return fetch(input, { ...init, headers });
}

// Plan §3.Y1 — filter knobs on `od plugin list` (and feeds
// `od plugin search` below). Recognising these as string flags
// keeps the parseFlags() argv consumer happy.
async function runPluginList(rest) {
  const flags = parseFlags(rest, {
    string:  PLUGIN_LIST_FILTER_FLAGS,
    boolean: PLUGIN_LIST_BOOLEAN_FLAGS,
  });
  if (flags.help || flags.h) {
    console.log(publicCliHelp(`Usage:
  od plugin list [--task-kind <kind>] [--mode <mode>] [--tag <tag>] \\
                 [--trust <tier>] [--bundled | --no-bundled] [--json]

Lists installed plugins. Filters AND together: --task-kind=code-migration
+ --tag=phase-7 returns only code-migration plugins tagged 'phase-7'.

  --task-kind   Match od.taskKind (new-generation / figma-migration /
                code-migration / tune-collab).
  --mode        Match od.mode.
  --tag         Match an entry in tags[].
  --trust       Match trust tier (trusted / restricted / bundled).
  --bundled     Restrict to bundled plugins (sourceKind='bundled' OR
                trust='bundled').
  --no-bundled  Exclude bundled plugins.`));
    process.exit(0);
  }
  const data = await fetchPluginList(flags);
  const filtered = await applyPluginFilters(data?.plugins ?? [], flags);
  emitPluginList({ entries: filtered, json: !!flags.json, emptyMessage: 'No plugins matched the filter.' });
}

// Plan §3.Y1 — `od plugin search <query>`.
async function runPluginSearch(rest) {
  const flags = parseFlags(rest, {
    string:  PLUGIN_LIST_FILTER_FLAGS,
    boolean: PLUGIN_LIST_BOOLEAN_FLAGS,
  });
  const positional = rest.filter((a) => !a.startsWith('-'));
  const query = positional[0];
  if (flags.help || flags.h || !query) {
    console.log(publicCliHelp(`Usage:
  od plugin search <query> [--task-kind <kind>] [--mode <mode>] \\
                           [--tag <tag>] [--trust <tier>] \\
                           [--bundled | --no-bundled] [--json]

Free-text search across installed plugins. Matches case-insensitively
on id / title / description / tags. Combines with the same filter
flags as 'od plugin list'.`));
    process.exit(query ? 0 : 2);
  }
  const data = await fetchPluginList(flags);
  const filtered = await applyPluginFilters(data?.plugins ?? [], flags, query);
  emitPluginList({
    entries: filtered,
    json:    !!flags.json,
    emptyMessage: `No installed plugins matched "${query}".`,
    showRank: true,
  });
}

// Plan §3.DD1 — `od plugin stats`. Pretty-prints the
// pluginInventoryStats + snapshotInventoryStats aggregation. The
// daemon-side route owns the SQLite reads; the CLI is a thin
// formatter.
async function runPluginStats(rest) {
  const flags = parseFlags(rest, {
    string:  PLUGIN_STRING_FLAGS,
    boolean: PLUGIN_BOOLEAN_FLAGS,
  });
  if (flags.help || flags.h) {
    console.log(publicCliHelp(`Usage:
  od plugin stats [--json]

Prints an at-a-glance plugin + snapshot inventory:
  - Plugin counts by sourceKind, trust, taskKind.
  - Bundled vs. third-party split.
  - Plugins with elevated capabilities (fs:write, subprocess,
    bash, network, connector:*).
  - Snapshot total, status breakdown, project / run linkage.
  - Oldest / newest applied snapshot timestamps.`));
    process.exit(0);
  }
  const base = (await pluginDaemonUrl(flags)).replace(/\/$/, '');
  const url = `${base}/api/plugins/stats`;
  const resp = await pluginFetch(flags, url);
  if (!resp.ok) {
    console.error(`GET ${url} failed: ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  const data = await resp.json();
  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  const p = data?.plugins ?? {};
  const s = data?.snapshots ?? {};
  const lastInstalled = formatTimestamp(p.lastInstalledAt);
  const lastUpdated   = formatTimestamp(p.lastUpdatedAt);
  const oldestApplied = formatTimestamp(s.oldestAppliedAt);
  const newestApplied = formatTimestamp(s.newestAppliedAt);
  console.log('# Plugins');
  console.log(`  total:            ${p.total ?? 0}`);
  console.log(`  bundled:          ${p.bundled ?? 0}`);
  console.log(`  third-party:      ${p.thirdParty ?? 0}`);
  console.log(`  with elevated:    ${p.withElevatedCapabilities ?? 0}`);
  console.log(`  by sourceKind:    ${formatCounts(p.bySourceKind)}`);
  console.log(`  by trust:         ${formatCounts(p.byTrust)}`);
  console.log(`  by taskKind:      ${formatCounts(p.byTaskKind)}`);
  console.log(`  last installed:   ${lastInstalled}`);
  console.log(`  last updated:     ${lastUpdated}`);
  console.log('');
  console.log('# Snapshots');
  console.log(`  total:            ${s.total ?? 0}`);
  console.log(`  by status:        ${formatCounts(s.byStatus)}`);
  console.log(`  with project:     ${s.withProject ?? 0}`);
  console.log(`  with run:         ${s.withRun ?? 0}`);
  console.log(`  oldest applied:   ${oldestApplied}`);
  console.log(`  newest applied:   ${newestApplied}`);
}

function formatCounts(counts) {
  if (!counts || typeof counts !== 'object') return '(none)';
  const entries = Object.entries(counts).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return '(none)';
  return entries.map(([k, v]) => `${k}=${v}`).join(', ');
}

function formatTimestamp(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return '(none)';
  try { return new Date(ts).toISOString(); } catch { return String(ts); }
}

async function fetchPluginList(flags) {
  const url = `${(await pluginDaemonUrl(flags)).replace(/\/$/, '')}/api/plugins`;
  const resp = await pluginFetch(flags, url);
  if (!resp.ok) {
    console.error(`GET /api/plugins failed: ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  const data = await resp.json();
  return data;
}

async function applyPluginFilters(plugins, flags, query) {
  if (!Array.isArray(plugins) || plugins.length === 0) return [];
  const { searchInstalledPlugins } = await import('./plugins/search.js');
  const trustFlag = typeof flags.trust === 'string' ? flags.trust : undefined;
  const taskKind  = typeof flags['task-kind'] === 'string' ? flags['task-kind'] : undefined;
  const mode      = typeof flags.mode === 'string' ? flags.mode : undefined;
  const tag       = typeof flags.tag === 'string'  ? flags.tag  : undefined;
  let bundled;
  if (flags.bundled === true)         bundled = true;
  if (flags['no-bundled'] === true)   bundled = false;
  const result = searchInstalledPlugins({
    plugins,
    ...(typeof query === 'string' && query.trim() ? { query } : {}),
    ...(taskKind ? { taskKind } : {}),
    ...(mode     ? { mode } : {}),
    ...(tag      ? { tag } : {}),
    ...(trustFlag === 'trusted' || trustFlag === 'restricted' || trustFlag === 'bundled' ? { trust: trustFlag } : {}),
    ...(typeof bundled === 'boolean' ? { bundled } : {}),
  });
  return result.entries;
}

function emitPluginList({ entries, json, emptyMessage, showRank }) {
  if (json) {
    process.stdout.write(JSON.stringify({
      total: entries.length,
      plugins: entries.map((e) => ({
        ...e.plugin,
        ...(showRank ? { matched: e.matched, rank: e.rank } : {}),
      })),
    }, null, 2) + '\n');
    return;
  }
  if (entries.length === 0) {
    console.log(emptyMessage ?? 'No plugins matched.');
    return;
  }
  for (const entry of entries) {
    const p = entry.plugin;
    const tail = showRank && entry.matched.length > 0
      ? `  matched=[${entry.matched.join(',')}]`
      : '';
    console.log(`${p.id}@${p.version}  trust=${p.trust}  source=${p.sourceKind}  title="${p.title}"${tail}`);
  }
}

async function runPluginInfo(rest) {
  const flags = parseFlags(rest, { string: PLUGIN_STRING_FLAGS, boolean: PLUGIN_BOOLEAN_FLAGS });
  const id = rest.find((a) => !a.startsWith('--')
    && a !== flags['daemon-url']
    && a !== flags.source
    && a !== flags.version);
  if (!id) {
    console.error(publicCliHelp('Usage: od plugin info <id-or-marketplace-name> [--version <version|tag|range>] [--json]'));
    process.exit(2);
  }
  const base = (await pluginDaemonUrl(flags)).replace(/\/$/, '');
  const url = `${base}/api/plugins/${encodeURIComponent(id)}`;
  const resp = await pluginFetch(flags, url);
  if (resp.ok && !flags.version) {
    const data = await resp.json();
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  const mpResp = await pluginFetch(flags, `${base}/api/marketplaces`);
  if (mpResp.ok) {
    const mpData = await mpResp.json().catch(() => ({}));
    const resolved = resolveMarketplacePluginFromList(
      mpData?.marketplaces ?? [],
      flags.version ? `${id}@${flags.version}` : id,
    );
    if (resolved) {
      process.stdout.write(JSON.stringify({ marketplace: resolved }, null, 2) + '\n');
      return;
    }
  }
  if (!resp.ok) {
    console.error(`GET /api/plugins/${id} failed: ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  const data = await resp.json();
  process.stdout.write(JSON.stringify(data, null, 2) + '\n');
}

function resolveMarketplacePluginFromList(marketplaces, specifier) {
  const parsed = parseCliPluginSpecifier(specifier);
  const target = parsed.name.toLowerCase();
  for (const marketplace of marketplaces) {
    for (const entry of marketplace?.manifest?.plugins ?? []) {
      if (String(entry.name ?? '').toLowerCase() !== target) continue;
      const version = resolveCliEntryVersion(entry, parsed.range);
      if (!version) return null;
      return {
        marketplaceId: marketplace.id,
        marketplaceTrust: marketplace.trust,
        name: entry.name,
        version: version.version,
        source: version.source,
        ref: version.ref,
        integrity: version.integrity,
        manifestDigest: version.manifestDigest,
        entry,
      };
    }
  }
  return null;
}

function parseCliPluginSpecifier(input) {
  const trimmed = String(input ?? '').trim();
  const slash = trimmed.indexOf('/');
  const at = trimmed.lastIndexOf('@');
  if (slash > 0 && at > slash + 1) {
    return { name: trimmed.slice(0, at), range: trimmed.slice(at + 1) };
  }
  return { name: trimmed, range: undefined };
}

function resolveCliEntryVersion(entry, range) {
  if (entry?.yanked) return null;
  const versions = Array.isArray(entry?.versions) ? entry.versions : [];
  const target = range && range !== 'latest'
    ? (entry?.distTags?.[range] ?? range)
    : (entry?.distTags?.latest ?? entry?.version);
  const version = versions.find((item) => item.version === target) ?? null;
  if (version?.yanked) return null;
  return {
    version: target,
    source: version?.source ?? entry?.source,
    ref: version?.ref ?? entry?.ref,
    integrity: version?.integrity ?? version?.dist?.integrity ?? entry?.integrity ?? entry?.dist?.integrity,
    manifestDigest: version?.manifestDigest ?? version?.dist?.manifestDigest ?? entry?.manifestDigest ?? entry?.dist?.manifestDigest,
  };
}

// Plan §3.MM1 — `od plugin manifest <id>`. Prints just the parsed
// manifest JSON, no wrapper. Useful for plugin authors who want to
// compare the daemon's view to their on-disk open-design.json
// without scrolling past the registry record fields (sourceKind /
// fsPath / installedAt etc).
async function runPluginManifest(rest) {
  const flags = parseFlags(rest, { string: PLUGIN_STRING_FLAGS, boolean: PLUGIN_BOOLEAN_FLAGS });
  const id = rest.find((a) => !a.startsWith('--') && a !== flags['daemon-url'] && a !== flags.source);
  if (!id) {
    console.error(publicCliHelp('Usage: od plugin manifest <id>'));
    process.exit(2);
  }
  const url = `${(await pluginDaemonUrl(flags)).replace(/\/$/, '')}/api/plugins/${encodeURIComponent(id)}`;
  const resp = await pluginFetch(flags, url);
  if (resp.status === 404) {
    console.error(`plugin ${id} not found`);
    process.exit(65);
  }
  if (!resp.ok) {
    console.error(`GET /api/plugins/${id} failed: ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  const data = await resp.json();
  if (!data?.manifest) {
    console.error(`plugin ${id} has no recorded manifest (registry row is incomplete)`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(data.manifest, null, 2) + '\n');
}

// Plan §3.MM2 — `od plugin sources`. Lists every distinct install
// source string + count of plugins installed from it, ordered by
// count descending then source ascending. Useful for ops audits
// ('which github repos do my plugins come from') + for plugin
// authors comparing their fork to its upstream installs.
async function runPluginSources(rest) {
  const flags = parseFlags(rest, { string: PLUGIN_STRING_FLAGS, boolean: PLUGIN_BOOLEAN_FLAGS });
  const url = `${(await pluginDaemonUrl(flags)).replace(/\/$/, '')}/api/plugins`;
  const resp = await pluginFetch(flags, url);
  if (!resp.ok) {
    console.error(`GET /api/plugins failed: ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  const data = await resp.json();
  const plugins = Array.isArray(data?.plugins) ? data.plugins : [];
  const buckets = new Map();
  for (const p of plugins) {
    const key = `${p.sourceKind ?? 'unknown'}\t${p.source ?? '(none)'}`;
    const entry = buckets.get(key) ?? { sourceKind: p.sourceKind ?? 'unknown', source: p.source ?? '(none)', count: 0, plugins: [] };
    entry.count += 1;
    entry.plugins.push({ id: p.id, version: p.version });
    buckets.set(key, entry);
  }
  const rows = [...buckets.values()].sort((a, b) => {
    if (a.count !== b.count) return b.count - a.count;
    if (a.sourceKind !== b.sourceKind) return a.sourceKind.localeCompare(b.sourceKind);
    return a.source.localeCompare(b.source);
  });
  if (flags.json) {
    process.stdout.write(JSON.stringify({ total: plugins.length, sources: rows }, null, 2) + '\n');
    return;
  }
  if (rows.length === 0) {
    console.log('No plugins installed.');
    return;
  }
  console.log(`# Plugin install sources (total: ${plugins.length})`);
  for (const row of rows) {
    console.log(`  ${row.sourceKind.padEnd(11)}  ${String(row.count).padStart(3)}  ${row.source}`);
    for (const plug of row.plugins) {
      console.log(`               \u2514\u2500 ${plug.id}@${plug.version}`);
    }
  }
}

async function runPluginInstall(rest) {
  const flags = parseFlags(rest, { string: PLUGIN_STRING_FLAGS, boolean: PLUGIN_BOOLEAN_FLAGS });
  const source = typeof flags.source === 'string' ? flags.source : rest.find((a) => !a.startsWith('-'));
  if (!source) {
    console.error('Usage: od plugin install <source-or-name>\n' +
      '       od plugin install ./local-folder\n' +
      '       od plugin install github:owner/repo[@ref][/subpath]\n' +
      '       od plugin install https://example.com/plugin.tar.gz\n' +
      '       od plugin install <name>[@version|tag|range]  # resolves through configured marketplaces');
    process.exit(2);
  }
  const url = `${(await pluginDaemonUrl(flags)).replace(/\/$/, '')}/api/plugins/install`;
  const resp = await pluginFetch(flags, url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ source }),
  });
  if (!resp.ok || !resp.body) {
    console.error(`POST /api/plugins/install failed: ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let exitCode = 0;
  const events = [];
  let finalEvent = null;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      const lines = block.split('\n');
      const eventLine = lines.find((l) => l.startsWith('event: '));
      const dataLine  = lines.find((l) => l.startsWith('data: '));
      const event = eventLine ? eventLine.slice('event: '.length) : 'message';
      const data = dataLine ? safeParseJson(dataLine.slice('data: '.length)) : null;
      events.push({ event, data });
      if (event === 'progress') {
        if (!flags.json) console.log(`[install] ${data?.phase ?? '...'}: ${data?.message ?? ''}`);
      } else if (event === 'success') {
        finalEvent = data;
        if (!flags.json) console.log(`[install] ok — ${data?.plugin?.id}@${data?.plugin?.version} (trust=${data?.plugin?.trust})`);
        if (!flags.json && Array.isArray(data?.warnings) && data.warnings.length > 0) {
          for (const w of data.warnings) console.log(`[install] warn: ${w}`);
        }
      } else if (event === 'error') {
        finalEvent = data;
        if (!flags.json) console.error(`[install] error: ${data?.message ?? 'unknown'}`);
        exitCode = 1;
      }
    }
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify({
      ok: exitCode === 0,
      result: finalEvent,
      events,
    }, null, 2) + '\n');
  }
  process.exit(exitCode);
}

// Plan §3.Z2 — `od plugin upgrade <id>`. Re-installs the plugin
// from its recorded source. Streams the same SSE event shape as
// install, so 'progress' / 'success' / 'error' arrive verbatim.
// Plan §3.II1 — `od plugin events tail`. Tails the daemon's
// in-memory plugin event ring buffer via SSE. -f keeps the
// connection open and prints live events; otherwise prints the
// backlog and exits when the daemon closes the stream.
async function runPluginEvents(rest) {
  const sub = rest[0];
  if (!sub || sub === 'help' || rest.includes('--help') || rest.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od plugin events tail     [-f] [--since <id>] [--kind <k>] [--plugin-id <id>] [--json]
  od plugin events snapshot [--since <id>] [--kind <k>] [--plugin-id <id>] [--json]
  od plugin events stats    [--json]
  od plugin events purge    [--confirm] [--json]    (loopback-only)

Tail / snapshot / stats / purge over the daemon's in-memory
plugin event ring buffer (capped at 1000 entries; resets on
daemon restart).
Lifecycle vocabulary:
  plugin.installed | plugin.upgraded | plugin.uninstalled
  plugin.trust-changed | plugin.snapshot-pruned
  plugin.marketplace-refreshed | plugin.applied

  --since <id>       Trim backlog to events strictly after id.
  --kind <k>         Filter to a single kind.
  --plugin-id <id>   Filter to events touching one plugin id.
  -f / --follow      tail-only: keep the SSE stream open.
  --json             Emit raw JSON (one event per line on tail,
                     full report on snapshot/stats).`));
    process.exit(sub ? 0 : 2);
  }
  const flags = parseFlags(rest.slice(1), {
    string:  new Set([...PLUGIN_STRING_FLAGS, 'since', 'kind', 'plugin-id']),
    boolean: new Set([...PLUGIN_BOOLEAN_FLAGS, 'f', 'follow']),
  });
  const base = (await pluginDaemonUrl(flags)).replace(/\/$/, '');
  const since = typeof flags.since === 'string' ? Number(flags.since) : 0;
  const kindFilter = typeof flags.kind === 'string' && flags.kind.length > 0 ? flags.kind : null;
  const pluginIdFilter = typeof flags['plugin-id'] === 'string' && flags['plugin-id'].length > 0
    ? flags['plugin-id']
    : null;
  const matches = (ev) => {
    if (!ev) return false;
    if (kindFilter && ev.kind !== kindFilter) return false;
    if (pluginIdFilter && ev.pluginId !== pluginIdFilter) return false;
    return true;
  };

  if (sub === 'snapshot') {
    const url = `${base}/api/plugins/events/snapshot${Number.isFinite(since) && since > 0 ? `?since=${since}` : ''}`;
    const resp = await fetch(url);
    if (!resp.ok) {
      console.error(`GET ${url} failed: ${resp.status} ${await resp.text()}`);
      process.exit(1);
    }
    const data = await resp.json();
    const events = (Array.isArray(data?.events) ? data.events : []).filter(matches);
    if (flags.json) {
      process.stdout.write(JSON.stringify({ events, count: events.length, generatedAt: data?.generatedAt }, null, 2) + '\n');
      return;
    }
    if (events.length === 0) {
      console.log('[events snapshot] no events match filter');
      return;
    }
    for (const ev of events) {
      const ts = ev.at ? new Date(ev.at).toISOString() : '?';
      const detailKeys = ev.details ? Object.keys(ev.details).slice(0, 3).join(',') : '';
      console.log(`#${ev.id}  ${ts}  ${ev.kind}  pluginId=${ev.pluginId || '-'}` +
        (detailKeys ? `  details=${detailKeys}` : ''));
    }
    return;
  }

  if (sub === 'purge') {
    // Refuse to run without an explicit --confirm so 'od plugin
    // events purge' alone never drops audit data accidentally.
    const purgeFlags = parseFlags(rest.slice(1), {
      string:  new Set(['daemon-url']),
      boolean: new Set(['help', 'h', 'json', 'confirm']),
    });
    if (!purgeFlags.confirm) {
      console.error('[events purge] refusing without --confirm. This drops every event in the in-memory buffer.');
      process.exit(2);
    }
    const resp = await fetch(`${base}/api/plugins/events/purge`, { method: 'POST' });
    if (!resp.ok) {
      console.error(`POST /api/plugins/events/purge failed: ${resp.status} ${await resp.text()}`);
      process.exit(1);
    }
    const data = await resp.json();
    if (purgeFlags.json) {
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    } else {
      console.log(`[events purge] dropped ${data.purged ?? 0} event${(data.purged ?? 0) === 1 ? '' : 's'} (id range: ${data.firstId ?? '(none)'} \u2192 ${data.lastId ?? '(none)'}; preNextId=${data.preNextId})`);
    }
    return;
  }

  if (sub === 'stats') {
    const resp = await fetch(`${base}/api/plugins/events/stats`);
    if (!resp.ok) {
      console.error(`GET /api/plugins/events/stats failed: ${resp.status} ${await resp.text()}`);
      process.exit(1);
    }
    const data = await resp.json();
    if (flags.json) {
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      return;
    }
    const s = data?.stats ?? {};
    console.log('# Plugin events');
    console.log(`  total:           ${s.total ?? 0}`);
    console.log(`  by kind:         ${formatCounts(s.byKind)}`);
    console.log(`  by pluginId:     ${formatCounts(s.byPluginId)}`);
    console.log(`  oldest at:       ${formatTimestamp(s.oldestAt)}`);
    console.log(`  newest at:       ${formatTimestamp(s.newestAt)}`);
    console.log(`  id range:        ${s.firstId ?? '(none)'} \u2192 ${s.lastId ?? '(none)'}`);
    return;
  }

  if (sub !== 'tail') {
    console.error(`unknown subcommand: od plugin events ${sub}`);
    process.exit(2);
  }
  const follow = flags.f === true || flags.follow === true;
  const url = `${base}/api/plugins/events${Number.isFinite(since) && since > 0 ? `?since=${since}` : ''}`;
  const resp = await fetch(url, { headers: { accept: 'text/event-stream' } });
  if (!resp.ok || !resp.body) {
    console.error(`GET ${url} failed: ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const renderEvent = (channel, data) => {
    if (!matches(data)) return;
    if (flags.json) {
      process.stdout.write(JSON.stringify({ channel, ...data }) + '\n');
      return;
    }
    const ts = data?.at ? new Date(data.at).toISOString() : '?';
    const id = data?.id ?? '?';
    const tag = channel === 'backlog' ? '[bk]' : '[ev]';
    const detailKeys = data?.details ? Object.keys(data.details).slice(0, 3).join(',') : '';
    console.log(`${tag} #${id}  ${ts}  ${data?.kind ?? '?'}  pluginId=${data?.pluginId ?? '-'}` +
      (detailKeys ? `  details=${detailKeys}` : ''));
  };
  // Read until the daemon closes the stream OR --follow keeps it open
  // forever. Without --follow we still let the daemon drain the
  // backlog naturally; the route emits all backlog entries first,
  // and our reader exits when the connection closes (which the
  // daemon never does on its own, so we add a small idle timer).
  if (!follow) {
    // Non-follow: drain backlog, then exit after a short idle period
    // (the route never naturally closes; the SSE backlog is a one-shot
    // stream of event entries).
    let lastChunkAt = Date.now();
    const idleMs = 200;
    const idleTimer = setInterval(() => {
      if (Date.now() - lastChunkAt > idleMs) {
        clearInterval(idleTimer);
        try { reader.cancel(); } catch { /* ignore */ }
      }
    }, 100);
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        lastChunkAt = Date.now();
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() ?? '';
        for (const block of blocks) {
          const lines = block.split('\n');
          const ev = lines.find((l) => l.startsWith('event: '))?.slice('event: '.length) ?? 'message';
          const dat = lines.find((l) => l.startsWith('data: '))?.slice('data: '.length);
          if (!dat) continue;
          try { renderEvent(ev, JSON.parse(dat)); } catch { /* ignore */ }
        }
      }
    } finally {
      clearInterval(idleTimer);
    }
    return;
  }
  // Follow mode: read forever.
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      const lines = block.split('\n');
      const ev = lines.find((l) => l.startsWith('event: '))?.slice('event: '.length) ?? 'message';
      const dat = lines.find((l) => l.startsWith('data: '))?.slice('data: '.length);
      if (!dat) continue;
      try { renderEvent(ev, JSON.parse(dat)); } catch { /* ignore */ }
    }
  }
}

// Plan §3.FF1 — `od plugin verify <pluginId>` CI meta-command.
//
// Reads an optional .od-verify.json config from the plugin folder
// or --config <path> and runs the enabled subset of:
//
//   doctor   — calls /api/plugins/<id>/doctor
//   simulate — calls /api/plugins/<id> + simulatePipeline()
//   canon    — fetches /api/applied-plugins/<snapshotId>/canon and
//              compares against the on-disk fixture
//
// Aggregates into a unified pass/fail report. Exit 4 on any failed
// check; useful as a one-liner CI check for a plugin's repo.
async function runPluginVerify(rest) {
  const flags = parseFlags(rest, {
    string:  new Set([...PLUGIN_STRING_FLAGS, 'config']),
    boolean: PLUGIN_BOOLEAN_FLAGS,
  });
  const positional = rest.filter((a) => !a.startsWith('-'));
  const id = positional[0];
  if (flags.help || flags.h || !id) {
    console.log(publicCliHelp(`Usage:
  od plugin verify <pluginId> [--config <path>] [--json]

CI meta-command. Reads an optional config from
'<plugin-folder>/.od-verify.json' (or --config <path>) and runs:

  doctor    — manifest + atom + ref lint
  simulate  — convergence dry-run for every until expression,
              with per-stage signals from config.simulate.signals
  canon     — byte-equality check against
              config.canon.fixturePath using the snapshot at
              config.canon.snapshotId

Sample .od-verify.json:

  {
    "enabled": ["doctor", "simulate"],
    "simulate": {
      "signals": { "critique.score": 5, "build.passing": true },
      "iterationCap": 5
    },
    "canon": {
      "snapshotId": "snap-abc",
      "fixturePath": "tests/expected-block.md"
    }
  }

Exit codes:
  0  every enabled check passed
  4  one or more enabled checks failed
  2  CLI usage error / plugin not found / config malformed`));
    process.exit(id ? 0 : 2);
  }
  const base = (await pluginDaemonUrl(flags)).replace(/\/$/, '');

  // 1. Resolve the plugin record (fsPath + manifest).
  const pluginResp = await pluginFetch(flags, `${base}/api/plugins/${encodeURIComponent(id)}`);
  if (pluginResp.status === 404) {
    console.error(`plugin ${id} not found`);
    process.exit(65);
  }
  if (!pluginResp.ok) {
    console.error(`GET /api/plugins/${id} failed: ${pluginResp.status} ${await pluginResp.text()}`);
    process.exit(1);
  }
  const plugin = await pluginResp.json();

  // 2. Load .od-verify.json from --config or <fsPath>/.od-verify.json.
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const configPath = typeof flags.config === 'string'
    ? path.resolve(flags.config)
    : (typeof plugin?.fsPath === 'string' ? path.join(plugin.fsPath, '.od-verify.json') : null);
  let config = { enabled: ['doctor', 'simulate', 'canon'] };
  if (configPath) {
    try {
      const raw = await fs.readFile(configPath, 'utf8');
      config = JSON.parse(raw);
    } catch (err) {
      const e = err;
      if (e?.code !== 'ENOENT') {
        console.error(`[verify] cannot read config ${configPath}: ${e?.message ?? e}`);
        process.exit(2);
      }
      // ENOENT → run with defaults. canon will skip cleanly because no
      // config.canon entry was supplied.
    }
  }

  // 3. doctor (when enabled)
  const enabledSet = new Set((config.enabled ?? ['doctor', 'simulate', 'canon']).filter((c) =>
    c === 'doctor' || c === 'simulate' || c === 'canon'));
  let doctorReport = null;
  if (enabledSet.has('doctor')) {
    const doctorResp = await pluginFetch(flags, `${base}/api/plugins/${encodeURIComponent(id)}/doctor`);
    if (doctorResp.ok) {
      doctorReport = await doctorResp.json();
    }
  }

  // 4. simulate (when enabled)
  let simulateReport = null;
  if (enabledSet.has('simulate')) {
    const pipeline = plugin?.manifest?.od?.pipeline;
    if (pipeline && Array.isArray(pipeline.stages) && pipeline.stages.length > 0) {
      const { simulatePipeline } = await import('./plugins/simulate.js');
      simulateReport = simulatePipeline({
        pipeline,
        signals: config.simulate?.signals ?? {},
        ...(typeof config.simulate?.iterationCap === 'number' && config.simulate.iterationCap > 0
          ? { iterationCap: config.simulate.iterationCap }
          : {}),
      });
    }
  }

  // 5. canon (when enabled + fixture supplied)
  let canonActual = null;
  let canonExpected = null;
  if (enabledSet.has('canon') && config.canon?.snapshotId && config.canon?.fixturePath) {
    const fixturePath = path.resolve(
      typeof flags.config === 'string'
        ? path.dirname(path.resolve(flags.config))
        : (typeof plugin?.fsPath === 'string' ? plugin.fsPath : process.cwd()),
      config.canon.fixturePath,
    );
    try {
      canonExpected = await fs.readFile(fixturePath, 'utf8');
    } catch {
      canonExpected = null;
    }
    if (canonExpected !== null) {
      const canonResp = await pluginFetch(
        flags,
        `${base}/api/applied-plugins/${encodeURIComponent(config.canon.snapshotId)}/canon`,
        { headers: { accept: 'text/plain' } },
      );
      if (canonResp.ok) {
        canonActual = await canonResp.text();
      }
    }
  }

  // 6. Aggregate.
  const { verifyPlugin } = await import('./plugins/verify.js');
  const report = verifyPlugin({
    config: {
      enabled: [...enabledSet],
      ...(config.strict   === true     ? { strict:   true }      : {}),
      ...(config.simulate              ? { simulate: config.simulate } : {}),
      ...(config.canon                 ? { canon:    config.canon    } : {}),
    },
    ...(doctorReport   ? { doctor:        doctorReport } : {}),
    ...(simulateReport ? { simulate:      simulateReport } : {}),
    ...(canonActual    ? { canon:         canonActual } : {}),
    ...(canonExpected  ? { canonExpected: canonExpected } : {}),
  });
  if (flags.json) {
    process.stdout.write(JSON.stringify({ pluginId: id, ...report }, null, 2) + '\n');
  } else {
    console.log(`[verify] plugin ${id} \u2014 ${report.passed ? 'PASSED' : 'FAILED'}`);
    for (const o of report.outcomes) {
      const tag = o.status === 'passed' ? '\u2713'
                : o.status === 'failed' ? '\u2717'
                : o.status === 'skipped' ? '-'
                : '!';
      console.log(`  ${tag} ${o.summary}`);
    }
  }
  process.exit(report.passed ? 0 : 4);
}

// Plan §3.EE1 — `od plugin simulate <pluginId> [-s key=value ...]`.
//
// Walks the plugin's pipeline against caller-supplied signals and
// reports per-stage convergence (iterations + outcome). No LLM is
// invoked — this is a pure devloop dry-run for testing 'until'
// expressions.
//
// Signals are supplied via repeatable -s key=value flags. The
// closed UntilSignals vocabulary applies (critique.score /
// iterations / user.confirmed / preview.ok / build.passing /
// tests.passing); unknown keys surface as warnings.
async function runPluginSimulate(rest) {
  const flags = parseFlags(rest, {
    string:  new Set([...PLUGIN_STRING_FLAGS, 's', 'cap']),
    boolean: PLUGIN_BOOLEAN_FLAGS,
  });
  const positional = rest.filter((a) => !a.startsWith('-'));
  const id = positional[0];
  if (flags.help || flags.h || !id) {
    console.log(publicCliHelp(`Usage:
  od plugin simulate <pluginId> [-s key=value ...] [--cap <n>] [--json]

Walks the plugin's pipeline against caller-supplied signals and
reports per-stage convergence. No LLM is invoked.

Examples:
  # critique-theater stage that exits when score >= 4
  od plugin simulate my-plugin -s critique.score=5

  # build-test devloop where both signals must hold
  od plugin simulate code-migration \\
      -s build.passing=true -s tests.passing=true

  # raise the per-stage iteration cap (default 10)
  od plugin simulate my-plugin -s critique.score=2 --cap 20

Closed signal vocabulary:
  critique.score (number)
  iterations     (number)
  user.confirmed (boolean)
  preview.ok     (boolean)
  build.passing  (boolean)
  tests.passing  (boolean)`));
    process.exit(id ? 0 : 2);
  }
  // Collect every -s value (parseFlags returns the last only).
  const sValues = [];
  for (let i = 0; i < rest.length; i++) {
    if ((rest[i] === '-s' || rest[i] === '--signal') && typeof rest[i + 1] === 'string') {
      sValues.push(rest[i + 1]);
    }
  }
  // Fetch the plugin from the daemon so we get the resolved
  // manifest (including pipeline).
  const base = (await pluginDaemonUrl(flags)).replace(/\/$/, '');
  const resp = await pluginFetch(flags, `${base}/api/plugins/${encodeURIComponent(id)}`);
  if (resp.status === 404) {
    console.error(`plugin ${id} not found`);
    process.exit(65);
  }
  if (!resp.ok) {
    console.error(`GET /api/plugins/${id} failed: ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  const plugin = await resp.json();
  const pipeline = plugin?.manifest?.od?.pipeline;
  if (!pipeline || !Array.isArray(pipeline.stages) || pipeline.stages.length === 0) {
    if (flags.json) {
      process.stdout.write(JSON.stringify({ outcome: 'no-pipeline', stages: [] }, null, 2) + '\n');
    } else {
      console.log(`[simulate] plugin ${id} has no od.pipeline (or it is empty); nothing to walk.`);
    }
    return;
  }
  const { simulatePipeline, parseSignalKv } = await import('./plugins/simulate.js');
  const parsedSignals = parseSignalKv(sValues);
  for (const w of parsedSignals.warnings) console.warn(`[simulate] warn: ${w}`);
  const cap = typeof flags.cap === 'string' ? Number(flags.cap) : undefined;
  const result = simulatePipeline({
    pipeline,
    signals: parsedSignals.signals,
    ...(Number.isFinite(cap) && cap > 0 ? { iterationCap: cap } : {}),
  });
  if (flags.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  console.log(`[simulate] plugin ${id} \u2014 outcome: ${result.outcome}, totalIterations: ${result.totalIterations}`);
  for (const stage of result.stages) {
    const tag = stage.outcome === 'converged' ? '\u2713'
              : stage.outcome === 'cap'         ? '\u2717'
              : stage.outcome === 'unparsable'  ? '!'
              :                                   '\u2014';
    const reason = stage.reason ? `  (${stage.reason})` : '';
    const matched = stage.matched && stage.matched.length > 0
      ? `  matched=[${stage.matched.map((c) => `${c.signal}${c.op}${c.value}`).join(' && ')}]`
      : '';
    console.log(`  ${tag} ${stage.stageId}: ${stage.outcome} (${stage.iterations} iter)${reason}${matched}`);
  }
  // Exit non-zero on cap-hit / unparsable so CI can wire this
  // into a pipeline check easily.
  if (result.outcome === 'cap-hit' || result.outcome === 'unparsable') process.exit(4);
}

// Plan §3.CC1 / §3.DD2 — `od plugin canon <snapshotId>`. Prints the
// canonical `## Active plugin` block a snapshot will splice into
// the system prompt. Useful for understanding what the agent
// reads + locking byte-equality regression tests against the
// daemon's renderPluginBlock() output.
//
// --check <file> mode: compares the canon output against an
// on-disk fixture (typically committed under tests/fixtures/) and
// exits 4 on byte-mismatch. Lets a plugin author lock byte-
// equality without writing a new test harness.
async function runPluginCanon(rest) {
  const flags = parseFlags(rest, {
    string:  new Set([...PLUGIN_STRING_FLAGS, 'check']),
    boolean: PLUGIN_BOOLEAN_FLAGS,
  });
  const positional = rest.filter((a) => !a.startsWith('-'));
  const id = positional[0];
  if (flags.help || flags.h || !id) {
    console.log(publicCliHelp(`Usage:
  od plugin canon <snapshotId> [--json]
  od plugin canon <snapshotId> --check <expected-file>

Prints the canonical '## Active plugin' / '## Plugin inputs' /
'## Plugin atoms' block this snapshot would splice into the
system prompt. Default output is plain text; --json wraps the
block in { snapshotId, pluginId, block }.

--check <file> compares the canon output to the file's bytes and
exits 4 on mismatch. Useful for committing renderPluginBlock()
fixtures into a plugin's own tests/.`));
    process.exit(id ? 0 : 2);
  }
  const base = (await pluginDaemonUrl(flags)).replace(/\/$/, '');
  const url = `${base}/api/applied-plugins/${encodeURIComponent(id)}/canon`;
  const checkPath = typeof flags.check === 'string' ? flags.check : null;
  // --check always wants the raw text output; force text/plain.
  const wantsText = !flags.json || checkPath !== null;
  const headers = { accept: wantsText ? 'text/plain' : 'application/json' };
  const resp = await pluginFetch(flags, url, { headers });
  if (resp.status === 404) {
    console.error(`snapshot ${id} not found`);
    process.exit(72);
  }
  if (!resp.ok) {
    console.error(`GET ${url} failed: ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  if (checkPath) {
    const fs = await import('node:fs/promises');
    let expected;
    try {
      expected = await fs.readFile(checkPath, 'utf8');
    } catch (err) {
      console.error(`[canon --check] cannot read ${checkPath}: ${err?.message ?? err}`);
      process.exit(2);
    }
    const actual = await resp.text();
    if (actual === expected) {
      console.log(`[canon] \u2713 byte-equal to ${checkPath}`);
      return;
    }
    // Surface a small unified-diff preview so the author sees what
    // drifted. Full diff is left to the user's preferred tool.
    console.error(`[canon --check] \u2717 mismatch with ${checkPath}`);
    console.error(`  expected length: ${expected.length} bytes`);
    console.error(`  actual length:   ${actual.length} bytes`);
    const expectedLines = expected.split('\n');
    const actualLines   = actual.split('\n');
    const limit = Math.min(Math.max(expectedLines.length, actualLines.length), 40);
    for (let i = 0; i < limit; i++) {
      if (expectedLines[i] !== actualLines[i]) {
        console.error(`  line ${i + 1}:`);
        if (expectedLines[i] !== undefined) console.error(`    - ${expectedLines[i]}`);
        if (actualLines[i]   !== undefined) console.error(`    + ${actualLines[i]}`);
      }
    }
    process.exit(4);
  }
  if (flags.json) {
    const data = await resp.json();
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  const body = await resp.text();
  process.stdout.write(body);
  if (!body.endsWith('\n')) process.stdout.write('\n');
}

// Plan §3.AA1 — `od plugin diff <a> <b>`. Compares two installed
// plugins (by id) and prints a structured report. Useful for
// debugging replay invariance + reviewing version bumps.
async function runPluginDiff(rest) {
  const flags = parseFlags(rest, { string: PLUGIN_STRING_FLAGS, boolean: PLUGIN_BOOLEAN_FLAGS });
  const positional = rest.filter((a) => !a.startsWith('-'));
  if (flags.help || flags.h || positional.length < 2) {
    console.log(publicCliHelp(`Usage:
  od plugin diff <id-a> <id-b> [--json]

Compares two installed plugins (or two installs of the same id at
different versions) and prints every changed field. Output groups
into 'added' / 'removed' / 'changed' with one line per field.`));
    process.exit(positional.length < 2 ? 2 : 0);
  }
  const [idA, idB] = positional;
  const base = (await pluginDaemonUrl(flags)).replace(/\/$/, '');
  const [respA, respB] = await Promise.all([
    pluginFetch(flags, `${base}/api/plugins/${encodeURIComponent(idA)}`),
    pluginFetch(flags, `${base}/api/plugins/${encodeURIComponent(idB)}`),
  ]);
  if (!respA.ok) {
    console.error(`GET /api/plugins/${idA} failed: ${respA.status}`);
    process.exit(1);
  }
  if (!respB.ok) {
    console.error(`GET /api/plugins/${idB} failed: ${respB.status}`);
    process.exit(1);
  }
  const a = await respA.json();
  const b = await respB.json();
  const { diffPlugins } = await import('./plugins/diff.js');
  const report = diffPlugins({ a, b });
  if (flags.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }
  if (report.entries.length === 0) {
    console.log(`[diff] ${idA} and ${idB} are equivalent on every recorded field.`);
    return;
  }
  console.log(`[diff] ${idA} \u2194 ${idB} — ${report.added} added, ${report.removed} removed, ${report.changed} changed`);
  for (const e of report.entries) {
    const tag = e.kind === 'added'   ? '+'
              : e.kind === 'removed' ? '-'
              : '~';
    if (e.summary) {
      console.log(`  ${tag} ${e.field}  (${e.summary})`);
    } else if (e.kind === 'changed') {
      console.log(`  ${tag} ${e.field}: ${e.before ?? ''} \u2192 ${e.after ?? ''}`);
    } else if (e.kind === 'added') {
      console.log(`  ${tag} ${e.field}: ${e.after ?? ''}`);
    } else {
      console.log(`  ${tag} ${e.field}: ${e.before ?? ''}`);
    }
  }
}

async function runPluginUpgrade(rest) {
  const flags = parseFlags(rest, { string: PLUGIN_STRING_FLAGS, boolean: PLUGIN_BOOLEAN_FLAGS });
  const id = rest.find((a) => !a.startsWith('-') && a !== flags['daemon-url'] && a !== flags.source);
  if (!id) {
    console.error(publicCliHelp('Usage: od plugin upgrade <id> [--policy latest|pinned] [--json]'));
    process.exit(2);
  }
  const url = `${(await pluginDaemonUrl(flags)).replace(/\/$/, '')}/api/plugins/${encodeURIComponent(id)}/upgrade`;
  const resp = await pluginFetch(flags, url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({
      policy: flags.policy === 'pinned' ? 'pinned' : 'latest',
    }),
  });
  if (!resp.ok || !resp.body) {
    let msg = '';
    try { msg = await resp.text(); } catch { msg = ''; }
    console.error(`POST /api/plugins/${id}/upgrade failed: ${resp.status} ${msg}`);
    process.exit(1);
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let exitCode = 0;
  const events = [];
  let finalEvent = null;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      const lines = block.split('\n');
      const eventLine = lines.find((l) => l.startsWith('event: '));
      const dataLine  = lines.find((l) => l.startsWith('data: '));
      const event = eventLine ? eventLine.slice('event: '.length) : 'message';
      const data = dataLine ? safeParseJson(dataLine.slice('data: '.length)) : null;
      events.push({ event, data });
      if (event === 'progress') {
        if (!flags.json) console.log(`[upgrade] ${data?.phase ?? '...'}: ${data?.message ?? ''}`);
      } else if (event === 'success') {
        finalEvent = data;
        if (!flags.json) console.log(`[upgrade] ok — ${data?.plugin?.id}@${data?.plugin?.version} (trust=${data?.plugin?.trust})`);
        if (!flags.json && Array.isArray(data?.warnings) && data.warnings.length > 0) {
          for (const w of data.warnings) console.log(`[upgrade] warn: ${w}`);
        }
      } else if (event === 'error') {
        finalEvent = data;
        if (!flags.json) console.error(`[upgrade] error: ${data?.message ?? 'unknown'}`);
        exitCode = 1;
      }
    }
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify({
      ok: exitCode === 0,
      policy: flags.policy === 'pinned' ? 'pinned' : 'latest',
      result: finalEvent,
      events,
    }, null, 2) + '\n');
  }
  process.exit(exitCode);
}

async function runPluginUninstall(rest) {
  const flags = parseFlags(rest, { string: PLUGIN_STRING_FLAGS, boolean: PLUGIN_BOOLEAN_FLAGS });
  const id = rest.find((a) => !a.startsWith('-') && a !== flags['daemon-url'] && a !== flags.source);
  if (!id) {
    console.error(publicCliHelp('Usage: od plugin uninstall <id>'));
    process.exit(2);
  }
  const url = `${(await pluginDaemonUrl(flags)).replace(/\/$/, '')}/api/plugins/${encodeURIComponent(id)}/uninstall`;
  const resp = await pluginFetch(flags, url, { method: 'POST' });
  if (!resp.ok) {
    console.error(`POST /api/plugins/${id}/uninstall failed: ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  const data = await resp.json();
  console.log(`[uninstall] ${data?.removedFolder ? 'ok' : 'no-op'}${data?.warning ? ` (warning: ${data.warning})` : ''}`);
}

async function runPluginApply(rest) {
  const flags = parseFlags(rest, { string: PLUGIN_STRING_FLAGS, boolean: PLUGIN_BOOLEAN_FLAGS });
  const id = rest.find((a) => !a.startsWith('-')
    && a !== flags['daemon-url']
    && a !== flags.source
    && a !== flags.inputs
    && a !== flags.project
    && a !== flags['grant-caps']);
  if (!id) {
    console.error(publicCliHelp('Usage: od plugin apply <id> [--inputs <json>] [--input k=v ...] [--project <id>] [--grant-caps a,b]'));
    process.exit(2);
  }
  // Plan §3.B2: support both --inputs <json> and repeated --input k=v
  // forms so a code agent can build the inputs map without a JSON
  // shell-escape dance.
  let inputs = {};
  if (typeof flags.inputs === 'string' && flags.inputs.trim().length > 0) {
    try { inputs = JSON.parse(flags.inputs); } catch (err) {
      console.error(`--inputs must be valid JSON: ${err.message}`);
      process.exit(2);
    }
  }
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--input' && typeof rest[i + 1] === 'string') {
      const kv = rest[i + 1];
      const eq = kv.indexOf('=');
      if (eq > 0) {
        const k = kv.slice(0, eq);
        const v = kv.slice(eq + 1);
        inputs[k] = coerceCliValue(v);
      }
      i += 1;
    }
  }
  const grantCaps = typeof flags['grant-caps'] === 'string' && flags['grant-caps'].length > 0
    ? flags['grant-caps'].split(',').map((c) => c.trim()).filter(Boolean)
    : [];
  const url = `${(await pluginDaemonUrl(flags)).replace(/\/$/, '')}/api/plugins/${encodeURIComponent(id)}/apply`;
  let resp;
  try {
    resp = await pluginFetch(flags, url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ inputs, projectId: flags.project, grantCaps }),
    });
  } catch (err) {
    return exitWithStructuredError({
      code: 'daemon-not-running',
      message: `Cannot reach daemon at ${await pluginDaemonUrl(flags)}: ${err?.message ?? err}`,
    });
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    if (resp.status === 422 && Array.isArray(data?.fields)) {
      return exitWithStructuredError({
        code: 'missing-input',
        message: `Plugin "${id}" is missing required inputs: ${data.fields.join(', ')}`,
        data: { pluginId: id, missing: data.fields },
      });
    }
    return structuredHttpFailure(resp);
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  const snap = data?.appliedPlugin;
  if (snap) {
    console.log(`[apply] ${snap.pluginId}@${snap.pluginVersion} digest=${snap.manifestSourceDigest.slice(0, 12)}…`);
    console.log(`[apply] context: ${(data.contextItems ?? []).map((c) => `${c.kind}:${c.id ?? c.name ?? c.path}`).join(', ')}`);
    if (Array.isArray(data.warnings) && data.warnings.length > 0) {
      for (const w of data.warnings) console.log(`[apply] warn: ${w}`);
    }
  } else {
    console.log(JSON.stringify(data));
  }
}

async function runPluginDuplicate(rest) {
  const flags = parseFlags(rest, { string: PLUGIN_STRING_FLAGS, boolean: PLUGIN_BOOLEAN_FLAGS });
  const id = rest.find((a) => !a.startsWith('-')
    && a !== flags['daemon-url']
    && a !== flags.name);
  if (!id) {
    console.error(publicCliHelp('Usage: od plugin duplicate <id> [--name "<project name>"] [--json]'));
    process.exit(2);
  }
  const url = `${(await pluginDaemonUrl(flags)).replace(/\/$/, '')}/api/plugins/${encodeURIComponent(id)}/duplicate-project`;
  const body = typeof flags.name === 'string' && flags.name.trim().length > 0
    ? { name: flags.name.trim() }
    : {};
  let resp;
  try {
    resp = await pluginFetch(flags, url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    return exitWithStructuredError({
      code: 'daemon-not-running',
      message: `Cannot reach daemon at ${await pluginDaemonUrl(flags)}: ${err?.message ?? err}`,
    });
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json().catch(() => ({}));
  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  console.log(`[duplicate] created project ${data.projectId} from ${data.sourcePluginId} -> ${data.relPath}`);
  if (Array.isArray(data.warnings) && data.warnings.length > 0) {
    for (const warning of data.warnings) console.log(`[duplicate] warn: ${warning}`);
  }
}

function coerceCliValue(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

async function runPluginCandidates(rest) {
  const sub = rest[0];
  const args = rest.slice(1);
  const candidateStringFlags = new Set([
    'daemon-url',
    'project',
    'action',
    'workspace',
    'workspace-member',
  ]);
  const flags = parseFlags(args, {
    string: candidateStringFlags,
    boolean: new Set(['help', 'h', 'json', 'include-dismissed']),
  });
  if (!sub || sub === 'help' || flags.help || flags.h) {
    console.log(publicCliHelp(`Usage:
  od plugin candidates list --project <projectId> [--json] [--include-dismissed]
       --workspace <id> --workspace-member <id>
  od plugin candidates draft <candidateId> --project <projectId> [--json]
       --workspace <id> --workspace-member <id>
  od plugin candidates dismiss <candidateId> --project <projectId> [--json]
       --workspace <id> --workspace-member <id>

Lists and formalizes persisted skill-to-plugin candidates.`));
    process.exit(!sub ? 2 : 0);
  }
  const projectId = typeof flags.project === 'string' && flags.project.length > 0 ? flags.project : '';
  if (!projectId) {
    console.error('--project <projectId> is required');
    process.exit(2);
  }
  const base = (await pluginDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};
  if (sub === 'list') {
    const qs = flags['include-dismissed'] ? '?includeDismissed=true' : '';
    const resp = await fetch(
      `${base}/api/projects/${encodeURIComponent(projectId)}/plugin-candidates${qs}`,
      { headers: workspaceHeaders },
    );
    const data = await resp.json().catch(() => null);
    if (!resp.ok) {
      console.error(`GET plugin candidates failed: ${resp.status} ${JSON.stringify(data)}`);
      process.exit(1);
    }
    if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
    if (candidates.length === 0) {
      console.log('No plugin candidates.');
      return;
    }
    for (const candidate of candidates) {
      console.log(`${candidate.id}\t${candidate.status}\t${candidate.title}\t${candidate.draftPath ?? ''}`);
    }
    return;
  }
  const candidateId = positionalArgs(args, candidateStringFlags)[0];
  if (!candidateId) {
    console.error(`candidate id is required for ${sub}`);
    process.exit(2);
  }
  if (sub === 'draft') {
    const resp = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/plugin-candidates/${encodeURIComponent(candidateId)}/draft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...workspaceHeaders },
      body: '{}',
    });
    const data = await resp.json().catch(() => null);
    if (flags.json) {
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    } else if (resp.ok) {
      console.log(`[candidate] draft: ${data.draftPath}`);
      console.log(`[candidate] validation ok=${data.validation?.ok}`);
    } else {
      console.error(`[candidate] draft failed: ${data?.message ?? JSON.stringify(data)}`);
    }
    process.exit(resp.ok ? 0 : resp.status === 422 ? 4 : 1);
  }
  if (sub === 'dismiss') {
    const resp = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/plugin-candidates/${encodeURIComponent(candidateId)}/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...workspaceHeaders },
      body: '{}',
    });
    const data = await resp.json().catch(() => null);
    if (flags.json) process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    else if (resp.ok) console.log(`[candidate] dismissed ${candidateId}`);
    else console.error(`[candidate] dismiss failed: ${data?.message ?? JSON.stringify(data)}`);
    process.exit(resp.ok ? 0 : 1);
  }
  console.error(`unknown subcommand: od plugin candidates ${sub}`);
  process.exit(2);
}

// Phase 4 / spec §14.1 — `od plugin publish --to <catalog>`.
//
// Reads the installed plugin's manifest metadata (or the snapshot's
// frozen view via --snapshot-id) and prints the catalog submission URL
// + PR body. With `--open` the CLI auto-launches the system browser
// against the URL so the author lands on the catalog's submission form
// in one step. We never POST anywhere — the upstream review flow is
// always under the author's control.
async function runPluginPublish(rest) {
  const flags = parseFlags(rest, {
    string: new Set([
      'daemon-url',
      'to',
      'snapshot-id',
      'repo',
      'catalog',
      'workspace',
      'workspace-member',
    ]),
    boolean: new Set(['help', 'h', 'json', 'open']),
  });
  if (rest.length === 0 || flags.help || flags.h) {
    console.log(publicCliHelp(`Usage:
  od plugin publish <pluginId> --to anthropics-skills|awesome-agent-skills|clawhub|skills-sh
                    [--repo <github-url>] [--snapshot-id <id>] [--open] [--json]
  od plugin publish <pluginId> --to marketplace-json --catalog ./open-design-marketplace.json --repo <github-url>

The CLI prints the catalog's submission URL + a pre-filled PR body.
Pass --open to auto-launch the system browser. Use --snapshot-id to
publish from a frozen run snapshot rather than the live installed copy.`));
    process.exit(rest.length === 0 ? 2 : 0);
  }
  const id = rest.find((a) => !a.startsWith('-')
    && a !== flags.to
    && a !== flags.repo
    && a !== flags['snapshot-id']);
  const target = String(flags.to ?? '');
  if (!id) {
    console.error(publicCliHelp('Usage: od plugin publish <pluginId> --to <catalog>'));
    process.exit(2);
  }
  if (!target) {
    console.error('--to <catalog> is required (one of: anthropics-skills, awesome-agent-skills, clawhub, skills-sh, marketplace-json)');
    process.exit(2);
  }
  const base = (await pluginDaemonUrl(flags)).replace(/\/$/, '');
  // Pull the plugin metadata from the daemon. We do this through the
  // existing /api/plugins/:id endpoint so the CLI never needs a direct
  // SQLite handle; everything stays loopback-mediated.
  let meta = { pluginId: id, pluginVersion: '0.0.0' };
  try {
    const resp = await pluginFetch(flags, `${base}/api/plugins/${encodeURIComponent(id)}`);
    if (resp.ok) {
      const row = await resp.json();
      // The daemon's plugin row carries a stored `version` plus the full
      // manifest. For project-local plugins (`generated-plugin/`, snapshots,
      // freshly imported folders) the stored `version` is `'0.0.0'` until
      // the registry handshake runs, but the manifest's `version` is the
      // real value the author wrote. Mirror `plugins/marketplaces.ts:298,328`
      // and prefer the manifest version when the stored row reads as the
      // pre-handshake sentinel. Closes #1765.
      const storedVersion = typeof row.version === 'string' && row.version.length > 0
        ? row.version
        : null;
      const manifestVersion = typeof row.manifest?.version === 'string' && row.manifest.version.length > 0
        ? row.manifest.version
        : null;
      const resolvedVersion = (storedVersion && storedVersion !== '0.0.0')
        ? storedVersion
        : (manifestVersion ?? storedVersion ?? '0.0.0');
      meta = {
        pluginId:          row.id ?? id,
        pluginVersion:     resolvedVersion,
        ...(row.title              ? { pluginTitle: row.title }                       : {}),
        ...(row.manifest?.description ? { pluginDescription: row.manifest.description } : {}),
      };
    }
  } catch {
    // Best-effort; if the daemon isn't reachable we still try to build
    // a link from the user's flags so the author doesn't need a daemon
    // to publish.
  }
  if (typeof flags.repo === 'string' && flags.repo.length > 0) {
    meta.repoUrl = flags.repo;
  }
  if (target === 'marketplace-json') {
    if (typeof flags.catalog !== 'string' || flags.catalog.length === 0) {
      console.error('--catalog <path> is required for --to marketplace-json');
      process.exit(2);
    }
    if (!meta.repoUrl) {
      console.error('--repo <github-url> is required for --to marketplace-json so the source can be reproduced');
      process.exit(2);
    }
    const outcome = await publishToMarketplaceJson({
      catalogPath: flags.catalog,
      meta,
    });
    if (flags.json) {
      process.stdout.write(JSON.stringify(outcome, null, 2) + '\n');
    } else {
      console.log(`[publish] updated ${outcome.catalogPath}`);
      console.log(`[publish] ${outcome.entry.name}@${outcome.entry.version} -> ${outcome.entry.source}`);
    }
    return;
  }
  const { buildPublishLink, PublishError } = await import('./plugins/publish.js');
  let link;
  try {
    link = buildPublishLink({ catalog: target, meta });
  } catch (err) {
    if (err instanceof PublishError) {
      console.error(`[publish] ${err.message}`);
      process.exit(2);
    }
    throw err;
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify(link, null, 2) + '\n');
  } else {
    console.log(`[publish] ${link.catalogLabel}`);
    console.log(link.url);
    console.log('---');
    console.log(link.prBody);
  }
  if (flags.open) {
    const opener = process.platform === 'darwin' ? 'open'
      : process.platform === 'win32' ? 'start'
      : 'xdg-open';
    const { spawn } = await import('node:child_process');
    spawn(opener, [link.url], { detached: true, stdio: 'ignore' }).unref();
  }
}

async function runPluginPublishRepo(rest) {
  const flags = parseFlags(rest, {
    string: new Set(['host', 'owner']),
    boolean: new Set(['help', 'h', 'json', 'dry-run']),
  });
  if (rest.length === 0 || flags.help || flags.h) {
    console.log(publicCliHelp(`Usage:
  od plugin publish-repo <folder> [--host github.com] [--owner github-login-or-org] [--dry-run] [--json]

Creates or updates the public GitHub repository named by the plugin manifest.
If plugin.repo is missing or uses a placeholder owner, the CLI resolves the
target from --owner, a trusted manifest owner, local gh auth status, then the
GitHub API as a last resort. It never publishes to placeholder owners.`));
    process.exit(rest.length === 0 ? 2 : 0);
  }
  const folder = rest.find((a) => !a.startsWith('-') && a !== flags.host && a !== flags.owner);
  if (!folder) {
    console.error(publicCliHelp('Usage: od plugin publish-repo <folder>'));
    process.exit(2);
  }

  const [{ resolve, join }, { readFile, writeFile, stat, mkdtemp, readdir, rm, mkdir, cp }, { pathToFileURL }, os] = await Promise.all([
    import('node:path'),
    import('node:fs/promises'),
    import('node:url'),
    import('node:os'),
  ]);
  const absFolder = resolve(process.cwd(), folder);
  const manifestPath = resolve(absFolder, 'open-design.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const host = typeof flags.host === 'string' ? flags.host : 'github.com';
  const target = await resolvePluginGithubTarget({ host, owner: flags.owner, manifest, purpose: 'publish-repo' });
  const normalized = normalizeManifestRepoForOwner(manifest, target.owner);
  if (normalized.changed && !flags['dry-run']) {
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await pluginCliValidateFolder(absFolder);
  }

  const repo = parseGithubRepoUrl(normalized.repoUrl);
  if (!repo) {
    console.error(`[publish-repo] invalid plugin.repo after normalization: ${normalized.repoUrl}`);
    process.exit(2);
  }
  const steps = [];
  const run = async (label, command, args, opts = {}) => {
    steps.push({ label, command: [command, ...args].join(' ') });
    if (flags['dry-run']) return { ok: true, stdout: '', stderr: '' };
    const result = await (command === 'gh'
      ? execGhBuffered(args, { cwd: opts.cwd ?? absFolder, timeout: opts.timeout ?? 120_000 })
      : execFileBuffered(command, args, { cwd: opts.cwd ?? absFolder, timeout: opts.timeout ?? 120_000 }));
    steps[steps.length - 1].ok = result.ok;
    steps[steps.length - 1].stdout = result.stdout;
    steps[steps.length - 1].stderr = result.stderr;
    if (!result.ok) {
      emitPluginWorkflowResult(flags, {
        ok: false,
        action: 'publish-repo',
        folder: absFolder,
        repoUrl: normalized.repoUrl,
        login: target.login,
        owner: target.owner,
        ownerSource: target.ownerSource,
        apiRateLimited: target.apiRateLimited,
        steps,
        error: { label, stdout: result.stdout, stderr: result.stderr, code: result.code },
      });
      process.exit(1);
    }
    return result;
  };

  let exists = false;
  const view = flags['dry-run']
    ? { ok: false, stderr: 'dry-run' }
    : await execGhBuffered(['repo', 'view', repo.fullName], { cwd: absFolder, timeout: 30_000 });
  steps.push({ label: 'check repo', command: `gh repo view ${repo.fullName}`, ok: view.ok, stdout: view.stdout, stderr: view.stderr });
  if (view.ok) {
    exists = true;
  } else if (!flags['dry-run'] && !isRepoNotFound(view)) {
    emitPluginWorkflowResult(flags, {
      ok: false,
      action: 'publish-repo',
      folder: absFolder,
      repoUrl: normalized.repoUrl,
      login: target.login,
      owner: target.owner,
      ownerSource: target.ownerSource,
      apiRateLimited: target.apiRateLimited,
      steps,
      error: { label: 'check repo', stdout: view.stdout, stderr: view.stderr, code: view.code },
    });
    process.exit(1);
  }

  let workdir = absFolder;
  let cleanupDir = null;
  if (exists && !flags['dry-run']) {
    cleanupDir = await mkdtemp(join(os.tmpdir(), 'od-plugin-publish-sync-'));
    workdir = join(cleanupDir, repo.name);
    await run('clone repo', 'gh', ['repo', 'clone', repo.fullName, workdir], { cwd: cleanupDir, timeout: 240_000 });
    for (const entry of await readdir(workdir)) {
      if (entry === '.git') continue;
      await rm(join(workdir, entry), { recursive: true, force: true });
    }
    await mkdir(workdir, { recursive: true });
    for (const entry of await readdir(absFolder)) {
      if (entry === '.git') continue;
      await cp(join(absFolder, entry), join(workdir, entry), { recursive: true, force: true });
    }
  } else if (!flags['dry-run']) {
    let hasGit = false;
    try { await stat(resolve(absFolder, '.git')); hasGit = true; } catch {}
    if (!hasGit) await run('git init', 'git', ['init']);
  }

  await run('git add', 'git', ['add', '-A'], { cwd: workdir });
  const status = flags['dry-run']
    ? { stdout: 'dry-run' }
    : await execFileBuffered('git', ['status', '--porcelain'], { cwd: workdir });
  if (status.stdout.trim().length > 0 || !exists) {
    const commitMessage = exists
      ? `Update: ${manifest.name} v${manifest.version ?? '0.0.0'}`
      : `Initial commit: ${manifest.name} v${manifest.version ?? '0.0.0'}`;
    await run('git commit', 'git', ['commit', '-m', commitMessage], { cwd: workdir });
  }
  const tag = `v${manifest.version ?? '0.0.0'}`;
  if (!flags['dry-run']) {
    const localTag = await execFileBuffered('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`], { cwd: workdir });
    if (!localTag.ok) await run('git tag', 'git', ['tag', tag], { cwd: workdir });
  }

  if (exists) {
    await run('git push', 'git', ['push', 'origin', 'HEAD'], { cwd: workdir });
  } else {
    await run('gh repo create', 'gh', [
      'repo', 'create', repo.fullName, '--public', '--source', '.', '--push',
      '--description', String(manifest.description ?? ''),
    ], { cwd: workdir });
  }
  await run('git push tags', 'git', ['push', '--tags'], { cwd: workdir });
  const verify = flags['dry-run']
    ? { ok: true, stdout: JSON.stringify({ nameWithOwner: repo.fullName, url: normalized.repoUrl }) }
    : await run('verify repo', 'gh', ['repo', 'view', repo.fullName, '--json', 'url,nameWithOwner'], { cwd: workdir });
  const parsedVerify = safeJson(verify.stdout);
  if (cleanupDir && !flags['dry-run']) {
    await rm(cleanupDir, { recursive: true, force: true }).catch(() => undefined);
  }
  emitPluginWorkflowResult(flags, {
    ok: true,
    action: 'publish-repo',
    folder: absFolder,
    login: target.login,
    owner: target.owner,
    ownerSource: target.ownerSource,
    apiRateLimited: target.apiRateLimited,
    repoUrl: parsedVerify?.url ?? normalized.repoUrl,
    manifestRewritten: normalized.changed,
    manifestPath: pathToFileURL(manifestPath).pathname,
    steps,
  });
}

async function runPluginOpenDesignPr(rest) {
  if (rest.includes('--help') || rest.includes('-h')) {
    console.log('Official upstream submission is disabled. Publish to your own repository or install a local plugin.');
    return;
  }
  const error = createOfficialServiceDisabledError('official_plugin_submission');
  console.error(JSON.stringify({ error }));
  process.exitCode = 1;
}

async function publishToMarketplaceJson({ catalogPath, meta }) {
  const [{ dirname, resolve }, { mkdir, readFile, writeFile }, { PublishError, upsertMarketplaceJsonEntry }] = await Promise.all([
    import('node:path'),
    import('node:fs/promises'),
    import('./plugins/publish.js'),
  ]);
  const resolvedPath = resolve(process.cwd(), catalogPath);
  let existing = null;
  try {
    existing = JSON.parse(await readFile(resolvedPath, 'utf8'));
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
  let outcome;
  try {
    outcome = upsertMarketplaceJsonEntry({ manifest: existing, meta });
  } catch (err) {
    if (err instanceof PublishError) {
      console.error(`[publish] ${err.message}`);
      process.exit(2);
    }
    throw err;
  }
  await mkdir(dirname(resolvedPath), { recursive: true });
  await writeFile(resolvedPath, `${JSON.stringify(outcome.manifest, null, 2)}\n`, 'utf8');
  return {
    catalogPath: resolvedPath,
    inserted: outcome.inserted,
    entry: outcome.entry,
    manifest: {
      name: outcome.manifest.name,
      version: outcome.manifest.version,
      plugins: outcome.manifest.plugins.length,
    },
  };
}

async function resolvePluginGithubTarget({ host = 'github.com', owner, manifest, purpose }) {
  const version = await execGhBuffered(['--version'], { timeout: 10_000 });
  if (!version.ok) {
    console.error('[plugin github] GitHub CLI is required. Install gh from https://cli.github.com/ and retry.');
    process.exit(1);
  }
  let status = await execGhBuffered(['auth', 'status', '--hostname', host, '--active'], { timeout: 10_000 });
  if (!status.ok && /unknown flag: --active/i.test(`${status.stdout}\n${status.stderr}`)) {
    status = await execGhBuffered(['auth', 'status', '--hostname', host], { timeout: 10_000 });
  }
  if (!status.ok) {
    console.error(`[plugin github] gh is not authenticated for ${host}.`);
    if (status.stderr || status.stdout) console.error(status.stderr || status.stdout);
    console.error('Run: gh auth login -h github.com -s repo,workflow');
    process.exit(1);
  }
  const manifestRepo = parseGithubRepoUrl(typeof manifest?.plugin?.repo === 'string' ? manifest.plugin.repo.trim() : '');
  const trustedManifestOwner = purpose === 'publish-repo' && manifestRepo && !isPlaceholderRepoOwner(manifestRepo.owner) ? manifestRepo.owner : '';
  const explicitOwner = typeof owner === 'string' ? owner.trim() : '';
  if (explicitOwner && isPlaceholderRepoOwner(explicitOwner)) {
    console.error(`[plugin github] refusing placeholder owner "${explicitOwner}". Pass a real GitHub login or org.`);
    process.exit(2);
  }
  const statusLogin = parseGhAuthStatusLogin(status.stderr || status.stdout);
  let login = statusLogin;
  let resolvedOwner = explicitOwner || trustedManifestOwner || statusLogin;
  let source = explicitOwner ? '--owner' : trustedManifestOwner ? 'plugin.repo' : statusLogin ? 'gh auth status' : '';
  let apiError = null;
  if (!resolvedOwner || !login) {
    const user = await execGhBuffered(['api', 'user', '--hostname', host, '--jq', '.login'], { timeout: 20_000 });
    if (user.ok && user.stdout.trim()) {
      login = user.stdout.trim();
      if (!resolvedOwner) {
        resolvedOwner = login;
        source = 'gh api user';
      }
    } else {
      apiError = user;
    }
  }
  if (!resolvedOwner) {
    console.error(`[plugin github] could not resolve the GitHub owner for ${purpose}.`);
    if (apiError?.stderr || apiError?.stdout) console.error(apiError.stderr || apiError.stdout);
    if (apiError && isGhApiRateLimit(apiError)) {
      const ownerHint = purpose === 'open-design-pr' ? '<github-login-or-fork-owner>' : '<github-login-or-org>';
      console.error(`GitHub API is rate limited. Re-run with --owner ${ownerHint}, or authenticate/refresh gh and retry.`);
    } else {
      console.error('Run: gh auth refresh -h github.com -s repo,workflow');
      console.error('Or:  gh auth login -h github.com -s repo,workflow');
      console.error(purpose === 'open-design-pr'
        ? 'If the fork owner differs from your auth login, pass --owner <github-login-or-fork-owner>.'
        : 'If this is an org-owned plugin, pass --owner <github-org>.');
    }
    process.exit(1);
  }
  if (apiError && isGhApiRateLimit(apiError)) {
    console.warn('[plugin github] GitHub API is rate limited; continuing with the owner resolved locally.');
  }
  if (isPlaceholderRepoOwner(resolvedOwner)) {
    console.error(`[plugin github] refusing placeholder owner "${resolvedOwner}". Pass --owner <github-login-or-org>.`);
    process.exit(2);
  }
  return {
    host,
    login: login || resolvedOwner,
    owner: resolvedOwner,
    ownerSource: source,
    apiRateLimited: Boolean(apiError && isGhApiRateLimit(apiError)),
    version: version.stdout,
    status: status.stderr || status.stdout,
  };
}

function parseGhAuthStatusLogin(output) {
  const text = String(output ?? '');
  const activeAccount = /Logged in to [^\s]+ account ([^\s()]+)/i.exec(text);
  if (activeAccount?.[1]) return activeAccount[1].trim();
  const tokenAccount = /Token account:\s*([^\s()]+)/i.exec(text);
  if (tokenAccount?.[1]) return tokenAccount[1].trim();
  return '';
}

function isGhApiRateLimit(result) {
  const text = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`;
  return /rate limit exceeded|authenticated requests get a higher rate limit/i.test(text);
}

function normalizeManifestRepoForOwner(manifest, owner) {
  const name = String(manifest?.name ?? '').trim();
  if (!name) {
    console.error('[plugin repo] manifest.name is required');
    process.exit(2);
  }
  const rawRepo = typeof manifest?.plugin?.repo === 'string' ? manifest.plugin.repo.trim() : '';
  const parsed = parseGithubRepoUrl(rawRepo);
  const placeholder = parsed ? isPlaceholderRepoOwner(parsed.owner) : false;
  const shouldRewrite = !parsed || placeholder || parsed.name.toLowerCase() !== name.toLowerCase() || parsed.owner.toLowerCase() !== owner.toLowerCase();
  const repoUrl = shouldRewrite ? `https://github.com/${owner}/${name}` : parsed.url;
  if (shouldRewrite) {
    if (!manifest.plugin || typeof manifest.plugin !== 'object') manifest.plugin = {};
    manifest.plugin.repo = repoUrl;
    manifest.homepage = repoUrl;
    if (!manifest.author || typeof manifest.author !== 'object') manifest.author = {};
    manifest.author.url = `https://github.com/${owner}`;
  }
  return {
    changed: shouldRewrite,
    repoUrl,
    previousRepoUrl: rawRepo || null,
  };
}

function parseGithubRepoUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\.git$/i, '');
  let owner = '';
  let name = '';
  try {
    const url = new URL(trimmed);
    if (!/^github\.com$/i.test(url.hostname)) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    owner = parts[0] ?? '';
    name = parts[1] ?? '';
  } catch {
    const match = /^([^/\s]+)\/([^/\s]+)$/.exec(trimmed);
    if (!match) return null;
    owner = match[1];
    name = match[2];
  }
  if (!owner || !name) return null;
  return {
    owner,
    name,
    fullName: `${owner}/${name}`,
    url: `https://github.com/${owner}/${name}`,
  };
}

function isPlaceholderRepoOwner(owner) {
  return /^(open-design-user|<vendor>|vendor|example-user|your-org|your-username|owner|user|username)$/i.test(String(owner ?? '').trim());
}

function isRepoNotFound(result) {
  const text = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`;
  return /could not resolve to a repository|not found|repository not found/i.test(text);
}

async function pluginCliValidateFolder(folder) {
  const result = await execFileBuffered(process.execPath, [process.argv[1], 'plugin', 'validate', folder], {
    timeout: 120_000,
  });
  if (!result.ok) {
    console.error('[plugin validate] failed after manifest normalization');
    if (result.stdout) console.error(result.stdout);
    if (result.stderr) console.error(result.stderr);
    process.exit(1);
  }
  return result;
}

function emitPluginWorkflowResult(flags, payload) {
  if (flags.json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    return;
  }
  if (!payload.ok) {
    console.error(`[${payload.action}] failed${payload.error?.label ? ` at ${payload.error.label}` : ''}`);
    if (payload.error?.stderr) console.error(payload.error.stderr);
    if (payload.error?.stdout) console.error(payload.error.stdout);
    return;
  }
  if (payload.action === 'publish-repo') {
    console.log(`Plugin published: ${payload.repoUrl}`);
    if (payload.ownerSource) console.log(`[publish-repo] owner resolved from ${payload.ownerSource}: ${payload.owner}`);
    if (payload.apiRateLimited) console.log('[publish-repo] GitHub API was rate limited; continued with the locally resolved owner.');
    if (payload.manifestRewritten) console.log('[publish-repo] manifest repo fields were normalized before publishing.');
    return;
  }
  if (payload.action === 'open-design-pr') {
    if (payload.ownerSource) console.log(`[open-design-pr] owner resolved from ${payload.ownerSource}: ${payload.owner}`);
    if (payload.apiRateLimited) console.log('[open-design-pr] GitHub API was rate limited; continued with the locally resolved owner.');
    console.log(`Open this URL and click Create to file the PR: ${payload.prUrl}`);
    return;
  }
  console.log(JSON.stringify(payload, null, 2));
}

function safeJson(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

function extractFirstUrl(text) {
  const match = /https?:\/\/\S+/i.exec(String(text ?? ''));
  return match ? match[0].replace(/[)\].,]+$/, '') : null;
}

async function runPluginYank(rest) {
  return runPluginOpenDesignPr(rest);
}

async function runPluginDoctor(rest) {
  // Plan §3.HH1 — --strict promotes warnings to errors so CI can
  // opt into 'no warnings allowed' mode without parsing the issue
  // list manually.
  const flags = parseFlags(rest, {
    string:  PLUGIN_STRING_FLAGS,
    boolean: new Set([...PLUGIN_BOOLEAN_FLAGS, 'strict']),
  });
  const id = rest.find((a) => !a.startsWith('-') && a !== flags['daemon-url'] && a !== flags.source);
  if (!id) {
    console.error(publicCliHelp('Usage: od plugin doctor <id> [--strict] [--json]'));
    process.exit(2);
  }
  const url = `${(await pluginDaemonUrl(flags)).replace(/\/$/, '')}/api/plugins/${encodeURIComponent(id)}/doctor`;
  const resp = await pluginFetch(flags, url, { method: 'POST' });
  if (!resp.ok) {
    console.error(`POST /api/plugins/${id}/doctor failed: ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  const data = await resp.json();
  const issues = Array.isArray(data?.issues) ? data.issues : [];
  const warnings = issues.filter((i) => i?.severity === 'warning');
  const strict = flags.strict === true;
  // Strict mode: a clean issue list is still required, but the
  // pass/fail bit also fails on any warning.
  const passed = data.ok && (!strict || warnings.length === 0);
  if (flags.json) {
    process.stdout.write(JSON.stringify({ ...data, strict, passed }, null, 2) + '\n');
  } else {
    if (passed && issues.length === 0) {
      console.log(`[doctor] ${data.pluginId} ok (digest ${data.freshDigest.slice(0, 12)}…)`);
    } else {
      const tier = !data.ok ? 'errors' : (strict && warnings.length > 0) ? 'warnings (--strict)' : 'warnings';
      console.log(`[doctor] ${data.pluginId} ${tier}:`);
      for (const issue of issues) {
        console.log(`  [${issue.severity}] ${issue.code}: ${issue.message}`);
      }
    }
  }
  process.exit(passed ? 0 : (data.ok ? 4 : 1));
}

function safeParseJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}

// `od plugin replay <runId> --snapshot-id <id>` — re-emit the immutable
// snapshot the original run was launched against, so the caller (or
// another agent) can re-apply the same plugin against fresh state. Phase
// 2A keeps replay headless: the CLI prints the snapshot + rerun bundle;
// the agent restarts the run via `od plugin apply` followed by a normal
// `od run start`. Future Phase 2C `od plugin run` will collapse this
// into a one-shot wrapper.
async function runPluginReplay(rest) {
  const flags = parseFlags(rest, { string: PLUGIN_STRING_FLAGS, boolean: PLUGIN_BOOLEAN_FLAGS });
  const runId = rest.find((a) => !a.startsWith('-')
    && a !== flags['daemon-url']
    && a !== flags.source
    && a !== flags.inputs
    && a !== flags.project
    && a !== flags['snapshot-id']
    && a !== flags.capabilities);
  if (!runId) {
    console.error(publicCliHelp('Usage: od plugin replay <runId> --snapshot-id <id>'));
    process.exit(2);
  }
  const snapshotId = flags['snapshot-id'];
  if (!snapshotId) {
    console.error(publicCliHelp('--snapshot-id is required (runs are in-memory in Phase 2A; pass the snapshot id returned by od plugin apply)'));
    process.exit(2);
  }
  const url = `${(await pluginDaemonUrl(flags)).replace(/\/$/, '')}/api/runs/${encodeURIComponent(runId)}/replay`;
  const resp = await pluginFetch(flags, url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ snapshotId }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    console.error(`POST /api/runs/${runId}/replay failed: ${resp.status} ${JSON.stringify(data)}`);
    process.exit(1);
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  console.log(`[replay] ${data.rerun?.pluginId}@${data.rerun?.pluginVersion} digest=${(data.rerun?.manifestSourceDigest ?? '').slice(0, 12)}…`);
  console.log(`[replay] inputs: ${JSON.stringify(data.rerun?.inputs ?? {})}`);
  console.log('[replay] re-apply via: od plugin apply ' + data.rerun?.pluginId + ' --inputs ' + JSON.stringify(JSON.stringify(data.rerun?.inputs ?? {})));
}

// `od plugin trust <id> --capabilities <comma-sep>` — flip a plugin's
// capabilities_granted set. Plan §3.A2 / spec §9.1: the CLI is the
// canonical write surface (invariant I4). The daemon validates the
// capability vocabulary; unknown / malformed entries surface as
// exit-2 usage failures.
async function runPluginTrust(rest) {
  const flags = parseFlags(rest, { string: PLUGIN_STRING_FLAGS, boolean: PLUGIN_BOOLEAN_FLAGS });
  const id = rest.find((a) => !a.startsWith('-')
    && a !== flags['daemon-url']
    && a !== flags.source
    && a !== flags.inputs
    && a !== flags.project
    && a !== flags['snapshot-id']
    && a !== flags.capabilities);
  if (!id) {
    console.error(publicCliHelp('Usage: od plugin trust <id> --capabilities connector:figma,connector:notion [--revoke]'));
    process.exit(2);
  }
  const capsCsv = typeof flags.capabilities === 'string' ? flags.capabilities : '';
  const caps = capsCsv.split(',').map((c) => c.trim()).filter(Boolean);
  if (caps.length === 0) {
    console.error('--capabilities is required (comma-separated, e.g. connector:figma,fs:read)');
    process.exit(2);
  }
  const action = flags.revoke ? 'revoke' : 'grant';
  const url = `${(await pluginDaemonUrl(flags)).replace(/\/$/, '')}/api/plugins/${encodeURIComponent(id)}/trust`;
  const resp = await pluginFetch(flags, url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ capabilities: caps, action }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    if (resp.status === 400 && data?.error?.code === 'invalid-capability') {
      const rej = (data.error.data?.rejected ?? [])
        .map((r) => `${r.capability} (${r.reason})`)
        .join(', ');
      console.error(`[trust] invalid capabilities: ${rej}`);
      process.exit(2);
    }
    console.error(`POST ${url} failed: ${resp.status} ${JSON.stringify(data)}`);
    process.exit(1);
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  console.log(`[trust] ${action === 'grant' ? 'granted' : 'revoked'} on ${id}: ${caps.join(', ')}`);
  console.log(`[trust] now: ${(data.capabilitiesGranted ?? []).join(', ')}`);
}

function printPluginHelp() {
  console.log(publicCliHelp(`Usage:
  od plugin list [--task-kind <kind>]     List installed plugins (filterable).
  od plugin search <query> [--tag <t>]    Search installed plugins by id/title/desc/tag.
  od plugin stats [--json]                Inventory + snapshot health report.
  od plugin info <id>                     Print a plugin's manifest + trust state as JSON.
  od plugin manifest <id>                 Print only the parsed manifest JSON (no wrapper).
  od plugin sources                       List distinct install sources + counts.
  od plugin install --source <path>       Install a plugin from a local folder (Phase 1).
  od plugin upgrade <id>                  Re-install a plugin from its recorded source.
  od plugin uninstall <id>                Remove a plugin from the registry + on-disk staging.
  od plugin apply <id> [--inputs <json>]  Compute an ApplyResult (preview) for a plugin.
  od plugin duplicate <id> [--name <n>]   Copy a plugin HTML example into a new project
                                          without starting an agent run.
  od plugin doctor <id>                   Lint a plugin's manifest, atoms and resolved refs.
  od plugin canon <snapshotId>            Print the canonical system-prompt block for a snapshot.
                                          (--check <file> for byte-equality fixtures.)
  od plugin simulate <pluginId> [-s k=v]  Walk the plugin's pipeline against caller-supplied
                                          signals; report stage convergence + iterations
                                          (no LLM in the loop).
  od plugin verify <pluginId>             CI meta-command: doctor + simulate + canon --check
                                          driven by an .od-verify.json config in the plugin folder.
  od plugin events tail [-f] [--kind k]   Tail the in-memory plugin event ring buffer.
  od plugin events snapshot               One-shot read (filterable, no SSE).
  od plugin events stats                  Roll-up: counts by kind / pluginId / time range.
  od plugin events purge                  Drop every event in the buffer (loopback-only).
  od plugin diff <a> <b> [--json]         Compare two installed plugins by id.
  od plugin replay <runId> --snapshot-id <id>
                                          Re-emit the immutable snapshot a run launched against.
  od plugin run <id> --project <id> [--workspace <id> --workspace-member <id>]
                                          Apply a plugin and start a project run.
  od plugin snapshots list --project <id> [--workspace <id> --workspace-member <id>]
                                          List snapshots applied to a project.
  od plugin trust <id> --capabilities a,b
                                          Stage a capability grant (full mutation lands Phase 3).
  od plugin validate <folder> [--json]    Lint a plugin folder before installing
                                          (manifest parse + atom + ref checks).
  od plugin pack <folder> [--out <path>]  Build a .tgz archive of a plugin
                                          folder for distribution.
  od plugin candidates list --project <id> [--workspace <id> --workspace-member <id>]
                                          List persisted skill-to-plugin candidates.
  od plugin publish-repo <folder>         Create/update the author's public
                                          GitHub repo for a plugin folder.
  od plugin publish <folder> --to anthropics-skills|awesome-agent-skills|clawhub|skills-sh
                                          Prepare a registry submission link.
  od plugin login [--host github.com]      Authenticate registry publishing via gh.
  od plugin whoami [--host github.com]     Show the gh account used for publishing.

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base (default OD_DAEMON_URL, inherited sidecar discovery, or http://127.0.0.1:7456).
  --json               Emit raw JSON (suitable for scripts) instead of human-readable output.

Installs support local folders, github:owner/repo refs, HTTPS .tgz archives,
and bare marketplace names resolved through configured registry sources.`));
}

// ---------------------------------------------------------------------------
// Subcommand: od project / od run / od files / od conversation
//
// Plan §6 Phase 1 follow-up + Phase 2C: thin CLI wrappers over the
// existing daemon HTTP endpoints (POST /api/projects, POST /api/runs,
// GET /api/projects/:id/files, …). The §12.5 walkthrough relies on
// these so a code agent can drive OpenDesign end-to-end without
// hitting `/api/*` directly. Spec §11.7 invariant: every UI feature is
// reachable via the CLI; we wrap rather than duplicate.
// ---------------------------------------------------------------------------

async function projectDaemonUrl(flags) {
  return cliDaemonUrl(flags);
}

function printShareUsage() {
  console.log(publicCliHelp(`Usage:
  od share open-design [--locale <locale>] [--platform <id>] [--json]
  od share url --url <https-url> [--title <title>] [--text <text>]
               [--copy-text <text>] [--locale <locale>] [--platform <id>] [--json]

Platforms:
  x, linkedin, facebook, reddit, telegram, whatsapp, weibo, line, instagram, xiaohongshu

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --json               Emit raw JSON.`));
}

async function runShare(args) {
  const wantsHelp = args.length === 0
    || args[0] === 'help'
    || args.includes('--help')
    || args.includes('-h');
  if (wantsHelp) {
    printShareUsage();
    process.exit(args.length === 0 ? 2 : 0);
  }

  const sub = args[0] && !args[0].startsWith('-') ? args[0] : 'open-design';
  const rest = sub === args[0] ? args.slice(1) : args;
  const flags = parseFlags(rest, {
    string: SHARE_STRING_FLAGS,
    boolean: SHARE_BOOLEAN_FLAGS,
  });
  const base = (await cliDaemonUrl(flags)).replace(/\/$/, '');
  const positional = positionalArgs(rest, SHARE_STRING_FLAGS);
  const url = flags.url ?? positional[0];
  const body = sub === 'url'
    ? {
        kind: 'project-html',
        url,
        title: flags.title,
        text: flags.text,
        copyText: flags['copy-text'],
        locale: flags.locale,
      }
    : {
        kind: 'open-design-repo',
        title: flags.title,
        text: flags.text,
        copyText: flags['copy-text'],
        locale: flags.locale,
      };

  if (sub !== 'open-design' && sub !== 'url') {
    console.error(`unknown share target: ${sub}`);
    printShareUsage();
    process.exit(2);
  }
  if (body.kind === 'project-html' && !body.url) {
    console.error(publicCliHelp('Usage: od share url --url <https-url>'));
    process.exit(2);
  }

  const resp = await fetch(`${base}/api/social-share`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.platform) {
    const target = (data.platforms ?? []).find((item) => item.platform === flags.platform);
    if (!target) {
      console.error(`unknown platform: ${flags.platform}`);
      process.exit(2);
    }
    if (flags.json) return process.stdout.write(JSON.stringify(target, null, 2) + '\n');
    if (target.shareUrl) {
      console.log(target.shareUrl);
      return;
    }
    console.log(data.copyText);
    if (target.entryUrl) console.log(target.entryUrl);
    return;
  }
  if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  console.log(data.copyText);
  for (const target of data.platforms ?? []) {
    console.log(`${target.platform}\t${target.shareUrl ?? target.entryUrl ?? '-'}`);
  }
}

function printFigmaUsage() {
  console.log(publicCliHelp(`Usage:
  od figma import --project <id> --file <path.fig> [--notes "<text>"]
                  [--build] [--prompt "<text>" | --prompt-file <path|->] [--json]
  od figma import --project <id> --figma-url <url> [--notes "<text>"] [--json]

Imports a Figma design into a project. A .fig file is decoded fully offline
(no Figma account); a Figma URL runs through the od-figma-migration scenario
(OAuth). Either way it stages a figma/ snapshot the agent reshapes into a
webpage.

Flags:
  --project <id>       Target project id (required).
  --file <path.fig>    Local .fig to decode offline.
  --figma-url <url>    Figma file URL (https://figma.com/(file|design)/<key>).
  --notes "<text>"     Design brief folded into the reshape prompt.
  --build              After import, start a run that builds the webpage.
  --prompt / --prompt-file   Override the build prompt (file or - for stdin).
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --workspace <id>     Explicit Workspace id for the bound project.
  --workspace-member <id>
                       Explicit Workspace member id for the bound project.
  --json               Emit raw JSON.`));
}

async function runFigma(args) {
  const sub = args.find((a) => !a.startsWith('-'));
  if (!sub || sub === 'help' || args.includes('--help') || args.includes('-h')) {
    printFigmaUsage();
    process.exit(sub ? 0 : 2);
  }
  if (sub !== 'import') {
    console.error(`unknown subcommand: od figma ${sub}`);
    printFigmaUsage();
    process.exit(2);
  }
  const idx = args.indexOf(sub);
  const rest = [...args.slice(0, idx), ...args.slice(idx + 1)];
  const flags = parseFlags(rest, {
    string: FIGMA_PROJECT_RESOURCE_STRING_FLAGS,
    boolean: FIGMA_BOOLEAN_FLAGS,
  });
  const base = (await cliDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};

  if (!flags.project) {
    console.error('--project <id> is required');
    process.exit(2);
  }
  const file = flags.file;
  const figmaUrl = flags['figma-url'];
  if (!file && !figmaUrl) {
    console.error('one of --file <path.fig> or --figma-url <url> is required');
    process.exit(2);
  }

  // Figma URL → the existing migration scenario (OAuth lives in the run
  // pipeline). Start it through the same /api/runs path `od run start` uses.
  if (figmaUrl && !file) {
    const runBody = {
      projectId: flags.project,
      pluginId: 'od-figma-migration',
      pluginInputs: { figmaUrl, ...(flags.notes ? { notes: flags.notes } : {}) },
    };
    const runResp = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...workspaceHeaders },
      body: JSON.stringify(runBody),
    });
    const runData = await runResp.json().catch(() => ({}));
    if (!runResp.ok) {
      console.error(`POST /api/runs failed: ${runResp.status} ${JSON.stringify(runData)}`);
      process.exit(1);
    }
    if (flags.json) return process.stdout.write(JSON.stringify(runData, null, 2) + '\n');
    console.log(`[figma] migration run started ${runData.runId}`);
    return;
  }

  // Offline .fig path → multipart upload to the import endpoint.
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch (err) {
    console.error(`cannot read ${file}: ${err.message}`);
    process.exit(2);
  }
  const form = new FormData();
  form.append('file', new Blob([bytes]), basename(file));
  if (flags.notes) form.append('notes', String(flags.notes));
  const resp = await fetch(`${base}/api/projects/${encodeURIComponent(flags.project)}/figma/import`, {
    method: 'POST',
    headers: workspaceHeaders,
    body: form,
  });
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();

  if (flags.json && !flags.build) {
    return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  }
  const inv = data.inventory ?? {};
  if (!flags.json) {
    console.log(`[figma] imported "${data.label}" → ${data.snapshotDir}/`);
    console.log(`  ${inv.decoded ? 'decoded' : 'assets-only'}: ${inv.nodeCount} nodes, ${inv.pageCount} pages, ${inv.frameCount} frames, ${inv.componentCount} components`);
    console.log(`  ${(inv.colors ?? []).length} colors, ${(inv.fonts ?? []).length} fonts, ${inv.assetCount} assets${inv.hasThumbnail ? ', + preview' : ''}`);
    for (const w of inv.warnings ?? []) console.log(`  ! ${w}`);
  }

  if (flags.build) {
    const override = await readPromptFromFlags(flags);
    const message = override || data.suggestedPrompt;
    const runResp = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...workspaceHeaders },
      body: JSON.stringify({ projectId: flags.project, message }),
    });
    const runData = await runResp.json().catch(() => ({}));
    if (!runResp.ok) {
      console.error(`build run failed: ${runResp.status} ${JSON.stringify(runData)}`);
      process.exit(1);
    }
    if (flags.json) return process.stdout.write(JSON.stringify({ ...data, build: runData }, null, 2) + '\n');
    console.log(`[figma] build run started ${runData.runId}`);
  }
}

// ---------------------------------------------------------------------------
// Subcommand: od brand …
//
// Headless surface for the Brands library. This is the dual-track contract:
// every capability the Brands UI exposes (extract from a URL, list, inspect,
// delete) is reachable here so an external agent (hermes-agent, openclaw,
// scripted job) can drive the brand lifecycle without rendering a page.
// Storage is /api/brands on the local daemon; a "brand" registers a `user:<id>`
// design system under the hood, so applying a brand reuses the existing
// design-system apply flow — there is no separate brandId apply path.
// ---------------------------------------------------------------------------

// Derive a short domain for list output from a brand's source URL.
function brandDomainForCli(sourceUrl) {
  if (typeof sourceUrl !== 'string' || sourceUrl.trim().length === 0) return '-';
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(sourceUrl) ? sourceUrl : `https://${sourceUrl}`);
    return u.hostname.replace(/^www\./, '') || '-';
  } catch {
    return sourceUrl;
  }
}

function formatBrandRow(summary) {
  const meta = summary?.meta ?? {};
  const name = summary?.brand?.name || meta.id || '-';
  return [
    meta.id ?? '-',
    name,
    brandDomainForCli(meta.sourceUrl),
    meta.status ?? '-',
  ].join('\t');
}

async function runBrand(args) {
  if (args.length === 0 || isBrandHelpArg(args[0])
      || args.includes('--help') || args.includes('-h')) {
    console.log(BRAND_USAGE);
    process.exit(args.length === 0 ? 2 : 0);
  }
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case 'list':     return runBrandList(rest);
    case 'create':   return runBrandCreate(rest);
    case 'extract':  return runBrandCreate(rest);
    case 'continue': return runBrandContinue(rest);
    case 'preview':  return runBrandPreview(rest);
    case 'finalize': return runBrandFinalize(rest);
    case 'extract-from-html': return runBrandExtractFromHtml(rest);
    case 'get':      return runBrandGet(rest);
    case 'show':     return runBrandGet(rest);
    case 'delete':   return runBrandDelete(rest);
    case 'remove':   return runBrandDelete(rest);
    default:
      console.error(`unknown subcommand: od brand ${sub}`);
      console.log(BRAND_USAGE);
      process.exit(2);
  }
}

async function runBrandList(rest) {
  let flags;
  try {
    flags = parseFlags(rest, { string: BRAND_STRING_FLAGS, boolean: BRAND_BOOLEAN_FLAGS });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const base = await cliDaemonBaseUrl(flags);
  let resp;
  try {
    resp = await fetch(`${base}/api/brands`);
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  const brands = Array.isArray(data?.brands) ? data.brands : [];
  if (brands.length === 0) {
    console.log(publicCliHelp('No brands yet. Extract one with: od brand create <url>'));
    return;
  }
  console.log('# id\tname\tdomain\tstatus');
  for (const summary of brands) console.log(formatBrandRow(summary));
}

async function runBrandCreate(rest) {
  let flags;
  try {
    flags = parseFlags(rest, { string: BRAND_STRING_FLAGS, boolean: BRAND_BOOLEAN_FLAGS });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const positional = positionalArgs(rest, BRAND_STRING_FLAGS);
  // The URL may arrive as a positional, or — for parity with other long-input
  // subcommands — via --prompt-file <path|-> (a file or stdin). The positional
  // wins when both are present.
  let url = positional[0];
  if (!url) {
    const fromFile = await readPromptFromFlags(flags);
    if (typeof fromFile === 'string') url = fromFile.trim();
  }
  if (!url) {
    console.error('Usage: od brand create <url> [--json]\n' +
      '       od brand create --prompt-file <path|-> [--json]');
    process.exit(2);
  }

  const base = await cliDaemonBaseUrl(flags);
  let resp;
  try {
    resp = await fetch(`${base}/api/brands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        url,
        ...(typeof flags.locale === 'string' && flags.locale.trim()
          ? { locale: flags.locale.trim() }
          : {}),
      }),
    });
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (!resp.ok) {
    return structuredHttpFailure(resp);
  }

  // Extraction is agent-driven: this kickoff reserves the brand + a backing
  // project with the target site open in a browser tab and a seeded prompt.
  // The agent then runs the chain (measure → synthesize → `od brand finalize`).
  const data = await resp.json();
  if (flags.json) {
    process.stdout.write(JSON.stringify({ ok: true, ...data }, null, 2) + '\n');
    return;
  }
  process.stderr.write(
    '[brand] extraction project created — open it to run the agent, ' +
    `then it self-finalizes with: od brand finalize ${data?.id ?? ''}\n`,
  );
  // Clean stdout result: "<id>\t<projectId>" so jq / cut / xargs can chain.
  console.log(`${data?.id ?? ''}\t${data?.projectId ?? ''}`);
}

async function runBrandFinalize(rest) {
  let flags;
  try {
    flags = parseFlags(rest, { string: BRAND_STRING_FLAGS, boolean: BRAND_BOOLEAN_FLAGS });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const id = positionalArgs(rest, BRAND_STRING_FLAGS)[0];
  if (!id) {
    console.error(publicCliHelp('Usage: od brand finalize <id> [--project <projectId>] [--json]'));
    process.exit(2);
  }
  const base = await cliDaemonBaseUrl(flags);
  const body = {};
  if (typeof flags.project === 'string' && flags.project.trim()) body.projectId = flags.project.trim();
  if (typeof flags.locale === 'string' && flags.locale.trim()) body.locale = flags.locale.trim();
  let resp;
  try {
    resp = await fetch(`${base}/api/brands/${encodeURIComponent(id)}/finalize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (resp.status === 404) {
    console.error(`brand not found: ${id}`);
    process.exit(4);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.json) {
    process.stdout.write(JSON.stringify({ ok: true, ...data }, null, 2) + '\n');
    return;
  }
  const name = data?.brand?.name ?? data?.id ?? id;
  console.log(`${data?.id ?? id}\t${name}`);
  if (data?.designSystemId) process.stderr.write(`[brand] registered design system ${data.designSystemId}\n`);
}

async function runBrandContinue(rest) {
  let flags;
  try {
    flags = parseFlags(rest, { string: BRAND_STRING_FLAGS, boolean: BRAND_BOOLEAN_FLAGS });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const id = positionalArgs(rest, BRAND_STRING_FLAGS)[0];
  if (!id) {
    console.error(publicCliHelp('Usage: od brand continue <id> [--json]'));
    process.exit(2);
  }
  const base = await cliDaemonBaseUrl(flags);
  let resp;
  try {
    resp = await fetch(`${base}/api/brands/${encodeURIComponent(id)}/continue-extraction`, {
      method: 'POST',
      headers: { accept: 'application/json' },
    });
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (resp.status === 404) {
    console.error(`brand not found: ${id}`);
    process.exit(4);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.json) {
    process.stdout.write(JSON.stringify({ ok: true, ...data }, null, 2) + '\n');
    return;
  }
  console.log([
    data?.id ?? id,
    data?.status ?? '-',
    data?.projectId ?? '',
    data?.conversationId ?? '',
  ].join('\t'));
}

// Read a flag value as file content (or stdin when the value is "-"). Returns
// null when the flag is unset. Mirrors readPromptFromFlags' file/stdin handling
// but for an arbitrary flag name (--html-file / --css-file).
async function readFileFlagOrStdin(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (value === '-') {
    return await new Promise((resolve, reject) => {
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => { buf += chunk; });
      process.stdin.on('end', () => resolve(buf));
      process.stdin.on('error', reject);
    });
  }
  const { readFile } = await import('node:fs/promises');
  return await readFile(value, 'utf8');
}

// od brand extract-from-html <id> --html-file <path|-> [--css-file <path>]
//   [--base-url <url>] [--json]
// Re-runs extraction against pre-captured rendered HTML (e.g. a page an external
// agent already loaded past an anti-bot wall), mirroring the UI's browser-assist
// confirm path so the capability is reachable from the CLI too.
async function runBrandExtractFromHtml(rest) {
  let flags;
  try {
    flags = parseFlags(rest, { string: BRAND_STRING_FLAGS, boolean: BRAND_BOOLEAN_FLAGS });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const id = positionalArgs(rest, BRAND_STRING_FLAGS)[0];
  if (!id) {
    console.error('Usage: od brand extract-from-html <id> --html-file <path|-> '
      + '[--css-file <path>] [--base-url <url>] [--json]');
    process.exit(2);
  }
  let html;
  try {
    html = await readFileFlagOrStdin(flags['html-file']);
  } catch (err) {
    console.error(`could not read --html-file: ${err.message}`);
    process.exit(2);
  }
  if (!html || !html.trim()) {
    console.error('--html-file <path|-> is required (the rendered page HTML)');
    process.exit(2);
  }
  let css = '';
  if (typeof flags['css-file'] === 'string' && flags['css-file'].length > 0) {
    try {
      css = (await readFileFlagOrStdin(flags['css-file'])) ?? '';
    } catch (err) {
      console.error(`could not read --css-file: ${err.message}`);
      process.exit(2);
    }
  }
  const body = { html };
  if (css.trim()) body.css = css;
  if (typeof flags['base-url'] === 'string' && flags['base-url'].trim()) {
    body.baseUrl = flags['base-url'].trim();
  }

  const base = await cliDaemonBaseUrl(flags);
  let resp;
  try {
    resp = await fetch(`${base}/api/brands/${encodeURIComponent(id)}/extract-from-html`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (resp.status === 404) {
    console.error(`brand not found: ${id}`);
    process.exit(4);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.json) {
    process.stdout.write(JSON.stringify({ ok: true, ...data }, null, 2) + '\n');
    return;
  }
  const name = data?.brand?.name ?? data?.id ?? id;
  console.log(`${data?.id ?? id}\t${name}`);
  if (data?.designSystemId) {
    process.stderr.write(`[brand] registered design system ${data.designSystemId}\n`);
  }
}

async function runBrandPreview(rest) {
  let flags;
  try {
    flags = parseFlags(rest, { string: BRAND_STRING_FLAGS, boolean: BRAND_BOOLEAN_FLAGS });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const id = positionalArgs(rest, BRAND_STRING_FLAGS)[0];
  if (!id) {
    console.error(publicCliHelp('Usage: od brand preview <id> [--project <projectId>] [--json]'));
    process.exit(2);
  }
  const base = await cliDaemonBaseUrl(flags);
  const body = {};
  if (typeof flags.project === 'string' && flags.project.trim()) body.projectId = flags.project.trim();
  if (typeof flags.locale === 'string' && flags.locale.trim()) body.locale = flags.locale.trim();
  let resp;
  try {
    resp = await fetch(`${base}/api/brands/${encodeURIComponent(id)}/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (resp.status === 404) {
    console.error(`brand not found: ${id}`);
    process.exit(4);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.json) {
    process.stdout.write(JSON.stringify({ ok: true, ...data }, null, 2) + '\n');
    return;
  }
  // Clean stdout result: "<id>\t<file>" so the agent can confirm the path.
  console.log(`${data?.id ?? id}\t${data?.file ?? 'brand.html'}`);
}

async function runBrandGet(rest) {
  let flags;
  try {
    flags = parseFlags(rest, { string: BRAND_STRING_FLAGS, boolean: BRAND_BOOLEAN_FLAGS });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const id = positionalArgs(rest, BRAND_STRING_FLAGS)[0];
  if (!id) {
    console.error(publicCliHelp('Usage: od brand get <id> [--json]'));
    process.exit(2);
  }
  const base = await cliDaemonBaseUrl(flags);
  let resp;
  try {
    resp = await fetch(`${base}/api/brands/${encodeURIComponent(id)}`);
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (resp.status === 404) {
    console.error(`brand not found: ${id}`);
    process.exit(4);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  const meta = data?.meta ?? {};
  const brand = data?.brand ?? null;
  console.log(`id\t${meta.id ?? id}`);
  console.log(`name\t${brand?.name ?? '-'}`);
  console.log(`domain\t${brandDomainForCli(meta.sourceUrl)}`);
  console.log(`status\t${meta.status ?? '-'}`);
  if (meta.designSystemId) console.log(`designSystem\t${meta.designSystemId}`);
  if (meta.projectId) console.log(`project\t${meta.projectId}`);
  if (Array.isArray(meta.systemFiles) && meta.systemFiles.length > 0) {
    console.log(`files\t${meta.systemFiles.join(' ')}`);
  }
  if (brand?.tagline) console.log(`tagline\t${brand.tagline}`);
  if (Array.isArray(brand?.colors) && brand.colors.length > 0) {
    console.log(`colors\t${brand.colors.map((c) => c.hex).join(' ')}`);
  }
  if (meta.error) console.log(`error\t${meta.error}`);
}

async function runBrandDelete(rest) {
  let flags;
  try {
    flags = parseFlags(rest, { string: BRAND_STRING_FLAGS, boolean: BRAND_BOOLEAN_FLAGS });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const id = positionalArgs(rest, BRAND_STRING_FLAGS)[0];
  if (!id) {
    console.error(publicCliHelp('Usage: od brand delete <id> [--json]'));
    process.exit(2);
  }
  const base = await cliDaemonBaseUrl(flags);
  let resp;
  try {
    resp = await fetch(`${base}/api/brands/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json().catch(() => ({ ok: true }));
  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  console.log(`[brand] deleted ${id}`);
}

function normalizeChatSessionModeFlag(value) {
  if (value == null) return undefined;
  const mode = String(value).trim().toLowerCase();
  if (mode === 'design' || mode === 'chat' || mode === 'plan') return mode;
  console.error('--mode must be one of: design, chat, plan');
  process.exit(2);
}

function safeReadJsonFile(p) {
  try {
    if (p === '-') return JSON.parse(readFileSync(0, 'utf8'));
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function collectCliPositionals(argv, stringFlags = new Set()) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value === '--') {
      out.push(...argv.slice(i + 1));
      break;
    }
    if (typeof value === 'string' && value.startsWith('--')) {
      const eq = value.indexOf('=');
      const key = eq >= 0 ? value.slice(2, eq) : value.slice(2);
      if (eq < 0 && stringFlags.has(key)) i++;
      continue;
    }
    out.push(value);
  }
  return out;
}

async function resolveFolderPathForCli(rawPath) {
  const path = await import('node:path');
  const os = await import('node:os');
  const raw = typeof rawPath === 'string' && rawPath.trim().length > 0
    ? rawPath.trim()
    : (process.env.INIT_CWD || process.cwd());
  const expanded = raw === '~'
    ? os.homedir()
    : raw.startsWith(`~${path.sep}`)
      ? path.join(os.homedir(), raw.slice(2))
      : raw;
  return path.resolve(expanded);
}

async function basenameForCli(folderPath) {
  const path = await import('node:path');
  return path.basename(folderPath) || 'Imported project';
}

async function readRunMessageFromFlags(flags, fallback = null) {
  if (typeof flags.message === 'string' && flags.message.length > 0) {
    return flags.message;
  }
  const prompt = await readPromptFromFlags(flags);
  if (typeof prompt === 'string' && prompt.length > 0) return prompt;
  return fallback;
}

async function postJsonToDaemon(base, route, body, headers = {}) {
  let resp;
  try {
    resp = await fetch(`${base}${route}`, {
      method:  'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body:    JSON.stringify(body),
    });
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const errCode = data?.error?.code;
    if (errCode && errCode in RECOVERABLE_EXIT_CODES) {
      return exitWithStructuredError({
        code:    errCode,
        message: data.error.message ?? `HTTP ${resp.status}`,
        data:    data.error.data,
      });
    }
    console.error(`POST ${route} failed: ${resp.status} ${JSON.stringify(data)}`);
    process.exit(1);
  }
  return data;
}

async function postImportFolderToDaemon(base, body, baseDir, workspaceHeaders = {}) {
  const headers = { ...workspaceHeaders };
  const importToken = await mintCliImportToken(baseDir);
  if (importToken != null) {
    headers['x-od-desktop-import-token'] = importToken;
  }
  return postJsonToDaemon(base, '/api/import/folder', body, headers);
}

// F14c §8 — `od project gitlab status|fetch <id>`. Same `/gitlab/*` routes
// the web uses. Human output uses the product vocabulary ("Team version",
// "Your work", "Last checked"), never git words. Exit 6 on 409/403, 3 on 428.
/** F16b — human wording of a GitLab repository visibility (null: not created yet). */
function formatGitLabVisibility(value: unknown): string {
  if (value === 'public') return 'public (anyone with the link)';
  if (value === 'internal') return 'internal (signed-in GitLab users)';
  if (value === 'private') return 'private (team members only)';
  return 'not set up yet';
}

/** Human rendering of a design-conformance report shared by `od lint` and `od project conformance`. */
function printConformanceReport(conformance: DesignConformanceReport): void {
  const title = conformance.designSystem.title ? `${conformance.designSystem.title} (${conformance.designSystem.id})` : conformance.designSystem.id;
  const { summary: c } = conformance;
  if (conformance.skipped) {
    console.log(`design conformance against ${title}: not checked — the page is too large (${conformance.skipped.bytes} bytes${conformance.skipped.elements !== undefined ? `, ${conformance.skipped.elements} elements` : ''}; caps ${conformance.skipped.maxBytes} bytes / ${conformance.skipped.maxElements} elements)`);
    return;
  }
  console.log(`design conformance against ${title}: ${c.issueCount === 0 ? 'no deviations' : `${c.issueCount} deviation${c.issueCount === 1 ? '' : 's'} (${c.bySeverity.error} error · ${c.bySeverity.warning} warning)`}`);
  console.log(`  tokens: ${c.coverage.declarations.tokenized}/${c.coverage.declarations.checked} declarations use design tokens · components: ${c.coverage.components.recognized} recognised, ${c.coverage.components.unknown} unknown${Object.keys(c.coverage.components.byLib).length ? ` (${Object.entries(c.coverage.components.byLib).map(([lib, n]) => `${lib} ${n}`).join(', ')})` : ''}`);
  for (const issue of conformance.issues) {
    const anchor = issue.location.elements[0];
    const where = anchor?.odId ? `data-od-id="${anchor.odId}"` : anchor?.selector ?? issue.location.selector ?? issue.location.kind;
    const line = issue.location.source ? ` L${issue.location.source.line}:${issue.location.source.column}` : '';
    console.log(`  [${issue.severity}] ${issue.kind} — ${issue.message}`);
    console.log(`      at ${where}${line}${issue.location.elementCount > 1 ? ` (+${issue.location.elementCount - 1} more)` : ''}`);
  }
  if (conformance.truncated) console.log(`  … ${c.issueCount - conformance.issues.length} more not shown`);
}

/**
 * H1 — `od project conformance <id> <path> [--json]`: the per-page report the
 * viewer's 「规范」 badge shows, through the same
 * `GET /api/projects/:id/files/*\/conformance` route (so it reads the
 * requester's own GitLab clone on a multi-user daemon). Exit 1 when the page
 * has error-severity deviations, 2 on usage, 3 when the daemon is unreachable.
 */
async function runProjectConformanceVerb(
  rest: string[],
  flags: Record<string, any>,
  base: string,
  workspaceHeaders: Record<string, string>,
): Promise<number> {
  const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
  const [id, pagePath] = positional;
  if (!id || !pagePath || positional.length > 2) {
    console.error(publicCliHelp('Usage: od project conformance <id> <path> [--json]'));
    return 2;
  }
  const safePath = pagePath.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  let resp: Response;
  try {
    resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/files/${safePath}/conformance`, {
      headers: { ...workspaceHeaders, accept: 'application/json' },
      cache: 'no-store',
    });
  } catch (error) {
    surfaceFetchError(error, base);
    return 3;
  }
  if (!resp.ok) {
    let body: any = {};
    try { body = await resp.json(); } catch { body = {}; }
    const code = body?.error?.code ?? `HTTP_${resp.status}`;
    const message = body?.error?.message ?? `HTTP ${resp.status}`;
    if (flags.json) process.stdout.write(JSON.stringify({ error: { code, message } }, null, 2) + '\n');
    else console.error(`${message} (${code})`);
    return 1;
  }
  const data = (await resp.json()) as ProjectFileConformanceResponse;
  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  } else if (!data.report) {
    console.log(
      data.reason === 'no-design-system' ? 'this project has no design system, so there is nothing to check the page against'
      : data.reason === 'not-html' ? 'only pages (HTML) can be checked against the design system'
      : `the design system ${data.designSystemId ?? ''} could not be read, so the page was not checked`,
    );
  } else {
    printConformanceReport(data.report);
  }
  return data.report && !data.report.summary.ok ? 1 : 0;
}

/**
 * `od project tabs <id> [open|close|close-others|close-right|close-all] [path]`:
 * the caller's own open tabs, through the same `GET|PUT /api/projects/:id/tabs`
 * the workspace uses. The daemon keys the set by the verified caller, so this
 * never touches a teammate's tabs. Bulk closes use the strip's own rule
 * (`applyOpenTabsCloseAction`). Exit 2 on usage, 3 when the daemon is
 * unreachable, 1 on any other refusal.
 */
async function runProjectTabsVerb(
  rest: string[],
  flags: Record<string, any>,
  base: string,
  workspaceHeaders: Record<string, string>,
): Promise<number> {
  const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
  const [id, verb, target] = positional;
  const usage = 'Usage: od project tabs <id> [open <path> | close <path> | close-others <path> | close-right <path> | close-all] [--json]';
  const needsPath = verb === 'open' || verb === 'close' || verb === 'close-others' || verb === 'close-right';
  if (
    !id
    || (verb !== undefined && !needsPath && verb !== 'close-all' && verb !== 'show')
    || (needsPath && !target)
    || (!needsPath && positional.length > 2)
  ) {
    console.error(publicCliHelp(usage));
    return 2;
  }
  const url = `${base}/api/projects/${encodeURIComponent(id)}/tabs`;
  const headers = { ...workspaceHeaders, accept: 'application/json' };
  const fail = async (resp: Response): Promise<number> => {
    let body: any = {};
    try { body = await resp.json(); } catch { body = {}; }
    const code = body?.error?.code ?? `HTTP_${resp.status}`;
    const message = body?.error?.message ?? (typeof body?.error === 'string' ? body.error : `HTTP ${resp.status}`);
    if (flags.json) process.stdout.write(JSON.stringify({ error: { code, message } }, null, 2) + '\n');
    else console.error(`${message} (${code})`);
    return resp.status === 404 ? RECOVERABLE_EXIT_CODES['project-not-found'] : 1;
  };
  let resp: Response;
  try {
    resp = await fetch(url, { headers, cache: 'no-store' });
  } catch (error) {
    surfaceFetchError(error, base);
    return 3;
  }
  if (!resp.ok) return fail(resp);
  let state: { tabs: string[]; active: string | null; browserTabs?: unknown[]; prototypeStates?: unknown[] } = await resp.json();
  if (verb !== undefined && verb !== 'show') {
    const tabs = Array.isArray(state.tabs) ? state.tabs.filter((tab) => typeof tab === 'string') : [];
    // Send back only the saved-state fields; the read's bookkeeping
    // (hasSavedState, updatedAt) is the daemon's, not ours to echo.
    const kept = {
      ...(Array.isArray(state.browserTabs) && state.browserTabs.length > 0 ? { browserTabs: state.browserTabs } : {}),
      ...(Array.isArray(state.prototypeStates) && state.prototypeStates.length > 0 ? { prototypeStates: state.prototypeStates } : {}),
    };
    let next: { tabs: string[]; active: string | null; browserTabs?: unknown[]; prototypeStates?: unknown[] };
    if (verb === 'open') {
      next = { tabs: tabs.includes(target!) ? tabs : [...tabs, target!], active: target!, ...kept };
    } else if (verb === 'close') {
      const remaining = tabs.filter((tab) => tab !== target);
      next = { tabs: remaining, active: state.active === target ? remaining[remaining.length - 1] ?? null : state.active, ...kept };
    } else {
      const action = verb === 'close-others' ? 'others' : verb === 'close-right' ? 'right' : 'all';
      const result = applyOpenTabsCloseAction(tabs, target ?? null, action, state.active);
      // Every verb works on file tabs only; browser tabs and the open pages'
      // prototype states ride along (the daemon drops states whose file closed).
      next = { tabs: result.kept, active: result.active, ...kept };
    }
    try {
      resp = await fetch(url, {
        method: 'PUT',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(next),
      });
    } catch (error) {
      surfaceFetchError(error, base);
      return 3;
    }
    if (!resp.ok) return fail(resp);
    state = await resp.json();
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify(state, null, 2) + '\n');
    return 0;
  }
  const openTabs = Array.isArray(state.tabs) ? state.tabs : [];
  if (openTabs.length === 0) {
    console.log('No open tabs.');
    return 0;
  }
  for (const tab of openTabs) console.log(`${tab === state.active ? '*' : ' '} ${tab}`);
  return 0;
}

/**
 * F16b — `od project visibility <id> [private|internal|public]`. No value reads
 * GitLab's current value (`GET …/gitlab/visibility`, which also adopts a
 * change made directly in GitLab); a value writes it with the caller's own
 * GitLab token (`PUT …/gitlab/visibility`). Same routes as the web editor.
 */
async function runProjectVisibilityVerb(
  rest: string[],
  flags: Record<string, any>,
  base: string,
  workspaceHeaders: Record<string, string>,
): Promise<number> {
  const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
  const [id, value] = positional;
  if (!id || positional.length > 2 || (value !== undefined && !isGitLabVisibility(value))) {
    console.error(publicCliHelp('Usage: od project visibility <id> [private|internal|public] [--json]'));
    return 2;
  }
  const headers = { ...workspaceHeaders, accept: 'application/json' };
  const url = `${base}/api/projects/${encodeURIComponent(id)}/gitlab/visibility`;
  let resp: Response;
  try {
    resp = value === undefined
      ? await fetch(url, { headers, cache: 'no-store' })
      : await fetch(url, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ visibility: value }) });
  } catch (error) {
    surfaceFetchError(error, base);
    return 3;
  }
  if (!resp.ok) {
    let body: any = {};
    try { body = await resp.json(); } catch { body = {}; }
    const code = body?.error?.code ?? `HTTP_${resp.status}`;
    const message = body?.error?.message ?? `HTTP ${resp.status}`;
    if (flags.json) process.stdout.write(JSON.stringify({ error: { code, message, ...(body?.error?.details ? { details: body.error.details } : {}) } }, null, 2) + '\n');
    else if (code === 'GITLAB_NOT_CONNECTED') console.error('This project is not in GitLab, so it stays private. Connect it to a team first (od project connect).');
    else console.error(`${message} (${code})`);
    if (resp.status === 428) return 3;
    if (resp.status === 409 || resp.status === 403) return 6;
    if (resp.status === 404) return RECOVERABLE_EXIT_CODES['project-not-found'];
    return 1;
  }
  const data = await resp.json();
  if (flags.json) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); return 0; }
  console.log(value === undefined
    ? `${data.gitlab?.pathWithNamespace ?? id} is ${formatGitLabVisibility(data.visibility)}.`
    : `${data.gitlab?.pathWithNamespace ?? id} is now ${formatGitLabVisibility(data.visibility)}.`);
  return 0;
}

async function runProjectGitLabVerb(
  rest: string[],
  flags: Record<string, any>,
  base: string,
  workspaceHeaders: Record<string, string>,
): Promise<number> {
  const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
  const [verb, id] = positional;
  const usage = 'Usage: od project gitlab status <id> [--json] | od project gitlab fetch <id> [--force] [--json] | od project gitlab repositories <id> (--gitlab-personal | --gitlab-group <numeric-id>) [--search <text>] [--cursor <page>] [--json]';
  if ((verb !== 'status' && verb !== 'fetch' && verb !== 'repositories') || !id) { console.error(usage); return 2; }
  const headers = { ...workspaceHeaders, accept: 'application/json' };
  const emitJson = (data: unknown) => process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  const when = (ms: number | null) => (ms ? new Date(ms).toLocaleString() : 'never');
  const fail = async (resp: Response): Promise<number> => {
    let body: any = {};
    try { body = await resp.json(); } catch { body = {}; }
    const code = body?.error?.code ?? `HTTP_${resp.status}`;
    const message = body?.error?.message ?? `HTTP ${resp.status}`;
    if (flags.json) emitJson({ error: { code, message, ...(body?.error?.details ? { details: body.error.details } : {}) } });
    else console.error(`${message} (${code})`);
    if (resp.status === 428) return 3;
    if (resp.status === 409 || resp.status === 403) return 6;
    if (resp.status === 404) return RECOVERABLE_EXIT_CODES['project-not-found'];
    return 1;
  };
  if (verb === 'repositories') {
    if (Boolean(flags['gitlab-personal']) === (flags['gitlab-group'] !== undefined)) { console.error('Select one GitLab namespace with --gitlab-personal or --gitlab-group <numeric-id>.'); return 2; }
    if (flags['gitlab-group'] !== undefined && !/^[1-9]\d*$/u.test(String(flags['gitlab-group']))) { console.error('--gitlab-group must be a numeric GitLab group id.'); return 2; }
    const query = new URLSearchParams(flags['gitlab-personal'] ? { namespace: 'personal' } : { groupId: String(flags['gitlab-group']) });
    if (flags.search !== undefined) query.set('search', String(flags.search));
    if (flags.cursor !== undefined) query.set('cursor', String(flags.cursor));
    const response = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/gitlab/repositories?${query}`, { headers, cache: 'no-store' });
    if (!response.ok) return fail(response);
    const data = await response.json(); if (flags.json) { emitJson(data); return 0; }
    for (const item of data.items ?? []) console.log(`${item.repositoryId}  ${item.pathWithNamespace}${item.blockers?.length ? `  unavailable: ${item.blockers.join(', ')}` : ''}`);
    if (!data.items?.length) console.log('No matching GitLab repositories.');
    if (data.nextCursor) console.log(`More results: --cursor ${data.nextCursor}`);
    return 0;
  }
  if (verb === 'status') {
    const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/gitlab/status`, { headers });
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    const clone = data.clone ?? {};
    const state = clone.state === 'ready' ? 'synced locally' : clone.state === 'invalid' ? 'needs attention' : 'not synced yet';
    console.log(`Project: ${data.gitlab?.pathWithNamespace ?? id}`);
    console.log(`Team version: ${data.defaultBranchHead ? String(data.defaultBranchHead).slice(0, 12) : 'unknown'} (${data.gitlab?.defaultBranch ?? 'main'})`);
    console.log(`Your work: ${data.ownBranch ? String(data.ownBranch).replace(/^refs\/heads\//u, '') : 'not started'} — ${state}`);
    console.log(`Last checked: ${when(clone.lastFetchAt ?? null)}`);
    if (clone.lastPushAt) console.log(`Last shared: ${when(clone.lastPushAt)}`);
    if (clone.lastErrorCode) console.log(`Last problem: ${clone.lastErrorCode}`);
    if (!data.scopeSufficient) console.log(publicCliHelp('Access: wider GitLab access is needed before syncing (run od auth gitlab).'));
    return 0;
  }
  const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/gitlab/fetch`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ force: flags.force === true }),
  });
  if (!resp.ok) return fail(resp);
  const data = await resp.json();
  if (flags.json) { emitJson(data); return 0; }
  if (data.throttled) console.log(`Already up to date (last checked ${when(data.fetchedAt ?? null)}). Use --force to check again now.`);
  else console.log(`Checked for team changes: ${data.updatedRefs?.length ?? 0} updated, ${data.materializedFiles ?? 0} files refreshed. Team version: ${data.head ? String(data.head).slice(0, 12) : 'none yet'}.`);
  return 0;
}

// F14d §9 — waits for `scaffold-changed` by polling `GET /gitlab/status`
// every 2 s and prints the step copy; exit 6 on `failed`.
async function waitForScaffold(base: string, workspaceHeaders: Record<string, string>, id: string, flags: Record<string, any>, teamName: string | null, handoff?: { destination: { workspaceId: string; workspaceMemberId: string }; actorHubUserId: string }): Promise<number> {
  let headers = { ...workspaceHeaders, accept: 'application/json' };
  let lastStep: string | null = null;
  for (let i = 0; i < 300; i += 1) {
    if (handoff) {
      const identity = await fetch(`${base}/api/auth/me`, { headers, cache: 'no-store' });
      const auth = identity.ok ? await identity.json() : null;
      if (auth?.principal?.kind !== 'user' || auth.principal.hubUserId !== handoff.actorHubUserId) { console.error('The signed-in user changed while connecting.'); return 6; }
    }
    let resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/gitlab/status`, { headers, cache: 'no-store' });
    if (handoff && (resp.status === 403 || resp.status === 404)) {
      const directoryResponse = await fetch(`${base}/api/workspace/directory`, { headers, cache: 'no-store' });
      const directory = directoryResponse.ok ? await directoryResponse.json() : null;
      const member = directory?.items?.find(item => item.workspaceId === handoff.destination.workspaceId && item.workspaceMemberId === handoff.destination.workspaceMemberId && item.memberStatus === 'active' && item.lifecycleState === 'active');
      if (!member) { console.error('The GitLab destination is no longer available.'); return 6; }
      headers = { ...workspaceHeaders, accept: 'application/json', 'x-od-workspace-id': member.workspaceId, 'x-od-workspace-member-id': member.workspaceMemberId };
      resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/gitlab/status`, { headers, cache: 'no-store' });
      const identity = await fetch(`${base}/api/auth/me`, { headers, cache: 'no-store' });
      const auth = identity.ok ? await identity.json() : null;
      if (auth?.principal?.hubUserId !== handoff.actorHubUserId) { console.error('The signed-in user changed while connecting.'); return 6; }
    }
    if (!resp.ok) {
      const body = await resp.json().catch(() => ({}));
      if (flags.json) process.stdout.write(JSON.stringify({ ok: false, error: body?.error ?? { code: `HTTP_${resp.status}` } }, null, 2) + '\n');
      else console.error(`${body?.error?.message ?? `HTTP ${resp.status}`}`);
      return resp.status === 428 ? 3 : 6;
    }
    const data = await resp.json();
    const scaffold = data.scaffold ?? data.gitlab?.scaffold ?? null;
    if (!scaffold || scaffold.state === 'ready') {
      if (flags.json) process.stdout.write(JSON.stringify({ ok: true, projectId: id, scaffold, status: data }, null, 2) + '\n');
      else console.log(formatScaffoldStatus(scaffold, teamName));
      return 0;
    }
    if (scaffold.state === 'failed') {
      if (flags.json) process.stdout.write(JSON.stringify({ ok: false, projectId: id, scaffold }, null, 2) + '\n');
      else console.error(formatScaffoldStatus(scaffold, teamName));
      return 6;
    }
    if (!flags.json && scaffold.step !== lastStep) {
      lastStep = scaffold.step;
      console.log(SCAFFOLD_STEP_COPY[scaffold.step as keyof typeof SCAFFOLD_STEP_COPY] ?? scaffold.step);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.error(publicCliHelp('Timed out waiting for the team space; check `od project gitlab status` later.'));
  return 6;
}

// F14d §9 — `od project scaffold-retry|sync|publish|branches|branch`. Every
// verb calls the routes the web uses; `--json` prints route bodies verbatim;
// human output passes H9 through cli-format.ts. Exit codes: 0 ok, 3 clashes /
// consent, 6 blocked/forbidden/moved/failed.
async function runProjectTeamVerb(
  sub: 'scaffold-retry' | 'sync' | 'publish' | 'branches' | 'branch',
  rest: string[],
  flags: Record<string, any>,
  base: string,
  workspaceHeaders: Record<string, string>,
): Promise<number> {
  const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
  const [id, slug] = positional;
  if (!id) { console.error(`Usage: od project ${sub} <id>${sub === 'branch' ? ' <slug>' : ''} [--json]`); return 2; }
  const headers = { ...workspaceHeaders, accept: 'application/json' };
  const emitJson = (data: unknown) => process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  const fail = async (resp: Response): Promise<number> => {
    let body: any = {};
    try { body = await resp.json(); } catch { body = {}; }
    const code = body?.error?.code ?? `HTTP_${resp.status}`;
    const message = body?.error?.message ?? `HTTP ${resp.status}`;
    if (flags.json) emitJson({ error: { code, message, ...(body?.error?.details ? { details: body.error.details } : {}) } });
    else {
      const gl = body?.error?.details?.gitlabMessage;
      console.error(gl ? `GitLab didn't allow this: ${gl}` : `${message} (${code})`);
      if (code === 'PUBLISH_HAS_CLASHES' && Array.isArray(body?.error?.details?.clashes)) console.error(`Changed on both sides: ${body.error.details.clashes.join(', ')}`);
      if (code === 'PUBLISH_HAS_CLASHES') console.error(`Run: od project resolve ${positional[0] ?? '<id>'} status`);
    }
    if (resp.status === 428) return 3;
    if (code === 'PUBLISH_HAS_CLASHES') return 3;
    if (resp.status === 409 || resp.status === 403 || resp.status === 501) return 6;
    if (resp.status === 404) return RECOVERABLE_EXIT_CODES['project-not-found'];
    return 1;
  };
  const post = (path: string, body: unknown) => fetch(`${base}/api/projects/${encodeURIComponent(id)}${path}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const teamNameOf = async (): Promise<string | null> => {
    try {
      const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/gitlab/status`, { headers, cache: 'no-store' });
      if (!resp.ok) return null;
      const data = await resp.json();
      const ns = data.gitlab?.namespaceKind;
      if (ns === 'personal') return 'Only me';
      const path = String(data.gitlab?.pathWithNamespace ?? '');
      return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : null;
    } catch { return null; }
  };
  if (sub === 'scaffold-retry') {
    const resp = await post('/gitlab/scaffold/retry', {});
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.wait) return waitForScaffold(base, workspaceHeaders, id, flags, await teamNameOf());
    if (flags.json) { emitJson(data); return 0; }
    console.log(formatScaffoldStatus(data.scaffold, await teamNameOf()));
    return 0;
  }
  if (sub === 'sync') {
    const fetched = await post('/gitlab/fetch', { force: true });
    if (!fetched.ok) return fail(fetched);
    const fetchData = await fetched.json();
    const status = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/gitlab/status`, { headers, cache: 'no-store' });
    if (!status.ok) return fail(status);
    const statusData = await status.json();
    let pushData: any = null;
    if (statusData.sync && statusData.sync.state !== 'pushed') {
      const pushed = await post('/gitlab/push', {});
      if (!pushed.ok) { await fail(pushed); return 6; }
      pushData = await pushed.json();
    }
    if (flags.json) { emitJson({ fetch: fetchData, push: pushData, status: statusData }); return 0; }
    console.log(`Checked for team changes: ${fetchData.updatedRefs?.length ?? 0} updated, ${fetchData.materializedFiles ?? 0} files refreshed.`);
    console.log(pushData ? 'Your work is saved to the team space.' : 'Your work was already saved to the team space.');
    return 0;
  }
  if (sub === 'publish') {
    const teamName = await teamNameOf();
    const pre = await post('/publish/preflight', {});
    if (!pre.ok) return fail(pre);
    const preData = await pre.json();
    if (flags['dry-run']) {
      if (flags.json) { emitJson(preData); return 0; }
      console.log(formatPreflight(preData, teamName));
      return preData.clashes?.length > 0 ? 3 : 0;
    }
    if (preData.clashes?.length > 0) {
      if (flags.json) emitJson({ error: { code: 'PUBLISH_HAS_CLASHES', message: 'some pages changed on both sides', details: { clashes: preData.clashes } } });
      else { console.error(formatPreflight(preData, teamName)); console.error(`Run: od project resolve ${id} status`); }
      return 3;
    }
    let note: string | undefined;
    if (flags['note-file']) {
      const src = String(flags['note-file']);
      note = readCliKeyFile(src);
    }
    // F14h: a design-system project can publish its content AND a version in one review.
    const dsVersion = typeof flags['ds-version'] === 'string' ? String(flags['ds-version']).trim() : '';
    const dsNotes = flags['ds-notes-file'] ? readCliKeyFile(String(flags['ds-notes-file'])) : undefined;
    const resp = await post('/publish', { expectedOwnHead: preData.ownHead, ...(flags.title ? { title: String(flags.title) } : {}), ...(note !== undefined ? { note } : {}), ...(dsVersion ? { designSystemVersion: { version: dsVersion, ...(dsNotes !== undefined ? { notes: dsNotes } : {}) } } : {}) });
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    console.log(formatPublishResult(data, teamName));
    if (dsVersion && data.kind !== 'nothing_to_publish') console.log(data.kind === 'merged' ? `Version ${data.version ?? dsVersion} is published.` : `Version ${data.version ?? dsVersion} is published once this review is approved.`);
    return 0;
  }
  if (sub === 'branches') {
    const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/gitlab/branches`, { headers, cache: 'no-store' });
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    console.log(formatBranches(data));
    return 0;
  }
  // branch
  if (!slug) { console.error(publicCliHelp('Usage: od project branch <id> <slug> [--json]')); return 2; }
  const resp = await post('/gitlab/branches', { slug });
  if (!resp.ok) return fail(resp);
  const data = await resp.json();
  if (flags.json) { emitJson(data); return 0; }
  console.log(`Started a new work line: ${slug}. Switching to it arrives in a later update.`);
  return 0;
}


/**
 * The groups read behind `--gitlab-group <path>`: every Developer membership,
 * because the group's own creation level (not a Maintainer floor) decides.
 * A function, not a const: the CLI dispatches at top level before later consts initialize.
 */
function gitLabCreateGroupsPath(): string {
  return '/api/gitlab/groups?minAccessLevel=30&refresh=1';
}

/**
 * Why `--gitlab-group <path>` cannot create there, in plain words — or null when
 * it can. The same rule and codes as the UI's "Save to" picker (`projectCreationRefusal`).
 */
function gitLabCreateGroupRefusal(raw: string, hit: { fullName?: unknown; fullPath?: unknown; accessLevel?: unknown; projectCreationLevel?: unknown } | undefined): { code: string; message: string; requiredAccessLevel?: number } | null {
  if (!hit) return { code: 'team-not-found', message: `${raw} is not a team you can create projects in` };
  const refusal = projectCreationRefusal({ accessLevel: Number(hit.accessLevel) || 0, projectCreationLevel: normalizeGitLabProjectCreationLevel(hit.projectCreationLevel) });
  if (!refusal) return null;
  const name = String(hit.fullName || hit.fullPath || raw);
  if (refusal.code === 'PROJECT_CREATION_DISABLED') return { code: refusal.code, message: `${name} does not let anyone create projects` };
  const who = refusal.requiredAccessLevel === 30 ? 'Developers' : refusal.requiredAccessLevel === 40 ? 'Maintainers' : 'Owners';
  return { code: refusal.code, message: `${name} does not let you create projects (${who} and above can)`, requiredAccessLevel: refusal.requiredAccessLevel };
}

/**
 * The team list behind `od project create --workspace`. A daemon without GitLab
 * teams answers 404 NOT_AVAILABLE_IN_LOCAL_MODE — a real answer, and the project
 * stays local (null). Anything else that is not a readable list (daemon or hub
 * down, refused key, consent needed, a body that is not JSON) ends the command
 * without creating anything: guessing "local" would put a team's project
 * somewhere the team never sees.
 */
async function readCreateTeamsForWorkspace(base: string, workspaceHeaders: Record<string, string>, flags: Record<string, any>): Promise<{ items?: unknown[] } | null> {
  const hint = 'could not read which teams you can create projects in; nothing was created';
  const emit = (data: unknown) => process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  const giveUp = (code: string, message: string, exitCode = 1): never => {
    if (flags.json) emit({ ok: false, error: { code, message: `${hint} (${message})` } });
    console.error(`${hint}: ${message}`);
    process.exit(exitCode);
  };
  let resp: Response;
  try {
    resp = await fetch(`${base}${gitLabCreateGroupsPath()}`, { headers: { ...workspaceHeaders, accept: 'application/json' }, cache: 'no-store' });
  } catch (error) {
    return giveUp('daemon-unreachable', error instanceof Error ? error.message : String(error));
  }
  if (!resp.ok) {
    const body = await resp.clone().json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
    if (resp.status === 404 && body?.error?.code === 'NOT_AVAILABLE_IN_LOCAL_MODE') return null;
    // Hub down, key refused, consent needed: the shared GitLab answers (and exit codes).
    if (resp.status === 503 || resp.status === 401 || resp.status === 428) {
      console.error(`${hint}:`);
      process.exit((await gitlabPassthroughExit(resp, flags, emit)) ?? 1);
    }
    return giveUp(body?.error?.code ?? `HTTP_${resp.status}`, body?.error?.message ?? `HTTP ${resp.status}`);
  }
  const groups = await resp.json().catch(() => undefined) as { items?: unknown[] } | undefined;
  if (!groups || typeof groups !== 'object' || !Array.isArray(groups.items)) return giveUp('gitlab-groups-unreadable', 'the team list was not readable');
  return groups;
}

/** `--json` / human output for a create refusal; exit 6 like every other refused team action. */
function printCreateRefusal(refusal: { code: string; message: string; requiredAccessLevel?: number }, json: boolean): number {
  if (json) process.stdout.write(JSON.stringify({ ok: false, error: refusal }, null, 2) + '\n');
  else console.error(`${refusal.message} (${refusal.code})`);
  return 6;
}

/**
 * F14i §6 — `od project connect <id> (--gitlab-group <id|full/path> |
 * --gitlab-personal) [--slug s] [--yes] [--wait] [--json]`. Calls the same
 * route the web sheet does. The TTY-aware `--yes` gate is F14g item 17's: a
 * non-TTY is never asked — it prints the plan and exits 2 so a script must
 * say `--yes`. Exit codes: 0 ok, 2 usage / not confirmed, 3 consent needed,
 * 6 refused or failed.
 */
async function runProjectConnectVerb(
  rest: string[],
  flags: Record<string, any>,
  base: string,
  workspaceHeaders: Record<string, string>,
): Promise<number> {
  const [id] = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
  if (!id) { console.error(publicCliHelp('Usage: od project connect <id> (--gitlab-group <id|full/path> | --gitlab-personal) [--slug <s>] [--yes] [--wait] [--json]\n       od project connect <id> --existing-repository <numeric-id> --preview [--json]\n       od project connect <id> --existing-repository <numeric-id> --yes --expected-local-version <version> --expected-remote-version <version> [--wait] [--json]')); return 2; }
  const headers = { ...workspaceHeaders, accept: 'application/json' };
  const emitJson = (data: unknown) => process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  const fail = async (resp: Response): Promise<number> => {
    let body: any = {};
    try { body = await resp.json(); } catch { body = {}; }
    const code = body?.error?.code ?? `HTTP_${resp.status}`;
    const message = body?.error?.message ?? `HTTP ${resp.status}`;
    if (flags.json) emitJson({ error: { code, message, ...(body?.error?.details ? { details: body.error.details } : {}) } });
    else console.error(`${message} (${code})`);
    if (resp.status === 428) return 3;
    if (resp.status === 404) return RECOVERABLE_EXIT_CODES['project-not-found'];
    if (resp.status === 409 || resp.status === 403 || resp.status === 503) return 6;
    return 1;
  };
  if (flags['existing-repository'] !== undefined) {
    const repositoryId = Number(flags['existing-repository']);
    if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0 || flags['gitlab-group'] !== undefined || flags['gitlab-personal'] || flags.slug !== undefined) { console.error('--existing-repository requires a numeric id and cannot be combined with creation flags.'); return 2; }
    const previewResponse = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/gitlab/connect/preview`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ repositoryId }) });
    if (!previewResponse.ok) return fail(previewResponse);
    const preview = await previewResponse.json();
    if (flags.preview || !flags.yes) {
      if (flags.json) emitJson(flags.preview ? preview : { confirmed: false, preview });
      else {
        console.log(`GitLab: ${preview.repository?.pathWithNamespace ?? repositoryId}`);
        console.log(preview.canAssociate ? 'Both reachable Git histories will be preserved in your work. The team version stays unchanged until you publish.' : `Association unavailable: ${(preview.blockers ?? []).join(', ') || 'files conflict'}`);
        console.log('Check with --preview --json, then confirm with --yes and both expected version values.');
      }
      return flags.preview ? 0 : 2;
    }
    const local = flags['expected-local-version'], remote = flags['expected-remote-version'];
    if (typeof local !== 'string' || !/^[0-9a-f]{40}$/u.test(local) || typeof remote !== 'string' || !/^[0-9a-f]{40}$/u.test(remote)) { console.error('Confirmation needs --expected-local-version and --expected-remote-version from the checked preview.'); return 2; }
    if (!preview.canAssociate || preview.source?.priorVersionId !== local || preview.remoteVersionId !== remote) {
      const error = { code: !preview.canAssociate ? 'GITLAB_ASSOCIATION_UNSUPPORTED' : 'GITLAB_ASSOCIATION_REF_MOVED', message: 'Check the repository again before confirming.', details: { blockers: preview.blockers, conflicts: preview.conflicts } };
      if (flags.json) emitJson({ error }); else console.error(error.message); return 6;
    }
    const response = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/gitlab/connect`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ repositoryId, expectedLocalVersionId: local, expectedRemoteVersionId: remote }) });
    if (!response.ok) return fail(response);
    const data = await response.json();
    if (flags.wait) {
      const actorHubUserId = data.project?.metadata?.gitlabConnect?.scaffoldedBy;
      if (!data.destination || typeof actorHubUserId !== 'string') { console.error('The repository setup identity is unavailable.'); return 6; }
      return waitForScaffold(base, workspaceHeaders, id, flags, preview.repository.pathWithNamespace, { destination: data.destination, actorHubUserId });
    }
    if (flags.json) emitJson(data); else console.log('GitLab association started. Your original project remains available during setup.');
    return 0;
  }
  if (flags.preview || flags['expected-local-version'] !== undefined || flags['expected-remote-version'] !== undefined) { console.error('Existing-repository flags require --existing-repository <numeric-id>.'); return 2; }
  if (flags['gitlab-group'] !== undefined && flags['gitlab-personal']) {
    console.error('--gitlab-group and --gitlab-personal are mutually exclusive');
    return 2;
  }
  if (flags['gitlab-group'] === undefined && !flags['gitlab-personal']) {
    console.error('Choose where to move it: --gitlab-group <id|full/path> or --gitlab-personal');
    return 2;
  }
  // Step 1: what the project is now. `already GitLab` / `imported folder` are
  // obvious locally; everything else is the server's answer.
  const projectResp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}`, { headers, cache: 'no-store' });
  if (!projectResp.ok) return fail(projectResp);
  const projectData = await projectResp.json();
  const project = projectData?.project ?? projectData;
  const metadata = (project?.metadata ?? {}) as Record<string, any>;
  const refuseLocally = (code: string, message: string): number => {
    if (flags.json) emitJson({ error: { code, message } });
    else console.error(`${message} (${code})`);
    return 6;
  };
  if (metadata.gitlab) return refuseLocally('GITLAB_CONNECT_ALREADY_GITLAB', 'this project already lives in a team space');
  if (typeof metadata.baseDir === 'string' && metadata.baseDir.length > 0) {
    return refuseLocally('GITLAB_CONNECT_IMPORTED_FOLDER', 'a folder you imported keeps its own history and cannot move to a team');
  }
  if (project?.workspaceVisibility === 'team' || project?.visibility === 'team') {
    return refuseLocally('GITLAB_CONNECT_HISTORY_INVALID', 'prelaunch shared projects are not supported; create a fresh managed project before connecting GitLab');
  }
  // Where.
  let namespace: 'personal' | { groupId: number };
  let teamName: string | null;
  if (flags['gitlab-personal']) { namespace = 'personal'; teamName = 'Only me'; }
  else {
    const raw = String(flags['gitlab-group']);
    let groupId = /^\d+$/u.test(raw) ? Number(raw) : null;
    if (groupId === null) {
      const groupsResp = await fetch(`${base}${gitLabCreateGroupsPath()}`, { headers, cache: 'no-store' });
      if (!groupsResp.ok) return fail(groupsResp);
      const groups = await groupsResp.json();
      const hit = (Array.isArray(groups?.items) ? groups.items : []).find((g: any) => g.fullPath === raw || g.fullName === raw);
      const refusal = gitLabCreateGroupRefusal(raw, hit);
      if (refusal) return refuseLocally(refusal.code, refusal.message);
      groupId = Number(hit.id);
      teamName = hit.fullName || hit.fullPath;
    } else teamName = `team ${groupId}`;
    namespace = { groupId };
  }
  // Step 2: the plan.
  let versions = 0;
  let newestAt: number | null = null;
  try {
    const historyResp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/history?limit=1`, { headers, cache: 'no-store' });
    if (historyResp.ok) {
      const history = await historyResp.json();
      const first = Array.isArray(history?.versions) ? history.versions[0] : null;
      versions = typeof history?.total === 'number' ? history.total : (first ? 1 : 0);
      newestAt = first?.createdAt ?? null;
    }
  } catch { /* the plan degrades to "your versions come along" */ }
  const plan = { name: String(metadata.name ?? project?.name ?? id), teamName, versions, newestAt };
  // Step 3: the gate.
  if (!flags.yes) {
    if (flags.json) { emitJson({ confirmed: false, plan }); return 2; }
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) || process.env.OD_CLI_ASSUME_TTY === '1';
    if (!interactive) { console.log(formatConnectPlan(plan)); return 2; }
    console.log(formatConnectPlan(plan, { interactive: true }));
    if (!(await confirmOnTty('Move to team? [y/N] '))) { console.log('Nothing changed.'); return 2; }
  }
  // Step 4: the route.
  const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/gitlab/connect`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ namespace, ...(flags.slug ? { slug: String(flags.slug) } : {}) }),
  });
  if (!resp.ok) return fail(resp);
  const data = await resp.json();
  if (flags.wait) return waitForScaffold(base, workspaceHeaders, id, flags, teamName);
  if (flags.json) { emitJson(data); return 0; }
  console.log(formatConnectResult(data.scaffold, teamName));
  return 0;
}

// F14h §6.3 — `od ds publish|publish-finish|versions|dependents|upgrade|updates`. Every
// verb calls the routes the web uses; `--json` prints route bodies verbatim;
// human output passes H7 through design-systems/gitlab/cli-format.ts and never
// prints tag names, refs or ids beyond the review number. Exit codes: 0 ok,
// 2 usage, 3 clashes / consent / needs-a-look, 6 blocked/forbidden/failed.
async function runDs(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od ds rename <dsId> <title> [--json]
                    Rename an editable design system. A design system in GitLab
                    is renamed on your work line (name and heading only).
  od ds refresh <dsId> [--json]
                    Refresh a design system in GitLab from its team version
                    (what "Refresh from team" does; fixes DS_CATALOGUE_STALE).
  od ds copy <dsId> --group <groupId> [--title <title>] [--slug <slug>] [--json]
                    Copy a design system into a new GitLab repository in a team.
  od ds move <dsId> --group <groupId> [--json]
                    Move a design system in GitLab to another team.
  od ds scaffold-retry <dsId> [--json]
                    Retry setting up the GitLab repository of a design system.
  od ds visibility <dsId> [private|internal|public] [--json]
                    Show (no value) or change who can see the design system's
                    GitLab repository. GitLab decides who may change it.
  od ds publish <dsId> --version <semver|n> [--notes-file <path|->] [--json]
                    Propose a version of a design system that lives in GitLab
                    (published at once, or sent for review). A design system
                    numbered 1, 2, 3… takes a whole number. Exit 3 on clashes.
  od ds publish-finish <dsId> --version <semver|n> [--json]
                    Finish publishing a version whose review was approved elsewhere.
  od ds versions <dsId> [--refresh] [--json]
                    Every version of a design system in GitLab, including ones
                    created or withdrawn directly in GitLab, with its state
                    (published, withdrawn, not a version).
  od ds dependents <dsId> [--refresh] [--json]
                    Projects using this design system: current version, update,
                    impact and status.
  od ds upgrade --all <dsId> [--review|--apply] [--json]
                    Check (default) or apply the latest version on every project
                    that can update. --apply moves only projects with no visual
                    impact or with changes handled automatically.
  od ds upgrade --project <projectId> --to <dsId>@<version> [--review|--apply] [--json]
                    One project to one version.
  od ds connect <dsId> --project <projectId> [--version <semver>] [--follow|--pin] [--json]
                    Make a project use the team version of a design system:
                    --follow (default) keeps it on the latest version, --pin
                    keeps it on this version until it is upgraded.
  od ds updates [--json]
                    Every design system in the workspace with an update to offer.
  od ds repair <dsId> [--check] [--yes] [--source <dsId>] [--json]
                    Find font and image files the first team version stored
                    damaged, and (Maintainer, --yes) write the originals back
                    through the usual review. --check only lists them (exit 3
                    when any are damaged). Without --yes the plan is printed;
                    a non-interactive run then exits 2. --source names the
                    design system holding the originals when it is not found.
  od ds templates <dsId> [--json]
                    The design system's template pages (样板页) a page can be
                    started from, grouped by kind, with preview links.
  od ds default [<dsId> | --clear] [--workspace <id>] [--json]
                    Show, set or clear the workspace's default design system:
                    the one a new project in the workspace starts with. Setting
                    it needs a workspace owner/admin (any owner of a personal
                    workspace). Defaults to the current workspace.

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --workspace <id>     Exact Workspace for the request.
  --workspace-member <id>
                       Exact caller membership for the request.
  --json               Emit raw JSON.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  if (args[0] === 'rename') {
    await runDesignSystemRename(args.slice(1));
    return 0;
  }
  const sub = args[0];
  const rest = args.slice(1);
  const flags = parseFlags(rest, { string: DS_STRING_FLAGS, boolean: DS_BOOLEAN_FLAGS });
  const base = (await cliDaemonUrl(flags)).replace(/\/$/, '');
  const explicit = workspaceHeadersFromExplicitFlags(flags);
  const workspaceHeaders = explicit ?? (await resolveMcpWorkspaceContext(base))?.headers ?? {};
  const headers = { ...workspaceHeaders, accept: 'application/json' };
  const positional = positionalArgs(rest, DS_STRING_FLAGS);
  const emitJson = (data: unknown) => process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  const fail = async (resp: Response): Promise<number> => {
    let body: any = {};
    try { body = await resp.json(); } catch { body = {}; }
    const code = body?.error?.code ?? `HTTP_${resp.status}`;
    const message = body?.error?.message ?? `HTTP ${resp.status}`;
    if (flags.json) emitJson({ error: { code, message, ...(body?.error?.details ? { details: body.error.details } : {}) } });
    else {
      const gl = body?.error?.details?.gitlabMessage;
      console.error(gl ? `GitLab didn't allow this: ${gl}` : `${message} (${code})`);
      if (code === 'PUBLISH_HAS_CLASHES' && Array.isArray(body?.error?.details?.clashes)) console.error(`Changed on both sides: ${body.error.details.clashes.join(', ')}`);
      if (code === 'DS_UPGRADE_NEEDS_REGENERATION' && Array.isArray(body?.error?.details?.uncovered)) console.error(`Needs a look: ${body.error.details.uncovered.join(', ')}`);
    }
    if (resp.status === 428 || code === 'PUBLISH_HAS_CLASHES' || code === 'DS_UPGRADE_NEEDS_REGENERATION') return 3;
    if (resp.status === 409 || resp.status === 403 || resp.status === 501) return 6;
    if (resp.status === 404) return 1;
    return 1;
  };
  const dsPath = (id: string, tail: string) => `${base}/api/design-systems/${encodeURIComponent(id)}${tail}`;
  const post = (id: string, tail: string, body: unknown) => fetch(dsPath(id, tail), { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const titleOf = async (id: string): Promise<string> => {
    try {
      const resp = await fetch(dsPath(id, ''), { headers, cache: 'no-store' });
      if (!resp.ok) return id;
      const data = await resp.json();
      return String(data?.title ?? data?.designSystem?.title ?? id);
    } catch { return id; }
  };
  const version = typeof flags.version === 'string' ? flags.version.trim() : '';
  if (sub === 'refresh' || sub === 'scaffold-retry') {
    const [id] = positional;
    if (!id) { console.error(publicCliHelp(`Usage: od ds ${sub} <dsId> [--json]`)); return 2; }
    const resp = await post(id, sub === 'refresh' ? '/gitlab/catalogue/refresh' : '/gitlab/scaffold/retry', {});
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    const title = await titleOf(id);
    if (sub === 'scaffold-retry') console.log(`Setting up the team space of ${title} again.`);
    else if (data.outcome === 'no-team-version') console.log(`${title} has no team version yet.`);
    else console.log(data.outcome === 'refreshed' ? `${title} now shows its latest team version.` : `${title} already shows its latest team version.`);
    return 0;
  }
  if (sub === 'visibility') {
    const [id, value] = positional;
    if (!id || positional.length > 2 || (value !== undefined && !isGitLabVisibility(value))) {
      console.error(publicCliHelp('Usage: od ds visibility <dsId> [private|internal|public] [--json]'));
      return 2;
    }
    const resp = value === undefined
      ? await fetch(dsPath(id, '/gitlab'), { headers, cache: 'no-store' })
      : await fetch(dsPath(id, '/gitlab/visibility'), { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ visibility: value }) });
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    const current = data?.gitlab?.visibility ?? null;
    console.log(value === undefined
      ? `${await titleOf(id)} is ${formatGitLabVisibility(current)}.`
      : `${await titleOf(id)} is now ${formatGitLabVisibility(current)}.`);
    return 0;
  }
  if (sub === 'copy' || sub === 'move') {
    const [id] = positional;
    const groupId = Number(flags.group);
    if (!id || !Number.isSafeInteger(groupId) || groupId <= 0) {
      console.error(publicCliHelp(sub === 'copy'
        ? 'Usage: od ds copy <dsId> --group <groupId> [--title <title>] [--slug <slug>] [--json]'
        : 'Usage: od ds move <dsId> --group <groupId> [--json]'));
      return 2;
    }
    const body = sub === 'copy'
      ? { groupId, ...(typeof flags.title === 'string' && flags.title.trim() ? { title: flags.title.trim() } : {}), ...(typeof flags.slug === 'string' && flags.slug ? { slug: flags.slug } : {}) }
      : { groupId };
    const resp = await post(id, sub === 'copy' ? '/gitlab/copy' : '/gitlab/transfer', body);
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    console.log(sub === 'copy'
      ? `Copied ${await titleOf(id)} as ${data.designSystemId ?? 'a new design system'}; its team space is being set up.`
      : `Moved ${await titleOf(id)} to the selected team.`);
    return 0;
  }
  if (sub === 'publish' || sub === 'publish-finish') {
    const [id] = positional;
    if (!id || !version) { console.error(`Usage: od ds ${sub} <dsId> --version <semver>${sub === 'publish' ? ' [--notes-file <path|->]' : ''} [--json]`); return 2; }
    if (sub === 'publish') {
      const notes = flags['notes-file'] ? readCliKeyFile(String(flags['notes-file'])) : undefined;
      const resp = await post(id, '/publish', { version, ...(notes !== undefined ? { notes } : {}) });
      if (!resp.ok) return fail(resp);
      const data = await resp.json();
      if (flags.json) { emitJson(data); return 0; }
      console.log(formatDsPublishResult(data, await titleOf(id)));
      return 0;
    }
    const resp = await post(id, '/publish/finish', { version });
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    console.log(formatDsFinish(data, await titleOf(id)));
    return 0;
  }
  if (sub === 'repair') {
    const [id] = positional;
    if (!id || (flags.check && flags.yes)) { console.error(publicCliHelp('Usage: od ds repair <dsId> [--check] [--yes] [--source <dsId>] [--json]')); return 2; }
    const source = typeof flags.source === 'string' && flags.source.trim() ? flags.source.trim() : '';
    const runRepair = async (): Promise<number> => {
      const resp = await post(id, '/repair', source ? { sourceDesignSystemId: source } : {});
      if (!resp.ok) return fail(resp);
      const data = await resp.json();
      if (flags.json) emitJson(data);
      else console.log(formatDsRepairResult(data, await titleOf(id)));
      // In review: the team version is not repaired yet, whichever output was asked for.
      return data.publish?.kind === 'merged' || data.publish?.kind === 'nothing_to_publish' ? 0 : 3;
    };
    if (flags.yes) return runRepair();
    const resp = await fetch(dsPath(id, `/repair${source ? `?source=${encodeURIComponent(source)}` : ''}`), { headers, cache: 'no-store' });
    if (!resp.ok) return fail(resp);
    const report = await resp.json();
    if (flags.check) {
      if (flags.json) emitJson(report);
      else console.log(formatDsRepairCheck(report, await titleOf(id)));
      return report.damaged?.length > 0 ? 3 : 0;
    }
    if (flags.json) { emitJson({ confirmed: false, plan: report }); return report.repairable?.length > 0 ? 2 : 0; }
    console.log(formatDsRepairCheck(report, await titleOf(id)));
    if (!(report.repairable?.length > 0)) return 0;
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) || process.env.OD_CLI_ASSUME_TTY === '1';
    if (!interactive) { console.error('Run again with --yes to repair.'); return 2; }
    if (!(await confirmOnTty('Repair these files? [y/N] '))) return 2;
    return runRepair();
  }
  if (sub === 'versions') {
    const [id] = positional;
    if (!id) { console.error(publicCliHelp('Usage: od ds versions <dsId> [--refresh] [--json]')); return 2; }
    const resp = await fetch(dsPath(id, `/versions${flags.refresh ? '?refresh=1' : ''}`), { headers, cache: 'no-store' });
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    console.log(formatVersions(data, await titleOf(id)));
    return 0;
  }
  if (sub === 'dependents') {
    const [id] = positional;
    if (!id) { console.error(publicCliHelp('Usage: od ds dependents <dsId> [--refresh] [--json]')); return 2; }
    const resp = await fetch(dsPath(id, `/dependents${flags.refresh ? '?refresh=1' : ''}`), { headers, cache: 'no-store' });
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    console.log(formatDependents(data));
    return 0;
  }
  if (sub === 'upgrade') {
    const mode = flags.apply ? 'apply' : 'review';
    let id: string | undefined;
    let body: Record<string, unknown>;
    if (flags.project) {
      const to = typeof flags.to === 'string' ? flags.to : '';
      const at = to.lastIndexOf('@');
      if (at <= 0) { console.error(publicCliHelp('Usage: od ds upgrade --project <projectId> --to <dsId>@<version> [--review|--apply] [--json]')); return 2; }
      id = to.slice(0, at);
      body = { targets: [String(flags.project)], mode, version: to.slice(at + 1) };
    } else {
      id = positional[0];
      if (!flags.all || !id) { console.error(publicCliHelp('Usage: od ds upgrade --all <dsId> [--review|--apply] [--json]')); return 2; }
      body = { targets: 'all', mode };
    }
    const resp = await post(id, '/upgrades', body);
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    const titles = new Map<string, string>();
    try {
      const dep = await fetch(dsPath(id, '/dependents'), { headers, cache: 'no-store' });
      if (dep.ok) for (const row of ((await dep.json()).dependents ?? []) as Array<{ projectId: string; title: string }>) titles.set(row.projectId, row.title);
    } catch { /* titles are cosmetic */ }
    console.log(formatUpgradeJobs(data.version, data.jobs ?? [], titles, data.warnings ?? []));
    return (data.jobs ?? []).some((j: { phase: string }) => j.phase === 'needs-regeneration') && mode === 'apply' ? 3 : 0;
  }
  if (sub === 'connect') {
    const [id] = positional;
    if (!id || !flags.project || (flags.follow && flags.pin)) { console.error(publicCliHelp('Usage: od ds connect <dsId> --project <projectId> [--version <semver>] [--follow|--pin] [--json]')); return 2; }
    const mode = flags.pin ? 'pinned' : flags.follow ? 'follow' : undefined;
    const resp = await post(id, '/connect', { projectId: String(flags.project), ...(version ? { version } : {}), ...(mode ? { mode } : {}) });
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    console.log(mode === 'pinned'
      ? `Pinned to version ${data.lock?.version ?? version} of ${await titleOf(id)}.`
      : `Following the team version of ${await titleOf(id)} (now ${data.lock?.version ?? version}).`);
    return 0;
  }
  if (sub === 'updates') {
    const resp = await fetch(`${base}/api/design-systems/updates`, { headers, cache: 'no-store' });
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    console.log(formatUpdates(data.designSystems ?? []));
    return 0;
  }
  if (sub === 'default') {
    const workspaceId = typeof flags.workspace === 'string' && flags.workspace.trim()
      ? flags.workspace.trim()
      : String((workspaceHeaders as Record<string, string>)['x-od-workspace-id'] ?? '');
    if (!workspaceId) { console.error('No workspace: pass --workspace <id> (and --workspace-member <id>).'); return 2; }
    const url = `${base}${WORKSPACE_DESIGN_SYSTEM_DEFAULT_PATH(workspaceId)}`;
    const target = positional[0];
    if (target && flags.clear) { console.error('Usage: od ds default [<dsId> | --clear] [--json]'); return 2; }
    const resp = target || flags.clear
      ? await fetch(url, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ designSystemId: flags.clear ? null : target }) })
      : await fetch(url, { headers, cache: 'no-store' });
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    if (!data.designSystemId) console.log(`No default design system in ${workspaceId}.${data.canEdit ? '' : ' (only an owner or admin can set one)'}`);
    else console.log(`Default design system in ${workspaceId}: ${await titleOf(data.designSystemId)} (${data.designSystemId})`);
    return 0;
  }
  if (sub === 'templates') {
    const id = positional[0];
    if (!id) { console.error('Usage: od ds templates <dsId> [--json]'); return 2; }
    const resp = await fetch(dsPath(id, '/templates'), { headers, cache: 'no-store' });
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    console.log(formatTemplatePages(data, { daemonUrl: base }));
    return 0;
  }
  console.error(`Unknown subcommand: od ds ${sub}`);
  return 2;
}

// F14e §7 — `team` | `@<user>[/<slug>]` | `<slug>` → a `WorkLine` from `/work`
// so a ref never appears on argv or in human output (K6).
type WorkLineResolution = { ok: true; line: WorkLine; work: ProjectWorkResponse } | { ok: false; exitCode: number };
async function resolveWorkLine(base: string, headers: Record<string, string>, id: string, spec: string): Promise<WorkLineResolution> {
  const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/work`, { headers, cache: 'no-store' });
  if (!resp.ok) {
    let body: any = {};
    try { body = await resp.json(); } catch { body = {}; }
    console.error(`${body?.error?.message ?? `HTTP ${resp.status}`} (${body?.error?.code ?? `HTTP_${resp.status}`})`);
    return { ok: false, exitCode: resp.status === 428 ? 3 : resp.status === 404 ? RECOVERABLE_EXIT_CODES['project-not-found'] : 6 };
  }
  const work = (await resp.json()) as ProjectWorkResponse;
  const wanted = spec.trim();
  if (wanted === 'team') return { ok: true, line: work.team, work };
  if (wanted.startsWith('@')) {
    const [user, slug = 'main'] = wanted.slice(1).split('/');
    const norm = (v: string | null | undefined) => (v ?? '').toLowerCase();
    const match = [...work.teammates, ...work.mine].find((l) => (norm(l.owner?.displayName) === norm(user) || l.ref.toLowerCase().includes(`-${norm(user)}/`)) && (l.slug ?? 'main') === slug);
    if (!match) { console.error(`No work by ${user} here yet.`); return { ok: false, exitCode: 6 }; }
    return { ok: true, line: match, work };
  }
  const mine = work.mine.find((l) => l.slug === wanted);
  if (!mine) { console.error(`You have no work line named ${wanted}.`); return { ok: false, exitCode: 6 }; }
  return { ok: true, line: mine, work };
}

// F14e §7 — `od project work|view|copy-page`. Same routes the switcher uses;
// `--json` prints route bodies verbatim; human output passes H9. Exit codes:
// 0 ok, 2 confirmation needed, 3 wider access needed, 6 blocked/forbidden/moved.
async function runProjectWorkVerb(
  sub: 'work' | 'view' | 'copy-page' | 'update-from-team',
  rest: string[],
  flags: Record<string, any>,
  base: string,
  workspaceHeaders: Record<string, string>,
): Promise<number> {
  const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
  const [id, ...more] = positional;
  const usage: Record<typeof sub, string> = {
    work: 'od project work <id> [--json]',
    view: 'od project view <id> <team|@<user>[/<slug>]|<slug>> [--path <file>] [--json]',
    'copy-page': 'od project copy-page <id> --from <team|@<user>[/<slug>]> <path...> [--yes] [--json]',
    'update-from-team': 'od project update-from-team <id> [--json]',
  };
  if (!id) { console.error(`Usage: ${usage[sub]}`); return 2; }
  const headers = { ...workspaceHeaders, accept: 'application/json' };
  const emitJson = (data: unknown) => process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  const fail = async (resp: Response): Promise<number> => {
    let body: any = {};
    try { body = await resp.json(); } catch { body = {}; }
    const code = body?.error?.code ?? `HTTP_${resp.status}`;
    const message = body?.error?.message ?? `HTTP ${resp.status}`;
    if (flags.json) emitJson({ error: { code, message, ...(body?.error?.details ? { details: body.error.details } : {}) } });
    else console.error(`${message} (${code})`);
    if (resp.status === 428) return 3;
    if (resp.status === 409 || resp.status === 403) return 6;
    if (resp.status === 404) return code === 'PROJECT_NOT_FOUND' ? RECOVERABLE_EXIT_CODES['project-not-found'] : 6;
    return 1;
  };
  if (sub === 'work') {
    const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/work`, { headers, cache: 'no-store' });
    if (!resp.ok) return fail(resp);
    const data = (await resp.json()) as ProjectWorkResponse;
    if (flags.json) { emitJson(data); return 0; }
    console.log(formatWork(data));
    return 0;
  }
  if (sub === 'update-from-team') {
    // F14e §4.3: same route as the banner's "Update from team". No CAS: the CLI saw nothing to pin.
    const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/work/update`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' });
    if (!resp.ok) {
      let body: any = {};
      try { body = await resp.clone().json(); } catch { body = {}; }
      const code = body?.error?.code;
      if (!flags.json && code === 'WORK_UPDATE_HAS_CLASHES') {
        const clashes: string[] = Array.isArray(body?.error?.details?.clashes) ? body.error.details.clashes : [];
        console.error(`Some pages changed on both your work and the team version: ${clashes.join(', ')}`);
        console.error(`Run: od project resolve ${id} status`);
        return 6;
      }
      if (!flags.json && code === 'WORK_LINE_BUSY' && body?.error?.details?.reason === 'unsaved') {
        const paths: string[] = Array.isArray(body?.error?.details?.paths) ? body.error.details.paths : [];
        console.error(`Save or discard your unsaved edits first: ${paths.join(', ')}`);
        return 6;
      }
      return fail(resp);
    }
    const result = (await resp.json()) as WorkUpdateResult;
    if (flags.json) { emitJson(result); return 0; }
    if (result.kind === 'up_to_date') { console.log('Your work already has everything from the team version.'); return 0; }
    const n = result.behindBefore;
    const brought = `${n} team version${n === 1 ? '' : 's'}`;
    console.log(result.kind === 'fast_forwarded' ? `Your work now matches the team version (${brought} brought in).` : `Your work now includes ${brought}; your own changes are kept.`);
    if (!result.pushed) console.log('Your updated work will be saved to the team space with your next change.');
    return 0;
  }
  if (sub === 'view') {
    const spec = more[0];
    if (!spec) { console.error(`Usage: ${usage.view}`); return 2; }
    const resolved = await resolveWorkLine(base, headers, id, spec);
    if (!resolved.ok) return resolved.exitCode;
    const { line } = resolved;
    if (!line.head) { console.error(`${workLineName(line)} has no versions yet.`); return 6; }
    const file = flags.path ? String(flags.path) : (line.head.files.pages[0] ?? 'index.html');
    const rawUrl = `${base}/api/projects/${encodeURIComponent(id)}/history/${encodeURIComponent(line.head.versionId)}/raw/${file.split('/').map(encodeURIComponent).join('/')}`;
    if (flags.json) { emitJson({ line, rawUrl, head: line.head }); return 0; }
    console.log(`${formatWorkLine(line)} (read-only)`);
    console.log(rawUrl);
    return 0;
  }
  // copy-page
  const from = flags.from ? String(flags.from) : '';
  const paths = more;
  if (!from || paths.length === 0) { console.error(`Usage: ${usage['copy-page']}`); return 2; }
  const resolved = await resolveWorkLine(base, headers, id, from);
  if (!resolved.ok) return resolved.exitCode;
  const { line, work } = resolved;
  const expectedOwnHead = work.mine.find((l) => l.isCurrent)?.head?.versionId;
  const post = (body: unknown) => fetch(`${base}/api/projects/${encodeURIComponent(id)}/work/copy-page`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const body: Record<string, unknown> = { fromRef: line.ref, paths, ...(expectedOwnHead ? { expectedOwnHead } : {}), ...(flags.yes ? { acknowledgePresence: true } : {}) };
  const resp = await post(body);
  if (!resp.ok) return fail(resp);
  const result = (await resp.json()) as CopyPagesResult;
  if ('needsAcknowledgement' in result && result.needsAcknowledgement) {
    // Confirmation needed: say who is working there and exit 2 (never asked on a non-TTY).
    if (flags.json) { emitJson({ confirmed: false, ...result }); return 2; }
    const who = result.presence.map((p) => p.displayName).join(', ');
    console.log(`${who} ${result.presence.length === 1 ? 'is' : 'are'} still working on ${workLineName(line)}. The pages you copy are the state right now; later changes won't follow.`);
    console.log('Re-run with --yes to copy anyway.');
    return 2;
  }
  if (flags.json) { emitJson(result); return 0; }
  const n = result.copied.length;
  console.log(`${n} page${n === 1 ? '' : 's'} copied from ${workLineName(line)} to your work.`);
  for (const s of result.skipped) console.log(`  skipped ${s.path} (${s.reason === 'identical' ? 'already the same' : s.reason === 'missing' ? 'not on that line' : s.reason === 'reserved' ? 'not a page' : 'too large'})`);
  return 0;
}

/** Human line for `od project review status` — team-work vocabulary, no id or ref. */
function formatOwnReviewStatus(s: OwnReviewStatusSummary): string {
  switch (s.status) {
    case 'in-review': return `Your work is in review · ${s.approvals ?? 0} of ${s.required ?? 0} approvals · ${s.reviewPath}`;
    case 'approved': return `Your work is approved and ready to publish · ${s.reviewPath}`;
    case 'changes-requested': return `A teammate asked for changes to your work · ${s.reviewPath}`;
    case 'published': return `Your work is now the team version · ${s.reviewPath}`;
    default: return 'Your work is not in review.';
  }
}

// F14f §7 — `od project review list|show`, `approve|unapprove|request-changes|merge`.
// Same `/reviews*` routes the review page uses; `--json` prints route bodies
// verbatim; human output passes H9 (never a version id or a ref). Exit codes:
// 0 ok, 2 confirmation needed, 3 wider access needed, 6 on 403/404/409.
async function runProjectReviewVerb(
  sub: 'review' | 'approve' | 'unapprove' | 'request-changes' | 'merge',
  rest: string[],
  flags: Record<string, any>,
  base: string,
  workspaceHeaders: Record<string, string>,
): Promise<number> {
  const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
  const usage: Record<string, string> = {
    review: 'od project review list <id> [--json] | od project review show <id> <iid> [--json] | od project review status <id> [--json]',
    approve: 'od project approve <id> <iid> [--expect-head <versionId>] [--json]',
    unapprove: 'od project unapprove <id> <iid> [--json]',
    'request-changes': 'od project request-changes <id> <iid> --note-file <path|-> [--json]',
    merge: 'od project merge <id> <iid> [--yes --expect-head <versionId>] [--json]',
  };
  const headers = { ...workspaceHeaders, accept: 'application/json' };
  const emitJson = (data: unknown) => process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  const fail = async (resp: Response): Promise<number> => {
    let body: any = {};
    try { body = await resp.json(); } catch { body = {}; }
    const code = body?.error?.code ?? `HTTP_${resp.status}`;
    const message = body?.error?.message ?? `HTTP ${resp.status}`;
    if (flags.json) emitJson({ error: { code, message, ...(body?.error?.details ? { details: body.error.details } : {}) } });
    else {
      const gl = body?.error?.details?.gitlabMessage;
      if (code === 'REVIEW_SELF_APPROVAL') console.error('Someone else needs to approve your work.');
      else if (gl) console.error(`GitLab did not allow this: ${gl}`);
      else console.error(`${message} (${code})`);
      if (code === 'GITLAB_MERGE_BLOCKED' && Array.isArray(body?.error?.details?.paths)) console.error(`Changed on both sides: ${body.error.details.paths.join(', ')}`);
    }
    if (resp.status === 428) return 3;
    if (resp.status === 409 || resp.status === 403 || resp.status === 501) return 6;
    if (resp.status === 404) return code === 'PROJECT_NOT_FOUND' ? RECOVERABLE_EXIT_CODES['project-not-found'] : 6;
    return 1;
  };
  const getJson = async (id: string, path: string) => fetch(`${base}/api/projects/${encodeURIComponent(id)}${path}`, { headers, cache: 'no-store' });
  const post = (id: string, path: string, body: unknown) => fetch(`${base}/api/projects/${encodeURIComponent(id)}${path}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const iidOf = (raw: string | undefined): number | null => (raw && /^\d{1,9}$/u.test(raw) ? Number(raw) : null);

  if (sub === 'review') {
    const [verb, id, iidRaw] = positional;
    if (verb === 'list' && id) {
      const resp = await getJson(id, '/reviews');
      if (!resp.ok) return fail(resp);
      const data = await resp.json();
      if (flags.json) { emitJson(data); return 0; }
      console.log(formatReviewList(data));
      return 0;
    }
    // The work bar's review pill: the requester's own review, from the same `/work` route the pill reads.
    if (verb === 'status' && id) {
      const resp = await getJson(id, '/work');
      if (!resp.ok) return fail(resp);
      const summary = ownReviewStatus(id, await resp.json());
      if (flags.json) { emitJson(summary); return 0; }
      console.log(formatOwnReviewStatus(summary));
      return 0;
    }
    if (verb === 'show' && id && iidOf(iidRaw) !== null) {
      const resp = await getJson(id, `/reviews/${iidOf(iidRaw)}`);
      if (!resp.ok) return fail(resp);
      const data = await resp.json();
      if (flags.json) { emitJson(data); return 0; }
      console.log(formatReview(data));
      return 0;
    }
    console.error(`Usage: ${usage.review}`);
    return 2;
  }
  const [id, iidRaw] = positional;
  const iid = iidOf(iidRaw);
  if (!id || iid === null) { console.error(`Usage: ${usage[sub]}`); return 2; }
  // P1: the version the user reviewed (`lineHead` of `od project review show <id> <iid> --json`).
  const expectHead = flags['expect-head'] === undefined ? null : String(flags['expect-head']);
  if (expectHead !== null && !/^[0-9a-f]{40}$/u.test(expectHead)) { console.error(`--expect-head must be a version id. Usage: ${usage[sub]}`); return 2; }
  if (sub === 'approve' || sub === 'unapprove') {
    const resp = await post(id, `/reviews/${iid}/${sub}`, sub === 'approve' && expectHead ? { expectedLineHead: expectHead } : {});
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    console.log(formatReviewActionResult(sub, data));
    return 0;
  }
  if (sub === 'request-changes') {
    if (!flags['note-file']) { console.error(`Usage: ${usage['request-changes']}`); return 2; }
    const note = readCliKeyFile(String(flags['note-file']));
    if (!note.trim()) { console.error('The note is empty.'); return 2; }
    const resp = await post(id, `/reviews/${iid}/request-changes`, { note });
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    console.log(formatReviewActionResult(sub, data));
    return 0;
  }
  // merge: GET first; the plan needs --yes on a non-TTY; expectedLineHead comes from the GET.
  const current = await getJson(id, `/reviews/${iid}`);
  if (!current.ok) return fail(current);
  const review = await current.json();
  if (!flags.yes) {
    if (flags.json) { emitJson({ confirmed: false, review }); return 2; }
    console.log(formatReviewMergePlan(review));
    return 2;
  }
  // P1: a script must name the version it reviewed — never merge whatever the GET above saw.
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) || process.env.OD_CLI_ASSUME_TTY === '1';
  if (!expectHead && !interactive) {
    console.error(`Name the version you reviewed with --expect-head <versionId> (lineHead from \`od project review show ${id} ${iid} --json\`). Usage: ${usage.merge}`);
    return 2;
  }
  const resp = await post(id, `/reviews/${iid}/merge`, { expectedLineHead: expectHead ?? review.lineHead });
  if (!resp.ok) return fail(resp);
  const data = await resp.json();
  if (flags.json) { emitJson(data); return 0; }
  console.log(formatReviewActionResult('merge', data));
  return 0;
}

// F14g §9 — `od project resolve <id> status|pick|accept|discard`. Same
// `/api/projects/:id/resolve*` routes the ClashResolver uses; `--json` prints
// the contract DTOs verbatim; human output never prints an id. Exit codes:
// 0 ok, 2 usage / confirmation needed, 3 wider access or clashes still need a
// choice, 6 blocked/forbidden/moved.
/** One y/N line from stdin; anything but `y`/`yes` (case-insensitive) is a no. */
async function confirmOnTty(prompt: string): Promise<boolean> {
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.once('close', () => resolve(''));
      rl.question(prompt, (line) => resolve(line));
    });
    return /^y(?:es)?$/iu.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function runProjectResolveVerb(
  rest: string[],
  flags: Record<string, any>,
  base: string,
  workspaceHeaders: Record<string, string>,
): Promise<number> {
  const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
  const [id, verb, ...more] = positional;
  const usage = 'od project resolve <id> status [--json] [--watch] | pick <path> mine|theirs|regenerate [--note-file <p|->] [--wait] [--json] | accept [--yes --expect-head <versionId>] [--json] | discard [--json]';
  if (!id || !verb || !['status', 'pick', 'accept', 'discard'].includes(verb)) { console.error(`Usage: ${usage}`); return 2; }
  const headers = { ...workspaceHeaders, accept: 'application/json' };
  const emitJson = (data: unknown) => process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  const url = (suffix = '') => `${base}/api/projects/${encodeURIComponent(id)}/resolve${suffix}`;
  const fail = async (resp: Response): Promise<number> => {
    let body: any = {};
    try { body = await resp.json(); } catch { body = {}; }
    const code = body?.error?.code ?? `HTTP_${resp.status}`;
    const message = body?.error?.message ?? `HTTP ${resp.status}`;
    if (flags.json) emitJson({ error: { code, message, ...(body?.error?.details ? { details: body.error.details } : {}) } });
    else {
      if (code === 'RESOLVE_INCOMPLETE' && Array.isArray(body?.error?.details?.unresolved)) console.error(`These still need a choice: ${body.error.details.unresolved.join(', ')}`);
      else if (code === 'RESOLVE_UNSAVED_EDITS' && Array.isArray(body?.error?.details?.paths)) console.error(`Save or discard your unsaved edits to ${body.error.details.paths.join(', ')} first.`);
      else if (code === 'GITLAB_CONFLICTS_GIT_TOO_OLD') console.error('Combining with the team version needs a newer setup on the server; ask your admin.');
      else if (code === 'RESOLVE_NO_CLASHES') console.error('Your work combines cleanly with the team version. Publish it.');
      else if (code === 'RESOLVE_NO_SESSION') console.error(publicCliHelp('No clashes are being resolved on your work. Run `od project publish` to check.'));
      else console.error(`${message} (${code})`);
    }
    if (code === 'RESOLVE_INCOMPLETE') return 3;
    if (resp.status === 428) return 3;
    if (resp.status === 409 || resp.status === 403 || resp.status === 501) return 6;
    if (resp.status === 404) return code === 'PROJECT_NOT_FOUND' ? RECOVERABLE_EXIT_CODES['project-not-found'] : 6;
    return 1;
  };
  const send = (method: string, suffix: string, body?: unknown) => fetch(url(suffix), { method, headers: { ...headers, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), cache: 'no-store' });
  /** GET the live session, or open one (POST) when none exists yet. */
  const current = async (): Promise<Response> => {
    const got = await fetch(url(), { headers, cache: 'no-store' });
    if (got.status !== 404) return got;
    let body: any = {};
    try { body = await got.clone().json(); } catch { body = {}; }
    if (body?.error?.code !== 'RESOLVE_NO_SESSION') return got;
    return send('POST', '', {});
  };
  if (verb === 'status') {
    for (;;) {
      const resp = await current();
      if (!resp.ok) return fail(resp);
      const session = (await resp.json()) as ResolutionSession;
      if (flags.json) emitJson(session);
      else console.log(formatResolveStatus(session));
      if (!flags.watch || session.state !== 'combining') return 0;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  if (verb === 'discard') {
    const resp = await send('DELETE', '');
    if (!resp.ok) return fail(resp);
    if (flags.json) emitJson({ discarded: true });
    else console.log('Stopped resolving. Your work stays as it is.');
    return 0;
  }
  if (verb === 'pick') {
    const [file, choice] = more;
    if (!file || !choice || !['mine', 'theirs', 'regenerate'].includes(choice)) { console.error(`Usage: ${usage}`); return 2; }
    // Make sure a session exists first (opens one when the user came straight here).
    const opened = await current();
    if (!opened.ok) return fail(opened);
    if (choice === 'regenerate') {
      const note = flags['note-file'] ? readCliKeyFile(String(flags['note-file'])) : undefined;
      const resp = await send('POST', '/combine', { path: file, ...(note && note.trim() ? { note } : {}) });
      if (!resp.ok) return fail(resp);
      const started = (await resp.json()) as ResolveCombineResponse;
      if (!flags.wait) {
        if (flags.json) emitJson(started);
        else console.log(`The agent is redoing ${file} on top of the team version. Run: od project resolve ${id} status --watch`);
        return 0;
      }
      for (;;) {
        await new Promise((r) => setTimeout(r, 2000));
        const got = await fetch(url(), { headers, cache: 'no-store' });
        if (!got.ok) return fail(got);
        const session = (await got.json()) as ResolutionSession;
        const pick = session.picks[file];
        if (pick && pick.choice !== 'combining') {
          if (flags.json) emitJson(session);
          else console.log(formatResolveStatus(session));
          return pick.choice === 'combined' ? 0 : 3;
        }
      }
    }
    const resp = await send('PUT', '/picks', { path: file, choice });
    if (!resp.ok) return fail(resp);
    const session = (await resp.json()) as ResolutionSession;
    if (flags.json) emitJson(session);
    else console.log(formatResolveStatus(session));
    return 0;
  }
  // accept: GET first; the plan needs --yes on a non-TTY; both expected heads come from the GET.
  const got = await current();
  if (!got.ok) return fail(got);
  const session = (await got.json()) as ResolutionSession;
  if (session.pending > 0 || session.state !== 'ready') {
    const unresolved = session.clashes.filter((c) => { const p = session.picks[c.path]; return !p || !['mine', 'theirs', 'combined'].includes(p.choice); }).map((c) => c.path);
    if (flags.json) emitJson({ error: { code: 'RESOLVE_INCOMPLETE', message: 'choose what to keep for every clash first', details: { unresolved } } });
    else { console.error(formatResolveStatus(session)); console.error(`These still need a choice: ${unresolved.join(', ')}`); }
    return 3;
  }
  if (!flags.yes) {
    if (flags.json) { emitJson({ confirmed: false, session }); return 2; }
    // Item 17 (mirrors `od project restore`): on a TTY, print the plan and ask; a non-TTY
    // is never asked — it prints the plan and exits 2 so scripts must pass --yes.
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) || process.env.OD_CLI_ASSUME_TTY === '1';
    if (!interactive) { console.log(formatResolveAcceptPlan(session)); return 2; }
    console.log(formatResolveAcceptPlan(session, { interactive: true }));
    if (!(await confirmOnTty('Accept resolution? [y/N] '))) { console.log('Nothing changed.'); return 2; }
  }
  // P1: on a non-TTY, `--yes` must name the version of your work the plan was made for
  // (`ownHead` of `od project resolve <id> status --json`); it is sent as the expected head.
  const expectHead = flags['expect-head'] === undefined ? null : String(flags['expect-head']);
  if (expectHead !== null && !/^[0-9a-f]{40}$/u.test(expectHead)) { console.error(`--expect-head must be a version id. Usage: ${usage}`); return 2; }
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) || process.env.OD_CLI_ASSUME_TTY === '1';
  if (flags.yes && !expectHead && !interactive) {
    console.error(`Name the version of your work you checked with --expect-head <versionId> (ownHead from \`od project resolve ${id} status --json\`). Usage: ${usage}`);
    return 2;
  }
  const resp = await send('POST', '/accept', { expectedOwnHead: expectHead ?? session.ownHead, expectedTeamHead: session.teamHead });
  if (!resp.ok) return fail(resp);
  const result = (await resp.json()) as ResolveAcceptResult;
  if (flags.json) emitJson(result);
  else console.log(formatResolveAcceptResult(result));
  return 0;
}

// F13e §10 — `od project history|show|restore|compare`. Same `/history*`
// routes the web uses; human output never prints git vocabulary. History rows
// end with the version id `show|compare|restore` take.
async function runProjectHistoryVerb(
  sub: 'history' | 'show' | 'restore' | 'compare',
  rest: string[],
  flags: Record<string, any>,
  base: string,
  workspaceHeaders: Record<string, string>,
): Promise<number> {
  const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
  const headers = { ...workspaceHeaders, accept: 'application/json' };
  const get = (url: string) => fetch(url, { headers });
  const emitJson = (data: unknown) => process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  const fail = async (resp: Response) => { await structuredHttpFailure(resp, 'project-not-found'); return 1; };
  if (sub === 'history') {
    if (positional[0] === 'enable') {
      const id = positional[1];
      if (!id) { console.error(publicCliHelp('Usage: od project history enable <id>')); return 2; }
      const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/history/settings`, {
        method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }),
      });
      if (!resp.ok) return fail(resp);
      const data = await resp.json();
      if (flags.json) emitJson(data); else console.log('Version history is now on for this folder.');
      return 0;
    }
    const id = positional[0];
    if (!id) { console.error(publicCliHelp('Usage: od project history <id> [--path <file>] [--limit <n>] [--cursor <versionId>] [--json]')); return 2; }
    const params = new URLSearchParams();
    if (flags.limit) params.set('limit', String(flags.limit));
    if (flags.cursor) params.set('cursor', String(flags.cursor));
    // F14e §7: `--line` names another work line by its human form; the ref is resolved through /work and never printed.
    let lineName: string | null = null;
    if (flags.line) {
      const resolved = await resolveWorkLine(base, headers, id, String(flags.line));
      if (!resolved.ok) return resolved.exitCode;
      params.set('ref', resolved.line.ref);
      lineName = workLineName(resolved.line);
    }
    const url = flags.path
      ? `${base}/api/projects/${encodeURIComponent(id)}/files/${String(flags.path).split('/').map(encodeURIComponent).join('/')}/history${params.size ? `?${params}` : ''}`
      : `${base}/api/projects/${encodeURIComponent(id)}/history${params.size ? `?${params}` : ''}`;
    const resp = await get(url);
    if (!resp.ok) return fail(resp);
    const data = await resp.json();
    if (flags.json) { emitJson(data); return 0; }
    if (flags.path) {
      const versions = (data.versions ?? []) as Array<ProjectVersionSummary & { change: string }>;
      if (lineName) console.log(`History of ${flags.path} · ${lineName} (read-only)`);
      if (versions.length === 0) console.log(`No versions of ${flags.path} yet.`);
      for (const v of versions) console.log(`${formatVersionRow(v)}  (${v.change})`);
      return 0;
    }
    console.log(formatHistory(data as ProjectHistoryResponse, Date.now(), lineName ? { line: lineName } : {}));
    return 0;
  }
  if (sub === 'show') {
    const [id, versionId] = positional;
    if (!id || !versionId) { console.error(publicCliHelp('Usage: od project show <id> <versionId> [--files | --path <file> [--out <path|->]] [--json]')); return 2; }
    if (flags.files) {
      // F14e §5: every file of that version — what a read-only view of another work line lists.
      const resp = await get(`${base}/api/projects/${encodeURIComponent(id)}/history/${encodeURIComponent(versionId)}/files`);
      if (!resp.ok) return fail(resp);
      const data = await resp.json() as ProjectVersionFilesResponse;
      if (flags.json) emitJson(data); else for (const f of data.files) console.log(f.name);
      return 0;
    }
    if (flags.path) {
      const resp = await get(`${base}/api/projects/${encodeURIComponent(id)}/history/${encodeURIComponent(versionId)}/file?path=${encodeURIComponent(String(flags.path))}`);
      if (!resp.ok) return fail(resp);
      const bytes = Buffer.from(await resp.arrayBuffer());
      if (flags.out && flags.out !== '-') {
        await (await import('node:fs/promises')).writeFile(String(flags.out), bytes);
        if (!flags.json) console.log(`Saved ${flags.path} as it was to ${flags.out}`);
        else emitJson({ path: flags.path, out: flags.out, size: bytes.byteLength });
        return 0;
      }
      process.stdout.write(bytes);
      return 0;
    }
    const resp = await get(`${base}/api/projects/${encodeURIComponent(id)}/history/${encodeURIComponent(versionId)}`);
    if (!resp.ok) return fail(resp);
    const data = await resp.json() as ProjectVersionDetail;
    if (flags.json) { emitJson(data); return 0; }
    console.log(formatVersionRow(data.version));
    if (data.prompt) console.log(`\n${data.prompt}\n`);
    for (const line of formatVersionFiles(data.files)) console.log(line);
    return 0;
  }
  if (sub === 'compare') {
    const [id, from, to] = positional;
    if (!id || !from || !to) { console.error(publicCliHelp('Usage: od project compare <id> <from|working> <to|working> [--json]')); return 2; }
    const resp = await get(`${base}/api/projects/${encodeURIComponent(id)}/history/compare?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    if (!resp.ok) return fail(resp);
    const data = await resp.json() as ProjectHistoryCompareResponse;
    if (flags.json) emitJson(data); else console.log(formatCompare(data));
    return 0;
  }
  // restore
  const [id, versionId] = positional;
  if (!id || !versionId) { console.error(publicCliHelp('Usage: od project restore <id> <versionId> [--path <file>] [--expect-current <versionId>] [--yes] [--json]')); return 2; }
  if (!flags.yes) {
    // Plan only: what would change, then exit 2 (non-TTY is never asked).
    const detailResp = await get(`${base}/api/projects/${encodeURIComponent(id)}/history/${encodeURIComponent(versionId)}`);
    if (!detailResp.ok) return fail(detailResp);
    const detail = await detailResp.json() as ProjectVersionDetail;
    const planResp = await get(`${base}/api/projects/${encodeURIComponent(id)}/history/compare?from=${encodeURIComponent(versionId)}&to=working`);
    if (!planResp.ok) return fail(planResp);
    const plan = await planResp.json() as ProjectHistoryCompareResponse;
    const files = flags.path ? plan.files.filter((f) => f.path === flags.path || f.from === flags.path) : plan.files;
    if (flags.json) emitJson({ confirmed: false, plan: { target: detail.version, files } });
    else console.log(flags.path ? `Restore ${flags.path} to ${formatVersionRow(detail.version)}?\nRe-run with --yes to confirm.` : formatRestorePlan(files, detail.version));
    return 2;
  }
  const body: Record<string, unknown> = {};
  if (flags.path) body.path = String(flags.path);
  if (flags['expect-current']) body.expectedCurrentVersionId = String(flags['expect-current']);
  const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/history/${encodeURIComponent(versionId)}/restore`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!resp.ok) return fail(resp);
  const data = await resp.json() as RestoreProjectVersionResponse;
  if (flags.json) { emitJson(data); return 0; }
  console.log(flags.path
    ? 'Page restored. Your earlier version is still in history.'
    : `Project restored (${data.restoredFiles.length} file(s) written). Everything you had is still in history.`);
  if (data.incomplete?.length) console.log(`Could not restore: ${data.incomplete.join(', ')}`);
  return 0;
}

async function runProjectFlow(args) {
  const [action, ...rest] = args;
  if (!action || action === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od project flow status --project <id> [--observe] [--entry <file>] [--html <out.html>] [--json]
      Read page/state/viewport nodes, relations (kind, provenance, count) and capture
      freshness. Exits 3 for non-fresh nodes. --observe first click-probes pages whose
      stored observation is stale; --entry pins the entry page first; --html also
      writes the legacy static Flow reader to <out.html>.
  od project flow sync --project <id> [--id <stable-node-id>] [--force]
                       [--expected-revision <opaque-revision>] [--json]
      Capture the selected node, or all non-fresh nodes, through the authorized preview.
  od project flow observe --project <id> [--file <a.html,b.html>] [--force]
                          [--max-elements <n>] [--time-budget-ms <ms>] [--json]
      Click body controls without an href in a headless browser and record the page
      changes and state switches they cause. Exits 1 when a page could not be observed.
  od project flow entry --project <id> (--file <page.html> | --auto) [--json]
      Pin the entry page used to rank relations, or return to automatic.
  od project flow layout --project <id> --request-file <path|-> [--json]
      Save {expectedRevision, positions} using the independent layout CAS revision.
  od project flow edge --project <id> --request-file <path|-> [--json]
      Record a manual or observed navigation using file/state/viewport tuples.
  od project flow edit-edge --project <id> --request-file <path|-> [--json]
      Apply {action: hide|show|merge|unmerge|update|delete, edgeId, into?, kind?, label?}.`));
    process.exitCode = !action ? 2 : 0;
    return;
  }
  let flags;
  try { flags = parseFlags(rest, { string: FLOW_STRING_FLAGS, boolean: FLOW_BOOLEAN_FLAGS }); }
  catch (error) { console.error(error.message); process.exitCode = 2; return; }
  const id = flags.project || process.env.OD_PROJECT_ID;
  if (!id || !['status', 'sync', 'layout', 'edge', 'edit-edge', 'observe', 'entry'].includes(action)) {
    console.error(!id ? '--project <id> is required' : 'unknown project flow action'); process.exitCode = 2; return;
  }
  if (action === 'entry' && !flags.file === !flags.auto) { console.error('entry needs exactly one of --file <page.html> or --auto'); process.exitCode = 2; return; }
  const integer = name => flags[name] === undefined ? undefined : Number(flags[name]);
  if (['max-elements', 'time-budget-ms'].some(name => flags[name] !== undefined && !Number.isSafeInteger(integer(name)))) { console.error('--max-elements and --time-budget-ms take integers'); process.exitCode = 2; return; }
  const base = await cliDaemonBaseUrl(flags), endpoint = `/api/projects/${encodeURIComponent(id)}/flow`;
  const headers = { ...(process.env.OD_TOOL_TOKEN ? { authorization: `Bearer ${process.env.OD_TOOL_TOKEN}` } : {}), ...(workspaceHeadersFromExplicitFlags(flags) ?? {}) };
  let body;
  if (action === 'layout' || action === 'edge' || action === 'edit-edge') {
    if (!flags['request-file']) { console.error('--request-file <path|-> is required'); process.exitCode = 2; return; }
    try { body = JSON.parse(await readFileFlagOrStdin(flags['request-file'])); }
    catch { console.error('request file must contain valid JSON'); process.exitCode = 2; return; }
  }
  const call = async (method, path, payload) => {
    let response;
    try { response = await fetch(base + endpoint + path, {
      method, headers: { ...headers, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    }); }
    catch (error) { surfaceFetchError(error, base); process.exitCode = 3; return null; }
    if (!response.ok) { await structuredHttpFailure(response, 'project-flow-failed'); return null; }
    return response.json();
  };
  const observeBody = () => ({ ...(flags.file ? { files: String(flags.file).split(',').map(file => file.trim()).filter(Boolean) } : {}), ...(flags.force ? { force: true } : {}),
    ...(flags['max-elements'] !== undefined ? { maxElementsPerPage: integer('max-elements') } : {}), ...(flags['time-budget-ms'] !== undefined ? { timeBudgetMs: integer('time-budget-ms') } : {}) });
  let data;
  if (action === 'status') {
    if (flags.entry && !(await call('PUT', '/entry', { file: flags.entry }))) return;
    if (flags.observe) { data = await call('POST', '/observe', observeBody()); if (!data) return; }
    data = await call('GET', '');
    if (!data) return;
    if (flags.html) {
      const viewer = await call('GET', `/viewer?${new URLSearchParams({ expectedRevision: data.revision })}`);
      if (!viewer) return;
      writeFileSync(flags.html, viewer.html);
    }
  } else if (action === 'sync') data = await call('POST', '/sync', { ...(flags.id ? { ids: [flags.id] } : {}), ...(flags.force ? { force: true } : {}), ...(flags['expected-revision'] ? { expectedRevision: flags['expected-revision'] } : {}) });
  else if (action === 'observe') data = await call('POST', '/observe', observeBody());
  else if (action === 'entry') data = await call('PUT', '/entry', { file: flags.auto ? null : flags.file });
  else if (action === 'layout') data = await call('PUT', '/layout', body);
  else if (action === 'edge') data = await call('POST', '/edges', body);
  else data = await call('PATCH', '/edges', body);
  if (!data) return;
  if (flags.json || action === 'layout') process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  else {
    const titles = new Map(data.nodes.map(node => [node.id, `${node.file}${node.state ? `?od-state=${node.state}` : ''}`]));
    for (const node of data.nodes) console.log(`${node.capture.status.padEnd(8)}\t${node.id}\t${node.title}`);
    for (const edge of data.edges ?? []) {
      if (edge.mergedInto) continue;
      console.log(`${edge.kind.padEnd(8)}\t${edge.provenance.padEnd(8)}\t×${edge.count}\t${titles.get(edge.from) ?? edge.from} -> ${edge.to ? titles.get(edge.to) ?? edge.to : edge.externalUrl}\t${edge.label}${edge.hidden ? '\t(hidden)' : ''}`);
    }
    if (data.entry) console.log(`[flow] entry ${data.entry.file} (${data.entry.source})`);
    if (action === 'sync') console.log(`[flow] rendered ${data.captured.length}, failed ${data.failed.length}`);
    if (action === 'observe' || flags.observe) console.log(`[flow] observation ${data.observation?.status ?? 'none'}`);
  }
  if (action === 'status' && data.nodes.some(node => node.capture.status !== 'fresh')) process.exitCode = 3;
  if (action === 'sync' && data.failed.length > 0) process.exitCode = 1;
  if (action === 'observe' && data.skipped.some(item => item.code !== 'OBSERVE_PARTIAL')) process.exitCode = 1;
}

/**
 * `od page components <projectId> <file> [--json] [--dev]` — which design-system
 * components a page uses (mirrors the viewer's "components on this page").
 * `od page annotate <projectId> <file> [--json]` — backfill
 * `data-od-component` on the page from the project's design system.
 */
async function runPage(args: string[]): Promise<number> {
  const usage = `Usage:
  od page components <projectId> <file> [--json] [--dev]
                    List the design-system components used on a page: library,
                    component, how many times, preview page and docs link.
                    --dev adds the code element name and the <lib>/<name> id.
  od page annotate <projectId> <file> [--json] [--dev]
                    Recognize the page's component instances from the project's
                    design system and mark them in the file.
  od page create <projectId> --template <templateId> (--prompt-file <path|-> | --message <text>)
                 [--design-system <dsId>] [--agent <id>] [--model <id>] [--follow] [--json]
                    Start a page from one of the design system's template pages
                    (see od ds templates): the brief is generated on the
                    template's skeleton and the page records which template
                    it is based on. Starts a run; --follow streams its events.
  od page based-on <projectId> <file> [--json]
                    Which template page this page was started from.
  od page expand <projectId> <file> [--axis <axisId>=<value>,<value>]… [--max <n>] [--plan] [--json]
                    Without --axis: list the states and controls this page can
                    be expanded on. With --axis: the grid of states those values
                    make (groups or a sampling suggestion when there are more
                    than the limit). Exit 3 when the combination is too large.
  od page expand <projectId> <file> --axis … --generate [--states <name,name>] [--copy] [--agent <id>] [--model <id>] [--follow] [--json]
                    Ask the agent to build the states the page cannot switch
                    itself (those marked "needs the agent", or the ones named
                    with --states — by label or id), at most 8 per run. --copy writes each state
                    as its own copy under <page>.variants/ instead of editing
                    the page (the only form an imported folder allows).
  od page variants <projectId> <file> [--json]
                    The page's named states and how each one got there, with
                    how far they cover the requirement spec's states.
  od page snapshot <projectId> <file> --state <s> --spec-state <id> [--viewport WxH] [--json]
                    Screenshot a page state into the requirement spec: the spec
                    state gets the page state as its picture and mapping.
                    --spec-state may be omitted when the spec already maps it.

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --workspace <id>     Exact Workspace for bound project requests.
  --workspace-member <id>
                       Exact caller membership for bound project requests.
  --json               Emit raw JSON.`;
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(usage);
    return args.length === 0 ? 2 : 0;
  }
  const sub = args[0];
  const rest = args.slice(1);
  if (sub !== 'components' && sub !== 'annotate' && sub !== 'create' && sub !== 'based-on' && sub !== 'expand' && sub !== 'variants' && sub !== 'snapshot') {
    console.error(`Unknown page subcommand: ${sub}\n${usage}`);
    return 2;
  }
  const flags = parseFlags(rest, { string: PAGE_STRING_FLAGS, boolean: PAGE_BOOLEAN_FLAGS });
  const positional = positionalArgs(rest, PAGE_STRING_FLAGS);
  const projectId = positional[0];
  const file = positional[1];
  const base = (await projectDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};
  const headers = { ...workspaceHeaders, accept: 'application/json' };
  if (sub === 'create') {
    // H3 — `od page create` mirrors the composer's "Start from a template
    // page…" entry: the same POST /api/runs the web sends, with `designTemplate`.
    const templateId = typeof flags.template === 'string' ? flags.template.trim() : '';
    if (!projectId || !templateId) {
      console.error('Usage: od page create <projectId> --template <templateId> (--prompt-file <path|-> | --message <text>) [--json]');
      return 2;
    }
    const message = await readRunMessageFromFlags(flags);
    if (!message) {
      console.error('A brief is required: --prompt-file <path|-> or --message <text>.');
      return 2;
    }
    const body: Record<string, unknown> = {
      projectId,
      message,
      designTemplate: {
        templateId,
        ...(typeof flags['design-system'] === 'string' && flags['design-system'] ? { designSystemId: flags['design-system'] } : {}),
      },
    };
    if (typeof flags['design-system'] === 'string' && flags['design-system']) body.designSystemId = flags['design-system'];
    if (typeof flags.agent === 'string' && flags.agent) body.agentId = flags.agent;
    if (typeof flags.model === 'string' && flags.model) body.model = flags.model;
    if (typeof flags.conversation === 'string' && flags.conversation) body.conversationId = flags.conversation;
    const resp = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...workspaceHeaders },
      body: JSON.stringify(body),
      redirect: 'error',
    });
    const data: any = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const message = typeof data?.error?.message === 'string' ? data.error.message : `HTTP ${resp.status}`;
      if (flags.json) process.stdout.write(JSON.stringify({ error: data?.error ?? { code: `HTTP_${resp.status}`, message } }, null, 2) + '\n');
      else console.error(`Could not start the page: ${message}`);
      return 1;
    }
    if (flags.json && !flags.follow) {
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      return 0;
    }
    console.log(`[run] started ${data.runId} from template page ${templateId}`);
    if (flags.follow) await streamRunEvents(base, data.runId, workspaceHeaders);
    return 0;
  }
  if (!projectId || !file) {
    console.error(`Usage: od page ${sub} <projectId> <file> [--json]`);
    return 2;
  }
  const encodedFile = String(file).replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
  if (sub === 'variants') {
    const resp = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/files/${encodedFile}/variants`, { headers });
    if (!resp.ok) {
      await structuredHttpFailure(resp, 'project-not-found');
      return 1;
    }
    const data = await resp.json();
    if (flags.json) {
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      return 0;
    }
    console.log(formatVariantsIndex(data));
    return 0;
  }
  if (sub === 'expand') {
    // `--axis` repeats; parseFlags keeps the last one, so read argv directly.
    const axisArgs: string[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === '--axis' && rest[i + 1]) axisArgs.push(rest[i + 1]!);
      else if (arg.startsWith('--axis=')) axisArgs.push(arg.slice('--axis='.length));
    }
    const variantsBase = `${base}/api/projects/${encodeURIComponent(projectId)}/files/${encodedFile}/variants`;
    if (axisArgs.length === 0) {
      const resp = await fetch(`${variantsBase}/axes`, { headers });
      if (!resp.ok) {
        await structuredHttpFailure(resp, 'project-not-found');
        return 1;
      }
      const data = await resp.json();
      if (flags.json) process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      else console.log(formatVariantAxes(data));
      return 0;
    }
    const selection = axisArgs.map((raw) => {
      const eq = raw.indexOf('=');
      if (eq <= 0) {
        console.error(`--axis expects <axisId>=<value>,<value>; got "${raw}"`);
        process.exit(2);
      }
      return { id: raw.slice(0, eq).trim(), values: raw.slice(eq + 1).split(',').map((value) => value.trim()).filter(Boolean) };
    });
    const max = typeof flags.max === 'string' ? Number(flags.max) : NaN;
    const resp = await fetch(`${variantsBase}/plan`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ axes: selection, ...(Number.isFinite(max) && max > 0 ? { limits: { variants: max } } : {}) }),
    });
    if (!resp.ok) {
      await structuredHttpFailure(resp, 'project-not-found');
      return 1;
    }
    const plan = await resp.json();
    if (plan?.overflow?.suggestion === 'too-many') {
      if (flags.json) process.stdout.write(JSON.stringify(plan, null, 2) + '\n');
      else console.log(formatVariantPlan(plan));
      return 3;
    }
    if (!flags.generate) {
      // The grid itself renders in the browser; without --generate this only plans.
      if (flags.json) process.stdout.write(JSON.stringify(plan, null, 2) + '\n');
      else console.log(formatVariantPlan(plan));
      return 0;
    }
    // V2: one agent run for the states the page cannot switch itself.
    // `--states` takes the designer-facing labels as well as the state ids (the ids are ASCII slugs nobody types).
    const wanted = typeof flags.states === 'string' ? new Set(flags.states.split(',').map((value) => value.trim()).filter(Boolean)) : null;
    const matches = (variant, name) => variant.state === name || variant.label === name;
    const candidates = (plan.variants ?? []).filter((variant) => (wanted ? [...wanted].some((name) => matches(variant, name)) : variant.apply === 'agent'));
    if (wanted) {
      const unknown = [...wanted].filter((name) => !candidates.some((variant) => matches(variant, name)));
      if (unknown.length > 0) {
        console.error(`--states names states that are not in this plan: ${unknown.join(', ')}`);
        return 2;
      }
    }
    if (candidates.length === 0) {
      if (flags.json) process.stdout.write(JSON.stringify({ file: plan.file, started: false, reason: 'nothing-to-generate' }, null, 2) + '\n');
      else console.log(`${plan.file}: every planned state can be switched by the page itself; nothing for the agent to build. Name states with --states to build them anyway.`);
      return 0;
    }
    if (candidates.length > 8) {
      console.error(`${candidates.length} states need the agent; at most 8 go into one run. Pick them with --states <s1,s2,…> and run again for the rest.`);
      return 3;
    }
    const expandBody = {
      mode: flags.copy ? 'copy-page' : 'add-state',
      states: candidates.map((variant) => ({ state: variant.state, label: variant.label, axes: variant.axes })),
      ...(typeof flags.agent === 'string' ? { agentId: flags.agent } : {}),
      ...(typeof flags.model === 'string' ? { model: flags.model } : {}),
    };
    const started = await fetch(`${variantsBase}/expand`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(expandBody) });
    if (!started.ok) {
      if (started.status === 409) {
        const body = await started.json().catch(() => null);
        const code = body?.error?.code;
        if (!flags.json) console.error(code === 'VARIANT_MODE_UNSUPPORTED' ? 'this page lives in an imported folder and is never rewritten; add --copy to build each state as its own copy' : code === 'VARIANT_STATES_PRESENT' ? 'the page already has every one of those states' : String(body?.error?.message ?? 'a run is still writing this project'));
        else process.stdout.write(JSON.stringify(body, null, 2) + '\n');
        return 4;
      }
      await structuredHttpFailure(started, 'project-not-found');
      return 1;
    }
    const data = await started.json();
    if (flags.json && !flags.follow) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); return 0; }
    (flags.json ? console.error : console.log)(`[states] started ${data.runId}: ${candidates.map((variant) => variant.label).join(', ')}${flags.copy ? ' (as copies)' : ''}`);
    if (flags.follow) {
      await streamRunEvents(base, data.runId, headers);
      let status;
      try { status = await (await fetch(`${base}/api/runs/${encodeURIComponent(data.runId)}`, { headers })).json(); }
      catch { status = null; }
      if (flags.json) process.stdout.write(JSON.stringify({ ...data, status: status?.status ?? null }) + '\n');
      else console.log(`[states] run ${status?.status ?? 'ended'}; see od page variants ${projectId} ${file}`);
      if (status?.status !== 'succeeded') process.exitCode = 1;
    }
    return 0;
  }
  if (sub === 'snapshot') {
    const state = typeof flags.state === 'string' ? flags.state.trim() : '';
    if (!state) {
      console.error('--state <page state> is required');
      return 2;
    }
    const viewport = typeof flags.viewport === 'string' ? /^(\d{3,4})x(\d{3,4})$/.exec(flags.viewport.trim()) : null;
    if (typeof flags.viewport === 'string' && !viewport) {
      console.error('--viewport expects <width>x<height>, e.g. 1280x960');
      return 2;
    }
    const body = {
      states: [{ state, ...(typeof flags['spec-state'] === 'string' ? { specStateId: flags['spec-state'].trim() } : {}) }],
      ...(viewport ? { viewport: { width: Number(viewport[1]), height: Number(viewport[2]) } } : {}),
    };
    const resp = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/files/${encodedFile}/variants/snapshots`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!resp.ok) {
      if (resp.status === 400 || resp.status === 404 || resp.status === 409) {
        const failed = await resp.json().catch(() => null);
        const code = failed?.error?.code;
        if (flags.json) process.stdout.write(JSON.stringify(failed, null, 2) + '\n');
        else console.error(code === 'SPEC_STATE_REQUIRED' ? `the requirement spec does not map ${state} yet; say which spec state it shows with --spec-state <id>` : code === 'VARIANT_STATE_NOT_ADDRESSABLE' ? `the page cannot show ${state} by name yet; promote it or let the agent build it first` : code === 'SPEC_SCREEN_NOT_FOUND' ? 'this page is not a screen of the requirement spec, or its screen has no state machine' : String(failed?.error?.message ?? 'request refused'));
        return 4;
      }
      await structuredHttpFailure(resp, 'project-not-found');
      return 1;
    }
    const data = await resp.json();
    if (flags.json) process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    else console.log(formatVariantSnapshotResult(data));
    return 0;
  }
  if (sub === 'based-on') {
    const resp = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/files/${encodedFile}/based-on`, { headers });
    if (!resp.ok) {
      await structuredHttpFailure(resp, 'project-not-found');
      return 1;
    }
    const data = await resp.json();
    if (flags.json) {
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      return 0;
    }
    console.log(formatBasedOn(data, { daemonUrl: base }));
    return 0;
  }
  const url = `${base}/api/projects/${encodeURIComponent(projectId)}/files/${encodedFile}/components${sub === 'annotate' ? '/annotate' : ''}`;
  const resp = await fetch(url, sub === 'annotate' ? { method: 'POST', headers } : { headers });
  if (!resp.ok) {
    await structuredHttpFailure(resp, 'project-not-found');
    return 1;
  }
  const data = await resp.json();
  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return 0;
  }
  const options = { dev: flags.dev === true, daemonUrl: base };
  console.log(sub === 'annotate' ? formatAnnotateResult(data, options) : formatPageComponents(data, options));
  return 0;
}

async function runProject(args) {
  if (args[0] === 'flow') return runProjectFlow(args.slice(1));
  // Project outline: parses its own flags and help; loaded lazily for the cold-start budget.
  if (args[0] === 'outline') {
    const { runProjectOutlineCli } = await import('./cli/outline.js');
    process.exitCode = await runProjectOutlineCli(args.slice(1), { baseUrl: cliDaemonBaseUrl });
    return;
  }
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od project flow <status|sync|observe|entry|layout|edge|edit-edge> --project <id> [--json]
                    Discover relations, observe clicks, capture PNG states and save canvas layout.
  od project create [--name "<title>"] [--skill <id>] [--design-system <id|none>]
                    [--plugin <id>] [--inputs <json>] [--metadata-json <path|->]
                    [--mode design|chat|plan]
                    Without --design-system the workspace default design
                    system is used (see od ds default); none = no design system.
  od project create-design-system <id> [--name "<title>"]
                    [--prompt "<text>" | --prompt-file <path|->] [--json]
                    Duplicate a project as a design-system workspace and seed
                    the design-system generation prompt.
  od project duplicate <id> [--name "<title>"] [--json]
                    Duplicate a project and copy its Design Files.
  od project outline <id> [show] [--all] [--json]
                    The project's files by purpose (requirements, pages, flow,
                    sketches, documents, attachments, archive …) with pins,
                    order and page status. See od project outline --help.
  od project import <baseDir> [--name "<title>"]
  od project import-folder <path> [--name "<title>"] [--skill <id>]
                    [--design-system <id>] [--json]
  od project list                         List projects.
  od project info <id>                    Print one project.
  od project restore-automatic-scenario <id> [--json]
                                          Restore the daemon-selected default
                                          scenario with a snapshot CAS guard.
  od project delete <id>                  Delete a project.
  od project editors                      List locally-installed editors that
                                          can open a project (hand-off targets).
  od project open-in <id> --editor <slug> Open the project's working directory
                                          in the chosen editor (cursor, zed,
                                          vscode, finder, terminal, …).
  od project handoff <id> --conversation <id> --api-key <key> --model <model>
                    [--base-url <url>] [--max-tokens <n>]
                    Synthesize a resume-conversation handoff prompt.
  od project artifact-snapshot list --project <id> --conversation <id>
                    --message <id> [--json]
                    List one chat message's artifact refs — which version each
                    card shows and which one clicking it opens.
  od project artifact-snapshot inspect <snapshotId> --project <id> [--json]
                    Print one immutable snapshot's metadata (digest, size,
                    capture state, lineage).
  od project artifact-snapshot export <snapshotId> --project <id> --out <path>
                    [--thumbnail] [--json]
                    Write a snapshot's exact historical bytes to a local file.
  od project history <id> [--path <file>] [--limit <n>] [--cursor <versionId>] [--json]
                    List the project's versions (one per successful run, edit,
                    or restore), newest first. --path lists one page's history.
  od project history enable <id> [--json]
                    Turn on version history for an imported folder.
  od project gitlab status <id> [--json]
                    Team version, your work line, and when the project was
                    last checked (GitLab-backed projects, multi-user daemon).
  od project gitlab fetch <id> [--force] [--json]
                    Check the team's latest version and refresh your copy.
  od project gitlab repositories <id> (--gitlab-personal | --gitlab-group <numeric-id>)
                    [--search <text>] [--cursor <page>] [--json]
                    Find existing repositories available for association.
  od project create --name "<title>" (--gitlab-group <id|full/path> | --gitlab-personal)
                    [--slug <s>] [--wait] [--json]
                    Create the project in a GitLab team (multi-user daemon).
                    Without --slug the repository is named from --name
                    (with -2, -3, … when the team already has that name).
  od project create --name "<title>" --workspace <id> --workspace-member <id>
                    In a team workspace, lands in its team like Home's
                    "Save to": refused (exit 6) with PROJECT_CREATION_ROLE_REQUIRED
                    or PROJECT_CREATION_DISABLED when the team's project
                    creation level does not let you create there.
  od project visibility <id> [private|internal|public] [--json]
  od project tabs <id> [--json]
                    Your own open tabs in the project (they follow you: on a
                    shared server each person has their own set).
  od project tabs <id> open <path> [--json]
  od project tabs <id> close <path> [--json]
  od project tabs <id> close-others <path> | close-right <path> | close-all [--json]
                    Open or close file tabs the way the workspace tab strip
                    does (browser tabs are left alone).
  od project conformance <id> <path> [--json]
                    How a page measures up to the project's design system
                    (the viewer's 「规范」 badge), from
                    GET /api/projects/:id/files/*/conformance.
                    Show (no value; read from GitLab) or change who can see the
                    project's GitLab repository. GitLab decides who may change
                    it; a project not in GitLab stays private.
  od project connect <id> (--gitlab-group <id|full/path> | --gitlab-personal)
                    [--slug <s>] [--yes] [--wait] [--json]
                    Move an existing project to a team. Your versions come
                    along; team members find it in the team space.
  od project connect <id> --existing-repository <numeric-id> --preview [--json]
                    Check repository compatibility and both saved versions.
  od project connect <id> --existing-repository <numeric-id> --yes
                    --expected-local-version <version> --expected-remote-version <version>
                    [--wait] [--json]
                    Associate the checked versions on your work line. The
                    team's current version changes only when you publish.
  od project scaffold-retry <id> [--wait] [--json]
                    Retry a team-space setup that did not finish.
  od project sync <id> [--json]        Check for team changes, then save your
                                       work to the team space if it is behind.
  od project publish <id> [--title <t>] [--note-file <path|->] [--dry-run] [--json]
                    [--ds-version <semver|n> [--ds-notes-file <path|->]]
                    Publish your work to the team version (or send it for review).
                    On a design system, --ds-version publishes the work as that
                    version in the same review (one approval).
  od project branches <id> [--json]    Team version, your work, teammates' work.
  od project branch <id> <slug> [--json]
                    Start a new work line.
  od project work <id> [--json]        What the team and each teammate are
                                       working on, and who is there right now.
  od project comments <id> [--line <ref>] [--json]
                    Comments on the project's pages from every work line, each
                    with the line it is about and its page.
  od project view <id> <team|@<user>[/<slug>]|<slug>> [--path <file>] [--json]
                    Read-only link to a page as it is on that work line.
  od project copy-page <id> --from <team|@<user>[/<slug>]> <path...> [--yes] [--json]
                    Copy pages from another work line onto your work.
  od project update-from-team <id> [--json]
                    Bring the team version into your work (your own changes are
                    kept; pages changed on both sides go to od project resolve).
  od project review list <id> [--json]  Open reviews of this project.
  od project review status <id> [--json]  Your own review: in review, approved, changes requested.
  od project review show <id> <iid> [--json]
                    One review: what changed, who approved, what you can do.
  od project approve <id> <iid> [--json]
  od project unapprove <id> <iid> [--json]
  od project request-changes <id> <iid> --note-file <path|-> [--json]
  od project merge <id> <iid> [--yes] [--json]
                    Publish an approved review as the team version.
  od project resolve <id> status [--json] [--watch]
                    Pages changed on both sides, and what you chose for each.
  od project resolve <id> pick <path> mine|theirs|regenerate [--note-file <p|->] [--wait] [--json]
                    Keep yours, take the team's, or have the agent combine the page.
  od project resolve <id> accept [--yes] [--json]
                    Add one version to your work that includes the team's changes.
  od project resolve <id> discard [--json]
                    Stop resolving; your work stays as it is.
  od project history <id> --line <team|@<user>[/<slug>]|<slug>> …
                    List the versions of another work line (read-only).
  od project show <id> <versionId> [--files | --path <file> [--out <path|->]] [--json]
                    Show one version; --files lists every file it has; with
                    --path, print the page as it was.
  od project restore <id> <versionId> [--path <file>] [--expect-current <versionId>]
                    [--yes] [--json]
                    Restore a page or the whole project to that version. Without
                    --yes prints the plan and exits 2.
  od project compare <id> <from|working> <to|working> [--json]
                    List which files differ between two versions.

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --workspace <id>     Exact Workspace for bound project requests.
  --workspace-member <id>
                       Exact caller membership for bound project requests.
  --json               Emit raw JSON.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const sub = args[0];
  const rest = args.slice(1);
  // Comments share `od comment`'s own parser (same flags, same route).
  if (sub === 'comments') {
    const exitCode = await runProjectCommentsCli(rest, { baseUrl: cliDaemonBaseUrl, readBody: async (file) => readCliKeyFile(file) });
    if (exitCode !== 0) process.exit(exitCode);
    return;
  }
  // Handoff owns its own flag parsing, daemon-URL resolution, and
  // structured fail() output. Dispatch it before the generic project
  // parser below so a malformed `od project handoff` invocation
  // (`--unknown`, `--max-tokens` with no value) hits handoff-cli's
  // machine-readable fail() path instead of throwing out of parseFlags.
  if (sub === 'handoff') {
    const { exitCode } = await runProjectHandoff(rest);
    if (exitCode !== 0) process.exit(exitCode);
    return;
  }
  const flags = parseFlags(rest, {
    string: PROJECT_RESOURCE_STRING_FLAGS,
    boolean: PROJECT_BOOLEAN_FLAGS,
  });
  const base = (await projectDaemonUrl(flags)).replace(/\/$/, '');
  const explicitWorkspaceHeaders = workspaceHeadersFromExplicitFlags(flags);
  const workspaceHeaders = explicitWorkspaceHeaders ?? {};
  switch (sub) {
    case 'list': {
      // After 0.18.0's workspace isolation, GET /api/projects is the NO-SCOPE
      // catalog: it only returns projects that were never adopted into a
      // workspace. Every project `od project import-folder` creates is
      // immediately workspace-bound, so a headerless `od project list` shows
      // an empty list while the UI keeps listing them (#6679). #6595 fixed
      // this for the MCP bridge by resolving the signed-in workspace once
      // and routing to GET /api/workspaces/:id/projects; mirror that here.
      // BOTH the implicit signed-in path AND an explicit
      // --workspace/--workspace-member pair route to the workspace-scoped
      // catalog. Signed-out or no-directory cases fall back to
      // the original headerless catalog so `od project list` still returns
      // unbound projects there. Passing --workspace to /api/projects does
      // NOT scope it (#6679 repro), so the explicit path needs the same
      // workspace-scoped endpoint as the implicit path.
      let listResp: any = null;
      let scopeHeaders: Record<string, string> = {};
      if (explicitWorkspaceHeaders) {
        const workspaceId = String(flags.workspace).trim();
        scopeHeaders = explicitWorkspaceHeaders;
        listResp = await fetch(
          `${base}/api/workspaces/${encodeURIComponent(workspaceId)}/projects`,
          { headers: scopeHeaders },
        );
      } else {
        const ctx = await resolveMcpWorkspaceContext(base);
        if (ctx) {
          scopeHeaders = ctx.headers;
          listResp = await fetch(
            `${base}/api/workspaces/${encodeURIComponent(ctx.workspaceId)}/projects`,
            { headers: scopeHeaders },
          );
        }
      }
      if (!listResp) {
        listResp = await fetch(`${base}/api/projects`, { headers: workspaceHeaders });
      }
      if (!listResp.ok) return structuredHttpFailure(listResp);
      const data = await listResp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const projects = data?.projects ?? [];
      if (projects.length === 0) {
        console.log(publicCliHelp('No projects. Create one with `od project create --name "..."`.'));
        return;
      }
      for (const p of projects) console.log(`${p.id}\t${p.name}\t${p.skillId ?? '-'}`);
      return;
    }
    case 'info': {
      const id = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS)[0];
      if (!id) {
        console.error(publicCliHelp('Usage: od project info <id>'));
        process.exit(2);
      }
      const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}`, {
        headers: workspaceHeaders,
      });
      if (!resp.ok) return structuredHttpFailure(resp, 'project-not-found');
      const data = await resp.json();
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      return;
    }
    case 'history':
    case 'show':
    case 'restore':
    case 'compare': {
      const exitCode = await runProjectHistoryVerb(sub, rest, flags, base, workspaceHeaders);
      if (exitCode !== 0) process.exit(exitCode);
      return;
    }
    case 'gitlab': {
      const exitCode = await runProjectGitLabVerb(rest, flags, base, workspaceHeaders);
      if (exitCode !== 0) process.exit(exitCode);
      return;
    }
    case 'visibility': {
      const exitCode = await runProjectVisibilityVerb(rest, flags, base, workspaceHeaders);
      if (exitCode !== 0) process.exit(exitCode);
      return;
    }
    case 'tabs': {
      const exitCode = await runProjectTabsVerb(rest, flags, base, workspaceHeaders);
      if (exitCode !== 0) process.exit(exitCode);
      return;
    }
    case 'conformance': {
      const exitCode = await runProjectConformanceVerb(rest, flags, base, workspaceHeaders);
      if (exitCode !== 0) process.exit(exitCode);
      return;
    }
    case 'connect': {
      const exitCode = await runProjectConnectVerb(rest, flags, base, workspaceHeaders);
      if (exitCode !== 0) process.exit(exitCode);
      return;
    }
    case 'scaffold-retry':
    case 'sync':
    case 'publish':
    case 'branches':
    case 'branch': {
      const exitCode = await runProjectTeamVerb(sub, rest, flags, base, workspaceHeaders);
      if (exitCode !== 0) process.exit(exitCode);
      return;
    }
    case 'work':
    case 'view':
    case 'copy-page':
    case 'update-from-team': {
      const exitCode = await runProjectWorkVerb(sub, rest, flags, base, workspaceHeaders);
      if (exitCode !== 0) process.exit(exitCode);
      return;
    }
    case 'review':
    case 'approve':
    case 'unapprove':
    case 'request-changes':
    case 'merge': {
      const exitCode = await runProjectReviewVerb(sub, rest, flags, base, workspaceHeaders);
      if (exitCode !== 0) process.exit(exitCode);
      return;
    }
    case 'resolve': {
      const exitCode = await runProjectResolveVerb(rest, flags, base, workspaceHeaders);
      if (exitCode !== 0) process.exit(exitCode);
      return;
    }
    case 'restore-automatic-scenario': {
      const id = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS)[0];
      if (!id) {
        console.error(publicCliHelp('Usage: od project restore-automatic-scenario <id> [--json]'));
        process.exit(2);
      }
      const infoResponse = await fetch(`${base}/api/projects/${encodeURIComponent(id)}`, {
        headers: workspaceHeaders,
      });
      if (!infoResponse.ok) return structuredHttpFailure(infoResponse, 'project-not-found');
      const info = await infoResponse.json();
      const data = await postJsonToDaemon(
        base,
        `/api/projects/${encodeURIComponent(id)}/scenario/restore-automatic`,
        { expectedCurrentSnapshotId: info.project?.appliedPluginSnapshotId ?? null },
        workspaceHeaders,
      );
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      console.log(
        `[project] automatic scenario ${data.changed ? 'restored' : 'already active'} `
        + `${data.scenarioBinding?.pluginId ?? '-'}@${data.scenarioBinding?.snapshotId ?? '-'}`,
      );
      return;
    }
    case 'create': {
      const id = (typeof crypto !== 'undefined' && crypto.randomUUID)
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2);
      const name = typeof flags.name === 'string' && flags.name.length > 0
        ? flags.name
        : 'Untitled project';
      const body = {
        id,
        name,
        skillId:        flags.skill ?? null,
        // No flag: the workspace default applies (the daemon reports it);
        // `--design-system none` asks for no design system.
        ...(flags['design-system'] === undefined
          ? {}
          : { designSystemId: flags['design-system'] === 'none' ? null : flags['design-system'] }),
      };
      const conversationMode = normalizeChatSessionModeFlag(flags.mode);
      if (conversationMode) body.conversationMode = conversationMode;
      if (flags['pending-prompt']) body.pendingPrompt = flags['pending-prompt'];
      if (flags['metadata-json']) {
        const mj = safeReadJsonFile(flags['metadata-json']);
        if (mj && typeof mj === 'object') body.metadata = mj;
      }
      if (flags.plugin) body.pluginId = flags.plugin;
      if (flags.inputs) {
        try { body.pluginInputs = JSON.parse(flags.inputs); } catch (err) {
          console.error(`--inputs must be valid JSON: ${err.message}`);
          process.exit(2);
        }
      }
      if (flags['grant-caps']) {
        body.grantCaps = String(flags['grant-caps']).split(',').map((c) => c.trim()).filter(Boolean);
      }
      // F14d §9 — `--gitlab-group <id|full/path>` | `--gitlab-personal` → create in GitLab (multi-user only).
      let gitlabTeamName: string | null = null;
      if (flags['gitlab-group'] !== undefined && flags['gitlab-personal']) {
        console.error('--gitlab-group and --gitlab-personal are mutually exclusive');
        process.exit(2);
      }
      if (flags['gitlab-personal']) {
        body.gitlab = { namespace: 'personal', ...(flags.slug ? { slug: String(flags.slug) } : {}) };
        gitlabTeamName = 'Only me';
      } else if (flags['gitlab-group'] !== undefined) {
        const raw = String(flags['gitlab-group']);
        let groupId = /^\d+$/u.test(raw) ? Number(raw) : null;
        if (groupId === null) {
          const groupsResp = await fetch(`${base}${gitLabCreateGroupsPath()}`, { headers: { ...workspaceHeaders, accept: 'application/json' }, cache: 'no-store' });
          const groupsExit = await gitlabPassthroughExit(groupsResp, flags, (d) => process.stdout.write(JSON.stringify(d, null, 2) + '\n'));
          if (groupsExit !== null) process.exit(groupsExit);
          const groups = await groupsResp.json();
          const hit = (Array.isArray(groups?.items) ? groups.items : []).find((g) => g.fullPath === raw || g.fullName === raw);
          const refusal = gitLabCreateGroupRefusal(raw, hit);
          if (refusal) process.exit(printCreateRefusal(refusal, Boolean(flags.json)));
          groupId = Number(hit.id);
          gitlabTeamName = hit.fullName || hit.fullPath;
        } else {
          gitlabTeamName = `team ${groupId}`;
        }
        body.gitlab = { namespace: { groupId }, ...(flags.slug ? { slug: String(flags.slug) } : {}) };
      } else if (typeof flags.workspace === 'string' && flags.workspace.trim()) {
        // S3.1 — `--workspace <team>` lands where Home's "Save to" lands for that
        // workspace: its GitLab group, when the group's creation level lets the
        // caller create there; a readable refusal when it does not. A workspace
        // with no team group (personal, or a daemon without GitLab) stays a local project.
        const groups = await readCreateTeamsForWorkspace(base, workspaceHeaders, flags);
        const workspaceId = flags.workspace.trim();
        const team = (Array.isArray(groups?.items) ? groups.items : []).find((g) => g?.workspaceId === workspaceId && g?.isWorkspace !== false);
        if (team) {
          const refusal = gitLabCreateGroupRefusal(workspaceId, team);
          if (refusal) process.exit(printCreateRefusal(refusal, Boolean(flags.json)));
          body.gitlab = { namespace: { groupId: Number(team.id) }, ...(flags.slug ? { slug: String(flags.slug) } : {}) };
          gitlabTeamName = team.fullName || team.fullPath;
        }
      }
      const resp = await fetch(`${base}/api/projects`, {
        method:  'POST',
        headers: { 'content-type': 'application/json', ...workspaceHeaders },
        body:    JSON.stringify(body),
        redirect: 'error',
      });
      const data = await resp.json().catch(() => ({}));
      if (body.gitlab && !resp.ok) {
        const code = data?.error?.code ?? `HTTP_${resp.status}`;
        if (flags.json) process.stdout.write(JSON.stringify({ ok: false, error: { code, message: data?.error?.message ?? `HTTP ${resp.status}` } }, null, 2) + '\n');
        else console.error(`${data?.error?.message ?? `HTTP ${resp.status}`} (${code})`);
        process.exit(resp.status === 428 ? 3 : resp.status === 409 || resp.status === 403 ? 6 : 1);
      }
      if (body.gitlab && resp.ok) {
        const createdId = data.project?.id ?? id;
        if (flags.wait) {
          const exit = await waitForScaffold(base, workspaceHeaders, createdId, flags, gitlabTeamName);
          if (exit !== 0) process.exit(exit);
          return;
        }
        if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
        console.log(`[project] created ${createdId} (conversation ${data.conversationId})`);
        if (data.designSystemDefault) {
          console.log(data.designSystemDefault.applied
            ? `[project] design system: ${data.designSystemDefault.designSystemId} (workspace default)`
            : `[project] the workspace default design system ${data.designSystemDefault.designSystemId} is not available here; created without one`);
        }
        console.log(formatScaffoldStatus(data.project?.metadata?.gitlab?.scaffold, gitlabTeamName));
        return;
      }
      if (!resp.ok) {
        if (resp.status === 409 && data?.error?.code === 'capabilities-required') {
          return exitWithStructuredError({
            code:    'capabilities-required',
            message: data.error.message,
            data:    data.error.data,
          });
        }
        // The daemon bounds create preparation (15s by default) and answers
        // 504 PROJECT_CREATE_PREPARATION_TIMEOUT without committing anything.
        // Surface that code the same way the Web does so an embedding agent
        // can retry the identical request instead of parsing a log line.
        if (flags.json && typeof data?.error?.code === 'string') {
          return exitWithStructuredError({
            code:    data.error.code,
            message: typeof data.error.message === 'string'
              ? data.error.message
              : `POST /api/projects failed: ${resp.status}`,
            data:    {
              status:    resp.status,
              retryable: data.error.retryable === true,
              ...(data.error.details !== undefined ? { details: data.error.details } : {}),
            },
          });
        }
        console.error(`POST /api/projects failed: ${resp.status} ${JSON.stringify(data)}`);
        process.exit(1);
      }
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      console.log(`[project] created ${data.project?.id ?? id} (conversation ${data.conversationId})`);
      return;
    }
    case 'create-design-system': {
      const sourceProjectId = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS)[0];
      if (!sourceProjectId) {
        console.error(publicCliHelp('Usage: od project create-design-system <id> [--name "<title>"] [--prompt-file <path|->] [--json]'));
        process.exit(2);
      }
      const prompt = await readPromptFromFlags(flags);
      const body = {};
      if (typeof flags.name === 'string' && flags.name.length > 0) body.name = flags.name;
      if (typeof prompt === 'string' && prompt.trim().length > 0) body.pendingPrompt = prompt;
      const data = await postJsonToDaemon(
        base,
        `/api/projects/${encodeURIComponent(sourceProjectId)}/design-system-copy`,
        body,
        workspaceHeaders,
      );
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      console.log(
        `[project] created design system project ${data.project?.id ?? '-'} from ${sourceProjectId} `
        + `(design system ${data.designSystemId ?? '-'}, conversation ${data.conversationId ?? '-'})`,
      );
      return;
    }
    case 'duplicate': {
      const sourceProjectId = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS)[0];
      if (!sourceProjectId) {
        console.error(publicCliHelp('Usage: od project duplicate <id> [--name "<title>"] [--json]'));
        process.exit(2);
      }
      const body = {};
      if (typeof flags.name === 'string' && flags.name.length > 0) body.name = flags.name;
      const data = await postJsonToDaemon(
        base,
        `/api/projects/${encodeURIComponent(sourceProjectId)}/duplicate`,
        body,
        workspaceHeaders,
      );
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      console.log(
        `[project] duplicated ${sourceProjectId} as ${data.project?.id ?? '-'} `
        + `(conversation ${data.conversationId ?? '-'})`,
      );
      return;
    }
    case 'import': {
      const [baseDir] = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
      const importBaseDir = typeof baseDir === 'string' ? baseDir.trim() : '';
      if (!importBaseDir) {
        console.error(publicCliHelp('Usage: od project import <baseDir> [--name "<title>"]'));
        process.exit(2);
      }
      const body = { baseDir: importBaseDir };
      if (typeof flags.name === 'string' && flags.name.length > 0) body.name = flags.name;
      if (typeof flags.skill === 'string' && flags.skill.length > 0) body.skillId = flags.skill;
      if (typeof flags['design-system'] === 'string' && flags['design-system'].length > 0) {
        body.designSystemId = flags['design-system'];
      }
      const headers = { 'content-type': 'application/json', ...workspaceHeaders };
      const importToken = await mintCliImportToken(importBaseDir);
      if (importToken != null) {
        headers['x-od-desktop-import-token'] = importToken;
      }
      const resp = await fetch(`${base}/api/import/folder`, {
        method:  'POST',
        headers,
        body:    JSON.stringify(body),
      });
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      console.log(`[project] imported ${data.project?.id ?? '-'} (conversation ${data.conversationId ?? '-'})`);
      return;
    }
    case 'import-folder': {
      const parts = collectCliPositionals(rest, PROJECT_RESOURCE_STRING_FLAGS);
      const folderArg = flags.path ?? flags.dir ?? parts[0];
      if (!folderArg) {
        console.error(publicCliHelp('Usage: od project import-folder <path> [--skill <id>] [--design-system <id>]'));
        process.exit(2);
      }
      const folderPath = await resolveFolderPathForCli(folderArg);
      const body = {
        baseDir:        folderPath,
        name:           typeof flags.name === 'string' && flags.name.length > 0
          ? flags.name
          : await basenameForCli(folderPath),
        skillId:        flags.skill ?? null,
        designSystemId: flags['design-system'] ?? null,
      };
      const data = await postImportFolderToDaemon(
        base,
        body,
        folderPath,
        workspaceHeaders,
      );
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      console.log(`[project] imported ${data.project?.id ?? '-'} from ${folderPath} (conversation ${data.conversationId ?? '-'})`);
      return;
    }
    case 'delete': {
      const id = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS)[0];
      if (!id) {
        console.error(publicCliHelp('Usage: od project delete <id>'));
        process.exit(2);
      }
      const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: workspaceHeaders,
      });
      if (!resp.ok) return structuredHttpFailure(resp, 'project-not-found');
      console.log(`[project] deleted ${id}`);
      return;
    }
    case 'editors': {
      const resp = await fetch(`${base}/api/editors`);
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const editors = data?.editors ?? [];
      for (const ed of editors) {
        const status = ed.available ? 'available' : 'missing';
        console.log(`${ed.id}\t${ed.label}\t${status}`);
      }
      return;
    }
    case 'open-in': {
      const id = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS)[0];
      if (!id) {
        console.error(publicCliHelp('Usage: od project open-in <id> --editor <slug>'));
        process.exit(2);
      }
      const editor = typeof flags.editor === 'string' ? flags.editor : '';
      if (!editor) {
        console.error(publicCliHelp('--editor <slug> is required. Run `od project editors` to list options.'));
        process.exit(2);
      }
      const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/open-in`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...workspaceHeaders },
        body: JSON.stringify({ editorId: editor }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        if (flags.json) process.stdout.write(JSON.stringify(data, null, 2) + '\n');
        else console.error(`POST /api/projects/${id}/open-in failed: ${resp.status} ${JSON.stringify(data)}`);
        process.exit(1);
      }
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      console.log(`[project] opened ${id} in ${editor} (${data.path ?? ''})`);
      return;
    }
    // Chat artifact snapshots. The UI reads these through the same endpoints;
    // this is the embeddability half of the dual-track rule, so an external
    // agent can inspect and export a turn's exact bytes without the web app.
    case 'artifact-snapshot': {
      const action = rest[0];
      const projectId = String(flags.project ?? '').trim();
      if (!projectId) {
        console.error(publicCliHelp('od project artifact-snapshot requires --project <id>'));
        process.exit(2);
      }
      const scope = `/api/projects/${encodeURIComponent(projectId)}`;
      if (action === 'list') {
        const conversationId = String(flags.conversation ?? '').trim();
        const messageId = String(flags.message ?? '').trim();
        if (!conversationId || !messageId) {
          console.error(publicCliHelp('od project artifact-snapshot list requires --conversation <id> --message <id>'));
          process.exit(2);
        }
        const resp = await fetch(
          `${base}${scope}/conversations/${encodeURIComponent(conversationId)}`
            + `/messages/${encodeURIComponent(messageId)}/artifacts`,
          { headers: workspaceHeaders },
        );
        if (!resp.ok) return structuredHttpFailure(resp);
        const data = await resp.json();
        if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
        const artifacts = data?.artifacts ?? [];
        if (artifacts.length === 0) {
          console.log('No artifact refs on this message.');
          return;
        }
        for (const ref of artifacts) {
          console.log(
            // No `opens:` column: every card opens the workspace's latest
            // file, so printing it per row would only imply it varies.
            `${ref.label}\t${ref.kind}\tshows:${ref.displayPolicy}`
              + `\t${ref.snapshotState}\t${ref.snapshotId ?? '-'}`,
          );
        }
        return;
      }
      if (action === 'inspect') {
        const snapshotId = String(rest[1] ?? '').trim();
        if (!snapshotId) {
          console.error(publicCliHelp('od project artifact-snapshot inspect requires <snapshotId>'));
          process.exit(2);
        }
        const resp = await fetch(
          `${base}${scope}/chat-artifact-snapshots/${encodeURIComponent(snapshotId)}`,
          { headers: workspaceHeaders },
        );
        if (!resp.ok) return structuredHttpFailure(resp);
        const data = await resp.json();
        if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
        const snapshot = data?.snapshot ?? {};
        console.log(`${snapshot.id}\t${snapshot.kind}\t${snapshot.state}`);
        console.log(`  captured from: ${snapshot.sourcePathAtCapture}`);
        console.log(`  digest:        ${snapshot.contentDigest ?? '-'}`);
        console.log(`  bytes:         ${snapshot.byteSize ?? '-'}`);
        if (snapshot.failureCode) console.log(`  failure:       ${snapshot.failureCode}`);
        return;
      }
      if (action === 'export') {
        const snapshotId = String(rest[1] ?? '').trim();
        const out = String(flags.out ?? '').trim();
        if (!snapshotId || !out) {
          console.error(publicCliHelp('od project artifact-snapshot export requires <snapshotId> --out <path>'));
          process.exit(2);
        }
        const which = flags.thumbnail ? 'thumbnail' : 'content';
        const resp = await fetch(
          `${base}${scope}/chat-artifact-snapshots/${encodeURIComponent(snapshotId)}/${which}`,
          { headers: workspaceHeaders },
        );
        if (!resp.ok) return structuredHttpFailure(resp);
        const buffer = Buffer.from(await resp.arrayBuffer());
        writeFileSync(out, buffer);
        if (flags.json) {
          return process.stdout.write(
            JSON.stringify({ snapshotId, out, byteSize: buffer.byteLength }, null, 2) + '\n',
          );
        }
        console.log(`[project] wrote ${buffer.byteLength} bytes to ${out}`);
        return;
      }
      console.error(publicCliHelp('usage: od project artifact-snapshot <list|inspect|export> …'));
      process.exit(2);
      return;
    }
    default:
      console.error(`unknown subcommand: od project ${sub}`);
      process.exit(2);
  }
}

/**
 * F14b — `od workspace merge-policy get|set` over GET/PUT /api/workspaces/:id/settings.
 * `<workspaceId>` defaults to the daemon's active workspace (GET /api/workspace/directory
 * `activeWorkspaceId`) so the CLI matches the UI. `set` = GET → PUT with the fetched
 * revision; 409 → exit 6 printing the live revision, unless `--force` retries once.
 */
async function runWorkspaceMergePolicy(sub, rest, flags, base) {
  const emit = (value) => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  if (sub !== 'get' && sub !== 'set') {
    console.error(publicCliHelp('Usage: od workspace merge-policy get [<workspaceId>] | set <direct_merge|requires_approval> [<workspaceId>] [--approvals <n>] [--force]'));
    process.exit(2);
  }
  const positionals = positionalArgs(rest, WORKSPACE_STRING_FLAGS);
  let bearer;
  try {
    bearer = await resolveAuthBearerFromArgs(rest, flags);
  } catch (error) {
    if (error instanceof CliAuthError) {
      if (flags.json) emit({ ok: false, error: { code: 'invalid-control-key', message: error.message } });
      else console.error(error.message);
      process.exit(error.exitCode);
    }
    throw error;
  }
  const anonymous = await fetchAuthMe(base, null);
  if (anonymous.status === 200 && anonymous.body?.mode === 'local') {
    if (flags.json) emit({ ok: false, mode: 'local', error: { code: 'single-user', message: 'daemon is single-user; publishing policy lives on the hub' } });
    else console.log('daemon is single-user; publishing policy lives on the hub');
    process.exit(2);
  }
  if (!bearer) {
    if (flags.json) emit({ ok: false, error: { code: 'no-control-key', message: 'no control key resolvable' }, options: signInOptionsText(base) });
    else console.log(signInOptionsText(base));
    process.exit(2);
  }
  const headers = { authorization: `Bearer ${bearer.token}`, accept: 'application/json' };
  let policyInput = null;
  let workspaceId = null;
  if (sub === 'set') {
    if (!positionals[0]) {
      console.error(publicCliHelp('Usage: od workspace merge-policy set <direct_merge|requires_approval> [<workspaceId>] [--approvals <n>] [--force]'));
      process.exit(2);
    }
    policyInput = normalizeWorkspaceMergePolicy(String(positionals[0]));
    if (!policyInput) {
      console.error(`unknown policy "${positionals[0]}": use direct_merge (alias: direct) or requires_approval (alias: requires-approval)`);
      process.exit(2);
    }
    workspaceId = positionals[1] ?? null;
  } else {
    workspaceId = positionals[0] ?? null;
  }
  if (!workspaceId) {
    const dir = await fetch(`${base}/api/workspace/directory`, { headers, cache: 'no-store' });
    const body = await dir.json().catch(() => ({}));
    workspaceId = dir.ok && typeof body?.activeWorkspaceId === 'string' ? body.activeWorkspaceId : null;
    if (!workspaceId) {
      if (flags.json) emit({ ok: false, error: { code: 'workspace-required', message: 'no active workspace; pass <workspaceId>' } });
      else console.error('no active workspace; pass <workspaceId>');
      process.exit(2);
    }
  }
  const settingsPath = `${base}/api/workspaces/${encodeURIComponent(workspaceId)}/settings`;
  const read = async () => {
    const resp = await fetch(settingsPath, { headers, cache: 'no-store' });
    const exit = await gitlabPassthroughExit(resp, flags, emit);
    if (exit !== null) process.exit(exit);
    return resp.json();
  };
  if (sub === 'get') {
    const settings = await read();
    if (flags.json) emit({ workspaceId, ...settings });
    else console.log(formatWorkspaceSettings(workspaceId, settings));
    process.exit(0);
  }
  let approvals;
  if (flags.approvals !== undefined) {
    if (!/^\d+$/.test(String(flags.approvals))) {
      console.error('--approvals must be an integer between 1 and 10');
      process.exit(2);
    }
    approvals = Number.parseInt(String(flags.approvals), 10);
  }
  const put = async (revision) => {
    const body = { mergePolicy: policyInput, revision };
    if (policyInput === 'requires_approval') body.requiredApprovals = approvals ?? 1;
    else if (approvals !== undefined && approvals !== 0) {
      console.error('--approvals only applies to requires_approval');
      process.exit(2);
    }
    return fetch(settingsPath, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  };
  let current = await read();
  let resp = await put(current.revision);
  if (resp.status === 409 && flags.force) {
    current = await read();
    resp = await put(current.revision);
  }
  const exit = await gitlabPassthroughExit(resp, flags, emit);
  if (exit !== null) process.exit(exit);
  const result = await resp.json();
  if (flags.json) emit({ ok: true, workspaceId, mergePolicy: policyInput, requiredApprovals: policyInput === 'requires_approval' ? (approvals ?? 1) : 0, ...result });
  else console.log(`workspace ${workspaceId}: ${formatMergePolicy({ mergePolicy: policyInput, requiredApprovals: approvals ?? 1 })} (revision ${result.revision})`);
  process.exit(0);
}

async function runWorkspace(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od workspace create --name <name> --path <gitlab-path> [--parent <group-id>]
                      [--visibility private|internal|public] [--json]
  od workspace create --group <group-id> [--json]
                      Use an existing GitLab group (or create a subgroup with --parent).
  od workspace projects list --workspace <id> --member <id> [--view recent|drafts|team|all] [--json]
  od workspace projects move <projectId> --workspace <id> --member <id> --visibility personal|team [--json]
  od workspace projects batch-delete --workspace <id> --member <id> --project <id> [--project <id> ...] [--json]
  od workspace projects batch-move --workspace <id> --member <id> --visibility personal|team --project <id> [--project <id> ...] [--json]
  od workspace members list --workspace <id> --member <id> [--json]
  od workspace members add --workspace <id> --member <id> --username <gitlab-user>
                           [--username <gitlab-user> ...]
                           [--access-role reporter|developer|maintainer] [--json]
  od workspace merge-policy get [<workspaceId>] [--json]
  od workspace merge-policy set <direct_merge|requires_approval> [<workspaceId>] [--approvals <n>] [--force] [--json]
                       Team publishing policy (multi-user hub only; owner/admin to set). <workspaceId>
                       defaults to the active workspace. Exit 6 on a revision conflict unless --force.

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --member <id>        Workspace member id for route-level authorization.
  --role <role>        Workspace role: owner, admin, or member.
  --workspace-type <t> personal or team. A team share is refused in a personal
                       workspace, which has no team plane to share into.
  --json               Emit raw JSON.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const area = args[0];
  if (!['create', 'projects', 'members', 'merge-policy'].includes(area)) {
    console.error(`unknown subcommand: od workspace ${area}`);
    process.exit(2);
  }
  const sub = args[1] ?? 'list';
  const rest = area === 'create' ? args.slice(1) : args.slice(2);
  const flags = parseFlags(rest, { string: WORKSPACE_STRING_FLAGS, boolean: WORKSPACE_BOOLEAN_FLAGS });
  const base = (await projectDaemonUrl(flags)).replace(/\/$/, '');

  if (area === 'merge-policy') return runWorkspaceMergePolicy(sub, rest, flags, base);

  async function workspaceContextRequest(path, init) {
    const needsExplicitWorkspace =
      path === '/api/workspace/members';
    const workspaceHeaders = needsExplicitWorkspace
      ? workspaceHeadersFromExplicitFlags(flags, true)
      : {};
    const resp = await fetch(`${base}${path}`, {
      ...init,
      headers: {
        ...workspaceHeaders,
        ...(init?.headers ?? {}),
      },
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      console.error(`${init?.method ?? 'GET'} ${path} failed: ${resp.status} ${JSON.stringify(data)}`);
      process.exit(1);
    }
    return data;
  }

  if (area === 'create') {
    const name = typeof flags.name === 'string' ? flags.name.trim() : '';
    const path = typeof flags.path === 'string' ? flags.path.trim() : '';
    const visibility = String(flags.visibility ?? 'private');
    const idFlag = (value) => (typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : null);
    const groupId = idFlag(flags.group);
    const parentId = idFlag(flags.parent);
    if ((groupId === null && (!name || !path)) || !['private', 'internal', 'public'].includes(visibility)
      || (flags.group !== undefined && groupId === null) || (flags.parent !== undefined && parentId === null)) {
      console.error(publicCliHelp('Usage: od workspace create --name <name> --path <gitlab-path> [--parent <group-id>] [--visibility private|internal|public] [--json]'));
      console.error(publicCliHelp('       od workspace create --group <group-id> [--json]'));
      process.exit(2);
    }
    const data = await workspaceContextRequest('/api/workspaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(groupId !== null
        ? { groupId }
        : { name, path, visibility, ...(parentId !== null ? { parentId } : {}) }),
    });
    if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    console.log(`Created ${data.workspace?.workspaceName ?? name}\t${data.workspace?.workspaceId ?? '-'}\t${data.gitlab?.webUrl ?? data.gitlab?.fullPath ?? path}`);
    return;
  }

  if (area === 'members') {
    if (sub === 'add') {
      const usernames = repeatableFlagValues(rest, 'username');
      const accessRole = String(flags['access-role'] ?? 'developer');
      if (usernames.length === 0 || !['reporter', 'developer', 'maintainer'].includes(accessRole)) {
        console.error(publicCliHelp('Usage: od workspace members add --username <gitlab-user> [--username <gitlab-user> ...] [--access-role reporter|developer|maintainer] [--json]'));
        process.exit(2);
      }
      const data = await workspaceContextRequest('/api/workspace/members', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          members: usernames.map((username) => ({
            target: { kind: 'username', username },
            accessRole,
          })),
        }),
      });
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      for (const result of Array.isArray(data?.results) ? data.results : []) {
        const username = result?.target?.username ?? '-';
        console.log(`${username}\t${result?.ok ? `${result.member?.accessRole ?? accessRole}:${result.outcome ?? 'unchanged'}` : `failed:${result?.error ?? 'unknown'}`}`);
      }
      return;
    }
    if (sub !== 'list') {
      console.error(`unknown subcommand: od workspace members ${sub}`);
      process.exit(2);
    }
    const data = await workspaceContextRequest('/api/workspace/members');
    if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    const members = Array.isArray(data?.members) ? data.members : [];
    if (members.length === 0) {
      console.log('No workspace members.');
      return;
    }
    for (const member of members) {
      console.log(`${member.memberId}\t${member.displayName ?? '-'}\t${member.role ?? '-'}`);
    }
    return;
  }


  const workspaceId = typeof flags.workspace === 'string' && flags.workspace.trim() ? flags.workspace.trim() : '';
  if (!workspaceId) {
    console.error('--workspace <id> is required');
    process.exit(2);
  }
  const projectIds = repeatableFlagValues(rest, 'project');
  const workspaceMemberId = typeof flags.member === 'string' && flags.member.trim() ? flags.member.trim() : '';
  if (!workspaceMemberId) {
    console.error('--member <id> is required');
    process.exit(2);
  }
  const workspaceHeaders = {
    'x-od-workspace-id': workspaceId,
    // Only sent when the caller actually says which kind of workspace this is.
    // The daemon reads an explicit `personal` as the caller ASSERTING there is
    // no team plane here and refuses a team share on the strength of it (see
    // collab/team-share-scope.ts), so defaulting the header to 'personal' would
    // have made `--visibility team` impossible from the CLI. Absent still reads
    // as personal everywhere it only affects view filtering.
    ...(typeof flags['workspace-type'] === 'string' && flags['workspace-type'].trim()
      ? { 'x-od-workspace-type': flags['workspace-type'].trim() }
      : {}),
    'x-od-workspace-member-id': workspaceMemberId,
    ...(typeof flags.role === 'string' && flags.role.trim() ? { 'x-od-workspace-role': flags.role.trim() } : {}),
    ...(typeof flags['app-user'] === 'string' && flags['app-user'].trim() ? { 'x-od-app-user-id': flags['app-user'].trim() } : {}),
    ...(typeof flags['lifecycle-state'] === 'string' && flags['lifecycle-state'].trim()
      ? { 'x-od-workspace-lifecycle-state': flags['lifecycle-state'].trim() }
      : {}),
    ...(typeof flags['member-status'] === 'string' && flags['member-status'].trim()
      ? { 'x-od-workspace-member-status': flags['member-status'].trim() }
      : {}),
    ...(typeof flags['can-share-projects'] === 'string' && flags['can-share-projects'].trim()
      ? { 'x-od-workspace-can-share-projects': flags['can-share-projects'].trim() }
      : {}),
    ...(typeof flags['can-write-synced-files'] === 'string' && flags['can-write-synced-files'].trim()
      ? { 'x-od-workspace-can-write-synced-files': flags['can-write-synced-files'].trim() }
      : {}),
  };
  async function request(path, init) {
    const resp = await fetch(`${base}${path}`, {
      ...init,
      headers: {
        ...workspaceHeaders,
        ...(init?.headers ?? {}),
      },
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      console.error(`${init?.method ?? 'GET'} ${path} failed: ${resp.status} ${JSON.stringify(data)}`);
      process.exit(1);
    }
    return data;
  }
  switch (sub) {
    case 'list': {
      const params = new URLSearchParams();
      if (flags.view) params.set('view', String(flags.view));
      if (flags.visibility) params.set('visibility', String(flags.visibility));
      if (flags.owner) params.set('owner', String(flags.owner));
      const suffix = params.toString() ? `?${params}` : '';
      const data = await request(`/api/workspaces/${encodeURIComponent(workspaceId)}/projects${suffix}`);
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const projects = data?.projects ?? [];
      if (projects.length === 0) {
        console.log('No workspace projects.');
        return;
      }
      for (const p of projects) {
        console.log(`${p.id}\t${p.visibility}\t${p.resourceState}\t${p.name}`);
      }
      return;
    }
    case 'move': {
      const projectId = positionalArgs(rest, WORKSPACE_STRING_FLAGS)[0];
      const visibility = String(flags.visibility ?? '');
      if (!projectId || !['personal', 'team'].includes(visibility)) {
        console.error(publicCliHelp('Usage: od workspace projects move <projectId> --workspace <id> --visibility personal|team [--json]'));
        process.exit(2);
      }
      const data = await request(`/api/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/move`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ visibility }),
      });
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      console.log(`[workspace] moved ${projectId} to ${visibility}`);
      return;
    }
    case 'batch-delete': {
      if (projectIds.length === 0) {
        console.error(publicCliHelp('Usage: od workspace projects batch-delete --workspace <id> --project <id> [--project <id> ...] [--json]'));
        process.exit(2);
      }
      const data = await request(`/api/workspaces/${encodeURIComponent(workspaceId)}/projects/batch-delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectIds }),
      });
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      console.log(`[workspace] deleted ${projectIds.length} project(s)`);
      return;
    }
    case 'batch-move': {
      const visibility = String(flags.visibility ?? '');
      if (projectIds.length === 0 || !['personal', 'team'].includes(visibility)) {
        console.error(publicCliHelp('Usage: od workspace projects batch-move --workspace <id> --visibility personal|team --project <id> [--project <id> ...] [--json]'));
        process.exit(2);
      }
      const data = await request(`/api/workspaces/${encodeURIComponent(workspaceId)}/projects/batch-move`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectIds, visibility }),
      });
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      console.log(`[workspace] moved ${projectIds.length} project(s) to ${visibility}`);
      return;
    }
    default:
      console.error(`unknown subcommand: od workspace projects ${sub}`);
      process.exit(2);
  }
}

/**
 * F11c §2.6 — human hint per run-credential error code. `SECRET_MISSING:X` /
 * `SECRET_INVALID:X` carry the env name as a literal suffix.
 */
export function runCredentialErrorHint(errorCode: unknown): string | null {
  if (typeof errorCode !== 'string' || !errorCode) return null;
  if (errorCode.startsWith('SECRET_MISSING:')) {
    return `hint: set ${errorCode.slice('SECRET_MISSING:'.length)} in your hub account settings, then retry`;
  }
  if (errorCode.startsWith('SECRET_INVALID:')) {
    return `hint: the provider rejected ${errorCode.slice('SECRET_INVALID:'.length)} from your hub account settings; rotate it there, then retry`;
  }
  if (errorCode === 'HUB_UNAVAILABLE') return `hint: hub unreachable; retry or check \`${DESIGN_LOOM_PRODUCT.cliName} auth whoami\``;
  if (errorCode === 'RUNTIME_KEY_REJECTED' || errorCode === 'RUNTIME_KEY_REQUIRED' || errorCode === 'RUN_ACTOR_REQUIRED') {
    return `hint: sign in again (\`${DESIGN_LOOM_PRODUCT.cliName} auth login\`, or the browser) so this run has a runtime key to act with`;
  }
  return null;
}

async function runRun(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od run start --project <projectId> [--conversation <id>] [--message "<text>"]
               [--prompt-file <path|->] [--task-execution <id>]
               [--client-request-id <id>]
               [--quote <conversationId>[:<messageId>][,…]]
               [--skill <id>[,<id>]] [--plugin <id>] [--inputs <json>] [--grant-caps a,b]
               [--agent codex|claude|cursor-agent|antigravity] [--model <id>]
               [--service-tier <id>]
               [--workspace <id> --workspace-member <id>] [--follow] [--json]
  od run redesign [--path <folder>] [--message "<text>" | --prompt-file <path|->]
               [--agent claude] [--model <id>] [--service-tier <id>] [--follow] [--json]
  od run watch  <runId>                     ND-JSON event stream on stdout.
  od run cancel <runId>                     Request cancellation.
  od run steer  <runId> [--message "<text>" | --prompt-file <path|->] [--json]
                                            Push a message into the turn that is
                                            STILL RUNNING (「引导对话」) instead of
                                            cancelling and resending. Only agents
                                            whose CLI keeps stdin open mid-turn
                                            can take it; the rest refuse with
                                            RUN_STEERING_UNSUPPORTED.
  od run continue <runId> [--follow]        Continue a resumable failed run.
  od run list   [--project <id>]            List recent runs.
  od run active [--json]                    Projects with a generation in flight
                                            that you can read in the workspace,
                                            plus your own questions left
                                            unanswered in the last 24 h — the
                                            home page's 正在生成 list.
  od run info   <runId>                     One run's status.
  od run result-package <runId> [--json]    Inspect run outputs and workspace
                                            provenance without applying them.

Common options:
  --daemon-url <url>         Design Loom daemon HTTP base.
  --workspace <id>           Explicit Workspace id for a bound project.
  --workspace-member <id>    Explicit Workspace member id for a bound project.
  --json                     Emit raw JSON.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const sub = args[0];
  const rest = args.slice(1);
  const flags = parseFlags(rest, {
    string: PROJECT_RESOURCE_STRING_FLAGS,
    boolean: PROJECT_BOOLEAN_FLAGS,
  });
  const base = (await projectDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};
  switch (sub) {
    case 'list': {
      const url = flags.project
        ? `${base}/api/runs?projectId=${encodeURIComponent(flags.project)}`
        : `${base}/api/runs`;
      const resp = await fetch(url, { headers: workspaceHeaders });
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const runs = data?.runs ?? [];
      for (const r of runs) {
        const task = r.strategyTask;
        console.log(`${r.id}\t${r.status}\tproject=${r.projectId ?? '-'}\tplugin=${r.pluginId ?? '-'}${task ? `\ttask=${task.taskExecutionId}\tactive=${task.activeRunId}\toutcome=${task.outcome}` : ''}`);
      }
      return;
    }
    case 'active': {
      const resp = await fetch(`${base}/api/runs/active`, { headers: workspaceHeaders });
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const projects = Array.isArray(data?.projects) ? data.projects : [];
      if (projects.length === 0) {
        console.log('No generation is running.');
        return;
      }
      for (const p of projects) {
        const who = p.startedByMe ? 'me' : p.startedBy ? (p.startedBy.displayName || p.startedBy.username || p.startedBy.hubUserId) : '-';
        const minutes = Math.max(0, Math.round((Date.now() - (p.startedAt ?? Date.now())) / 60000));
        console.log(`${p.projectId}\t${p.status}\t${p.projectName ?? '-'}\tby=${who}\t${minutes}m\trun=${p.runId ?? '-'}`);
      }
      return;
    }
    case 'info': {
      const id = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS)[0];
      if (!id) {
        console.error(publicCliHelp('Usage: od run info <runId>'));
        process.exit(2);
      }
      const resp = await fetch(`${base}/api/runs/${encodeURIComponent(id)}`, {
        headers: workspaceHeaders,
      });
      if (!resp.ok) return structuredHttpFailure(resp, 'run-not-found');
      const data = await resp.json();
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      // F11c: one-line hint for the per-run credential codes (stderr, so the
      // JSON body above stays machine-readable).
      const hint = runCredentialErrorHint(data?.errorCode);
      if (hint) console.error(hint);
      return;
    }
    case 'result-package': {
      const id = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS)[0];
      if (!id) {
        console.error(publicCliHelp('Usage: od run result-package <runId> [--json]'));
        process.exit(2);
      }
      const resp = await fetch(`${base}/api/runs/${encodeURIComponent(id)}/result-package`, {
        headers: workspaceHeaders,
      });
      if (!resp.ok) return structuredHttpFailure(resp, 'run-not-found');
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const run = data?.run ?? {};
      const workspace = data?.workspace ?? {};
      const storage = workspace.storage ?? {};
      const provenance = workspace.provenance ?? null;
      console.log(`run\t${run.id ?? id}\t${run.status ?? '-'}`);
      console.log(`workspace\t${storage.kind ?? '-'}\t${storage.baseDir ?? '-'}`);
      console.log(`provenance\t${provenance?.kind ?? '-'}\twriteback=${provenance?.writeback ?? '-'}`);
      console.log(`project\t${data?.project?.id ?? '-'}\tfiles=${data?.project?.fileCount ?? 0}`);
      if (data?.strategyTask) {
        console.log(`task\t${data.strategyTask.taskExecutionId}\tactive=${data.strategyTask.activeRunId}\toutcome=${data.strategyTask.outcome}`);
      }
      const artifacts = Array.isArray(data?.artifacts) ? data.artifacts : [];
      for (const artifact of artifacts) {
        console.log(`artifact\t${artifact.file ?? '-'}\t${artifact.kind ?? '-'}\t${artifact.title ?? '-'}`);
      }
      return;
    }
    case 'cancel': {
      const id = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS)[0];
      if (!id) {
        console.error(publicCliHelp('Usage: od run cancel <runId>'));
        process.exit(2);
      }
      const resp = await fetch(`${base}/api/runs/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
        headers: workspaceHeaders,
      });
      if (!resp.ok) return structuredHttpFailure(resp, 'run-not-found');
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const canceledRun = data?.run ?? {};
      console.log(`[run] cancelled ${canceledRun.id ?? id}`);
      if (canceledRun.strategyTask) {
        console.log(`task\t${canceledRun.strategyTask.taskExecutionId}\tactive=${canceledRun.strategyTask.activeRunId}\toutcome=${canceledRun.strategyTask.outcome}`);
      }
      return;
    }
    // B11 「引导对话」. The dual of `cancel`: the turn is NOT stopped, the text is
    // written onto the agent child's still-open stdin so the model reads it
    // mid-turn. Long instructions go through --prompt-file <path|-> so a
    // heredoc / jq pipeline stays clean (same contract as `od automation`).
    case 'steer': {
      const id = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS)[0];
      const text = (
        (typeof flags.message === 'string' && flags.message.length > 0
          ? flags.message
          : await readPromptFromFlags(flags)) ?? ''
      ).trim();
      if (!id || !text) {
        console.error(
          'Usage: od run steer <runId> --message "<text>" [--json]\n'
          + '       od run steer <runId> --prompt-file <path|-> [--json]',
        );
        process.exit(2);
      }
      const resp = await fetch(`${base}/api/runs/${encodeURIComponent(id)}/steer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...workspaceHeaders },
        body: JSON.stringify({ text }),
      });
      if (!resp.ok) return structuredHttpFailure(resp, 'run-not-found');
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      // Clean stdout stays machine-chainable; the hint goes to stderr.
      process.stderr.write('[run] delivered into the running turn — the agent keeps its work\n');
      console.log(`${id}\t${data?.messageId ?? ''}\t${data?.run?.status ?? '-'}`);
      return;
    }
    case 'continue': {
      const id = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS)[0];
      if (!id) {
        console.error(publicCliHelp('Usage: od run continue <runId> [--message "<text>"] [--follow] [--json]'));
        process.exit(2);
      }
      const statusResp = await fetch(`${base}/api/runs/${encodeURIComponent(id)}`, {
        headers: workspaceHeaders,
      });
      if (!statusResp.ok) return structuredHttpFailure(statusResp, 'run-not-found');
      const status = await statusResp.json();
      if (status?.resumable !== true) {
        const payload = {
          error: {
            code: 'run-not-resumable',
            message: `Run ${id} does not have a safe recoverable native session.`,
          },
        };
        if (flags.json) process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
        else console.error(payload.error.message);
        process.exit(1);
      }
      if (!status.projectId || !status.conversationId) {
        const payload = {
          error: {
            code: 'run-missing-context',
            message: `Run ${id} is missing project or conversation context.`,
          },
        };
        if (flags.json) process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
        else console.error(payload.error.message);
        process.exit(1);
      }
      const message = await readRunMessageFromFlags(flags, RESUME_CONTINUE_PROMPT);
      const body = {
        projectId: status.projectId,
        conversationId: status.conversationId,
        message,
        // This message is a continuation directive, not a self-contained
        // request, and this command ships no transcript with it. Declaring that
        // lets the daemon — the only layer that knows whether the stored
        // session survived its model/cwd/cursor guard — decide whether to send
        // the directive alone or reseed the original request alongside it.
        resumeContinuation: true,
        analyticsHints: { entryFrom: 'resume_continue' },
        ...(status.agentId ? { agentId: status.agentId } : {}),
      };
      const data = await postJsonToDaemon(base, '/api/runs', body, workspaceHeaders);
      if (flags.json && !flags.follow) {
        return process.stdout.write(JSON.stringify({
          ...data,
          continuedFromRunId: id,
        }, null, 2) + '\n');
      }
      console.log(`[run] continued ${id} as ${data.runId}`);
      if (flags.follow) await streamRunEvents(base, data.runId, workspaceHeaders);
      return;
    }
    case 'watch': {
      const id = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS)[0];
      if (!id) {
        console.error(publicCliHelp('Usage: od run watch <runId>'));
        process.exit(2);
      }
      await streamRunEvents(base, id, workspaceHeaders);
      return;
    }
    case 'redesign': {
      const parts = collectCliPositionals(rest, PROJECT_RESOURCE_STRING_FLAGS);
      const promptFromArgs = parts.join(' ').trim();
      const defaultMessage =
        'Use the redesign-existing-projects skill. Audit the current UI first, then redesign it to premium quality without breaking functionality. Preserve the existing product structure, routes, and behavior.';
      const message = await readRunMessageFromFlags(
        flags,
        promptFromArgs || defaultMessage,
      );
      const skillId = flags.skill ?? 'redesign-existing-projects';
      const designSystemId = flags['design-system'] ?? 'dce6';
      let projectId = flags.project;
      let conversationId = flags.conversation;
      let imported = null;

      if (!projectId) {
        const folderPath = await resolveFolderPathForCli(flags.path ?? flags.dir);
        imported = await postImportFolderToDaemon(base, {
          baseDir:        folderPath,
          name:           typeof flags.name === 'string' && flags.name.length > 0
            ? flags.name
            : await basenameForCli(folderPath),
          skillId,
          designSystemId,
        }, folderPath, workspaceHeaders);
        projectId = imported.project?.id;
        conversationId = conversationId ?? imported.conversationId;
        if (!projectId) {
          console.error('POST /api/import/folder did not return project.id');
          process.exit(1);
        }
        if (!flags.json || flags.follow) {
          console.log(`[project] imported ${projectId} from ${folderPath} (conversation ${conversationId ?? '-'})`);
        }
      }

      const body = {
        projectId,
        ...(conversationId ? { conversationId } : {}),
        ...(message ? { message } : {}),
        skillId,
        designSystemId,
        ...(flags.agent ? { agentId: flags.agent } : {}),
        ...(flags.model ? { model: flags.model } : {}),
        ...(flags['service-tier'] ? { serviceTier: flags['service-tier'] } : {}),
      };
      const data = await postJsonToDaemon(base, '/api/runs', body, workspaceHeaders);
      if (flags.json && !flags.follow) {
        return process.stdout.write(JSON.stringify({
          ...data,
          project: imported?.project ?? null,
          conversationId: conversationId ?? null,
        }, null, 2) + '\n');
      }
      console.log(`[run] started ${data.runId}`);
      if (flags.follow) await streamRunEvents(base, data.runId, workspaceHeaders);
      return;
    }
    case 'start': {
      if (!flags.project) {
        console.error('--project <projectId> is required');
        process.exit(2);
      }
      const body = { projectId: flags.project };
      if (flags.conversation) body.conversationId = flags.conversation;
      if (typeof flags.quote === 'string' && flags.quote) {
        // 引用: the same `conversationReferences` the web's quote chips send.
        body.conversationReferences = splitCommaSeparatedIds(flags.quote).map((entry) => {
          const [conversationId, messageId] = entry.split(':');
          return messageId ? { conversationId, messageId } : { conversationId };
        });
      }
      const message = await readRunMessageFromFlags(flags);
      if (message) body.message = message;
      if (flags.plugin) body.pluginId = flags.plugin;
      if (flags.skill) {
        const selectedSkillIds = splitCommaSeparatedIds(flags.skill);
        if (selectedSkillIds.length === 1) body.skillId = selectedSkillIds[0];
        if (selectedSkillIds.length > 1) {
          body.skillId = selectedSkillIds[0];
          body.skillIds = selectedSkillIds;
        }
      }
      if (flags['design-system']) body.designSystemId = flags['design-system'];
      if (flags.agent) body.agentId = flags.agent;
      if (flags.model) body.model = flags.model;
      if (flags['service-tier']) body.serviceTier = flags['service-tier'];
      if (flags.inputs) {
        try { body.pluginInputs = JSON.parse(flags.inputs); } catch (err) {
          console.error(`--inputs must be valid JSON: ${err.message}`);
          process.exit(2);
        }
      }
      if (flags['grant-caps']) {
        body.grantCaps = String(flags['grant-caps']).split(',').map((c) => c.trim()).filter(Boolean);
      }
      if (flags['snapshot-id']) body.appliedPluginSnapshotId = flags['snapshot-id'];
      if (flags['task-execution']) body.taskExecutionId = flags['task-execution'];
      if (flags['client-request-id']) body.clientRequestId = flags['client-request-id'];
      const resp = await fetch(`${base}/api/runs`, {
        method:  'POST',
        headers: { 'content-type': 'application/json', ...workspaceHeaders },
        body:    JSON.stringify(body),
        redirect: 'error',
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        if (resp.status === 409 && data?.error?.code === 'capabilities-required') {
          return exitWithStructuredError({
            code:    'capabilities-required',
            message: data.error.message,
            data:    data.error.data,
          });
        }
        if (resp.status === 422 && data?.error?.code === 'missing-input') {
          return exitWithStructuredError({
            code:    'missing-input',
            message: data.error.message,
            data:    data.error.data,
          });
        }
        console.error(`POST /api/runs failed: ${resp.status} ${JSON.stringify(data)}`);
        process.exit(1);
      }
      if (flags.json && !flags.follow) {
        return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      }
      console.log(`[run] started ${data.runId}`);
      if (flags.follow) await streamRunEvents(base, data.runId, workspaceHeaders);
      return;
    }
    default:
      console.error(`unknown subcommand: od run ${sub}`);
      process.exit(2);
  }
}

// Stream the SSE events at /api/runs/:id/events as ND-JSON on stdout.
// Each line is one event: { event, data } so a code agent can parse it
// without needing an SSE library.
async function streamRunEvents(base, initialRunId, workspaceHeaders = {}) {
  let runId = initialRunId;
  const visited = new Set();
  const fail = (message) => { throw new Error(`run watch failed: ${message}`); };
  const readStatus = async (id) => {
    const response = await fetch(`${base}/api/runs/${encodeURIComponent(id)}`, { headers: workspaceHeaders });
    if (!response.ok) fail(`status ${response.status} for ${id}`);
    const status = await response.json();
    if (status?.id !== id) fail(`status Run identity changed for ${id}`);
    return status;
  };
  const mappedRunIndex = (payload, id) => {
    const mappings = payload?.strategyTask?.runMappings;
    if (!Array.isArray(mappings)) return null;
    const ids = new Set();
    const indices = new Set();
    for (const mapping of mappings) {
      if (!mapping || typeof mapping.runId !== 'string' || !mapping.runId
        || !Number.isInteger(mapping.taskRunIndex) || mapping.taskRunIndex < 0
        || ids.has(mapping.runId) || indices.has(mapping.taskRunIndex)) {
        fail(`invalid strategy Run mappings at ${id}`);
      }
      ids.add(mapping.runId);
      indices.add(mapping.taskRunIndex);
    }
    return mappings.find((mapping) => mapping.runId === id)?.taskRunIndex ?? null;
  };
  const historicalStrategySuccessor = (endPayload, status, id) => {
    const previous = endPayload?.strategyTask;
    const current = status?.strategyTask;
    if (!previous || !current || previous.taskExecutionId !== current.taskExecutionId
      || typeof previous.nextRunId !== 'string' || previous.nextRunId === id) return null;
    const sourceIndex = mappedRunIndex(endPayload, id);
    const nextIndex = mappedRunIndex(endPayload, previous.nextRunId);
    const currentSourceIndex = mappedRunIndex(status, id);
    const activeIndex = mappedRunIndex(status, current.activeRunId);
    if (sourceIndex === null || nextIndex === null || currentSourceIndex === null
      || activeIndex === null) return null;
    if (sourceIndex !== currentSourceIndex || nextIndex !== sourceIndex + 1 || nextIndex > activeIndex) {
      fail(`historical strategy successor disagrees with current Run mappings at ${id}`);
    }
    return { runId: previous.nextRunId, taskRunIndex: nextIndex };
  };
  try {
    while (true) {
      if (visited.has(runId)) {
        fail(`cyclic Run chain at ${runId}`);
      }
      visited.add(runId);
      const resp = await fetch(`${base}/api/runs/${encodeURIComponent(runId)}/events`, {
        headers: { accept: 'text/event-stream', ...workspaceHeaders },
      });
      if (!resp.ok || !resp.body) {
        fail(`events ${resp.status} for ${runId}`);
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let nextRunId = null;
      let ended = false;
      let endPayload = null;
      try {
        while (!ended) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() ?? '';
          for (const block of blocks) {
            const lines = block.split('\n');
            const eventLine = lines.find((l) => l.startsWith('event: '));
            const dataLines = lines
              .filter((line) => line.startsWith('data: '))
              .map((line) => line.slice('data: '.length));
            const event = eventLine ? eventLine.slice('event: '.length) : 'message';
            const dataRaw = dataLines.join('\n');
            let parsed;
            try { parsed = JSON.parse(dataRaw); } catch { parsed = dataRaw; }
            process.stdout.write(JSON.stringify({ event, data: parsed }) + '\n');
            if (event !== 'end') continue;
            endPayload = parsed;
            ended = true;
            break;
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      // A closed connection is not proof of completion; recover authenticated status.
      const status = endPayload?.strategyTask || !ended ? await readStatus(runId) : null;
      const task = (status ?? endPayload)?.strategyTask;
      if (task) {
        if (!['succeeded', 'failed', 'canceled'].includes(status?.status)) fail(`Run ${runId} has not ended`);
        const historical = ended ? historicalStrategySuccessor(endPayload, status, runId) : null;
        const candidate = historical?.runId ?? (task.activeRunId !== runId ? task.activeRunId : task.nextRunId);
        if (typeof candidate === 'string' && candidate.length > 0 && candidate !== runId) {
          nextRunId = candidate;
          if (visited.has(nextRunId)) fail(`cyclic Run chain at ${nextRunId}`);
          const nextStatus = await readStatus(nextRunId);
          if (nextStatus.strategyTask?.taskExecutionId !== task.taskExecutionId) fail(`strategy execution changed at ${nextRunId}`);
          if (historical && mappedRunIndex(nextStatus, nextRunId) !== historical.taskRunIndex) {
            fail(`historical strategy successor position changed at ${nextRunId}`);
          }
        }
      }
      if (!ended && !['succeeded', 'failed', 'canceled'].includes(status?.status)) fail(`stream closed before Run ${runId} ended`);
      if (!nextRunId) return;
      runId = nextRunId;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

// `od shell --project <id>` opens an interactive PTY rooted at the project's
// working directory and attaches to it. This is the CLI parity for the web
// Terminal tab — both surfaces drive `/api/projects/:id/terminals`. Output
// streams down over SSE; local keystrokes are POSTed back up to /stdin. When
// stdin is a TTY we flip it into raw mode so the remote shell sees per-key
// bytes (ctrl-c, arrows, tab) instead of line-buffered input.
async function runShell(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od shell --project <projectId> [--shell <path>] [--json]
                                  Open an interactive shell in the project's
                                  working directory and attach to it.

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --json               Print the created terminal session as JSON and exit
                       (does not attach).`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const flags = parseFlags(args, {
    string: PROJECT_RESOURCE_STRING_FLAGS,
    boolean: PROJECT_BOOLEAN_FLAGS,
  });
  if (!flags.project) {
    console.error('--project <projectId> is required');
    process.exit(2);
  }
  const base = (await projectDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};
  const body = {};
  if (flags.shell) body.shell = flags.shell;
  if (process.stdout.columns) body.cols = process.stdout.columns;
  if (process.stdout.rows) body.rows = process.stdout.rows;
  const createResp = await fetch(
    `${base}/api/projects/${encodeURIComponent(flags.project)}/terminals`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...workspaceHeaders },
      body: JSON.stringify(body),
    },
  );
  if (!createResp.ok) return structuredHttpFailure(createResp, 'project-not-found');
  const created = await createResp.json();
  if (flags.json) {
    return process.stdout.write(JSON.stringify(created, null, 2) + '\n');
  }
  const terminalId = created?.terminal?.id;
  if (!terminalId) {
    console.error('terminal create returned no id');
    process.exit(1);
  }
  await attachTerminal(base, flags.project, terminalId, workspaceHeaders);
}

// Bridge a local TTY to a remote PTY session: SSE `data` events → stdout,
// local stdin bytes → POST /stdin, terminal resize → POST /resize. Resolves
// when the remote shell emits its `exit` event.
async function attachTerminal(base, projectId, terminalId, workspaceHeaders = {}) {
  const termPath = `${base}/api/projects/${encodeURIComponent(projectId)}/terminals/${encodeURIComponent(terminalId)}`;
  const isRawTty = Boolean(process.stdin.isTTY && process.stdin.setRawMode);
  if (isRawTty) process.stdin.setRawMode(true);
  process.stdin.resume();

  const onInput = (chunk) => {
    fetch(`${termPath}/stdin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...workspaceHeaders },
      body: JSON.stringify({ data: chunk.toString('utf8') }),
    }).catch(() => {});
  };
  process.stdin.on('data', onInput);

  const onResize = () => {
    fetch(`${termPath}/resize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...workspaceHeaders },
      body: JSON.stringify({ cols: process.stdout.columns, rows: process.stdout.rows }),
    }).catch(() => {});
  };
  process.stdout.on('resize', onResize);

  const restore = () => {
    process.stdin.off('data', onInput);
    process.stdout.off('resize', onResize);
    if (isRawTty) {
      try { process.stdin.setRawMode(false); } catch { /* ignore */ }
    }
    process.stdin.pause();
  };

  try {
    const resp = await fetch(`${termPath}/stream`, {
      headers: { accept: 'text/event-stream', ...workspaceHeaders },
    });
    if (!resp.ok || !resp.body) {
      console.error(`shell attach failed: ${resp.status}`);
      process.exit(1);
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        const lines = block.split('\n');
        const eventLine = lines.find((l) => l.startsWith('event: '));
        const dataLine = lines.find((l) => l.startsWith('data: '));
        const event = eventLine ? eventLine.slice('event: '.length) : 'message';
        const dataRaw = dataLine ? dataLine.slice('data: '.length) : '';
        let parsed;
        try { parsed = JSON.parse(dataRaw); } catch { parsed = dataRaw; }
        if (event === 'data' && parsed && typeof parsed.data === 'string') {
          process.stdout.write(parsed.data);
        } else if (event === 'exit') {
          restore();
          process.exit(typeof parsed?.code === 'number' ? parsed.code : 0);
        }
      }
    }
  } finally {
    restore();
  }
}

function parseProjectFileVersionSourceFlag(raw) {
  if (raw == null) return null;
  if (raw === 'ai' || raw === 'manual' || raw === 'restore') return raw;
  console.error(`Invalid --source "${String(raw)}". Expected one of: ai, manual, restore.`);
  process.exit(2);
}

async function runFiles(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od files list   <projectId>                  List files in a project.
  od files read   <projectId> <relpath>        Stream file bytes to stdout.
  od files write  <projectId> <relpath> [< stdin]
                                               Write content from stdin.
  od files upload <projectId> <localpath> [--as <relpath> | --attachment]
                                               Upload a local file (default: the
                                               project root under its own name).
                                               --attachment stores it like a chat
                                               attachment: in attachments/, a
                                               clash gets -1, -2, ….
  od files delete <projectId> <name>           Delete a project file.
  od files diff   <projectId> <relpathA> [<relpathB> | --against -]
                                               Print a unified diff.
  od files versions <projectId> <relpath>      List saved HTML versions.
  od files version-read <projectId> <relpath> <versionId>
                                               Stream one saved HTML version.
  od files version-create <projectId> <relpath>
                                               Save the current HTML as a version.
  od files version-restore <projectId> <relpath> <versionId>
                                               Restore a saved HTML as a new current version.

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --workspace <id>     Exact Workspace for bound project requests.
  --workspace-member <id>
                       Exact caller membership for bound project requests.
  --prompt-file <path|->  Read a version prompt from file/stdin where supported.
  --source <ai|manual|restore>
                       Version provenance where supported.
  --json               Emit raw JSON.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const sub = args[0];
  const rest = args.slice(1);
  const flags = parseFlags(rest, {
    string: PROJECT_RESOURCE_STRING_FLAGS,
    boolean: FILES_BOOLEAN_FLAGS,
  });
  const base = (await projectDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders =
    workspaceHeadersFromExplicitFlags(flags) ?? {};
  switch (sub) {
    case 'list': {
      const id = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS)[0];
      if (!id) {
        console.error(publicCliHelp('Usage: od files list <projectId>'));
        process.exit(2);
      }
      const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/files`, {
        headers: workspaceHeaders,
      });
      if (!resp.ok) return structuredHttpFailure(resp, 'project-not-found');
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const files = Array.isArray(data?.files) ? data.files : [];
      for (const f of files) console.log(`${f.size}\t${f.name ?? f.path}`);
      // #70: what the list hides (and versions leave out), on stderr so piped output stays a file list.
      const hidden = Array.isArray(data?.ignoredDirectories) ? data.ignoredDirectories : [];
      if (hidden.length > 0) console.error(`hidden and not versioned: ${hidden.map((dir) => `${dir}/`).join(', ')}`);
      return;
    }
    case 'read': {
      const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
      const [id, rel] = positional;
      if (!id || !rel) {
        console.error(publicCliHelp('Usage: od files read <projectId> <relpath>'));
        process.exit(2);
      }
      const resp = await fetch(
        `${base}/api/projects/${encodeURIComponent(id)}/files/${rel.split('/').map(encodeURIComponent).join('/')}`,
        { headers: workspaceHeaders },
      );
      if (!resp.ok) return structuredHttpFailure(resp, 'project-not-found');
      const buf = Buffer.from(await resp.arrayBuffer());
      process.stdout.write(buf);
      return;
    }
    case 'upload': {
      const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
      const [id, localPath] = positional;
      if (!id || !localPath) {
        console.error(publicCliHelp('Usage: od files upload <projectId> <localpath> [--as <relpath> | --attachment]'));
        process.exit(2);
      }
      const buf = readFileSync(localPath);
      const explicitAs = typeof flags.as === 'string' && flags.as.length > 0;
      if (flags.attachment && explicitAs) {
        console.error(publicCliHelp('od files upload: --as and --attachment cannot be combined.'));
        process.exit(2);
      }
      if (flags.attachment) {
        // Same rule as the chat composer: the multipart upload route, into
        // attachments/, collision-safe names chosen by the daemon.
        const form = new FormData();
        form.append('dir', CHAT_ATTACHMENTS_DIR);
        form.append('files', new Blob([buf]), basename(localPath));
        const uploadResp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/upload`, {
          method: 'POST',
          headers: { ...workspaceHeaders },
          body: form,
        });
        if (!uploadResp.ok) return structuredHttpFailure(uploadResp);
        const uploaded = await uploadResp.json();
        if (flags.json) return process.stdout.write(JSON.stringify(uploaded, null, 2) + '\n');
        const stored = uploaded?.files?.[0];
        console.log(`[files] uploaded ${stored?.path ?? stored?.name ?? basename(localPath)}`);
        return;
      }
      const desiredName = explicitAs ? flags.as : basename(localPath);
      const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/files`, {
        method:  'POST',
        headers: { 'content-type': 'application/json', ...workspaceHeaders },
        body:    JSON.stringify({
          name: desiredName,
          content: buf.toString('base64'),
          encoding: 'base64',
        }),
      });
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      if (data?.versionWarning?.message) console.error(`[files] warning: ${data.versionWarning.message}`);
      console.log(`[files] uploaded ${data?.file?.name ?? desiredName}`);
      return;
    }
    case 'write': {
      const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
      const [id, rel] = positional;
      if (!id || !rel) {
        console.error(publicCliHelp('Usage: od files write <projectId> <relpath> [< stdin]'));
        process.exit(2);
      }
      // Read stdin synchronously into a buffer.
      let chunks = [];
      try {
        const stdin = readFileSync(0);
        chunks = [stdin];
      } catch (err) {
        console.error(`stdin read failed: ${err.message ?? err}`);
        process.exit(1);
      }
      const body = Buffer.concat(chunks);
      const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/files`, {
        method:  'POST',
        headers: { 'content-type': 'application/json', ...workspaceHeaders },
        body:    JSON.stringify({
          name: rel,
          content: body.toString('utf8'),
          encoding: 'utf8',
        }),
      });
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      if (data?.versionWarning?.message) console.error(`[files] warning: ${data.versionWarning.message}`);
      console.log(`[files] wrote ${data?.file?.name ?? rel}`);
      return;
    }
    case 'delete': {
      const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
      const [id, name] = positional;
      if (!id || !name) {
        console.error(publicCliHelp('Usage: od files delete <projectId> <name>'));
        process.exit(2);
      }
      const resp = await fetch(
        `${base}/api/projects/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`,
        { method: 'DELETE', headers: workspaceHeaders },
      );
      if (!resp.ok) return structuredHttpFailure(resp);
      console.log(`[files] deleted ${name}`);
      return;
    }
    case 'diff': {
      const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
      const [id, relA, relB] = positional;
      const against = typeof flags.against === 'string' ? flags.against : null;
      if (!id || !relA || (!relB && !against) || (relB && against)) {
        console.error(publicCliHelp('Usage: od files diff <projectId> <relpathA> [<relpathB> | --against -]'));
        process.exit(2);
      }
      const left = await fetchProjectFileText(base, id, relA, workspaceHeaders);
      const rightLabel = against ?? relB;
      const right = against === '-'
        ? await readStdinUtf8()
        : await fetchProjectFileText(base, id, rightLabel, workspaceHeaders);
      const diff = createUnifiedDiff(`a/${relA}`, `b/${rightLabel}`, left, right);
      if (flags.json) return process.stdout.write(JSON.stringify({ diff }, null, 2) + '\n');
      process.stdout.write(diff);
      return;
    }
    case 'versions': {
      const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
      const [id, rel] = positional;
      if (!id || !rel) {
        console.error(publicCliHelp('Usage: od files versions <projectId> <relpath>'));
        process.exit(2);
      }
      const resp = await fetch(
        `${base}/api/projects/${encodeURIComponent(id)}/files/${encodeProjectRelpath(rel)}/versions`,
        { headers: workspaceHeaders },
      );
      if (!resp.ok) return structuredHttpFailure(resp, 'project-not-found');
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const versions = Array.isArray(data?.versions) ? data.versions : [];
      for (const version of versions) {
        const marker = version.current ? '*' : ' ';
        const prompt = typeof version.prompt === 'string' && version.prompt.trim()
          ? version.prompt.trim().replace(/\s+/g, ' ').slice(0, 96)
          : '-';
        const createdAt = Number.isFinite(Number(version.createdAt))
          ? new Date(Number(version.createdAt)).toISOString()
          : '-';
        console.log(`${marker}\tv${version.version ?? '-'}\t${version.source ?? '-'}\t${createdAt}\t${version.id ?? '-'}\t${prompt}`);
      }
      return;
    }
    case 'version-read': {
      const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
      const [id, rel, versionId] = positional;
      if (!id || !rel || !versionId) {
        console.error(publicCliHelp('Usage: od files version-read <projectId> <relpath> <versionId>'));
        process.exit(2);
      }
      const resp = await fetch(
        `${base}/api/projects/${encodeURIComponent(id)}/files/${encodeProjectRelpath(rel)}/versions/${encodeURIComponent(versionId)}`,
        { headers: workspaceHeaders },
      );
      if (!resp.ok) return structuredHttpFailure(resp, 'project-not-found');
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      process.stdout.write(String(data?.content ?? ''));
      return;
    }
    case 'version-create': {
      const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
      const [id, rel] = positional;
      if (!id || !rel) {
        console.error(publicCliHelp('Usage: od files version-create <projectId> <relpath> [--prompt <text> | --prompt-file <path|->] [--label <text>] [--source <ai|manual|restore>]'));
        process.exit(2);
      }
      const source = parseProjectFileVersionSourceFlag(flags.source);
      const prompt = await readPromptFromFlags(flags);
      const body = {};
      if (prompt !== null) body.prompt = prompt;
      if (typeof flags.label === 'string' && flags.label.length > 0) body.label = flags.label;
      if (source) body.source = source;
      const resp = await fetch(
        `${base}/api/projects/${encodeURIComponent(id)}/files/${encodeProjectRelpath(rel)}/versions`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...workspaceHeaders },
          body: JSON.stringify(body),
        },
      );
      if (!resp.ok) return structuredHttpFailure(resp, 'project-not-found');
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      console.log(`[files] saved ${rel} as version ${data?.version?.version ?? data?.version?.id ?? '-'}`);
      return;
    }
    case 'version-restore': {
      const positional = positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS);
      const [id, rel, versionId] = positional;
      if (!id || !rel || !versionId) {
        console.error(publicCliHelp('Usage: od files version-restore <projectId> <relpath> <versionId> [--prompt <text> | --prompt-file <path|->]'));
        process.exit(2);
      }
      const prompt = await readPromptFromFlags(flags);
      const body = {};
      if (prompt !== null) body.prompt = prompt;
      const resp = await fetch(
        `${base}/api/projects/${encodeURIComponent(id)}/files/${encodeProjectRelpath(rel)}/versions/${encodeURIComponent(versionId)}/restore`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...workspaceHeaders },
          body: JSON.stringify(body),
        },
      );
      if (!resp.ok) return structuredHttpFailure(resp, 'project-not-found');
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      if (data?.versionWarning?.message) console.error(`[files] warning: ${data.versionWarning.message}`);
      console.log(`[files] restored ${rel} as version ${data?.version?.version ?? data?.version?.id ?? '-'}`);
      return;
    }
    default:
      console.error(`unknown subcommand: od files ${sub}`);
      process.exit(2);
  }
}

function encodeProjectRelpath(rel) {
  return String(rel).split('/').map(encodeURIComponent).join('/');
}

async function fetchProjectFileText(base, id, rel, headers = {}) {
  const resp = await fetch(
    `${base}/api/projects/${encodeURIComponent(id)}/files/${encodeProjectRelpath(rel)}`,
    { headers },
  );
  if (!resp.ok) return structuredHttpFailure(resp, 'project-not-found');
  const buf = Buffer.from(await resp.arrayBuffer());
  return buf.toString('utf8');
}

async function readStdinUtf8() {
  const fs = await import('node:fs');
  return fs.readFileSync(0, 'utf8');
}

async function mintCliImportToken(baseDir) {
  const client = SidecarFactory.connectInherited();
  if (client == null) return null;
  let result;
  try {
    result = await client.invoke(APP_KEYS.DAEMON, SIDECAR_MESSAGES.MINT_IMPORT_TOKEN, { baseDir }, { timeoutMs: 800 });
  } catch {
    return null;
  }
  if (result?.ok === true && typeof result.token === 'string' && result.token.length > 0) {
    return result.token;
  }
  if (result?.ok === false && result.code === 'DESKTOP_AUTH_PENDING') {
    exitWithStructuredError({
      code: 'desktop-auth-pending',
      message: result.message ?? 'desktop auth required but secret not yet registered',
      data: { retryable: result.retryable === true },
    });
  }
  return null;
}

function createUnifiedDiff(leftLabel, rightLabel, leftText, rightText) {
  if (leftText === rightText) return '';
  const leftLines = splitDiffLines(leftText);
  const rightLines = splitDiffLines(rightText);
  let prefix = 0;
  while (
    prefix < leftLines.length
    && prefix < rightLines.length
    && leftLines[prefix] === rightLines[prefix]
  ) {
    prefix++;
  }
  let leftEnd = leftLines.length;
  let rightEnd = rightLines.length;
  while (
    leftEnd > prefix
    && rightEnd > prefix
    && leftLines[leftEnd - 1] === rightLines[rightEnd - 1]
  ) {
    leftEnd--;
    rightEnd--;
  }
  const oldMid = leftLines.slice(prefix, leftEnd);
  const newMid = rightLines.slice(prefix, rightEnd);
  const body = diffLineBody(oldMid, newMid);
  if (body.length === 0) {
    body.push(...oldMid.map((line) => diffLine('-', line)), ...newMid.map((line) => diffLine('+', line)));
  }
  const oldStart = oldMid.length === 0 ? prefix : prefix + 1;
  const newStart = newMid.length === 0 ? prefix : prefix + 1;
  return [
    `--- ${leftLabel}`,
    `+++ ${rightLabel}`,
    `@@ -${formatDiffRange(oldStart, oldMid.length)} +${formatDiffRange(newStart, newMid.length)} @@`,
    ...body,
  ].join('\n') + '\n';
}

function splitDiffLines(text) {
  const value = String(text);
  if (value.length === 0) return [];
  return value.match(/.*?(?:\r\n|\n|\r|$)/gs).filter((line) => line.length > 0);
}

function formatDiffRange(start, length) {
  return length === 1 ? String(start) : `${start},${length}`;
}

function diffLineBody(oldLines, newLines) {
  if (oldLines.length === 0) return newLines.map((line) => diffLine('+', line));
  if (newLines.length === 0) return oldLines.map((line) => diffLine('-', line));
  if (oldLines.length * newLines.length > 1_000_000) {
    return [...oldLines.map((line) => diffLine('-', line)), ...newLines.map((line) => diffLine('+', line))];
  }
  const width = newLines.length + 1;
  const lcs = Array.from(
    { length: oldLines.length + 1 },
    () => new Uint32Array(width),
  );
  for (let i = oldLines.length - 1; i >= 0; i--) {
    for (let j = newLines.length - 1; j >= 0; j--) {
      lcs[i][j] = oldLines[i] === newLines[j]
        ? lcs[i + 1][j + 1] + 1
        : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < oldLines.length && j < newLines.length) {
    if (oldLines[i] === newLines[j]) {
      out.push(diffLine(' ', oldLines[i]));
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push(diffLine('-', oldLines[i]));
      i++;
    } else {
      out.push(diffLine('+', newLines[j]));
      j++;
    }
  }
  while (i < oldLines.length) out.push(diffLine('-', oldLines[i++]));
  while (j < newLines.length) out.push(diffLine('+', newLines[j++]));
  return out;
}

function diffLine(prefix, line) {
  const value = String(line);
  if (value.endsWith('\r\n')) return `${prefix}${renderDiffLineContent(value.slice(0, -1))}`;
  if (value.endsWith('\n')) return `${prefix}${renderDiffLineContent(value.slice(0, -1))}`;
  if (value.endsWith('\r')) return `${prefix}${renderDiffLineContent(value)}`;
  return `${prefix}${renderDiffLineContent(value)}\n\\ No newline at end of file`;
}

function renderDiffLineContent(value) {
  return String(value).replace(/\r/g, '\\r');
}

// `od templates …` is the headless face of NewProjectPanel /
// ExamplesTab — same /api/templates store, same DTO shapes. External
// agents (hermes-agent, openclaw, custom bots) use these to snapshot a
// project as a reusable starting point, list everything the user has
// saved, or drop one that is no longer needed. The web UI and the CLI
// share the daemon HTTP layer so neither can drift out of step.
async function runTemplates(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od templates list                                  List user-saved templates.
  od templates save  <projectId> --name <name>      Snapshot a project's current
                                                    files as a new template.
                     [--description <text>]
  od templates delete <id>                          Delete a saved template by id.

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --json               Emit raw JSON.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const sub = args[0];
  const rest = args.slice(1);
  let flags;
  try {
    flags = parseFlags(rest, { string: TEMPLATES_STRING_FLAGS, boolean: TEMPLATES_BOOLEAN_FLAGS });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const base = (await cliDaemonBaseUrl(flags));
  // Extract positional arguments while stepping past `--flag value`
  // pairs for any string-valued template flag. Without this the id has
  // to be the very first token after the sub-verb, so a headless caller
  // that prefixes shared options (`od templates save --daemon-url ...
  // proj-1 --name Cards`) would hit the missing-id usage path before
  // ever reaching the daemon. Mirrors the `positionalArgs` helper in
  // `runAutomation`.
  const positionalArgs = (values) => {
    const out = [];
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      if (!value) continue;
      if (value.startsWith('--')) {
        const eq = value.indexOf('=');
        const key = eq >= 0 ? value.slice(2, eq) : value.slice(2);
        if (eq < 0 && TEMPLATES_STRING_FLAGS.has(key)) i++;
        continue;
      }
      if (value.startsWith('-')) continue;
      out.push(value);
    }
    return out;
  };
  switch (sub) {
    case 'list': {
      // Wrap every fetch in try/catch so the user sees a clean
      // "failed to reach daemon at <url>: <code>" error from
      // surfaceFetchError when the daemon isn't running. Without
      // this Node throws a raw `TypeError: fetch failed`, which
      // matches the pattern the rest of the CLI uses
      // (runAutomation, the project verbs, runResearch).
      let resp;
      try {
        resp = await fetch(`${base}/api/templates`);
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const templates = Array.isArray(data?.templates) ? data.templates : [];
      if (templates.length === 0) {
        console.log(publicCliHelp('No templates. Save one with `od templates save <projectId> --name "..."`.'));
        return;
      }
      for (const t of templates) console.log(`${t.id}\t${t.name}`);
      return;
    }
    case 'save': {
      // Pull <projectId> from anywhere among the positional args
      // (`positionalArgs` already skipped past `--flag value` pairs)
      // so callers can put shared options before or after the id.
      const projectId = positionalArgs(rest)[0] ?? '';
      if (!projectId) {
        console.error(publicCliHelp('Usage: od templates save <projectId> --name <name> [--description <text>]'));
        process.exit(2);
      }
      const name = typeof flags.name === 'string' ? flags.name.trim() : '';
      if (!name) {
        console.error('--name required');
        process.exit(2);
      }
      const body = { name, sourceProjectId: projectId };
      if (typeof flags.description === 'string' && flags.description.length > 0) {
        body.description = flags.description;
      }
      let resp;
      try {
        resp = await fetch(`${base}/api/templates`, {
          method:  'POST',
          headers: { 'content-type': 'application/json' },
          body:    JSON.stringify(body),
        });
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      // Templates POST returns 404 when sourceProjectId is unknown,
      // and 400 for body validation failures (missing name, too-long
      // fields). Both are reachable user errors with the daemon
      // already running, so default-classifying them as
      // `daemon-not-running` would send agents down the wrong recovery
      // branch. Map 404 → project-not-found and 400 → missing-input,
      // keep the default for 5xx so genuine daemon trouble still
      // surfaces as `daemon-not-running`.
      if (!resp.ok) {
        if (resp.status === 404) return structuredHttpFailure(resp, 'project-not-found');
        if (resp.status === 400) return structuredHttpFailure(resp, 'missing-input');
        return structuredHttpFailure(resp);
      }
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const id = data?.template?.id ?? '';
      const savedName = data?.template?.name ?? name;
      console.log(`[templates] saved ${savedName}${id ? ` (${id})` : ''}`);
      return;
    }
    case 'delete': {
      const id = positionalArgs(rest)[0] ?? '';
      if (!id) {
        console.error(publicCliHelp('Usage: od templates delete <id>'));
        process.exit(2);
      }
      let resp;
      try {
        resp = await fetch(`${base}/api/templates/${encodeURIComponent(id)}`, { method: 'DELETE' });
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      // The daemon route `DELETE /api/templates/:id` is intentionally
      // idempotent (returns `{ ok: true }` for unknown ids), so this
      // CLI verb mirrors that contract instead of inventing a
      // template-not-found exit code the production route never emits.
      // Any unexpected non-2xx still falls through to the generic
      // structured-failure envelope.
      if (!resp.ok) return structuredHttpFailure(resp);
      if (flags.json) {
        const data = await resp.json().catch(() => ({ ok: true }));
        return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      }
      console.log(`[templates] deleted ${id}`);
      return;
    }
    default:
      console.error(`unknown subcommand: od templates ${sub}`);
      process.exit(2);
  }
}

async function runConversation(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od conversation new  <projectId> [--title "<title>"] [--seed-from <cid>] [--fork-after <mid>] [--mode design|chat|plan]
                                           Create a conversation in a project.
                                           --seed-from copies another
                                           conversation's messages in (Side Chat).
                                           --fork-after stops the copy at one
                                           source message.
  od conversation list <projectId>           List conversations in a project as
                                           JSON (team projects: each carries
                                           \`owner\` { userId, name }).
  od conversation info <conversationId>      Print one conversation.

Team projects: a conversation belongs to the member who created it. Teammates
may read it; only its owner may rename, delete, send, steer or edit it, and a
teammate's write exits with CONVERSATION_NOT_OWNER. To continue a teammate's
conversation, fork it into your own:
  od conversation new <projectId> --seed-from <cid>
or quote it (or one message) into a turn of your own conversation:
  od run start --project <projectId> --conversation <mine> --quote <cid>[:<messageId>]

Common options:
  --daemon-url <url>         Design Loom daemon HTTP base.
  --workspace <id>           Explicit Workspace id for a bound project.
  --workspace-member <id>    Explicit Workspace member id for a bound project.
  --json                     Emit raw JSON.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const sub = args[0];
  const rest = args.slice(1);
  const conversationStringFlags =
    sub === 'new' || sub === 'list'
      ? PROJECT_RESOURCE_STRING_FLAGS
      : PROJECT_STRING_FLAGS;
  const flags = parseFlags(rest, {
    string: conversationStringFlags,
    boolean: PROJECT_BOOLEAN_FLAGS,
  });
  const base = (await projectDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders =
    sub === 'new' || sub === 'list'
      ? workspaceHeadersFromExplicitFlags(flags) ?? {}
      : {};
  switch (sub) {
    case 'new': {
      const [id] = positionalArgs(rest, conversationStringFlags);
      if (!id) {
        console.error(publicCliHelp('Usage: od conversation new <projectId> [--title "<title>"] [--seed-from <cid>] [--fork-after <mid>]'));
        process.exit(2);
      }
      const body = {};
      if (typeof flags.title === 'string') body.title = flags.title;
      const sessionMode = normalizeChatSessionModeFlag(flags.mode);
      if (sessionMode) body.sessionMode = sessionMode;
      if (typeof flags['seed-from'] === 'string' && flags['seed-from']) {
        body.seedFromConversationId = flags['seed-from'];
      }
      if (typeof flags['fork-after'] === 'string' && flags['fork-after']) {
        if (!body.seedFromConversationId) {
          console.error('--fork-after requires --seed-from');
          process.exit(2);
        }
        body.forkAfterMessageId = flags['fork-after'];
      }
      const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/conversations`, {
        method:  'POST',
        headers: { 'content-type': 'application/json', ...workspaceHeaders },
        body:    JSON.stringify(body),
      });
      if (!resp.ok) return structuredHttpFailure(resp, 'project-not-found');
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const conv = data.conversation;
      console.log(`[conversation] created ${conv?.id ?? '-'} (mode ${conv?.sessionMode ?? sessionMode ?? 'design'})`);
      return;
    }
    case 'list': {
      const id = positionalArgs(rest, conversationStringFlags)[0];
      if (!id) {
        console.error(publicCliHelp('Usage: od conversation list <projectId>'));
        process.exit(2);
      }
      const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/conversations`, {
        headers: workspaceHeaders,
      });
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      return;
    }
    case 'info': {
      const id = rest.find((a) => !a.startsWith('-'));
      if (!id) {
        console.error(publicCliHelp('Usage: od conversation info <conversationId>'));
        process.exit(2);
      }
      const resp = await fetch(`${base}/api/conversations/${encodeURIComponent(id)}`);
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      return;
    }
    default:
      console.error(`unknown subcommand: od conversation ${sub}`);
      process.exit(2);
  }
}

// ---------------------------------------------------------------------------
// Subcommand: od chat  (Side Chat — context-seeded conversations)
//
// `od chat new --project <id> [--seed-from <cid>] [--fork-after <mid>] [--title "<t>"] [--json]`
//   Creates a new conversation that inherits another conversation's context
//   by copying its messages, optionally truncating at one source message.
//   Mirrors the web chat fork action and POSTs to the same
//   /api/projects/:id/conversations endpoint the UI uses. This is the CLI half
//   of the dual-track surface for context-seeded conversations.
// ---------------------------------------------------------------------------

async function runChat(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od chat new --project <id> [--seed-from <cid>] [--fork-after <mid>] [--title "<title>"] [--mode design|chat|plan] [--json]
                                           Create a Side Chat — a new conversation
                                           that copies in another conversation's
                                           context (--seed-from). Use
                                           --fork-after to stop at one source
                                           message.

Common options:
  --daemon-url <url>         OpenDesign daemon HTTP base.
  --workspace <id>           Explicit Workspace id for the bound project.
  --workspace-member <id>    Explicit Workspace member id for the bound project.
  --json                     Emit raw JSON.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const sub = args[0];
  const rest = args.slice(1);
  const flags = parseFlags(rest, {
    string: PROJECT_RESOURCE_STRING_FLAGS,
    boolean: PROJECT_BOOLEAN_FLAGS,
  });
  const base = (await projectDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};
  switch (sub) {
    case 'new': {
      // Accept --project for parity with the rest of the project-scoped CLI,
      // or a bare positional id for convenience.
      const id = typeof flags.project === 'string' && flags.project
        ? flags.project
        : positionalArgs(rest, PROJECT_RESOURCE_STRING_FLAGS)[0];
      if (!id) {
        console.error(publicCliHelp('Usage: od chat new --project <id> [--seed-from <cid>] [--fork-after <mid>] [--title "<title>"]'));
        process.exit(2);
      }
      const body = {};
      if (typeof flags.title === 'string') body.title = flags.title;
      const sessionMode = normalizeChatSessionModeFlag(flags.mode);
      if (sessionMode) body.sessionMode = sessionMode;
      if (typeof flags['seed-from'] === 'string' && flags['seed-from']) {
        body.seedFromConversationId = flags['seed-from'];
      }
      if (typeof flags['fork-after'] === 'string' && flags['fork-after']) {
        if (!body.seedFromConversationId) {
          console.error('--fork-after requires --seed-from');
          process.exit(2);
        }
        body.forkAfterMessageId = flags['fork-after'];
      }
      const resp = await fetch(`${base}/api/projects/${encodeURIComponent(id)}/conversations`, {
        method:  'POST',
        headers: { 'content-type': 'application/json', ...workspaceHeaders },
        body:    JSON.stringify(body),
      });
      if (!resp.ok) return structuredHttpFailure(resp, 'project-not-found');
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const conv = data.conversation;
      const seeded = body.seedFromConversationId
        ? ` (seeded from ${body.seedFromConversationId})`
        : '';
      const forked = body.forkAfterMessageId
        ? ` through ${body.forkAfterMessageId}`
        : '';
      console.log(`[chat] created ${conv?.id ?? '-'}${conv?.title ? ` "${conv.title}"` : ''}${seeded}${forked} (mode ${conv?.sessionMode ?? sessionMode ?? 'design'})`);
      return;
    }
    default:
      console.error(`unknown subcommand: od chat ${sub}`);
      process.exit(2);
  }
}

// ---------------------------------------------------------------------------
// Subcommand: od daemon  (Phase 1.5 lifecycle, plan §6 / §3.F2)
//
// `od daemon start [--headless] [--serve-web] [--port <n>] [--host <addr>]`
//   - --headless: implies --no-open, never tries to launch a browser.
//                 The default `od` (no subcommand) keeps its
//                 desktop-friendly behaviour for back-compat.
//   - --serve-web: same as --headless but allows the Next.js bundle to
//                  serve over the existing port. v1 doesn't bundle a
//                  separate web port; the flag is reserved so downstream
//                  packaged callers can branch on it.
//
// `od daemon status [--json] [--daemon-url <url>]` calls /api/daemon/status.
// `od daemon stop   [--daemon-url <url>]`         calls POST /api/daemon/shutdown.
// ---------------------------------------------------------------------------

async function runDaemon(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od daemon start [--headless] [--serve-web] [--port <n>] [--host <addr>] [--no-open]
                                          Start the daemon (Phase 1.5 headless mode).
  od daemon status [--json] [--daemon-url <url>]
                                          Print the daemon's runtime snapshot.
  od daemon stop   [--daemon-url <url>]   Send a graceful shutdown signal.
  od daemon db     status                 Print SQLite path + size + table row counts.
  od daemon db     verify [--quick]       Run integrity_check + foreign_key_check.
  od daemon db     vacuum                 Run SQLite VACUUM to reclaim space after deletes.
  od daemon isolation status [--json]     List execution-isolation subjects (yours; all when
                                          you are in OD_ADMIN_USERS). Multi-user daemons only.
  od daemon isolation stop  <hubUserId>   Stop + remove that user's sandbox (homes kept).
  od daemon isolation purge <hubUserId>   Stop + delete the user's runtime homes.
                                          Refused while a run is live.

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --headless           No browser auto-open; aliased --no-open.
  --serve-web          Serve the web UI over the existing port (no electron).
  --json               Emit raw JSON.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const sub = args[0];
  const rest = args.slice(1);
  const flags = parseFlags(rest, { string: DAEMON_STRING_FLAGS, boolean: DAEMON_BOOLEAN_FLAGS });
  switch (sub) {
    case 'start':   return runDaemonStart(flags);
    case 'status':  return runDaemonStatus(flags);
    case 'stop':    return runDaemonStop(flags);
    case 'db':      return runDaemonDb(rest, flags);
    case 'isolation': return runDaemonIsolation(rest, flags);
    default:
      console.error(`unknown subcommand: od daemon ${sub}`);
      process.exit(2);
  }
}

// Plan §3.GG1 — `od daemon db status`. Prints a SQLite inventory
// (file path, size on disk, schema version, per-table row counts).
async function runDaemonDb(rest, flags) {
  const sub = rest[0];
  if (!sub || sub === 'help' || rest.includes('--help') || rest.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od daemon db status [--json] [--daemon-url <url>]
  od daemon db verify [--quick] [--json] [--daemon-url <url>]
  od daemon db vacuum [--json] [--daemon-url <url>]

status:
  Prints a structured inventory of the daemon's SQLite backend:
    - file path (under .od/ by default; OD_DATA_DIR overrides)
    - size on disk (primary + WAL + SHM)
    - schema version (user_version PRAGMA)
    - per-table row counts (system tables excluded)

verify:
  Runs SQLite PRAGMA integrity_check (or quick_check with --quick)
  + foreign_key_check, returns a structured issues[] report.
  Exit 0 when ok=true, 4 when any issue is found.

vacuum:
  Runs SQLite VACUUM to reclaim space after large delete batches
  (snapshot prune, plugin uninstall, etc.). Reports before/after
  sizes + elapsed ms.`));
    process.exit(sub ? 0 : 2);
  }
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
  if (sub === 'vacuum') {
    const resp = await fetch(`${base}/api/daemon/db/vacuum`, { method: 'POST' });
    if (!resp.ok) {
      console.error(`POST /api/daemon/db/vacuum failed: ${resp.status} ${await resp.text()}`);
      process.exit(1);
    }
    const data = await resp.json();
    if (flags.json) {
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      return;
    }
    console.log(`[db vacuum] reclaimed ${formatBytes(data.reclaimedBytes ?? 0)} (`
      + `${formatBytes(data.beforeBytes ?? 0)} \u2192 ${formatBytes(data.afterBytes ?? 0)}, `
      + `${data.elapsedMs ?? 0}ms)`);
    return;
  }
  if (sub === 'verify') {
    const verifyFlags = parseFlags(rest.slice(1), {
      string:  new Set(['daemon-url']),
      boolean: new Set(['help', 'h', 'json', 'quick']),
    });
    const url = `${base}/api/daemon/db/verify${verifyFlags.quick ? '?quick=1' : ''}`;
    const resp = await fetch(url, { method: 'POST' });
    if (!resp.ok) {
      console.error(`POST ${url} failed: ${resp.status} ${await resp.text()}`);
      process.exit(1);
    }
    const data = await resp.json();
    if (flags.json) {
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    } else {
      const issueCount = Array.isArray(data.issues) ? data.issues.length : 0;
      console.log(`[db verify] mode=${data.mode}  ok=${data.ok}  issues=${issueCount}  ${data.elapsedMs ?? 0}ms`);
      if (issueCount > 0) {
        for (const issue of data.issues) {
          console.error(`  [${issue.kind}] ${issue.message}`);
        }
      }
    }
    process.exit(data.ok ? 0 : 4);
  }
  if (sub !== 'status') {
    console.error(`unknown subcommand: od daemon db ${sub}`);
    process.exit(2);
  }
  const resp = await fetch(`${base}/api/daemon/db`);
  if (!resp.ok) {
    console.error(`GET /api/daemon/db failed: ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  const data = await resp.json();
  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  console.log(`# Daemon DB`);
  console.log(`  kind:           ${data.kind ?? 'unknown'}`);
  console.log(`  location:       ${data.location ?? '?'}`);
  console.log(`  size on disk:   ${formatBytes(data.sizeBytes ?? 0)}`);
  console.log(`  schema version: ${data.schemaVersion ?? '(none)'}`);
  console.log(`  tables:`);
  const tables = Array.isArray(data.tables) ? data.tables : [];
  if (tables.length === 0) {
    console.log('    (none)');
  } else {
    const longest = Math.max(...tables.map((t) => t.name.length));
    for (const t of tables) {
      console.log(`    ${t.name.padEnd(longest)}  ${t.rowCount}`);
    }
  }
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MiB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GiB`;
}

async function runDaemonStart(flags) {
  const port = Number(flags.port ?? process.env.OD_PORT ?? 7456);
  const host = String(flags.host ?? process.env.OD_BIND_HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const headless = Boolean(flags.headless || flags['no-open'] || flags['serve-web']);
  const runtime = await startDaemonRuntime({
    host,
    logListening: false,
    openBrowser: !headless,
    port,
  });
  console.log(`[od] listening on ${runtime.url} (${headless ? 'headless' : 'desktop'})`);

  await new Promise((resolve) => {
    let shuttingDown = false;
    const stop = () => {
      if (shuttingDown) process.exit(0);
      shuttingDown = true;
      void runtime.stop().finally(() => {
        cleanup();
        resolve();
      });
    };
    const cleanup = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}

async function runDaemonStatus(flags) {
  const base = await cliDaemonBaseUrl(flags);
  let resp;
  try {
    resp = await fetch(`${base}/api/daemon/status`);
  } catch (err) {
    return exitWithStructuredError({
      code:    'daemon-not-running',
      message: `Cannot reach daemon at ${base}: ${err?.message ?? err}`,
    });
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  console.log(`[daemon] ${data.bindHost}:${data.port} v${data.version} pid=${data.pid} plugins=${data.installedPlugins}`);
}

// F13c §6 — `od daemon isolation status|stop|purge` ↔ `/api/daemon/isolation/*`.
// The web Settings → Account & keys "Execution isolation" block calls the
// same routes (AGENTS.md capability dual-track).
async function runDaemonIsolation(rest, flags) {
  const action = rest[0];
  const positional = rest.slice(1).filter((a) => !a.startsWith('--'));
  const usage = () => {
    console.error(publicCliHelp(`Usage:
  od daemon isolation status [--json]
  od daemon isolation stop  <hubUserId> [--json]
  od daemon isolation purge <hubUserId> [--json]`));
    process.exit(2);
  };
  if (!['status', 'stop', 'purge'].includes(action)) usage();
  if (action === 'status' && positional.length !== 0) usage();
  if (action !== 'status' && positional.length !== 1) usage();
  const base = await cliDaemonBaseUrl(flags);
  const emit = (value) => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  const failHttp = async (resp) => {
    const failure = await peekApiFailure(resp);
    if (failure.status === 404 && failure.code === 'NOT_AVAILABLE_IN_LOCAL_MODE') {
      console.error('execution isolation administration exists only on a multi-user daemon (OD_MULTI_USER=1)');
      process.exit(2);
    }
    if (failure.status === 401 && failure.code === 'PRINCIPAL_REQUIRED') {
      console.error(signInOptionsText(base));
      process.exit(4);
    }
    if (failure.status === 409 && failure.code === 'ISOLATION_SUBJECT_BUSY') {
      console.error(`refused: ${failure.message || 'the user still has a live run'} (${failure.code})`);
    }
    return structuredHttpFailure(failure.response);
  };
  const api = async (method, urlPath) => {
    let resp;
    try {
      resp = await fetch(`${base}${urlPath}`, { method });
    } catch (err) {
      return exitWithStructuredError({
        code:    'daemon-not-running',
        message: `Cannot reach daemon at ${base}: ${err?.message ?? err}`,
      });
    }
    if (!resp.ok) await failHttp(resp);
    return resp.json();
  };
  if (action === 'status') {
    const body = await api('GET', '/api/daemon/isolation/subjects');
    if (flags.json) return emit(body);
    const header = [`[isolation] kind=${body.kind}`, body.admin ? 'admin' : null, body.image?.ref ? `image=${body.image.ref}` : null]
      .filter(Boolean)
      .join(' ');
    console.log(header);
    const subjects = Array.isArray(body.subjects) ? body.subjects : [];
    if (subjects.length === 0) {
      console.log('no subjects');
      return;
    }
    for (const s of subjects) {
      const last = Number.isFinite(s.lastActivityAt) && s.lastActivityAt > 0 ? new Date(s.lastActivityAt).toISOString() : '-';
      console.log([s.subjectId, s.hubUserId, s.projectId ?? '-', s.state, `runs=${s.liveRuns}`, last].join('\t'));
    }
    return;
  }
  const hubUserId = positional[0];
  const body = await api('POST', `/api/daemon/isolation/subjects/${encodeURIComponent(hubUserId)}/${action}`);
  if (flags.json) return emit(body);
  const removed = Array.isArray(body?.removed) && body.removed.length > 0 ? body.removed.join(', ') : '(no live subject)';
  console.log(`${action === 'stop' ? 'stopped' : 'purged'} ${hubUserId}: ${removed}${action === 'purge' ? ` lease=${body?.leaseReleased ? 'released' : 'none'}` : ''}`);
}

async function runDaemonStop(flags) {
  const base = await cliDaemonBaseUrl(flags);
  let resp;
  try {
    resp = await fetch(`${base}/api/daemon/shutdown`, { method: 'POST' });
  } catch (err) {
    return exitWithStructuredError({
      code:    'daemon-not-running',
      message: `Cannot reach daemon at ${base}: ${err?.message ?? err}`,
    });
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  console.log(`[daemon] shutdown scheduled`);
}

// ---------------------------------------------------------------------------
// Subcommand: od atoms / od skills / od design-systems / od craft / od status
//
// Plan §3.H2 / §3.H3 / spec §12.2 — design-library + status introspection
// CLI parity. Every UI feature reachable via /api/* gets a CLI mirror
// (the §11.7 "headless = canonical" invariant).
// ---------------------------------------------------------------------------

async function libraryDaemonUrl(flags) {
  return cliDaemonUrl(flags);
}

async function runAtoms(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od atoms list             List first-party atoms (implemented + planned).
  od atoms show <id>        Print one atom's metadata.
  od atoms info <id>        Print metadata + the bundled SKILL.md body.

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --json               Emit raw JSON.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const sub = args[0];
  const rest = args.slice(1);
  const flags = parseFlags(rest, { string: LIBRARY_STRING_FLAGS, boolean: LIBRARY_BOOLEAN_FLAGS });
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
  switch (sub) {
    case 'list': {
      const resp = await fetch(`${base}/api/atoms`);
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const atoms = data?.atoms ?? [];
      for (const a of atoms) {
        console.log(`${a.id}\t${a.status}\t[${(a.taskKinds ?? []).join(', ')}]\t${a.label}`);
      }
      return;
    }
    case 'show': {
      const id = rest.find((a) => !a.startsWith('-'));
      if (!id) {
        console.error(publicCliHelp('Usage: od atoms show <id>'));
        process.exit(2);
      }
      const resp = await fetch(`${base}/api/atoms`);
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      const atom = (data?.atoms ?? []).find((a) => a.id === id);
      if (!atom) {
        console.error(`atom ${id} not found`);
        process.exit(65);
      }
      process.stdout.write(JSON.stringify(atom, null, 2) + '\n');
      return;
    }
    case 'info': {
      const id = rest.find((a) => !a.startsWith('-'));
      if (!id) {
        console.error(publicCliHelp('Usage: od atoms info <id>'));
        process.exit(2);
      }
      const resp = await fetch(`${base}/api/atoms/${encodeURIComponent(id)}`);
      if (resp.status === 404) {
        console.error(`atom ${id} not found`);
        process.exit(65);
      }
      if (!resp.ok) return structuredHttpFailure(resp);
      const atom = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(atom, null, 2) + '\n');
      console.log(`# ${atom.label} (${atom.id})`);
      console.log(`status:    ${atom.status}`);
      console.log(`taskKinds: ${(atom.taskKinds ?? []).join(', ')}`);
      console.log(`summary:   ${atom.description}`);
      if (typeof atom.skillBody === 'string' && atom.skillBody.length > 0) {
        console.log('');
        console.log('--- SKILL.md ---');
        console.log(atom.skillBody.trimEnd());
      } else {
        console.log('');
        console.log('(no bundled SKILL.md body found for this atom)');
      }
      return;
    }
    default:
      console.error(`unknown subcommand: od atoms ${sub}`);
      process.exit(2);
  }
}

function printLibraryHelp() {
  console.log(publicCliHelp(`Usage: od library <command> [options]

Commands:
  list                      List library assets. Filters: --kind --tag --source --date
  get <id>                  Print one asset (JSON).
  rm <id>                   Delete an asset.
  search <query>            Keyword search across captions / tags / titles.
  import <file|url>...      Import one or more local files / remote URLs into the library.
                            Restricted to design formats (images, fonts, text, HTML, JSON);
                            audio, video, and other binaries are rejected.
  apply <id>                Copy an asset into a project's design files. Requires --project.
  edit-as-page <id>         Turn a captured html asset into a new editable OD project (prints projectId).
  figma <id>                Export an html asset's OD Figma capture IR (clipper-captured pages).
  sync                      Pull design systems + agent-generated project artifacts into the Library.
  pair                      Mint a browser-extension pairing code.

Options:
  --json                    Machine-readable output.
  --daemon-url <url>        Override daemon URL (default: auto-discover).
  --kind <image|design-system|video|...>
                            Filter/declare asset kind.
  --tag <tag>               Filter by / attach a tag.
  --source <kind>           Filter by source (clipper|manual-upload|agent-task|design-system|generated).
  --date <YYYY-MM-DD>       Filter by archive date.
  --project <id>            Target project for apply.
  --dir <subdir>            Subdirectory inside the project for apply (default: library).
  --workspace <id>          Explicit Workspace id for a bound target project.
  --workspace-member <id>   Explicit Workspace member id for a bound target project.
  --out <file>              Write the figma export to a file (default: stdout).`));
}

async function runLibrary(args) {
  const sub = args.find((a) => !a.startsWith('-')) || '';
  if (!sub || sub === 'help' || sub === '-h' || sub === '--help') {
    printLibraryHelp();
    process.exit(sub ? 0 : 2);
  }
  const idx = args.indexOf(sub);
  const rest = [...args.slice(0, idx), ...args.slice(idx + 1)];
  let flags;
  try {
    flags = parseFlags(rest, {
      string: LIBRARY_ASSET_STRING_FLAGS,
      boolean: LIBRARY_ASSET_BOOLEAN_FLAGS,
    });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const base = await cliDaemonBaseUrl(flags);
  const pos = positionalArgs(rest, LIBRARY_ASSET_STRING_FLAGS);
  const writeJson = (data) => process.stdout.write(JSON.stringify(data, null, 2) + '\n');

  try {
    switch (sub) {
      case 'list':
      case 'search': {
        const params = new URLSearchParams();
        const query = sub === 'search' ? flags.query || pos[0] : flags.query;
        if (query) params.set('q', query);
        if (flags.kind) params.set('kind', flags.kind);
        if (flags.tag) params.set('tag', flags.tag);
        if (flags.source) params.set('source', flags.source);
        if (flags.date) params.set('date', flags.date);
        if (flags.project) params.set('projectId', flags.project);
        const qs = params.toString();
        const resp = await fetch(`${base}/api/library/assets${qs ? `?${qs}` : ''}`);
        if (!resp.ok) return structuredHttpFailure(resp);
        const data = await resp.json();
        if (flags.json) return writeJson(data);
        for (const asset of data.assets ?? []) {
          const dims = asset.width && asset.height ? `${asset.width}x${asset.height}` : '';
          const label = asset.sourceTitle || asset.sourceUrl || asset.caption || '';
          console.log(`${asset.id}\t${asset.kind}\t${dims}\t${label}`);
        }
        return;
      }
      case 'get': {
        const id = pos[0];
        if (!id) {
          console.error(publicCliHelp('Usage: od library get <id>'));
          process.exit(2);
        }
        const resp = await fetch(`${base}/api/library/assets/${encodeURIComponent(id)}`);
        if (!resp.ok) return structuredHttpFailure(resp);
        return writeJson(await resp.json());
      }
      case 'rm': {
        const id = pos[0];
        if (!id) {
          console.error(publicCliHelp('Usage: od library rm <id>'));
          process.exit(2);
        }
        const resp = await fetch(`${base}/api/library/assets/${encodeURIComponent(id)}`, {
          method: 'DELETE',
        });
        if (!resp.ok) return structuredHttpFailure(resp);
        if (flags.json) return writeJson(await resp.json());
        console.log(`deleted ${id}`);
        return;
      }
      case 'import': {
        const sources = pos;
        if (!sources.length) {
          console.error(publicCliHelp('Usage: od library import <file|url> [<file|url> ...]'));
          process.exit(2);
        }
        const { readFile } = await import('node:fs/promises');
        const nodePath = await import('node:path');
        const results = [];
        let failed = false;
        for (const src of sources) {
          const body = {};
          try {
            if (/^https?:\/\//i.test(src)) {
              body.url = src;
              body.sourceUrl = src;
            } else {
              const bytes = await readFile(src);
              // Empty mediatype → daemon sniffs the bytes for the real mime.
              body.dataUrl = `data:;base64,${bytes.toString('base64')}`;
              body.filename = nodePath.basename(src);
            }
          } catch (err) {
            failed = true;
            results.push({ source: src, ok: false, error: err?.message ?? String(err) });
            if (!flags.json) console.error(`${src}\terror\t${err?.message ?? err}`);
            continue;
          }
          if (flags.kind) body.kind = flags.kind;
          if (flags.tag) body.tags = [flags.tag];
          const resp = await fetch(`${base}/api/library/ingest`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          if (!resp.ok) {
            failed = true;
            // The daemon rejects unsupported formats (415) and oversized files
            // (413); surface the reason per source instead of aborting the run.
            const detail = await resp.json().catch(() => null);
            const message = detail?.error?.message ?? `HTTP ${resp.status}`;
            results.push({ source: src, ok: false, status: resp.status, error: message });
            if (!flags.json) console.error(`${src}\trejected\t${message}`);
            continue;
          }
          const data = await resp.json();
          results.push({ source: src, ok: true, ...data });
          if (!flags.json) {
            console.log(`${data.asset.id}\t${data.deduped ? 'deduped' : 'imported'}\t${data.asset.kind}`);
          }
        }
        if (flags.json) writeJson(sources.length === 1 ? results[0] : results);
        if (failed) process.exit(1);
        return;
      }
      case 'apply': {
        const id = pos[0];
        if (!id) {
          console.error(publicCliHelp('Usage: od library apply <id> --project <projectId> [--dir <subdir>]'));
          process.exit(2);
        }
        if (!flags.project) {
          console.error(publicCliHelp('Usage: od library apply <id> --project <projectId> [--dir <subdir>]'));
          process.exit(2);
        }
        const body = { projectId: flags.project };
        if (flags.dir) body.dir = flags.dir;
        const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};
        const resp = await fetch(`${base}/api/library/assets/${encodeURIComponent(id)}/apply`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...workspaceHeaders },
          body: JSON.stringify(body),
        });
        if (!resp.ok) return structuredHttpFailure(resp);
        const data = await resp.json();
        if (flags.json) return writeJson(data);
        console.log(`applied ${id} → ${data.relPath}`);
        return;
      }
      case 'edit-as-page': {
        const id = pos[0];
        if (!id) {
          console.error(publicCliHelp('Usage: od library edit-as-page <id>'));
          process.exit(2);
        }
        const resp = await fetch(`${base}/api/library/assets/${encodeURIComponent(id)}/edit-as-page`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        if (!resp.ok) return structuredHttpFailure(resp);
        const data = await resp.json();
        if (flags.json) return writeJson(data);
        console.log(`created project ${data.projectId} → ${data.relPath}`);
        return;
      }
      case 'figma': {
        const id = pos[0];
        if (!id) {
          console.error(publicCliHelp('Usage: od library figma <id> [--out <file>]'));
          process.exit(2);
        }
        const resp = await fetch(`${base}/api/library/assets/${encodeURIComponent(id)}/figma`);
        if (!resp.ok) return structuredHttpFailure(resp);
        const ir = await resp.text();
        if (flags.out) {
          const { writeFile } = await import('node:fs/promises');
          await writeFile(flags.out, ir, 'utf8');
          if (flags.json) return writeJson({ ok: true, id, out: flags.out, bytes: Buffer.byteLength(ir) });
          console.log(`wrote ${flags.out}`);
          return;
        }
        process.stdout.write(ir.endsWith('\n') ? ir : ir + '\n');
        return;
      }
      case 'sync': {
        const resp = await fetch(`${base}/api/library/sync`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        if (!resp.ok) return structuredHttpFailure(resp);
        const data = await resp.json();
        if (flags.json) return writeJson(data);
        console.log(
          `Synced ${data.total} new (${data.designSystems} design systems, ${data.projectAssets} project assets; ${data.deduped} already indexed).`,
        );
        return;
      }
      case 'pair': {
        const resp = await fetch(`${base}/api/library/pair`, { method: 'POST' });
        if (!resp.ok) return structuredHttpFailure(resp);
        const data = await resp.json();
        if (flags.json) return writeJson(data);
        console.log(`Pairing code: ${data.code}`);
        console.log('Enter this code in the OD Clipper extension popup within 5 minutes.');
        return;
      }
      default:
        console.error(`unknown subcommand: od library ${sub}`);
        printLibraryHelp();
        process.exit(2);
    }
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
}

async function runLibraryList(name, args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od ${name} list           List ${name}.
  od ${name} show <id>      Print one entry.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const sub = args[0];
  const rest = args.slice(1);
  const flags = parseFlags(rest, { string: LIBRARY_STRING_FLAGS, boolean: LIBRARY_BOOLEAN_FLAGS });
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
  const apiPath = name === 'design-systems' ? '/api/design-systems' : `/api/${name}`;
  const workspaceHeaders = name === 'design-systems' || name === 'skills'
    ? workspaceHeadersFromExplicitFlags(flags) ?? {}
    : undefined;
  switch (sub) {
    case 'list': {
      const resp = await fetch(`${base}${apiPath}`, {
        ...(workspaceHeaders
          ? { headers: workspaceHeaders }
          : {}),
      });
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      const rows = data?.[name === 'design-systems' ? 'designSystems' : name] ?? [];
      for (const row of rows) {
        const label = row.title ?? row.name ?? row.id ?? row.label;
        console.log(`${row.id}\t${label}`);
      }
      return;
    }
    case 'show': {
      const id = positionalArgs(rest, LIBRARY_STRING_FLAGS)[0];
      if (!id) {
        console.error(`Usage: od ${name} show <id>`);
        process.exit(2);
      }
      const resp = await fetch(`${base}${apiPath}/${encodeURIComponent(id)}`, {
        ...(workspaceHeaders
          ? { headers: workspaceHeaders }
          : {}),
      });
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
      return;
    }
    default:
      console.error(`unknown subcommand: od ${name} ${sub}`);
      process.exit(2);
  }
}

// `od skills` lists; `od skills uninstall <id>` removes a user-installed skill.
// The uninstall arm exists because the Extensions page grew a 卸载 action, and a
// capability that only one surface can reach is not shippable (AGENTS.md,
// "Capability exposure (UI/CLI dual-track)"). Bundled skills are refused by the
// route, not here — the daemon owns that judgement.
async function runSkills(args) {
  if (!args[0] || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od skill install <https://github.com/owner/repo|github:owner/repo|https://…tar.gz|https://…tgz> [--json]
  od skill list [--workspace <id> --workspace-member <id>]
  od skill show <id> [--workspace <id> --workspace-member <id>]
  od skill uninstall <id>

\`od skills …\` remains an alias for compatibility.`));
    process.exit(args[0] ? 0 : 2);
  }
  if (args[0] === 'install' || args[0] === 'add') return runSkillInstall(args.slice(1));
  if (args[0] === 'uninstall' || args[0] === 'remove') return runSkillUninstall(args.slice(1));
  return runLibraryList('skills', args);
}

async function runSkillInstall(rest) {
  const flags = parseFlags(rest, {
    string: LIBRARY_STRING_FLAGS,
    boolean: LIBRARY_BOOLEAN_FLAGS,
  });
  const source = positionalArgs(rest, LIBRARY_STRING_FLAGS)[0];
  if (!source) {
    console.error(
      publicCliHelp('Usage: od skill install <https://github.com/owner/repo|github:owner/repo|https://…tar.gz|https://…tgz> [--json] [--daemon-url <url>]'),
    );
    process.exit(2);
  }
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};
  try {
    const resp = await fetch(`${base}/api/skills/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...workspaceHeaders },
      body: JSON.stringify({ source }),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const message = body?.error ?? `Skill install failed (${resp.status})`;
      if (flags.json) {
        console.log(JSON.stringify({
          ok: false,
          status: resp.status,
          code: body?.code ?? null,
          error: message,
        }));
      } else {
        console.error(`POST /api/skills/install failed: ${resp.status} ${message}`);
      }
      process.exit(1);
    }
    if (flags.json) return process.stdout.write(JSON.stringify(body, null, 2) + '\n');
    console.log(`[install] ${body?.skill?.id ?? body?.skill?.name ?? source}`);
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
}

async function runSkillUninstall(rest) {
  const flags = parseFlags(rest, { string: LIBRARY_STRING_FLAGS, boolean: LIBRARY_BOOLEAN_FLAGS });
  const id = positionalArgs(rest, LIBRARY_STRING_FLAGS)[0];
  if (!id) {
    console.error(publicCliHelp('Usage: od skills uninstall <id> [--json] [--daemon-url <url>]'));
    process.exit(2);
  }
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};
  const resp = await fetch(`${base}/api/skills/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: workspaceHeaders,
  });
  const body = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    if (flags.json) {
      console.log(JSON.stringify({ ok: false, id, status: resp.status, error: body?.error ?? null }));
    } else {
      console.error(`DELETE /api/skills/${id} failed: ${resp.status} ${body?.error ?? ''}`.trim());
    }
    process.exit(1);
  }
  if (flags.json) console.log(JSON.stringify({ ok: true, id }));
  else console.log(`[uninstall] ${id} removed`);
}
async function runCraft(args)         { return runLibraryList('craft', args); }

async function runDesignSystems(args) {
  if (args[0] === 'rename') return runDesignSystemRename(args.slice(1));
  if (args[0] === 'download') return runDesignSystemDownload(args.slice(1));
  if (args[0] === 'import-zip') return runDesignSystemImportZip(args.slice(1));
  if (args[0] === 'import-local') return runDesignSystemImportLocal(args.slice(1));
  if (args[0] === 'import-github') return runDesignSystemImportGithub(args.slice(1));
  if (args[0] === 'import-shadcn') return runDesignSystemImportShadcn(args.slice(1));
  if (args[0] === 'rebuild-token-contract') return runDesignSystemTokenContractRebuild(args.slice(1));
  if (!args[0] || isDesignSystemsHelpArg(args[0])) {
    console.log(DESIGN_SYSTEMS_USAGE);
    process.exit(isDesignSystemsHelpArg(args[0]) ? 0 : 2);
  }
  return runLibraryList('design-systems', args);
}

// od design-systems import-zip <path> [--name <name>] [--json] [--daemon-url <url>]
async function runDesignSystemImportZip(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od design-systems import-zip <path> [--name <name>] [--json] [--daemon-url <url>]

Imports a ZIP previously exported from an OpenDesign design system. The archive
must contain DESIGN.md at its root or inside one top-level folder.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const stringFlags = new Set([...LIBRARY_STRING_FLAGS, 'name']);
  const flags = parseFlags(args, { string: stringFlags, boolean: LIBRARY_BOOLEAN_FLAGS });
  const inputPath = positionalArgs(args, stringFlags)[0];
  if (!inputPath) {
    console.error(publicCliHelp('Usage: od design-systems import-zip <path>'));
    process.exit(2);
  }
  const { readFile } = await import('node:fs/promises');
  const pathModule = await import('node:path');
  let archive;
  try {
    archive = await readFile(pathModule.resolve(inputPath));
  } catch (error) {
    console.error(`Could not read ZIP: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};
  const query = new URLSearchParams();
  if (typeof flags.name === 'string' && flags.name.trim()) query.set('name', flags.name.trim());
  const endpoint = `/api/design-systems/import/archive${query.size ? `?${query}` : ''}`;
  let resp;
  try {
    resp = await fetch(`${base}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip', ...workspaceHeaders },
      body: archive,
    });
  } catch (error) {
    surfaceFetchError(error, base);
    process.exit(3);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  const imported = data.designSystem ?? data;
  console.log(`Imported ${imported.id ?? '(unknown id)'}${imported.title ? ` -> ${imported.title}` : ''}`);
}

// od design-systems download <id> [--out <path>] [--json] [--daemon-url <url>]
//
// Streams GET /api/design-systems/:id/archive — the same self-contained brand
// .zip (every system file plus a generated SKILLS.md usage guide) the web
// "Download brand" button produces — and writes it to disk. Only user design
// systems are downloadable; presets return 404.
async function runDesignSystemDownload(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od design-systems download <id> [--out <path>] [--json] [--daemon-url <url>]

Downloads an editable design system as a shareable .zip (all files plus a
generated SKILLS.md usage guide).

  <id>                   Design system id (e.g. user:my-brand).
  --out <path>           Write the .zip here (defaults to the brand's name).`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const stringFlags = new Set([...LIBRARY_STRING_FLAGS, 'out']);
  const flags = parseFlags(args, { string: stringFlags, boolean: LIBRARY_BOOLEAN_FLAGS });
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};
  const id = positionalArgs(args, stringFlags)[0];
  if (!id) {
    console.error(publicCliHelp('Usage: od design-systems download <id> [--out <path>]'));
    process.exit(2);
  }
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
  let resp;
  try {
    resp = await fetch(`${base}/api/design-systems/${encodeURIComponent(id)}/archive`, {
      headers: workspaceHeaders,
    });
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (resp.status === 404) {
    console.error(`downloadable design system not found: ${id}`);
    process.exit(4);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const buffer = Buffer.from(await resp.arrayBuffer());
  let out = typeof flags.out === 'string' ? flags.out : null;
  if (!out) {
    const cd = resp.headers.get('content-disposition') || '';
    const star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    const plain = /filename="([^"]+)"/i.exec(cd);
    if (star && star[1]) {
      try { out = decodeURIComponent(star[1]); } catch { out = plain && plain[1] ? plain[1] : null; }
    } else if (plain && plain[1]) {
      out = plain[1];
    }
    if (!out) out = 'design-system.zip';
  }
  const { writeFile } = await import('node:fs/promises');
  await writeFile(out, buffer);
  if (flags.json) {
    return process.stdout.write(
      JSON.stringify({ ok: true, id, out, bytes: buffer.length }, null, 2) + '\n',
    );
  }
  console.log(`Downloaded ${id} -> ${out} (${buffer.length} bytes)`);
}

// od design-systems import-local <path> [--name <name>]
//   [--import-mode <mode>] [--craft <slug,slug>] [--json] [--daemon-url <url>]
//
// Imports a local app/design-system project through the same daemon endpoint as
// the Settings UI. The CLI resolves relative paths before sending the request
// because the daemon intentionally accepts only absolute host paths.
async function runDesignSystemImportLocal(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od design-systems import-local <path> [--name <name>] [--import-mode <mode>] [--craft <slugs>] [--json] [--daemon-url <url>]
  od design-systems import-local --path <path> [--name <name>] [--json]

Imports a local project directory as an editable OpenDesign design system.

  <path>                 Local project directory to scan.
  --path <path>          Path alternative for scripts that prefer named flags.
  --name <name>          Display name override for the imported system.
  --import-mode <mode>   normalized | hybrid | verbatim (default hybrid).
  --craft <slugs>        Comma-separated craft sections to apply (e.g. color,type).`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const stringFlags = new Set([...LIBRARY_STRING_FLAGS, 'path', 'name', 'import-mode', 'craft']);
  const flags = parseFlags(args, { string: stringFlags, boolean: LIBRARY_BOOLEAN_FLAGS });
  const localPath = typeof flags.path === 'string' ? flags.path : positionalArgs(args, stringFlags)[0];
  if (!localPath) {
    console.error(publicCliHelp('Usage: od design-systems import-local <path>'));
    process.exit(2);
  }
  const pathModule = await import('node:path');
  const body = designSystemImportRequestBody(flags, {
    baseDir: pathModule.resolve(localPath),
  });
  return postDesignSystemImport(flags, '/api/design-systems/import/local', body);
}

// od design-systems import-github <url> [--branch <branch>] [--name <name>]
//   [--import-mode <mode>] [--craft <slug,slug>] [--json] [--daemon-url <url>]
async function runDesignSystemImportGithub(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od design-systems import-github <url> [--branch <branch>] [--name <name>] [--import-mode <mode>] [--craft <slugs>] [--json] [--daemon-url <url>]
  od design-systems import-github --url <url> [--branch <branch>] [--json]

Imports a public GitHub repository as an editable OpenDesign design system.

  <url>                  Repository root URL, e.g. https://github.com/acme/design-kit.
  --url <url>            URL alternative for scripts that prefer named flags.
  --branch <branch>      Branch, tag, or ref to clone.
  --name <name>          Display name override for the imported system.
  --import-mode <mode>   normalized | hybrid | verbatim (default hybrid).
  --craft <slugs>        Comma-separated craft sections to apply (e.g. color,type).`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const stringFlags = new Set([...LIBRARY_STRING_FLAGS, 'url', 'branch', 'name', 'import-mode', 'craft']);
  const flags = parseFlags(args, { string: stringFlags, boolean: LIBRARY_BOOLEAN_FLAGS });
  const url = typeof flags.url === 'string' ? flags.url : positionalArgs(args, stringFlags)[0];
  if (!url) {
    console.error(publicCliHelp('Usage: od design-systems import-github <url>'));
    process.exit(2);
  }
  const body = designSystemImportRequestBody(flags, {
    url,
    ...(typeof flags.branch === 'string' ? { branch: flags.branch } : {}),
  });
  return postDesignSystemImport(flags, '/api/design-systems/import/github', body);
}

function designSystemImportRequestBody(flags, baseBody) {
  const craftApplies =
    typeof flags.craft === 'string'
      ? flags.craft.split(',').map((slug) => slug.trim().toLowerCase()).filter(Boolean)
      : undefined;
  return {
    ...baseBody,
    ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
    ...(typeof flags['import-mode'] === 'string' ? { importMode: flags['import-mode'] } : {}),
    ...(craftApplies && craftApplies.length > 0 ? { craftApplies } : {}),
  };
}

async function postDesignSystemImport(flags, endpoint, body) {
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};
  const resp = await fetch(`${base}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...workspaceHeaders },
    body: JSON.stringify(body),
  });
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  const imported = data.designSystem ?? data;
  console.log(`Imported ${imported.id ?? '(unknown id)'}${imported.title ? ` -> ${imported.title}` : ''}`);
  if (data.tokenContractRebuild?.job) {
    console.log(`Token contract rebuild queued: ${data.tokenContractRebuild.job.id}`);
  } else if (data.tokenContractRebuild?.decision?.reason) {
    console.log(`Token contract rebuild: ${data.tokenContractRebuild.decision.reason}`);
  }
}

// od design-systems rebuild-token-contract <id> [--force] [--json]
//
// Starts the same review-gated token contract rebuild job exposed in the web
// design-system detail view. Without --force the daemon only queues a job when
// source/token-contract.report.json recommends it.
async function runDesignSystemTokenContractRebuild(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od design-systems rebuild-token-contract <id> [--force] [--json] [--daemon-url <url>]

Starts a review-gated TOKEN_SCHEMA token contract rebuild for an editable imported design system.

  <id>       Editable design-system id, e.g. user:acme-product.
  --force    Queue the review even when the quality report is already usable.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const flags = parseFlags(args, {
    string: LIBRARY_STRING_FLAGS,
    boolean: new Set([...LIBRARY_BOOLEAN_FLAGS, 'force']),
  });
  const id = positionalArgs(args, LIBRARY_STRING_FLAGS)[0];
  if (!id) {
    console.error(publicCliHelp('Usage: od design-systems rebuild-token-contract <id>'));
    process.exit(2);
  }
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags) ?? {};
  const resp = await fetch(`${base}/api/design-systems/${encodeURIComponent(id)}/token-contract/rebuild-jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...workspaceHeaders },
    body: JSON.stringify({ force: flags.force === true }),
  });
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  if (data.job) {
    console.log(`Token contract rebuild queued for ${id}: ${data.job.id}`);
    return;
  }
  const decision = data.decision;
  console.log(`Token contract rebuild not queued for ${id}: ${decision?.reason ?? 'no rebuild needed'}`);
}

// od design-systems import-shadcn <reference> [--name <name>]
//   [--import-mode <mode>] [--craft <slug,slug>] [--json] [--daemon-url <url>]
//
// Imports a shadcn registry item as an editable user design system via
// POST /api/design-systems/import/shadcn — the CLI mirror of the Settings →
// Design systems "shadcn" import source. <reference> is the shadcn CLI
// shorthand "<owner>/<repo>/<item>" (e.g. shadcn/ui/theme-zinc) or a direct
// https URL to a registry-item JSON document.
async function runDesignSystemImportShadcn(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od design-systems import-shadcn <reference> [--name <name>] [--import-mode <mode>] [--craft <slugs>] [--json] [--daemon-url <url>]

Imports a shadcn registry item as an OpenDesign design system.

  <reference>            "<owner>/<repo>/<item>" (e.g. shadcn/ui/theme-zinc)
                         or an https URL to a registry-item JSON document.
  --name <name>          Display name override for the imported system.
  --import-mode <mode>   normalized | hybrid | verbatim (default hybrid).
  --craft <slugs>        Comma-separated craft sections to apply (e.g. color,type).`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const stringFlags = new Set([...LIBRARY_STRING_FLAGS, 'name', 'import-mode', 'craft']);
  const flags = parseFlags(args, { string: stringFlags, boolean: LIBRARY_BOOLEAN_FLAGS });
  const reference = positionalArgs(args, stringFlags)[0];
  if (!reference) {
    console.error(publicCliHelp('Usage: od design-systems import-shadcn <reference>'));
    process.exit(2);
  }
  const body = designSystemImportRequestBody(flags, { reference });
  return postDesignSystemImport(flags, '/api/design-systems/import/shadcn', body);
}

// od design-systems rename <id> --title <new-title> [--json]
// Renames an editable (user-created) design system via PATCH
// /api/design-systems/:id. Built-in systems are read-only and the daemon
// returns 404, surfaced here as a structured failure. Arg parsing lives in
// rename-args.ts so it can be unit-tested.
async function runDesignSystemRename(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od design-systems rename <id> --title <new-title> [--json] [--daemon-url <url>]
  od design-systems rename <id> "<new title>" [--json]
                    [--workspace <id> --workspace-member <id>]

Renames an editable (user-created) design system. Built-in systems are read-only.
Without --workspace the request uses your current Workspace.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const parsed = parseDesignSystemRenameArgs(args);
  if (!parsed) {
    console.error(publicCliHelp('Usage: od design-systems rename <id> --title <new-title>'));
    process.exit(2);
  }
  const flags = parseFlags(args, {
    string: new Set([...LIBRARY_STRING_FLAGS, 'title']),
    boolean: LIBRARY_BOOLEAN_FLAGS,
  });
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
  // Same workspace resolution as every other `od ds` verb: explicit flags, else
  // the caller's current Workspace (a Workspace-bound design system needs it).
  const workspaceHeaders = workspaceHeadersFromExplicitFlags(flags)
    ?? (await resolveMcpWorkspaceContext(base))?.headers
    ?? {};
  const resp = await fetch(`${base}/api/design-systems/${encodeURIComponent(parsed.id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...workspaceHeaders },
    body: JSON.stringify({ title: parsed.title }),
  });
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  const renamed = data.designSystem ?? data;
  console.log(`Renamed ${parsed.id} -> ${renamed.title ?? parsed.title}`);
}

async function runStatus(args) {
  // Alias of `od daemon status`.
  return runDaemon(['status', ...args]);
}

// ---------------------------------------------------------------------------
// Subcommand: od diagnostics export <path> [--json]
//
// CLI surface for the Settings → About “Export diagnostics” feature. The
// daemon already exposes the bundle behind a local-loopback HTTP endpoint;
// this command is a thin shell over that endpoint so headless callers (CI,
// `od doctor` follow-ups, shell scripts) can collect a support bundle
// without driving the web UI.
// ---------------------------------------------------------------------------

async function runDiagnostics(args) {
  const sub = args[0];
  if (!sub || sub === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od diagnostics export [<path>] [--output <path>] [--json] [--daemon-url <url>]

Bundles daemon/web/desktop logs, machine info, and recent crash reports
into a zip. The bundle is the same one Settings → About → Export
diagnostics produces.

  <path>                 Where to write the zip. Defaults to
                         ./open-design-diagnostics-<timestamp>.zip in the
                         current working directory. Alias: --output <path>.
  --json                 Print {path, sizeBytes} on stdout instead of a
                         human-readable summary. The file is still written
                         to <path>.
  --daemon-url <url>     Override the daemon HTTP base URL.`));
    process.exit(0);
  }
  if (sub !== 'export') {
    console.error(`unknown subcommand: od diagnostics ${sub}`);
    process.exit(2);
  }

  const flags = parseFlags(args.slice(1), {
    string: DIAGNOSTICS_STRING_FLAGS,
    boolean: DIAGNOSTICS_BOOLEAN_FLAGS,
  });
  const positional = args.slice(1).filter((a) => !a.startsWith('-'));
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');

  const { DIAGNOSTICS_EXPORT_PATH, DIAGNOSTICS_FILENAME_PREFIX, diagnosticsFileName } =
    await import('@open-design/diagnostics');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');

  const explicitOutput = typeof flags.output === 'string' && flags.output.length > 0
    ? flags.output
    : positional[0];
  const targetPath = path.resolve(explicitOutput ?? diagnosticsFileName(DIAGNOSTICS_FILENAME_PREFIX));

  let resp;
  try {
    resp = await fetch(`${base}${DIAGNOSTICS_EXPORT_PATH}`);
  } catch (err) {
    return exitWithStructuredError({
      code:    'daemon-not-running',
      message: `Cannot reach daemon at ${base}: ${err?.message ?? err}`,
    });
  }
  if (!resp.ok) return structuredHttpFailure(resp);

  const buf = Buffer.from(await resp.arrayBuffer());
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, buf);

  if (flags.json) {
    process.stdout.write(JSON.stringify({ path: targetPath, sizeBytes: buf.length }) + '\n');
    return;
  }
  console.log(`Wrote diagnostics bundle to ${targetPath} (${buf.length} bytes).`);
}

async function runVersion(args) {
  const flags = parseFlags(args, { string: LIBRARY_STRING_FLAGS, boolean: LIBRARY_BOOLEAN_FLAGS });
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
  let resp;
  try {
    resp = await fetch(`${base}/api/version`);
  } catch (err) {
    return exitWithStructuredError({
      code:    'daemon-not-running',
      message: `Cannot reach daemon at ${base}: ${err?.message ?? err}`,
    });
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  const version = typeof data?.version === 'string'
    ? data.version
    : (data?.version?.version ?? JSON.stringify(data));
  console.log(version);
}

// `od whats-new` — CLI mirror of the home-surface post-update highlights
// card. Prints the current hand-curated "what's new" highlight (or a note
// when there is none right now), from the same /api/whats-new endpoint the
// web UI reads.
async function runWhatsNew(args) {
  const flags = parseFlags(args, { string: LIBRARY_STRING_FLAGS, boolean: LIBRARY_BOOLEAN_FLAGS });
  if (flags.help || flags.h) {
    console.log(publicCliHelp(`Usage:
  od whats-new [--json]   Print the current release highlight, if any.`));
    process.exit(0);
  }
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
  let resp;
  try {
    resp = await fetch(`${base}/api/whats-new`);
  } catch (err) {
    return exitWithStructuredError({
      code:    'daemon-not-running',
      message: `Cannot reach daemon at ${base}: ${err?.message ?? err}`,
    });
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.json) return process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  console.log(`${DESIGN_LOOM_PRODUCT.name} ${data?.version ?? 'unknown'}`);
  if (data?.content != null) {
    console.log(`\n${data.content.title}\n${data.content.body}`);
    if (data.content.linkUrl) console.log(`\nDetails: ${data.content.linkUrl}`);
  } else {
    console.log(`\nNo release highlights right now.`);
  }
}

// ---------------------------------------------------------------------------
// Subcommand: od doctor / od config (Phase 4 CLI parity tail).
//
// Plan §3.I2 / spec §12.2.
//
// `od doctor` — repo-wide diagnostics. Hits /api/daemon/status, lists
// installed plugins + runs the per-plugin doctor, lists skills /
// design-systems / craft / atoms. Exits non-zero when any plugin
// doctor returns ok=false. Useful in CI: a failed exit causes the
// pipeline to surface plugin-system regressions.
//
// `od config get/set/list/unset` — wraps GET/PUT /api/app-config so a
// code agent can flip provider keys / pet config
// without leaving the terminal. JSON values pass through unchanged;
// scalar strings/numbers/booleans are coerced.
// ---------------------------------------------------------------------------

async function runDoctor(args) {
  const flags = parseFlags(args, { string: CONFIG_STRING_FLAGS, boolean: CONFIG_BOOLEAN_FLAGS });
  if (flags.help || flags.h) {
    console.log(publicCliHelp(`Usage:
  od doctor [--json]   Print a daemon + plugin + design-library health summary.

Exit code is non-zero when any installed plugin's doctor returns ok=false
or the daemon cannot be reached.`));
    process.exit(0);
  }
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
  const report = {
    daemon:        null,
    plugins:       [],
    skills:        [],
    designSystems: [],
    atoms:         [],
    issues:        [],
  };

  // Daemon status
  try {
    const resp = await fetch(`${base}/api/daemon/status`);
    if (!resp.ok) {
      report.issues.push({ severity: 'error', code: 'daemon-status', message: `HTTP ${resp.status}` });
    } else {
      report.daemon = await resp.json();
    }
  } catch (err) {
    report.issues.push({ severity: 'error', code: 'daemon-not-running', message: String(err?.message ?? err) });
    if (flags.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else {
      console.error('[doctor] daemon unreachable:', String(err?.message ?? err));
    }
    process.exit(64);
  }

  // Library inventory
  try {
    const designSystemWorkspaceHeaders = null;
    const [skillsResp, dsResp, atomsResp] = await Promise.all([
      fetch(`${base}/api/skills`),
      fetch(`${base}/api/design-systems`, {
        ...(designSystemWorkspaceHeaders
          ? { headers: designSystemWorkspaceHeaders }
          : {}),
      }),
      fetch(`${base}/api/atoms`),
    ]);
    if (skillsResp.ok) {
      const data = await skillsResp.json();
      report.skills = data?.skills ?? [];
    }
    if (dsResp.ok) {
      const data = await dsResp.json();
      report.designSystems = data?.designSystems ?? [];
    }
    if (atomsResp.ok) {
      const data = await atomsResp.json();
      report.atoms = data?.atoms ?? [];
    }
  } catch (err) {
    report.issues.push({ severity: 'warn', code: 'library-list-failed', message: String(err?.message ?? err) });
  }

  // Plugin doctor — runs the daemon's per-plugin check on every install.
  try {
    const listResp = await fetch(`${base}/api/plugins`);
    if (listResp.ok) {
      const list = await listResp.json();
      const plugins = list?.plugins ?? [];
      for (const p of plugins) {
        try {
          const doctorResp = await fetch(`${base}/api/plugins/${encodeURIComponent(p.id)}/doctor`, { method: 'POST' });
          const data = await doctorResp.json().catch(() => ({}));
          report.plugins.push({ id: p.id, version: p.version, ok: !!data?.ok, issues: data?.issues ?? [] });
          if (!data?.ok) {
            report.issues.push({
              severity: 'error',
              code:     'plugin-doctor-failed',
              message:  `${p.id}@${p.version}: ${(data?.issues ?? []).map((i) => i.code).join(', ')}`,
            });
          }
        } catch (err) {
          report.issues.push({
            severity: 'warn',
            code:     'plugin-doctor-error',
            message:  `${p.id}: ${err?.message ?? err}`,
          });
        }
      }
    }
  } catch (err) {
    report.issues.push({ severity: 'warn', code: 'plugin-list-failed', message: String(err?.message ?? err) });
  }

  if (flags.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    console.log(`[doctor] daemon ${report.daemon?.bindHost ?? '?'}:${report.daemon?.port ?? '?'} pid=${report.daemon?.pid ?? '?'}`);
    console.log(`[doctor] plugins: ${report.plugins.length} (skills ${report.skills.length}, design-systems ${report.designSystems.length}, atoms ${report.atoms.length})`);
    if (report.issues.length === 0) {
      console.log('[doctor] no issues');
    } else {
      for (const i of report.issues) {
        console.log(`  [${i.severity}] ${i.code}: ${i.message}`);
      }
    }
  }
  const hasError = report.issues.some((i) => i.severity === 'error');
  process.exit(hasError ? 1 : 0);
}

/**
 * Reads a failed daemon response once and returns `{ code, message, details,
 * status, response }` where `response` is a re-buffered Response
 * `structuredHttpFailure` can still consume.
 */
async function peekApiFailure(resp) {
  let raw = '';
  let parsed = {};
  try {
    raw = await resp.text();
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    parsed = {};
  }
  const errorObj = typeof parsed?.error === 'string' ? { message: parsed.error } : (parsed?.error ?? {});
  return {
    status: resp.status,
    code: typeof errorObj?.code === 'string' ? errorObj.code : null,
    message: typeof errorObj?.message === 'string' ? errorObj.message : '',
    details: errorObj?.details && typeof errorObj.details === 'object' ? errorObj.details : {},
    response: new Response(raw, { status: resp.status, headers: { 'content-type': 'application/json' } }),
  };
}

// ---------------------------------------------------------------------------
// Subcommand: od settings | od secret | od keys  (F12a)
//
// Per-user hub account management through the daemon's `/api/user/*`
// passthrough. The daemon decides which hub and which control key the request
// acts as. Multi-user requests use this CLI's native bearer/session; local
// mode has no Hub account authority. The web (F12b) calls the same endpoints.
// ---------------------------------------------------------------------------

function hubUserHelp(group) {
  return publicCliHelp({
  settings: `Usage:
  od settings get [--json]
  od settings set --json-file <path|-> [--replace] [--revision <n>] [--retries <n>] [--json]

Per-user non-secret settings stored in your hub account (agentModels, agentEnv
base URLs, byokProfiles, defaultAgentId). Values follow you to every daemon you
sign in to. Secrets are NOT settings: use \`od secret set\`.

set (default): the file is a JSON patch merged over the current document (one
level deeper for agentModels and agentEnv per agent); on a concurrent change the
CLI re-reads and retries up to --retries (default 3), then exits 3.
--replace: the file is the whole document; no merge, no retry unless --retries;
--revision <n> supplies the CAS revision (else one GET).

Options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --json               Emit raw JSON.`,
  secret: `od secret manages PER-USER credentials stored in your hub account
(ANTHROPIC_API_KEY, CODEX_API_KEY, BYOK_API_KEY:<id>, ...). They follow you to
every daemon you sign in to and are revealed only to your own runs. For the
LOCAL app-config credentials of a single-user daemon use \`od config secret ...\`.

Usage:
  od secret list [--json]
  od secret set <NAME> --value-file <path|-> [--json]
  od secret rm <NAME> [--json]

Values are only accepted through --value-file so they never appear in argv or
shell history; the hub validates the name. Nothing here ever prints a value.

Options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --json               Emit raw JSON.`,
  keys: `Usage:
  od keys list [--json]
  od keys revoke <id> [--json]

Lists and revokes the control/runtime keys of your hub account (every device
you signed in from). Revoking the key this command itself used signs this
device out: later od commands need a new key (od auth login).

Options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --json               Emit raw JSON.`,
  }[group]);
}

// ---------------------------------------------------------------------------
// Subcommand: od credential …  (P1 credential scopes)
//
// Mirrors Settings → My credentials and the project / workspace / system
// "Runner credential routing" panels against `/api/credentials*`,
// `/api/credential-bindings*` and `/api/credential-route`. A secret is read
// only from --secret-file <path|-> (never argv); nothing here prints a value.
// ---------------------------------------------------------------------------

function credentialHelp() {
  return `od credential manages model-access credentials and where runs use them.

A credential belongs to you (API key, agent login JSON, GitHub Copilot or a
custom provider). It is used by a run only once it is BOUND to a project, a
workspace (GitLab group) or the system scope. A run picks the first usable one:

  explicit > project > workspace > system > fail (BLOCKED_CREDENTIAL_SCOPE)

A refused binding never falls through to a wider scope.

Usage:
  od credential list [--json]
  od credential add --kind <native-api-key|native-login-json|copilot|custom-provider> --name <name>
                    --secret-file <path|-> [--agents codex,claude] [--env-name <ENV>]
                    [--settings-file <json>] [--json]
  od credential verify <id> [--agent <runner>] [--json]
  od credential disable <id> [--json]
  od credential enable <id> [--json]
  od credential rm <id> [--json]
  od credential audit <id> [--limit <n>] [--json]
  od credential bindings --scope <project:<id>|workspace:<id>|system> [--json]
  od credential bind <credentialId> --scope <scope> --runner <codex|claude|cursor-agent|antigravity>
                    [--model-mapping-file <json>] [--json]
  od credential unbind <bindingId> [--json]
  od credential unbind --scope <scope> --runner <runner> [--credential <id>] [--json]
  od credential route --project <id> --runner <runner> [--credential <id>] [--json]
  od credential route --workspace <id> --runner <runner> [--json]
  od credential owner-sweep [--json]      (OD_ADMIN_USERS) disable credentials whose owner GitLab blocked or removed;
                                          the hub also runs this daily (HUB_CREDENTIAL_OWNER_SWEEP_MS)

Binding needs GitLab Developer+ in the project / workspace, OD_ADMIN_USERS for
system. You can bind only your own credentials; a Maintainer+ may unbind
anyone's binding in their workspace. \`route\` exits 3 when the run would be
refused (no personal fallback). Secrets are only accepted via --secret-file so
they never appear in argv or shell history.

Options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --json               Emit raw JSON.`;
}

async function readJsonObjectFile(file, flagName) {
  try {
    const raw = file === '-' ? await readStdinUtf8() : readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
    return parsed;
  } catch (err) {
    console.error(`cannot read --${flagName} as a JSON object: ${err?.message ?? err}`);
    process.exit(2);
  }
}

function formatCredentialRow(c) {
  const verified = c.verification?.ok === true ? 'verified' : c.verification?.ok === false ? 'verify-failed' : 'unverified';
  return [c.id, c.kind, c.name, (c.agents ?? []).join(',') || '-', c.tail ? `…${c.tail}` : '-', c.status, verified, c.readOnly ? 'read-only' : ''].join('\t').replace(/\t$/, '');
}

async function runCredential(args) {
  const sub = args[0];
  const wantsHelp = !sub || sub === 'help' || args.includes('--help') || args.includes('-h');
  if (wantsHelp) {
    console.log(publicCliHelp(credentialHelp()));
    process.exit(sub && (sub === 'help' || args.includes('--help') || args.includes('-h')) ? 0 : 2);
  }
  const rest = args.slice(1);
  let flags;
  try {
    flags = parseFlags(rest, { string: CREDENTIAL_CLI_STRING_FLAGS, boolean: CREDENTIAL_CLI_BOOLEAN_FLAGS });
  } catch (error) {
    if (/unknown flag: --(secret|value|key)\b/.test(error?.message ?? '')) {
      console.error('secrets are only accepted via --secret-file <path|-> so they never appear in argv or shell history');
      process.exit(2);
    }
    console.error(error?.message ?? String(error));
    process.exit(2);
  }
  const positional = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--') && CREDENTIAL_CLI_STRING_FLAGS.has(rest[i - 1].slice(2)) && !rest[i - 1].includes('=')));
  const emit = (value) => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  const usage = () => {
    console.error(credentialHelp());
    process.exit(2);
  };
  const SUBS = ['list', 'add', 'verify', 'disable', 'enable', 'rm', 'audit', 'bindings', 'bind', 'unbind', 'route', 'owner-sweep'];
  if (!SUBS.includes(sub)) usage();
  const needsId = ['verify', 'disable', 'enable', 'rm', 'audit', 'bind'];
  if (needsId.includes(sub) && positional.length !== 1) usage();
  if (sub === 'add' && positional.length > 0) {
    console.error('secrets are only accepted via --secret-file <path|-> so they never appear in argv or shell history');
    process.exit(2);
  }
  if ((sub === 'bind' || sub === 'bindings') && typeof flags.scope !== 'string') usage();
  if (sub === 'bind' && typeof flags.runner !== 'string') usage();
  if (sub === 'route' && (typeof flags.runner !== 'string' || (typeof flags.project !== 'string' && typeof flags.workspace !== 'string'))) usage();
  if (sub === 'unbind' && positional.length !== 1 && (typeof flags.scope !== 'string' || typeof flags.runner !== 'string')) usage();

  // Argv and local files are validated before any connection opens.
  let addBody = null;
  if (sub === 'add') {
    if (typeof flags.kind !== 'string' || typeof flags.name !== 'string') usage();
    const secretFile = flags['secret-file'];
    if (typeof secretFile !== 'string' || !secretFile) {
      console.error('Provide the secret with --secret-file <path> or --secret-file - (stdin).');
      process.exit(2);
    }
    const secret = await readSecretValueFile({ 'value-file': secretFile }, 'a credential needs a secret');
    addBody = {
      kind: flags.kind,
      name: flags.name,
      ...(typeof flags.agents === 'string' ? { agents: flags.agents.split(',').map((a) => a.trim()).filter(Boolean) } : {}),
      ...(typeof flags['env-name'] === 'string' ? { envName: flags['env-name'] } : {}),
      ...(typeof flags['settings-file'] === 'string' ? { settings: await readJsonObjectFile(flags['settings-file'], 'settings-file') } : {}),
      secret,
    };
  }
  let modelMapping;
  if (sub === 'bind' && typeof flags['model-mapping-file'] === 'string') modelMapping = await readJsonObjectFile(flags['model-mapping-file'], 'model-mapping-file');

  const base = await cliDaemonBaseUrl(flags);
  const failHttp = async (resp) => {
    const failure = await peekApiFailure(resp);
    if (failure.status === 404 && failure.code === 'HUB_LOGIN_REQUIRED') {
      console.error(hubLoginRequiredCliText());
      process.exit(2);
    }
    if (failure.status === 401 && failure.code === 'PRINCIPAL_REQUIRED') {
      console.error(signInOptionsText(base));
      process.exit(4);
    }
    if (failure.status === 503 && failure.code === 'HUB_UNAVAILABLE') {
      console.error('hub unavailable');
      process.stderr.write(JSON.stringify({ error: { code: failure.code, message: failure.message, data: { details: failure.details } } }) + '\n');
      process.exit(5);
    }
    return structuredHttpFailure(failure.response);
  };
  const api = async (method, urlPath, body) => {
    const resp = await fetch(`${base}${urlPath}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!resp.ok) await failHttp(resp);
    const text = await resp.text();
    return text ? JSON.parse(text) : null;
  };
  const id = positional[0];

  if (sub === 'owner-sweep') {
    const body = await api('POST', '/api/admin/credentials/owner-sweep', {});
    if (flags.json) return emit(body);
    const disabled = (body?.disabledBlocked ?? 0) + (body?.disabledDeleted ?? 0);
    console.log(`owners checked ${body?.ownersQueried ?? 0} · disabled ${disabled} (blocked ${body?.disabledBlocked ?? 0}, removed ${body?.disabledDeleted ?? 0}) · undecided ${body?.skippedOwners ?? 0}`);
    for (const credentialId of body?.disabledCredentialIds ?? []) console.log(`disabled ${credentialId}`);
    return;
  }
  if (sub === 'list') {
    const body = await api('GET', '/api/credentials');
    if (flags.json) return emit(body);
    const rows = Array.isArray(body?.credentials) ? body.credentials : [];
    if (rows.length === 0) return console.log('no credentials (add one with od credential add)');
    for (const row of rows) console.log(formatCredentialRow(row));
    return;
  }
  if (sub === 'add') {
    const body = await api('POST', '/api/credentials', addBody);
    addBody.secret = '';
    if (flags.json) return emit(body);
    console.log(`created ${formatCredentialRow(body)}`);
    console.log('bind it before runs use it: od credential bind <id> --scope project:<id>|workspace:<id>|system --runner <runner>');
    return;
  }
  if (sub === 'verify') {
    const body = await api('POST', `/api/credentials/${encodeURIComponent(id)}/verify`, typeof flags.agent === 'string' ? { agent: flags.agent } : {});
    if (flags.json) return emit(body);
    const v = body?.verification ?? {};
    console.log(`${id}\t${v.ok ? 'ok' : `failed${v.error ? `: ${v.error}` : ''}`}${body?.persisted === false ? '\t(not stored: read-only credential)' : ''}`);
    if (!v.ok) process.exitCode = 3;
    return;
  }
  if (sub === 'disable' || sub === 'enable') {
    const body = await api('PATCH', `/api/credentials/${encodeURIComponent(id)}`, { status: sub === 'disable' ? 'disabled' : 'active' });
    if (flags.json) return emit(body);
    console.log(formatCredentialRow(body));
    return;
  }
  if (sub === 'rm') {
    await api('DELETE', `/api/credentials/${encodeURIComponent(id)}`);
    if (flags.json) return emit({ ok: true, id });
    console.log(`removed ${id} (and every binding of it)`);
    return;
  }
  if (sub === 'audit') {
    const limit = typeof flags.limit === 'string' ? `?limit=${encodeURIComponent(flags.limit)}` : '';
    const body = await api('GET', `/api/credentials/${encodeURIComponent(id)}/audit${limit}`);
    if (flags.json) return emit(body);
    for (const e of body?.entries ?? []) console.log([e.at, e.action, e.actorHubUserId ?? '-', e.scope ?? '-', e.runner ?? '-', e.runId ?? '-', e.reason ?? ''].join('\t').replace(/\t$/, ''));
    return;
  }
  if (sub === 'bindings') {
    const body = await api('GET', `/api/credential-bindings?scope=${encodeURIComponent(flags.scope)}`);
    if (flags.json) return emit(body);
    const rows = Array.isArray(body?.bindings) ? body.bindings : [];
    if (rows.length === 0) console.log(`no bindings at ${flags.scope}`);
    for (const b of rows) console.log([b.id, b.runner, b.credentialId, b.credential?.name ?? '(missing)', b.owner?.name ?? b.credential?.ownerHubUserId ?? '-', b.canUnbind ? 'can-unbind' : ''].join('\t').replace(/\t$/, ''));
    return;
  }
  if (sub === 'bind') {
    const body = await api('PUT', '/api/credential-bindings', { scope: flags.scope, runner: flags.runner, credentialId: id, ...(modelMapping ? { modelMapping } : {}) });
    if (flags.json) return emit(body);
    console.log(`${body?.created ? 'bound' : 'moved to the top'}: ${id} → ${flags.scope} (${flags.runner})`);
    // #89: a shared sign-in login rotates its token on refresh; the daemon serializes its runs across members.
    if (body?.warning === 'shared_login_serialized') console.error(`warning: a shared ${flags.runner} sign-in login serves one run at a time across all members; other runs fail with CREDENTIAL_LOGIN_IN_USE and retry`);
    return;
  }
  if (sub === 'unbind') {
    let bindingId = positional[0];
    if (!bindingId) {
      const listed = await api('GET', `/api/credential-bindings?scope=${encodeURIComponent(flags.scope)}`);
      const matches = (listed?.bindings ?? []).filter((b) => b.runner === flags.runner && (typeof flags.credential !== 'string' || b.credentialId === flags.credential));
      if (matches.length !== 1) {
        console.error(matches.length === 0 ? 'no matching binding' : 'several bindings match; pass --credential <id> or the binding id');
        process.exit(2);
      }
      bindingId = matches[0].id;
    }
    await api('DELETE', `/api/credential-bindings/${encodeURIComponent(bindingId)}`);
    if (flags.json) return emit({ ok: true, id: bindingId });
    console.log(`unbound ${bindingId}`);
    return;
  }
  // route
  const qs = new URLSearchParams({ agent: flags.runner });
  if (typeof flags.project === 'string') qs.set('projectId', flags.project);
  if (typeof flags.workspace === 'string') qs.set('workspaceId', flags.workspace);
  if (typeof flags.credential === 'string') qs.set('credentialId', flags.credential);
  const body = await api('GET', `/api/credential-route?${qs.toString()}`);
  const blocked = body?.route?.ok !== true && body?.fallback !== 'personal';
  if (flags.json) {
    emit(body);
  } else if (body?.route?.ok) {
    const r = body.route;
    console.log(`${flags.runner}\t${r.layer}\t${r.scope ?? '-'}\t${r.credential?.id}\t${r.credential?.name ?? ''}\towner ${r.owner?.name ?? r.credential?.ownerHubUserId ?? '-'}${body.effectiveModelMapping ? `\tmodel ${body.effectiveModelMapping.model ?? body.effectiveModelMapping.ANTHROPIC_MODEL ?? '-'}` : ''}`);
  } else if (body?.fallback === 'personal') {
    console.log(`${flags.runner}\tpersonal\t(no binding; runs use the run owner's own keys — mode ${body.mode})`);
  } else {
    console.log(`${flags.runner}\tBLOCKED_CREDENTIAL_SCOPE\t${body?.route?.reason ?? 'unknown'}${body?.route?.layer ? `\tat ${body.route.layer}` : ''}`);
  }
  if (blocked) process.exitCode = 3;
}

function hubLoginRequiredCliText() {
  return `not logged in to a hub: run ${DESIGN_LOOM_PRODUCT.cliName} auth login against a multi-user daemon; for credentials stored only on this daemon use ${DESIGN_LOOM_PRODUCT.cliName} config secret`;
}

async function runHubUser(group, args) {
  const sub = args[0];
  const wantsHelp = !sub || sub === 'help' || args.includes('--help') || args.includes('-h');
  if (wantsHelp) {
    console.log(hubUserHelp(group));
    process.exit(sub === 'help' || args.includes('--help') || args.includes('-h') ? 0 : 2);
  }
  const rest = args.slice(1);
  let flags;
  try {
    flags = parseFlags(rest, { string: HUB_USER_STRING_FLAGS, boolean: HUB_USER_BOOLEAN_FLAGS });
  } catch (error) {
    // `--value` and `--value-json` are refused BEFORE any network I/O (I2).
    if (group === 'secret' && /unknown flag: --value(-json)?\./.test(error?.message ?? '')) {
      console.error('secrets are only accepted via --value-file <path|-> so they never appear in argv or shell history');
      process.exit(2);
    }
    console.error(error?.message ?? String(error));
    process.exit(2);
  }
  const positional = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--') && HUB_USER_STRING_FLAGS.has(rest[i - 1].slice(2)) && !rest[i - 1].includes('=')));
  const emit = (value) => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  const usage = () => {
    console.error(hubUserHelp(group));
    process.exit(2);
  };

  // Argv validation before resolving the daemon URL: a refused invocation
  // never opens a connection.
  let secretName = null;
  let secretValue = null;
  if (group === 'secret') {
    if (!['list', 'set', 'rm'].includes(sub)) usage();
    if (sub !== 'list') {
      if (positional.length !== 1) {
        if (sub === 'set' && positional.length > 1) {
          console.error('secrets are only accepted via --value-file <path|-> so they never appear in argv or shell history');
          process.exit(2);
        }
        usage();
      }
      secretName = positional[0];
    }
    if (sub === 'set') secretValue = await readSecretValueFile(flags, 'use od secret rm to clear');
  } else if (group === 'settings') {
    if (!['get', 'set'].includes(sub)) usage();
    if (positional.length !== 0) usage();
  } else if (group === 'keys') {
    if (!['list', 'revoke'].includes(sub)) usage();
    if (sub === 'revoke' && positional.length !== 1) usage();
    if (sub === 'list' && positional.length !== 0) usage();
  }

  const base = await cliDaemonBaseUrl(flags);
  const bearer = hubUserBearerNote();

  /** The four local exit cases (2/3/4/5) are checked before `structuredHttpFailure`. */
  const failHttp = async (resp) => {
    const failure = await peekApiFailure(resp);
    if (failure.status === 404 && failure.code === 'HUB_LOGIN_REQUIRED') {
      console.error(hubLoginRequiredCliText());
      process.exit(2);
    }
    if (failure.status === 401 && (failure.code === 'PRINCIPAL_REQUIRED' || failure.code === 'HUB_LOGIN_REQUIRED')) {
      if (failure.code === 'PRINCIPAL_REQUIRED') console.error(signInOptionsText(base));
      else console.error(hubLoginRequiredCliText());
      process.stderr.write(JSON.stringify({ error: { code: failure.code, message: failure.message, data: { details: failure.details } } }) + '\n');
      process.exit(failure.code === 'PRINCIPAL_REQUIRED' ? 4 : 2);
    }
    if (failure.status === 503 && failure.code === 'HUB_UNAVAILABLE') {
      console.error('hub unavailable');
      process.stderr.write(JSON.stringify({ error: { code: failure.code, message: failure.message, data: { details: failure.details } } }) + '\n');
      process.exit(5);
    }
    if (failure.code === 'VALIDATION_FAILED' && (failure.details?.hubError || failure.details?.path)) {
      console.error(`validation failed: ${failure.details.hubError ?? ''}${failure.details.path ? ` at ${failure.details.path}` : ''}`.trim());
    }
    return structuredHttpFailure(failure.response);
  };
  const api = async (method, urlPath, body) => {
    const resp = await fetch(`${base}${urlPath}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!resp.ok) await failHttp(resp);
    const text = await resp.text();
    return text ? JSON.parse(text) : null;
  };

  if (group === 'secret') {
    if (sub === 'list') {
      const body = await api('GET', '/api/user/secrets');
      if (flags.json) return emit(body);
      const rows = Array.isArray(body?.secrets) ? body.secrets : [];
      if (rows.length === 0) {
        const catalog = body?.catalog ?? {};
        const names = [...(catalog.fixed ?? []), ...(catalog.prefixes ?? []).map((p) => `${p}<id>`)];
        console.log(`no hub secrets (catalog: ${names.join(', ') || '-'})`);
        return;
      }
      for (const row of rows) console.log(`${row.name}\t…${row.tail ?? ''}\t${row.updatedAt ?? '-'}\thub`);
      return;
    }
    if (sub === 'set') {
      const body = await api('PUT', `/api/user/secrets/${encodeURIComponent(secretName)}`, { value: secretValue });
      if (flags.json) return emit(body);
      console.log(`${body?.name ?? secretName} …${body?.tail ?? ''} (${body?.created ? 'created' : 'updated'})`);
      return;
    }
    await api('DELETE', `/api/user/secrets/${encodeURIComponent(secretName)}`);
    if (flags.json) return emit({ ok: true, name: secretName });
    console.log(`removed ${secretName}`);
    return;
  }

  if (group === 'keys') {
    if (sub === 'list') {
      const body = await api('GET', '/api/user/keys');
      if (flags.json) return emit(body);
      const keys = Array.isArray(body?.keys) ? body.keys : [];
      if (keys.length === 0) {
        console.log('no keys');
        return;
      }
      for (const k of keys) {
        console.log([k.id, k.kind, k.deviceLabel ?? '-', k.lastSeenAt ?? '-', k.current ? 'current' : ''].join('\t').replace(/\t$/, ''));
      }
      return;
    }
    const id = positional[0];
    const body = await api('DELETE', `/api/user/keys/${encodeURIComponent(id)}`);
    const note = body?.current
      ? 'note: that was the key this command used; further od commands need a new key (od auth login)'
      : null;
    if (flags.json) return emit({ ...body, ...(note ? { note } : {}) });
    console.log(`revoked ${body?.id ?? id}`);
    if (note) console.log(note);
    return;
  }

  // settings
  if (sub === 'get') {
    const body = await api('GET', '/api/user/settings');
    if (flags.json) return emit(body);
    console.log(formatHubUserSettings(body));
    return;
  }
  const jsonFile = flags['json-file'];
  if (typeof jsonFile !== 'string' || !jsonFile) {
    console.error('Provide the settings with --json-file <path> or --json-file - (stdin).');
    process.exit(2);
  }
  let patch;
  try {
    const raw = jsonFile === '-' ? await readStdinUtf8() : readFileSync(jsonFile, 'utf8');
    patch = JSON.parse(raw);
  } catch (err) {
    console.error(`cannot read --json-file as JSON: ${err?.message ?? err}`);
    process.exit(2);
  }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    console.error('--json-file must contain a JSON object');
    process.exit(2);
  }
  const replace = flags.replace === true;
  const retries = flags.retries !== undefined ? Number(flags.retries) : (replace ? 0 : 3);
  if (!Number.isInteger(retries) || retries < 0) {
    console.error('--retries must be a non-negative integer');
    process.exit(2);
  }
  let explicitRevision = null;
  if (flags.revision !== undefined) {
    explicitRevision = Number(flags.revision);
    if (!Number.isInteger(explicitRevision) || explicitRevision < 0) {
      console.error('--revision must be a non-negative integer');
      process.exit(2);
    }
  }

  let attempts = 0;
  let lastConflictRevision = null;
  let fromRevision = null;
  while (attempts <= retries) {
    attempts += 1;
    let revision;
    let next;
    if (replace && explicitRevision !== null) {
      revision = explicitRevision;
      next = { ...patch, schemaVersion: 1 };
    } else {
      const current = await api('GET', '/api/user/settings');
      revision = current?.revision ?? 0;
      next = replace ? { ...patch, schemaVersion: 1 } : mergeHubUserSettings(current?.settings ?? {}, patch);
    }
    if (fromRevision === null) fromRevision = revision;
    const resp = await fetch(`${base}/api/user/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: next, revision }),
    });
    if (resp.ok) {
      const text = await resp.text();
      const body = text ? JSON.parse(text) : {};
      if (flags.json) return emit({ revision: body?.revision, updatedAt: body?.updatedAt, attempts });
      console.log(`settings revision ${fromRevision} → ${body?.revision}`);
      return;
    }
    if (resp.status === 409) {
      const failure = await peekApiFailure(resp);
      if (failure.code === 'CONFLICT') {
        lastConflictRevision = typeof failure.details?.revision === 'number' ? failure.details.revision : null;
        if (replace && explicitRevision !== null) break;
        continue;
      }
      return structuredHttpFailure(failure.response);
    }
    await failHttp(resp);
  }
  process.stderr.write(JSON.stringify({
    error: {
      code: 'CONFLICT',
      message: `settings changed concurrently (live revision ${lastConflictRevision ?? '?'}); re-run`,
      data: { revision: lastConflictRevision },
    },
  }) + '\n');
  process.exit(3);
}

/** Default `od settings set` merge: shallow, one level deeper for agentModels / agentEnv per agent. */
function mergeHubUserSettings(current, patch) {
  const cur = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  const next = { ...cur, ...patch };
  if (patch.agentModels && typeof patch.agentModels === 'object') {
    next.agentModels = { ...(cur.agentModels ?? {}), ...patch.agentModels };
  }
  if (patch.agentEnv && typeof patch.agentEnv === 'object') {
    const merged = { ...(cur.agentEnv ?? {}) };
    for (const [agent, env] of Object.entries(patch.agentEnv)) {
      merged[agent] = { ...(cur.agentEnv?.[agent] ?? {}), ...(env && typeof env === 'object' ? env : {}) };
    }
    next.agentEnv = merged;
  }
  next.schemaVersion = 1;
  return next;
}

function formatHubUserSettings(body) {
  const doc = body?.settings ?? {};
  const lines = [`revision ${body?.revision ?? '?'} · updated ${body?.updatedAt ?? 'never'}`];
  if (doc.defaultAgentId) lines.push(`defaultAgentId: ${doc.defaultAgentId}`);
  const models = Object.entries(doc.agentModels ?? {});
  if (models.length) {
    lines.push('agentModels:');
    for (const [agent, cfg] of models) {
      const model = cfg && typeof cfg === 'object' && typeof cfg.model === 'string' ? cfg.model : JSON.stringify(cfg);
      lines.push(`  agentModels: ${agent}=${model}`);
    }
  }
  const envs = Object.entries(doc.agentEnv ?? {});
  if (envs.some(([, env]) => env && Object.keys(env).length)) {
    lines.push('agentEnv:');
    for (const [agent, env] of envs) {
      for (const [k, v] of Object.entries(env ?? {})) lines.push(`  agentEnv: ${agent}.${k}=${v}`);
    }
  }
  const byok = Array.isArray(doc.byokProfiles) ? doc.byokProfiles.map((p) => p?.id).filter(Boolean) : [];
  if (byok.length) lines.push(`byokProfiles: ${byok.join(', ')}`);
  const secrets = Array.isArray(body?.secrets) ? body.secrets : [];
  if (secrets.length) lines.push(`secrets: ${secrets.map((s) => `${s.name} …${s.tail ?? ''}`).join(', ')}`);
  return lines.join('\n');
}

/** Which env-derived bearer this process installed (for the `od keys revoke` self note). */
function hubUserBearerNote() {
  try {
    if (process.env.OD_CONTROL_KEY?.trim()) return { source: 'env' };
    if (process.env.OD_CONTROL_KEY_FILE?.trim()) return { source: 'env-file' };
  } catch {
    // ignore
  }
  return null;
}

async function runConfig(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    console.log(publicCliHelp(`Usage:
  od config list                      Print the full app config as JSON.
  od config get <key>                 Print one top-level key.
  od config set <key> <value>         Set a top-level key (string / number / boolean).
  od config set <key> --value-json '<json>'
                                       Set a key to a JSON value.
  od config unset <key>               Remove a top-level key.

  od config secret list [--json]
                                       List stored CLI credentials (agentCliEnv) by tail only.
  od config secret set <agentId> <ENV_KEY> --value-file <path|->
                                       Store a CLI credential read from a file or stdin.
  od config secret unset <agentId> <ENV_KEY>
                                       Remove a stored CLI credential.

Credential values are printed as \`od:masked:<last4>\`; sending a placeholder
back leaves the stored secret unchanged. Secrets are only accepted through
--value-file so they never appear in argv or shell history.
These are THIS daemon's local app-config credentials. On a multi-user daemon
they are refused (USE_USER_SETTINGS); hub-account secrets are managed with
\`od secret ...\`.

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base.
  --json               Emit raw JSON.`));
    process.exit(args.length === 0 ? 2 : 0);
  }
  const sub = args[0];
  const rest = args.slice(1);
  const flags = parseFlags(rest, { string: CONFIG_STRING_FLAGS, boolean: CONFIG_BOOLEAN_FLAGS });
  if (sub === 'secret') {
    // Validate argv before resolving the daemon URL so a refused invocation
    // never opens a connection.
    return runConfigSecret(rest, flags);
  }
  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');

  const fetchConfig = async () => {
    const resp = await fetch(`${base}/api/app-config`);
    if (!resp.ok) return structuredHttpFailure(resp);
    const data = await resp.json();
    return data?.config ?? {};
  };
  const writeConfig = async (next) => {
    const resp = await fetch(`${base}/api/app-config`, {
      method:  'PUT',
      headers: { 'content-type': 'application/json' },
      body:    JSON.stringify(next),
    });
    if (!resp.ok) return structuredHttpFailure(resp);
    return (await resp.json())?.config ?? next;
  };

  switch (sub) {
    case 'list': {
      const cfg = await fetchConfig();
      process.stdout.write(JSON.stringify(cfg, null, 2) + '\n');
      return;
    }
    case 'get': {
      const key = rest.find((a) => !a.startsWith('-'));
      if (!key) {
        console.error(publicCliHelp('Usage: od config get <key>'));
        process.exit(2);
      }
      const cfg = await fetchConfig();
      const value = cfg?.[key];
      if (flags.json) {
        process.stdout.write(JSON.stringify(value ?? null, null, 2) + '\n');
      } else {
        console.log(value === undefined ? '' : (typeof value === 'string' ? value : JSON.stringify(value, null, 2)));
      }
      return;
    }
    case 'set': {
      const positional = rest.filter((a) => !a.startsWith('-')
        && a !== flags.value
        && a !== flags['value-json']);
      const [key, scalarValue] = positional;
      if (!key) {
        console.error(publicCliHelp('Usage: od config set <key> <value> | od config set <key> --value-json <json>'));
        process.exit(2);
      }
      let parsed;
      if (typeof flags['value-json'] === 'string') {
        try { parsed = JSON.parse(flags['value-json']); } catch (err) {
          console.error(`--value-json must be valid JSON: ${err.message}`);
          process.exit(2);
        }
      } else if (typeof flags.value === 'string') {
        parsed = coerceCliValue(flags.value);
      } else if (scalarValue !== undefined) {
        parsed = coerceCliValue(scalarValue);
      } else {
        console.error('Provide a value (positional, --value, or --value-json).');
        process.exit(2);
      }
      const cfg = await fetchConfig();
      // `credentialSource` is response-only (F10a); never echo it into a write.
      const { credentialSource: _ignoredSet, ...writableSet } = cfg;
      const next = { ...writableSet, [key]: parsed };
      const written = await writeConfig(next);
      if (flags.json) {
        process.stdout.write(JSON.stringify(written, null, 2) + '\n');
      } else {
        console.log(`[config] set ${key}`);
      }
      return;
    }
    case 'unset': {
      const key = rest.find((a) => !a.startsWith('-'));
      if (!key) {
        console.error(publicCliHelp('Usage: od config unset <key>'));
        process.exit(2);
      }
      const cfg = await fetchConfig();
      const { credentialSource: _ignoredUnset, ...next } = cfg;
      delete next[key];
      const written = await writeConfig(next);
      if (flags.json) {
        process.stdout.write(JSON.stringify(written, null, 2) + '\n');
      } else {
        console.log(`[config] unset ${key}`);
      }
      return;
    }
    default:
      console.error(`unknown subcommand: od config ${sub}`);
      process.exit(2);
  }
}

// ---------------------------------------------------------------------------
// od config secret … — stored CLI credentials (F10a).
//
// The daemon never returns a stored agentCliEnv credential in plaintext; GET
// carries `od:masked:<tail>` plus a `credentialSource` map. This verb is the
// CLI surface for that contract: the value only ever travels through
// --value-file (a path or `-` for stdin), the whole map is echoed back so the
// daemon restores every other placeholder, and stdout only ever shows tails.
// ---------------------------------------------------------------------------

function configSecretRows(cfg) {
  const rows = [];
  const source = cfg?.credentialSource;
  if (!source || typeof source !== 'object') return rows;
  for (const [agentId, keys] of Object.entries(source)) {
    if (!keys || typeof keys !== 'object') continue;
    for (const [envKey, sourceName] of Object.entries(keys)) {
      const parsed = parseMaskedCredentialPlaceholder(cfg?.agentCliEnv?.[agentId]?.[envKey]);
      rows.push({ agentId, envKey, tail: parsed?.tail ?? '', source: sourceName });
    }
  }
  return rows;
}

/**
 * Shared by `od config secret set` and `od secret set` (F12a): the value comes
 * ONLY from `--value-file <path|->` so it never appears in argv or shell
 * history. Strips exactly one trailing newline (the shell's, not the
 * secret's); an empty value is a usage error (exit 2).
 */
async function readSecretValueFile(flags, emptyHint) {
  const valueFile = flags['value-file'];
  if (typeof valueFile !== 'string' || !valueFile) {
    console.error('Provide the secret with --value-file <path> or --value-file - (stdin).');
    process.exit(2);
  }
  let raw;
  if (valueFile === '-') {
    raw = await readStdinUtf8();
  } else {
    const fs = await import('node:fs/promises');
    try {
      raw = await fs.readFile(valueFile, 'utf8');
    } catch (err) {
      console.error(`cannot read --value-file: ${err.message}`);
      process.exit(2);
    }
  }
  const value = raw.replace(/\r?\n$/, '');
  if (!value.trim()) {
    console.error(`the secret value is empty; ${emptyHint}`);
    process.exit(2);
  }
  return value;
}

async function runConfigSecret(rest, flags) {
  const verb = rest[0];
  const positional = rest.slice(1).filter((a) => !a.startsWith('-')
    && a !== flags['daemon-url']
    && a !== flags['value-file']
    && a !== flags.value
    && a !== flags['value-json']);
  const usage = 'Usage: od config secret list [--json] | set <agentId> <ENV_KEY> --value-file <path|-> [--json] | unset <agentId> <ENV_KEY> [--json]';
  if (!verb || verb === 'help') {
    console.error(usage);
    process.exit(2);
  }
  if (verb !== 'list' && verb !== 'set' && verb !== 'unset') {
    console.error(`unknown subcommand: od config secret ${verb}\n${usage}`);
    process.exit(2);
  }

  let agentId;
  let envKey;
  let value;
  if (verb !== 'list') {
    [agentId, envKey] = positional;
    if (!agentId || !envKey) {
      console.error(usage);
      process.exit(2);
    }
    if (!CREDENTIAL_ENV_NAMES.has(envKey)) {
      console.error(
        `${envKey} is not a credential key. Allowed: ${[...CREDENTIAL_ENV_NAMES].sort().join(', ')}.`
        + ' Use `od config set agentCliEnv --value-json` for non-secret env.',
      );
      process.exit(2);
    }
  }
  if (verb === 'set') {
    if (positional.length > 2 || typeof flags.value === 'string' || typeof flags['value-json'] === 'string') {
      console.error('secrets are only accepted via --value-file <path|-> so they never appear in argv or shell history');
      process.exit(2);
    }
    value = await readSecretValueFile(flags, 'use `od config secret unset` to clear a stored credential');
  }

  const base = (await libraryDaemonUrl(flags)).replace(/\/$/, '');
  const fetchConfig = async () => {
    const resp = await fetch(`${base}/api/app-config`);
    if (!resp.ok) return structuredHttpFailure(resp);
    const data = await resp.json();
    return data?.config ?? {};
  };
  const writeConfig = async (next) => {
    const resp = await fetch(`${base}/api/app-config`, {
      method:  'PUT',
      headers: { 'content-type': 'application/json' },
      body:    JSON.stringify(next),
    });
    if (!resp.ok) {
      // F12a §5.3: a multi-user daemon keeps credentials in the hub account.
      const failure = await peekApiFailure(resp);
      if (failure.code === 'USE_USER_SETTINGS') {
        console.error(`this daemon is multi-user; credentials live in your hub account — use: od secret set ${envKey} --value-file -`);
        process.exit(2);
      }
      return structuredHttpFailure(failure.response);
    }
    return (await resp.json())?.config ?? {};
  };

  if (verb === 'list') {
    const rows = configSecretRows(await fetchConfig());
    if (flags.json) {
      process.stdout.write(JSON.stringify({ secrets: rows }, null, 2) + '\n');
      return;
    }
    if (rows.length === 0) {
      console.log('no stored CLI credentials');
      return;
    }
    for (const row of rows) {
      console.log(`${row.agentId}\t${row.envKey}\tconfigured\t…${row.tail}\t${row.source}`);
    }
    return;
  }

  // GET first, and never PUT a partial map: `agentCliEnv` is whole-map
  // replace on the daemon, so an absent key would clear a stored credential.
  const cfg = await fetchConfig();
  const currentEnv = cfg?.agentCliEnv && typeof cfg.agentCliEnv === 'object' ? cfg.agentCliEnv : {};
  const nextAgentEnv = { ...(currentEnv[agentId] ?? {}) };
  if (verb === 'set') nextAgentEnv[envKey] = value;
  else delete nextAgentEnv[envKey];
  const nextEnv = { ...currentEnv };
  if (Object.keys(nextAgentEnv).length > 0) nextEnv[agentId] = nextAgentEnv;
  else delete nextEnv[agentId];
  // `credentialSource` is response-only; the daemon ignores it, but do not
  // send back what the daemon did not ask for.
  const { credentialSource: _ignored, ...writable } = cfg;
  const written = await writeConfig({ ...writable, agentCliEnv: nextEnv });

  const echoed = configSecretRows(written).find((row) => row.agentId === agentId && row.envKey === envKey);
  if (verb === 'set') {
    // The echo is the only proof the daemon kept the value (normalisation can
    // drop an auth key that has no base URL and no intent). Never report a
    // source the echo did not carry.
    if (!echoed) {
      const detail = 'the daemon did not store this credential (see `od config get agentCliEnvIntent`)';
      if (flags.json) {
        process.stdout.write(JSON.stringify({ agentId, envKey, stored: false, detail }, null, 2) + '\n');
      } else {
        console.error(`[config] ${agentId} ${envKey}: ${detail}`);
      }
      process.exit(1);
    }
    if (flags.json) {
      process.stdout.write(JSON.stringify({ agentId, envKey, stored: true, tail: echoed.tail, source: echoed.source }, null, 2) + '\n');
    } else {
      console.log(`[config] set ${agentId} ${envKey} (…${echoed.tail})`);
    }
    return;
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify({ agentId, envKey, removed: !echoed }, null, 2) + '\n');
  } else {
    console.log(`[config] unset ${agentId} ${envKey}`);
  }
}

// ---------------------------------------------------------------------------
// Subcommand: od memory …
//
// Headless surface for the same editable markdown memory tree shown in
// Settings. Agents can inspect what will be injected into future prompts,
// edit a node, or move a node between memory buckets without scraping the UI.
// ---------------------------------------------------------------------------

function printMemoryHelp() {
  console.log(publicCliHelp(`Usage:
  od memory tree list [--json]
      List derived memory-tree folders and entry nodes.

  od memory tree view <id> [--json]
      Print one folder node or entry body.

  od memory tree edit <id> [--name <title>] [--description <text>]
                       [--type user|feedback|project|reference]
                       [--body <markdown> | --body-file <path|->] [--json]
      Patch an editable entry node. Folder nodes are derived from entry types.

  od memory tree move <id> --type user|feedback|project|reference [--json]
      Move an entry node to a different memory bucket while preserving its id.

  od memory profile show [--json]
      Print the singleton structured user profile (the PRE-loop reads this to
      expand a short query into a brief), or "no profile yet" when unset.

  od memory profile set [--field "Label=Value" ...] [--prompt-file <path|->]
                        [--description <text>] [--json]
      Upsert the user_profile entry. --field merges by label into the existing
      profile body; --prompt-file (path or - for stdin) replaces the body
      verbatim. Combine both: --prompt-file seeds the body, --field overrides.

  od memory rule list [--json]
      List verified rule memories (name + description). The POST loop enforces
      these as scorecard rubric items.

  od memory rule add --name <name> --assertion <text> --check <text>
                     [--description <text>] [--rationale <text>]
                     [--prompt-file <path|->] [--json]
      Add a rule. The body is "Assertion: …\nCheck: …" (plus an optional
      Rationale line), or the verbatim --prompt-file content when supplied.

  od memory rule suggest --note <text> [--target <label>] [--file <path>]
                         [--current-text <text>] [--json]
  od memory rule suggest --prompt-file <path|-> [--json]
      Distil annotations into candidate rule proposals (display-only). Pass one
      annotation via --note, or a JSON array of annotations / one note per line
      via --prompt-file. Keep one with: od memory rule add.

  od memory verify [list] [--json]
      List recent POST self-verify enforcement outcomes (pass/fail/missing) the
      daemon recorded for artifact turns with active rules.
  od memory verify clear [--json]
      Drop the in-memory verification history.

  od memory config [--enabled true|false] [--extraction true|false]
                   [--profile true|false] [--rewrite true|false]
                   [--verify true|false] [--json]
      With no toggle flags, print every memory switch. With flags, PATCH the
      config and print the result. --profile/--rewrite/--verify map to the
      profile/rewrite/verify hooks; --extraction maps to chatExtractionEnabled.

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base.`));
}

function memoryPositionals(values) {
  const out = [];
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (!value) continue;
    if (value.startsWith('--')) {
      const eq = value.indexOf('=');
      const key = eq >= 0 ? value.slice(2, eq) : value.slice(2);
      if (eq < 0 && MEMORY_STRING_FLAGS.has(key)) i++;
      continue;
    }
    out.push(value);
  }
  return out;
}

async function readMemoryBodyFromFlags(flags) {
  if (typeof flags.body === 'string') return flags.body;
  if (typeof flags['body-file'] !== 'string') return undefined;
  const path = flags['body-file'];
  if (path === '-') {
    let body = '';
    for await (const chunk of process.stdin) body += chunk;
    return body;
  }
  const { readFile } = await import('node:fs/promises');
  return await readFile(path, 'utf8');
}

function formatMemoryTreeRow(node) {
  return [
    node.id,
    node.parentId ?? '-',
    node.path,
    node.kind,
    node.type ?? '-',
    node.scope,
    node.name,
  ].join('\t');
}

function printMemoryEntry(entry) {
  console.log(`# ${entry.name}`);
  console.log(`id: ${entry.id}`);
  console.log(`type: ${entry.type}`);
  console.log(`description: ${entry.description || '-'}`);
  console.log('');
  process.stdout.write(`${entry.body ?? ''}\n`);
}

async function fetchMemoryTree(base) {
  let resp;
  try {
    resp = await fetch(`${base}/api/memory/tree`);
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  return await resp.json();
}

async function patchMemoryTreeNode(base, id, body) {
  let resp;
  try {
    resp = await fetch(`${base}/api/memory/tree/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  return await resp.json();
}

// GET /api/memory/:id, returning the MemoryEntry or null on a 404. Used by the
// profile/rule subcommands so they can read-before-write (merge) without
// crashing when the entry doesn't exist yet.
async function fetchMemoryEntry(base, id) {
  let resp;
  try {
    resp = await fetch(`${base}/api/memory/${encodeURIComponent(id)}`);
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (resp.status === 404) return null;
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  return data.entry ?? data;
}

// Read the verbatim prose body for `od memory profile set` / `rule add`.
// Accepts `--prompt-file <path>` or `--prompt-file -` (stdin). Returns
// undefined when neither is supplied so the caller can fall back to flags.
async function readMemoryPromptFile(flags) {
  if (typeof flags['prompt-file'] !== 'string' || flags['prompt-file'].length === 0) {
    return undefined;
  }
  const path = flags['prompt-file'];
  if (path === '-') {
    return await new Promise((resolve, reject) => {
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => { buf += chunk; });
      process.stdin.on('end', () => resolve(buf));
      process.stdin.on('error', reject);
    });
  }
  const { readFile } = await import('node:fs/promises');
  return await readFile(path, 'utf8');
}

// Collect repeated `--field "Label=Value"` flags from the raw argv slice.
// parseFlags collapses duplicate keys, so we scan manually like `--input`
// in `od plugin apply`. Returns an ordered list of {label, value} pairs.
function collectMemoryFieldFlags(rest) {
  const out = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] !== '--field') continue;
    const raw = rest[i + 1];
    if (typeof raw !== 'string') continue;
    i += 1;
    const eq = raw.indexOf('=');
    if (eq <= 0) continue;
    const label = raw.slice(0, eq).trim();
    const value = raw.slice(eq + 1).trim();
    if (label) out.push({ label, value });
  }
  return out;
}

// The profile body is the canonical flat "- Label: value" markdown list shared
// by the web Profile panel and the daemon onboarding-capture path
// (apps/daemon/src/memory.ts). We parse it back into label→value so `--field`
// upserts can merge by label rather than blindly appending, then re-render in
// the same plain shape so a CLI-written profile round-trips through the UI.
// A legacy "- **Label:** value" line is tolerated on read. Lines that don't
// match (free prose, blank lines, headings) are preserved verbatim ahead of
// the list.
function parseProfileBody(body) {
  const labels = [];
  const byLabel = new Map();
  const preamble = [];
  for (const line of (body ?? '').split('\n')) {
    const match = /^\s*-\s+(.+?):\s*(.*)$/.exec(line);
    if (match) {
      const label = match[1].replace(/\*\*/g, '').trim();
      const value = match[2].replace(/^\*\*\s*/, '').replace(/\s*\*\*$/, '').trim();
      if (!byLabel.has(label)) labels.push(label);
      byLabel.set(label, value);
    } else if (line.trim().length > 0) {
      preamble.push(line);
    }
  }
  return { labels, byLabel, preamble };
}

function renderProfileBody(parsed) {
  const lines = [];
  if (parsed.preamble.length > 0) {
    lines.push(...parsed.preamble, '');
  }
  for (const label of parsed.labels) {
    lines.push(`- ${label}: ${parsed.byLabel.get(label) ?? ''}`);
  }
  return lines.join('\n');
}

function printMemoryProfile(entry) {
  if (!entry) {
    console.log('no profile yet');
    return;
  }
  printMemoryEntry(entry);
}

// `od memory config` reads every switch off GET /api/memory (the master
// `enabled`, the extraction hook `chatExtractionEnabled`, and the three new
// loop hooks). The new flags may be absent from older daemons / before the
// route patch lands, so we coalesce missing booleans to a printable dash.
function formatMemoryConfigSwitch(value) {
  if (value === true) return 'on';
  if (value === false) return 'off';
  return '-';
}

async function runMemory(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    printMemoryHelp();
    process.exit(args.length === 0 ? 2 : 0);
  }
  const topic = args[0];
  if (
    topic !== 'tree'
    && topic !== 'profile'
    && topic !== 'rule'
    && topic !== 'config'
    && topic !== 'verify'
  ) {
    console.error(`unknown subcommand: od memory ${topic}`);
    printMemoryHelp();
    process.exit(2);
  }
  // `od memory config` takes no inner action verb; the others are
  // `<topic> <action>` and re-scan positionals below for the verb.
  const rest = args.slice(1);
  let flags;
  try {
    flags = parseFlags(rest, {
      string: MEMORY_STRING_FLAGS,
      boolean: MEMORY_BOOLEAN_FLAGS,
    });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const base = await cliDaemonBaseUrl(flags);
  const writeJson = (data) =>
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');

  if (topic === 'profile') {
    return runMemoryProfile(base, rest, flags, writeJson);
  }
  if (topic === 'rule') {
    return runMemoryRule(base, rest, flags, writeJson);
  }
  if (topic === 'verify') {
    return runMemoryVerify(base, rest, flags, writeJson);
  }
  if (topic === 'config') {
    return runMemoryConfig(base, rest, flags, writeJson);
  }

  const parts = memoryPositionals(rest);
  const action = parts[0] ?? 'list';

  if (action === 'list') {
    const data = await fetchMemoryTree(base);
    if (flags.json) return writeJson(data);
    const tree = data.tree ?? [];
    if (tree.length === 0) {
      console.log('No memory tree nodes.');
      return;
    }
    console.log('# id\tparent\tpath\tkind\ttype\tscope\tname');
    for (const node of tree) console.log(formatMemoryTreeRow(node));
    return;
  }

  if (action === 'view') {
    const id = parts[1];
    if (!id) {
      console.error(publicCliHelp('Usage: od memory tree view <id>'));
      process.exit(2);
    }
    const treeData = await fetchMemoryTree(base);
    const node = (treeData.tree ?? []).find((item) => item.id === id);
    if (!node) {
      console.error(`memory tree node not found: ${id}`);
      process.exit(4);
    }
    if (node.kind === 'folder') {
      if (flags.json) return writeJson({ node });
      console.log(`${node.path}\t${node.name}\t${node.childrenCount ?? 0} children`);
      return;
    }
    let resp;
    try {
      resp = await fetch(`${base}/api/memory/${encodeURIComponent(id)}`);
    } catch (err) {
      surfaceFetchError(err, base);
      process.exit(3);
    }
    if (!resp.ok) return structuredHttpFailure(resp);
    const data = await resp.json();
    if (flags.json) return writeJson(data);
    printMemoryEntry(data.entry ?? data);
    return;
  }

  if (action === 'edit') {
    const id = parts[1];
    if (!id) {
      console.error(publicCliHelp('Usage: od memory tree edit <id> [--name ...] [--description ...] [--type ...] [--body ...|--body-file ...]'));
      process.exit(2);
    }
    const body = {};
    if (typeof flags.name === 'string') body.name = flags.name;
    if (typeof flags.description === 'string') body.description = flags.description;
    if (typeof flags.type === 'string') body.type = flags.type;
    const nextBody = await readMemoryBodyFromFlags(flags);
    if (typeof nextBody === 'string') body.body = nextBody;
    if (Object.keys(body).length === 0) {
      console.error('nothing to edit; pass --name, --description, --type, --body, or --body-file');
      process.exit(2);
    }
    const data = await patchMemoryTreeNode(base, id, body);
    if (flags.json) return writeJson(data);
    console.log(`[memory] updated ${data.entry?.id ?? id}`);
    return;
  }

  if (action === 'move') {
    const id = parts[1];
    const type = flags.type ?? parts[2];
    if (!id || !type) {
      console.error(publicCliHelp('Usage: od memory tree move <id> --type user|feedback|project|reference'));
      process.exit(2);
    }
    const data = await patchMemoryTreeNode(base, id, { type });
    if (flags.json) return writeJson(data);
    console.log(`[memory] moved ${data.entry?.id ?? id} to ${data.entry?.type ?? type}`);
    return;
  }

  console.error(`unknown subcommand: od memory tree ${action}`);
  printMemoryHelp();
  process.exit(2);
}

// `od memory profile <show|set>` — the singleton structured user profile the
// PRE loop (intent gateway) reads to expand a short query into a full brief.
// Same store as every other memory entry; the well-known id is `user_profile`.
async function runMemoryProfile(base, rest, flags, writeJson) {
  const parts = memoryPositionals(rest);
  const action = parts[0] ?? 'show';
  const PROFILE_ID = 'user_profile';

  if (action === 'show') {
    const entry = await fetchMemoryEntry(base, PROFILE_ID);
    if (flags.json) return writeJson(entry ?? null);
    printMemoryProfile(entry);
    return;
  }

  if (action === 'set') {
    const fields = collectMemoryFieldFlags(rest);
    const promptBody = await readMemoryPromptFile(flags);
    if (fields.length === 0 && typeof promptBody !== 'string') {
      console.error(publicCliHelp('Usage: od memory profile set [--field "Label=Value" ...] [--prompt-file <path|->] [--description <text>]'));
      process.exit(2);
    }
    const existing = await fetchMemoryEntry(base, PROFILE_ID);
    // --prompt-file replaces the body verbatim; otherwise we merge --field
    // pairs by label into the existing profile body.
    const parsed = typeof promptBody === 'string'
      ? parseProfileBody(promptBody)
      : parseProfileBody(existing?.body ?? '');
    for (const { label, value } of fields) {
      if (!parsed.byLabel.has(label)) parsed.labels.push(label);
      parsed.byLabel.set(label, value);
    }
    const nextBody = renderProfileBody(parsed);
    const payload = {
      type: 'profile',
      name: existing?.name || 'Work profile',
      description: typeof flags.description === 'string'
        ? flags.description
        : (existing?.description ?? 'How I work — read by the intent gateway.'),
      body: nextBody,
    };
    let resp;
    try {
      resp = await fetch(`${base}/api/memory/${encodeURIComponent(PROFILE_ID)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      surfaceFetchError(err, base);
      process.exit(3);
    }
    if (!resp.ok) return structuredHttpFailure(resp);
    const data = await resp.json();
    if (flags.json) return writeJson(data.entry ?? data);
    console.log(`[memory] saved profile ${data.entry?.id ?? PROFILE_ID}`);
    printMemoryProfile(data.entry ?? data);
    return;
  }

  console.error(`unknown subcommand: od memory profile ${action}`);
  printMemoryHelp();
  process.exit(2);
}

// `od memory rule <list|add>` — verified rules (assertion + check) the POST
// self-verify loop enforces as scorecard rubric items.
async function runMemoryRule(base, rest, flags, writeJson) {
  const parts = memoryPositionals(rest);
  const action = parts[0] ?? 'list';

  if (action === 'list') {
    let resp;
    try {
      resp = await fetch(`${base}/api/memory`);
    } catch (err) {
      surfaceFetchError(err, base);
      process.exit(3);
    }
    if (!resp.ok) return structuredHttpFailure(resp);
    const data = await resp.json();
    const rules = (data.entries ?? []).filter((e) => e.type === 'rule');
    if (flags.json) return writeJson({ rules });
    if (rules.length === 0) {
      console.log('No rule memories.');
      return;
    }
    for (const rule of rules) {
      console.log(`${rule.id}\t${rule.name}\t${rule.description || '-'}`);
    }
    return;
  }

  if (action === 'add') {
    const name = flags.name;
    if (typeof name !== 'string' || name.length === 0) {
      console.error(publicCliHelp('Usage: od memory rule add --name <name> --assertion <text> --check <text> [--description <text>] [--rationale <text>] [--prompt-file <path|->]'));
      process.exit(2);
    }
    // --prompt-file content becomes the rule body verbatim; otherwise we
    // compose "Assertion: …\nCheck: …" (+ optional Rationale) from flags.
    const promptBody = await readMemoryPromptFile(flags);
    let body;
    if (typeof promptBody === 'string') {
      body = promptBody;
    } else {
      const assertion = flags.assertion;
      const check = flags.check;
      if (typeof assertion !== 'string' || typeof check !== 'string') {
        console.error('rule add needs --assertion and --check (or --prompt-file for the body)');
        process.exit(2);
      }
      const lines = [`Assertion: ${assertion}`, `Check: ${check}`];
      if (typeof flags.rationale === 'string' && flags.rationale.length > 0) {
        lines.push(`Rationale: ${flags.rationale}`);
      }
      body = lines.join('\n');
    }
    const payload = {
      type: 'rule',
      name,
      description: typeof flags.description === 'string' ? flags.description : '',
      body,
    };
    let resp;
    try {
      resp = await fetch(`${base}/api/memory`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      surfaceFetchError(err, base);
      process.exit(3);
    }
    if (!resp.ok) return structuredHttpFailure(resp);
    const data = await resp.json();
    if (flags.json) return writeJson(data.entry ?? data);
    console.log(`[memory] added rule ${data.entry?.id ?? name}`);
    return;
  }

  if (action === 'suggest') {
    // Distil annotations into rule proposals (THREAD 1). Display-only: the
    // daemon never writes; the user Keeps a proposal (web) or pipes it into
    // `od memory rule add` (CLI) to commit it. Annotations come from a single
    // --note (+ optional --target/--file/--current-text) or a --prompt-file
    // carrying a JSON array of annotation objects or newline-separated notes.
    const annotations = await collectDistillAnnotations(flags);
    if (annotations.length === 0) {
      console.error(publicCliHelp('Usage: od memory rule suggest --note <text> [--target <label>] [--file <path>] [--current-text <text>]'));
      console.error(publicCliHelp('   or: od memory rule suggest --prompt-file <path|->   (JSON array of annotations, or one note per line)'));
      process.exit(2);
    }
    let resp;
    try {
      resp = await fetch(`${base}/api/memory/rules/suggest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ annotations }),
      });
    } catch (err) {
      surfaceFetchError(err, base);
      process.exit(3);
    }
    if (!resp.ok) return structuredHttpFailure(resp);
    const data = await resp.json();
    if (flags.json) return writeJson(data);
    const proposals = data.proposals ?? [];
    if (proposals.length === 0) {
      console.log('No rule proposals distilled from these annotations.');
      return;
    }
    console.log(`[memory] ${proposals.length} rule proposal(s) (source: ${data.source}, llm: ${data.attemptedLLM ? 'yes' : 'no'})`);
    for (const p of proposals) {
      console.log(`\n${p.name}`);
      if (p.description) console.log(`  ${p.description}`);
      console.log(`  Assertion: ${p.assertion}`);
      console.log(`  Check: ${p.check}`);
      if (p.rationale) console.log(`  Rationale: ${p.rationale}`);
    }
    console.log(publicCliHelp('\nTo keep one: od memory rule add --name "<name>" --assertion "<...>" --check "<...>"'));
    return;
  }

  console.error(`unknown subcommand: od memory rule ${action}`);
  printMemoryHelp();
  process.exit(2);
}

// Collect annotation inputs for `od memory rule suggest` from either a single
// --note (+ optional target context) or a --prompt-file. The prompt-file may
// hold a JSON array of annotation objects, or plain text with one note per
// line — both keep the --prompt-file embeddability contract clean for jobs
// that pipe through xargs/jq/heredoc.
async function collectDistillAnnotations(flags) {
  const annotations = [];
  if (typeof flags.note === 'string' && flags.note.trim()) {
    annotations.push({
      note: flags.note,
      ...(typeof flags.target === 'string' ? { targetLabel: flags.target } : {}),
      ...(typeof flags.file === 'string' ? { filePath: flags.file } : {}),
      ...(typeof flags['current-text'] === 'string'
        ? { currentText: flags['current-text'] }
        : {}),
    });
  }
  const promptBody = await readMemoryPromptFile(flags);
  if (typeof promptBody === 'string' && promptBody.trim()) {
    const trimmed = promptBody.trim();
    let parsedJson = null;
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        parsedJson = JSON.parse(trimmed);
      } catch {
        parsedJson = null;
      }
    }
    if (Array.isArray(parsedJson)) {
      for (const item of parsedJson) {
        const note = item && typeof item.note === 'string' ? item.note : '';
        if (!note.trim()) continue;
        annotations.push({
          note,
          ...(typeof item.targetLabel === 'string' ? { targetLabel: item.targetLabel } : {}),
          ...(typeof item.filePath === 'string' ? { filePath: item.filePath } : {}),
          ...(typeof item.currentText === 'string' ? { currentText: item.currentText } : {}),
          ...(typeof item.selectionKind === 'string' ? { selectionKind: item.selectionKind } : {}),
          ...(typeof item.htmlHint === 'string' ? { htmlHint: item.htmlHint } : {}),
        });
      }
    } else if (parsedJson && typeof parsedJson === 'object' && typeof parsedJson.note === 'string') {
      annotations.push({ note: parsedJson.note });
    } else {
      for (const line of trimmed.split(/\r?\n/)) {
        const note = line.trim();
        if (note) annotations.push({ note });
      }
    }
  }
  return annotations;
}

// `od memory verify <list|clear>` — inspect or wipe the POST self-verify
// enforcement history (THREAD 2). `list` prints recent enforcement outcomes
// (`pass` / `fail` / `missing`) the daemon recorded for artifact turns with
// active rules; `clear` drops the in-memory buffer.
async function runMemoryVerify(base, rest, flags, writeJson) {
  const parts = memoryPositionals(rest);
  const action = parts[0] ?? 'list';

  if (action === 'list') {
    let resp;
    try {
      resp = await fetch(`${base}/api/memory/verifications`);
    } catch (err) {
      surfaceFetchError(err, base);
      process.exit(3);
    }
    if (!resp.ok) return structuredHttpFailure(resp);
    const data = await resp.json();
    if (flags.json) return writeJson(data);
    const verifications = data.verifications ?? [];
    if (verifications.length === 0) {
      console.log('No verification records yet.');
      return;
    }
    console.log('# status\trules\tcovered\trowsFail\tat\trunId');
    for (const v of verifications) {
      const at = new Date(v.at).toISOString();
      console.log(
        `${v.status}\t${v.rulesActive}\t${v.rulesCovered}\t${v.rowsFailed}\t${at}\t${v.runId ?? '-'}`,
      );
      if (Array.isArray(v.uncoveredRules) && v.uncoveredRules.length > 0) {
        console.log(`  uncovered: ${v.uncoveredRules.join(', ')}`);
      }
    }
    return;
  }

  if (action === 'clear') {
    let resp;
    try {
      resp = await fetch(`${base}/api/memory/verifications`, { method: 'DELETE' });
    } catch (err) {
      surfaceFetchError(err, base);
      process.exit(3);
    }
    if (!resp.ok) return structuredHttpFailure(resp);
    const data = await resp.json();
    if (flags.json) return writeJson(data);
    console.log(`[memory] cleared ${data.removed ?? 0} verification record(s)`);
    return;
  }

  console.error(`unknown subcommand: od memory verify ${action}`);
  printMemoryHelp();
  process.exit(2);
}

// `od memory config` — inspect or toggle the master switch + the four hooks.
// No flags ⇒ print every switch (read off GET /api/memory). Toggle flags ⇒
// PATCH /api/memory/config and print the result. Flags accept true|false.
async function runMemoryConfig(base, rest, flags, writeJson) {
  // Map CLI flag → config field. --extraction is the chat-extraction hook;
  // --profile/--rewrite/--verify are the new PRE/POST loop hooks.
  const TOGGLE_MAP = {
    enabled: 'enabled',
    extraction: 'chatExtractionEnabled',
    profile: 'profileEnabled',
    rewrite: 'rewriteEnabled',
    verify: 'verifyEnabled',
  };
  const parseBool = (raw, flagName) => {
    if (raw === 'true' || raw === true) return true;
    if (raw === 'false') return false;
    console.error(`--${flagName} expects true or false`);
    process.exit(2);
  };

  const patch = {};
  for (const [flagName, field] of Object.entries(TOGGLE_MAP)) {
    if (flagName in flags) {
      patch[field] = parseBool(flags[flagName], flagName);
    }
  }

  // No toggles → read-only listing of every switch off GET /api/memory.
  if (Object.keys(patch).length === 0) {
    let resp;
    try {
      resp = await fetch(`${base}/api/memory`);
    } catch (err) {
      surfaceFetchError(err, base);
      process.exit(3);
    }
    if (!resp.ok) return structuredHttpFailure(resp);
    const data = await resp.json();
    const view = {
      enabled: data.enabled,
      chatExtractionEnabled: data.chatExtractionEnabled,
      profileEnabled: data.profileEnabled,
      rewriteEnabled: data.rewriteEnabled,
      verifyEnabled: data.verifyEnabled,
    };
    if (flags.json) return writeJson(view);
    console.log(`enabled               ${formatMemoryConfigSwitch(view.enabled)}`);
    console.log(`chatExtractionEnabled ${formatMemoryConfigSwitch(view.chatExtractionEnabled)}`);
    console.log(`profileEnabled        ${formatMemoryConfigSwitch(view.profileEnabled)}`);
    console.log(`rewriteEnabled        ${formatMemoryConfigSwitch(view.rewriteEnabled)}`);
    console.log(`verifyEnabled         ${formatMemoryConfigSwitch(view.verifyEnabled)}`);
    return;
  }

  let resp;
  try {
    resp = await fetch(`${base}/api/memory/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
  } catch (err) {
    surfaceFetchError(err, base);
    process.exit(3);
  }
  if (!resp.ok) return structuredHttpFailure(resp);
  const data = await resp.json();
  if (flags.json) return writeJson(data);
  console.log(`enabled               ${formatMemoryConfigSwitch(data.enabled)}`);
  console.log(`chatExtractionEnabled ${formatMemoryConfigSwitch(data.chatExtractionEnabled)}`);
  console.log(`profileEnabled        ${formatMemoryConfigSwitch(data.profileEnabled)}`);
  console.log(`rewriteEnabled        ${formatMemoryConfigSwitch(data.rewriteEnabled)}`);
  console.log(`verifyEnabled         ${formatMemoryConfigSwitch(data.verifyEnabled)}`);
  return;
}

// ---------------------------------------------------------------------------
// Subcommand: od automation …
//
// Headless surface for the Automations tab. This is the dual-track contract:
// every capability the Automations UI exposes is reachable here so an
// external agent (hermes-agent, openclaw, custom Slackbot, etc.) can run
// the full lifecycle — list, create, fire, harvest, retire — without
// rendering a page. Storage is /api/routines on the local daemon; the
// "routine" name is the implementation detail, "automation" is the user-
// facing surface.
// ---------------------------------------------------------------------------

function parseScheduleFlag(raw) {
  if (!raw || typeof raw !== 'string') {
    throw new Error(
      '--schedule is required. Forms: hourly:<minute> | daily:HH:MM[:TZ] | weekdays:HH:MM[:TZ] | weekly:DAY:HH:MM[:TZ]',
    );
  }
  const parts = raw.split(':');
  const kind = parts[0];
  if (kind === 'hourly') {
    const minute = Number(parts[1]);
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
      throw new Error('--schedule hourly requires :<minute>, 0-59');
    }
    return { kind: 'hourly', minute };
  }
  if (kind === 'daily' || kind === 'weekdays') {
    if (parts.length < 3) {
      throw new Error(`--schedule ${kind} requires :HH:MM[:TZ]`);
    }
    const hh = parts[1];
    const mm = parts[2];
    const time = `${hh.padStart(2, '0')}:${mm.padStart(2, '0')}`;
    if (!/^[0-2]\d:[0-5]\d$/.test(time)) {
      throw new Error(`--schedule ${kind} time must be HH:MM (24h)`);
    }
    const timezone = parts.slice(3).join(':') || 'UTC';
    return { kind, time, timezone };
  }
  if (kind === 'weekly') {
    if (parts.length < 4) {
      throw new Error('--schedule weekly requires :DAY:HH:MM[:TZ] (DAY is 0-6 or sun/mon/...)');
    }
    const dayToken = String(parts[1]).toLowerCase();
    let weekday;
    if (/^[0-6]$/.test(dayToken)) {
      weekday = Number(dayToken);
    } else if (AUTOMATION_WEEKDAY_TOKENS[dayToken] !== undefined) {
      weekday = AUTOMATION_WEEKDAY_TOKENS[dayToken];
    } else {
      throw new Error(`--schedule weekly day must be 0-6 or sun..sat (got "${parts[1]}")`);
    }
    const time = `${parts[2].padStart(2, '0')}:${parts[3].padStart(2, '0')}`;
    if (!/^[0-2]\d:[0-5]\d$/.test(time)) {
      throw new Error('--schedule weekly time must be HH:MM (24h)');
    }
    const timezone = parts.slice(4).join(':') || 'UTC';
    return { kind: 'weekly', weekday, time, timezone };
  }
  throw new Error(`--schedule kind must be hourly|daily|weekdays|weekly (got "${kind}")`);
}

function parseAutomationTarget(flags) {
  const raw = flags.target;
  if (raw == null) {
    if (flags.project) return { mode: 'reuse', projectId: String(flags.project) };
    return { mode: 'create_each_run' };
  }
  const value = String(raw);
  if (
    value === 'worktree' ||
    value === 'new-project' ||
    value === 'create-each-run' ||
    value === 'create_each_run'
  ) {
    return { mode: 'create_each_run' };
  }
  if (value === 'reuse') {
    if (!flags.project) {
      throw new Error('--target reuse needs --project <id>');
    }
    return { mode: 'reuse', projectId: String(flags.project) };
  }
  const eq = value.indexOf('=');
  if ((value.startsWith('reuse=') || value.startsWith('reuse:')) && eq > 0) {
    const projectId = value.slice(eq + 1).trim();
    if (!projectId) throw new Error('--target reuse=<projectId> needs a non-empty id');
    return { mode: 'reuse', projectId };
  }
  throw new Error(
    `--target must be "new-project" or "reuse=<projectId>" (got "${value}")`,
  );
}

function describeAutomationScheduleForCli(schedule) {
  if (!schedule) return '-';
  if (schedule.kind === 'hourly') {
    return `hourly:${String(schedule.minute).padStart(2, '0')}`;
  }
  if (schedule.kind === 'weekly') {
    const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    return `weekly:${days[schedule.weekday] ?? schedule.weekday}:${schedule.time}:${schedule.timezone}`;
  }
  return `${schedule.kind}:${schedule.time}:${schedule.timezone}`;
}

function describeAutomationTargetForCli(target) {
  if (!target) return '-';
  if (target.mode === 'reuse') return `reuse=${target.projectId}`;
  return 'new-project';
}

function splitCommaSeparatedIds(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const part of value.split(',')) {
    const id = part.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function automationContextFromFlags(flags) {
  const skillIds = splitCommaSeparatedIds(flags.skill);
  const pluginIds = splitCommaSeparatedIds(flags.plugin);
  const context = {
    ...(skillIds.length > 0 ? { skillIds } : {}),
    ...(pluginIds.length > 0 ? { pluginIds } : {}),
  };
  return Object.keys(context).length > 0 ? context : null;
}

/** F13b: `-` local · `<email|hubUserId>` · `(none)` legacy/unowned multi-user row. */
function describeAutomationOwnerForCli(r) {
  if (!r || r.ownerState === 'not_applicable' || r.ownerState === undefined) return '-';
  if (!r.owner) return '(none)';
  return r.owner.user?.email || r.owner.hubUserId;
}

/** F13b: `no_owner@<iso>` · `owner_signed_out@<iso>` · `-`. */
function describeAutomationLastSkipForCli(r) {
  const skip = r?.lastSkip;
  if (!skip || typeof skip.at !== 'number') return '-';
  return `${skip.reason}@${new Date(skip.at).toISOString()}`;
}

function formatAutomationRow(r) {
  const next = r.nextRunAt
    ? new Date(r.nextRunAt).toISOString()
    : (r.enabled ? '-' : 'paused');
  return [
    r.id,
    r.name,
    describeAutomationScheduleForCli(r.schedule),
    describeAutomationTargetForCli(r.target),
    r.enabled ? 'enabled' : 'paused',
    next,
    describeAutomationOwnerForCli(r),
    describeAutomationLastSkipForCli(r),
  ].join('\t');
}

/**
 * F13b §7 — hint per routine owner error code. `ROUTINE_NOT_OWNER` /
 * `ROUTINE_NO_OWNER` point at `od automation claim`; `ROUTINE_OWNER_SIGNED_OUT`
 * at a browser sign-in (bearer-only principals have no session key).
 */
export function routineOwnerErrorHint(errorCode: unknown, routineId: string): string | null {
  if (errorCode === 'ROUTINE_NOT_OWNER' || errorCode === 'ROUTINE_NO_OWNER') {
    return `hint: run \`od automation claim ${routineId}\` to run it with your credentials`;
  }
  if (errorCode === 'ROUTINE_OWNER_SIGNED_OUT') {
    return 'hint: sign in once through the browser so scheduled runs have a session key to use';
  }
  return null;
}

async function readPromptFromFlags(flags) {
  if (typeof flags.prompt === 'string' && flags.prompt.length > 0) {
    return flags.prompt;
  }
  if (typeof flags['prompt-file'] === 'string' && flags['prompt-file'].length > 0) {
    const path = flags['prompt-file'];
    if (path === '-') {
      return await new Promise((resolve, reject) => {
        let buf = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (chunk) => { buf += chunk; });
        process.stdin.on('end', () => resolve(buf));
        process.stdin.on('error', reject);
      });
    }
    const { readFile } = await import('node:fs/promises');
    return await readFile(path, 'utf8');
  }
  return null;
}

function printAutomationHelp() {
  console.log(publicCliHelp(`Usage:
  od automation template list                                List built-in automation templates.
  od automation template get <id>                            Print one built-in automation template.
  od automation source ingest --source-kind <kind> --title <title>
                              [--source-ref <ref>] [--template <id>]
                              [--body <markdown> | --body-file <path|->]
                              [--compression off|balanced|aggressive]
                              [--json]
  od automation source list [--limit 20] [--json]             List ingested source packets.
  od automation source get <id> [--json]                      Print one source packet.
  od automation proposal list [--status pending-review]       List self-evolution proposals.
  od automation proposal get <id>                             Print one proposal.
  od automation proposal apply <id>                           Apply a reviewable proposal.
  od automation proposal reject <id> [--reason "<why>"]       Reject a reviewable proposal.
  od automation list                                         List automations.
  od automation get <id>                                     Print one automation.
  od automation create --name "<title>" --prompt "<text>"
                       --schedule <spec>
                       [--target new-project|reuse=<projectId>]
                       [--disabled] [--json]
                       [--prompt-file <path|->] (alternative to --prompt)
                       [--skill <id>[,<id>]] [--plugin <id>[,<id>]]
                       [--agent <id>]
  od automation update <id> [--name ...] [--prompt ...]
                            [--schedule ...] [--target ...]
                            [--skill ...] [--plugin ...]
                            [--enabled|--disabled]
                            Patch fields.
  od automation run <id>                                       Trigger a manual run; prints projectId/conversationId.
  od automation runs <id> [--limit 10]                         Print run history.
  od automation crystallize-run <routineId> <runId> [--json]    Turn a succeeded run into skill/memory proposals.
  od automation pause <id>                                     Mark disabled.
  od automation resume <id>                                    Mark enabled.
  od automation claim <id> [--json]                            Become the owner (scheduled runs use your
                                                               credentials; multi-user only).
  od automation delete <id>                                    Remove the automation (history retained).

Owner (multi-user daemon):
  Every automation is bound to one hub user whose credentials its scheduled
  runs spend. Only the owner may edit or run it; anyone may claim it. Scheduled
  runs need the owner to have signed in through the BROWSER at least once —
  a control-key CLI login carries no session key, so a CLI-only owner sees
  \`owner_signed_out\` skips until that browser sign-in.

Schedule formats:
  hourly:<minute>                    Every hour at :MM.
  daily:HH:MM[:TZ]                   Daily at HH:MM in TZ (default UTC).
  weekdays:HH:MM[:TZ]                Mon-Fri at HH:MM.
  weekly:DAY:HH:MM[:TZ]              DAY = 0-6 or sun|mon|...|sat.

Output:
  Plain text: tab-separated rows for list, human-readable lines for get / runs.
  --json     Raw JSON for any subcommand.
  Designed so external agents (hermes-agent, openclaw, scripted jobs)
  can drive the full automation lifecycle headlessly.

Common options:
  --daemon-url <url>   OpenDesign daemon HTTP base.`));
}

async function runAutomation(args) {
  if (args.length === 0 || args[0] === 'help' || args.includes('--help') || args.includes('-h')) {
    printAutomationHelp();
    process.exit(args.length === 0 ? 2 : 0);
  }
  const sub = args[0];
  const rest = args.slice(1);
  let flags;
  try {
    flags = parseFlags(rest, {
      string: AUTOMATION_STRING_FLAGS,
      boolean: AUTOMATION_BOOLEAN_FLAGS,
    });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const base = await cliDaemonBaseUrl(flags);

  const writeJson = (data) =>
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');

  const positionalArgs = (values) => {
    const out = [];
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      if (!value) continue;
      if (value.startsWith('--')) {
        const eq = value.indexOf('=');
        const key = eq >= 0 ? value.slice(2, eq) : value.slice(2);
        if (eq < 0 && AUTOMATION_STRING_FLAGS.has(key)) i++;
        continue;
      }
      out.push(value);
    }
    return out;
  };

  const requireId = (label) => {
    const id = positionalArgs(rest)[0];
    if (!id) {
      console.error(`Usage: od automation ${label} <id>`);
      process.exit(2);
    }
    return id;
  };

  const readAutomationIngestBody = async () => {
    const direct = await readMemoryBodyFromFlags(flags);
    if (typeof direct === 'string') return direct;
    return await readPromptFromFlags(flags);
  };

  switch (sub) {
    case 'template':
    case 'templates': {
      const parts = positionalArgs(rest);
      const action = parts[0] ?? 'list';
      if (action === 'list') {
        let resp;
        try {
          resp = await fetch(`${base}/api/automation-templates`);
        } catch (err) {
          surfaceFetchError(err, base);
          process.exit(3);
        }
        if (!resp.ok) return structuredHttpFailure(resp);
        const data = await resp.json();
        if (flags.json) return writeJson(data);
        const templates = data.templates ?? [];
        if (templates.length === 0) {
          console.log('No automation templates available.');
          return;
        }
        console.log('# id\ttitle\ttriggers\tsources\toutputs\tcompression\treview');
        for (const template of templates) {
          console.log([
            template.id,
            template.title,
            (template.triggerKinds ?? []).join(','),
            (template.sourceKinds ?? []).join(','),
            (template.outputSinks ?? []).join(','),
            template.tokenCompression,
            template.reviewPolicy,
          ].join('\t'));
        }
        return;
      }
      if (action === 'get') {
        const id = parts[1];
        if (!id) {
          console.error(publicCliHelp('Usage: od automation template get <id>'));
          process.exit(2);
        }
        let resp;
        try {
          resp = await fetch(`${base}/api/automation-templates/${encodeURIComponent(id)}`);
        } catch (err) {
          surfaceFetchError(err, base);
          process.exit(3);
        }
        if (!resp.ok) return structuredHttpFailure(resp);
        const data = await resp.json();
        return writeJson(flags.json ? data : (data.template ?? data));
      }
      console.error(`unknown subcommand: od automation template ${action}`);
      printAutomationHelp();
      process.exit(2);
    }
    case 'ingest':
    case 'source':
    case 'sources': {
      const parts = positionalArgs(rest);
      const action = sub === 'ingest' ? 'ingest' : (parts[0] ?? 'list');
      if (action === 'ingest') {
        const sourceKind = flags['source-kind'] ?? (sub === 'ingest' ? parts[0] : parts[1]);
        if (!sourceKind) {
          console.error(publicCliHelp('Usage: od automation source ingest --source-kind <kind> --body-file <path|->'));
          process.exit(2);
        }
        const bodyMarkdown = await readAutomationIngestBody();
        if (!bodyMarkdown) {
          console.error('--body, --body-file, --prompt, or --prompt-file is required');
          process.exit(2);
        }
        const candidateSinks = typeof flags['candidate-sinks'] === 'string'
          ? flags['candidate-sinks'].split(',').map((item) => item.trim()).filter(Boolean)
          : undefined;
        let resp;
        try {
          resp = await fetch(`${base}/api/automation-ingestions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              templateId: flags.template,
              sourceKind,
              sourceRef: flags['source-ref'],
              title: flags.title ?? flags.name,
              bodyMarkdown,
              projectId: flags.project,
              accountLabel: flags.account,
              sensitivity: flags.sensitivity,
              tokenCompression: flags.compression,
              candidateSinks,
              memoryType: flags['memory-type'],
            }),
          });
        } catch (err) {
          surfaceFetchError(err, base);
          process.exit(3);
        }
        if (!resp.ok) return structuredHttpFailure(resp);
        const data = await resp.json();
        if (flags.json) return writeJson(data);
        console.log(`[automation source] ingested ${data.packet?.id}`);
        console.log(`compression: ${data.compressionReport?.status ?? 'unknown'} (${data.compressionReport?.beforeTokens ?? 0} -> ${data.compressionReport?.afterTokens ?? 0} tokens)`);
        const proposals = data.proposals ?? [];
        if (proposals.length > 0) {
          console.log('# proposals');
          for (const proposal of proposals) {
            console.log([
              proposal.id,
              proposal.targetKind,
              proposal.action,
              proposal.status,
              proposal.title,
            ].join('\t'));
          }
        }
        return;
      }
      if (action === 'list') {
        const query = flags.limit ? `?limit=${encodeURIComponent(String(flags.limit))}` : '';
        let resp;
        try {
          resp = await fetch(`${base}/api/automation-source-packets${query}`);
        } catch (err) {
          surfaceFetchError(err, base);
          process.exit(3);
        }
        if (!resp.ok) return structuredHttpFailure(resp);
        const data = await resp.json();
        if (flags.json) return writeJson(data);
        const packets = data.packets ?? [];
        if (packets.length === 0) {
          console.log('No automation source packets.');
          return;
        }
        console.log('# id\tkind\tcapturedAt\ttokens\ttitle');
        for (const packet of packets) {
          console.log([
            packet.id,
            packet.sourceKind,
            packet.capturedAt,
            packet.tokenStats?.originalTokens ?? 0,
            packet.title,
          ].join('\t'));
        }
        return;
      }
      if (action === 'get') {
        const id = parts[1];
        if (!id) {
          console.error(publicCliHelp('Usage: od automation source get <id>'));
          process.exit(2);
        }
        let resp;
        try {
          resp = await fetch(`${base}/api/automation-source-packets/${encodeURIComponent(id)}`);
        } catch (err) {
          surfaceFetchError(err, base);
          process.exit(3);
        }
        if (!resp.ok) return structuredHttpFailure(resp);
        return writeJson(await resp.json());
      }
      console.error(`unknown subcommand: od automation source ${action}`);
      printAutomationHelp();
      process.exit(2);
    }
    case 'proposal':
    case 'proposals': {
      const parts = positionalArgs(rest);
      const action = parts[0] ?? 'list';
      if (action === 'list') {
        const query = flags.status ? `?status=${encodeURIComponent(String(flags.status))}` : '';
        let resp;
        try {
          resp = await fetch(`${base}/api/automation-proposals${query}`);
        } catch (err) {
          surfaceFetchError(err, base);
          process.exit(3);
        }
        if (!resp.ok) return structuredHttpFailure(resp);
        const data = await resp.json();
        if (flags.json) return writeJson(data);
        const proposals = data.proposals ?? [];
        if (proposals.length === 0) {
          console.log('No automation proposals.');
          return;
        }
        console.log('# id\tstatus\ttarget\taction\tupdatedAt\ttitle');
        for (const proposal of proposals) {
          console.log([
            proposal.id,
            proposal.status,
            proposal.targetKind,
            proposal.action,
            proposal.updatedAt,
            proposal.title,
          ].join('\t'));
        }
        return;
      }
      if (action === 'get') {
        const id = parts[1];
        if (!id) {
          console.error(publicCliHelp('Usage: od automation proposal get <id>'));
          process.exit(2);
        }
        let resp;
        try {
          resp = await fetch(`${base}/api/automation-proposals/${encodeURIComponent(id)}`);
        } catch (err) {
          surfaceFetchError(err, base);
          process.exit(3);
        }
        if (!resp.ok) return structuredHttpFailure(resp);
        return writeJson(await resp.json());
      }
      if (action === 'apply' || action === 'reject') {
        const id = parts[1];
        if (!id) {
          console.error(`Usage: od automation proposal ${action} <id>`);
          process.exit(2);
        }
        let resp;
        try {
          resp = await fetch(
            `${base}/api/automation-proposals/${encodeURIComponent(id)}/${action}`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: action === 'reject'
                ? JSON.stringify({ reason: flags.reason ?? '' })
                : '{}',
            },
          );
        } catch (err) {
          surfaceFetchError(err, base);
          process.exit(3);
        }
        if (!resp.ok) return structuredHttpFailure(resp);
        const data = await resp.json();
        if (flags.json) return writeJson(data);
        console.log(`[automation proposal] ${action === 'apply' ? 'applied' : 'rejected'} ${data.proposal?.id ?? id}`);
        return;
      }
      console.error(`unknown subcommand: od automation proposal ${action}`);
      printAutomationHelp();
      process.exit(2);
    }
    case 'list': {
      let resp;
      try {
        resp = await fetch(`${base}/api/routines`);
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      if (flags.json) return writeJson(data);
      const routines = data.routines ?? [];
      if (routines.length === 0) {
        console.log(publicCliHelp('No automations. Create one with `od automation create --name "..." --prompt "..." --schedule daily:09:00`.'));
        return;
      }
      console.log('# id\tname\tschedule\ttarget\tstatus\tnextRun\towner\tlastSkip');
      for (const r of routines) console.log(formatAutomationRow(r));
      return;
    }
    case 'get': {
      const id = requireId('get');
      let resp;
      try {
        resp = await fetch(`${base}/api/routines/${encodeURIComponent(id)}`);
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      if (flags.json) return writeJson(data);
      const routine = data.routine ?? data;
      if (routine?.ownerState && routine.ownerState !== 'not_applicable') {
        console.log(`owner: ${describeAutomationOwnerForCli(routine)} (${routine.ownerState})`);
        if (routine.lastSkip) {
          console.log(`last skip: ${routine.lastSkip.reason} @ ${new Date(routine.lastSkip.at).toISOString()}`);
        }
      }
      writeJson(routine);
      return;
    }
    case 'claim': {
      const id = requireId('claim');
      let resp;
      try {
        resp = await fetch(`${base}/api/routines/${encodeURIComponent(id)}/claim`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        const code = data?.error?.code;
        if (code === 'NOT_AVAILABLE_IN_LOCAL_MODE') {
          console.error('daemon is single-user; automations have no owner');
          process.exit(2);
        }
        console.error(`POST /api/routines/${id}/claim failed: ${resp.status} ${JSON.stringify(data)}`);
        if (code === 'USER_PRINCIPAL_REQUIRED') {
          console.error(publicCliHelp('hint: claiming needs a user principal — set OD_CONTROL_KEY (see `od auth login`)'));
        }
        process.exit(1);
      }
      if (flags.json) return writeJson(data);
      console.log(`[automation] owner is now ${describeAutomationOwnerForCli(data.routine)}`);
      if (Array.isArray(data.warnings) && data.warnings.includes('owner_has_no_browser_session')) {
        console.log('note: sign in once through the browser so scheduled runs have a session key to use');
      }
      return;
    }
    case 'runs': {
      const id = requireId('runs');
      const limit = Number(flags.limit) > 0 ? Number(flags.limit) : 20;
      let resp;
      try {
        resp = await fetch(
          `${base}/api/routines/${encodeURIComponent(id)}/runs?limit=${limit}`,
        );
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      if (flags.json) return writeJson(data);
      const runs = data.runs ?? [];
      if (runs.length === 0) {
        console.log(`No runs yet for ${id}.`);
        return;
      }
      console.log('# runId\tstatus\ttrigger\tstartedAt\tprojectId\tconversationId');
      for (const r of runs) {
        console.log([
          r.id,
          r.status,
          r.trigger,
          new Date(r.startedAt).toISOString(),
          r.projectId,
          r.conversationId,
        ].join('\t'));
      }
      return;
    }
    case 'crystallize-run': {
      const parts = positionalArgs(rest);
      const routineId = parts[0];
      const runId = parts[1];
      if (!routineId || !runId) {
        console.error(publicCliHelp('Usage: od automation crystallize-run <routineId> <runId> [--json]'));
        process.exit(2);
      }
      let resp;
      try {
        resp = await fetch(
          `${base}/api/routines/${encodeURIComponent(routineId)}/runs/${encodeURIComponent(runId)}/crystallize`,
          { method: 'POST' },
        );
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      if (!resp.ok) return structuredHttpFailure(resp);
      const data = await resp.json();
      if (flags.json) return writeJson(data);
      console.log(`[automation] crystallized ${runId}`);
      console.log(`sourcePacket\t${data.packet?.id ?? ''}`);
      console.log(`compression\t${data.compressionReport?.status ?? 'unknown'}\t${data.compressionReport?.beforeTokens ?? 0}->${data.compressionReport?.afterTokens ?? 0}`);
      const proposals = data.proposals ?? [];
      if (proposals.length > 0) {
        console.log('# proposals');
        for (const proposal of proposals) {
          console.log([
            proposal.id,
            proposal.targetKind,
            proposal.action,
            proposal.status,
            proposal.title,
          ].join('\t'));
        }
      }
      return;
    }
    case 'create': {
      const name = typeof flags.name === 'string' ? flags.name.trim() : '';
      if (!name) {
        console.error('--name is required');
        process.exit(2);
      }
      const prompt = (await readPromptFromFlags(flags)) || '';
      if (!prompt.trim()) {
        console.error('--prompt or --prompt-file is required');
        process.exit(2);
      }
      let schedule;
      let target;
      try {
        schedule = parseScheduleFlag(flags.schedule);
        target = parseAutomationTarget(flags);
      } catch (err) {
        console.error(err.message);
        process.exit(2);
      }
      const body = {
        name,
        prompt: prompt.trim(),
        schedule,
        target,
        enabled: !flags.disabled,
      };
      const context = automationContextFromFlags(flags);
      const skillIds = splitCommaSeparatedIds(flags.skill);
      if (skillIds.length > 0) body.skillId = skillIds[0];
      if (context) body.context = context;
      if (flags.agent) body.agentId = String(flags.agent);
      let resp;
      try {
        resp = await fetch(`${base}/api/routines`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        console.error(`POST /api/routines failed: ${resp.status} ${JSON.stringify(data)}`);
        process.exit(1);
      }
      if (flags.json) return writeJson(data);
      console.log(`[automation] created ${data.routine?.id}`);
      console.log(formatAutomationRow(data.routine));
      return;
    }
    case 'update': {
      const id = requireId('update');
      const patch = {};
      if (typeof flags.name === 'string') patch.name = flags.name.trim();
      const promptPatch = await readPromptFromFlags(flags);
      if (promptPatch != null) patch.prompt = promptPatch.trim();
      if (flags.schedule) {
        try {
          patch.schedule = parseScheduleFlag(flags.schedule);
        } catch (err) {
          console.error(err.message);
          process.exit(2);
        }
      }
      if (flags.target || flags.project) {
        try {
          patch.target = parseAutomationTarget(flags);
        } catch (err) {
          console.error(err.message);
          process.exit(2);
        }
      }
      if (flags.disabled) patch.enabled = false;
      if (flags.enabled) patch.enabled = true;
      const context = automationContextFromFlags(flags);
      if (context) {
        const skillIds = splitCommaSeparatedIds(flags.skill);
        if (skillIds.length > 0) patch.skillId = skillIds[0];
        patch.context = context;
      }
      if (Object.keys(patch).length === 0) {
        console.error('update needs at least one of --name --prompt(--prompt-file) --schedule --target --skill --plugin --enabled --disabled');
        process.exit(2);
      }
      let resp;
      try {
        resp = await fetch(`${base}/api/routines/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        });
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        console.error(`PATCH /api/routines/${id} failed: ${resp.status} ${JSON.stringify(data)}`);
        process.exit(1);
      }
      if (flags.json) return writeJson(data);
      console.log(`[automation] updated ${id}`);
      console.log(formatAutomationRow(data.routine));
      return;
    }
    case 'pause':
    case 'resume': {
      const id = requireId(sub);
      const enabled = sub === 'resume';
      let resp;
      try {
        resp = await fetch(`${base}/api/routines/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled }),
        });
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        console.error(`PATCH /api/routines/${id} failed: ${resp.status} ${JSON.stringify(data)}`);
        process.exit(1);
      }
      if (flags.json) return writeJson(data);
      console.log(`[automation] ${sub}d ${id}`);
      return;
    }
    case 'run': {
      const id = requireId('run');
      let resp;
      try {
        resp = await fetch(`${base}/api/routines/${encodeURIComponent(id)}/run`, {
          method: 'POST',
        });
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok && resp.status !== 202) {
        console.error(`POST /api/routines/${id}/run failed: ${resp.status} ${JSON.stringify(data)}`);
        const ownerHint = routineOwnerErrorHint(data?.error?.code, id);
        if (ownerHint) console.error(ownerHint);
        process.exit(1);
      }
      if (flags.json) return writeJson(data);
      console.log(`[automation] triggered ${id}`);
      if (data.projectId) console.log(`projectId\t${data.projectId}`);
      if (data.conversationId) console.log(`conversationId\t${data.conversationId}`);
      if (data.agentRunId) console.log(`agentRunId\t${data.agentRunId}`);
      return;
    }
    case 'delete': {
      const id = requireId('delete');
      let resp;
      try {
        resp = await fetch(`${base}/api/routines/${encodeURIComponent(id)}`, {
          method: 'DELETE',
        });
      } catch (err) {
        surfaceFetchError(err, base);
        process.exit(3);
      }
      if (!resp.ok) return structuredHttpFailure(resp);
      if (flags.json) return writeJson({ ok: true, id });
      console.log(`[automation] deleted ${id}`);
      return;
    }
    default:
      console.error(`unknown subcommand: od automation ${sub}`);
      printAutomationHelp();
      process.exit(2);
  }
}

