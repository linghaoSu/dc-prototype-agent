import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageResponse } from '@open-design/contracts';
import { startServer, type StartServerResult } from '../../src/server.js';
import { ensureWorkspaceProject, insertProject, openDatabase, rebindWorkspaceProject, updateProject } from '../../src/db.js';
import { createRunUsageLedger } from '../../src/services/usage-ledger.js';
import * as usageLedgerModule from '../../src/services/usage-ledger.js';
import * as nativeAuthority from '../../src/services/native-workspace-authority.js';
import * as snapshots from '../../src/services/spec-snapshots.js';
import type { RunActor } from '../../src/auth/principal.js';
import { CONTROL_A, CONTROL_B, personalRowFor, startFakeHub, type FakeHub, type DirectoryRow } from '../helpers/fake-auth-hub.js';
import { ALICE, loginViaHttp, startGitLabHub } from '../helpers/native-gitlab-hub.js';
import { reserveTestPort } from '../helpers/test-port.js';

const exec = promisify(execFile);
const serviceToken = 'usage-service-token-' + 's'.repeat(32);
let previous: Map<string, string | undefined>, hub: FakeHub, started: StartServerResult | undefined, origin: string, temporary: string;
const db = () => openDatabase(process.env.OD_DATA_DIR!, { dataDir: process.env.OD_DATA_DIR! });
const team = (id: string): DirectoryRow => ({ workspaceId:id,workspaceName:id,workspaceType:'team',workspaceMemberId:'member-'+id,role:'member',gitlabAccessLevel: 30 as const,memberStatus:'active',lifecycleState:'active' });
const headers = (control = CONTROL_A, workspace?: string) => ({ authorization:'Bearer '+control, origin, ...(workspace ? {'x-od-workspace-id':workspace,'x-od-workspace-member-id':'member-'+workspace}: {}) });
const request = (route: string, control = CONTROL_A, workspace?: string) => fetch(origin+route,{headers:headers(control,workspace)});
async function boot() { started = await startServer({ port:Number(new URL(origin).port),host:'127.0.0.1',returnServer:true,staticDir:temporary }) as StartServerResult; }
async function stop() { if (started) { await Promise.resolve(started.shutdown()); await new Promise<void>(resolve=>started!.server.close(()=>resolve())); started=undefined; } }
beforeEach(async () => {
  previous=new Map(envKeys.map(key=>[key,process.env[key]])); for(const key of envKeys)delete process.env[key];
  hub=await startFakeHub(); temporary=mkdtempSync(path.join(os.tmpdir(),'design-loom-usage-')); writeFileSync(path.join(temporary,'index.html'),'<div>usage</div>');
  origin='http://127.0.0.1:'+await reserveTestPort();
  Object.assign(process.env,{OD_MULTI_USER:'1',OD_HUB_URL:hub.url,OD_PUBLIC_ORIGIN:origin,OD_ALLOWED_ORIGINS:origin,OD_SESSION_ENC_KEY:'ab'.repeat(32),OD_MULTI_USER_ALLOW_SHARED_PROCESS:'1',OD_PRINCIPAL_CACHE_MS:'60000',OD_API_TOKEN:serviceToken});
  await boot(); db().exec('DELETE FROM usage_attempts; DELETE FROM usage_requests; DELETE FROM usage_prices; DELETE FROM usage_budgets;');
}, 60_000);
afterEach(async () => { await stop(); vi.restoreAllMocks(); await hub.close(); rmSync(temporary,{recursive:true,force:true}); for(const [key,value] of previous){if(value===undefined)delete process.env[key];else process.env[key]=value;} }, 60_000);
function evidence(id:string, actor:string, cost:number, projectId?:string, workspaceId?:string) {
  const at=Date.now(),run={id,actorUserId:actor,createdAt:at,terminalAt:at+1,agentId:'claude',model:'m1',...(projectId?{projectId}:{}),...(workspaceId?{workspaceScope:{workspaceId}}:{})};
  const ledger=createRunUsageLedger(db()); ledger.observe(run,{event:'agent',timestamp:at,data:{type:'usage',usageScope:'run',usage:{input_tokens:10,output_tokens:3,total_tokens:13},costUsd:cost}}); ledger.settle(run);
}
async function cookieFor(user:'user-a'|'user-b') {
  hub.authorizeUserId=user; const start=await fetch(origin+'/api/auth/device',{method:'POST',headers:{origin,'content-type':'application/json'},body:'{}'}); expect(start.status).toBe(200);
  const flow=await start.json() as {loginId:string}; const complete=await fetch(origin+'/api/auth/device/token',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({loginId:flow.loginId})}); expect(complete.status).toBe(200);
  const body=await complete.json() as {session:{cookieValue:string}};return body.session.cookieValue;
}

const envKeys = ['OD_MULTI_USER','OD_HUB_URL','OD_HUB_CONTROL_KEY','OD_PUBLIC_ORIGIN','OD_ALLOWED_ORIGINS','OD_SESSION_ENC_KEY','OD_MULTI_USER_ALLOW_SHARED_PROCESS','OD_PRINCIPAL_CACHE_MS','OD_API_TOKEN','OD_DISABLE_API_AUTH'] as const;

describe('usage through actual daemon composition',()=>{
  it('captures with the actual native fixed actor and aborts on a runtime-key revocation without promoting PNG or document bytes', async () => {
    const native = await startGitLabHub();
    try {
      const factory = snapshots.createSpecSnapshotService;
      let fixedActor: RunActor | null = null, revoked = false;
      const revokeScope = vi.fn();
      vi.spyOn(snapshots, 'createSpecSnapshotService').mockImplementation(deps => factory({ ...deps,
        previewScopes: {
          mint: (id, workspace, options) => { fixedActor = options?.actor ?? null; return deps.previewScopes.mint(id, workspace, options); },
          revoke: scope => { revokeScope(scope); deps.previewScopes.revoke(scope); },
        },
        capture: async () => { revoked = true; await native.store.revokeApiKey(fixedActor!.runtimeKey, native.clock.now); return Buffer.from('must never promote'); },
      }));
      await stop(); process.env.OD_HUB_URL = native.hubUrl; await boot();
      const begun = await fetch(origin + '/api/auth/device', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
      expect(begun.status).toBe(200); const login = await begun.json() as { loginId: string; userCode: string };
      native.gitlab.approve(login.userCode, ALICE.id);
      const paired = await fetch(origin + '/api/auth/device/token', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ loginId: login.loginId }) });
      expect(paired.status).toBe(200); const cookie = (await paired.json() as { session: { cookieValue: string } }).session.cookieValue;
      const h = { origin, cookie: 'od_session=' + cookie, 'content-type': 'application/json' }, projectId = 'native-capture-revoked';
      expect((await fetch(origin + '/api/projects', { method: 'POST', headers: h, body: JSON.stringify({ id: projectId, name: 'native capture' }) })).status).toBe(200);
      const document = '<figure data-od-snapshot="page" data-src="../pages/main.html"></figure>';
      for (const [name, content] of [['pages/main.html', '<p>main</p>'], ['docs/spec.html', document]]) {
        expect((await fetch(origin + '/api/projects/' + projectId + '/files', { method: 'POST', headers: h, body: JSON.stringify({ name, content }) })).status).toBe(200);
      }
      const response = await fetch(origin + '/api/projects/' + projectId + '/spec-snapshots/sync', { method: 'POST', headers: h, body: JSON.stringify({ doc: 'docs/spec.html' }) });
      expect(response.status).toBe(403); expect(revoked).toBe(true); expect(fixedActor).toMatchObject({ hubUserId: String(ALICE.id) }); expect(revokeScope).toHaveBeenCalledOnce();
      const listed = await fetch(origin + '/api/projects/' + projectId + '/files', { headers: h }); expect(listed.status).toBe(200); const files = await listed.text();
      expect(files).not.toContain('.png'); expect(files).not.toContain('snapshots.lock.json');
    } finally { await native.close(); }
  });

  it('requires actual native Hub GitLab freshness for team usage, including outage and immediate group downgrade', async () => {
    const native = await startGitLabHub();
    try {
      const login = await loginViaHttp(native, ALICE.id);
      await stop(); process.env.OD_HUB_URL = native.hubUrl; await boot();
      const projectId = 'usage-native-gitlab-fresh';
      insertProject(db(), { id: projectId, name: 'native team usage', createdAt: Date.now(), updatedAt: Date.now(), metadata: { kind: 'prototype', gitlab: { provider: 'gitlab', projectId: 42, pathWithNamespace: 'design/usage', webUrl: native.gitlab.url + '/design/usage', defaultBranch: 'main', namespaceKind: 'group', groupId: 1000, workspaceId: 'g1000' } } });
      const directory = await (await fetch(native.hubUrl + '/api/v1/workspaces?fresh=required', { headers: { authorization: 'Bearer ' + login.controlKey } })).json() as { items: Array<{ workspaceId: string; workspaceMemberId: string }> };
      const memberId = directory.items.find(row => row.workspaceId === 'g1000')!.workspaceMemberId;
      ensureWorkspaceProject(db(), { projectId, workspaceId: 'g1000', visibility: 'team', resourceState: 'active', createdByWorkspaceMemberId: memberId });
      evidence('usage-native-known', login.user.id, 3, projectId, 'g1000');
      const read = () => fetch(origin + '/api/usage?scope=project&projectId=' + projectId, { headers: { origin, authorization: 'Bearer ' + login.controlKey, 'x-od-workspace-id': 'g1000', 'x-od-workspace-member-id': memberId } });
      const first = await read(); expect(first.status).toBe(200); expect((await first.json() as UsageResponse).totals.cost.value).toBe(3);
      const fresh = nativeAuthority.freshNativePrincipalDirectory;
      const race = vi.spyOn(nativeAuthority, 'freshNativePrincipalDirectory').mockImplementation(async principal => {
        const result = await fresh(principal);
        rebindWorkspaceProject(db(), projectId, { workspaceId: 'g2000', visibility: 'team', resourceState: 'active', createdByWorkspaceMemberId: memberId });
        return result;
      });
      expect((await read()).status).toBe(403); race.mockRestore();
      rebindWorkspaceProject(db(), projectId, { workspaceId: 'g1000', visibility: 'team', resourceState: 'active', createdByWorkspaceMemberId: memberId });
      native.gitlab.apiOutageStatus = 502;
      const unavailable = await read(); expect(unavailable.status).toBe(503); expect(await unavailable.text()).not.toContain('usage-native-known');
      native.gitlab.apiOutageStatus = null; native.gitlab.groups.get(1000)!.members[ALICE.id] = 10;
      const downgraded = await read(); expect(downgraded.status).toBe(403); expect(await downgraded.text()).not.toContain('usage-native-known');
    } finally { await native.close(); }
  });

  it('fresh native team authority rejects revocation and filters former workspace history after a project rebind',async()=>{
    const projectId='usage-team-project';const g=(workspaceId:string)=>({provider:'gitlab',projectId:42,pathWithNamespace:'team/usage',webUrl:'https://gitlab.example/team/usage',defaultBranch:'main',namespaceKind:'group',groupId:100,workspaceId});
    hub.directories.set('user-a',[personalRowFor('user-a'),team('usage-team-old'),team('usage-team-new')]);
    insertProject(db(),{id:projectId,name:'team usage',createdAt:Date.now(),updatedAt:Date.now(),metadata:{kind:'prototype',gitlab:g('usage-team-old')}});
    ensureWorkspaceProject(db(),{projectId,workspaceId:'usage-team-old',visibility:'team',resourceState:'active',createdByWorkspaceMemberId:'member-usage-team-old'});
    evidence('usage-old-a','user-a',1,projectId,'usage-team-old');evidence('usage-old-b','user-b',2,projectId,'usage-team-old');evidence('usage-new-a','user-a',4,projectId,'usage-team-new');
    const endpoint='/api/usage?scope=project&projectId='+projectId;
    const first=await request(endpoint,CONTROL_A,'usage-team-old');expect(first.status).toBe(200);expect((await first.json() as UsageResponse).totals.cost.value).toBe(3);
    rebindWorkspaceProject(db(),projectId,{workspaceId:'usage-team-new',visibility:'team',resourceState:'active',createdByWorkspaceMemberId:'member-usage-team-new'});updateProject(db(),projectId,{metadata:{kind:'prototype',gitlab:g('usage-team-new')}});
    const second=await request(endpoint,CONTROL_A,'usage-team-new');expect(second.status).toBe(200);expect((await second.json() as UsageResponse).attempts.map(row=>row.runId)).toEqual(['usage-new-a']);
    // The selector has a warm successful directory lease. The route's fresh
    // authority must nevertheless see immediate revocation in the same epoch.
    // A native fresh directory lists active memberships only: revocation is the
    // row's absence (a `removed` row is malformed and fails closed with 503).
    hub.directories.set('user-a',[personalRowFor('user-a')]);
    const denied=await request(endpoint,CONTROL_A,'usage-team-new');expect(denied.status).toBe(403);expect(await denied.text()).not.toContain('usage-old-b');
    expect((await request(endpoint,CONTROL_B,'usage-team-new')).status).toBe(403);
  });
});
