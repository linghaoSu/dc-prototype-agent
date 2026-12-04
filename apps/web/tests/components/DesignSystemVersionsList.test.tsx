// @vitest-environment jsdom
// F16 — the Team version card's version list mirrors `od ds versions`: every
// version tag with its state, including ones withdrawn or never valid in GitLab.

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DesignSystemVersionsResponse } from '@open-design/contracts';

import { DesignSystemVersionsList } from '../../src/components/DesignSystemVersionsList';
import { I18nProvider } from '../../src/i18n';

afterEach(cleanup);

const sha = 'a'.repeat(40);
const digest = `sha256:${'b'.repeat(64)}`;

describe('DesignSystemVersionsList (F16)', () => {
  it('lists each version with its state; never prints a tag name', async () => {
    const response: DesignSystemVersionsResponse = {
      designSystemId: 'acme',
      latest: null,
      versions: [
        { version: '3.0.0', label: '3', tag: 'v3', commit: sha, digest, state: 'current', reason: null, discoveredAt: 3, updatedAt: 3 },
        { version: '2.0.0', label: '2', tag: 'v2', commit: sha, digest, state: 'retracted', reason: 'moved', discoveredAt: 2, updatedAt: 4 },
        { version: '2.0.0', label: '2.0.0', tag: 'v2.0.0', commit: sha, digest: null, state: 'invalid', reason: 'duplicate', discoveredAt: 5, updatedAt: 5 },
      ],
    };
    const load = vi.fn(async () => response);
    render(<I18nProvider initial="en"><DesignSystemVersionsList designSystemId="acme" workspaceContext={null} loadVersions={load as never} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('ds-versions')).toBeTruthy());
    expect(load).toHaveBeenCalledWith('acme', null);
    expect(screen.getByTestId('ds-version-3').textContent).toBe('3 · Published');
    expect(screen.getByTestId('ds-version-2').textContent).toBe('2 · Withdrawn in GitLab');
    expect(screen.getByTestId('ds-version-2.0.0').textContent).toBe('2.0.0 · Not a version');
    expect(document.body.textContent).not.toMatch(/\bv[0-9]/u);
  });

  it('renders nothing when there is no version yet', async () => {
    const load = vi.fn(async () => ({ designSystemId: 'acme', latest: null, versions: [] }));
    render(<I18nProvider initial="en"><DesignSystemVersionsList designSystemId="acme" workspaceContext={null} loadVersions={load as never} /></I18nProvider>);
    await waitFor(() => expect(load).toHaveBeenCalled());
    expect(screen.queryByTestId('ds-versions')).toBeNull();
  });
});
