import type Database from 'better-sqlite3';
import { checkGroups, type FigGroups, type FigGroupRequest } from '@open-design/contracts';

export function groupStore(db: Database.Database, project: string, req: string, digest: string) {
  const key = [project, req, digest];
  function read(_body: string): FigGroups {
    const row = db
      .prepare('SELECT plan,revision FROM workbench_fig_groups WHERE project_id=? AND req_id=? AND digest=?')
      .get(...key) as { revision: number; plan: string } | undefined;
    return { digest, revision: row?.revision ?? 0, groups: row ? JSON.parse(row.plan) : [] };
  }
  const save = db.transaction((body: string, input: FigGroupRequest) => {
    const current = read(body);
    if (input?.digest !== digest || input.revision !== current.revision)
      throw Error('分组或正文已更新，请重新读取');
    if (input.operation === 'save') {
      const groups = checkGroups(input.groups, body);
      for (const old of current.groups)
        if (old.locked && JSON.stringify(groups.find((g) => g.id === old.id)) !== JSON.stringify(old))
          throw Error('请先解锁「' + old.name + '」');
      if (groups.some((g) => g.locked && !current.groups.some((o) => o.id === g.id && o.locked)))
        throw Error('请先保存再锁定');
      current.groups = groups;
    } else {
      if (input.operation !== 'lock' && input.operation !== 'unlock') throw Error('未知分组操作');
      const targets = current.groups.filter((g) => input.id === '*' || input.id === g.id);
      if (!targets.length) throw Error('请先保存分组');
      for (const group of targets) group.locked = input.operation === 'lock';
    }
    db.prepare(
      'INSERT INTO workbench_fig_groups(project_id,req_id,digest,revision,plan) VALUES(?,?,?,?,?) ON CONFLICT(project_id,req_id,digest) DO UPDATE SET revision=excluded.revision,plan=excluded.plan',
    ).run(...key, ++current.revision, JSON.stringify(current.groups));
    return current;
  });
  return { read, save: (body: string, input: FigGroupRequest) => save(body, input) };
}
