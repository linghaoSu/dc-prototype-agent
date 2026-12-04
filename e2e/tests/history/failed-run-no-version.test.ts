// @vitest-environment node

// F13e E2 — failed and canceled runs never record a version.

import { describe, expect, test } from 'vitest';

import { configureFakeCodex, createHistoryProject, readHistory, runPrompt, runVersions } from '@/vitest/history';
import { cancelRun, startRun, waitForRunTerminal } from '@/vitest/runs';
import { saveMessage } from '@/vitest/messages';
import { createSmokeSuite } from '@/vitest/suite';

describe('project history: failed run records nothing (E2)', () => {
  test('intentional failure and a canceled run leave the history unchanged', async () => {
    const suite = await createSmokeSuite('history-failed-run-no-version');
    await suite.with.toolsDev(async ({ webUrl }) => {
      await configureFakeCodex(suite, webUrl);
      const project = await createHistoryProject(webUrl);
      const ok = await runPrompt(webUrl, project, 'Generate the deterministic artifact from the plan document');
      expect(ok.run.status).toBe('succeeded');
      const baseline = await readHistory(webUrl, project.projectId);
      expect(runVersions(baseline)).toHaveLength(1);

      const failed = await runPrompt(webUrl, project, 'Return an intentional daemon smoke failure');
      expect(failed.run.status).toBe('failed');
      expect((failed.run as { versionId?: string }).versionId).toBeUndefined();

      const startedAt = Date.now();
      const assistantMessageId = `assistant-cancel-${startedAt}`;
      await saveMessage(webUrl, project.projectId, project.conversationId, { content: 'Create a delayed deterministic smoke artifact', createdAt: startedAt, id: `user-cancel-${startedAt}`, role: 'user' });
      await saveMessage(webUrl, project.projectId, project.conversationId, { agentId: 'codex', agentName: 'Codex', content: '', createdAt: startedAt, events: [], id: assistantMessageId, role: 'assistant', runStatus: 'running', startedAt });
      const { runId } = await startRun(webUrl, {
        agentId: 'codex', assistantMessageId, clientRequestId: `req-cancel-${startedAt}`, conversationId: project.conversationId,
        designSystemId: null, message: 'Create a delayed deterministic smoke artifact', model: 'default', projectId: project.projectId, reasoning: 'default', skillId: null,
      });
      await cancelRun(webUrl, runId);
      const canceled = await waitForRunTerminal(webUrl, runId, { timeoutMs: 30_000 });
      expect(['canceled', 'failed']).toContain(canceled.status);

      await new Promise((resolve) => setTimeout(resolve, 500));
      const after = await readHistory(webUrl, project.projectId);
      expect(after.versions.map((v) => v.versionId)).toEqual(baseline.versions.map((v) => v.versionId));
      expect(after.current).toBe(baseline.current);
    });
  }, 240_000);
});
