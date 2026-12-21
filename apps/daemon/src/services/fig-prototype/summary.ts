import type Database from 'better-sqlite3';
import type { FeishuPageRefEntry, FigLink, FigScreen, RequirementSummary } from '@open-design/contracts';

/** An index for read-only navigation. All names and transitions come from the
 * reopened file. States stay inside the player, never as standalone pages. */
export function indexFigBoards(screens: FigScreen[], links: readonly FigLink[]) {
  const pages = new Set(screens.map(screen => screen.id));
  const entries = screens.map(({id, name, elements}) => {
    const targets = new Map<string, string>();
    for (const element of elements) {
      for (const { target, label } of [...(element.links ?? []), { target: element.target, label: element.name }]) {
        if (target && target !== id && pages.has(target) && !targets.has(target)) targets.set(target, label);
      }
    }
    return { id, name, links: Array.from(targets, ([target, label]) => ({ target, label })) };
  });
  // Keep the document anchors separate from the project-wide navigation
  // payload. Only the authorized requirement reader needs these for drift.
  const refs = entries.map(({ id, name }) => {
    const anchors = links.filter(link => link.screen === id);
    const sectionIds = Array.from(new Set(anchors.map(link => link.section)));
    const blockIds = Array.from(new Set(anchors.flatMap(link => link.block ? [link.block.id] : [])));
    return {
      file: entries.some(entry => entry.name === name && entry.id !== id) ? name + ' · ' + id : name,
      sectionIds, blockIds, granular: sectionIds.length > 0, docVersion: null,
      feishuRef: null, feishuRefs: [],
    } satisfies FeishuPageRefEntry;
  });
  return { count: entries.length, firstScreen: entries[0]?.id, pages: entries, refs };
}

export function figBoardRefs(db: Database.Database, project: string, req: string): FeishuPageRefEntry[] | null {
  const row = db.prepare(`SELECT json_extract(overrides, '$.boards.refs') AS refs
    FROM workbench_fig_versions WHERE project_id = ? AND req_id = ?
    ORDER BY revision DESC LIMIT 1`).get(project, req) as { refs: string | null } | undefined;
  if (!row) return null;
  return row.refs ? JSON.parse(row.refs) as FeishuPageRefEntry[] : [];
}

/** Only query the requirements visible to this caller. Each lookup reads
 * the latest revision via the primary key, without projecting a FIG blob. */
export function includeFigSummaries(db: Database.Database, project: string, rows: RequirementSummary[]) {
  if (!rows.length) return;
  const latest = db.prepare(`
    SELECT revision, json_extract(overrides, '$.requirement.digest') AS digest,
           json_extract(overrides, '$.boards.count') AS count,
           json_extract(overrides, '$.boards.firstScreen') AS firstScreen,
           json_extract(overrides, '$.boards.pages') AS pages
    FROM workbench_fig_versions
    WHERE project_id = ? AND req_id = ? ORDER BY revision DESC LIMIT 1
  `);
  for (const row of rows) {
    if (row.archived) continue;
    const data = latest.get(project, row.id) as
      (Omit<NonNullable<RequirementSummary['fig']>, 'pages'> & { pages: string | null }) | undefined;
    if (!data?.count || !data.firstScreen || !data.digest || !data.pages) continue;
    const pages = JSON.parse(data.pages) as NonNullable<RequirementSummary['fig']>['pages'];
    if (Array.isArray(pages) && pages.length === data.count) row.fig = { ...data, pages };
  }
}
