export interface RunContextSelection {
  skillIds?: string[];
  pluginIds?: string[];
  workspaceItems?: WorkspaceContextItem[];
  /**
   * 引用: conversations quoted into this turn, kept on the user message so
   * the turn shows what it quoted and a retry / resend carries the same
   * references. The daemon resolves them like `ChatRequest.conversationReferences`.
   */
  conversationReferences?: ConversationReferenceLabel[];
}

/** One quoted conversation (or message) as the turn remembers it. */
export interface ConversationReferenceLabel {
  conversationId: string;
  messageId?: string;
  /** Display only; the daemon never trusts it. */
  title?: string | null;
  ownerName?: string | null;
}

export type WorkspaceContextKind =
  | 'design-files'
  | 'design-system'
  | 'project'
  | 'local-code'
  | 'file'
  | 'folder'
  | 'project'
  | 'local-code'
  | 'browser'
  | 'terminal'
  | 'side-chat'
  | 'live-artifact';

export interface WorkspaceContextItem {
  id: string;
  kind: WorkspaceContextKind;
  label: string;
  tabId?: string;
  path?: string;
  absolutePath?: string;
  url?: string;
  title?: string;
}

export interface ProjectContextPluginRef {
  id: string;
  title: string;
  description?: string;
}

