import { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sealRunActor } from '../../src/auth/principal.js';
import { AGENT_INTERPRETER_PROBE, createKubernetesIsolation, kubernetesPreflightTimeoutMs } from '../../src/services/execution-isolation/kubernetes.js';
import { runKubernetesAttempt } from '../../src/services/execution-isolation/kubernetes-run-bridge.js';
import { createChatRunService } from '../../src/runtimes/runs.js';
import { decodeOwnership, encodeOwnership, type CreateExecutionIsolationDeps, type ExecutionIsolation, type IsolationHandle } from '../../src/services/execution-isolation/index.js';
import { KubernetesCommandError, KubernetesExecLimitError, type KubernetesClient, type KubernetesPod } from '../../src/services/execution-isolation/kubernetes-client.js';
import { GITLAB_CLONE_LIMITS } from '@open-design/contracts';
import { materializeSnapshot } from '../../src/services/gitlab/agent-read/clone.js';
import { localSnapshot } from '../gitlab/agent-read/snapshot-fixture.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const DAEMON_UID = '11111111-1111-1111-1111-111111111111';
const TOKEN = 'gitlab-test-token-never-visible';
const actor = (user: string) => sealRunActor({ hubUserId: user, hubUrl: 'https://hub.test', username: user, origin: 'principal', runtimeKey: 'never-visible-runtime-key' });
type VolumeMount = { name: string; mountPath: string; subPath?: string; readOnly?: boolean };
const mounts = (pod: KubernetesPod) => (pod.spec.containers as Array<{ volumeMounts: VolumeMount[] }>)[0]!.volumeMounts;

function child(): ChildProcess {
  const result = new ChildProcess();
  result.stdout = new PassThrough(); result.stderr = new PassThrough(); result.stdin = new PassThrough();
  result.kill = vi.fn(() => { Object.defineProperty(result, 'signalCode', { value: 'SIGTERM', configurable: true }); queueMicrotask(() => result.emit('close', null, 'SIGTERM')); return true; });
  return result;
}
class FakeKubernetes implements KubernetesClient {
  pods = new Map<string, KubernetesPod>();
  created: KubernetesPod[] = [];
  deleted: Array<{ name: string; uid: string }> = [];
  commands: Array<{ name: string; uid: string; command: string[] }> = [];
  spawned: Array<{ child: ChildProcess; command: string[] }> = [];
  live = new Set<string>();
  imageDigest = DIGEST;
  imageAgents: Record<string, { bin: string }> = { codex: { bin: '/od/agents/bin/codex' } };
  failExec = false;
  constructor(readonly dataDir: string) {}
  async get(name: string) { return this.pods.get(name) ?? null; }
  async list() { return [...this.pods.values()]; }
  async create(input: KubernetesPod) {
    if (Object.values(input.metadata.labels ?? {}).some((value) => value.length > 63)) throw new Error('invalid Kubernetes label value length');
    if (this.pods.has(input.metadata.name)) throw new Error('name exists');
    // OCI cannot create a nested mountpoint after its parent is mounted read-only.
    for (const mask of mounts(input).filter((m) => m.name === 'private-git-mask')) {
      const parent = mounts(input).find((m) => m.name === 'data' && m.readOnly && mask.mountPath.startsWith(m.mountPath + '/'));
      if (parent) {
        const at = path.join(this.dataDir, parent.subPath!, path.posix.relative(parent.mountPath, mask.mountPath));
        const st = fs.lstatSync(at);
        if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('read-only parent mask mountpoint is not a plain directory');
      }
    }
    const pod = structuredClone(input);
    pod.metadata.uid = randomUUID();
    pod.status = { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }], containerStatuses: [{ imageID: `registry.test/agent@${this.imageDigest}`, ready: true }] };
    this.pods.set(pod.metadata.name, pod); this.created.push(pod); return pod;
  }
  async waitReady(name: string, uid: string, _timeoutMs: number, _onWait?: (description: string) => void) { const pod = this.pods.get(name)!; if (pod.metadata.uid !== uid) throw new Error('UID changed'); return pod; }
  async delete(name: string, uid: string) {
    const pod = this.pods.get(name); if (pod && pod.metadata.uid !== uid) throw new Error('UID precondition');
    this.deleted.push({ name, uid }); this.pods.delete(name);
    for (const key of [...this.live]) if (key.startsWith(uid + ':')) this.live.delete(key);
  }
  execSpawn(name: string, uid: string, command: string[]) {
    const pod = this.pods.get(name)!; if (pod.metadata.uid !== uid) throw new Error('UID changed');
    const tmp = mounts(pod).find((m) => m.mountPath === '/od/run-tmp')!;
    const bridge = command.findIndex((arg) => arg.endsWith('/kubernetes-run-bridge.js'));
    const relative = command[bridge + 1]!.slice('/od/run-tmp/'.length);
    const runEnv = JSON.parse(fs.readFileSync(path.join(this.dataDir, tmp.subPath!, relative), 'utf8')) as Record<string, string>;
    this.live.add(`${uid}:${runEnv.OD_RUN_ID}:${runEnv.OD_ISOLATION_ATTEMPT}`);
    const process = child(); this.spawned.push({ child: process, command }); return process;
  }
  async exec(name: string, uid: string, command: string[]) {
    this.commands.push({ name, uid, command });
    if (this.failExec) throw new Error('transport disconnected');
    const pod = this.pods.get(name); if (!pod || pod.metadata.uid !== uid) return { code: 125, stdout: '', stderr: '' };
    if (command[1] === '/od/canary') { const source = mounts(pod).find((m) => m.mountPath === '/od/canary')!; return { code: 0, stdout: fs.readFileSync(path.join(this.dataDir, source.subPath!), 'utf8'), stderr: '' }; }
    if (command[1] === '/od/image-manifest.json') return { code: 0, stdout: JSON.stringify({ schema: 1, agents: this.imageAgents }), stderr: '' };
    if (command.at(-2) === '/od/agents/bin/opencode' && command.at(-1) === '--version') return { code: 0, stdout: '1.2.27\n', stderr: '' };
    if (command[0] === 'sh' && command[2]!.includes('OD_RUN_ID=')) {
      const frame = command[2]!;
      const runId = /OD_RUN_ID=([^']+)/.exec(frame)![1]!;
      const attempt = /OD_ISOLATION_ATTEMPT=(\d+)/.exec(frame)![1]!;
      const key = `${uid}:${runId}:${attempt}`;
      const alive = this.live.has(key);
      if (!frame.includes('kill -s 0 ') && alive) this.live.delete(key);
      return { code: alive ? 0 : 1, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  }
}

const roots: string[] = [], runtimes: ExecutionIsolation[] = [], databases: Database.Database[] = [];
afterEach(async () => { for (const runtime of runtimes.splice(0)) await runtime.shutdown(); for (const db of databases.splice(0)) db.close(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); });

async function fixture(overrides: Partial<CreateExecutionIsolationDeps> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-kubernetes-')); roots.push(dataDir);
  const projectsDir = path.join(dataDir, 'projects'); fs.mkdirSync(projectsDir);
  const bundled = path.join(dataDir, 'bundled'); fs.mkdirSync(bundled);
  const resourceDirs = { skills: path.join(bundled, 'skills'), designSystems: path.join(bundled, 'design-systems'), craft: path.join(bundled, 'craft'), designTemplates: path.join(bundled, 'design-templates'), userSkills: path.join(dataDir, 'skills'), userDesignSystems: path.join(dataDir, 'design-systems'), userDesignTemplates: path.join(dataDir, 'design-templates'), projectRoot: bundled };
  for (const value of Object.values(resourceDirs)) fs.mkdirSync(value, { recursive: true });
  const client = new FakeKubernetes(dataDir);
  client.pods.set('loom-daemon', { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'loom-daemon', namespace: 'design-loom', uid: DAEMON_UID }, spec: {} });
  const db = new Database(':memory:'); databases.push(db);
  const deps: CreateExecutionIsolationDeps = { kind: 'kubernetes', platform: 'linux', dataDir, projectsDir, resourceDirs, odNextRunInputsRoot: path.join(dataDir, 'inputs'), uploadDir: path.join(dataDir, 'uploads'), daemonInstanceId: 'test-instance', db: { exec: db.exec.bind(db), prepare: db.prepare.bind(db) }, hostUid: 1001, kubernetes: client, env: { OD_K8S_NAMESPACE: 'design-loom', OD_K8S_DATA_PVC: 'daemon-data', OD_K8S_NODE_NAME: 'worker-02', OD_K8S_DAEMON_POD_NAME: 'loom-daemon', OD_K8S_DAEMON_POD_UID: DAEMON_UID, OD_AGENT_IMAGE: `registry.test/agent@${DIGEST}`, OD_ISOLATION_DAEMON_URL: 'http://daemon:7456', OD_ISOLATION_SUBJECT_SCOPE: 'project' }, ...overrides };
  const iso = await createKubernetesIsolation(deps); runtimes.push(iso); await iso.preflight();
  return { iso, client, deps, dataDir, projectsDir, resourceDirs, db };
}
function clone(dataDir: string, user: string, project: string) {
  const root = path.join(dataDir, 'users', user, 'clones', project); fs.mkdirSync(root, { recursive: true });
  const git = `${root}.git`; fs.mkdirSync(git); fs.writeFileSync(path.join(git, 'config'), TOKEN);
  return { root, git };
}
async function managed(f: Awaited<ReturnType<typeof fixture>>, user = 'user-u') {
  const root = path.join(f.projectsDir, 'p'); fs.mkdirSync(root, { recursive: true });
  const handle = await f.iso.prepare({ actor: actor(user), projectId: 'p', projectDir: root, projectKind: 'managed', extraRoots: [], reason: 'run' });
  return { root, handle };
}
const opts = (root: string, env: NodeJS.ProcessEnv = {}) => ({ runId: 'run-1', attempt: 0, cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'] });

describe('Kubernetes execution trust and lifecycle', () => {

  it('prepares a real mountpoint before mounting the catalogue read-only and preserves existing design content', async () => {
    const f = await fixture();
    const catalogue = f.resourceDirs.userDesignSystems;
    const design = path.join(catalogue, 'custom'); fs.mkdirSync(design);
    const content = path.join(design, 'DESIGN.md'); fs.writeFileSync(content, 'edited design catalogue');
    const before = fs.statSync(content); const digest = createHash('sha256').update(fs.readFileSync(content)).digest('hex');
    const reserved = path.join(catalogue, 'gitlab'); expect(fs.existsSync(reserved)).toBe(false);
    const { handle } = await managed(f);
    expect(fs.lstatSync(reserved).isDirectory()).toBe(true);
    expect(fs.readdirSync(reserved)).toEqual([]);
    expect(fs.statSync(reserved).mode & 0o777).toBe(0o700);
    expect(fs.statSync(content)).toMatchObject({ ino: before.ino, mode: before.mode, uid: before.uid, gid: before.gid });
    expect(createHash('sha256').update(fs.readFileSync(content)).digest('hex')).toBe(digest);
    const pod = f.client.pods.get(handle.subjectId)!;
    expect(mounts(pod).find((m) => m.mountPath === '/od/user-design-systems')).toEqual({ name: 'data', mountPath: '/od/user-design-systems', subPath: 'design-systems', readOnly: true });
    expect(mounts(pod).find((m) => m.mountPath === '/od/user-design-systems/gitlab')).toEqual({ name: 'private-git-mask', mountPath: '/od/user-design-systems/gitlab', readOnly: true });
  });

  it('preserves a pre-existing private mirror directory and its permissions while masking it', async () => {
    const f = await fixture();
    const reserved = path.join(f.resourceDirs.userDesignSystems, 'gitlab'); fs.mkdirSync(reserved, { mode: 0o750 });
    const mirror = path.join(reserved, 'private.git'); fs.mkdirSync(mirror);
    const contents = path.join(mirror, 'objects'); fs.writeFileSync(contents, TOKEN);
    const before = fs.statSync(reserved); const objectBefore = fs.statSync(contents);
    const { handle } = await managed(f);
    expect(fs.statSync(reserved)).toMatchObject({ ino: before.ino, mode: before.mode, uid: before.uid, gid: before.gid });
    expect(fs.statSync(contents)).toMatchObject({ ino: objectBefore.ino, mode: objectBefore.mode, uid: objectBefore.uid, gid: objectBefore.gid });
    expect(fs.readFileSync(contents, 'utf8')).toBe(TOKEN);
    expect(() => f.iso.mapPath(handle, contents)).toThrow();
    expect(JSON.stringify(f.client.pods.get(handle.subjectId))).not.toContain(TOKEN);
  });

  it.each(['file', 'symlink'] as const)('refuses a %s at the reserved mask mountpoint before creating a subject', async (kind) => {
    const f = await fixture();
    const reserved = path.join(f.resourceDirs.userDesignSystems, 'gitlab');
    const foreign = path.join(f.dataDir, 'foreign'); fs.mkdirSync(foreign);
    if (kind === 'symlink') fs.symlinkSync(foreign, reserved); else fs.writeFileSync(reserved, 'preserve me');
    await expect(managed(f)).rejects.toMatchObject({ code: 'ISOLATION_PATH_UNMOUNTED' });
    expect(f.client.created.some((pod) => pod.metadata.labels?.['design-loom.io/role'] === 'subject')).toBe(false);
    expect(fs.readdirSync(foreign)).toEqual([]);
    if (kind === 'symlink') expect(fs.readlinkSync(reserved)).toBe(foreign); else expect(fs.readFileSync(reserved, 'utf8')).toBe('preserve me');
  });

  it.skipIf(process.platform !== 'linux')('does not create a mask mountpoint through a catalogue replaced after its no-follow open', async () => {
    const f = await fixture();
    const catalogue = f.resourceDirs.userDesignSystems;
    const detached = path.join(f.dataDir, 'detached-catalogue');
    const foreign = path.join(f.dataDir, 'foreign'); fs.mkdirSync(foreign);
    const open = fs.openSync.bind(fs); let swapped = false;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      const fd = open(file, flags, mode);
      if (!swapped && String(file).endsWith('/design-systems') && typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY)) {
        swapped = true; fs.renameSync(catalogue, detached); fs.symlinkSync(foreign, catalogue);
      }
      return fd;
    });
    await expect(managed(f)).rejects.toMatchObject({ code: 'ISOLATION_PATH_UNMOUNTED' });
    expect(swapped).toBe(true); expect(fs.readdirSync(foreign)).toEqual([]);
    expect(fs.readdirSync(detached)).toEqual([]);
    expect(f.client.created.some((pod) => pod.metadata.labels?.['design-loom.io/role'] === 'subject')).toBe(false);
  });

  it('verifies the PVC/image and confines subPath mounts, private git masks, SA and node affinity', async () => {
    const f = await fixture();
    const privateMirror = path.join(f.resourceDirs.userDesignSystems, 'gitlab', 'private.git'); fs.mkdirSync(privateMirror, { recursive: true }); fs.writeFileSync(path.join(privateMirror, 'objects'), TOKEN);
    const c = clone(f.dataDir, 'user-u', 'p');
    const h = await f.iso.prepare({ actor: actor('user-u'), projectId: 'p', projectDir: c.root, projectKind: 'gitlab', extraRoots: [], reason: 'run' });
    const pod = f.client.pods.get(h.subjectId)!;
    expect(pod.metadata.labels?.['design-loom.io/storage-scope']).toHaveLength(32);
    expect(pod.metadata.annotations?.['design-loom.io/storage-scope']).toHaveLength(64);
    expect(pod.metadata.ownerReferences).toEqual([{ apiVersion: 'v1', kind: 'Pod', name: 'loom-daemon', uid: DAEMON_UID, controller: false, blockOwnerDeletion: false }]);
    expect(pod.spec).toMatchObject({ serviceAccountName: 'design-loom-agent', automountServiceAccountToken: false, hostPID: false, hostNetwork: false, securityContext: { runAsUser: 1001, runAsNonRoot: true }, affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchFields: [{ key: 'metadata.name', values: ['worker-02'] }] }] } } } });
    expect(mounts(pod).find((m) => m.mountPath === '/workspace/p')).toEqual({ name: 'data', mountPath: '/workspace/p', subPath: 'users/user-u/clones/p', readOnly: false });
    expect(mounts(pod).find((m) => m.mountPath === '/od/user-design-systems/gitlab')).toEqual({ name: 'private-git-mask', mountPath: '/od/user-design-systems/gitlab', readOnly: true });
    expect(mounts(pod).filter((m) => m.name === 'data').every((m) => !!m.subPath && !m.subPath.endsWith('.git') && !m.subPath.includes('user-v'))).toBe(true);
    expect(mounts(pod).filter((m) => m.mountPath.startsWith('/od/user-') || m.mountPath === '/od/data' || m.mountPath === '/od/run-inputs').every((m) => m.readOnly)).toBe(true);
    expect(() => f.iso.mapPath(h, c.git)).toThrow(); expect(() => f.iso.mapPath(h, f.dataDir)).toThrow();
    expect(fs.existsSync(path.join(c.root, '.git'))).toBe(false);
    expect(JSON.stringify(pod)).not.toContain(TOKEN);
    const m = await managed(f, 'user-v');
    expect(mounts(f.client.pods.get(m.handle.subjectId)!).find((entry) => entry.mountPath === '/workspace/p/.git')).toMatchObject({ name: 'private-git-mask', readOnly: true });
    expect(fs.readdirSync(f.dataDir).some((name) => name.startsWith('.isolation-canary-'))).toBe(false);
  });

  it('refuses other users, symlink escapes, root mounts, imported external paths and non-project GitLab scope', async () => {
    const f = await fixture(); const u = clone(f.dataDir, 'user-u', 'p'); const v = clone(f.dataDir, 'user-v', 'q');
    const prep = (projectDir: string, extraRoots: Array<{ host: string; mode: 'ro' | 'rw' }> = []) => f.iso.prepare({ actor: actor('user-v'), projectId: 'q', projectDir, projectKind: 'gitlab', extraRoots, reason: 'run' });
    await expect(prep(u.root)).rejects.toMatchObject({ code: 'ISOLATION_PATH_UNMOUNTED' });
    await expect(prep(v.root, [{ host: u.root, mode: 'ro' }])).rejects.toMatchObject({ code: 'ISOLATION_PATH_UNMOUNTED' });
    const link = path.join(f.dataDir, 'users', 'user-v', 'clones', 'symlink'); fs.symlinkSync(u.root, link);
    await expect(prep(link)).rejects.toMatchObject({ code: 'ISOLATION_PATH_UNMOUNTED' });
    await expect(prep(f.projectsDir)).rejects.toMatchObject({ code: 'ISOLATION_PATH_UNMOUNTED' });
    await expect(prep(os.tmpdir())).rejects.toMatchObject({ code: 'ISOLATION_PATH_UNMOUNTED' });
    await expect(f.iso.prepare({ actor: actor('user-v'), projectId: 'q', projectDir: null, projectKind: 'gitlab', extraRoots: [], reason: 'run' })).rejects.toMatchObject({ code: 'ISOLATION_PROJECT_DIR_REQUIRED' });
    f.deps.env.OD_ISOLATION_SUBJECT_SCOPE = 'user';
    await expect(prep(v.root)).rejects.toMatchObject({ code: 'ISOLATION_SCOPE_UNSUPPORTED' });
  });

  it('transports private env and whole stdin from the scoped PVC, cancels the attempt only and releases idempotently', async () => {
    const afterLastRelease = vi.fn(async () => {}); const f = await fixture({ afterLastRelease }); const { root, handle } = await managed(f);
    const prompt = 'entire prompt\n'.repeat(8192);
    const r = f.iso.spawn(handle, { command: '/host/bin/codex', args: ['--cwd', root] }, { ...opts(root, { OPENAI_API_KEY: 'user-provider-key', OD_GIT_CREDENTIAL: TOKEN, GIT_DIR: `${root}.git`, GIT_WORK_TREE: root, OD_GITLAB_CA_BUNDLE: TOKEN, OD_HUB_CONTROL_KEY: TOKEN, OD_SESSION_ENC_KEY: TOKEN, KUBERNETES_SERVICE_HOST: 'hidden', KUBECONFIG: '/hidden', OD_K8S_DATA_PVC: 'hidden', GIT_ASKPASS: '/evil', CODEX_HOME: path.join(f.dataDir, 'users/user-u/codex'), OD_TASK_INPUT_DIR: path.join(f.dataDir, 'users/user-u/run-inputs') }), stdinPrompt: prompt });
    expect(r.child).toBeInstanceOf(ChildProcess);
    expect(r.subjectEnv).toMatchObject({ OPENAI_API_KEY: 'user-provider-key', GIT_ASKPASS: '/od/bin/no-credentials', CODEX_HOME: '/home/od/.od-homes/codex', OD_TASK_INPUT_DIR: '/od/run-inputs', OD_DATA_DIR: '/od/data' });
    expect(JSON.stringify(r.subjectEnv)).not.toContain(TOKEN); expect(JSON.stringify(r.subjectEnv)).not.toContain('hidden');
    const tmp = f.iso.runTmpDir(handle, 'run-1');
    expect(fs.readFileSync(path.join(tmp.host, '.stdin.0'), 'utf8')).toBe(prompt);
    expect(fs.statSync(path.join(tmp.host, '.env.0.json')).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(f.client.spawned[0]!.command)).not.toContain('user-provider-key'); expect(JSON.stringify(f.client.spawned[0]!.command)).not.toContain(prompt);
    expect(f.client.spawned[0]!.command.slice(0, 5)).toEqual(['/usr/bin/setsid', '--wait', '/usr/bin/env', 'OD_RUN_ID=run-1', 'OD_ISOLATION_ATTEMPT=0']);
    expect(encodeOwnership(r.ownership)).toContain('od-pod:');
    expect(await f.iso.isAlive(r.ownership)).toBe(true);
    expect(await f.iso.signal({ ...r.ownership, attempt: 1 } as typeof r.ownership, 'SIGKILL')).toBe(false);
    expect(await f.iso.isAlive(r.ownership)).toBe(true);
    await expect(f.iso.stop('user-u')).rejects.toMatchObject({ code: 'ISOLATION_SUBJECT_BUSY' });
    expect(await f.iso.signal(r.ownership, 'SIGTERM')).toBe(true);
    r.child.emit('close', 143, null);
    expect(await f.iso.waitForExit(r.ownership, 0)).toBe(true);
    expect(await f.iso.classifyExecExit(r.ownership, { code: 143, signal: null, agentOutputBytes: 0 })).toEqual({ signal: 'SIGTERM' });
    await f.iso.release(handle, 'run-1'); await f.iso.release(handle, 'run-1');
    expect(afterLastRelease).toHaveBeenCalledOnce(); expect(fs.existsSync(tmp.host)).toBe(false);
  });

  it('reaps old registered UID on restart before fresh prepare and rejects old ownership or same-name replacement', async () => {
    const f = await fixture(); const { root, handle } = await managed(f);
    const run = f.iso.spawn(handle, { command: 'codex', args: [] }, opts(root));
    const restarted = await createKubernetesIsolation({ ...f.deps, daemonInstanceId: 'restarted' }); runtimes.push(restarted); await restarted.preflight();
    expect(f.client.deleted).toContainEqual({ name: handle.subjectId, uid: run.ownership.kind === 'kubernetes' ? run.ownership.podUid : '' });
    expect(f.client.pods.has(handle.subjectId)).toBe(false);
    const adopted = await restarted.prepare({ actor: actor('user-u'), projectId: 'p', projectDir: root, projectKind: 'managed', extraRoots: [], reason: 'restart-prewarm' });
    expect(adopted.subjectId).toBe(handle.subjectId);
    const ownership = decodeOwnership(encodeOwnership(run.ownership), 'kubernetes')!;
    expect(await restarted.isAlive(ownership)).toBe(false);
    const successor = restarted.spawn(adopted, { command: 'codex', args: [] }, opts(root));
    expect(await restarted.signal(ownership, 'SIGKILL')).toBe(false);
    expect(await restarted.isAlive(successor.ownership)).toBe(true);
    await restarted.release(adopted, 'run-1');
    const pod = f.client.pods.get(handle.subjectId)!; pod.metadata.uid = randomUUID();
    const calls = f.client.commands.length;
    expect(await restarted.signal(ownership, 'SIGKILL')).toBe(false);
    expect(f.client.commands).toHaveLength(calls);
    await expect(restarted.stop('user-u')).rejects.toMatchObject({ code: 'ISOLATION_SUBJECT_FAILED' });
    expect(f.client.pods.get(handle.subjectId)!.metadata.uid).toBe(pod.metadata.uid);
  });

  it('startup preserves a mismatched Pod UID and refuses to serve it as an old registered subject', async () => {
    const f = await fixture(); const { handle } = await managed(f);
    const pod = f.client.pods.get(handle.subjectId)!; const replacement = randomUUID(); pod.metadata.uid = replacement;
    const next = await createKubernetesIsolation({ ...f.deps, daemonInstanceId: 'next' }); runtimes.push(next);
    await expect(next.preflight()).rejects.toMatchObject({ code: 'ISOLATION_SUBJECT_FAILED' });
    expect(f.client.pods.get(handle.subjectId)!.metadata.uid).toBe(replacement);
    expect(f.client.deleted.some((entry) => entry.uid === replacement)).toBe(false);
  });

  it('early cancellation prevents a delayed exec from starting and broken transport stops only the verified Pod', async () => {
    const f = await fixture(); const { root, handle } = await managed(f);
    const run = f.iso.spawn(handle, { command: 'codex', args: [] }, opts(root));
    f.client.live.clear();
    expect(await f.iso.signal(run.ownership, 'SIGTERM')).toBe(false);
    const tmp = f.iso.runTmpDir(handle, 'run-1');
    expect(await runKubernetesAttempt([path.join(tmp.host, '.env.0.json'), root, path.join(tmp.host, 'pid.0'), '', '/does-not-exist'])).toBe(143);
    await f.iso.release(handle, 'run-1');
    const next = f.iso.spawn(handle, { command: 'codex', args: [] }, { ...opts(root), attempt: 1 });
    f.client.failExec = true;
    expect(await f.iso.isAlive(next.ownership)).toBe(true);
    const events: string[] = []; f.iso.on('subject', (event) => events.push(event.type));
    expect(await f.iso.signal(next.ownership, 'SIGKILL')).toBe(true);
    expect(events).toContain('force_stopped'); expect(f.client.pods.has(handle.subjectId)).toBe(false);
    await f.iso.release(handle, 'run-1');
    expect((await f.iso.stop('user-u')).removed).toEqual([handle.subjectId]);
  });

  it('the real run termination caller cancels before any remote process has started', async () => {
    const f = await fixture(); const { root, handle } = await managed(f);
    const spawned = f.iso.spawn(handle, { command: 'codex', args: [] }, opts(root));
    f.client.live.clear(); // kubectl is connected, but the remote launcher is still delayed.
    const exec = f.client.exec.bind(f.client);
    vi.spyOn(f.client, 'exec').mockImplementation(async (...args) => {
      const result = await exec(...args);
      if (args[2][2]?.includes('kill -s TERM ')) spawned.child.emit('close', 143, null);
      return result;
    });
    const runs = createChatRunService({ isolation: f.iso, createSseResponse: () => ({ send: () => true, end: () => {}, cleanup: () => {} }), createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }) });
    const run = runs.create({ projectId: 'p', conversationId: 'c' });
    expect(await runs.terminateProcessTree(run, spawned.child, encodeOwnership(spawned.ownership), { gracefulWaitMs: 0, termGraceMs: 0, killGraceMs: 0 })).toMatchObject({ quiescent: true });
    const tmp = f.iso.runTmpDir(handle, 'run-1');
    expect(fs.existsSync(path.join(tmp.host, 'cancel.0'))).toBe(true);
    expect(await runKubernetesAttempt([path.join(tmp.host, '.env.0.json'), root, path.join(tmp.host, 'pid.0'), '', '/does-not-exist'])).toBe(143);
    expect(f.client.commands.some((entry) => entry.command[2]?.includes('kill -s TERM '))).toBe(true);
    await f.iso.release(handle, 'run-1');
  });

  it('an API outage or closed local transport cannot make the real caller declare the remote run quiescent', async () => {
    const f = await fixture(); const { root, handle } = await managed(f);
    const spawned = f.iso.spawn(handle, { command: 'codex', args: [] }, opts(root));
    spawned.child.emit('close', 125, null); // local transport exit is not proof of remote exit.
    f.client.failExec = true;
    expect(await f.iso.isAlive(spawned.ownership)).toBe(true);
    const get = f.client.get.bind(f.client);
    const spy = vi.spyOn(f.client, 'get').mockImplementation(async (name) => { if (name === handle.subjectId) throw new Error('API unavailable'); return get(name); });
    const runs = createChatRunService({ isolation: f.iso, createSseResponse: () => ({ send: () => true, end: () => {}, cleanup: () => {} }), createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }) });
    expect(await runs.terminateProcessTree(runs.create(), spawned.child, encodeOwnership(spawned.ownership), { gracefulWaitMs: 0, termGraceMs: 0, killGraceMs: 0 })).toMatchObject({ quiescent: false });
    expect(f.client.pods.has(handle.subjectId)).toBe(true);
    spy.mockRestore();
    expect(await f.iso.signal(spawned.ownership, 'SIGKILL')).toBe(true);
    expect(f.client.pods.has(handle.subjectId)).toBe(false);
    await f.iso.release(handle, 'run-1');
  });

  it('refuses a planted temp parent symlink before writing provider env or prompt', async () => {
    const f = await fixture(); const { root, handle } = await managed(f);
    const foreign = path.join(f.dataDir, 'users/user-v/private'); fs.mkdirSync(foreign, { recursive: true });
    fs.symlinkSync(foreign, path.join(handle.hostRoots!.runTmp, 'run-1'));
    expect(() => f.iso.spawn(handle, { command: 'codex', args: [] }, { ...opts(root, { OPENAI_API_KEY: 'private-key' }), stdinPrompt: 'private-prompt' })).toThrow();
    expect(fs.readdirSync(foreign)).toEqual([]);
    expect(f.client.spawned).toHaveLength(0);
  });

  it.skipIf(process.platform !== 'linux')('keeps writes on the held directory fd if the mounted parent is replaced after open', async () => {
    const f = await fixture(); const { root, handle } = await managed(f);
    const tmp = f.iso.runTmpDir(handle, 'run-1');
    const moved = path.join(handle.hostRoots!.runTmp, 'detached-run');
    const foreign = path.join(f.dataDir, 'users/user-v/private'); fs.mkdirSync(foreign, { recursive: true });
    const open = fs.openSync.bind(fs); let swapped = false; let runDirectoryOpens = 0;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      const fd = open(file, flags, mode);
      if (String(file).endsWith('/run-1') && typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY)) runDirectoryOpens++;
      if (!swapped && runDirectoryOpens === 2 && String(file).endsWith('/run-1') && typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY)) {
        swapped = true; fs.renameSync(tmp.host, moved); fs.symlinkSync(foreign, tmp.host);
      }
      return fd;
    });
    // The fake transport follows the public path; it may fail, but private writes
    // must stay in the already-open original directory and never reach foreign data.
    try { f.iso.spawn(handle, { command: 'codex', args: [] }, { ...opts(root, { OPENAI_API_KEY: 'private-key' }), stdinPrompt: 'private-prompt' }); } catch { /* transport sees swapped path */ }
    expect(swapped).toBe(true); expect(fs.readdirSync(foreign)).toEqual([]);
    expect(fs.readFileSync(path.join(moved, '.env.0.json'), 'utf8')).toContain('private-key');
    expect(fs.readFileSync(path.join(moved, '.stdin.0'), 'utf8')).toBe('private-prompt');
  });

  it('reaps unregistered subject/probe/login crash windows on a same-Pod-UID daemon restart', async () => {
    const f = await fixture(); const { root, handle } = await managed(f);
    const subject = f.client.pods.get(handle.subjectId)!;
    f.db.prepare('DELETE FROM daemon_isolation_subjects WHERE subject_id=?').run(handle.subjectId); // create -> registry crash gap
    const oldProbe = f.client.created.find((pod) => pod.metadata.labels?.['design-loom.io/role'] === 'probe')!;
    const login = structuredClone(oldProbe); login.metadata.name = `loom-login-${'c'.repeat(32)}`; login.metadata.uid = randomUUID(); login.metadata.labels!['design-loom.io/role'] = 'login'; login.metadata.annotations!['design-loom.io/hub-user'] = 'user-u'; f.client.pods.set(login.metadata.name, login);
    const foreign = structuredClone(oldProbe); foreign.metadata.name = `loom-probe-${'d'.repeat(32)}`; foreign.metadata.uid = randomUUID(); foreign.metadata.ownerReferences![0]!.uid = randomUUID(); f.client.pods.set(foreign.metadata.name, foreign);
    const next = await createKubernetesIsolation({ ...f.deps, daemonInstanceId: 'after-container-restart' }); runtimes.push(next); await next.preflight();
    for (const pod of [subject, oldProbe, login]) expect(f.client.deleted).toContainEqual({ name: pod.metadata.name, uid: pod.metadata.uid });
    expect(f.client.pods.get(foreign.metadata.name)!.metadata.uid).toBe(foreign.metadata.uid);
    const fresh = await next.prepare({ actor: actor('user-u'), projectId: 'p', projectDir: root, projectKind: 'managed', extraRoots: [], reason: 'run' });
    expect(f.client.pods.get(fresh.subjectId)!.metadata.uid).not.toBe(subject.metadata.uid);
  });

  it('removes a timed-out probe UID and confines auxiliary execution cleanup to a separate helper Pod', async () => {
    const f = await fixture(); const { root, handle } = await managed(f);
    const run = f.iso.spawn(handle, { command: 'codex', args: [] }, opts(root));
    const oldProbe = f.client.created.find((pod) => pod.metadata.labels?.['design-loom.io/role'] === 'probe')!;
    const exec = f.client.exec.bind(f.client);
    vi.spyOn(f.client, 'exec').mockImplementation(async (name, uid, command) => { if (command.includes('hang')) throw new KubernetesExecLimitError(); return exec(name, uid, command); });
    await expect(f.iso.exec(null, 'hang', [], { timeout: 1 })).rejects.toBeInstanceOf(KubernetesExecLimitError);
    expect(f.client.deleted).toContainEqual({ name: oldProbe.metadata.name, uid: oldProbe.metadata.uid });
    await f.iso.exec(null, 'codex', ['--help'], {});
    expect(f.client.created.filter((pod) => pod.metadata.labels?.['design-loom.io/role'] === 'probe')).toHaveLength(2);
    await expect(f.iso.exec(handle, 'hang', [], { timeout: 1 })).rejects.toBeInstanceOf(KubernetesExecLimitError);
    const helper = f.client.created.find((pod) => pod.metadata.labels?.['design-loom.io/role'] === 'helper')!;
    expect(f.client.deleted).toContainEqual({ name: helper.metadata.name, uid: helper.metadata.uid });
    expect(await f.iso.isAlive(run.ownership)).toBe(true);
    await f.iso.release(handle, 'run-1');
  });

  it('does not let stale concurrent probe cleanup orphan a replacement Pod', async () => {
    const f = await fixture();
    const oldProbe = f.client.created.find((pod) => pod.metadata.labels?.['design-loom.io/role'] === 'probe')!;
    const exec = f.client.exec.bind(f.client);
    vi.spyOn(f.client, 'exec').mockImplementation(async (...args) => {
      if (args[2].includes('hang')) throw new KubernetesExecLimitError();
      return exec(...args);
    });
    const get = f.client.get.bind(f.client);
    let oldLookups = 0;
    let releaseSecondLookup!: () => void;
    const secondLookup = new Promise<void>((resolve) => { releaseSecondLookup = resolve; });
    vi.spyOn(f.client, 'get').mockImplementation(async (name) => {
      if (name === oldProbe.metadata.name && ++oldLookups === 2) {
        await secondLookup;
        return null;
      }
      return get(name);
    });

    const first = f.iso.exec(null, 'hang', [], { timeout: 1 });
    const second = f.iso.exec(null, 'hang', [], { timeout: 1 });
    await expect(first).rejects.toBeInstanceOf(KubernetesExecLimitError);
    await f.iso.exec(null, 'codex', ['--help'], {});
    releaseSecondLookup();
    await expect(second).rejects.toBeInstanceOf(KubernetesExecLimitError);
    await f.iso.exec(null, 'codex', ['--help'], {});

    expect(f.client.created.filter((pod) => pod.metadata.labels?.['design-loom.io/role'] === 'probe')).toHaveLength(2);
  });

  it('metadata probes use a fixed clean image environment and reject unsupported helper options', async () => {
    const f = await fixture(); const { handle } = await managed(f);
    await f.iso.exec(null, 'codex', ['--help'], { cwd: os.tmpdir(), env: { HOME: '/daemon-private', OPENAI_API_KEY: TOKEN, OD_HUB_CONTROL_KEY: TOKEN, KUBERNETES_SERVICE_HOST: 'private-api', LANG: 'untrusted-env' }, maxBuffer: 8 * 1024 * 1024 });
    const invocation = f.client.commands.at(-1)!.command;
    expect(invocation[2]).toContain('cd /tmp && exec env -i HOME=/home/od');
    expect(JSON.stringify(invocation)).not.toMatch(/gitlab-test-token-never-visible|daemon-private|private-api|untrusted-env/);
    const before = f.client.created.length;
    await expect(f.iso.exec(null, 'codex', [], { cwd: '/daemon-private' })).rejects.toMatchObject({ code: 'ISOLATION_UNAVAILABLE' });
    await expect(f.iso.exec(null, 'codex', [], { shell: true })).rejects.toMatchObject({ code: 'ISOLATION_UNAVAILABLE' });
    await expect(f.iso.exec(handle, 'codex', [], { env: {} })).rejects.toMatchObject({ code: 'ISOLATION_UNAVAILABLE' });
    await expect(f.iso.exec(handle, 'codex', [], { cwd: '/workspace/p' })).rejects.toMatchObject({ code: 'ISOLATION_UNAVAILABLE' });
    expect(f.client.created).toHaveLength(before);
  });

  it('fails closed when manifest/image, PVC canary or unrecorded Pod authority does not match', async () => {
    const f = await fixture(); const { root, handle } = await managed(f);
    f.db.prepare('DELETE FROM daemon_isolation_subjects WHERE subject_id=?').run(handle.subjectId);
    await expect(f.iso.prepare({ actor: actor('user-u'), projectId: 'p', projectDir: root, extraRoots: [], reason: 'run' })).rejects.toMatchObject({ code: 'ISOLATION_SUBJECT_FAILED' });
    const newRuntime = await createKubernetesIsolation(f.deps); runtimes.push(newRuntime);
    f.client.imageDigest = `sha256:${'b'.repeat(64)}`;
    await expect(newRuntime.preflight()).rejects.toMatchObject({ code: 'ISOLATION_IMAGE_MISSING' });
    expect(f.client.created.filter((pod) => pod.metadata.labels?.['design-loom.io/role'] === 'canary').every((pod) => !f.client.pods.has(pod.metadata.name))).toBe(true);
  });

  it('routes agent egress through the configured proxy in subject, login and probe Pods only', async () => {
    const proxy = 'http://connect-gateway.egress.svc.cluster.local:3128';
    const env = { OD_K8S_NAMESPACE: 'design-loom', OD_K8S_DATA_PVC: 'daemon-data', OD_K8S_NODE_NAME: 'worker-02', OD_K8S_DAEMON_POD_NAME: 'loom-daemon', OD_K8S_DAEMON_POD_UID: DAEMON_UID, OD_AGENT_IMAGE: `registry.test/agent@${DIGEST}`, OD_ISOLATION_DAEMON_URL: 'http://daemon:7456', OD_ISOLATION_SUBJECT_SCOPE: 'project', OD_AGENT_HTTPS_PROXY: proxy, OD_AGENT_NO_PROXY: 'gitlab.internal' };
    const f = await fixture({ env });
    const { root, handle } = await managed(f);
    const noProxy = 'localhost,127.0.0.1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,.svc,.cluster.local,daemon,gitlab.internal';
    const expected = { HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: noProxy, no_proxy: noProxy };
    const subject = [...f.client.pods.values()].find((p) => p.metadata.labels?.['design-loom.io/role'] === 'subject')!;
    const podEnv = Object.fromEntries((subject.spec.containers as Array<{ env: Array<{ name: string; value?: string }> }>)[0]!.env.map((e) => [e.name, e.value]));
    expect(podEnv).toMatchObject(expected);
    // docs/next/feishu.md §8: the Hub-only egress token is never in an agent Pod — no Secret volume, env reference or proxy credential.
    const specText = JSON.stringify(subject.spec);
    expect(specText).not.toMatch(/secretKeyRef|secretRef|"secret"|hub-egress|FEISHU|Proxy-Authorization/i);
    expect((subject.spec.volumes as Array<Record<string, unknown>>).every((v) => !('secret' in v))).toBe(true);
    const r = f.iso.spawn(handle, { command: '/host/bin/codex', args: [] }, opts(root, { HTTPS_PROXY: 'http://user-supplied:1', OD_AGENT_HTTPS_PROXY: proxy }));
    expect(r.subjectEnv).toMatchObject(expected);
    expect(r.subjectEnv.OD_AGENT_HTTPS_PROXY).toBeUndefined();
    await f.iso.exec(null, 'codex', ['--version'], { cwd: os.tmpdir() });
    expect(f.client.commands.at(-1)!.command[2]).toContain(`HTTPS_PROXY=${proxy}`);
    const localSpawn = vi.fn(() => child());
    const g = await fixture({ env, spawnImpl: localSpawn as never });
    g.iso.startLoginSubject!({ hubUserId: 'user-u', name: 'od-login-user-u-codex-1234', command: ['codex', 'login'] });
    const record = JSON.parse(fs.readFileSync((localSpawn.mock.calls[0] as unknown as [string, string[]])[1][1]!, 'utf8')) as { pod: KubernetesPod };
    const loginEnv = Object.fromEntries((record.pod.spec.containers as Array<{ env: Array<{ name: string; value?: string }> }>)[0]!.env.map((e) => [e.name, e.value]));
    expect(loginEnv).toMatchObject(expected);
    await expect(fixture({ env: { ...env, OD_AGENT_HTTPS_PROXY: 'socks5h://user:secret@192.0.2.130:10808' } })).rejects.toMatchObject({ code: 'ISOLATION_UNAVAILABLE' });
  });

  it('leaves agent Pods without proxy env when no egress proxy is configured', async () => {
    const f = await fixture(); const { root, handle } = await managed(f);
    const r = f.iso.spawn(handle, { command: '/host/bin/codex', args: [] }, opts(root, { HTTPS_PROXY: 'http://daemon-own:1' }));
    expect(Object.keys(r.subjectEnv).filter((k) => /_proxy$/i.test(k))).toEqual([]);
  });

  it('login bridge has only own homes, no project/data/catalog mounts or sensitive child env', async () => {
    const localSpawn = vi.fn(() => child()); const f = await fixture({ spawnImpl: localSpawn as never });
    const login = f.iso.startLoginSubject!({ hubUserId: 'user-u', name: 'od-login-user-u-codex-1234', command: ['codex', 'login'] });
    const [, argv, options] = localSpawn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
    expect(argv[0]).toContain('kubernetes-login-bridge.js');
    const record = JSON.parse(fs.readFileSync(argv[1]!, 'utf8')) as { pod: KubernetesPod };
    expect(mounts(record.pod).filter((m) => m.name === 'data').map((m) => m.mountPath)).toEqual(['/home/od', '/home/od/.od-homes/claude', '/home/od/.od-homes/codex']);
    // Each agent's login lands where a run materializes it (login-files.ts).
    const loginEnv = Object.fromEntries((record.pod.spec.containers as Array<{ env: Array<{ name: string; value?: string }> }>)[0]!.env.map((e) => [e.name, e.value]));
    expect(loginEnv).toMatchObject({ CODEX_HOME: '/home/od/.od-homes/codex', CLAUDE_CONFIG_DIR: '/home/od/.od-homes/claude', XDG_CONFIG_HOME: '/home/od/.config', NO_OPEN_BROWSER: '1' });
    expect(JSON.stringify(options.env)).not.toContain(TOKEN); expect(JSON.stringify(record)).not.toContain('OD_DAEMON_URL');
    await f.iso.removeLoginSubject!('od-login-user-u-codex-1234'); expect(login!.kill).toHaveBeenCalledWith('SIGTERM');
  });
});

describe('Kubernetes startup preflight on a slow agent-image pull', () => {
  /** Models kubelet pulling the agent image for `pullMs` before the Pod turns Ready. */
  function slowPull(f: Awaited<ReturnType<typeof fixture>>, pullMs: number, waiting: string) {
    const budgets: Array<{ role: string | undefined; timeoutMs: number }> = [];
    vi.spyOn(f.client, 'waitReady').mockImplementation(async (name, uid, timeoutMs, onWait) => {
      const pod = f.client.pods.get(name)!; if (pod.metadata.uid !== uid) throw new Error('UID changed');
      const role = pod.metadata.labels?.['design-loom.io/role'];
      budgets.push({ role, timeoutMs });
      if (role !== 'canary') return pod;
      onWait?.(`phase Pending, container waiting: ${waiting}`);
      if (timeoutMs < pullMs) throw new KubernetesCommandError(null, `Kubernetes Pod readiness timed out after ${Math.round(timeoutMs / 1000)}s (phase Pending, container waiting: ${waiting})`);
      return pod;
    });
    return budgets;
  }

  it('waits through a 150 s pull within the startup budget and logs the canary state', async () => {
    const f = await fixture();
    const budgets = slowPull(f, 150_000, 'ContainerCreating');
    const lines: string[] = [];
    const next = await createKubernetesIsolation({ ...f.deps, daemonInstanceId: 'slow-pull', log: (line) => lines.push(line) }); runtimes.push(next);
    await expect(next.preflight()).resolves.toMatchObject({ image: { digest: DIGEST } });
    const canary = budgets.find((entry) => entry.role === 'canary')!;
    expect(canary.timeoutMs).toBeGreaterThanOrEqual(239_000);
    expect(canary.timeoutMs).toBeLessThanOrEqual(240_000);
    expect(lines.some((line) => /^canary Pod loom-canary-[0-9a-f]{32} not ready: phase Pending, container waiting: ContainerCreating$/.test(line))).toBe(true);
    expect(f.client.pods.size).toBeGreaterThan(0);
    expect([...f.client.pods.values()].some((pod) => pod.metadata.labels?.['design-loom.io/role'] === 'canary')).toBe(false);
  });

  it('reports the kubelet reason when the image cannot be pulled within the budget', async () => {
    const f = await fixture();
    const reason = 'ImagePullBackOff: Back-off pulling image "registry.test/agent@sha256:abc"';
    slowPull(f, Number.POSITIVE_INFINITY, reason);
    const lines: string[] = [];
    const next = await createKubernetesIsolation({ ...f.deps, daemonInstanceId: 'pull-backoff', log: (line) => lines.push(line) }); runtimes.push(next);
    const failure = await next.preflight().then(() => null, (error: unknown) => error as Error & { code?: string });
    expect(failure?.code).toBe('ISOLATION_UNAVAILABLE');
    expect(failure?.message).toContain('within 240s');
    expect(failure?.message).toContain(reason);
    expect(lines.some((line) => line.includes(reason))).toBe(true);
    expect([...f.client.pods.values()].some((pod) => pod.metadata.labels?.['design-loom.io/role'] === 'canary')).toBe(false);
  });

  it('reads OD_K8S_PREFLIGHT_TIMEOUT_MS within bounds and defaults to 240 s', () => {
    expect(kubernetesPreflightTimeoutMs({})).toBe(240_000);
    expect(kubernetesPreflightTimeoutMs({ OD_K8S_PREFLIGHT_TIMEOUT_MS: '600000' })).toBe(600_000);
    for (const invalid of ['', '29999', '900001', '4m', '-1']) expect(kubernetesPreflightTimeoutMs({ OD_K8S_PREFLIGHT_TIMEOUT_MS: invalid })).toBe(240_000);
  });
});

describe('#27 G2 GitLab snapshots on Kubernetes', () => {
  it('a snapshot is written to the PVC run dir and named by its subject path; the agent env file and Pod spec never carry the credential; release removes it', async () => {
    const f = await fixture();
    const { root, handle } = await managed(f);
    const scratch = f.iso.runTmpDir(handle, 'run-1');
    expect(scratch).toEqual({ host: path.join(f.dataDir, 'users', 'user-u', 'run-tmp', 'run-1'), subject: '/od/run-tmp/run-1' });
    const snap = await localSnapshot();
    const made = await materializeSnapshot({ git: snap.git, fetched: snap.fetched, sha: snap.sha, repositoryId: 9, subdir: null, scratch, limits: GITLAB_CLONE_LIMITS });
    expect(made.subjectPath).toBe(`/od/run-tmp/run-1/gitlab/9-${snap.sha.slice(0, 12)}`);
    expect(made.hostPath).toBe(path.join(scratch.host, 'gitlab', `9-${snap.sha.slice(0, 12)}`));
    expect(fs.readFileSync(path.join(made.hostPath, 'README.md'), 'utf8')).toBe('# app\n');
    // A4: even with the credential in the daemon-side env, neither the run env file nor any Pod spec carries it.
    f.iso.spawn(handle, { command: '/host/bin/codex', args: [] }, { ...opts(root, { OD_GIT_CREDENTIAL: TOKEN, PATH: '/bin' }) });
    expect(fs.readFileSync(path.join(scratch.host, '.env.0.json'), 'utf8')).not.toContain(TOKEN);
    expect(JSON.stringify(f.client.created)).not.toContain(TOKEN);
    expect(JSON.stringify(f.client.spawned.map((s) => s.command))).not.toContain(TOKEN);
    await f.iso.release(handle, 'run-1');
    expect(fs.existsSync(scratch.host)).toBe(false);
    fs.rmSync(snap.root, { recursive: true, force: true });
  });
});

describe('Kubernetes preflight reports the agent image interpreters', () => {
  it('asks the probe Pod and returns verified versions; a failed probe is not a preflight failure', async () => {
    const f = await fixture();
    const exec = f.client.exec.bind(f.client);
    const answer = vi.spyOn(f.client, 'exec').mockImplementation(async (name, uid, command) => {
      if (command[0] === 'sh' && command[2] === AGENT_INTERPRETER_PROBE) return { code: 0, stdout: 'python Python 3.13.5\npython3 Python 3.13.5\nnode v24.11.0\n', stderr: '' };
      return exec(name, uid, command);
    });
    const next = await createKubernetesIsolation({ ...f.deps, daemonInstanceId: 'interpreters' }); runtimes.push(next);
    const report = await next.preflight();
    expect(report.agentRuntime).toEqual({ interpreters: [
      { name: 'Python', commands: ['python', 'python3'], version: '3.13.5' },
      { name: 'Node.js', commands: ['node'], version: '24.11.0' },
    ] });
    const probeCall = answer.mock.calls.find(([, , command]) => command[2] === AGENT_INTERPRETER_PROBE)!;
    expect(f.client.pods.get(probeCall[0])?.metadata.labels?.['design-loom.io/role']).toBe('probe');

    answer.mockImplementation(async (name, uid, command) => {
      if (command[2] === AGENT_INTERPRETER_PROBE) throw new Error('transport disconnected');
      return exec(name, uid, command);
    });
    const degraded = await createKubernetesIsolation({ ...f.deps, daemonInstanceId: 'interpreters-down' }); runtimes.push(degraded);
    await expect(degraded.preflight()).resolves.toMatchObject({ agentRuntime: null });
  });
});
