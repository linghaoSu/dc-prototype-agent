export const libraryUrl = '/api/fig-library';
export type LibraryProject = { id: string; name: string };

export async function libraryRequest<T>(
  url: string,
  body?: unknown,
  headers?: HeadersInit,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(url, {
    cache: 'no-store',
    signal,
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...headers, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const value = await response.json();
  if (!response.ok) throw Error(value.error?.message ?? '请求失败，请重新载入。');
  return value as T;
}

export function asFig(data: string) {
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  return new File([bytes], 'DCE6.fig');
}

export function downloadLibrary(file: File) {
  const a = document.createElement('a');
  const url = URL.createObjectURL(file);
  a.href = url;
  a.download = 'DCE6.fig';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function encodedFile(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(',')[1]!);
    reader.readAsDataURL(file);
  });
}
