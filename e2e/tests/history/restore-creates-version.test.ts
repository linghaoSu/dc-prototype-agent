// @vitest-environment node

// F13e E3 — restoring a page or the whole project is a forward version: the
// timeline gains a `revert`/`restore` entry that points back at its source,
// bytes match, the per-page store gains a `restore` entry, and the CLI
// refuses without --yes on a non-TTY.

import { describe, expect, test } from 'vitest';

import type { ProjectFileVersion } from '@open-design/contracts';

import {
  configureFakeCodex,
  createHistoryProject,
  readCompare,
  readHistory,
  readRaw,
  readVersionRaw,
  runOd,
  runPrompt,
  runVersions,
  waitForHistory,
} from '@/vitest/history';
import { requestJson } from '@/vitest/http';
import { createSmokeSuite } from '@/vitest/suite';

describe('project history: restore creates version (E3)', () => {
  test('page restore, whole-project restore, per-page store, and CLI confirmation', async () => {
    const suite = await createSmokeSuite('history-restore-creates-version');
    await suite.with.toolsDev(async ({ webUrl }) => {
      await configureFakeCodex(suite, webUrl);
      const project = await createHistoryProject(webUrl);
      const page = 'index.html';

      const first = await runPrompt(webUrl, project, 'Generate the deterministic artifact from the plan document');
      expect(first.run.status).toBe('succeeded');
      const historyAfterFirst = await waitForHistory(webUrl, project.projectId, (h) => runVersions(h).length === 1);
      const v1 = runVersions(historyAfterFirst)[0]!;
      const v1Bytes = await readVersionRaw(webUrl, project.projectId, v1.versionId, page);
      // A browser manual save is the second version (kind `edit`).
      await requestJson(webUrl, `/api/projects/${project.projectId}/files`, {
        body: { name: page, content: '<!doctype html><html><body><main><h1>Plan Generated Deck Edited</h1></main></body></html>', versionSource: 'manual', versionLabel: 'Tweak headline' },
      });
      const history = await waitForHistory(webUrl, project.projectId, (h) => h.versions.some((v) => v.kind === 'edit'), 15_000);
      const v2 = history.versions.find((v) => v.kind === 'edit')!;
      expect(await readRaw(webUrl, project.projectId, page)).toContain('Edited');

      // Page restore from v1.
      const restored = await requestJson<{ version: { kind: string; versionId: string; restoredFrom?: { versionId: string; path?: string } }; previousVersionId: string; restoredFiles: string[] }>(
        webUrl,
        `/api/projects/${project.projectId}/history/${v1.versionId}/restore`,
        { body: { path: page } },
      );
      expect(restored.version.kind).toBe('revert');
      expect(restored.version.restoredFrom).toEqual({ versionId: v1.versionId, path: page });
      expect(restored.previousVersionId).toBe(v2.versionId);
      expect(restored.restoredFiles).toContain(page);
      expect(await readRaw(webUrl, project.projectId, page)).toBe(v1Bytes);
      const afterPage = await readHistory(webUrl, project.projectId);
      expect(afterPage.versions[0]!.versionId).toBe(restored.version.versionId);
      expect(afterPage.versions.filter((v) => v.kind === 'run' || v.kind === 'edit' || v.kind === 'revert')).toHaveLength(3);

      // Legacy per-page store gained a `restore` entry.
      const legacy = await requestJson<{ versions: ProjectFileVersion[] }>(webUrl, `/api/projects/${project.projectId}/files/${page}/versions`);
      expect(legacy.versions.some((v) => v.source === 'restore')).toBe(true);

      // Whole-project restore back to v2 → compare(v2, working) is empty.
      const whole = await requestJson<{ version: { kind: string }; previousVersionId: string }>(
        webUrl,
        `/api/projects/${project.projectId}/history/${v2.versionId}/restore`,
        { body: {} },
      );
      expect(whole.version.kind).toBe('restore');
      expect(whole.previousVersionId).toBe(restored.version.versionId);
      const compare = await readCompare(webUrl, project.projectId, v2.versionId, 'working');
      expect(compare.files).toEqual([]);
      expect(await readRaw(webUrl, project.projectId, page)).toContain('Edited');

      // CLI: without --yes on a non-TTY → exit 2, nothing changes.
      const beforeCli = await readHistory(webUrl, project.projectId);
      const plan = await runOd(suite, webUrl, ['project', 'restore', project.projectId, v1.versionId]);
      expect(plan.code).toBe(2);
      expect(plan.stdout).toContain('--yes');
      const afterPlan = await readHistory(webUrl, project.projectId);
      expect(afterPlan.current).toBe(beforeCli.current);
      const confirmed = await runOd(suite, webUrl, ['project', 'restore', project.projectId, v1.versionId, '--yes', '--json']);
      expect(confirmed.code).toBe(0);
      const body = JSON.parse(confirmed.stdout) as { version: { kind: string }; previousVersionId: string };
      expect(body.version.kind).toBe('restore');
      expect(body.previousVersionId).toBe(beforeCli.current);
      expect(await readRaw(webUrl, project.projectId, page)).toBe(v1Bytes);
    });
  }, 240_000);
});
