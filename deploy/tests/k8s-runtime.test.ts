import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { parse, parseAllDocuments } from 'yaml';

// On this branch (`next`) deploy/k8s is a kustomize base plus the next
// overlay. The legacy environment is deployed only from a `main` checkout,
// whose flat deploy/k8s is pinned by main's own copy of this test; the base
// here is free to evolve with the next product. The overlay may change only
// the namespace, the image repositories, the public origins, the NodePorts and
// the PersistentVolume names. These tests render it with a small, deliberately
// narrow model of those transformers (kustomize is not on the Runner) and run
// in CI; the last test additionally checks the model against a real kustomize
// render where one is installed (operators' machines, not the Runner).

type K8sObject = { kind: string; metadata: { name: string; namespace?: string }; [key: string]: any };
const read = (path: string) => readFile(new URL(`../k8s/${path}`, import.meta.url), 'utf8');
const source = await read('base/runtime.yaml');
// YAML 1.1, as Kubernetes and kustomize read it (`defaultMode: 0440` is octal).
const base: K8sObject[] = parseAllDocuments(source, { version: '1.1' }).map(doc => doc.toJSON());
const baseKustomization = parse(await read('base/kustomization.yaml'));
const baseRegistry = 'registry.example.test/ci';
const registry = 'ghcr.io/linghaosu';

type Overlay = { kustomization: any; patches: K8sObject[] };
async function overlay(env: 'next'): Promise<Overlay> {
  const kustomization = parse(await read(`overlays/${env}/kustomization.yaml`));
  const patches = (kustomization.patches ?? []).flatMap((entry: { path: string }) => entry.path);
  const docs: K8sObject[] = [];
  for (const path of patches) docs.push(...parseAllDocuments(await read(`overlays/${env}/${path}`)).map(doc => doc.toJSON()));
  return { kustomization, patches: docs };
}

/** The kustomize subset the overlays use: namespace, images (also in data/OD_AGENT_IMAGE), ConfigMap data / Service port / PVC spec patches. */
function render({ kustomization, patches }: Overlay): K8sObject[] {
  const objects: K8sObject[] = structuredClone(base);
  const namespace: string = kustomization.namespace;
  for (const object of objects) {
    if (object.kind === 'Namespace') object.metadata.name = namespace;
    else object.metadata.namespace = namespace;
    for (const subject of object.subjects ?? []) if (subject.kind === 'ServiceAccount') subject.namespace ??= namespace;
  }
  for (const patch of patches) {
    const target = objects.find(object => object.kind === patch.kind && object.metadata.name === patch.metadata.name);
    assert.ok(target, `patch target ${patch.kind}/${patch.metadata.name} exists in the base`);
    if (patch.kind === 'ConfigMap') Object.assign(target.data, patch.data);
    else if (patch.kind === 'Service') {
      for (const port of patch.spec.ports) Object.assign(target.spec.ports.find((row: any) => row.name === port.name), port);
    } else if (patch.kind === 'PersistentVolumeClaim') Object.assign(target.spec, patch.spec);
    else assert.fail(`overlay patches may only change ConfigMap data, Service ports and claim volumes, not ${patch.kind}`);
  }
  const images = new Map<string, { newName?: string; newTag?: string }>(kustomization.images.map((row: any) => [row.name, row]));
  const swap = (ref: string) => {
    const [name, tag] = ref.split(':');
    const image = images.get(name!);
    return image ? `${image.newName ?? name}:${image.newTag ?? tag}` : ref;
  };
  for (const object of objects) {
    for (const container of object.spec?.template?.spec?.containers ?? []) container.image = swap(container.image);
    if (object.kind === 'ConfigMap' && object.data.OD_AGENT_IMAGE) object.data.OD_AGENT_IMAGE = swap(object.data.OD_AGENT_IMAGE);
  }
  return objects;
}

/** What the legacy environment (namespace design-loom, deployed from main) uses; next must share none of it. */
const legacyEnvironment = { namespace: 'design-loom', daemonPort: 31456, hubPort: 31890, volumes: { daemon: 'design-loom-daemon', hub: 'design-loom-hub-v2' }, repositoryPrefix: 'design-loom-' } as const;
const nextEnvironment = { namespace: 'design-loom-next', daemonPort: 31457, hubPort: 31891, volumes: { daemon: 'design-loom-next-daemon', hub: 'design-loom-next-hub' }, repositoryPrefix: 'dc-prototype-agent-' } as const;
const nextOverlay = await overlay('next');
const rendered = { next: render(nextOverlay) };

function finder(objects: K8sObject[]) {
  return (kind: string, name: string) => {
    const found = objects.filter(row => row.kind === kind && row.metadata.name === name);
    assert.equal(found.length, 1, `${kind}/${name} must exist once`);
    return found[0]!;
  };
}
// The single-environment tests below read the next environment.
const objects = rendered.next;
const object = finder(objects);

test('base: unusable on its own, free of any environment\'s values', async () => {
  // `kubectl apply -k deploy/k8s/base` must fail validation rather than roll an environment:
  // the placeholder namespace is not a valid DNS-1123 label.
  assert.equal(baseKustomization.namespace, 'UNSET_BY_OVERLAY');
  assert.doesNotMatch(baseKustomization.namespace, /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
  assert.equal(base.find(row => row.kind === 'Namespace')!.metadata.name, 'UNSET_BY_OVERLAY');
  assert.equal(baseKustomization.images, undefined, 'image repositories belong to an overlay');
  assert.deepEqual(baseKustomization.configurations, ['image-fields.yaml']);
  assert.deepEqual(parse(await read('base/image-fields.yaml')).images, [{ kind: 'ConfigMap', path: 'data/OD_AGENT_IMAGE', create: false }]);
  const binding = base.find(row => row.kind === 'RoleBinding')!;
  assert.deepEqual(binding.subjects, [{ kind: 'ServiceAccount', name: 'design-loom-daemon' }], 'a hard-coded subject namespace would bind one environment\'s Role to another environment\'s daemon');
  assert.ok(!base.some(row => row.metadata.namespace), 'no base object pins a namespace');
  // Not the legacy environment's shape: no real origin, NodePort or volume.
  assert.doesNotMatch(source, /172\.30\.120\.140|31456|31890|design-loom-hub-v2|volumeName: design-loom-daemon\b/);
  for (const service of base.filter(row => row.kind === 'Service')) for (const port of service.spec.ports) assert.equal(port.nodePort, undefined, service.metadata.name);
  for (const claim of base.filter(row => row.kind === 'PersistentVolumeClaim')) assert.match(claim.spec.volumeName, /^unset-by-overlay-/);
  for (const config of base.filter(row => row.kind === 'ConfigMap')) {
    for (const [key, value] of Object.entries(config.data as Record<string, string>)) if (/^(OD_PUBLIC_ORIGIN|OD_PUBLIC_BASE_URL|OD_ALLOWED_ORIGINS|OD_HUB_URL|HUB_PUBLIC_URL|HUB_CONSOLE_URL|HUB_ALLOWED_DAEMON_REDIRECTS)$/.test(key)) assert.match(value, /\.invalid$/, key);
  }
  const overlays = await readdir(new URL('../k8s/overlays/', import.meta.url));
  assert.deepEqual(overlays.sort(), ['next'], 'the legacy environment deploys only from a main checkout; no legacy overlay on this branch');
});

test('Kubernetes runtime has one SQLite writer per private PVC and no host storage access', () => {
  assert.equal(object('Namespace', 'design-loom-next').metadata.name, 'design-loom-next');
  for (const [service, pvc, pv] of [['daemon', 'daemon-data', 'design-loom-next-daemon'], ['hub', 'hub-data-v2', 'design-loom-next-hub']]) {
    const workload = object('StatefulSet', `design-loom-${service}`);
    assert.equal(workload.spec.replicas, 1);
    const pod = workload.spec.template.spec;
    assert.equal(pod.securityContext.runAsUser, 1001);
    assert.equal(pod.securityContext.runAsGroup, 1001);
    assert.equal(pod.securityContext.fsGroup, undefined, 'restored login file modes must not be recursively changed');
    assert.equal(pod.containers.length, 1);
    assert.deepEqual(pod.volumes.filter((volume: any) => volume.persistentVolumeClaim).map((volume: any) => volume.persistentVolumeClaim.claimName), [pvc]);
    const claim = object('PersistentVolumeClaim', pvc);
    assert.equal(claim.spec.storageClassName, '');
    assert.equal(claim.spec.volumeName, pv);
    assert.deepEqual(claim.spec.accessModes, ['ReadWriteOnce']);
    assert.ok(!pod.initContainers, 'migration must not replace restored data with image defaults');
    for (const volume of pod.volumes) assert.equal(volume.hostPath, undefined);
  }
  assert.deepEqual(
    objects.filter(row => row.kind === 'PersistentVolumeClaim').map(row => row.metadata.name).sort(),
    ['daemon-data', 'hub-data-v2'],
    'the prelaunch Hub hard cut must not retain the legacy hub-data claim',
  );
  assert.ok(!/docker\.sock|DOCKER_HOST|privileged:\s*true/.test(source));
  assert.ok(!objects.some(row => row.kind === 'PersistentVolume' || row.kind === 'Secret'), 'site storage and secrets are provided separately');
  const daemon = object('StatefulSet', 'design-loom-daemon');
  const config = object('ConfigMap', 'design-loom-daemon-config').data;
  const daemonContainer = daemon.spec.template.spec.containers[0];
  const dataMount = daemonContainer.volumeMounts.find((mount: any) => mount.name === 'data');
  assert.equal(dataMount.mountPath, config.OD_DATA_DIR);
  assert.equal(config.OD_K8S_DATA_PVC, 'daemon-data');
  assert.equal(config.NODE_OPTIONS, '--max-old-space-size=1024');
  assert.deepEqual(daemonContainer.resources, {
    requests: { cpu: '500m', memory: '512Mi' },
    limits: { cpu: '4', memory: '2Gi' },
  });
  for (const probe of [daemonContainer.startupProbe, daemonContainer.readinessProbe, daemonContainer.livenessProbe]) {
    assert.equal(probe.timeoutSeconds, 5);
  }
  // A cold agent-image pull during the isolation preflight must not trip the
  // startup probe: preflight gets at most half of the startup budget.
  const startupBudgetMs = daemonContainer.startupProbe.periodSeconds * daemonContainer.startupProbe.failureThreshold * 1000;
  assert.equal(startupBudgetMs, 600_000);
  assert.equal(config.OD_K8S_PREFLIGHT_TIMEOUT_MS, '240000');
  assert.ok(Number(config.OD_K8S_PREFLIGHT_TIMEOUT_MS) * 2 <= startupBudgetMs, 'preflight must fit twice inside the startup probe budget');
});

test('Kubernetes authority is namespace-local, master secrets are daemon or Hub only', () => {
  assert.deepEqual(object('Role', 'design-loom-execution').rules, [
    { apiGroups: [''], resources: ['pods'], verbs: ['create', 'get', 'list', 'delete'] },
    { apiGroups: [''], resources: ['pods/exec'], verbs: ['create', 'get'] },
  ]);
  assert.ok(!objects.some(row => row.kind === 'ClusterRole' || row.kind === 'ClusterRoleBinding'));
  const binding = object('RoleBinding', 'design-loom-execution');
  assert.deepEqual(binding.subjects, [{ kind: 'ServiceAccount', name: 'design-loom-daemon', namespace: 'design-loom-next' }]);
  for (const service of ['hub', 'agent']) assert.equal(object('ServiceAccount', `design-loom-${service}`).automountServiceAccountToken, false);
  for (const service of ['hub', 'daemon']) {
    const pod = object('StatefulSet', `design-loom-${service}`).spec.template.spec;
    assert.equal(pod.automountServiceAccountToken, service === 'daemon');
    // The Hub also reads the optional Feishu app Secret (docs/next/feishu.md); absent = Feishu off.
    const secrets = [{ secretRef: { name: `design-loom-${service}-env` } }, ...(service === 'hub' ? [{ secretRef: { name: 'design-loom-hub-feishu', optional: true } }] : [])];
    assert.deepEqual(pod.containers[0].envFrom.filter((row: any) => row.secretRef), secrets);
    assert.equal(pod.containers[0].securityContext.allowPrivilegeEscalation, false);
    assert.equal(pod.containers[0].securityContext.readOnlyRootFilesystem, true);
  }
  for (const row of objects.filter(row => row.kind === 'ConfigMap')) {
    for (const key of ['OD_API_TOKEN', 'OD_SESSION_ENC_KEY', 'TOKEN_ENC_KEY', 'TOKEN_ENC_KEYS_PREVIOUS', 'GITLAB_OAUTH_CLIENT_ID', 'GITLAB_OAUTH_CLIENT_SECRET', 'FEISHU_APP_ID', 'FEISHU_APP_SECRET']) assert.equal(row.data[key], undefined, `${key} belongs only in a Secret`);
  }
  const daemonEnv = object('StatefulSet', 'design-loom-daemon').spec.template.spec.containers[0].env;
  assert.deepEqual(daemonEnv, [
    { name: 'OD_K8S_NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } },
    { name: 'OD_K8S_NODE_NAME', valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } } },
    { name: 'OD_K8S_DAEMON_POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
    { name: 'OD_K8S_DAEMON_POD_UID', valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } } },
    { name: 'UV_THREADPOOL_SIZE', value: '16' },
  ]);
  assert.deepEqual(object('NetworkPolicy', 'design-loom-agent-ingress').spec, {
    podSelector: { matchExpressions: [{ key: 'design-loom.io/role', operator: 'In', values: ['subject', 'probe', 'login', 'canary', 'helper'] }] },
    policyTypes: ['Ingress'],
    ingress: [],
  });
});

test('NodePort origins, OAuth return and all three image replacements stay coherent', async () => {
  const daemon = object('ConfigMap', 'design-loom-daemon-config').data;
  const hub = object('ConfigMap', 'design-loom-hub-config').data;
  assert.equal(object('Service', 'design-loom-daemon').spec.ports[0].nodePort, 31457);
  assert.equal(object('Service', 'design-loom-hub').spec.ports[0].nodePort, 31891);
  assert.equal(hub.HUB_ALLOWED_DAEMON_REDIRECTS, daemon.OD_PUBLIC_ORIGIN);
  assert.equal(hub.HUB_PUBLIC_URL, hub.HUB_CONSOLE_URL);
  assert.equal(hub.GITLAB_WORKSPACE_GROUP_MODE, 'include-subgroups', 'visible nested GitLab groups must appear as Workspaces');
  assert.equal(daemon.OD_HUB_URL, 'http://172.19.80.110:31891');
  assert.equal(daemon.OD_HUB_URL, hub.HUB_PUBLIC_URL, 'the browser login redirect must use a reachable Hub origin');
  const kustomization = nextOverlay.kustomization;
  assert.equal(kustomization.namespace, 'design-loom-next');
  assert.deepEqual(kustomization.images.map((row: any) => row.name), ['daemon', 'hub', 'agent'].map(role => `${baseRegistry}/design-loom-${role}`));
});

test('agent egress goes only through the credential-free in-namespace gateway', () => {
  const config = object('ConfigMap', 'design-loom-daemon-config').data;
  assert.equal(config.OD_AGENT_HTTPS_PROXY, 'http://design-loom-egress:3128');
  assert.ok(!/@/.test(config.OD_AGENT_HTTPS_PROXY), 'agent Pods must never see proxy credentials');
  const gateway = object('Deployment', 'design-loom-egress').spec.template.spec;
  assert.equal(gateway.automountServiceAccountToken, false);
  assert.deepEqual(gateway.containers[0].command, ['node', '/egress-code/egress-gateway.ts']);
  assert.deepEqual(gateway.volumes.find((v: any) => v.name === 'upstream').secret.secretName, 'design-loom-egress-upstream');
  assert.equal(gateway.containers[0].securityContext.readOnlyRootFilesystem, true);
  assert.equal(object('Service', 'design-loom-egress').spec.ports[0].port, 3128);
});

// #27 G2 (Q7): agent Pods never reach GitLab themselves — every GitLab read is
// daemon Pod → GitLab with the requester's token (specs/current/agent-gitlab-access.md §5).
test('Feishu leaves through a Hub-only gateway; agent egress never allows a Feishu host', () => {
  const hosts = (name: string) => object('Deployment', name).spec.template.spec.containers[0].env
    .find((e: any) => e.name === 'EGRESS_ALLOWED_HOSTS').value.split(',').map((h: string) => h.trim());
  assert.deepEqual(hosts('design-loom-hub-egress'), ['accounts.feishu.cn', 'accounts.larksuite.com', 'open.feishu.cn']);
  for (const host of hosts('design-loom-egress')) assert.ok(!/(^|\.)(feishu\.cn|larksuite\.com)$/.test(host), `agent gateway allows ${host}`);
  const hubGateway = object('Deployment', 'design-loom-hub-egress').spec.template.spec;
  assert.deepEqual(hubGateway.containers[0].command, ['node', '/egress-code/egress-gateway.ts']);
  assert.equal(object('Service', 'design-loom-hub-egress').spec.ports[0].port, 3128);
  assert.deepEqual(object('NetworkPolicy', 'design-loom-hub-egress-ingress').spec.ingress, [
    { from: [{ podSelector: { matchLabels: { app: 'design-loom-hub' } } }], ports: [{ protocol: 'TCP', port: 3128 }] },
  ]);
  // Agent Pods may reach only the agent gateway (asserted below), never the Hub's.
  assert.ok(!JSON.stringify(object('NetworkPolicy', 'design-loom-agent-egress').spec).includes('design-loom-hub-egress'));
  // The cluster does not enforce NetworkPolicy: the gateway itself demands the
  // Hub's token, fails closed without it, and only the Hub and this gateway see it.
  const gwEnv = Object.fromEntries(hubGateway.containers[0].env.map((e: any) => [e.name, e.value]));
  assert.equal(gwEnv.EGRESS_REQUIRE_PROXY_AUTH, '1');
  assert.equal(gwEnv.EGRESS_PROXY_AUTH_FILE, '/egress-auth/token');
  assert.deepEqual(hubGateway.volumes.find((v: any) => v.name === 'auth').secret, { secretName: 'design-loom-hub-egress-auth', optional: true, defaultMode: 0o440 });
  assert.ok(hubGateway.containers[0].volumeMounts.some((m: any) => m.name === 'auth' && m.mountPath === '/egress-auth' && m.readOnly));
  const hub = object('StatefulSet', 'design-loom-hub').spec.template.spec.containers[0];
  assert.deepEqual(hub.env.find((e: any) => e.name === 'FEISHU_PROXY_TOKEN').valueFrom, { secretKeyRef: { name: 'design-loom-hub-egress-auth', key: 'token', optional: true } });
  assert.equal(object('ConfigMap', 'design-loom-hub-config').data.FEISHU_PROXY_AUTH_REQUIRED, '1');
  assert.equal(object('ConfigMap', 'design-loom-hub-config').data.FEISHU_PROXY_TOKEN, undefined, 'the token belongs only in a Secret');
  const holders = objects
    .filter((row) => JSON.stringify(row).includes('design-loom-hub-egress-auth'))
    .map((row) => `${row.kind}/${row.metadata.name}`)
    .sort();
  assert.deepEqual(holders, ['Deployment/design-loom-hub-egress', 'StatefulSet/design-loom-hub'], 'no other workload (daemon, agent gateway) sees the Hub egress token');
});

test('agent Pods egress only to the daemon, the egress gateway, DNS and named intranet model hosts; GitLab is never allow-listed', () => {
  const hub = object('ConfigMap', 'design-loom-hub-config').data;
  const daemonConfig = object('ConfigMap', 'design-loom-daemon-config').data;
  const gitlabHost = new URL(hub.GITLAB_URL).hostname;
  const gatewayHosts = object('Deployment', 'design-loom-egress').spec.template.spec.containers[0].env
    .find((e: any) => e.name === 'EGRESS_ALLOWED_HOSTS').value.split(',').map((h: string) => h.trim().toLowerCase());
  assert.ok(!gatewayHosts.includes(gitlabHost), 'EGRESS_ALLOWED_HOSTS must not contain the GitLab host');
  assert.ok(!gatewayHosts.some((h: string) => gitlabHost.endsWith(`.${h}`) || h === gitlabHost), 'no gateway entry may cover the GitLab host');
  const noProxy = String(daemonConfig.OD_AGENT_NO_PROXY ?? '').split(',').map((h: string) => h.trim()).filter(Boolean);
  assert.ok(!noProxy.includes(gitlabHost), 'agents must not be told to dial GitLab directly');

  const policy = object('NetworkPolicy', 'design-loom-agent-egress').spec;
  assert.deepEqual(policy.podSelector, { matchExpressions: [{ key: 'design-loom.io/role', operator: 'In', values: ['subject', 'probe', 'login', 'canary', 'helper'] }] });
  assert.deepEqual(policy.policyTypes, ['Egress']);
  const daemonPort = object('StatefulSet', 'design-loom-daemon').spec.template.spec.containers[0].ports.find((p: any) => p.name === 'http').containerPort;
  const gatewayPort = object('Deployment', 'design-loom-egress').spec.template.spec.containers[0].ports.find((p: any) => p.name === 'connect').containerPort;
  assert.equal(new URL(daemonConfig.OD_ISOLATION_DAEMON_URL).port, String(daemonPort));
  assert.equal(new URL(daemonConfig.OD_AGENT_HTTPS_PROXY).port, String(gatewayPort));
  assert.deepEqual(policy.egress, [
    { to: [{ podSelector: { matchLabels: { app: 'design-loom-daemon' } } }], ports: [{ protocol: 'TCP', port: daemonPort }] },
    { to: [{ podSelector: { matchLabels: { app: 'design-loom-egress' } } }], ports: [{ protocol: 'TCP', port: gatewayPort }] },
    { ports: [{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }] },
    // Intranet model gateways the agents dial directly (OD_AGENT_NO_PROXY), and nothing else.
    ...(noProxy.length ? [{ to: noProxy.map((ip: string) => ({ ipBlock: { cidr: `${ip}/32` } })) }] : []),
  ]);
  for (const ip of noProxy) assert.match(ip, /^\d{1,3}(?:\.\d{1,3}){3}$/u, 'OD_AGENT_NO_PROXY entries must be IPs so the egress policy can name them');
});

test('next environment: own namespace, origins, ports, volumes and image repositories, none shared with legacy', async () => {
  const env = nextEnvironment;
  const get = finder(rendered.next);
  const { kustomization } = nextOverlay;
  assert.equal(kustomization.namespace, env.namespace);
  assert.deepEqual(kustomization.resources, ['../../base'], 'next builds on the shared base only');
  for (const row of rendered.next.filter(row => row.kind !== 'Namespace')) assert.equal(row.metadata.namespace, env.namespace, `${row.kind}/${row.metadata.name}`);
  // RBAC stays namespace-local: the Role is bound to this environment's daemon only.
  assert.ok(!rendered.next.some(row => row.kind === 'ClusterRole' || row.kind === 'ClusterRoleBinding'));
  assert.deepEqual(get('RoleBinding', 'design-loom-execution').subjects, [{ kind: 'ServiceAccount', name: 'design-loom-daemon', namespace: env.namespace }]);

  const daemon = get('ConfigMap', 'design-loom-daemon-config').data;
  const hub = get('ConfigMap', 'design-loom-hub-config').data;
  const origin = `http://172.19.80.110:${env.daemonPort}`;
  const hubOrigin = `http://172.19.80.110:${env.hubPort}`;
  // Every value that embeds a public origin.
  assert.deepEqual([daemon.OD_PUBLIC_ORIGIN, daemon.OD_PUBLIC_BASE_URL, daemon.OD_ALLOWED_ORIGINS, hub.HUB_ALLOWED_DAEMON_REDIRECTS], [origin, origin, origin, origin]);
  assert.deepEqual([daemon.OD_HUB_URL, hub.HUB_PUBLIC_URL, hub.HUB_CONSOLE_URL], [hubOrigin, hubOrigin, hubOrigin]);
  // docs/next/feishu.md: Feishu redirects the browser to this environment's daemon; the hub reaches Feishu via the gateway.
  assert.equal(hub.FEISHU_REDIRECT_URI, `${origin}/api/user/feishu/callback`);
  assert.equal(hub.FEISHU_HTTPS_PROXY, 'http://design-loom-hub-egress:3128');
  const hubEnv = get('StatefulSet', 'design-loom-hub').spec.template.spec.containers[0].envFrom;
  assert.deepEqual(hubEnv.find((row: any) => row.secretRef?.name === 'design-loom-hub-feishu'), { secretRef: { name: 'design-loom-hub-feishu', optional: true } }, 'the Feishu Secret is optional');
  assert.equal(get('Service', 'design-loom-daemon').spec.ports[0].nodePort, env.daemonPort);
  assert.equal(get('Service', 'design-loom-hub').spec.ports[0].nodePort, env.hubPort);
  // In-namespace service names resolve inside the environment's own namespace.
  assert.equal(daemon.OD_ISOLATION_DAEMON_URL, 'http://design-loom-daemon:7456');
  assert.equal(daemon.OD_AGENT_HTTPS_PROXY, 'http://design-loom-egress:3128');
  assert.equal(daemon.OD_K8S_DATA_PVC, 'daemon-data');
  assert.equal(get('PersistentVolumeClaim', 'daemon-data').spec.volumeName, env.volumes.daemon);
  assert.equal(get('PersistentVolumeClaim', 'hub-data-v2').spec.volumeName, env.volumes.hub);
  // Images: only the next line's repositories, in the workloads and in OD_AGENT_IMAGE.
  const refs = [...rendered.next.flatMap(row => (row.spec?.template?.spec?.containers ?? []).map((c: any) => c.image as string)), daemon.OD_AGENT_IMAGE as string];
  for (const ref of refs) assert.match(ref.slice(`${registry}/`.length).split(/[:@]/)[0]!, /^dc-prototype-agent-(daemon|hub|agent)$/, ref);
  assert.equal(daemon.OD_AGENT_IMAGE, `${registry}/${env.repositoryPrefix}agent:unpublished`);
  assert.deepEqual(kustomization.images.map((row: any) => row.name), ['daemon', 'hub', 'agent'].map(role => `${baseRegistry}/design-loom-${role}`), 'set digests with the base names as keys');

  // Nothing the legacy environment uses.
  const text = JSON.stringify(rendered.next);
  for (const port of [legacyEnvironment.daemonPort, legacyEnvironment.hubPort]) assert.ok(!text.includes(String(port)), `legacy port ${port}`);
  const claimed = rendered.next.filter(row => row.kind === 'PersistentVolumeClaim').map(row => row.spec.volumeName);
  for (const volume of Object.values(legacyEnvironment.volumes)) assert.ok(!claimed.includes(volume), `legacy volume ${volume}`);
  assert.ok(!rendered.next.some(row => row.metadata.namespace === legacyEnvironment.namespace || (row.kind === 'Namespace' && row.metadata.name === legacyEnvironment.namespace)));
  assert.ok(!refs.some(ref => /frontend-ci\/design-loom-(daemon|hub|agent)[:@]/.test(ref)), 'no legacy-line image');
});

/** Every leaf path where two values differ (array items by index). */
function differences(a: unknown, b: unknown, path = ''): string[] {
  if (a === b) return [];
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
    return [...keys].flatMap(key => differences((a as any)[key], (b as any)[key], `${path}/${key}`));
  }
  return [path];
}

test('the next overlay changes only the namespace, images, origins, NodePorts and claim volumes', () => {
  // The base as kustomize would emit it with the namespace only: no patches, no image changes.
  const plain = render({ kustomization: { namespace: nextEnvironment.namespace, images: [] }, patches: [] });
  const allowed = [
    /^ConfigMap\/design-loom-daemon-config\/data\/(OD_HUB_URL|OD_PUBLIC_ORIGIN|OD_PUBLIC_BASE_URL|OD_ALLOWED_ORIGINS|OD_AGENT_IMAGE|OD_COOKIE_SUFFIX)$/,
    /^ConfigMap\/design-loom-hub-config\/data\/(HUB_PUBLIC_URL|HUB_CONSOLE_URL|HUB_ALLOWED_DAEMON_REDIRECTS|FEISHU_REDIRECT_URI|OD_COOKIE_SUFFIX)$/,
    /^Service\/design-loom-(daemon|hub)\/spec\/ports\/0\/nodePort$/,
    /^PersistentVolumeClaim\/(daemon-data|hub-data-v2)\/spec\/volumeName$/,
    /^(StatefulSet|Deployment)\/design-loom-[a-z-]+\/spec\/template\/spec\/containers\/0\/image$/,
  ];
  assert.equal(plain.length, rendered.next.length);
  const changed = plain.flatMap((row, index) => differences(row, rendered.next[index]).map(path => `${row.kind}/${row.metadata.name}${path}`));
  assert.deepEqual(changed.filter(path => !allowed.some(pattern => pattern.test(path))), []);
  assert.ok(changed.length >= 12, 'the overlay actually changed the per-environment values');
});

test('next names its auth cookies apart from legacy on the shared host; the base keeps the unsuffixed names', () => {
  // Browsers scope cookies by host, not port: without a suffix next and legacy
  // overwrite and clear each other's od_session / od_hub_* cookies.
  const plain = render({ kustomization: { namespace: nextEnvironment.namespace, images: [] }, patches: [] });
  const get = finder(rendered.next), getPlain = finder(plain);
  for (const name of ['design-loom-daemon-config', 'design-loom-hub-config']) {
    assert.equal(getPlain('ConfigMap', name).data.OD_COOKIE_SUFFIX, undefined, `base ${name} must not set OD_COOKIE_SUFFIX`);
    assert.equal(get('ConfigMap', name).data.OD_COOKIE_SUFFIX, '_next');
  }
});

test('next site volumes are fresh, retained and reserved for the next claims only', async () => {
  const volumes: K8sObject[] = parseAllDocuments(await read('overlays/next/site-volumes.yaml')).map(doc => doc.toJSON());
  const { kustomization } = await overlay('next');
  assert.ok(!JSON.stringify(kustomization).includes('site-volumes'), 'site storage is applied once by the operator, never by the build');
  assert.deepEqual(volumes.map(row => row.kind), ['PersistentVolume', 'PersistentVolume']);
  const get = finder(rendered.next);
  for (const volume of volumes) {
    assert.equal(volume.spec.persistentVolumeReclaimPolicy, 'Retain');
    assert.equal(volume.spec.storageClassName, '');
    assert.equal(volume.spec.claimRef.namespace, 'design-loom-next');
    const claim = get('PersistentVolumeClaim', volume.spec.claimRef.name);
    assert.equal(claim.spec.volumeName, volume.metadata.name);
    assert.equal(volume.spec.capacity.storage, claim.spec.resources.requests.storage);
    assert.match(volume.spec.local.path, /^\/var\/lib\/design-loom-next\//, 'never a legacy design-loom directory');
    assert.ok(!Object.values(legacyEnvironment.volumes).includes(volume.metadata.name as never));
  }
});

test('a real kustomize render of the next overlay matches the model these tests check', async (t) => {
  const overlayDir = new URL('../k8s/overlays/next', import.meta.url).pathname;
  let output: string | null = null;
  for (const command of [['kustomize', ['build', overlayDir]], ['kubectl', ['kustomize', overlayDir]]] as const) {
    try { output = (await promisify(execFile)(command[0], [...command[1]], { timeout: 60_000 })).stdout; break; } catch { /* try the next renderer */ }
  }
  // The Runner has neither binary; the model-based tests above are what CI enforces.
  if (output === null) { t.skip('no kustomize or kubectl on PATH'); return; }
  const actual: K8sObject[] = parseAllDocuments(output, { version: '1.1' }).map(doc => doc.toJSON());
  // The generated egress-code ConfigMap is not modelled (name hash, file content).
  const key = (row: K8sObject) => `${row.kind}/${row.metadata.name}`;
  const generated = actual.find(row => row.kind === 'ConfigMap' && row.metadata.name.startsWith('design-loom-egress-code'))!;
  assert.ok(generated, 'the egress code ConfigMap is generated');
  const comparable = (rows: K8sObject[]) => Object.fromEntries(rows.filter(row => row !== generated).map(row => [key(row), JSON.parse(JSON.stringify(row).replaceAll(generated.metadata.name, 'design-loom-egress-code'))]));
  assert.deepEqual(comparable(actual), comparable(rendered.next));
});
