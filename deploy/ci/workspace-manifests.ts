import { copyFileSync, existsSync, globSync, mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep aligned with pnpm-workspace.yaml; the deployment test checks this boundary.
export const workspacePatterns = ['packages/*', 'apps/*', 'tools/*', 'e2e'];

export function workspaceInstallFiles(source: string): string[] {
  return [
    'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'scripts/postinstall.mjs',
    ...globSync(workspacePatterns.map(pattern => `${pattern}/package.json`), { cwd: source }),
    ...['.npmrc', '.pnpmfile.cjs'].filter(file => existsSync(resolve(source, file))),
    ...globSync('patches/**/*', { cwd: source }).filter(file => statSync(resolve(source, file)).isFile()),
  ].sort();
}

export function copyWorkspaceManifests(source: string, destination: string) {
  for (const file of workspaceInstallFiles(source)) {
    const target = resolve(destination, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(resolve(source, file), target);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [source, destination] = process.argv.slice(2);
  if (!source || !destination) throw new Error('Usage: workspace-manifests.ts <source> <destination>');
  copyWorkspaceManifests(source, destination);
}
