import { writeAppConfig } from '../../src/app-config.js';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { enqueueObjectEvidence, enqueueFeedbackEvidence, evidenceStore, inheritFrozenAttachments, drainEvidence, reconcileTaskObjectReasons } from '../../src/services/evidence-delivery.js';
import type { ReportContext } from '../../src/langfuse-trace.js';

const context = (runId: string, projectId = 'project', conversationId = 'conversation'): ReportContext => ({
  projectId, conversationId, installationId: null, prefs: { metrics: true, content: true, artifactManifest: true },
  run: { runId, status: 'succeeded', startedAt: 1, endedAt: 2 },
  message: { messageId: runId, prompt: '', output: '' }, artifacts: [], eventsSummary: { toolCalls: 0, errors: 0, durationMs: 1 },
});
it('terminalizes retired Task object authority once while retaining snapshots and partial receipts', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'design-loom-disabled-object-authority-'));
  vi.stubEnv('OPEN_DESIGN_TELEMETRY_RELAY_URL', 'https://operator.example.test/api/langfuse');
  vi.stubEnv('OPEN_DESIGN_OBJECT_OUTBOX_MODE', 'send');
  try {
    await writeAppConfig(dir, { telemetry: { metrics: true, content: true, artifactManifest: true } });
    await enqueueObjectEvidence(dir, context('retired-task'), [{ objectClass: 'artifact', id: 'original', filename: 'index.html', mime: 'text/html', source: 'run_artifact', body: Buffer.from('frozen original') }], 'strategy-task:retired');
    const store = await evidenceStore(dir);
    const receipt = { completeness: 'partial', artifactManifest: [{ artifact_id: 'original', object_class: 'artifact', status: 'unavailable', stored_in_open_design: false, storage_ref: 'historical:original' }] };
    store.checkpointReceipt('object', 'run:retired-task', receipt);
    const fetchImpl = vi.fn();
    await drainEvidence(dir, fetchImpl);
    const classified = store.inspect('object', 'run:retired-task');
    expect(classified).toMatchObject({ status: 'terminal', last_reason: 'official_service_disabled' });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    await drainEvidence(dir, fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(store.inspect('object', 'run:retired-task')).toEqual(classified);
    const retained = store.read<{ sources: Array<{ snapshotHash: string }> }>('object', 'run:retired-task');
    expect(retained?.receipt).toEqual(receipt);
    expect(store.snapshot(retained!.payload.sources[0]!.snapshotHash).toString()).toBe('frozen original');
  } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); (await evidenceStore(dir)).close(); await rm(dir, { recursive: true, force: true }); }
});
it('inherits frozen attachments only within the exact conversation and refuses ambiguous revisions', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'od-inherited-evidence-'));
  const entry = { identity: 'origin-message-identity', originMessageId: 'u1', source: 'user_upload' as const, source_path_hash: 'path-hash' };
  const target = { projectId: 'project', conversationId: 'conversation', runId: 'later-run' };
  const first = { objectClass: 'attachment' as const, id: 'att-first', filename: 'brief.txt', mime: 'text/plain', source: 'user_attachment', sourcePathHash: 'path-hash', body: Buffer.from('original bytes') };
  try {
    expect(await enqueueObjectEvidence(dir, context('empty'), [], 'strategy-task:empty')).toBe('not_required');
    expect((await evidenceStore(dir)).stats().jobs).toBe(0);
    await enqueueObjectEvidence(dir, context('first'), [first], 'strategy-task:first');
    first.body.fill(0);
    const inherited = await inheritFrozenAttachments(dir, target, [entry], []);
    expect(inherited[0]?.body?.toString()).toBe('original bytes');
    expect(inherited[0]?.id).not.toBe('att-first');
    expect(await inheritFrozenAttachments(dir, { ...target, conversationId: 'other' }, [entry], [])).toEqual([]);
    expect(await inheritFrozenAttachments(dir, { ...target, projectId: 'other' }, [entry], [])).toEqual([]);
    await enqueueObjectEvidence(dir, context('conflicting'), [{ ...first, body: Buffer.from('different revision') }], 'strategy-task:conflicting');
    expect(await inheritFrozenAttachments(dir, target, [entry], [])).toEqual([]);
  } finally { (await evidenceStore(dir)).close(); await rm(dir, { recursive: true, force: true }); }
});
