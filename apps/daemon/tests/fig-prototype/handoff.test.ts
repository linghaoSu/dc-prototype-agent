import type { FigElement, FigScreen } from '@open-design/contracts';
import { expect, it } from 'vitest';
import { bindDce6, projectHandoff } from '../../src/services/fig-prototype/dce6.js';

function element(id: string, designKey: string, attrs: Partial<FigElement> = {}): FigElement {
  const e: FigElement = {
    id,
    designKey,
    kind: 'panel',
    name: 'sample',
    text: '',
    color: '#000000',
    x: 0,
    y: 0,
    width: 200,
    height: 30,
    radius: 0,
    fill: '#ffffff',
    fontSize: 14,
    fontWeight: 400,
    ...attrs,
  };
  return { ...e, ...bindDce6(e) };
}

function page(id: string, ...elements: FigElement[]): FigScreen {
  return { id, name: 'sample', width: 1440, height: 900, elements };
}

it('indexes augmented props by layer while deduplicating only identical public specs', () => {
  const nav = (id: string, selected: boolean) =>
    element(id, 'core/nav', {
      nativePreview: {
        svg: '',
        controls: [
          {
            action: 'navigate',
            link: { label: '模板', target: 'private-target' },
            selected,
            x: 1,
            y: 1,
            width: 10,
            height: 10,
          },
        ],
      },
    });
  const field = element('private-table/pager', 'core/pagination', {
    hints: { total: 7, pageSize: 5, currentPage: 1 },
  });
  const columns = [{ id: 'task', header: '任务', defaultWidth: 180 }];
  const table = element('private-table', 'core/table', {
    nativePreview: { svg: '', controls: [], fields: [field], columns },
  });
  const { handoff, handoffIndex } = projectHandoff([
    page('private-page', nav('private-nav', true), table),
    page('private-other', nav('private-copy', true), nav('private-inactive', false)),
  ]);
  expect(handoff).toHaveLength(4);
  expect(handoffIndex['private-nav']).toBe(handoffIndex['private-copy']);
  const spec = (id: string) => handoff[handoffIndex[id]!];
  expect(spec('private-nav')?.props.activeOpened).toEqual(['0']);
  expect(spec('private-inactive')?.props.activeOpened).toEqual([]);
  expect(spec('private-table')).toMatchObject({ props: { columns }, bindings: ['data'] });
  expect(spec(field.id)).toMatchObject({
    component: 'dao-pagination',
    props: { total: 7, pageSize: 5, currentPage: 1 },
    events: ['page-change', 'size-change'],
  });
  expect(JSON.stringify(handoff)).not.toContain('private-');
});

it('binds select data through DaoOption without exporting private values or an options prop', () => {
  const select = element('filter', 'core/select', {
    kind: 'select',
    options: ['private-option'],
    initialValue: 'private-value',
  });
  const { handoff } = projectHandoff([page('board', select)]);
  expect(handoff).toMatchObject([
    {
      package: '@dao-style/core',
      component: 'dao-select',
      bindings: ['modelValue'],
      events: ['update:modelValue'],
      children: [
        { package: '@dao-style/core', component: 'dao-option', props: {}, bindings: ['label', 'value'] },
      ],
    },
  ]);
  expect(JSON.stringify(handoff)).not.toMatch(/private-|options/);
});

it('separates DOM listeners from declared component events', () => {
  const { handoff } = projectHandoff([
    page('board', ...['button', 'text-button', 'action-icon'].map((tag) => element(tag, 'core/' + tag))),
  ]);
  expect(handoff).toHaveLength(3);
  for (const spec of handoff) {
    expect(spec.nativeEvents).toEqual(['click']);
    expect(spec.events).toBeUndefined();
  }
});

it('exports the current footer labels and clicks from the FIG into the corresponding button slots', () => {
  const box = { x: 0, y: 0, width: 120, height: 32 };
  const e = element('footer', 'extend/step-layout', {
    text: 'Deploy now',
    nativePreview: {
      svg: '',
      controls: [
        { action: 'navigate', ...box, link: { label: 'Cancel', target: 'private-target' } },
        { action: 'navigate', ...box, link: { label: 'View YAML', command: 'yaml' } },
        { action: 'activate', ...box },
      ],
    },
  });
  const { handoff } = projectHandoff([page('example', e)]);
  const children = handoff[0]!.children!;
  expect(children.map((c) => [c.props.type, c.slots?.default, c.nativeEvents])).toEqual([
    ['ghost', 'Cancel', ['click']],
    ['secondary', 'View YAML', ['click']],
    ['primary', 'Deploy now', ['click']],
  ]);
  expect(JSON.stringify(handoff)).not.toContain('private-target');
});
