import { describe, expect, it } from 'vitest';

import { parseRunPreferences, resolveRunPreferences, type RunPreferenceLayerInput } from '../src/api/run-preferences.js';

const layers = (entries: Array<[RunPreferenceLayerInput['layer'], RunPreferenceLayerInput['preferences']]>): RunPreferenceLayerInput[] =>
  entries.map(([layer, preferences]) => ({ layer, preferences }));

describe('resolveRunPreferences', () => {
  it('overrides field by field: explicit > project > workspace > personal > system', () => {
    const result = resolveRunPreferences(layers([
      ['explicit', { agents: { codex: { reasoningEffort: 'low' } } }],
      ['project', { agents: { codex: { model: 'gpt-5.2' } } }],
      ['workspace', { runner: 'codex', agents: { codex: { model: 'gpt-5.1', reasoningEffort: 'high' } } }],
      ['personal', { runner: 'claude' }],
      ['system', { runner: 'opencode', agents: { codex: { reasoningEffort: 'medium' } } }],
    ]));
    expect(result.agent).toBe('codex');
    expect(result.runner).toEqual({ value: 'codex', source: 'workspace' });
    expect(result.model).toEqual({ value: 'gpt-5.2', source: 'project' });
    expect(result.reasoningEffort).toEqual({ value: 'low', source: 'explicit' });
  });

  it('a cleared project value inherits the next layer', () => {
    const result = resolveRunPreferences(layers([
      ['project', { agents: { codex: {} } }],
      ['workspace', null],
      ['system', { runner: 'codex', agents: { codex: { reasoningEffort: 'medium' } } }],
    ]));
    expect(result.reasoningEffort).toEqual({ value: 'medium', source: 'system' });
    expect(result.model).toEqual({ value: null, source: 'default' });
  });

  it('model / reasoning resolve for the explicit runner, not the layer runner', () => {
    const result = resolveRunPreferences(layers([
      ['project', { runner: 'codex', agents: { codex: { model: 'gpt-5.2' }, claude: { model: 'opus' } } }],
    ]), { agentOverride: 'claude' });
    expect(result.agent).toBe('claude');
    expect(result.model).toEqual({ value: 'opus', source: 'project' });
  });

  it('a provider route ignores the model but keeps reasoning', () => {
    const result = resolveRunPreferences(layers([
      ['project', { runner: 'codex', agents: { codex: { model: 'gpt-5.2', reasoningEffort: 'high' } } }],
    ]), { providerRouted: true });
    expect(result.model).toEqual({ value: null, source: 'provider-mapping' });
    expect(result.reasoningEffort).toEqual({ value: 'high', source: 'project' });
  });
});

describe('parseRunPreferences', () => {
  it('drops empty values and rejects malformed ones', () => {
    expect(parseRunPreferences({ runner: '', agents: { codex: { model: ' ', reasoningEffort: 'high' } } })).toEqual({ agents: { codex: { reasoningEffort: 'high' } } });
    expect(parseRunPreferences({ runner: 'Codex!' })).toBeNull();
    expect(parseRunPreferences({ agents: { codex: { model: 'a b' } } })).toBeNull();
    expect(parseRunPreferences({ agents: { codex: { model: 3 } } })).toBeNull();
    expect(parseRunPreferences([])).toBeNull();
  });
});
