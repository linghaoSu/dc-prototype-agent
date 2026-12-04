import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { specSnapshotLockPath } from '@open-design/contracts';
import * as browserSessionModule from '../src/browser-sessions.js';
import { sealRunActor } from '../src/auth/principal.js';

import { readProjectFile, writeProjectFile } from '../src/projects.js';
import { createSpecSnapshotService, SpecSnapshotError, type SpecSnapshotServiceDeps } from '../src/services/spec-snapshots.js';

const PROJECT = 'proj-spec';
const DOC = `<!doctype html><html><body>
<figure data-od-snapshot="list" data-src="../pages/list.html"><figcaption>列表</figcaption></figure>
<figure data-od-snapshot="drawer" data-src="../pages/list.html" data-state="drawer-open" data-selector="#d"></figure>
<figure data-od-snapshot="gone" data-src="../pages/missing.html"></figure>
</body></html>`;

describe('spec snapshot service', () => {
  let root: string;
  let captures: string[];
  let revoked: string[];

  function service(overrides: Partial<SpecSnapshotServiceDeps> = {}) {
    return createSpecSnapshotService({
      projectsRoot: root,
      browserSessions: { create: async () => { throw new Error('unused'); }, close: async () => true, shutdownActive: async () => {} } as never,
      readProjectFile: readProjectFile as never,
      writeProjectFile: writeProjectFile as never,
      previewScopes: { mint: () => 'scope-1', revoke: (s) => { revoked.push(s); } },
      daemonUrl: () => 'http://127.0.0.1:9',
      capture: async (url) => {
        captures.push(url);
        if (url.includes('fail')) throw new Error('boom');
        // PNG signature + IHDR (840x400 device px) so the service records a width.
        const png = Buffer.alloc(24);
        png.write('\x89PNG\r\n\x1a\n', 0, 'latin1');
        png.writeUInt32BE(13, 8);
        png.write('IHDR', 12, 'latin1');
        png.writeUInt32BE(840, 16);
        png.writeUInt32BE(400, 20);
        return Buffer.concat([png, Buffer.from(`png:${url}`)]);
      },
      ...overrides,
    });
  }
  const ctx = { projectId: PROJECT, metadata: null, actor: null, workspace: null };

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'od-spec-snap-'));
    captures = [];
    revoked = [];
    await mkdir(path.join(root, PROJECT, 'pages'), { recursive: true });
    await mkdir(path.join(root, PROJECT, 'docs'), { recursive: true });
    await writeFile(path.join(root, PROJECT, 'pages/list.html'), '<p>v1</p>');
    await writeFile(path.join(root, PROJECT, 'docs/spec.html'), DOC);
  });
  afterEach(async () => {
    vi.restoreAllMocks(); vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  });

  it.each(['launch', 'constructor', 'connection'] as const)('releases preview authority and every acquired browser resource on %s failure', async (failure) => {
    vi.spyOn(browserSessionModule, 'findBrowserExecutable').mockReturnValue('/test/browser');
    const closeBrowser = vi.fn(async () => true);
    const closeSocket = vi.fn();
    class FailedSocket extends EventTarget {
      constructor() {
        super();
        if (failure === 'constructor') throw new Error('cannot construct browser connection');
        queueMicrotask(() => this.dispatchEvent(new Event('error')));
      }
      close = closeSocket;
    }
    vi.stubGlobal('WebSocket', FailedSocket);
    const svc = createSpecSnapshotService({
      projectsRoot: root,
      browserSessions: {
        create: async () => {
          if (failure === 'launch') throw new Error('cannot launch browser');
          return { id: 'browser-1', websocketUrl: 'ws://127.0.0.1:9' };
        }, close: closeBrowser,
      } as never,
      readProjectFile: readProjectFile as never, writeProjectFile: writeProjectFile as never,
      previewScopes: { mint: () => 'authority-1', revoke: (scope) => { revoked.push(scope); } },
      daemonUrl: () => 'http://127.0.0.1:9',
    });
    await expect(svc.sync(ctx, { doc: 'docs/spec.html' })).rejects.toThrow();
    expect(revoked).toEqual(['authority-1']);
    expect(closeBrowser).toHaveBeenCalledTimes(failure === 'launch' ? 0 : 1);
    if (failure !== 'launch') expect(closeBrowser).toHaveBeenCalledWith('browser-1');
    expect(closeSocket).toHaveBeenCalledTimes(failure === 'connection' ? 1 : 0);
    expect(await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8')).toBe(DOC);
  });

  it.each([false, true])('releases target, connection and scope after attachment fails (browser close failure=%s)', async (closeFails) => {
    vi.spyOn(browserSessionModule, 'findBrowserExecutable').mockReturnValue('/test/browser');
    const commands: string[] = [];
    const closeSocket = vi.fn();
    const closeBrowser = vi.fn(async () => { if (closeFails) throw new Error('browser close failed'); return true; });
    class FakeSocket extends EventTarget {
      constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
      close = closeSocket;
      send(raw: string) {
        const command = JSON.parse(raw) as { id: number; method: string };
        commands.push(command.method);
        const response = command.method === 'Target.attachToTarget'
          ? { id: command.id, error: { message: 'attachment failed' } }
          : { id: command.id, result: command.method === 'Target.createTarget' ? { targetId: 'target-1' } : {} };
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(response) })));
      }
    }
    vi.stubGlobal('WebSocket', FakeSocket);
    const svc = createSpecSnapshotService({
      projectsRoot: root,
      browserSessions: { create: async () => ({ id: 'browser-1', websocketUrl: 'ws://127.0.0.1:9' }), close: closeBrowser } as never,
      readProjectFile: readProjectFile as never, writeProjectFile: writeProjectFile as never,
      previewScopes: { mint: () => 'authority-1', revoke: (scope) => { revoked.push(scope); } },
      daemonUrl: () => 'http://127.0.0.1:9',
    });
    const task = svc.sync(ctx, { doc: 'docs/spec.html', ids: ['list'] });
    if (closeFails) await expect(task).rejects.toThrow('browser close failed');
    else expect((await task).failed).toEqual([{ id: 'list', message: 'attachment failed' }]);
    expect(commands).toEqual(['Target.createTarget', 'Target.attachToTarget', 'Target.closeTarget']);
    expect(closeSocket).toHaveBeenCalledOnce(); expect(closeBrowser).toHaveBeenCalledWith('browser-1');
    expect(revoked).toEqual(['authority-1']);
    expect(await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8')).toBe(DOC);
  });

  it('reports every reference as missing or broken before the first sync', async () => {
    const status = await service().status(ctx, 'docs/spec.html');
    expect(status.rows.map((r) => [r.ref.id, r.status])).toEqual([
      ['list', 'missing'], ['drawer', 'missing'], ['gone', 'broken'],
    ]);
  });

  it('renders non-fresh rows through a scoped preview URL, locks hashes, and rewrites images', async () => {
    const svc = service();
    const result = await svc.sync(ctx, { doc: 'docs/spec.html' });
    expect(result.captured).toEqual(['list', 'drawer']);
    expect(result.failed).toEqual([]);
    expect(captures).toEqual([
      'http://127.0.0.1:9/api/projects/proj-spec/preview/scope-1/pages/list.html',
      'http://127.0.0.1:9/api/projects/proj-spec/preview/scope-1/pages/list.html?od-state=drawer-open',
    ]);
    expect(revoked).toEqual(['scope-1']);
    expect(result.docUpdated).toBe(true);
    const html = await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8');
    expect(html).toMatch(/src="\.\.\/od-snapshots\/docs__spec\/list-[a-f0-9]{10}-[a-f0-9]{16}\.png"/);
    expect(result.rows.map((r) => r.status)).toEqual(['fresh', 'fresh', 'broken']);

    // Editing the prototype makes exactly its pictures stale; nothing re-renders on its own.
    await writeFile(path.join(root, PROJECT, 'pages/list.html'), '<p>v2</p>');
    expect((await svc.status(ctx, 'docs/spec.html')).rows.map((r) => r.status)).toEqual(['stale', 'stale', 'broken']);

    // Only the chosen row is re-rendered.
    captures.length = 0;
    const partial = await svc.sync(ctx, { doc: 'docs/spec.html', ids: ['drawer'] });
    expect(partial.captured).toEqual(['drawer']);
    expect(partial.rows.map((r) => r.status)).toEqual(['stale', 'fresh', 'broken']);
    expect(captures).toHaveLength(1);
  });

  it('reports a broken reference as a failure only when asked for it, and rejects unknown ids', async () => {
    const result = await service().sync(ctx, { doc: 'docs/spec.html', ids: ['gone'] });
    expect(result.failed).toEqual([{ id: 'gone', message: 'prototype page not found: pages/missing.html' }]);
    await expect(service().sync(ctx, { doc: 'docs/spec.html', ids: ['nope'] })).rejects.toBeInstanceOf(SpecSnapshotError);
    await expect(service().status(ctx, 'docs/none.html')).rejects.toMatchObject({ code: 'DOC_NOT_FOUND' });
  });

  it('invalidates only snapshots whose recursive CSS, JS or image dependencies changed, without capturing on a read', async () => {
    await mkdir(path.join(root, PROJECT, 'assets'), { recursive: true });
    await writeFile(path.join(root, PROJECT, 'pages/list.html'), '<link rel="stylesheet" href="../assets/main.css"><script type="module" src="../assets/main.js"></script><img src="../assets/cover.png">');
    await writeFile(path.join(root, PROJECT, 'assets/main.css'), '@import "theme.css"; body { background:url(cover.png) }');
    await writeFile(path.join(root, PROJECT, 'assets/theme.css'), 'body { color:red }');
    await writeFile(path.join(root, PROJECT, 'assets/main.js'), 'import "./state.js";');
    await writeFile(path.join(root, PROJECT, 'assets/state.js'), 'export const state = "one";');
    await writeFile(path.join(root, PROJECT, 'assets/cover.png'), 'image one');
    await writeFile(path.join(root, PROJECT, 'pages/other.html'), '<p>unrelated</p>');
    await writeFile(path.join(root, PROJECT, 'docs/spec.html'), DOC + '<figure data-od-snapshot="other" data-src="../pages/other.html"></figure>');
    const svc = service();
    await svc.sync(ctx, { doc: 'docs/spec.html' });
    captures.length = 0;
    for (const [dependency, bytes] of [['theme.css', 'body { color:blue }'], ['state.js', 'export const state = "two";'], ['cover.png', 'image two']]) {
      await writeFile(path.join(root, PROJECT, 'assets', dependency!), bytes!);
      expect((await svc.status(ctx, 'docs/spec.html')).rows.map(row => row.status)).toEqual(['stale', 'stale', 'broken', 'fresh']);
      expect(captures).toHaveLength(0);
      const selected = await svc.sync(ctx, { doc: 'docs/spec.html', ids: ['drawer'] });
      expect(selected.captured).toEqual(['drawer']);
      expect(selected.rows.map(row => row.status)).toEqual(['stale', 'fresh', 'broken', 'fresh']);
      captures.length = 0;
    }
  });

  it('discards a capture when local dependencies change while the browser is rendering', async () => {
    await mkdir(path.join(root, PROJECT, 'assets'), { recursive: true });
    await writeFile(path.join(root, PROJECT, 'pages/list.html'), '<link rel="stylesheet" href="../assets/main.css">');
    await writeFile(path.join(root, PROJECT, 'assets/main.css'), 'body{color:red}');
    const result = await service({ capture: async () => {
      await writeFile(path.join(root, PROJECT, 'assets/main.css'), 'body{color:blue}');
      return Buffer.from('outdated PNG');
    } }).sync(ctx, { doc: 'docs/spec.html', ids: ['list'] });
    expect(result.captured).toEqual([]); expect(result.failed[0]?.message).toContain('changed');
    expect(await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8')).toBe(DOC);
    await expect(readFile(path.join(root, PROJECT, 'od-snapshots/docs__spec/list.png'))).rejects.toThrow();
    expect(revoked).toEqual(['scope-1']);
  });

  it('never rewrites an author edit that arrived during capture', async () => {
    const edited = DOC.replace('列表', '作者刚修改的文字');
    const result = await service({ capture: async () => {
      await writeFile(path.join(root, PROJECT, 'docs/spec.html'), edited);
      return Buffer.from('PNG');
    } }).sync(ctx, { doc: 'docs/spec.html', ids: ['list'] });
    expect(result.captured).toEqual([]); expect(result.docUpdated).toBe(false);
    expect(await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8')).toBe(edited);
    expect(revoked).toEqual(['scope-1']);
  });

  it('aborts and releases capture authority when the fixed actor loses access during rendering', async () => {
    let allowed = true;
    const assertAuthorized = async () => { if (!allowed) throw new SpecSnapshotError('FORBIDDEN', 'Capture access was revoked.'); };
    await expect(service({ capture: async () => { allowed = false; return Buffer.from('PNG'); } })
      .sync({ ...ctx, assertAuthorized }, { doc: 'docs/spec.html', ids: ['list'] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8')).toBe(DOC);
    expect(revoked).toEqual(['scope-1']);
  });

  it('a newer generation prevents an older delayed capture from overwriting its published lock or document', async () => {
    let release!: () => void, entered!: () => void, calls = 0;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const svc = service({ capture: async () => {
      if (++calls === 1) { entered(); await held; return Buffer.from('older'); }
      return Buffer.from('newer');
    } });
    const old = svc.sync(ctx, { doc: 'docs/spec.html', ids: ['list'] }); await started;
    const newer = await svc.sync(ctx, { doc: 'docs/spec.html', ids: ['list'] });
    const document = await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8');
    release(); const older = await old;
    expect(newer.captured).toEqual(['list']); expect(older.captured).toEqual([]);
    expect(older.failed[0]?.message).toContain('superseded');
    expect(await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8')).toBe(document);
    expect(older.rows[0]?.image).toBe(newer.rows[0]?.image);
    expect(revoked).toHaveLength(2);
  });

  it('shares frozen pictures with every teammate reading the same content, and a teammate sync keeps the others', async () => {
    const actor = (id: string) => sealRunActor({ hubUserId: id, hubUrl: 'http://127.0.0.1:1', username: id, origin: 'principal', runtimeKey: 'opaque-' + id });
    const a = { ...ctx, actor: actor('a') }, b = { ...ctx, actor: actor('b') }, histories: string[][] = [];
    const svc = service({ recordHistory: async (_ctx, paths) => { histories.push(paths); } });
    const first = await svc.sync(a, { doc: 'docs/spec.html' });
    expect(first.captured).toEqual(['list', 'drawer']);
    const lockPath = specSnapshotLockPath('docs/spec.html');
    expect(histories).toEqual([[lockPath, ...first.rows.filter(row => row.image).map(row => row.image!), 'docs/spec.html']]);
    const other = await svc.status(b, 'docs/spec.html');
    expect(other.rows.map(row => [row.status, row.image])).toEqual(first.rows.map(row => [row.status, row.image]));
    expect((await svc.sync(b, { doc: 'docs/spec.html' })).captured).toEqual([]);
    const second = await svc.sync(b, { doc: 'docs/spec.html', ids: ['drawer'] });
    expect(second.captured).toEqual(['drawer']);
    expect(second.rows[0]).toMatchObject({ status: 'fresh', image: first.rows[0]!.image });
    expect(second.rows[1]!.status).toBe('fresh'); expect(second.rows[1]!.image).not.toBe(first.rows[1]!.image);
    const lock = JSON.parse(await readFile(path.join(root, PROJECT, lockPath), 'utf8')) as { entries: Array<{ id: string; image: string }> };
    expect(lock.entries.map(entry => entry.id).sort()).toEqual(['drawer', 'list']);
    expect(lock.entries.find(entry => entry.id === 'list')!.image).toBe(first.rows[0]!.image);
    expect(histories).toHaveLength(2);
  });

  it('preserves an author edit that arrives at the document write boundary', async () => {
    const edited = DOC.replace('列表', '最后一刻的作者修改');
    const svc = service({ writeProjectFile: async (...args) => {
      if (args[2] === specSnapshotLockPath('docs/spec.html')) await writeFile(path.join(root, PROJECT, 'docs/spec.html'), edited);
      return writeProjectFile(args[0], args[1], args[2], args[3], args[4] as Parameters<typeof writeProjectFile>[4], args[5]);
    } });
    await expect(svc.sync(ctx, { doc: 'docs/spec.html', ids: ['list'] })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8')).toBe(edited);
    expect((await readdir(path.join(root, PROJECT, 'docs'))).filter(name => name.startsWith('.od-snapshot-'))).toEqual([]);
    expect((await readdir(path.join(root, PROJECT), { recursive: true })).filter(name => name.endsWith('.png') || name.endsWith('snapshots.lock.json') || name.includes('.od-snapshot-'))).toEqual([]);
    expect(revoked).toEqual(['scope-1']);
  });

  it('cannot publish an older lock after a newer generation completes at the write boundary', async () => {
    let newerDocument = '', newerLock = '', entered = false, calls = 0;
    const svc = service({
      capture: async () => Buffer.from(++calls === 1 ? 'older' : 'newer'),
      writeProjectFile: async (...args) => {
        if (args[2] === specSnapshotLockPath('docs/spec.html') && !entered) {
          entered = true;
          await svc.sync(ctx, { doc: 'docs/spec.html', ids: ['list'] });
          newerDocument = await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8');
          newerLock = await readFile(path.join(root, PROJECT, args[2]), 'utf8');
        }
        return writeProjectFile(args[0], args[1], args[2], args[3], args[4] as Parameters<typeof writeProjectFile>[4], args[5]);
      },
    });
    await expect(svc.sync(ctx, { doc: 'docs/spec.html', ids: ['list'] })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(entered).toBe(true);
    expect(await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8')).toBe(newerDocument);
    expect(await readFile(path.join(root, PROJECT, specSnapshotLockPath('docs/spec.html')), 'utf8')).toBe(newerLock);
    expect(revoked).toHaveLength(2);
  });

  it('checks dependency bytes again after the final asynchronous authority refresh', async () => {
    await mkdir(path.join(root, PROJECT, 'assets'), { recursive: true });
    await writeFile(path.join(root, PROJECT, 'pages/list.html'), '<link rel="stylesheet" href="../assets/main.css">');
    await writeFile(path.join(root, PROJECT, 'assets/main.css'), 'body{color:red}');
    const svc = service({ writeProjectFile: async (...args) => {
      const options = args[4] as Parameters<typeof writeProjectFile>[4];
      return writeProjectFile(args[0], args[1], args[2], args[3], {
        ...options,
        beforeCommit: async () => {
          await options?.beforeCommit?.();
          await writeFile(path.join(root, PROJECT, 'assets/main.css'), 'body{color:blue}');
        },
      }, args[5]);
    } });
    await expect(svc.sync(ctx, { doc: 'docs/spec.html', ids: ['list'] })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8')).toBe(DOC);
    expect((await readdir(path.join(root, PROJECT), { recursive: true })).filter(name => name.endsWith('.png') || name.endsWith('snapshots.lock.json') || name.includes('.od-snapshot-'))).toEqual([]);
  });

  it('publishes no PNG, lock or document if fixed actor authority is revoked at the final commit', async () => {
    let allowed = true;
    const assertAuthorized = async () => { if (!allowed) throw new SpecSnapshotError('FORBIDDEN', 'Capture access was revoked.'); };
    const svc = service({ writeProjectFile: async (...args) => {
      const options = args[4] as Parameters<typeof writeProjectFile>[4];
      return writeProjectFile(args[0], args[1], args[2], args[3], {
        ...options,
        beforeCommit: async () => { allowed = false; await options?.beforeCommit?.(); },
      }, args[5]);
    } });
    await expect(svc.sync({ ...ctx, assertAuthorized }, { doc: 'docs/spec.html', ids: ['list'] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8')).toBe(DOC);
    expect((await readdir(path.join(root, PROJECT), { recursive: true })).filter(name => name.endsWith('.png') || name.endsWith('snapshots.lock.json') || name.includes('.od-snapshot-'))).toEqual([]);
    expect(revoked).toEqual(['scope-1']);
  });

  it.each([false, true])('rolls back completed renames and removes staging files when a later staged PNG disappears (existing snapshot=%s)', async existing => {
    let fail = !existing, shots = 0;
    const svc = service({
      capture: async () => Buffer.from(++shots === 1 ? 'old png' : 'new png'),
      writeProjectFile: async (...args) => {
        const options = args[4] as Parameters<typeof writeProjectFile>[4];
        return writeProjectFile(args[0], args[1], args[2], args[3], {
          ...options,
          beforeCommit: async () => {
            await options?.beforeCommit?.();
            if (!fail) return;
            const bytes = Buffer.from(existing ? 'new png' : 'old png');
            for (const name of await readdir(path.join(root, PROJECT), { recursive: true })) {
              if (name.includes('.od-snapshot-') && (await readFile(path.join(root, PROJECT, name))).equals(bytes)) {
                await rm(path.join(root, PROJECT, name));
                return;
              }
            }
            throw new Error('Staged PNG was not prepared.');
          },
        }, args[5]);
      },
    });
    if (existing) { await svc.sync(ctx, { doc: 'docs/spec.html', ids: ['list'] }); fail = true; }
    const beforeDocument = await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8');
    const lockName = path.join(root, PROJECT, specSnapshotLockPath('docs/spec.html'));
    const beforeLock = await readFile(lockName, 'utf8').catch(() => null);
    const beforePngs = (await readdir(path.join(root, PROJECT), { recursive: true })).filter(name => name.endsWith('.png'));
    await expect(svc.sync(ctx, { doc: 'docs/spec.html', ids: ['list'], force: true })).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8')).toBe(beforeDocument);
    expect(await readFile(lockName, 'utf8').catch(() => null)).toBe(beforeLock);
    const files = await readdir(path.join(root, PROJECT), { recursive: true });
    expect(files.filter(name => name.endsWith('.png'))).toEqual(beforePngs);
    expect(files.filter(name => name.includes('.od-snapshot-'))).toEqual([]);
  });

  it('bounds the PNG bytes retained for one conditional publication', async () => {
    const result = await service({ capture: async () => Buffer.alloc(64 * 1024 * 1024 + 1) })
      .sync(ctx, { doc: 'docs/spec.html', ids: ['list'] });
    expect(result.captured).toEqual([]);
    expect(result.failed).toEqual([{ id: 'list', message: 'Snapshot PNGs exceed the publication size limit. Sync fewer references at once.' }]);
    expect(await readFile(path.join(root, PROJECT, 'docs/spec.html'), 'utf8')).toBe(DOC);
    expect((await readdir(path.join(root, PROJECT), { recursive: true })).filter(name => name.endsWith('.png') || name.endsWith('snapshots.lock.json'))).toEqual([]);
    expect(revoked).toEqual(['scope-1']);
  });
});
