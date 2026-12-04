import { z } from 'zod';

import type { CredentialSummary } from './credentials.js';

/**
 * Provider runtime (P2): GitHub Copilot and custom OpenAI/Anthropic-compatible
 * gateways that drive the Codex and Claude Code CLIs.
 *
 * The `ProviderRuntime` interface below is the frozen P1 ⇄ P2 seam: P1 owns the
 * credential entity, scope bindings and routing; when a run resolves to a
 * `copilot` or `custom` credential it calls `prepare` and merges the returned
 * env/files into the child, then calls `release()` when the run ends. See
 * `specs/current/provider-runtime.md`.
 */

export type ProviderKind = 'native' | 'copilot' | 'custom';

export interface ProviderRuntimeHandle {
  /**
   * Env to merge into the agent child. Values may contain the literal
   * `PROVIDER_AGENT_HOME_PLACEHOLDER`, which the caller replaces with the
   * in-child path of the agent's config home (CODEX_HOME / CLAUDE_CONFIG_DIR)
   * after writing `files` there.
   */
  env: Record<string, string>;
  /** POSIX paths relative to the agent's config home; never absolute, never `..`. */
  files?: Array<{ path: string; content: string; mode?: number }>;
  /** Revokes this run's one-time proxy token. Idempotent. */
  release(): Promise<void>;
}

export interface ProviderRuntime {
  /** 为一次 Run 准备 provider 侧的 env/文件（Copilot 代理 URL + 一次性 token、模型映射 env、自定义网关 base/key）。 */
  prepare(input: { runId: string; agent: 'codex' | 'claude'; credential: { id: string; kind: ProviderKind; secretRef: string }; modelMapping?: Record<string, string> }): Promise<ProviderRuntimeHandle>;
  /** 验证凭证：Copilot 做令牌交换 + 模型目录；custom 读取模型目录；返回可用模型。 */
  verify(credential: { id: string; kind: ProviderKind; secretRef: string }): Promise<{ ok: boolean; models?: string[]; error?: string }>;
}

/** Marker inside `ProviderRuntimeHandle.env` values; see the field doc. */
export const PROVIDER_AGENT_HOME_PLACEHOLDER = '{{OD_AGENT_HOME}}';

export type ProviderAgent = 'codex' | 'claude';
export const PROVIDER_AGENTS: readonly ProviderAgent[] = ['codex', 'claude'];

// ---------------------------------------------------------------- Copilot

export const PROVIDERS_PATH = '/api/providers';
export const COPILOT_DEVICE_START_PATH = '/api/providers/copilot/device/start';
export const COPILOT_DEVICE_POLL_PATH = '/api/providers/copilot/device/poll';
export const CUSTOM_PROVIDER_TEST_PATH = '/api/providers/custom/test';
export const CUSTOM_PROVIDER_SAVE_PATH = '/api/providers/custom';
export const providerModelsPath = (credentialId: string): string =>
  `/api/providers/${encodeURIComponent(credentialId)}/models`;
export const providerModelMappingPath = (bindingId: string): string =>
  `/api/providers/bindings/${encodeURIComponent(bindingId)}/model-mapping`;

/**
 * Start of the GitHub device flow. The GitHub `device_code` never leaves the
 * daemon: the caller polls with the opaque `flowId`.
 */
export interface CopilotDeviceStartResponse {
  flowId: string;
  userCode: string;
  verificationUri: string;
  /** Seconds until GitHub expires the user code. */
  expiresIn: number;
  /** Minimum seconds between polls (grows after a `slow_down`). */
  interval: number;
}

export const CopilotDevicePollRequestSchema = z.object({
  flowId: z.string().trim().min(1).max(128),
  /** Name of the credential created on success (default: `GitHub Copilot (<login>)`). */
  name: z.string().trim().min(1).max(80).optional(),
}).strict();
export type CopilotDevicePollRequest = z.infer<typeof CopilotDevicePollRequestSchema>;

export type CopilotDevicePollResponse =
  | { status: 'pending'; interval: number }
  | {
    status: 'authorized';
    /** The `kind: 'copilot'` credential created for the caller (P1 entity; bind it to use it). */
    credentialId: string;
    credential: CredentialSummary;
    login: string | null;
    /** sha256(token) prefix, for change detection only. */
    fingerprint: string;
  }
  | { status: 'expired' }
  | { status: 'denied' };

/** Account facts reported by `copilot_internal/v2/token`. */
export interface CopilotAccountInfo {
  login: string | null;
  sku: string | null;
  /** Inference base the account must use (`endpoints.api`), e.g. an enterprise host. */
  apiBase: string;
  /** `true` when the seat is billed per token rather than per premium request. */
  tokenBasedBilling: boolean | null;
  chatEnabled: boolean | null;
}

export interface ProviderCatalogModel {
  id: string;
  name: string | null;
  vendor: string | null;
  /** Copilot: upstream paths this model serves, e.g. `/chat/completions`, `/responses`, `/v1/messages`. */
  supportedEndpoints: string[];
  preview: boolean;
  /** Copilot premium-request multiplier when reported. */
  billingMultiplier: number | null;
}

export interface ProviderModelCatalog {
  kind: Exclude<ProviderKind, 'native'>;
  models: ProviderCatalogModel[];
  fetchedAt: string;
  /** Copilot only. */
  account?: CopilotAccountInfo;
}

// ---------------------------------------------------------------- Model mapping

/** Codex has one slot; Claude has the main model plus the three family slots (ci-agent parity). */
export const PROVIDER_MODEL_SLOTS = {
  codex: ['model'],
  claude: ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL'],
} as const satisfies Record<ProviderAgent, readonly string[]>;
export type CodexModelSlot = (typeof PROVIDER_MODEL_SLOTS.codex)[number];
export type ClaudeModelSlot = (typeof PROVIDER_MODEL_SLOTS.claude)[number];

const modelId = z.string().trim().min(1).max(128).regex(/^[^\s"'\\]+$/u, 'model id must not contain whitespace or quotes');

export const CodexModelMappingSchema = z.object({ model: modelId }).strict();
export const ClaudeModelMappingSchema = z.object({
  ANTHROPIC_MODEL: modelId,
  ANTHROPIC_DEFAULT_HAIKU_MODEL: modelId.optional(),
  ANTHROPIC_DEFAULT_SONNET_MODEL: modelId.optional(),
  ANTHROPIC_DEFAULT_OPUS_MODEL: modelId.optional(),
}).strict();

/**
 * Mapping lives on a Runner binding (P1 `credential_bindings.modelMapping`);
 * `PUT /api/providers/bindings/:bindingId/model-mapping` takes `{ mapping }`
 * (a `runner`, when sent, must equal the binding's).
 */
export const ProviderModelMappingSchema = z.discriminatedUnion('runner', [
  z.object({ runner: z.literal('codex'), mapping: CodexModelMappingSchema }).strict(),
  z.object({ runner: z.literal('claude'), mapping: ClaudeModelMappingSchema }).strict(),
]);
export type ProviderModelMappingInput = z.infer<typeof ProviderModelMappingSchema>;

export interface ProviderModelMappingResponse {
  bindingId: string;
  runner: ProviderAgent;
  /** Stored overrides; `null` when nothing is stored yet. */
  mapping: Record<string, string> | null;
  /** What a launch would inject: stored values over the suggestions. */
  effective: Record<string, string>;
  /** Built-in suggestion per slot. */
  suggested: Record<string, string>;
  updatedAt: number | null;
  /** The bound credential (P1). */
  credentialId?: string;
  /** Whether the caller may change this mapping (the binding's creator or an admin). */
  canEdit?: boolean;
}

// ---------------------------------------------------------------- Custom provider

export const CUSTOM_PROVIDER_METHODS = ['openai-responses', 'openai-chat', 'anthropic-messages'] as const;
export type CustomProviderMethod = (typeof CUSTOM_PROVIDER_METHODS)[number];

/** Which runner may use a method (Codex has removed `wire_api = "chat"`). */
export const CUSTOM_PROVIDER_RUNNERS: Record<CustomProviderMethod, readonly ProviderAgent[]> = {
  'openai-responses': ['codex'],
  'openai-chat': [],
  'anthropic-messages': ['claude'],
};

/** `endpoint` includes the version path (`https://gw.example/v1`). `apiKey` is write-only. */
export const CustomProviderInputSchema = z.object({
  method: z.enum(CUSTOM_PROVIDER_METHODS),
  endpoint: z.string().trim().min(1).max(2048),
  apiKey: z.string().trim().min(1).max(8192).regex(/^[^\s"']+$/u, 'API key must not contain whitespace or quotes'),
}).strict();
export type CustomProviderInput = z.infer<typeof CustomProviderInputSchema>;

/** Read view of a stored custom provider: never carries the key. */
export interface CustomProviderView {
  method: CustomProviderMethod;
  endpoint: string;
  hasApiKey: true;
}

export interface CustomProviderTestResponse {
  ok: boolean;
  endpoint: string;
  method: CustomProviderMethod;
  models: ProviderCatalogModel[];
  error: string | null;
}

/** `POST /api/providers/custom`: tests, then creates a `kind: 'custom-provider'` credential. */
export const CustomProviderSaveRequestSchema = CustomProviderInputSchema.extend({
  name: z.string().trim().min(1).max(80).optional(),
}).strict();
export type CustomProviderSaveRequest = z.infer<typeof CustomProviderSaveRequestSchema>;

export interface CustomProviderSaveResponse extends CustomProviderTestResponse {
  credentialId: string;
  credential: CredentialSummary;
}
