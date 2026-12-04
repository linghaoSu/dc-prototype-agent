// A chat client that could not persist some of the conversation's messages
// (the daemon refused or was unreachable) names them on the next run request.
// The run records that as a diagnostic, so "the agent remembers a turn the
// project history never kept" is visible in the run instead of being silent.

export const MAX_REPORTED_UNSAVED_MESSAGES = 50;

export interface UnsavedMessagesDiagnostic {
  type: 'conversation_messages_unsaved';
  count: number;
  messageIds: string[];
}

export function unsavedMessagesDiagnostic(value: unknown): UnsavedMessagesDiagnostic | null {
  if (!Array.isArray(value)) return null;
  const ids = [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200))];
  if (ids.length === 0) return null;
  return { type: 'conversation_messages_unsaved', count: ids.length, messageIds: ids.slice(0, MAX_REPORTED_UNSAVED_MESSAGES) };
}
