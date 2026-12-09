// Spec-document snapshot freezing (see packages/contracts/src/runtime/spec-snapshots.ts).
//
// A spec document references prototype pages; this service renders those
// references to PNGs with a headless system browser, stores them under the
// project's `od-snapshots/<doc>/`, and records each page's content hash in the
// document's lock so a later status read can say exactly which pictures went
// stale. Nothing here runs on a schedule: status is cheap and read-only, and
// sync only re-renders the rows the caller names (or every non-fresh row).
//
// The browser loads pages through a one-shot preview scope, the same
// transport the live preview uses, so a capture sees exactly what the user's
// preview sees — including the requester's per-user clone on a multi-user
// daemon — and the scope is revoked the moment the job finishes.

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  applySpecSnapshotImages,
  classifySpecSnapshots,
  parseSpecSnapshotLock,
  parseSpecSnapshotRefs,
  SPEC_SNAPSHOT_LOCK_VERSION,
  SPEC_SNAPSHOT_STATE_PARAM,
  specSnapshotAnchorScript,
  specSnapshotImagePath,
  specSnapshotLockPath,
  type SpecSnapshotAnchor,
  type SpecSnapshotLock,
  type SpecSnapshotLockEntry,
  type SpecSnapshotRef,
  type SpecSnapshotStatusResponse,
  type SpecSnapshotSyncFailure,
  type SpecSnapshotSyncResponse,
} from '@open-design/contracts';
import type { RunActor } from '../auth/principal.js';
import type { ProjectFileWriteOptions } from '../projects.js';
import type { BrowserSessionService } from '../browser-sessions.js';
import { findBrowserExecutable } from '../browser-sessions.js';
import { fingerprintPrototype } from './prototype-dependencies.js';
import type { FlowProbePage, FlowProbeSession } from './project-flow-observer.js';

const NAVIGATION_TIMEOUT_MS = 20_000;
const SETTLE_MS = 700;
const SCOPE_TTL_MS = 5 * 60_000;
const MAX_PUBLICATION_PNG_BYTES = 64 * 1024 * 1024;
const CROP_PADDING = 16;
const CROP_MIN_WIDTH = 360;
const CROP_MIN_HEIGHT = 200;

type Workspace = { workspaceId: string; workspaceMemberId: string } | null;

export interface SpecSnapshotContext {
  projectId: string;
  metadata: unknown;
  actor: RunActor | null;
  workspace: Workspace;
  /** Fixed request/run authority; rechecked before and after every render. */
  assertAuthorized?: () => Promise<void>;
}

export interface SpecSnapshotServiceDeps {
  projectsRoot: string;
  browserSessions: BrowserSessionService;
  readProjectFile: (root: string, id: string, name: string, metadata?: unknown, opts?: unknown) => Promise<{ buffer: Buffer }>;
  writeProjectFile: (root: string, id: string, name: string, body: string | Buffer, opts?: ProjectFileWriteOptions, metadata?: unknown) => Promise<unknown>;
  previewScopes: {
    mint: (projectId: string, workspace: Workspace | undefined, options: { ttlMs?: number; actor?: RunActor | null; holder: { kind: 'daemon'; job: 'spec-snapshot' } }) => string;
    revoke: (scope: string) => void;
  };
  daemonUrl: () => string;
  /** The history/own-line writer receives only the files a sync just committed. */
  recordHistory?: (ctx: SpecSnapshotContext, paths: string[]) => Promise<void>;
  /** Test seam: replaces the CDP capture. May return the PNG alone or the PNG with the measured anchors. */
  capture?: (url: string, ref: SpecSnapshotRef) => Promise<Buffer | SpecCaptureResult>;
  /** Test seam: replaces the CDP Flow probe page. */
  probe?: (url: string, viewport: SpecSnapshotRef['viewport']) => Promise<FlowProbePage>;
}

/** One capture: the picture plus, for every `ref.anchorIds` entry, where the element sits in it (null = not visible). */
export interface SpecCaptureResult {
  png: Buffer;
  anchors?: Record<string, SpecSnapshotAnchor | null>;
}

function asCaptureResult(value: Buffer | SpecCaptureResult): SpecCaptureResult {
  return Buffer.isBuffer(value) ? { png: value } : value;
}

export class SpecSnapshotError extends Error {
  constructor(readonly code: 'DOC_NOT_FOUND' | 'CAPTURE_UNAVAILABLE' | 'BAD_REQUEST' | 'CONFLICT' | 'FORBIDDEN' | 'HUB_UNAVAILABLE', message: string) {
    super(message);
  }
}

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** CSS width of a capture taken at deviceScaleFactor 2 (PNG IHDR width / 2). */
function pngCssWidth(png: Buffer): number | undefined {
  if (png.length < 24 || png.readUInt32BE(12) !== 0x49484452) return undefined;
  return Math.round(png.readUInt32BE(16) / 2);
}

function encodePath(p: string): string {
  return p.split('/').map(encodeURIComponent).join('/');
}

export function createSpecSnapshotService(deps: SpecSnapshotServiceDeps) {
  const { projectsRoot } = deps;
  const generations = new Map<string, number>();
  let nextGeneration = 0;
  const thumbnailInFlight = new Map<string, Promise<Buffer>>();
  const thumbnailWaiters: Array<() => void> = [];
  let activeThumbnailCaptures = 0;
  const MAX_CONCURRENT_THUMBNAILS = 2;

  async function withThumbnailSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (activeThumbnailCaptures >= MAX_CONCURRENT_THUMBNAILS) {
      await new Promise<void>((resolve) => thumbnailWaiters.push(resolve));
    }
    activeThumbnailCaptures += 1;
    try {
      return await fn();
    } finally {
      activeThumbnailCaptures -= 1;
      thumbnailWaiters.shift()?.();
    }
  }

  const actorHash = (ctx: SpecSnapshotContext) => sha256(JSON.stringify([ctx.projectId, ctx.actor?.hubUserId ?? null, ctx.workspace?.workspaceId ?? null]));

  async function assertAuthorized(ctx: SpecSnapshotContext): Promise<void> {
    try { await ctx.assertAuthorized?.(); }
    catch (error) {
      if (error instanceof SpecSnapshotError) throw error;
      const unavailable = error && typeof error === 'object' && 'status' in error && error.status === 503;
      throw new SpecSnapshotError(unavailable ? 'HUB_UNAVAILABLE' : 'FORBIDDEN',
        unavailable ? 'Fresh capture authority could not be verified.' : 'Current capture access is required.');
    }
  }

  async function fingerprint(ctx: SpecSnapshotContext, name: string) {
    return fingerprintPrototype(name, async file => {
      try { return (await deps.readProjectFile(projectsRoot, ctx.projectId, file, ctx.metadata, { actor: ctx.actor })).buffer; }
      catch { return null; }
    });
  }

  async function readText(ctx: SpecSnapshotContext, name: string): Promise<string | null> {
    try {
      const file = await deps.readProjectFile(projectsRoot, ctx.projectId, name, ctx.metadata, { actor: ctx.actor });
      return file.buffer.toString('utf8');
    } catch {
      return null;
    }
  }

  async function exists(ctx: SpecSnapshotContext, name: string): Promise<boolean> {
    try {
      await deps.readProjectFile(projectsRoot, ctx.projectId, name, ctx.metadata, { actor: ctx.actor });
      return true;
    } catch {
      return false;
    }
  }

  async function load(ctx: SpecSnapshotContext, doc: string) {
    const html = await readText(ctx, doc);
    if (html === null) throw new SpecSnapshotError('DOC_NOT_FOUND', `document not found: ${doc}`);
    const refs = parseSpecSnapshotRefs(html, doc);
    const lockText = await readText(ctx, specSnapshotLockPath(doc));
    // Every member reading this line shares its frozen pictures: an entry is
    // fresh exactly when its recorded fingerprint matches the page content
    // this reader sees (each user's clone is fingerprinted from its own
    // bytes), and `actorHash` is provenance only, never a filter.
    const lock = parseSpecSnapshotLock(lockText, doc);
    const pageHashes = new Map<string, string>();
    for (const src of new Set(refs.map((r) => r.src))) {
      const source = await fingerprint(ctx, src);
      if (source !== null) pageHashes.set(src, source.digest);
    }
    const images = new Set<string>();
    for (const entry of lock?.entries ?? []) {
      if (await exists(ctx, entry.image)) images.add(entry.image);
    }
    const rows = classifySpecSnapshots(refs, lock, pageHashes, (image) => images.has(image));
    return { html, refs, lock, lockText, pageHashes, rows };
  }

  function captureAvailable(): boolean {
    return !!deps.capture || findBrowserExecutable() !== null;
  }

  /** One scoped browser lifecycle shared by document and Flow captures. */
  async function withCapturer<T>(ctx: SpecSnapshotContext, work: (capture: (ref: SpecSnapshotRef) => Promise<SpecCaptureResult>) => Promise<T>): Promise<T> {
    await assertAuthorized(ctx);
    if (!captureAvailable()) throw new SpecSnapshotError('CAPTURE_UNAVAILABLE', 'No Chrome, Edge, or Chromium is available to render snapshots. Install one or set OD_BROWSER_EXECUTABLE_PATH.');
    const scope = deps.previewScopes.mint(ctx.projectId, ctx.workspace, { ttlMs: SCOPE_TTL_MS, actor: ctx.actor, holder: { kind: 'daemon', job: 'spec-snapshot' } });
    const base = `${deps.daemonUrl().replace(/\/+$/, '')}/api/projects/${encodeURIComponent(ctx.projectId)}/preview/${encodeURIComponent(scope)}/`;
    let capturer: Awaited<ReturnType<typeof openCapturer>> | null = null;
    try {
      capturer = deps.capture ? null : await openCapturer(deps.browserSessions);
      return await work(async ref => {
        await assertAuthorized(ctx);
        const url = `${base}${encodePath(ref.src)}${ref.state ? `?${SPEC_SNAPSHOT_STATE_PARAM}=${encodeURIComponent(ref.state)}` : ''}`;
        const captured = asCaptureResult(deps.capture ? await deps.capture(url, ref) : await capturer!.capture(url, ref));
        await assertAuthorized(ctx);
        return captured;
      });
    } finally {
      try { await capturer?.close(); }
      finally { deps.previewScopes.revoke(scope); }
    }
  }

  /** The same scoped browser lifecycle, for Flow's click observation. A URL a
   * probed page tries to open maps back to a project page only when it is
   * under this job's own preview scope. */
  async function withProber<T>(ctx: SpecSnapshotContext, work: (session: FlowProbeSession) => Promise<T>): Promise<T> {
    await assertAuthorized(ctx);
    if (!deps.probe && findBrowserExecutable() === null) throw new SpecSnapshotError('CAPTURE_UNAVAILABLE', 'No Chrome, Edge, or Chromium is available to observe pages. Install one or set OD_BROWSER_EXECUTABLE_PATH.');
    const scope = deps.previewScopes.mint(ctx.projectId, ctx.workspace, { ttlMs: SCOPE_TTL_MS, actor: ctx.actor, holder: { kind: 'daemon', job: 'spec-snapshot' } });
    const base = `${deps.daemonUrl().replace(/\/+$/, '')}/api/projects/${encodeURIComponent(ctx.projectId)}/preview/${encodeURIComponent(scope)}/`;
    let capturer: Awaited<ReturnType<typeof openCapturer>> | null = null;
    try {
      capturer = deps.probe ? null : await openCapturer(deps.browserSessions);
      return await work({
        open: async target => {
          await assertAuthorized(ctx);
          const url = `${base}${encodePath(target.file)}${target.state ? `?${SPEC_SNAPSHOT_STATE_PARAM}=${encodeURIComponent(target.state)}` : ''}`;
          return deps.probe ? deps.probe(url, target.viewport) : capturer!.probe(url, target.viewport);
        },
        locate: url => locateProbeUrl(base, url),
      });
    } finally {
      try { await capturer?.close(); }
      finally { deps.previewScopes.revoke(scope); }
    }
  }

  async function status(ctx: SpecSnapshotContext, doc: string): Promise<SpecSnapshotStatusResponse> {
    await assertAuthorized(ctx);
    const { rows } = await load(ctx, doc);
    await assertAuthorized(ctx);
    return { doc, rows, captureAvailable: captureAvailable() };
  }

  async function sync(
    ctx: SpecSnapshotContext,
    input: { doc: string; ids?: string[]; force?: boolean },
  ): Promise<SpecSnapshotSyncResponse> {
    const key = JSON.stringify([actorHash(ctx), input.doc]);
    const generation = ++nextGeneration;
    generations.set(key, generation);
    try { return await syncGeneration(ctx, input, () => {
      if (generations.get(key) !== generation) throw new SpecSnapshotError('CONFLICT', 'A newer snapshot generation superseded this capture.');
    }); }
    finally { if (generations.get(key) === generation) generations.delete(key); }
  }

  async function syncGeneration(
    ctx: SpecSnapshotContext,
    input: { doc: string; ids?: string[]; force?: boolean },
    assertGeneration: () => void,
  ): Promise<SpecSnapshotSyncResponse> {
    await assertAuthorized(ctx);
    const { doc } = input;
    const state = await load(ctx, doc);
    const wanted = input.ids && input.ids.length > 0 ? new Set(input.ids) : null;
    if (wanted) {
      const known = new Set(state.refs.map((r) => r.id));
      const unknown = [...wanted].filter((id) => !known.has(id));
      if (unknown.length > 0) throw new SpecSnapshotError('BAD_REQUEST', `unknown snapshot id: ${unknown.join(', ')}`);
    }
    const targets = state.rows.filter((row) => {
      if (row.status === 'broken') return wanted?.has(row.ref.id) ?? false;
      if (wanted) return wanted.has(row.ref.id);
      return input.force || row.status !== 'fresh';
    });
    const failed: SpecSnapshotSyncFailure[] = [];
    const captured: string[] = [];
    const capturedImages: Array<{ name: string; body: Buffer; expectedContentHash: null; allowIdentical: true }> = [];
    let capturedImageBytes = 0;
    const acceptedDependencies = new Map<string, string | null>();
    const entries = new Map<string, SpecSnapshotLockEntry>((state.lock?.entries ?? []).map((e) => [e.id, e]));

    const renderable = targets.filter((row) => {
      if (row.status === 'broken') {
        failed.push({ id: row.ref.id, message: `prototype page not found: ${row.ref.src}` });
        return false;
      }
      return true;
    });
    if (renderable.length > 0) {
      await withCapturer(ctx, async capture => {
        for (const row of renderable) {
          const ref = row.ref;
          try {
            assertGeneration();
            const before = await fingerprint(ctx, ref.src);
            if (before?.digest !== state.pageHashes.get(ref.src)) throw new SpecSnapshotError('CONFLICT', 'Prototype dependencies changed before capture.');
            const { png, anchors } = await capture(ref);
            if (capturedImageBytes + png.length > MAX_PUBLICATION_PNG_BYTES) {
              throw new SpecSnapshotError('CAPTURE_UNAVAILABLE', 'Snapshot PNGs exceed the publication size limit. Sync fewer references at once.');
            }
            const after = await fingerprint(ctx, ref.src);
            assertGeneration();
            if (after?.digest !== before?.digest) throw new SpecSnapshotError('CONFLICT', 'Prototype dependencies changed during capture.');
            if (await readText(ctx, doc) !== state.html) throw new SpecSnapshotError('CONFLICT', 'The document changed during capture.');
            await assertAuthorized(ctx);
            // Never replace the bytes of an image referenced by an older lock.
            const image = specSnapshotImagePath(doc, `${ref.id}-${actorHash(ctx).slice(0, 10)}-${sha256(png).slice(0, 16)}`);
            const width = pngCssWidth(png);
            capturedImages.push({ name: image, body: png, expectedContentHash: null, allowIdentical: true });
            capturedImageBytes += png.length;
            for (const dependency of before!.files) acceptedDependencies.set(dependency.file, dependency.hash);
            entries.set(ref.id, {
              id: ref.id,
              src: ref.src,
              state: ref.state,
              selector: ref.selector,
              viewport: ref.viewport,
              image,
              ...(width ? { width } : {}),
              sourceHash: state.pageHashes.get(ref.src) ?? '',
              actorHash: actorHash(ctx),
              capturedAt: Date.now(),
              // Every requested anchor gets a record (a box or null) so the
              // reference reads fresh instead of asking for the picture again.
              ...(ref.anchorIds && ref.anchorIds.length > 0
                ? { anchors: Object.fromEntries(ref.anchorIds.map((id) => [id, anchors?.[id] ?? null])) }
                : {}),
            });
            captured.push(ref.id);
          } catch (error) {
            if (error instanceof SpecSnapshotError && ['FORBIDDEN', 'HUB_UNAVAILABLE'].includes(error.code)) throw error;
            failed.push({ id: ref.id, message: error instanceof Error ? error.message : String(error) });
          }
        }
      });
    }

    let docUpdated = false;
    if (captured.length > 0) {
      assertGeneration();
      await assertAuthorized(ctx);
      if (await readText(ctx, doc) !== state.html) throw new SpecSnapshotError('CONFLICT', 'The document changed before publishing snapshots.');
      // A later capture may have waited on the browser long enough for an
      // earlier row's dependencies to change. Check the complete accepted set.
      for (const id of captured) {
        const entry = entries.get(id)!;
        if ((await fingerprint(ctx, entry.src))?.digest !== entry.sourceHash) throw new SpecSnapshotError('CONFLICT', 'Prototype dependencies changed before publishing snapshots.');
      }
      assertGeneration();
      const live = new Set(state.refs.map((r) => r.id));
      const lock: SpecSnapshotLock = {
        version: SPEC_SNAPSHOT_LOCK_VERSION,
        doc,
        entries: [...entries.values()].filter((e) => live.has(e.id)),
      };
      const images = new Map(lock.entries.map((e) => [e.id, { image: e.image, ...(e.width ? { width: e.width } : {}) }]));
      const nextHtml = applySpecSnapshotImages(state.html, doc, images);
      const commitOptions = {
        actor: ctx.actor,
        beforeCommit: () => assertAuthorized(ctx),
        assertCurrent: assertGeneration,
      };
      try {
        await deps.writeProjectFile(
          projectsRoot, ctx.projectId, specSnapshotLockPath(doc),
          `${JSON.stringify(lock, null, 2)}\n`,
          {
            ...commitOptions,
            expectedContentHash: state.lockText === null ? null : sha256(state.lockText),
            conditionalWrites: [
              ...capturedImages,
              ...(nextHtml === state.html ? [] : [{ name: doc, body: nextHtml, expectedContentHash: sha256(state.html) }]),
            ],
            guardContents: [
              { name: doc, hash: sha256(state.html) },
              ...[...acceptedDependencies].map(([name, hash]) => ({ name, hash })),
            ],
          }, ctx.metadata,
        );
        docUpdated = nextHtml !== state.html;
      } catch (error) {
        if (error instanceof SpecSnapshotError) throw error;
        if (error && typeof error === 'object' && 'code' in error && error.code === 'CONFLICT') {
          throw new SpecSnapshotError('CONFLICT', 'Project content changed before capture publication.');
        }
        throw error;
      }
      await deps.recordHistory?.(ctx, [specSnapshotLockPath(doc), ...capturedImages.map(image => image.name), ...(docUpdated ? [doc] : [])]);
    }

    const after = await load(ctx, doc);
    await assertAuthorized(ctx);
    return { doc, rows: after.rows, captureAvailable: captureAvailable(), captured, failed, docUpdated };
  }

  async function captureThumbnail(ctx: SpecSnapshotContext, file: string): Promise<{ png: Buffer; digest: string }> {
    await assertAuthorized(ctx);
    const fp = await fingerprint(ctx, file);
    if (!fp) throw new SpecSnapshotError('DOC_NOT_FOUND', `Prototype file not found: ${file}`);
    const cacheDir = path.join(path.dirname(projectsRoot), 'prototype-thumbnails', actorHash(ctx).slice(0, 16));
    const cacheFile = path.join(cacheDir, `${fp.digest}.png`);
    try {
      const cached = await fs.readFile(cacheFile);
      if (cached.length > 0) return { png: cached, digest: fp.digest };
    } catch {
      // Cache miss — render and persist below.
    }
    const flightKey = `${cacheDir}/${fp.digest}`;
    let pending = thumbnailInFlight.get(flightKey);
    if (!pending) {
      pending = withThumbnailSlot(async () => {
        try {
          const cachedAgain = await fs.readFile(cacheFile);
          if (cachedAgain.length > 0) return cachedAgain;
        } catch {
          // Proceed with Chromium capture.
        }
        const captured = await withCapturer(ctx, (capture) => capture({
          id: 'thumbnail',
          src: file,
          state: null,
          selector: null,
          viewport: { width: 1280, height: 800 },
        }));
        try {
          await fs.mkdir(cacheDir, { recursive: true });
          const tmpFile = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
          await fs.writeFile(tmpFile, captured.png);
          await fs.rename(tmpFile, cacheFile);
        } catch {
          // Best-effort disk cache; still return rendered PNG.
        }
        return captured.png;
      }).finally(() => {
        if (thumbnailInFlight.get(flightKey) === pending) thumbnailInFlight.delete(flightKey);
      });
      thumbnailInFlight.set(flightKey, pending);
    }
    const png = await pending;
    return { png, digest: fp.digest };
  }

  return { status, sync, withCapturer, withProber, captureAvailable, captureThumbnail };
}

export type SpecSnapshotService = ReturnType<typeof createSpecSnapshotService>;

/** Map a URL a probed page tried to open: a page under the job's preview
 * scope, a foreign http(s) URL, or nothing (another daemon path, a blob). */
export function locateProbeUrl(base: string, raw: string): { file: string; state: string | null } | { externalUrl: string } | null {
  let url: URL, root: URL;
  try { url = new URL(raw); root = new URL(base); } catch { return null; }
  if (url.origin !== root.origin) return /^https?:$/.test(url.protocol) ? { externalUrl: url.href } : null;
  if (!url.pathname.startsWith(root.pathname)) return null;
  let file: string;
  try { file = url.pathname.slice(root.pathname.length).split('/').map(decodeURIComponent).join('/'); } catch { return null; }
  if (!file || file.endsWith('/')) file += 'index.html';
  return /\.html?$/i.test(file) ? { file, state: url.searchParams.get(SPEC_SNAPSHOT_STATE_PARAM) } : null;
}

// ---------------------------------------------------------------------------
// Minimal CDP client over the daemon's system-browser launcher.

interface CdpPending { resolve: (v: any) => void; reject: (e: Error) => void }

async function openCapturer(browserSessions: BrowserSessionService) {
  const session = await browserSessions.create();
  let ws: WebSocket;
  try {
    ws = new WebSocket(session.websocketUrl);
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        ws.removeEventListener('open', opened);
        ws.removeEventListener('error', failed);
        ws.removeEventListener('close', failed);
        error ? reject(error) : resolve();
      };
      const opened = () => finish();
      const failed = () => finish(new Error('could not connect to the headless browser'));
      const timer = setTimeout(() => finish(new Error('timed out connecting to the headless browser')), NAVIGATION_TIMEOUT_MS);
      ws.addEventListener('open', opened, { once: true });
      ws.addEventListener('error', failed, { once: true });
      ws.addEventListener('close', failed, { once: true });
    });
  } catch (error) {
    try { ws!.close(); } catch { /* connection was never acquired */ }
    await browserSessions.close(session.id).catch(() => undefined);
    throw error;
  }
  const pending = new Map<number, CdpPending>();
  const listeners = new Set<(msg: any) => void>();
  let nextId = 1;
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const p = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message ?? 'CDP error'));
      else p.resolve(msg.result);
      return;
    }
    for (const l of listeners) l(msg);
  });
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

  async function capture(url: string, ref: SpecSnapshotRef): Promise<SpecCaptureResult> {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    try {
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      await send('Page.enable', {}, sessionId);
      await send('Emulation.setDeviceMetricsOverride', {
        width: ref.viewport.width, height: ref.viewport.height, deviceScaleFactor: 2, mobile: false,
      }, sessionId);
      const loaded = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(onEvent);
          reject(new Error(`timed out loading ${ref.src}`));
        }, NAVIGATION_TIMEOUT_MS);
        const onEvent = (msg: any) => {
          if (msg.sessionId === sessionId && msg.method === 'Page.loadEventFired') {
            clearTimeout(timer);
            listeners.delete(onEvent);
            resolve();
          }
        };
        listeners.add(onEvent);
      });
      await send('Page.navigate', { url }, sessionId);
      await loaded;
      await new Promise((r) => setTimeout(r, SETTLE_MS));
      let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
      if (ref.selector) {
        const { result } = await send('Runtime.evaluate', {
          // A crop keeps some surrounding context and never shrinks below a
          // readable size: a selector that lands on a tiny trigger (a ⋮
          // button, a one-line banner) would otherwise render as a few
          // pixels that the document then blows up into a blur.
          expression: `(() => { const el = document.querySelector(${JSON.stringify(ref.selector)}); if (!el) return null;
            el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect();
            const pad = ${CROP_PADDING}, minW = ${CROP_MIN_WIDTH}, minH = ${CROP_MIN_HEIGHT};
            const docW = Math.max(document.documentElement.scrollWidth, innerWidth);
            const docH = Math.max(document.documentElement.scrollHeight, innerHeight);
            let x = r.left + scrollX - pad, y = r.top + scrollY - pad;
            let w = r.width + pad * 2, h = r.height + pad * 2;
            if (w < minW) { x -= (minW - w) / 2; w = minW; }
            if (h < minH) { y -= (minH - h) / 2; h = minH; }
            x = Math.max(0, Math.min(x, docW - w)); y = Math.max(0, Math.min(y, docH - h));
            return { x, y, width: Math.min(w, docW), height: Math.min(h, docH), raw: { width: r.width, height: r.height } }; })()`,
          returnByValue: true,
        }, sessionId);
        const rect = result?.value;
        if (!rect || rect.raw.width < 1 || rect.raw.height < 1) {
          throw new Error(`selector not found in ${ref.src}${ref.state ? ` (state ${ref.state})` : ''}: ${ref.selector}`);
        }
        clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 };
      }
      const shot = await send('Page.captureScreenshot', {
        format: 'png',
        ...(clip ? { clip, captureBeyondViewport: true } : {}),
      }, sessionId);
      let anchors: Record<string, SpecSnapshotAnchor | null> | undefined;
      if (ref.anchorIds && ref.anchorIds.length > 0) {
        // Same page load as the picture: the boxes describe these exact pixels.
        const { result } = await send('Runtime.evaluate', {
          expression: specSnapshotAnchorScript(ref.anchorIds, clip ? { x: clip.x, y: clip.y, width: clip.width, height: clip.height } : null),
          returnByValue: true,
        }, sessionId);
        anchors = result?.value && typeof result.value === 'object' ? result.value : {};
      }
      return { png: Buffer.from(shot.data, 'base64'), ...(anchors ? { anchors } : {}) };
    } finally {
      await send('Target.closeTarget', { targetId }).catch(() => undefined);
    }
  }

  /** A page whose own document navigations are cancelled once it loaded, so
   * a click records where it would go instead of leaving. */
  async function probe(url: string, viewport: SpecSnapshotRef['viewport']): Promise<FlowProbePage> {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    let onEvent: ((msg: any) => void) | null = null;
    try {
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      await send('Page.enable', {}, sessionId);
      await send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false }, sessionId);
      const { frameTree } = await send('Page.getFrameTree', {}, sessionId);
      const mainFrame = frameTree?.frame?.id as string | undefined;
      const navigations: string[] = [];
      let loading = true, loaded: (() => void) | null = null;
      onEvent = (msg: any) => {
        if (msg.sessionId !== sessionId) return;
        if (msg.method === 'Page.loadEventFired') loaded?.();
        else if (msg.method === 'Page.javascriptDialogOpening') void send('Page.handleJavaScriptDialog', { accept: false }, sessionId).catch(() => undefined);
        else if (msg.method === 'Fetch.requestPaused') {
          const { requestId, frameId, request } = msg.params ?? {};
          if (loading || frameId !== mainFrame) void send('Fetch.continueRequest', { requestId }, sessionId).catch(() => undefined);
          else {
            if (typeof request?.url === 'string' && navigations.length < 64) navigations.push(request.url);
            void send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }, sessionId).catch(() => undefined);
          }
        }
      };
      listeners.add(onEvent);
      await send('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] }, sessionId);
      const load = async () => {
        loading = true;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => { loaded = null; reject(new Error('timed out loading a Flow page')); }, NAVIGATION_TIMEOUT_MS);
          loaded = () => { clearTimeout(timer); loaded = null; resolve(); };
          send('Page.navigate', { url }, sessionId).catch(error => { clearTimeout(timer); loaded = null; reject(error); });
        });
        await new Promise(resolve => setTimeout(resolve, SETTLE_MS));
        loading = false;
      };
      await load();
      const listener = onEvent;
      return {
        evaluate: async expression => {
          const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
          if (exceptionDetails) throw new Error('Flow probe script failed.');
          return result?.value;
        },
        takeNavigations: () => navigations.splice(0),
        reload: load,
        close: async () => { listeners.delete(listener); await send('Target.closeTarget', { targetId }).catch(() => undefined); },
      };
    } catch (error) {
      if (onEvent) listeners.delete(onEvent);
      await send('Target.closeTarget', { targetId }).catch(() => undefined);
      throw error;
    }
  }

  async function close() {
    try { ws.close(); } catch { /* already closed */ }
    for (const p of pending.values()) p.reject(new Error('browser closed'));
    pending.clear();
    await browserSessions.close(session.id);
  }

  return { capture, probe, close };
}
