// F12b · P5 — the `credential_source` run diagnostic (F11c wire shape).
import { afterEach, describe, expect, it, vi } from 'vitest';

import { streamViaDaemon, CREDENTIAL_LOCAL_FALLBACK_STATUS_LABEL } from '../../src/providers/daemon';
import type { CredentialSourceDiagnostic } from '../../src/runtime/account/run-credential-source';
import { parseLoginWritebackDiagnostic, recordLoginWriteback, runCredentialOriginFor } from '../../src/runtime/account/run-credential-source';
import { getUserAccountSnapshot, userAccountStore } from '../../src/runtime/account/use-user-account';

afterEach(() => {
  vi.unstubAllGlobals();
});

function sseResponse(text: string): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(text));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

function jsonResponse(value: unknown, status = 202): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

async function runWithDiagnostic(data: Record<string, unknown>) {
  const h = {
    onDelta: vi.fn(),
    onDone: vi.fn(),
    onError: vi.fn(),
    onAgentEvent: vi.fn(),
    onCredentialSource: vi.fn(),
    onLoginWriteback: vi.fn(),
  };
  const frames =
    `event: diagnostic\ndata: ${JSON.stringify(data.type === 'login_writeback' ? data : { type: 'credential_source', policy: 'local', ...data })}\n\n`
    + `event: end\ndata: ${JSON.stringify({ code: 0, status: 'succeeded' })}\n\n`;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/runs') return jsonResponse({ runId: 'run-1' });
    if (url === '/api/runs/run-1/events') return sseResponse(frames);
    if (url === '/api/runs/run-1') return jsonResponse({ deliverableValid: false }, 200);
    throw new Error(`unexpected fetch ${url}`);
  }));
  await streamViaDaemon({
    agentId: 'claude',
    history: [{ id: '1', role: 'user', content: 'hi' }],
    signal: new AbortController().signal,
    handlers: h,
  });
  return h;
}

describe('credential_source diagnostic', () => {
  it("source 'local' with a fallbackReason is a local fallback: status line + origin", async () => {
    const h = await runWithDiagnostic({
      source: 'local', hubNames: [], localNames: ['ANTHROPIC_API_KEY'], unavailable: [],
      origin: { ANTHROPIC_API_KEY: 'local' }, fallbackReason: 'hub_unavailable', hub_reachable: false,
    });
    const status = h.onAgentEvent.mock.calls.map((c) => c[0]).find((ev) => ev.kind === 'status' && ev.label === CREDENTIAL_LOCAL_FALLBACK_STATUS_LABEL);
    expect(status).toBeTruthy();
    expect(status.detail).toBe('ANTHROPIC_API_KEY|hub_unavailable');
    expect(h.onCredentialSource).toHaveBeenCalledTimes(1);
    const payload = h.onCredentialSource.mock.calls[0]![0] as CredentialSourceDiagnostic;
    expect(payload.source).toBe('local');
    expect(runCredentialOriginFor(payload)).toBe('local-fallback');
  });

  it("source 'hub' records a hub origin and renders no fallback line", async () => {
    const h = await runWithDiagnostic({
      source: 'hub', hubNames: ['ANTHROPIC_API_KEY'], localNames: [], unavailable: [],
      origin: { ANTHROPIC_API_KEY: 'hub' }, hub_reachable: true,
    });
    expect(h.onAgentEvent.mock.calls.some((c) => c[0].label === CREDENTIAL_LOCAL_FALLBACK_STATUS_LABEL)).toBe(false);
    expect(runCredentialOriginFor(h.onCredentialSource.mock.calls[0]![0])).toBe('hub');
  });

  it("source 'none' records nothing; 'local' without a fallbackReason is still a local key while a hub is in play", () => {
    expect(runCredentialOriginFor({ source: 'none', hubNames: [], localNames: [], unavailable: [], origin: {} })).toBeNull();
    expect(runCredentialOriginFor({ source: 'local', hubNames: [], localNames: ['X'], unavailable: [], origin: { X: 'local' } })).toBe('local-fallback');
  });

  it("source 'hub+local' is a hub run", () => {
    expect(runCredentialOriginFor({ source: 'hub+local', hubNames: ['A'], localNames: ['B'], unavailable: [], origin: { A: 'hub', B: 'local' } })).toBe('hub');
  });

  // F15 M8: the write-back conflict reaches the Logins row through the store.
  it("login_writeback 'conflict' is forwarded to onLoginWriteback and marks the agent's login 'conflict'", async () => {
    const h = await runWithDiagnostic({ type: 'login_writeback', agent: 'codex', fileKey: 'auth.json', outcome: 'conflict' });
    expect(h.onCredentialSource).not.toHaveBeenCalled();
    expect(h.onLoginWriteback).toHaveBeenCalledTimes(1);
    expect(h.onLoginWriteback.mock.calls[0]![0]).toEqual({ agent: 'codex', fileKey: 'auth.json', outcome: 'conflict' });
    userAccountStore.reset();
    recordLoginWriteback(h.onLoginWriteback.mock.calls[0]![0]);
    expect(getUserAccountSnapshot().loginHealth).toEqual({ codex: 'conflict' });
    // Other outcomes are informational only.
    userAccountStore.reset();
    for (const outcome of ['ok', 'unavailable', 'deferred', 'invalid', 'skipped'] as const) recordLoginWriteback({ agent: 'codex', fileKey: 'auth.json', outcome });
    expect(getUserAccountSnapshot().loginHealth).toEqual({});
    expect(parseLoginWritebackDiagnostic({ type: 'login_writeback', agent: 'codex', fileKey: 'auth.json', outcome: 'weird' })).toBeNull();
    expect(parseLoginWritebackDiagnostic({ type: 'credential_source' })).toBeNull();
  });
});
