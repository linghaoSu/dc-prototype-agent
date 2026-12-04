// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { ManualEditLayers } from '../../src/components/ManualEditLayers';
import { I18nProvider } from '../../src/i18n';
import { emptyManualEditStyles, type ManualEditTarget } from '../../src/edit-mode/types';

afterEach(cleanup);
const target = (id: string, parentId: string | null, hidden = false): ManualEditTarget => ({ id, parentId, kind: 'container', label: id, tagName: 'div', className: '', text: id, rect: { x: 0, y: 0, width: 100, height: 20 }, fields: {}, attributes: {}, styles: emptyManualEditStyles(), isLayoutContainer: false, isHidden: hidden, outerHtml: '' });
const targets = [target('Root', null), target('Nested', 'Root'), target('Copy', 'Nested'), target('Hidden', 'Root', true)];
function fixture(overrides: Partial<ComponentProps<typeof ManualEditLayers>> = {}) {
  const onSelectTarget = vi.fn(), onToggleCollapsed = vi.fn();
  const props = { targets, selectedId: 'Copy', fileName: 'pages/orders.html', collapsed: false, busy: false, onSelectTarget, onToggleCollapsed, ...overrides };
  const view = render(<I18nProvider initial="en"><ManualEditLayers {...props} /></I18nProvider>);
  return { ...view, props, onSelectTarget, onToggleCollapsed };
}
describe('current source Layers', () => {
  it('locates nested and hidden source targets and selects the exact published parent', () => {
    const { onSelectTarget } = fixture();
    const copy = screen.getByRole('treeitem', { name: 'Copy' });
    expect(copy).toHaveAttribute('aria-level', '3'); expect(copy).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('treeitem', { name: 'Hidden' })).toHaveTextContent('Hidden');
    fireEvent.click(copy); expect(onSelectTarget).toHaveBeenLastCalledWith(targets[2]);
    fireEvent.click(screen.getByRole('button', { name: 'Select parent' })); expect(onSelectTarget).toHaveBeenLastCalledWith(targets[1]);
  });
  it('collapses only the chosen branch and navigates visible rows by keyboard', () => {
    const { onSelectTarget } = fixture();
    const nested = screen.getByRole('treeitem', { name: 'Nested' });
    fireEvent.click(within(nested).getByRole('button', { name: 'Collapse' }));
    expect(screen.queryByRole('treeitem', { name: 'Copy' })).toBeNull(); expect(screen.getByRole('treeitem', { name: 'Hidden' })).toBeVisible();
    fireEvent.keyDown(nested, { key: 'ArrowDown' }); expect(screen.getByRole('treeitem', { name: 'Hidden' })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole('treeitem', { name: 'Hidden' }), { key: 'Enter' }); expect(onSelectTarget).toHaveBeenLastCalledWith(targets[3]);
    fireEvent.keyDown(nested, { key: 'ArrowRight' }); expect(screen.getByRole('treeitem', { name: 'Copy' })).toBeVisible();
    fireEvent.keyDown(screen.getByRole('treeitem', { name: 'Copy' }), { key: 'ArrowLeft' }); expect(nested).toHaveFocus();
  });
  it('handles missing parents and cycles as navigable roots without inventing IDs', () => {
    fixture({ targets: [target('Unknown', 'missing'), target('A', 'B'), target('B', 'A')], selectedId: 'Unknown' });
    expect(screen.getAllByRole('treeitem')).toHaveLength(3);
    expect(screen.getByRole('treeitem', { name: 'Unknown' })).toHaveAttribute('aria-level', '1');
    expect(screen.getByRole('button', { name: 'Select parent' })).toBeDisabled();
  });
  it('keeps busy selection gated and collapsed Layers discoverable', () => {
    const { onSelectTarget, onToggleCollapsed, props, rerender } = fixture({ busy: true });
    fireEvent.click(screen.getByRole('treeitem', { name: 'Copy' }));
    fireEvent.keyDown(screen.getByRole('treeitem', { name: 'Copy' }), { key: 'Enter' });
    expect(onSelectTarget).not.toHaveBeenCalled(); expect(screen.getByRole('button', { name: 'Select parent' })).toBeDisabled();
    rerender(<I18nProvider initial="en"><ManualEditLayers {...props} collapsed /></I18nProvider>);
    expect(screen.queryByRole('tree')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand' })); expect(onToggleCollapsed).toHaveBeenCalledOnce();
  });

  it('keeps hidden and inherited locked rows recoverable without selecting them', () => {
    const onToggleLayerState = vi.fn();
    const hidden = { ...target('Hidden', null, true), layerHidden: true, isLayerHidden: true };
    const parent = { ...target('Parent', null), layerLocked: true, isLocked: true };
    const child = { ...target('Child', 'Parent'), isLocked: true };
    const { onSelectTarget } = fixture({ targets: [hidden, parent, child], selectedId: 'Child', onToggleLayerState });
    for (const name of ['Hidden', 'Parent', 'Child']) {
      const row = screen.getByRole('treeitem', { name });
      fireEvent.click(row); fireEvent.keyDown(row, { key: 'Enter' });
    }
    expect(onSelectTarget).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Select parent' })).toBeDisabled();
    fireEvent.click(within(screen.getByRole('treeitem', { name: 'Hidden' })).getByRole('button', { name: 'Show layer' }));
    fireEvent.click(within(screen.getByRole('treeitem', { name: 'Parent' })).getByRole('button', { name: 'Unlock layer' }));
    expect(onToggleLayerState.mock.calls).toEqual([[hidden, 'hidden'], [parent, 'locked']]);
    expect(onSelectTarget).not.toHaveBeenCalled();
  });

  it('leaves button keyboard activation to the native control and disables state writes while busy', () => {
    const onToggleLayerState = vi.fn();
    const { props, onSelectTarget, rerender } = fixture({ onToggleLayerState });
    const hide = within(screen.getByRole('treeitem', { name: 'Copy' })).getByRole('button', { name: 'Hide layer' });
    const key = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    fireEvent(hide, key);
    expect(key.defaultPrevented).toBe(false);
    expect(onSelectTarget).not.toHaveBeenCalled();
    fireEvent.click(hide);
    expect(onToggleLayerState).toHaveBeenCalledWith(targets[2], 'hidden');
    rerender(<I18nProvider initial="en"><ManualEditLayers {...props} busy /></I18nProvider>);
    expect(within(screen.getByRole('treeitem', { name: 'Copy' })).getByRole('button', { name: 'Hide layer' })).toBeDisabled();
    expect(within(screen.getByRole('treeitem', { name: 'Copy' })).getByRole('button', { name: 'Lock layer' })).toBeDisabled();
  });
});
