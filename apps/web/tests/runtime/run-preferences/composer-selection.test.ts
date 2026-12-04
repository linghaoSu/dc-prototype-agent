// S13 follow-up: the web composer used to send runner / model / reasoning on
// every run, so project and workspace run preferences never reached a web
// run. Until the user changes the composer's pick, the run leaves those
// fields to the daemon's effective chain and the picker shows the effective
// value with its source; a manual pick is sent explicitly as this run's
// override.
import type { EffectiveRunPreferencesResponse } from '@open-design/contracts';
import { describe, expect, it } from 'vitest';

import { DEFAULT_CONFIG } from '../../../src/state/config';
import { composerRunSelection, runRequestSelection } from '../../../src/runtime/run-preferences/composer-selection';

const config = { ...DEFAULT_CONFIG, mode: 'daemon' as const, agentId: 'claude', agentModels: { claude: { model: 'opus', reasoning: 'high' }, codex: { serviceTier: 'priority' } } };
const effective: EffectiveRunPreferencesResponse = {
  projectId: 'p1',
  workspaceId: 'g1',
  agent: 'codex',
  runner: { value: 'codex', source: 'project' },
  model: { value: 'gpt-5.4-team', source: 'workspace' },
  reasoningEffort: { value: 'medium', source: 'project' },
  providerRoute: null,
};

describe('composerRunSelection', () => {
  it('shows the effective runner / model with their sources until the user picks', () => {
    const { config: shown, source } = composerRunSelection(config, effective, null);
    expect(shown.agentId).toBe('codex');
    expect(shown.agentModels?.codex).toEqual({ serviceTier: 'priority', model: 'gpt-5.4-team', reasoning: 'medium' });
    expect(source).toEqual({ kind: 'effective', runner: 'project', model: 'workspace' });
  });

  it('a manual pick is this run\'s override', () => {
    const { config: shown, source } = composerRunSelection(config, effective, { agentId: 'claude', choice: { model: 'sonnet' } });
    expect(shown.agentId).toBe('claude');
    expect(shown.agentModels?.claude).toEqual({ model: 'sonnet' });
    expect(source).toEqual({ kind: 'override' });
  });

  it('falls back to the local config while the effective answer is unknown', () => {
    expect(composerRunSelection(config, null, null)).toEqual({ config, source: { kind: 'local' } });
    expect(composerRunSelection(config, { ...effective, agent: null }, null).source).toEqual({ kind: 'local' });
  });
});

describe('runRequestSelection', () => {
  it('without an override the request leaves runner, model and reasoning to the daemon', () => {
    expect(runRequestSelection(null)).toEqual({ agentId: undefined, model: null, reasoning: null });
  });

  it('an override is sent explicitly', () => {
    expect(runRequestSelection({ agentId: 'claude', choice: { model: 'sonnet', reasoning: 'low' } })).toEqual({ agentId: 'claude', model: 'sonnet', reasoning: 'low' });
    expect(runRequestSelection({ agentId: 'codex' })).toEqual({ agentId: 'codex', model: null, reasoning: null });
  });
});
