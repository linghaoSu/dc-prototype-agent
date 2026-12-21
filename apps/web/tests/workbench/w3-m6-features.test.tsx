// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkbenchApp } from '../../src/workbench/WorkbenchApp';
import { figProjectScreens } from '../../src/workbench/project-prototypes';
import { matchSmartReferences } from '../../src/workbench/checkpoint-store';
import {
  INITIAL_COMMENTS,
  INITIAL_FEATURE_GROUPS,
  INITIAL_PINS,
  INITIAL_REQUIREMENTS,
  INITIAL_SCREENS,
} from '../../src/workbench/seed';
import {
  buildProjectUserFlowGraph,
  DEFAULT_SKETCH_OVERRIDE,
  promotePatternToDesignSystem,
  runRequirementVerification,
} from '../../src/workbench/wave3-engines';

it('isolates identically named FIG boards across requirements and draws only declared links', () => {
  const requirements = ['one', 'two'].map(id => ({
    ...INITIAL_REQUIREMENTS[0]!, id, currentVersion: 1, confirmedDigest: 'confirmed-v1',
    fig: { count: 2, revision: 2, firstScreen: 'list', digest: 'confirmed-v1', pages: [
      { id: 'list', name: '记录列表', links: [{ target: 'detail', label: '查看详情' }] },
      { id: 'detail', name: '详情', links: [] },
    ] },
  }));
  const screens = figProjectScreens(requirements, true);
  const graph = buildProjectUserFlowGraph([], requirements, screens);
  expect(graph.nodes.map(node => node.screenId)).toEqual(['one/list', 'one/detail', 'two/list', 'two/detail']);
  expect(graph.edges.map(edge => [edge.fromScreenId, edge.toScreenId])).toEqual([
    ['one/list', 'one/detail'], ['two/list', 'two/detail'],
  ]);
  expect(figProjectScreens(requirements, false).map(item => item.id)).toEqual(['list', 'detail', 'list', 'detail']);
});

beforeEach(() => {
  window.localStorage.setItem('od.workbench.prefs.v1', JSON.stringify({ locale: 'zh' }));
});

afterEach(() => {
  cleanup();
  window.localStorage?.clear?.();
});

describe('Wave 3 M6 engines', () => {
  it('builds a connected cross-screen User Flow graph per project', () => {
    const projectGroups = INITIAL_FEATURE_GROUPS.filter((g) => g.projectId === 'sample-serving-console');
    const projectReqs = INITIAL_REQUIREMENTS.filter((r) => r.projectId === 'sample-serving-console');
    const projectScreens = INITIAL_SCREENS.filter((s) => s.projectId === 'sample-serving-console');

    const graph = buildProjectUserFlowGraph(projectGroups, projectReqs, projectScreens);
    expect(graph.nodes.length).toBe(projectScreens.length);
    expect(graph.edges.length).toBeGreaterThan(0);
  });

  it('computes traceable Verification report and promotes Sketch patterns back to dce6', () => {
    const req = INITIAL_REQUIREMENTS[0]!;
    const linked = INITIAL_SCREENS.filter(
      (s) => s.reqId === req.id || s.dependencies.some((d) => d.reqId === req.id),
    );
    const report = runRequirementVerification(req, linked, req.draftPrototypeData, INITIAL_COMMENTS, INITIAL_PINS);
    expect(report.items.length).toBe(4);
    expect(report.score).toBeGreaterThanOrEqual(0);
    expect(report.score).toBeLessThanOrEqual(100);

    const promoted = promotePatternToDesignSystem(linked[0]!, {
      ...DEFAULT_SKETCH_OVERRIDE,
      density: 'compact',
      emphasis: 'brand',
      layoutVariant: 'split_drawer',
    });
    expect(promoted.designSystem).toBe('dce6');

    const refs = matchSmartReferences('split_drawer dce6', linked, req.id, undefined, {
      promotedComponents: [promoted],
    });
    expect(refs.some((r) => r.id.startsWith('ref-promoted-'))).toBe(true);
  });
});

describe('Wave 3 M6 UI workflows', () => {
  it('renders Project User Flow Canvas and navigates directly to a clicked screen', () => {
    render(
      <WorkbenchApp
        skipRemoteHydration
        initialRoute={{ page: 'project', projectId: 'sample-serving-console' }}
      />,
    );

    const flowCanvas = screen.getByTestId('wb-userflow-canvas');
    expect(flowCanvas).toBeTruthy();

    fireEvent.click(flowCanvas.querySelector('button.wb-userflow-open')!);
    expect(screen.getByRole('tab', { name: '原型' }).getAttribute('aria-selected')).toBe('true');
  });

  it('displays PRD <-> Prototype Verification report inside ReviewStage', () => {
    render(
      <WorkbenchApp
        skipRemoteHydration
        initialRoute={{
          page: 'requirement',
          projectId: 'sample-serving-console',
          reqId: 'scale-policy',
          mode: 'review',
          version: 'draft',
          screenId: 'scale-settings',
          contextTab: 'ai',
        }}
      />,
    );

    const verification = screen.getByTestId('wb-verification-report');
    expect(verification.textContent).toContain('核验得分');
    expect(verification.textContent).toContain('章节与原型行映射覆盖');
  });

  it('tunes PrototypeStage via Sketch Inspector and promotes pattern into Settings dce6 library', () => {
    render(
      <WorkbenchApp
        skipRemoteHydration
        initialRoute={{
          page: 'requirement',
          projectId: 'sample-serving-console',
          reqId: 'scale-policy',
          mode: 'prototype',
          version: 'draft',
          screenId: 'scale-settings',
          contextTab: 'ai',
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Sketch 微调' }));
    expect(screen.getByTestId('wb-sketch-inspector-panel')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('微调密度'));
    fireEvent.click(screen.getByRole('option', { name: /compact/ }));
    fireEvent.click(screen.getByLabelText('微调强调色'));
    fireEvent.click(screen.getByRole('option', { name: /brand/ }));

    const viewport = document.querySelector('.wb-wireframe-viewport');
    expect(viewport?.getAttribute('data-sketch-density')).toBe('compact');
    expect(viewport?.getAttribute('data-sketch-emphasis')).toBe('brand');

    fireEvent.click(screen.getByRole('button', { name: '一键沉淀至 dce6 设计系统' }));
    expect(screen.getByRole('button', { name: '已沉淀至 dce6 设计系统' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(screen.getByRole('tab', { name: /设计体系/ }));
    expect(screen.getByTestId('wb-dce6-promoted-list')).toBeTruthy();
  });
});
