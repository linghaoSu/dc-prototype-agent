// @vitest-environment node

// F13e E6 — across a tools-dev daemon, `.git` and the daemon-owned history
// dotfiles are invisible to the file listing, the raw reader, and uploads.

import { describe, expect, test } from 'vitest';

import { configureFakeCodex, createHistoryProject, runPrompt, runVersions, waitForHistory } from '@/vitest/history';
import { requestJson } from '@/vitest/http';
import { createSmokeSuite } from '@/vitest/suite';

describe('project history: hidden from files (E6)', () => {
  test('after a run has created the history, nothing of it leaks through the file APIs', async () => {
    const suite = await createSmokeSuite('history-hidden-from-files');
    await suite.with.toolsDev(async ({ webUrl }) => {
      await configureFakeCodex(suite, webUrl);
      const project = await createHistoryProject(webUrl);
      const run = await runPrompt(webUrl, project, 'Generate the deterministic artifact from the plan document');
      expect(run.run.status).toBe('succeeded');
      await waitForHistory(webUrl, project.projectId, (h) => runVersions(h).length === 1);

      const listing = await requestJson<{ files: Array<{ name: string }> } | Array<{ name: string }>>(webUrl, `/api/projects/${project.projectId}/files`);
      const names = (Array.isArray(listing) ? listing : listing.files).map((f) => f.name);
      expect(names).toContain('index.html');
      expect(names.some((n) => n === '.git' || n.startsWith('.git/') || n === '.gitattributes' || n === '.gitignore')).toBe(false);

      for (const path of ['.git/HEAD', '.git/config']) {
        const response = await fetch(new URL(`/api/projects/${project.projectId}/raw/${path}`, webUrl));
        expect([400, 404], path).toContain(response.status);
      }
      const write = await fetch(new URL(`/api/projects/${project.projectId}/files`, webUrl), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '.git/config', content: '[core]\n\thooksPath = /tmp/evil\n' }),
      });
      expect([400, 404]).toContain(write.status);
      // Leading-dot names are sanitized away by the file API, so the
      // daemon-owned dotfiles can never be overwritten through it.
      for (const name of ['.gitattributes', '.gitignore']) {
        const attempt = await fetch(new URL(`/api/projects/${project.projectId}/files`, webUrl), {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, content: '# nothing\n' }),
        });
        if (attempt.ok) {
          const saved = await attempt.json() as { file: { name: string } };
          expect(saved.file.name).not.toBe(name);
        }
      }
      const historyAfter = await requestJson<{ versions: Array<{ kind: string }> }>(webUrl, `/api/projects/${project.projectId}/history`);
      expect(historyAfter.versions.filter((v) => v.kind === 'run')).toHaveLength(1);
      const archive = await fetch(new URL(`/api/projects/${project.projectId}/archive`, webUrl));
      expect(archive.status).toBe(200);
      const zip = Buffer.from(await archive.arrayBuffer()).toString('latin1');
      expect(zip).toContain('index.html');
      expect(zip).not.toContain('.git/');
    });
  }, 180_000);
});
