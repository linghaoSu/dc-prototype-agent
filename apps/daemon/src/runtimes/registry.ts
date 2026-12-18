import { antigravityAgentDef } from './defs/antigravity.js';
import { claudeAgentDef } from './defs/claude.js';
import { codexAgentDef } from './defs/codex.js';
import { cursorAgentDef } from './defs/cursor-agent.js';
import type { RuntimeAgentDef } from './types.js';

/**
 * The agents this build ships: a fixed list (docs/next/agent-access.md).
 * There is no way to add another one at runtime — each user connects one of
 * these with their own credential, login or gateway instead.
 */
export const SHIPPED_AGENT_DEFS: RuntimeAgentDef[] = [
  claudeAgentDef,
  codexAgentDef,
  cursorAgentDef,
  antigravityAgentDef,
];

export const AGENT_DEFS: RuntimeAgentDef[] = SHIPPED_AGENT_DEFS;

/** The fixed agent ids, in display order. */
export const SHIPPED_AGENT_IDS = ['codex', 'claude', 'cursor-agent', 'antigravity'] as const;
export type ShippedAgentId = (typeof SHIPPED_AGENT_IDS)[number];

export function getAgentDef(id: string): RuntimeAgentDef | null {
  return AGENT_DEFS.find((a) => a.id === id) || null;
}
