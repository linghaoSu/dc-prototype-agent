import type { FigElement, FigLink, FigScreen } from '@open-design/contracts';
import { expect, it } from 'vitest';
import { journalFor, projectRequirement, setLink } from '../../src/services/fig-prototype/requirements.js';

const label = (id: string, name: string): FigElement => ({
  id,
  name,
  text: name,
  kind: 'text',
  x: 0,
  y: 0,
  width: 80,
  height: 32,
  fill: 'transparent',
  color: '#333333',
  fontSize: 14,
  fontWeight: 400,
  radius: 0,
});
const page: FigScreen = {
  id: 'deploy',
  name: '新建部署',
  width: 1440,
  height: 2300,
  elements: [
    label('deploy/page-header', '新建部署'),
    {
      ...label('deploy/base', '基本信息'),
      nativePreview: { svg: '', controls: [], fields: [label('deploy/cluster', '目标集群')] },
    },
  ],
};
const source = '## 新建部署\n### 环境配置\n选择目标集群。\n\n需要访问权限。\n### 参数说明\n更多参数';
const link: FigLink = {
  section: '新建部署',
  block: { granularity: 'subheading', id: '新建部署::b1' },
  screen: 'deploy',
  node: 'deploy/cluster',
};

it('anchors by source evidence and resolves a manual nested field against the exact revision', () => {
  const doc = journalFor(source);
  expect(projectRequirement(doc, [page]).links).toContainEqual({ ...link, origin: 'source' });
  const saved = setLink(doc, [page], link);
  expect(projectRequirement(saved, [page]).links[0]).toEqual({ ...link, origin: 'manual' });
  const regenerated = journalFor(source.replace('### 环境', '### 新段落\n说明\n### 环境'), saved);
  expect(projectRequirement(regenerated, [page]).links[0]).toMatchObject({
    node: link.node,
    origin: 'manual',
    block: { id: '新建部署::b2' },
  });
  const moved = setLink(
    regenerated,
    [page],
    { ...link, block: { ...link.block!, id: '新建部署::b2' } },
    true,
  );
  expect(moved.choices).toHaveLength(1);
  expect(
    projectRequirement(moved, [page]).links.some(
      (l) => l.node === link.node && l.block?.id === '新建部署::b2',
    ),
  ).toBe(false);
  const changed = journalFor(source.replace('环境配置', '其他场景'), saved);
  expect(projectRequirement(changed, [page]).unresolved).toEqual([link]);
  expect(projectRequirement(saved, []).unresolved).toEqual([link]);
  const removed = setLink(saved, [page], link, true);
  expect(projectRequirement(removed, [page]).links.some((x) => x.node === link.node && x.block)).toBe(false);
  expect(projectRequirement(doc, [page]).links).toContainEqual({ ...link, origin: 'source' });
});

it('rejects forged anchors, missing layers and other screens and keeps block granularities distinct', () => {
  const doc = journalFor(source);
  for (const invalid of [
    { section: 'other' },
    { screen: 'missing' },
    { node: 'other' },
    { block: { id: 'xxx', granularity: 'block' } },
  ]) {
    expect(() => setLink(doc, [page], { ...link, ...invalid } as FigLink)).toThrow('不存在');
  }
  const atomic = setLink(doc, [page], { ...link, block: { granularity: 'block', id: '新建部署::b1' } });
  const projected = projectRequirement(atomic, [page]);
  expect(projected.links[0]?.block?.granularity).toBe('block');
  expect(projected.links).toContainEqual({ ...link, origin: 'source' });
  expect(projectRequirement(journalFor('## 其他\n### 无关联\n没有依据'), [page]).links).toEqual([]);
});
