import { describe, expect, it } from 'vitest';
import {
  computeFallbackLayeredLayout,
  computeGroupedDagreLayout,
  filterBusinessFlowEdges,
} from '../../src/workbench/components/OverviewDagreFlow';

describe('v0.2.3 OverviewDagreFlow layered layout', () => {
  it('lays out directed chains left-to-right in LR mode', () => {
    const pos = computeFallbackLayeredLayout(
      ['index.html', 'tests.html', 'test-create.html', 'test.html'],
      [
        { fromScreenId: 'index.html', toScreenId: 'tests.html' },
        { fromScreenId: 'tests.html', toScreenId: 'test-create.html' },
        { fromScreenId: 'test-create.html', toScreenId: 'test.html' },
      ],
      'LR',
    );
    expect(pos['index.html']!.x).toBeLessThan(pos['tests.html']!.x);
    expect(pos['tests.html']!.x).toBeLessThan(pos['test-create.html']!.x);
    expect(pos['test-create.html']!.x).toBeLessThan(pos['test.html']!.x);
  });

  it('lays out directed chains top-to-bottom in TB mode', () => {
    const pos = computeFallbackLayeredLayout(
      ['index.html', 'tests.html', 'test.html'],
      [
        { fromScreenId: 'index.html', toScreenId: 'tests.html' },
        { fromScreenId: 'tests.html', toScreenId: 'test.html' },
      ],
      'TB',
    );
    expect(pos['index.html']!.y).toBeLessThan(pos['tests.html']!.y);
    expect(pos['tests.html']!.y).toBeLessThan(pos['test.html']!.y);
  });

  it('arranges 0-edge graphs in a compact multi-column grid instead of a single column', () => {
    const ids = ['a.html', 'b.html', 'c.html', 'd.html', 'e.html'];
    const pos = computeFallbackLayeredLayout(ids, [], 'LR');
    expect(pos['a.html']!.y).toBe(pos['b.html']!.y);
    expect(pos['b.html']!.x).toBeGreaterThan(pos['a.html']!.x);
    expect(pos['e.html']!.y).toBeGreaterThan(pos['a.html']!.y);
  });

  it('filters global sidebar nav edges by default while keeping business transitions', () => {
    const { kept, hiddenGlobalCount } = filterBusinessFlowEdges(
      [
        { id: '1', fromScreenId: 'index.html', toScreenId: 'deploy.html', label: { zh: '新建部署', en: 'Deploy' }, kind: 'primary' },
        { id: '2', fromScreenId: 'index.html', toScreenId: 'monitoring.html', label: { zh: '服务观测', en: 'Monitoring' }, kind: 'global' },
        { id: '3', fromScreenId: 'deploy.html', toScreenId: 'index.html', label: { zh: '返回', en: 'Back' }, kind: 'back' },
      ],
      'zh',
      false,
    );
    expect(hiddenGlobalCount).toBe(1);
    expect(kept.map((e) => e.id)).toEqual(['1', '3']);
  });

  it('clusters nodes inside non-overlapping requirement group containers', () => {
    const { positions, boxes } = computeGroupedDagreLayout(
      [
        { key: 'req-a', reqId: 'req-a', title: '模型服务', nodeIds: ['index.html', 'deploy.html'] },
        { key: 'req-b', reqId: 'req-b', title: '模型测试', nodeIds: ['tests.html', 'test.html'] },
      ],
      [
        { fromScreenId: 'index.html', toScreenId: 'deploy.html' },
        { fromScreenId: 'tests.html', toScreenId: 'test.html' },
      ],
      'LR',
    );
    expect(boxes).toHaveLength(2);
    expect(positions['index.html']!.x).toBeLessThan(positions['deploy.html']!.x);
    expect(boxes[0]!.x + boxes[0]!.width).toBeLessThan(boxes[1]!.x);
  });
});
