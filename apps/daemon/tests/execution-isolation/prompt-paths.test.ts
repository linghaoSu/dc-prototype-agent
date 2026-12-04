import { describe, expect, it } from 'vitest';
import { rewritePromptHostPaths } from '../../src/services/execution-isolation/prompt-paths.js';

describe('rewritePromptHostPaths', () => {
  const cwd = '/app/.od/users/79/clones/p1';
  const skill = '/app/plugins/_official/examples/web-prototype';

  it('replaces the project cwd and skill root with subject paths', () => {
    const prompt = [
      `The Design Files panel is backed by your current working directory: \`${cwd}\`.`,
      `> **Skill root (absolute fallback):** \`${skill}\``,
      `> back to the absolute path: \`${skill}/references/layouts.md\`.`,
    ].join('\n');
    const out = rewritePromptHostPaths(prompt, [[cwd, '/workspace/p1'], [skill, '/workspace/p1/.od-skills/web-prototype']]);
    expect(out).toContain('working directory: `/workspace/p1`');
    expect(out).toContain('`/workspace/p1/.od-skills/web-prototype`');
    expect(out).toContain('`/workspace/p1/.od-skills/web-prototype/references/layouts.md`');
    expect(out).not.toContain('/app/');
  });

  it('prefers the longest host root and never re-rewrites produced subject paths', () => {
    const out = rewritePromptHostPaths(`${cwd}/.od-skills/x and ${cwd}`, [[cwd, '/workspace/p1'], [`${cwd}/.od-skills/x`, '/staged/x']]);
    expect(out).toBe('/staged/x and /workspace/p1');
  });

  it('leaves the prompt byte-identical when nothing maps', () => {
    const prompt = `cwd ${cwd}`;
    expect(rewritePromptHostPaths(prompt, [])).toBe(prompt);
    expect(rewritePromptHostPaths(prompt, [[cwd, cwd]])).toBe(prompt);
  });
});
