// #24b step 3 — a prompt block that cannot be composed never fails the head
// silently: `report()` puts a `prompt_compose_degraded` diagnostic on the run.
// This drives `composeDaemonSystemPrompt` for a project-less run through fakes
// with the app-config read broken (its data dir is a file), and asserts the
// head is still returned and the degraded block is named on the run. Without
// a run (the OD Next bundle service composes before the task's run exists) the
// same failure only logs.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../../src/db.js';
import type { ChatRun } from '../../src/runtimes/chat-run-records.js';
import { createChatRunPromptComposer, type ChatRunPromptDeps } from '../../src/runtimes/chat-run-prompt.js';

let tempDir: string;
let db: ReturnType<typeof openDatabase>;
beforeAll(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'od-chat-run-prompt-'));
  db = openDatabase(tempDir, { dataDir: tempDir });
});
afterAll(async () => {
  db.close();
  await rm(tempDir, { recursive: true, force: true });
});

function makeDeps(brokenDataDir: string, diagnostics: Array<Record<string, unknown>>): ChatRunPromptDeps {
  const unreachable = (name: string) => () => { throw new Error(`${name} must not be called for a project-less run`); };
  return {
    db,
    runtimeDataDir: brokenDataDir,
    projectsDir: path.join(tempDir, 'projects'),
    projectRoot: tempDir,
    designSystemsDir: path.join(tempDir, 'design-systems'),
    craftDir: path.join(tempDir, 'craft'),
    bundledPluginsDir: path.join(tempDir, 'plugins'),
    critiqueCfg: { enabled: false } as ChatRunPromptDeps['critiqueCfg'],
    multiUser: false,
    memoryDataDirForRunActor: () => null,
    ensureUserDesignSystemWorkspaceProject: unreachable('ensureUserDesignSystemWorkspaceProject') as never,
    isProjectUsableDesignSystem: () => false,
    listAllDesignSystems: (async () => []) as never,
    listAllSkillLikeEntries: (async () => []) as never,
    readAvailableDesignSystem: (async () => null) as never,
    readDesignSystemWorkspaceTextFile: (async () => null) as never,
    mediaCredentialsForRun: unreachable('mediaCredentialsForRun') as never,
    isolationPreflightReport: () => null,
    getLocalPluginBySource: async () => null,
    runActorMembershipReader: () => async () => [],
    verifiedRunStagedCatalogScope: async () => null,
    runDesignSystemCatalog: async () => ({
      workspaceId: null, memberId: null, listOptions: {}, resourceBinding: () => null, visible: () => true, userRootFor: () => tempDir,
    }),
    emitRunDiagnostic: (_run, data) => { diagnostics.push(data); },
    gitlabReadPromptFor: async () => null,
  };
}

const run = { id: 'run-1', projectId: null, conversationId: null, assistantMessageId: null, agentId: 'claude', status: 'running', createdAt: 0, updatedAt: 0, events: [], clients: new Set() } as unknown as ChatRun;

describe('chat run prompt: a block that cannot be composed is reported (#24b step 3)', () => {
  it('an unreadable app-config degrades the head and names the block on the run', async () => {
    const brokenDataDir = path.join(tempDir, 'not-a-dir');
    await writeFile(brokenDataDir, 'x');
    const diagnostics: Array<Record<string, unknown>> = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const composer = createChatRunPromptComposer(makeDeps(brokenDataDir, diagnostics));
      const result = await composer.composeDaemonSystemPrompt({ agentId: 'claude', streamFormat: 'json', run, actor: null, runId: run.id });
      expect(result.prompt.length).toBeGreaterThan(0);
      expect(result.designSystemSelection.id).toBeNull();
      const degraded = diagnostics.filter((d) => d.type === 'prompt_compose_degraded');
      expect(degraded.map((d) => d.block)).toContain('app_config');
      for (const d of degraded) expect(typeof d.message).toBe('string');
    } finally {
      warn.mockRestore();
    }
  });

  it('composed ahead of the run (no run given), the same failure only logs', async () => {
    const brokenDataDir = path.join(tempDir, 'not-a-dir-2');
    await writeFile(brokenDataDir, 'x');
    const diagnostics: Array<Record<string, unknown>> = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const composer = createChatRunPromptComposer(makeDeps(brokenDataDir, diagnostics));
      const result = await composer.composeDaemonSystemPrompt({ agentId: 'claude', streamFormat: 'json' });
      expect(result.prompt.length).toBeGreaterThan(0);
      expect(diagnostics).toEqual([]);
      expect(warn.mock.calls.some(([line]) => String(line).includes('[prompt-compose] app_config unavailable'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
