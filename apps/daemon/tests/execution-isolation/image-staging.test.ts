// F13c S5 — prompt images that live outside a mounted root (the daemon's
// `uploads/`, `os.tmpdir()`) are copied into the run's `run-tmp/<run>/uploads/`
// so the container subject can read them, instead of failing the run with
// ISOLATION_PATH_UNMOUNTED.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { stagePromptImagesForSubject } from '../../src/runtimes/isolation-image-staging.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

describe('stagePromptImagesForSubject (F13c S5)', () => {
  it('keeps mappable paths, copies unmappable files into <stagingDir>, preserves order', () => {
    const mounted = tmp('od-mounted-');
    const uploads = tmp('od-uploads-');
    const runTmp = tmp('od-run-tmp-');
    const inside = path.join(mounted, 'a.png');
    const outside = path.join(uploads, 'b.png');
    fs.writeFileSync(inside, 'A');
    fs.writeFileSync(outside, 'B');
    const stagingDir = path.join(runTmp, 'uploads');
    const staged = stagePromptImagesForSubject({
      imagePaths: [inside, outside],
      canMap: (p) => p.startsWith(mounted + path.sep),
      stagingDir,
    });
    expect(staged).toHaveLength(2);
    expect(staged[0]).toBe(inside);
    expect(staged[1]!.startsWith(stagingDir + path.sep)).toBe(true);
    expect(path.basename(staged[1]!).endsWith('-b.png')).toBe(true);
    expect(fs.readFileSync(staged[1]!, 'utf8')).toBe('B');
    if (process.platform !== 'win32') expect(fs.statSync(stagingDir).mode & 0o777).toBe(0o700);
  });

  it('drops symlinks, directories and missing files instead of copying through them', () => {
    const uploads = tmp('od-uploads-');
    const runTmp = tmp('od-run-tmp-');
    const secret = path.join(uploads, 'secret.txt');
    fs.writeFileSync(secret, 'S');
    const link = path.join(uploads, 'link.png');
    fs.symlinkSync(secret, link);
    const dir = path.join(uploads, 'dir.png');
    fs.mkdirSync(dir);
    const staged = stagePromptImagesForSubject({
      imagePaths: [link, dir, path.join(uploads, 'missing.png')],
      canMap: () => false,
      stagingDir: path.join(runTmp, 'uploads'),
    });
    expect(staged).toEqual([]);
  });

  it('is a no-op when everything is mappable (no staging dir created)', () => {
    const runTmp = tmp('od-run-tmp-');
    const staged = stagePromptImagesForSubject({ imagePaths: ['/x/a.png'], canMap: () => true, stagingDir: path.join(runTmp, 'uploads') });
    expect(staged).toEqual(['/x/a.png']);
    expect(fs.existsSync(path.join(runTmp, 'uploads'))).toBe(false);
  });
});
