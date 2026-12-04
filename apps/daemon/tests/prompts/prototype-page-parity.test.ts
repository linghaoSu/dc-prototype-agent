import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { composeSystemPrompt as composeByokSystemPrompt } from '@open-design/contracts';
import { composeSystemPrompt } from '../../src/prompts/system.js';

// Two prototype rules — page-per-file with plain relative hrefs (no hash
// routing) and script robustness (wait for the parsed document, tolerate a
// missing mount node) — must reach every path that composes a prototype
// prompt: legacy classic, legacy slim, API/BYOK, and the OD Next prototype
// task profile. See the host-contract table in docs/prompt-composition.md.

const prototypeMetadata = { kind: 'prototype' as const };

function odNextPrototypeProfile(): string {
  return readFileSync(
    fileURLToPath(
      new URL(
        '../../../../plugins/_official/scenarios/od-next-strategy/assets/task-profiles/prototype.md',
        import.meta.url,
      ),
    ),
    'utf8',
  );
}

const paths: Array<[string, () => string]> = [
  ['legacy classic', () => composeSystemPrompt({ metadata: prototypeMetadata, executionProfile: 'filesystem' })],
  [
    'legacy slim',
    () =>
      composeSystemPrompt({
        metadata: prototypeMetadata,
        executionProfile: 'filesystem',
        promptCoreVariant: 'slim',
      }),
  ],
  ['API/BYOK', () => composeByokSystemPrompt({ metadata: prototypeMetadata })],
  ['OD Next prototype profile', odNextPrototypeProfile],
];

describe('prototype page and script rules reach every prompt path', () => {
  for (const [name, compose] of paths) {
    it(`${name}: pages link with plain relative hrefs, not hash routes`, () => {
      const prompt = compose();
      expect(prompt).toMatch(/plain relative `?href`?s/);
      expect(prompt).toMatch(/hash route/);
      expect(prompt).toContain('index.html');
    });

    it(`${name}: flow controls declare their destination with data-od-nav`, () => {
      const prompt = compose();
      expect(prompt).toContain('data-od-nav=');
      expect(prompt).toMatch(/data-od-nav-kind="back"/);
      expect(prompt).toContain('data-od-nav-label');
    });

    it(`${name}: scripts wait for the parsed document and tolerate a missing node`, () => {
      const prompt = compose();
      expect(prompt).toContain('DOMContentLoaded');
      expect(prompt).toMatch(/missing element/);
    });
  }
});
