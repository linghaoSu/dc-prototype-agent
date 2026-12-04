import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { __resetGitLabCloneResolverForTests, installGitLabCloneResolver, listFiles, readProjectFile } from '../src/projects.js';

let root: string | undefined;
afterEach(async () => {
  __resetGitLabCloneResolverForTests();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

it.each(['managed', 'imported', 'gitlab'] as const)('classifies existing %s specifications from actual files without writing them or their sidecars', async mode => {
  root = await mkdtemp(path.join(process.env.OD_DATA_DIR!, 'spec-classification-'));
  const tree = path.join(root, mode === 'managed' ? 'project' : mode);
  await mkdir(path.join(tree, 'docs'), { recursive: true }); await mkdir(path.join(tree, 'notes'));
  const actor = { hubUserId: 'alice' }, metadata = mode === 'imported' ? { baseDir: tree }
    : mode === 'gitlab' ? { gitlab: { provider: 'gitlab', pathWithNamespace: 'team/editor' } } : null;
  if (mode === 'gitlab') installGitLabCloneResolver((id, requester) => {
    expect(id).toBe('project'); expect(requester).toEqual(actor); return tree;
  });
  const lateSnapshot = '<figure data-od-snapshot="editor" data-src="../pages/editor.html" data-state="editing" data-viewport="960x640"></figure>';
  const bodies = new Map([
    ['docs/jenkinsfile-editor.spec.html', '<html><body><h1>Editor business requirements</h1></body></html>'],
    ['docs/legacy.spec.html', '<html><body><h1>Existing business requirements</h1></body></html>'],
    ['notes/business.html', '<html><body><p>' + 'Business context. '.repeat(4096) + '</p>' + lateSnapshot + '</body></html>'],
    ['notes/oversized.html', '<html><body>' + ' '.repeat(2 * 1024 * 1024) + lateSnapshot + '</body></html>'],
    ['docs/prototype.html', '<html><body><button>Edit Jenkinsfile</button></body></html>'],
    ['docs/authored.spec.html', '<html><body><button>Explicit prototype</button></body></html>'],
    ['docs/deck.spec.html', '<html><body><h1>Explicit deck</h1></body></html>'],
    ['docs/branch.spec.html', '<html><head><meta name="generator" content="archify 3.0.1"><meta name="archify-reader-contract" content="declared-wide-v1"></head><body><svg/></body></html>'],
  ]);
  for (const [name, body] of bodies) await writeFile(path.join(tree, name), body);
  const manifest = (name: string, kind: string, inferred: boolean) => JSON.stringify({ version: 1, kind,
    renderer: kind === 'deck' ? 'deck-html' : 'html', title: 'Saved author title', entry: name,
    exports: ['html'], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', metadata: { inferred, authorNote: 'retain' } });
  const sidecars = new Map([
    ['docs/legacy.spec.html.artifact.json', manifest('docs/legacy.spec.html', 'html', true)],
    ['docs/authored.spec.html.artifact.json', manifest('docs/authored.spec.html', 'html', false)],
    ['docs/deck.spec.html.artifact.json', manifest('docs/deck.spec.html', 'deck', false)],
  ]);
  for (const [name, body] of sidecars) await writeFile(path.join(tree, name), body);
  const before = await readdir(tree, { recursive: true });
  const files = await listFiles(root, 'project', { metadata, actor });
  const doc = (name: string) => files.find(file => file.name === name)?.artifactManifest;
  for (const name of ['docs/jenkinsfile-editor.spec.html', 'docs/legacy.spec.html', 'notes/business.html']) {
    expect(doc(name)).toMatchObject({ kind: 'html', renderer: 'html', sourceSkillId: 'prototype-spec-doc' });
    expect((await readProjectFile(root, 'project', name, metadata, { actor })).artifactManifest).toMatchObject({ sourceSkillId: 'prototype-spec-doc' });
  }
  expect(doc('docs/legacy.spec.html')).toMatchObject({ title: 'Saved author title', updatedAt: '2026-01-02T00:00:00.000Z', metadata: { authorNote: 'retain' } });
  for (const name of ['docs/prototype.html', 'docs/authored.spec.html', 'notes/oversized.html']) expect(doc(name)?.sourceSkillId).toBeUndefined();
  expect(doc('docs/deck.spec.html')?.kind).toBe('deck'); expect(doc('docs/deck.spec.html')?.sourceSkillId).toBeUndefined();
  expect(doc('docs/branch.spec.html')?.kind).toBe('diagram'); expect(doc('docs/branch.spec.html')?.sourceSkillId).toBeUndefined();
  expect(await readdir(tree, { recursive: true })).toEqual(before);
  for (const [name, body] of [...bodies, ...sidecars]) expect(await readFile(path.join(tree, name), 'utf8')).toBe(body);
  if (mode === 'gitlab') await expect(listFiles(root, 'project', { metadata })).rejects.toMatchObject({ code: 'GITLAB_ACTOR_REQUIRED' });
});
