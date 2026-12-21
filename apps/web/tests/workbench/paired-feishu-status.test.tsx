// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkbenchShell, type WorkbenchShellProps } from '../../src/workbench/components/WorkbenchShell';

afterEach(cleanup);

it('distinguishes the paired read-only document from local authorization and a failed live read', () => {
  const props: WorkbenchShellProps = {
    locale: 'zh',
    theme: 'light',
    route: {
      page: 'requirement',
      projectId: 'project',
      reqId: 'linked',
      mode: 'compare',
      version: 'draft',
      contextTab: 'ai',
    },
    departments: [],
    selectedDeptId: '',
    breadcrumbs: [],
    linkedRequirement: true,
    feishuGate: {
      configured: false,
      step: 0,
      allowedWrite: false,
      allowedConfirm: false,
      accountName: null,
      missingScopes: [],
    },
    connectedAgentsCount: 1,
    onNavigate: vi.fn(),
    onSelectDept: vi.fn(),
    onToggleLocale: vi.fn(),
    onToggleTheme: vi.fn(),
    onDismissNotice: vi.fn(),
    children: null,
  };
  const { rerender } = render(<WorkbenchShell {...props} pairedFeishu="readonly" />);
  expect(screen.getByText('飞书只读 · 仅本地确认')).toBeTruthy();
  expect(screen.queryByText(/账号未授权/)).toBeNull();
  rerender(<WorkbenchShell {...props} pairedFeishu="failed" />);
  expect(screen.getByText(/飞书读取失败/)).toBeTruthy();
  rerender(<WorkbenchShell {...props} />);
  expect(screen.getByText(/本机账号未授权/)).toBeTruthy();
  rerender(<WorkbenchShell {...props} locale="en" pairedFeishu="readonly" />);
  expect(screen.getByText(/Feishu read-only/)).toBeTruthy();
});
