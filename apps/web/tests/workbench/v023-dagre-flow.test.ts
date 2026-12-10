import { describe, expect, it } from 'vitest';
import { computeFallbackLayeredLayout } from '../../src/workbench/components/OverviewDagreFlow';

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
});
