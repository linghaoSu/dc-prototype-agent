// #24b step 3 — `runtimes/chat-run-prompt.ts` owns the daemon side of prompt
// composition: the cache-stable head (`composeDaemonSystemPrompt`) and the
// per-run prelude that precedes it (intent signals, this turn's GitLab
// references). `startChatRun` and the OD Next bundle service only supply
// inputs. This pins the seam; the prompt content itself is covered by
// tests/prompts/*, the system-prompt matrix, the recipe and G2 suites.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
const serverSource = fs.readFileSync(path.join(SRC, 'server.ts'), 'utf8');
// #24b step 5.1: the per-turn call sits in `runtimes/chat-run-start.ts` now (`deps.chatRunPrompt`).
const starterSource = fs.readFileSync(path.join(SRC, 'runtimes', 'chat-run-start.ts'), 'utf8');
const moduleSource = fs.readFileSync(path.join(SRC, 'runtimes', 'chat-run-prompt.ts'), 'utf8');

describe('chat run prompt seam (#24b step 3)', () => {
  it('server.ts composes through the module and defines no composer of its own', () => {
    expect(serverSource).toContain('const chatRunPrompt = createChatRunPromptComposer({');
    expect(serverSource).toContain('const { composeDaemonSystemPrompt } = chatRunPrompt;');
    expect(starterSource).toContain('await deps.chatRunPrompt.composeChatRunPrompt({');
    expect(serverSource).not.toContain('composeChatRunPrompt({');
    expect(serverSource).not.toMatch(/const composeDaemonSystemPrompt = async/);
    expect(serverSource).not.toContain('detectDeckIntentSignal(');
    expect(starterSource).not.toContain('detectDeckIntentSignal(');
    expect(serverSource).not.toContain('gitlabReadPromptFor({\n          actor: run.actor');
    expect(moduleSource).not.toMatch(/@ts-nocheck/);
  });

  it('the three prompt paths keep one source: the module forks on the recipe between the legacy stack and the contracts OD Next composer', () => {
    // docs/prompt-composition.md — the fork is `composeSystemPrompt` (legacy,
    // apps/daemon/src/prompts) vs the contracts OD Next composer; BYOK is the
    // contracts mirror. The daemon must not grow a third composition of its own.
    expect(moduleSource).toMatch(/composeOdNextStrategyCorePromptV2\(odNextStrategyRecipe\)\s*:\s*composeSystemPrompt\(systemPromptInputs\)/);
    expect(moduleSource).toContain("from '../prompts/system.js'");
    expect(moduleSource).toContain('resolveOdNextDeckFrameworkMode(');
    for (const source of [serverSource, starterSource]) {
      expect(source).not.toContain('composeOdNextStrategyCorePromptV2(');
      expect(source).not.toContain('resolveOdNextDeckFrameworkMode(');
    }
  });

  it('the OD Next bundle service composes the head through the same function', () => {
    const start = serverSource.indexOf('const prepareOdNextInitialPromptBundle = createOdNextInitialPromptBundleService({');
    expect(start).toBeGreaterThan(-1);
    expect(serverSource.slice(start, start + 600)).toContain('composeDaemonSystemPrompt,');
  });
});
