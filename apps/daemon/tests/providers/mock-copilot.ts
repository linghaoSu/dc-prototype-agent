import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockCopilotRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface MockCopilotState {
  /** Successive results for `/login/oauth/access_token`. */
  pollResults: Array<Record<string, unknown>>;
  tokenStatus: number;
  /** Bearer handed out by the exchange; bumped per exchange. */
  bearerSerial: number;
  bearerTtlSeconds: number;
  tokenExtras: Record<string, unknown>;
  models: Array<Record<string, unknown>>;
  modelsStatus: number;
  requests: MockCopilotRequest[];
}

export interface MockCopilotServer {
  url: string;
  state: MockCopilotState;
  close(): Promise<void>;
  count(path: string): number;
}

/** GitHub + Copilot in one local server; every endpoint the provider runtime calls. */
export async function startMockCopilot(now: () => number = Date.now): Promise<MockCopilotServer> {
  const state: MockCopilotState = {
    pollResults: [{ access_token: 'gho_mock_github_token' }],
    tokenStatus: 200,
    bearerSerial: 0,
    bearerTtlSeconds: 1800,
    tokenExtras: { sku: 'copilot_enterprise_seat', token_based_billing: true, chat_enabled: true },
    models: [
      { id: 'gpt-5', name: 'GPT-5', vendor: 'OpenAI', capabilities: { type: 'chat' }, supported_endpoints: ['/chat/completions', '/responses'], billing: { multiplier: 1 } },
      { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5', vendor: 'Anthropic', capabilities: { type: 'chat' }, supported_endpoints: ['/chat/completions', '/v1/messages'] },
      { id: 'claude-haiku-4.5', name: 'Claude Haiku 4.5', vendor: 'Anthropic', capabilities: { type: 'chat' }, supported_endpoints: ['/v1/messages'] },
      { id: 'claude-opus-4.5', name: 'Claude Opus 4.5', vendor: 'Anthropic', capabilities: { type: 'chat' }, supported_endpoints: ['/v1/messages'] },
      { id: 'text-embedding-3-small', capabilities: { type: 'embeddings' } },
    ],
    modelsStatus: 200,
    requests: [],
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const path = (req.url ?? '/').split('?')[0]!;
      state.requests.push({ method: req.method ?? 'GET', path, headers: req.headers, body });
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (path === '/login/device/code') return json(200, { device_code: 'dev_123', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', interval: 5, expires_in: 900 });
      if (path === '/login/oauth/access_token') return json(200, state.pollResults.length > 1 ? state.pollResults.shift() : state.pollResults[0]);
      if (path === '/user') return json(200, { login: 'octo' });
      if (path === '/copilot_internal/v2/token') {
        if (state.tokenStatus !== 200) return json(state.tokenStatus, { message: 'nope' });
        state.bearerSerial += 1;
        return json(200, { token: `cop_bearer_${state.bearerSerial}`, expires_at: Math.floor(now() / 1000) + state.bearerTtlSeconds, endpoints: { api: 'https://api.enterprise.githubcopilot.com' }, ...state.tokenExtras });
      }
      if (path.endsWith('/models')) {
        if (state.modelsStatus !== 200) return json(state.modelsStatus, {});
        return json(200, { data: state.models });
      }
      if (path === '/v1/messages' || path === '/chat/completions' || path === '/responses') {
        if (req.headers.accept === 'text/event-stream' || body.includes('"stream":true')) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
          setTimeout(() => {
            res.write('data: {"type":"content_block_delta","delta":"hi"}\n\n');
            res.end('data: [DONE]\n\n');
          }, 20);
          return;
        }
        return json(200, { ok: true, path, echo: body, auth: req.headers.authorization ?? null });
      }
      json(404, { error: 'not found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    count: (path) => state.requests.filter((request) => request.path === path).length,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
