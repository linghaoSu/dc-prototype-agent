// @vitest-environment jsdom
// F14h — picker clarity (scope · version second line), the project's
// design-system dependency chip (follow team / pinned + Upgrade), and the
// Publish sheet's design-system-only "publish as version" request field.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesignSystemSummary, ProjectDesignSystemDependency } from '@open-design/contracts';

import { designSystemOptionMeta } from '../../src/components/DesignSystemPicker';
import { ProjectDesignSystemDependencyChip, designSystemDependencyView } from '../../src/components/ProjectDesignSystemDependencyChip';
import { designSystemVersionRequest } from '../../src/components/DesignSystemVersionOption';
import { I18nProvider } from '../../src/i18n';

afterEach(cleanup);

function gitlabSystem(id: string, workspaceId: string, tag: string | null): DesignSystemSummary {
  return {
    id, title: 'dce6 cloud console', category: 'Product', summary: '', source: 'user',
    gitlab: {
      provider: 'gitlab', kind: 'design-system', backingProjectId: `ds-${id}`, projectId: 7, pathWithNamespace: `${workspaceId}-group/${id}`,
      webUrl: '', defaultBranch: 'main', visibility: 'private', groupId: 1, workspaceId,
      scaffold: { state: 'ready', step: 'own_line', code: null, attempt: 1, updatedAt: 1 } as never,
      latest: tag ? { version: tag === 'v3' ? '3.0.0' : tag.slice(1), tag, commit: 'a'.repeat(40), digest: `sha256:${'0'.repeat(64)}`, publishedAt: 1, publishedBy: { gitlabId: 1, username: 'u' } } : null,
    },
  };
}

describe('designSystemOptionMeta', () => {
  const names = new Map([['ws-a', 'Cloud team'], ['ws-b', 'Console team']]);
  it('two systems with the same title read apart by workspace and version', () => {
    const a = designSystemOptionMeta(gitlabSystem('a', 'ws-a', 'v1.0.0'), { workspaceNames: names, current: null });
    const b = designSystemOptionMeta(gitlabSystem('b', 'ws-b', null), { workspaceNames: names, current: null });
    expect(a).toEqual({ scope: 'Cloud team', version: '1.0.0' });
    expect(b).toEqual({ scope: 'Console team', version: null });
    expect(designSystemOptionMeta(gitlabSystem('c', 'ws-c', 'v3'), { workspaceNames: names, current: null })).toEqual({ scope: 'ws-c-group', version: '3' });
  });
  it('a personal system is "Only me" (null scope), a preset is official', () => {
    expect(designSystemOptionMeta({ id: 'user:x', title: 'X', category: '', summary: '', source: 'user' }, { workspaceNames: names, current: null })).toEqual({ scope: null, version: null });
    expect(designSystemOptionMeta({ id: 'clay', title: 'Clay', category: '', summary: '', source: 'built-in', isEditable: false }, { workspaceNames: names, current: null })).toEqual({ scope: 'official', version: null });
  });
});

describe('designSystemVersionRequest', () => {
  it('is sent only when on and valid; notes are optional', () => {
    expect(designSystemVersionRequest({ enabled: true, version: '1.1.0', notes: ' ', problem: null })).toEqual({ version: '1.1.0' });
    expect(designSystemVersionRequest({ enabled: true, version: '1.1.0', notes: 'n', problem: null })).toEqual({ version: '1.1.0', notes: 'n' });
    expect(designSystemVersionRequest({ enabled: false, version: '1.1.0', notes: '', problem: null })).toBeNull();
    expect(designSystemVersionRequest({ enabled: true, version: '1.0', notes: '', problem: 'invalid' })).toBeNull();
  });
});

const follow: ProjectDesignSystemDependency = { designSystemId: 'acme', mode: 'follow', version: '1.0.0', label: '1.0.0', latest: { version: '1.0.0', label: '1.0.0' }, updateAvailable: false };
const pinned: ProjectDesignSystemDependency = { designSystemId: 'acme', mode: 'pinned', version: '1.0.0', label: '1.0.0', latest: { version: '2.0.0', label: '2.0.0' }, updateAvailable: true };

describe('ProjectDesignSystemDependencyChip', () => {
  it('views', () => {
    expect(designSystemDependencyView(follow)).toEqual({ mode: 'follow', version: '1.0.0', update: null });
    expect(designSystemDependencyView(pinned)).toEqual({ mode: 'pinned', version: '1.0.0', update: '2.0.0' });
    expect(designSystemDependencyView({ ...follow, version: null, label: null }).mode).toBe('follow-pending');
  });

  it('follow team: "跟随团队版本 · 当前 1.0.0", no Upgrade', async () => {
    render(<I18nProvider initial="zh-CN"><ProjectDesignSystemDependencyChip projectId="p1" designSystemId="user:acme" readDependency={async () => follow} /></I18nProvider>);
    expect(await screen.findByTestId('project-ds-dependency-text')).toHaveTextContent('跟随团队版本 · 当前 1.0.0');
    expect(screen.queryByTestId('project-ds-dependency-upgrade')).toBeNull();
  });

  it('pinned with an update: "锁定 1.0.0 · 有新版本 2.0.0" and Upgrade applies the latest to this project, then re-reads', async () => {
    const reads = [pinned, { ...pinned, version: '2.0.0', label: '2.0.0', updateAvailable: false }];
    const upgrade = vi.fn(async () => ({ version: '2.0.0', jobs: [], warnings: [] }));
    render(<I18nProvider initial="zh-CN"><ProjectDesignSystemDependencyChip projectId="p1" designSystemId="acme" readDependency={async () => reads.shift() ?? pinned} upgrade={upgrade as never} /></I18nProvider>);
    expect(await screen.findByTestId('project-ds-dependency-text')).toHaveTextContent('锁定 1.0.0 · 有新版本 2.0.0');
    fireEvent.click(screen.getByTestId('project-ds-dependency-upgrade'));
    await waitFor(() => expect(screen.getByTestId('project-ds-dependency-text')).toHaveTextContent('锁定 2.0.0'));
    expect(upgrade).toHaveBeenCalledWith('acme', { targets: ['p1'], mode: 'apply', version: '2.0.0' }, undefined);
  });

  it('renders nothing without a selection or for a design system outside GitLab', async () => {
    const { container } = render(<I18nProvider initial="en"><ProjectDesignSystemDependencyChip projectId="p1" designSystemId="clay" readDependency={async () => null} /></I18nProvider>);
    await Promise.resolve();
    expect(container.textContent).toBe('');
  });
});
