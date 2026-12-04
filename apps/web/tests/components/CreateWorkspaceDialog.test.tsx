// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CreateWorkspaceDialog } from '../../src/components/CreateWorkspaceDialog';
import { I18nProvider } from '../../src/i18n';

afterEach(cleanup);

const group = (id: number, fullPath: string, accessLevel: number, parentId: number | null, isWorkspace: boolean) => ({
  id, fullPath, fullName: fullPath, accessLevel, workspaceId: `g${id}`, mergePolicy: 'requires_approval' as const, requiredApprovals: 1, parentId, isWorkspace,
});
const listGroups = vi.fn().mockResolvedValue({
  personal: { workspaceId: 'u1', fullPath: 'alice', mergePolicy: 'direct_merge' },
  items: [group(1000, 'design', 50, null, true), group(1001, 'design/sub', 30, 1000, false)],
  page: 1, perPage: 100, total: 2,
});
const result = {
  workspace: { workspaceId: 'g1001', workspaceName: 'Sub', workspaceType: 'team' as const, workspaceMemberId: 'm', role: 'member' as const },
  gitlab: { id: 1001, fullPath: 'design/sub', webUrl: 'https://gitlab.example.test/design/sub', visibility: 'private' as const },
};

describe('CreateWorkspaceDialog', () => {
  it('uses an existing group, including a subgroup that is not a workspace yet', async () => {
    const create = vi.fn().mockResolvedValue(result);
    const onCreated = vi.fn();
    render(<I18nProvider initial="en"><CreateWorkspaceDialog open onClose={() => {}} onCreated={onCreated} create={create} listGroups={listGroups} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('create-workspace-group')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('create-workspace-group'), { target: { value: '1001' } });
    fireEvent.click(screen.getByTestId('create-workspace-submit'));
    await waitFor(() => expect(create).toHaveBeenCalledWith({ groupId: 1001 }));
    expect(onCreated).toHaveBeenCalledWith(result);
  });

  it('creates a subgroup only under a group the user maintains', async () => {
    const create = vi.fn().mockResolvedValue(result);
    render(<I18nProvider initial="en"><CreateWorkspaceDialog open onClose={() => {}} onCreated={() => {}} create={create} listGroups={listGroups} /></I18nProvider>);
    fireEvent.click(screen.getByTestId('create-workspace-mode-subgroup'));
    await waitFor(() => expect(screen.getByTestId('create-workspace-parent')).toBeInTheDocument());
    const options = Array.from(screen.getByTestId('create-workspace-parent').querySelectorAll('option')).map((o) => o.value);
    expect(options).toEqual(['', '1000']);
    fireEvent.change(screen.getByTestId('create-workspace-parent'), { target: { value: '1000' } });
    fireEvent.change(screen.getByTestId('create-workspace-name'), { target: { value: 'Mobile' } });
    expect(screen.getByTestId('gitlab-destination-preview')).toHaveTextContent('groups/design/mobile');
    fireEvent.click(screen.getByTestId('create-workspace-submit'));
    await waitFor(() => expect(create).toHaveBeenCalledWith({ name: 'Mobile', path: 'mobile', visibility: 'private', parentId: 1000 }));
  });

  it('derives the GitLab path and creates the Workspace with the selected visibility', async () => {
    const newResult = {
      workspace: { workspaceId: 'g7', workspaceName: 'AI Platform', workspaceType: 'team' as const, workspaceMemberId: 'g7:u1', role: 'owner' as const },
      gitlab: { id: 7, fullPath: 'ai-platform', webUrl: 'https://gitlab.example.test/groups/ai-platform', visibility: 'internal' as const },
    };
    const create = vi.fn().mockResolvedValue(newResult);
    const onCreated = vi.fn();
    render(<I18nProvider initial="en"><CreateWorkspaceDialog open onClose={() => {}} onCreated={onCreated} create={create} listGroups={listGroups} /></I18nProvider>);

    fireEvent.click(screen.getByTestId('create-workspace-mode-new'));
    fireEvent.change(screen.getByTestId('create-workspace-name'), { target: { value: 'AI Platform' } });
    expect(screen.getByTestId('create-workspace-path')).toHaveValue('ai-platform');
    expect(screen.getByTestId('gitlab-destination-preview')).toHaveTextContent('GitLab/groups/ai-platform');
    fireEvent.change(screen.getByTestId('create-workspace-visibility'), { target: { value: 'internal' } });
    fireEvent.click(screen.getByTestId('create-workspace-submit'));

    await waitFor(() => expect(create).toHaveBeenCalledWith({ name: 'AI Platform', path: 'ai-platform', visibility: 'internal' }));
    expect(onCreated).toHaveBeenCalledWith(newResult);
  });
});
