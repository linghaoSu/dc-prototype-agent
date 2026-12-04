import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createResourceClient, hubFetchBinary, hubRequest, manifestDigest, ShimError, type HubConnection, type HubRequestOptions } from '../src/index.js';

const streamObservations = vi.hoisted(() => [] as Array<{ source: import('node:fs').ReadStream; closed: Promise<void> }>);
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    createReadStream: (...args: Parameters<typeof actual.createReadStream>) => {
      // Call through unchanged to the real filesystem stream; only observe closure.
      const source = actual.createReadStream(...args);
      const closed = new Promise<void>(resolve => { source.once('close', () => resolve()); });
      streamObservations.push({ source, closed });
      return source;
    },
  };
});

const connection: HubConnection = {
  apiUrl: 'http://hub.test', controlKey: 'fixture-key-a', workspaceId: 'workspace-a', invocationSource: 'sdk-test',
};
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const roots: string[] = [];
afterEach(async () => {
  // Failure cleanup follows assertions and cannot satisfy their terminal snapshots.
  const observations = streamObservations.splice(0);
  for (const { source } of observations) source.destroy();
  await Promise.all(observations.map(({ closed }) => closed));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
async function temp() { const root = await mkdtemp(path.join(tmpdir(), 'hub-client-')); roots.push(root); return root; }
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function authority() {
  let live = true;
  const error = ShimError.http('fixture captured authority', 401, 'hub_session_changed');
  error.name = 'CapturedAuthorityFixtureError';
  return {
    error,
    revoke: () => { live = false; },
    assertCurrent: () => { if (!live) throw error; },
  };
}
function outcome<T>(pending: Promise<T>) {
  // Attach the rejection handler before waiting on a transport barrier.
  return pending.then(value => ({ value, error: null }), (error: unknown) => ({ value: null, error }));
}
function safeError(error: unknown) {
  return { rejected: error !== null, status: error instanceof ShimError ? error.status : null, code: error instanceof ShimError ? error.code : null };
}

describe('captured authority at HTTP dispatch', () => {
  it.each(['json', 'binary', 'streamed upload'] as const)('sends no %s bearer when the captured reader is already revoked', async mode => {
    const reader = authority(); reader.revoke();
    const fetcher = vi.fn(async () => json({ ok: true }));
    const ctx = { ...connection, assertCurrent: reader.assertCurrent };
    const options: HubRequestOptions = mode === 'streamed upload'
      ? { method: 'PUT', rawStream: { stream: new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } }), size: 0 } }
      : {};
    const pending = mode === 'binary'
      ? hubFetchBinary(ctx, 'fixture', '/api/v1/blobs/fixture', options, fetcher)
      : hubRequest(ctx, 'fixture', mode === 'streamed upload' ? '/api/v1/blobs/fixture' : '/api/v1/me', options, fetcher);
    const actual = await outcome(pending);
    console.info('DISPATCH_PREFLIGHT_WITNESS', JSON.stringify({ mode, bearingRequests: fetcher.mock.calls.length, ...safeError(actual.error) }));
    expect(fetcher).not.toHaveBeenCalled();
    expect(actual.error).toBe(reader.error);
    expect(actual.error).toMatchObject({ name: 'CapturedAuthorityFixtureError', status: 401, code: 'hub_session_changed' });
  });

  it('does not call the transport for an already aborted explicit connection', async () => {
    const controller = new AbortController(), reason = new Error('fixture request aborted');
    controller.abort(reason);
    const fetcher = vi.fn(async () => json({ ok: true }));
    const actual = await outcome(hubRequest({ ...connection, signal: controller.signal }, 'fixture', '/api/v1/me', {}, fetcher));
    expect(fetcher).not.toHaveBeenCalled();
    expect(actual.error).toBe(reason);
  });

  it('does not dispatch when the signal aborts inside the authority assertion', async () => {
    const controller = new AbortController(), reason = new Error('fixture assertion aborted');
    const fetcher = vi.fn(async () => json({ ok: true }));
    const actual = await outcome(hubRequest({ ...connection, signal: controller.signal, assertCurrent: () => { controller.abort(reason); } }, 'fixture', '/api/v1/me', {}, fetcher));
    expect(fetcher).not.toHaveBeenCalled();
    expect(actual.error).toBe(reason);
  });

  it('waits for an asynchronous reader and preserves its authority error without dispatch', async () => {
    const gate = deferred<void>(), reader = authority();
    const fetcher = vi.fn(async () => json({ ok: true }));
    const pending = outcome(hubRequest({ ...connection, assertCurrent: async () => { await gate.promise; reader.assertCurrent(); } }, 'fixture', '/api/v1/me', {}, fetcher));
    try {
      await Promise.resolve();
      expect(fetcher).not.toHaveBeenCalled();
      reader.revoke();
    } finally { gate.resolve(undefined); }
    const actual = await pending;
    expect(fetcher).not.toHaveBeenCalled();
    expect(actual.error).toBe(reader.error);
  });

  it('accepts an explicit legacy connection without a reader and dispatches once', async () => {
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-key-a');
      expect(new Headers(init.headers).get('x-design-loom-workspace-id')).toBe('workspace-a');
      return json({ ok: true });
    });
    await expect(hubRequest(connection, 'fixture', '/api/v1/me', {}, fetcher)).resolves.toEqual({ ok: true });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('keeps two live captured callers on their own explicit scope and bearer', async () => {
    const a = authority(), b = authority();
    const seen: Array<{ bearer: string | null; workspace: string | null }> = [];
    const fetcher = async (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      seen.push({ bearer: headers.get('authorization'), workspace: headers.get('x-design-loom-workspace-id') });
      return json({ version: 1, versionId: 'v1' });
    };
    const left = createResourceClient({ ...connection, assertCurrent: a.assertCurrent }, fetcher);
    const right = createResourceClient({ ...connection, controlKey: 'fixture-key-b', workspaceId: 'workspace-b', assertCurrent: b.assertCurrent }, fetcher);
    await Promise.all([left.head('project-a'), right.head('project-b')]);
    expect(seen).toEqual(expect.arrayContaining([
      { bearer: 'Bearer fixture-key-a', workspace: 'workspace-a' },
      { bearer: 'Bearer fixture-key-b', workspace: 'workspace-b' },
    ]));
    expect(seen).toHaveLength(2);
  });
});

describe('captured authority across resource transfer awaits', () => {
  it.each(['catalog', 'manifest', 'blob'] as const)('sends no later request after revocation while the %s response awaits', async boundary => {
    const root = await temp(), liveDir = path.join(root, 'live'), stageDir = path.join(root, 'stage');
    await mkdir(liveDir); await mkdir(stageDir); await writeFile(path.join(liveDir, 'old.txt'), 'old');
    const bytes = new TextEncoder().encode('new');
    const entry = { path: 'new.txt', sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, mode: 0o644 };
    const digest = manifestDigest([entry]);
    const wire = { version: 1, versionId: 'v1', manifestDigest: digest, entryCount: 1, manifest: [entry] };
    const receipt = { version: 1, versionId: 'v1', manifestDigest: digest, manifestEntryCount: 1, resourceId: 'project-p', nonce: 'fixture-nonce' };
    const counts = { catalog: 0, manifest: 0, blob: 0, receipt: 0 };
    const response = deferred<Response>(), entered = deferred<void>(), reader = authority();
    const fetcher = async (url: string, init: RequestInit) => {
      const p = new URL(url).pathname;
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer fixture-key-a');
      expect(headers.get('x-design-loom-workspace-id')).toBe('workspace-a');
      let kind: keyof typeof counts;
      let result: Response;
      if (p === '/api/v1/team-projects/p') { kind = 'catalog'; result = json({ resourceId: 'project-p', ownerMemberId: 'member-a' }); }
      else if (p.endsWith('/manifest')) { kind = 'manifest'; result = json(wire); }
      else if (p === `/api/v1/blobs/${entry.sha256}`) { kind = 'blob'; result = new Response(bytes); }
      else if (p === '/api/v1/team-projects/p/pull-authorization') { kind = 'receipt'; expect(init.method).toBe('POST'); result = json(receipt); }
      else throw new Error('unexpected fixture request');
      counts[kind]++;
      if (kind === boundary) { entered.resolve(undefined); return response.promise; }
      return result;
    };
    const client = createResourceClient({ ...connection, assertCurrent: reader.assertCurrent }, fetcher);
    const pending = outcome(client.pullTeamProject({ projectId: 'p', expectedVersion: 1, stageDir, liveDir }));
    await entered.promise;
    reader.revoke();
    response.resolve(boundary === 'catalog' ? json({ resourceId: 'project-p', ownerMemberId: 'member-a' }) : boundary === 'manifest' ? json(wire) : new Response(bytes));
    const actual = await pending;
    const liveTreePreserved = await readFile(path.join(liveDir, 'old.txt'), 'utf8') === 'old';
    const stageEmpty = (await readdir(stageDir)).length === 0;
    const tmpAbsent = (await readdir(root)).sort().join(',') === 'live,stage';
    console.info('TRANSFER_DISPATCH_WITNESS', JSON.stringify({ boundary, counts, liveTreePreserved, stageEmpty, tmpAbsent, ...safeError(actual.error) }));
    expect(actual.error).toBe(reader.error);
    expect(actual.error).toMatchObject({ status: 401, code: 'hub_session_changed' });
    expect(counts).toEqual(boundary === 'catalog'
      ? { catalog: 1, manifest: 0, blob: 0, receipt: 0 }
      : boundary === 'manifest' ? { catalog: 1, manifest: 1, blob: 0, receipt: 0 }
      : { catalog: 1, manifest: 1, blob: 1, receipt: 0 });
    expect(liveTreePreserved).toBe(true); expect(stageEmpty).toBe(true); expect(tmpAbsent).toBe(true);
    await expect(readFile(path.join(liveDir, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('sends no blob PUT or version publication after revocation while missing-blob discovery awaits', async () => {
    const source = await temp();
    await writeFile(path.join(source, 'file.txt'), 'content');
    const digest = createHash('sha256').update('content').digest('hex');
    const reader = authority(), entered = deferred<void>(), response = deferred<Response>();
    const counts = { head: 0, missing: 0, upload: 0, publication: 0 };
    const fetcher = async (url: string, init: RequestInit) => {
      const p = new URL(url).pathname;
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-key-a');
      expect(new Headers(init.headers).get('x-design-loom-workspace-id')).toBe('workspace-a');
      if (p.endsWith('/head')) { counts.head++; return json({ version: null, versionId: null }); }
      if (p === '/api/v1/blobs/missing') {
        counts.missing++; expect(JSON.parse(String(init.body))).toEqual({ sha256: [digest] });
        entered.resolve(undefined); return response.promise;
      }
      if (p === `/api/v1/blobs/${digest}`) {
        counts.upload++; expect(init.method).toBe('PUT');
        // Drain a forbidden old-source upload so the causal RED does not leak its stream.
        const bytes = new Uint8Array(await new Response(init.body as ReadableStream<Uint8Array>).arrayBuffer());
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(digest);
        return json({ ok: true });
      }
      if (p.endsWith('/versions')) { counts.publication++; return json({ version: 1, versionId: 'v1' }); }
      throw new Error('unexpected fixture request');
    };
    const pending = outcome(createResourceClient({ ...connection, assertCurrent: reader.assertCurrent }, fetcher).publish({ kind: 'project', resourceId: 'project-p', dir: source }));
    await entered.promise;
    const beforeUpload = streamObservations.length;
    reader.revoke(); response.resolve(json({ missing: [digest] }));
    const actual = await pending;
    // Record before any filesystem await or teardown could make a leaked stream close.
    const uploads = streamObservations.slice(beforeUpload);
    const ownUploadSourceDestroyedAtTerminal = uploads.length === 1 && uploads[0]!.source.destroyed;
    expect(uploads).toHaveLength(1);
    expect(ownUploadSourceDestroyedAtTerminal).toBe(true);
    await uploads[0]!.closed;
    const ownUploadSourceClosed = uploads[0]!.source.closed;
    const sourceUnchanged = await readFile(path.join(source, 'file.txt'), 'utf8') === 'content';
    console.info('UPLOAD_DISPATCH_WITNESS', JSON.stringify({ counts, sourceUnchanged, ownUploadSourceDestroyedAtTerminal, ownUploadSourceClosed, ...safeError(actual.error) }));
    expect(actual.error).toBe(reader.error);
    expect(actual.error).toMatchObject({ status: 401, code: 'hub_session_changed' });
    expect(counts).toEqual({ head: 1, missing: 1, upload: 0, publication: 0 });
    expect(sourceUnchanged).toBe(true); expect(ownUploadSourceClosed).toBe(true);
  });
});
