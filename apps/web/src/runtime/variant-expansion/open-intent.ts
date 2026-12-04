/**
 * "View in a grid…" from the Flow: the Flow opens the page the normal way and
 * leaves this intent behind; the viewer picks it up once it shows that file
 * (or right away when it already does) and opens the axis picker.
 */

const EVENT = 'od:variants-open';

let pending: string | null = null;

export function requestVariantPicker(file: string): void {
  pending = file;
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(EVENT, { detail: { file } }));
}

/** True (and clears the intent) when the pending request is for `file`. */
export function consumeVariantPickerRequest(file: string): boolean {
  if (pending !== file) return false;
  pending = null;
  return true;
}

export function onVariantPickerRequest(listener: (file: string) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ file?: string }>).detail;
    if (typeof detail?.file === 'string') listener(detail.file);
  };
  window.addEventListener(EVENT, handler);
  return () => window.removeEventListener(EVENT, handler);
}
