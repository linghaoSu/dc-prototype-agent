import { expect, it } from 'vitest';
import { claudeAgentDef } from '../../src/runtimes/defs/claude.js';
import { codexAgentDef } from '../../src/runtimes/defs/codex.js';

it('uses a fresh restricted planning turn for FIG', () => {
  const ctx = { figPlanner: true, disablePlugins: true };
  const codex = codexAgentDef.buildArgs('prompt', [], [], {}, ctx);
  expect(codex).toContain('read-only');
  expect(codex).not.toContain('danger-full-access');
  expect(codex).not.toContain('workspace-write');
  expect(codex).not.toContain('--add-dir');
  expect(codex).not.toContain('resume');
  const claude = claudeAgentDef.buildArgs('prompt', [], [], {}, ctx);
  expect(claude).not.toContain('bypassPermissions');
  expect(claude).toContain('dontAsk');
  expect(claude).toContain('--tools');
  expect(claude[claude.indexOf('--tools') + 1]).toBe('');
});
