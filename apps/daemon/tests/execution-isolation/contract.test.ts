// Local process lifecycle contract:
// prepare → spawn → exit → signal → isAlive false → release idempotent; the
// cacheScope is '' for process.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createExecutionIsolation,
  encodeOwnership,
  type CreateExecutionIsolationDeps,
  type ExecutionIsolation,
} from '../../src/services/execution-isolation/index.js';
import { __resetUserRuntimeHomesForTests } from '../../src/services/user-runtime-homes.js';


class MemDb {
  tables = new Map<string, Map<string, Record<string, unknown>>>();
  exec() {}
  prepare(sql: string) {
    const name = /daemon_isolation_(\w+)/.exec(sql)?.[1] ?? 'subjects';
    const rows = () => { if (!this.tables.has(name)) this.tables.set(name, new Map()); return this.tables.get(name)!; };
    return {
      run: (...p: unknown[]) => {
        if (/^\s*INSERT INTO daemon_isolation_subjects/i.test(sql)) {
          const [subject_id, kind, hub_user_id, project_id, image_digest, mounts_hash, created_at, last_used_at, state] = p;
          rows().set(String(subject_id), { subject_id, kind, hub_user_id, project_id, image_digest, mounts_hash, created_at, last_used_at, state });
        } else if (/UPDATE daemon_isolation_subjects SET last_used_at/i.test(sql)) { const r = rows().get(String(p[1])); if (r) r.last_used_at = p[0]; }
        else if (/UPDATE daemon_isolation_subjects SET state/i.test(sql)) { const r = rows().get(String(p[1])); if (r) r.state = p[0]; }
        else if (/DELETE FROM/i.test(sql)) rows().delete(String(p[0]));
      },
      get: (...p: unknown[]) => rows().get(String(p[0])),
      all: (...p: unknown[]) => {
        const list = [...rows().values()];
        return /WHERE hub_user_id = \?/i.test(sql) ? list.filter((r) => r.hub_user_id === p[0]) : list;
      },
    };
  }
}

function hostChild() {
  const c = new EventEmitter() as EventEmitter & { pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null; kill: () => boolean; emitExit: (code: number) => void };
  c.pid = 31337;
  c.exitCode = null;
  c.signalCode = null;
  c.kill = () => true;
  c.emitExit = (code) => { c.exitCode = code; c.emit('exit', code, null); c.emit('close', code, null); };
  return c;
}

type Built = { iso: ExecutionIsolation; dataDir: string };

async function build(kind: 'process'): Promise<Built> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `od-contract-${kind}-`));
  const projectsDir = path.join(dataDir, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  for (const d of ['skills', 'design-systems', 'design-templates']) fs.mkdirSync(path.join(dataDir, d), { recursive: true });
  const res = fs.mkdtempSync(path.join(os.tmpdir(), 'od-res-'));
  for (const d of ['skills', 'design-systems', 'craft', 'design-templates']) fs.mkdirSync(path.join(res, d), { recursive: true });
  const base: CreateExecutionIsolationDeps = {
    kind,
    dataDir,
    projectsDir,
    resourceDirs: {
      skills: path.join(res, 'skills'), designSystems: path.join(res, 'design-systems'), craft: path.join(res, 'craft'), designTemplates: path.join(res, 'design-templates'),
      userSkills: path.join(dataDir, 'skills'), userDesignSystems: path.join(dataDir, 'design-systems'), userDesignTemplates: path.join(dataDir, 'design-templates'), projectRoot: res,
    },
    odNextRunInputsRoot: path.join(dataDir, 'od-next-run-inputs'),
    uploadDir: path.join(dataDir, 'uploads'),
    daemonInstanceId: 'inst',
    db: new MemDb() as any,
    env: {},
    spawnImpl: (() => hostChild()) as any,
    hostUid: process.getuid?.() ?? 1001,
  };
  const iso = await createExecutionIsolation(base);
  iso.setDaemonUrl('http://127.0.0.1:7456');
  await iso.preflight();
  return { iso, dataDir };
}

const builts: Built[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  __resetUserRuntimeHomesForTests();
  for (const b of builts) { await b.iso.shutdown().catch(() => {}); fs.rmSync(b.dataDir, { recursive: true, force: true }); }
  builts.length = 0;
});

describe.each(['process'] as const)('ExecutionIsolation contract — %s', (kind) => {
  it('prepare → spawn → exit → signal → isAlive false → release idempotent', async () => {
    const b = await build(kind);
    builts.push(b);
    vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
    const handle = await b.iso.prepare({ actor: null, projectId: null, projectDir: null, extraRoots: [], reason: 'run' });
    expect(handle.kind).toBe(kind);
    const r = b.iso.spawn(handle, { command: '/x/claude', args: [] }, { runId: 'run-1', attempt: 0, env: { PATH: '/bin' }, cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
    const token = encodeOwnership(r.ownership);
    expect(typeof token).toBe('number');
    (r.child as unknown as ReturnType<typeof hostChild>).emitExit(0);
    expect(await b.iso.isAlive(r.ownership)).toBe(false);
    await b.iso.signal(r.ownership, 'SIGTERM'); // no throw on a dead attempt
    expect(await b.iso.waitForExit(r.ownership, 20)).toBe(true);
    await b.iso.release(handle, 'run-1');
    await b.iso.release(handle, 'run-1');
  });

  it('cacheScope: empty for process', async () => {
    const a = await build(kind);
    builts.push(a);
    const ha = await a.iso.prepare({ actor: null, projectId: null, projectDir: null, extraRoots: [], reason: 'probe' });
    expect(ha.cacheScope).toBe('');
  });
});
