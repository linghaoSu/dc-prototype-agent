// F11c §4 G — the `--help` capability cache is keyed by (agent, credential-
// stripped configured env): two homes → two entries, a credential value change
// → the same entry, `agentCapabilitiesFor(agentId)` returns the latest, and the
// opencode permission bypass reads the composite key.

import { afterEach, describe, expect, it } from 'vitest';

import {
  agentCapabilities,
  agentCapabilitiesFor,
  capabilityCacheKey,
  forgetAgentCapabilities,
  rememberAgentCapabilities,
} from '../../src/runtimes/capabilities.js';

afterEach(() => {
  forgetAgentCapabilities('claude');
  forgetAgentCapabilities('opencode');
});

describe('capabilityCacheKey', () => {
  it('two CLAUDE_CONFIG_DIRs → two keys; credential value change → same key; key order irrelevant', () => {
    const a = capabilityCacheKey('claude', { CLAUDE_CONFIG_DIR: '/users/a/claude', ANTHROPIC_API_KEY: 'sk-a' });
    const a2 = capabilityCacheKey('claude', { ANTHROPIC_API_KEY: 'sk-rotated', CLAUDE_CONFIG_DIR: '/users/a/claude' });
    const b = capabilityCacheKey('claude', { CLAUDE_CONFIG_DIR: '/users/b/claude', ANTHROPIC_API_KEY: 'sk-b' });
    expect(a).toBe(a2);
    expect(a).not.toBe(b);
    expect(a).not.toContain('sk-a');
    expect(a.startsWith('claude:')).toBe(true);
    expect(capabilityCacheKey('claude')).toBe(capabilityCacheKey('claude', {}));
  });
});

describe('agentCapabilitiesFor', () => {
  it('two homes → two entries; exact lookup per env; bare lookup returns the latest', () => {
    rememberAgentCapabilities('claude', { flagA: true }, { CLAUDE_CONFIG_DIR: '/users/a/claude' });
    rememberAgentCapabilities('claude', { flagB: true }, { CLAUDE_CONFIG_DIR: '/users/b/claude' });
    expect([...agentCapabilities.keys()].filter((k) => k.startsWith('claude:'))).toHaveLength(2);
    expect(agentCapabilitiesFor('claude', { CLAUDE_CONFIG_DIR: '/users/a/claude' })).toEqual({ flagA: true });
    expect(agentCapabilitiesFor('claude', { CLAUDE_CONFIG_DIR: '/users/b/claude' })).toEqual({ flagB: true });
    expect(agentCapabilitiesFor('claude')).toEqual({ flagB: true });
    // An unknown env falls back to the latest entry for the agent.
    expect(agentCapabilitiesFor('claude', { CLAUDE_CONFIG_DIR: '/users/c/claude' })).toEqual({ flagB: true });
    expect(agentCapabilitiesFor('codex')).toBeUndefined();
  });

  it('a credential rotation hits the same entry', () => {
    rememberAgentCapabilities('claude', { flagA: true }, { CLAUDE_CONFIG_DIR: '/users/a/claude', ANTHROPIC_API_KEY: 'sk-1' });
    expect(agentCapabilitiesFor('claude', { CLAUDE_CONFIG_DIR: '/users/a/claude', ANTHROPIC_API_KEY: 'sk-2' })).toEqual({ flagA: true });
    expect([...agentCapabilities.keys()].filter((k) => k.startsWith('claude:'))).toHaveLength(1);
  });
});
