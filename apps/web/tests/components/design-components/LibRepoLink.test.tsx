// @vitest-environment jsdom
// Component-library "Open in GitLab": a URL opens as written; `group/project`
// is resolved through the read-only /api/gitlab/resolve seam with the user's
// own GitLab access, and a refusal is shown rather than swallowed.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageComponentInstance } from '@open-design/contracts';
import { I18nProvider } from '../../../src/i18n';
import { ComponentCard } from '../../../src/components/design-components/ComponentCard';
import { LibRepoLink } from '../../../src/components/design-components/LibRepoLink';

afterEach(cleanup);

const wrap = (node: React.ReactNode) => render(<I18nProvider initial="zh-CN">{node}</I18nProvider>);

describe('LibRepoLink', () => {
  it('opens an absolute URL directly, in a new tab', () => {
    wrap(<LibRepoLink reference="https://gitlab.example.test/example-org/dao-style" />);
    const link = screen.getByTestId('lib-repo-link');
    expect(link.getAttribute('href')).toBe('https://gitlab.example.test/example-org/dao-style');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.textContent).toContain('在 GitLab 中打开');
  });

  it('resolves group/project through the daemon and opens the repository page', async () => {
    const resolve = vi.fn(async () => ({ repository: { webUrl: 'https://gitlab.example.test/example-org/dao-style' } }));
    const openUrl = vi.fn();
    wrap(<LibRepoLink reference="example-org/dao-style" resolve={resolve} openUrl={openUrl} />);
    fireEvent.click(screen.getByTestId('lib-repo-link'));
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith('https://gitlab.example.test/example-org/dao-style'));
    expect(resolve).toHaveBeenCalledWith('example-org/dao-style');
  });

  it('says so when GitLab will not show the repository to this user', async () => {
    const resolve = vi.fn(async () => { throw new Error('403'); });
    const openUrl = vi.fn();
    wrap(<LibRepoLink reference="secret/lib" resolve={resolve} openUrl={openUrl} />);
    fireEvent.click(screen.getByTestId('lib-repo-link'));
    await waitFor(() => expect(screen.getByTestId('lib-repo-link').getAttribute('data-state')).toBe('failed'));
    expect(screen.getByTestId('lib-repo-link').textContent).toContain('secret/lib');
    expect(openUrl).not.toHaveBeenCalled();
  });

  it('shows on the component card only when the manifest names a repository', () => {
    const base: PageComponentInstance = { ref: 'core/button', lib: 'core', name: 'button', displayName: '按钮', libDisplayName: 'dao-style', count: 1, elements: [], known: true };
    const { unmount } = wrap(<ComponentCard component={{ ...base, gitlab: 'example-org/dao-style' }} previewUrl={null} />);
    expect(screen.getByTestId('component-card-gitlab')).toBeTruthy();
    unmount();
    wrap(<ComponentCard component={base} previewUrl={null} />);
    expect(screen.queryByTestId('component-card-gitlab')).toBeNull();
  });
});
