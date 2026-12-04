// Where files a person attaches to a chat message are stored in the project,
// and what they are called. Shared by the web composer (paste, drop, "+"),
// question-form answers, comment images and `od files upload`.
//
// New attachments land in `attachments/` (created on demand) instead of the
// project root. Existing root-level uploads (`image.png`, `image-1.png`, …)
// are not moved and keep resolving by their own paths. The daemon's upload
// route makes names collision-safe (`name-1.ext`, `name-2.ext`, …).

/** Project folder for chat attachments. Versioned like any other project file. */
export const CHAT_ATTACHMENTS_DIR = 'attachments';

/**
 * Names a browser or the async clipboard gives an image that has no real name
 * of its own: Chrome/Edge/Safari paste `image.png`, Firefox `image.png` or
 * `image-<n>.png`, our clipboard fallback `clipboard-screenshot-<stamp>.png`,
 * and a bare Blob `blob`.
 */
const GENERIC_PASTE_NAME = /^(?:image(?:-\d+)?|clipboard-screenshot-[^.]*|blob|untitled)(?:\.[a-z0-9]+)?$/i;

const MIME_EXTENSION: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/heic': 'heic',
  'image/tiff': 'tiff',
};

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** `YYYYMMDD-HHMMSS` in the person's local time. */
export function attachmentTimestamp(now: Date): string {
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/**
 * The name an attachment is uploaded under. A file with a real name keeps it
 * (the daemon still sanitises it and adds `-1`, `-2`, … on a clash); a pasted
 * image with only a generic name becomes `pasted-YYYYMMDD-HHMMSS.<ext>`, the
 * extension taken from the original name, else the MIME type, else `png`.
 */
export function chatAttachmentUploadName(
  originalName: string | null | undefined,
  mimeType: string | null | undefined,
  now: Date,
): string {
  const name = typeof originalName === 'string' ? originalName.trim() : '';
  if (name && !GENERIC_PASTE_NAME.test(name)) return name;
  const fromName = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  const fromMime = typeof mimeType === 'string' ? MIME_EXTENSION[mimeType.toLowerCase().split(';')[0]!.trim()] : undefined;
  return `pasted-${attachmentTimestamp(now)}.${fromName ?? fromMime ?? 'png'}`;
}
