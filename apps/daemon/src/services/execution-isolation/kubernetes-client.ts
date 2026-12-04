import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';

export interface KubernetesPod {
  apiVersion: 'v1';
  kind: 'Pod';
  metadata: { name: string; namespace?: string; uid?: string; labels?: Record<string, string>; annotations?: Record<string, string>; ownerReferences?: Array<{ apiVersion: string; kind: string; name: string; uid: string; controller: boolean; blockOwnerDeletion: boolean }> };
  spec: Record<string, unknown>;
  status?: {
    phase?: string;
    conditions?: Array<{ type: string; status: string; reason?: string; message?: string }>;
    containerStatuses?: Array<{
      imageID?: string;
      ready?: boolean;
      state?: { waiting?: { reason?: string; message?: string }; terminated?: { reason?: string; exitCode?: number; message?: string } };
    }>;
  };
}

/**
 * One line naming why a Pod is not Ready yet: phase, an unscheduled reason, and
 * the container's waiting/terminated reason (ContainerCreating, ErrImagePull,
 * ImagePullBackOff, …) with kubelet's message, bounded for logs.
 */
export function describePodWait(pod: KubernetesPod | null | undefined): string {
  if (!pod) return 'Pod not found';
  const clip = (text: string | undefined) => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
  const parts = [`phase ${pod.status?.phase ?? 'unknown'}`];
  const scheduled = pod.status?.conditions?.find((entry) => entry.type === 'PodScheduled');
  if (scheduled && scheduled.status !== 'True') parts.push(`unscheduled: ${clip([scheduled.reason, scheduled.message].filter(Boolean).join(': ')) || 'pending'}`);
  const state = pod.status?.containerStatuses?.[0]?.state;
  if (state?.waiting) parts.push(`container waiting: ${clip([state.waiting.reason, state.waiting.message].filter(Boolean).join(': ')) || 'unknown'}`);
  else if (state?.terminated) parts.push(`container terminated: ${clip([state.terminated.reason, state.terminated.exitCode === undefined ? '' : `exit ${state.terminated.exitCode}`, state.terminated.message].filter(Boolean).join(': '))}`);
  return parts.join(', ');
}

export interface KubernetesExecResult { stdout: string; stderr: string; code: number }

export interface KubernetesClient {
  get(name: string): Promise<KubernetesPod | null>;
  list(labelSelector: string): Promise<KubernetesPod[]>;
  create(pod: KubernetesPod): Promise<KubernetesPod>;
  /** API-side precondition: a same-name replacement is never removed. */
  delete(name: string, uid: string): Promise<void>;
  /** `onWait` hears each change of {@link describePodWait} while the Pod is not Ready. */
  waitReady(name: string, uid: string, timeoutMs: number, onWait?: (description: string) => void): Promise<KubernetesPod>;
  execSpawn(name: string, uid: string, command: string[], stdio: ['pipe' | 'ignore', 'pipe', 'pipe']): ChildProcess;
  exec(name: string, uid: string, command: string[], timeoutMs: number, maxBuffer?: number): Promise<KubernetesExecResult>;
}

const SERVICE_ACCOUNT = '/var/run/secrets/kubernetes.io/serviceaccount';
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const UID_GUARD = 'test "$OD_K8S_POD_UID" = "$1" || exit 125; shift; exec "$@"';

export class KubernetesCommandError extends Error {
  constructor(readonly status: number | null, message: string) {
    super(message);
    this.name = 'KubernetesCommandError';
  }
}

export class KubernetesExecLimitError extends KubernetesCommandError {
  constructor() { super(null, 'Kubernetes exec transport exceeded its limit'); this.name = 'KubernetesExecLimitError'; }
}

/** The transport child gets no provider, Hub, GitLab or daemon credentials. */
export function kubernetesClientEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (source.PATH) env.PATH = source.PATH;
  return env;
}

export function createKubernetesClient(options: {
  env: NodeJS.ProcessEnv;
  dataDir: string;
  namespace: string;
  requestImpl?: typeof https.request;
  spawnImpl?: typeof spawn;
  serviceAccountDir?: string;
}): KubernetesClient {
  const host = options.env.KUBERNETES_SERVICE_HOST;
  const port = options.env.KUBERNETES_SERVICE_PORT_HTTPS ?? '443';
  if (!host || !/^[a-zA-Z0-9.:-]+$/.test(host) || !/^\d+$/.test(port)) {
    throw new KubernetesCommandError(null, 'Kubernetes in-cluster API configuration is missing');
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(options.namespace)) {
    throw new KubernetesCommandError(null, 'invalid Kubernetes namespace');
  }
  const serviceAccountDir = options.serviceAccountDir ?? SERVICE_ACCOUNT;
  const tokenFile = path.join(serviceAccountDir, 'token');
  const caFile = path.join(serviceAccountDir, 'ca.crt');
  const ca = fs.readFileSync(caFile);
  const server = `https://${host.includes(':') ? `[${host}]` : host}:${port}`;
  const apiPrefix = `/api/v1/namespaces/${options.namespace}/pods`;
  // tokenFile follows projected service-account rotation without copying its bytes.
  const kubeconfig = path.join(options.dataDir, 'kubernetes-client.json');
  if (fs.existsSync(kubeconfig) && !fs.lstatSync(kubeconfig).isFile()) throw new KubernetesCommandError(null, 'Kubernetes client config must be a plain file');
  const staged = `${kubeconfig}.${randomUUID()}`;
  const fd = fs.openSync(staged, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({ apiVersion: 'v1', kind: 'Config', clusters: [{ name: 'cluster', cluster: { server, 'certificate-authority': caFile } }], users: [{ name: 'daemon', user: { tokenFile } }], contexts: [{ name: 'daemon', context: { cluster: 'cluster', user: 'daemon', namespace: options.namespace } }], 'current-context': 'daemon' }));
    fs.fsyncSync(fd);
    fs.renameSync(staged, kubeconfig);
  } finally { fs.closeSync(fd); fs.rmSync(staged, { force: true }); }
  const env = kubernetesClientEnv(options.env);
  const spawnImpl = options.spawnImpl ?? spawn;
  const requestImpl = options.requestImpl ?? https.request;

  async function request(method: string, suffix: string, body?: unknown): Promise<{ status: number; value: unknown }> {
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    if (!token || /[\r\n]/.test(token)) throw new KubernetesCommandError(null, 'Kubernetes service-account token is unavailable');
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = requestImpl(new URL(apiPrefix + suffix, server), {
        method, ca, rejectUnauthorized: true, timeout: 30_000,
        headers: { Authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }) },
      }, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            response.destroy(new KubernetesCommandError(null, 'Kubernetes response exceeds the size limit'));
          } else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          try { resolve({ status: response.statusCode ?? 0, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
          catch { reject(new KubernetesCommandError(response.statusCode ?? null, 'Kubernetes returned an invalid JSON response')); }
        });
      });
      req.on('timeout', () => req.destroy(new KubernetesCommandError(null, 'Kubernetes API request timed out')));
      req.on('error', () => reject(new KubernetesCommandError(null, 'Kubernetes API request failed')));
      req.end(payload);
    });
  }

  function pod(value: unknown): KubernetesPod {
    const parsed = value as KubernetesPod | null;
    if (parsed?.kind !== 'Pod' || typeof parsed.metadata?.name !== 'string' || !parsed.metadata.uid || !parsed.spec) {
      throw new KubernetesCommandError(null, 'Kubernetes returned an invalid Pod');
    }
    return parsed;
  }

  function execSpawn(name: string, uid: string, command: string[], stdio: ['pipe' | 'ignore', 'pipe', 'pipe']): ChildProcess {
    if (!/^[a-z0-9-]{1,63}$/.test(name) || !/^[0-9a-f-]{36}$/.test(uid) || command.length === 0) {
      throw new KubernetesCommandError(null, 'Kubernetes exec identity is invalid');
    }
    return spawnImpl('kubectl', ['--kubeconfig', kubeconfig, '--namespace', options.namespace, 'exec', ...(stdio[0] === 'pipe' ? ['-i'] : []), name, '-c', 'agent', '--', 'sh', '-c', UID_GUARD, 'od-pod-uid', uid, ...command], { env, stdio, shell: false, detached: false, windowsHide: true });
  }

  const client: KubernetesClient = {
    async get(name) {
      const result = await request('GET', `/${encodeURIComponent(name)}`);
      if (result.status === 404) return null;
      if (result.status !== 200) throw new KubernetesCommandError(result.status, 'Kubernetes Pod lookup failed');
      return pod(result.value);
    },
    async list(labelSelector) {
      const items: KubernetesPod[] = [];
      let cursor = '';
      do {
        const query = new URLSearchParams({ labelSelector, limit: '100', ...(cursor ? { continue: cursor } : {}) });
        const result = await request('GET', `?${query}`);
        const value = result.value as { apiVersion?: unknown; kind?: unknown; items?: unknown[]; metadata?: { continue?: unknown } };
        if (result.status !== 200 || value?.apiVersion !== 'v1' || value.kind !== 'PodList' || !Array.isArray(value.items)) throw new KubernetesCommandError(result.status, 'Kubernetes Pod listing failed');
        items.push(...value.items.map((item) => {
          const member = item as Partial<KubernetesPod> | null;
          if (!member || typeof member !== 'object' || Array.isArray(member)
            || member.apiVersion !== undefined && member.apiVersion !== 'v1'
            || member.kind !== undefined && member.kind !== 'Pod'
            || typeof member.metadata?.name !== 'string' || !member.metadata.name
            || typeof member.metadata?.uid !== 'string' || !member.metadata.uid
            || !member.spec || typeof member.spec !== 'object' || Array.isArray(member.spec)) {
            throw new KubernetesCommandError(null, 'Kubernetes returned an invalid Pod');
          }
          // List members can omit TypeMeta; only this verified envelope supplies it.
          return pod({ ...member, apiVersion: member.apiVersion ?? 'v1', kind: member.kind ?? 'Pod' });
        }));
        cursor = typeof value.metadata?.continue === 'string' ? value.metadata.continue : '';
      } while (cursor);
      return items;
    },
    async create(definition) {
      const result = await request('POST', '', { ...definition, metadata: { ...definition.metadata, namespace: options.namespace } });
      if (result.status !== 201) throw new KubernetesCommandError(result.status, 'Kubernetes Pod creation failed');
      return pod(result.value);
    },
    async delete(name, uid) {
      const result = await request('DELETE', `/${encodeURIComponent(name)}`, { apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid }, gracePeriodSeconds: 0, propagationPolicy: 'Foreground' });
      if (![200, 202, 404].includes(result.status)) throw new KubernetesCommandError(result.status, 'Kubernetes Pod deletion refused');
      if (result.status === 404) return;
      const deadline = Date.now() + 30_000;
      while (true) {
        const remaining = await client.get(name);
        if (!remaining) return;
        if (remaining.metadata.uid !== uid) throw new KubernetesCommandError(null, 'Kubernetes Pod was replaced during deletion');
        if (Date.now() >= deadline) throw new KubernetesCommandError(null, 'Kubernetes Pod deletion timed out');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
    async waitReady(name, uid, timeoutMs, onWait) {
      const started = Date.now();
      const deadline = started + timeoutMs;
      let last = '';
      while (true) {
        const current = await client.get(name);
        if (!current || current.metadata.uid !== uid) throw new KubernetesCommandError(null, 'Kubernetes Pod identity changed before readiness');
        if (current.status?.phase === 'Failed' || current.status?.phase === 'Succeeded') throw new KubernetesCommandError(null, `Kubernetes Pod terminated before readiness (${describePodWait(current)})`);
        if (current.status?.conditions?.some((entry) => entry.type === 'Ready' && entry.status === 'True')) return current;
        const description = describePodWait(current);
        if (description !== last) { last = description; onWait?.(description); }
        if (Date.now() >= deadline) throw new KubernetesCommandError(null, `Kubernetes Pod readiness timed out after ${Math.round((Date.now() - started) / 1000)}s (${description})`);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    },
    execSpawn,
    exec(name, uid, command, timeoutMs, maxBuffer = MAX_RESPONSE_BYTES) {
      if (!Number.isSafeInteger(maxBuffer) || maxBuffer <= 0 || maxBuffer > 8 * 1024 * 1024) throw new KubernetesCommandError(null, 'Kubernetes exec buffer limit is invalid');
      return new Promise((resolve, reject) => {
        const child = execSpawn(name, uid, command, ['ignore', 'pipe', 'pipe']);
        const stdout: Buffer[] = [], stderr: Buffer[] = [];
        let bytes = 0;
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
        const collect = (target: Buffer[]) => (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > maxBuffer) child.kill('SIGKILL');
          else target.push(chunk);
        };
        child.stdout?.on('data', collect(stdout));
        child.stderr?.on('data', collect(stderr));
        child.once('error', () => { clearTimeout(timer); reject(new KubernetesCommandError(null, 'Kubernetes exec transport could not start')); });
        child.once('close', (code) => {
          clearTimeout(timer);
          if (timedOut || bytes > maxBuffer) reject(new KubernetesExecLimitError());
          else resolve({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), code: code ?? 125 });
        });
      });
    },
  };
  return client;
}
