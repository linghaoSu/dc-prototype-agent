// H4 acceptance 4 — the capturer measures the document's `data-od-anchors`
// in the same page load as the picture, records them in the snapshot lock,
// and the renderer places the numbered pins at those fractions. The CDP side
// is a fake socket whose `Runtime.evaluate` runs the capturer's exact
// expression inside a JSDOM copy of the page (geometry stubbed per element),
// so the measured script, the lock shape and the pin arithmetic are all real.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECT_DOCUMENT_PATH,
  extractProjectSpecSectionHtml,
  parseSpecSnapshotLock,
  renderProjectSpecHtml,
  specSnapshotLockPath,
} from '@open-design/contracts';

import * as browserSessionModule from '../../src/browser-sessions.js';
import { readProjectFile, writeProjectFile } from '../../src/projects.js';
import { createSpecSnapshotService } from '../../src/services/spec-snapshots.js';
import { ORDER_PAGE, ORDER_PAGE_HTML, APPROVE_PAGE, APPROVE_PAGE_HTML, buildDaemonFixtureSpec } from './fixture.js';

// jsdom ships no types; the other daemon DOM tests load it the same way.
type JsdomWindow = { eval: (expression: string) => unknown; close: () => void; Element: { prototype: { getBoundingClientRect: () => unknown; getAttribute?: unknown } } };
type JsdomInstance = { window: JsdomWindow & Record<string, unknown> };
const { JSDOM } = createRequire(import.meta.url)('jsdom') as { JSDOM: new (html: string, options: Record<string, unknown>) => JsdomInstance };

const PROJECT = 'proj-spec-anchors';
const VIEWPORT = { width: 1440, height: 900 };
/** Where the stubbed layout puts each identified element (CSS px, document coordinates). */
const RECTS: Record<string, { left: number; top: number; width: number; height: number }> = {
  'status-filter': { left: 40, top: 40, width: 200, height: 32 },
  'approve-note-input': { left: 40, top: 300, width: 400, height: 90 },
  'agree-btn': { left: 40, top: 2000, width: 80, height: 32 }, // below the fold: not visible in a viewport capture
};

function pngStub(): string {
  const png = Buffer.alloc(24);
  png.write('\x89PNG\r\n\x1a\n', 0, 'latin1');
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'latin1');
  png.writeUInt32BE(VIEWPORT.width * 2, 16);
  png.writeUInt32BE(VIEWPORT.height * 2, 20);
  return png.toString('base64');
}

function pageDom(html: string): JsdomInstance {
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  Object.defineProperty(window, 'innerWidth', { value: VIEWPORT.width, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: VIEWPORT.height, configurable: true });
  Object.defineProperty(window, 'scrollX', { value: 0, configurable: true });
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
  window.Element.prototype.getBoundingClientRect = function getBoundingClientRect(this: { getAttribute: (name: string) => string | null }) {
    const id = this.getAttribute('data-od-id') ?? '';
    const rect = RECTS[id] ?? { left: 0, top: 0, width: 0, height: 0 };
    return { ...rect, x: rect.left, y: rect.top, right: rect.left + rect.width, bottom: rect.top + rect.height, toJSON: () => rect };
  };
  return dom;
}

describe('snapshot anchors (capturer → lock → pins)', () => {
  let root: string;
  let evaluated: string[];
  let dom: JsdomInstance | null;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'od-spec-anchors-'));
    evaluated = [];
    dom = null;
    await mkdir(path.join(root, PROJECT, 'pages'), { recursive: true });
    await mkdir(path.join(root, PROJECT, 'docs'), { recursive: true });
    await writeFile(path.join(root, PROJECT, ORDER_PAGE), ORDER_PAGE_HTML);
    await writeFile(path.join(root, PROJECT, APPROVE_PAGE), APPROVE_PAGE_HTML);
  });
  afterEach(async () => {
    vi.restoreAllMocks(); vi.unstubAllGlobals();
    dom?.window.close();
    await rm(root, { recursive: true, force: true });
  });

  it('records a box for every requested anchor (null when off-picture) and the renderer pins exactly those', async () => {
    vi.spyOn(browserSessionModule, 'findBrowserExecutable').mockReturnValue('/test/browser');
    class FakeSocket extends EventTarget {
      constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
      close = vi.fn();
      send(raw: string) {
        const command = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown>; sessionId?: string };
        const reply = (result: unknown) => queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: command.id, result }) })));
        const event = (method: string, params: unknown) => queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params, sessionId: command.sessionId }) })));
        switch (command.method) {
          case 'Target.createTarget': return reply({ targetId: 'target-1' });
          case 'Target.attachToTarget': return reply({ sessionId: 'session-1' });
          case 'Page.navigate': {
            const url = String(command.params.url);
            dom = pageDom(url.includes('approve') ? APPROVE_PAGE_HTML : ORDER_PAGE_HTML);
            reply({ frameId: 'frame-1' });
            return event('Page.loadEventFired', { timestamp: 1 });
          }
          case 'Runtime.evaluate': {
            const expression = String(command.params.expression);
            evaluated.push(expression);
            return reply({ result: { type: 'object', value: dom!.window.eval(expression) } });
          }
          case 'Page.captureScreenshot': return reply({ data: pngStub() });
          default: return reply({});
        }
      }
    }
    vi.stubGlobal('WebSocket', FakeSocket);

    const spec = buildDaemonFixtureSpec({ projectId: PROJECT, versionId: null, flowSourceDigest: 'd', orderNodeId: 'n1', approveNodeId: 'n2' });
    // The order screen also pins the below-the-fold button through the state machine's trigger list.
    spec.screens[0]!.sections.annotations!.body.items.push({ n: 3, elementId: 'agree-btn', label: '同意', note: '提交。', anchor: 'present' });
    const document = renderProjectSpecHtml({ spec, snapshotLock: null, diagrams: {}, lang: 'zh-CN' });
    await writeFile(path.join(root, PROJECT, PROJECT_DOCUMENT_PATH), document);
    expect(document).toContain('data-od-anchors="status-filter approve-note-input agree-btn"');

    const svc = createSpecSnapshotService({
      projectsRoot: root,
      browserSessions: { create: async () => ({ id: 'browser-1', websocketUrl: 'ws://127.0.0.1:9' }), close: async () => true } as never,
      readProjectFile: readProjectFile as never, writeProjectFile: writeProjectFile as never,
      previewScopes: { mint: () => 'scope-1', revoke: () => undefined },
      daemonUrl: () => 'http://127.0.0.1:9',
    });
    const ctx = { projectId: PROJECT, metadata: null, actor: null, workspace: null };
    const result = await svc.sync(ctx, { doc: PROJECT_DOCUMENT_PATH, ids: ['order-list'] });
    expect(result.failed).toEqual([]);
    expect(result.captured).toEqual(['order-list']);
    // One measurement per capture, over exactly the ids the figure declared, against the viewport frame.
    expect(evaluated).toHaveLength(1);
    expect(evaluated[0]).toContain('const ids = ["status-filter","approve-note-input","agree-btn"];');

    const lock = parseSpecSnapshotLock(await readFile(path.join(root, PROJECT, specSnapshotLockPath(PROJECT_DOCUMENT_PATH)), 'utf8'), PROJECT_DOCUMENT_PATH);
    const entry = lock!.entries.find((e) => e.id === 'order-list')!;
    const frac = (css: number, total: number) => Math.round((css / total) * 10000) / 10000;
    expect(entry.anchors).toEqual({
      'status-filter': { x: frac(40, 1440), y: frac(40, 900), w: frac(200, 1440), h: frac(32, 900) },
      'approve-note-input': { x: frac(40, 1440), y: frac(300, 900), w: frac(400, 1440), h: frac(90, 900) },
      'agree-btn': null,
    });
    expect(result.rows.find((row) => row.ref.id === 'order-list')!.status).toBe('fresh');

    // Re-rendering from JSON + lock places pins 1 and 2 at the element centres and leaves 3 unpinned.
    const rendered = renderProjectSpecHtml({ spec, snapshotLock: lock, diagrams: {}, lang: 'zh-CN' });
    const annotations = extractProjectSpecSectionHtml(rendered, 'screen.order-list.annotations')!;
    const centre = (box: { x: number; y: number; w: number; h: number }) => `left:${(Math.round((box.x + box.w / 2) * 10000) / 100).toFixed(2)}%;top:${(Math.round((box.y + box.h / 2) * 10000) / 100).toFixed(2)}%`;
    expect(annotations).toContain(`data-od-spec-pin="1" data-od-id-ref="status-filter" style="${centre(entry.anchors!['status-filter']!)}"`);
    expect(annotations).toContain(`data-od-spec-pin="2" data-od-id-ref="approve-note-input" style="${centre(entry.anchors!['approve-note-input']!)}"`);
    // And those are the element centres: (40 + 100) / 1440 and (40 + 16) / 900 for pin 1.
    expect(annotations).toContain('style="left:9.73%;top:6.22%"');
    expect(annotations).not.toContain('data-od-spec-pin="3"');
    expect(annotations).toContain('data-od-spec-pin-row="3"><td><span class="pin-ref">3</span></td><td>同意</td><td>提交。 <span class="muted">（图中未显示）</span>');
  });
});
