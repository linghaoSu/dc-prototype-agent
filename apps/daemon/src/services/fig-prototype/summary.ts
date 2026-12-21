import type Database from 'better-sqlite3';
import type { RequirementSummary } from '@open-design/contracts';

/** Only query the requirements visible to this caller. Each lookup reads
 * the latest revision via the primary key, without projecting a FIG blob. */
export function includeFigSummaries(db: Database.Database, project: string, rows: RequirementSummary[]) {
  if (!rows.length) return;
  const latest = db.prepare(`
    SELECT revision, json_extract(overrides, '$.requirement.digest') AS digest,
           json_extract(overrides, '$.boards.count') AS count,
           json_extract(overrides, '$.boards.firstScreen') AS firstScreen
    FROM workbench_fig_versions
    WHERE project_id = ? AND req_id = ? ORDER BY revision DESC LIMIT 1
  `);
  for (const row of rows) {
    if (row.archived) continue;
    const data = latest.get(project, row.id) as RequirementSummary['fig'];
    if (data?.count && data.firstScreen && data.digest) row.fig = data;
  }
}
