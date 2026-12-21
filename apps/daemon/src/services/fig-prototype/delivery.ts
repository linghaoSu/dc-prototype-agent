import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  requirementsContentSha,
  type FigDeliveries,
  type FigDelivery,
  type FigDeliverySummary,
  type FigFreezeRequest,
  type FigPrototype,
  type RequirementsVersionSummary,
} from '@open-design/contracts';
import { figStore } from './store.js';

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

function refuse(message: string, status = 409): never {
  throw Object.assign(new Error(message), {
    status,
    code: status === 404 ? 'REQ_NOT_FOUND' : status === 409 ? 'CONFLICT' : 'BAD_REQUEST',
  });
}

export function confirmedBaselines(versions: RequirementsVersionSummary[]): FigDeliveries['confirmed'] {
  return versions
    .filter((v) => (v.state === 'current' || v.state === 'superseded') && !!v.confirmed)
    .map((v) => ({ version: v.version, digest: v.contentSha256 }))
    .sort((a, b) => b.version - a.version);
}

function parseFreeze(input: Partial<FigFreezeRequest> | null): FigFreezeRequest {
  const { revision, requirementVersion, requirementDigest, libraryRevision } = input ?? {};
  if (
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    (requirementVersion !== null &&
      (typeof requirementVersion !== 'number' ||
        !Number.isSafeInteger(requirementVersion) ||
        requirementVersion < 1)) ||
    typeof requirementDigest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(requirementDigest) ||
    typeof libraryRevision !== 'string' ||
    !libraryRevision ||
    libraryRevision.length > 128
  )
    refuse('请选择需求版本、FIG 修订和组件库版本。', 400);
  return { revision, requirementDigest, requirementVersion, libraryRevision };
}

// Persist the component contract once. Later mapping changes must not re-interpret a
// developer's download. The immutable version row already owns the archive bytes.
export function figDeliveries(db: Database.Database, project: string, requirement: string) {
  const scope = [project, requirement] as const;
  function summaries(): FigDeliverySummary[] {
    const rows = db
      .prepare(
        'SELECT summary FROM workbench_fig_deliveries WHERE project_id=? AND req_id=? ORDER BY created_at DESC, id',
      )
      .pluck()
      .all(...scope) as string[];
    return rows.map((item) => JSON.parse(item));
  }

  function read(id: string, includeFig = false): FigDelivery {
    const row = db
      .prepare(
        'SELECT summary, components FROM workbench_fig_deliveries WHERE project_id=? AND req_id=? AND id=?',
      )
      .get(...scope, id) as { summary: string; components: string } | undefined;
    if (!row) refuse('未找到该交付版本。', 404);
    const meta: FigDeliverySummary = JSON.parse(row.summary);
    if (sha(row.components) !== meta.mappingSha256) refuse('交付规格校验失败。');
    const data: FigDelivery = { ...meta, components: JSON.parse(row.components) };
    if (includeFig) {
      const bytes = db
        .prepare('SELECT document FROM workbench_fig_versions WHERE project_id=? AND req_id=? AND revision=?')
        .pluck()
        .get(...scope, meta.revision) as Buffer | undefined;
      if (!bytes || sha(bytes) !== meta.figSha256) refuse('交付 FIG 校验失败。');
      data.fileBase64 = bytes.toString('base64');
    }
    return data;
  }

  async function freeze(
    input: Partial<FigFreezeRequest> | null,
    confirmed: () => Promise<FigDeliveries['confirmed']>,
    latest: (source: FigPrototype['source']) => Promise<string>,
    author?: string | null,
  ): Promise<FigDeliverySummary> {
    const request = parseFreeze(input);
    const id = sha(JSON.stringify([project, requirement, request]));
    const existing = () =>
      db
        .prepare('SELECT summary FROM workbench_fig_deliveries WHERE project_id=? AND req_id=? AND id=?')
        .pluck()
        .get(...scope, id) as string | undefined;
    const previous = existing();
    if (previous) return JSON.parse(previous);
    const { revision, requirementVersion, requirementDigest, libraryRevision } = request;
    const store = figStore(db, project, requirement);
    const doc = await store.read(revision);
    if (!doc) refuse('找不到选择的 FIG 修订。', 404);
    if (
      !doc.requirement ||
      doc.requirement.digest !== requirementDigest ||
      doc.library?.current !== libraryRevision
    )
      refuse('需求或组件库版本与 FIG 不一致，请重新选择。');
    if (doc.conflicts.length || doc.requirement.unresolved.length)
      refuse('请先核对冲突图层和失效的需求关联。');
    const screens = [...doc.screens, ...(doc.states ?? [])];
    if (!screens.length || screens.some((s) => s.libraryRevision !== libraryRevision))
      refuse('画板未使用同一组件库版本。');
    if (requirementVersion === null) {
      if (
        store.currentRevision() !== revision ||
        requirementsContentSha(await latest(doc.source)) !== requirementDigest
      )
        refuse('需求或 FIG 有更新，请重新查看差异后再交付。');
    } else if (
      !(await confirmed()).some((v) => v.version === requirementVersion && v.digest === requirementDigest)
    ) {
      refuse('所选需求尚未确认或与 FIG 使用的正文不符。');
    }
    const unmapped = new Set<string>();
    for (const s of screens)
      for (const root of s.elements)
        for (const e of [root, ...(root.nativePreview?.fields ?? [])]) {
          const key = e.designKey || e.component;
          if (key && doc.handoffIndex?.[e.id] === undefined) unmapped.add(key);
        }
    const components = JSON.stringify(doc.handoff ?? []);
    const summary: FigDeliverySummary = {
      ...request,
      id,
      title: doc.title,
      source: doc.source,
      createdAt: Date.now(),
      ...(author ? { author } : {}),
      figSha256: sha(Buffer.from(doc.fileBase64, 'base64')),
      mappingSha256: sha(components),
      componentCount: doc.handoff?.length ?? 0,
      unmapped: [...unmapped].sort(),
    };
    return db
      .transaction(() => {
        const concurrent = existing();
        if (concurrent) return JSON.parse(concurrent) as FigDeliverySummary;
        if (requirementVersion === null && store.currentRevision() !== revision)
          refuse('FIG 已更新，请重新确认。');
        db.prepare(
          'INSERT INTO workbench_fig_deliveries(project_id,req_id,id,revision,created_at,summary,components) VALUES (?,?,?,?,?,?,?)',
        ).run(...scope, id, revision, summary.createdAt, JSON.stringify(summary), components);
        return summary;
      })
      .immediate();
  }
  return { summaries, read, freeze };
}
