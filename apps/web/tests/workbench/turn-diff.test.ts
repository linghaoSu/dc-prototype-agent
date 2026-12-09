import { describe, expect, it } from 'vitest';
import { formatWorkbenchChatText } from '../../src/workbench/components/ContextPanel';
import { computeRequirementSectionDiff } from '../../src/workbench/components/turn-diff';
import type { RequirementSection } from '../../src/workbench/types';

function makeSection(id: string, key: string, title: string, body: string): RequirementSection {
  return {
    id,
    key,
    title: { zh: title, en: title },
    body: { zh: body, en: body },
  };
}

describe('turn-diff and chat text formatting', () => {
  it('computes added, updated, and removed sections with line diffs', () => {
    const before: RequirementSection[] = [
      makeSection('sec-1', 'intro', '概述', '第一行\n旧说明'),
      makeSection('sec-2', 'legacy', '废弃章节', '待移除'),
    ];
    const after: RequirementSection[] = [
      makeSection('sec-1', 'intro', '概述', '第一行\n新说明\n补充规则'),
      makeSection('sec-3', 'edge', '边界场景', '空态提示\n并发提交'),
    ];

    const diff = computeRequirementSectionDiff(before, after, 'zh');
    expect(diff.added).toBe(1);
    expect(diff.updated).toBe(1);
    expect(diff.removed).toBe(1);
    expect(diff.sections.map((s) => `${s.sectionId}:${s.status}`)).toEqual([
      'sec-1:updated',
      'sec-3:added',
      'sec-2:removed',
    ]);

    const updated = diff.sections[0]!;
    expect(updated.lines).toEqual([
      { kind: 'del', text: '旧说明' },
      { kind: 'add', text: '新说明' },
      { kind: 'add', text: '补充规则' },
    ]);
  });

  it('strips internal <od-done/> markers from assistant chat text', () => {
    const raw = '已核对草稿。<od-done key="f1ab63477ed949ff"/> 已补齐边界情况和权限。';
    expect(formatWorkbenchChatText(raw)).toBe('已核对草稿。 已补齐边界情况和权限。');
  });
});
