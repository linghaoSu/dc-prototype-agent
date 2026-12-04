import path from 'node:path';

import {
  OD_NEXT_BUNDLE_ECHO_GUARD_V2,
  OdNextRuntimeCapabilitySnapshotV1Schema,
  attachmentOnlyRequestText,
  detectOdNextDevicePlatformFromText,
  executionProfileFromStreamFormat,
  parseChatRequirementsDocRef,
  readRequirementsDraftTexts,
  renderChatTurnHostProtocolInstructions,
  withConversationReferences,
  type GitLabReadPromptContext,
  type OdNextPromptBundleHeadV2,
  type OdNextPromptBundleRecipeIdentityV2,
  type OdNextStrategyRequestRecipeV2,
} from '@open-design/contracts';

import {
  detectDeckIntentSignal,
  detectMediaIntentSignal,
  detectPlatformIntentSignal,
  extractUserAuthoredSignalText,
} from '../../prompts/system.js';
import {
  buildBrowserUseRunState,
  isBrowserUseRequested,
  renderBrowserUseUnavailablePrompt,
} from '../../browser/index.js';
import {
  getProject,
  latchConversationIntentSignals,
  normalizeConversationSessionMode,
} from '../../db.js';
import { resolveProjectDir } from '../../projects.js';
import { getSnapshot } from '../../plugins/snapshots.js';
import { resolveOdNextStrategyRequestRecipeV2 } from '../../plugins/strategy-recipe.js';
import {
  composeChatAgentTextPayload,
  resolveOdNextRequestUserPrompt,
  resolveResearchCommandContract,
} from '../../runtimes/chat-prompt-inputs.js';
import { renderRunContextPrompt } from '../../runtimes/chat-run-context.js';
import type { RunWorkspaceScope } from '../../runtimes/project-workspace-scope.js';
import type { RuntimeAgentDef } from '../../runtimes/types.js';
import type { DetectedRuntimeVersions } from '../../runtimes/detection.js';
import {
  evaluateOdNextExecutionEligibility,
  hashOdNextRuntimeCapabilitySnapshotV1,
  resolveBundledOdNextRuntimeCapability,
} from '../../runtimes/od-next-capability-gate.js';
import {
  renderFrozenSkillRosterContext,
  resolveFrozenSkillBundleBodies,
  type FrozenSkillPackageV1,
} from './frozen-skill-package.js';
import {
  loadOdNextTaskInputSnapshot,
  type OdNextTaskInputSnapshotDescriptor,
} from './task-input-snapshot.js';
import { daemonOwnedOdNextPlanningCatalog } from './resolver.js';

type SqliteDb = Parameters<typeof getProject>[0];
type IntentSignals = ReturnType<typeof latchConversationIntentSignals>;

// Keep this header grammar aligned with parseFormAnswers in @open-design/contracts.
const FORM_ANSWERS_HEADER_RE =
  /^\s*\[form answers(?:\s*[\u2014\-:]\s*([^\]\r\n]+))?\]\s*(?:\r?\n|$)/i;

type ResearchInput = {
  enabled?: boolean;
  query?: string;
  maxSources?: number;
} | null;

export interface OdNextInitialPromptMeta {
  agentId: string;
  doneKey?: unknown;
  message?: unknown;
  currentPrompt?: unknown;
  priorTranscript?: unknown;
  systemPrompt?: unknown;
  projectId?: unknown;
  conversationId?: unknown;
  /** 引用: the run route's resolved referenced-conversations block. */
  conversationReferencesPrompt?: unknown;
  skillId?: unknown;
  skillIds?: unknown;
  designSystemId?: unknown;
  /** H3: the template page the run starts the page from. */
  designTemplate?: unknown;
  sessionMode?: unknown;
  locale?: unknown;
  research?: ResearchInput;
  context?: unknown;
  titleGeneration?: unknown;
  byokMediaDefaults?: unknown;
  mediaExecution?: unknown;
  appliedPluginSnapshotId?: unknown;
  workspaceScope?: RunWorkspaceScope | null;
  toolBundle?: unknown;
  strategyRolloutDecision?: {
    syntheticCanary?: boolean;
    effectiveMode?: 'off' | 'observe' | 'active';
  } | null;
  runtimeCapabilitySnapshot?: unknown;
}

interface DaemonSystemPromptResult {
  prompt: string;
  /**
   * Structured cache-stable head of the canonical Bundle
   * (`open_design_core_system_prompt`, `session_skills`, `active_stages`). Null
   * when the run has no verified OD Next recipe, which the Bundle path treats
   * as fatal rather than falling back to an untyped Markdown payload.
   */
  odNextBundleHead?: OdNextPromptBundleHeadV2 | null;
  odNextRecipeIdentity?: OdNextPromptBundleRecipeIdentityV2 | null;
  odNextRuntimeFacts?: string | null;
  odNextStableContextPrompt?: string | null;
}

interface OdNextInitialPromptBundleServiceDeps {
  db: SqliteDb;
  projectsDir: string;
  runtimeDataDir: string;
  daemonUrl: string;
  sandboxEnabled: boolean;
  getAgentDef: (agentId: string) => RuntimeAgentDef | null | undefined;
  createAgentRuntimeToolPrompt: (
    daemonUrl: string,
    toolTokenGrant: { token: string } | null,
  ) => string;
  composeDaemonSystemPrompt: (
    input: Record<string, unknown>,
  ) => Promise<DaemonSystemPromptResult>;
  /**
   * #27 G2: the GitLab read capability plus the references this request names,
   * resolved as the requester (the task's run does not exist yet). Frozen into
   * the bundle with everything else; absent → no GitLab block.
   */
  gitlabReadPrompt?: (input: {
    actor: unknown;
    projectId: string | undefined;
    streamFormat: string;
    userText: string;
  }) => Promise<GitLabReadPromptContext | null>;
}

export interface PrepareOdNextInitialPromptBundleInput {
  meta: OdNextInitialPromptMeta;
  frozenSkillPackage: FrozenSkillPackageV1;
  taskInputSnapshot: OdNextTaskInputSnapshotDescriptor;
  /** F14c: the run's actor (GitLab-backed projects resolve to that user's clone). */
  actor?: { hubUserId: string } | null;
}

export interface PreparedOdNextInitialPromptBundle {
  text: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Resolve and enrich the exact strategy recipe with daemon-owned runtime facts. */
export async function resolveOdNextPromptRecipeForRun(input: {
  db: SqliteDb;
  bundledPluginsDir: string;
  appliedPluginSnapshotId: unknown;
  agentId: string;
  streamFormat: string;
  atomPromptsEnabled: boolean;
  syntheticCanary: boolean;
  automaticAdmission: boolean;
  runtimeCapabilitySnapshot?: unknown;
  getRuntimeVersions: () => Promise<DetectedRuntimeVersions | null>;
}): Promise<OdNextStrategyRequestRecipeV2 | null> {
  const snapshotId = stringValue(input.appliedPluginSnapshotId);
  if (!snapshotId) return null;
  const snapshot = getSnapshot(input.db, snapshotId);
  if (!snapshot?.strategy) return null;

  const resolvedRecipe = await resolveOdNextStrategyRequestRecipeV2({
    bundledPluginsDir: input.bundledPluginsDir,
    snapshot,
    executionProfile: executionProfileFromStreamFormat(input.streamFormat),
    atomPromptsEnabled: input.atomPromptsEnabled,
    loadAtomBodies: async (atomIds) => {
      const { loadBundledAtomBodiesStrict } = await import('../../plugins/atom-bodies.js');
      return loadBundledAtomBodiesStrict(input.db, atomIds);
    },
  });
  if (!resolvedRecipe) return null;

  if (input.syntheticCanary && process.env.NODE_ENV === 'production') {
    throw new Error('OD Next synthetic runtime planning facts are local-only.');
  }
  let capabilitySnapshot;
  if (input.runtimeCapabilitySnapshot !== undefined) {
    const parsed = OdNextRuntimeCapabilitySnapshotV1Schema.safeParse(
      input.runtimeCapabilitySnapshot,
    );
    if (!parsed.success) {
      throw new Error('OD Next runtime planning facts unavailable: frozen_snapshot_invalid');
    }
    if (parsed.data.agentId !== input.agentId) {
      throw new Error('OD Next runtime planning facts unavailable: frozen_snapshot_runtime_mismatch');
    }
    const { snapshotHash, ...withoutHash } = parsed.data;
    if (hashOdNextRuntimeCapabilitySnapshotV1(withoutHash) !== snapshotHash) {
      throw new Error('OD Next runtime planning facts unavailable: frozen_snapshot_hash_mismatch');
    }
    capabilitySnapshot = parsed.data;
  } else {
    if (input.automaticAdmission) {
      throw new Error('OD Next runtime planning facts unavailable: frozen_snapshot_missing');
    }
    // Compatibility fallback for explicitly selected/test strategy paths. The
    // automatic active path must consume the snapshot frozen at admission.
    const versions = await input.getRuntimeVersions();
    if (!versions?.invocable) {
      throw new Error('OD Next runtime planning facts unavailable: runtime_not_invocable');
    }
    const capability = resolveBundledOdNextRuntimeCapability({
      agentId: input.agentId,
      ...(versions.agentCliVersion
        ? { agentCliVersion: versions.agentCliVersion }
        : {}),
      ...(versions.runtimeCompanionName
        ? { runtimeCompanionName: versions.runtimeCompanionName }
        : {}),
      ...(versions.runtimeCompanionVersion
        ? { runtimeCompanionVersion: versions.runtimeCompanionVersion }
        : {}),
    });
    if (
      !capability.snapshot
      || (capability.reason !== 'capability_resolved' && !input.syntheticCanary)
    ) {
      throw new Error(
        `OD Next runtime planning facts unavailable: ${capability.reason}`,
      );
    }
    capabilitySnapshot = capability.snapshot;
  }
  const eligibility = evaluateOdNextExecutionEligibility(capabilitySnapshot, 'complex');
  if (!eligibility.eligible && !input.syntheticCanary) {
    throw new Error(
      `OD Next runtime planning facts unavailable: ${eligibility.reason}`,
    );
  }
  const catalog = daemonOwnedOdNextPlanningCatalog(resolvedRecipe.taskType);
  return {
    ...resolvedRecipe,
    planningFacts: {
      capabilitySnapshotHash: capabilitySnapshot.snapshotHash.replace(/^sha256:/, ''),
      inputRefs: ['request'],
      productionRoutes: catalog.productionRoutes,
      outputKinds: catalog.outputKinds,
      nativeChildLifecycleVerified: eligibility.eligible,
    },
  };
}

/**
 * Own the immutable request-stage Prompt Bundle assembly. The daemon
 * composition root supplies process/runtime dependencies; project, MCP,
 * frozen-input, and prompt ordering decisions stay together here.
 */
export function createOdNextInitialPromptBundleService(
  deps: OdNextInitialPromptBundleServiceDeps,
): (input: PrepareOdNextInitialPromptBundleInput) => Promise<PreparedOdNextInitialPromptBundle> {
  return async ({ meta, frozenSkillPackage, taskInputSnapshot, actor = null }) => {
    const {
      agentId,
      message,
      currentPrompt,
      priorTranscript,
      systemPrompt,
      projectId: rawProjectId,
      conversationId: rawConversationId,
      skillId,
      skillIds,
      designSystemId,
      designTemplate,
      sessionMode,
      locale,
      research,
      context,
      titleGeneration,
      byokMediaDefaults,
    } = meta;
    const def = deps.getAgentDef(agentId);
    if (!def) throw new Error(`unknown agent: ${agentId}`);
    // H5 V2: a page-states run is created by `startVariantExpansionRun` and
    // never enters the OD Next rollout, so no frozen bundle carries its
    // directive. Fail loudly if that ever changes, rather than freezing a
    // bundle that silently lacks the states the run was started for.
    if ((meta as { variantExpansion?: unknown }).variantExpansion !== undefined && (meta as { variantExpansion?: unknown }).variantExpansion !== null) {
      throw new Error('a variant-expansion run is not routed through OD Next; its page-states directive would be missing from the frozen bundle');
    }

    const projectId = stringValue(rawProjectId);
    const conversationId = stringValue(rawConversationId);
    const project = projectId ? getProject(deps.db, projectId) : null;
    const projectRoot = projectId
      ? resolveProjectDir(deps.projectsDir, projectId, project?.metadata, { actor })
      : null;
    const appliedPluginSnapshotId = stringValue(meta.appliedPluginSnapshotId);
    const runSessionMode = normalizeConversationSessionMode(sessionMode);
    const userPrompt = resolveOdNextRequestUserPrompt({
      message,
      currentPrompt,
      hasCurrentPrompt: Object.prototype.hasOwnProperty.call(meta, 'currentPrompt'),
    });
    const browserUse = buildBrowserUseRunState({
      requested: isBrowserUseRequested(message, currentPrompt, systemPrompt),
      agentId: def.id,
    });
    const freshIntentSignals: IntentSignals = {
      deck: detectDeckIntentSignal(
        extractUserAuthoredSignalText(stringValue(message)),
        extractUserAuthoredSignalText(stringValue(currentPrompt)),
      ),
      media: detectMediaIntentSignal(
        extractUserAuthoredSignalText(stringValue(message)),
        extractUserAuthoredSignalText(stringValue(currentPrompt)),
      ),
      platform: detectPlatformIntentSignal(
        extractUserAuthoredSignalText(stringValue(message)),
        extractUserAuthoredSignalText(stringValue(currentPrompt)),
      ),
      devicePlatform: detectOdNextDevicePlatformFromText(
        extractUserAuthoredSignalText(stringValue(message)),
        extractUserAuthoredSignalText(stringValue(currentPrompt)),
      ),
    };
    const intentSignals = conversationId
      ? latchConversationIntentSignals(deps.db, conversationId, freshIntentSignals)
      : freshIntentSignals;
    const gitlabRead = deps.gitlabReadPrompt
      ? await deps.gitlabReadPrompt({
          actor: actor ?? null,
          projectId,
          streamFormat: def.streamFormat ?? 'plain',
          userText: extractUserAuthoredSignalText(stringValue(currentPrompt) ?? stringValue(message)),
        })
      : null;
    const {
      odNextBundleHead,
      odNextRecipeIdentity,
      odNextRuntimeFacts,
      odNextStableContextPrompt,
    } = await deps.composeDaemonSystemPrompt({
      agentId,
      projectId,
      skillId,
      skillIds,
      designSystemId,
      designTemplate,
      // Document-first: the requirements block rides in the frozen bundle like the template page.
      requirementsDoc: parseChatRequirementsDocRef((meta as { requirementsDoc?: unknown }).requirementsDoc),
      requirementsDocActor: actor ?? null,
      requirementsDraftText: readRequirementsDraftTexts((meta as { requirementsDraftText?: unknown }).requirementsDraftText),
      gitlabRead,
      streamFormat: def.streamFormat ?? 'plain',
      locale,
      sessionMode: runSessionMode,
      mediaExecution: meta.mediaExecution,
      byokMediaDefaults,
      appliedPluginSnapshotId: appliedPluginSnapshotId ?? null,
      freeformDeckSignal: intentSignals.deck,
      mediaHintSignal: intentSignals.media,
      platformHintSignal: intentSignals.platform,
      devicePlatformSignal: intentSignals.devicePlatform,
      workspaceScope: meta.workspaceScope,
      frozenSkillPackage,
      odNextSyntheticCanary:
        meta.strategyRolloutDecision?.syntheticCanary === true,
      odNextAutomaticAdmission:
        meta.strategyRolloutDecision?.effectiveMode === 'active',
      runtimeCapabilitySnapshot: meta.runtimeCapabilitySnapshot,
    });
    const loadedTaskInputs = loadOdNextTaskInputSnapshot(
      taskInputSnapshot,
      path.join(deps.runtimeDataDir, 'od-next-task-inputs'),
    );
    // #29: a screenshot without words is a request too. The Bundle refuses an
    // empty `user_first_prompt`; the frozen attachment facts say what arrived.
    const userFirstPrompt = attachmentOnlyRequestText({
      text: userPrompt,
      imageCount: loadedTaskInputs.imagePaths.length,
      attachmentCount: loadedTaskInputs.attachmentPaths.length,
    });
    // 引用: the referenced conversations this message carries (resolved and
    // read-checked by the run route) ride in the run context, as on classic.
    const runContextPrompt = withConversationReferences(
      renderRunContextPrompt(context, project?.metadata),
      typeof meta.conversationReferencesPrompt === 'string' ? meta.conversationReferencesPrompt : '',
    );
    const runtimeToolPrompt = deps.createAgentRuntimeToolPrompt(
      deps.daemonUrl,
      projectRoot && projectId ? { token: 'available' } : null,
    );
    const researchCommandContract = resolveResearchCommandContract(research, userPrompt);
    const formAnswerMatch = FORM_ANSWERS_HEADER_RE.exec(
      typeof currentPrompt === 'string' ? currentPrompt : '',
    );
    const formId = formAnswerMatch
      ? ((formAnswerMatch[1] || 'form').trim().replace(/[^\w.-]/g, '') || 'form').toLowerCase()
      : null;
    const formOverride = formId
      ? formId === 'discovery' || formId === 'task-type'
        ? `The <user_first_prompt> contains submitted answers for the ${formId} form. Apply them to the active OD Next plan. Do not re-emit that answered form or repeat fields it already answered.`
        : `The <user_first_prompt> contains submitted answers for the ${formId} form. Treat them as the active user turn and do not replay the answered form.`
      : '';
    const titleGenerationRecord = record(titleGeneration);
    const titleGenerationDirective = titleGenerationRecord?.enabled === true
      ? [
          'Internal title task:',
          'Before answering the user request, emit exactly one short title marker:',
          '<od-title>Title Here</od-title>',
          'Rules: 2-6 words, preserve the user request language, no quotes, no markdown, no punctuation unless necessary.',
          'Do not mention this title task to the user. Continue with the normal answer after the title marker.',
        ].join('\n')
      : '';
    // The Bundle is a tree, so the recipe head, the frozen Skill roster, the
    // Skill bodies, and the attachment identities are four separate slots
    // instead of one '---'-joined blob.
    if (!odNextBundleHead || !odNextRecipeIdentity) {
      throw new TypeError(
        'OD Next request Bundle requires a verified strategy recipe; refusing to compose an untyped payload.',
      );
    }
    const result = composeChatAgentTextPayload({
      formOverride,
      daemonSystemPrompt: '',
      runtimeToolPrompt,
      researchCommandContract,
      runContextPrompt,
      // External MCP servers were removed; the slot stays, always empty.
      connectedExternalMcpReference: '',
      browserUnavailableGuard: renderBrowserUseUnavailablePrompt(browserUse),
      titleGenerationDirective,
      clientSystemPrompt: [
        renderChatTurnHostProtocolInstructions(
          stringValue(meta.doneKey) ?? '',
          'od_next_request',
          // Same run locale the Bundle's own system prompt was composed with
          // (OPEND-2765): the follow-up suggestions are user-visible prose and
          // must not fall back to English on a localized run.
          stringValue(locale),
        ).text,
        typeof systemPrompt === 'string' ? systemPrompt : '',
      ].filter(Boolean).join('\n\n---\n\n'),
      cwdReference: '',
      linkedDirectoryReferences: '',
      echoGuard: OD_NEXT_BUNDLE_ECHO_GUARD_V2,
      requestOrStageText: userFirstPrompt,
      projectAttachmentReferences: '',
      commentAttachmentReferences: '',
      imageReferences: '',
      odNextRequestBundle: {
        head: odNextBundleHead,
        recipeIdentity: odNextRecipeIdentity,
        runtimeFacts: odNextRuntimeFacts ?? '',
        taskType: loadedTaskInputs.taskType,
        attachments: loadedTaskInputs.attachmentFactsText,
        taskConfiguration: loadedTaskInputs.taskConfigText,
        stableContext: odNextStableContextPrompt ?? '',
        priorTranscript: typeof priorTranscript === 'string' ? priorTranscript : '',
        frozenSkillPackage: renderFrozenSkillRosterContext(frozenSkillPackage),
        requestInputFacts: loadedTaskInputs.workspaceInputFactsText,
        userSelectedSkills: resolveFrozenSkillBundleBodies(frozenSkillPackage),
      },
      strategyInputStage: 'request',
    });
    return { text: result.composedPrompt };
  };
}
