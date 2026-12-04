/**
 * F13c S5 — image staging for non-process execution isolation.
 *
 * Prompt images are uploaded into the daemon's `uploads/` tree (or arrive from
 * `os.tmpdir()`), neither of which is bind-mounted into a container subject.
 * Instead of failing the run with `ISOLATION_PATH_UNMOUNTED`, the daemon
 * copies every image the subject cannot map into the run's own
 * `run-tmp/<runId>/uploads/` (a mounted, run-scoped, 0700 directory the
 * isolation layer removes on `release`) and hands the child the staged path.
 *
 * Copies go through `lstat` first: a symlink planted in the upload tree is
 * dropped rather than followed (mirrors the no-follow rule for daemon-side
 * writes into agent-writable trees).
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface StagePromptImagesInput {
  imagePaths: readonly string[];
  /** Whether the subject can already read this host path (i.e. `mapPath` succeeds). */
  canMap: (hostPath: string) => boolean;
  /** Host directory to copy unmappable images into (created 0700 on demand). */
  stagingDir: string;
}

/** Returns the paths the child should receive: mappable inputs verbatim, staged copies otherwise. */
export function stagePromptImagesForSubject(input: StagePromptImagesInput): string[] {
  const out: string[] = [];
  let stagingReady = false;
  for (const imagePath of input.imagePaths) {
    if (typeof imagePath !== 'string' || imagePath.trim().length === 0) continue;
    if (input.canMap(imagePath)) {
      out.push(imagePath);
      continue;
    }
    let st: fs.Stats;
    try {
      st = fs.lstatSync(imagePath);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (!stagingReady) {
      fs.mkdirSync(input.stagingDir, { recursive: true, mode: 0o700 });
      stagingReady = true;
    }
    const destination = path.join(input.stagingDir, `${randomUUID()}-${path.basename(imagePath)}`);
    try {
      fs.copyFileSync(imagePath, destination, fs.constants.COPYFILE_EXCL);
      out.push(destination);
    } catch {
      // Attachments are advisory input: a copy failure drops the image, never the run.
    }
  }
  return out;
}
