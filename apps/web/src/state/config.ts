import { isCredentialEnvName, type AppConfigPrefs, type AppConfigReadPrefs } from '@open-design/contracts';
import { MEDIA_PROVIDERS } from '../media/models';
import { isOpenAICompatible } from '../providers/openai-compatible';
import type {
  ApiProtocol,
  ApiProtocolConfig,
  AppConfig,
  MediaProviderCredentials,
  NotificationsConfig,
  PetConfig,
} from '../types';
import { resolveFixedOriginBaseUrl } from './apiProtocols';
import {
  DEFAULT_ACCENT_COLOR,
  FORCED_APP_THEME,
  normalizeAccentColor,
  resolveAppTheme,
} from './appearance';
import {
  DEFAULT_FAILURE_SOUND_ID,
  DEFAULT_SUCCESS_SOUND_ID,
} from '../utils/notifications';
import { randomUUID } from '../utils/uuid';

const STORAGE_KEY = 'open-design:config';
const CONFIG_MIGRATION_VERSION = 3;
// Accent values that were the SHIPPED DEFAULT in an earlier build and were
// persisted verbatim into every install's config. None of them is offered in
// ACCENT_SWATCHES anymore, so a config still carrying one is a leftover
// default rather than a deliberate choice — the migration resets it to the
// current default. (v2 covered the green era; v3 adds the older brick one,
// which kept long-lived installs off the #5517 accent.) Keep this list in
// sync with the pre-hydration script in app/layout.tsx.
const LEGACY_DEFAULT_ACCENT_COLORS = ['#87ea5c', '#c96442'];
const RETIRED_SECURE_BYOK_KEYS = [
  'byokProfileId',
  'byokCredentialConfigured',
  'byokCredentialTail',
] as const;
// The third-party connector stack (Composio connectors, Orbit digests) was
// removed. Older builds stored its settings in localStorage; drop them on read
// and on write so a stale `composio` draft key never lingers in the browser.
const RETIRED_CONNECTOR_KEYS = ['composio', 'orbit'] as const;

// Hatched out of the box, but tucked away — the user has to go through
// either the entry-view "adopt a pet" callout or Settings → Pets to
// summon them. Keeps the workspace quiet for first-run users.
// Completion feedback is useful precisely when a task finishes out of focus,
// so new installs opt in by default. Explicit saved opt-outs still win through
// normalizeNotifications' field merge below.
export const DEFAULT_NOTIFICATIONS: NotificationsConfig = {
  soundEnabled: true,
  successSoundId: DEFAULT_SUCCESS_SOUND_ID,
  failureSoundId: DEFAULT_FAILURE_SOUND_ID,
  desktopEnabled: true,
};

export const DEFAULT_PET: PetConfig = {
  adopted: false,
  enabled: false,
  petId: 'mochi',
  custom: {
    name: 'Buddy',
    glyph: '🦄',
    accent: '#353535',
    greeting: 'Hi! I am here whenever you need me.',
  },
};

export const DEFAULT_CONFIG: AppConfig = {
  mode: 'daemon',
  apiKey: '',
  baseUrl: 'https://api.anthropic.com',
  model: 'claude-sonnet-4-5',
  // New configs should be explicit. loadConfig() still detects parsed legacy
  // saved configs that did not have this field and migrates those from their
  // saved baseUrl/model before applying the current migration version.
  apiProtocol: 'anthropic',
  apiVersion: '',
  apiProtocolConfigs: {},
  configMigrationVersion: CONFIG_MIGRATION_VERSION,
  apiProviderBaseUrl: 'https://api.anthropic.com',
  agentId: null,
  skillId: null,
  designSystemId: null,
  onboardingCompleted: false,
  theme: FORCED_APP_THEME,
  accentColor: DEFAULT_ACCENT_COLOR,
  mediaProviders: {},
  agentModels: {},
  agentCliEnv: {},
  agentCliEnvIntent: {},
  pet: DEFAULT_PET,
  notifications: DEFAULT_NOTIFICATIONS,
  projectLocations: [],
  defaultProjectLocationId: 'default',
  // Telemetry defaults to ON so fresh-install users emit onboarding /
  // ui_click events from the first frame. The disclosure modal still
  // appears after `onboardingCompleted` flips, and Settings → Privacy
  // remains the one-click opt-out. Without these defaults the gate at
  // `daemon/src/analytics.ts` (`if (telemetry?.metrics !== true) return`)
  // dropped every event fired during onboarding because no consent
  // existed yet — observed live on the prerelease.10 QA run, which left
  // zero `page_view pn=onboarding` rows on PostHog despite the user
  // completing the flow.
  telemetry: { metrics: true, content: true },
};

/** Well-known providers with pre-filled base URLs. */
export interface KnownProvider {
  label: string;
  protocol: ApiProtocol;
  baseUrl: string;
  /** Ranked provider-owned preferences, matched against the live account catalogue. */
  preferredModels: string[];
  /** Model ids that OpenDesign previously preselected but the provider retired. */
  retiredModels?: string[];
  /** Optional provider-specific key console link shown in Settings. */
  apiKeyConsoleLink?: { host: string; url: string };
  /** Some local/self-hosted endpoints do not require bearer credentials. */
  requiresApiKey?: boolean;
}

// Some providers appear more than once because they expose both
// Anthropic-compatible (/v1/messages) and OpenAI-compatible
// (/v1/chat/completions) gateways. Keep those entries separate so the Settings
// UI can scope quick-fill presets and model suggestions to the selected
// protocol.
//
// Preferred model lists are hand-curated from provider docs/current public
// presets and are reconciled with the live account catalogue before automatic
// selection. They are not a replacement for provider model discovery.
export const KNOWN_PROVIDERS: KnownProvider[] = [
  {
    label: 'Anthropic (Claude)',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    preferredModels: ['claude-sonnet-4-5', 'claude-opus-4-5', 'claude-haiku-4-5'],
  },
  {
    label: 'DeepSeek — Anthropic',
    protocol: 'anthropic',
    baseUrl: 'https://api.deepseek.com/anthropic',
    preferredModels: [
      'deepseek-v4-flash',
      'deepseek-v4-pro',
    ],
    retiredModels: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    label: 'MiniMax — Anthropic',
    protocol: 'anthropic',
    baseUrl: 'https://api.minimax.io/anthropic',
    preferredModels: [
      'MiniMax-M2.7-highspeed',
      'MiniMax-M2.7',
      'MiniMax-M2.5-highspeed',
      'MiniMax-M2.5',
      'MiniMax-M2.1-highspeed',
      'MiniMax-M2.1',
      'MiniMax-M2',
    ],
  },
  {
    label: 'MiniMax — Anthropic (CN)',
    protocol: 'anthropic',
    baseUrl: 'https://api.minimaxi.com/anthropic',
    preferredModels: [
      'MiniMax-M2.7-highspeed',
      'MiniMax-M2.7',
      'MiniMax-M2.5-highspeed',
      'MiniMax-M2.5',
      'MiniMax-M2.1-highspeed',
      'MiniMax-M2.1',
      'MiniMax-M2',
    ],
  },
  {
    label: 'OpenAI',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    preferredModels: ['gpt-4o', 'gpt-4o-mini', 'o3', 'o4-mini'],
  },
  {
    label: 'Atlas Cloud',
    protocol: 'openai',
    baseUrl: 'https://api.atlascloud.ai/v1',
    preferredModels: [
      'qwen/qwen3.5-flash',
      'qwen/qwen3.5-plus',
      'qwen/qwen3.7-plus',
      'deepseek-ai/deepseek-v4-flash',
      'deepseek-ai/deepseek-v4-pro',
      'google/gemini-3.5-flash',
    ],
    apiKeyConsoleLink: {
      host: 'atlascloud.ai',
      url: 'https://atlascloud.ai/?utm_source=open_design&utm_medium=provider_preset&utm_campaign=atlascloud_byok',
    },
  },
  {
    label: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    preferredModels: [
      'anthropic/claude-sonnet-4.6',
      'anthropic/claude-sonnet-4.5',
      'google/gemini-2.5-flash',
      'google/gemini-2.5-pro',
      'openai/gpt-4o',
      'openai/o3-mini',
      'deepseek/deepseek-chat',
      'deepseek/deepseek-r1',
    ],
    retiredModels: [
      'anthropic/claude-3.7-sonnet',
      'anthropic/claude-3.5-sonnet',
    ],
  },
  {
    label: 'Azure OpenAI',
    protocol: 'azure',
    baseUrl: '',
    preferredModels: [],
  },
  {
    label: 'Google Gemini',
    protocol: 'google',
    baseUrl: 'https://generativelanguage.googleapis.com',
    preferredModels: [
      'gemini-3.5-flash',
      'gemini-3.1-pro-preview',
      'gemini-3-flash-preview',
      'gemini-3.1-flash-lite',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
    ],
  },
  {
    label: 'SiliconFlow (CN)',
    protocol: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    preferredModels: [
      'deepseek-ai/DeepSeek-V3.1',
      'deepseek-ai/DeepSeek-R1',
      'Qwen/Qwen3-Coder-480B-A35B-Instruct',
    ],
  },
  {
    label: 'SiliconFlow (Global)',
    protocol: 'openai',
    baseUrl: 'https://api.siliconflow.com/v1',
    preferredModels: [
      'deepseek-ai/DeepSeek-V3.1',
      'deepseek-ai/DeepSeek-R1',
      'Qwen/Qwen3-Coder-480B-A35B-Instruct',
    ],
  },
  {
    label: 'PPIO',
    protocol: 'openai',
    baseUrl: 'https://api.ppinfra.com/v3/openai',
    preferredModels: ['deepseek/deepseek-v3.1', 'deepseek/deepseek-r1'],
  },
  {
    label: 'Novita AI',
    protocol: 'openai',
    baseUrl: 'https://api.novita.ai/openai',
    preferredModels: [
      'deepseek/deepseek-v4-pro',
      'minimax/minimax-m3',
      'qwen/qwen3.8-max',
      'zai-org/glm-5.2',
      'moonshotai/kimi-k3',
      'openai/gpt-oss-120b',
    ],
    apiKeyConsoleLink: {
      host: 'novita.ai',
      url: 'https://novita.ai/settings/key-management?utm_source=open_design&utm_medium=provider_preset&utm_campaign=novita_byok',
    },
  },
  {
    label: 'NVIDIA',
    protocol: 'openai',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    preferredModels: [
      'openai/gpt-oss-120b',
      'meta/llama-3.1-405b-instruct',
      'nvidia/llama-3.1-nemotron-70b-instruct',
    ],
  },
  {
    label: 'StepFun',
    protocol: 'openai',
    baseUrl: 'https://api.stepfun.ai/v1',
    preferredModels: ['step-2-mini', 'step-1-8k', 'step-1-32k'],
  },
  {
    label: 'DeepSeek — OpenAI',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com',
    preferredModels: [
      'deepseek-v4-flash',
      'deepseek-v4-pro',
    ],
    retiredModels: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    label: 'Mistral AI',
    protocol: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    preferredModels: ['mistral-large-latest', 'ministral-8b-latest', 'ministral-3b-latest'],
  },
  {
    label: 'xAI',
    protocol: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    preferredModels: ['grok-4', 'grok-3', 'grok-3-mini'],
  },
  {
    label: 'Together AI',
    protocol: 'openai',
    baseUrl: 'https://api.together.xyz/v1',
    preferredModels: [
      'meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo',
      'meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo',
      'Qwen/Qwen2.5-Coder-32B-Instruct',
    ],
  },
  {
    label: 'Hugging Face',
    protocol: 'openai',
    baseUrl: 'https://router.huggingface.co/v1',
    preferredModels: [
      'openai/gpt-oss-120b',
      'Qwen/Qwen3-Coder-480B-A35B-Instruct',
      'meta-llama/Llama-3.1-8B-Instruct',
    ],
  },
  {
    label: 'Qwen',
    protocol: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    preferredModels: ['qwen-plus', 'qwen-turbo', 'qwen-max', 'qwen3-coder-plus'],
  },
  {
    label: 'Volcengine Ark',
    protocol: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    preferredModels: ['doubao-seed-1-6', 'doubao-seed-1-6-thinking', 'deepseek-v3'],
  },
  {
    label: 'Baidu Qianfan',
    protocol: 'openai',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    preferredModels: ['ernie-4.5-turbo-128k', 'ernie-4.5-8k-preview'],
  },
  {
    label: 'vLLM',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:8000/v1',
    preferredModels: ['model', 'llama3', 'qwen3'],
    requiresApiKey: false,
  },
  {
    label: 'MiniMax — OpenAI',
    protocol: 'openai',
    baseUrl: 'https://api.minimax.io/v1',
    preferredModels: [
      'MiniMax-M2.7-highspeed',
      'MiniMax-M2.7',
      'MiniMax-M2.5-highspeed',
      'MiniMax-M2.5',
      'MiniMax-M2.1-highspeed',
      'MiniMax-M2.1',
      'MiniMax-M2',
    ],
  },
  {
    label: 'MiMo (Xiaomi) — OpenAI',
    protocol: 'openai',
    baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
    preferredModels: ['mimo-v2.5-pro'],
  },
  {
    label: 'Moonshot',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    preferredModels: [
      'kimi-k2.6',
      'kimi-k2.7-code',
      'kimi-k2.7-code-highspeed',
      'kimi-k2.5',
      'moonshot-v1-8k',
      'moonshot-v1-32k',
      'moonshot-v1-128k',
    ],
    retiredModels: ['kimi-k2-0711-preview'],
  },
  {
    label: 'Zhipu',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    preferredModels: ['glm-4.6', 'glm-4-plus', 'glm-4-air'],
  },
  {
    label: 'Ollama Cloud (managed)',
    protocol: 'ollama',
    baseUrl: 'https://ollama.com',
    preferredModels: [
      'gpt-oss:120b',
      'cogito-2.1:671b',
      'deepseek-v3.1:671b',
      'deepseek-v3.2',
      'deepseek-v4-flash',
      'deepseek-v4-pro',
      'devstral-2:123b',
      'devstral-small-2:24b',
      'gemini-3-flash-preview',
      'gemma3:4b',
      'gemma3:12b',
      'gemma3:27b',
      'gemma4:31b',
      'glm-4.6',
      'glm-4.7',
      'glm-5',
      'glm-5.1',
      'glm-5.2',
      'gpt-oss:20b',
      'kimi-k2:1t',
      'kimi-k2-thinking',
      'kimi-k2.5',
      'kimi-k2.6',
      'kimi-k2.7-code',
      'minimax-m2',
      'minimax-m2.1',
      'minimax-m2.5',
      'minimax-m2.7',
      'minimax-m3',
      'ministral-3:3b',
      'ministral-3:8b',
      'ministral-3:14b',
      'mistral-large-3:675b',
      'nemotron-3-nano:30b',
      'nemotron-3-super',
      'nemotron-3-ultra',
      'qwen3-coder:480b',
      'qwen3-coder-next',
      'qwen3-next:80b',
      'qwen3-vl:235b',
      'qwen3-vl:235b-instruct',
      'qwen3.5:397b',
      'rnj-1:8b',
    ],
  },
  {
    label: 'Ollama Self-hosted (local)',
    protocol: 'ollama',
    baseUrl: 'http://localhost:11434',
    preferredModels: ['gemma3:4b', 'gemma3:12b', 'gemma3:27b', 'gpt-oss:20b'],
    requiresApiKey: false,
  },
  {
    label: 'MiMo (Xiaomi) — Anthropic',
    protocol: 'anthropic',
    baseUrl: 'https://token-plan-cn.xiaomimimo.com/anthropic',
    preferredModels: ['mimo-v2.5-pro'],
  },
  {
    label: 'SenseAudio',
    protocol: 'senseaudio',
    baseUrl: 'https://api.senseaudio.cn',
    preferredModels: [
      'senseaudio-s2',
      'senseaudio-s2-flash',
      'deepseek-v4-flash',
      'deepseek-v4-pro',
      'glm-5.1',
      'kimi-k2.6',
      'MiniMax-M2.7-highspeed',
      'MiniMax-M2.7',
    ],
  },
  {
    label: 'AIHubMix',
    protocol: 'aihubmix',
    baseUrl: 'https://aihubmix.com/v1',
    preferredModels: [
      'gpt-5.5',
      'gpt-4o',
      'gpt-4o-mini',
      'claude-opus-4-8',
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
      'gemini-2.0-flash',
      'deepseek-chat',
      'deepseek-reasoner',
    ],
  },
];

export function defaultKnownProviderModel(
  provider: Pick<KnownProvider, 'preferredModels'> | null | undefined,
): string {
  return provider?.preferredModels[0]?.trim() ?? '';
}

export interface ByokProviderPresetConfig {
  id: string;
  title: string;
  protocol: ApiProtocol;
  baseUrl: string;
  preferredModels: readonly string[];
}

const BYOK_PROVIDER_PRESET_SPECS = [
  { id: 'anthropic', title: 'Anthropic', providerLabel: 'Anthropic (Claude)' },
  { id: 'openai', title: 'OpenAI', providerLabel: 'OpenAI' },
  { id: 'atlascloud', title: 'Atlas Cloud', providerLabel: 'Atlas Cloud' },
  { id: 'google-ai-studio', title: 'Google Gemini', providerLabel: 'Google Gemini' },
  { id: 'ollama', title: 'Ollama Cloud', providerLabel: 'Ollama Cloud (managed)' },
  { id: 'azure', title: 'Azure OpenAI', providerLabel: 'Azure OpenAI' },
  { id: 'siliconflow-cn', title: 'SiliconFlow (CN)', providerLabel: 'SiliconFlow (CN)' },
  {
    id: 'siliconflow-global',
    title: 'SiliconFlow (Global)',
    providerLabel: 'SiliconFlow (Global)',
  },
  { id: 'ppio', title: 'PPIO', providerLabel: 'PPIO' },
  { id: 'novita', title: 'Novita AI', providerLabel: 'Novita AI' },
  { id: 'nvidia', title: 'NVIDIA', providerLabel: 'NVIDIA' },
  { id: 'stepfun', title: 'StepFun', providerLabel: 'StepFun' },
  { id: 'deepseek', title: 'DeepSeek', providerLabel: 'DeepSeek — OpenAI' },
  { id: 'openrouter', title: 'OpenRouter', providerLabel: 'OpenRouter' },
  { id: 'mistral', title: 'Mistral AI', providerLabel: 'Mistral AI' },
  { id: 'xai', title: 'xAI', providerLabel: 'xAI' },
  { id: 'together', title: 'Together AI', providerLabel: 'Together AI' },
  { id: 'huggingface', title: 'Hugging Face', providerLabel: 'Hugging Face' },
  { id: 'qwen', title: 'Qwen', providerLabel: 'Qwen' },
  { id: 'volcengine', title: 'Volcengine Ark', providerLabel: 'Volcengine Ark' },
  { id: 'qianfan', title: 'Baidu Qianfan', providerLabel: 'Baidu Qianfan' },
  { id: 'vllm', title: 'vLLM', providerLabel: 'vLLM' },
  { id: 'mimo', title: 'Xiaomi MiMo', providerLabel: 'MiMo (Xiaomi) — OpenAI' },
  { id: 'minimax', title: 'MiniMax', providerLabel: 'MiniMax — Anthropic (CN)' },
  { id: 'moonshot', title: 'Moonshot', providerLabel: 'Moonshot' },
  { id: 'zhipu', title: 'Zhipu AI', providerLabel: 'Zhipu' },
] as const;

export const BYOK_PROVIDER_PRESETS: ReadonlyArray<ByokProviderPresetConfig> =
  BYOK_PROVIDER_PRESET_SPECS.map(({ id, title, providerLabel }) => {
    const provider = KNOWN_PROVIDERS.find((item) => item.label === providerLabel);
    if (!provider) {
      throw new Error(`Missing known provider for BYOK preset: ${providerLabel}`);
    }
    return {
      id,
      title,
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      preferredModels: provider.preferredModels,
    };
  });

function normalizePet(input: Partial<PetConfig> | undefined): PetConfig {
  if (!input) return { ...DEFAULT_PET, custom: { ...DEFAULT_PET.custom } };
  // Merge stored values onto defaults so newly-added fields land safely
  // when an older config is rehydrated.
  return {
    ...DEFAULT_PET,
    ...input,
    custom: { ...DEFAULT_PET.custom, ...(input.custom ?? {}) },
  };
}

function normalizeNotifications(
  input: Partial<NotificationsConfig> | undefined,
): NotificationsConfig {
  return { ...DEFAULT_NOTIFICATIONS, ...(input ?? {}) };
}

function isBedrockRuntimeBaseUrl(baseUrl: string): boolean {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return (
      /^bedrock-runtime(?:-fips)?[.-].*\.amazonaws\.com(?:\.cn)?$/.test(hostname)
      || /^bedrock-runtime(?:-fips)?[.-].*\.api\.aws$/.test(hostname)
    );
  } catch {
    return false;
  }
}

function downgradeUnsupportedChatProtocol(config: AppConfig): boolean {
  if (
    config.apiProtocol !== 'bedrock'
    && !isBedrockRuntimeBaseUrl(config.baseUrl)
  ) {
    return false;
  }

  config.apiProtocol = DEFAULT_CONFIG.apiProtocol;
  config.apiKey = DEFAULT_CONFIG.apiKey;
  config.apiVersion = DEFAULT_CONFIG.apiVersion;
  config.baseUrl = DEFAULT_CONFIG.baseUrl;
  config.model = DEFAULT_CONFIG.model;
  config.apiProviderBaseUrl = DEFAULT_CONFIG.apiProviderBaseUrl;
  delete config.apiProtocolConfigs?.bedrock;
  return true;
}

function inferApiProtocol(model: string, baseUrl: string): ApiProtocol {
  try {
    const normalized = (baseUrl || '').toLowerCase();
    // Any config pointing at ollama.com should resolve to the new ollama
    // protocol so both chat and the connection test hit the native Ollama
    // proxy instead of the Anthropic or OpenAI paths.
    if (normalized.includes('ollama.com')) return 'ollama';
    // SenseAudio host gets routed to its own proxy so the daemon log line
    // and the BYOK tab UI stay consistent with the protocol the user
    // picked — even though the on-wire shape is OpenAI-compatible.
    if (normalized.includes('senseaudio.cn')) return 'senseaudio';
    // AIHubMix host routes to its own proxy so the daemon injects the
    // APP-Code attribution header even though the wire shape is
    // OpenAI-compatible.
    if (normalized.includes('aihubmix.com')) return 'aihubmix';
    return isOpenAICompatible(model, baseUrl) ? 'openai' : 'anthropic';
  } catch {
    // Preserve the rest of the user's settings even if an old saved base URL is
    // malformed enough for URL parsing to throw. Anthropic is the safest default
    // because it matches the original built-in provider.
    return 'anthropic';
  }
}

function migrateRetiredKnownProviderModel(
  protocol: ApiProtocol,
  config: Pick<
    ApiProtocolConfig,
    'baseUrl' | 'model' | 'apiProviderBaseUrl'
  >,
): boolean {
  const provider = KNOWN_PROVIDERS.find((candidate) =>
    candidate.protocol === protocol &&
    (
      candidate.baseUrl === config.apiProviderBaseUrl ||
      candidate.baseUrl === config.baseUrl
    ),
  );
  if (!provider?.retiredModels?.includes(config.model)) return false;
  const replacement = defaultKnownProviderModel(provider);
  if (!replacement || replacement === config.model) return false;
  config.model = replacement;
  return true;
}

export function loadConfig(): AppConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return {
        ...DEFAULT_CONFIG,
        pet: normalizePet(DEFAULT_PET),
        notifications: normalizeNotifications(DEFAULT_NOTIFICATIONS),
      };
    }
    const parsed = JSON.parse(raw) as Partial<AppConfig>;
    // Strip daemon-owned privacy fields if a stale localStorage payload
    // still carries them. Older builds wrote these to localStorage; we
    // now treat the daemon as authoritative so the user can rotate /
    // revoke without leaving residue in browser storage.
    for (const key of DAEMON_OWNED_KEYS) {
      delete (parsed as Record<string, unknown>)[key];
    }
    for (const key of RETIRED_SECURE_BYOK_KEYS) {
      delete (parsed as Record<string, unknown>)[key];
    }
    for (const key of RETIRED_CONNECTOR_KEYS) {
      delete (parsed as Record<string, unknown>)[key];
    }
    const parsedHasApiProtocol = Object.prototype.hasOwnProperty.call(
      parsed,
      'apiProtocol',
    );
    const merged: AppConfig = {
      ...DEFAULT_CONFIG,
      ...parsed,
      apiProtocolConfigs: { ...(parsed.apiProtocolConfigs ?? {}) },
      mediaProviders: { ...(parsed.mediaProviders ?? {}) },
      agentModels: { ...(parsed.agentModels ?? {}) },
      agentCliEnv: { ...(parsed.agentCliEnv ?? {}) },
      agentCliEnvIntent: { ...(parsed.agentCliEnvIntent ?? {}) },
      accentColor: normalizeAccentColor(parsed.accentColor) ?? DEFAULT_CONFIG.accentColor,
      // Coerce on read, not just on default: the theme setting is gone, but
      // 'dark' / 'system' is still on disk in every install that ever used it.
      theme: resolveAppTheme(parsed.theme),
      pet: normalizePet(parsed.pet),
      notifications: normalizeNotifications(parsed.notifications),
    };
    // A stored `dark` / `system` theme is dead data now that the app ships
    // light-only. Flag it so the coerced value is written back once and the old
    // preference stops existing on disk, instead of being re-coerced forever.
    let migratedConfig = parsed.theme != null && parsed.theme !== FORCED_APP_THEME;
    const parsedMigrationVersion =
      typeof parsed.configMigrationVersion === 'number'
        ? parsed.configMigrationVersion
        : 0;
    if (parsedMigrationVersion !== CONFIG_MIGRATION_VERSION) {
      // Migration v1: configs saved before apiProtocol existed need an explicit
      // protocol so old OpenAI-compatible endpoints keep routing correctly.
      // This is version-gated instead of only field-gated so a later imported
      // legacy config can be migrated when it is loaded.
      if (parsedMigrationVersion < 1 && !parsedHasApiProtocol) {
        merged.apiProtocol = inferApiProtocol(merged.model, merged.baseUrl);
        // Ollama Cloud legacy configs may carry a base URL that includes
        // /api or /api/ — normalize to the host root so the daemon's own
        // /api/chat appending doesn't double up.
        if (merged.apiProtocol === 'ollama') {
          merged.baseUrl = merged.baseUrl
            .replace(/\/api\/?$/, '')
            .replace(/\/+$/, '');
        }
        // Also set apiProviderBaseUrl so setApiProtocol() can correctly identify
        // whether the user is on a known provider and switch defaults appropriately.
        // null means "custom/unknown provider" so the protocol switch won't override
        // their custom base URL.
        const knownProvider = KNOWN_PROVIDERS.find(
          (p) => p.baseUrl === merged.baseUrl,
        );
        merged.apiProviderBaseUrl = knownProvider?.baseUrl ?? null;
      }

      const persistedAccent = normalizeAccentColor(parsed.accentColor);
      if (persistedAccent != null && LEGACY_DEFAULT_ACCENT_COLORS.includes(persistedAccent)) {
        merged.accentColor = DEFAULT_CONFIG.accentColor;
      }
      merged.configMigrationVersion = CONFIG_MIGRATION_VERSION;
    }

    // Retired provider defaults are data updates rather than config schema
    // changes. Apply them on every read so adding one does not require bumping
    // the migration version, and cover every saved BYOK slot so switching
    // protocols/providers cannot restore a stale id.
    const activeProtocol = merged.apiProtocol ?? inferApiProtocol(
      merged.model,
      merged.baseUrl,
    );
    migratedConfig = migrateRetiredKnownProviderModel(activeProtocol, merged)
      || migratedConfig;
    for (const [protocol, apiConfig] of Object.entries(
      merged.apiProtocolConfigs ?? {},
    )) {
      if (!apiConfig) continue;
      migratedConfig = migrateRetiredKnownProviderModel(
        protocol as ApiProtocol,
        apiConfig,
      ) || migratedConfig;
    }
    for (const [draftKey, draft] of Object.entries(
      merged.byokProviderConfigDrafts ?? {},
    )) {
      const separator = draftKey.indexOf(':');
      if (separator <= 0) continue;
      migratedConfig = migrateRetiredKnownProviderModel(
        draftKey.slice(0, separator) as ApiProtocol,
        draft.apiConfig,
      ) || migratedConfig;
    }

    const downgradedUnsupportedChatProtocol =
      downgradeUnsupportedChatProtocol(merged);

    // Fixed-origin gateways (e.g. AIHubMix) hide the Base URL field, so a config
    // persisted before the origin was auto-resolved can carry an empty baseUrl.
    // Backfill it here so every consumer (Settings form, top-bar switcher, chat)
    // sees the canonical origin — an empty value otherwise blocks the live
    // model-list fetch and leaves only the static suggestion list.
    if (merged.apiProtocol) {
      merged.baseUrl = resolveFixedOriginBaseUrl(merged.apiProtocol, merged.baseUrl);
    }

    // Multi-user: a payload written before the daemon flipped modes may still
    // carry client BYOK keys; drop them on read as well as on write.
    const scrubbedMerged = scrubRetiredMultiUserFields(merged);
    const scrubbedOnLoad = scrubbedMerged !== merged;
    if (scrubbedOnLoad) Object.assign(merged, scrubbedMerged);

    if (migratedConfig || downgradedUnsupportedChatProtocol || scrubbedOnLoad) {
      // Best-effort re-persist of the migrated / downgraded config. A localStorage
      // write failure here (quota exceeded, private-mode storage disabled) must not
      // fall through to the outer catch and discard the valid config we just
      // parsed — that would silently reset the user to defaults for the session.
      try {
        saveConfig(merged);
      } catch {
        // keep the parsed config even if it could not be written back
      }
    }

    return merged;
  } catch {
    return {
      ...DEFAULT_CONFIG,
      pet: normalizePet(DEFAULT_PET),
      notifications: normalizeNotifications(DEFAULT_NOTIFICATIONS),
    };
  }
}

interface PublicMediaProviderConfigEntry {
  configured?: boolean;
  source?: string;
  apiKeyTail?: string;
  baseUrl?: string;
  model?: string;
}

interface PublicMediaProviderConfigResponse {
  providers?: Record<string, PublicMediaProviderConfigEntry>;
}

export type DaemonMediaProvidersFetchResult =
  | {
    status: 'ok';
    providers: AppConfig['mediaProviders'];
  }
  | {
    status: 'error';
  };

interface MediaProviderDaemonWriteEntry {
  apiKey?: string;
  preserveApiKey?: boolean;
  baseUrl?: string;
  model?: string;
}

interface MediaProviderDaemonWriteRequest {
  providers: Record<string, MediaProviderDaemonWriteEntry>;
  force: boolean;
}

function hasAnyDaemonManagedMediaProvider(
  providers: Record<string, MediaProviderCredentials> | null | undefined,
): boolean {
  if (!providers) return false;
  return Object.values(providers).some((entry) => isStoredMediaProviderEntryPresent(entry));
}

function hasRecoverableLocalMediaProviderFields(
  entry: MediaProviderCredentials | null | undefined,
): boolean {
  return Boolean(
    entry?.apiKey?.trim()
    || entry?.baseUrl?.trim()
    || entry?.model?.trim(),
  );
}

function isMarkerOnlyMediaProviderEntry(
  entry: MediaProviderCredentials | null | undefined,
): boolean {
  return isStoredMediaProviderEntryPresent(entry)
    && !hasRecoverableLocalMediaProviderFields(entry);
}

export function isStoredMediaProviderEntryPresent(
  entry: MediaProviderCredentials | null | undefined,
): boolean {
  return Boolean(
    entry?.apiKey?.trim()
    || entry?.baseUrl?.trim()
    || entry?.model?.trim()
    || entry?.apiKeyConfigured
    || entry?.apiKeyTail?.trim(),
  );
}

export function isStoredMediaProviderEntryEmpty(
  entry: MediaProviderCredentials | null | undefined,
): boolean {
  return !isStoredMediaProviderEntryPresent(entry);
}

function defaultBaseUrlForProvider(providerId: string): string {
  return MEDIA_PROVIDERS.find((provider) => provider.id === providerId)?.defaultBaseUrl ?? '';
}

export function buildMediaProvidersForDaemonSave(
  currentProviders: Record<string, MediaProviderCredentials> | undefined,
  daemonProviders: Record<string, MediaProviderCredentials> | null | undefined,
  options?: { force?: boolean },
): MediaProviderDaemonWriteRequest {
  const providers: Record<string, MediaProviderDaemonWriteEntry> = {};
  for (const [providerId, currentEntry] of Object.entries(currentProviders ?? {})) {
    const daemonEntry = daemonProviders?.[providerId];
    const apiKey = currentEntry?.apiKey?.trim() ?? '';
    const hasStoredKeyMarker = Boolean(
      currentEntry?.apiKeyTail?.trim()
      || daemonEntry?.apiKeyTail?.trim(),
    );
    const preserveApiKey = !apiKey && Boolean(
      currentEntry?.apiKeyConfigured
      && hasStoredKeyMarker,
    );
    const explicitBaseUrl =
      currentEntry?.baseUrl?.trim()
      || daemonEntry?.baseUrl?.trim()
      || '';
    const model = currentEntry?.model?.trim() || daemonEntry?.model?.trim() || '';
    if (!apiKey && !preserveApiKey && !explicitBaseUrl && !model) continue;
    const baseUrl = explicitBaseUrl || defaultBaseUrlForProvider(providerId);
    providers[providerId] = {
      ...(apiKey ? { apiKey } : {}),
      ...(preserveApiKey ? { preserveApiKey: true } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(model ? { model } : {}),
    };
  }
  return {
    providers,
    force: Boolean(options?.force),
  };
}

export async function fetchMediaProvidersFromDaemon(): Promise<DaemonMediaProvidersFetchResult> {
  try {
    const response = await fetch('/api/media/config');
    if (!response.ok) return { status: 'error' };
    const payload = await response.json() as PublicMediaProviderConfigResponse;
    const rawProviders = payload.providers ?? {};
    const providers: AppConfig['mediaProviders'] = {};
    for (const [providerId, entry] of Object.entries(rawProviders)) {
      providers[providerId] = {
        apiKey: '',
        apiKeyConfigured: Boolean(entry?.configured),
        apiKeyTail: entry?.apiKeyTail ?? '',
        baseUrl: entry?.baseUrl ?? '',
        ...(typeof entry?.source === 'string' && entry.source.trim()
          ? { source: entry.source.trim() }
          : {}),
        ...(typeof entry?.model === 'string' && entry.model.trim()
          ? { model: entry.model.trim() }
          : {}),
      };
    }
    return {
      status: 'ok',
      providers,
    };
  } catch {
    return { status: 'error' };
  }
}

// Privacy-sensitive fields the user can revoke. We deliberately keep
// these out of localStorage so the daemon remains the single source of
// truth: clearing app-config.json (or rotating via "Delete my data")
// fully resets the install identity, with no residual cohort key
// silently sitting in browser storage where the user can't see it.
const DAEMON_OWNED_KEYS = new Set<keyof AppConfig>([
  'installationId',
  'telemetry',
  'privacyDecisionAt',
  'allowSilentUpdates',
  // F10a: response-only credential provenance; the daemon recomputes it on
  // every read and ignores it on write.
  'credentialSource',
]);

// localStorage never holds a credential key — neither the plaintext the user
// just typed nor the daemon's `od:masked:<tail>` placeholder. The masking set
// is the contracts' CREDENTIAL_ENV_NAMES so it cannot drift from the daemon.
function sanitizeAgentCliEnv(agentCliEnv: AppConfig['agentCliEnv']): AppConfig['agentCliEnv'] {
  if (!agentCliEnv) return agentCliEnv;
  const sanitized: NonNullable<AppConfig['agentCliEnv']> = {};
  for (const [agentId, env] of Object.entries(agentCliEnv)) {
    const safeEnv = Object.fromEntries(
      Object.entries(env ?? {}).filter(([key]) => !isCredentialEnvName(key)),
    );
    sanitized[agentId] = safeEnv;
  }
  return sanitized;
}

/**
 * F12b · on a multi-user daemon a client-held BYOK key is retired: the daemon
 * refuses it (`BYOK_CLIENT_KEY_REFUSED`) and the key lives in the hub profile,
 * so localStorage never persists `apiKey` there. Written by `useAuthSession`
 * consumers through `setConfigDeploymentMode`; local mode is untouched.
 */
let configDeploymentMode: 'local' | 'multi-user' = 'local';

export function setConfigDeploymentMode(mode: 'local' | 'multi-user' | null | undefined): void {
  configDeploymentMode = mode === 'multi-user' ? 'multi-user' : 'local';
}

/** The deployment mode the config layer was told about (`setConfigDeploymentMode`). */
export function configDeploymentModeIsMultiUser(): boolean {
  return configDeploymentMode === 'multi-user';
}

export function scrubRetiredMultiUserFields<T extends Partial<AppConfig>>(config: T): T {
  if (configDeploymentMode !== 'multi-user') return config;
  let next: T = config;
  let touched = false;
  const touch = (): T => {
    if (!touched) {
      next = { ...config };
      touched = true;
    }
    return next;
  };
  if (config.apiKey) touch().apiKey = '';
  // The same secret is mirrored per protocol and per BYOK draft (F12b
  // Invariant 2 covers every copy, not just the top-level field).
  const protocols = config.apiProtocolConfigs;
  if (protocols && Object.values(protocols).some((c) => c?.apiKey)) {
    const scrubbed: NonNullable<AppConfig['apiProtocolConfigs']> = {};
    for (const [protocol, c] of Object.entries(protocols)) {
      if (!c) continue;
      scrubbed[protocol as keyof typeof scrubbed] = c.apiKey ? { ...c, apiKey: '' } : c;
    }
    touch().apiProtocolConfigs = scrubbed;
  }
  const drafts = config.byokProviderConfigDrafts;
  if (drafts && Object.values(drafts).some((d) => d?.apiConfig?.apiKey)) {
    const scrubbed: NonNullable<AppConfig['byokProviderConfigDrafts']> = {};
    for (const [key, d] of Object.entries(drafts)) {
      if (!d) continue;
      scrubbed[key] = d.apiConfig?.apiKey ? { ...d, apiConfig: { ...d.apiConfig, apiKey: '' } } : d;
    }
    touch().byokProviderConfigDrafts = scrubbed;
  }
  return next;
}

export function saveConfig(config: AppConfig): void {
  const sanitized: AppConfig = scrubRetiredMultiUserFields({
    ...config,
    agentCliEnv: sanitizeAgentCliEnv(config.agentCliEnv),
  });
  for (const key of DAEMON_OWNED_KEYS) {
    delete (sanitized as unknown as Record<string, unknown>)[key];
  }
  for (const key of RETIRED_SECURE_BYOK_KEYS) {
    delete (sanitized as unknown as Record<string, unknown>)[key];
  }
  for (const key of RETIRED_CONNECTOR_KEYS) {
    delete (sanitized as unknown as Record<string, unknown>)[key];
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(sanitized));
}

/**
 * Onboarding completion is a one-way ratchet: once either side of the
 * local/daemon pair has recorded it, the merge keeps it.
 *
 * `onboardingCompleted` is written from two places that settle at different
 * times — localStorage flips the instant the user finishes the flow, while the
 * daemon copy arrives through an asynchronous `PUT /api/app-config` that can
 * lose a race or fail outright. So a daemon read may legitimately still say
 * `false` for a user who is already done, and the reverse (daemon `true`,
 * fresh/cleared localStorage) is equally normal.
 *
 * Letting the daemon's copy win unconditionally is not a cosmetic glitch: the
 * merged config is written straight back to BOTH stores, so a single stale read
 * permanently re-arms the first-run flow and the user meets onboarding on every
 * launch from then on.
 *
 * The one legitimate way back to `false` is the explicit reset (Settings → run
 * setup again), which writes `false` to both stores in the same gesture — so by
 * the time the next merge runs neither side claims completion and the ratchet
 * has nothing to hold. `buildPersistedConfig` applies the same rule on the
 * save path; this is its read-path counterpart.
 */
function ratchetOnboardingCompleted(
  local: AppConfig['onboardingCompleted'],
  daemon: AppConfigPrefs['onboardingCompleted'],
): AppConfig['onboardingCompleted'] {
  if (local === true || daemon === true) return true;
  return daemon != null ? daemon : local;
}

export function mergeDaemonConfig(
  localConfig: AppConfig,
  daemonConfig: AppConfigReadPrefs | null,
): AppConfig {
  const next = { ...localConfig };
  if (!daemonConfig) return next;

  next.onboardingCompleted = ratchetOnboardingCompleted(
    localConfig.onboardingCompleted,
    daemonConfig.onboardingCompleted,
  );
  if (daemonConfig.agentId !== undefined) {
    next.agentId = daemonConfig.agentId;
  }
  if (daemonConfig.skillId !== undefined) {
    next.skillId = daemonConfig.skillId;
  }
  if (daemonConfig.designSystemId !== undefined) {
    next.designSystemId = daemonConfig.designSystemId;
  }
  if (daemonConfig.agentModels) {
    next.agentModels = {
      ...(next.agentModels ?? {}),
      ...daemonConfig.agentModels,
    };
  }
  // Credential values arrive as `od:masked:<tail>` placeholders and stay that
  // way in state; the daemon restores them when the map is PUT back.
  next.agentCliEnv = daemonConfig.agentCliEnv ?? {};
  next.agentCliEnvIntent = daemonConfig.agentCliEnvIntent ?? {};
  next.credentialSource = daemonConfig.credentialSource ?? {};
  if (daemonConfig.disabledSkills !== undefined) {
    next.disabledSkills = daemonConfig.disabledSkills;
  }
  if (daemonConfig.disabledDesignSystems !== undefined) {
    next.disabledDesignSystems = daemonConfig.disabledDesignSystems;
  }
  if (daemonConfig.installationId !== undefined) {
    next.installationId = daemonConfig.installationId;
  }
  if (daemonConfig.telemetry !== undefined) {
    next.telemetry = { ...daemonConfig.telemetry };
  }
  if (daemonConfig.privacyDecisionAt !== undefined) {
    next.privacyDecisionAt = daemonConfig.privacyDecisionAt;
  } else if (
    daemonConfig.installationId !== undefined ||
    daemonConfig.telemetry !== undefined
  ) {
    // One-shot migration for configs created before privacyDecisionAt
    // existed. If the daemon already has an id or telemetry prefs, the user
    // has resolved the first-run prompt and should not see it again.
    next.privacyDecisionAt = Date.now();
  }
  // Default-on reporting. Unless the user has explicitly opted out
  // (Settings → "Don't share", which persists telemetry.metrics === false
  // together with installationId: null), an install reports with the
  // product's default telemetry channels on and carries a stable
  // installationId. This is the single source of the "Opted out" state:
  // previously an upgraded or never-prompted install could sit with
  // telemetry on but no id (the daemon ships a metrics+content default but
  // never mints an id), which the Settings → Privacy field rendered as
  // "Opted out" even though the user never declined. We mint the id and
  // keep the default channels on so the displayed state matches the product
  // default — the same metrics+content surface the first-run banner's
  // "Share" choice enables (artifactManifest stays off, as it
  // does there).
  // This does NOT override an explicit opt-out: metrics === false short-
  // circuits the whole block, and any channel the user already turned off
  // is preserved via the nullish-coalesce.
  const explicitlyOptedOut = next.telemetry?.metrics === false;
  if (!explicitlyOptedOut && !next.installationId) {
    next.installationId = randomUUID();
    next.telemetry = {
      metrics: true,
      content: next.telemetry?.content ?? true,
      artifactManifest: next.telemetry?.artifactManifest ?? false,
    };
  }
  if (daemonConfig.allowSilentUpdates !== undefined) {
    next.allowSilentUpdates = daemonConfig.allowSilentUpdates;
  } else {
    delete next.allowSilentUpdates;
  }
  if (daemonConfig.customInstructions !== undefined) {
    next.customInstructions = daemonConfig.customInstructions ?? undefined;
  }
  if (daemonConfig.projectLocations !== undefined) {
    next.projectLocations = daemonConfig.projectLocations;
  }
  if (daemonConfig.defaultProjectLocationId !== undefined) {
    next.defaultProjectLocationId = daemonConfig.defaultProjectLocationId ?? 'default';
  }
  return next;
}

export function mergeDaemonMediaProviders(
  localConfig: AppConfig,
  daemonProviders: AppConfig['mediaProviders'] | null,
  options?: {
    preserveLocalProviderIds?: ReadonlySet<string>;
  },
): AppConfig {
  if (daemonProviders == null) {
    return { ...localConfig };
  }

  if (!hasAnyDaemonManagedMediaProvider(daemonProviders)) {
    return {
      ...localConfig,
      mediaProviders: Object.fromEntries(
        Object.entries(localConfig.mediaProviders ?? {}).filter(([, entry]) => !isMarkerOnlyMediaProviderEntry(entry)),
      ),
    };
  }

  const mediaProviders = { ...(localConfig.mediaProviders ?? {}) };
  for (const [providerId, daemonEntry] of Object.entries(daemonProviders ?? {})) {
    if (!isStoredMediaProviderEntryPresent(daemonEntry)) continue;
    const localEntry = mediaProviders[providerId];
    const preserveLocalPendingEdit = Boolean(
      options?.preserveLocalProviderIds?.has(providerId)
      && hasRecoverableLocalMediaProviderFields(localEntry),
    );
    mediaProviders[providerId] = preserveLocalPendingEdit
      ? { ...daemonEntry, ...localEntry }
      : { ...daemonEntry };
  }

  return {
    ...localConfig,
    mediaProviders,
  };
}

export function hasAnyConfiguredProvider(
  providers: Record<string, MediaProviderCredentials> | undefined,
): boolean {
  if (!providers) return false;
  return Object.values(providers).some((entry) => isStoredMediaProviderEntryPresent(entry));
}

export function shouldSyncLocalMediaProvidersToDaemon(
  localProviders: Record<string, MediaProviderCredentials> | undefined,
  daemonProviders: Record<string, MediaProviderCredentials> | null | undefined,
): boolean {
  return daemonProviders != null
    && Object.values(localProviders ?? {}).some((entry) => hasRecoverableLocalMediaProviderFields(entry))
    && !hasAnyDaemonManagedMediaProvider(daemonProviders);
}

/**
 * F13a §6.4 — the daemon refused a plaintext media key on a multi-user
 * deployment (`400 USE_USER_SETTINGS`). The key belongs in the user's hub
 * account (`MEDIA_API_KEY:<providerId>`), not in the shared media config.
 */
export class MediaKeyUseAccountError extends Error {
  readonly providerId: string;
  readonly secretName: string;
  constructor(providerId: string, secretName: string) {
    super(`media key for ${providerId} is per user; use ${secretName}`);
    this.name = 'MediaKeyUseAccountError';
    this.providerId = providerId;
    this.secretName = secretName;
  }
}

/** Drop every plaintext `apiKey` from a save payload (multi-user daemons never accept one). */
export function stripMediaProviderApiKeys(
  payload: MediaProviderDaemonWriteRequest,
): MediaProviderDaemonWriteRequest {
  const providers: Record<string, MediaProviderDaemonWriteEntry> = {};
  for (const [providerId, entry] of Object.entries(payload.providers)) {
    const { apiKey: _apiKey, preserveApiKey: _preserve, ...rest } = entry;
    if (Object.keys(rest).length === 0) continue;
    providers[providerId] = rest;
  }
  return { ...payload, providers };
}

export async function syncMediaProvidersToDaemon(
  providers: Record<string, MediaProviderCredentials> | undefined,
  options?: {
    force?: boolean;
    daemonProviders?: Record<string, MediaProviderCredentials> | null;
    throwOnError?: boolean;
    /** F13a: never send `apiKey` (defaults to true on a multi-user daemon); base URL / model still save (proxied to the hub). */
    omitApiKey?: boolean;
  },
): Promise<void> {
  if (!providers) return;
  try {
    const built = buildMediaProvidersForDaemonSave(
      providers,
      options?.daemonProviders,
      { force: options?.force },
    );
    // F13a M6: on a multi-user daemon a plaintext media key never leaves the
    // browser for the shared file — it belongs in the hub account.
    const omitApiKey = options?.omitApiKey ?? configDeploymentMode === 'multi-user';
    const payload = omitApiKey ? stripMediaProviderApiKeys(built) : built;
    const response = await fetch('/api/media/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (response.status === 400) {
      const body = await response.json().catch(() => null) as
        | { error?: { code?: string; details?: { providerId?: string; secretName?: string } } }
        | null;
      if (body?.error?.code === 'USE_USER_SETTINGS') {
        const providerId = body.error.details?.providerId ?? '';
        throw new MediaKeyUseAccountError(providerId, body.error.details?.secretName ?? `MEDIA_API_KEY:${providerId}`);
      }
    }
    if (!response.ok) throw new Error(`Failed to sync media config (${response.status})`);
  } catch (err) {
    if (err instanceof MediaKeyUseAccountError) throw err;
    if (options?.throwOnError) throw new Error('Media config save failed');
    // Daemon offline; localStorage keeps the user's copy for the next save.
  }
}

export async function fetchDaemonConfig(): Promise<AppConfigReadPrefs | null> {
  try {
    const res = await fetch('/api/app-config');
    if (!res.ok) return null;
    const data = await res.json();
    return data?.config ?? null;
  } catch {
    return null;
  }
}

export async function syncConfigToDaemon(
  config: AppConfig,
  options?: {
    throwOnError?: boolean;
    allowOnboardingReset?: boolean;
    /**
     * Leave `agentCliEnv` (and its intent) out of the PUT body entirely. The
     * daemon merges key-wise, so an omitted key keeps whatever it has stored.
     * Use this whenever the local copy is NOT rebased on a fresh daemon read:
     * localStorage strips every credential key (`sanitizeAgentCliEnv`), so
     * sending it as the whole-map replace would CLEAR every stored credential.
     */
    omitAgentCliEnv?: boolean;
  },
): Promise<void> {
  const prefs: AppConfigPrefs = {
    ...(config.onboardingCompleted === true
      ? { onboardingCompleted: true }
      : options?.allowOnboardingReset
        ? { onboardingCompleted: false }
        : {}),
    // Multi-user: app-config's agentId / agentModels are the admin-only SYSTEM
    // run-preference layer; a user's own defaults go to their hub settings
    // (`runtime/run-preferences/personal-sync.ts`), never through here.
    ...(configDeploymentMode === 'multi-user'
      ? {}
      : { agentId: config.agentId, agentModels: config.agentModels }),
    // Sent wholesale. Placeholders round-trip; the daemon restores them in
    // its write path. Never sanitize here — `agentCliEnv` is whole-map
    // replace on the daemon, so stripping a credential key would CLEAR it.
    ...(options?.omitAgentCliEnv
      ? {}
      : {
          agentCliEnv: config.agentCliEnv,
          agentCliEnvIntent: config.agentCliEnvIntent,
        }),
    skillId: config.skillId,
    designSystemId: config.designSystemId,
    disabledSkills: config.disabledSkills,
    disabledDesignSystems: config.disabledDesignSystems,
    installationId: config.installationId,
    telemetry: config.telemetry,
    privacyDecisionAt: config.privacyDecisionAt,
    allowSilentUpdates: config.allowSilentUpdates,
    customInstructions: config.customInstructions ?? null,
    projectLocations: config.projectLocations ?? [],
    defaultProjectLocationId: config.defaultProjectLocationId ?? 'default',
  };
  try {
    const response = await fetch('/api/app-config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(prefs),
    });
    if (!response.ok) throw new Error(`Failed to sync app config (${response.status})`);
  } catch (error) {
    if (options?.throwOnError) throw error;
    // Daemon offline; localStorage keeps the user's copy for the next save.
  }
}
