import { describe, expect, it } from 'vitest';
import {
  agentModelIsSelectable,
  defaultAgentModelId,
  effectiveAgentModelChoice,
  effectiveAgentModelId,
  normalizeAgentModelChoice,
} from '../../src/components/agentModelSelection';
import type { AgentInfo } from '../../src/types';

// A closed catalog: the adapter says its CLI accepts only these ids.
const catalogAgent: AgentInfo = {
  id: 'amp',
  name: 'Amp',
  bin: 'amp',
  available: true,
  version: '1.0.0',
  supportsCustomModel: false,
  models: [
    { id: 'stable', label: 'Stable', enabled: true, default: true },
    { id: 'retired', label: 'Retired', enabled: false },
  ],
};

// An open list: the same rows, but the user may type any model id.
const openListAgent: AgentInfo = {
  ...catalogAgent,
  id: 'codex',
  name: 'Codex',
  bin: 'codex',
  supportsCustomModel: undefined,
};

const customAgent: AgentInfo = {
  id: 'claude',
  name: 'Claude',
  bin: 'claude',
  available: true,
  version: '1.0.0',
  models: [],
};

describe('agent model selection', () => {
  it('normalizes a disabled saved model to the first live model', () => {
    expect(
      normalizeAgentModelChoice(catalogAgent, {
        model: 'retired',
        reasoning: 'medium',
      }),
    ).toEqual({ model: 'stable', reasoning: 'medium' });
  });

  it('uses the same normalized model for execution', () => {
    expect(
      effectiveAgentModelChoice(catalogAgent, {
        model: 'retired',
        reasoning: 'medium',
      }),
    ).toEqual({ model: 'stable', reasoning: 'medium' });
    expect(effectiveAgentModelId(catalogAgent, { model: 'default' })).toBe('stable');
  });

  it('does not choose a disabled default', () => {
    const allDisabled: AgentInfo = {
      ...catalogAgent,
      models: [
        { id: 'one', label: 'One', enabled: false },
        { id: 'two', label: 'Two', enabled: false, default: true },
      ],
    };
    expect(defaultAgentModelId(allDisabled)).toBeNull();
    expect(effectiveAgentModelChoice(allDisabled, undefined)).toBeUndefined();
  });

  it('offers only selectable catalog rows and the default sentinel', () => {
    expect(agentModelIsSelectable(catalogAgent, 'stable')).toBe(true);
    expect(agentModelIsSelectable(catalogAgent, 'retired')).toBe(false);
    expect(agentModelIsSelectable(catalogAgent, 'missing')).toBe(false);
    expect(agentModelIsSelectable(catalogAgent, 'default')).toBe(true);
    expect(agentModelIsSelectable(catalogAgent, '')).toBe(false);
  });

  it('keeps custom choices when the agent has no catalog', () => {
    expect(agentModelIsSelectable(customAgent, 'custom-model')).toBe(true);
    expect(
      effectiveAgentModelChoice(customAgent, {
        model: 'custom-model',
        reasoning: 'high',
      }),
    ).toEqual({ model: 'custom-model', reasoning: 'high' });
  });

  it('keeps a saved model that an open-list agent does not declare', () => {
    // Only a closed catalog may replace what the user saved; for every other
    // agent the declared list is a suggestion and a custom id is sent as-is.
    for (const model of ['custom-codex-model', 'retired']) {
      expect(normalizeAgentModelChoice(openListAgent, { model, reasoning: 'high' })).toBeNull();
      expect(effectiveAgentModelChoice(openListAgent, { model, reasoning: 'high' })).toEqual({
        model,
        reasoning: 'high',
      });
      expect(effectiveAgentModelId(openListAgent, { model })).toBe(model);
      expect(agentModelIsSelectable(openListAgent, model)).toBe(true);
    }
    expect(effectiveAgentModelId(openListAgent, { model: 'default' })).toBe('stable');
  });

  it('never offers a model that normalization would coerce away', () => {
    for (const id of ['stable', 'retired', 'missing']) {
      const coerced = normalizeAgentModelChoice(catalogAgent, { model: id }) !== null;
      if (coerced) expect(agentModelIsSelectable(catalogAgent, id)).toBe(false);
    }
  });
});
