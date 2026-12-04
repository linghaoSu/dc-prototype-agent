import { expect, it } from 'vitest';
import { projectDocumentDeliveryMessageFields, projectDocumentDeliveryMessageChange, applicableProjectDocumentDelivery, isHostConsumedArtifact } from '../../src/runtime/project-document-delivery';
import type { ChatMessage } from '@open-design/contracts';
const message: ChatMessage = { id: 'message', role: 'assistant', content: '', runId: 'run', runStatus: 'succeeded' };
const result = { runId: 'run', projectId: 'project', conversationId: 'conversation', status: 'incomplete' as const, issues: ['unattributed_summary' as const] };
it('updates only the current Run and actor-owned project/conversation message', () => {
  expect(projectDocumentDeliveryMessageFields(message, result, 'project', 'conversation')).toEqual({ projectDocumentDelivery: result });
  for (const field of ['runId', 'projectId', 'conversationId']) expect(projectDocumentDeliveryMessageFields(message, { ...result, [field]: 'other' }, 'project', 'conversation')).toEqual({});
  expect(projectDocumentDeliveryMessageFields({ ...message, role: 'user' }, result, 'project', 'conversation')).toEqual({});
});
it('never displays a stale terminal delivery while a retried attempt is running', () => {
  const owned = projectDocumentDeliveryMessageFields(message, result, 'project', 'conversation');
  expect(applicableProjectDocumentDelivery({ ...message, ...owned })?.status).toBe('incomplete');
  expect(applicableProjectDocumentDelivery({ ...message, ...owned, runStatus: 'running' })).toBeNull();
  expect(applicableProjectDocumentDelivery({ ...message, ...owned, runId: 'other' })).toBeNull();
});
it('reports a delivery change only when the row does not already carry that result', () => {
  expect(projectDocumentDeliveryMessageChange(message, result, 'project', 'conversation')).toEqual({ projectDocumentDelivery: result });
  const stamped = { ...message, projectDocumentDelivery: result };
  expect(projectDocumentDeliveryMessageChange(stamped, result, 'project', 'conversation')).toBeNull();
  expect(projectDocumentDeliveryMessageChange(stamped, { ...result, status: 'delivered' as const, issues: [] }, 'project', 'conversation'))
    .toEqual({ projectDocumentDelivery: { ...result, status: 'delivered' as const, issues: [] } });
  expect(projectDocumentDeliveryMessageChange(stamped, null, 'project', 'conversation')).toBeNull();
  expect(projectDocumentDeliveryMessageChange(stamped, { ...result, runId: 'other' }, 'project', 'conversation')).toBeNull();
});

it('the requirement-spec draft artifact is host-consumed, never persisted as a project file (H4)', () => {
  expect(isHostConsumedArtifact({ identifier: 'od-spec-draft' })).toBe(true);
  expect(isHostConsumedArtifact({ identifier: ' od-spec-draft ' })).toBe(true);
  expect(isHostConsumedArtifact({ identifier: 'landing-page' })).toBe(false);
  expect(isHostConsumedArtifact({ identifier: undefined })).toBe(false);
});
