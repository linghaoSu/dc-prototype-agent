// F13e §6.1 — pure visibility for the "View this version" chip on an
// assistant message. The component only draws what this decides.

export interface RunVersionChipInput {
  role: 'user' | 'assistant' | string;
  historyVersionId?: string | null;
  runStatus?: string | null;
  /** The version currently pinned in the viewer, if any. */
  viewingVersionId?: string | null;
  historyAvailable: boolean;
}

export type RunVersionChipState =
  | { visible: false }
  | { visible: true; versionId: string; active: boolean };

export function runVersionChipState(input: RunVersionChipInput): RunVersionChipState {
  if (input.role !== 'assistant') return { visible: false };
  if (!input.historyAvailable) return { visible: false };
  const id = input.historyVersionId;
  if (typeof id !== 'string' || !/^[0-9a-f]{40}$/u.test(id)) return { visible: false };
  if (input.runStatus && input.runStatus !== 'succeeded') return { visible: false };
  return { visible: true, versionId: id, active: input.viewingVersionId === id };
}
