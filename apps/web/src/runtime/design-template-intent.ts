/**
 * H3 — "switch template page…" from the viewer chip asks the composer to open
 * its template picker. The viewer and the composer are far apart in the tree
 * (FileViewer ↔ ChatComposer), so the request travels as a window intent,
 * like `od:history-open` and the home chip intents.
 */

export const DESIGN_TEMPLATE_PICK_INTENT_EVENT = 'od:design-template-pick';

export interface DesignTemplatePickIntent {
  /** The template the page currently follows, so the picker can mark it. */
  currentTemplateId: string | null;
}

export function requestDesignTemplatePick(detail: DesignTemplatePickIntent): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<DesignTemplatePickIntent>(DESIGN_TEMPLATE_PICK_INTENT_EVENT, { detail }));
}

export function onDesignTemplatePickIntent(handler: (detail: DesignTemplatePickIntent) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<DesignTemplatePickIntent>).detail;
    handler({ currentTemplateId: typeof detail?.currentTemplateId === 'string' ? detail.currentTemplateId : null });
  };
  window.addEventListener(DESIGN_TEMPLATE_PICK_INTENT_EVENT, listener);
  return () => window.removeEventListener(DESIGN_TEMPLATE_PICK_INTENT_EVENT, listener);
}
