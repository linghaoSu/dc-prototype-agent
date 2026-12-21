import type { FigNavigationPattern, FigPrecedent, FigSceneOrigin } from '@open-design/contracts';
import { expect, it } from 'vitest';
import { referenceMatches } from '../../src/workbench/views/FigPrecedents';

const navigation = (
  workspace: FigNavigationPattern['workspace'],
  ...actions: string[]
): FigNavigationPattern => ({ depth: 'product', workspace, bottom: { heading: '', actions } });
function sample(board: string, focus: string, nav?: FigNavigationPattern): FigPrecedent {
  return {
    product: 'Amamba',
    section: '示例',
    board,
    focus,
    navigation: nav,
    label: board,
    note: '工具链列表',
    parts: [
      { role: '表格', label: '列表', path: ['页面', '内容区'], symbolId: 'ABC123', rect: [10, 10, 700, 280] },
    ],
  };
}
const nav = navigation('selector', '管理员视图');
const examples = [
  sample('independent', 'drawer'),
  sample('none', 'list', navigation('none')),
  sample('context', 'detail', { ...navigation('context'), depth: 'detail' }),
  sample('workspace', 'detail', nav),
  sample('origin', 'list', nav),
];
const evidence: FigSceneOrigin = {
  navigation: nav,
  width: 1440,
  height: 800,
  sourceDigest: 'example',
  page: 'demo',
  patterns: ['list'],
  placements: [],
};

it('separates workspace, object context and independent examples without treating unknown as no workspace', () => {
  const results = (filter: Parameters<typeof referenceMatches>[3]) =>
    referenceMatches(examples, undefined, '', filter).map((m) => m.example.board);
  expect(results('selector')).toEqual(['workspace', 'origin']);
  expect(results('context')).toEqual(['context']);
  expect(results('none')).toEqual(['none']);
  expect(results('independent')).toEqual(['independent']);
  expect(results('bottom')).toEqual(['workspace', 'origin']);
});

it('searches original symbol paths and ranks same board, layout and navigation without altering the library', () => {
  const origin = { board: 'origin', evidence };
  const results = (q: string) => referenceMatches(examples, origin, q, 'all').map((m) => m.example.board);
  expect(results('aMaMba  内容区 abc123').slice(0, 3)).toEqual(['origin', 'none', 'workspace']);
  expect(results('工具链 管理员视图')).toEqual(['origin', 'workspace']);
  expect(results('管理员视图 无工作空间')).toEqual([]);
  expect(examples[0]?.board).toBe('independent');
});
