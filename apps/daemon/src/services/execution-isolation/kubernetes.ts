import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentRuntimeEnvironment } from '@open-design/contracts';
import type { CommandInvocation } from '@open-design/platform';
import type { AgentLaunchResolution } from '../../runtimes/launch.js';
import { isDaemonOnlyEnvKey } from '../../runtimes/env.js';
import type { RuntimeAgentDef, RuntimeExecOptions } from '../../runtimes/types.js';
import { sweepLoginFileTemps } from '../login-files.js';
import { ensureUserRuntimeHomes, forgetUserRuntimeHomes, isValidHubUserId, userRuntimeHomes } from '../user-runtime-homes.js';
import {
  assertOwnUserTree, createSubjectEventBus, daemonOwnedHomeAccess, fireAfterLastRelease,
  IsolationError, runBeforeDestroy, subjectGitEnv, USER_RUNTIME_TREE_NAMES,
  type CreateExecutionIsolationDeps, type ExecutionIsolation, type IsolationHandle,
  type IsolationSpawnOptions, type IsolationSpawnResult, type LoginSubjectInput,
  type PrepareInput, type RunOwnership,
} from './index.js';
import { createKubernetesClient, kubernetesClientEnv, KubernetesCommandError, KubernetesExecLimitError, type KubernetesPod } from './kubernetes-client.js';
import { removeOdDataProjection, writeOdDataProjection } from './projection.js';
import { createSubjectRegistry } from './subject-registry.js';

const HOME = '/home/od';
const HOMES = `${HOME}/.od-homes`;
const RUN_TMP = '/od/run-tmp';
const DATA = '/od/data';
const SCRATCH = '/od/scratch';
const PATH = '/od/bin:/od/agents/bin:/usr/local/bin:/usr/bin:/bin';
const OWNER = 'design-loom.io/storage-scope';
const ROLE = 'design-loom.io/role';
const USER = 'design-loom.io/hub-user';
const PROJECT = 'design-loom.io/project';
const MOUNTS = 'design-loom.io/mounts-hash';
const IMAGE = 'design-loom.io/image';
const UID_ENV = 'OD_K8S_POD_UID';
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const PATH_KEYS = new Set(['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'OD_PROJECT_DIR', 'OD_TASK_INPUT_DIR', 'OD_BROWSER_USE_REGISTRY_PATH']);
const HOST_ONLY = new Set(['NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_TLS_REJECT_UNAUTHORIZED', 'KUBECONFIG']);
/** The daemon's own proxy settings are host wiring; an agent Pod gets only `OD_AGENT_HTTPS_PROXY` (see `agentEgressEnv`). */
const PROXY_KEYS = new Set(['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY']);

/**
 * Agent Pods reach provider APIs only through an operator-chosen egress proxy.
 * The value must be a credential-free `http://host:port` CONNECT proxy (for
 * example an in-cluster gateway that holds the upstream SOCKS credentials), so
 * nothing secret lands in a Pod spec, a probe argv or a run env file.
 */
export function agentEgressEnv(env: NodeJS.ProcessEnv, daemonUrl: string): Record<string, string> {
  const raw = env.OD_AGENT_HTTPS_PROXY?.trim();
  if (!raw) return {};
  let url: URL;
  try { url = new URL(raw); } catch { throw new IsolationError('ISOLATION_UNAVAILABLE', 'OD_AGENT_HTTPS_PROXY must be an http://host:port URL'); }
  if (url.protocol !== 'http:' || url.username || url.password || !url.port || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new IsolationError('ISOLATION_UNAVAILABLE', 'OD_AGENT_HTTPS_PROXY must be a credential-free http://host:port CONNECT proxy');
  }
  const proxy = `http://${url.host}`;
  // Private ranges and cluster DNS never go through the egress proxy: intranet
  // model gateways (BYOK / opencode providers) are reachable directly, and the
  // proxy only tunnels its public allow-list.
  const bypass = ['localhost', '127.0.0.1', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '.svc', '.cluster.local'];
  try { if (daemonUrl) bypass.push(new URL(daemonUrl).hostname); } catch { /* validated elsewhere */ }
  for (const host of (env.OD_AGENT_NO_PROXY ?? '').split(',')) { const h = host.trim(); if (h && /^[A-Za-z0-9.*:[\]/-]+$/.test(h)) bypass.push(h); }
  const noProxy = [...new Set(bypass)].join(',');
  return { HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: noProxy, no_proxy: noProxy };
}

const RUN_BRIDGE = '/opt/od/daemon/dist/services/execution-isolation/kubernetes-run-bridge.js';

interface Mount { host: string; source: string; target: string; ro: boolean; hideGit: boolean }
interface Run { runId: string; attempt: number; podUid: string; child: ChildProcess; exited: boolean; signal: NodeJS.Signals | null }
interface Subject {
  name: string; uid: string; user: string; project: string | null; handle: IsolationHandle;
  mounts: Mount[]; hash: string; runs: Map<string, Run>; live: Set<string>; lastActivityAt: number;
  state: 'running' | 'missing'; destroyPending: Parameters<ExecutionIsolation['destroy']>[1] | null;
}

const under = (child: string, parent: string): boolean => child === parent || child.startsWith(parent + path.sep);
const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const mkdir = (dir: string): void => { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); };
const runKey = (id: string, attempt: number): string => `${id}:${attempt}`;
const POD_READY_TIMEOUT_MS = 120_000;
const DEFAULT_PREFLIGHT_TIMEOUT_MS = 240_000;

/**
 * Startup preflight budget for the canary and probe Pods together. A cold
 * agent-image pull on the daemon's node can take minutes; the default stays
 * inside the daemon's startupProbe budget (60 × 5 s) in deploy/k8s/base/runtime.yaml.
 */
/** Asks the image which interpreters answer, one labelled line each; never fails. */
export const AGENT_INTERPRETER_PROBE = 'for c in python python3 node; do printf "%s " "$c"; "$c" --version 2>&1 | head -n 1; done';

/**
 * Pure: the probe's output as verified interpreters. `python` and `python3`
 * reporting the same Python collapse into one entry; anything unrecognised
 * (a missing command prints `sh: …: not found`) is left out.
 */
export function parseAgentInterpreterProbe(stdout: string): AgentRuntimeEnvironment {
  const python = new Map<string, string[]>();
  let node: string | null = null;
  for (const line of stdout.split('\n')) {
    const py = /^(python|python3) Python ([0-9]+\.[0-9]+\.[0-9]+)\s*$/.exec(line);
    if (py) { python.set(py[2]!, [...(python.get(py[2]!) ?? []), py[1]!]); continue; }
    const js = /^node v([0-9]+\.[0-9]+\.[0-9]+)\s*$/.exec(line);
    if (js) node = js[1]!;
  }
  const interpreters: AgentRuntimeEnvironment['interpreters'] = [];
  for (const [version, commands] of python) interpreters.push({ name: 'Python', commands, version });
  if (node) interpreters.push({ name: 'Node.js', commands: ['node'], version: node });
  return { interpreters };
}

export function kubernetesPreflightTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.OD_K8S_PREFLIGHT_TIMEOUT_MS?.trim();
  if (!raw || !/^[0-9]+$/.test(raw)) return DEFAULT_PREFLIGHT_TIMEOUT_MS;
  const value = Number(raw);
  return value >= 30_000 && value <= 900_000 ? value : DEFAULT_PREFLIGHT_TIMEOUT_MS;
}

export async function createKubernetesIsolation(deps: CreateExecutionIsolationDeps): Promise<ExecutionIsolation> {
  const env = deps.env;
  const namespace = env.OD_K8S_NAMESPACE?.trim();
  const pvc = env.OD_K8S_DATA_PVC?.trim();
  const node = env.OD_K8S_NODE_NAME?.trim();
  const daemonPodName = env.OD_K8S_DAEMON_POD_NAME?.trim();
  const daemonPodUid = env.OD_K8S_DAEMON_POD_UID?.trim();
  const image = env.OD_AGENT_IMAGE?.trim();
  if (!namespace || !pvc || !node) throw new IsolationError('ISOLATION_UNAVAILABLE', 'OD_K8S_NAMESPACE, OD_K8S_DATA_PVC and OD_K8S_NODE_NAME are required');
  if (!daemonPodName || !/^[a-z0-9-]{1,63}$/.test(daemonPodName) || !daemonPodUid || !/^[0-9a-f-]{36}$/.test(daemonPodUid)) throw new IsolationError('ISOLATION_UNAVAILABLE', 'daemon Pod name and UID downward API values are required');
  if (!image || !/^\S+@sha256:[0-9a-f]{64}$/.test(image)) throw new IsolationError('ISOLATION_IMAGE_MISSING', 'OD_AGENT_IMAGE must name an immutable image digest');
  const digest = image.slice(image.lastIndexOf('@') + 1);
  const hostUid = deps.hostUid ?? process.getuid?.() ?? 1001;
  const uid = Number(env.OD_AGENT_UID ?? hostUid);
  const gid = Number(env.OD_AGENT_GID ?? uid);
  if (!Number.isSafeInteger(uid) || uid <= 0 || !Number.isSafeInteger(gid) || gid <= 0 || uid !== hostUid) throw new IsolationError('ISOLATION_UID_MISMATCH', 'agent and daemon must use the same non-root uid for private runtime homes');
  const realpath = deps.realpath ?? fs.realpathSync;
  const dataRoot = realpath(deps.dataDir);
  const owner = hash([namespace, pvc, dataRoot]);
  const ownerLabel = owner.slice(0, 32);
  const client = deps.kubernetes ?? createKubernetesClient({ env, dataDir: deps.dataDir, namespace, ...(deps.spawnImpl ? { spawnImpl: deps.spawnImpl } : {}) });
  const registry = deps.db ? createSubjectRegistry(deps.db) : null;
  const now = deps.now ?? Date.now;
  const bus = createSubjectEventBus();
  const subjects = new Map<string, Subject>();
  const inflight = new Map<string, Promise<IsolationHandle>>();
  const logins = new Map<string, { child: ChildProcess; file: string; user: string }>();
  const active = new Map<string, string>();
  let probe: Promise<KubernetesPod> | null = null;
  let manifest: Record<string, { bin?: string }> | null = null;
  let daemonUrl = env.OD_ISOLATION_DAEMON_URL?.trim() ?? '';
  agentEgressEnv(env, daemonUrl); // fail closed at startup on a malformed or credential-bearing proxy
  const egress = (): Record<string, string> => agentEgressEnv(env, daemonUrl);
  let ready = false;

  function mount(host: string, target: string, ro: boolean, user: string | null, hideGit = false): Mount {
    const source = realpath(host);
    if (!under(source, dataRoot) || source === dataRoot || source.split(path.sep).some((segment) => segment === '.git' || segment.endsWith('.git'))) throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'a run path is outside the scoped data volume');
    if (user) {
      assertOwnUserTree(source, path.join(dataRoot, 'users'), user);
      assertOwnUserTree(source, path.join(deps.dataDir, 'users'), user);
    }
    if (hideGit && fs.existsSync(path.join(source, '.git')) && !fs.lstatSync(path.join(source, '.git')).isDirectory()) throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'an imported git file cannot be exposed to an execution subject');
    return { host: path.resolve(host), source, target, ro, hideGit };
  }

  /** OCI needs the reserved mirror mask's mountpoint to exist beneath the read-only catalogue. */
  function ensurePrivateGitMaskMountpoint(catalogue: Mount): void {
    const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
    let dirPath = dataRoot;
    let fd = fs.openSync(dirPath, flags);
    try {
      const segments = path.relative(dataRoot, catalogue.source).split(path.sep);
      for (const [i, segment] of [...segments, 'gitlab'].entries()) {
        const parent = fs.lstatSync(dirPath); const held = fs.fstatSync(fd);
        if (!parent.isDirectory() || parent.isSymbolicLink() || parent.dev !== held.dev || parent.ino !== held.ino) throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'private git mask parent changed during preparation');
        const at = process.platform === 'linux' ? `/proc/self/fd/${fd}/${segment}` : path.join(dirPath, segment);
        if (i === segments.length) {
          try { fs.mkdirSync(at, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        }
        const before = fs.lstatSync(at);
        if (!before.isDirectory() || before.isSymbolicLink()) throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'private git mask mountpoint is not a plain directory');
        const next = fs.openSync(at, flags);
        const opened = fs.fstatSync(next);
        if (before.dev !== opened.dev || before.ino !== opened.ino) { fs.closeSync(next); throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'private git mask parent changed during open'); }
        fs.closeSync(fd); fd = next; dirPath = path.join(dirPath, segment);
      }
      const current = fs.lstatSync(dirPath); const held = fs.fstatSync(fd);
      if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== held.dev || current.ino !== held.ino || realpath(dirPath) !== dirPath) throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'private git mask mountpoint changed during preparation');
    } catch (error) {
      if (error instanceof IsolationError) throw error;
      throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'private git mask mountpoint cannot be safely prepared');
    } finally { fs.closeSync(fd); }
  }

  function definition(name: string, role: string, mounts: Mount[], annotations: Record<string, string> = {}): KubernetesPod {
    const volumeMounts: Array<Record<string, unknown>> = mounts.map((m) => ({ name: 'data', mountPath: m.target, subPath: path.relative(dataRoot, m.source).split(path.sep).join('/'), readOnly: m.ro }));
    for (const m of mounts) if (m.hideGit) volumeMounts.push({ name: 'private-git-mask', mountPath: `${m.target}/.git`, readOnly: true });
    if (mounts.some((m) => m.target === '/od/user-design-systems')) volumeMounts.push({ name: 'private-git-mask', mountPath: '/od/user-design-systems/gitlab', readOnly: true });
    volumeMounts.push({ name: 'tmp', mountPath: '/tmp' }, { name: 'scratch', mountPath: SCRATCH });
    if (!mounts.some((m) => m.target === HOME)) volumeMounts.push({ name: 'home', mountPath: HOME });
    return {
      apiVersion: 'v1', kind: 'Pod',
      metadata: { name, namespace: namespace!, labels: { [OWNER]: ownerLabel, [ROLE]: role }, annotations: { ...annotations, [OWNER]: owner, [IMAGE]: digest, 'design-loom.io/daemon-instance': deps.daemonInstanceId }, ownerReferences: [{ apiVersion: 'v1', kind: 'Pod', name: daemonPodName!, uid: daemonPodUid!, controller: false, blockOwnerDeletion: false }] },
      spec: {
        restartPolicy: 'Never', serviceAccountName: 'design-loom-agent', automountServiceAccountToken: false, enableServiceLinks: false,
        hostNetwork: false, hostPID: false, hostIPC: false,
        affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchFields: [{ key: 'metadata.name', operator: 'In', values: [node] }] }] } } },
        securityContext: { runAsNonRoot: true, runAsUser: uid, runAsGroup: gid, seccompProfile: { type: 'RuntimeDefault' } },
        containers: [{ name: 'agent', image, imagePullPolicy: 'IfNotPresent', command: ['/usr/bin/tini', '--', 'sleep', 'infinity'],
          env: [{ name: 'HOME', value: HOME }, { name: 'PATH', value: PATH }, { name: UID_ENV, valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } } }, ...Object.entries(egress()).map(([name, value]) => ({ name, value }))],
          securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
          resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { memory: env.OD_AGENT_MEMORY ?? '2Gi', cpu: env.OD_AGENT_CPUS ?? '1' } }, volumeMounts }],
        volumes: [{ name: 'data', persistentVolumeClaim: { claimName: pvc } }, { name: 'tmp', emptyDir: { medium: 'Memory', sizeLimit: '512Mi' } }, { name: 'scratch', emptyDir: { sizeLimit: '256Mi' } }, { name: 'home', emptyDir: { sizeLimit: '512Mi' } }, { name: 'private-git-mask', emptyDir: {} }],
        ...(env.OD_K8S_IMAGE_PULL_SECRET ? { imagePullSecrets: [{ name: env.OD_K8S_IMAGE_PULL_SECRET }] } : {}),
      },
    };
  }

  const parentOwns = (pod: KubernetesPod): boolean => pod.metadata.ownerReferences?.some((ref) => ref.apiVersion === 'v1' && ref.kind === 'Pod' && ref.name === daemonPodName && ref.uid === daemonPodUid) === true;
  const owns = (pod: KubernetesPod, role: string): boolean => pod.metadata.namespace === namespace && pod.metadata.labels?.[OWNER] === ownerLabel && pod.metadata.annotations?.[OWNER] === owner && pod.metadata.labels?.[ROLE] === role && pod.metadata.annotations?.[IMAGE] === digest && pod.metadata.annotations?.['design-loom.io/daemon-instance'] === deps.daemonInstanceId && !!pod.metadata.uid && parentOwns(pod);

  async function reapPreviousSubjects(): Promise<void> {
    const cleanedUsers = new Set<string>();
    const activeUsers = new Set<string>();
    const rows = registry?.list() ?? [];
    const registeredNames = new Set(rows.map((row) => row.subjectId));
    for (const row of rows) {
      if (row.kind !== 'kubernetes') continue;
      const pod = await client.get(row.subjectId);
      if (!pod) { registry?.setState(row.subjectId, 'missing'); continue; }
      const annotations = pod.metadata.annotations;
      const reportedImage = pod.status?.containerStatuses?.[0]?.imageID;
      const imageRef = (pod.spec.containers as Array<{ image?: string }>)[0]?.image;
      if (!row.podUid || !row.imageDigest || !row.mountsHash || pod.metadata.uid !== row.podUid || pod.metadata.namespace !== namespace || pod.metadata.labels?.[OWNER] !== ownerLabel || annotations?.[OWNER] !== owner || pod.metadata.labels?.[ROLE] !== 'subject' || annotations?.[USER] !== row.hubUserId || (annotations?.[PROJECT] ?? null) !== row.projectId || annotations?.[MOUNTS] !== row.mountsHash || annotations?.[IMAGE] !== row.imageDigest || !imageRef?.endsWith(`@${row.imageDigest}`) || !reportedImage?.endsWith(row.imageDigest) || !annotations?.['design-loom.io/daemon-instance'] || !parentOwns(pod)) throw new IsolationError('ISOLATION_SUBJECT_FAILED', 'startup execution Pod registry authority is unverified');
      if (annotations['design-loom.io/daemon-instance'] === deps.daemonInstanceId) { activeUsers.add(row.hubUserId); continue; }
      await client.delete(row.subjectId, row.podUid);
      cleanedUsers.add(row.hubUserId);
      registry?.setState(row.subjectId, 'missing');
      bus.emit({ type: 'removed', subjectId: row.subjectId, hubUserId: row.hubUserId, reason: 'daemon-restart' });
    }
    // A container restart keeps its parent Pod UID. Native ownerReference authority
    // closes the create-before-registry crash window and covers probe/login Pods.
    for (const pod of await client.list(`${OWNER}=${ownerLabel}`)) {
      const annotations = pod.metadata.annotations;
      const role = pod.metadata.labels?.[ROLE];
      const user = annotations?.[USER];
      const project = annotations?.[PROJECT] ?? null;
      const imageRef = (pod.spec.containers as Array<{ image?: string }> | undefined)?.[0]?.image;
      const oldDigest = annotations?.[IMAGE];
      if (registeredNames.has(pod.metadata.name) || !pod.metadata.uid || pod.metadata.namespace !== namespace || pod.metadata.labels?.[OWNER] !== ownerLabel || annotations?.[OWNER] !== owner || !parentOwns(pod) || !annotations?.['design-loom.io/daemon-instance'] || annotations['design-loom.io/daemon-instance'] === deps.daemonInstanceId || !oldDigest || !/^sha256:[0-9a-f]{64}$/.test(oldDigest) || !imageRef?.endsWith(`@${oldDigest}`)) continue;
      if (!role || !['subject', 'probe', 'login', 'canary', 'helper'].includes(role) || !new RegExp(`^loom-${role}-[0-9a-f]{32}$`).test(pod.metadata.name)) continue;
      if ((role === 'subject' || role === 'login') && (!user || !isValidHubUserId(user))) continue;
      if (role === 'subject' && ((!project ? false : !isValidHubUserId(project)) || !annotations?.[MOUNTS] || !/^[0-9a-f]{64}$/.test(annotations[MOUNTS]) || pod.metadata.name !== `loom-subject-${hash([owner, user, project]).slice(0, 32)}`)) continue;
      await client.delete(pod.metadata.name, pod.metadata.uid);
      if (role === 'subject' && user) cleanedUsers.add(user);
      if (role === 'login') fs.rmSync(path.join(deps.dataDir, 'kubernetes-logins', `${pod.metadata.name}.json`), { force: true });
      if (role === 'canary') {
        const container = (pod.spec.containers as Array<{ volumeMounts?: Array<{ name?: string; subPath?: string; mountPath?: string }> }>)[0];
        const source = container?.volumeMounts?.find((m) => m.name === 'data' && m.mountPath === '/od/canary')?.subPath;
        if (source && /^\.isolation-canary-[0-9a-f-]{36}$/.test(source)) fs.rmSync(path.join(deps.dataDir, source), { force: true });
      }
    }
    for (const user of cleanedUsers) if (!activeUsers.has(user) && isValidHubUserId(user)) fs.rmSync(path.join(userRuntimeHomes(deps.dataDir, user).root, 'run-tmp'), { recursive: true, force: true });
  }
  async function ownedSubject(state: Subject): Promise<KubernetesPod | null> {
    const pod = await client.get(state.name);
    const row = registry?.get(state.name);
    return pod && pod.metadata.uid === state.uid && owns(pod, 'subject') && pod.metadata.annotations?.[USER] === state.user && (pod.metadata.annotations?.[PROJECT] ?? null) === state.project
      && (!registry || row?.kind === 'kubernetes' && row.podUid === state.uid && row.mountsHash === state.hash) ? pod : null;
  }

  async function createPod(pod: KubernetesPod, timeoutMs = POD_READY_TIMEOUT_MS): Promise<KubernetesPod> {
    const created = await client.create(pod);
    const podUid = created.metadata.uid!;
    active.set(created.metadata.name, podUid);
    const role = pod.metadata.labels![ROLE]!;
    try {
      const readyPod = await client.waitReady(created.metadata.name, podUid, timeoutMs,
        (description) => deps.log?.(`${role} Pod ${created.metadata.name} not ready: ${description}`));
      if (!owns(readyPod, pod.metadata.labels![ROLE]!)) throw new IsolationError('ISOLATION_SUBJECT_FAILED', 'Kubernetes Pod ownership is unverified');
      const reportedImage = readyPod.status?.containerStatuses?.[0]?.imageID;
      if (!reportedImage || !reportedImage.endsWith(digest)) throw new IsolationError('ISOLATION_IMAGE_MISSING', 'Kubernetes resolved a different agent image digest');
      return readyPod;
    } catch (error) {
      await client.delete(created.metadata.name, podUid); active.delete(created.metadata.name);
      throw error;
    }
  }

  function ensureProbe(timeoutMs = POD_READY_TIMEOUT_MS): Promise<KubernetesPod> {
    if (!probe) {
      const pending = createPod(definition(`loom-probe-${randomUUID().replaceAll('-', '')}`, 'probe', []), timeoutMs);
      probe = pending;
      void pending.catch(() => { if (probe === pending) probe = null; });
    }
    return probe;
  }

  async function preflight() {
    if ((deps.platform ?? process.platform) !== 'linux') throw new IsolationError('ISOLATION_UNAVAILABLE', 'Kubernetes execution isolation requires Linux');
    if (deps.env.OD_SANDBOX_MODE) throw new IsolationError('ISOLATION_SANDBOX_CONFLICT', 'sandbox mode cannot be combined with Kubernetes execution isolation');
    if (!daemonUrl || !/^https?:\/\//.test(daemonUrl)) throw new IsolationError('ISOLATION_DAEMON_URL_MISSING', 'OD_ISOLATION_DAEMON_URL must address the daemon service');
    const parentPod = await client.get(daemonPodName!);
    if (!parentPod || parentPod.metadata.uid !== daemonPodUid || parentPod.metadata.namespace !== namespace) throw new IsolationError('ISOLATION_SUBJECT_FAILED', 'daemon Pod downward API ownership is unverified');
    await reapPreviousSubjects();
    const budgetMs = kubernetesPreflightTimeoutMs(deps.env);
    const deadline = Date.now() + budgetMs;
    const remaining = () => Math.max(1_000, deadline - Date.now());
    const canaryName = `.isolation-canary-${randomUUID()}`;
    const canary = path.join(deps.dataDir, canaryName);
    const nonce = randomUUID();
    fs.writeFileSync(canary, nonce, { flag: 'wx', mode: 0o600 });
    let pod: KubernetesPod | null = null;
    try {
      pod = await createPod(definition(`loom-canary-${randomUUID().replaceAll('-', '')}`, 'canary', [mount(canary, '/od/canary', true, null)]), remaining());
      const result = await client.exec(pod.metadata.name, pod.metadata.uid!, ['cat', '/od/canary'], 30_000);
      if (result.code !== 0 || result.stdout.trim() !== nonce) throw new IsolationError('ISOLATION_UNAVAILABLE', 'Kubernetes data PVC does not match the daemon data root');
      const imagePod = await ensureProbe(remaining());
      const resultManifest = await client.exec(imagePod.metadata.name, imagePod.metadata.uid!, ['cat', '/od/image-manifest.json'], 30_000);
      const parsed = JSON.parse(resultManifest.stdout) as { schema?: unknown; agents?: Record<string, { bin?: string }> };
      if (resultManifest.code !== 0 || parsed.schema !== 1 || !parsed.agents || typeof parsed.agents !== 'object') throw new IsolationError('ISOLATION_IMAGE_MISSING', 'agent image manifest is unavailable');
      manifest = parsed.agents;
      let agentRuntime: AgentRuntimeEnvironment | null = null;
      try {
        const probed = await client.exec(imagePod.metadata.name, imagePod.metadata.uid!, ['sh', '-c', AGENT_INTERPRETER_PROBE], 30_000);
        agentRuntime = parseAgentInterpreterProbe(probed.stdout);
      } catch {
        // Informational only: the prompt then simply names no interpreters.
      }
      ready = true;
      return { warnings: [], image: { ref: image!, digest }, agentRuntime };
    } catch (error) {
      if (error instanceof IsolationError) throw error;
      // Our own transport/readiness messages name the Pod state, never credentials.
      const cause = error instanceof KubernetesCommandError ? `: ${error.message}` : '';
      throw new IsolationError('ISOLATION_UNAVAILABLE', `Kubernetes execution preflight failed within ${Math.round(budgetMs / 1000)}s${cause}`, true);
    } finally {
      fs.rmSync(canary, { force: true });
      if (pod) { await client.delete(pod.metadata.name, pod.metadata.uid!); active.delete(pod.metadata.name); }
    }
  }

  function projectMount(host: string, target: string, user: string, projectKind: PrepareInput['projectKind'], ro = false): Mount {
    const source = realpath(host);
    const projects = realpath(deps.projectsDir);
    const clones = path.join(dataRoot, 'users', user, 'clones');
    if ((!under(source, projects) || source === projects) && (!under(source, clones) || source === clones)) throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'project must be a managed work tree on the daemon data PVC');
    if (under(source, clones) && fs.existsSync(path.join(source, '.git'))) throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'GitLab work trees must not contain a git entry');
    return mount(host, target, ro, user, projectKind !== 'gitlab' && !under(source, clones));
  }

  async function prepareSubject(input: PrepareInput, user: string, project: string | null, name: string): Promise<IsolationHandle> {
    const homes = ensureUserRuntimeHomes(deps.dataDir, user);
    const tmp = path.join(homes.root, 'run-tmp');
    const runInputs = path.join(homes.root, 'run-inputs');
    const projection = path.join(homes.root, 'od-data');
    mkdir(tmp); mkdir(runInputs);
    let config: Record<string, unknown> | null = null;
    let media: string | null = null;
    try { config = JSON.parse(fs.readFileSync(path.join(deps.dataDir, 'app-config.json'), 'utf8')) as Record<string, unknown>; } catch { /* optional */ }
    try { media = fs.readFileSync(path.join(deps.dataDir, 'media-config.json'), 'utf8'); } catch { /* optional */ }
    writeOdDataProjection({ targetDir: projection, appConfig: config, mediaConfigText: media, links: { skills: '/od/user-skills', designSystems: '/od/user-design-systems', designTemplates: '/od/user-design-templates' } });
    fs.chmodSync(projection, 0o700);
    const mounts = [mount(homes.HOME, HOME, false, user), mount(homes.CLAUDE_CONFIG_DIR, `${HOMES}/claude`, false, user), mount(homes.CODEX_HOME, `${HOMES}/codex`, false, user), mount(tmp, RUN_TMP, false, user), mount(runInputs, '/od/run-inputs', true, user), mount(projection, DATA, true, user)];
    if (project) mounts.push(projectMount(input.projectDir ?? path.join(deps.projectsDir, project), `/workspace/${project}`, user, input.projectKind));
    for (const [i, extra] of input.extraRoots.entries()) mounts.push(projectMount(extra.host, `/workspace-linked/${i}`, user, null, extra.mode === 'ro'));
    for (const [host, target] of [[deps.resourceDirs.userSkills, '/od/user-skills'], [deps.resourceDirs.userDesignSystems, '/od/user-design-systems'], [deps.resourceDirs.userDesignTemplates, '/od/user-design-templates']] as const) {
      mkdir(host);
      const catalogue = mount(host, target, true, user);
      if (target === '/od/user-design-systems') ensurePrivateGitMaskMountpoint(catalogue);
      mounts.push(catalogue);
    }
    const mountsHash = hash([mounts, image, uid, gid, node, pvc, egress()]);
    const previous = subjects.get(name);
    if (previous && previous.live.size > 0 && previous.hash !== mountsHash) throw new IsolationError('ISOLATION_SUBJECT_BUSY', 'execution Pod mounts changed while a run is live');
    let pod = await client.get(name);
    if (pod) {
      const row = registry?.get(name);
      const registered = registry ? row?.kind === 'kubernetes' && row.podUid === pod.metadata.uid && row.hubUserId === user && row.projectId === project && row.mountsHash === pod.metadata.annotations?.[MOUNTS] : !!previous && previous.uid === pod.metadata.uid && previous.hash === pod.metadata.annotations?.[MOUNTS];
      if (!owns(pod, 'subject') || !registered) throw new IsolationError('ISOLATION_SUBJECT_FAILED', 'execution Pod registry ownership is unverified');
      if (pod.metadata.annotations?.[MOUNTS] !== mountsHash || pod.status?.phase !== 'Running') {
        if (previous?.live.size) throw new IsolationError('ISOLATION_SUBJECT_BUSY', 'execution Pod is busy');
        await client.delete(name, pod.metadata.uid!); pod = null;
      } else pod = await client.waitReady(name, pod.metadata.uid!, 120_000);
    }
    const created = !pod;
    if (!pod) pod = await createPod(definition(name, 'subject', mounts, { [USER]: user, ...(project ? { [PROJECT]: project } : {}), [MOUNTS]: mountsHash }));
    const podUid = pod.metadata.uid!;
    const handle = previous?.uid === podUid && previous.hash === mountsHash ? previous.handle : Object.freeze({ kind: 'kubernetes' as const, subjectId: name, hubUserId: user, projectId: project, cacheScope: `kubernetes:${digest}`, hostRoots: { home: homes.HOME, runTmp: tmp, odData: projection }, envOverrides: Object.freeze({ HOME, PATH, OD_BIN: '/opt/od/daemon/dist/cli.js', OD_NODE_BIN: '/usr/local/bin/node', OD_HYPERFRAMES_BIN: '/od/bin/hyperframes', OD_DATA_DIR: DATA, OD_DAEMON_URL: daemonUrl, OD_ISOLATION_SUBJECT: digest, OD_ISOLATION: 'kubernetes', ...subjectGitEnv('/od/bin/no-credentials') }) });
    const state: Subject = previous?.uid === podUid ? previous : { name, uid: podUid, user, project, handle, mounts, hash: mountsHash, runs: new Map(), live: new Set(), lastActivityAt: now(), state: 'running', destroyPending: null };
    state.handle = handle; state.mounts = mounts; state.hash = mountsHash; state.state = 'running'; state.lastActivityAt = now();
    subjects.set(name, state); active.set(name, podUid);
    registry?.upsert({ subjectId: name, kind: 'kubernetes', podUid, hubUserId: user, projectId: project, imageDigest: digest, mountsHash, createdAt: now(), lastUsedAt: now(), state: 'running' });
    bus.emit({ type: created ? 'created' : 'reused', subjectId: name, hubUserId: user });
    return handle;
  }

  async function prepare(input: PrepareInput): Promise<IsolationHandle> {
    if (!ready) throw new IsolationError('ISOLATION_UNAVAILABLE', 'Kubernetes isolation used before preflight');
    const user = input.actor?.hubUserId;
    if (!user || !isValidHubUserId(user) || input.projectId && !isValidHubUserId(input.projectId)) throw new IsolationError('ISOLATION_ACTOR_REQUIRED', 'a valid run actor and project id are required');
    if (input.projectKind === 'gitlab' && !input.projectDir) throw new IsolationError('ISOLATION_PROJECT_DIR_REQUIRED', 'GitLab execution requires the requester clone work tree');
    if (env.OD_ISOLATION_SUBJECT_SCOPE && env.OD_ISOLATION_SUBJECT_SCOPE !== 'project') throw new IsolationError('ISOLATION_SCOPE_UNSUPPORTED', 'Kubernetes execution requires project scope');
    const name = `loom-subject-${hash([owner, user, input.projectId]).slice(0, 32)}`;
    if (!inflight.has(name)) inflight.set(name, prepareSubject(input, user, input.projectId, name).finally(() => inflight.delete(name)));
    return inflight.get(name)!;
  }

  function subject(handle: IsolationHandle): Subject {
    const state = subjects.get(handle.subjectId);
    if (!state || state.handle !== handle || state.state !== 'running') throw new IsolationError('ISOLATION_SUBJECT_FAILED', 'execution subject handle is unverified');
    return state;
  }
  function tryMap(state: Subject, value: string): string | null {
    const resolved = path.resolve(value);
    if (resolved.split(path.sep).some((segment) => segment === '.git' || segment.endsWith('.git')) || under(resolved, path.join(deps.resourceDirs.userDesignSystems, 'gitlab'))) return null;
    for (const m of [...state.mounts].sort((a, b) => b.host.length - a.host.length)) for (const source of [m.host, m.source]) {
      if (under(resolved, source)) return path.posix.join(m.target, path.relative(source, resolved).split(path.sep).join('/'));
    }
    for (const [host, target] of [[deps.resourceDirs.skills, '/od/skills'], [deps.resourceDirs.designSystems, '/od/design-systems'], [deps.resourceDirs.craft, '/od/craft'], [deps.resourceDirs.designTemplates, '/od/design-templates']] as const) if (under(resolved, path.resolve(host))) return path.posix.join(target, path.relative(host, resolved).split(path.sep).join('/'));
    if (!state.project && under(resolved, path.resolve(deps.resourceDirs.projectRoot))) return SCRATCH;
    return null;
  }
  function mapPath(handle: IsolationHandle, value: string): string {
    const mapped = tryMap(subject(handle), value);
    if (!mapped) throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'a run path is not mounted into the execution Pod');
    return mapped;
  }
  function mapEnv(handle: IsolationHandle, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const state = subject(handle);
    const out: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(source)) {
      const upper = key.toUpperCase();
      if (value === undefined || isDaemonOnlyEnvKey(upper) || HOST_ONLY.has(upper) || PROXY_KEYS.has(upper) || upper.startsWith('KUBERNETES_') || upper.startsWith('OD_K8S_') || upper.startsWith('OD_SANDBOX') || upper.startsWith('OD_MOCKS') && env.OD_ISOLATION_ALLOW_MOCKS !== '1' || /_BIN$/.test(upper)) continue;
      if (PATH_KEYS.has(upper)) { const mapped = tryMap(state, value); if (mapped) out[key] = mapped; }
      else out[key] = value;
    }
    return Object.assign(out, { TMPDIR: '/tmp', TEMP: '/tmp', TMP: '/tmp' }, egress(), handle.envOverrides);
  }
  function withRunDir<T>(state: Subject, runId: string, fn: (child: (name: string) => string) => T): T {
    if (!SAFE_SEGMENT.test(runId)) throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'invalid run temp id');
    const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
    let dirPath = dataRoot;
    let fd = fs.openSync(dirPath, flags);
    const child = (name: string) => process.platform === 'linux' ? `/proc/self/fd/${fd}/${name}` : path.join(dirPath, name);
    try {
      for (const segment of ['users', state.user, 'run-tmp', runId]) {
        const at = child(segment);
        try { fs.mkdirSync(at, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        const before = fs.lstatSync(at);
        if (!before.isDirectory() || before.isSymbolicLink()) throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'run temp parent is not a plain directory');
        const next = fs.openSync(at, flags);
        const opened = fs.fstatSync(next);
        if (before.dev !== opened.dev || before.ino !== opened.ino) { fs.closeSync(next); throw new IsolationError('ISOLATION_PATH_UNMOUNTED', 'run temp parent changed during open'); }
        fs.closeSync(fd); fd = next; dirPath = path.join(dirPath, segment);
      }
      return fn(child);
    } finally { fs.closeSync(fd); }
  }
  function runTmpDir(handle: IsolationHandle, runId: string) {
    const state = subject(handle);
    withRunDir(state, runId, () => {});
    return { host: path.join(state.handle.hostRoots!.runTmp, runId), subject: `${RUN_TMP}/${runId}` };
  }
  function privateFile(file: string, value: string): void {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(fd, value); } finally { fs.closeSync(fd); }
  }
  function spawn(handle: IsolationHandle, invocation: CommandInvocation, opts: IsolationSpawnOptions): IsolationSpawnResult {
    const state = subject(handle);
    if (!Number.isSafeInteger(opts.attempt) || opts.attempt < 0 || state.runs.has(runKey(opts.runId, opts.attempt))) throw new IsolationError('ISOLATION_SUBJECT_FAILED', 'execution attempt ownership is invalid or already active');
    const tmp = runTmpDir(handle, opts.runId);
    const subjectEnv = mapEnv(handle, opts.env);
    Object.assign(subjectEnv, { OD_RUN_ID: opts.runId, OD_ISOLATION_ATTEMPT: String(opts.attempt) });
    const file = `.env.${opts.attempt}.json`;
    const input = opts.stdinPrompt === undefined ? '' : `${tmp.subject}/.stdin.${opts.attempt}`;
    withRunDir(state, opts.runId, (child) => {
      privateFile(child(file), JSON.stringify(subjectEnv));
      if (input) privateFile(child(`.stdin.${opts.attempt}`), opts.stdinPrompt!);
    });
    const pidFile = path.join(tmp.host, `pid.${opts.attempt}`);
    if (fs.existsSync(pidFile)) throw new IsolationError('ISOLATION_SUBJECT_FAILED', 'execution attempt pid file already exists');
    const command = invocation.command.startsWith('/od/') || invocation.command.startsWith('/usr/') ? invocation.command : `/od/agents/bin/${path.basename(invocation.command)}`;
    const args = invocation.args.map((arg) => path.isAbsolute(arg) ? tryMap(state, arg) ?? arg : arg);
    opts.lifecycle?.mark('isolation_spawn_start');
    // The bridge itself has an owned session and run marker, covering the small
    // interval between reading a cancel marker and launching the agent group.
    const child = client.execSpawn(state.name, state.uid, ['/usr/bin/setsid', '--wait', '/usr/bin/env', `OD_RUN_ID=${opts.runId}`, `OD_ISOLATION_ATTEMPT=${opts.attempt}`, '/usr/local/bin/node', RUN_BRIDGE, `${tmp.subject}/${file}`, mapPath(handle, opts.cwd), `${tmp.subject}/pid.${opts.attempt}`, input, command, ...args], opts.stdio);
    opts.lifecycle?.mark('isolation_spawn_end');
    const ownership: RunOwnership & { kind: 'kubernetes' } = { kind: 'kubernetes', subjectId: state.name, podUid: state.uid, runId: opts.runId, attempt: opts.attempt, pidFile };
    const run: Run = { runId: opts.runId, attempt: opts.attempt, podUid: state.uid, child, exited: false, signal: null };
    state.runs.set(runKey(opts.runId, opts.attempt), run); state.live.add(opts.runId); state.lastActivityAt = now();
    for (const event of ['exit', 'close', 'error'] as const) child.once(event, () => { run.exited = true; state.lastActivityAt = now(); });
    return { child, ownership, subjectEnv, promptDeliveredAtSpawn: opts.stdinPrompt !== undefined };
  }
  function valid(o: RunOwnership): o is RunOwnership & { kind: 'kubernetes' } {
    return o.kind === 'kubernetes' && SAFE_SEGMENT.test(o.runId) && Number.isSafeInteger(o.attempt) && o.attempt >= 0 && /^[0-9a-f-]{36}$/.test(o.podUid);
  }
  async function forceStop(state: Subject, o: RunOwnership & { kind: 'kubernetes' }, signal: NodeJS.Signals, reason: string): Promise<boolean> {
    if (!await ownedSubject(state)) return false;
    await client.delete(state.name, o.podUid);
    state.state = 'missing'; active.delete(state.name); registry?.setState(state.name, 'missing');
    bus.emit({ type: 'force_stopped', subjectId: state.name, hubUserId: state.user, runIds: [...state.live], reason });
    const run = state.runs.get(runKey(o.runId, o.attempt)); if (run) run.signal = signal;
    for (const current of state.runs.values()) current.exited = true;
    return true;
  }
  async function processCommand(o: RunOwnership, signal: NodeJS.Signals | null): Promise<boolean> {
    if (!valid(o)) return false;
    const state = subjects.get(o.subjectId);
    if (!state || state.uid !== o.podUid || state.state !== 'running') return false;
    const captured = state.runs.get(runKey(o.runId, o.attempt));
    const potentiallyLive = !!captured && state.live.has(o.runId);
    try {
      if (!await ownedSubject(state)) {
        // An absent/replaced immutable UID is dead. A registry disagreement is
        // unknown: do not signal it or report a captured run as quiescent.
        const current = await client.get(state.name);
        return !signal && potentiallyLive && current?.metadata.uid === o.podUid;
      }
    } catch { return !signal && potentiallyLive; }
    if (signal && ['SIGTERM', 'SIGKILL', 'SIGINT'].includes(signal)) {
      try { withRunDir(state, o.runId, (child) => privateFile(child(`cancel.${o.attempt}`), signal)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return forceStop(state, o, signal, 'cancel-marker-unavailable'); }
    }
    const sig = signal?.slice(3) ?? '0';
    if (!/^[A-Z0-9]+$/.test(sig)) return false;
    // Descendants keep the run/attempt env even after the process-group leader exits.
    const frame = `found=1; for p in /proc/[0-9]*; do e=$(tr '\\0' '\\n' < "$p/environ" 2>/dev/null) && printf '%s\\n' "$e" | grep -Fxq 'OD_RUN_ID=${o.runId}' && printf '%s\\n' "$e" | grep -Fxq 'OD_ISOLATION_ATTEMPT=${o.attempt}' && pg=$(sed 's/.*) //' "$p/stat" | cut -d' ' -f3) && [ "$pg" -gt 1 ] && kill -s ${sig} -- -$pg && found=0; done; exit $found`;
    try {
      const result = await client.exec(state.name, o.podUid, ['sh', '-c', frame], 10_000);
      if (result.code === 0 && signal) { const run = state.runs.get(runKey(o.runId, o.attempt)); if (run) run.signal = signal; }
      if (result.code !== 0 && !signal) { const run = state.runs.get(runKey(o.runId, o.attempt)); return !!run && !run.exited && state.live.has(o.runId); }
      return result.code === 0;
    } catch {
      const run = state.runs.get(runKey(o.runId, o.attempt));
      if (!run || run.podUid !== o.podUid || !state.live.has(o.runId)) return false;
      if (!signal) return true;
      // A broken exec channel cannot leave an authenticated agent running unchecked.
      return forceStop(state, o, signal, 'exec-channel-broken');
    }
  }
  async function remove(state: Subject): Promise<void> {
    const existing = await client.get(state.name);
    if (existing && !await ownedSubject(state)) throw new IsolationError('ISOLATION_SUBJECT_FAILED', 'execution Pod removal ownership is unverified');
    if (existing) await client.delete(state.name, state.uid);
    active.delete(state.name); subjects.delete(state.name); registry?.remove(state.name);
    bus.emit({ type: 'removed', subjectId: state.name, hubUserId: state.user });
  }
  async function destroy(user: string, reason: Parameters<ExecutionIsolation['destroy']>[1]): Promise<void> {
    await runBeforeDestroy(deps, user, reason);
    for (const state of [...subjects.values()].filter((s) => s.user === user)) {
      if (state.live.size) state.destroyPending = reason;
      else await remove(state);
    }
    if (![...subjects.values()].some((s) => s.user === user)) {
      const homes = userRuntimeHomes(deps.dataDir, user);
      fs.rmSync(path.join(homes.root, 'run-tmp'), { recursive: true, force: true });
      removeOdDataProjection(path.join(homes.root, 'od-data'));
    }
  }
  function assertNotBusy(user: string): Subject[] {
    if (!isValidHubUserId(user)) throw new IsolationError('ISOLATION_ACTOR_REQUIRED', 'invalid hub user id');
    const mine = [...subjects.values()].filter((s) => s.user === user);
    if (mine.some((s) => s.live.size > 0) || [...logins.values()].some((s) => s.user === user)) throw new IsolationError('ISOLATION_SUBJECT_BUSY', 'user has an active execution or login');
    return mine;
  }

  function startLoginSubject(input: LoginSubjectInput): ChildProcess {
    if (!ready || !isValidHubUserId(input.hubUserId) || !SAFE_SEGMENT.test(input.name) || input.command.length === 0) throw new IsolationError('ISOLATION_SUBJECT_FAILED', 'login Pod input is invalid');
    const homes = ensureUserRuntimeHomes(deps.dataDir, input.hubUserId);
    const name = `loom-login-${hash([owner, input.name]).slice(0, 32)}`;
    // The same three places a run materializes logins into (login-files.ts): Codex
    // writes CODEX_HOME/auth.json, Claude CLAUDE_CONFIG_DIR/.credentials.json,
    // Cursor $XDG_CONFIG_HOME/cursor/auth.json under HOME.
    const pod = definition(name, 'login', [mount(homes.HOME, HOME, false, input.hubUserId), mount(homes.CLAUDE_CONFIG_DIR, `${HOMES}/claude`, false, input.hubUserId), mount(homes.CODEX_HOME, `${HOMES}/codex`, false, input.hubUserId)], { [USER]: input.hubUserId });
    const containers = pod.spec.containers as Array<Record<string, unknown>>;
    containers[0]!.env = [...containers[0]!.env as unknown[], { name: 'CODEX_HOME', value: `${HOMES}/codex` }, { name: 'CLAUDE_CONFIG_DIR', value: `${HOMES}/claude` }, { name: 'XDG_CONFIG_HOME', value: `${HOME}/.config` }, { name: 'NO_OPEN_BROWSER', value: '1' }, { name: 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE', value: '1' }, { name: 'AGY_CLI_DISABLE_AUTO_UPDATE', value: '1' }, { name: 'TERM', value: 'xterm-256color' }];
    const bridgeDir = path.join(deps.dataDir, 'kubernetes-logins'); mkdir(bridgeDir);
    const file = path.join(bridgeDir, `${name}.json`);
    privateFile(file, JSON.stringify({ dataDir: deps.dataDir, namespace, pod, command: input.command }));
    const childEnv = kubernetesClientEnv(env);
    for (const key of ['KUBERNETES_SERVICE_HOST', 'KUBERNETES_SERVICE_PORT_HTTPS']) if (env[key]) childEnv[key] = env[key];
    const child = (deps.spawnImpl ?? nodeSpawn)(process.execPath, [fileURLToPath(new URL('./kubernetes-login-bridge.js', import.meta.url)), file], { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: false });
    logins.set(input.name, { child, file, user: input.hubUserId });
    return child;
  }
  async function removeLoginSubject(name: string): Promise<void> {
    const login = logins.get(name);
    if (!login) return;
    // Keep the bridge alive until its UID-precondition cleanup finishes.
    login.child.kill('SIGTERM');
    try {
      if (login.child.exitCode === null && login.child.signalCode === null) await new Promise<void>((resolve) => { login.child.once('close', () => resolve()); login.child.once('error', () => resolve()); });
      if (!fs.existsSync(login.file)) return;
      const record = JSON.parse(fs.readFileSync(login.file, 'utf8')) as { pod?: KubernetesPod; uid?: string };
      const name = record.pod?.metadata.name;
      if (name && record.uid) {
        const pod = await client.get(name);
        if (pod && pod.metadata.uid === record.uid && owns(pod, 'login') && pod.metadata.annotations?.[USER] === login.user) await client.delete(name, record.uid);
      }
    } finally { if (logins.get(name) === login) logins.delete(name); }
  }

  return {
    kind: 'kubernetes', preflight, setDaemonUrl(url) { if (!daemonUrl) daemonUrl = url; }, prepare, spawn, mapPath, mapEnv, runTmpDir,
    signal: (o, sig) => processCommand(o, sig), isAlive: (o) => processCommand(o, null),
    async waitForExit(o, timeoutMs) { const deadline = Date.now() + Math.max(0, timeoutMs); while (await processCommand(o, null)) { if (Date.now() >= deadline) return false; await new Promise((resolve) => setTimeout(resolve, Math.min(100, deadline - Date.now()))); } return true; },
    terminateWin32Tree: async () => null,
    resolveAgentLaunch(_handle, def: RuntimeAgentDef): AgentLaunchResolution {
      const bin = manifest?.[def.id]?.bin;
      return { configuredOverridePath: null, pathResolvedPath: bin ?? null, selectedPath: bin ?? null, launchPath: def.agentImageUnsupported ? null : bin ?? null, launchKind: 'selected', childPathPrepend: [], diagnostic: def.agentImageUnsupported || !bin ? `${def.id} is not available in the agent image` : null };
    },
    async exec(handle, command, args, options: RuntimeExecOptions) {
      // This shared path is per-image metadata detection, not user authentication:
      // detection supplies the daemon env, which must never become a probe env.
      // Credential-dependent models keep the existing daemon fetch/fallback path.
      const cwd = options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd;
      if (options.shell || options.signal || options.uid !== undefined || options.gid !== undefined || 'input' in options || options.encoding !== undefined && options.encoding !== 'utf8' && options.encoding !== 'utf-8' || handle && (options.env !== undefined || cwd !== undefined) || !handle && cwd !== undefined && path.resolve(cwd) !== path.resolve(os.tmpdir()) && path.resolve(cwd) !== '/tmp') throw new IsolationError('ISOLATION_UNAVAILABLE', 'Kubernetes metadata exec options are unsupported');
      const maxBuffer = options.maxBuffer ?? 4 * 1024 * 1024;
      if (!Number.isSafeInteger(maxBuffer) || maxBuffer <= 0 || maxBuffer > 8 * 1024 * 1024) throw new IsolationError('ISOLATION_UNAVAILABLE', 'Kubernetes metadata exec buffer limit is unsupported');
      const state = handle ? subject(handle) : null;
      if (state && !await ownedSubject(state)) throw new IsolationError('ISOLATION_SUBJECT_FAILED', 'execution Pod ownership is unverified');
      let sharedProbe: Promise<KubernetesPod> | null = null;
      const pod = state ? await createPod(definition(`loom-helper-${randomUUID().replaceAll('-', '')}`, 'helper', state.mounts)) : await (sharedProbe = ensureProbe());
      if (!pod) throw new IsolationError('ISOLATION_SUBJECT_FAILED', 'execution Pod ownership is unverified');
      try {
        const proxyArgs = Object.entries(egress()).map(([k, v]) => `${k}=${v}`).join(' ');
        const invocation = ['sh', '-c', `cd /tmp && exec env -i HOME=${HOME} PATH=${PATH} TMPDIR=/tmp LANG=C.UTF-8 LC_ALL=C.UTF-8 ${proxyArgs} "$@"`, 'loom-metadata-probe', command, ...args];
        const result = await client.exec(pod.metadata.name, pod.metadata.uid!, invocation, typeof options.timeout === 'number' && options.timeout > 0 ? options.timeout : 30_000, maxBuffer);
        if (result.code !== 0) { const error = Object.assign(new Error(`${command} failed inside the agent Pod`), result, { code: result.code }); throw error; }
        return { stdout: result.stdout, stderr: result.stderr };
      } catch (error) {
        if (!state && error instanceof KubernetesExecLimitError) {
          // Killing kubectl alone does not stop the remote helper process.
          const current = await client.get(pod.metadata.name);
          if (!current || current.metadata.uid === pod.metadata.uid && owns(current, 'probe')) {
            if (current) await client.delete(pod.metadata.name, pod.metadata.uid!);
            active.delete(pod.metadata.name);
            if (probe === sharedProbe) probe = null;
          } else throw new IsolationError('ISOLATION_SUBJECT_FAILED', 'probe cleanup ownership is unverified');
        }
        throw error;
      } finally {
        if (state) { await client.delete(pod.metadata.name, pod.metadata.uid!); active.delete(pod.metadata.name); }
      }
    },
    async classifyExecExit(o, exit) {
      if (!valid(o)) return null;
      const run = subjects.get(o.subjectId)?.runs.get(runKey(o.runId, o.attempt));
      if (exit.code === 125 || exit.code === 126) return { code: 'ISOLATION_EXEC_FAILED', message: 'Kubernetes exec transport or agent launcher failed' };
      if (exit.code === 127 && exit.agentOutputBytes === 0) return { code: 'ISOLATION_AGENT_NOT_IN_IMAGE', message: 'agent executable is not present in the image' };
      if (exit.code !== null && exit.code > 128 && run?.signal) return { signal: Object.entries(os.constants.signals).find(([, num]) => num === exit.code! - 128)?.[0] as NodeJS.Signals ?? run.signal };
      if (await processCommand(o, null)) return { code: 'ISOLATION_EXEC_LOST', message: 'Kubernetes exec transport ended while the agent group is alive' };
      return null;
    },
    async release(handle, runId) {
      const state = subjects.get(handle.subjectId);
      if (!state || state.handle !== handle) return;
      for (const [key, run] of state.runs) if (run.runId === runId) state.runs.delete(key);
      const wasLive = state.live.delete(runId);
      fs.rmSync(path.join(state.handle.hostRoots!.runTmp, runId), { recursive: true, force: true });
      state.lastActivityAt = now(); registry?.touch(state.name, state.lastActivityAt);
      await sweepLoginFileTemps(userRuntimeHomes(deps.dataDir, state.user)).catch(() => {});
      if (!state.live.size && wasLive) fireAfterLastRelease(deps, state.user);
      if (!state.live.size && state.destroyPending) await destroy(state.user, state.destroyPending);
    },
    homeAccess: () => daemonOwnedHomeAccess(hostUid), startLoginSubject, removeLoginSubject, destroy,
    async stop(user) { const mine = assertNotBusy(user); await destroy(user, 'admin'); return { removed: mine.map((s) => s.name), leaseReleased: false }; },
    async purge(user) { const mine = assertNotBusy(user); await runBeforeDestroy(deps, user, 'admin'); for (const state of mine) await remove(state); const root = userRuntimeHomes(deps.dataDir, user).root; for (const tree of USER_RUNTIME_TREE_NAMES) fs.rmSync(path.join(root, tree), { recursive: true, force: true }); forgetUserRuntimeHomes(deps.dataDir, user); return { removed: mine.map((s) => s.name), leaseReleased: false }; },
    async shutdown() { for (const user of new Set([...subjects.values()].map((s) => s.user))) await runBeforeDestroy(deps, user, 'shutdown'); for (const name of [...logins.keys()]) await removeLoginSubject(name); for (const [name, podUid] of [...active]) { const pod = await client.get(name); if (pod?.metadata.uid === podUid && pod.metadata.labels?.[OWNER] === ownerLabel && pod.metadata.annotations?.[OWNER] === owner) await client.delete(name, podUid); active.delete(name); } },
    subjects: () => [...subjects.values()].map((s) => ({ subjectId: s.name, hubUserId: s.user, projectId: s.project, state: s.state, liveRuns: s.live.size, lastActivityAt: s.lastActivityAt, imageDigest: digest })),
    on: (_event, cb) => bus.on(cb),
  };
}
