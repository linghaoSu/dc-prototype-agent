// @vitest-environment node

// F13e E4 — two browser-principal manual saves within the coalescing window
// are ONE `edit` version carrying the newer label, announced by
// `history-changed` on the project event stream.

import { describe, expect, test } from 'vitest';

import { createHistoryProject, readHistory, waitForHistory } from '@/vitest/history';
import { requestJson } from '@/vitest/http';
import { createSmokeSuite } from '@/vitest/suite';

describe('project history: manual edits coalesce (E4)', () => {
  test('two saves inside the window → one edit version with the newer label', async () => {
    const suite = await createSmokeSuite('history-edit-creates-version');
    await suite.with.toolsDev(async ({ webUrl }) => {
      const project = await createHistoryProject(webUrl);
      const events: Array<{ type?: string; versionId?: string; kind?: string }> = [];
      const controller = new AbortController();
      const streaming = (async () => {
        try {
          const response = await fetch(new URL(`/api/projects/${project.projectId}/events`, webUrl), { signal: controller.signal });
          const reader = response.body!.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let idx: number;
            while ((idx = buffer.indexOf('\n\n')) >= 0) {
              const chunk = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 2);
              const dataLine = chunk.split('\n').find((l) => l.startsWith('data:'));
              if (dataLine) { try { events.push(JSON.parse(dataLine.slice(5).trim())); } catch { /* ignore */ } }
            }
          }
        } catch { /* aborted */ }
      })();

      const save = (content: string, versionLabel: string) => requestJson<{ versionId?: string }>(webUrl, `/api/projects/${project.projectId}/files`, {
        body: { name: 'index.html', content, versionSource: 'manual', versionLabel },
      });
      const first = await save('<!doctype html><h1>one</h1>', 'First save');
      expect(first.versionId).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await save('<!doctype html><h1>two</h1>', 'Second save');

      const history = await waitForHistory(webUrl, project.projectId, (h) => h.versions.some((v) => v.kind === 'edit'), 15_000);
      const edits = history.versions.filter((v) => v.kind === 'edit');
      expect(edits).toHaveLength(1);
      expect(edits[0]!.title).toBe('Second save');
      expect(edits[0]!.files.pages).toEqual(['index.html']);
      // Wait past the window again: still one edit version.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const settled = await readHistory(webUrl, project.projectId);
      expect(settled.versions.filter((v) => v.kind === 'edit')).toHaveLength(1);
      const changed = events.filter((e) => e.type === 'history-changed');
      expect(changed.some((e) => e.versionId === edits[0]!.versionId && e.kind === 'edit')).toBe(true);
      controller.abort();
      await streaming;
    });
  }, 180_000);
});
