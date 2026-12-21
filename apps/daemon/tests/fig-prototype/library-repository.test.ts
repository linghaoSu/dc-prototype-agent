import { expect, it, vi } from 'vitest';
import { libraryTarget, libraryRepository } from '../../src/services/fig-prototype/library-repository.js';
import { createGitLabApi } from '../../src/services/gitlab/gitlab-api.js';
import frames from '../../src/services/fig-prototype/dce6-frames.json' with { type: 'json' };
import { createHash } from 'node:crypto';

const base = 'https://gitlab.example.test';
const path = 'team/resources';
const env = {
  OD_FIG_LIBRARY_ORIGIN: base,
  OD_FIG_LIBRARY_PROJECT_ID: '42',
  OD_FIG_LIBRARY_PROJECT_PATH: path,
  OD_FIG_LIBRARY_REF: 'codex/style',
};
const target = libraryTarget(base, env)!;
const sha = (v: Buffer) => createHash('sha256').update(v).digest('hex');
const previous = Buffer.from('original');
const updated = Buffer.from('updated');
const init = { id: 'seed', revision: 'one', sha256: sha(previous), createdAt: 0 };
const next = { id: 'second', revision: 'two', sha256: sha(updated), createdAt: 1 };
const old = 'a'.repeat(40);
const published = 'b'.repeat(40);
const preview = Buffer.from('sample');
function example(
  opts: {
    role?: number;
    visibility?: string;
    wrongPath?: boolean;
    corrupt?: boolean;
    badReceipt?: boolean;
    stale?: boolean;
    newHead?: boolean;
  } = {},
) {
  const oldMetadata = Buffer.from(
    JSON.stringify({
      schema: 1,
      library: 'dce6',
      file: 'library.fig',
      sha256: init.sha256,
      bytes: previous.length,
      baseSha256: frames.librarySha256,
      sketchSha256: frames.sourceSha256,
      preview: { file: 'preview.json', sha256: sha(preview), bytes: preview.length },
    }),
  );
  let head = old;
  let checks = 0;
  const files: Record<string, Buffer> = {
    'manifest.json': oldMetadata,
    'library.fig': previous,
    'preview.json': preview,
  };
  const writes: {
    branch: string;
    actions: { file_path: string; encoding: string; action: string; last_commit_id: string }[];
  }[] = [];
  const fetchImpl: typeof fetch = vi.fn(async (input, options) => {
    const url = new URL(String(input));
    const route = decodeURIComponent(url.pathname);
    expect(url.origin).toEqual(base);
    expect(options?.redirect).toEqual('manual');
    if (route.endsWith('/projects/42'))
      return Response.json({
        id: 42,
        path_with_namespace: opts.wrongPath ? 'other' : path,
        web_url: target.url,
        visibility: opts.visibility ?? 'internal',
      });
    if (route.endsWith('/members/all/11')) return Response.json({ id: 11, access_level: opts.role ?? 40 });
    if (route.endsWith('/branches/codex/style')) {
      checks++;
      return Response.json({
        name: 'codex/style',
        commit: { id: opts.newHead && checks > 1 ? 'c'.repeat(40) : head },
      });
    }
    if (route.includes('/repository/files/')) {
      const name = route.split('/').at(-1)!;
      const bytes = files[name]!;
      return Response.json({
        last_commit_id: head,
        encoding: 'base64',
        content: bytes.toString('base64'),
        content_sha256: opts.corrupt || (opts.badReceipt && head === published) ? '0'.repeat(64) : sha(bytes),
      });
    }
    if (route.endsWith('/commits') && options?.method === 'POST') {
      if (opts.stale) return Response.json({ message: 'expired precondition' }, { status: 400 });
      const change = JSON.parse(String(options.body));
      writes.push(change);
      for (const item of change.actions)
        files[item.file_path.split('/')[1]] = Buffer.from(item.content, 'base64');
      head = published;
      return Response.json({ id: published }, { status: 201 });
    }
    return Response.json({}, { status: 404 });
  });
  const api = createGitLabApi({ gitlabUrl: () => base, fetchImpl });
  return { ...libraryRepository(api, target, 'test-lease', 11), writes, files };
}

it('pins the deployment target and refuses non-maintainers and public or moved repositories', async () => {
  expect(libraryTarget('https://other.example.test', env)).toBeUndefined();
  expect(libraryTarget(base, { ...env, OD_FIG_LIBRARY_PROJECT_PATH: 'team/../other' })).toBeUndefined();
  expect(libraryTarget(base, { ...env, OD_FIG_LIBRARY_REF: '../branch' })).toBeUndefined();
  for (const opts of [{ visibility: 'public' }, { wrongPath: true }, { role: 30 }]) {
    const repo = example(opts);
    await expect(repo.push(init, updated, next)).rejects.toMatchObject({ status: 403 });
    expect(repo.writes).toHaveLength(0);
  }
});

it('updates two checked files in one GitLab request, verifies the immutable receipt and recovers after losing a reply', async () => {
  const before = frames.previewSha256;
  try {
    frames.previewSha256 = sha(preview);
    const repo = example();
    expect(await repo.push(init, updated, next)).toBe(published);
    expect(repo.files['library.fig']).toEqual(updated);
    expect(repo.files['preview.json']).toEqual(preview);
    expect(JSON.parse(repo.files['manifest.json']!.toString())).toMatchObject({
      sha256: next.sha256,
      previousSha256: init.sha256,
    });
    expect(await repo.push(init, updated, next)).toBe(published);
    expect(repo.writes).toHaveLength(1);
    expect(repo.writes[0]!.branch).toBe(target.branch);
    expect(
      repo.writes[0]!.actions.map(({ action, last_commit_id, file_path, encoding }) => [
        action,
        last_commit_id,
        file_path,
        encoding,
      ]),
    ).toEqual([
      ['update', old, 'dce6/library.fig', 'base64'],
      ['update', old, 'dce6/manifest.json', 'base64'],
    ]);
    for (const opts of [{ corrupt: true }, { newHead: true }, { stale: true }, { badReceipt: true }]) {
      const blocked = example(opts);
      await expect(blocked.push(init, updated, next)).rejects.toMatchObject({ status: 409 });
      expect(blocked.writes.length).toBe('badReceipt' in opts ? 1 : 0);
    }
  } finally {
    frames.previewSha256 = before;
  }
});
