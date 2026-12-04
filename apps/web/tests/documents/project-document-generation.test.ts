import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectFile } from '@open-design/contracts';
import { workspaceContextFixture } from '../helpers/workspace-context';
import { fetchProjectFiles } from '../../src/providers/registry';
import { requestProjectDocumentGeneration, requestProjectSpecUpdate, ProjectSpecUpdateError } from '../../src/documents/project-document-generation';

vi.mock('../../src/providers/registry', async original => ({ ...await original<typeof import('../../src/providers/registry')>(), fetchProjectFiles: vi.fn() }));
const workspace = workspaceContextFixture({ workspaceId: 'w-author', workspaceMemberId: 'm-author' });
const business: ProjectFile = { name: 'briefs/business.html', type: 'file', size: 10, mtime: 1, kind: 'html', mime: 'text/html',
  artifactManifest: { version: 1, kind: 'html', renderer: 'html', title: 'Business', entry: 'briefs/business.html', exports: ['html'], sourceSkillId: 'prototype-spec-doc' } };
const legacy: ProjectFile = { name: 'docs/project.spec.html', type: 'file', size: 10, mtime: 1, kind: 'html', mime: 'text/html' };

type Call = { url: string; init: RequestInit | undefined };
function stubFetch(routes: { spec: Response | (() => Response); update?: Response | (() => Response) }) {
  const calls: Call[] = [];
  const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const pick = (value: Response | (() => Response)) => (typeof value === 'function' ? value() : value);
    if (url.endsWith('/spec/update')) return pick(routes.update ?? new Response(JSON.stringify({ runId: 'run-1', conversationId: 'conv-1', assistantMessageId: 'asst-1' }), { status: 202 }));
    if (url.endsWith('/spec')) return pick(routes.spec);
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', transport);
  return calls;
}
const specNotFound = (legacyHtml: boolean) => new Response(JSON.stringify({ error: { code: 'SPEC_NOT_FOUND', message: 'none' }, legacyHtml }), { status: 404 });
const specFound = (fingerprint: string) => new Response(JSON.stringify({ version: 2, fingerprint, screens: [] }), { status: 200 });

beforeEach(() => { vi.clearAllMocks(); vi.mocked(fetchProjectFiles).mockResolvedValue([business]); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('current actor project document action (POST /spec/update)', () => {
  it('starts a full generation with baseFingerprint null on a project without a spec and hands the run back', async () => {
    const calls = stubFetch({ spec: specNotFound(false) });
    const onStarted = vi.fn();
    expect(await requestProjectDocumentGeneration({ projectId: 'p1', conversationId: 'conv-1', workspaceContext: workspace, isCurrent: () => true, onStarted })).toBe(true);
    expect(fetchProjectFiles).toHaveBeenCalledExactlyOnceWith('p1', { workspaceContext: workspace, fresh: true, requireAuthoritative: true });
    const update = calls.find(call => call.url === '/api/projects/p1/spec/update')!;
    expect(update.init?.method).toBe('POST');
    expect(JSON.parse(String(update.init?.body))).toEqual({ mode: 'full', baseFingerprint: null, conversationId: 'conv-1' });
    expect(new Headers(update.init?.headers).get('x-od-workspace-id')).toBe('w-author');
    expect(onStarted).toHaveBeenCalledExactlyOnceWith({ runId: 'run-1', conversationId: 'conv-1', assistantMessageId: 'asst-1' });
  });

  it('carries the current fingerprint as the CAS base when a spec exists', async () => {
    const calls = stubFetch({ spec: specFound('f'.repeat(64)) });
    expect(await requestProjectDocumentGeneration({ projectId: 'p1', conversationId: null, workspaceContext: null, isCurrent: () => true, onStarted: vi.fn() })).toBe(true);
    const update = calls.find(call => call.url === '/api/projects/p1/spec/update')!;
    expect(JSON.parse(String(update.init?.body))).toEqual({ mode: 'full', baseFingerprint: 'f'.repeat(64) });
  });

  it('migrates when only the old HTML document exists (§7.1)', async () => {
    vi.mocked(fetchProjectFiles).mockResolvedValue([business, legacy]);
    const calls = stubFetch({ spec: specNotFound(true) });
    expect(await requestProjectDocumentGeneration({ projectId: 'p1', conversationId: 'conv-1', workspaceContext: workspace, isCurrent: () => true, onStarted: vi.fn() })).toBe(true);
    const update = calls.find(call => call.url === '/api/projects/p1/spec/update')!;
    expect(JSON.parse(String(update.init?.body))).toMatchObject({ mode: 'full', baseFingerprint: null, migrateFrom: 'docs/project.spec.html' });
  });

  it('a stale owner before read produces no HTTP and no Run', async () => {
    const calls = stubFetch({ spec: specNotFound(false) });
    const onStarted = vi.fn();
    expect(await requestProjectDocumentGeneration({ projectId: 'p1', conversationId: 'conv-1', workspaceContext: workspace, isCurrent: () => false, onStarted })).toBe(false);
    expect(fetchProjectFiles).not.toHaveBeenCalled(); expect(calls).toHaveLength(0); expect(onStarted).not.toHaveBeenCalled();
  });

  it('a pending files read cannot start a run after owner revocation', async () => {
    let current = true; let release!: () => void;
    vi.mocked(fetchProjectFiles).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve([business]); }));
    const calls = stubFetch({ spec: specNotFound(false) });
    const pending = requestProjectDocumentGeneration({ projectId: 'p1', conversationId: 'conv-1', workspaceContext: workspace, isCurrent: () => current, onStarted: vi.fn() });
    await vi.waitFor(() => expect(fetchProjectFiles).toHaveBeenCalledOnce());
    current = false; release();
    expect(await pending).toBe(false); expect(calls).toHaveLength(0);
  });

  it('an accepted run followed by owner change cannot paint an old success', async () => {
    let current = true;
    stubFetch({ spec: specNotFound(false) });
    expect(await requestProjectDocumentGeneration({ projectId: 'p1', conversationId: 'conv-1', workspaceContext: workspace, isCurrent: () => current, onStarted: () => { current = false; } })).toBe(false);
  });

  it.each([409, 401, 503])('a refused update (%s) is reported as not accepted', async status => {
    stubFetch({ spec: specNotFound(false), update: new Response(JSON.stringify({ error: { code: 'SPEC_UPDATE_BUSY', message: 'busy' }, runId: 'other' }), { status }) });
    const onStarted = vi.fn();
    expect(await requestProjectDocumentGeneration({ projectId: 'p1', conversationId: 'conv-1', workspaceContext: workspace, isCurrent: () => true, onStarted })).toBe(false);
    expect(onStarted).not.toHaveBeenCalled();
  });

  it('requestProjectSpecUpdate surfaces the daemon error code for the sections flow (H4-C)', async () => {
    stubFetch({ spec: specNotFound(false), update: new Response(JSON.stringify({ error: { code: 'SPEC_BASE_STALE', message: 'stale' }, currentFingerprint: 'a'.repeat(64) }), { status: 409 }) });
    await expect(requestProjectSpecUpdate('p1', { mode: 'sections', sectionIds: ['screen.x.fields'], baseFingerprint: 'b'.repeat(64) })).rejects.toMatchObject({ status: 409, code: 'SPEC_BASE_STALE' } satisfies Partial<ProjectSpecUpdateError>);
  });
});
