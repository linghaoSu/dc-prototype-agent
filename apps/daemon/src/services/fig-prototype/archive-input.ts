// The same binary archive can be loaded from the registry or submitted by
// OpenPencil. The JSON transport has to allow for base64 and request metadata.
export const maxFigArchiveBytes = 16 * 1024 * 1024;
const maxEncoded = 4 * Math.ceil(maxFigArchiveBytes / 3);
export const maxFigRequestBytes = maxEncoded + 64 * 1024;

export function decodeFigUpload(value: unknown): Buffer | null {
  if (
    typeof value !== 'string' ||
    value.length > maxEncoded ||
    value.length % 4 !== 0 ||
    !value.startsWith('UEsDB') ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value) ||
    Buffer.byteLength(value, 'base64') > maxFigArchiveBytes
  )
    return null;
  return Buffer.from(value, 'base64');
}
