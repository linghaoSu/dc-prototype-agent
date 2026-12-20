import { isDeepStrictEqual } from 'node:util';
import { bindDce6, handoff } from './dce6.js';
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { FigElement, FigChange, FigMutation, FigPrototype, FigScreen } from '@open-design/contracts';
import { composeScreens } from './compose.js';
import { decode, encode, readNative } from './codec.js';

type Row = {
  revision: number;
  created_at: number;
  source: FigPrototype['source'];
  source_digest: string;
  title: string;
  document: Buffer;
  overrides: string;
};
type Source = { title: string; markdown: string };
function refuse(message: string, status = 400): never {
  throw Object.assign(new Error(message), {
    status,
    code: status === 409 ? 'CONFLICT' : status === 404 ? 'REQ_NOT_FOUND' : 'BAD_REQUEST',
  });
}
const limits = {
  x: [0, 1040],
  y: [0, 652],
  width: [8, 1040],
  height: [8, 652],
  fontSize: [8, 72],
  fontWeight: [100, 900],
  radius: [0, 200],
  borderWidth: [0, 16],
} as const;
function validate(change: FigChange, measured = false) {
  if (
    !change ||
    typeof change.id !== 'string' ||
    !change.attributes ||
    typeof change.attributes !== 'object' ||
    Array.isArray(change.attributes)
  )
    refuse('Invalid layer');
  if (change.variant !== undefined && (typeof change.variant !== 'string' || change.variant.length > 64))
    refuse('Invalid variant');
  for (const [key, value] of Object.entries(change.attributes)) {
    if (key === 'fill' || key === 'color' || (measured && key === 'border')) {
      if (measured && value === 'transparent') continue;
      if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) refuse('Invalid color');
    } else if (key === 'text') {
      if (typeof value !== 'string' || !value.trim() || value.length > 256) refuse('Invalid text');
    } else {
      if (!Object.hasOwn(limits, key)) refuse('Unsupported attribute');
      const [min, max] =
        measured && ['x', 'y', 'width', 'height'].includes(key)
          ? [key === 'x' || key === 'y' ? -16384 : 1, 16384]
          : limits[key as keyof typeof limits];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
        refuse('Invalid ' + key);
    }
  }
}

function apply(screens: FigScreen[], edits: FigChange[], regenerating: boolean) {
  const elements = new Map(screens.flatMap((s) => s.elements).map((e) => [e.id, e]));
  const conflicts: string[] = [];
  for (const change of edits) {
    const measured = typeof change?.id === 'string' && change.id.startsWith('dom/');
    validate(change, measured);
    const node = elements.get(change.id);
    if (!node) {
      if (!regenerating) refuse('Layer not found');
      conflicts.push(change.id);
      continue;
    }
    if (change.variant !== undefined) {
      if (!node.component) refuse('A variant requires a component');
      if (change.variant) node.variant = change.variant;
      else delete node.variant;
    }
    if (change.attributes.text && node.name === node.text) node.name = change.attributes.text;
    Object.assign(node, change.attributes);
    if (node.kind === 'panel' && node.text) refuse('Panels do not accept text');
    if (!measured && (node.x + node.width > 1040 || node.y + node.height > 652))
      refuse('Layer exceeds frame bounds');
  }
  return conflicts;
}

// Regeneration history is a journal of requested edits only. Reading a
// revision always derives its design, preview and handoff from the archive.
type Stored = { edits: FigChange[]; native?: boolean };
function state(r: Row): Stored {
  const stored = JSON.parse(r.overrides);
  return Array.isArray(stored) ? { edits: stored } : { edits: stored.edits, native: true };
}

function bindingOf(e: FigElement) {
  const {
    name,
    x,
    y,
    width,
    height,
    radius,
    fill,
    text,
    fontSize,
    fontWeight,
    color,
    border,
    borderWidth,
    ...binding
  } = e;
  return binding;
}

function sceneChanges(screen: FigScreen): FigChange[] {
  return screen.elements.map((e, i) => {
    const {
      id,
      parent,
      x,
      y,
      width,
      height,
      radius,
      fill,
      text,
      fontSize,
      fontWeight,
      color,
      border,
      borderWidth,
    } = e;
    return {
      id,
      ...(i === 0 ? { screen: { file: screen.id, width: screen.width } } : {}),
      ...(parent ? { parent } : {}),
      attributes: {
        x,
        y,
        width,
        height,
        radius,
        fill,
        ...(border && borderWidth ? { border, borderWidth } : {}),
        ...(text ? { text, fontSize, fontWeight, color } : {}),
      },
    };
  });
}

// Never accept component, event, target or code bindings from an uploaded
// archive. Only project visual changes onto previously generated layer ids.
function differences(original: FigScreen[], incoming: FigScreen[]) {
  const changes: FigChange[] = [];
  if (original.length !== incoming.length) refuse('请保留原型画板');
  for (const screen of original) {
    const frame = incoming.find((f) => f.id === screen.id);
    if (
      !frame ||
      frame.width !== screen.width ||
      frame.height !== screen.height ||
      frame.elements.length !== screen.elements.length
    )
      refuse('请保留原型画板尺寸和绑定图层');
    const elements = new Map(frame.elements.map((e) => [e.id, e]));
    if (elements.size !== frame.elements.length) refuse('Duplicate layer');
    for (const el of screen.elements) {
      const updated = elements.get(el.id);
      if (!updated || el.kind !== updated.kind || el.component !== updated.component)
        refuse('请保留原型图层和组件关联');
      if (
        typeof updated.name !== 'string' ||
        updated.name.length > 256 ||
        !isDeepStrictEqual(bindingOf(el), bindingOf(updated))
      )
        refuse('请保留组件属性与图层绑定');
      if (updated.borderWidth !== undefined)
        validate(
          { id: el.id, attributes: { border: updated.border!, borderWidth: updated.borderWidth } },
          true,
        );
      const attributes: FigChange['attributes'] = {};
      for (const key of ['x', 'y', 'width', 'height', 'radius', 'fontSize', 'fontWeight'] as const) {
        const value = Math.round(updated[key]);
        if (value !== el[key]) attributes[key] = value;
      }
      for (const key of ['fill', 'color', 'text'] as const) {
        if (updated[key] !== el[key]) attributes[key] = updated[key];
      }
      if (Object.keys(attributes).length) changes.push({ id: el.id, attributes });
    }
  }
  return changes;
}

function measuredPage(screen: FigScreen, file: string): FigScreen {
  const valid = (n: number, min = 1, max = 16384) => Number.isInteger(n) && n >= min && n <= max;
  if (
    !screen ||
    !valid(screen.width) ||
    !valid(screen.height) ||
    !Array.isArray(screen.elements) ||
    !screen.elements.length ||
    screen.elements.length > 3000
  )
    refuse('Invalid prototype dimensions or layer count');
  const seen = new Set<string>();
  const parents = new Map<string, number>();
  const elements = screen.elements.map((e) => {
    if (
      !e ||
      typeof e.id !== 'string' ||
      !/^dom\/[a-z0-9-]{1,64}$/.test(e.id) ||
      seen.has(e.id) ||
      typeof e.name !== 'string' ||
      e.name.length > 120 ||
      typeof e.text !== 'string' ||
      e.text.length > 4096 ||
      !['panel', 'text', 'button', 'input', 'select'].includes(e.kind)
    )
      refuse('Invalid prototype layer');
    const depth = e.parent ? (parents.get(e.parent) ?? 100) + 1 : 0;
    if (depth > 48 || (e.kind === 'panel' && e.text)) refuse('Invalid prototype nesting');
    seen.add(e.id);
    if (e.kind === 'panel') parents.set(e.id, depth);
    const { id, name, kind, x, y, width, height, radius, fill, color, fontSize, fontWeight, text, parent } =
      e;
    const attrs = { x, y, width, height, radius, fill, color, fontSize, fontWeight };
    validate({ id, attributes: attrs }, true);
    if (e.iconPng !== undefined) {
      if (
        typeof e.iconPng !== 'string' ||
        e.iconPng.length > 65536 ||
        !e.iconPng.startsWith('iVBORw0KGgoAAAANSUhEUg')
      )
        refuse('Invalid glyph');
      const bytes = Buffer.from(e.iconPng, 'base64');
      if (
        bytes.length < 33 ||
        !valid(bytes.readUInt32BE(16), 1, 256) ||
        !valid(bytes.readUInt32BE(20), 1, 256)
      )
        refuse('Invalid glyph size');
    }
    if (e.borderWidth !== undefined)
      validate({ id, attributes: { border: e.border!, borderWidth: e.borderWidth } }, true);
    return {
      id,
      name,
      kind,
      ...attrs,
      text,
      ...(parent ? { parent } : {}),
      ...bindDce6(e),
      ...(e.shadow === true ? { shadow: true } : {}),
      ...(e.clip === true ? { clip: true } : {}),
      ...(e.iconPng ? { iconPng: e.iconPng } : {}),
      ...(e.borderWidth ? { border: e.border, borderWidth: e.borderWidth } : {}),
    };
  });
  return { id: file, name: file, width: screen.width, height: screen.height, elements };
}

export function figStore(db: Database.Database, project: string, requirement: string, file?: unknown) {
  if (
    file !== undefined &&
    (typeof file !== 'string' || file.length > 512 || !file.endsWith('.html') || file.includes('..'))
  )
    refuse('Invalid prototype page');
  const req = file === undefined ? requirement : JSON.stringify([requirement, file]);
  const row = (revision?: number) =>
    db
      .prepare(
        'SELECT * FROM workbench_fig_versions WHERE project_id=? AND req_id=? AND (? IS NULL OR revision=?) ORDER BY revision DESC LIMIT 1',
      )
      .get(project, req, revision ?? null, revision ?? null) as Row | undefined;
  async function view(r: Row): Promise<FigPrototype> {
    const history = db
      .prepare(
        'SELECT revision FROM workbench_fig_versions WHERE project_id=? AND req_id=? ORDER BY revision DESC LIMIT 50',
      )
      .pluck()
      .all(project, req) as number[];
    const stored = state(r);
    const screens = await (file || stored.native ? readNative : decode)(r.document);
    const ids = new Set(screens.flatMap((s) => s.elements.map((e) => e.id)));
    const conflicts = stored.edits.map((c) => c.id).filter((id) => !ids.has(id));
    return {
      revision: r.revision,
      createdAt: r.created_at,
      title: r.title,
      source: r.source,
      sourceDigest: r.source_digest,
      fileBase64: r.document.toString('base64'),
      screens,
      history,
      conflicts,
      ...(file ? { handoff: handoff(screens[0]!), previewChanges: sceneChanges(screens[0]!) } : {}),
    };
  }
  async function read(revision?: number) {
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1))
      refuse('Invalid revision');
    const r = row(revision);
    if (!r && revision !== undefined) refuse('Version not found', 404);
    return r ? view(r) : null;
  }
  async function save(input: FigMutation, load: (source: FigPrototype['source']) => Promise<Source>) {
    const prev = row();
    const check = (latest: Row | undefined) => {
      if ((latest?.revision ?? 0) !== input.expected) refuse('Version changed. Reload before saving.', 409);
    };
    if (!input || !Number.isSafeInteger(input.expected)) refuse('Expected revision required');
    check(prev);
    const revision = input.expected + 1;
    let next: Row;
    const { edits, native }: Stored = prev ? state(prev) : { edits: [] };
    if (file && input.action !== 'capture' && input.action !== 'native' && input.action !== 'restore')
      refuse('Use the live prototype page');
    if (input.action === 'capture' && typeof file === 'string' && !prev) {
      await load('draft');
      const screen = measuredPage(input.screen, file);
      const document = await encode([screen]);
      next = {
        revision,
        created_at: Date.now(),
        title: file,
        source: 'draft',
        source_digest: createHash('sha256').update(JSON.stringify(screen)).digest('hex'),
        document,
        overrides: '[]',
      };
    } else if (input.action === 'generate') {
      if (input.source !== 'draft' && input.source !== 'feishu') refuse('Choose Feishu or draft');
      const { markdown, title } = await load(input.source);
      if (markdown.length > 2_000_000) refuse('Requirement exceeds 2 million characters');
      if (!markdown.trim()) refuse('Requirement is empty');
      const source_digest = createHash('sha256')
        .update(title + '\n' + markdown)
        .digest('hex');
      const screens = composeScreens(markdown, title);
      apply(screens, edits, true);
      next = {
        revision,
        created_at: Date.now(),
        source: input.source,
        source_digest,
        title,
        document: await encode(screens),
        overrides: JSON.stringify(edits),
      };
    } else if (input.action === 'restore' && Number.isSafeInteger(input.revision)) {
      const old = row(input.revision);
      if (!old) refuse('Version not found', 404);
      next = { ...old, revision, created_at: Date.now() };
    } else if ((input.action === 'edit' || input.action === 'native') && prev) {
      const screens = await (file || native ? readNative : decode)(prev.document);
      let document: Buffer | undefined;
      let changes: FigChange[];
      if (input.action === 'native') {
        if (
          typeof input.fileBase64 !== 'string' ||
          input.fileBase64.length > 3900000 ||
          !input.fileBase64.startsWith('UEsDB')
        )
          refuse('Invalid FIG archive');
        document = Buffer.from(input.fileBase64, 'base64');
        const incoming = await readNative(document).catch(() => refuse('无法解析 OpenPencil FIG 文件'));
        changes = differences(screens, incoming);
      } else {
        if (native) refuse('请在 OpenPencil 中编辑此版本');
        changes = input.changes;
        if (!Array.isArray(changes) || !changes.length || changes.length > 500)
          refuse('Expected 1–500 layer changes');
      }
      apply(screens, changes, false);
      for (const change of changes) {
        let item = edits.find((c) => c.id === change.id);
        if (!item) {
          item = { id: change.id, attributes: {} };
          edits.push(item);
        }
        Object.assign(item.attributes, change.attributes);
        if (change.variant !== undefined) item.variant = change.variant;
      }
      next = {
        ...prev,
        revision,
        created_at: Date.now(),
        document: document ?? (await encode(screens)),
        overrides: file ? '[]' : JSON.stringify(document ? { edits, native: true } : edits),
      };
    } else return refuse('Invalid operation or missing document');
    // Read the new archive before the CAS. Do not publish a broken generation.
    const result = await view(next);
    db.transaction(() => {
      check(row());
      db.prepare(
        'INSERT INTO workbench_fig_versions(project_id,req_id,revision,created_at,source,source_digest,title,document,overrides) VALUES(?,?,?,?,?,?,?,?,?)',
      ).run(
        project,
        req,
        revision,
        next.created_at,
        next.source,
        next.source_digest,
        next.title,
        next.document,
        next.overrides,
      );
    })();
    return { ...result, history: [revision, ...result.history].slice(0, 50) };
  }
  return { read, save };
}
