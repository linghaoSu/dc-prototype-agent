import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import { createKubernetesClient, type KubernetesClient, type KubernetesPod } from './kubernetes-client.js';

export interface KubernetesLoginRecord {
  dataDir: string;
  namespace: string;
  pod: KubernetesPod;
  command: string[];
  uid?: string;
}

/** A real local ChildProcess bridges async Pod creation to the existing login stream. */
export async function runKubernetesLoginBridge(file: string, client?: KubernetesClient): Promise<number> {
  const record = JSON.parse(fs.readFileSync(file, 'utf8')) as KubernetesLoginRecord;
  if (!record.dataDir || !record.namespace || record.pod?.metadata.labels?.['design-loom.io/role'] !== 'login' || !Array.isArray(record.command) || !record.command.length || record.command.some((arg) => typeof arg !== 'string')) throw new Error('invalid Kubernetes login record');
  const transport = client ?? createKubernetesClient({ env: process.env, dataDir: record.dataDir, namespace: record.namespace });
  let pod: KubernetesPod | null = null;
  let child: ChildProcess | null = null;
  let cancelled = false;
  let cancelledReady: () => void = () => {};
  const cancelledPromise = new Promise<void>((resolve) => { cancelledReady = resolve; });
  const cancel = () => { cancelled = true; cancelledReady(); child?.kill('SIGTERM'); };
  process.on('SIGTERM', cancel);
  process.on('SIGINT', cancel);
  try {
    pod = await transport.create(record.pod);
    record.uid = pod.metadata.uid!;
    fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
    if (cancelled) return 143;
    await Promise.race([transport.waitReady(pod.metadata.name, record.uid, 120_000), cancelledPromise]);
    if (cancelled) return 143;
    child = transport.execSpawn(pod.metadata.name, record.uid, record.command, ['pipe', 'pipe', 'pipe']);
    process.stdin.pipe(child.stdin!);
    child.stdout!.pipe(process.stdout, { end: false });
    child.stderr!.pipe(process.stderr, { end: false });
    return await new Promise<number>((resolve) => {
      child!.once('error', () => resolve(125));
      child!.once('close', (code) => resolve(code ?? 125));
    });
  } finally {
    if (child?.stdin) process.stdin.unpipe(child.stdin);
    process.stdin.pause();
    child?.stdout?.unpipe(process.stdout);
    child?.stderr?.unpipe(process.stderr);
    process.removeListener('SIGTERM', cancel);
    process.removeListener('SIGINT', cancel);
    if (pod) await transport.delete(pod.metadata.name, pod.metadata.uid!);
    fs.rmSync(file, { force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runKubernetesLoginBridge(process.argv[2] ?? '').then((code) => { process.exitCode = code; }).catch(() => {
    process.stderr.write('Kubernetes login subject could not start\n');
    process.exitCode = 125;
  });
}
