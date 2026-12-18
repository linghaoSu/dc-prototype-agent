/**
 * "Can this user run an agent?" — the integration state of the three shipped
 * agents for the requesting user (docs/next/agent-access.md, step 3).
 *
 * `GET /api/agents/access` answers it for the web app's dismissible
 * "前往集成" banner and for `od agent access --json`. Starting a run when no
 * agent is usable fails with HTTP 424 `AGENT_NOT_CONNECTED`; read-only
 * endpoints keep working.
 *
 * Value-free: agent ids, connection kinds and reason codes only.
 */

import type { CredentialRouteDeniedReason } from './credentials.js';

export const AGENT_ACCESS_PATH = '/api/agents/access';

/** The fixed agent list, in display order. */
export const ACCESS_AGENT_IDS = ['codex', 'claude', 'cursor-agent', 'antigravity'] as const;
export type AccessAgentId = (typeof ACCESS_AGENT_IDS)[number];

export type AgentAccessState = 'not_connected' | 'connected' | 'login_expired';

/**
 * How the agent is connected for this user:
 * - `api_key`: an API key (hub secret or a `native-api-key` credential);
 * - `login`: a stored login file (uploaded or from interactive login);
 * - `provider`: a Copilot subscription or custom gateway credential (Codex/Claude only);
 * - `shared`: a credential someone else bound at system scope;
 * - `local`: single-user daemon, the agent CLI is signed in on this machine.
 */
export type AgentAccessVia = 'api_key' | 'login' | 'provider' | 'shared' | 'local';

export interface AgentAccessEntry {
  agent: AccessAgentId;
  /** Display name ("Codex", "Claude Code", "Cursor"). */
  name: string;
  state: AgentAccessState;
  /** Every way it is connected; empty when `not_connected`. */
  via: AgentAccessVia[];
  /** Set when `state === 'login_expired'`: what the CLI said about the stored login. */
  loginProblem?: 'LOGIN_EXPIRED' | 'LOGIN_INVALID';
  /**
   * Set when the credential route refused this agent for the project (P1): a
   * refused layer never falls through to personal keys, and under `enforce`
   * no binding means no credential. The run start is then left to the route,
   * which fails it as `BLOCKED_CREDENTIAL_SCOPE:<reason>`; `hintKey` is the
   * i18n key that tells the user how to fix it.
   */
  routeRefusal?: { reason: CredentialRouteDeniedReason; hintKey: string };
  /** Whether this agent can be signed in interactively (`od auth agent-login`). */
  interactiveLogin: boolean;
}

export interface AgentAccessResponse {
  agents: AgentAccessEntry[];
  /** True when at least one agent is `connected`. */
  usable: boolean;
  /**
   * False when the answer could not be read in full (the hub did not answer);
   * the entries then reflect what was known. A client should not show the
   * integration banner on a partial `usable: false`.
   */
  complete: boolean;
}

/** `details` of the 424 `AGENT_NOT_CONNECTED` run refusal. */
export interface AgentNotConnectedDetails {
  /** The agent the run asked for, when it named one. */
  agent: string | null;
  /** Where the client sends the user to integrate an agent (web route). */
  integratePath: string;
  agents: AgentAccessEntry[];
}

/** Web route of the integration page the banner links to. */
export const AGENT_INTEGRATE_PATH = '/settings/agents';
