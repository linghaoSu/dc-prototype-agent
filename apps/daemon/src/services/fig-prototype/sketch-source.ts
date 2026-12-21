// Read the operator-selected, read-only design input. No project text, URL,
// uploaded FIG, or user request can choose a file on the daemon host.
import type { FigNavigationPattern } from '@open-design/contracts';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { isAbsolute, dirname, join } from 'node:path';
import JSZip from 'jszip';
import { maxFigArchiveBytes } from './archive-input.js';

export interface SketchLayer {
  _class: string;
  groupBehavior?: number;
  do_objectID: string;
  symbolID?: string;
  name: string;
  frame: { x: number; y: number; width: number; height: number };
  isVisible?: boolean;
  style?: {
    fills?: {
      isEnabled: boolean;
      fillType: number;
      color: { red: number; green: number; blue: number; alpha: number };
      contextSettings?: { opacity: number; blendMode: number };
    }[];
  };
  layers?: SketchLayer[];
  attributedString?: {
    string: string;
    attributes?: { attributes?: { MSAttributedStringFontAttribute?: { attributes?: { size?: number } } } }[];
  };
  overrideValues?: { overrideName: string; value: unknown }[];
}
export function boardBackground(layer: SketchLayer) {
  const fills = layer.style?.fills?.filter((f) => f.isEnabled) ?? [];
  const fill = fills[0];
  if (
    fills.length !== 1 ||
    !fill ||
    fill.fillType !== 0 ||
    fill.color?.alpha !== 1 ||
    (fill.contextSettings?.opacity ?? 1) !== 1 ||
    (fill.contextSettings?.blendMode ?? 0) !== 0
  )
    throw Error('画板底色需要核对原始填充 · ' + layer.name);
  const rgb = [fill.color.red, fill.color.green, fill.color.blue];
  if (!rgb.every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) throw Error('画板颜色值无效');
  return (
    '#' +
    rgb
      .map((n) =>
        Math.round(n * 255)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  );
}
type Pages = Record<string, { name: string; artboards: Record<string, { name: string }> }>;
export const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
async function boundedBody(response: Response, limit: number) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw Error('Sketch 文件服务返回异常');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw Error('Sketch 文件超过大小限制');
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// Only the deployment operator can set the origin. Never forward daemon,
// project, GitLab or Feishu credentials. File Browser in public mode
// issues its own short-lived anonymous session for /api/raw downloads.
async function remoteAsset(endpoint: string, request: typeof fetch, limit: number, label: string) {
  try {
    const url = new URL(endpoint);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash)
      throw Error();
    const init = { redirect: 'error', signal: AbortSignal.timeout(120_000) } as const;
    let response = await request(url, init);
    if (response.status === 401 && url.pathname.startsWith('/api/raw/')) {
      await response.body?.cancel();
      const session = await request(new URL('/api/login', url), {
        ...init,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const token = (await boundedBody(session, 16_384)).toString('utf8').trim();
      if (!token || /[\r\n]/.test(token)) throw Error();
      response = await request(url, { ...init, headers: { 'X-Auth': token } });
    }
    return await boundedBody(response, limit);
  } catch {
    // Even a fetch error can contain a signed URL.
    throw Error('无法下载' + label + '，请检查设计系统源地址、访问权限及文件大小');
  }
}

async function localSketch(file: string) {
  if (!isAbsolute(file) || !/\.sketch$/i.test(file))
    throw Error('原始 Sketch 文件必须是部署侧配置的绝对路径');
  const handle = await open(file, 'r').catch(() => {
    throw Error('无法读取原始 Sketch 文件，请检查设计系统的源文件配置');
  });
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_ARCHIVE_BYTES) throw Error('Sketch 源文件类型或大小不支持');
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

// Verify the actual document for every generation. A cached catalogue is
// never evidence for a placement, and unrelated page edits cannot invalidate
// a verified combination. Keep only a request-local cache of parsed pages.
export async function openSketchSource(
  file: string | undefined = process.env.OD_FIG_SKETCH_FILE,
  endpoint: string | undefined = process.env.OD_FIG_SKETCH_URL,
  request: typeof fetch = fetch,
) {
  if (!file && !endpoint) throw Error('未配置原始 Sketch 文件，无法核对页面与组件的使用先例');
  const bytes = file
    ? await localSketch(file)
    : await remoteAsset(endpoint!, request, MAX_ARCHIVE_BYTES, '原始 Sketch 文件');
  const sha256 = digest(bytes);
  const zip = await JSZip.loadAsync(bytes).catch(() => {
    throw Error('原始 Sketch 不是有效的设计文件');
  });
  async function read<T>(path: string) {
    const file = zip.file(path);
    if (!file) throw Error('原始 Sketch 缺少页面数据');
    try {
      return JSON.parse(await file.async('string')) as T;
    } catch {
      throw Error('无法解析原始 Sketch 页面');
    }
  }
  const pages = (await read<{ pagesAndArtboards: Pages }>('meta.json')).pagesAndArtboards;
  if (!pages || typeof pages !== 'object') throw Error('原始 Sketch 缺少页面目录');
  const loaded = new Map<string, Promise<SketchLayer>>();
  function page(id: string) {
    if (!Object.hasOwn(pages, id)) throw Error('原始 Sketch 中没有指定页面');
    const data = loaded.get(id) ?? read<SketchLayer>('pages/' + id + '.json');
    loaded.set(id, data);
    return data;
  }
  async function board(id: string) {
    const idOfPage = Object.keys(pages).find((key) => Object.hasOwn(pages[key]?.artboards ?? {}, id));
    const result =
      idOfPage &&
      (await page(idOfPage)).layers?.find((item) => item.do_objectID === id && item.isVisible !== false);
    if (!result) throw Error('原始 Sketch 中没有可见画板 · ' + id);
    return { page: idOfPage as string, layer: result };
  }
  // Deployment-only asset. Follow this document's reference, never an archive
  // filename supplied by a client or a fixed ID from a different Sketch file.
  async function iconFont() {
    type Reference = { fontFamilyName?: string; fontData?: { _ref?: string } };
    const doc = await read<{ fontReferences?: Reference[] }>('document.json');
    const ref = doc.fontReferences?.find((f) => f.fontFamilyName === 'DaoCloudIconFont')?.fontData?._ref;
    const entry = ref && /^fonts\/[a-zA-Z0-9_-]+(?:\.ttf)?$/.test(ref) ? zip.file(ref) : null;
    if (!entry) throw Error('Sketch 未嵌入 DaoCloudIconFont');
    const data = await entry.async('nodebuffer');
    if (data.length < 12 || data.length > 4_194_304 || data.readUInt32BE(0) !== 0x00010000) {
      throw Error('Sketch 中的 DaoCloudIconFont 不是可用的 TrueType 字体');
    }
    return data;
  }
  return { sha256, pages, page, board, iconFont };
}
export type SketchSource = Awaited<ReturnType<typeof openSketchSource>>;

export function sketchRect(n: SketchLayer) {
  const { x, y, width, height } = n.frame;
  return [x, y, width, height] as const;
}
export function visiblePlacements(board: SketchLayer) {
  const result: { layer: SketchLayer; path: string[]; x: number; y: number }[] = [];
  function visit(parent: SketchLayer, path: string[], x: number, y: number) {
    for (const layer of parent.layers ?? []) {
      if (layer.isVisible === false) continue;
      const next = [...path, layer.do_objectID],
        left = x + layer.frame.x,
        top = y + layer.frame.y;
      result.push({ layer, path: next, x: left, y: top });
      visit(layer, next, left, top);
    }
  }
  visit(board, [], 0, 0);
  return result;
}

// Do not infer workspace scope or account permissions from product names,
// layer names like "header-w-ws", nor from labels in the page body. Resolve
// nested swaps and visibility in the same order as the placed instance.
export function navigationPattern(
  instance: SketchLayer,
  masters: Map<string, SketchLayer>,
): FigNavigationPattern {
  const root = masters.get(instance.symbolID ?? '');
  // Kpanda places its cluster rail as an original scene group. Its exact
  // group ID and dimensions have already been validated by checkSlot.
  const cluster = instance._class === 'group' && instance.name === 'P-NAV-3rd';
  if (!cluster && !root?.name.startsWith('Navigation /'))
    throw Error('左侧导航必须引用整栏 Navigation Symbol');
  const overrides = new Map<string, unknown>();
  let workspace: 'none' | 'selector' | 'context' = 'none';
  let depth: 'product' | 'detail' = cluster ? 'detail' : 'product';
  const bottom: { heading: string; actions: string[] } = { heading: '', actions: [] };
  function walk(n: SketchLayer, prefix: string, level: number, footer: boolean) {
    if (level > 18) throw Error('导航图层嵌套异常');
    for (const o of n.overrideValues ?? []) {
      const key = prefix + o.overrideName;
      if (!overrides.has(key)) overrides.set(key, o.value);
    }
    const current = n._class === 'symbolInstance' ? masters.get(n.symbolID ?? '') : n;
    if (!current) return;
    for (const c of current.layers ?? []) {
      const path = prefix + c.do_objectID;
      const visible = overrides.get(path + '_isVisible');
      if (visible === undefined ? c.isVisible === false : !Number(visible)) continue;
      const key = overrides.get(path + '_symbolID') ?? c.symbolID;
      if (key === '') continue;
      const child = typeof key === 'string' ? masters.get(key) : c;
      if (!child) continue;
      if (child.name.startsWith('Nav / Header / 2_Nav3')) {
        depth = 'detail';
        if (child.name.includes('_WS-')) workspace = 'context';
      }
      if (child.name === 'Nav / Workspace@Nav2') workspace = 'selector';
      const inFooter = footer || ['Nav-admin', 'Nav-back', 'admin'].includes(child.name);
      if (inFooter && c._class === 'text') {
        const label = overrides.get(path + '_stringValue') ?? c.attributedString?.string;
        if (typeof label === 'string' && label.trim()) {
          if (c.name === 'Title') bottom.actions.push(label);
          else bottom.heading = label;
        }
      }
      if (child.name.startsWith('Icon /')) continue;
      walk(
        typeof key === 'string' && key !== c.symbolID ? { ...c, symbolID: key } : c,
        path + '/',
        level + 1,
        inFooter,
      );
    }
  }
  walk(instance, '', 0, false);
  return { workspace, depth, bottom };
}

// A save to a different page must not retire every verified combination.
// Hash just the original artboard and its transitive Symbol dependencies,
// including Symbol swaps. Keep layer order, overrides and the authored style.
// Position on the Sketch canvas and editor metadata do not affect the UI.
export function designFingerprint(board: SketchLayer, masters: ReadonlyMap<string, SketchLayer>) {
  const ids = new Set<string>();
  const scan = (n: SketchLayer) => {
    if (n._class === 'symbolInstance' && n.symbolID) ids.add(n.symbolID);
    for (const o of n.overrideValues ?? [])
      if (o.overrideName.endsWith('_symbolID') && typeof o.value === 'string' && o.value) ids.add(o.value);
    for (const c of n.layers ?? []) scan(c);
  };
  const ignored = new Set([
    'userInfo',
    'exportOptions',
    'changeIdentifier',
    'expanded',
    'isLocked',
    'horizontalRulerData',
    'verticalRulerData',
  ]);
  const normalized = (root: SketchLayer) => {
    const { frame, ...node } = root;
    return digest(
      JSON.stringify(
        { ...node, frame: { width: frame.width, height: frame.height } },
        (key, value: unknown) => {
          if (ignored.has(key)) return undefined;
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
          }
          return value;
        },
      ),
    );
  };
  const dependencies = new Map<string, string>();
  scan(board);
  for (const id of ids) {
    const m = masters.get(id);
    if (m) scan(m);
    dependencies.set(id, m ? normalized(m) : 'external');
  }
  return digest(
    JSON.stringify([normalized(board), [...dependencies].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]),
  );
}

// The deployment can mount the file from the design-resource repository
// or select a trusted mirror. Only the digest in the shipped placement
// catalogue authorizes the original master set. Do not cache parsed graphs:
// OpenPencil mutates a graph when it creates project instances.
const verifiedAssets = new Map<string, { key: string; bytes: Buffer }>();
async function trustedAsset(
  expected: string,
  file: string | undefined,
  endpoint: string | undefined,
  request: typeof fetch,
  kind: 'fig' | 'json',
  toolbar = false,
) {
  const name = toolbar ? '工具栏样板' : kind === 'fig' ? 'DCE6 组件库' : 'DCE6 Preview';
  const flag = toolbar ? 'OD_FIG_TOOLBAR' : kind === 'fig' ? 'OD_FIG_LIBRARY' : 'OD_FIG_PREVIEW';
  if (!file && !endpoint) throw Error('未配置 ' + name + '，请设置 ' + flag + '_FILE 或 ' + flag + '_URL');
  const key = JSON.stringify([expected, file || endpoint]);
  const hit = verifiedAssets.get(flag);
  if (hit?.key === key) return hit.bytes;
  let bytes: Buffer;
  if (file) {
    if (!isAbsolute(file) || !file.toLowerCase().endsWith('.' + kind))
      throw Error(name + ' 必须是绝对路径的 .' + kind + ' 文件');
    const handle = await open(file, 'r').catch(() => {
      throw Error('无法读取' + name);
    });
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxFigArchiveBytes) throw Error(name + '类型或大小不支持');
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
  } else {
    bytes = await remoteAsset(endpoint!, request, maxFigArchiveBytes, name);
  }
  if (!bytes.length || digest(bytes) !== expected) throw Error(name + '与已验收的母版摘要不一致');
  verifiedAssets.set(flag, { key, bytes });
  return bytes;
}

export async function loadFigLibrary(
  expected: string,
  file: string | undefined = process.env.OD_FIG_LIBRARY_FILE,
  endpoint: string | undefined = process.env.OD_FIG_LIBRARY_URL,
  request: typeof fetch = fetch,
): Promise<ArrayBuffer> {
  return Uint8Array.from(await trustedAsset(expected, file, endpoint, request, 'fig')).buffer;
}

export function loadToolbarFile(expected: string) {
  const env = process.env;
  const endpoint = env.OD_FIG_TOOLBAR_URL;
  const file = env.OD_FIG_TOOLBAR_FILE ||
    (!endpoint && env.OD_FIG_LIBRARY_FILE ? join(dirname(env.OD_FIG_LIBRARY_FILE), 'toolbar.fig') : undefined);
  return trustedAsset(expected, file, endpoint, fetch, 'fig', true);
}

export async function loadPreviewSamples(expected: string) {
  const env = process.env;
  const file =
    env.OD_FIG_PREVIEW_FILE ||
    (!env.OD_FIG_PREVIEW_URL && env.OD_FIG_LIBRARY_FILE
      ? join(dirname(env.OD_FIG_LIBRARY_FILE), 'preview.json')
      : undefined);
  const bytes = await trustedAsset(expected, file, env.OD_FIG_PREVIEW_URL, fetch, 'json');
  return JSON.parse(bytes.toString('utf8')) as unknown;
}
