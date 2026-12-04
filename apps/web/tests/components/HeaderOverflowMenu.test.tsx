// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../src/i18n';
import { HeaderOverflowMenu, type HeaderOverflowItem } from '../../src/components/HeaderOverflowMenu';

afterEach(cleanup);

function renderMenu(items: HeaderOverflowItem[]) {
  return render(<I18nProvider initial="en"><HeaderOverflowMenu items={items} /></I18nProvider>);
}

const three = (onVersions = vi.fn()): HeaderOverflowItem[] => [
  { id: 'present', icon: 'eye-line', label: 'Present in this tab', onSelect: vi.fn() },
  { id: 'versions', icon: 'history-line', label: 'Version history', onSelect: onVersions },
  { id: 'gitlab', icon: 'external-link-line', label: 'Open in GitLab', href: 'https://git.example/g/p', separated: true },
];

describe('HeaderOverflowMenu', () => {
  it('renders nothing while no action is folded', () => {
    renderMenu([]);
    expect(screen.queryByTestId('header-overflow-trigger')).toBeNull();
  });

  it('keeps folded actions reachable: runs actions and links out', () => {
    const onVersions = vi.fn();
    renderMenu(three(onVersions));
    const trigger = screen.getByTestId('header-overflow-trigger');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('header-overflow-menu').getAttribute('aria-hidden')).toBe('true');
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('menuitem', { name: 'Open in GitLab' }).getAttribute('href')).toBe('https://git.example/g/p');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Version history' }));
    expect(onVersions).toHaveBeenCalledTimes(1);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('is keyboard operable: focus moves in, arrows wrap, Home/End jump, Escape returns to the trigger', () => {
    renderMenu(three());
    const trigger = screen.getByTestId('header-overflow-trigger');
    fireEvent.click(trigger);
    const menu = screen.getByTestId('header-overflow-menu');
    const item = (name: string) => screen.getByRole('menuitem', { name });
    expect(document.activeElement).toBe(item('Present in this tab'));
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(item('Version history'));
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(item('Open in GitLab'));
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(item('Present in this tab'));
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(item('Open in GitLab'));
    fireEvent.keyDown(menu, { key: 'Home' });
    expect(document.activeElement).toBe(item('Present in this tab'));
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('ArrowDown on the closed trigger opens the menu', () => {
    renderMenu(three());
    const trigger = screen.getByTestId('header-overflow-trigger');
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('renders a panel item (the open-in picker) inline, only while open', () => {
    renderMenu([{ id: 'handoff', icon: 'external-link-line', label: 'Handoff options', panel: <button type="button">VS Code</button> }]);
    expect(screen.queryByRole('button', { name: 'VS Code' })).toBeNull();
    fireEvent.click(screen.getByTestId('header-overflow-trigger'));
    expect(screen.getByRole('group', { name: 'Handoff options' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'VS Code' })).toBeTruthy();
  });
});
