// This address receives editable files. It comes only from operator settings,
// never project metadata, a requested screen, a document or a shared URL.
export function openPencilEndpoint(value = process.env.OD_OPENPENCIL_URL): string | null | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      return null;
    return url.href;
  } catch {
    return null;
  }
}
