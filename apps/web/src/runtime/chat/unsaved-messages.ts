import type { ChatMessage, CollabReadOnlyReason } from '@open-design/contracts';

import type { SaveMessageOutcome } from '../../state/projects';

/**
 * Messages of this conversation whose last save to the daemon failed, in
 * transcript order. A turn the user saw sent but the project history never
 * kept is lost on the next reload and from every later prompt rebuilt from
 * history, so the next send saves these first (in order — the daemon appends
 * by arrival) before its own turn.
 */
export function unsavedMessagesToBackfill(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.filter((message) => message.saveFailed === true);
}

/**
 * Save `unsaved` one at a time, in order. Stops at the first failure so a
 * later message never lands ahead of an earlier one; returns the ids that
 * were saved and the ids still unsaved.
 */
export async function backfillUnsavedMessages(
  unsaved: readonly ChatMessage[],
  save: (message: ChatMessage) => Promise<SaveMessageOutcome>,
): Promise<{ saved: string[]; unsaved: string[] }> {
  const saved: string[] = [];
  for (let index = 0; index < unsaved.length; index += 1) {
    const message = unsaved[index]!;
    const outcome = await save({ ...message, saveFailed: undefined });
    if (!outcome.ok) return { saved, unsaved: unsaved.slice(index).map((m) => m.id) };
    saved.push(message.id);
  }
  return { saved, unsaved: [] };
}

/**
 * The project's GitLab repository was just created and GitLab does not list
 * the viewer on it yet (`/collab/status` `repository_preparing`). Sends are
 * held in the conversation queue — not refused, not lost — until it is ready.
 */
export function projectIsPreparing(readOnlyReason: CollabReadOnlyReason | null | undefined): boolean {
  return readOnlyReason === 'repository_preparing';
}
