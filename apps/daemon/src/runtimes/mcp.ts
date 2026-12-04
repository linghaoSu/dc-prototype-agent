import type { RuntimeAgentDef } from './types.js';

type McpOptions = {
  enabled?: boolean;
  command?: string;
  argsPrefix?: string[];
};

/**
 * Live-artifacts MCP servers to hand an agent at launch. Only ACP agents
 * (`mcpDiscovery: 'mature-acp'`) took them through their launch descriptor;
 * none of the shipped agents (Codex, Claude, Cursor) is one, so this is empty.
 * Kept so the spawn pipeline has one place to add a transport later.
 */
export function buildLiveArtifactsMcpServersForAgent(
  _def: RuntimeAgentDef,
  _options: McpOptions = {},
): Array<{ name: string; command: string; args: string[]; env: unknown }> {
  return [];
}
