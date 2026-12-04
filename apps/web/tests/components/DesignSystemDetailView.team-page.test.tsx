// @vitest-environment jsdom
// F14h one entry — `/design-systems/<id>` of a design system that lives in
// GitLab renders its own page with the team-version card on top instead of
// redirecting into the backing `ds-<id>` project; Edit opens that project on
// demand. Local design systems keep the redirect.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesignSystemDetail } from '@open-design/contracts';

const mocks = vi.hoisted(() => ({
  fetchDesignSystem: vi.fn(),
  ensureDesignSystemWorkspace: vi.fn(),
  card: vi.fn(),
}));

vi.mock('../../src/collab/useWorkspaceContext', () => ({
  useWorkspaceContext: () => ({ context: null, loading: false }),
}));
vi.mock('../../src/components/DesignSystemTeamVersionCard', () => ({
  DesignSystemTeamVersionCard: (props: { designSystemId: string }) => {
    mocks.card(props);
    return <div data-testid="ds-team-version-card">{props.designSystemId}</div>;
  },
}));
vi.mock('../../src/providers/registry', async () => {
  const actual = await vi.importActual<typeof import('../../src/providers/registry')>('../../src/providers/registry');
  return {
    ...actual,
    fetchDesignSystem: mocks.fetchDesignSystem,
    fetchDesignSystemRevisions: vi.fn(async () => []),
    ensureDesignSystemWorkspace: mocks.ensureDesignSystemWorkspace,
    fetchProjectDesignSystemPackageAudit: vi.fn(async () => null),
  };
});

import { DesignSystemDetailView } from '../../src/components/DesignSystemFlow';
import type { AppConfig } from '../../src/types';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const team: DesignSystemDetail = {
  id: 'user:acme', title: 'Acme DS', category: 'Custom', summary: '', swatches: [], surface: 'web', body: '# Acme\n',
  source: 'user', status: 'published', isEditable: true,
  gitlab: {
    provider: 'gitlab', kind: 'design-system', backingProjectId: 'ds-acme', projectId: 7, pathWithNamespace: 'g/acme', webUrl: '',
    defaultBranch: 'main', visibility: 'private', groupId: 1, workspaceId: 'ws-1',
    scaffold: { state: 'ready', step: 'own_line', code: null, attempt: 1, updatedAt: 1 } as never, latest: null,
  },
};

describe('DesignSystemDetailView — team page', () => {
  it('a GitLab design system renders the team-version card at the top and never redirects; Edit opens the backing project', async () => {
    mocks.fetchDesignSystem.mockResolvedValue(team);
    const onOpenProject = vi.fn();
    render(<DesignSystemDetailView id="user:acme" selectedId={null} config={{ mode: 'daemon', agentId: 'a' } as AppConfig} agents={[]} onBack={() => {}} onSetDefault={() => {}} onOpenProject={onOpenProject} />);
    const page = await screen.findByTestId('ds-team-page');
    const card = screen.getByTestId('ds-team-version-card');
    expect(page.contains(card)).toBe(true);
    expect(screen.getByTestId('ds-team-page-title').textContent).toBe('Acme DS');
    await waitFor(() => expect(mocks.card).toHaveBeenCalled());
    expect(onOpenProject).not.toHaveBeenCalled();
    expect(mocks.ensureDesignSystemWorkspace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('ds-team-page-edit'));
    expect(onOpenProject).toHaveBeenCalledWith('ds-acme');
  });
});
