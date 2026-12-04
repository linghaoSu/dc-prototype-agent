// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InstalledPluginRecord } from '@open-design/contracts';

import { NewAutomationModal } from '../../src/components/NewAutomationModal';
import type { AutomationTemplate } from '../../src/components/NewAutomationModal';
import { I18nProvider } from '../../src/i18n';
import type { SkillSummary } from '../../src/types';
import { listPlugins } from '../../src/state/projects';

vi.mock('../../src/state/projects', () => ({
  listPlugins: vi.fn(),
}));

const plugin: InstalledPluginRecord = {
  id: 'release-plugin',
  title: 'Release Plugin',
  version: '1.0.0',
  trust: 'restricted',
  sourceKind: 'local',
  source: '/plugins/release-plugin',
  capabilitiesGranted: ['prompt:inject'],
  manifest: {
    name: 'release-plugin',
    title: 'Release Plugin',
    version: '1.0.0',
    description: 'Draft release notes.',
  },
  fsPath: '/plugins/release-plugin',
  installedAt: 0,
  updatedAt: 0,
};

const skill: SkillSummary = {
  id: 'memory-refresh',
  name: 'Memory Refresh',
  description: 'Update project memory.',
  triggers: ['memory'],
  mode: 'prototype',
  previewType: 'html',
  designSystemRequired: false,
  defaultFor: [],
  upstream: null,
  hasBody: true,
  examplePrompt: 'Refresh memory',
  aggregatesExamples: false,
};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('NewAutomationModal context picker', () => {
  const templateWithLocalizedTitle: AutomationTemplate = {
    id: 'memory-refresh-template',
    category: 'memory',
    kind: 'routine',
    icon: 'history',
    title: 'Refresh project memory from recent work.',
    description: 'Use recent changes to refresh your memory index.',
    defaultName: 'Memory refresh',
    prompt: 'Use Automation template "memory-refresh-template".',
  };

  const liveArtifactTemplate: AutomationTemplate = {
    id: 'live-artifact-template',
    category: 'memory',
    kind: 'live-artifact',
    icon: 'sparkles',
    title: 'Refresh artifact from recent work.',
    description: 'Use recent changes to refresh an artifact.',
    defaultName: 'Artifact refresh',
    prompt: 'Use Automation template "live-artifact-template".',
  };

  it('picks skills and plugins from @ in the prompt, with no MCP tab', async () => {
    vi.mocked(listPlugins).mockResolvedValue([plugin]);

    render(
      <NewAutomationModal
        open
        templates={[]}
        projects={[]}
        skills={[skill]}
        onClose={() => undefined}
        onSaved={() => undefined}
      />,
    );

    const prompt = screen.getByTestId('automation-modal-prompt') as HTMLTextAreaElement;

    fireEvent.change(prompt, {
      target: { value: 'Run @memory', selectionStart: 'Run @memory'.length },
    });
    const mentionPopover = screen.getByTestId('automation-mention-popover');
    const promptWrap = prompt.closest('.automation-modal__prompt-wrap');
    expect(mentionPopover).toBeTruthy();
    expect(promptWrap?.classList.contains('is-mentioning')).toBe(true);
    expect(mentionPopover.closest('.automation-modal__prompt-wrap')).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Connectors' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'MCP' })).toBeNull();
    fireEvent.mouseDown(screen.getByRole('option', { name: /Memory Refresh/i }));
    expect(prompt.value).toContain('@Memory Refresh');

    await waitFor(() => expect(listPlugins).toHaveBeenCalled());
    fireEvent.change(prompt, {
      target: { value: `${prompt.value} @release`, selectionStart: `${prompt.value} @release`.length },
    });
    fireEvent.mouseDown(screen.getByRole('option', { name: /Release Plugin/i }));
    expect(prompt.value).toContain('@Release Plugin');


    expect(screen.getByTitle('Remove Memory Refresh')).toBeTruthy();
    expect(screen.getByTitle('Remove Release Plugin')).toBeTruthy();
  });

  it('uses template title for picker visibility but seeds default name on selection', () => {
    vi.mocked(listPlugins).mockResolvedValue([]);

    render(
      <NewAutomationModal
        open
        templates={[templateWithLocalizedTitle]}
        projects={[]}
        skills={[]}
        onClose={() => undefined}
        onSaved={() => undefined}
      />,
    );

    const templateTrigger = screen.getByRole('button', { name: 'Use template' });
    fireEvent.click(templateTrigger);
    fireEvent.click(
      screen.getByRole('button', {
        name: /^Refresh project memory from recent work\./,
      }),
    );

    expect((screen.getByTestId('automation-modal-title') as HTMLInputElement).value).toBe('Memory refresh');
  });

  it('localizes template kind labels in the picker', () => {
    vi.mocked(listPlugins).mockResolvedValue([]);

    render(
      <I18nProvider initial="zh-CN">
        <NewAutomationModal
          open
          templates={[liveArtifactTemplate]}
          projects={[]}
          skills={[]}
            onClose={() => undefined}
          onSaved={() => undefined}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '使用模板' }));

    expect(screen.getByText('实时看板')).toBeTruthy();
    expect(screen.queryByText('Live artifact')).toBeNull();
  });
});
