// Shared fixtures for the F13e project-history suites. Real `git`, mkdtemp
// data roots, and a service constructed with a fake clock.

import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import {
  createProjectHistoryService,
  type ProjectHistoryService,
  type ProjectHistoryServiceOptions,
} from '../../src/services/project-history/index.js';

export function gitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export interface Fixture {
  dataDir: string;
  projectsDir: string;
  service: ProjectHistoryService;
  clock: { now: number };
  cleanup(): Promise<void>;
  projectDir(id: string): Promise<string>;
  write(id: string, rel: string, body: string | Buffer): Promise<void>;
  git(id: string, args: string[]): string;
  versions: Array<{ projectId: string; versionId: string; kind: string }>;
}

export async function createFixture(overrides: Partial<ProjectHistoryServiceOptions> = {}): Promise<Fixture> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'od-history-'));
  const projectsDir = path.join(dataDir, 'projects');
  await mkdir(projectsDir, { recursive: true });
  const clock = { now: 1_757_500_000_000 };
  const versions: Fixture['versions'] = [];
  const service = await createProjectHistoryService({
    projectsDir,
    dataDir,
    multiUser: false,
    hasActiveRun: () => false,
    clock: () => clock.now,
    coalesceMs: 0,
    log: () => {},
    onVersion: (projectId, versionId, kind) => { versions.push({ projectId, versionId, kind }); },
    ...overrides,
  });
  const projectDir = async (id: string) => {
    const dir = path.join(projectsDir, id);
    await mkdir(dir, { recursive: true });
    return dir;
  };
  return {
    dataDir,
    projectsDir,
    service,
    clock,
    versions,
    projectDir,
    async write(id, rel, body) {
      const dir = await projectDir(id);
      const target = path.join(dir, rel);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, body);
    },
    git(id, args) {
      return execFileSync('git', args, { cwd: path.join(projectsDir, id), encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dataDir } }).trim();
    },
    async cleanup() {
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

export function fakeActor(input: { hubUserId: string; name?: string; email?: string }): RunActor {
  return sealRunActor({
    hubUserId: input.hubUserId,
    hubUrl: 'https://hub.example.test',
    username: input.email ?? input.hubUserId,
    origin: 'principal',
    runtimeKey: 'odr_secret_runtime_key_never_in_history',
    ...(input.name ? { displayName: input.name } : {}),
    ...(input.email ? { email: input.email } : {}),
  });
}

export type ExecFileSpy = typeof execFile & { records: Array<{ file: string; args: string[]; env: Record<string, string | undefined> }> };

/** Wraps the real execFile so every spawn is recorded (argv + env). */
export function spyExecFile(): ExecFileSpy {
  const records: ExecFileSpy['records'] = [];
  const spy = ((file: string, args: string[], options: { env?: Record<string, string | undefined> }, cb: (...a: unknown[]) => void) => {
    records.push({ file, args: [...args], env: { ...(options?.env ?? {}) } });
    return execFile(file, args, options as never, cb as never);
  }) as unknown as ExecFileSpy;
  spy.records = records;
  return spy;
}
