// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AMBIENT_FOCUS_EVENT,
  INTRA_PAGE_FOCUS_MAX_SUPPRESS_MS,
  addAmbientFocusListener,
  installIntraPageFocusFilter,
} from '../../src/lib/intra-page-focus';

function focusIframe(): HTMLIFrameElement {
  const iframe = document.createElement('iframe');
  document.body.appendChild(iframe);
  // jsdom does not move focus into a child browsing context; model the
  // browser's state at the host blur: `activeElement` is the frame element.
  Object.defineProperty(document, 'activeElement', { configurable: true, get: () => iframe });
  window.dispatchEvent(new FocusEvent('blur'));
  return iframe;
}

function returnToHost(): void {
  Object.defineProperty(document, 'activeElement', { configurable: true, get: () => document.body });
  window.dispatchEvent(new FocusEvent('focus'));
}

describe('ambient focus', () => {
  let uninstall: (() => void) | null = null;
  afterEach(() => {
    uninstall?.();
    uninstall = null;
    // Drop the per-test override so jsdom's own getter is visible again.
    delete (document as { activeElement?: unknown }).activeElement;
    document.body.innerHTML = '';
  });

  it('withholds ambient focus for a return from a child iframe but leaves native focus alone', () => {
    let clock = 1_000;
    uninstall = installIntraPageFocusFilter(window, () => clock);
    const listener = vi.fn();
    window.addEventListener(AMBIENT_FOCUS_EVENT, listener);
    focusIframe();
    const native = vi.fn();
    window.addEventListener('focus', native);
    clock += 500;
    returnToHost();
    expect(listener).not.toHaveBeenCalled();
    expect(native).toHaveBeenCalledTimes(1);
    window.removeEventListener('focus', native);
    window.removeEventListener(AMBIENT_FOCUS_EVENT, listener);
  });

  it('delivers a focus that follows a blur away from the page', () => {
    uninstall = installIntraPageFocusFilter(window, () => 1_000);
    const listener = vi.fn();
    window.addEventListener(AMBIENT_FOCUS_EVENT, listener);
    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => document.body });
    window.dispatchEvent(new FocusEvent('blur'));
    window.dispatchEvent(new FocusEvent('focus'));
    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener(AMBIENT_FOCUS_EVENT, listener);
  });

  it('lets an iframe return through once the last delivered focus is stale', () => {
    let clock = 1_000;
    uninstall = installIntraPageFocusFilter(window, () => clock);
    const listener = vi.fn();
    window.addEventListener(AMBIENT_FOCUS_EVENT, listener);
    focusIframe();
    clock += INTRA_PAGE_FOCUS_MAX_SUPPRESS_MS + 1;
    returnToHost();
    expect(listener).toHaveBeenCalledTimes(1);
    // The delivered focus re-arms the suppression window.
    focusIframe();
    clock += 10;
    returnToHost();
    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener(AMBIENT_FOCUS_EVENT, listener);
  });

  it('addAmbientFocusListener installs the source lazily and unsubscribes', () => {
    const listener = vi.fn();
    const remove = addAmbientFocusListener(listener);
    uninstall = installIntraPageFocusFilter();
    window.dispatchEvent(new FocusEvent('focus'));
    expect(listener).toHaveBeenCalledTimes(1);
    remove();
    window.dispatchEvent(new FocusEvent('focus'));
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
