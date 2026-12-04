import type {
  TrackingRunCancelOrigin,
  TrackingRunFailureCategory,
  TrackingRunFailureDetail,
  TrackingRunFailureDomain,
  TrackingRunFailureMechanism,
  TrackingRunFailureStage,
  TrackingRunFailureUserAction,
  TrackingRunEvidenceLevel,
  TrackingRunAdmissionStatus,
  TrackingRunAdmissionPhase,
  TrackingRunPolicyReason,
  TrackingRunRepairOwner,
  TrackingRunTerminalTrigger,
} from '@open-design/contracts/analytics';
import {
  isModelWindowLimitFailure,
} from '@open-design/contracts';
import { runFailureEvidence } from './services/run-failure-evidence.js';
import { summarizeRunToolProgress } from './run-diagnostics.js';
import {
  classifyAgentServiceFailure,
  reportsToolPrincipalAuthFailure,
} from './runtimes/auth.js';
import type { RunResult, RunStatusForAnalytics } from './run-result.js';
import type { RunAdmissionEvidence } from './runtimes/run-lifecycle-analytics.js';

export interface RunEventForFailureClassification {
  event: string;
  data: unknown;
}

export interface RunFailureClassificationInput {
  result: RunResult;
  status: RunStatusForAnalytics & {
    error?: string | null;
  };
  errorCode?: string;
  agentId?: string | null;
  cancelOrigin?: TrackingRunCancelOrigin | null;
  terminalTrigger?: TrackingRunTerminalTrigger | null;
  events?: RunEventForFailureClassification[];
  admissionEvidence?: RunAdmissionEvidence | undefined;
}

export interface RunFailureClassification {
  failure_category: TrackingRunFailureCategory;
  failure_detail: TrackingRunFailureDetail;
  failure_stage: TrackingRunFailureStage;
  failure_mechanism?: TrackingRunFailureMechanism;
  failure_domain?: TrackingRunFailureDomain;
  evidence_level?: TrackingRunEvidenceLevel;
  repair_owner?: TrackingRunRepairOwner;
  admission_status?: TrackingRunAdmissionStatus;
  admission_phase?: TrackingRunAdmissionPhase;
  policy_reason?: TrackingRunPolicyReason;
  classifier_version?: 'run-failure-v2' | 'run-failure-v3';
  retryable: boolean;
  user_action: TrackingRunFailureUserAction;
  /** Distinguishes an explicit user stop from lifecycle-driven cancellation. */
  cancel_origin?: TrackingRunCancelOrigin;
  /** Lifecycle or watchdog mechanism that forced the terminal state. */
  terminal_trigger?: TrackingRunTerminalTrigger;
}

function normalizeCode(value: string | undefined | null): string {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function eventErrorText(data: unknown): string[] {
  const payload = data && typeof data === 'object'
    ? data as Record<string, unknown>
    : {};
  const nested = payload.error && typeof payload.error === 'object'
    ? payload.error as Record<string, unknown>
    : {};
  const nestedData = nested.data && typeof nested.data === 'object'
    ? nested.data as Record<string, unknown>
    : {};
  return [
    readString(payload.message),
    readString(payload.code),
    readString(nested.message),
    readString(nested.code),
    readString(nestedData.message),
    typeof nestedData.statusCode === 'number' ? `statusCode:${nestedData.statusCode}` : undefined,
  ].filter((value): value is string => Boolean(value));
}

function eventStderrText(data: unknown): string[] {
  if (typeof data === 'string' && data.trim()) return [data.trim()];
  const payload = data && typeof data === 'object'
    ? data as Record<string, unknown>
    : {};
  return [
    readString(payload.chunk),
    readString(payload.text),
  ].filter((value): value is string => Boolean(value));
}

function latestRetryable(
  events: RunEventForFailureClassification[] = [],
): boolean | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const data = events[i]?.data;
    const payload = data && typeof data === 'object'
      ? data as Record<string, unknown>
      : {};
    const nested = payload.error && typeof payload.error === 'object'
      ? payload.error as Record<string, unknown>
      : {};
    const nestedData = nested.data && typeof nested.data === 'object'
      ? nested.data as Record<string, unknown>
      : {};
    const retryable =
      readBool(payload.retryable) ??
      readBool(nested.retryable) ??
      readBool(nestedData.isRetryable);
    if (retryable !== undefined) return retryable;
  }
  return undefined;
}

/**
 * Automatic retries reuse one durable run and append another `start` event.
 * Failure telemetry must describe the terminal attempt, not stale provider,
 * tool, or phase evidence left behind by an earlier retry attempt.
 */
function terminalAttemptEvents(
  events: RunEventForFailureClassification[] | undefined,
): RunEventForFailureClassification[] {
  const records = events ?? [];
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (records[i]?.event === 'start') return records.slice(i);
  }
  return records;
}

function inferFailureStageFromEvents(
  events: RunEventForFailureClassification[] | undefined,
  fallback: TrackingRunFailureStage,
): TrackingRunFailureStage {
  let sawFirstToken = false;
  let sawArtifact = false;
  const toolProgress = summarizeRunToolProgress(events);

  for (const rec of events ?? []) {
    if (rec.event === 'live_artifact') sawArtifact = true;
    if (rec.event !== 'agent') continue;
    const data = rec.data && typeof rec.data === 'object'
      ? rec.data as Record<string, unknown>
      : {};
    if (data.type === 'text_delta' || data.type === 'thinking_delta') {
      sawFirstToken = true;
    }
    if (data.type === 'artifact' || data.type === 'live_artifact') {
      sawArtifact = true;
    }
  }

  if (sawArtifact) return 'artifact_write';
  if (toolProgress.hasOutstandingTool) return 'tool_outstanding';
  if (toolProgress.toolCallSeen) return 'post_tool_resume';
  if (sawFirstToken) return 'child_close';
  return fallback;
}

function collectFailureText(input: RunFailureClassificationInput): string {
  const parts: string[] = [];
  const statusError = readString(input.status.error);
  if (statusError) parts.push(statusError);
  const code = normalizeCode(input.errorCode ?? input.status.errorCode);
  if (code) parts.push(code);
  const events = input.events ?? [];
  for (let i = events.length - 1; i >= 0 && parts.length < 24; i -= 1) {
    const rec = events[i]!;
    if (rec.event === 'error' || rec.event === 'agent') {
      parts.push(...eventErrorText(rec.data));
    } else if (rec.event === 'stderr') {
      parts.push(...eventStderrText(rec.data));
    }
  }
  return parts.join('\n');
}

function isHardQuotaText(text: string): boolean {
  // Standalone `\bquota\b` is intentionally absent: advisory phrases such as
  // "checking quota" in the daemon's own empty-output fallback message would
  // otherwise match, misclassifying a retryable empty_output run as a
  // non-retryable hard quota exhaustion.  Specific exhaustion phrases are
  // listed below instead.
  //
  // `quota reached` / `RESOURCE_EXHAUSTED` cover gRPC-style upstream quota
  // exhaustion lines (`RESOURCE_EXHAUSTED (code 429): ... quota reached`).
  return /\b(session limit|usage limit|limit reached|quota exceeded|quota reached|exceeded your current quota|billing (?:hard )?limit|insufficient[ _-]?(?:quota|credit|credits|funds)|out of credits|no payment method|requires more credits|can only afford)\b|DAILY_LIMIT_EXCEEDED|RESOURCE_EXHAUSTED|用户额度不足|额度不足|预扣费额度失败/i
    .test(text);
}

// A transient, retryable rate limit (distinct from a hard quota). Some upstreams
// return this in Chinese ("速率限制" / "请求频率"), which the English-only
// quota check above misses, so it currently leaks into execution_failed.
function isRateLimitText(text: string): boolean {
  return /(速率限制|控制请求频率|请求(?:过于)?频繁|rate[ _-]?limit|too many requests)/i
    .test(text);
}

function isTimeoutText(text: string): boolean {
  return /\b(timed?\s*out|timeout|context deadline exceeded|inactivity|stalled|hung|no new output|without emitting any new output)\b/i
    .test(text);
}

function isEmptyOutputText(text: string): boolean {
  return /\b(empty response|empty output|without producing any output|no visible output|returned an empty response)\b/i
    .test(text);
}

function isToolErrorText(text: string): boolean {
  if (isPluginArtifactMissingText(text)) return true;
  return /\b(tool|mcp|connector|plugin)\b/i.test(text) &&
    /\b(error|failed|failure)\b/i.test(text);
}

function isPluginArtifactMissingText(text: string): boolean {
  return /\bPlugin authoring ended before generating the required generated-plugin artifacts\b/i
    .test(text);
}

function isAgentConfigInvalidText(text: string): boolean {
  return /\bError loading config\.toml: unknown variant\b/i.test(text) ||
    /\bunknown variant [`'"][^`'"]+[`'"], expected\b[\s\S]*\bin `service_tier`/i.test(text) ||
    /\bdefault_permissions requires a `?\[permissions\]`? table\b/i.test(text) ||
    /\bdefault_permissions refers to undefined profile\b/i.test(text) ||
    /\bError loading config\.toml:[\s\S]*\bduplicate key\b/i.test(text);
}

function isCliNotInstalledText(text: string): boolean {
  // Also covers the agent binary being absent at its resolved path:
  //   - Windows shell "'node' is not recognized as an internal or external command"
  //   - Node "Error: spawn <path> ENOENT" (the executable file does not exist —
  //     distinct from spawn EPERM/EBADF/ENOEXEC where the file exists but can't run)
  // Both currently leak into the opaque execution_failed bucket (#3408 P1).
  return /\b(?:Codex CLI was not found|Missing optional dependency|Cannot find module|not installed|not on PATH|cannot find the (?:path|file) specified|system cannot find the (?:path|file) specified|is not recognized as an internal or external command|\bspawn\b[^\n]*\bENOENT\b)|�ڲ����ⲿ����|�Ҳ���ָ����·��|�޷�ִ��ָ���ĳ���|ϵͳ�Ҳ���ָ����·����|ϵͳ�޷�ִ��ָ���ĳ���/i
    .test(text);
}

function isBundledBinaryMissingText(text: string): boolean {
  return /\bbundled (?:OpenCode|agent) binary (?:is )?missing\b/i.test(text);
}

/**
 * The endpoint was never reached from this machine.
 *
 * These are the OS-level answers to "the connection could not even be opened":
 * the name did not resolve (`getaddrinfo` / `ENOTFOUND` / `EAI_AGAIN`), no route
 * existed (`EHOSTUNREACH` / `ENETUNREACH` / `ENETDOWN`), or something on the path
 * refused it (`ECONNREFUSED`).
 *
 * This is the FIRST shape a lost network produces, and the reason it needs to be
 * named separately from `stream_disconnected`: a request has to resolve and
 * connect before it can be reset, so a machine that just went offline fails at
 * DNS, not with a socket error. Only a call that was *already streaming* when the
 * link died reports a reset — which is why the two arrive with different words
 * for one physical cause, and why matching only the reset vocabulary leaves the
 * commoner half to fall through to the last-resort `execution_failed` bucket.
 *
 * They stay in the client-environment family rather than the upstream one on
 * purpose: nothing is wrong at the provider, so the honest answer is the
 * environment card and not "the provider is having trouble".
 */
const ENDPOINT_NEVER_REACHED_RE =
  /\b(ECONNREFUSED|ENETUNREACH|ENETDOWN|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|getaddrinfo|network unreachable|local connection failed)\b/i;

function clientEnvironmentFailureDetail(text: string): TrackingRunFailureDetail | null {
  if (/\b(Windows Application Control|AppLocker)\b/i.test(text)) return 'host_policy_block';
  if (/\b(SQLite|WAL).*(?:I\/O|readonly|locked|corrupt|failed)\b/i.test(text)) return 'local_storage_failure';
  if (/\b(certificate|CERT_|self[- ]signed|unable to verify)\b/i.test(text)) return 'certificate_failure';
  if (/\b(unsupported proxy protocol|proxy configuration)\b/i.test(text)) return 'proxy_configuration';
  if (ENDPOINT_NEVER_REACHED_RE.test(text)) return 'network_configuration';
  return null;
}

function isGitBashMissingText(text: string): boolean {
  return /\bClaude Code on Windows requires git-bash\b|\bCLAUDE_CODE_GIT_BASH_PATH\b|\bgit-bash\b/i
    .test(text);
}

function isSpawnFailureText(text: string): boolean {
  return /\bspawn failed: spawn\b/i.test(text);
}

function isAgentProtocolErrorText(text: string): boolean {
  return /\bjson-rpc id \d+: Internal error\b/i.test(text) ||
    /\bthread\/start failed\b/i.test(text) ||
    /\bfailed to parse request\b/i.test(text);
}

function isAcpFrameTooLargeText(text: string): boolean {
  return /\bACP input line exceeds maximum size\b/i.test(text);
}

function isFabricatedRoleMarkerText(text: string): boolean {
  return /\bmodel emitted fabricated role marker\b/i.test(text);
}

function isPermissionRequestNotFoundText(text: string): boolean {
  return /\b(PermissionNotFoundError|Permission request not found|permissions\/per_[A-Za-z0-9_-]+\s+returned\s+HTTP\s+404)\b/i
    .test(text);
}

function isAuthDetailText(text: string): boolean {
  return /\b(refresh token|access token could not be refreshed|stale local profile|different or stale local profile|credentials from a different local environment|missing environment variable: `?[A-Z0-9_]*(?:API_)?KEY`?|api key.*(?:missing|invalid)|invalid api key|credentials? (?:are )?missing|not logged in|Authentication required|carry the api (?:secret )?key|No auth type is selected|set an Auth method|organization has disabled .* subscription access)\b/i
    .test(text);
}

// A resume target that no longer exists. Matches both the daemon's own
// surfaced message and the Claude CLI's raw "session not found" shapes.
function isSessionResumeExpiredText(text: string): boolean {
  // Tightly anchored to Claude's actual resume-miss shapes. The session-id form
  // requires the id token immediately before "not found" so it cannot bridge an
  // unrelated "session …" and a far-away "404 Not Found" (e.g. opencode 4xx).
  return /\bsession could not be resumed\b/i.test(text) ||
    /\bno conversation found with session id\b/i.test(text) ||
    /\bno session found\b/i.test(text) ||
    /\bsession [\w-]+ not found\b/i.test(text);
}

// A lost race for the local credential-refresh lock, not a bad credential.
//
// Anchored on the contention itself — another holder, or a holder that died
// mid-refresh — because that is what separates this from a genuinely unusable
// token. An expired or replayed refresh token reads as "refresh token expired
// / already used" and belongs to `authDetail`; those phrases are deliberately
// not matched here. The trailing "or sign in again" in the agent's own message
// is advice for the persistent case and is likewise not treated as evidence,
// so a first occurrence cannot be laundered into a sign-in prompt.
function isTransientCredentialRefreshText(text: string): boolean {
  return /\banother [\w ]*process is refreshing it\b/i.test(text) ||
    /\bexited mid-refresh\b/i.test(text);
}

function promptTooLargeDetail(text: string): TrackingRunFailureDetail | null {
  if (
    /\b(?:Payload Too Large|Request Entity Too Large|request entity too large|request body exceeds configured limit)\b/i.test(text) ||
    /\[code=request_too_large\]/i.test(text)
  ) {
    return 'request_too_large';
  }
  // `prefill context too large` is the local-runtime (MLX) shape of the same
  // "the prompt does not fit" failure that currently leaks into execution_failed.
  // Claude Code's terminal result uses the distinct literal `Prompt is too
  // long`; keep it here as a fallback for persisted or legacy failures that
  // do not carry the structured AGENT_PROMPT_TOO_LARGE code.
  if (
    /\b(context window|context size (?:has been )?exceeded|prompt too large|prompt is too long|request_too_large|maximum context|too many tokens|input.*too large|request (?:body )?exceeds configured limit|output token maximum|maximum output tokens|CLAUDE_CODE_MAX_OUTPUT_TOKENS|exceeds the safe size|composed prompt exceeds|prompt token count .* exceeds|maximum context length|context too large|prefill context too large|reduce the length of (?:the )?(?:messages|input prompt)|request \(\d+ tokens\) exceeds the available context size|n_keep:\s*\d+\s*>=\s*n_ctx)\b/i.test(text)
  ) {
    return 'prompt_too_large';
  }
  return null;
}

function clientRequestFailureDetail(text: string): TrackingRunFailureDetail | null {
  if (
    /\bsource\.media_type\b[\s\S]*\bInvalid enum value\b[\s\S]*\bapplication\/pdf\b/i.test(text) ||
    /\bapplication\/pdf\b[\s\S]*\bexpected\b[\s\S]*\bimage\/(?:jpeg|png|gif|webp)\b/i.test(text)
  ) {
    return 'attachment_media_type_unsupported';
  }
  if (
    /\bfunction_declarations\[\d+\]\.name\b[\s\S]*\bInvalid function name\b/i.test(text)
  ) {
    return 'tool_schema_invalid';
  }
  if (/\bFailed to tokenize (?:the )?prompt\b/i.test(text)) {
    return 'prompt_tokenization_failed';
  }
  if (
    /["']?status["']?\s*:\s*404\b[\s\S]*\bFunction\s+["'][^"']+["']\s+Not found for account\b/i.test(text) ||
    /\bFunction\s+["'][^"']+["']\s+Not found for account\b[\s\S]*["']?status["']?\s*:\s*404\b/i.test(text)
  ) {
    return 'provider_resource_not_found';
  }
  return null;
}

function isUpstreamDetailText(text: string): boolean {
  return isUpstreamClientErrorText(text) ||
    /\b(stream disconnected before completion|(?:stream|upstream) idle timeout|no data received within configured window|response\.completed|Transport error: network error|Upstream request failed|websocket closed|socket connection was closed unexpectedly|tls handshake eof|Connection reset by (?:peer|server)|TLS close_notify|Broken pipe|remote host|远程主机强迫关闭|No route to host|Connection refused|ConnectionRefused|error sending request|Provider returned error|high demand|model is at capacity|selected model is at capacity|temporarily unavailable|upstream_error|http2: response body closed|peer closed connection|incomplete chunked read|Client network socket disconnected before secure TLS connection|Connection failed repeatedly|lost its connection to (?:the Anthropic API|the configured custom Anthropic endpoint)|Server error mid-response|empty or malformed response|Unexpected server error|Streaming response failed|Failed to process error response)\b/i
      .test(text);
}

function hasRegionNotSupportedProviderCode(text: string): boolean {
  return /\bunsupported_country_region_territory\b/i.test(text);
}

function isRegionNotSupportedText(text: string): boolean {
  return /\bCountry, region, or territory not supported\b/i.test(text) ||
    hasRegionNotSupportedProviderCode(text);
}

function isUpstreamClientErrorText(text: string): boolean {
  return isRegionNotSupportedText(text) ||
    /\b(statusCode[\"']?\s*:\s*(?:400|403|404)|400 Bad Request|403 Forbidden|404 Not Found|404 page not found|Not Found:\s*(?:404 page not found|Not Found)|NotFoundError|OpenAIException - \{\"detail\":\"Not Found\"\}|API Error:\s*(?:400|403)\b|Invalid Responses API request|gateway or proxy|validation error|literal_error|Invalid input|Type validation failed|data did not match any variant of untagged enum InputParam)\b/i
    .test(text);
}


function modelUnavailableDetail(text: string): TrackingRunFailureDetail | null {
  if (/\brequires a newer version of codex\b|\bunknown option [`'"]?--[\w-]+[`'"]?\b/i.test(text)) {
    return 'cli_version_incompatible';
  }
  if (/\bmodel is disabled\b/i.test(text)) return 'model_disabled';
  // A local model server (e.g. LM Studio, reached via opencode's own provider
  // config) is up but has no model loaded. Not a model we picked wrong — the
  // user must load a model in the local app first (`lms load`). User-action,
  // not an engine bug, so it should not sit in the opaque execution_failed
  // bucket. (#3408 P1)
  if (/\bno models loaded\b|\blms load\b/i.test(text)) return 'local_model_not_loaded';
  if (/\b(no endpoints found that support tool use|provider routing)\b/i.test(text)) {
    return 'provider_routing_error';
  }
  if (/\b(unsupported model\b|model .*not supported|not supported model\b|requested model is not supported|supported api model names|not supported when using codex)\b/i.test(text)) {
    return 'model_not_supported';
  }
  if (/\b(model (?:is )?(?:unavailable|not available|unsupported|not found)|selected model is not available|not have access|no access|model .*not found|no healthy deployments|model .*not in (?:the )?allowed list)\b/i.test(text)) {
    return 'model_not_found';
  }
  return null;
}

function wasBlockedByModelCapabilityPreflight(
  events: RunEventForFailureClassification[] | undefined,
): boolean {
  return (events ?? []).some((event) => {
    if (event.event !== 'diagnostic' || !event.data || typeof event.data !== 'object') {
      return false;
    }
    const data = event.data as Record<string, unknown>;
    return (
      data.type === 'model_capability_preflight' &&
      data.status === 'incompatible'
    );
  });
}

function authDetail(text: string): TrackingRunFailureDetail {
  if (/\brefresh token (?:was )?(?:already used|expired|invalid|revoked)|access token could not be refreshed|\brefresh_token_(?:reused|expired|invalidated)\b/i
    .test(text)) {
    return 'refresh_token_reused';
  }
  if (/\b(stale local profile|different or stale local profile|stale or expired auth state|stale.*credential|stale.*profile)\b/i
    .test(text)) {
    return 'stale_profile';
  }
  if (/\bcredentials from a different local environment\b/i.test(text)) {
    return 'stale_profile';
  }
  if (/\binvalid api key|api key.*invalid\b/i.test(text)) {
    return 'invalid_api_key';
  }
  if (/\bmissing environment variable: `?[A-Z0-9_]*(?:API_)?KEY`?|api key.*missing|credentials? (?:are )?missing\b/i
    .test(text)) {
    return 'missing_api_key';
  }
  return 'auth_required';
}

function upstreamClientErrorDetail(text: string): TrackingRunFailureDetail {
  // Only the provider's explicit region denial gets S30. A bare 403, proxy
  // rejection, or request-shape error keeps the existing client-error detail.
  return isRegionNotSupportedText(text)
    ? 'region_not_supported'
    : 'upstream_client_error';
}

function upstreamDetail(text: string): TrackingRunFailureDetail {
  if (/\b(no endpoints found that support tool use|provider routing)\b/i.test(text)) {
    return 'provider_routing_error';
  }
  if (/\bhigh demand|temporary errors|model is at capacity|selected model is at capacity\b/i.test(text)) return 'provider_high_demand';
  if (/\b(stream disconnected before completion|(?:stream|upstream) idle timeout|no data received within configured window|response\.completed|websocket closed|socket connection was closed unexpectedly|connection reset|ConnectionRefused|tls handshake eof|tls close_notify|broken pipe|peer closed connection|remote host|远程主机强迫关闭|http2: response body closed|incomplete chunked read|Client network socket disconnected before secure TLS connection|Connection failed repeatedly|lost its connection to (?:the Anthropic API|the configured custom Anthropic endpoint)|Server error mid-response|empty or malformed response|Streaming response failed)\b/i
    .test(text)) {
    return 'stream_disconnected';
  }
  if (isUpstreamClientErrorText(text)) return upstreamClientErrorDetail(text);
  if (/\b(?:http|status|error|response)(?:[ _-]?code)?[\s:=#-]*5\d\d\b|\b5\d\d\s+(?:bad gateway|service unavailable|internal server error|gateway timeout)|\b(5xx|bad gateway|gateway timeout|internal server error|service unavailable|upstream[ _-](?:error|unavailable)|provider (?:error|unavailable)|overloaded|Unexpected server error|Failed to process error response)\b/i
    .test(text)) {
    return 'upstream_5xx';
  }
  return 'network_error';
}

// Signals that mean the agent process aborted abnormally (segfault, abort,
// illegal instruction, trap, bus error). Distinct from SIGKILL (OOM / forced
// kill) and SIGTERM (graceful shutdown / cancel). None of these are timeouts.
const PROCESS_CRASH_SIGNALS = new Set([
  'SIGSEGV',
  'SIGABRT',
  'SIGILL',
  'SIGTRAP',
  'SIGBUS',
]);

/**
 * The signals a child never chooses: the OS or an operator ended it. Read from
 * either the normalized error code or the raw status, because a run can carry
 * the signal without ever getting an `AGENT_SIGNAL_*` code stamped on it.
 */
function forcedSignalName(errorCode: string, signal: unknown): string | null {
  const named = errorCode.startsWith('AGENT_SIGNAL_')
    ? errorCode.slice('AGENT_SIGNAL_'.length)
    : typeof signal === 'string'
      ? signal
      : '';
  if (!named) return null;
  if (named === 'SIGKILL' || PROCESS_CRASH_SIGNALS.has(named)) return named;
  return null;
}

// Classifies a run that died from an OS signal or an interrupt exit code
// (130 = 128 + SIGINT). Returns null when the failure is not signal/interrupt
// shaped so the caller can fall through to the generic exit-code bucket.
//
// Earlier classifier branches already claim the cases where the failure text
// carries richer meaning than the bare signal: an inactivity-driven SIGTERM is
// caught by the timeout branch above, and a SIGINT/exit-130 whose text names a
// stream disconnect is caught by the upstream branch. By the time control
// reaches here a signal is the strongest evidence we have, so map it to a
// non-retryable process_exit instead of laundering it into a retryable timeout.
function signalInterruptClassification(
  errorCode: string,
  text: string,
  retryableHint: boolean | undefined,
  /**
   * The signal when the caller already knows it. A killed run does NOT reliably
   * carry an `AGENT_SIGNAL_*` code — a real `kill -9` lands as
   * `AGENT_EXECUTION_FAILED` with the signal only on `status.signal` — so the
   * code alone is not enough to recognize one.
   */
  signalOverride?: string | null,
): RunFailureClassification | null {
  const isInterruptExit = errorCode === 'AGENT_EXIT_130';
  const signal = errorCode.startsWith('AGENT_SIGNAL_')
    ? errorCode.slice('AGENT_SIGNAL_'.length)
    : (signalOverride ?? '');
  if (!signal && !isInterruptExit) return null;

  if (signal === 'SIGKILL') {
    return classification('process_exit', 'signal_killed', 'child_close', false, 'none');
  }
  if (PROCESS_CRASH_SIGNALS.has(signal)) {
    return classification('process_exit', 'process_crashed', 'child_close', false, 'none');
  }
  if (isProcessCrashText(text)) {
    return classification('process_exit', 'process_crashed', 'child_close', false, 'none');
  }
  if (signal === 'SIGINT' || isInterruptExit) {
    // Defensive: the upstream branch above already claims disconnect text, but
    // re-check so a reordering can never silently bury a cancelled stream.
    if (isUpstreamDetailText(text)) {
      return classification(
        'upstream_unavailable',
        upstreamDetail(text),
        'first_token_wait',
        retryableHint ?? true,
        'retry',
      );
    }
    return classification('process_exit', 'interrupted', 'child_close', false, 'none');
  }
  // SIGTERM (graceful shutdown / cancel) and any other signal. Inactivity-driven
  // SIGTERMs were already claimed by the timeout branch above, so reaching here
  // means there is no timeout evidence: treat as a non-retryable termination.
  return classification('process_exit', 'terminated_unknown', 'child_close', false, 'none');
}

function toolErrorDetail(text: string): TrackingRunFailureDetail {
  if (isPluginArtifactMissingText(text)) return 'plugin_artifact_missing';
  return 'tool_error';
}

function processExitDetail(
  errorCode: string,
  text: string,
): TrackingRunFailureDetail {
  if (isCliNotInstalledText(text) || errorCode === 'AGENT_UNAVAILABLE') {
    return 'cli_not_installed';
  }
  if (isGitBashMissingText(text)) {
    return 'git_bash_missing';
  }
  if (/\bspawn failed: spawn ENOEXEC\b/i.test(text)) return 'spawn_enoexec';
  if (/\bspawn failed: spawn EBADF\b/i.test(text)) return 'spawn_ebadf';
  if (/\bspawn failed: spawn EPERM\b/i.test(text)) return 'spawn_eperm';
  if (isSpawnFailureText(text)) return 'spawn_failed';
  if (/\bstdin: write EOF\b/i.test(text)) return 'stdin_write_eof';
  if (isProcessCrashText(text)) return 'process_crashed';
  if (isAgentConfigInvalidText(text)) return 'agent_config_invalid';
  if (isFabricatedRoleMarkerText(text)) return 'fabricated_role_marker';
  if (isAgentProtocolErrorText(text)) {
    return 'agent_protocol_error';
  }
  if (errorCode.startsWith('AGENT_EXIT_')) return 'exit_code';
  if (errorCode === 'AGENT_TERMINATED_UNKNOWN') return 'terminated_unknown';
  if (errorCode === 'AGENT_EXECUTION_FAILED') return 'execution_failed';
  return 'unknown';
}

function isProcessCrashText(text: string): boolean {
  return /\bBun v\d+\.\d+\.\d+\b[\s\S]*\b(oh no: Bun has crashed|panic\(|Illegal instruction|Segmentation fault)\b/i
    .test(text) ||
    /\b(?:exit status )?0xc0000409\b/i
    .test(text);
}

// The child binary executed an instruction this CPU does not implement — in
// practice a Bun-compiled agent built for AVX2 running on a
// CPU without it (Intel Atom/Celeron/Pentium N-series through 2021, and
// AVX-but-not-AVX2 Sandy/Ivy Bridge cores). Matched only on signals that
// prove the unsupported-CPU case: `no_avx2` is the CPU-feature line Bun's
// crash banner prints on such machines.
// A bare "Illegal instruction" line is deliberately NOT matched: any
// unrelated SIGILL (a runtime bug on an AVX2-capable machine) would then be
// mislabeled as a processor limitation and lose its retry. The same binary on
// the same CPU fails deterministically, so cpu_unsupported must never be
// auto-retried.
function isCpuUnsupportedCrashText(text: string): boolean {
  return /\bno_avx2\b/i.test(text);
}

// The daemon emits a `runtime_close` diagnostic into the run's event stream at
// finalize time (see `deriveRpcCloseReason` in server.ts) carrying the mechanism
// that ended the child as `rpc_close_reason`. When the agent-level error code is
// the generic `AGENT_EXECUTION_FAILED` and no text pattern matched, this close
// reason is the only remaining signal that distinguishes a mid-stream agent
// error from a bare non-zero exit from an ACP fatal — so we surface it instead
// of collapsing all three into one opaque `execution_failed` bucket.
function readRuntimeCloseReason(
  events: RunEventForFailureClassification[] = [],
): string | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const rec = events[i];
    if (!rec || rec.event !== 'diagnostic') continue;
    const data = rec.data && typeof rec.data === 'object'
      ? rec.data as Record<string, unknown>
      : null;
    if (data?.type === 'runtime_close' && typeof data.rpc_close_reason === 'string') {
      return data.rpc_close_reason;
    }
  }
  return null;
}

/**
 * True when the DAEMON itself declared this run timed out.
 *
 * Invariant: a verdict the daemon reached on its own survives without its own
 * prose. The ACP stage watchdog decides a stage is over and kills the child —
 * nothing upstream reported anything — and it stamps that decision as
 * `error.details.kind === 'acp_stage_timeout'` (see `agent-protocol/acp/session.ts`).
 * Reading the marker rather than regex-matching the sentence it happened to
 * write is what stops a reworded, wrapped, localized or dropped message from
 * silently re-filing a watchdog kill as an opaque `process_exit / exit_code` —
 * which is `retryable: false` / `user_action: 'none'`, the one verdict this
 * failure must never get, since a retry is its entire remedy.
 *
 * The value is matched exactly, and it is namespaced to the mechanism that
 * writes it. `error.details` is NOT a daemon-private slot — `fail()` copies an
 * agent's JSON-RPC `error.data` straight into it — so the marker's protection
 * comes from being a name no upstream payload emits, not from the slot being
 * unreachable. A generic `kind: 'timeout'`, which any vendor SDK might send for
 * its own timeout, would have been read here as a watchdog kill that never
 * happened, and would additionally have outranked the forced-signal guard below.
 *
 * This is collision resistance, not authentication: an adapter that deliberately
 * sent `kind: 'acp_stage_timeout'` would still be believed. Making the verdict
 * unforgeable requires carrying it in a field agent payload can never reach —
 * see the note on `fail()` in `agent-protocol/acp/session.ts`.
 */
function hasDaemonTimeoutVerdict(
  events: RunEventForFailureClassification[] = [],
): boolean {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const rec = events[i];
    if (!rec || rec.event !== 'error') continue;
    const payload = rec.data && typeof rec.data === 'object'
      ? rec.data as Record<string, unknown>
      : null;
    const nested = payload?.error && typeof payload.error === 'object'
      ? payload.error as Record<string, unknown>
      : null;
    const details = nested?.details && typeof nested.details === 'object'
      ? nested.details as Record<string, unknown>
      : null;
    if (details?.kind === 'acp_stage_timeout') return true;
  }
  return false;
}

// Promote the opaque `execution_failed` detail to the specific close reason when
// one of the three currently-unclassified shapes is present. Every other reason
// (and a missing diagnostic) keeps the opaque label so the bucket never silently
// absorbs a reason we haven't reasoned about.
function executionFailedDetail(
  events: RunEventForFailureClassification[] | undefined,
): TrackingRunFailureDetail {
  switch (readRuntimeCloseReason(events)) {
    case 'stream_error':
      return 'stream_error';
    case 'exit_nonzero':
      return 'exit_nonzero';
    case 'fatal_rpc_error':
      return 'fatal_rpc_error';
    default:
      return 'execution_failed';
  }
}

/**
 * Whether a terminal failure can be recovered by RESUMING the agent's existing
 * CLI session (continue from where it left off) rather than restarting from
 * scratch. True only for transient mid-stream interruptions — an upstream drop
 * or an inactivity timeout — where any work already committed to the session is
 * worth continuing. Deliberately excludes process crashes, OOM kills,
 * auth/balance/prompt-size and any other non-transient cause: resuming those
 * would just reproduce the failure. The caller additionally gates on the
 * runtime actually supporting CLI session resume and on holding a session id.
 */
export function isResumableFailure(
  failure: RunFailureClassification | undefined,
): boolean {
  if (!failure?.retryable) return false;
  if (
    failure.failure_category === 'upstream_unavailable' &&
    (
      failure.failure_detail === 'stream_disconnected' ||
      failure.failure_detail === 'upstream_5xx' ||
      failure.failure_detail === 'network_error' ||
      failure.failure_detail === 'provider_high_demand' ||
      failure.failure_detail === 'provider_routing_error'
    )
  ) {
    return true;
  }
  if (
    failure.failure_category === 'timeout' &&
    failure.failure_detail === 'inactivity_timeout'
  ) {
    return true;
  }
  return false;
}

function classification(
  failure_category: TrackingRunFailureCategory,
  failure_detail: TrackingRunFailureDetail,
  failure_stage: TrackingRunFailureStage,
  retryable: boolean,
  user_action: TrackingRunFailureUserAction,
  options: {
    structuredProviderEvidence?: boolean;
    evidenceLevel?: TrackingRunEvidenceLevel;
  } = {},
): RunFailureClassification {
  const policy = [
    'hard_quota',
    'model_window_limit',
    'membership_concurrency_limit',
    'credential_in_use',
  ].includes(failure_detail);
  const localModel = [
    'cli_version_incompatible',
    'local_model_not_loaded',
  ].includes(failure_detail);
  const clientRequest = [
    'attachment_media_type_unsupported',
    'tool_schema_invalid',
    'prompt_tokenization_failed',
    'provider_resource_not_found',
  ].includes(failure_detail);
  const transport = !options.structuredProviderEvidence && [
    'stream_disconnected',
    'network_error',
  ].includes(failure_detail);
  const provider = (failure_category === 'model_unavailable' && !localModel)
    || (failure_category === 'upstream_unavailable' && !transport && !clientRequest)
    || (failure_category === 'rate_limit' && !policy);
  const environment = [
    'auth_required', 'stale_profile', 'refresh_token_reused', 'missing_api_key',
    'invalid_api_key', 'cli_not_installed', 'git_bash_missing',
    'agent_config_invalid', 'cpu_unsupported', 'host_policy_block',
    'local_storage_failure', 'certificate_failure', 'proxy_configuration',
    'network_configuration',
  ].includes(failure_detail) || localModel;
  const product = [
    'agent_protocol_error', 'acp_frame_too_large', 'bundled_binary_missing', 'empty_output', 'fabricated_role_marker',
    'permission_request_not_found', 'plugin_artifact_missing',
  ].includes(failure_detail) || clientRequest || failure_category === 'prompt_too_large';
  const failure_mechanism: TrackingRunFailureMechanism = policy
    ? 'policy_rejection'
    : provider
      ? 'provider_rejection'
      : transport
        ? 'transport_failure'
      : failure_detail === 'acp_frame_too_large'
        ? 'frame_too_large'
        : failure_detail === 'agent_protocol_error'
          ? 'protocol_violation'
        : failure_category === 'empty_output'
          ? 'empty_completion'
          : failure_category === 'timeout'
            ? failure_detail === 'inactivity_timeout'
              ? 'stream_idle_timeout'
              : failure_stage === 'post_tool_resume'
                ? 'post_tool_resume_timeout'
                : 'acp_response_deadline'
          : failure_category === 'tool_error'
              ? 'tool_execution_failure'
              : failure_detail === 'interrupted'
                ? 'unknown'
              : failure_category === 'process_exit'
                ? 'child_exit'
                : 'unknown';
  const failure_domain: TrackingRunFailureDomain = policy
    ? 'policy_admission'
    : provider
      ? 'provider_control_plane'
      : transport
        ? 'cross_boundary'
      : environment
        ? 'client_environment'
        : product
          ? 'client_product'
          : failure_category === 'timeout' || failure_category === 'process_exit'
            ? 'cross_boundary'
            : 'unknown';
  const inferredEvidenceLevel: TrackingRunEvidenceLevel = failure_detail === 'membership_concurrency_limit'
    ? 'structured_code'
    : failure_detail === 'interrupted'
      ? 'lifecycle_signal'
    : transport
      ? 'legacy_text'
    : provider
      ? options.structuredProviderEvidence ? 'structured_code' : 'legacy_text'
      : failure_detail === 'agent_protocol_error' || failure_detail === 'acp_frame_too_large'
        ? 'protocol_error'
        : failure_category === 'timeout'
          ? 'lifecycle_signal'
            : failure_detail === 'bundled_binary_missing' || environment
              ? 'stderr_fallback'
              : ['fatal_rpc_error', 'stream_error', 'exit_nonzero'].includes(failure_detail)
            ? 'close_reason'
            : failure_detail === 'unknown'
              ? 'unknown'
              : 'legacy_text';
  const evidence_level = options.evidenceLevel ?? inferredEvidenceLevel;
  const repair_owner: TrackingRunRepairOwner = failure_domain === 'policy_admission'
    ? 'policy_owner'
    : failure_domain === 'provider_control_plane'
      ? 'provider_owner'
      : failure_domain === 'client_environment'
        ? 'client_environment'
        : failure_domain === 'client_product'
          ? 'open_design'
          : failure_domain === 'cross_boundary'
            ? 'shared_boundary'
            : 'unknown';
  return {
    failure_category,
    failure_detail,
    failure_stage,
    failure_mechanism,
    failure_domain,
    evidence_level,
    repair_owner,
    admission_status: 'unknown',
    classifier_version: 'run-failure-v3',
    retryable,
    user_action,
  };
}

function classifyRunFailureBase(
  input: RunFailureClassificationInput,
): RunFailureClassification | undefined {
  if (input.result === 'success') return undefined;
  const events = terminalAttemptEvents(input.events);
  if (input.result === 'cancelled') {
    const cancelOrigin = input.cancelOrigin ?? 'unknown';
    return {
      // Preserve the legacy category/detail for dashboard compatibility.
      // `cancel_origin` is the authoritative SLO eligibility signal.
      failure_category: 'user_cancel',
      failure_detail: 'user_cancelled',
      failure_stage: inferFailureStageFromEvents(events, 'first_token_wait'),
      retryable: false,
      user_action: 'none',
      cancel_origin: cancelOrigin,
      terminal_trigger: cancelOrigin,
    };
  }

  const errorCode = normalizeCode(input.errorCode ?? input.status.errorCode);
  if (errorCode === 'OD_NEXT_TASK_BLOCKED') {
    // The host rejected completion, but this does not establish why the model
    // failed to satisfy the task contract. Do not infer a provider fault or a
    // child crash from the blocked reason text (the process may exit zero).
    return {
      ...classification('process_exit', 'execution_failed', 'finalize', false, 'none', {
        evidenceLevel: 'structured_code',
      }),
      failure_mechanism: 'unknown',
      failure_domain: 'unknown',
      repair_owner: 'unknown',
    };
  }
  const text = collectFailureText({ ...input, events });
  const retryableHint = latestRetryable(events);
  // Compute once; used both for the early empty_output guard below and for the
  // fatal_rpc_error promotion later in this function.
  const runtimeCloseReason = readRuntimeCloseReason(events);
  // The daemon's own watchdog verdict, read structurally. Computed here beside
  // the other once-only signals because two branches consult it: the forced
  // signal guard below (a watchdog kill IS a signal, and the reason it was
  // killed outranks the bare signal) and the timeout branch itself.
  const daemonTimeoutVerdict = hasDaemonTimeoutVerdict(events);

  if (errorCode === 'DAEMON_RESTARTED') {
    return classification(
      'process_exit',
      'interrupted',
      'finalize',
      true,
      'retry',
    );
  }

  // F11c/F11d — per-run credential injection failures. All structured
  // (`run.errorCode` set by the daemon before any child ran), so evidence is
  // `structured_code`. `SECRET_MISSING:<name>` / `SECRET_INVALID:<name>` carry
  // the env name as a literal suffix; prefix-match.
  if (errorCode === 'HUB_UNAVAILABLE') {
    return classification(
      'upstream_unavailable',
      'hub_unavailable',
      'session_init',
      true,
      'retry',
      { evidenceLevel: 'structured_code' },
    );
  }
  if (errorCode.startsWith('SECRET_MISSING')) {
    return classification(
      'auth',
      'missing_api_key',
      'session_init',
      false,
      'configure_secret',
      { evidenceLevel: 'structured_code' },
    );
  }
  if (errorCode.startsWith('SECRET_INVALID')) {
    return classification(
      'auth',
      'invalid_api_key',
      'session_init',
      false,
      'configure_secret',
      { evidenceLevel: 'structured_code' },
    );
  }
  // P1 — credential scopes: the route refused (`BLOCKED_CREDENTIAL_SCOPE:<reason>`)
  // or a provider credential has no runtime. A human binds or fixes the
  // credential; only a transient `route_unavailable` is worth retrying.
  if (errorCode.startsWith('BLOCKED_CREDENTIAL_SCOPE')) {
    return classification(
      'auth',
      'missing_api_key',
      'session_init',
      errorCode === 'BLOCKED_CREDENTIAL_SCOPE:route_unavailable',
      'configure_secret',
      { evidenceLevel: 'structured_code' },
    );
  }
  // #89 — one live run per shared rotating login: the other user's run holds
  // it. A local admission policy, not an auth fault; retry once it ends.
  if (errorCode.startsWith('CREDENTIAL_LOGIN_IN_USE')) {
    return classification(
      'rate_limit',
      'credential_in_use',
      'session_init',
      true,
      'retry',
      { evidenceLevel: 'structured_code' },
    );
  }
  if (errorCode.startsWith('PROVIDER_RUNTIME_UNAVAILABLE')) {
    return classification(
      'auth',
      'missing_api_key',
      'session_init',
      false,
      'configure_secret',
      { evidenceLevel: 'structured_code' },
    );
  }
  // F15 — user login files (`LOGIN_*:<agentId>`): auth, never retryable; the
  // user re-pushes from a signed-in machine (`od auth push <agent>`).
  if (errorCode.startsWith('LOGIN_MISSING') || errorCode.startsWith('LOGIN_DISABLED')) {
    return classification(
      'auth',
      'missing_api_key',
      'session_init',
      false,
      'configure_secret',
      { evidenceLevel: 'structured_code' },
    );
  }
  if (errorCode.startsWith('LOGIN_EXPIRED')) {
    return classification(
      'auth',
      'refresh_token_reused',
      'session_init',
      false,
      'configure_secret',
      { evidenceLevel: 'structured_code' },
    );
  }
  if (errorCode.startsWith('LOGIN_INVALID') || errorCode.startsWith('LOGIN_FILE_INVALID') || errorCode.startsWith('LOGIN_FILE_TAMPERED')) {
    return classification(
      'auth',
      'invalid_api_key',
      'session_init',
      false,
      'configure_secret',
      { evidenceLevel: 'structured_code' },
    );
  }
  if (
    errorCode === 'RUNTIME_KEY_REJECTED' ||
    errorCode === 'RUNTIME_KEY_REQUIRED' ||
    errorCode === 'RUN_ACTOR_REQUIRED'
  ) {
    return classification(
      'auth',
      'auth_required',
      'session_init',
      false,
      'login',
      { evidenceLevel: 'structured_code' },
    );
  }

  // AGENT_AUTH_REQUIRED can itself be derived from a noisy stderr corpus. The
  // provider's stable machine code is stronger than nearby OAuth/login recovery
  // chatter, but forced process signals below remain stronger than any text.
  const regionAuthConflict = (
    errorCode === 'AGENT_AUTH_REQUIRED' ||
    errorCode === 'UNAUTHORIZED'
  ) && hasRegionNotSupportedProviderCode(text);
  if (
    (
      errorCode === 'AGENT_AUTH_REQUIRED' ||
      errorCode === 'UNAUTHORIZED'
    ) &&
    !regionAuthConflict
  ) {
    return classification(
      'auth',
      authDetail(text),
      'session_init',
      false,
      'login',
      [
        'AGENT_AUTH_REQUIRED',
        'UNAUTHORIZED',
      ].includes(errorCode ?? '')
        ? { evidenceLevel: 'structured_code' }
        : {},
    );
  }

  /*
   * A forced signal is a STRUCTURAL fact — the child did not report it, the OS
   * or an operator ended the process — so no amount of leftover stderr can
   * explain it away. Claimed here, ahead of every text heuristic below.
   *
   * Found on a real run (2026-08-27): `kill -9` on the agent child produced
   * `signal: SIGKILL, exitCode: null`, and the classifier answered
   * `auth / stale_profile` because a half-written line about local profiles
   * happened to be in the buffer. The chat card then told the user to run
   * `/login` — sending them to fix something that was never broken.
   *
   * `signalInterruptClassification` already carries the right reasoning ("a
   * signal is the strongest evidence we have"); it just sat 300 lines too late
   * to win. Deliberately narrow:
   *  · only SIGKILL and the crash signals — SIGTERM/SIGINT genuinely accompany
   *    graceful shutdown and interrupts, where the text does carry more meaning;
   *  · timeout still wins, because the daemon's watchdog writes its own reason
   *    before escalating to a kill, and WHY it was killed beats the bare signal.
   */
  const forcedSignal = forcedSignalName(errorCode, input.status.signal);
  if (
    forcedSignal &&
    !isTimeoutText(text) &&
    errorCode !== 'TIMEOUT' &&
    !daemonTimeoutVerdict
  ) {
    const forced = signalInterruptClassification(errorCode, text, retryableHint, forcedSignal);
    if (forced) return forced;
  }

  if (regionAuthConflict && !daemonTimeoutVerdict) {
    return classification(
      'upstream_unavailable',
      'region_not_supported',
      inferFailureStageFromEvents(events, 'first_token_wait'),
      false,
      'none',
    );
  }

  const promptSizeDetail = promptTooLargeDetail(text);
  if (errorCode === 'AGENT_PROMPT_TOO_LARGE' || promptSizeDetail) {
    return classification(
      'prompt_too_large',
      promptSizeDetail ?? 'prompt_too_large',
      'prompt_send',
      false,
      'reduce_context',
      errorCode === 'AGENT_PROMPT_TOO_LARGE'
        ? { evidenceLevel: 'structured_code' }
        : {},
    );
  }

  const modelDetail = modelUnavailableDetail(text);
  if (modelDetail) {
    return classification(
      'model_unavailable',
      modelDetail,
      modelDetail === 'cli_version_incompatible' &&
        wasBlockedByModelCapabilityPreflight(events)
        ? 'preflight'
        : 'model_select',
      false,
      'switch_model',
      {},
    );
  }

  const clientRequestDetail = clientRequestFailureDetail(text);
  if (clientRequestDetail) {
    return classification(
      'upstream_unavailable',
      clientRequestDetail,
      'prompt_send',
      false,
      'none',
    );
  }

  // A `--resume <id>` whose stored session no longer resolves (Claude's 30-day
  // cleanupPeriodDays prune, a CLAUDE_CONFIG_DIR change, a cwd/worktree change,
  // or a prior run killed before the session was flushed). The daemon already
  // clears the stale id so the next turn starts fresh — this is a recoverable
  // session-lifecycle failure, not an opaque engine crash, so name it and mark
  // it retryable instead of letting it sit in execution_failed. (#3408 P1)
  if (isSessionResumeExpiredText(text)) {
    return classification(
      'process_exit',
      'session_resume_expired',
      'session_init',
      true,
      'retry',
    );
  }

  // Concurrent refreshes of one stored OAuth credential: a second agent process
  // (or a `claude login` run by hand) held the refresh lock, so this run's
  // refresh aborted before a request was ever sent.
  //
  // Claimed ahead of every auth branch below on purpose. The agent's message
  // ends "…or sign in again", and `auth` is fixed at `retryable: false` /
  // `user_action: 'login'` — so reaching that verdict would tell the user to
  // re-authenticate a credential that is perfectly valid, and strand the run.
  // Claimed ahead of the `process_exit` fallbacks for the opposite reason:
  // there it lands on `exit_nonzero`, which `transientSuppressedReason` refuses
  // as a non-retryable category, which is how this surfaces today — a dead-end
  // failure card for a condition the agent itself describes as transient.
  //
  // Nothing streamed and no tool ran at `session_init`, so the replay is safe
  // and the side-effect gates in the retry policy stay satisfied.
  if (isTransientCredentialRefreshText(text)) {
    return classification(
      'process_exit',
      'credential_refresh_contention',
      'session_init',
      true,
      'retry',
    );
  }

  if (errorCode === 'AGENT_UNAVAILABLE') {
    return classification(
      'process_exit',
      'cli_not_installed',
      'spawn',
      false,
      'install_cli',
    );
  }

  if (isBundledBinaryMissingText(text)) {
    return classification(
      'process_exit',
      'bundled_binary_missing',
      'spawn',
      false,
      'none',
    );
  }

  const serviceFailure = classifyAgentServiceFailure(text);
  const environmentDetail = clientEnvironmentFailureDetail(text);
  const hasStructuredServiceCode = [
    'RATE_LIMITED',
    'UPSTREAM_UNAVAILABLE',
    'AGENT_CONNECTION_DROPPED',
  ].includes(errorCode ?? '');
  if (environmentDetail && !hasStructuredServiceCode) {
    return classification(
      'process_exit',
      environmentDetail,
      'spawn',
      false,
      'none',
    );
  }

  if (isCliNotInstalledText(text)) {
    return classification(
      'process_exit',
      'cli_not_installed',
      'spawn',
      false,
      'install_cli',
    );
  }

  if (isGitBashMissingText(text)) {
    return classification(
      'process_exit',
      'git_bash_missing',
      'spawn',
      false,
      'install_cli',
    );
  }

  if (isAgentConfigInvalidText(text)) {
    return classification(
      'process_exit',
      'agent_config_invalid',
      'session_init',
      false,
      'fix_config',
    );
  }

  if (isSpawnFailureText(text)) {
    return classification(
      'process_exit',
      processExitDetail(errorCode, text),
      'spawn',
      false,
      'install_cli',
    );
  }

  if (isAcpFrameTooLargeText(text)) {
    return classification(
      'process_exit',
      'acp_frame_too_large',
      inferFailureStageFromEvents(events, 'child_close'),
      false,
      'none',
    );
  }

  // A JSON-RPC protocol failure (Codex's app-server transport): transient.
  if (isAgentProtocolErrorText(text)) {
    return classification(
      'process_exit',
      processExitDetail(errorCode, text),
      'child_close',
      retryableHint ?? true,
      retryableHint === false ? 'none' : 'retry',
    );
  }

  // Whose credential failed, asked before what kind of failure it was.
  //
  // The `auth` verdict below prescribes `user_action: 'login'`, and the web
  // renders that as a sign-in the user is expected to perform. It is only true
  // of a credential the daemon can reach — the agent's own. But this classifier
  // reads one flat blob: `collectFailureText`
  // (:177) folds `stderr` events into the corpus (:188), so a `gh`, `npm`,
  // `curl` or MCP credential the agent tripped over mid-run arrives here
  // wearing the same words. Sending the user to sign in for that is asking them
  // to do something that cannot work.
  //
  // Landed on `tool_error` rather than left to fall through: `tool_error` is
  // already where self-identifying tool credential failures go, so this joins
  // the existing landing instead of inventing a code. `user_action` is
  // `'none'` because a missing credential does not fix itself on retry, and the
  // generic card hands the tool's own line — the one that names what to fix —
  // back to the user.
  if (reportsToolPrincipalAuthFailure(text)) {
    return classification(
      'tool_error',
      'tool_error',
      'tool_execution',
      false,
      'none',
    );
  }

  if (!regionAuthConflict && (serviceFailure === 'AGENT_AUTH_REQUIRED' || isAuthDetailText(text))) {
    return classification(
      'auth',
      authDetail(text),
      'session_init',
      false,
      'login',
    );
  }

  if (errorCode === 'RATE_LIMITED' || serviceFailure === 'RATE_LIMITED' || isHardQuotaText(text) || isRateLimitText(text)) {
    // Checked BEFORE the hard-quota reading: rolling per-model windows often
    // include "…usage limit…", which `isHardQuotaText` matches, so without
    // this branch a self-resetting window is reported as an exhausted quota —
    // non-retryable, and counted against reliability as a real failure.
    if (isModelWindowLimitFailure(text)) {
      return classification(
        'rate_limit',
        'model_window_limit',
        'session_init',
        true,
        'retry',
      );
    }
    const hardQuota = isHardQuotaText(text);
    const retryable = hardQuota ? false : (retryableHint ?? true);
    return classification(
      'rate_limit',
      hardQuota ? 'hard_quota' : 'rate_limit_429',
      'session_init',
      retryable,
      retryable ? 'retry' : 'none',
      { structuredProviderEvidence: errorCode === 'RATE_LIMITED' },
    );
  }

  if (
    errorCode !== 'TIMEOUT' &&
    !daemonTimeoutVerdict &&
    (
      errorCode === 'UPSTREAM_UNAVAILABLE' ||
      errorCode === 'AGENT_CONNECTION_DROPPED' ||
      serviceFailure === 'UPSTREAM_UNAVAILABLE' ||
      isUpstreamDetailText(text)
    )
  ) {
    const structuredProviderEvidence =
      errorCode === 'UPSTREAM_UNAVAILABLE' ||
      errorCode === 'AGENT_CONNECTION_DROPPED';
    const upstreamClientError =
      isUpstreamClientErrorText(text);
    // A provider/SDK 4xx or request-shape rejection will deterministically fail
    // again with the same payload. Do not let a coarse SDK isRetryable=true hint
    // override the text-level client-error evidence.
    const retryable = upstreamClientError ? false : retryableHint ?? true;
    return classification(
      'upstream_unavailable',
      upstreamClientError ? upstreamClientErrorDetail(text) : upstreamDetail(text),
      inferFailureStageFromEvents(events, 'first_token_wait'),
      retryable,
      retryable ? 'retry' : 'none',
      { structuredProviderEvidence },
    );
  }

  // Prefer the structured rpc_close_reason=empty_output signal over text
  // heuristics — but only after RATE_LIMITED, UPSTREAM_UNAVAILABLE, and other
  // structured-code branches above have had a chance to claim the run. A child
  // that exits cleanly after a provider rate-limit rejection may still carry
  // rpc_close_reason=empty_output; the structured error code is the authoritative
  // signal in that case, not the close reason.
  if (runtimeCloseReason === 'empty_output') {
    return classification(
      'empty_output',
      'empty_output',
      inferFailureStageFromEvents(events, 'first_token_wait'),
      retryableHint ?? true,
      'retry',
    );
  }

  if (isEmptyOutputText(text)) {
    return classification(
      'empty_output',
      'empty_output',
      inferFailureStageFromEvents(events, 'first_token_wait'),
      retryableHint ?? true,
      'retry',
    );
  }

  if (isTimeoutText(text) || errorCode === 'TIMEOUT' || daemonTimeoutVerdict) {
    const retryable = retryableHint ?? true;
    const inactivityTimeout = /inactivity|stalled|hung|no new output|without emitting any new output/i.test(text);
    // `attachAcpSession`'s stage watchdog fails the turn with
    // `ACP <stage> timed out after <n>ms` and then kills the child, so the run
    // surfaces the child's exit code instead of a stall code. Without this
    // trigger the terminal reads as a bare AGENT_EXIT_130 — indistinguishable
    // from a user interrupt and attribute the failure to the wrong watchdog.
    //
    // The structured verdict counts too: it is emitted by that same watchdog
    // and by nothing else, so the trigger keeps naming the watchdog even when
    // the sentence it wrote is gone.
    const acpStageTimeout =
      daemonTimeoutVerdict || /\bACP\b[^\n]*timed out after \d+\s*ms/i.test(text);
    const terminalTrigger: TrackingRunTerminalTrigger | undefined =
      /without emitting a first output/i.test(text)
        ? 'first_output_deadline'
        : inactivityTimeout
          ? 'inactivity_watchdog'
          : acpStageTimeout
            ? 'acp_stage_timeout'
            : undefined;
    return {
      ...classification(
        'timeout',
        inactivityTimeout ? 'inactivity_timeout' : 'timeout',
        inferFailureStageFromEvents(events, 'first_token_wait'),
        retryable,
        retryable ? 'retry' : 'none',
      ),
      ...(terminalTrigger ? { terminal_trigger: terminalTrigger } : {}),
    };
  }

  if (isToolErrorText(text)) {
    const retryable = retryableHint ?? !isPluginArtifactMissingText(text);
    return classification(
      'tool_error',
      toolErrorDetail(text),
      isPluginArtifactMissingText(text) ? 'artifact_write' : 'tool_execution',
      retryable,
      retryable ? 'retry' : 'none',
    );
  }

  if (isFabricatedRoleMarkerText(text)) {
    const retryable = retryableHint ?? true;
    return classification(
      'process_exit',
      'fabricated_role_marker',
      'child_close',
      retryable,
      retryable ? 'retry' : 'none',
    );
  }

  if (isPermissionRequestNotFoundText(text)) {
    const retryable = retryableHint ?? true;
    return classification(
      'process_exit',
      'permission_request_not_found',
      'child_close',
      retryable,
      retryable ? 'retry' : 'none',
    );
  }

  // Must be checked BEFORE the fatal_rpc_error close-reason promotion below:
  // when the bundled agent binary dies of an illegal instruction before
  // readiness, an ACP fatal close reason alone would classify this as a
  // retryable fatal_rpc_error — but the retry re-runs the
  // same binary on the same CPU and deterministically fails again.
  if (isCpuUnsupportedCrashText(text)) {
    return classification(
      'process_exit',
      'cpu_unsupported',
      inferFailureStageFromEvents(events, 'session_init'),
      false,
      'none',
    );
  }

  // ACP fatal paths ask the host to terminate the child after the protocol
  // failure. The resulting exit/signal is therefore cleanup, not the cause.
  // Prefer the runtime_close reason once specific text classifiers above have
  // had a chance to claim auth, quota, upstream, prompt-size, and other known
  // failures. Unlike stream_error, fatal_rpc_error may have no structured SSE
  // error code at all, so it must also refine signal/unknown/exit fallbacks.
  if (
    runtimeCloseReason === 'fatal_rpc_error' &&
    (
      errorCode === 'AGENT_EXECUTION_FAILED' ||
      errorCode === 'AGENT_TERMINATED_UNKNOWN' ||
      errorCode.startsWith('AGENT_SIGNAL_') ||
      errorCode.startsWith('AGENT_EXIT_')
    )
  ) {
    const retryable = retryableHint ?? true;
    return classification(
      'process_exit',
      'fatal_rpc_error',
      inferFailureStageFromEvents(events, 'child_close'),
      retryable,
      retryable ? 'retry' : 'none',
    );
  }

  const signalInterrupt = signalInterruptClassification(errorCode, text, retryableHint);
  if (signalInterrupt) return signalInterrupt;

  if (
    errorCode.startsWith('AGENT_EXIT_') ||
    errorCode === 'AGENT_TERMINATED_UNKNOWN' ||
    errorCode === 'AGENT_EXECUTION_FAILED'
  ) {
    const baseDetail = processExitDetail(errorCode, text);
    const refinedDetail = baseDetail === 'execution_failed' ? executionFailedDetail(events) : baseDetail;
    const defaultRetryable =
      refinedDetail === 'stream_error' ||
      refinedDetail === 'fatal_rpc_error';
    return classification(
      'process_exit',
      // Only the generic AGENT_EXECUTION_FAILED catch-all is refined; the
      // specific exit_code / terminated_unknown labels already carry meaning.
      refinedDetail,
      inferFailureStageFromEvents(events, 'child_close'),
      retryableHint ?? defaultRetryable,
      (retryableHint ?? defaultRetryable) ? 'retry' : 'none',
    );
  }

  return classification(
    'unknown',
    'unknown',
    'finalize',
    retryableHint ?? false,
    retryableHint ? 'retry' : 'none',
  );
}

export function classifyRunFailure(
  input: RunFailureClassificationInput,
): RunFailureClassification | undefined {
  const failure = classifyRunFailureBase(input);
  if (!failure) return failure;
  if (input.result === 'cancelled') {
    return { ...failure, ...(input.terminalTrigger ? { terminal_trigger: input.terminalTrigger } : {}) };
  }
  const terminalTrigger = input.terminalTrigger ?? failure.terminal_trigger;
  const failureText = collectFailureText({
    ...input,
    events: terminalAttemptEvents(input.events),
  });
  const failureMechanism = failure.failure_category === 'timeout'
    ? /(?:readiness|ready) deadline[^\n]*(?:timed out|timeout|expired|failed)|(?:readiness failed|failed to become ready|did not become ready|never became ready)/i.test(failureText)
      ? 'startup_readiness_timeout'
      : terminalTrigger === 'first_output_deadline'
        ? 'first_output_deadline'
        : terminalTrigger === 'acp_stage_timeout'
          ? failure.failure_stage === 'post_tool_resume'
            ? 'post_tool_resume_timeout'
            : failure.failure_stage === 'tool_execution' || failure.failure_stage === 'tool_outstanding'
              ? 'tool_execution_failure'
              : 'acp_response_deadline'
          : terminalTrigger === 'inactivity_watchdog'
            ? 'stream_idle_timeout'
            : failure.failure_mechanism
    : failure.failure_mechanism;
  // A retry or manual resume can fail in preflight before appending its next start. The new
  // causal fields must not reuse the preceding attempt in that interval;
  // legacy classification/retry behavior intentionally remains unchanged.
  let evidenceEvents = terminalAttemptEvents(input.events);
  let pendingRetry = -1;
  for (let index = evidenceEvents.length - 1; index >= 0; index -= 1) {
    if (evidenceEvents[index]?.event === 'run_retry_attempted'
      || evidenceEvents[index]?.event === 'run_resume_attempted') {
      pendingRetry = index;
      break;
    }
  }
  if (pendingRetry >= 0) evidenceEvents = evidenceEvents.slice(pendingRetry + 1);
  const evidenceFailure = pendingRetry >= 0
    ? classifyRunFailureBase({ ...input, events: evidenceEvents }) ?? failure
    : failure;
  return {
    ...failure,
    ...(failureMechanism ? { failure_mechanism: failureMechanism } : {}),
    ...(pendingRetry >= 0 ? {
      failure_mechanism: evidenceFailure.failure_mechanism,
      failure_domain: evidenceFailure.failure_domain,
      evidence_level: evidenceFailure.evidence_level,
      repair_owner: evidenceFailure.repair_owner,
    } : {}),
    ...runFailureEvidence(input, evidenceFailure, evidenceEvents),
    ...(terminalTrigger ? { terminal_trigger: terminalTrigger } : {}),
  };
}
