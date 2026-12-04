// #9 — Flow saves stay versions (B9), but every human list folds them into one
// "canvas snapshots" row. `--json` keeps every version and file.

import { describe, expect, it } from 'vitest';
import { exampleProjectHistoryResponse, exampleProjectVersionSummary, type ProjectVersionId, type ProjectVersionSummary, type PublishPreflight } from '@open-design/contracts';

import { formatHistory, formatPreflight, formatVersionFiles } from '../../src/services/project-history/cli-format.js';
import { summaryFor, type RawCommit } from '../../src/services/project-history/read.js';
import { parseCommitMessage } from '../../src/services/project-history/message.js';

const PNG = `od-flow/images/${'a'.repeat(64)}.png`;
const raw = (sha: string): RawCommit => ({ sha, parents: [], authorTime: 1, authorName: 'Ada', authorEmail: 'ada@example.test', message: 'update prototype Flow', parsed: parseCommitMessage('chore: update prototype Flow') });
const deps = { git: {} as never, productName: 'Design Loom', productEmail: 'loom@example.test' };

describe('canvas snapshot versions', () => {
  it('marks a version whose changes are all Flow files, and only that one', () => {
    const flowOnly = summaryFor(raw('a'.repeat(40)), [{ path: 'od-flow/flow.json', status: 'modified', kind: 'other' }, { path: PNG, status: 'added', kind: 'image' }] as never, null, deps);
    expect(flowOnly.canvasSnapshot).toBe(true);
    const mixed = summaryFor(raw('b'.repeat(40)), [{ path: 'od-flow/flow.json', status: 'modified', kind: 'other' }, { path: 'index.html', status: 'modified', kind: 'html' }] as never, null, deps);
    expect(mixed.canvasSnapshot).toBeUndefined();
    expect(summaryFor(raw('c'.repeat(40)), [], null, deps).canvasSnapshot).toBeUndefined();
  });

  it('human history folds 9 canvas versions and keeps 2 page versions: 3 rows', () => {
    const at = (i: number) => 1_800_000_000_000 - i * 60_000;
    const versions: ProjectVersionSummary[] = Array.from({ length: 11 }, (_, i) => ({
      ...exampleProjectVersionSummary, versionId: String(i).repeat(40).slice(0, 40) as ProjectVersionId, createdAt: at(i), isCurrent: i === 0,
      title: i === 3 || i === 8 ? `edit page ${i}` : 'update prototype Flow', ...(i === 3 || i === 8 ? {} : { canvasSnapshot: true as const }),
    }));
    const out = formatHistory({ ...exampleProjectHistoryResponse, versions, nextCursor: null }, at(0)).split('\n');
    expect(out).toHaveLength(3);
    expect(out[0]).toContain('Canvas snapshots ×9');
    expect(out[0]).toContain(versions[0]!.versionId);
    expect(out[1]).toContain('edit page 3');
    expect(out[2]).toContain('edit page 8');
    expect(out.join('\n')).not.toContain('update prototype Flow');
  });

  it('publish plan and version files fold Flow files into one row', () => {
    const pre = { aheadOfTeam: 2, behindTeam: 0, clashes: [], review: null, policy: { mergePolicy: 'direct_merge', requiredApprovals: 0 },
      changes: [{ path: 'index.html', status: 'M', kind: 'page' }, { path: 'od-flow/flow.json', status: 'M', kind: 'asset' }, { path: PNG, status: 'A', kind: 'asset' }] } as unknown as PublishPreflight;
    const plan = formatPreflight(pre, 'Team');
    expect(plan).toContain('changed  index.html');
    expect(plan).toContain('Canvas snapshots ×2');
    expect(plan).not.toContain('od-flow/');
    expect(formatVersionFiles([{ path: 'od-flow/flow.json', status: 'modified', kind: 'other' }, { path: 'a.html', status: 'added', kind: 'html' }] as never))
      .toEqual(['  added    a.html', '  canvas   Canvas snapshots ×1']);
  });
});
