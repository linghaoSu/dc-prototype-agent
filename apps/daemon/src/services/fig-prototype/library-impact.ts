import {
  isValidRequirementId,
  type FigLibraryImpact,
  type FigLibraryPlan,
  type FigLibraryBatch,
  type FigLibrarySync,
} from '@open-design/contracts';
import type Database from 'better-sqlite3';
import { currentLibrary, figLibrary } from './library-store.js';
import { figStore } from './store.js';
import { libraryRevision } from './codec.js';

function refuse(message: string, status = 400): never {
  throw Object.assign(Error(message), { status, code: status === 409 ? 'CONFLICT' : 'BAD_REQUEST' });
}
function checked(db: Database.Database, expected: string) {
  const release = currentLibrary(db);
  if (!expected || expected !== release.id) refuse('共享库已更新，请重新检查影响范围。', 409);
  return release;
}

export async function libraryImpact(db: Database.Database, project: string, plan: FigLibraryPlan) {
  const now = checked(db, plan?.expected);
  if (
    plan.affected !== undefined &&
    (!Array.isArray(plan.affected) ||
      plan.affected.length > 4096 ||
      plan.affected.some((v) => typeof v !== 'string' || v.length > 100))
  )
    refuse('请选择要对比的母版。');
  const requirements = (
    db
      .prepare('SELECT DISTINCT req_id FROM workbench_fig_versions WHERE project_id=? ORDER BY req_id')
      .pluck()
      .all(project) as string[]
  ).filter(isValidRequirementId);
  if (!requirements.length) return [];
  const catalog = await figLibrary(db).masters(now);
  const ids = new Map(catalog.map((row) => [row.id, row.sourceId]));
  if (plan.affected?.some((id) => !ids.has(id))) refuse('请核对变更的母版。');
  const history = db
    .prepare(
      "SELECT affected,json_extract(summary,'$.revision') AS revision FROM workbench_fig_library_releases ORDER BY sequence DESC",
    )
    .all() as { affected: string; revision: string }[];
  const rows: FigLibraryImpact[] = [];
  for (const requirement of requirements) {
    const doc = await figStore(db, project, requirement).read();
    if (!doc?.library) continue;
    const current = doc.library.current;
    const affected = new Set(plan.affected ?? []);
    let known = current === libraryRevision;
    for (const row of history) {
      if (row.revision === current) {
        known = true;
        break;
      }
      for (const m of JSON.parse(row.affected) as string[]) affected.add(m);
    }
    const sources = new Set([...affected].map((id) => ids.get(id)).filter(Boolean));
    const screens = [...doc.screens, ...(doc.states ?? [])]
      .map((screen) => ({
        id: screen.id,
        name: screen.name,
        instances: screen.elements.filter((e) => {
          const key = e.librarySource?.symbolId ?? e.librarySource?.groupId;
          return e.component && (!known || (key && sources.has(key)));
        }).length,
      }))
      .filter((s) => s.instances > 0);
    const counts = db
      .prepare(
        "SELECT COALESCE(json_array_length(overrides,'$.edits'),0)+COALESCE(json_array_length(overrides,'$.touched'),0) FROM workbench_fig_versions WHERE project_id=? AND req_id=? AND revision=?",
      )
      .pluck()
      .get(project, requirement, doc.revision);
    rows.push({
      project,
      requirement,
      title: doc.title,
      revision: doc.revision,
      current,
      available: now.revision,
      screens,
      preserved: Number(counts) || 0,
      issues: [...doc.library.incompatible, ...doc.conflicts],
      aligned: current === now.revision,
    });
  }
  checked(db, plan.expected);
  return rows;
}

// One authorized project per request. Each checked requirement has its own
// optimistic write, so a simultaneous designer edit cannot be overwritten.
export async function syncProjectLibrary(
  db: Database.Database,
  project: string,
  body: FigLibraryBatch,
  author?: string | null,
) {
  const release = checked(db, body?.expected);
  if (
    !Array.isArray(body.items) ||
    !body.items.length ||
    body.items.length > 100 ||
    body.items.some(
      (row) =>
        !row ||
        typeof row.requirement !== 'string' ||
        !isValidRequirementId(row.requirement) ||
        !Number.isSafeInteger(row.revision) ||
        row.revision < 1,
    ) ||
    new Set(body.items.map((row) => row.requirement)).size !== body.items.length
  )
    refuse('请选择项目内需要更新的需求及对应草稿版本。');
  const rows: FigLibrarySync[] = [];
  for (const { requirement, revision } of body.items) {
    try {
      checked(db, body.expected);
      const store = figStore(db, project, requirement);
      const doc = await store.read();
      if (!doc?.library) refuse('找不到目标 FIG。', 409);
      if (doc.library.current === release.revision) {
        rows.push({ requirement, result: 'aligned', revision: doc.revision });
        continue;
      }
      if (doc.revision !== revision) refuse('草稿已被其他人修改，请刷新后再试。', 409);
      if (doc.library.incompatible.length || doc.conflicts.length)
        refuse('请先解决组件映射或实例冲突。', 409);
      checked(db, body.expected);
      const next = await store.save(
        { action: 'upgrade', expected: revision, libraryRevision: release.revision },
        async () => refuse('同步样式不能替换需求。'),
        author,
      );
      rows.push({ requirement, result: 'updated', revision: next.revision });
    } catch (err) {
      const e = err as { status?: number; message?: string };
      rows.push({
        requirement,
        result: e.status === 409 ? 'conflict' : 'failed',
        message: e.status && e.status < 500 && e.message ? e.message : '同步失败，请重新核对。',
      });
    }
  }
  return rows;
}
