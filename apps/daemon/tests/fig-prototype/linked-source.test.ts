import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, vi } from 'vitest';
import { readLinkedDocument } from '../../src/services/fig-prototype/linked-source.js';

it('restricts local FIG generation to an explicitly paired project, origin and Feishu binding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-linked-'));
  try {
    const file = join(dir, 'session');
    const origin = 'https://loom.example.test';
    writeFileSync(
      file,
      JSON.stringify({ schemaVersion: 1, daemonOrigin: origin, cookieValue: 'x'.repeat(43) }),
      { mode: 0o600 },
    );
    const env = {
      OD_FIG_SESSION_FILE: file,
      OD_FIG_LOCAL_PROJECT: 'local',
      OD_FIG_REMOTE_PROJECT: 'remote',
      OD_FIG_REMOTE_ORIGIN: origin,
    };
    const binding = { docToken: 'doc_1', nodeToken: 'node_1' };
    const fetchDoc = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(url).toBe(origin + '/api/projects/remote/requirements/models/feishu/doc');
      expect(init?.method).toBe('GET');
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).has('cookie')).toBe(true);
      return Response.json({ feishu: binding, doc: binding, sections: [], markdown: '## 模型服务列表' });
    });
    await expect(readLinkedDocument('other', 'models', binding, env, fetchDoc)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      readLinkedDocument(
        'local',
        'models',
        binding,
        { ...env, OD_FIG_REMOTE_ORIGIN: 'https://other.example.test' },
        fetchDoc,
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(fetchDoc).not.toHaveBeenCalled();
    await expect(
      readLinkedDocument('local', 'models', { ...binding, docToken: 'different' }, env, fetchDoc),
    ).rejects.toMatchObject({ status: 409 });
    await expect(readLinkedDocument('local', 'models', binding, env, fetchDoc)).resolves.toMatchObject({markdown:'## 模型服务列表'});
    await expect(
      readLinkedDocument('local', 'models', binding, env, async () => new Response(null, { status: 403 })),
    ).rejects.toMatchObject({ status: 403 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
