import { expect, it } from 'vitest';
import { parse } from 'yaml';
import type { FigElement, FigScreen } from '@open-design/contracts';
import {
  cardSource,
  finishedService,
  monitorServices,
  resourceNames,
  retainCard,
  serviceActionAllowed,
  serviceStates,
  serviceYaml,
  upcoming,
} from '../../src/workbench/views/FigServices';
import { syncView } from '../../src/workbench/views/FigSync';
import { yamlComparison } from '../../src/workbench/views/FigYamlComparison';

const base = {
  服务名称: 'model',
  命名空间: 'prod',
  实例数: '3',
  镜像: 'registry/model:v2',
  状态: '可用',
  资源状态: '运行中',
  同步状态: 'Synced',
};

it('binds monitor choices to the correct live row, including duplicate names, changes and a cropped continuation slot', () => {
  const one = { 服务名称: 'shared', 模型访问名称: 'first' };
  const two = { 服务名称: 'shared', 模型访问名称: 'second' };
  const originals = [one, two];
  const fields = (
    [
      ['shared', 'first'],
      ['external', 'second'],
      ['Item', 'Help text'],
    ] as const
  ).flatMap(
    ([name, model], monitorIndex) =>
      [
        { kind: 'text', name: '服务名称', text: name, hints: { monitorIndex } },
        { kind: 'text', name: '模型访问名称', text: model, hints: { monitorIndex } },
      ] as const,
  );
  const visible = monitorServices(fields, originals, originals, '');
  expect(visible.map((option) => option.name)).toEqual(['shared', 'external']);
  expect(monitorServices(fields, originals, originals, 'second')[0]?.row).toBe(two);
  expect(monitorServices(fields, originals, [one], 'external')).toEqual([]);
  const edited = { ...two, 模型访问名称: 'new-model' };
  retainCard(two, edited);
  const created = { 服务名称: 'deployed', 模型访问名称: 'new-model' };
  const updated = monitorServices(fields, originals, [created, edited, one], 'new-model');
  expect(updated.map((item) => item.name)).toEqual(['deployed', 'external']);
  expect(updated[1]?.row).toBe(edited);
});

it('uses the row identity for scheduled sync and deletion across equal names and separate previews', () => {
  const second = { ...base, 命名空间: 'dev' };
  const deleting = { ...second, 资源状态: '更新中' };
  const updating = { ...base, 资源状态: '更新中' };
  retainCard(base, updating, 'sync', 1000);
  retainCard(second, deleting, 'delete', 1400);
  expect(upcoming([{ ...updating }, second])).toBeUndefined();
  expect(upcoming([deleting, updating])).toEqual({ action: 'sync', row: updating, due: 2500 });
  expect(cardSource(deleting)).toBe(second);
  const complete = finishedService(updating)!;
  expect(cardSource(complete)).toBe(base);
  expect(complete).toEqual(base);
  expect(upcoming([complete, deleting])).toEqual({ action: 'delete', row: deleting, due: 2900 });
  expect(finishedService(deleting)).toBeUndefined();
  for (const action of ['sync', 'delete', 'pause'] as const)
    expect(serviceActionAllowed(deleting, action)).toBe(false);
});

it('allows pause only while updating and synchronizes only OutOfSync services', () => {
  expect(serviceActionAllowed(base, 'pause')).toBe(false);
  expect(serviceActionAllowed(base, 'sync')).toBe(false);
  for (const sync of ['Unknown', '', 'Synced']) {
    expect(serviceActionAllowed({ ...base, 同步状态: sync, 资源状态: '运行异常' }, 'sync')).toBe(false);
  }
  const pending = { ...base, 资源状态: '更新中' };
  retainCard(base, pending, 'sync', 0);
  expect(serviceActionAllowed(pending, 'pause')).toBe(true);
  const paused = { ...pending, 资源状态: '资源异常', 同步状态: 'OutofSync' };
  retainCard(pending, paused);
  expect(cardSource(paused)).toBe(base);
  expect(upcoming([paused])).toBeUndefined();
  expect(serviceActionAllowed(paused, 'pause')).toBe(false);
  expect(serviceActionAllowed(paused, 'sync')).toBe(true);
  expect(serviceActionAllowed({ ...paused, 同步状态: ' OutOfSync ' }, 'sync')).toBe(true);
});

it('selects both Sketch exception tags and keeps normal card content when a service recovers', () => {
  const status = {
    scene: { state: 'status' },
    elements: ['OutOfSyncTag', 'UnhealthyTag'].map((section) => ({
      hints: { section },
      nativePreview: { svg: section + '-svg' },
    })),
  } as unknown as FigScreen;
  const screen = { elements: [] } as unknown as FigScreen;
  const paused = { ...base, 资源状态: '资源异常', 同步状态: 'OutofSync' };
  retainCard(base, paused);
  expect(serviceStates(paused, [base], screen, [status], true)).toEqual({
    'resource-icon': { svg: 'UnhealthyTag-svg', from: 'status-tag' },
    'sync-icon': { svg: 'OutOfSyncTag-svg', from: 'status-tag' },
  });
  const restored = { ...base };
  retainCard(paused, restored);
  expect(serviceStates(restored, [base], screen, [status], true)).toEqual({});
});

it('compares resource configurations without leaking run state or template metadata into YAML', () => {
  const previous = { ...base, 镜像: 'registry/model:v1', 实例数: '2', 描述: 'private' };
  const deployment = serviceYaml(base, previous, { kind: 'Deployment', name: 'model-epp' });
  for (const [text, count, image] of [
    [deployment.current, 2, previous.镜像],
    [deployment.target, 3, base.镜像],
  ] as const) {
    expect(parse(text)).toMatchObject({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'model-epp', namespace: 'prod' },
      spec: { replicas: count, template: { spec: { containers: [{ image }] } } },
    });
    expect(text).not.toMatch(/private|镜像|状态|Synced|可用/);
  }
  const values = serviceYaml({ ...base, YAML: 'image: custom' }, previous, {
    kind: 'ConfigMap',
    name: 'model-config',
  });
  expect(parse(values.target).data['values.yaml']).toBe('image: custom');
  expect(parse(parse(values.current).data['values.yaml']).replicas).toBe(2);
});

it('substitutes the complete service stem only at a segment boundary and expands shortened captions', () => {
  const resolve = resourceNames(['old', 'old-inf…', 'old-epp', 'custom'], ['old-inference-gateway'], 'new');
  expect(resolve('old-inf…')).toBe('new-inference-gateway');
  expect(resolve('old')).toBe('new');
  expect(resolve('older')).toBe('older');
  expect(resolve('custom')).toBe('custom');
  expect(resourceNames(['ab', 'ac'], [], 'x')('ab')).toBe('ab');
});

it('keeps the selected resource, accessible names, hit boxes and shifted accordions aligned while filtering', () => {
  const items = ['ConfigMap', 'Service', 'Deployment', 'HTTPRoute'].map((resourceType, index) => ({
    kind: 'button',
    y: 80 + index * 60,
    name: 'reference',
    hints: {
      slot: 'resource-' + index,
      resource: index,
      resourceType,
      resourceName: index ? 'old-epp' : 'old',
      initiallySelected: index === 1,
    },
  })) as unknown as FigElement[];
  const list = {
    id: 'list',
    hints: { section: 'SyncResources' },
    nativePreview: { fields: items },
  } as unknown as FigElement;
  const sections = [
    'SyncCollapsed5',
    'SyncCollapsed4',
    'SyncOpen',
    'SyncRegion',
    'SyncSample',
    'SyncContinuation',
  ].map((section, i) => ({
    id: section,
    hints: { section },
    y: i * 45,
    nativePreview: { fields: [{ parent: section, text: 'old-epp', hints: { slot: 'resource-heading' } }] },
  }));
  const frame = { elements: [list, ...sections] } as unknown as FigScreen;
  const data = syncView(frame, 'new', '');
  expect(data.active).toBe(1);
  expect(data.headers.size).toBe(4);
  expect(new Set(data.headers.values()).size).toBe(4);
  expect(data.headers.get('SyncContinuation')).not.toBe(data.selected);
  const opened = sections[2]!.nativePreview.fields[0] as unknown as FigElement;
  expect(data.heading(opened)).toBe('Service new-epp');
  const select = syncView(frame, 'new', 'Deployment');
  expect(select.active).toBe(2);
  expect(select.aria(select.selected!)).toBe('Deployment new-epp');
  expect(select.hidden.has('resource-1')).toBe(true);
  expect(select.offsets.get('SyncRegion')).toBe(-90);
  expect(select.offsets.get('SyncSample')).toBe(-90);
  expect(select.hidden.has('SyncContinuation')).toBe(true);
  expect(select.project(list).nativePreview!.fields![2]!.y).toBe(items[0]!.y);
  expect(items[2]!.y).toBe(200);
  expect(syncView(frame, 'new', 'no matches', 2).selected).toBeUndefined();
  expect(syncView(frame, 'new', '', 2).active).toBe(2);
});

it('aligns inserted YAML rows and replacements without trimming indentation or losing repeated keys', () => {
  const before = 'spec:\n  cpu: 1\n\n  gpu: 1\nlabels:\n  cpu: 1';
  const after = 'spec:\n  cpu: 2\n  ram: 8\n\n  gpu: 1\nlabels:\n  cpu: 1';
  const { rows, combined } = yamlComparison(before, after);
  expect(rows).toHaveLength(7);
  expect(rows[1]).toMatchObject({
    left: { change: 'remove', number: 2, text: '  cpu: 1' },
    right: { change: 'add', number: 2, text: '  cpu: 2' },
  });
  expect(rows[2]!.left).toBeUndefined();
  expect(rows[4]!.left?.number).toBe(4);
  expect(rows[4]!.right?.number).toBe(5);
  expect(
    combined
      .filter((l) => l.change !== 'add')
      .map((l) => l.text)
      .join('\n'),
  ).toBe(before);
  expect(
    combined
      .filter((l) => l.change !== 'remove')
      .map((l) => l.text)
      .join('\n'),
  ).toBe(after);
});
