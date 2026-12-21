import { expect, it } from 'vitest';
import type { FigElement, FigScreen } from '@open-design/contracts';
import { decode, encode } from '../../src/services/fig-prototype/codec.js';
import { bindDce6 } from '../../src/services/fig-prototype/dce6.js';
import frames from '../../src/services/fig-prototype/dce6-frames.json' with { type: 'json' };
import {
  compatibleState,
  interactionStates,
  stateSource,
  stateTemplates,
} from '../../src/services/fig-prototype/sketch-states.js';

const master = (kind: string) => frames.entries.find((f) => f.kind === kind)!;

function fixture(template: (typeof stateTemplates)[number]): FigScreen {
  const id = 'state-' + template.state;
  const elements = template.parts.map((section) => {
    const entry = master(section);
    if (!entry.groupId || !entry.designKey) throw Error('Missing original group ' + section);
    const control: FigElement = {
      id: id + '/' + section,
      name: section === 'RetryOption' ? '重新配置测试项' : entry.name,
      kind: 'panel',
      text: '',
      x: 0,
      y: 0,
      width: entry.width,
      height: entry.height,
      fill: 'transparent',
      color: '#333333',
      radius: 0,
      fontSize: 13,
      fontWeight: 400,
      designKey: entry.designKey,
      hints: {
        nativeSymbol: true,
        sketchGroupID: entry.groupId,
        section,
        interactionState: template.state,
        interactionDialog: section.endsWith('Dialog'),
        ...(section === 'RetryDialog' ? { repeatPitch: 70 } : {}),
      },
    };
    return Object.assign(control, bindDce6(control));
  });
  const { width, height } = elements[0]!;
  return {
    id,
    name: template.name,
    width,
    height,
    elements,
    scene: { state: template.state, board: template.board, terms: [template.name] },
  };
}

it('binds interactions by the placed business group, not by a filename or label', () => {
  const states = (kind?: string) =>
    interactionStates([
      {
        id: 'service-tests',
        name: '服务测试任务',
        width: 100,
        height: 100,
        elements: [{ hints: kind ? { sketchGroupID: master(kind).groupId } : {} } as FigElement],
      },
    ]).map((s) => s.state);
  expect(states()).toEqual([]);
  expect(states('ServiceTopology')).toEqual(['sync', 'pause', 'status', 'delete']);
  expect(states('ModelTests')).toEqual(['retry', 'delete']);
  expect(states('TemplateCard')).toEqual(['delete']);
  for (const template of stateTemplates) {
    const screen = fixture(template);
    expect(compatibleState(screen)).toBe(true);
    expect(compatibleState({ ...screen, elements: screen.elements.slice(1) })).toBe(false);
    expect(compatibleState({ ...screen, scene: { ...screen.scene!, board: 'unrelated' } })).toBe(false);
    if (template.parts.includes('TaskBackdrop')) {
      expect(stateSource(template, 'TaskBackdrop')).toBe(
        stateTemplates.find((s) => s.state === 'delete')!.board,
      );
    }
  }
});

it('round-trips interaction frames including their original dialog instances and shaped Chinese overrides', async () => {
  const reopened = await decode(await encode(stateTemplates.map(fixture)));
  expect(reopened.map((s) => s.scene?.state)).toEqual(stateTemplates.map((t) => t.state));
  const ids = new Set<string>();
  for (const screen of reopened) {
    expect(compatibleState(screen)).toBe(true);
    for (const e of screen.elements) {
      const section = String(e.hints?.section);
      expect(e.librarySource?.groupId).toBe(master(section).groupId);
      const svg = e.nativePreview!.svg;
      expect(svg).not.toContain('id="loom');
      if (section === 'YamlDialog') {
        // The Sketch master contains exactly one image fill for sample
        // code. Its text viewport is the only replaceable region.
        expect(svg.match(/<image\b/g)).toHaveLength(1);
        expect(svg).toContain('width="940" height="473"');
        expect(svg).toContain('data-loom-slot="yaml-body"');
        expect(svg).toContain('<title>YAML 预览</title>');
        expect(svg).toContain('<title>关闭</title>');
        const controls = e.nativePreview!.fields!;
        expect(controls.filter((f) => f.hints?.closeYaml)).toHaveLength(2);
        expect(controls.find((f) => f.hints?.yamlPreview)).toMatchObject({ width: 600, height: 419 });
      } else if (section === 'SyncSample' || section === 'SyncContinuation') {
        expect(svg.match(/<image\b/g)).toHaveLength(1);
        expect(svg).toContain('data-loom-slot="yaml-comparison"');
        const editor = e.nativePreview!.fields!.find((f) => f.hints?.slot === 'yaml-comparison')!;
        expect(editor).toMatchObject({
          component: 'dao-code-editor',
          props: { language: 'yaml', readonly: true },
          x: section === 'SyncSample' ? 0 : 20,
          y: section === 'SyncSample' ? 0 : 80,
          width: 1020,
        });
        expect(editor.height).toBeCloseTo(441.679, 2);
        if (section === 'SyncContinuation') {
          expect(e.height).toBe(135);
          expect(svg).toContain('clip-path');
          expect(svg).toContain('data-loom-slot="resource-heading"');
        }
      } else expect(svg).not.toMatch(/<image\b/);
      if (section === 'ConfirmDialog') {
        expect(svg).toContain('<title>确认暂停当前服务的更新？');
        expect(svg).not.toMatch(/<text\b/);
      }
      if (section === 'RetryOption') expect(svg).toContain('<title>重新配置测试项</title>');
      if (section === 'SyncResources') {
        expect(svg).toContain('data-loom-slot="resource-selected-bar"');
        expect(e.nativePreview!.fields!.filter((f) => f.hints?.initiallySelected)).toHaveLength(1);
      }
      if (section.startsWith('SyncCollapsed') || section === 'SyncOpen') {
        expect(svg).toContain('data-loom-slot="resource-arrow"');
        const label = e.nativePreview!.fields!.find((f) => f.hints?.slot === 'resource-heading')!;
        expect(label.x + label.width).toBeLessThanOrEqual(e.width);
      }
      for (const child of [e, ...(e.nativePreview!.fields ?? [])]) {
        expect(ids.has(child.id), child.id).toBe(false);
        ids.add(child.id);
      }
    }
  }
}, 60_000);
