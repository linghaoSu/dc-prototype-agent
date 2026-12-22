import { decodeFigUpload } from './archive-input.js';
import { indexFigBoards } from './summary.js';
import { diffFig } from './diff.js';
import { createProjectionReader } from './projection.js';
import { journalFor, projectRequirement, setLink, type RequirementJournal } from './requirements.js';
import {
  recordNativeChanges,
  sameMaster,
  updateNativeDocument,
  type NativeSelection,
} from './native-edits.js';
import { planUpgrade } from './evolution.js';
import { sceneLibrary } from './scenes.js';
import { isDeepStrictEqual } from 'node:util';
import { bindDce6, projectHandoff } from './dce6.js';
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { parseFigPlan } from '@open-design/contracts';
import type { FigElement, FigChange, FigMutation, FigPrototype, FigScreen } from '@open-design/contracts';
import { openSketchSource } from './sketch-source.js';
import { recordPlan } from './record-plan.js';
import {groupStore} from './groups.js';
import {assembleGroups} from './group-assembly.js';
import { buildRecordScreens, verifyRecordScreens } from './record-assembly.js';
import { assembleFromSource } from './sketch-assembly.js';
import { composeScreens } from './compose.js';
import { readDraft, encode, readNative, prepareDraft } from './codec.js';
import { activeLibraryAsset, currentLibrary } from './library-store.js';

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
  x: [0, 16384],
  y: [0, 16384],
  width: [8, 16384],
  height: [8, 16384],
  fontSize: [8, 72],
  fontWeight: [100, 900],
  radius: [0, 200],
  borderWidth: [0, 16],
} as const;
function validate(change: FigChange, measured = false, sketch = false) {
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
      if ((measured || sketch) && value === 'transparent') continue;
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

const inherited = ['fill', 'color', 'radius', 'fontSize', 'fontWeight'] as const;

// The journal records only explicit instance overrides. Recompute inherited
// appearance from the current master whenever generating or saving the archive.
function apply(screens: FigScreen[], edits: FigChange[], regenerating: boolean) {
  const elements = new Map(screens.flatMap((s) => s.elements).map((e) => [e.id, e]));
  const conflicts: string[] = [];
  for (const change of edits) {
    const measured = typeof change?.id === 'string' && change.id.startsWith('dom/');
    const node = elements.get(change.id);
    validate(change, measured, !!node?.hints?.nativeSymbol);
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
    if (node.kind === 'panel' && node.text && !node.hints?.nativeSymbol) refuse('Panels do not accept text');
    const owner = screens.find((s) => s.elements.includes(node))!;
    if (!measured && (node.x + node.width > owner.width || node.y + node.height > owner.height))
      refuse('Layer exceeds frame bounds');
  }
  for (const edit of edits) {
    if (!edit.masterId) continue;
    const el = elements.get(edit.id);
    const master = elements.get(edit.masterId);
    if (!el) continue;
    el.masterId = edit.masterId;
    if (!master || master.masterId || !master.variant || !sameMaster(master, el)) {
      conflicts.push(edit.id);
      continue;
    }
    el.variant = master.variant;
    for (const key of inherited) {
      if (!Object.hasOwn(edit.attributes, key)) Object.assign(el, { [key]: master[key] });
    }
  }
  return conflicts;
}

// Regeneration history is a journal of requested edits only. Reading a
// revision always derives its design, preview and handoff from the archive.
type Stored = {
  edits: FigChange[];
  native?: boolean;
  touched?: NativeSelection[];
  requirement?: RequirementJournal;
  revisionInfo?: FigPrototype['revisionInfo'];
};
function state(r: Row): Stored {
  const stored = JSON.parse(r.overrides);
  return Array.isArray(stored) ? { edits: stored } : stored;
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
    // Re-derive the drawing and its field positions on every saved FIG.
    // The source, action and component bindings below still require equality.
    nativePreview,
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
      !isDeepStrictEqual(frame.scene, screen.scene) ||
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
        // Fractional Sketch coordinates survive unmodified FIG saves.
        // Rounding all of them writes fictitious changes into the journal.
        if (updated[key] !== el[key]) attributes[key] = Math.round(updated[key]);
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

const readers = new WeakMap<Database.Database, ReturnType<typeof createProjectionReader>>();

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
  // Resolve authorization and the persisted revision before consulting a
  // projection. Conditional review polls do not need to read the FIG blob.
  function currentRevision(revision?: number) {
    const found = db
      .prepare(
        'SELECT revision FROM workbench_fig_versions WHERE project_id=? AND req_id=? AND (? IS NULL OR revision=?) ORDER BY revision DESC LIMIT 1',
      )
      .pluck()
      .get(project, req, revision ?? null, revision ?? null);
    return typeof found === 'number' ? found : undefined;
  }
  function projectScreens(document: Buffer, native: boolean) {
    let reader = readers.get(db);
    if (!reader) {
      reader = createProjectionReader();
      readers.set(db, reader);
    }
    return reader(document, native, native ? readNative : readDraft);
  }
  function libraryStatus(screens: FigScreen[]) {
    const { changes, incompatible, impact } = planUpgrade(screens);
    return {
      current: screens[0]?.libraryRevision ?? 'unversioned',
      available: currentLibrary(db).revision,
      impact,
      incompatible,
      ...(changes.length ? { changes } : {}),
    };
  }
  async function view(r: Row, reopened?: FigScreen[]): Promise<FigPrototype> {
    const history = db
      .prepare(
        'SELECT revision FROM workbench_fig_versions WHERE project_id=? AND req_id=? ORDER BY revision DESC LIMIT 50',
      )
      .pluck()
      .all(project, req) as number[];
    const stored = state(r);
    const screens = reopened ?? (await projectScreens(r.document, !!(file || stored.native)));
    const states = screens.filter((s) => s.scene?.state);
    const pages = screens.filter((s) => !s.scene?.state);
    const ids = new Set(screens.flatMap((s) => s.elements.map((e) => e.id)));
    const conflicts = stored.edits.map((c) => c.id).filter((id) => !ids.has(id));
    const byId = new Map(screens.flatMap((s) => s.elements).map((e) => [e.id, e]));
    for (const el of byId.values()) {
      if (el.masterId) {
        const master = byId.get(el.masterId);
        if (!master?.variant || master.masterId || !sameMaster(master, el)) conflicts.push(el.id);
      }
    }
    return {
      ...(stored.revisionInfo ? { revisionInfo: stored.revisionInfo } : {}),
      ...(stored.requirement ? { requirement: projectRequirement(stored.requirement, screens) } : {}),
      ...(!file ? { library: libraryStatus(screens), sceneLibrary: sceneLibrary(screens) } : {}),
      revision: r.revision,
      createdAt: r.created_at,
      title: r.title,
      source: r.source,
      sourceDigest: r.source_digest,
      fileBase64: r.document.toString('base64'),
      screens: pages,
      ...(states.length ? { states } : {}),
      history,
      conflicts,
      ...projectHandoff(screens),
      ...(file ? { previewChanges: sceneChanges(screens[0]!) } : {}),
    };
  }
  async function read(revision?: number, sourceHash?: unknown) {
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1))
      refuse('Invalid revision');
    if (sourceHash !== undefined) {
      if (
        revision !== undefined ||
        file !== undefined ||
        typeof sourceHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(sourceHash)
      )
        refuse('Choose a requirement digest or a FIG revision');
      // Requirement version numbers and design revisions advance independently.
      const match = db
        .prepare(
          "SELECT * FROM workbench_fig_versions WHERE project_id=? AND req_id=? AND json_extract(overrides,'$.requirement.digest')=? ORDER BY revision DESC LIMIT 1",
        )
        .get(project, req, sourceHash) as Row | undefined;
      return match ? view(match) : null;
    }
    const r = row(revision);
    if (!r && revision !== undefined) refuse('Version not found', 404);
    return r ? view(r) : null;
  }
  async function save(
    input: FigMutation,
    load: (source: FigPrototype['source']) => Promise<Source>,
    author?: string | null,
    checkBaseline?: (digest: string | undefined) => Promise<void>,
  ) {
    const prev = row();
    const check = (latest: Row | undefined) => {
      if ((latest?.revision ?? 0) !== input.expected) refuse('Version changed. Reload before saving.', 409);
    };
    if (!input || !Number.isSafeInteger(input.expected)) refuse('Expected revision required');
    check(prev);
    const release = currentLibrary(db);
    const libraryRevision = release.revision;
    let selected: ReturnType<typeof activeLibraryAsset>;
    const asset = () => (selected ??= activeLibraryAsset(db, release));
    // The planner never receives a file handle or writes this store. Re-check
    // its untrusted output against the persisted revision before applying it.
    const assistant = input.action === 'assistant';
    if (input.action === 'assistant') {
      if (file) refuse('请打开需求的 FIG 原型');
      const current = prev ? await view(prev) : null;
      try {
        const plan = parseFigPlan(input.plan, current, input.scope);
        if (plan.action === 'clarify') refuse(plan.question, 422);
        input =
          plan.action === 'generate'
            ? {
                action: 'generate',
                expected: input.expected,
                source: input.scope.source,
                ...(plan.onlyScreen ? { onlyScreen: plan.onlyScreen } : {}),
                ...(input.scope.expectedDigest ? { expectedDigest: input.scope.expectedDigest } : {}),
              }
            : { action: 'edit', expected: input.expected, changes: plan.changes };
      } catch (error) {
        refuse(error instanceof Error ? error.message : '无法核对 FIG 修改', 422);
      }
    }
    const revision = input.expected + 1;
    let checkGroups: (()=>void)|undefined;
    let next: Row;
    let reopened: FigScreen[] | undefined;
    let protectedBefore: FigPrototype | undefined;
    const { edits, native, touched = [], requirement: source }: Stored = prev ? state(prev) : { edits: [] };
    const isSketch = (screens: FigScreen[]) =>
      !!screens.length &&
      screens.every((s) => s.elements.length > 0 && s.elements.every((e) => e.hints?.nativeSymbol));
    const rebuild = async (screens: FigScreen[]) => {
      // First construct a new archive only from source-verified masters.
      // Then replay the instance associations and original FIG fields.
      if (!isSketch(screens)) {
        apply(screens, edits, true);
        return encode(screens, asset());
      }
      const baseline = screens.map((s) => ({
        ...s,
        elements: s.elements.map((e) => {
          const { variant, masterId, ...base } = e;
          return base;
        }),
      }));
      const bytes = await encode(baseline, asset());
      if (!prev || (!edits.length && !touched.length)) return bytes;
      apply(screens, edits, true);
      return updateNativeDocument(bytes, screens, edits, { previous: prev.document, changes: touched }).catch(
        (e) => refuse(e instanceof Error ? e.message : '请复核更改过的原稿实例', 409),
      );
    };
    if (file && input.action !== 'capture' && input.action !== 'native' && input.action !== 'restore')
      refuse('Use the live prototype page');
    if (input.action === 'capture' && typeof file === 'string' && !prev) {
      await load('draft');
      const screen = measuredPage(input.screen, file);
      const document = await encode([screen], asset());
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
      if (
        prev &&
        (await projectScreens(prev.document, !!native)).some((s) => s.libraryRevision !== libraryRevision)
      )
        refuse('请先确认组件库升级，再重新生成。', 409);
      if (input.source !== 'draft' && input.source !== 'feishu' && input.source !== 'confirmed')
        refuse('Choose Feishu, draft or confirmed');
      if (input.source === 'confirmed' && !input.expectedDigest)
        refuse('请先读取已锁定需求再生成。');
      if (input.onlyScreen !== undefined) {
        if (!prev || typeof input.onlyScreen !== 'string' || !input.onlyScreen) refuse('请选择已有画板');
        protectedBefore = await view(prev);
        const selected = input.onlyScreen;
        if (![...protectedBefore.screens, ...(protectedBefore.states ?? [])].some((s) => s.id === selected))
          refuse('当前版本没有此画板', 409);
      }
      const { markdown, title } = await load(input.source);
      if (markdown.length > 2_000_000) refuse('Requirement exceeds 2 million characters');
      if (!markdown.trim()) refuse('Requirement is empty');
      const requirement = journalFor(markdown, source);
      if (input.expectedDigest !== undefined && input.expectedDigest !== requirement.digest)
        refuse('需求已发生变化，请重新读取正文后再生成。', 409);
      const source_digest = createHash('sha256')
        .update(title + '\n' + markdown)
        .digest('hex');
      let screens: FigScreen[];
      try {
        const original = await openSketchSource();
        if(input.groups){
          const {ids,revision:planRevision,mode}=input.groups;
          if(mode!=='standard'&&mode!=='agent')refuse('请选择样板或 Agent 生成方式');
          if(file||input.onlyScreen||!input.expectedDigest||!Array.isArray(ids)||!ids.length)refuse('请选择已锁定的需求组');
          const groups=groupStore(db,project,req,requirement.digest);
          const spec=groups.read(markdown);
          if(!planRevision||planRevision!==spec.revision)refuse('分组已更新，请重新读取。',409);
          checkGroups=()=>{if(groups.read(markdown).revision!==planRevision)refuse('分组已变更，请刷新。',409)};
          const prior=prev?await projectScreens(prev.document,!!native):[];
          const samePlan=source?.digest===requirement.digest && prior.every(s=>s.scene?.records?.generationMode===mode);
          if(!samePlan){edits.length=0;touched.length=0;}
          const keep=samePlan?prior.flatMap(s=>s.scene?.records?.placeholder?[]:s.scene?.records?.group??[]):[];
          const all=[...new Set([...keep.filter(id=>spec.groups.some(g=>g.id===id&&g.locked)),...ids])];
          if(all.some(id=>!spec.groups.some(g=>g.id===id&&g.locked)))refuse('请先锁定本组和已生成的需求组。',409);
          const program=input.groups.program;
          if(mode==='agent'&&program&&Array.isArray(program.pages)&&samePlan){
            const retained=prior.flatMap(s=>{
              const r=s.scene?.records;
              return r?.directPage&&r.group&&!ids.includes(r.group)&&s.scene?.origin?.sourceDigest===original.sha256?[r.directPage]:[];
            });
            program.pages=[...retained,...program.pages.filter(p=>!retained.some(r=>r.name===p.name))];
          }
          screens=await assembleGroups(original,title,spec,all,mode,program);
        }else{
        const plan = recordPlan(markdown);
        if (plan) screens = await buildRecordScreens(original,plan);
        else {
          screens = composeScreens(markdown, title);
          await assembleFromSource(original, screens);
        }
        }
        await prepareDraft(screens, asset());
      } catch (error) {
        refuse(error instanceof Error ? error.message : '无法解析组件库', 422);
      }
      next = {
        revision,
        created_at: Date.now(),
        source: input.source,
        source_digest,
        title,
        document: await rebuild(screens),
        overrides: JSON.stringify({
          edits,
          requirement,
          ...(touched.length ? { touched, native: true } : {}),
        }),
      };
    } else if (input.action === 'link' && prev && source) {
      const screens = await projectScreens(prev.document, !!native);
      const changed = setLink(source, screens, input.link, input.remove);
      next = {
        ...prev,
        revision,
        created_at: Date.now(),
        overrides: JSON.stringify({ ...state(prev), requirement: changed }),
      };
    } else if (input.action === 'upgrade' && prev) {
      if (input.libraryRevision !== libraryRevision) refuse('组件库已更新，请重新加载', 409);
      const screens = await projectScreens(prev.document, !!native);
      const status = libraryStatus(screens);
      if (status.incompatible.length) refuse('请先处理组件或属性变更 ' + status.incompatible.join(', '), 409);
      if (status.current === libraryRevision) refuse('当前已是最新组件库', 409);
      const migrated = planUpgrade(screens).screens;
      // Native edits do not have an override journal. Preserve their appearance.
      try {
        const original = await openSketchSource();
        // Revalidate the current references on upgrade. Do not overwrite
        // designer-edited text or geometry with the suggested defaults.
        const checked = structuredClone(migrated);
        if (checked.some(s=>s.scene?.records)) await verifyRecordScreens(original,checked);
        else await assembleFromSource(original, checked);
        for (const s of checked) {
          const existing = migrated.find((page) => page.id === s.id);
          if (existing) existing.scene = s.scene!;
          else if (s.scene?.state) migrated.push(s);
          else throw Error('找不到对应的原稿页面');
        }
        if (!native) await prepareDraft(migrated, asset());
      } catch (error) {
        refuse(error instanceof Error ? error.message : '无法核对原稿', 422);
      }
      next = {
        ...prev,
        revision,
        created_at: Date.now(),
        document: await rebuild(migrated),
        overrides: JSON.stringify({
          edits,
          requirement: source,
          ...(touched.length ? { touched, native: true } : {}),
        }),
      };
    } else if (input.action === 'restore' && Number.isSafeInteger(input.revision)) {
      const old = row(input.revision);
      if (!old) refuse('Version not found', 404);
      next = { ...old, revision, created_at: Date.now() };
    } else if (
      (input.action === 'edit' || input.action === 'native' || input.action === 'component') &&
      prev
    ) {
      const screens = await projectScreens(prev.document, !!(file || native));
      const linked = isSketch(screens);
      let retained = touched;
      let document: Buffer | undefined;
      let changes: FigChange[];
      if (input.action === 'component') {
        const nodes = screens.flatMap((s) => s.elements);
        const node = nodes.find((n) => n.id === input.id);
        if (!node?.component || (node.kind === 'panel' && !linked)) refuse('请选择可派生控件');
        let edit = edits.find((e) => e.id === node.id);
        if (!edit) {
          edit = { id: node.id, attributes: {} };
          edits.push(edit);
        }
        if (input.operation === 'derive') {
          if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 64)
            refuse('请输入组件名称');
          if (nodes.some((n) => !n.masterId && n.id !== node.id && n.variant === input.name!.trim()))
            refuse('组件名称重复');
          edit.variant = input.name.trim();
          if (node.masterId)
            for (const key of inherited) Object.assign(edit.attributes, { [key]: node[key] });
          delete node.masterId;
          delete edit.masterId;
        } else if (input.operation === 'attach' || input.operation === 'reset') {
          const master = nodes.find(
            (n) => n.id === (input.operation === 'reset' ? node.masterId : input.masterId),
          );
          if (
            !master?.variant ||
            master.masterId ||
            master.id === node.id ||
            !sameMaster(master, node) ||
            nodes.some((n) => n.masterId === node.id)
          )
            refuse('请选择同类型的母组件，不能循环引用');
          edit.masterId = master.id;
          edit.variant = master.variant;
          for (const key of inherited) delete edit.attributes[key];
        } else if (input.operation === 'detach') {
          if (nodes.some((n) => n.masterId === node.id)) refuse('请先解除实例关联');
          delete edit.masterId;
          delete node.masterId;
          edit.variant = '';
          for (const key of inherited) Object.assign(edit.attributes, { [key]: node[key] });
        } else refuse('未知组件操作');
        changes = [];
      } else if (input.action === 'native') {
        document = decodeFigUpload(input.fileBase64) ?? refuse('Invalid FIG archive');
        const incoming = await readNative(document).catch(() => refuse('无法解析 OpenPencil FIG 文件'));
        changes = differences(screens, incoming);
        if (linked) {
          retained = await recordNativeChanges(prev.document, document, touched).catch((e) =>
            refuse(e instanceof Error ? e.message : '无法核对实例修改'),
          );
        }
        reopened = incoming;
      } else {
        if (native && !linked) refuse('请在 OpenPencil 中编辑此版本');
        changes = input.changes;
        if (!Array.isArray(changes) || !changes.length || changes.length > 500)
          refuse('Expected 1–500 layer changes');
      }
      if (changes.some((c) => c?.masterId !== undefined)) refuse('Use component operations');
      if (linked && input.action === 'edit' && changes.some((c) => c.variant !== undefined))
        refuse('请使用项目组件管理进行派生');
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
      if (input.action === 'component' || (edits.some((e) => e.masterId) && (!linked || !document))) {
        apply(screens, edits, true);
        document = undefined;
        reopened = undefined;
      }
      if (!document && !file && screens.some((s) => s.libraryRevision !== libraryRevision))
        refuse('请先确认组件库升级，再编辑设计稿', 409);
      if (!document && linked) {
        const resetId =
          input.action === 'component' && (input.operation === 'reset' || input.operation === 'attach')
            ? input.id
            : undefined;
        document = await updateNativeDocument(prev.document, screens, edits, undefined, resetId).catch((e) =>
          refuse(e instanceof Error ? e.message : '无法保存项目组件'),
        );
      }
      next = {
        ...prev,
        revision,
        created_at: Date.now(),
        document: document ?? (await encode(screens, asset())),
        overrides: file
          ? '[]'
          : JSON.stringify({
              edits,
              requirement: source,
              ...(document ? { native: true, touched: retained } : {}),
            }),
      };
    } else return refuse('Invalid operation or missing document');
    if (!file)
      next.overrides = JSON.stringify({
        ...state(next),
        revisionInfo: {
          action: input.action,
          ...(assistant ? { assistant: true } : {}),
          ...(input.action === 'generate' && input.onlyScreen ? { onlyScreen: input.onlyScreen } : {}),
          ...(author ? { author } : {}),
          ...(input.action === 'restore' ? { restoredFrom: input.revision } : {}),
        },
      });
    // Read the new archive before the CAS. Do not publish a broken generation.
    const result = await view(next, reopened);
    // Index the verified FIG projection, never the proposed pages. This lets
    // the project list count boards without reopening every FIG on each read.
    if (!file && result.screens.length && result.requirement) {
      next.overrides = JSON.stringify({
        ...state(next),
        boards: indexFigBoards(result.screens, result.requirement.links),
      });
    }
    if (protectedBefore && input.action === 'generate' && input.onlyScreen) {
      // A scoped regeneration is transactional. Re-evaluate the source with
      // its original Sketch placements, including cross-board actions. Never
      // publish a mixture of stale bindings and an apparently current digest.
      const selected = input.onlyScreen;
      const all = [...result.screens, ...(result.states ?? [])];
      if (!all.some((s) => s.id === selected)) refuse('需求中已找不到当前画板，请核对全部页面。', 409);
      const included = new Set([
        selected,
        ...all.filter((s) => s.scene?.deployment?.owner === selected).map((s) => s.id),
      ]);
      const affected = diffFig(protectedBefore, result).changes.filter(
        (change) =>
          !included.has(change.screen) &&
          (change.kind !== 'changed' || change.properties.some((p) => p.property !== 'anchors')),
      );
      if (affected.length)
        refuse(
          '这次更新还会改变其他画板，请核对后生成全部页面 · ' +
            [...new Set(affected.map((row) => row.page))].slice(0, 6).join('、'),
          409,
        );
      if (result.conflicts.length)
        refuse('请先核对无法保留的图层 · ' + result.conflicts.slice(0, 6).join('、'), 409);
    }
    if (assistant && input.action === 'edit') {
      const instances = new Map(
        [...result.screens, ...(result.states ?? [])].flatMap((page) =>
          page.elements.map((e) => [e.id, e] as const),
        ),
      );
      for (const change of input.changes) {
        const instance = instances.get(change.id);
        for (const [key, expected] of Object.entries(change.attributes)) {
          const actual = instance?.[key as keyof FigElement];
          if (
            actual !== expected &&
            !(
              typeof actual === 'string' &&
              typeof expected === 'string' &&
              (key === 'fill' || key === 'color') &&
              actual.toLowerCase() === expected.toLowerCase()
            )
          ) {
            refuse('原始组件未能保留修改，未写入新版本 · ' + change.id + ' / ' + key, 422);
          }
        }
      }
    }
    // Recheck the active baseline after rendering, before the revision CAS.
    if (checkBaseline) await checkBaseline(result.requirement?.digest);
    db.transaction(() => {
      check(row());
      checkGroups?.();
      if (!file && currentLibrary(db).id !== release.id) refuse('组件库已更新，请重新加载后再保存。', 409);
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
  function etag(revision: number) {
    return 'W/"fig-' + revision + '-' + currentLibrary(db).revision + '"';
  }
  return { read, save, currentRevision, etag };
}
