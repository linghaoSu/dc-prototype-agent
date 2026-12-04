import { openAsBlob } from 'node:fs';
import { resolve } from 'node:path';
import timers from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export async function uploadBundle(file: string, url: string, token: string) {
  if (!token) throw new Error('Missing CI_JOB_TOKEN');
  // A file-backed Blob streams without buffering the archive and restarts on retry.
  const body = await openAsBlob(file);
  for (let attempt = 0; attempt < 4; attempt++) {
    let failure = 'network error';
    try {
      const response = await fetch(url, {
        method: 'PUT',
        headers: { 'JOB-TOKEN': token, 'Content-Length': String(body.size) },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(30 * 60_000),
      });
      await response.body?.cancel();
      if (response.ok) return;
      failure = `HTTP ${response.status}`;
    } catch {
      // Do not log transport errors or response bodies that could expose credentials.
    }
    if (attempt === 3) throw new Error(`Bundle upload failed after 4 attempts: ${failure}`);
    console.error(`Bundle upload failed (${failure}); retry ${attempt + 1}/3`);
    await timers.setTimeout(1_000 * 2 ** attempt);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [file, url] = process.argv.slice(2);
  if (!file || !url) throw new Error('Usage: node deploy/ci/upload-bundle.ts <archive> <url>');
  await uploadBundle(file, url, process.env.CI_JOB_TOKEN ?? '');
}
