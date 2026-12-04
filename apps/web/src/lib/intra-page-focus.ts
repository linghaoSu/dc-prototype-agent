// Ambient focus: "the user came back to this page", minus intra-page returns.
//
// A `focus` event on `window` fires both when the browser window regains OS
// focus and when keyboard focus moves from a child iframe back to the host
// document. Ambient revalidation (workspace context, skills, members, Team
// design systems) wants only the first kind: the project viewer's preview
// iframe takes focus whenever the user clicks inside a prototype, and the
// iframe pool hands focus back to the host every time a page is opened, so
// treating those returns as "came back" re-read the whole shell twice per
// page open.
//
// Native `focus` is left untouched — other listeners (OAuth/connector return
// checks, directory checks) keep their native behavior. Instead this module
// derives `AMBIENT_FOCUS_EVENT` on `window`, dispatched for every window focus
// EXCEPT an intra-page return, and ambient revalidators subscribe to that via
// `addAmbientFocusListener`. A return is "intra-page" when the host's previous
// blur left `document.activeElement` on a frame element.
//
// The user can also leave the browser while focus is inside the iframe and
// come back by clicking the host; that return is indistinguishable from an
// intra-page one. So a return is only held back while the last delivered
// ambient focus is recent: after `INTRA_PAGE_FOCUS_MAX_SUPPRESS_MS` it is
// delivered, which bounds staleness to the order of the shell's floor polls.
// `visibilitychange` (tab switches) is never touched.

export const AMBIENT_FOCUS_EVENT = 'od:ambient-focus';
export const INTRA_PAGE_FOCUS_MAX_SUPPRESS_MS = 60_000;

interface FilterState {
  focusInChildFrame: boolean;
  lastDeliveredFocusAt: number;
  uninstall: () => void;
}

let installed: FilterState | null = null;

function isFrameElement(element: Element | null | undefined): boolean {
  if (!element) return false;
  const tag = element.tagName;
  return tag === 'IFRAME' || tag === 'FRAME' || tag === 'OBJECT' || tag === 'EMBED';
}

/**
 * Install the ambient-focus source on `win` (once per window). Returns the
 * uninstall function; tests use it, the app never uninstalls. Installing it
 * early (the app root does) lets it observe blurs before any subscriber
 * mounts; `addAmbientFocusListener` installs it lazily otherwise.
 */
export function installIntraPageFocusFilter(
  win: Window = window,
  now: () => number = () => Date.now(),
): () => void {
  if (installed) return installed.uninstall;
  const doc = win.document;
  const state: FilterState = {
    focusInChildFrame: false,
    lastDeliveredFocusAt: now(),
    uninstall: () => {},
  };
  // A capture listener on `window` also sees element focus/blur on their way
  // down; only the window's own events (whose target is not a Node) count.
  const NodeCtor = (win as Window & { Node?: typeof Node }).Node ?? Node;
  const isWindowEvent = (event: Event) => !(event.target instanceof NodeCtor);
  const onBlur = (event: Event) => {
    if (!isWindowEvent(event)) return;
    // Chrome/Firefox/Safari already point `activeElement` at the iframe when
    // the host window blurs because a child frame took focus.
    state.focusInChildFrame = isFrameElement(doc.activeElement);
  };
  const onFocus = (event: Event) => {
    if (!isWindowEvent(event)) return;
    const fromChildFrame = state.focusInChildFrame;
    state.focusInChildFrame = false;
    const at = now();
    if (fromChildFrame && at - state.lastDeliveredFocusAt < INTRA_PAGE_FOCUS_MAX_SUPPRESS_MS) {
      return;
    }
    state.lastDeliveredFocusAt = at;
    win.dispatchEvent(new Event(AMBIENT_FOCUS_EVENT));
  };
  win.addEventListener('blur', onBlur, true);
  win.addEventListener('focus', onFocus, true);
  state.uninstall = () => {
    win.removeEventListener('blur', onBlur, true);
    win.removeEventListener('focus', onFocus, true);
    if (installed === state) installed = null;
  };
  installed = state;
  return state.uninstall;
}

/**
 * Subscribe to ambient focus (a window focus that is not an intra-page return
 * from a child frame). Use this — not `window` `focus` — for ambient
 * revalidation reads. Returns the unsubscribe function.
 */
export function addAmbientFocusListener(
  listener: () => void,
  win: Window = window,
): () => void {
  installIntraPageFocusFilter(win);
  win.addEventListener(AMBIENT_FOCUS_EVENT, listener);
  return () => win.removeEventListener(AMBIENT_FOCUS_EVENT, listener);
}
