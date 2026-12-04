import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createResourceClient, hubRequest, manifestDigest, materializeManifest, type HubConnection, type ManifestEntry } from '../src/index.js';
import { Readable } from 'node:stream';

const connection: HubConnection = { apiUrl: 'http://hub.test', controlKey: 'owner-key', workspaceId: 'workspace-a', invocationSource: 'sdk-test' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function temp() { const dir = await mkdtemp(path.join(tmpdir(), 'hub-client-')); roots.push(dir); return dir; }

describe('explicit native HTTP authority', () => {
  it.each([
    [{ ...connection, apiUrl: '' }, /endpoint is not configured/],
    [{ ...connection, controlKey: null }, /explicit Hub control key/],
    [{ ...connection, apiUrl: 'https://user:password@hub.test' }, /HTTP\(S\) origin/],
  ])('rejects invalid connection without a network call', async (ctx, error) => {
    const fetcher = vi.fn();
    await expect(hubRequest(ctx as HubConnection, 'test', '/api/v1/me', {}, fetcher)).rejects.toThrow(error as RegExp);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('sends the native scope only, disables redirects/cache, and rejects an off-origin path', async () => {
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.redirect).toBe('error');
      expect(init.cache).toBe('no-store');
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer owner-key');
      expect(headers.get('x-design-loom-workspace-id')).toBe('workspace-a');
      expect(headers.get('x-design-loom-invocation-source')).toBe('sdk-test');
      return json({ ok: true });
    });
    await hubRequest(connection, 'test', '/api/v1/me', {}, fetcher);
    await expect(hubRequest(connection, 'test', 'https://other.test/api/v1/me', {}, fetcher)).rejects.toThrow('configured origin');
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

describe('typed resource SDK', () => {
  it('publishes streamed bytes with observed CAS, reads head and atomically pulls verified bytes', async () => {
    const source = await temp();
    const target = await temp();
    await writeFile(path.join(source, 'index.html'), '<h1>Native</h1>');
    await writeFile(path.join(source, '.env.secret'), 'private');
    await writeFile(path.join(target, 'obsolete.txt'), 'old');
    let manifest: ManifestEntry[] = [];
    let version = 0;
    const blobs = new Map<string, Uint8Array>();
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      const p = new URL(url).pathname;
      if (p.endsWith('/head')) return json({ version: version || null, versionId: version ? 'v1' : null });
      if (p === '/api/v1/blobs/missing') return json({ missing: JSON.parse(String(init.body)).sha256 });
      if (p.startsWith('/api/v1/blobs/')) {
        const digest = p.split('/').at(-1)!;
        if (init.method === 'PUT') {
          const bytes = new Uint8Array(await new Response(init.body as ReadableStream<Uint8Array>).arrayBuffer());
          expect(createHash('sha256').update(bytes).digest('hex')).toBe(digest);
          blobs.set(digest, bytes);
          return json({ ok: true });
        }
        return new Response(blobs.get(digest)!);
      }
      if (p.endsWith('/manifest')) return json({ version, versionId: 'v1', manifestDigest: manifestDigest(manifest), entryCount: manifest.length, manifest });
      if (p.endsWith('/versions')) {
        const body = JSON.parse(String(init.body));
        if (body.expectedVersion !== version) return json({ error: 'revision_conflict' }, 409);
        manifest = body.manifest;
        version++;
        return json({ version, versionId: 'v1', manifestDigest: manifestDigest(manifest), entryCount: manifest.length });
      }
      throw new Error(`unexpected request ${p}`);
    });
    const client = createResourceClient(connection, fetcher);
    // The client freezes its actor binding even if the caller later reuses its config object.
    const config = { ...connection };
    const frozen = createResourceClient(config, fetcher);
    config.controlKey = 'different-key';
    await expect(client.publish({ kind: 'project', resourceId: 'project-a', dir: source, excludePrefix: ['.env'] })).resolves.toEqual({ version: 1, versionId: 'v1' });
    await expect(frozen.head('project-a')).resolves.toEqual({ version: 1, versionId: 'v1' });
    await client.pull({ kind: 'project', resourceId: 'project-a', dir: target });
    expect(await readFile(path.join(target, 'index.html'), 'utf8')).toBe('<h1>Native</h1>');
    await expect(readFile(path.join(target, 'obsolete.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(manifest.map((entry) => entry.path)).toEqual(['index.html']);
    for (const [, init] of fetcher.mock.calls) expect(new Headers(init.headers).get('authorization')).toBe('Bearer owner-key');
  });

  it('propagates CAS conflict without retrying a publication over newer content', async () => {
    const source = await temp();
    await writeFile(path.join(source, 'file.txt'), 'content');
    let writes = 0;
    const fetcher = async (url: string) => {
      const p = new URL(url).pathname;
      if (p.endsWith('/head')) return json({ version: 4 });
      if (p.endsWith('/missing')) return json({ missing: [] });
      if (p.endsWith('/versions')) { writes++; return json({ error: 'revision_conflict' }, 409); }
      throw new Error(p);
    };
    await expect(createResourceClient(connection, fetcher).publish({ kind: 'project', resourceId: 'p', dir: source })).rejects.toMatchObject({ status: 409, code: 'revision_conflict' });
    expect(writes).toBe(1);
  });

  it('rejects unsafe manifests before touching the destination and verifies downloaded bytes', async () => {
    const dir = await temp();
    const digest = createHash('sha256').update('expected').digest('hex');
    const fetchBlob = vi.fn(async () => Readable.from(['bad']));
    const unsafe = [{ path: '../escape', sha256: digest, size: 8, mode: 0o644 }];
    await expect(materializeManifest(dir, unsafe, manifestDigest(unsafe), { fetchBlob })).rejects.toThrow('unsafe path');
    expect(fetchBlob).not.toHaveBeenCalled();
    const safe = [{ ...unsafe[0]!, path: 'file.txt' }];
    await expect(materializeManifest(dir, safe, manifestDigest(safe), { fetchBlob })).rejects.toThrow('failed verification');
    await expect(readFile(path.join(dir, 'file.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['revoked', 'aborted'] as const)('keeps the previous live tree when authority is %s after transfer', async (failure) => {
    const target = await temp();
    await writeFile(path.join(target, 'old.txt'), 'old');
    const bytes = new TextEncoder().encode('new');
    const manifest = [{ path: 'new.txt', sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, mode: 0o644 }];
    const controller = new AbortController();
    let live = true;
    const fetcher = async (url: string) => {
      if (url.endsWith('/manifest')) return json({ version: 1, versionId: 'v1', manifestDigest: manifestDigest(manifest), entryCount: 1, manifest });
      live = false;
      // Abort after a completed response: the final promotion must still check it.
      if (failure === 'aborted') controller.abort();
      return new Response(bytes);
    };
    const client = createResourceClient({ ...connection, signal: controller.signal, assertCurrent: () => { if (!live) throw new Error('session revoked'); } }, fetcher);
    await expect(client.pull({ kind: 'project', resourceId: 'p', dir: target })).rejects.toThrow();
    expect(await readFile(path.join(target, 'old.txt'), 'utf8')).toBe('old');
    await expect(readFile(path.join(target, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
