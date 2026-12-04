// Prompt composition of a chat run (#24b step 3, moved out of `server.ts`).
//
// `createChatRunPromptComposer(deps)` returns the two entry points the run
// start path used to close over:
//
// - `composeDaemonSystemPrompt(input)` — the cache-stable head: design-system
//   selection (request > plugin > project > app default, never for a web
//   clone), the H3 template page, skill / craft / memory / media blocks, the
//   H4 spec draft contract, the #27 G2 GitLab read block, and, when the run
//   carries a verified OD Next recipe, the frozen recipe head instead of the
//   legacy stack (`docs/prompt-composition.md`: this is the fork point; the
//   API/BYOK mirror in `packages/contracts/src/prompts/system.ts` forks the
//   same way). The OD Next bundle service composes through the same function.
// - `composeChatRunPrompt(inputs)` — what `startChatRun` does before the head:
//   user-authored, conversation-latched intent signals; the GitLab references
//   of this turn resolved as the run's actor; then the head itself, or the
//   empty context an OD Next task run carries (its prompt was frozen when the
//   task was created).
//
// The per-turn slice (stable fingerprint, host protocol markers, title task,
// `composeChatAgentTextPayload`) still lives in `startChatRun`.
//
// Contract: this file is type-checked. A name the composer reads must be a
// parameter or a `deps` member. Every `catch` reports through `report()`: a
// `prompt_compose_degraded` diagnostic on the run when the head is composed
// for one (`startChatRun`), the daemon log when it is composed ahead of the
// run (the OD Next bundle service), never silence — a block that quietly
// dropped out of the prompt is the bug the diagnostic exists to show.

import { agentCliEnvForAgent, readAppConfig, stripCredentialEnv } from '../app-config.js';
import { loadCraftSections, resolveCraftRequirements } from '../craft.js';
import {
  isCritiqueEnabled,
  parseEnvEnabled,
  parseRolloutPhase,
  type SkillCritiquePolicy,
} from '../critique/rollout.js';
import { narrowProjectCritiqueOverride } from '../critique/spawn-inputs.js';
import {
  getProject,
  getTemplate,
  getWorkspaceProjectByProjectId,
  latchConversationIntentSignals,
  normalizeConversationSessionMode,
} from '../db.js';
import { digestDesignSystemContext, resolveDesignSystemAssets, resolveDesignSystemTemplatePage } from '../design-systems/index.js';
import { listElevenLabsVoiceOptions } from '../integrations/elevenlabs-voices.js';
import { composeMemoryBody, readMemoryConfig } from '../memory.js';
import {
  getInstalledPlugin,
  getSnapshot,
  pluginPromptBlock,
  readVerifiedProjectExampleBinding,
} from '../plugins/index.js';
import { listFiles } from '../projects.js';
import {
  composeSystemPrompt,
  detectDeckIntentSignal,
  detectMediaIntentSignal,
  detectPlatformIntentSignal,
  extractUserAuthoredSignalText,
  planToolNoteForRuntime,
  resolveExclusiveSurface,
} from '../prompts/system.js';
import { designTemplatePromptContext } from '../services/design-templates/index.js';
import { resolveSkillCatalogScope } from '../skill-catalog-scope.js';
import { findSkillById, resolveSkillId } from '../skills.js';
import { odNextExampleReferenceFact } from '../strategies/od-next/example-skill-source.js';
import { resolveOdNextPromptRecipeForRun } from '../strategies/od-next/initial-prompt-bundle-service.js';
import { designSystemIdFromPluginSnapshot, resolveEffectiveDesignSystemSelection } from './chat-prompt-inputs.js';
import { ensureDetectedRuntimeVersions } from './detection.js';
import { assertOdNextSemanticRequestFactProducerCoverage } from './od-next-exact-input.js';
import {
  composeOdNextStrategyBundleHeadV2,
  composeOdNextStrategyCorePromptV2,
  composeOdNextStrategyStableRequestContextV2,
  detectOdNextDevicePlatformFromText,
  executionProfileFromStreamFormat,
  odNextStrategyRecipeIdentityV2,
  renderOdNextRuntimeFactsV2,
  resolveOdNextDeckFrameworkMode,
  resolveOdNextDevicePlatform,
  selectOdNextDeviceFrameContextV2,
  selectOdNextLayoutPrimitivesCss,
} from '@open-design/contracts';

import type { ProjectMetadata } from '@open-design/contracts';
import type { ChatRequirementsDocRef, RequirementsDocPromptContext, RequirementsDraftTexts } from '@open-design/contracts';
import type {
  ByokMediaDefaults,
  DesignComponentCatalog,
  DesignTemplatePromptContext,
  MediaExecutionPolicy,
  OdNextDevicePlatformV1,
  ChatVariantExpansionRef,
  GitLabReadPromptContext,
  OdNextPromptBundleHeadV2,
  OdNextPromptBundleRecipeIdentityV2,
} from '@open-design/contracts';
import type { RunActor } from '../auth/principal.js';
import type { ResolvedExamplePluginRecord } from '../strategies/od-next/example-skill-source.js';
import type { FrozenSkillPackageV1 } from '../strategies/od-next/frozen-skill-package.js';
import type { CritiqueConfig } from '@open-design/contracts/critique';
import type { createDesignSystemServerServices } from '../design-systems/server-services.js';
import type { getProject as getProjectForDbType } from '../db.js';
import type { IsolationPreflightReport } from '../services/execution-isolation/index.js';
import type { MediaCredentialResolver } from '../services/media-credentials.js';
import type { RunActorWorkspaceMembership, SkillCatalogScope, SkillCatalogWorkspaceBinding } from '../skill-catalog-scope.js';
import type { ChatRun } from './chat-run-records.js';
import type { RuntimeAgentDef } from './types.js';

type SqliteDb = Parameters<typeof getProjectForDbType>[0];
type DesignSystemServerServices = ReturnType<typeof createDesignSystemServerServices>;

/** The composition-root services and roots the composer reads. */
export interface ChatRunPromptDeps {
  /** Document-first: the requirements text a run receives for `ChatRequest.requirementsDoc`; null = the asked version does not exist. */
  loadRequirementsDocPrompt?: (input: { project: { id: string; metadata?: unknown }; actor: RunActor | null; ref: ChatRequirementsDocRef; draftTexts: RequirementsDraftTexts | null }) => Promise<RequirementsDocPromptContext | null>;
  db: SqliteDb;
  runtimeDataDir: string;
  projectsDir: string;
  /** The daemon's own repository root: cwd of a no-project run and the ElevenLabs voice list's base. */
  projectRoot: string;
  designSystemsDir: string;
  craftDir: string;
  bundledPluginsDir: string;
  critiqueCfg: CritiqueConfig;
  multiUser: boolean;
  memoryDataDirForRunActor: (actor: { hubUserId: string } | null) => string | null;
  ensureUserDesignSystemWorkspaceProject: DesignSystemServerServices['ensureUserDesignSystemWorkspaceProject'];
  isProjectUsableDesignSystem: DesignSystemServerServices['isProjectUsableDesignSystem'];
  listAllDesignSystems: DesignSystemServerServices['listAllDesignSystems'];
  listAllSkillLikeEntries: DesignSystemServerServices['listAllSkillLikeEntries'];
  readAvailableDesignSystem: DesignSystemServerServices['readAvailableDesignSystem'];
  readDesignSystemWorkspaceTextFile: DesignSystemServerServices['readDesignSystemWorkspaceTextFile'];
  mediaCredentialsForRun: (run: ChatRun | null | undefined) => MediaCredentialResolver;
  /** The daemon's isolation preflight, read at compose time (it is filled in after boot). */
  isolationPreflightReport: () => IsolationPreflightReport | null;
  getLocalPluginBySource: (db: SqliteDb, id: string, source: string) => Promise<ResolvedExamplePluginRecord | null>;
  runActorMembershipReader: (actor: RunActor | null | undefined) => () => Promise<readonly RunActorWorkspaceMembership[]>;
  verifiedRunStagedCatalogScope: (
    staged: unknown,
    workspaceBinding: SkillCatalogWorkspaceBinding | null | undefined,
    readActorMemberships: () => Promise<readonly RunActorWorkspaceMembership[]>,
  ) => Promise<SkillCatalogScope | null | undefined>;
  runDesignSystemCatalog: (input: {
    metadata: ProjectMetadata | null | undefined;
    workspaceBinding: SkillCatalogWorkspaceBinding | null | undefined;
    readActorMemberships: () => Promise<readonly RunActorWorkspaceMembership[]>;
  }) => Promise<RunDesignSystemCatalog>;
  /** `design.runs.emit(run, 'diagnostic', data)`; the composer calls it only with a run it was given. */
  emitRunDiagnostic: (run: ChatRun, data: Record<string, unknown>) => void;
  /** #27 G2: the GitLab read block for this turn, resolved as the actor; null when unavailable. */
  gitlabReadPromptFor: (input: { actor: RunActor | null; runId: string | null; projectId: unknown; streamFormat: string; userText: string }) => Promise<GitLabReadPromptContext | null>;
}

/** What `runDesignSystemCatalog` resolves for a run: the workspace partition its design systems are read in. */
export interface RunDesignSystemCatalog {
  workspaceId: string | null;
  memberId: string | null;
  listOptions: { workspaceId?: string; workspaceMemberId?: string | null };
  resourceBinding: (summary: unknown) => { visibility?: unknown } | null | undefined;
  visible: (summary: unknown) => boolean;
  userRootFor: (summary: unknown) => string;
}

/** One cache-stable head. Field by field what `startChatRun` and the OD Next bundle service pass. */
export interface DaemonSystemPromptInput {
  agentId: string;
  projectId?: unknown;
  skillId?: unknown;
  skillIds?: unknown;
  designSystemId?: unknown;
  /** H3: `{ designSystemId?, templateId }` — the template page to start from. */
  designTemplate?: { designSystemId?: unknown; templateId?: unknown } | null | undefined;
  /** Document-first: write / design from / sync the requirements document (contracts `requirements-doc.ts`). */
  requirementsDoc?: ChatRequirementsDocRef | null;
  /** Who reads the requirements document when no run exists yet (the OD Next bundle service passes the requester). */
  requirementsDocActor?: RunActor | null;
  /** The draft text captured when the run was created (`design` from the draft); the prompt uses it instead of re-reading the file. */
  requirementsDraftText?: RequirementsDraftTexts | null;
  /** H4: `{ mode, migrating? }` on a `project-document` run. */
  projectSpecRequest?: { mode: 'full' | 'sections'; migrating?: boolean } | null;
  /** H5 V2: `{ file, mode, states[] }` on a variant-expansion run — the page-states directive (contracts `prompts/variant-expansion.ts`). */
  variantExpansion?: ChatVariantExpansionRef | null;
  /** #27 G2: the GitLab read capability + pre-resolved references; null when unavailable. */
  gitlabRead?: GitLabReadPromptContext | null;
  streamFormat: string;
  locale?: unknown;
  sessionMode?: unknown;
  appliedPluginSnapshotId?: string | null;
  mediaExecution?: MediaExecutionPolicy | undefined;
  byokMediaDefaults?: ByokMediaDefaults | undefined;
  freeformDeckSignal?: boolean | undefined;
  mediaHintSignal?: boolean | undefined;
  platformHintSignal?: boolean | undefined;
  devicePlatformSignal?: OdNextDevicePlatformV1 | null | undefined;
  frozenSkillPackage?: FrozenSkillPackageV1 | null | undefined;
  odNextSyntheticCanary?: boolean;
  odNextAutomaticAdmission?: boolean;
  runtimeCapabilitySnapshot?: unknown;
  workspaceScope?: unknown;
  /** F11c §4 D: the run's resolved (credential-stripped) agent env. */
  configuredAgentEnv?: Record<string, string> | null;
  /** F13a §3 #6: the run's pinned actor and the run itself (media credential source). */
  actor?: RunActor | null;
  runId?: string | undefined;
  run?: ChatRun | null;
}

export interface DaemonSystemPromptSelection {
  id: string | null;
  requestedId: string | null;
  source: string;
  digest: string | null;
}

/** The composed head plus the facts the run records about it. */
export interface DaemonSystemPromptResult {
  prompt: string;
  /** Structured head of the canonical OD Next Bundle; null without a verified recipe. */
  odNextBundleHead: OdNextPromptBundleHeadV2 | null;
  odNextRecipeIdentity: OdNextPromptBundleRecipeIdentityV2 | null;
  odNextRuntimeFacts: string | null;
  odNextStableContextPrompt: string;
  activeSkillDir: string | null;
  activeSkillDirs: string[];
  critiqueShouldRun: boolean;
  designSystemSelection: DaemonSystemPromptSelection;
  designTemplatePage: DesignTemplatePromptContext | null;
  designTemplateResolution: { status: 'resolved' | 'no_design_system' | 'design_system_mismatch' | 'not_found'; templateId: string; designSystemId: string | null } | null;
  promptTelemetryParts: { skillPrompt: string; designSystemPrompt: string; pluginStagePrompt: string };
  /** Diagnostic only: the inputs the caller hashes together with its own stable parts; the run-end hooks also read the component catalog from here. */
  stableSectionInputs: Record<string, unknown> & { designSystemComponentCatalog?: DesignComponentCatalog | null | undefined };
}

/** What `startChatRun` knows before the head is composed. */
export interface ChatRunPromptInputs {
  run: ChatRun;
  def: RuntimeAgentDef;
  /** An OD Next task run: its prompt was frozen when the task was created, so no head is composed. */
  strategyTaskAtStart: unknown;
  /** The run's resolved agent env (credential-bearing; stripped here before it reaches the composer). */
  agentCliEnv: Record<string, string>;
  request: {
    message: string | null | undefined;
    currentPrompt: string | null | undefined;
    agentId: string;
    projectId: unknown;
    skillId: unknown;
    skillIds: unknown;
    designSystemId: unknown;
    designTemplate: DaemonSystemPromptInput['designTemplate'];
    requirementsDoc?: DaemonSystemPromptInput['requirementsDoc'];
    requirementsDraftText?: RequirementsDraftTexts | null;
    locale: unknown;
    sessionMode: unknown;
    byokMediaDefaults: ByokMediaDefaults | undefined;
  };
}

export interface ChatRunIntentSignals {
  deck: boolean;
  media: boolean;
  platform: boolean;
  devicePlatform: ReturnType<typeof detectOdNextDevicePlatformFromText>;
}

/** The head (or the empty OD Next context) plus the per-turn facts it was composed from. */
export interface ComposedChatRunPrompt extends Omit<DaemonSystemPromptResult, 'odNextBundleHead' | 'odNextRecipeIdentity' | 'odNextRuntimeFacts' | 'activeSkillDir'> {
  intentSignals: ChatRunIntentSignals;
  gitlabReadPrompt: GitLabReadPromptContext | null;
}

export interface ChatRunPromptComposer {
  composeDaemonSystemPrompt(input: DaemonSystemPromptInput): Promise<DaemonSystemPromptResult>;
  composeChatRunPrompt(inputs: ChatRunPromptInputs): Promise<ComposedChatRunPrompt>;
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function createChatRunPromptComposer(deps: ChatRunPromptDeps): ChatRunPromptComposer {
  /**
   * A prompt block that could not be composed. The head still goes out
   * without it; the run (when there is one) records which block and why.
   */
  const report = (run: ChatRun | null | undefined, block: string, err: unknown, extra: Record<string, unknown> = {}): void => {
    const message = errorMessage(err);
    console.warn(`[prompt-compose] ${block} unavailable: ${message}`);
    if (!run) return;
    try {
      deps.emitRunDiagnostic(run, { type: 'prompt_compose_degraded', block, message, ...extra });
    } catch (emitErr) {
      console.warn(`[prompt-compose] run ${run.id}: diagnostic not emitted (${errorMessage(emitErr)})`);
    }
  };
  const composeDaemonSystemPrompt = async ({
  agentId,
  projectId,
  skillId,
  skillIds,
  designSystemId,
  // H3: `{ designSystemId?, templateId }` — the template page to start from.
  designTemplate = null,
  // Document-first: the requirements document this run writes / designs from.
  requirementsDoc = null,
  requirementsDocActor = null,
  requirementsDraftText = null,
  // H4: `{ mode, migrating? }` on a `project-document` run — the
  // requirement-spec draft contract (contracts `prompts/project-spec.ts`).
  projectSpecRequest = null,
  // H5 V2: the page-states directive, from the run record only.
  variantExpansion = null,
  // #27 G2: the GitLab read capability + pre-resolved references
  // (contracts `prompts/gitlab-read.ts`); null when unavailable.
  gitlabRead = null,
  streamFormat,
  locale,
  sessionMode,
  appliedPluginSnapshotId,
  mediaExecution,
  byokMediaDefaults,
  freeformDeckSignal,
  mediaHintSignal,
  platformHintSignal,
  devicePlatformSignal = null,
  frozenSkillPackage,
  odNextSyntheticCanary = false,
  odNextAutomaticAdmission = false,
  runtimeCapabilitySnapshot,
  // F11c §4 D: the run's resolved (credential-stripped) agent env, so the
  // runtime version probe never re-reads app-config for a run.
  configuredAgentEnv = null,
  // F13a §3 #6: the run's pinned actor for the ElevenLabs voice list, and
  // the run itself so the lookup reports `media_credential_source` (§4.4).
  actor = null,
  runId = undefined,
  run = null,
}: DaemonSystemPromptInput): Promise<DaemonSystemPromptResult> => {
  const promptMemoryDataDir = deps.memoryDataDirForRunActor(run?.actor ?? actor);
  const project =
    typeof projectId === 'string' && projectId
      ? getProject(deps.db, projectId)
      : null;
  const projectWorkspaceBinding =
    typeof projectId === 'string' && projectId
      ? getWorkspaceProjectByProjectId(deps.db, projectId)
      : null;
  const metadata = project?.metadata;
  // One fresh directory read per prompt, shared by the design-system and
  // Skill checks, and only when a staged scope actually needs verifying.
  const runActorMemberships = deps.runActorMembershipReader(run?.actor ?? actor);
  const designSystemCatalog = await deps.runDesignSystemCatalog({
    metadata,
    workspaceBinding: projectWorkspaceBinding,
    readActorMemberships: runActorMemberships,
  });
  const designSystemWorkspaceId = designSystemCatalog.workspaceId;
  const designSystemMemberId = designSystemCatalog.memberId;
  const projectDesignSystemBinding = designSystemCatalog.resourceBinding;
  const designSystemVisibleToRun = designSystemCatalog.visible;
  let appConfigForPrompt = null;
  try {
    appConfigForPrompt = await readAppConfig(deps.runtimeDataDir);
  } catch (err) {
    // The head is composed without the app defaults (design system, disabled list).
    report(run, 'app_config', err);
  }
  let pluginDesignSystemId = null;
  if (
    typeof appliedPluginSnapshotId === 'string' &&
    appliedPluginSnapshotId.length > 0
  ) {
    try {
      pluginDesignSystemId = designSystemIdFromPluginSnapshot(
        getSnapshot(deps.db, appliedPluginSnapshotId) as Parameters<typeof designSystemIdFromPluginSnapshot>[0],
      );
    } catch (err) {
      report(run, 'plugin_design_system', err, { appliedPluginSnapshotId });
    }
  }
  const effectiveSkillId = frozenSkillPackage
    ? null
    : typeof skillId === 'string' && skillId ? skillId : project?.skillId;
  // Website Clone runs reproduce someone else's site: the fidelity target
  // is the original page. Treating a project/app design system as
  // authoritative would overwrite the cloned site's palette/typography
  // with the user's brand, and universal craft rules would "improve"
  // visual decisions the clone must preserve verbatim — so both prompt
  // blocks are skipped for these runs. Step 6 of the skill (replace with
  // the user's own content) is where brand application belongs.
  const isWebCloneRun = metadata?.intent === 'web-clone';
  const designSystemSelection = isWebCloneRun
    ? { id: null, source: 'none' }
    : resolveEffectiveDesignSystemSelection({
        requestDesignSystemId: typeof designSystemId === 'string' ? designSystemId : null,
        pluginDesignSystemId,
        projectDesignSystemId: project?.designSystemId,
        appDefaultDesignSystemId: appConfigForPrompt?.designSystemId,
        disabledDesignSystemIds: appConfigForPrompt?.disabledDesignSystems,
        // A project row with designSystemId=null can mean the user picked
        // "No design system"; do not reapply the global default behind their back.
        allowAppDefault: project === null,
      });
  const effectiveDesignSystemId = designSystemSelection.id;
  const projectResourceScope =
    typeof projectId === 'string' && projectId
      ? getWorkspaceProjectByProjectId(deps.db, projectId)
      : null;
  // Shared with OD Next's frozen-package capture so a Skill this prompt can
  // resolve is a Skill that route can freeze, and vice versa.
  const skillResourceScope = resolveSkillCatalogScope({
    metadata,
    workspaceBinding: projectResourceScope,
    verifiedStagedScope: await deps.verifiedRunStagedCatalogScope(
      (metadata as { localCatalogScopes?: { skill?: unknown } } | null | undefined)
        ?.localCatalogScopes?.skill,
      projectResourceScope,
      runActorMemberships,
    ),
  });
  let allSkillsPromise: ReturnType<typeof deps.listAllSkillLikeEntries> | null = null;
  const loadAllSkills = async () => {
    allSkillsPromise ??= skillResourceScope
      ? deps.listAllSkillLikeEntries(skillResourceScope)
      : deps.listAllSkillLikeEntries();
    return await allSkillsPromise;
  };

  // Per-turn skills picked via the composer's @-mention popover. They
  // never persist on the project — we just append their bodies after the
  // primary skill so the agent sees one combined block this turn.
  const effectiveCanonicalSkillId =
    typeof effectiveSkillId === 'string' && effectiveSkillId
      ? resolveSkillId(effectiveSkillId)
      : null;
  const adHocSkillIds = frozenSkillPackage
    ? []
    : Array.isArray(skillIds)
    ? skillIds
        .map((s) => (typeof s === 'string' ? s.trim() : ''))
        .filter(Boolean)
        .filter((id) => resolveSkillId(id) !== effectiveCanonicalSkillId)
    : [];

  let skillBody;
  let skillName: string | null | undefined;
  let skillMode;
  const skillModes = new Set<NonNullable<Parameters<typeof composeSystemPrompt>[0]['skillMode']>>();
  let skillCraftRequires: string[] = [];
  let activeSkillDir: string | null = null;
  const activeSkillDirs: string[] = [];
  // Per-skill Critique Theater override sourced from
  // `od.critique.policy` in the resolved skill's SKILL.md frontmatter.
  // `null` means the skill has no opinion and the lower-priority tiers
  // (project override, env override, rollout phase default) decide.
  let skillCritiquePolicy: SkillCritiquePolicy = null;
  let critiqueSkillId = effectiveCanonicalSkillId;
  const registerSkillMode = (
    mode: NonNullable<Parameters<typeof composeSystemPrompt>[0]['skillMode']> | null | undefined,
  ) => {
    if (!mode) return;
    skillModes.add(mode);
  };
  const registerPrimarySkillMode = (
    mode: NonNullable<Parameters<typeof composeSystemPrompt>[0]['skillMode']> | null | undefined,
  ) => {
    if (!mode) return;
    skillMode ??= mode;
    registerSkillMode(mode);
  };
  const registerSkillDir = (dir: string | null | undefined) => {
    if (typeof dir !== 'string' || dir.length === 0) return;
    if (!activeSkillDir) activeSkillDir = dir;
    if (!activeSkillDirs.includes(dir)) activeSkillDirs.push(dir);
  };
  const mergeSkillCritiquePolicy = (
    current: SkillCritiquePolicy,
    next: SkillCritiquePolicy,
  ): SkillCritiquePolicy => {
    if (next === 'opt-out') return 'opt-out';
    if (next === 'required') return current === 'opt-out' ? current : 'required';
    if (next === 'opt-in') {
      return current === 'required' || current === 'opt-out' ? current : 'opt-in';
    }
    return current;
  };
  if (effectiveSkillId) {
    // Span both functional skills and design templates so a project
    // saved against either surface keeps its system prompt after the
    // skills/design-templates split. See specs/current/skills-and-design-templates.md.
    const allSkills = await loadAllSkills();
    const skill = findSkillById(allSkills, effectiveSkillId);
    if (skill) {
      skillBody = skill.body;
      skillName = skill.name;
      registerPrimarySkillMode(skill.mode);
      registerSkillDir(skill.dir);
      skillCritiquePolicy = mergeSkillCritiquePolicy(
        skillCritiquePolicy,
        skill.critiquePolicy,
      );
      if (Array.isArray(skill.craftRequires))
        skillCraftRequires = skill.craftRequires;
    }
  }
  let composedSkillBlocks = '';
  if (adHocSkillIds.length > 0) {
    const allSkills = await loadAllSkills();
    const seen = new Set(
      effectiveCanonicalSkillId ? [String(effectiveCanonicalSkillId)] : [],
    );
    const blocks = [];
    const baseBody = skillBody && skillBody.trim().length > 0 ? skillBody : '';
    for (const id of adHocSkillIds) {
      const canonicalId = resolveSkillId(id);
      if (typeof canonicalId !== 'string' || canonicalId.length === 0) continue;
      if (seen.has(canonicalId)) continue;
      seen.add(canonicalId);
      const extra = findSkillById(allSkills, id);
      if (!extra) continue;
      registerSkillDir(extra.dir);
      registerSkillMode(extra.mode);
      if (!effectiveCanonicalSkillId && adHocSkillIds.length === 1) {
        registerPrimarySkillMode(extra.mode);
      }
      if (!critiqueSkillId || extra.critiquePolicy !== null) critiqueSkillId = canonicalId;
      skillCritiquePolicy = mergeSkillCritiquePolicy(
        skillCritiquePolicy,
        extra.critiquePolicy,
      );
      if (Array.isArray(extra.craftRequires)) {
        for (const craft of extra.craftRequires) {
          if (!skillCraftRequires.includes(craft)) skillCraftRequires.push(craft);
        }
      }
      blocks.push(
        `\n\n---\n\n## Composed skill — ${extra.name || id}\n\n${(extra.body || '').trim()}`,
      );
    }
    if (blocks.length > 0) {
      composedSkillBlocks = blocks.join('');
      skillBody = baseBody + composedSkillBlocks;
      if (!skillName) {
        skillName = adHocSkillIds.length === 1
          ? findSkillById(allSkills, adHocSkillIds[0])?.name ?? null
          : 'composed';
      }
    }
  }

  // Stage A of plugin-driven-flow-plan: when the run is bound to a
  // plugin snapshot, prefer the plugin's local SKILL.md (declared via
  // `od.context.skills[{ path: './SKILL.md' }]`) over the global
  // skill. Without this override the agent loses the plugin's
  // template / token / layout rules and falls back to generic prompt
  // behaviour even though the user explicitly applied the plugin.
  if (
    typeof appliedPluginSnapshotId === 'string'
    && appliedPluginSnapshotId.length > 0
  ) {
    try {
      const snap = getSnapshot(deps.db, appliedPluginSnapshotId);
      if (snap?.pluginId) {
        const { getSnapshotContextCraft } = await import('../plugins/context-craft.js');
        for (const craft of getSnapshotContextCraft(snap)) {
          if (!skillCraftRequires.includes(craft)) skillCraftRequires.push(craft);
        }
        const plugin = getInstalledPlugin(deps.db, snap.pluginId);
        if (plugin) {
          const { loadPluginLocalSkill } = await import('../plugins/local-skill.js');
          const local = await loadPluginLocalSkill(plugin);
          if (local) {
            skillBody = local.body + composedSkillBlocks;
            skillName = local.name;
            activeSkillDir = local.dir;
            registerSkillDir(local.dir);
          } else {
            // The plugin references a shared global skill by id
            // (`od.context.skills[{ ref: '<skill-id>' }]`) instead of
            // shipping its own SKILL.md — resolve it from the global
            // registry so the pinned plugin still gets the skill body AND
            // its companion dir staged into the project cwd (scripts, etc).
            // Lets many example plugins share one skill without each
            // duplicating the SKILL.md and its scripts.
            const skillRef = plugin.manifest?.od?.context?.skills?.find(
              (ref): ref is { ref: string } =>
                typeof (ref as { ref?: unknown })?.ref === 'string'
                && (ref as { ref: string }).ref.trim().length > 0,
            )?.ref?.trim();
            if (skillRef) {
              const allSkills = await loadAllSkills();
              const refSkill = findSkillById(allSkills, skillRef);
              if (refSkill) {
                skillBody = refSkill.body + composedSkillBlocks;
                skillName = refSkill.name;
                activeSkillDir = refSkill.dir;
                registerPrimarySkillMode(refSkill.mode);
                registerSkillDir(refSkill.dir);
                skillCritiquePolicy = mergeSkillCritiquePolicy(
                  skillCritiquePolicy,
                  refSkill.critiquePolicy,
                );
                if (Array.isArray(refSkill.craftRequires)) {
                  for (const craft of refSkill.craftRequires) {
                    if (!skillCraftRequires.includes(craft)) skillCraftRequires.push(craft);
                  }
                }
              }
            }
          }
        }
      }
    } catch (err) {
      report(run, 'plugin_skill_body', err, { appliedPluginSnapshotId });
    }
  }

  let craftBody;
  let craftSections;

  // Personal-memory body is always recomputed at compose time so a
  // memory the user just edited in settings shows up on the very next
  // run. composeMemoryBody returns '' when memory is disabled or
  // empty; the composer drops the block on a falsy value.
  let memoryBody = '';
  try {
    if (promptMemoryDataDir) memoryBody = await composeMemoryBody(promptMemoryDataDir);
  } catch (err) {
    // Multi-user: the message may name another user's path; the code is enough.
    if (deps.multiUser) report(run, 'memory', 'MEMORY_COMPOSE_FAILED');
    else report(run, 'memory', err);
  }

  // Per-hook switches for the two-loop memory feature. Read alongside the
  // memory body so the composer can gate the PRE intent-gateway brief and
  // the POST self-verify scorecard on the same config the settings panel
  // writes. Read failure falls through to undefined hooks, which the
  // composer treats as on-by-default — matching the config's default-on
  // semantics.
  let memoryHooks: { profile?: boolean; rewrite?: boolean; verify?: boolean } | undefined = promptMemoryDataDir ? undefined : { profile: false, rewrite: false, verify: false };
  try {
    if (promptMemoryDataDir) {
      const memCfg = await readMemoryConfig(promptMemoryDataDir);
      memoryHooks = {
        profile: memCfg.profileEnabled,
        rewrite: memCfg.rewriteEnabled,
        verify: memCfg.verifyEnabled,
      };
    }
  } catch (err) {
    if (deps.multiUser) report(run, 'memory_config', 'MEMORY_CONFIG_READ_FAILED');
    else report(run, 'memory_config', err);
  }

  // User-level custom instructions from app-config.json.
  let userInstructions = '';
  if (appConfigForPrompt?.customInstructions) {
    userInstructions = appConfigForPrompt.customInstructions;
  }
  const projectInstructions = project?.customInstructions ?? '';

  let designSystemBody;
  let designSystemTitle;
  // Compiled (tokens.css + components manifest / components.html)
  // form of the active brand.
  // Default-on as of PR-D — every chat that picks a brand with
  // `tokens.css` + `components.html` siblings (today: `default` and
  // `kami`; every other brand falls through silently because the
  // files are absent) gets the structured token contract appended to
  // the system prompt automatically.
  //
  // `OD_DESIGN_TOKEN_CHANNEL=0` is the kill switch: it forces the
  // daemon back to the pre-PR-C DESIGN.md-only path for every brand,
  // including the structured ones. Any other value (unset, `1`,
  // `true`, etc.) keeps the new default. Drift on prose-only brands
  // is pinned by `scripts/check-design-system-flag-parity.ts`.
  let designSystemUsageMd;
  let designSystemTokensCss;
  let designSystemComponentsManifest;
  let designSystemComponentCatalog;
  let designTemplatePage = null;
  let designTemplateResolution: DaemonSystemPromptResult['designTemplateResolution'] = null;
  // Document-first: the requirements document resolved for this run (a
  // confirmed version, the working draft, or the draft to revise). A version
  // that does not exist is reported and the run goes on without the block.
  let requirementsDocPrompt: RequirementsDocPromptContext | null = null;
  if (project && requirementsDoc && deps.loadRequirementsDocPrompt) {
    try {
      requirementsDocPrompt = await deps.loadRequirementsDocPrompt({ project, actor: run?.actor ?? requirementsDocActor ?? actor ?? null, ref: requirementsDoc, draftTexts: requirementsDraftText ?? null });
      if (!requirementsDocPrompt) report(run, 'requirements-document', 'the requested requirements version does not exist', { ref: requirementsDoc });
    } catch (err) {
      report(run, 'requirements-document', err, { ref: requirementsDoc });
    }
  }
  let designSystemFixtureHtml;
  let designSystemPullIndex;
  let designSystemImportMode;
  let designSystemCraftApplies: string[] = [];
  let designSystemCraftExemptions: string[] = [];
  let activeDesignSystemId = null;
  let designSystemDigest = null;
  if (effectiveDesignSystemId) {
    const designSystemListOptions = designSystemCatalog.listOptions;
    let systems = await deps.listAllDesignSystems(designSystemListOptions);
    let summary = systems.find(
      (system) =>
        system.id === effectiveDesignSystemId
        && designSystemVisibleToRun(system),
    );
    if (summary?.source === 'user' && summary.teamSynced !== true) {
      await deps.ensureUserDesignSystemWorkspaceProject(deps.db, effectiveDesignSystemId);
      systems = await deps.listAllDesignSystems(designSystemListOptions);
      summary = systems.find(
        (system) =>
          system.id === effectiveDesignSystemId
          && designSystemVisibleToRun(system),
      );
    }
    const editingOwnDraftDesignSystem =
      project?.metadata?.importedFrom === 'design-system'
      && project.designSystemId === effectiveDesignSystemId;
    designSystemTitle = summary?.title;
    if (summary && (deps.isProjectUsableDesignSystem(summary) || editingOwnDraftDesignSystem)) {
      // A pulled Team mirror is a canonical, read-only package. Its
      // metadata may carry the author's local editing-project id, which is
      // neither authority to mutate a same-slug Personal backing project nor
      // a safe path to read an unrelated local project's DESIGN.md.
      const workspaceBody = summary.teamSynced === true
        ? null
        : await deps.readDesignSystemWorkspaceTextFile(deps.db, summary, 'DESIGN.md');
      const registryBody = await deps.readAvailableDesignSystem(
        effectiveDesignSystemId,
        designSystemListOptions,
      );
      designSystemBody = (workspaceBody ?? registryBody) ?? undefined;
      // Single seam: env gate + built-in→user-installed fallback chain
      // live together inside `resolveDesignSystemAssets` so the whole
      // server-side asset-resolution path can be tested end-to-end
      // from real disk fixtures (see `tests/design-system-assets.test.ts`).
      const scopedUserDesignSystemsRoot = designSystemCatalog.userRootFor(summary);
      const assets = await resolveDesignSystemAssets(
        effectiveDesignSystemId,
        deps.designSystemsDir,
        scopedUserDesignSystemsRoot,
      );
      designSystemUsageMd = assets.usageMd;
      designSystemTokensCss = assets.tokensCss;
      designSystemComponentsManifest = assets.componentsManifest;
      designSystemComponentCatalog = assets.componentCatalog;
      designSystemFixtureHtml = assets.fixtureHtml;
      designSystemPullIndex = assets.pullIndex;
      designSystemImportMode = assets.importMode;
      designSystemCraftApplies = Array.isArray(assets.craftApplies) ? assets.craftApplies : [];
      designSystemCraftExemptions = Array.isArray(assets.craftExemptions) ? assets.craftExemptions : [];
      // H3: a requested template page is read from the same package the
      // run's assets came from; a template that names another design
      // system, or one the package does not have, is ignored and reported
      // so the run never silently generates from a stale template.
      const requestedTemplate = designTemplate && typeof designTemplate === 'object' ? designTemplate : null;
      const requestedTemplateId =
        requestedTemplate && typeof requestedTemplate.templateId === 'string'
          ? requestedTemplate.templateId.trim()
          : '';
      if (requestedTemplate && requestedTemplateId) {
        const requestedTemplateDs =
          typeof requestedTemplate.designSystemId === 'string' && requestedTemplate.designSystemId.trim()
            ? requestedTemplate.designSystemId.trim()
            : effectiveDesignSystemId;
        if (requestedTemplateDs !== effectiveDesignSystemId) {
          designTemplateResolution = { status: 'design_system_mismatch', templateId: requestedTemplateId, designSystemId: requestedTemplateDs };
        } else {
          const detail = await resolveDesignSystemTemplatePage(
            effectiveDesignSystemId,
            requestedTemplateId,
            deps.designSystemsDir,
            scopedUserDesignSystemsRoot,
          );
          if (detail) {
            designTemplatePage = designTemplatePromptContext(effectiveDesignSystemId, detail);
            designTemplateResolution = { status: 'resolved', templateId: detail.template.id, designSystemId: effectiveDesignSystemId };
          } else {
            designTemplateResolution = { status: 'not_found', templateId: requestedTemplateId, designSystemId: effectiveDesignSystemId };
          }
        }
      }
      if (typeof designSystemBody === 'string' && designSystemBody.length > 0) {
        activeDesignSystemId = effectiveDesignSystemId;
        designSystemDigest = digestDesignSystemContext({
          id: effectiveDesignSystemId,
          title: designSystemTitle,
          body: designSystemBody,
          usageMd: designSystemUsageMd,
          tokensCss: designSystemTokensCss,
          componentsManifest: designSystemComponentsManifest,
          fixtureHtml: designSystemFixtureHtml,
          pullIndex: designSystemPullIndex,
          importMode: designSystemImportMode,
        });
      }
    }
  }

  const requestedCraft = resolveCraftRequirements({
    isWebCloneRun,
    metadataKind: metadata?.kind,
    skillModes,
    freeformDeckSignal,
    skillRequires: skillCraftRequires,
    designSystemApplies: designSystemCraftApplies,
    designSystemExemptions: designSystemCraftExemptions,
  });
  if (requestedCraft.length > 0) {
    const loaded = await loadCraftSections(deps.craftDir, requestedCraft);
    if (loaded.body) {
      craftBody = loaded.body;
      craftSections = loaded.sections;
    }
  }

  const template =
    metadata?.kind === 'template' && typeof metadata.templateId === 'string'
      ? (getTemplate(deps.db, metadata.templateId) ?? undefined)
      : undefined;
  let audioVoiceOptions: Awaited<ReturnType<typeof listElevenLabsVoiceOptions>> = [];
  let audioVoiceOptionsError;
  if (
    metadata?.kind === 'audio' &&
    metadata?.audioKind === 'speech' &&
    metadata?.audioModel === 'elevenlabs-v3' &&
    !metadata?.voice
  ) {
    try {
      audioVoiceOptions = await listElevenLabsVoiceOptions(deps.projectRoot, {
        limit: 100,
        actor,
        credentialContext: { purpose: 'media', caller: 'prompt:voices', ...(runId ? { runId } : {}) },
        mediaCredentials: deps.mediaCredentialsForRun(run),
      });
    } catch (err) {
      audioVoiceOptionsError = err instanceof Error && err.message ? err.message : String(err);
      report(run, 'audio_voice_options', err);
    }
  }

  // Thread the critique config plus the active design-system / skill data
  // into the composer when critique is enabled. Without this the spawned
  // child receives the legacy single-pass prompt and the parser waits for
  // <CRITIQUE_RUN> tags the model was never told to emit. The composer
  // itself ignores these fields when the top-line gate is false, so the
  // legacy path stays untouched.
  //
  // Top-line gate (post-Phase-15 wireup): the daemon now routes every
  // candidate run through the rollout resolver instead of reading the
  // env-var flag directly. The resolver carries the full priority
  // matrix: skill `od.critique.policy` veto > project override > env
  // override > rollout phase default. On a fresh install with M0
  // dark-launch defaults the resolver returns `false`, so prod traffic
  // is unchanged until an operator flips the env var or a project
  // opts in. The skill-policy input is sourced from
  // `od.critique.policy` in the active skill's SKILL.md frontmatter
  // (parsed in `skills.ts:normalizeCritiquePolicy`). The project
  // override input is sourced from the `critiqueTheaterEnabled`
  // field on the project's metadata blob, which is what the M1
  // Settings toggle writes through the existing settings endpoint.
  // Both inputs collapse to `null` when the skill / project has
  // not expressed an opinion, which is the resolver's "fall through
  // to env / phase default" signal.
  // Per-project override: the M1 Settings toggle writes
  // `critiqueTheaterEnabled` onto the project's metadata blob via
  // the existing settings round-trip. A boolean wins outright; any
  // other type (missing key, malformed value) collapses to `null`
  // so the resolver falls through to the env / phase tiers exactly
  // the way it did when the toggle had never been touched.
  const projectCritiqueOverride = narrowProjectCritiqueOverride(metadata);
  const critiqueEnabledForRun = isCritiqueEnabled({
    phase: parseRolloutPhase(process.env.OD_CRITIQUE_ROLLOUT_PHASE),
    skillPolicy: skillCritiquePolicy,
    projectOverride: projectCritiqueOverride,
    envOverride: parseEnvEnabled(process.env.OD_CRITIQUE_ENABLED),
  });
  const critiqueBrand = critiqueEnabledForRun
    && typeof designSystemTitle === 'string'
    && typeof designSystemBody === 'string'
    ? { name: designSystemTitle, design_md: designSystemBody }
    : undefined;
  const critiqueSkill = critiqueEnabledForRun && typeof critiqueSkillId === 'string'
    ? { id: critiqueSkillId }
    : undefined;
  // Single-source-of-truth eligibility check. The composer downstream
  // appends <CRITIQUE_RUN> instructions only when this check passes, and
  // the spawn path routes runs through runOrchestrator(...) only when the
  // SAME flag is true, so prompt and orchestrator stay in lockstep.
  //
  // Non-plain adapters (claude-stream-json, copilot-stream-json,
  // json-event-stream, acp-json-rpc, pi-rpc) emit their own wrapper
  // protocol; the v1 critique parser only understands plain stdout. The
  // spawn path falls through to legacy generation for those, so the
  // panel addendum has to be suppressed here too: otherwise the model
  // is instructed to emit Critique Theater tags that no orchestrator
  // consumes.
  const resolvedExclusiveSurface = resolveExclusiveSurface({
    metadata,
    skillMode,
    skillModes: skillModes.size > 0 ? Array.from(skillModes) : undefined,
  });
  const isMediaSurface =
    resolvedExclusiveSurface === 'image'
    || resolvedExclusiveSurface === 'video'
    || resolvedExclusiveSurface === 'audio';
  const isPlainAdapter = (streamFormat ?? 'plain') === 'plain';
  const critiqueShouldRun = critiqueEnabledForRun
    && critiqueBrand !== undefined
    && critiqueSkill !== undefined
    && !isMediaSurface
    && isPlainAdapter;
  // Only thread the critique fields when the run is actually eligible;
  // otherwise the composer's own internal eligibility check (cfg.enabled
  // && brand && skill && !isMediaSurface) might still fire on
  // non-plain adapters and we'd emit the panel for a run the orchestrator
  // skips. Gating the threading itself keeps composer + orchestrator in
  // exact lockstep regardless of which side enforces eligibility.
  let pluginBlock;
  if (
    typeof appliedPluginSnapshotId === 'string'
    && appliedPluginSnapshotId.length > 0
  ) {
    try {
      const snap = getSnapshot(deps.db, appliedPluginSnapshotId);
      if (snap) pluginBlock = pluginPromptBlock(snap);
    } catch (err) {
      report(run, 'plugin_block', err, { appliedPluginSnapshotId });
    }
  }

  // Plan §3.M2 / §3.V1 / spec §23.4 — render each stage's atoms[]
  // into `## Active stage` blocks via the contracts helper when
  // the run carries a snapshot with a pipeline. Default is now ON
  // (flipped in §3.V1 once the bundled SKILL.md fragments covered
  // every Phase 6/7/8 atom); set OD_BUNDLED_ATOM_PROMPTS=0 to opt
  // out (the runs that need pre-§3.V1 byte-equal prompts: snapshot
  // replay against an older daemon, regression-bisects).
  let activeStageBlocks;
  const bundledAtomPromptsEnabled = process.env.OD_BUNDLED_ATOM_PROMPTS !== '0';
  if (
    bundledAtomPromptsEnabled
    && typeof appliedPluginSnapshotId === 'string'
    && appliedPluginSnapshotId.length > 0
  ) {
    try {
      const snap = getSnapshot(deps.db, appliedPluginSnapshotId);
      const stages = snap?.pipeline?.stages ?? [];
      // Strategy snapshots use the strict loader below, after their exact
      // pipeline and package binding have been revalidated. Keep this
      // legacy warn/fallback path only for ordinary snapshots.
      if (!snap?.strategy && stages.length > 0) {
        const { loadAtomBodies } = await import('../plugins/atom-bodies.js');
        const { renderActiveStageBlocks } = await import('@open-design/contracts');
        const { atomsForPrompt } = await import('../plugins/critique-prompt-gate.js');
        const stageViews = [];
        for (const stage of stages) {
          /*
           * 评审剧场的 atom body 必须和**协议注入**同生同死。
           *
           * 默认 scenario 的 `critique` 阶段一直声明 `atoms: ['critique-theater']`,
           * 而 2026-08-26 下线剧场时只关掉了协议注入(`renderPanelPrompt`)那一条路。
           * 结果是模型读到一段自相矛盾的提示词:「严格遵守 daemon 注入的标记协议」,
           * 而那份协议永远不会来 —— 于是它照着 atom SKILL.md 的散文把线格式现编出来,
           * 原样打进聊天正文。用户连着撞到五次。详见 `critique-prompt-gate.ts`。
           *
           * `critiqueShouldRun` 就是"协议会不会注入"的答案,这里直接复用它,
           * 不另起一套判据 —— 另起一套就是第三个入口。
           */
          const atoms = atomsForPrompt(stage.atoms ?? [], {
            critiqueEnabled: critiqueShouldRun,
          });
          const bodies = await loadAtomBodies(deps.db, atoms);
          stageViews.push({ stageId: stage.id, bodies });
        }
        // Issue #6238 — the builder inlines each atom body exactly
        // once across the pipeline; stages that re-declare an atom
        // get a one-line back-reference instead of the full body.
        const blocks = renderActiveStageBlocks(stageViews);
        if (blocks.length > 0) activeStageBlocks = blocks;
      }
    } catch (err) {
      report(run, 'active_stage_blocks', err, { appliedPluginSnapshotId });
    }
  }

  // Strategy identity, package/profile drift checks, atom loading, runtime
  // capability facts, and local-only synthetic policy are owned by the OD
  // Next prompt service. This composition root only supplies detected runtime
  // versions and process configuration.
  const odNextStrategyRecipe = await resolveOdNextPromptRecipeForRun({
    db: deps.db,
    bundledPluginsDir: deps.bundledPluginsDir,
    appliedPluginSnapshotId,
    agentId,
    streamFormat,
    atomPromptsEnabled: bundledAtomPromptsEnabled,
    syntheticCanary: odNextSyntheticCanary,
    automaticAdmission: odNextAutomaticAdmission,
    runtimeCapabilitySnapshot,
    getRuntimeVersions: () => ensureDetectedRuntimeVersions(
      agentId,
      // F11c §4 D: version probing needs `*_BIN` only; the resolved run env
      // (credentials stripped) replaces the app-config read.
      configuredAgentEnv ?? stripCredentialEnv(agentCliEnvForAgent(appConfigForPrompt?.agentCliEnv, agentId)),
    ),
  });

  // Hoisted verbatim out of the composeSystemPrompt() call so the exact same
  // object both composes the prompt and feeds section-level drift
  // attribution — a second, hand-maintained copy of these inputs would drift
  // from the real ones and mislabel the telemetry it exists to explain.
  const defaultSystemPromptInputs = {
    agentId,
    skillBody,
    skillName,
    skillMode,
    skillModes: skillModes.size > 0 ? Array.from(skillModes) : undefined,
    designSystemBody,
    designSystemTitle,
    designSystemUsageMd,
    designSystemTokensCss,
    designSystemComponentsManifest,
    designSystemComponentCatalog,
    designTemplatePage,
    requirementsDocPrompt,
    projectSpecRequest,
    variantExpansion,
    gitlabRead,
    // Interpreters the Kubernetes agent image reported at preflight; null on
    // desktop/process runs (contracts `prompts/agent-runtime-environment.ts`).
    agentRuntimeEnvironment: deps.isolationPreflightReport()?.agentRuntime ?? null,
    designSystemFixtureHtml,
    designSystemPullIndex,
    designSystemImportMode,
    craftBody,
    craftSections,
    memoryBody,
    memoryHooks,
    metadata,
    template,
    audioVoiceOptions,
    audioVoiceOptionsError,
    // critiqueCfg.enabled is loaded from OD_CRITIQUE_ENABLED only, so a
    // run that the resolver enabled via phase / project / skill (env
    // unset) would have critiqueShouldRun = true while critiqueCfg.enabled
    // remains false. Without this override the composer's own gate
    // (cfg.enabled) drops the panel addendum, the orchestrator still
    // launches, and the parser waits for <CRITIQUE_RUN> tags the model
    // was never told to emit (codex P2 on PR #1338). Build a derived
    // config that pins enabled to the resolver decision so the composer
    // and the orchestrator agree on every eligibility input.
    critique: critiqueShouldRun ? { ...deps.critiqueCfg, enabled: true } : undefined,
    critiqueBrand: critiqueShouldRun ? critiqueBrand : undefined,
    critiqueSkill: critiqueShouldRun ? critiqueSkill : undefined,
    locale: typeof locale === 'string' ? locale : undefined,
    sessionMode: normalizeConversationSessionMode(sessionMode),
    mediaExecution,
    byokMediaDefaults,
    streamFormat,
    executionProfile: executionProfileFromStreamFormat(streamFormat),
    ...(pluginBlock ? { pluginBlock } : {}),
    ...(activeStageBlocks ? { activeStageBlocks } : {}),
    userInstructions,
    freeformDeckSignal,
    mediaHintSignal,
    platformHintSignal,
    // VALIDATION DEFAULT — feat/system-prompt integration branch only.
    // Slim is the default here so packaged beta builds exercise the
    // rewritten charter without env plumbing (the packaged sidecar env
    // allowlist does not forward OD_PROMPT_CORE); OD_PROMPT_CORE=classic
    // restores the classic stack. main keeps classic as the default —
    // do NOT carry this flip into a PR against main.
    promptCoreVariant: process.env.OD_PROMPT_CORE === 'classic' ? undefined : ('slim' as const),
  };
  // The example card the project was seeded from contributes reference
  // material, never authority: its SKILL.md rides in
  // `session_skills/user_selected_skills`, and its identity plus its
  // manifest build brief ride here as a `kind="fact"` block. Re-resolved
  // through the same exact local lookup that bound it, so an example that
  // was removed or replaced simply goes unnamed instead of letting another
  // same-id record speak for it.
  let odNextExampleReference;
  if (odNextStrategyRecipe) {
    const odNextExampleBinding = readVerifiedProjectExampleBinding(metadata);
    if (odNextExampleBinding) {
      try {
        odNextExampleReference = odNextExampleReferenceFact({
          binding: odNextExampleBinding,
          record: await deps.getLocalPluginBySource(
            deps.db,
            odNextExampleBinding.pluginId,
            odNextExampleBinding.pluginSource,
          ),
          locale: typeof locale === 'string' ? locale : undefined,
        });
      } catch (err) {
        report(run, 'od_next_example_reference', err);
      }
    }
  }
  // Handheld shell for phone-app prototypes: resolved from project metadata
  // and the user's own words (never the model's guess), then the selected
  // shell is quoted as a fact so the Build holds real handset markup.
  const odNextDeviceFrame = odNextStrategyRecipe?.taskType === 'prototype'
    ? selectOdNextDeviceFrameContextV2({
        resolution: resolveOdNextDevicePlatform({
          metadata,
          textPlatform: devicePlatformSignal,
        }),
        taskResources: odNextStrategyRecipe.taskResources,
      })
    : null;
  // Structure-only layout primitives travel with every prototype run as a
  // fact, so stacked text, truncation, rails, and screen chrome are composed
  // from classes that already behave instead of re-derived per component.
  const odNextLayoutPrimitivesCss = odNextStrategyRecipe?.taskType === 'prototype'
    ? selectOdNextLayoutPrimitivesCss(odNextStrategyRecipe.taskResources)
    : null;
  const odNextDeckIntent = odNextStrategyRecipe?.taskType !== 'ppt'
    && freeformDeckSignal === true;
  const isOdNextDeckRequest = odNextStrategyRecipe?.taskType === 'ppt'
    || odNextDeckIntent;
  const hasSelectedDeckSeed = odNextStrategyRecipe?.taskType === 'ppt' && Boolean(
    template?.files?.some((file: { name: string }) => /\.html?$/i.test(file.name))
    || /(?:^|\/)assets\/template\.html\b/i.test(skillBody ?? '')
    || frozenSkillPackage?.selections?.some((selection) =>
      /(?:^|\/)assets\/template\.html\b/i.test(selection.body)
      || selection.files.some((file) => /(?:^|\/)assets\/template\.html$/i.test(file.path)),
    ),
  );
  let hasExistingDeckArtifact = false;
  if (
    odNextStrategyRecipe?.taskType === 'ppt'
    && typeof projectId === 'string'
    && projectId
  ) {
    try {
      const files = await listFiles(deps.projectsDir, projectId, { metadata, actor });
      hasExistingDeckArtifact = files.some((file) => /\.html?$/i.test(file.name));
    } catch (err) {
      // Inventory failure must not authorize replacing a potentially legacy
      // deck. The later project setup reports the underlying filesystem issue.
      hasExistingDeckArtifact = true;
      report(run, 'deck_artifact_inventory', err);
    }
  }
  const odNextDeckFrameworkMode = isOdNextDeckRequest && odNextStrategyRecipe
    ? resolveOdNextDeckFrameworkMode({
        taskType: odNextStrategyRecipe.taskType,
        deckIntent: odNextDeckIntent,
        hasSelectedDeckSeed,
        hasExistingDeckArtifact,
      })
    : undefined;
  const odNextStableRequestContext = odNextStrategyRecipe
    ? {
        agentId,
        streamFormat,
        // The runtime's real plan-tool name. OD Next composes its own prompt
        // and never reaches the slim charter that carries this note, so
        // without it here an OD Next codex run is told to keep a Todo plan
        // live and is never told what its plan tool is called. Resolved from
        // the single daemon-side table; a runtime with no verified name
        // resolves to null and adds no bytes.
        planToolNote: planToolNoteForRuntime(agentId, streamFormat),
        executionProfile: executionProfileFromStreamFormat(streamFormat),
        deckIntent: odNextDeckIntent,
        deckFrameworkMode: odNextDeckFrameworkMode,
        metadata,
        template,
        exampleReference: odNextExampleReference,
        ...(odNextDeviceFrame ? { deviceFrame: odNextDeviceFrame } : {}),
        ...(odNextLayoutPrimitivesCss ? { layoutPrimitivesCss: odNextLayoutPrimitivesCss } : {}),
        designSystemBody,
        designSystemTitle,
        designSystemUsageMd,
        designSystemTokensCss,
        designSystemComponentsManifest,
        designSystemComponentCatalog,
        designTemplatePage,
        requirementsDocPrompt,
        projectSpecRequest,
        variantExpansion,
        gitlabRead,
        agentRuntimeEnvironment: deps.isolationPreflightReport()?.agentRuntime ?? null,
        designSystemFixtureHtml,
        designSystemPullIndex,
        designSystemImportMode,
        craftBody,
        craftSections,
        memoryBody,
        locale: typeof locale === 'string' ? locale : undefined,
        sessionMode: normalizeConversationSessionMode(sessionMode),
        userInstructions,
        projectInstructions,
      }
    : null;
  const systemPromptInputs = odNextStrategyRecipe
    ? {
        odNextStrategyRecipe,
        ...odNextStableRequestContext,
      }
    : defaultSystemPromptInputs;
  if (odNextStrategyRecipe) {
    assertOdNextSemanticRequestFactProducerCoverage('daemon_system_prompt', {
      strategy_task_skill: odNextStrategyRecipe.taskSkill,
      strategy_task_type: odNextStrategyRecipe.taskType,
      strategy_runtime_capability_facts: odNextStrategyRecipe.planningFacts,
      project_and_design_context: {
        metadata,
        template,
        exampleReference: odNextExampleReference,
        deviceFrame: odNextDeviceFrame,
        layoutPrimitivesCss: odNextLayoutPrimitivesCss,
        deckIntent: odNextDeckIntent,
        deckFrameworkMode: odNextDeckFrameworkMode,
        designSystemBody,
        designSystemTitle,
        craftBody,
        craftSections,
        memoryBody,
      },
      user_and_project_instructions: { userInstructions, projectInstructions },
    });
  }
  const prompt = odNextStrategyRecipe
    ? composeOdNextStrategyCorePromptV2(odNextStrategyRecipe)
    : composeSystemPrompt(systemPromptInputs);
  // OD Next sends a canonical XML tree, not this Markdown string. The tree's
  // cache-stable head, its per-task identity, and the runtime-owned planning
  // facts are three separate products of the same verified recipe, so they are
  // composed here together and placed in different bundle slots downstream.
  const odNextBundleHead = odNextStrategyRecipe
    ? composeOdNextStrategyBundleHeadV2(odNextStrategyRecipe)
    : null;
  const odNextRecipeIdentity = odNextStrategyRecipe
    ? odNextStrategyRecipeIdentityV2(odNextStrategyRecipe)
    : null;
  const odNextRuntimeFacts = odNextStrategyRecipe
    ? renderOdNextRuntimeFactsV2(odNextStrategyRecipe, odNextStableRequestContext ?? {})
    : '';
  // The chat handler also needs to know where the active skill lives
  // on disk so it can stage a per-project copy of its side files
  // before spawning the agent. Returning that here avoids a second
  // `listSkills()` scan in `startChatRun`. critiqueShouldRun threads
  // the same panel-eligibility decision down to the spawn-path
  // orchestrator gate so prompt and orchestrator stay in lockstep.
  return {
    prompt,
    odNextBundleHead,
    odNextRecipeIdentity,
    odNextRuntimeFacts,
    odNextStableContextPrompt: odNextStableRequestContext
      ? composeOdNextStrategyStableRequestContextV2(
          odNextStableRequestContext,
          odNextStrategyRecipe?.executionProfile ?? 'filesystem',
        )
      : '',
    activeSkillDir,
    activeSkillDirs: odNextStrategyRecipe ? [] : activeSkillDirs,
    critiqueShouldRun: odNextStrategyRecipe ? false : critiqueShouldRun,
    designSystemSelection: {
      id: activeDesignSystemId,
      requestedId: effectiveDesignSystemId,
      source: activeDesignSystemId ? designSystemSelection.source : 'none',
      digest: designSystemDigest,
    },
    // H3: what the run-end hook records as `basedOn`, and how the request's
    // template fared (`resolved` | `not_found` | `design_system_mismatch`).
    designTemplatePage,
    designTemplateResolution,
    promptTelemetryParts: {
      skillPrompt: odNextStrategyRecipe?.taskSkill ?? skillBody ?? '',
      designSystemPrompt: odNextStrategyRecipe
        ? [
            designSystemTitle,
            designSystemBody,
            designSystemUsageMd,
            designSystemTokensCss,
            designSystemComponentsManifest,
            designSystemFixtureHtml,
            designSystemPullIndex,
            designSystemImportMode,
          ]
            .filter((part) => typeof part === 'string' && part.trim().length > 0)
            .join('\n\n---\n\n')
        : designSystemBody ?? '',
      pluginStagePrompt: [
        ...(odNextStrategyRecipe ? [] : [pluginBlock]),
        // The recipe type declares `activeStages`; this reads the pre-rendered blocks the legacy shape carried, as before.
        ...((odNextStrategyRecipe as { activeStageBlocks?: readonly string[] } | null)?.activeStageBlocks ?? activeStageBlocks ?? []),
      ]
        .filter((part) => typeof part === 'string' && part.trim().length > 0)
        .join('\n\n---\n\n'),
    },
    // Diagnostic only. The caller merges its own stable inputs
    // (runtimeToolPrompt, the client system prompt) in before hashing, so the
    // section map covers the whole fingerprint rather than just this half.
    stableSectionInputs: systemPromptInputs,
  };
};
  const composeChatRunPrompt = async (inputs: ChatRunPromptInputs): Promise<ComposedChatRunPrompt> => {
    const { run, def, strategyTaskAtStart, request } = inputs;
    const { message, currentPrompt } = request;
    // Intent signals gate stable-region prompt blocks, so every flip changes
    // stableInstructionFingerprint and re-sends the whole stable block on
    // resume. Two rules keep flips down to genuine activations only:
    //   1. Scan user-authored text only — for transcript-resending agents
    //      `message` embeds prior ASSISTANT turns, whose copy (an earlier
    //      discovery form's own options, delivery summaries) must never flip
    //      a signal the user did not express.
    //   2. Latch detections onto the conversation (monotonic ON), so a
    //      history trim on agent switch or a non-transcript client cannot
    //      flip a previously seen signal back OFF.
    // OD_INTENT_SIGNAL_MODE=legacy restores the pre-hotfix whole-text,
    // unlatched scan.
    const legacyIntentSignalScan = process.env.OD_INTENT_SIGNAL_MODE === 'legacy';
    const intentSignalTexts = legacyIntentSignalScan
      ? [message, currentPrompt]
      : [
          extractUserAuthoredSignalText(message),
          extractUserAuthoredSignalText(currentPrompt),
        ];
    const freshIntentSignals = {
      deck: detectDeckIntentSignal(...intentSignalTexts),
      media: detectMediaIntentSignal(...intentSignalTexts),
      platform: detectPlatformIntentSignal(...intentSignalTexts),
      devicePlatform: detectOdNextDevicePlatformFromText(...intentSignalTexts),
    };
    const intentSignals =
      !legacyIntentSignalScan && typeof run.conversationId === 'string' && run.conversationId
        ? latchConversationIntentSignals(deps.db, run.conversationId, freshIntentSignals)
        : freshIntentSignals;

    // #27 G2 §3.2: resolve the GitLab references the user wrote in this turn
    // AS the run's actor before the agent starts (bounded; GitLab trouble only
    // costs the facts), and decide whether the read capability is rendered.
    // An OD Next task froze its prompt (with these facts) when it was created.
    const gitlabReadPrompt = strategyTaskAtStart
      ? null
      : await deps.gitlabReadPromptFor({
          actor: run.actor ?? null,
          runId: run.id,
          projectId: request.projectId,
          streamFormat: def?.streamFormat ?? 'plain',
          userText: extractUserAuthoredSignalText(typeof currentPrompt === 'string' ? currentPrompt : message),
        });

    const promptContext = strategyTaskAtStart
      ? {
          prompt: '',
          activeSkillDirs: [],
          critiqueShouldRun: false,
          designSystemSelection: {
            id: typeof request.designSystemId === 'string' ? request.designSystemId : null,
            requestedId: typeof request.designSystemId === 'string' ? request.designSystemId : null,
            source: 'none',
            digest: null,
          },
          designTemplatePage: null,
          designTemplateResolution: null,
          promptTelemetryParts: {
            skillPrompt: '',
            designSystemPrompt: '',
            pluginStagePrompt: '',
          },
          stableSectionInputs: {},
          odNextStableContextPrompt: '',
        }
      : await composeDaemonSystemPrompt({
        agentId: request.agentId,
        projectId: request.projectId,
        skillId: request.skillId,
        skillIds: request.skillIds,
        designSystemId: request.designSystemId,
        designTemplate: request.designTemplate,
        requirementsDoc: request.requirementsDoc ?? null,
        requirementsDraftText: request.requirementsDraftText ?? null,
        // H4: only a document run carries the spec draft contract; the mode
        // comes from the run, never from the request text.
        projectSpecRequest: run.deliveryIntent === 'project-document'
          ? { mode: run.specRequest?.mode ?? 'full', migrating: Boolean(run.specRequest?.migrateFrom) }
          : null,
        // H5 V2: only a variant-expansion run carries the page-states
        // directive; it comes from the run record, never from the request text.
        variantExpansion: run.variantExpansion ?? null,
        gitlabRead: gitlabReadPrompt,
        streamFormat: def?.streamFormat ?? 'plain',
        locale: request.locale,
        sessionMode: request.sessionMode,
        mediaExecution: run?.mediaExecution,
        byokMediaDefaults: request.byokMediaDefaults,
        // Plan §3.M2 / §3.V1 — forward the run's snapshot id so the
        // prompt composer can splice in `## Active stage` blocks.
        // Default ON; set OD_BUNDLED_ATOM_PROMPTS=0 to opt out.
        appliedPluginSnapshotId: run?.appliedPluginSnapshotId ?? null,
        // User-authored-only, conversation-latched detections (see the
        // intentSignals block above): a deck mention in the user's own words
        // anywhere in the conversation keeps the freeform maybe-deck
        // framework injected for the conversation's whole life.
        freeformDeckSignal: intentSignals.deck,
        mediaHintSignal: intentSignals.media,
        platformHintSignal: intentSignals.platform,
        frozenSkillPackage: undefined,
        configuredAgentEnv: stripCredentialEnv(inputs.agentCliEnv),
        actor: run.actor ?? null,
        runId: run.id,
        run,
      });
    return { ...promptContext, intentSignals, gitlabReadPrompt };
  };

  return { composeDaemonSystemPrompt, composeChatRunPrompt };
}
