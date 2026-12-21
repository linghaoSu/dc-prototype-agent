import { describe, expect, it } from 'vitest';
import { runWorkbenchCli, type WorkbenchCliDeps } from '../../src/cli/workbench.js';

const PROJECT = '/api/projects/project-1';
const WORKSPACE = ['--workspace', 'team-1', '--workspace-member', 'member-1'];

function harness(responseBody: unknown = { ok: true }, status = 200, requestBody = '{"example":"request body"}') {
  const calls: Array<{ path: string; method: string; headers: Headers; body: unknown }> = [];
  const files: string[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const deps: WorkbenchCliDeps = {
    baseUrl: async () => 'https://daemon.example.test/',
    readRequestFile: (file) => {
      files.push(file);
      return file === 'invalid.json' ? '[' : requestBody;
    },
    fetch: async (url, options) => {
      const endpoint = new URL(String(url));
      calls.push({
        path: endpoint.pathname + endpoint.search,
        method: options?.method ?? 'GET',
        headers: new Headers(options?.headers),
        body: options?.body === undefined ? undefined : JSON.parse(String(options.body)),
      });
      return Response.json(responseBody, { status });
    },
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
  };

  return { calls, files, stdout, stderr, run: (args: string[]) => runWorkbenchCli(args, deps) };
}

describe('od workbench', () => {
  it.each([
    { args:['list'],method:'GET',path:'' },
    { args:['master','1:2','--revision','record'],method:'GET',path:'/master/1%3A2?expected=record' },
    ...['open','preview','publish'].map(name=>({args:[name,'--request-file','-'],method:'POST',path:'/'+name})),
  ])('routes the shared library $args through the daemon without project scope',async({args,method,path})=>{
    const h=harness();
    expect(await h.run(['library',...args,'--json'])).toBe(0);
    expect(h.calls[0]).toMatchObject({path:'/api/fig-library'+path,method});
    expect(JSON.parse(h.stdout.join(''))).toEqual({ok:true});
  });
  it.each([
    { args:['library','impact'],method:'POST',path:'/fig-library/impact',body:true },
    { args:['library','sync'],method:'POST',path:'/fig-library/sync',body:true },
    { args: ['fig','samples','--requirement','orders','--source','confirmed'], method:'GET', path:'/requirements/orders/fig/samples?source=confirmed' },
    { args: ['fig','source','--requirement','orders','--source','confirmed'], method:'GET', path:'/requirements/orders/fig/source?source=confirmed' },
    { args: ['fig','samples','--requirement','orders','--source','feishu'], method:'GET', path:'/requirements/orders/fig/samples?source=feishu' },
    { args: ['fig','samples','--requirement','orders','--source','draft'], method:'GET', path:'/requirements/orders/fig/samples?source=draft' },
    { args: ['fig','toolbars','--requirement','orders','--include','fig'], method:'GET', path:'/requirements/orders/fig/samples/toolbars?include=fig' },
    { args: ['fig','toolbars','--requirement','orders'], method:'GET', path:'/requirements/orders/fig/samples/toolbars' },
    { args: ['fig','deliveries','--requirement','orders'],method:'GET',path:'/requirements/orders/fig/deliveries' },
    { args: ['fig','delivery','pinned','--requirement','orders','--include','fig'],method:'GET',path:'/requirements/orders/fig/deliveries/pinned?include=fig' },
    { args: ['fig','freeze','--requirement','orders'],method:'POST',path:'/requirements/orders/fig/deliveries',body:true },
    { args: ['fig', 'diff', '--requirement', 'orders','--from','1','--to','3'],method:'GET',path:'/requirements/orders/fig/diff?from=1&to=3' },
    { args: ['fig', 'source', '--requirement', 'orders', '--source', 'feishu'], method:'GET',path:'/requirements/orders/fig/source?source=feishu' },
    { args: ['fig', 'show', '--requirement', 'orders', '--source-hash', 'digest'], method:'GET',path:'/requirements/orders/fig?sourceHash=digest' },
    { args: ['fig', 'save', '--requirement', 'orders'], method:'POST',path:'/requirements/orders/fig',body:true },
    { args: ['repo-mapping', 'get'], method: 'GET', path: '/repo-mapping' },
    { args: ['repo-mapping', 'set'], method: 'PUT', path: '/repo-mapping', body: true },
    { args: ['feature-groups', 'list'], method: 'GET', path: '/feature-groups' },
    { args: ['feature-groups', 'create'], method: 'POST', path: '/feature-groups', body: true },
    { args: ['feature-groups', 'replace'], method: 'PUT', path: '/feature-groups', body: true },
    { args: ['feature-groups', 'update', 'group/1'], method: 'PATCH', path: '/feature-groups/group%2F1', body: true },
    { args: ['feature-groups', 'delete', 'group-1'], method: 'DELETE', path: '/feature-groups/group-1' },
    { args: ['checkpoints', 'list', '--requirement', 'orders'], method: 'GET', path: '/requirements/orders/checkpoints' },
    { args: ['checkpoints', 'create', '--requirement', 'orders'], method: 'POST', path: '/requirements/orders/checkpoints', body: true },
    { args: ['pins', 'list', '--requirement', 'orders', '--screen', 'page 1.html'], method: 'GET', path: '/pins?reqId=orders&screenId=page+1.html' },
    { args: ['pins', 'create'], method: 'POST', path: '/pins', body: true },
    { args: ['pins', 'update', 'pin-1'], method: 'PATCH', path: '/pins/pin-1', body: true },
    { args: ['pins', 'reply', 'pin-1'], method: 'POST', path: '/pins/pin-1/replies', body: true },
    { args: ['pins', 'delete', 'pin-1'], method: 'DELETE', path: '/pins/pin-1' },
    { args: ['share-links', 'list'], method: 'GET', path: '/share-links' },
    { args: ['share-links', 'create'], method: 'POST', path: '/share-links', body: true },
    { args: ['share-links', 'revoke', 'shr-1'], method: 'DELETE', path: '/share-links/shr-1' },
    { args: ['memory', 'list'], method: 'GET', path: '/workbench-memories' },
    { args: ['memory', 'add'], method: 'POST', path: '/workbench-memories', body: true },
    { args: ['memory', 'remove', 'mem-1'], method: 'DELETE', path: '/workbench-memories/mem-1' },
    { args: ['tickets', 'list', '--requirement', 'orders'], method: 'GET', path: '/dev-tickets?reqId=orders' },
    { args: ['tickets', 'create'], method: 'POST', path: '/dev-tickets', body: true },
    { args: ['tickets', 'import'], method: 'POST', path: '/dev-tickets/import', body: true },
    { args: ['tickets', 'sync', 'ticket-1'], method: 'POST', path: '/dev-tickets/ticket-1/sync', body: true },
    { args: ['feishu-bot', 'get'], method: 'GET', path: '/feishu-bot' },
    { args: ['feishu-bot', 'set'], method: 'PUT', path: '/feishu-bot', body: true },
    { args: ['feishu-bot', 'notify'], method: 'POST', path: '/feishu-bot/notify', body: true },
    { args: ['feishu-bot', 'history', '--limit', '4'], method: 'GET', path: '/feishu-bot/notifications?limit=4' },
  ])('routes $args to the existing Workbench API', async ({ args, method, path, body }) => {
    const h = harness();
    const requestFile = body ? ['--request-file', '-'] : [];
    expect(await h.run([...args, '--project', 'project-1', ...WORKSPACE, ...requestFile, '--json'])).toBe(0);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ method, path: PROJECT + path, body: body ? { example: 'request body' } : undefined });
    expect(h.calls[0]?.headers.get('x-od-workspace-id')).toBe('team-1');
    expect(h.calls[0]?.headers.get('x-od-workspace-member-id')).toBe('member-1');
    expect(h.calls[0]?.headers.get('content-type')).toBe(body ? 'application/json' : null);
    expect(h.files).toEqual(body ? ['-'] : []);
    expect(h.stdout).toEqual(['{"ok":true}\n']);
  });

  it('resolves a share independently of the project and forwards its selected screen', async () => {
    const result = { teamRequirement: { title: 'Shared', markdown: '# Shared', version: null } };
    const h = harness(result);
    expect(await h.run(['share-links', 'resolve', 'preview_token', '--screen', 'pages/start.html', '--json'])).toBe(0);
    expect(h.calls[0]).toMatchObject({ method: 'GET', path: '/api/share/preview_token?screen=pages%2Fstart.html' });
    expect(JSON.parse(h.stdout[0]!)).toEqual(result);
  });

  it('requires a reviewed draft SHA for checkpoint rollback and relays a stale-draft conflict', async () => {
    const args = ['checkpoints', 'rollback', 'chk-1', '--project', 'project-1', '--requirement', 'orders', '--json'];
    const missing = harness();
    expect(await missing.run(args)).toBe(2);
    expect(await missing.run([...args, '--request-file', '-'])).toBe(2);
    expect(missing.calls).toEqual([]);

    const requestBody = { expectedContentSha256: 'a'.repeat(64) };
    const error = { error: { code: 'REQ_DOC_CHANGED', message: 'The draft changed.' }, contentSha256: 'current' };
    const h = harness(error, 409, JSON.stringify(requestBody));
    expect(await h.run([...args, '--request-file', '-'])).toBe(1);
    expect(h.calls[0]).toMatchObject({ method: 'POST', path: PROJECT + '/requirements/orders/checkpoints/chk-1/rollback', body: requestBody });
    expect(JSON.parse(h.stdout[0]!)).toEqual(error);
  });

  it('rejects invalid operations and inputs before contacting the daemon', async () => {
    const h = harness();
    expect(await h.run(['pins', 'unknown', '--project', 'project-1'])).toBe(2);
    expect(await h.run(['pins', 'delete', '..', '--project', 'project-1'])).toBe(2);
    expect(await h.run(['pins', 'list', '--project', 'project-1', '--workspace', 'team-1'])).toBe(2);
    expect(await h.run(['pins', 'create', '--project', 'project-1'])).toBe(2);
    expect(await h.run(['pins', 'create', '--project', 'project-1', '--request-file', 'invalid.json'])).toBe(2);
    expect(h.calls).toEqual([]);
  });
});
