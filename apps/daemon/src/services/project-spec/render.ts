// H4 — renders the Archify documents derived from the spec (workflow for
// the flow, lifecycle per state machine) with the bundled renderer that
// `od diagram render` uses. Best-effort by design: a missing renderer or a
// document Archify refuses yields no diagram, never a failed merge.

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ArchifyDocument } from '@open-design/contracts';

import { resolveArchifyBin } from '../archify-runtime.js';
import type { RenderedSpecDiagram } from './index.js';

const RENDER_TIMEOUT_MS = 60_000;

export interface ArchifyRendererOptions {
  bin?: string | null;
  timeoutMs?: number;
  log?: (message: string) => void;
}

export function createArchifyDiagramRenderer(options: ArchifyRendererOptions = {}) {
  return async function renderDiagrams(docs: ArchifyDocument[]): Promise<RenderedSpecDiagram[]> {
    const bin = options.bin === undefined ? resolveArchifyBin() : options.bin;
    if (!bin) return [];
    const out: RenderedSpecDiagram[] = [];
    const workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'od-spec-diagrams-'));
    try {
      for (const doc of docs) {
        const name = path.basename(doc.output);
        const input = path.join(workdir, `${name.replace(/\.html$/, '')}.${doc.type}.json`);
        const output = path.join(workdir, name);
        await fs.writeFile(input, JSON.stringify(doc.json, null, 2), 'utf8');
        const ok = await run(process.execPath, [bin, 'render', doc.type, input, name], workdir, options.timeoutMs ?? RENDER_TIMEOUT_MS, options.log);
        if (!ok) continue;
        try {
          out.push({ sectionId: doc.sectionId, output: doc.output, html: await fs.readFile(output, 'utf8') });
        } catch {
          // Archify reported success without an output: skip the diagram.
        }
      }
    } finally {
      await fs.rm(workdir, { recursive: true, force: true }).catch(() => undefined);
    }
    return out;
  };
}

function run(command: string, args: string[], cwd: string, timeoutMs: number, log?: (message: string) => void): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.stdout?.on('data', () => undefined);
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve(false); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) log?.(`[project-spec] archify render failed (${code}): ${stderr.trim().slice(0, 500)}`);
      resolve(code === 0);
    });
  });
}
