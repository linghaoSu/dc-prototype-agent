import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspaceInstallFiles } from './workspace-manifests.ts';

export function workspaceDepsHash(root: string, carrier: string, registry: string): string {
  if (!/@sha256:[a-f0-9]{64}$/.test(carrier)) throw new Error('Validate carrier must be digest-pinned');
  if (!registry) throw new Error('NPM_REGISTRY is required');
  const hash = createHash('sha256').update(JSON.stringify({ carrier, registry }));
  // Recipe changes must invalidate an already-published dependency image too.
  const files = [...workspaceInstallFiles(root),
    'deploy/ci/workspace-image.Dockerfile', 'deploy/ci/workspace-image.Dockerfile.dockerignore',
    'deploy/ci/workspace-manifests.ts', 'deploy/ci/workspace-image-key.ts', 'deploy/ci/validate-node-headers.ts',
  ].sort();
  for (const file of files) {
    const bytes = readFileSync(resolve(root, file));
    hash.update(JSON.stringify([file, bytes.length])).update(bytes);
  }
  return hash.digest('hex');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, output, carrier, registry] = process.argv.slice(2);
  if (!root || !output || !carrier || !registry) throw new Error('Usage: workspace-image-key.ts <root> <output> <carrier> <registry>');
  writeFileSync(output, workspaceDepsHash(root, carrier, registry) + '\n');
}
