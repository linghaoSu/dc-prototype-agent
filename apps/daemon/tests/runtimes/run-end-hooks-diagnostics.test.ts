// #24b step 1 — the run-end hooks never fail the run, and never fail silently
// either: each `catch` emits a `diagnostic` run event. These unit tests drive
// `createRunEndHooks` with fakes that break one dependency at a time and
// assert the diagnostic that must reach the run's event stream. The hooks'
// happy paths are covered by the real-run suites (project-spec/run-end-hooks,
// design-components/run-end-annotate, design-templates/templates-run,
// project-history/server-hook, chat-artifacts run-capture/run-cover).

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { snapshotProjectArtifacts } from '../../src/run-artifact-fs.js';
import type { ChatRun } from '../../src/runtimes/chat-run-records.js';
import { createRunEndHooks, type RunEndHookDeps } from '../../src/runtimes/run-end-hooks.js';

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeRun(overrides: Partial<ChatRun> = {}): ChatRun {
  return {
    id: 'run-1',
    projectId: 'proj-1',
    conversationId: 'conv-1',
    assistantMessageId: 'msg-1',
    agentId: 'claude',
    status: 'running',
    createdAt: 0,
    updatedAt: 0,
    events: [],
    clients: new Set(),
    ...overrides,
  } as ChatRun;
}

/** Deps where nothing is reachable; a test overrides the one thing it exercises. */
function makeDeps(run: ChatRun, overrides: Partial<RunEndHookDeps> = {}): { deps: RunEndHookDeps; diagnostics: Array<Record<string, unknown>> } {
  const diagnostics: Array<Record<string, unknown>> = [];
  const unreachable = (name: string) => () => { throw new Error(`${name} must not be called`); };
  const deps: RunEndHookDeps = {
    run,
    cwd: null,
    currentPrompt: 'make a page',
    message: null,
    streamFormat: 'json',
    designTemplate: null,
    projectRecord: { id: 'proj-1', metadata: {} },
    designSystemSelection: null,
    designSystemComponentCatalog: null,
    designTemplatePage: null,
    designTemplateResolution: null,
    designAuthority: null,
    strategyTaskAtStart: null,
    db: { prepare: () => { throw new Error('sqlite is closed'); } } as unknown as RunEndHookDeps['db'],
    projectsDir: '/nonexistent/projects',
    runs: {
      emit: (_run, _event, data) => { diagnostics.push(data); },
      isTerminal: (status) => status === 'succeeded' || status === 'failed' || status === 'canceled',
      persistState: () => undefined,
    },
    analytics: null,
    getAppVersion: () => 'test',
    runArtifactBaselines: { peek: () => undefined, take: () => undefined },
    strategyWriteEvidence: { finish: () => undefined },
    chatArtifacts: { blobs: {} as RunEndHookDeps['chatArtifacts']['blobs'] },
    desktopArtifactExporter: unreachable('desktopArtifactExporter') as unknown as RunEndHookDeps['desktopArtifactExporter'],
    emitProjectEvent: () => undefined,
    loadDesignTemplatePage: unreachable('loadDesignTemplatePage') as unknown as RunEndHookDeps['loadDesignTemplatePage'],
    projectSpecService: {
      revertUnmanagedWrites: unreachable('revertUnmanagedWrites') as never,
      refreshAfterRun: unreachable('refreshAfterRun') as never,
      mergeDraft: unreachable('mergeDraft') as never,
    },
    acquireDesignRuntimeSourceAuthority: unreachable('acquireDesignRuntimeSourceAuthority') as never,
    generationScope: () => null,
    projectHistory: {
      available: false,
      list: unreachable('projectHistory.list') as never,
      commitRun: unreachable('projectHistory.commitRun') as never,
    },
    projectFlowService: { status: unreachable('projectFlowService.status') as never },
    gitlabProjectRecord: () => null,
    gitlabOwnLine: { push: unreachable('gitlabOwnLine.push') as never },
    ...overrides,
  };
  return { deps, diagnostics };
}

async function projectWithOnePage(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'od-run-end-hooks-'));
  tempDirs.push(root);
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'index.html'), '<!doctype html><title>a</title>', 'utf8');
  return root;
}

describe('run-end hooks: every catch is a diagnostic (#24b step 1)', () => {
  it('a broken filesystem diff falls back to the tool-stream counts and says so', () => {
    const run = makeRun();
    const { deps, diagnostics } = makeDeps(run, {
      // A baseline whose `before` is not a snapshot makes diffRunArtifacts throw.
      runArtifactBaselines: { peek: () => undefined, take: () => ({ cwd: '/nowhere', before: null as never, contended: false }) },
    });
    const outcome = createRunEndHooks(deps).resolveRunArtifactOutcomeBeforeFinish(new Map());
    expect(outcome).toMatchObject({ filesWrittenSource: 'tool_stream', filesWrittenUnknown: true });
    expect(run.artifactOutcome).toBe(outcome);
    expect(diagnostics.map((d) => d.type)).toEqual(['artifact_diff_failed']);
    expect(typeof diagnostics[0]?.message).toBe('string');
  });

  it('a version commit whose bookkeeping fails still records the version and reports each failed step', async () => {
    const root = await projectWithOnePage();
    const run = makeRun();
    const { deps, diagnostics } = makeDeps(run, {
      cwd: root,
      runs: {
        emit: (_run, _event, data) => { diagnostics.push(data); },
        isTerminal: () => false,
        persistState: () => { throw new Error('disk full'); },
      },
      runArtifactBaselines: {
        peek: () => ({ cwd: root, before: new Map(), contended: false }),
        take: () => ({ cwd: root, before: new Map(), contended: false }),
      },
      projectHistory: {
        available: true,
        list: async () => { throw new Error('unused'); },
        commitRun: async (input) => {
          expect(input.paths).toEqual(['index.html']);
          // The prompt lookup hit the closed sqlite handle and fell back to the request text.
          expect(input.prompt).toBe('make a page');
          return { kind: 'committed', versionId: 'v-1' as never, filesChanged: 1, skipped: [] };
        },
      },
    });
    await createRunEndHooks(deps).commitRunVersionBeforeSuccess();
    expect(run.historyVersionId).toBe('v-1');
    expect(run.historyFilesChanged).toBe(1);
    expect(diagnostics.map((d) => d.type)).toEqual([
      'version_prompt_lookup_failed',
      'run_state_persist_failed',
      'history_message_stamp_failed',
    ]);
    expect(diagnostics[1]).toMatchObject({ versionId: 'v-1', message: 'disk full' });
    expect(diagnostics[2]).toMatchObject({ versionId: 'v-1', message: 'sqlite is closed' });
  });

  it('a thrown version commit is history_commit_failed with the error code, never a thrown hook', async () => {
    const root = await projectWithOnePage();
    const run = makeRun();
    const err = Object.assign(new Error('git exploded'), { code: 'GIT_FAILED' });
    const { deps, diagnostics } = makeDeps(run, {
      cwd: root,
      db: { prepare: () => ({ get: () => ({ content: 'from the conversation' }) }) } as unknown as RunEndHookDeps['db'],
      runArtifactBaselines: {
        peek: () => ({ cwd: root, before: new Map(), contended: false }),
        take: () => ({ cwd: root, before: new Map(), contended: false }),
      },
      projectHistory: { available: true, list: async () => { throw new Error('unused'); }, commitRun: async () => { throw err; } },
    });
    await expect(createRunEndHooks(deps).commitRunVersionBeforeSuccess()).resolves.toBeUndefined();
    expect(run.historyVersionId).toBeUndefined();
    expect(diagnostics).toEqual([{ type: 'history_commit_failed', code: 'GIT_FAILED', message: 'git exploded' }]);
  });

  it('a refused diagnostic emit (run already finalized) does not throw out of the hook', async () => {
    const run = makeRun({ status: 'succeeded' });
    const { deps } = makeDeps(run, {
      runs: { emit: () => { throw new Error('finalized'); }, isTerminal: () => true, persistState: () => undefined },
      projectSpecService: {
        revertUnmanagedWrites: async () => { throw new Error('spec service down'); },
        refreshAfterRun: async () => { throw new Error('spec service down'); },
        mergeDraft: async () => { throw new Error('unused'); },
      },
      runArtifactBaselines: {
        peek: () => undefined,
        take: () => ({ cwd: os.tmpdir(), before: new Map([['x', { size: 1, mtimeMs: 1 } as never]]), contended: false }),
      },
    });
    const hooks = createRunEndHooks(deps);
    // The baseline diff sees a deletion, so the guard reaches the service and its throw.
    hooks.resolveRunArtifactOutcomeBeforeFinish(snapshotProjectArtifacts(os.tmpdir()));
    await expect(hooks.refreshProjectSpecOutdatedAfterCommit()).resolves.toBeUndefined();
    await expect(hooks.guardProjectSpecWritesBeforeSuccess()).resolves.toBeUndefined();
  });
});
