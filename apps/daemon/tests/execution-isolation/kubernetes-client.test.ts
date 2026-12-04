import { ChildProcess, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKubernetesClient, describePodWait, kubernetesClientEnv, KubernetesExecLimitError, type KubernetesClient, type KubernetesPod } from '../../src/services/execution-isolation/kubernetes-client.js';
import { runKubernetesLoginBridge } from '../../src/services/execution-isolation/kubernetes-login-bridge.js';

const UID = '12345678-1234-1234-1234-123456789abc';
const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-kubernetes-client-')); roots.push(root);
  const sa = path.join(root, 'service-account'); fs.mkdirSync(sa); fs.writeFileSync(path.join(sa, 'ca.crt'), 'test-CA'); fs.writeFileSync(path.join(sa, 'token'), 'token-before-rotation');
  const responses: Array<{ status: number; value: unknown }> = [];
  const requests: Array<{ url: URL; options: Record<string, unknown>; body: unknown }> = [];
  const requestImpl = vi.fn((url: URL, options: Record<string, unknown>, callback: (response: EventEmitter & { statusCode: number }) => void) => {
    const req = new EventEmitter() as EventEmitter & { end: (text: string) => void };
    req.end = (text) => {
      requests.push({ url, options, body: text ? JSON.parse(text) : undefined });
      queueMicrotask(() => { const next = responses.shift()!; const response = Object.assign(new EventEmitter(), { statusCode: next.status }); callback(response); response.emit('data', Buffer.from(JSON.stringify(next.value))); response.emit('end'); });
    };
    return req;
  });
  const spawned: Array<{ args: string[]; env: NodeJS.ProcessEnv; child: ChildProcess }> = [];
  const spawnImpl = vi.fn((_bin: string, args: string[], options: { env: NodeJS.ProcessEnv }) => { const child = new ChildProcess(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = vi.fn(() => { queueMicrotask(() => child.emit('close', null, 'SIGKILL')); return true; }); spawned.push({ args, env: options.env, child }); return child; });
  const client = createKubernetesClient({ dataDir: root, namespace: 'design-loom', env: { KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT_HTTPS: '443', PATH: '/usr/bin', HOME: '/daemon/home', OD_SESSION_ENC_KEY: 'MASTER', OD_GIT_CREDENTIAL: 'GITLAB', OPENAI_API_KEY: 'PROVIDER' }, requestImpl: requestImpl as never, spawnImpl: spawnImpl as never, serviceAccountDir: sa });
  return { root, sa, client, responses, requests, spawned };
}

describe('native Kubernetes transport', () => {
  it('keeps credentials outside exec argv/env, follows service-account rotation, and deletes by API UID precondition', async () => {
    const f = fixture();
    const pod: KubernetesPod = { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'loom-agent', uid: UID, namespace: 'design-loom' }, spec: {} };
    f.responses.push({ status: 200, value: pod });
    expect((await f.client.get('loom-agent'))!.metadata.uid).toBe(UID);
    fs.writeFileSync(path.join(f.sa, 'token'), 'token-after-rotation');
    f.responses.push({ status: 200, value: { kind: 'Status' } }, { status: 404, value: { kind: 'Status' } });
    await f.client.delete('loom-agent', UID);
    expect(f.requests[0]!.options).toMatchObject({ rejectUnauthorized: true, headers: { Authorization: 'Bearer token-before-rotation' } });
    expect(f.requests[1]!.options).toMatchObject({ headers: { Authorization: 'Bearer token-after-rotation' } });
    expect(f.requests[1]!.body).toMatchObject({ kind: 'DeleteOptions', preconditions: { uid: UID } });
    const kubeconfig = fs.readFileSync(path.join(f.root, 'kubernetes-client.json'), 'utf8');
    expect(kubeconfig).toContain('tokenFile'); expect(kubeconfig).not.toContain('token-before-rotation'); expect(fs.statSync(path.join(f.root, 'kubernetes-client.json')).mode & 0o777).toBe(0o600);
    f.client.execSpawn('loom-agent', UID, ['printf', 'trusted-command'], ['pipe', 'pipe', 'pipe']);
    expect(f.spawned[0]!.env).toEqual({ PATH: '/usr/bin' });
    expect(JSON.stringify(f.spawned.map(({ args, env }) => ({ args, env })))).not.toMatch(/MASTER|GITLAB|PROVIDER|token-before-rotation|token-after-rotation/);
    expect(kubernetesClientEnv({ HOME: '/private', PATH: '/bin', OPENAI_API_KEY: 'private' })).toEqual({ PATH: '/bin' });
  });

  it('verifies UID inside the target Pod so a same-name replacement cannot execute the command', () => {
    const f = fixture(); f.client.execSpawn('loom-agent', UID, ['printf', 'trusted-command'], ['ignore', 'pipe', 'pipe']);
    const args = f.spawned[0]!.args;
    const shell = args.slice(args.indexOf('sh') + 1);
    const rejected = spawnSync('sh', shell, { env: { OD_K8S_POD_UID: 'different-uid' }, encoding: 'utf8' });
    expect(rejected.status).toBe(125); expect(rejected.stdout).toBe('');
    const accepted = spawnSync('sh', shell, { env: { OD_K8S_POD_UID: UID }, encoding: 'utf8' });
    expect(accepted.status).toBe(0); expect(accepted.stdout).toBe('trusted-command');
  });

  it('rejects delete conflicts and Pod replacement before readiness without killing the successor', async () => {
    const f = fixture(); f.responses.push({ status: 409, value: { kind: 'Status' } });
    await expect(f.client.delete('loom-agent', UID)).rejects.toMatchObject({ status: 409 });
    expect(f.requests).toHaveLength(1);
    f.responses.push({ status: 200, value: { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'loom-agent', uid: '87654321-1234-1234-1234-123456789abc' }, spec: {} } });
    await expect(f.client.waitReady('loom-agent', UID, 1)).rejects.toThrow('identity changed');
  });

  it('reports each Pod wait state and names the kubelet reason when readiness times out', async () => {
    const f = fixture();
    const waiting = (reason: string, message?: string) => ({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'loom-agent', uid: UID }, spec: {}, status: { phase: 'Pending', containerStatuses: [{ ready: false, state: { waiting: { reason, ...(message ? { message } : {}) } } }] } });
    f.responses.push(
      { status: 200, value: waiting('ContainerCreating') },
      { status: 200, value: waiting('ErrImagePull', 'rpc error: code = Unknown') },
      { status: 200, value: waiting('ImagePullBackOff', 'Back-off pulling image "registry.test/agent@sha256:abc"') },
      { status: 200, value: waiting('ImagePullBackOff', 'Back-off pulling image "registry.test/agent@sha256:abc"') },
    );
    const seen: string[] = [];
    await expect(f.client.waitReady('loom-agent', UID, 600, (line) => seen.push(line)))
      .rejects.toThrow(/readiness timed out after \d+s \(phase Pending, container waiting: ImagePullBackOff: Back-off pulling image "registry\.test\/agent@sha256:abc"\)/);
    expect(seen).toEqual([
      'phase Pending, container waiting: ContainerCreating',
      'phase Pending, container waiting: ErrImagePull: rpc error: code = Unknown',
      'phase Pending, container waiting: ImagePullBackOff: Back-off pulling image "registry.test/agent@sha256:abc"',
    ]);
  });

  it('describes unscheduled and terminated Pods', () => {
    expect(describePodWait(null)).toBe('Pod not found');
    expect(describePodWait({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'p' }, spec: {}, status: { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: '0/3 nodes are available' }] } }))
      .toBe('phase Pending, unscheduled: Unschedulable: 0/3 nodes are available');
    expect(describePodWait({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'p' }, spec: {}, status: { phase: 'Failed', containerStatuses: [{ state: { terminated: { reason: 'Error', exitCode: 1 } } }] } }))
      .toBe('phase Failed, container terminated: Error: exit 1');
  });

  it('normalizes standard PodList members on every page while preserving ownership and readiness fields', async () => {
    const f = fixture();
    // The API includes TypeMeta on the PodList envelope, not each member.
    const first = { metadata: { name: 'loom-agent', uid: UID, namespace: 'design-loom', labels: { 'design-loom.io/storage-scope': 'abc' }, ownerReferences: [{ apiVersion: 'v1', kind: 'Pod', name: 'daemon-0', uid: UID, controller: true, blockOwnerDeletion: false }] }, spec: { nodeName: 'worker-02' }, status: { phase: 'Running' } };
    const second = { metadata: { name: 'loom-probe', uid: '87654321-1234-1234-1234-123456789abc', annotations: { 'design-loom.io/daemon-instance': 'previous' } }, spec: {}, status: { conditions: [{ type: 'Ready', status: 'True' }] } };
    f.responses.push({ status: 200, value: { apiVersion: 'v1', kind: 'PodList', items: [first], metadata: { continue: 'page-two' } } }, { status: 200, value: { apiVersion: 'v1', kind: 'PodList', items: [second], metadata: {} } });
    expect(await f.client.list('design-loom.io/storage-scope=abc')).toEqual([{ ...first, apiVersion: 'v1', kind: 'Pod' }, { ...second, apiVersion: 'v1', kind: 'Pod' }]);
    expect(f.requests[0]!.url.searchParams.get('labelSelector')).toBe('design-loom.io/storage-scope=abc');
    expect(f.requests[1]!.url.searchParams.get('continue')).toBe('page-two');
  });

  it.each([
    ['explicit wrong kind', { apiVersion: 'v1', kind: 'Service', metadata: { name: 'loom-agent', uid: UID }, spec: {} }],
    ['explicit null kind', { apiVersion: 'v1', kind: null, metadata: { name: 'loom-agent', uid: UID }, spec: {} }],
    ['explicit wrong API version', { apiVersion: 'apps/v1', kind: 'Pod', metadata: { name: 'loom-agent', uid: UID }, spec: {} }],
    ['explicit null API version', { apiVersion: null, kind: 'Pod', metadata: { name: 'loom-agent', uid: UID }, spec: {} }],
    ['missing name', { metadata: { uid: UID }, spec: {} }],
    ['empty name', { apiVersion: 'v1', kind: 'Pod', metadata: { name: '', uid: UID }, spec: {} }],
    ['missing UID', { metadata: { name: 'loom-agent' }, spec: {} }],
    ['invalid UID type', { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'loom-agent', uid: 42 }, spec: {} }],
    ['missing spec', { metadata: { name: 'loom-agent', uid: UID } }],
    ['invalid spec type', { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'loom-agent', uid: UID }, spec: 'not-an-object' }],
    ['non-object member', null],
  ])('rejects a PodList member with %s', async (_case, member) => {
    const f = fixture();
    f.responses.push({ status: 200, value: { apiVersion: 'v1', kind: 'PodList', items: [member] } });
    await expect(f.client.list('design-loom.io/storage-scope=abc')).rejects.toThrow('invalid Pod');
  });

  it('rejects a PodList envelope from another API version', async () => {
    const f = fixture();
    f.responses.push({ status: 200, value: { apiVersion: 'apps/v1', kind: 'PodList', items: [] } });
    await expect(f.client.list('design-loom.io/storage-scope=abc')).rejects.toThrow('Pod listing failed');
  });

  it.each(['get', 'create'] as const)('does not infer TypeMeta for an independent %s Pod response', async (method) => {
    const f = fixture();
    f.responses.push({ status: method === 'get' ? 200 : 201, value: { metadata: { name: 'loom-agent', uid: UID }, spec: {} } });
    const result = method === 'get' ? f.client.get('loom-agent') : f.client.create({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'loom-agent' }, spec: {} });
    await expect(result).rejects.toThrow('invalid Pod');
  });

  it('reports a bounded transport limit distinctly so the caller can remove the remote Pod', async () => {
    const f = fixture();
    const output = f.client.exec('loom-agent', UID, ['yes'], 30_000);
    f.spawned[0]!.child.stdout!.emit('data', Buffer.alloc(4 * 1024 * 1024 + 1));
    await expect(output).rejects.toBeInstanceOf(KubernetesExecLimitError);
    expect(f.spawned[0]!.child.kill).toHaveBeenCalledWith('SIGKILL');
    vi.useFakeTimers();
    const timeout = f.client.exec('loom-agent', UID, ['sleep', 'infinity'], 1);
    const rejected = expect(timeout).rejects.toBeInstanceOf(KubernetesExecLimitError);
    await vi.advanceTimersByTimeAsync(1); await rejected;
    const modelList = f.client.exec('loom-agent', UID, ['models'], 30_000, 8 * 1024 * 1024);
    const last = f.spawned.at(-1)!.child;
    last.stdout!.emit('data', Buffer.alloc(6 * 1024 * 1024)); last.emit('close', 0, null);
    expect((await modelList).stdout.length).toBe(6 * 1024 * 1024);
    expect(last.kill).not.toHaveBeenCalled();
  });

  it('login async bridge exposes real streams, records UID before exec and always removes that UID', async () => {
    const f = fixture();
    const pod: KubernetesPod = { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'loom-login', labels: { 'design-loom.io/role': 'login' } }, spec: {} };
    const file = path.join(f.root, 'login.json'); fs.writeFileSync(file, JSON.stringify({ dataDir: f.root, namespace: 'design-loom', pod, command: ['codex', 'login'] }));
    const remote = new ChildProcess(); remote.stdin = new PassThrough(); remote.stdout = new PassThrough(); remote.stderr = new PassThrough();
    const create = vi.fn(async () => ({ ...pod, metadata: { ...pod.metadata, uid: UID } }));
    const waitReady = vi.fn(async () => ({ ...pod, metadata: { ...pod.metadata, uid: UID } }));
    const execSpawn = vi.fn(() => { expect(JSON.parse(fs.readFileSync(file, 'utf8')).uid).toBe(UID); queueMicrotask(() => remote.emit('close', 0, null)); return remote; });
    const remove = vi.fn(async () => {});
    const client = { create, waitReady, execSpawn, delete: remove } as unknown as KubernetesClient;
    expect(await runKubernetesLoginBridge(file, client)).toBe(0);
    expect(execSpawn).toHaveBeenCalledWith('loom-login', UID, ['codex', 'login'], ['pipe', 'pipe', 'pipe']);
    expect(remove).toHaveBeenCalledWith('loom-login', UID); expect(fs.existsSync(file)).toBe(false);
  });
});
