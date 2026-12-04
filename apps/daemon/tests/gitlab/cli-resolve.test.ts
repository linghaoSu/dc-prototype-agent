// F14g T-cli-resolve — `od project resolve <id> status|pick|accept|discard`
// against a stub daemon: `--json` echoes the DTOs verbatim; human output passes
// the team-work vocabulary (no sha/commit/branch/merge/conflict/marker, no
// 40-hex id); `accept` without `--yes` on a non-TTY prints the plan and exits 2
// with no POST; an unresolved pick exits 3 listing the paths; `accept --yes`
// passes both expected heads from the GET; `status` opens a session when none
// exists (404 RESOLVE_NO_SESSION → POST).

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectVersionId, ResolutionSession } from '@open-design/contracts';
import { runOdCli } from '../helpers/subprocess.js';

const VOCABULARY_RE = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo|conflicts?|markers?)\b/iu;
const HEX40 = /[0-9a-f]{40}/u;

const OWN = 'c'.repeat(40) as ProjectVersionId;
const TEAM = 'd'.repeat(40) as ProjectVersionId;
const BASE = 'b'.repeat(40) as ProjectVersionId;
const A = 'a'.repeat(40);
const E = 'e'.repeat(40);
const NOW = Date.now();
const actor = { kind: 'user' as const, displayName: 'Chen' };

const SESSION: ResolutionSession = {
  id: '11111111-1111-4111-8111-111111111111', projectId: 'p1', ownHead: OWN, teamHead: TEAM, mergeBase: BASE,
  clashes: [
    { path: 'index.html', kind: 'both-changed', fileKind: 'page', mine: { blob: A, mode: '100644', size: 10 }, theirs: { blob: E, mode: '100644', size: 12 }, binary: false, large: false, prompts: { mine: { runId: 'run-u', versionId: OWN, actor, createdAt: NOW, excerpt: 'Make the hero bold' }, theirs: { runId: 'run-v', versionId: TEAM, actor, createdAt: NOW, excerpt: 'Add pricing' } } },
    { path: 'styles/tokens.css', kind: 'both-changed', fileKind: 'code', mine: { blob: A, mode: '100644', size: 3 }, theirs: { blob: E, mode: '100644', size: 3 }, binary: false, large: false, prompts: { mine: null, theirs: null } },
    { path: 'old-hero.svg', kind: 'mine-deleted', fileKind: 'code', mine: null, theirs: { blob: E, mode: '100644', size: 3 }, binary: false, large: false, prompts: { mine: null, theirs: null } },
  ],
  autoKept: ['app.js'],
  picks: { 'index.html': { choice: 'mine' }, 'styles/tokens.css': { choice: 'mine' }, 'old-hero.svg': { choice: 'mine' } },
  staging: 'f'.repeat(40), pending: 0, state: 'ready', extraWrites: [], createdAt: NOW, updatedAt: NOW, expiresAt: NOW + 86_400_000,
};
const INCOMPLETE: ResolutionSession = { ...SESSION, picks: { ...SESSION.picks, 'index.html': { choice: 'unresolved', lastRunId: 'combine-1', reason: 'markers' } }, pending: 1, state: 'picking' };
const ACCEPTED = { version: { versionId: 'a1'.repeat(20), kind: 'chore', title: 'combine with team version', createdAt: NOW, actor, isCurrent: true, files: { added: 0, modified: 2, deleted: 0, renamed: 0, pages: ['index.html'], pagesTruncated: false }, contended: false, skipped: [] }, pushed: true, materialized: ['index.html', 'styles/tokens.css'] };

interface Captured { method: string; url: string; body: string }

async function startStub(): Promise<{ baseUrl: string; requests: Captured[]; state: { exists: boolean; incomplete: boolean }; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const state = { exists: false, incomplete: false };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = req.url ?? '';
      requests.push({ method: req.method ?? '', url, body: raw });
      res.setHeader('content-type', 'application/json');
      const send = (status: number, body: unknown) => { res.statusCode = status; res.end(JSON.stringify(body)); };
      const current = () => (state.incomplete ? INCOMPLETE : SESSION);
      if (url === '/api/projects/p1/resolve' && req.method === 'GET') return state.exists ? send(200, current()) : send(404, { error: { code: 'RESOLVE_NO_SESSION', message: 'no clashes are being resolved on your work' } });
      if (url === '/api/projects/p1/resolve' && req.method === 'POST') { state.exists = true; return send(200, current()); }
      if (url === '/api/projects/p1/resolve' && req.method === 'DELETE') { state.exists = false; res.statusCode = 204; return res.end(); }
      if (url === '/api/projects/p1/resolve/picks' && req.method === 'PUT') {
        const body = JSON.parse(raw) as { path: string; choice: 'mine' | 'theirs' };
        state.incomplete = false;
        return send(200, { ...SESSION, picks: { ...SESSION.picks, [body.path]: { choice: body.choice } } });
      }
      if (url === '/api/projects/p1/resolve/combine' && req.method === 'POST') return send(202, { runId: 'combine-2', conversationId: 'conv-2', session: { ...SESSION, state: 'combining', picks: { ...SESSION.picks, 'index.html': { choice: 'combining', runId: 'combine-2', conversationId: 'conv-2' } } } });
      if (url === '/api/projects/p1/resolve/accept' && req.method === 'POST') {
        const body = JSON.parse(raw) as { expectedOwnHead: string; expectedTeamHead: string };
        if (body.expectedOwnHead !== OWN || body.expectedTeamHead !== TEAM) return send(409, { error: { code: 'HISTORY_REF_MOVED', message: 'your work changed while this was open; check again' } });
        state.exists = false;
        return send(200, ACCEPTED);
      }
      if (url.startsWith('/api/projects/p2/resolve')) return send(409, { error: { code: 'RESOLVE_NO_CLASHES', message: 'your work combines cleanly with the team version; publish it' } });
      if (url.startsWith('/api/projects/p3/resolve')) return send(501, { error: { code: 'GITLAB_CONFLICTS_GIT_TOO_OLD', message: 'combining with the team version needs a newer git on the daemon host' } });
      send(404, { error: { code: 'PROJECT_NOT_FOUND', message: 'project not found' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('stub failed to bind');
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, state, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** A timeout or a CLI that never started throws with the elapsed time, budget and stream tails. */
async function runCli(args: string[], stdin = '', extraEnv: Record<string, string> = {}): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  delete env.OD_CLI_ASSUME_TTY;
  Object.assign(env, extraEnv);
  const { stdout, stderr, code } = await runOdCli(args, { localBudgetMs: 60_000, env, stdin });
  return { stdout, stderr, code };
}

describe('od project resolve (F14g §9)', { timeout: 180_000 }, () => {
  let stub: Awaited<ReturnType<typeof startStub>> | null = null;
  afterEach(async () => { await stub?.close(); stub = null; });

  it('status opens when none exists and --json echoes the DTO; human output passes the vocabulary; pick PUTs; regenerate POSTs combine with the note', async () => {
    stub = await startStub();
    const status = await runCli(['project', 'resolve', 'p1', 'status', '--json', '--daemon-url', stub.baseUrl]);
    expect(status.code, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toEqual(SESSION);
    expect(stub.requests.map((r) => `${r.method} ${r.url}`)).toEqual(['GET /api/projects/p1/resolve', 'POST /api/projects/p1/resolve']);
    const human = await runCli(['project', 'resolve', 'p1', 'status', '--daemon-url', stub.baseUrl]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('index.html');
    expect(human.stdout).toContain('changed on both sides');
    expect(human.stdout).toContain('keep yours');
    expect(human.stdout).toContain('you removed it · team changed it');
    expect(human.stdout).toContain('kept yours automatically');
    expect(human.stdout).toContain('ready to accept');
    expect(human.stdout).not.toMatch(VOCABULARY_RE);
    expect(human.stdout).not.toMatch(HEX40);
    const pick = await runCli(['project', 'resolve', 'p1', 'pick', 'styles/tokens.css', 'theirs', '--json', '--daemon-url', stub.baseUrl]);
    expect(pick.code, pick.stderr).toBe(0);
    expect(JSON.parse(pick.stdout).picks['styles/tokens.css']).toEqual({ choice: 'theirs' });
    const put = stub.requests.find((r) => r.method === 'PUT')!;
    expect(JSON.parse(put.body)).toEqual({ path: 'styles/tokens.css', choice: 'theirs' });
    const regen = await runCli(['project', 'resolve', 'p1', 'pick', 'index.html', 'regenerate', '--note-file', '-', '--json', '--daemon-url', stub.baseUrl], 'keep the hero red\n');
    expect(regen.code, regen.stderr).toBe(0);
    expect(JSON.parse(regen.stdout).runId).toBe('combine-2');
    const combine = stub.requests.find((r) => r.url.endsWith('/combine'))!;
    expect(JSON.parse(combine.body)).toEqual({ path: 'index.html', note: 'keep the hero red\n' });
    const humanRegen = await runCli(['project', 'resolve', 'p1', 'pick', 'index.html', 'regenerate', '--daemon-url', stub.baseUrl]);
    expect(humanRegen.stdout).toContain('The agent is redoing index.html on top of the team version');
    expect(humanRegen.stdout).not.toMatch(VOCABULARY_RE);
  });

  it('accept: no --yes → plan + exit 2 + no POST; unresolved → exit 3 listing paths; --yes → both heads from the GET; discard → DELETE; typed codes → exit 6 with sentences', async () => {
    stub = await startStub();
    stub.state.exists = true;
    const plan = await runCli(['project', 'resolve', 'p1', 'accept', '--daemon-url', stub.baseUrl]);
    expect(plan.code).toBe(2);
    expect(plan.stdout).toContain('Accept this resolution?');
    expect(plan.stdout).toContain('--yes');
    expect(plan.stdout).not.toMatch(VOCABULARY_RE);
    expect(stub.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
    // Item 17: on a TTY the plan is followed by a y/N question; `n` → exit 2, no POST; `y` → POST.
    const declined = await runCli(['project', 'resolve', 'p1', 'accept', '--daemon-url', stub.baseUrl], 'n\n', { OD_CLI_ASSUME_TTY: '1' });
    expect(declined.code).toBe(2);
    expect(declined.stdout).toContain('Accept resolution? [y/N]');
    expect(declined.stdout).not.toContain('--yes');
    expect(declined.stdout).toContain('Nothing changed.');
    expect(stub.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
    const confirmed = await runCli(['project', 'resolve', 'p1', 'accept', '--daemon-url', stub.baseUrl], 'y\n', { OD_CLI_ASSUME_TTY: '1' });
    expect(confirmed.code, confirmed.stderr).toBe(0);
    expect(confirmed.stdout).toContain('Combined with the team version');
    expect(stub.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/accept'))).toHaveLength(1);
    stub.requests.length = 0;
    stub.state.exists = true;
    stub.state.incomplete = true;
    const incomplete = await runCli(['project', 'resolve', 'p1', 'accept', '--yes', '--daemon-url', stub.baseUrl]);
    expect(incomplete.code).toBe(3);
    expect(incomplete.stderr).toContain('These still need a choice: index.html');
    expect(incomplete.stderr).toContain('needs a choice (the result was not usable)');
    expect(incomplete.stderr).not.toMatch(VOCABULARY_RE);
    expect(stub.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
    const incompleteJson = await runCli(['project', 'resolve', 'p1', 'accept', '--yes', '--json', '--daemon-url', stub.baseUrl]);
    expect(incompleteJson.code).toBe(3);
    expect(JSON.parse(incompleteJson.stdout)).toEqual({ error: { code: 'RESOLVE_INCOMPLETE', message: 'choose what to keep for every clash first', details: { unresolved: ['index.html'] } } });
    stub.state.incomplete = false;
    const accepted = await runCli(['project', 'resolve', 'p1', 'accept', '--yes', '--expect-head', OWN, '--json', '--daemon-url', stub.baseUrl]);
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(JSON.parse(accepted.stdout)).toEqual(ACCEPTED);
    const post = stub.requests.find((r) => r.url.endsWith('/accept'))!;
    expect(JSON.parse(post.body)).toEqual({ expectedOwnHead: OWN, expectedTeamHead: TEAM });
    stub.state.exists = true;
    const acceptedHuman = await runCli(['project', 'resolve', 'p1', 'accept', '--yes', '--expect-head', OWN, '--daemon-url', stub.baseUrl]);
    expect(acceptedHuman.code).toBe(0);
    expect(acceptedHuman.stdout).toContain('Combined with the team version · 2 files updated in your work');
    expect(acceptedHuman.stdout).not.toMatch(VOCABULARY_RE);
    expect(acceptedHuman.stdout).not.toMatch(HEX40);
    stub.state.exists = true;
    const discard = await runCli(['project', 'resolve', 'p1', 'discard', '--daemon-url', stub.baseUrl]);
    expect(discard.code).toBe(0);
    expect(discard.stdout).toContain('Stopped resolving. Your work stays as it is.');
    expect(stub.requests.filter((r) => r.method === 'DELETE')).toHaveLength(1);
    const clean = await runCli(['project', 'resolve', 'p2', 'status', '--daemon-url', stub.baseUrl]);
    expect(clean.code).toBe(6);
    expect(clean.stderr).toContain('Your work combines cleanly with the team version. Publish it.');
    const old = await runCli(['project', 'resolve', 'p3', 'status', '--daemon-url', stub.baseUrl]);
    expect(old.code).toBe(6);
    expect(old.stderr).toContain('needs a newer setup on the server; ask your admin');
    expect(old.stderr).not.toMatch(VOCABULARY_RE);
    const usage = await runCli(['project', 'resolve', 'p1', '--daemon-url', stub.baseUrl]);
    expect(usage.code).toBe(2);
    expect(usage.stderr).toContain('Usage: od project resolve <id>');
  });

  it('P1: accept --yes on a non-TTY without --expect-head exits 2 with no POST; --expect-head is sent as the expected head', async () => {
    stub = await startStub();
    stub.state.exists = true;
    const bare = await runCli(['project', 'resolve', 'p1', 'accept', '--yes', '--daemon-url', stub.baseUrl]);
    expect(bare.code).toBe(2);
    expect(bare.stderr).toContain('--expect-head');
    expect(stub.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/accept'))).toHaveLength(0);
    const other = 'e'.repeat(40);
    const pinned = await runCli(['project', 'resolve', 'p1', 'accept', '--yes', '--expect-head', other, '--json', '--daemon-url', stub.baseUrl]);
    void pinned;
    const post = stub.requests.find((r) => r.method === 'POST' && r.url.endsWith('/accept'))!;
    expect(JSON.parse(post.body)).toEqual({ expectedOwnHead: other, expectedTeamHead: TEAM });
    const bad = await runCli(['project', 'resolve', 'p1', 'accept', '--yes', '--expect-head', 'nope', '--daemon-url', stub.baseUrl]);
    expect(bad.code).toBe(2);
  });
});
