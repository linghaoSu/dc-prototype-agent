// #89 — a rotating login (codex / claude) shared above personal scope.
//
// Incident 2026-11-09: user 79's Codex login was bound at SYSTEM scope; a run
// of user 1149 materialized it into 1149's home, the copy stayed there after
// the run, and a later Codex process in that home (an interactive
// `codex login`) used the owner's single-use refresh token behind the owner's
// back — OpenAI then revoked the whole token family and every run of 79 failed
// with `token_revoked`. Invariants pinned here:
//   1. materialize / read-back / write-back of one login serialize on the
//      LOGIN (owner's row or credential id), not on the actor;
//   2. every attempt that materialized an oauth file reports one
//      `login_writeback` outcome — on the Kubernetes path (daemon-owned home)
//      too, `unchanged` included — and a borrowed copy is removed from the
//      borrower's home once the hub holds the bytes;
//   3. a rotating login is admitted into one home at a time
//      (`CREDENTIAL_LOGIN_IN_USE`, retryable), nothing is materialized on refusal.

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { LoginWritebackDiagnostic } from '@open-design/contracts';

import type { HubCredentialRouteBody, HubCredentialsApi, HubHttpResult, HubSecretsClient } from '../../src/auth/hub-client.js';
import { sealRunActor, type RunActor } from '../../src/auth/principal.js';
import { classifyRunFailure } from '../../src/run-failure-classification.js';
import { createCredentialRouter } from '../../src/services/credentials/router.js';
import { unavailableProviderRuntime } from '../../src/services/credentials/provider-runtime.js';
import { createCredentialSecretVault } from '../../src/services/credentials/secret-vault.js';
import { daemonOwnedHomeAccess } from '../../src/services/execution-isolation/index.js';
import { createLoginFileWriteBacks, LOGIN_CLAIM_OWED_MAX_MS } from '../../src/services/login-file-writeback.js';
import {
  isRotatingLogin,
  loginFileLockKey,
  loginFileLockSubject,
  loginFileSpec,
  materializeLoginFiles,
  withLoginFileLock,
  type LoginFileCredentialRef,
  type ReadBack,
} from '../../src/services/login-files.js';
import { createHubCredentialSource, createLocalCredentialSource, RunCredentialError, type LoginFileWriteBackResult, type RunCredentialSource } from '../../src/services/run-credentials.js';
import { __resetUserRuntimeHomesForTests, ensureUserRuntimeHomes, userRuntimeHomes } from '../../src/services/user-runtime-homes.js';

const sha = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');
const OWNER_LOGIN = JSON.stringify({ tokens: { access_token: 'eyJ-owner-ALPHA', refresh_token: 'rt-owner-1' }, last_refresh: '2026-11-09T06:45:11Z' });
const ROTATED = JSON.stringify({ tokens: { access_token: 'eyJ-owner-BETA', refresh_token: 'rt-owner-2' }, last_refresh: '2026-11-09T10:37:50Z' });
const codex = loginFileSpec('codex', 'auth.json')!;
const RUNTIME_KEY = 'odr_' + 'r'.repeat(40);
const actorOf = (hubUserId: string): RunActor => sealRunActor({ hubUserId, hubUrl: 'h', username: hubUserId, origin: 'principal', runtimeKey: RUNTIME_KEY });
const sharedRef = (owner = '79'): LoginFileCredentialRef => ({
  credentialId: `legacy:file:${owner}:codex`,
  route: { projectId: 'p1', workspaceId: 'g1', runner: 'codex' },
  ownerHubUserId: owner,
});
// What a Kubernetes subject Pod gives the daemon: the same uid, the per-user home on the daemon's PVC.
const k8s = daemonOwnedHomeAccess();

let dataDir: string;
beforeEach(() => {
  __resetUserRuntimeHomesForTests();
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'od-shared-login-'));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function recordingSource(answer: LoginFileWriteBackResult['kind'] = 'ok') {
  const puts: Array<{ actor: string; credentialId: string | null; revision: number; bytes: string }> = [];
  const source = {
    policy: 'strict',
    async writeBackLoginFile(actor: RunActor | null, file: ReadBack) {
      puts.push({ actor: actor!.hubUserId, credentialId: file.credentialRef?.credentialId ?? null, revision: file.revision, bytes: file.value!.toString('utf8') });
      return { kind: answer };
    },
  } as unknown as RunCredentialSource;
  return { source, puts };
}

describe('#89 lock key: one login, whichever home it lands in', () => {

  it('two actors on one credential serialize: the borrower materialize waits for the owner write-back section', async () => {
    let releaseOwner!: () => void;
    const ownerHeld = new Promise<void>((resolve) => { releaseOwner = resolve; });
    // The owner's read-back + hub PUT holds the login's lock …
    const ownerSection = withLoginFileLock(loginFileLockKey(loginFileLockSubject('79'), codex), () => ownerHeld);
    const borrowerHomes = ensureUserRuntimeHomes(dataDir, '1149');
    const target = codex.subjectPath(borrowerHomes);
    // … so the borrower (another actor, another home) cannot put the login down meanwhile.
    const borrower = materializeLoginFiles(borrowerHomes, [{ spec: codex, value: Buffer.from(OWNER_LOGIN), fingerprint: sha(OWNER_LOGIN), revision: 3, credentialRef: sharedRef('79') }], { hubUserId: '1149', runId: 'r-1149', attempt: 1, access: k8s });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(existsSync(target)).toBe(false);
    releaseOwner();
    await ownerSection;
    const [m] = await borrower;
    expect(m).toMatchObject({ outcome: 'written', credentialRef: { ownerHubUserId: '79' } });
    expect(readFileSync(target, 'utf8')).toBe(OWNER_LOGIN);
  });

  it('a stored login credential shared to two borrowers serializes them too', async () => {
    const ref: LoginFileCredentialRef = { credentialId: 'cred_team', route: { projectId: null, workspaceId: 'g1', runner: 'codex' }, ownerHubUserId: '79' };
    let release!: () => void;
    const held = withLoginFileLock(loginFileLockKey(loginFileLockSubject('a', ref), codex), () => new Promise<void>((resolve) => { release = resolve; }));
    const homes = ensureUserRuntimeHomes(dataDir, 'b');
    const pending = materializeLoginFiles(homes, [{ spec: codex, value: Buffer.from(OWNER_LOGIN), fingerprint: sha(OWNER_LOGIN), revision: 1, credentialRef: ref }], { hubUserId: 'b', runId: 'r-b', attempt: 1, access: k8s });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(existsSync(codex.subjectPath(homes))).toBe(false);
    release();
    await held;
    await pending;
    expect(existsSync(codex.subjectPath(homes))).toBe(true);
  });
});

describe('#89 write-back on the Kubernetes path (daemon-owned home)', () => {
  async function borrow(owner = '79', borrower = '1149', revision = 3) {
    const homes = ensureUserRuntimeHomes(dataDir, borrower);
    const materialized = await materializeLoginFiles(homes, [{ spec: codex, value: Buffer.from(OWNER_LOGIN), fingerprint: sha(OWNER_LOGIN), revision, credentialRef: sharedRef(owner) }], { hubUserId: borrower, runId: `r-${borrower}`, attempt: 1, access: k8s });
    return { homes, materialized, target: codex.subjectPath(homes) };
  }

  it('a borrower run that refreshed the login: one routed PUT, `ok`, and the copy leaves the borrower home', async () => {
    const { materialized, target } = await borrow();
    const { source, puts } = recordingSource('ok');
    const diagnostics: LoginWritebackDiagnostic[] = [];
    const wb = createLoginFileWriteBacks({ dataDir, runCredentials: source, homeAccess: () => k8s, emit: (_run, d) => diagnostics.push(d) });
    const run = { id: 'r-1149', actor: actorOf('1149') };
    wb.noteMaterialized(run, materialized);
    writeFileSync(target, ROTATED); // the subject Pod's codex rewrote auth.json on the shared PVC
    await wb.afterAttempt(run);
    expect(puts).toEqual([{ actor: '1149', credentialId: 'legacy:file:79:codex', revision: 3, bytes: ROTATED }]);
    expect(diagnostics).toEqual([{ type: 'login_writeback', agent: 'codex', fileKey: 'auth.json', outcome: 'ok' }]);
    expect(existsSync(target)).toBe(false);
    expect(JSON.stringify(diagnostics)).not.toContain('eyJ-owner');
  });

  it('an untouched borrowed login reports `unchanged` (it used to report nothing) and is removed as well', async () => {
    const { materialized, target } = await borrow();
    const { source, puts } = recordingSource();
    const diagnostics: LoginWritebackDiagnostic[] = [];
    const wb = createLoginFileWriteBacks({ dataDir, runCredentials: source, homeAccess: () => k8s, emit: (_run, d) => diagnostics.push(d) });
    const run = { id: 'r-1149', actor: actorOf('1149') };
    wb.noteMaterialized(run, materialized);
    await wb.afterAttempt(run);
    expect(puts).toEqual([]);
    expect(diagnostics.map((d) => d.outcome)).toEqual(['unchanged']);
    expect(existsSync(target)).toBe(false);
  });

  it('the owner home keeps its own login; a vanished file reports `missing`; a hub outage keeps the borrowed copy for the flush', async () => {
    // Owner: the same credential routed to its own owner is not borrowed.
    const own = await borrow('79', '79');
    const diagnostics: LoginWritebackDiagnostic[] = [];
    const { source } = recordingSource('unavailable');
    const wb = createLoginFileWriteBacks({ dataDir, runCredentials: source, homeAccess: () => k8s, emit: (_run, d) => diagnostics.push(d) });
    wb.noteMaterialized({ id: 'r-79', actor: actorOf('79') }, own.materialized);
    await wb.afterAttempt({ id: 'r-79', actor: actorOf('79') });
    expect(readFileSync(own.target, 'utf8')).toBe(OWNER_LOGIN);

    const gone = await borrow('79', 'gone');
    unlinkSync(gone.target);
    wb.noteMaterialized({ id: 'r-gone', actor: actorOf('gone') }, gone.materialized);
    await wb.afterAttempt({ id: 'r-gone', actor: actorOf('gone') });

    const outage = await borrow('79', 'outage');
    writeFileSync(outage.target, ROTATED);
    wb.noteMaterialized({ id: 'r-outage', actor: actorOf('outage') }, outage.materialized);
    await wb.afterAttempt({ id: 'r-outage', actor: actorOf('outage') });
    expect(readFileSync(outage.target, 'utf8')).toBe(ROTATED);
    expect(diagnostics.map((d) => d.outcome)).toEqual(['unchanged', 'missing', 'unavailable']);
  });
});

describe('#89 admission: one live home per rotating login', () => {
  it('a second home is refused while the first run is live or still owes its write-back; the same home is not', async () => {
    let clock = 1_000;
    const active = new Set<string>(['r-79']);
    const { source } = recordingSource();
    const wb = createLoginFileWriteBacks({ dataDir, runCredentials: source, homeAccess: () => k8s, emit: () => {}, isRunActive: (id) => active.has(id), now: () => clock });
    const subject = loginFileLockSubject('1149', sharedRef('79'));
    expect(wb.claim(subject, '79', 'r-79')).toBe(true);
    expect(wb.claim(subject, '1149', 'r-1149')).toBe(false); // borrower vs live owner run
    expect(wb.claim(subject, '79', 'r-79b')).toBe(true); // the owner's own concurrent run shares one home
    expect(wb.claim('user:someone-else', '1149', 'r-1149')).toBe(true); // a different login is unaffected

    // The owner's child exited: terminal, but the write-back is owed — still refused.
    active.delete('r-79');
    active.delete('r-79b');
    wb.expectWriteBack('r-79');
    expect(wb.claim(subject, '1149', 'r-1149')).toBe(false);
    // Write-back settled → the borrower may take it.
    await wb.afterAttempt({ id: 'r-79', actor: actorOf('79') });
    expect(wb.claim(subject, '1149', 'r-1149')).toBe(true);
    // …and now the owner is the one refused while the borrower runs.
    active.add('r-1149');
    expect(wb.claim(subject, '79', 'r-79c')).toBe(false);

    // A run that failed before spawn (never owed a write-back) never wedges the login.
    active.delete('r-1149');
    expect(wb.claim(subject, '79', 'r-79c')).toBe(true);

    // A write-back owed past the bound (hung release) stops blocking other homes.
    active.add('r-79c');
    wb.expectWriteBack('r-79c');
    active.delete('r-79c');
    clock += LOGIN_CLAIM_OWED_MAX_MS + 1;
    expect(wb.claim(subject, '1149', 'r-1149b')).toBe(true);
  });

  function fakeHub(routeBody: unknown) {
    const calls: string[] = [];
    const unused = async (): Promise<HubHttpResult> => ({ status: 500, body: null });
    const credentials: HubCredentialsApi = {
      list: unused, create: unused, update: unused, remove: unused, putVerification: unused, reveal: unused, audit: unused,
      bindings: unused, bind: unused, unbind: unused, binding: unused, setModelMapping: unused,
      async route(_key, _body: HubCredentialRouteBody) {
        calls.push('route');
        return { status: 200, body: routeBody };
      },
      async loginWriteBack() {
        return { status: 200, body: { revision: 4 } };
      },
    };
    const hub: HubSecretsClient = {
      async settings() {
        return { status: 200, body: { settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] }, revision: 1, secrets: [] } };
      },
      async reveal() {
        return { status: 200, body: { values: {}, unavailable: [] } };
      },
      async credentialFilesReveal() {
        return { status: 200, body: { files: {} } };
      },
      credentials,
    };
    return { hub, calls };
  }

  it('resolve refuses a borrowed codex login with CREDENTIAL_LOGIN_IN_USE (retryable) and materializes nothing', async () => {
    const credential = {
      id: 'legacy:file:79:codex', ownerHubUserId: '79', name: 'codex', kind: 'native-login-json', agents: ['codex'], status: 'active',
      disabledReason: null, envName: null, tail: '', settings: {}, verification: {}, origin: 'legacy-login-file', readOnly: true, createdAt: 'x', updatedAt: 'x',
    };
    const { hub } = fakeHub({ ok: true, layer: 'system', scope: 'system', bindingId: 'cbd_1', credential, modelMapping: null, secret: { type: 'files', files: { 'auth.json': { value: OWNER_LOGIN, fingerprint: sha(OWNER_LOGIN), revision: 3 } } } });
    const src = createHubCredentialSource({
      policy: 'strict', hub, local: createLocalCredentialSource({ readAppConfig: async () => ({}), dataDir }), dataDir, daemonInstanceId: 'd', loginFiles: false,
      router: createCredentialRouter({ mode: 'prefer', policy: 'strict', hub, daemonInstanceId: 'd', timeoutMs: 1_000 }),
      providerRuntime: () => unavailableProviderRuntime, vault: createCredentialSecretVault(),
    });
    const asked: string[] = [];
    const ctx = { runId: 'r-1149', purpose: 'run' as const, route: { projectId: 'p1', workspaceId: 'g1', explicitCredentialId: null } };
    let caught: unknown = null;
    try {
      await src.resolve(actorOf('1149'), 'codex', { ...ctx, claimLoginFile: (subject) => { asked.push(subject); return false; } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RunCredentialError);
    expect((caught as RunCredentialError).runErrorCode).toBe('CREDENTIAL_LOGIN_IN_USE:codex');
    expect((caught as RunCredentialError).retryable).toBe(true);
    expect(asked).toEqual(['user:79']);
    expect(existsSync(codex.subjectPath(userRuntimeHomes(dataDir, '1149')))).toBe(false);

    // Admitted → materialized as before, carrying the owner on its value-free ref.
    const res = await src.resolve(actorOf('1149'), 'codex', { ...ctx, claimLoginFile: () => true });
    expect(res.loginFiles?.[0]?.credentialRef).toMatchObject({ credentialId: 'legacy:file:79:codex', ownerHubUserId: '79' });

    const failure = classifyRunFailure({ result: 'failed', status: { status: 'failed', error: 'in use', errorCode: 'CREDENTIAL_LOGIN_IN_USE:codex', exitCode: null, signal: null }, errorCode: 'CREDENTIAL_LOGIN_IN_USE:codex', agentId: 'codex', events: [] });
    expect(failure).toMatchObject({ failure_category: 'rate_limit', failure_detail: 'credential_in_use', retryable: true, user_action: 'retry' });
  });
});
