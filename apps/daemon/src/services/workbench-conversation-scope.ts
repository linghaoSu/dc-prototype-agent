export function isWorkbenchRequirementConversation(id: unknown): id is string {
  return typeof id === 'string' && /^workbench-[a-f0-9]{40}$/u.test(id);
}

export function mayReadWorkbenchConversation(
  conversation: { id: string; owner?: { userId: string } | null },
  requesterId: string | null,
): boolean {
  return !isWorkbenchRequirementConversation(conversation.id) || (conversation.owner?.userId ?? null) === requesterId;
}
