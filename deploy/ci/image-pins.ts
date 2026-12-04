import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const registryProject = 'registry.example.test/ci';
export type ImagePin = { repository: string; digest: string; file: string };

const pinPattern = /release-ci\.daocloud\.io\/frontend-ci\/([a-z0-9][a-z0-9._-]*)@(sha256:[a-f0-9]{64})/g;

/** The one parser for digest pins: CI config, retention and the guard test all use it. */
export function imagePinsInText(text: string, file = ''): ImagePin[] {
  return [...text.matchAll(pinPattern)].map(match => ({ repository: match[1]!, digest: match[2]!, file }));
}

function walk(root: string, dir: string, out: string[]) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(root, path, out);
    else if (entry.isFile()) out.push(relative(root, path).split(sep).join('/'));
  }
}

function isDockerfile(file: string) {
  const name = file.slice(file.lastIndexOf('/') + 1);
  return name === 'Dockerfile' || name.endsWith('.Dockerfile');
}

/** Files that make CI pull or build from a pinned digest. */
export function ciConfigFiles(root: string): string[] {
  const files: string[] = [];
  walk(root, join(root, 'deploy'), files);
  return ['.gitlab-ci.yml', ...files.filter(isDockerfile).sort()];
}

/** Every file whose pins retention must protect: CI config plus the deploy tests and docs. */
export function pinSourceFiles(root: string): string[] {
  const files: string[] = [];
  walk(root, join(root, 'deploy'), files);
  const extra = files.filter(file => !isDockerfile(file) && /\.(?:ts|ya?ml|md|json|env)$/.test(file));
  return [...ciConfigFiles(root), ...extra.sort()];
}

export function collectImagePins(root: string, files = pinSourceFiles(root)): ImagePin[] {
  return files.flatMap(file => imagePinsInText(readFileSync(join(root, file), 'utf8'), file));
}
