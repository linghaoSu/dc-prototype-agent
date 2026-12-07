import { CHAT_ATTACHMENTS_DIR } from '@open-design/contracts';

interface AttachmentReference {
  name: string;
  path: string;
}

interface IntakeAttachmentDraft {
  prompt: string;
  files: AttachmentReference[];
}

function validReference(value: unknown): value is AttachmentReference {
  if (!value || typeof value !== 'object') return false;
  const { name, path } = value as Partial<AttachmentReference>;
  return typeof name === 'string' && typeof path === 'string'
    && path.startsWith(`${CHAT_ATTACHMENTS_DIR}/`)
    && !path.split('/').some((part) => part === '.' || part === '..');
}

function storageKey(scope: string, projectId: string, id: string): string {
  return `od.workbench.intake:${JSON.stringify([scope, projectId, id])}`;
}

export function readIntakeAttachmentDraft(scope: string, projectId: string): IntakeAttachmentDraft | null {
  try {
    const id = new URL(window.location.href).searchParams.get('attachmentDraft');
    if (!id || !/^[a-f0-9]{32}$/u.test(id)) return null;
    const raw = sessionStorage.getItem(storageKey(scope, projectId, id));
    const draft = raw ? JSON.parse(raw) as Partial<IntakeAttachmentDraft> : null;
    if (typeof draft?.prompt !== 'string' || !Array.isArray(draft.files) || draft.files.length === 0
      || !draft.files.every(validReference)) return null;
    return { prompt: draft.prompt, files: draft.files };
  } catch {
    return null;
  }
}

export function rememberIntakeAttachmentDraft(scope: string, projectId: string, draft: IntakeAttachmentDraft): void {
  if (draft.files.length === 0) return;
  try {
    const url = new URL(window.location.href);
    const existing = url.searchParams.get('attachmentDraft');
    const id = existing && /^[a-f0-9]{32}$/u.test(existing) ? existing
      : Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
    sessionStorage.setItem(storageKey(scope, projectId, id), JSON.stringify(draft));
    url.searchParams.set('files', '1');
    url.searchParams.set('attachmentDraft', id);
    window.history.replaceState(window.history.state, '', url);
  } catch {
    // The active view still holds the uploaded file paths if session storage is unavailable.
  }
}
