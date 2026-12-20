import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { FigChange, FigMutation, FigPrototype, FigScreen } from '@open-design/contracts';
import { composeScreens } from './compose.js';
import { decode, encode } from './codec.js';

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
} as const;
function validate(change: FigChange) {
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
    if (key === 'fill' || key === 'color') {
      if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) refuse('Invalid color');
    } else if (key === 'text') {
      if (typeof value !== 'string' || !value.trim() || value.length > 256) refuse('Invalid text');
    } else {
      if (!Object.hasOwn(limits, key)) refuse('Unsupported attribute');
      const [min, max] = limits[key as keyof typeof limits];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
        refuse('Invalid ' + key);
    }
  }
}

function apply(screens: FigScreen[], edits: FigChange[], regenerating: boolean) {
  const elements = new Map(screens.flatMap((s) => s.elements).map((e) => [e.id, e]));
  const conflicts: string[] = [];
  for (const change of edits) {
    validate(change);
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
    Object.assign(node, change.attributes);
    if (node.kind === 'panel' && node.text) refuse('Panels do not accept text');
    if (node.x + node.width > 1040 || node.y + node.height > 652) refuse('Layer exceeds frame bounds');
  }
  return conflicts;
}

export function figStore(db: Database.Database, project: string, req: string) {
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
    const screens = await decode(r.document);
    const ids = new Set(screens.flatMap((s) => s.elements.map((e) => e.id)));
    const conflicts = (JSON.parse(r.overrides) as FigChange[]).map((c) => c.id).filter((id) => !ids.has(id));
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
    };
  }
  async function read(revision?: number) {
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) refuse('Invalid revision');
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
    const edits: FigChange[] = JSON.parse(prev?.overrides ?? '[]');
    if (input.action === 'generate') {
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
    } else if (input.action === 'edit' && prev) {
      if (!Array.isArray(input.changes) || !input.changes.length || input.changes.length > 500)
        refuse('Expected 1–500 layer changes');
      const screens = await decode(prev.document);
      apply(screens, input.changes, false);
      for (const change of input.changes) {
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
        document: await encode(screens),
        overrides: JSON.stringify(edits),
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
