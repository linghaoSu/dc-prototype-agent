import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';

import { connectTarget, createGateway, parseAllowedHosts, parseUpstream, proxyAuthorized, readProxyAuth } from '../k8s/base/egress-gateway.ts';

//   node --test deploy/tests/egress-gateway.test.ts

test('only exact allow-listed hosts on :443 are tunnelled', () => {
  const allowed = parseAllowedHosts(' chatgpt.com, API.openai.com ,bad host,');
  assert.deepEqual([...allowed], ['chatgpt.com', 'api.openai.com']);
  assert.equal(connectTarget('chatgpt.com:443', allowed), 'chatgpt.com');
  assert.equal(connectTarget('Api.OpenAI.com:443', allowed), 'api.openai.com');
  for (const bad of ['chatgpt.com:80', 'evil.com:443', '10.0.0.1:443', 'chatgpt.com.evil.com:443', undefined]) assert.equal(connectTarget(bad, allowed), null);
});

test('upstream must be an authenticated socks5h URL', () => {
  assert.equal(parseUpstream('socks5h://u:p@192.0.2.130:10808\n').host, '192.0.2.130');
  for (const bad of ['http://u:p@h:1', 'socks5h://h:1', 'socks5h://u:p@h']) assert.throws(() => parseUpstream(bad));
});

test('CONNECT is relayed through SOCKS5 user/pass auth to the named host', async () => {
  const seen: { user?: string; host?: string } = {};
  const socks = net.createServer((s) => {
    let stage = 0; let buf = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 3) { buf = buf.subarray(3); s.write(Buffer.from([5, 2])); stage = 1; }
      if (stage === 1 && buf.length >= 2 && buf.length >= 3 + buf[1]!) {
        const ul = buf[1]!; seen.user = buf.subarray(2, 2 + ul).toString(); const pl = buf[2 + ul]!;
        if (buf.length < 3 + ul + pl) return;
        buf = buf.subarray(3 + ul + pl); s.write(Buffer.from([1, 0])); stage = 2;
      }
      if (stage === 2 && buf.length >= 5 && buf.length >= 7 + buf[4]!) {
        seen.host = buf.subarray(5, 5 + buf[4]!).toString(); buf = buf.subarray(7 + buf[4]!);
        s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); stage = 3;
      }
      if (stage === 3 && buf.length) { s.write(Buffer.concat([Buffer.from('echo:'), buf])); buf = Buffer.alloc(0); }
    });
  });
  socks.listen(0, '127.0.0.1'); await once(socks, 'listening');
  const gw = createGateway(parseUpstream(`socks5h://agent:secret@127.0.0.1:${(socks.address() as net.AddressInfo).port}`), parseAllowedHosts('chatgpt.com'));
  gw.listen(0, '127.0.0.1'); await once(gw, 'listening');
  const port = (gw.address() as net.AddressInfo).port;
  const request = async (target: string, payload: string) => {
    const c = net.connect(port, '127.0.0.1'); await once(c, 'connect');
    c.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    let out = '';
    c.on('data', (d) => { out += d; if (out.includes('\r\n\r\n') && !out.includes('echo:') && out.startsWith('HTTP/1.1 200')) c.write(payload); });
    await new Promise((r) => setTimeout(r, 200)); c.destroy(); return out;
  };
  const ok = await request('chatgpt.com:443', 'ping');
  assert.match(ok, /^HTTP\/1\.1 200 Connection Established/);
  assert.match(ok, /echo:ping/);
  assert.deepEqual(seen, { user: 'agent', host: 'chatgpt.com' });
  assert.match(await request('evil.com:443', 'x'), /^HTTP\/1\.1 502/);
  gw.close(); socks.close();
});

test('a client reset while the upstream handshake is pending does not crash the gateway', async () => {
  const stalled = net.createServer(() => {});
  stalled.listen(0, '127.0.0.1'); await once(stalled, 'listening');
  const gw = createGateway(parseUpstream(`socks5h://agent:secret@127.0.0.1:${(stalled.address() as net.AddressInfo).port}`), parseAllowedHosts('chatgpt.com'));
  gw.listen(0, '127.0.0.1'); await once(gw, 'listening');
  const c = net.connect((gw.address() as net.AddressInfo).port, '127.0.0.1'); await once(c, 'connect');
  c.write('CONNECT chatgpt.com:443 HTTP/1.1\r\nHost: chatgpt.com:443\r\n\r\n');
  await new Promise((r) => setTimeout(r, 100));
  c.resetAndDestroy();
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(gw.listening);
  gw.closeAllConnections(); gw.close(); stalled.close();
});

const TOKEN = 'hub-egress-token-0123456789abcdef';
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

test('proxy authentication: open by default, required → only the right token passes, unconfigured → nothing passes', () => {
  assert.equal(proxyAuthorized(undefined, { required: false }), true);
  const auth = { required: true as const, token: TOKEN };
  assert.equal(proxyAuthorized(basic('hub', TOKEN), auth), true);
  for (const bad of [undefined, '', basic('hub', 'wrong'), basic('hub', ''), `Bearer ${TOKEN}`, basic('hub', `${TOKEN}x`)]) assert.equal(proxyAuthorized(bad, auth), false);
  assert.equal(proxyAuthorized(basic('hub', ''), { required: true, token: null }), false);
  assert.equal(proxyAuthorized(basic('hub', TOKEN), { required: true, token: null }), false);
  assert.deepEqual(readProxyAuth({}), { required: false });
  assert.deepEqual(readProxyAuth({ EGRESS_REQUIRE_PROXY_AUTH: '1' }, () => { throw new Error('ENOENT'); }), { required: true, token: null });
  assert.deepEqual(readProxyAuth({ EGRESS_REQUIRE_PROXY_AUTH: '1' }, () => 'short'), { required: true, token: null });
  assert.deepEqual(readProxyAuth({ EGRESS_REQUIRE_PROXY_AUTH: '1' }, () => `${TOKEN}\n`), { required: true, token: TOKEN });
});

test('an authenticated gateway answers 407 without or with a wrong credential, tunnels with the right one, and keeps its allow-list', async () => {
  const socks = net.createServer((s) => {
    let stage = 0; let buf = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 3) { buf = buf.subarray(3); s.write(Buffer.from([5, 2])); stage = 1; }
      if (stage === 1 && buf.length >= 2 && buf.length >= 3 + buf[1]! + (buf[2 + buf[1]!] ?? 0)) {
        const ul = buf[1]!; const pl = buf[2 + ul]!; buf = buf.subarray(3 + ul + pl); s.write(Buffer.from([1, 0])); stage = 2;
      }
      if (stage === 2 && buf.length >= 5 && buf.length >= 7 + buf[4]!) { buf = buf.subarray(7 + buf[4]!); s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); stage = 3; }
    });
  });
  socks.listen(0, '127.0.0.1'); await once(socks, 'listening');
  const up = parseUpstream(`socks5h://hub:secret@127.0.0.1:${(socks.address() as net.AddressInfo).port}`);
  const gw = createGateway(up, parseAllowedHosts('open.feishu.cn'), { required: true, token: TOKEN });
  gw.listen(0, '127.0.0.1'); await once(gw, 'listening');
  const closed = createGateway(up, parseAllowedHosts('open.feishu.cn'), { required: true, token: null });
  closed.listen(0, '127.0.0.1'); await once(closed, 'listening');
  const status = async (server: typeof gw, target: string, header?: string) => {
    const c = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1'); await once(c, 'connect');
    c.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${header ? `Proxy-Authorization: ${header}\r\n` : ''}\r\n`);
    const [first] = await once(c, 'data') as [Buffer];
    c.destroy();
    return first.toString().split('\r\n')[0];
  };
  assert.equal(await status(gw, 'open.feishu.cn:443'), 'HTTP/1.1 407 Proxy Authentication Required');
  assert.equal(await status(gw, 'open.feishu.cn:443', basic('hub', 'wrong-token-wrong-token')), 'HTTP/1.1 407 Proxy Authentication Required');
  assert.equal(await status(gw, 'open.feishu.cn:443', basic('hub', TOKEN)), 'HTTP/1.1 200 Connection Established');
  assert.equal(await status(gw, 'chatgpt.com:443', basic('hub', TOKEN)), 'HTTP/1.1 502 Bad Gateway');
  assert.equal(await status(closed, 'open.feishu.cn:443', basic('hub', TOKEN)), 'HTTP/1.1 407 Proxy Authentication Required');
  gw.close(); closed.close(); socks.close();
});
