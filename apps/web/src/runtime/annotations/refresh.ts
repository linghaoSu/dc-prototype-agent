/**
 * A lifecycle action outside ProjectView (verify / reopen from a comment card
 * or the project 批注 list) asks the open project view to re-read its
 * comments. ProjectView owns the list; the cards only announce the change.
 */
export const PREVIEW_COMMENTS_REFRESH_EVENT = 'od:preview-comments-refresh';

export interface PreviewCommentsRefreshDetail {
  projectId: string;
}

export function requestPreviewCommentsRefresh(projectId: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<PreviewCommentsRefreshDetail>(PREVIEW_COMMENTS_REFRESH_EVENT, { detail: { projectId } }));
}

/** Subscribes to refresh requests for one project; returns the unsubscribe. */
export function onPreviewCommentsRefresh(projectId: string, refresh: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<PreviewCommentsRefreshDetail>).detail;
    if (detail?.projectId === projectId) refresh();
  };
  window.addEventListener(PREVIEW_COMMENTS_REFRESH_EVENT, listener);
  return () => window.removeEventListener(PREVIEW_COMMENTS_REFRESH_EVENT, listener);
}
