// @vitest-environment jsdom
// Acceptance 2026-10-28 (3.x): widening a repository's visibility must never
// apply on one click. Internal shows everyone signed in to GitLab; Public shows
// everyone. Both ask first in a confirm dialog; narrowing to Private does not.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { GitLabVisibilityControl } from '../../src/components/GitLabVisibilityControl';
import { I18nProvider } from '../../src/i18n';

afterEach(() => cleanup());

function renderControl(visibility: 'private' | 'internal' | 'public') {
  const onChange = vi.fn(async () => {});
  render(
    <I18nProvider initial="en">
      <GitLabVisibilityControl visibility={visibility} canEdit onChange={onChange} />
    </I18nProvider>,
  );
  fireEvent.click(screen.getByTestId('gitlab-visibility'));
  return onChange;
}

it.each([
  ['internal', /Anyone signed in to GitLab will be able to see/u],
  ['public', /Anyone with the link can see its files without signing in/u],
] as const)('choosing %s asks in a dialog before changing anything', async (value, explains) => {
  const onChange = renderControl('private');
  fireEvent.click(screen.getByTestId(`gitlab-visibility-option-${value}`));
  expect(onChange).not.toHaveBeenCalled();
  const dialog = screen.getByRole('alertdialog');
  expect(dialog.textContent).toMatch(explains);

  fireEvent.click(screen.getByTestId('gitlab-visibility-confirm-cancel'));
  expect(onChange).not.toHaveBeenCalled();
  expect(screen.queryByRole('alertdialog')).toBeNull();

  fireEvent.click(screen.getByTestId('gitlab-visibility'));
  fireEvent.click(screen.getByTestId(`gitlab-visibility-option-${value}`));
  fireEvent.click(screen.getByTestId('gitlab-visibility-confirm-accept'));
  expect(onChange).toHaveBeenCalledWith(value);
});

it('narrowing to private applies without a confirmation', () => {
  const onChange = renderControl('internal');
  fireEvent.click(screen.getByTestId('gitlab-visibility-option-private'));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(onChange).toHaveBeenCalledWith('private');
});
