import { z } from 'zod';

export const USAGE_PATH = '/api/usage';

/** Reported counters and operator estimates are separate accounting facts. */
export interface UsageAmount {
  value: number | null;
  unit: 'tokens' | 'USD';
  availability: 'known' | 'partial' | 'unknown';
  source: 'provider_reported' | 'agent_reported' | 'operator_quote' | 'unknown';
  confidence: 'reported' | 'estimated' | 'unknown';
}
export interface UsageTokens {
  input: UsageAmount;
  output: UsageAmount;
  total: UsageAmount;
  cacheRead: UsageAmount;
  cacheWrite: UsageAmount;
  /** Reasoning tokens a provider reports separately (already part of output where it bills them so). */
  reasoning: UsageAmount;
}

export const UsageBudgetUpdateSchema = z.object({
  monthlyLimitUsd: z.number().finite().nonnegative().nullable(),
}).strict();
export const UsagePriceQuoteInputSchema = z.object({
  agentId: z.string().trim().min(1).max(120),
  model: z.string().trim().min(1).max(240),
  sourceLabel: z.string().trim().min(1).max(240),
  inputUsdPerMillion: z.number().finite().nonnegative(),
  outputUsdPerMillion: z.number().finite().nonnegative(),
  cacheReadUsdPerMillion: z.number().finite().nonnegative().nullable(),
  cacheWriteUsdPerMillion: z.number().finite().nonnegative().nullable(),
}).strict();
export type UsagePriceQuoteInput = z.infer<typeof UsagePriceQuoteInputSchema>;
export interface UsagePriceQuote extends UsagePriceQuoteInput {
  currency: 'USD';
  source: 'operator';
  recordedAt: number;
}
export interface UsageAttempt {
  runId: string;
  attempt: number;
  actorUserId: string | null;
  projectId: string | null;
  workspaceId: string | null;
  agentId: string | null;
  model: string | null;
  startedAt: number;
  endedAt: number | null;
  status: 'active' | 'settled' | 'interrupted';
  tokens: UsageTokens;
  cost: UsageAmount;
  estimatedCost: UsageAmount;
  priceQuote: UsagePriceQuote | null;
  limitations: string[];
  /** P4: the routed credential id, `personal` for the actor's own keys; null before settlement. */
  credentialId?: string | null;
  providerKind?: string | null;
  usageSource?: UsageSource;
  requestCount?: number | null;
  endStatus?: string | null;
}
export interface UsageBudget {
  enforcement: 'advisory';
  monthlyLimitUsd: number | null;
  periodStart: number;
  periodEnd: number;
  /** Null means the known-cost subtotal cannot be represented safely. */
  knownSpendUsd: number | null;
  unknownCostAttempts: number;
  status: 'not_configured' | 'within' | 'exceeded' | 'unknown';
}
export interface UsageResponse {
  scope: 'personal' | 'project';
  periodStart: number;
  periodEnd: number;
  attempts: UsageAttempt[];
  totals: { tokens: UsageTokens; cost: UsageAmount; estimatedCost: UsageAmount };
  budget: UsageBudget | null;
  prices: UsagePriceQuote[];
}

// ---------------------------------------------------------------------------
// P4 — usage attribution. One settled attempt row per physical Run attempt is
// the only fact; summaries group those rows by credential / user / project /
// workspace / agent and bucket them by UTC day or hour.
// ---------------------------------------------------------------------------

export const USAGE_SUMMARY_PATH = `${USAGE_PATH}/summary`;
export const USAGE_RUNS_PATH = `${USAGE_PATH}/runs`;
/** Credential id recorded when a Run used the actor's own keys (no routed credential). */
export const USAGE_PERSONAL_CREDENTIAL_ID = 'personal';
export const USAGE_GROUPS = ['credential', 'user', 'project', 'workspace', 'agent'] as const;
export type UsageGroup = (typeof USAGE_GROUPS)[number];
export const USAGE_BUCKETS = ['day', 'hour'] as const;
export type UsageBucket = (typeof USAGE_BUCKETS)[number];
/**
 * Where an attempt's token counters came from, in priority order: the agent
 * stream's own usage events, then the Copilot proxy's per-response `usage`
 * fields, else nothing.
 */
export type UsageSource = 'agent_stream' | 'provider_proxy' | 'unknown';
/**
 * `mine` = the caller's own Runs; `project` / `workspace` = every member's Runs
 * inside one project or workspace the caller belongs to; `all` = every Run on
 * the daemon (`OD_ADMIN_USERS`, or the machine owner of a single-user daemon).
 */
export type UsageSummaryScope = 'mine' | 'project' | 'workspace' | 'all';

/** Plain counters. Unknown token counts are excluded from sums and counted in `unknownAttempts`. */
export interface UsageCounts {
  runs: number;
  attempts: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  /** Settled attempts whose source is `unknown` (no token evidence at all). */
  unknownAttempts: number;
}
export interface UsageSeriesPoint extends UsageCounts {
  /** UTC bucket start, epoch ms. */
  bucketStart: number;
}
export interface UsageSummaryGroupRow {
  /** Group value; null = not recorded (e.g. a Run outside any project). */
  key: string | null;
  totals: UsageCounts;
  series: UsageSeriesPoint[];
}
export interface UsageSummaryResponse {
  group: UsageGroup;
  bucket: UsageBucket;
  scope: UsageSummaryScope;
  from: number;
  to: number;
  totals: UsageCounts;
  /** Every bucket in [from, to), zero-filled. */
  series: UsageSeriesPoint[];
  /** Sorted by total tokens, descending. */
  groups: UsageSummaryGroupRow[];
  /** Whether this caller may ask for `scope=all` (an administrator, or a single-user daemon's owner). */
  canReadAll: boolean;
}

export interface UsageRunRecord {
  runId: string;
  attempt: number;
  actorUserId: string | null;
  projectId: string | null;
  workspaceId: string | null;
  agentId: string | null;
  credentialId: string | null;
  providerKind: string | null;
  model: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  /** Run terminal status (`succeeded` / `failed` / `canceled` / `interrupted`); null while active. */
  endStatus: string | null;
  source: UsageSource;
  requests: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
}
export interface UsageRunsResponse {
  scope: UsageSummaryScope;
  from: number;
  to: number;
  items: UsageRunRecord[];
  /** Opaque; pass back as `cursor` for the next (older) page. */
  nextCursor: string | null;
}

/**
 * A usage time bound: epoch ms, an ISO-8601 instant, or a relative lookback
 * (`30m`, `24h`, `7d`) measured back from `now`. Returns null when unreadable.
 */
export function parseUsageTimeBound(value: string, now: number): number | null {
  const trimmed = value.trim();
  const relative = /^(\d{1,6})([mhd])$/.exec(trimmed);
  if (relative) {
    const unit = relative[2] === 'm' ? 60_000 : relative[2] === 'h' ? 3_600_000 : 86_400_000;
    return now - Number(relative[1]) * unit;
  }
  if (/^\d{1,16}$/.test(trimmed)) return Number(trimmed);
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

const usageFilterId = z.string().trim().min(1).max(200);
export const UsageSummaryQuerySchema = z.object({
  group: z.enum(USAGE_GROUPS).default('credential'),
  bucket: z.enum(USAGE_BUCKETS).default('day'),
  from: z.string().max(64).optional(),
  to: z.string().max(64).optional(),
  scope: z.enum(['mine', 'all']).optional(),
  projectId: usageFilterId.optional(),
  workspaceId: usageFilterId.optional(),
}).strict();
export type UsageSummaryQuery = z.infer<typeof UsageSummaryQuerySchema>;
export const UsageRunsQuerySchema = z.object({
  from: z.string().max(64).optional(),
  to: z.string().max(64).optional(),
  scope: z.enum(['mine', 'all']).optional(),
  projectId: usageFilterId.optional(),
  workspaceId: usageFilterId.optional(),
  credentialId: usageFilterId.optional(),
  agent: usageFilterId.optional(),
  userId: usageFilterId.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
}).strict();
export type UsageRunsQuery = z.infer<typeof UsageRunsQuerySchema>;
/** Longest window a summary may span, per bucket, so a series stays drawable. */
export const USAGE_MAX_BUCKETS = 24 * 93;

/**
 * P4 workspace daily token budget (UTC day). Enforced: a Run in a workspace
 * whose settled attempts already reached the limit is refused before it
 * starts with `USAGE_BUDGET_EXCEEDED`. Only an `OD_ADMIN_USERS` administrator
 * (or a single-user daemon's owner) sets it; members read it.
 */
export const usageWorkspaceBudgetPath = (workspaceId: string) => `${USAGE_PATH}/workspaces/${encodeURIComponent(workspaceId)}/budget`;
export const UsageWorkspaceBudgetUpdateSchema = z.object({
  dailyTokenLimit: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
}).strict();
export interface UsageWorkspaceBudget {
  workspaceId: string;
  enforcement: 'enforced';
  dailyTokenLimit: number | null;
  /** Total tokens of the workspace's attempts started in the current UTC day. */
  usedTokens: number;
  periodStart: number;
  periodEnd: number;
  status: 'not_configured' | 'within' | 'exceeded';
  canEdit: boolean;
  /**
   * Whom a member asks to raise the budget: the daemon's `OD_ADMIN_CONTACT`
   * (free text such as a chat channel or an email), or null when unset.
   */
  adminContact: string | null;
}
