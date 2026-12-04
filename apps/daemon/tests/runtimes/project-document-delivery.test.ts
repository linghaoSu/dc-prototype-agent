import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createChatRunService } from '../../src/runtimes/runs.js';
import type { ProjectDocumentDelivery } from '@open-design/contracts';
import { projectDocumentDeliveryMessageFields } from '../../src/runtimes/chat-run-records.js';
function service(dir: string) {
  return createChatRunService({ createSseResponse: () => ({ send: vi.fn(() => true), end: vi.fn(), cleanup: vi.fn() }),
    createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }), runsLogDir: dir as unknown as null, ttlMs: 60_000 });
}
it('durably restores the owned result, fences message forgery and clears it on current-attempt restart', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'od-document-persist-'));
  try {
    const runs = service(root); const run = runs.create({ projectId: 'project', conversationId: 'conversation', assistantMessageId: 'message', deliveryIntent: 'project-document' });
    const delivery: ProjectDocumentDelivery = { runId: run.id, projectId: 'project', conversationId: 'conversation', status: 'delivered', issues: [] };
    Object.assign(run, { projectDocumentDelivery: delivery });
    runs.finish(run, 'succeeded', 0, null);
    expect(runs.statusBody(run)).toMatchObject({ status: 'succeeded', exitCode: 0, projectDocumentDelivery: delivery });
    expect(run.events.at(-1)).toMatchObject({ data: { projectDocumentDelivery: delivery } });
    const hydrated = service(root); const restored = hydrated.get(run.id);
    expect(restored.deliveryIntent).toBe('project-document'); expect(hydrated.statusBody(restored).projectDocumentDelivery).toEqual(delivery);
    const message = { id: 'message', role: 'assistant', runId: run.id };
    expect(projectDocumentDeliveryMessageFields(restored, hydrated.statusBody(restored), message, 'project', 'conversation')).toEqual({ projectDocumentDelivery: delivery });
    expect(projectDocumentDeliveryMessageFields(restored, hydrated.statusBody(restored), { ...message, id: 'forged' }, 'project', 'conversation')).toEqual({});
    expect(projectDocumentDeliveryMessageFields(restored, hydrated.statusBody(restored), message, 'other-project', 'conversation')).toEqual({});
    expect(projectDocumentDeliveryMessageFields(restored, hydrated.statusBody(restored), message, 'project', 'other-conversation')).toEqual({});
    hydrated.prepareRestart(restored);
    expect(hydrated.statusBody(restored).projectDocumentDelivery).toBeUndefined();
    hydrated.finish(restored, 'failed', 1, null);
    expect(hydrated.statusBody(restored).projectDocumentDelivery).toMatchObject({ status: 'incomplete', issues: ['process_failed'] });
    hydrated.prepareRestart(restored);
    hydrated.finish(restored, 'canceled', null, null);
    expect(hydrated.statusBody(restored).projectDocumentDelivery).toMatchObject({ status: 'incomplete', issues: ['process_failed'] });
    const ordinary = runs.create({ projectId: 'project', conversationId: 'conversation', skillIds: ['prototype-spec-doc'] });
    runs.finish(ordinary, 'succeeded', 0, null); expect(runs.statusBody(ordinary).projectDocumentDelivery).toBeUndefined();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
