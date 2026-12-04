// @vitest-environment node

// F13e E1 — a successful run records exactly one `run` version whose title,
// pages, prompt, and bytes match the run; an agent's intermediate writes
// through the run's tool token never become `edit` versions; the CLI lists
// the same versions the HTTP API does.

import { describe, expect, test } from 'vitest';

import {
  configureFakeCodex,
  createHistoryProject,
  readDetail,
  readRaw,
  readVersionRaw,
  runOd,
  runPrompt,
  runVersions,
  waitForHistory,
} from '@/vitest/history';
import { createSmokeSuite } from '@/vitest/suite';

/** The edit fixture rewrites `real-daemon-smoke.html`; seed it so the run is an edit of an existing page. */
async function seedSmokePage(webUrl: string, projectId: string): Promise<void> {
  const response = await fetch(new URL(`/api/projects/${projectId}/files`, webUrl), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'real-daemon-smoke.html', content: '<!doctype html><h1>Real Daemon Smoke</h1>' }),
  });
  if (!response.ok) throw new Error(`seed failed: ${response.status}`);
}

describe('project history: run creates version (E1)', () => {
  test('one run → one version; tool-token edits fold into the next run; CLI mirrors the API', async () => {
    const suite = await createSmokeSuite('history-run-creates-version');
    await suite.with.toolsDev(async ({ webUrl }) => {
      await configureFakeCodex(suite, webUrl);
      const project = await createHistoryProject(webUrl);

      const first = await runPrompt(webUrl, project, 'Generate the deterministic artifact from the plan document');
      expect(first.run.status).toBe('succeeded');
      expect((first.run as { versionId?: string }).versionId).toMatch(/^[0-9a-f]{40}$/u);

      const history = await waitForHistory(webUrl, project.projectId, (h) => runVersions(h).length === 1);
      expect(history.available).toBe(true);
      const runs = runVersions(history);
      expect(runs).toHaveLength(1);
      const v1 = runs[0]!;
      expect(v1.versionId).toBe((first.run as { versionId?: string }).versionId);
      expect(v1.run?.runId).toBe(first.runId);
      expect(v1.run?.messageId).toBe(first.assistantMessageId);
      expect(v1.files.pages).toContain('index.html');
      expect(v1.isCurrent).toBe(true);
      expect(history.versions.filter((v) => v.kind === 'edit')).toEqual([]);

      const detail = await readDetail(webUrl, project.projectId, v1.versionId);
      expect(detail.prompt).toBe('Generate the deterministic artifact from the plan document');
      expect(detail.version.title).toBe('Generate the deterministic artifact from the plan document');
      expect(detail.files.some((f) => f.path === 'index.html' && f.status === 'added')).toBe(true);
      const atVersion = await readVersionRaw(webUrl, project.projectId, v1.versionId, 'index.html');
      const current = await readRaw(webUrl, project.projectId, 'index.html');
      expect(atVersion).toBe(current);

      // The follow-up run writes through POST /files mid-run (the agent's own
      // HTTP write, not the browser): no `edit`/`chore` version appears, the
      // run's terminal version carries the bytes.
      await seedSmokePage(webUrl, project.projectId);
      const second = await runPrompt(webUrl, project, 'Edit the existing deterministic smoke artifact');
      expect(second.run.status).toBe('succeeded');
      const after = await waitForHistory(webUrl, project.projectId, (h) => runVersions(h).length === 2);
      expect(runVersions(after)).toHaveLength(2);
      expect(after.versions.filter((v) => v.kind === 'edit')).toEqual([]);
      expect(after.versions[0]!.run?.runId).toBe(second.runId);
      expect(after.versions[0]!.files.pages).toContain('real-daemon-smoke.html');
      expect(await readRaw(webUrl, project.projectId, 'real-daemon-smoke.html')).toContain('Real Daemon Smoke Edited');
      expect(await readVersionRaw(webUrl, project.projectId, v1.versionId, 'index.html')).toBe(atVersion);

      const cli = await runOd(suite, webUrl, ['project', 'history', project.projectId, '--json']);
      expect(cli.code).toBe(0);
      const cliBody = JSON.parse(cli.stdout) as { versions: Array<{ versionId: string }> };
      expect(cliBody.versions.map((v) => v.versionId)).toEqual(after.versions.map((v) => v.versionId));
      const human = await runOd(suite, webUrl, ['project', 'history', project.projectId]);
      expect(human.code).toBe(0);
      expect(human.stdout).not.toMatch(/[0-9a-f]{40}/u);
      expect(human.stdout).not.toMatch(/\b(?:sha|commit|branch|HEAD|revert|checkout)\b/iu);
    });
  }, 240_000);
});
