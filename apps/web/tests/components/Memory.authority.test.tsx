// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryExtractionRecord } from '@open-design/contracts';
import { MemorySection } from '../../src/components/MemorySection';
import { MemoryToast } from '../../src/components/MemoryToast';
import { MemoryModelInline } from '../../src/components/MemoryModelInline';
import { I18nProvider } from '../../src/i18n';
import { authSessionStore, invalidateAuthSession } from '../../src/runtime/auth/use-auth-session';
import { userAccountStore } from '../../src/runtime/account/use-user-account';
import { useMemoryWrittenCard } from '../../src/runtime/useMemoryWrittenCard';
import { setMemorySubject } from '../helpers/memory-auth-session';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; };
const entry = (name: string) => ({ id: name, name, description: name, type: 'user', updatedAt: 1, body: `${name} body` });
const list = (name: string) => ({ enabled: true, chatExtractionEnabled: true, profileEnabled: true, rewriteEnabled: true, verifyEnabled: true, rootDir: '', index: name, entries: [entry(name)], extraction: null });
const record = (name: string): MemoryExtractionRecord => ({ id: name, kind: 'llm', startedAt: Date.now(), phase: 'success', userMessagePreview: name, writtenCount: 1, writtenIds: [name] });
const settings = (name: string) => ({ settings: { schemaVersion: 1, agentEnv: {}, agentModels: {}, defaultByokProfileId: 'own', byokProfiles: [{ id: 'own', label: name, protocol: 'anthropic', baseUrl: '', model: `${name}-model` }, { id: 'second', label: 'Second', protocol: 'openai', baseUrl: '', model: 'second-model' }] }, revision: 7, updatedAt: null, secrets: [], catalog: { fixed: [], prefixes: ['BYOK_API_KEY:'], idPattern: '^[a-z0-9-]{1,32}$' } });
const modelProps = { mode: 'api' as const, apiProtocol: 'anthropic' as const, chatApiKey: 'local-secret', chatBaseUrl: 'https://example.test', chatApiVersion: '', chatModel: 'claude-sonnet' };
class Stream {
  static instances: Stream[] = [];
  closed = false;
  listeners = new Map<string, EventListener[]>();
  constructor(readonly url: string) { Stream.instances.push(this); }
  addEventListener(name: string, fn: EventListener) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]); }
  close() { this.closed = true; }
  emit(name: string, body: unknown) { for (const fn of this.listeners.get(name) ?? []) fn(new MessageEvent(name, { data: JSON.stringify(body) })); }
}
function mountSection() { return render(<I18nProvider initial="en"><MemorySection /></I18nProvider>); }
async function openProfile() { fireEvent.click(await screen.findByRole('button', { name: 'Add or import memories' })); }
function daemon(subject: () => string, intercept?: (url: string, init?: RequestInit) => Promise<Response> | Response | undefined) {
  const requests: Array<{ url: string; method: string; body?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input); requests.push({ url, method: init?.method ?? 'GET', ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const replacement = intercept?.(url, init); if (replacement) return replacement;
    if (url === '/api/memory') return json(list(subject()));
    if (url === '/api/memory/tree') return json({ tree: [] });
    if (url === '/api/memory/extractions') return json({ extractions: [record(subject())] });
    if (url === '/api/memory/user_profile') return json({ entry: { ...entry('user_profile'), body: `- Role: ${subject()}` } });
    if (url === '/api/user/settings') return json(settings(subject()));
    if (url === '/api/user/keys') return json({ keys: [] });
    return json({}, 404);
  }));
  return requests;
}
beforeEach(() => { authSessionStore.reset(); userAccountStore.reset(); Stream.instances = []; vi.stubGlobal('EventSource', Stream); });
afterEach(() => { cleanup(); authSessionStore.reset(); userAccountStore.reset(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); window.sessionStorage.clear(); });

describe('mounted memory authority', () => {
  it('does not read, subscribe or offer provider writes before the session is verified', () => {
    authSessionStore.setFetcher(() => new Promise(() => {}));
    const requests = daemon(() => 'A');
    render(<I18nProvider initial="en"><MemorySection /><MemoryToast /><MemoryModelInline {...modelProps} /></I18nProvider>);
    expect(requests).toEqual([]); expect(Stream.instances).toEqual([]); expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('drops late A list, tree and history responses after a mounted switch to B', async () => {
    await setMemorySubject('A'); let current = 'A'; const held = deferred<Response>();
    daemon(() => current, (url) => current === 'A' && ['/api/memory', '/api/memory/tree', '/api/memory/extractions'].includes(url) ? held.promise.then((response) => response.clone()) : undefined);
    mountSection(); await waitFor(() => expect(Stream.instances).toHaveLength(1));
    current = 'B'; await setMemorySubject('B');
    await screen.findAllByText('B');
    await act(async () => { held.resolve(json({ ...list('A'), tree: [], extractions: [record('A')] })); });
    expect(screen.queryByText('A')).toBeNull(); expect(screen.getAllByText('B').length).toBeGreaterThan(0); expect(Stream.instances[0]?.closed).toBe(true);
  });

  it('drops retained A stream callbacks without a B reload or B history clear', async () => {
    await setMemorySubject('A'); let current = 'A'; const requests = daemon(() => current);
    mountSection(); await screen.findAllByText('A'); const old = Stream.instances[0]!;
    current = 'B'; await setMemorySubject('B'); await screen.findAllByText('B'); const count = requests.length;
    act(() => { old.emit('change', { kind: 'extract', count: 1 }); old.emit('extraction', { ...record('A late'), phase: 'running' }); old.emit('extraction', { ...record('B'), phase: 'cleared' }); });
    expect(requests).toHaveLength(count); expect(screen.queryByText('A late')).toBeNull(); expect(screen.getAllByText('B').length).toBeGreaterThan(0);
  });

  it('clears an A toast immediately and ignores its old stream even during extraction drain', async () => {
    await setMemorySubject('A');
    render(<I18nProvider initial="en"><MemoryToast subscriptionMode="activity" /></I18nProvider>);
    const old = Stream.instances[0]!;
    act(() => { old.emit('extraction', { ...record('A'), phase: 'running' }); old.emit('change', { kind: 'extract', count: 1 }); });
    expect(screen.getByRole('status')).toBeTruthy();
    await setMemorySubject('B'); expect(old.closed).toBe(true); expect(screen.queryByRole('status')).toBeNull();
    act(() => old.emit('change', { kind: 'extract', count: 9 }));
    expect(screen.queryByRole('status')).toBeNull();
    act(() => Stream.instances.at(-1)!.emit('change', { kind: 'extract', count: 2 }));
    expect(screen.getByRole('status').textContent).toContain('(2)');
  });

  it('releases A terminal close work without closing the new B stream', async () => {
    await setMemorySubject('A'); vi.useFakeTimers();
    const view = render(<I18nProvider initial="en"><MemoryToast subscriptionMode="activity" /></I18nProvider>);
    const old = Stream.instances[0]!;
    act(() => old.emit('extraction', { ...record('A'), phase: 'running' }));
    view.rerender(<I18nProvider initial="en"><MemoryToast subscriptionMode="off" /></I18nProvider>);
    act(() => {
      old.emit('extraction', record('A'));
      old.emit('extraction', record('A'));
    });
    expect(old.closed).toBe(false);
    await setMemorySubject('B'); expect(old.closed).toBe(true);
    view.rerender(<I18nProvider initial="en"><MemoryToast subscriptionMode="activity" /></I18nProvider>);
    const current = Stream.instances.at(-1)!;
    act(() => old.emit('extraction', record('A late')));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(current.closed).toBe(false);
    act(() => current.emit('change', { kind: 'extract', count: 2 }));
    expect(screen.getByRole('status').textContent).toContain('(2)');
  });

  it('drops a late A profile body and resets the draft when B opens the same editor', async () => {
    await setMemorySubject('A'); let current = 'A'; const held = deferred<Response>();
    daemon(() => current, (url) => url === '/api/memory/user_profile' && current === 'A' ? held.promise : undefined);
    mountSection(); await openProfile(); expect((screen.getByRole('button', { name: 'Save profile' }) as HTMLButtonElement).disabled).toBe(true);
    current = 'B'; await setMemorySubject('B'); await openProfile(); await screen.findByDisplayValue('B');
    await act(async () => held.resolve(json({ entry: { ...entry('user_profile'), body: '- Role: A secret' } })));
    expect(screen.queryByDisplayValue('A secret')).toBeNull(); expect(screen.getByDisplayValue('B')).toBeTruthy();
  });

  it('does not turn a late A profile save into B success or a B reload', async () => {
    await setMemorySubject('A'); let current = 'A'; const held = deferred<Response>();
    const requests = daemon(() => current, (url, init) => url === '/api/memory/user_profile' && init?.method === 'PUT' ? held.promise : undefined);
    mountSection(); await openProfile(); await screen.findByDisplayValue('A'); fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    current = 'B'; await setMemorySubject('B'); await openProfile(); await screen.findByDisplayValue('B'); const count = requests.length;
    await act(async () => held.resolve(json({ ok: true })));
    expect(screen.queryByText('Profile saved')).toBeNull(); expect(requests).toHaveLength(count); expect((screen.getByRole('button', { name: 'Save profile' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('rechecks authority after a confirmation before deleting history', async () => {
    await setMemorySubject('A'); const requests = daemon(() => 'A'); mountSection(); await screen.findAllByText('A');
    authSessionStore.setFetcher(() => new Promise(() => {}));
    vi.spyOn(window, 'confirm').mockImplementation(() => { void invalidateAuthSession(); return true; });
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(requests.filter((request) => request.method === 'DELETE')).toEqual([]);
  });

  it('uses account revision CAS for the native picker without raw extraction writes', async () => {
    await setMemorySubject('A'); const requests = daemon(() => 'A', (url, init) => url === '/api/user/settings' && init?.method === 'PUT' ? json({ revision: 8, updatedAt: null }) : undefined);
    render(<I18nProvider initial="en"><MemoryModelInline {...modelProps} /></I18nProvider>);
    const picker = await screen.findByRole('combobox', { name: 'Memory model' }); await waitFor(() => expect((picker as HTMLSelectElement).disabled).toBe(false));
    fireEvent.change(picker, { target: { value: 'second' } });
    await waitFor(() => expect(requests.some((request) => request.method === 'PUT')).toBe(true));
    expect(requests.find((request) => request.method === 'PUT')?.body).toEqual({ settings: { ...settings('A').settings, defaultByokProfileId: 'second' }, revision: 7 });
    expect(requests.some((request) => request.url === '/api/memory/config')).toBe(false);
    expect(screen.getByText('Uses your saved default provider and model. Changes also apply to chat.')).toBeTruthy();
  });

  it('drops native A catalog metadata when the same picker stays mounted for B', async () => {
    await setMemorySubject('A'); let current = 'A'; const held = deferred<Response>();
    const requests = daemon(() => current, (url) => url === '/api/user/settings' && current === 'A' ? held.promise : undefined);
    render(<I18nProvider initial="en"><MemoryModelInline {...modelProps} /></I18nProvider>);
    await waitFor(() => expect(requests.some((request) => request.url === '/api/user/settings')).toBe(true));
    current = 'B'; await setMemorySubject('B'); await screen.findByRole('option', { name: 'B · B-model' });
    await act(async () => held.resolve(json(settings('A'))));
    expect(screen.queryByRole('option', { name: 'A · A-model' })).toBeNull();
    expect(screen.getByRole('option', { name: 'B · B-model' })).toBeTruthy();
  });

  it('does not clear B config state or refetch B after an A toggle response', async () => {
    await setMemorySubject('A'); let current = 'A'; const held = deferred<Response>();
    const requests = daemon(() => current, (url, init) => url === '/api/memory/config' && init?.method === 'PATCH' ? held.promise : undefined);
    mountSection(); await screen.findAllByText('A'); fireEvent.click(screen.getByRole('tab', { name: /^How it works/ })); fireEvent.click(screen.getByRole('checkbox', { name: 'Learn from chats' }));
    current = 'B'; await setMemorySubject('B'); await screen.findAllByText('B'); const count = requests.length;
    await act(async () => held.resolve(json({ error: 'old A failure' }, 500)));
    fireEvent.click(screen.getByRole('tab', { name: /^How it works/ }));
    expect((screen.getByRole('checkbox', { name: 'Learn from chats' }) as HTMLInputElement).checked).toBe(true);
    expect(requests).toHaveLength(count);
  });

  it('cancels a local provider-secret resync before B mounts the native picker', async () => {
    await setMemorySubject(); vi.useFakeTimers(); let current = 'Local'; const requests = daemon(() => current, (url) => url === '/api/memory' ? json({ ...list('Local'), extraction: { provider: 'anthropic', model: 'cheaper-model', baseUrl: '', apiVersion: '', apiKeyTail: '', apiKeyConfigured: false } }) : undefined);
    render(<I18nProvider initial="en"><MemoryModelInline {...modelProps} /></I18nProvider>);
    await act(async () => {}); expect(screen.getByDisplayValue('cheaper-model')).toBeTruthy();
    await act(async () => vi.advanceTimersByTimeAsync(299));
    expect(requests.some((request) => request.url === '/api/memory/config')).toBe(false);
    current = 'B'; await setMemorySubject('B'); expect(screen.getByTestId('memory-model-native')).toBeTruthy();
    // The stale local debounce reaches its boundary after the B commit.
    await act(async () => vi.advanceTimersByTimeAsync(1));
    await act(async () => vi.advanceTimersByTimeAsync(350));
    expect(requests.some((request) => request.url === '/api/memory/config')).toBe(false); expect(screen.queryByDisplayValue('cheaper-model')).toBeNull();
  });
});

describe('memory written-card polling authority', () => {
  it('drops A records before a follow-up B memory read and starts a fresh B turn window', async () => {
    await setMemorySubject('A'); vi.useFakeTimers(); let current = 'A'; const held = deferred<Response>();
    const requests = daemon(() => current, (url) => url === '/api/memory/extractions' && current === 'A' ? held.promise : undefined);
    const hook = renderHook(({ active }) => useMemoryWrittenCard(active), { initialProps: { active: false } });
    hook.rerender({ active: true }); hook.rerender({ active: false }); await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(requests.map((request) => request.url)).toEqual(['/api/memory/extractions']);
    current = 'B'; await setMemorySubject('B'); await act(async () => held.resolve(json({ extractions: [record('A')] })));
    expect(requests.some((request) => request.url === '/api/memory')).toBe(false); expect(hook.result.current.batch).toBeNull();
    hook.rerender({ active: true }); hook.rerender({ active: false }); await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(hook.result.current.batch?.entries.map((item) => item.name)).toEqual(['B']);
  });

  it('does not reinterpret an A run already active at the switch as a completed B turn', async () => {
    await setMemorySubject('A'); vi.useFakeTimers(); const requests = daemon(() => 'B');
    const hook = renderHook(({ active }) => useMemoryWrittenCard(active), { initialProps: { active: true } });
    await setMemorySubject('B'); hook.rerender({ active: false }); await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(requests).toEqual([]); expect(hook.result.current.batch).toBeNull();
  });

  it('drops late A entry names and fences A dismiss from a B batch', async () => {
    await setMemorySubject('A'); vi.useFakeTimers(); let current = 'A'; const held = deferred<Response>();
    const requests = daemon(() => current, (url) => url === '/api/memory' && current === 'A' ? held.promise : undefined);
    const hook = renderHook(({ active }) => useMemoryWrittenCard(active), { initialProps: { active: false } }); const oldDismiss = hook.result.current.dismiss;
    hook.rerender({ active: true }); hook.rerender({ active: false }); await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(requests.some((request) => request.url === '/api/memory')).toBe(true);
    current = 'B'; await setMemorySubject('B'); await act(async () => held.resolve(json(list('A')))); expect(hook.result.current.batch).toBeNull();
    hook.rerender({ active: true }); hook.rerender({ active: false }); await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(hook.result.current.batch?.entries.map((item) => item.name)).toEqual(['B']); act(() => oldDismiss()); expect(hook.result.current.batch?.key).toBe('B');
  });
});
