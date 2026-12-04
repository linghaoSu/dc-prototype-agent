import { afterEach, describe, expect, it } from 'vitest';

import type { CopilotSessions } from '../../src/services/providers/copilot/sessions.js';
import { createProviderProxyHandler, createProxyTokenRegistry, startLoopbackProviderProxy, type LoopbackProviderProxy } from '../../src/services/providers/proxy.js';
import { createUsageTap, type ProviderUsageReport } from '../../src/services/providers/usage-tap.js';

const sse = (...frames: unknown[]) => frames.map((frame) => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`).join('');
const tapAll = (contentType: string, text: string, chunk = 7) => {
  const tap = createUsageTap(contentType);
  const bytes = Buffer.from(text, 'utf8');
  for (let at = 0; at < bytes.length; at += chunk) tap.push(bytes.subarray(at, at + chunk));
  return tap.finish();
};

describe('provider usage tap', () => {
  it('merges Anthropic message_start and message_delta usage split across arbitrary chunks', () => {
    const text = 'event: message_start\n' + sse(
      { type: 'message_start', message: { model: 'claude-sonnet-4.5', usage: { input_tokens: 120, cache_read_input_tokens: 40, output_tokens: 1 } } },
      { type: 'content_block_delta', delta: { text: 'héllo — 漢字' } },
      { type: 'message_delta', usage: { output_tokens: 33, input_tokens: null } },
    );
    expect(tapAll('text/event-stream', text, 5)).toEqual({ model: 'claude-sonnet-4.5', usage: { input_tokens: 120, cache_read_input_tokens: 40, output_tokens: 33 } });
  });
  it('reads OpenAI chat and responses streams and JSON bodies', () => {
    expect(tapAll('text/event-stream; charset=utf-8', sse({ model: 'gpt-5', choices: [], usage: null }, { model: 'gpt-5', choices: [], usage: { prompt_tokens: 9, completion_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 } } }, '[DONE]')))
      .toEqual({ model: 'gpt-5', usage: { prompt_tokens: 9, completion_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 } } });
    expect(tapAll('text/event-stream', sse({ type: 'response.created', response: { model: 'gpt-5-codex', usage: null } }, { type: 'response.completed', response: { model: 'gpt-5-codex', usage: { input_tokens: 50, output_tokens: 8 } } })))
      .toEqual({ model: 'gpt-5-codex', usage: { input_tokens: 50, output_tokens: 8 } });
    expect(tapAll('application/json', JSON.stringify({ id: 'x', model: 'claude-haiku', content: [{ text: 'secret prompt echo' }], usage: { input_tokens: 3, output_tokens: 2 } })))
      .toEqual({ model: 'claude-haiku', usage: { input_tokens: 3, output_tokens: 2 } });
  });
  it('ignores bodies past the cap and non-JSON frames without failing', () => {
    expect(tapAll('application/json', `{"usage":{"input_tokens":1},"pad":"${'x'.repeat(5 * 1024 * 1024)}"}`, 1024 * 1024)).toEqual({ model: null, usage: {} });
    expect(tapAll('text/event-stream', 'data: not json\n\n: comment\n')).toEqual({ model: null, usage: {} });
  });
});

describe('proxy usage hook', () => {
  let proxy: LoopbackProviderProxy | null = null;
  afterEach(async () => { await proxy?.close(); proxy = null; });
  it('reports one usage record per model call, keyed by the grant run, and none for token counting', async () => {
    const tokens = createProxyTokenRegistry();
    const sessions = { bearer: async () => ({ token: 'cop', account: { apiBase: 'http://upstream.invalid' } }) } as unknown as CopilotSessions;
    const upstream: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/count_tokens')) return new Response(JSON.stringify({ input_tokens: 5 }), { headers: { 'content-type': 'application/json' } });
      return new Response(sse({ type: 'message_start', message: { model: 'claude-mapped', usage: { input_tokens: 11, output_tokens: 0 } } }, { type: 'message_delta', usage: { output_tokens: 6 } }), { headers: { 'content-type': 'text/event-stream' } });
    };
    const reports: Array<{ runId: string; report: ProviderUsageReport }> = [];
    proxy = await startLoopbackProviderProxy(createProviderProxyHandler({ tokens, sessions, fetch: upstream, onUsage: (grant, report) => reports.push({ runId: grant.runId, report }) }));
    const token = tokens.issue({ runId: 'run-7', credentialId: 'cred-1', secretRef: 'vault:x' });
    const call = (path: string) => fetch(`${proxy!.baseUrl}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' }).then((r) => r.text());
    expect(await call('/v1/messages')).toContain('message_delta');
    await call('/v1/messages/count_tokens');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reports).toEqual([{ runId: 'run-7', report: { model: 'claude-mapped', usage: { input_tokens: 11, output_tokens: 6 } } }]);
    expect(JSON.stringify(reports)).not.toContain(token);
  });
});
