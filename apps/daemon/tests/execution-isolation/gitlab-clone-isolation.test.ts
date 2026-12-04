// GitLab clone and credential boundaries for the local process implementation.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import {
  createExecutionIsolation,
  type CreateExecutionIsolationDeps,
} from '../../src/services/execution-isolation/index.js';
import { PROCESS_HANDLE } from '../../src/services/execution-isolation/process.js';
import { __resetUserRuntimeHomesForTests } from '../../src/services/user-runtime-homes.js';

const T = 'glpat-fake-user-u-0001-SECRET-abcdefgh';

function actor(id: string): RunActor {
  return sealRunActor({ hubUserId: id, hubUrl: 'https://hub.example', username: id, origin: 'principal', runtimeKey: 'rk-' + id, gitlab: { id: 42, username: id } });
}

class MemDb {
  private tables = new Map<string, Map<string, Record<string, unknown>>>();
  exec(): void {}
  prepare(sql: string) {
    const self = this;
    const table = /daemon_isolation_(\w+)/.exec(sql)?.[1] ?? 'subjects';
    const rows = () => { if (!self.tables.has(table)) self.tables.set(table, new Map()); return self.tables.get(table)!; };
    return {
      run(...params: unknown[]) {
        if (/^\s*INSERT INTO daemon_isolation_subjects/i.test(sql)) {
          const [subject_id, kind, hub_user_id, project_id, image_digest, mounts_hash, created_at, last_used_at, state] = params;
          const existing = rows().get(String(subject_id));
          rows().set(String(subject_id), { subject_id, kind, hub_user_id, project_id, image_digest, mounts_hash, created_at: existing?.created_at ?? created_at, last_used_at, state });
        } else if (/UPDATE daemon_isolation_subjects SET last_used_at/i.test(sql)) {
          const row = rows().get(String(params[1])); if (row) row.last_used_at = params[0];
        } else if (/UPDATE daemon_isolation_subjects SET state/i.test(sql)) {
          const row = rows().get(String(params[1])); if (row) row.state = params[0];
        } else if (/DELETE FROM daemon_isolation_/i.test(sql)) {
          rows().delete(String(params[0]));
        }
        return undefined;
      },
      get(...params: unknown[]) { return rows().get(String(params[0])); },
      all(...params: unknown[]) {
        const list = [...rows().values()];
        if (/WHERE hub_user_id = \?/i.test(sql)) return list.filter((r) => r.hub_user_id === params[0]);
        return list;
      },
    };
  }
}

function baseDeps(kind: 'process', dataDir: string, over: Partial<CreateExecutionIsolationDeps> = {}): CreateExecutionIsolationDeps {
  const resourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'od-res-'));
  for (const d of ['skills', 'design-systems', 'craft', 'design-templates']) fs.mkdirSync(path.join(resourceRoot, d), { recursive: true });
  for (const d of ['projects', 'skills', 'design-systems', 'design-templates']) fs.mkdirSync(path.join(dataDir, d), { recursive: true });
  return {
    kind,
    dataDir,
    projectsDir: path.join(dataDir, 'projects'),
    resourceDirs: {
      skills: path.join(resourceRoot, 'skills'), designSystems: path.join(resourceRoot, 'design-systems'), craft: path.join(resourceRoot, 'craft'), designTemplates: path.join(resourceRoot, 'design-templates'),
      userSkills: path.join(dataDir, 'skills'), userDesignSystems: path.join(dataDir, 'design-systems'), userDesignTemplates: path.join(dataDir, 'design-templates'), projectRoot: resourceRoot,
    },
    odNextRunInputsRoot: path.join(dataDir, 'od-next-run-inputs'),
    uploadDir: path.join(dataDir, 'uploads'),
    daemonInstanceId: 'inst-1',
    db: new MemDb() as never,
    env: {},
    platform: 'linux',
    daemonRevision: 'deadbeef',
    ...over,
  };
}

let dirs: string[] = [];
beforeEach(() => { __resetUserRuntimeHomesForTests(); });
afterEach(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); dirs = []; vi.restoreAllMocks(); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'od-gl-iso-')); dirs.push(d); return d; };

describe('process (T7-a, I7)', () => {
  it('multi-user process kind: GIT_ASKPASS=<git-home>/no-credentials applied after the caller env; single-user keeps PROCESS_HANDLE and the env untouched', async () => {
    const dataDir = tmp();
    const stub = path.join(dataDir, 'git-home', 'no-credentials');
    fs.mkdirSync(path.dirname(stub), { recursive: true });
    fs.writeFileSync(stub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const spawnImpl = vi.fn(() => { const c = new EventEmitter() as any; c.pid = 7; return c; });
    const multi = await createExecutionIsolation({ ...baseDeps('process', dataDir, { spawnImpl: spawnImpl as never, subjectGitAskpass: stub }) });
    const h = await multi.prepare({ actor: actor('user-u'), projectId: 'p', projectDir: null, extraRoots: [], reason: 'run' });
    expect(h.envOverrides.GIT_ASKPASS).toBe(stub);
    expect(h.envOverrides.GIT_TERMINAL_PROMPT).toBe('0');
    const env = { PATH: '/bin', GIT_ASKPASS: '/evil', OD_GIT_CREDENTIAL: T };
    const r = multi.spawn(h, { command: 'x', args: [] }, { runId: 'r', attempt: 0, env, cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] });
    expect(r.subjectEnv.GIT_ASKPASS).toBe(stub);
    expect(fs.statSync(stub).mode & 0o777).toBe(0o755);
    // Single-user: byte-identical (I7).
    const single = await createExecutionIsolation({ ...baseDeps('process', tmp(), { spawnImpl: spawnImpl as never }) });
    const hs = await single.prepare({ actor: null, projectId: null, projectDir: null, extraRoots: [], reason: 'run' });
    expect(hs).toBe(PROCESS_HANDLE);
    expect(hs.envOverrides).toEqual({});
    const env2 = { PATH: '/bin', GIT_ASKPASS: '/mine' };
    expect(single.mapEnv(hs, env2)).toBe(env2);
    const rs = single.spawn(hs, { command: 'x', args: [] }, { runId: 'r', attempt: 0, env: env2, cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] });
    expect(rs.subjectEnv).toBe(env2);
  });
});
