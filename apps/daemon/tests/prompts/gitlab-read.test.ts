// #27 G2 §3.3 — the GitLab read capability is a host contract with one source
// (`@open-design/contracts` `prompts/gitlab-read.ts`). Every composer path that
// runs a CLI agent carries it when the daemon says it is available — classic,
// slim and OD Next — and the API/BYOK composer never does (no child can run
// `od`). On classic and slim the pre-resolved facts follow this turn's message,
// so they travel in the per-turn run context, never in the stable prompt whose
// hash decides whether a resumed turn re-sends the stable instructions; OD
// Next freezes both into the task's first bundle.

import { describe, expect, it } from 'vitest';
import {
  composeSystemPrompt as composeContracts,
  GITLAB_READ_DIRECTIVE_HEADING,
  GITLAB_READ_FACT_HEADING,
  OD_NEXT_PROMPT_STAGE_CONTRACT_V2,
  renderGitLabReadDirective,
  withGitLabReadFacts,
  type GitLabReadPromptContext,
  type OdNextStrategyRequestRecipeV2,
} from '@open-design/contracts';
import { hashStableInstructions } from '../../src/agent-session-resume.js';
import { composeSystemPrompt } from '../../src/prompts/system.js';
import { composeChatAgentTextPayload } from '../../src/runtimes/chat-prompt-inputs.js';

const recipe: OdNextStrategyRequestRecipeV2 = {
  recipe: 'od-next-plan-build-v2', strategyId: 'od-next-strategy', strategyVersion: '2.0.0', snapshotId: 'snapshot',
  packageHash: 'a'.repeat(64), taskProfileDigest: 'b'.repeat(64), taskProfileVersion: '2.0.0', taskType: 'prototype', executionProfile: 'filesystem',
  coreStrategy: '# Core\nPreserve task identity.', generalOrchestration: '# Orchestration\nPrepare a plan.', taskSkill: '# Prototype\nBuild the screen.',
  activeStages: OD_NEXT_PROMPT_STAGE_CONTRACT_V2.map((stage) => ({ name: stage.id, atoms: stage.atoms.map((name) => ({ name })) })),
};

const gitlabRead: GitLabReadPromptContext = {
  available: true,
  gitlabHost: 'gitlab.example.test',
  ownRepository: null,
  referencedRepositories: [
    { reference: 'https://gitlab.example.test/fe-engineering/infery-ui', state: 'readable', repository: 'fe-engineering/infery-ui', ref: 'main', sha: '1a2b3c4d5e6f'.padEnd(40, '0'), isOwnProject: false },
    { reference: '…-secret/app', state: 'unreadable' },
    { reference: 'infery', state: 'ambiguous', candidates: ['a/infery', 'b/infery'] },
  ],
};
const directive = renderGitLabReadDirective(gitlabRead)!;

const CLI_VARIANTS = ['classic', 'slim', 'od-next-daemon'] as const;
const API_VARIANTS = ['contracts', 'od-next-contracts'] as const;

function compose(variant: (typeof CLI_VARIANTS)[number] | (typeof API_VARIANTS)[number], input: Record<string, unknown>): string {
  if (variant === 'contracts') return composeContracts(input);
  if (variant === 'od-next-contracts') return composeContracts({ odNextStrategyRecipe: recipe, ...input });
  if (variant === 'od-next-daemon') return composeSystemPrompt({ odNextStrategyRecipe: recipe, ...input });
  return composeSystemPrompt({ promptCoreVariant: variant, ...input });
}

describe('GitLab read host contract (#27 G2)', () => {
  it.each(CLI_VARIANTS)('carries the one directive on %s; OD Next also freezes the three-state facts into its stable context', (variant) => {
    const prompt = compose(variant, { gitlabRead });
    expect(prompt).toContain(directive);
    expect(prompt.split(GITLAB_READ_DIRECTIVE_HEADING)).toHaveLength(2);
    if (variant === 'od-next-daemon') {
      expect(prompt.split(GITLAB_READ_FACT_HEADING)).toHaveLength(2);
      expect(prompt).toContain('fe-engineering/infery-ui — readable at main@1a2b3c4d5e6f');
      expect(prompt).toContain('<od-next-context kind="instruction" name="gitlab-read">');
      expect(prompt).toContain('<od-next-context kind="fact" name="gitlab-referenced-repositories">');
    } else {
      expect(prompt).not.toContain(GITLAB_READ_FACT_HEADING);
    }
  });

  it.each(['classic', 'slim'] as const)('on %s a change in this turn\'s GitLab facts leaves the stable prompt hash unchanged', (variant) => {
    const turns: GitLabReadPromptContext[] = [
      { ...gitlabRead, referencedRepositories: [] },
      gitlabRead,
      { ...gitlabRead, referencedRepositories: [{ reference: 'other/repo', state: 'unreadable' }] },
    ];
    const hashes = turns.map((context) => hashStableInstructions(compose(variant, { gitlabRead: context })));
    expect(new Set(hashes).size).toBe(1);
  });

  it('this turn\'s facts still reach the agent, in the per-turn run context of the turn payload', () => {
    const runContextPrompt = withGitLabReadFacts('## Run context\nworkspace items', gitlabRead);
    expect(runContextPrompt.startsWith('## Run context\nworkspace items\n\n')).toBe(true);
    const payload = composeChatAgentTextPayload({
      formOverride: '',
      // A resumed turn whose stable slice was not re-sent: the facts still arrive.
      daemonSystemPrompt: '',
      runtimeToolPrompt: '',
      researchCommandContract: '',
      runContextPrompt,
      connectedExternalMcpReference: '',
      browserUnavailableGuard: '',
      titleGenerationDirective: '',
      clientSystemPrompt: '',
      cwdReference: '',
      linkedDirectoryReferences: '',
      echoGuard: '',
      requestOrStageText: '参考 infery-ui 做一版原型',
      projectAttachmentReferences: '',
      commentAttachmentReferences: '',
      imageReferences: '',
    });
    expect(payload.composedPrompt.split(GITLAB_READ_FACT_HEADING)).toHaveLength(2);
    expect(payload.composedPrompt).toContain('fe-engineering/infery-ui — readable at main@1a2b3c4d5e6f');
    expect(payload.composedPrompt).toContain('cannot be read with your GitLab account');
    expect(payload.composedPrompt).toContain('ambiguous: a/infery, b/infery');
    expect(withGitLabReadFacts('ctx', { ...gitlabRead, referencedRepositories: [] })).toBe('ctx');
    expect(withGitLabReadFacts('ctx', null)).toBe('ctx');
  });

  it('tells the agent to read a repository only when the user referenced it, and not to copy its implementation', () => {
    expect(directive).toContain('Read a repository only when the user explicitly referenced it');
    expect(directive).toContain('do not copy implementation details — the design follows the requirements');
  });

  it.each(API_VARIANTS)('the API/BYOK composer never renders it on %s, even when handed a context', (variant) => {
    const prompt = compose(variant, { gitlabRead });
    expect(prompt).not.toContain(GITLAB_READ_DIRECTIVE_HEADING);
    expect(prompt).not.toContain(GITLAB_READ_FACT_HEADING);
    expect(prompt).not.toContain('gitlab clone-ro');
  });

  it.each(CLI_VARIANTS)('says nothing about GitLab on %s when unavailable (off, no GitLab identity, API mode)', (variant) => {
    for (const input of [{}, { gitlabRead: null }, { gitlabRead: { ...gitlabRead, available: false } }]) {
      const prompt = compose(variant, input);
      expect(prompt).not.toContain(GITLAB_READ_DIRECTIVE_HEADING);
      expect(prompt).not.toContain(GITLAB_READ_FACT_HEADING);
      expect(prompt).not.toContain('od gitlab');
    }
  });

  it.each(CLI_VARIANTS)('renders the capability without facts when the message named no repository on %s', (variant) => {
    const prompt = compose(variant, { gitlabRead: { ...gitlabRead, referencedRepositories: [] } });
    expect(prompt).toContain(directive);
    expect(prompt).not.toContain(GITLAB_READ_FACT_HEADING);
  });
});
