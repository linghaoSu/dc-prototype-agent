// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../../src/i18n';
import { AccountHeadBadges } from '../../../src/components/account/AccountHeadBadges';
import { StatusPill } from '../../../src/components/settings/StatusPill';

afterEach(cleanup);

describe('StatusPill', () => {
  it('renders a span by default and a real button when asked', () => {
    render(<StatusPill variant="success" data-testid="p">ok</StatusPill>);
    expect(screen.getByTestId('p').tagName).toBe('SPAN');
    cleanup();
    const onClick = vi.fn();
    render(<StatusPill as="button" variant="danger" onClick={onClick} data-testid="b">Missing</StatusPill>);
    const b = screen.getByTestId('b');
    expect(b.tagName).toBe('BUTTON');
    fireEvent.click(b);
    expect(onClick).toHaveBeenCalled();
  });
});

describe('AccountHeadBadges', () => {
  const wrap = (ui: JSX.Element) => render(<I18nProvider initial="en">{ui}</I18nProvider>);
  it('local → [Local] only', () => {
    wrap(<AccountHeadBadges mode="local" isolation={{ kind: 'process', sharedProcessAcknowledged: true }} />);
    expect(screen.getByTestId('account-mode-pill').textContent).toBe('Local');
    expect(screen.queryByTestId('account-isolation-pill')).toBeNull();
  });
  it('multi-user Kubernetes → [Multi-user][Kubernetes]', () => {
    wrap(<AccountHeadBadges mode="multi-user" isolation={{ kind: 'kubernetes', sharedProcessAcknowledged: false }} />);
    expect(screen.getByTestId('account-mode-pill').textContent).toBe('Multi-user');
    expect(screen.getByTestId('account-isolation-pill').textContent).toBe('Kubernetes');
  });
  it('process → Shared process warning with hint', () => {
    wrap(<AccountHeadBadges mode="multi-user" isolation={{ kind: 'process', sharedProcessAcknowledged: true }} />);
    const pill = screen.getByTestId('account-isolation-pill');
    expect(pill.textContent).toContain('Shared process');
    expect(pill.getAttribute('title')).toContain('Kubernetes isolation');
  });
});
