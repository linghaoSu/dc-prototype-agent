import { PROJECT_SPEC_DRAFT_ARTIFACT_ID, normalizeProjectDocumentDelivery, type ChatMessage } from '@open-design/contracts';

/**
 * H4: the requirement-spec draft a text_artifact run emits as an `<artifact>`
 * block is consumed by the daemon's merger, never saved as a project file —
 * the web's artifact persistence would otherwise write it as an `.html` page
 * that the Flow then discovers as a screen.
 */
export function isHostConsumedArtifact(artifact: { identifier?: string | null | undefined }): boolean {
  return (artifact.identifier ?? '').trim() === PROJECT_SPEC_DRAFT_ARTIFACT_ID;
}
/** A result may update only the same owned assistant turn, including reconnect. */
export function projectDocumentDeliveryMessageFields(message: ChatMessage, value: unknown,
  projectId: string, conversationId: string): Pick<ChatMessage, 'projectDocumentDelivery'> {
  const result = normalizeProjectDocumentDelivery(value);
  return result && message.role === 'assistant' && result.runId === message.runId
    && result.projectId === projectId && result.conversationId === conversationId ? { projectDocumentDelivery: result } : {};
}
/**
 * The delivery fields a daemon result would ADD to the row, or null when the
 * row already carries that result. A cold-history probe may stamp a row only
 * through this: hydration is a read, and a write-back of unchanged fields is
 * a write the user never made.
 */
export function projectDocumentDeliveryMessageChange(message: ChatMessage, value: unknown,
  projectId: string, conversationId: string): Pick<ChatMessage, 'projectDocumentDelivery'> | null {
  const fields = projectDocumentDeliveryMessageFields(message, value, projectId, conversationId);
  if (!fields.projectDocumentDelivery) return null;
  const current = normalizeProjectDocumentDelivery(message.projectDocumentDelivery);
  return current && JSON.stringify(current) === JSON.stringify(fields.projectDocumentDelivery) ? null : fields;
}
export function applicableProjectDocumentDelivery(message: Pick<ChatMessage, 'runId' | 'runStatus' | 'projectDocumentDelivery'>) {
  const result = normalizeProjectDocumentDelivery(message.projectDocumentDelivery);
  return result && result.runId === message.runId && ['succeeded', 'failed', 'canceled'].includes(message.runStatus ?? '') ? result : null;
}
