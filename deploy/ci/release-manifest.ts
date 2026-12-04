import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const roles = ['daemon', 'hub', 'agent'] as const;
type Role = typeof roles[number];
type ImageReport = { role: Role; commitSha: string; pipelineId: string; tag: string; digest: string };
const registry = 'registry.example.test/ci/';

/**
 * Release lines: `main` builds `legacy`, `next` builds `next`. Each line owns
 * its image repositories so neither line's pushes, tags or newest-N retention
 * ranking touch the other's. The line is DERIVED from the branch
 * (CI_COMMIT_BRANCH), never chosen: the workflow also sets DESIGN_LOOM_LINE,
 * but a manual, trigger or project variable outranks workflow variables, so it
 * is only ever cross-checked. build:images spells the same mapping in shell;
 * the CI contract test pins the two together.
 */
export const releaseLines = ['legacy', 'next'] as const;
export type ReleaseLine = typeof releaseLines[number];
const branchLines: Readonly<Record<string, ReleaseLine>> = { main: 'legacy', next: 'next' };

/**
 * The line a branch builds. Throws for any other branch, and when a declared
 * DESIGN_LOOM_LINE (if given) disagrees with the branch — so a pipeline
 * variable can never point one branch's build at the other line.
 */
export function releaseLineFor(branch: string, declared?: string): ReleaseLine {
  const line = Object.hasOwn(branchLines, branch) ? branchLines[branch]! : null;
  if (!line) throw new Error(`No release line for branch ${JSON.stringify(branch)}`);
  if (declared !== undefined && declared !== '' && declared !== line) {
    throw new Error(`DESIGN_LOOM_LINE=${JSON.stringify(declared)} does not match branch ${branch} (release line ${line})`);
  }
  return line;
}
export function lineRepositoryPrefix(line: ReleaseLine): string {
  return line === 'next' ? 'design-loom-next-' : 'design-loom-';
}
export function lineImageRepository(line: ReleaseLine, role: Role): string {
  return `${registry}${lineRepositoryPrefix(line)}${role}`;
}

export function releaseManifest(reports: unknown[], commitSha: string, pipelineId: string, pipelineUrl: string, branch: string, declaredLine?: string) {
  if (!/^[a-f0-9]{40}$/.test(commitSha) || !/^[1-9][0-9]*$/.test(pipelineId)) throw new Error('Invalid CI commit/pipeline identity');
  const line = releaseLineFor(branch, declaredLine);
  const url = new URL(pipelineUrl);
  if (url.origin !== 'https://gitlab.example.test' || !url.pathname.endsWith(`/-/pipelines/${pipelineId}`)) throw new Error('Invalid pipeline URL');
  if (reports.length !== roles.length) throw new Error('Expected all three image reports');
  const images = {} as Record<Role, { tag: string; digest: string; reference: string }>;
  for (const raw of reports) {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid image report');
    const report = raw as ImageReport;
    if (!roles.includes(report.role) || images[report.role]) throw new Error('Missing or duplicate image role');
    const repository = lineImageRepository(line, report.role);
    if (report.commitSha !== commitSha || report.pipelineId !== pipelineId || report.tag !== `${repository}:${commitSha}`) throw new Error('Image report does not belong to this pipeline');
    if (!/^sha256:[a-f0-9]{64}$/.test(report.digest)) throw new Error('Missing registry digest');
    images[report.role] = { tag: report.tag, digest: report.digest, reference: `${repository}@${report.digest}` };
  }
  return { schemaVersion: 1, line, branch, commitSha, pipelineId, pipelineUrl, platform: 'linux/amd64', images };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) throw new Error('Usage: node deploy/ci/release-manifest.ts <reports-dir> <output-dir>');
  const reports = await Promise.all(roles.map(async role => JSON.parse(await readFile(resolve(input, `${role}.json`), 'utf8'))));
  const manifest = releaseManifest(reports, process.env.CI_COMMIT_SHA ?? '', process.env.CI_PIPELINE_ID ?? '', process.env.CI_PIPELINE_URL ?? '', process.env.CI_COMMIT_BRANCH ?? '', process.env.DESIGN_LOOM_LINE ?? '');
  await mkdir(output, { recursive: true });
  await writeFile(resolve(output, 'images.json'), JSON.stringify(manifest, null, 2) + '\n');
  await writeFile(resolve(output, 'images.env'), [`DESIGN_LOOM_LINE=${manifest.line}`, ...roles.map(role => `DESIGN_LOOM_${role.toUpperCase()}_IMAGE=${manifest.images[role].reference}`)].join('\n') + '\n');
}
