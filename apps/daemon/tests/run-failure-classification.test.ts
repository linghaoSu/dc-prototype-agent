import { describe, expect, it, vi } from 'vitest';

// Only `classifyAgentServiceFailure` is stubbed — this suite wants a
// deterministic service class per row. `reportsToolPrincipalAuthFailure` is
// kept REAL via `importOriginal`: it answers a different question (whose
// credential failed), and a hand-written stand-in for it would let these rows
// pass against a predicate the daemon does not run.
vi.mock('../src/runtimes/auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/runtimes/auth.js')>()),
  classifyAgentServiceFailure(text: string) {
    const value = String(text || '').toLowerCase();
    if (
      value.includes('authentication required') ||
      value.includes('not authenticated') ||
      value.includes('invalid_api_key')
    ) {
      return 'AGENT_AUTH_REQUIRED' as const;
    }
    if (value.includes('http 429') || value.includes('too many requests') || value.includes('session limit')) {
      return 'RATE_LIMITED' as const;
    }
    if (
      value.includes('503 upstream unavailable') ||
      value.includes('upstream unavailable') ||
      value.includes('503 service unavailable')
    ) {
      return 'UPSTREAM_UNAVAILABLE' as const;
    }
    return null;
  },
}));

import {
  classifyRunFailure,
  isResumableFailure,
  type RunEventForFailureClassification,
} from '../src/run-failure-classification.js';

function errorEvent(
  code: string,
  message: string,
  retryable?: boolean,
): RunEventForFailureClassification {
  return {
    event: 'error',
    data: {
      message,
      error: {
        code,
        message,
        ...(retryable !== undefined ? { retryable } : {}),
      },
    },
  };
}

function classifyForAgent(
  agentId: string,
  code: string | null,
  message = '',
  events: RunEventForFailureClassification[] = code
    ? [errorEvent(code, message)]
    : [],
) {
  return classifyRunFailure({
    result: 'failed',
    status: {
      status: 'failed',
      error: message || null,
      errorCode: code,
      exitCode: 1,
      signal: null,
    },
    ...(code ? { errorCode: code } : {}),
    agentId,
    events,
  });
}

function classify(
  code: string | null,
  message = '',
  events: RunEventForFailureClassification[] = code
    ? [errorEvent(code, message)]
    : [],
) {
  return classifyForAgent('claude', code, message, events);
}

describe('classifyRunFailure', () => {
  it('keeps a blocked task non-retryable without attributing its cause to a clean child exit', () => {
    expect(classifyRunFailure({
      result: 'failed',
      status: { status: 'failed', errorCode: 'OD_NEXT_TASK_BLOCKED', exitCode: 0 },
      events: [errorEvent('OD_NEXT_TASK_BLOCKED', 'upstream unavailable', false)],
    })).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'execution_failed',
      failure_stage: 'finalize',
      failure_mechanism: 'unknown',
      failure_domain: 'unknown',
      repair_owner: 'unknown',
      evidence_level: 'structured_code',
      retryable: false,
      user_action: 'none',
    });
  });

  it('does not classify successful runs as failures', () => {
    expect(
      classifyRunFailure({
        result: 'success',
        status: { status: 'succeeded' },
      }),
    ).toBeUndefined();
  });

  it('classifies user cancellation separately from failures', () => {
    expect(
      classifyRunFailure({
        result: 'cancelled',
        status: { status: 'canceled' },
        cancelOrigin: 'user_stop',
      }),
    ).toEqual({
      failure_category: 'user_cancel',
      failure_detail: 'user_cancelled',
      failure_stage: 'first_token_wait',
      retryable: false,
      user_action: 'none',
      cancel_origin: 'user_stop',
      terminal_trigger: 'user_stop',
    });
  });

  it.each(['project_cleanup', 'daemon_shutdown'] as const)(
    'keeps lifecycle cancellation origin %s out of the user-stop signal',
    (cancelOrigin) => {
      expect(
        classifyRunFailure({
          result: 'cancelled',
          status: { status: 'canceled' },
          cancelOrigin,
        }),
      ).toMatchObject({
        cancel_origin: cancelOrigin,
        terminal_trigger: cancelOrigin,
      });
    },
  );

  it('prefers user cancellation over timeout-flavored status text when the run result is cancelled', () => {
    expect(
      classifyRunFailure({
        result: 'cancelled',
        status: {
          status: 'canceled',
          error: 'Agent stalled without emitting any new output for 120s.',
          signal: 'SIGTERM',
          exitCode: null,
          errorCode: 'AGENT_SIGNAL_SIGTERM',
        },
        errorCode: 'AGENT_SIGNAL_SIGTERM',
        events: [
          errorEvent(
            'AGENT_SIGNAL_SIGTERM',
            'Agent stalled without emitting any new output for 120s.',
            true,
          ),
        ],
      }),
    ).toEqual({
      failure_category: 'user_cancel',
      failure_detail: 'user_cancelled',
      failure_stage: 'first_token_wait',
      retryable: false,
      user_action: 'none',
      cancel_origin: 'unknown',
      terminal_trigger: 'unknown',
    });
  });

  it('uses phase evidence for cancelled runs with tool activity', () => {
    expect(
      classifyRunFailure({
        result: 'cancelled',
        status: { status: 'canceled' },
        events: [
          { event: 'agent', data: { type: 'text_delta', delta: 'working' } },
          { event: 'agent', data: { type: 'tool_use', id: 'tool-1', name: 'Read' } },
        ],
      }),
    ).toMatchObject({
      failure_category: 'user_cancel',
      failure_stage: 'tool_outstanding',
    });
  });

  it('prefers prompt-too-large codes over empty-output fallback text', () => {
    expect(
      classify(
        'AGENT_PROMPT_TOO_LARGE',
        'The agent completed without producing any output because the context window exceeded the limit.',
      ),
    ).toMatchObject({
      failure_category: 'prompt_too_large',
      failure_stage: 'prompt_send',
      retryable: false,
      user_action: 'reduce_context',
    });
  });

  // F11c/F11d §2.6 — per-run credential codes (prefix-matched for the `:<name>` suffix).
  it.each([
    ['HUB_UNAVAILABLE', 'upstream_unavailable', 'hub_unavailable', 'retry', true],
    ['SECRET_MISSING:ANTHROPIC_API_KEY', 'auth', 'missing_api_key', 'configure_secret', false],
    ['SECRET_MISSING:BYOK_API_KEY:work', 'auth', 'missing_api_key', 'configure_secret', false],
    ['SECRET_INVALID:ANTHROPIC_API_KEY', 'auth', 'invalid_api_key', 'configure_secret', false],
    ['RUNTIME_KEY_REJECTED', 'auth', 'auth_required', 'login', false],
    ['RUNTIME_KEY_REQUIRED', 'auth', 'auth_required', 'login', false],
    ['RUN_ACTOR_REQUIRED', 'auth', 'auth_required', 'login', false],
    // F15 — user login files (`:<agentId>` suffix).
    ['LOGIN_MISSING:codex', 'auth', 'missing_api_key', 'configure_secret', false],
    ['LOGIN_INVALID:claude', 'auth', 'invalid_api_key', 'configure_secret', false],
    ['LOGIN_FILE_INVALID:codex', 'auth', 'invalid_api_key', 'configure_secret', false],
    ['LOGIN_FILE_TAMPERED:codex', 'auth', 'invalid_api_key', 'configure_secret', false],
    ['LOGIN_DISABLED:opencode', 'auth', 'missing_api_key', 'configure_secret', false],
  ] as const)('classifies %s as %s/%s → %s', (code, category, detail, action, retryable) => {
    expect(classify(code)).toMatchObject({
      failure_category: category,
      failure_detail: detail,
      failure_stage: 'session_init',
      evidence_level: 'structured_code',
      retryable,
      user_action: action,
    });
  });

  it('maps auth-required failures to login guidance', () => {
    expect(classify('AGENT_AUTH_REQUIRED')).toMatchObject({
      failure_category: 'auth',
      failure_detail: 'auth_required',
      failure_stage: 'session_init',
      evidence_level: 'structured_code',
      retryable: false,
      user_action: 'login',
    });
  });


  it('lets explicit auth classification win over a generic execution-failed code', () => {
    expect(
      classify(
        'AGENT_EXECUTION_FAILED',
        'Authentication required before starting the session.',
      ),
    ).toMatchObject({
      failure_category: 'auth',
      failure_detail: 'auth_required',
      failure_stage: 'session_init',
      retryable: false,
      user_action: 'login',
    });
  });

  it('maps auth subtypes from profile and token text', () => {
    expect(
      classify(
        'AGENT_EXECUTION_FAILED',
        'Claude Code may be using a different or stale local profile than your terminal.',
      ),
    ).toMatchObject({
      failure_category: 'auth',
      failure_detail: 'stale_profile',
      user_action: 'login',
    });
    expect(
      classify(
        'AGENT_EXECUTION_FAILED',
        'Your access token could not be refreshed because your refresh token was already used.',
      ),
    ).toMatchObject({
      failure_category: 'auth',
      failure_detail: 'refresh_token_reused',
      user_action: 'login',
    });
  });

  it('recovers rate-limit and session-limit signals from generic error codes', () => {
    expect(
      classify(
        'AGENT_EXECUTION_FAILED',
        "You've hit your session limit; resets at 3:10am.",
      ),
    ).toMatchObject({
      failure_category: 'rate_limit',
      failure_detail: 'hard_quota',
      retryable: false,
      user_action: 'none',
    });
  });

  it('treats ordinary 429 rate limits as retryable', () => {
    expect(classify('RATE_LIMITED', 'HTTP 429: too many requests')).toMatchObject({
      failure_category: 'rate_limit',
      failure_detail: 'rate_limit_429',
      retryable: true,
      user_action: 'retry',
    });
  });

  it('does not let retryable hints override session-limit hard quota text', () => {
    expect(
      classify(
        'RATE_LIMITED',
        "You've hit your session limit; resets at 3:10am.",
        [
          errorEvent(
            'RATE_LIMITED',
            "You've hit your session limit; resets at 3:10am.",
            true,
          ),
        ],
      ),
    ).toMatchObject({
      failure_category: 'rate_limit',
      failure_detail: 'hard_quota',
      retryable: false,
      user_action: 'none',
    });
  });

  it('maps upstream failures to retry guidance', () => {
    expect(classify('UPSTREAM_UNAVAILABLE', 'HTTP 503 upstream unavailable')).toMatchObject({
      failure_category: 'upstream_unavailable',
      failure_detail: 'upstream_5xx',
      failure_stage: 'first_token_wait',
      retryable: true,
      user_action: 'retry',
    });
  });

  it('maps stream disconnects to upstream detail', () => {
    expect(
      classify(
        'AGENT_EXECUTION_FAILED',
        'Reconnecting... 1/5 (stream disconnected before completion: tls handshake eof)',
      ),
    ).toMatchObject({
      failure_category: 'upstream_unavailable',
      failure_detail: 'stream_disconnected',
      retryable: true,
      user_action: 'retry',
    });
    expect(
      classify(
        'AGENT_EXECUTION_FAILED',
        'json-rpc id 4: opencode event stream: opencode session error: {"sessionID":"ses_17838b40effecRNQTUFyauY0zL","error":{"name":"UnknownError","data":{"message":"\\"[code=upstream_error] Error reading stream: http2: response body closed\\""}}}',
      ),
    ).toMatchObject({
      failure_category: 'upstream_unavailable',
      failure_detail: 'stream_disconnected',
      failure_stage: 'first_token_wait',
      retryable: true,
      user_action: 'retry',
    });
    expect(
      classify(
        'AGENT_EXECUTION_FAILED',
        'json-rpc id 4: opencode event stream: {"type":"session.error","properties":{"error":{"data":{"message":"\\"[code=upstream_error] stream idle timeout: no data received within configured window\\""}}}}',
        [errorEvent(
          'AGENT_EXECUTION_FAILED',
          'json-rpc id 4: opencode event stream: {"type":"session.error","properties":{"error":{"data":{"message":"\\"[code=upstream_error] stream idle timeout: no data received within configured window\\""}}}}',
          true,
        )],
      ),
    ).toMatchObject({
      failure_category: 'upstream_unavailable',
      failure_detail: 'stream_disconnected',
      retryable: true,
      user_action: 'retry',
    });
    expect(
      classify(
        'AGENT_EXECUTION_FAILED',
        'json-rpc id 4: Cannot connect to API: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()',
      ),
    ).toMatchObject({
      failure_category: 'upstream_unavailable',
      failure_detail: 'stream_disconnected',
      failure_stage: 'first_token_wait',
      retryable: true,
      user_action: 'retry',
    });
  });

  it('promotes opencode API 4xx session errors out of process-exit fallback', () => {
    expect(
      classify(
        'AGENT_EXIT_130',
        'json-rpc id 4: opencode event stream: opencode session error: {"sessionID":"ses_16a081173ffeQy9mUJTmYowj5p","error":{"name":"APIError","data":{"message":"Not Found","statusCode":404,"isRetryable":false,"responseBody":"<html><head><title>404 Not Found</title></head>"}}}',
      ),
    ).toMatchObject({
      failure_category: 'upstream_unavailable',
      failure_detail: 'upstream_client_error',
      failure_stage: 'first_token_wait',
      retryable: false,
      user_action: 'none',
    });

    expect(
      classify(
        'AGENT_EXIT_130',
        'json-rpc id 4: opencode event stream: opencode session error: {"error":{"name":"APIError","data":{"message":"Bad Request","statusCode":400,"isRetryable":false,"responseBody":"<html><head><title>400 Bad Request</title></head>"}}}',
      ),
    ).toMatchObject({
      failure_category: 'upstream_unavailable',
      failure_detail: 'upstream_client_error',
      retryable: false,
      user_action: 'none',
    });
  });

  it('maps prompt-size failures to reduce-context guidance', () => {
    expect(classify('AGENT_PROMPT_TOO_LARGE', 'context window exceeded')).toMatchObject({
      failure_category: 'prompt_too_large',
      failure_detail: 'prompt_too_large',
      failure_stage: 'prompt_send',
      retryable: false,
      user_action: 'reduce_context',
    });
  });

  it('records a direct prompt-too-large code as structured evidence', () => {
    expect(classify('AGENT_PROMPT_TOO_LARGE')).toMatchObject({
      failure_category: 'prompt_too_large',
      failure_detail: 'prompt_too_large',
      evidence_level: 'structured_code',
    });
  });

  it('maps empty output to an explicit retryable category', () => {
    expect(
      classify(
        'AGENT_EXECUTION_FAILED',
        'Agent completed without producing any output.',
        [errorEvent('AGENT_EXECUTION_FAILED', 'Agent completed without producing any output.', true)],
      ),
    ).toMatchObject({
      failure_category: 'empty_output',
      failure_detail: 'empty_output',
      retryable: true,
      user_action: 'retry',
    });
  });

  it('maps signal exits and stall text to timeout', () => {
    expect(
      classifyRunFailure({
        result: 'failed',
        status: {
          status: 'failed',
          error: 'Agent stalled without emitting any new output for 120s.',
          signal: 'SIGTERM',
          exitCode: null,
          errorCode: null,
        },
        errorCode: 'AGENT_SIGNAL_SIGTERM',
        events: [],
      }),
    ).toMatchObject({
      failure_category: 'timeout',
      failure_detail: 'inactivity_timeout',
      failure_stage: 'first_token_wait',
      terminal_trigger: 'inactivity_watchdog',
      retryable: true,
      user_action: 'retry',
    });
  });

  it('distinguishes the absolute first-output deadline from inactivity', () => {
    const timeoutMessage = 'Agent stalled without emitting a first output for 120s.';

    expect(
      classifyRunFailure({
        result: 'failed',
        status: {
          status: 'failed',
          error: timeoutMessage,
          signal: 'SIGTERM',
          exitCode: null,
          errorCode: 'AGENT_SIGNAL_SIGTERM',
        },
        errorCode: 'AGENT_SIGNAL_SIGTERM',
        events: [errorEvent('AGENT_SIGNAL_SIGTERM', timeoutMessage, true)],
      }),
    ).toMatchObject({
      failure_category: 'timeout',
      failure_detail: 'inactivity_timeout',
      failure_mechanism: 'first_output_deadline',
      failure_domain: 'cross_boundary',
      terminal_trigger: 'first_output_deadline',
    });
  });

  it('does not treat a positive readiness signal as a readiness timeout', () => {
    const timeoutMessage = 'Agent stalled after the runtime became ready without emitting any new output.';

    expect(
      classifyRunFailure({
        result: 'failed',
        status: {
          status: 'failed',
          error: timeoutMessage,
          signal: 'SIGTERM',
          exitCode: null,
          errorCode: 'AGENT_SIGNAL_SIGTERM',
        },
        errorCode: 'AGENT_SIGNAL_SIGTERM',
        terminalTrigger: 'inactivity_watchdog',
        events: [errorEvent('AGENT_SIGNAL_SIGTERM', timeoutMessage, true)],
      }),
    ).toMatchObject({
      failure_category: 'timeout',
      failure_mechanism: 'stream_idle_timeout',
      terminal_trigger: 'inactivity_watchdog',
    });
  });

  it('keeps an explicit watchdog trigger when a provider error supplies the failure bucket', () => {
    expect(
      classifyRunFailure({
        result: 'failed',
        status: {
          status: 'failed',
          error: 'HTTP 429: too many requests',
          exitCode: 1,
          signal: null,
          errorCode: 'RATE_LIMITED',
        },
        errorCode: 'RATE_LIMITED',
        terminalTrigger: 'inactivity_watchdog',
        events: [errorEvent('RATE_LIMITED', 'HTTP 429: too many requests', true)],
      }),
    ).toMatchObject({
      failure_category: 'rate_limit',
      terminal_trigger: 'inactivity_watchdog',
    });
  });

  it('keeps explicit service codes ahead of client-environment text heuristics', () => {
    expect(
      classify('UPSTREAM_UNAVAILABLE', 'ECONNREFUSED provider endpoint'),
    ).toMatchObject({
      failure_category: 'upstream_unavailable',
      failure_mechanism: 'provider_rejection',
      failure_domain: 'provider_control_plane',
      evidence_level: 'structured_code',
      repair_owner: 'provider_owner',
    });

    expect(
      classify('RATE_LIMITED', 'Request blocked by account policy'),
    ).toMatchObject({
      failure_category: 'rate_limit',
      failure_mechanism: 'provider_rejection',
      failure_domain: 'provider_control_plane',
      evidence_level: 'structured_code',
      repair_owner: 'provider_owner',
    });
  });

  it('keeps text-only provider failures at legacy-text evidence', () => {
    expect(
      classify('AGENT_EXECUTION_FAILED', 'HTTP 503 service unavailable'),
    ).toMatchObject({
      failure_category: 'upstream_unavailable',
      failure_mechanism: 'provider_rejection',
      failure_domain: 'provider_control_plane',
      evidence_level: 'legacy_text',
      repair_owner: 'provider_owner',
    });
  });

  it('classifies only the terminal attempt after an automatic retry', () => {
    const timeoutMessage = 'Agent stalled without emitting any new output for 120s.';

    expect(
      classifyRunFailure({
        result: 'failed',
        status: {
          status: 'failed',
          error: timeoutMessage,
          signal: 'SIGTERM',
          exitCode: null,
          errorCode: 'AGENT_SIGNAL_SIGTERM',
        },
        errorCode: 'AGENT_SIGNAL_SIGTERM',
        agentId: 'claude',
        events: [
          { event: 'start', data: { attempt: 1 } },
          errorEvent('TIMEOUT', 'Runtime readiness deadline timed out.', true),
          { event: 'agent', data: { type: 'text_delta', delta: 'Working.' } },
          { event: 'agent', data: { type: 'tool_use', id: 'tool-1', name: 'Read' } },
          errorEvent('UPSTREAM_UNAVAILABLE', '503 upstream unavailable', true),
          { event: 'run_retry_attempted', data: { attempt: 2 } },
          { event: 'start', data: { attempt: 2 } },
          errorEvent('AGENT_SIGNAL_SIGTERM', timeoutMessage, true),
        ],
      }),
    ).toMatchObject({
      failure_category: 'timeout',
      failure_detail: 'inactivity_timeout',
      failure_stage: 'first_token_wait',
      failure_mechanism: 'stream_idle_timeout',
      retryable: true,
      user_action: 'retry',
    });
  });

  it('separates outstanding tools from post-tool resume stalls', () => {
    const timeoutMessage = 'Agent stalled without emitting any new output for 600s.';

    expect(
      classify('TIMEOUT', timeoutMessage, [
        { event: 'agent', data: { type: 'text_delta', delta: 'Working.' } },
        { event: 'agent', data: { type: 'tool_use', id: 'tool-1', name: 'Read' } },
        errorEvent('TIMEOUT', timeoutMessage, true),
      ]),
    ).toMatchObject({
      failure_category: 'timeout',
      failure_detail: 'inactivity_timeout',
      failure_stage: 'tool_outstanding',
    });

    expect(
      classify('TIMEOUT', timeoutMessage, [
        { event: 'agent', data: { type: 'text_delta', delta: 'Working.' } },
        { event: 'agent', data: { type: 'tool_use', id: 'tool-1', name: 'Read' } },
        { event: 'agent', data: { type: 'tool_result', toolUseId: 'tool-1' } },
        errorEvent('TIMEOUT', timeoutMessage, true),
      ]),
    ).toMatchObject({
      failure_category: 'timeout',
      failure_detail: 'inactivity_timeout',
      failure_stage: 'post_tool_resume',
    });
  });

  it('separates id-less outstanding tools from resolved post-tool stalls', () => {
    const timeoutMessage = 'Agent stalled without emitting any new output for 600s.';
    const classifyIdless = (withResult: boolean) =>
      classify('TIMEOUT', timeoutMessage, [
        { event: 'agent', data: { type: 'tool_use', id: null, name: 'Read' } },
        ...(withResult
          ? [{ event: 'agent', data: { type: 'tool_result', toolUseId: null } }]
          : []),
        errorEvent('TIMEOUT', timeoutMessage, true),
      ]);

    expect(classifyIdless(false)).toMatchObject({
      failure_stage: 'tool_outstanding',
    });
    expect(classifyIdless(true)).toMatchObject({
      failure_stage: 'post_tool_resume',
    });
  });

  it('honors the latest explicit non-retryable hint for timeout failures', () => {
    expect(
      classifyRunFailure({
        result: 'failed',
        status: {
          status: 'failed',
          error: 'Agent stalled without emitting any new output for 120s.',
          signal: 'SIGTERM',
          exitCode: null,
          errorCode: null,
        },
        errorCode: 'AGENT_SIGNAL_SIGTERM',
        agentId: 'claude',
        events: [
          errorEvent('AGENT_EXECUTION_FAILED', 'transient upstream hiccup', true),
          errorEvent(
            'AGENT_SIGNAL_SIGTERM',
            'Agent stalled without emitting any new output for 120s.',
            false,
          ),
        ],
      }),
    ).toMatchObject({
      failure_category: 'timeout',
      failure_detail: 'inactivity_timeout',
      failure_stage: 'first_token_wait',
      retryable: false,
      user_action: 'none',
    });
  });

  it('uses the latest retryable hint for tool execution failures', () => {
    expect(
      classifyRunFailure({
        result: 'failed',
        status: {
          status: 'failed',
          error: 'Tool error: MCP connector failed while listing files.',
          exitCode: 1,
          signal: null,
          errorCode: 'AGENT_EXECUTION_FAILED',
        },
        errorCode: 'AGENT_EXECUTION_FAILED',
        agentId: 'claude',
        events: [
          errorEvent('AGENT_EXECUTION_FAILED', 'tool bootstrap failed', false),
          errorEvent(
            'AGENT_EXECUTION_FAILED',
            'Tool error: MCP connector failed while listing files.',
            true,
          ),
        ],
      }),
    ).toMatchObject({
      failure_category: 'tool_error',
      failure_detail: 'tool_error',
      failure_stage: 'tool_execution',
      retryable: true,
      user_action: 'retry',
    });
  });

  it('maps invalid agent config to fix-config guidance', () => {
    expect(
      classify(
        'AGENT_EXECUTION_FAILED',
        'Error loading config.toml: unknown variant `priority`, expected `fast` or `flex`\nin `service_tier`',
      ),
    ).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'agent_config_invalid',
      failure_stage: 'session_init',
      retryable: false,
      user_action: 'fix_config',
    });
  });

  it('maps fabricated role marker termination to a retryable protocol guard detail', () => {
    expect(
      classify(
        'AGENT_EXECUTION_FAILED',
        'Run terminated: model emitted fabricated role marker (`## user`). No further tokens or tool calls accepted from this turn.',
      ),
    ).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'fabricated_role_marker',
      failure_stage: 'child_close',
      retryable: true,
      user_action: 'retry',
    });
  });

  it('maps missing generated plugin artifacts to artifact-write tool failures', () => {
    expect(
      classify(
        'AGENT_EXECUTION_FAILED',
        'Plugin authoring ended before generating the required generated-plugin artifacts.',
      ),
    ).toMatchObject({
      failure_category: 'tool_error',
      failure_detail: 'plugin_artifact_missing',
      failure_stage: 'artifact_write',
      retryable: false,
      user_action: 'none',
    });
  });

  it('keeps process exits as an explicit fallback category', () => {
    expect(classify('AGENT_EXIT_1', 'process exited with code 1')).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'exit_code',
      failure_stage: 'child_close',
      retryable: false,
      user_action: 'none',
    });
  });

  it('adds process-exit details for spawn and protocol failures', () => {
    expect(classify('AGENT_EXECUTION_FAILED', 'spawn failed: spawn ENOEXEC')).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'spawn_enoexec',
    });
    expect(classify('AGENT_EXECUTION_FAILED', 'json-rpc id 2: Internal error')).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'agent_protocol_error',
    });
    expect(
      classify(
        'AGENT_EXECUTION_FAILED',
        'json-rpc id 4: opencode event stream: reply opencode permission: opencode POST /session/ses_17891e641ffe507UiYkoj7Qb5w/permissions/per_e876f835100166WeTqK11P7ZvV returned HTTP 404: {"_tag":"PermissionNotFoundError","requestID":"per_e876f835100166WeTqK11P7ZvV","message":"Permission request not found: per_e876f835100166WeTqK11P7ZvV"}',
      ),
    ).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'permission_request_not_found',
      failure_stage: 'child_close',
      retryable: true,
      user_action: 'retry',
    });
    expect(classify('AGENT_EXECUTION_FAILED', 'stdin: write EOF')).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'stdin_write_eof',
    });
  });

  it('falls back to unknown when no meaningful signal is available', () => {
    expect(classify('SOMETHING_NEW', '')).toMatchObject({
      failure_category: 'unknown',
      failure_detail: 'unknown',
      failure_stage: 'finalize',
      retryable: false,
      user_action: 'none',
    });
  });
});

// Regression coverage for the signal/interrupt mis-attribution bug: process
// crashes (SIGKILL/SIGSEGV/...), daemon shutdowns (SIGTERM), and cancellations
// (SIGINT / exit 130) must NOT be laundered into a retryable `timeout`. Each
// has a non-retryable home so the safe-retry policy never re-spawns an
// OOM/crash that is near-certain to reproduce.
describe('classifyRunFailure — signal and interrupt attribution', () => {
  function classifySignal(
    signal: string,
    message = '',
    exitCode: number | null = null,
  ) {
    const errorCode = `AGENT_SIGNAL_${signal}`;
    return classifyRunFailure({
      result: 'failed',
      status: {
        status: 'failed',
        error: message || null,
        signal,
        exitCode,
        errorCode: null,
      },
      errorCode,
      agentId: 'claude',
      events: [],
    });
  }

  function classifyExit(
    exitCode: number,
    message = '',
  ) {
    const errorCode = `AGENT_EXIT_${exitCode}`;
    return classifyRunFailure({
      result: 'failed',
      status: {
        status: 'failed',
        error: message || null,
        signal: null,
        exitCode,
        errorCode: null,
      },
      errorCode,
      agentId: 'claude',
      events: [],
    });
  }

  it('classifies SIGKILL as a non-retryable process kill, not a timeout', () => {
    expect(classifySignal('SIGKILL', 'Killed')).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'signal_killed',
      retryable: false,
      user_action: 'none',
    });
  });

  it('classifies hard crash signals as non-retryable process crashes', () => {
    for (const signal of ['SIGSEGV', 'SIGABRT', 'SIGILL', 'SIGTRAP', 'SIGBUS']) {
      expect(classifySignal(signal, 'core dumped')).toMatchObject({
        failure_category: 'process_exit',
        failure_detail: 'process_crashed',
        retryable: false,
        user_action: 'none',
      });
    }
  });

  it('classifies SIGINT as a non-retryable interruption', () => {
    expect(classifySignal('SIGINT', 'Interrupted')).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'interrupted',
      retryable: false,
      user_action: 'none',
    });
  });

  it('classifies exit code 130 (128+SIGINT) as a non-retryable interruption', () => {
    expect(classifyExit(130, 'Request was cancelled')).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'interrupted',
      retryable: false,
      user_action: 'none',
    });
  });

  it('routes an interrupted run whose text names a stream disconnect to upstream', () => {
    expect(
      classifyExit(130, 'stream disconnected before completion'),
    ).toMatchObject({
      failure_category: 'upstream_unavailable',
      failure_detail: 'stream_disconnected',
      retryable: true,
      user_action: 'retry',
    });
    expect(
      classifySignal('SIGINT', 'Upstream request failed; aborting stream'),
    ).toMatchObject({
      failure_category: 'upstream_unavailable',
      retryable: true,
      user_action: 'retry',
    });
  });

  it('classifies a plain SIGTERM (not inactivity) as a non-retryable termination', () => {
    expect(classifySignal('SIGTERM', 'Terminated')).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'terminated_unknown',
      retryable: false,
      user_action: 'none',
    });
  });

  it('still classifies an inactivity-driven SIGTERM as a retryable timeout', () => {
    expect(
      classifySignal(
        'SIGTERM',
        'Agent stalled without emitting any new output for 120s.',
      ),
    ).toMatchObject({
      failure_category: 'timeout',
      failure_detail: 'inactivity_timeout',
      failure_stage: 'first_token_wait',
      retryable: true,
      user_action: 'retry',
    });
  });

  it('uses artifact phase evidence for timeout after artifact output', () => {
    expect(
      classify('TIMEOUT', 'Agent timed out.', [
        { event: 'agent', data: { type: 'text_delta', delta: 'done' } },
        { event: 'agent', data: { type: 'artifact', path: 'index.html' } },
        errorEvent('TIMEOUT', 'Agent timed out.', true),
      ]),
    ).toMatchObject({
      failure_category: 'timeout',
      failure_stage: 'artifact_write',
      retryable: true,
    });
  });
});

function runtimeCloseEvent(reason: string): RunEventForFailureClassification {
  return { event: 'diagnostic', data: { type: 'runtime_close', rpc_close_reason: reason } };
}

describe('cpu_unsupported (AVX2) crash classification', () => {

  // Removed with the Vela classifiers in e6f5e3ce64 (test-debt cleanup 2026-10-31): no remaining runtime emits this shape.

  it('does not claim an illegal-instruction crash without the no_avx2 feature line', () => {
    // A SIGILL on an AVX2-capable machine (runtime bug, corrupted jump) prints
    // the same "Illegal instruction" panic but a CPU-feature line WITHOUT
    // no_avx2. That must keep the retryable fatal_rpc_error path — labeling it
    // "Processor not supported" would mislead the user and drop the retry.
    const stderr = [
      'Bun v1.3.14 (0d9b296a) Windows x64',
      'CPU: sse42 avx avx2',
      'panic(main thread): Illegal instruction at address 0x7FF6C08DF82C',
    ].join('\n');
    expect(
      classify('AGENT_EXECUTION_FAILED', '', [
        { event: 'stderr', data: { chunk: stderr } },
        errorEvent('AGENT_EXECUTION_FAILED', ''),
        runtimeCloseEvent('fatal_rpc_error'),
      ]),
    ).toMatchObject({
      failure_detail: 'fatal_rpc_error',
      retryable: true,
    });
  });

  it('keeps plain ACP fatal closes without crash text on fatal_rpc_error', () => {
    expect(
      classify('AGENT_EXECUTION_FAILED', '', [
        errorEvent('AGENT_EXECUTION_FAILED', ''),
        runtimeCloseEvent('fatal_rpc_error'),
      ]),
    ).toMatchObject({
      failure_detail: 'fatal_rpc_error',
      retryable: true,
    });
  });
})

describe('execution_failed close-reason refinement', () => {
  // A generic AGENT_EXECUTION_FAILED whose text matched no pattern, plus the
  // runtime_close diagnostic the daemon stamps at finalize time.
  const withCloseReason = (reason: string | null) =>
    classify('AGENT_EXECUTION_FAILED', '', [
      errorEvent('AGENT_EXECUTION_FAILED', ''),
      ...(reason ? [runtimeCloseEvent(reason)] : []),
    ]);

  it('promotes a mid-stream agent error to stream_error', () => {
    expect(withCloseReason('stream_error')).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'stream_error',
      retryable: true,
      user_action: 'retry',
    });
  });

  it('promotes a bare non-zero exit to exit_nonzero', () => {
    expect(withCloseReason('exit_nonzero')).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'exit_nonzero',
    });
  });

  it('promotes an ACP fatal close to fatal_rpc_error', () => {
    expect(withCloseReason('fatal_rpc_error')).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'fatal_rpc_error',
      retryable: true,
      user_action: 'retry',
    });
  });

  it('does not treat a text-only account policy rejection as a host policy block', () => {
    expect(classify('AGENT_EXECUTION_FAILED', 'Request blocked by account policy')).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'execution_failed',
      failure_domain: 'cross_boundary',
      repair_owner: 'shared_boundary',
    });
  });

  it('keeps CLI version incompatibility client-owned', () => {
    expect(classify(null, "error: unknown option '--trust'")).toMatchObject({
      failure_category: 'model_unavailable',
      failure_detail: 'cli_version_incompatible',
      failure_mechanism: 'unknown',
      failure_domain: 'client_environment',
      evidence_level: 'stderr_fallback',
      repair_owner: 'client_environment',
    });
  });

  it('keeps an unloaded local model client-owned', () => {
    expect(
      classify(
        'AGENT_EXECUTION_FAILED',
        "No models loaded. Please use the 'lms load' command.",
      ),
    ).toMatchObject({
      failure_category: 'model_unavailable',
      failure_detail: 'local_model_not_loaded',
      failure_mechanism: 'unknown',
      failure_domain: 'client_environment',
      evidence_level: 'stderr_fallback',
      repair_owner: 'client_environment',
    });
  });

  it('keeps text-only network errors at the shared transport boundary', () => {
    expect(
      classify('AGENT_EXECUTION_FAILED', 'Transport error: network error'),
    ).toMatchObject({
      failure_category: 'upstream_unavailable',
      failure_detail: 'network_error',
      failure_mechanism: 'transport_failure',
      failure_domain: 'cross_boundary',
      evidence_level: 'legacy_text',
      repair_owner: 'shared_boundary',
    });
  });

  it('keeps a structured upstream code provider-owned', () => {
    expect(classify('AGENT_CONNECTION_DROPPED')).toMatchObject({
      failure_category: 'upstream_unavailable',
      failure_detail: 'network_error',
      failure_mechanism: 'provider_rejection',
      failure_domain: 'provider_control_plane',
      evidence_level: 'structured_code',
      repair_owner: 'provider_owner',
    });
  });

  it('honors an explicit non-retryable hint on fatal close reasons', () => {
    const result = classify('AGENT_EXECUTION_FAILED', '', [
      errorEvent('AGENT_EXECUTION_FAILED', '', false),
      runtimeCloseEvent('fatal_rpc_error'),
    ]);
    expect(result).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'fatal_rpc_error',
      retryable: false,
      user_action: 'none',
    });
  });

  it('keeps the opaque execution_failed label when no runtime_close diagnostic is present', () => {
    expect(withCloseReason(null)).toMatchObject({ failure_detail: 'execution_failed' });
  });

  it('keeps the opaque label for close reasons outside the three known shapes', () => {
    expect(withCloseReason('unknown')).toMatchObject({ failure_detail: 'execution_failed' });
  });

  it('does not override an already-specific process_exit detail with the close reason', () => {
    // AGENT_EXIT_1 classifies to the specific `exit_code` detail; a stream_error
    // close reason must not relabel it — only the opaque bucket is refined.
    expect(
      classify('AGENT_EXIT_1', '', [
        errorEvent('AGENT_EXIT_1', ''),
        runtimeCloseEvent('stream_error'),
      ]),
    ).toMatchObject({ failure_category: 'process_exit', failure_detail: 'exit_code' });
  });
});

// The agent binary being absent at its resolved path also leaks into the opaque
// execution_failed bucket (#3408 P1). Real production texts sampled from
// Langfuse. These are an install/PATH problem, not an opaque engine failure.
describe('classifyRunFailure — binary-not-found reclassification out of execution_failed', () => {
  it('classifies a Windows "is not recognized as an internal or external command" as cli_not_installed', () => {
    const result = classify(
      'AGENT_EXECUTION_FAILED',
      "'node' is not recognized as an internal or external command, operable program or batch file.",
    );
    expect(result?.failure_category).toBe('process_exit');
    expect(result?.failure_detail).toBe('cli_not_installed');
  });

  it('classifies a "spawn <path> ENOENT" (missing executable) as cli_not_installed', () => {
    const result = classify(
      'AGENT_EXECUTION_FAILED',
      'Error: spawn /opt/homebrew/lib/node_modules/@openai/codex/codex ENOENT',
    );
    expect(result?.failure_category).toBe('process_exit');
    expect(result?.failure_detail).toBe('cli_not_installed');
  });
});

// Batch A: more named causes that currently leak into execution_failed, routed
// to existing categories. Real production texts sampled from Langfuse (#3408 P1).
describe('classifyRunFailure — batch A reclassification out of execution_failed', () => {
  it('classifies a local-runtime "Prefill context too large" as prompt_too_large', () => {
    const result = classify(
      'AGENT_EXECUTION_FAILED',
      'MLX prefill memory guard rejected this prompt: Prefill context too large for available memory (preflight safety margin)',
    );
    expect(result?.failure_category).toBe('prompt_too_large');
    expect(result?.failure_detail).toBe('prompt_too_large');
  });

  it('classifies a text-only Claude "Prompt is too long" failure as prompt_too_large (#6979)', () => {
    const result = classify(
      'AGENT_EXECUTION_FAILED',
      'API Error: Prompt is too long.',
    );

    expect(result?.failure_category).toBe('prompt_too_large');
    expect(result?.failure_detail).toBe('prompt_too_large');
    expect(result?.retryable).toBe(false);
    expect(result?.user_action).toBe('reduce_context');
  });

  it('classifies an ACP "thread/start failed" as agent_protocol_error', () => {
    const result = classify(
      'AGENT_EXECUTION_FAILED',
      'Reading prompt from stdin... Error: thread/start: thread/start failed: failed to start session',
    );
    expect(result?.failure_category).toBe('process_exit');
    expect(result?.failure_detail).toBe('agent_protocol_error');
  });

  it('classifies a local model server with no model loaded (LM Studio) as local_model_not_loaded', () => {
    // opencode pointed at a local LM Studio provider that has no model loaded.
    // Independent of the model name we pass: the user must load a model first.
    const result = classify(
      'AGENT_EXECUTION_FAILED',
      "No models loaded. Please load a model in the developer page or use the 'lms load' command.",
    );
    expect(result?.failure_category).toBe('model_unavailable');
    expect(result?.failure_detail).toBe('local_model_not_loaded');
    expect(result?.user_action).toBe('switch_model');
  });

  it('classifies a stale Claude session resume as a retryable session_resume_expired', () => {
    // The daemon already cleared the stale session id; the next turn starts
    // fresh. This is recoverable, not an opaque engine crash.
    const result = classify(
      'AGENT_EXECUTION_FAILED',
      'The previous Claude session could not be resumed (it may have expired). Resend your message to continue with a fresh session.',
    );
    expect(result?.failure_category).toBe('process_exit');
    expect(result?.failure_detail).toBe('session_resume_expired');
    expect(result?.retryable).toBe(true);
    expect(result?.user_action).toBe('retry');
  });

  it('classifies the raw Claude CLI "no conversation found with session id" as session_resume_expired', () => {
    const result = classify(
      'AGENT_EXECUTION_FAILED',
      'no conversation found with session id 1d2c3b4a-0000-0000-0000-000000000000',
    );
    expect(result?.failure_category).toBe('process_exit');
    expect(result?.failure_detail).toBe('session_resume_expired');
  });
});

describe('classifyRunFailure — custom Anthropic endpoint disconnects', () => {
  it('classifies configured custom Anthropic endpoint drops as stream_disconnected', () => {
    const result = classify(
      'AGENT_CONNECTION_DROPPED',
      'Claude Code lost its connection to the configured custom Anthropic endpoint before the response finished.',
    );
    expect(result).toMatchObject({
      failure_category: 'upstream_unavailable',
      failure_detail: 'stream_disconnected',
      retryable: true,
      user_action: 'retry',
    });
  });
});

describe('被硬杀掉的进程不许被文本蒙混成别的原因', () => {
  /**
   * 真机复现(2026-08-27):对 daemon 起的 claude 子进程 `kill -9`,
   * run 落库是 `signal: SIGKILL / exitCode: null` —— 教科书式的 S19,
   * 可分类器给出的是 `auth / stale_profile`,聊天里那张卡于是让用户去跑
   * `/login`。**用户的登录一点问题都没有**,被杀是外部动作。
   *
   * 成因是判定顺序:`isAuthDetailText(text)` 这类**纯文本匹配**排在
   * `signalInterruptClassification` 前面几百行,于是缓冲区里碰巧留下的
   * 半截 stderr 就能盖过「操作系统把它杀了」这个结构性事实。
   *
   * 本文件里那句注释早就写对了道理 ——「a signal is the strongest evidence
   * we have」—— 只是没有覆盖到强制信号这一档。
   *
   * 收窄到**强制信号**(SIGKILL 与那几个崩溃信号):它们从来不是子进程
   * 「说」出来的,文本再像也解释不了它们。SIGTERM / SIGINT 不动 ——
   * 那两个确实会伴随优雅关闭与中断,文本在那儿是有意义的。
   */
  const killedWithProfileNoise = (signal: string) =>
    classifyRunFailure({
      result: 'failed',
      status: {
        status: 'failed',
        error: 'Claude Code may be using a different or stale local profile than your terminal.',
        errorCode: `AGENT_SIGNAL_${signal}`,
        exitCode: null,
        signal,
      },
      errorCode: `AGENT_SIGNAL_${signal}`,
      agentId: 'claude',
      events: [],
    });

  it('calls SIGKILL a killed process, not a stale login', () => {
    const out = killedWithProfileNoise('SIGKILL');
    expect(out?.failure_category, '被 kill -9 却报 auth = 让用户去修一个没坏的东西').toBe('process_exit');
    expect(out?.failure_detail).toBe('signal_killed');
  });

  it('calls a crash signal a crash, whatever the buffer happened to hold', () => {
    const out = killedWithProfileNoise('SIGSEGV');
    expect(out?.failure_category).toBe('process_exit');
    expect(out?.failure_detail).toBe('process_crashed');
  });

  /**
   * ⚠️ 这一条才是**真机那一份**。上面三条我一开始写的是
   * `errorCode: 'AGENT_SIGNAL_SIGKILL'` —— 那个形状产品根本产不出来:
   * 真跑一次 `kill -9`,run 落库是 `errorCode: 'AGENT_EXECUTION_FAILED'`,
   * 信号只在 `status.signal` 里。于是我的「修复」在单测里绿了、在浏览器里
   * 一点没变。**能复现不等于复现的是同一条路。**
   */
  it('reads the signal off the run even when the error code says nothing about it', () => {
    const out = classifyRunFailure({
      result: 'failed',
      status: {
        status: 'failed',
        error: 'Claude Code may be using a different or stale local profile than your terminal.',
        errorCode: 'AGENT_EXECUTION_FAILED',
        exitCode: null,
        signal: 'SIGKILL',
      },
      errorCode: 'AGENT_EXECUTION_FAILED',
      agentId: 'claude',
      events: [],
    });
    expect(out?.failure_category, '真机就是这个形状:码是 EXECUTION_FAILED,信号在 status 上').toBe('process_exit');
    expect(out?.failure_detail).toBe('signal_killed');
  });

  it('still lets the text speak for SIGTERM and SIGINT', () => {
    // 这两个是优雅关闭 / 中断会走的路,文本在那儿确实更有信息量 —— 不许顺手改掉。
    for (const signal of ['SIGTERM', 'SIGINT']) {
      expect(killedWithProfileNoise(signal)?.failure_category).toBe('auth');
    }
  });
});

// OPEND-2849 S30: the region row does not authorize relabeling other 403s or
// the five client-environment causes. The positive sample above is retained
// from this file's existing high-confidence classification corpus.
describe('S30 region rejection stays separate from client and host failures', () => {
  const providerRegion403 =
    'HTTP 403: {"error":{"code":"unsupported_country_region_territory","message":"Country, region, or territory not supported"}}';

  it('keeps an explicit region denial non-retryable under a coarse upstream error code', () => {
    const message = '403 Forbidden: Country, region, or territory not supported';
    expect(classify('UPSTREAM_UNAVAILABLE', message, [errorEvent('UPSTREAM_UNAVAILABLE', message, true)]))
      .toMatchObject({
        failure_category: 'upstream_unavailable',
        failure_detail: 'region_not_supported',
        retryable: false,
        user_action: 'none',
      });
  });

  it('lets the provider region code outrank auth noise in the same 403 payload', () => {
    const message = [
      providerRegion403,
      'Codex OAuth token refresh failed while reconnecting; please log in again.',
    ].join('\n');
    const expected = {
      failure_category: 'upstream_unavailable',
      failure_detail: 'region_not_supported',
      failure_stage: 'first_token_wait',
      retryable: false,
      user_action: 'none',
    } as const;

    expect(classify('AGENT_AUTH_REQUIRED', message)).toMatchObject(expected);
  });

  it('keeps a forced process signal authoritative over an auth-shaped region rejection', () => {
    expect(classifyRunFailure({
      result: 'failed',
      status: {
        status: 'failed',
        error: providerRegion403,
        errorCode: 'AGENT_AUTH_REQUIRED',
        exitCode: null,
        signal: 'SIGKILL',
      },
      errorCode: 'AGENT_AUTH_REQUIRED',
      agentId: 'codex',
      events: [errorEvent('AGENT_AUTH_REQUIRED', providerRegion403)],
    })).toMatchObject({
      failure_category: 'process_exit',
      failure_detail: 'signal_killed',
      retryable: false,
      user_action: 'none',
    });
  });

  it('recognizes the provider machine code at the existing upstream-client boundary', () => {
    const machineCodeOnly = providerRegion403.replace(
      'Country, region, or territory not supported',
      'Request forbidden',
    );
    expect(classify('AGENT_EXECUTION_FAILED', machineCodeOnly)).toMatchObject({
      failure_category: 'upstream_unavailable',
      failure_detail: 'region_not_supported',
      retryable: false,
      user_action: 'none',
    });
  });

  it.each([
    ['TIMEOUT', 'timeout', 'timeout', true, 'retry'],
    ['AGENT_PROMPT_TOO_LARGE', 'prompt_too_large', 'prompt_too_large', false, 'reduce_context'],
    ['RATE_LIMITED', 'rate_limit', 'rate_limit_429', true, 'retry'],
  ] as const)(
    'keeps authoritative %s classification over region noise',
    (code, category, detail, retryable, action) => {
      expect(classify(code, providerRegion403)).toMatchObject({
        failure_category: category,
        failure_detail: detail,
        retryable,
        user_action: action,
      });
    },
  );

  it('keeps the daemon ACP timeout verdict over provider region noise', () => {
    expect(classify('AGENT_EXECUTION_FAILED', providerRegion403, [{
      event: 'error',
      data: {
        message: providerRegion403,
        error: {
          code: 'AGENT_EXECUTION_FAILED',
          message: providerRegion403,
          details: { kind: 'acp_stage_timeout' },
        },
      },
    }])).toMatchObject({
      failure_category: 'timeout',
      failure_detail: 'timeout',
      retryable: true,
      user_action: 'retry',
    });
  });

  it('keeps the daemon ACP timeout verdict over an auth-shaped region rejection', () => {
    const message = `${providerRegion403}\nCodex OAuth token refresh failed; please log in again.`;
    expect(classify('AGENT_AUTH_REQUIRED', message, [{
      event: 'error',
      data: {
        message,
        error: {
          code: 'AGENT_AUTH_REQUIRED',
          message,
          details: { kind: 'acp_stage_timeout' },
        },
      },
    }])).toMatchObject({
      failure_category: 'timeout',
      failure_detail: 'timeout',
      retryable: true,
      user_action: 'retry',
    });
  });

  it.each([
    ['ordinary 403', '403 Forbidden', 'upstream_client_error'],
    ['gateway rejection', 'Forbidden: request was blocked by a gateway or proxy. You may not have permission to access this resource.', 'upstream_client_error'],
    ['proxy configuration', 'unsupported proxy protocol', 'proxy_configuration'],
    ['certificate', 'certificate verification failed', 'certificate_failure'],
    ['DNS before reaching provider', 'getaddrinfo ENOTFOUND api.example.invalid', 'network_configuration'],
    ['host policy', 'Windows Application Control blocked execution', 'host_policy_block'],
    ['local storage', 'SQLite I/O error: database write failed', 'local_storage_failure'],
  ])('preserves %s without a region diagnosis', (_label, message, detail) => {
    expect(classify('AGENT_EXECUTION_FAILED', message)).toMatchObject({
      failure_detail: detail,
      retryable: false,
    });
  });
});
