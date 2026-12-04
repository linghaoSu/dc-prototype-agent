import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** CLI and the prototype reader resolve the same bundled business-diagram runtime. */
export function resolveArchifyBin(): string | null {
  const here = path.dirname(fileURLToPath(new URL('../cli.js', import.meta.url)));
  const rel = 'prototype-spec-doc/vendor/archify/bin/archify.mjs';
  if (process.env.OD_ARCHIFY_BIN && existsSync(process.env.OD_ARCHIFY_BIN)) return process.env.OD_ARCHIFY_BIN;
  const roots = [
    process.env.OD_RESOURCE_ROOT && path.join(process.env.OD_RESOURCE_ROOT, 'skills'),
    '/od/skills', path.resolve(here, '../../../skills'), path.resolve(here, '../../skills'), path.resolve(process.cwd(), 'skills'),
  ];
  for (const root of roots) if (root && existsSync(path.join(root, rel))) return path.join(root, rel);
  return null;
}
