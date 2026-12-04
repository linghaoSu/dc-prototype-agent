// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEffect, useState, type ComponentProps } from 'react';
import { normalizePrototypeStateReference, type PrototypeStateReference } from '@open-design/contracts';
import { FileWorkspace, PROJECT_FLOW_TAB } from '../../src/components/FileWorkspace';
import { I18nProvider } from '../../src/i18n';
import { authSessionStore } from '../../src/runtime/auth/use-auth-session';
import { projectWorkStore, setViewingLine } from '../../src/runtime/team-work/team-work-store';
import { CollabProvider, useProjectCollabContext } from '../../src/collab/collab-context';
import { setMemorySubject } from '../helpers/memory-auth-session';
import type { ProjectFile } from '../../src/types';

const child = vi.hoisted(() => ({ flow: null as ComponentProps<typeof import('../../src/components/ProjectFlow').ProjectFlow> | null,
  viewer: null as ComponentProps<typeof import('../../src/components/FileViewer').FileViewer> | null,
  history: null as ComponentProps<typeof import('../../src/components/ProjectHistoryPanel').ProjectHistoryPanel> | null,
  version: null as ComponentProps<typeof import('../../src/components/ProjectVersionViewer').ProjectVersionViewer> | null }));
vi.mock('../../src/components/ProjectFlow', () => ({ ProjectFlow: (props: ComponentProps<typeof import('../../src/components/ProjectFlow').ProjectFlow>) => { child.flow = props; return <div data-testid="workspace-flow">Flow canvas</div>; } }));
vi.mock('../../src/components/FileViewer', async original => ({ ...await original<typeof import('../../src/components/FileViewer')>(), FileViewer: (props: ComponentProps<typeof import('../../src/components/FileViewer').FileViewer>) => { child.viewer = props; return <div data-testid="workspace-file-state">{props.prototypeStateReference?.state ?? 'default'}</div>; } }));
vi.mock('../../src/components/ProjectHistoryPanel', async original => ({ ...await original<typeof import('../../src/components/ProjectHistoryPanel')>(), ProjectHistoryPanel: (props: ComponentProps<typeof import('../../src/components/ProjectHistoryPanel').ProjectHistoryPanel>) => { child.history = props; return <div data-testid="workspace-history" />; } }));
vi.mock('../../src/components/ProjectVersionViewer', () => ({ ProjectVersionViewer: (props: ComponentProps<typeof import('../../src/components/ProjectVersionViewer').ProjectVersionViewer>) => { child.version = props; return <div data-testid="workspace-pinned-file">{props.filePath}</div>; } }));
vi.mock('../../src/providers/registry', async original => ({ ...await original<typeof import('../../src/providers/registry')>(), fetchProjectFileText: vi.fn().mockResolvedValue(''), fetchProjectFolders: vi.fn().mockResolvedValue([]) }));

const file: ProjectFile = { name: 'page.html', path: 'page.html', type: 'file', size: 120, mtime: 1, kind: 'html', mime: 'text/html' };
const reference = normalizePrototypeStateReference({ file: file.name, state: 'drawer', viewport: { width: 1280, height: 800 } });
const changed = vi.fn();
function workspace(active: string | null = PROJECT_FLOW_TAB, projectId = 'p', viewerOnly = false) { return <I18nProvider initial="en"><FileWorkspace projectId={projectId} projectKind="prototype" viewerOnly={viewerOnly} files={[file]} liveArtifacts={[]} isDeck={false} onRefreshFiles={vi.fn()} tabsState={{ tabs: [file.name], active }} onTabsStateChange={changed} /></I18nProvider>; }
beforeEach(async () => { projectWorkStore.reset(); authSessionStore.reset(); changed.mockClear(); child.flow = null; child.viewer = null; child.history = null; child.version = null; await setMemorySubject('A'); vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); vi.stubGlobal('fetch', vi.fn(async () => Response.json({ files: [file], versions: [], plugins: [] }))); });
afterEach(() => { cleanup(); projectWorkStore.reset(); authSessionStore.reset(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('persistent Flow workspace entry', () => {
  it('records an explicit click on the already visible Design Files root while saved tabs are empty', async () => {
    render(<I18nProvider initial="en"><FileWorkspace projectId="p" projectKind="prototype" files={[]} liveArtifacts={[]} isDeck={false} onRefreshFiles={vi.fn()} tabsState={{ tabs: [], active: null }} onTabsStateChange={changed} /></I18nProvider>);
    fireEvent.click(screen.getByTestId('design-files-tab'));
    expect(changed).toHaveBeenLastCalledWith({ tabs: [], active: '__design_files__' });
  });

  it('does not save an empty fallback over a parent hydration reset of an active named tab', async () => {
    const saved = { tabs: [file.name], active: file.name, prototypeStates: [reference] };
    const renderState = (tabsState: ComponentProps<typeof FileWorkspace>['tabsState']) =>
      <I18nProvider initial="en"><FileWorkspace projectId="p" projectKind="prototype" files={[file]} liveArtifacts={[]} isDeck={false} onRefreshFiles={vi.fn()} tabsState={tabsState} onTabsStateChange={changed} /></I18nProvider>;
    const view = render(renderState(saved));
    await waitFor(() => expect(child.viewer?.prototypeStateReference).toEqual(reference));
    view.rerender(renderState({ tabs: [], active: null }));
    await act(async () => { await Promise.resolve(); });
    expect(changed).not.toHaveBeenCalled();
    view.rerender(renderState(saved));
    await waitFor(() => expect(child.viewer?.prototypeStateReference).toEqual(reference));
    expect(changed).not.toHaveBeenCalled();
  });

  it('defers a route echo until project resource authority settles and keeps its saved named tuple', async () => {
    const tabsState = { tabs: [file.name], active: file.name, prototypeStates: [reference] };
    const openRequest = { name: file.name, nonce: 1, source: 'route' as const };
    function ScopedWorkspace({ ready }: { ready: boolean }) {
      const current = useProjectCollabContext();
      return <CollabProvider value={{ ...current, projectResourceAuthority: ready ? 'local' : 'pending', workspaceContextLoading: !ready }}><I18nProvider initial="en"><FileWorkspace projectId="p" projectKind="prototype" files={[file]} liveArtifacts={[]} isDeck={false} onRefreshFiles={vi.fn()} tabsState={tabsState} openRequest={openRequest} onTabsStateChange={changed} /></I18nProvider></CollabProvider>;
    }
    const view = render(<ScopedWorkspace ready={false} />);
    await act(async () => { await Promise.resolve(); });
    expect(changed).not.toHaveBeenCalled();
    expect(child.viewer?.prototypeStateReference).toBeNull();
    view.rerender(<ScopedWorkspace ready />);
    await waitFor(() => expect(child.viewer?.prototypeStateReference).toEqual(reference));
    expect(changed).not.toHaveBeenCalled();
  });

  it('keeps a newer root selection over a deferred route echo and still accepts a later route', async () => {
    const deferredRoute = { name: file.name, nonce: 1, source: 'route' as const };
    function ScopedWorkspace({ ready, request = deferredRoute }: { ready: boolean; request?: typeof deferredRoute }) {
      const current = useProjectCollabContext();
      const [tabsState, setTabsState] = useState<ComponentProps<typeof FileWorkspace>['tabsState']>({ tabs: [file.name], active: file.name });
      return <CollabProvider value={{ ...current, projectResourceAuthority: ready ? 'local' : 'pending', workspaceContextLoading: !ready }}><I18nProvider initial="en"><FileWorkspace projectId="p" projectKind="prototype" files={[file]} liveArtifacts={[]} isDeck={false} onRefreshFiles={vi.fn()} tabsState={tabsState} openRequest={request} onTabsStateChange={next => { changed(next); setTabsState(next); }} /></I18nProvider></CollabProvider>;
    }
    const view = render(<ScopedWorkspace ready={false} />);
    fireEvent.click(screen.getByTestId('design-files-tab'));
    expect(screen.getByTestId('design-files-tab')).toHaveAttribute('aria-selected', 'true');
    expect(changed).toHaveBeenLastCalledWith({ tabs: [file.name], active: '__design_files__' });
    changed.mockClear();
    view.rerender(<ScopedWorkspace ready />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('design-files-tab')).toHaveAttribute('aria-selected', 'true');
    expect(changed).not.toHaveBeenCalled();
    view.rerender(<ScopedWorkspace ready request={{ ...deferredRoute, nonce: 2 }} />);
    await waitFor(() => expect(screen.getByRole('tab', { name: /^page\.html/u })).toHaveAttribute('aria-selected', 'true'));
    expect(changed).toHaveBeenLastCalledWith({ tabs: [file.name], active: file.name });
  });

  it('opens the default state for an initial explicit request even when a saved named tuple is active', async () => {
    render(<I18nProvider initial="en"><FileWorkspace projectId="p" projectKind="prototype" files={[file]} liveArtifacts={[]} isDeck={false} onRefreshFiles={vi.fn()} tabsState={{ tabs: [file.name], active: file.name, prototypeStates: [reference] }} openRequest={{ name: file.name, nonce: 1 }} onTabsStateChange={changed} /></I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('workspace-file-state').textContent).toBe('default'));
    expect(changed).toHaveBeenLastCalledWith({ tabs: [file.name], active: file.name });
  });

  it('opens a focused chat batch in its default state while retaining other files saved tuples', async () => {
    const otherFile = { ...file, name: 'other.html', path: 'other.html' };
    const other = normalizePrototypeStateReference({ ...reference, file: otherFile.name });
    const initialTabs = { tabs: [file.name, otherFile.name], active: file.name, prototypeStates: [reference, other] };
    function BatchedWorkspace() {
      const [tabsState, setTabsState] = useState(initialTabs);
      const [openRequest, setOpenRequest] = useState<ComponentProps<typeof FileWorkspace>['openRequest']>(null);
      return <I18nProvider initial="en"><button onClick={() => setOpenRequest({ name: file.name, nonce: 1, openBatch: [file.name, otherFile.name] })}>Open chat batch</button><FileWorkspace projectId="p" projectKind="prototype" files={[file, otherFile]} liveArtifacts={[]} isDeck={false} onRefreshFiles={vi.fn()} tabsState={tabsState} onTabsStateChange={next => { changed(next); setTabsState({ ...next, active: next.active ?? file.name, prototypeStates: next.prototypeStates ?? [] }); }} openRequest={openRequest} /></I18nProvider>;
    }
    render(<BatchedWorkspace />);
    await waitFor(() => expect(child.viewer?.prototypeStateReference).toEqual(reference));
    fireEvent.click(screen.getByRole('button', { name: 'Open chat batch' }));
    await waitFor(() => expect(child.viewer?.prototypeStateReference).toBeNull());
    expect(changed).toHaveBeenLastCalledWith({ tabs: initialTabs.tabs, active: file.name, prototypeStates: [other] });
  });

  it('does not replay a consumed explicit request over closed tabs when resource authority settles', async () => {
    const openRequest = { name: file.name, nonce: 1 };
    function ScopedWorkspace({ ready }: { ready: boolean }) {
      const current = useProjectCollabContext();
      return <CollabProvider value={{ ...current, projectResourceAuthority: ready ? 'local' : 'pending', workspaceContextLoading: !ready }}><I18nProvider initial="en"><FileWorkspace projectId="p" projectKind="prototype" files={[file]} liveArtifacts={[]} isDeck={false} onRefreshFiles={vi.fn()} tabsState={{ tabs: [], active: null }} openRequest={openRequest} onTabsStateChange={changed} /></I18nProvider></CollabProvider>;
    }
    const view = render(<ScopedWorkspace ready={false} />);
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    view.rerender(<ScopedWorkspace ready={false} />); changed.mockClear();
    view.rerender(<ScopedWorkspace ready />);
    await act(async () => { await Promise.resolve(); });
    expect(changed).not.toHaveBeenCalled();
  });

  it('persists a canonical named tuple through the existing tabs callback and remount', async () => {
    const view = render(workspace()); await screen.findByTestId('workspace-flow');
    act(() => child.flow!.onOpenState(reference));
    await screen.findByTestId('workspace-file-state');
    const saved = changed.mock.calls.at(-1)![0];
    expect(saved).toEqual({ tabs: [file.name], active: file.name, prototypeStates: [reference] });
    view.unmount();
    const restoredWorkspace = (projectId: string) => <I18nProvider initial="en"><FileWorkspace projectId={projectId} projectKind="prototype" files={[file]} liveArtifacts={[]} isDeck={false} onRefreshFiles={vi.fn()} tabsState={saved} onTabsStateChange={changed} /></I18nProvider>;
    const restored = render(restoredWorkspace('p'));
    await waitFor(() => expect(screen.getByTestId('workspace-file-state').textContent).toBe('drawer'));
    restored.rerender(restoredWorkspace('other-project'));
    await waitFor(() => expect(screen.getByTestId('workspace-file-state').textContent).toBe('default'));
    restored.rerender(restoredWorkspace('p'));
    await waitFor(() => expect(screen.getByTestId('workspace-file-state').textContent).toBe('drawer'));
    await setMemorySubject('B');
    await waitFor(() => expect(screen.getByTestId('workspace-file-state').textContent).toBe('default'));
  });

  it('commits same-file observed state navigation before recording its canonical edge', async () => {
    render(workspace()); await screen.findByTestId('workspace-flow');
    act(() => child.flow!.onOpenState(reference));
    await screen.findByTestId('workspace-file-state');
    const to = normalizePrototypeStateReference({ ...reference, state: 'confirm' });
    act(() => child.viewer!.onObservedNavigation!({ from: reference, to, provenance: 'observed' }));
    await waitFor(() => expect(screen.getByTestId('workspace-file-state').textContent).toBe('confirm'));
    const writes = vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url).endsWith('/flow/edges') && init?.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(JSON.parse(String(writes[0]![1]!.body))).toEqual({ from: reference, to, provenance: 'observed' });
  });

  it('navigates readonly previews without writing observed edges and rejects an old account callback', async () => {
    render(workspace(PROJECT_FLOW_TAB, 'p', true)); await screen.findByTestId('workspace-flow');
    act(() => child.flow!.onOpenState(reference)); await screen.findByTestId('workspace-file-state');
    const oldObserve = child.viewer!.onObservedNavigation!;
    const to = normalizePrototypeStateReference({ ...reference, state: 'confirm' });
    act(() => oldObserve({ from: reference, to, provenance: 'observed' }));
    await waitFor(() => expect(screen.getByTestId('workspace-file-state').textContent).toBe('confirm'));
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/flow/edges'))).toBe(false);
    await setMemorySubject('B');
    const before = changed.mock.calls.length;
    act(() => oldObserve({ from: reference, to: reference, provenance: 'observed' }));
    expect(changed).toHaveBeenCalledTimes(before);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/flow/edges'))).toBe(false);
  });

  it('still follows a prototype link when Flow cannot record it yet', async () => {
    const otherFile = { ...file, name: 'other.html', path: 'other.html' };
    function PendingWorkspace() {
      const current = useProjectCollabContext();
      return <CollabProvider value={{ ...current, projectResourceAuthority: 'pending', workspaceContextLoading: true }}><I18nProvider initial="en"><FileWorkspace projectId="p" projectKind="prototype" files={[file, otherFile]} liveArtifacts={[]} isDeck={false} onRefreshFiles={vi.fn()} tabsState={{ tabs: [file.name], active: file.name }} onTabsStateChange={changed} /></I18nProvider></CollabProvider>;
    }
    render(<PendingWorkspace />);
    await screen.findByTestId('workspace-file-state');
    const from = normalizePrototypeStateReference({ file: file.name, state: null, viewport: { width: 1280, height: 800 } });
    const to = normalizePrototypeStateReference({ file: otherFile.name, state: null, viewport: { width: 1280, height: 800 } });
    await act(async () => { child.viewer!.onObservedNavigation!({ from, to, provenance: 'observed' }); await Promise.resolve(); });
    await waitFor(() => expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ tabs: [otherFile.name], active: otherFile.name })));
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/flow/edges'))).toBe(false);
  });

  it('waits for successful manual edit settlement before recording navigation', async () => {
    render(workspace(file.name)); await screen.findByTestId('workspace-file-state');
    const settle = vi.fn(async () => false);
    act(() => child.viewer!.onManualEditExitHandlerChange!(file.name, settle));
    await act(async () => child.viewer!.onObservedNavigation!({ from: reference, to: reference, provenance: 'observed' }));
    expect(settle).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('workspace-file-state').textContent).toBe('default');
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/flow/edges'))).toBe(false);
  });

  it('preserves Flow as the active root tab across a remount', async () => {
    const view = render(workspace(file.name));
    fireEvent.click(screen.getByTestId('project-flow-tab'));
    await screen.findByTestId('workspace-flow');
    expect(changed).toHaveBeenLastCalledWith({ tabs: [file.name], active: PROJECT_FLOW_TAB });
    view.unmount(); render(workspace());
    await screen.findByTestId('workspace-flow');
    expect(screen.getByTestId('project-flow-tab').getAttribute('aria-selected')).toBe('true');
  });

  it('opens an exact named state and returns to default through the ordinary file tab', async () => {
    render(workspace()); await screen.findByTestId('workspace-flow');
    act(() => child.flow!.onOpenState(reference));
    await waitFor(() => expect(screen.getByTestId('workspace-file-state').textContent).toBe('drawer'));
    expect(child.viewer?.prototypeStateReference).toEqual(reference);
    expect(changed).toHaveBeenLastCalledWith({ tabs: [file.name], active: file.name, prototypeStates: [reference] });
    fireEvent.click(screen.getByRole('tab', { name: /^page.html/ }));
    await waitFor(() => expect(screen.getByTestId('workspace-file-state').textContent).toBe('default'));
  });

  it('retains a named state through the host route echo and resets it for an explicit file request', async () => {
    function RoutedWorkspace() {
      const [tabsState, setTabsState] = useState({ tabs: [file.name], active: PROJECT_FLOW_TAB });
      const [openRequest, setOpenRequest] = useState<ComponentProps<typeof FileWorkspace>['openRequest']>(null);
      useEffect(() => {
        if (tabsState.active === file.name) setOpenRequest({ name: file.name, nonce: 1, source: 'route' });
      }, [tabsState.active]);
      return <I18nProvider initial="en"><button onClick={() => setOpenRequest({ name: file.name, nonce: 2 })}>Open file from chat</button><FileWorkspace projectId="p" projectKind="prototype" files={[file]} liveArtifacts={[]} isDeck={false} onRefreshFiles={vi.fn()} tabsState={tabsState} onTabsStateChange={next => setTabsState({ tabs: next.tabs, active: next.active ?? PROJECT_FLOW_TAB })} openRequest={openRequest} /></I18nProvider>;
    }
    render(<RoutedWorkspace />); await screen.findByTestId('workspace-flow');
    act(() => child.flow!.onOpenState(reference));
    await waitFor(() => expect(screen.getByTestId('workspace-file-state').textContent).toBe('drawer'));
    fireEvent.click(screen.getByRole('button', { name: 'Open file from chat' }));
    await waitFor(() => expect(screen.getByTestId('workspace-file-state').textContent).toBe('default'));
  });

  it('does not adopt a retained A navigation callback or reference after B is verified', async () => {
    render(workspace()); await screen.findByTestId('workspace-flow');
    const oldOpen = child.flow!.onOpenState;
    await setMemorySubject('B');
    const before = changed.mock.calls.length;
    act(() => oldOpen(reference));
    expect(changed).toHaveBeenCalledTimes(before);
    expect(screen.getByTestId('workspace-flow')).toBeTruthy();
    act(() => child.flow!.onOpenState(reference));
    await waitFor(() => expect(screen.getByTestId('workspace-file-state').textContent).toBe('drawer'));
    await setMemorySubject('C');
    await waitFor(() => expect(screen.getByTestId('workspace-file-state').textContent).toBe('default'));
    expect(child.viewer?.prototypeStateReference).toBeNull();
  });
});


describe('document state callback preserves existing workspace semantics', () => {
  const doc: ProjectFile = { ...file, name: 'docs/spec.html', path: 'docs/spec.html' };
  function docWorkspace(viewerOnly = false) {
    return <I18nProvider initial="en"><FileWorkspace projectId="p" projectKind="prototype" viewerOnly={viewerOnly} files={[doc, file]} liveArtifacts={[]} isDeck={false} onRefreshFiles={vi.fn()} tabsState={{ tabs: [doc.name], active: doc.name }} onTabsStateChange={changed} /></I18nProvider>;
  }
  it('retains the document tab and persists the exact tuple without observed or capture writes', async () => {
    const view = render(docWorkspace()); await screen.findByTestId('workspace-file-state');
    expect(child.viewer!.file.name).toBe(doc.name);
    await act(async () => child.viewer!.onOpenPrototypeState!(reference, () => true));
    const saved = changed.mock.calls.at(-1)![0];
    expect(saved).toMatchObject({ tabs: [doc.name, file.name], active: file.name, prototypeStates: [reference] });
    expect(vi.mocked(fetch).mock.calls.some(([url, init]) => /\/(?:flow\/(?:edges|sync|layout)|spec-snapshots\/sync)$/.test(String(url)) && ['POST','PUT'].includes(init?.method ?? 'GET'))).toBe(false);
    view.unmount();
    render(<I18nProvider initial="en"><FileWorkspace projectId="p" projectKind="prototype" files={[doc, file]} liveArtifacts={[]} isDeck={false} onRefreshFiles={vi.fn()} tabsState={saved} onTabsStateChange={changed} /></I18nProvider>);
    await waitFor(() => expect(child.viewer!.prototypeStateReference).toEqual(reference));
  });
  it('allows readonly navigation and rejects the retained prior-account callback', async () => {
    render(docWorkspace(true)); await screen.findByTestId('workspace-file-state');
    const original = child.viewer!.onOpenPrototypeState!;
    await act(async () => original(reference, () => true));
    expect(changed.mock.calls.at(-1)![0]).toMatchObject({ tabs: [doc.name, file.name], active: file.name, prototypeStates: [reference] });
    await setMemorySubject('B');
    const before = changed.mock.calls.length;
    await act(async () => original(reference, () => true));
    expect(changed).toHaveBeenCalledTimes(before);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/flow/edges'))).toBe(false);
  });
  it('rejects a pending document open when the workspace becomes pinned to a work line', async () => {
    projectWorkStore.seed('p', null);
    render(docWorkspace()); await screen.findByTestId('workspace-file-state');
    let finish!: (value: boolean) => void;
    const pending = new Promise<boolean>(resolve => { finish = resolve; });
    act(() => child.viewer!.onManualEditExitHandlerChange!(doc.name, () => pending));
    const original = child.viewer!.onOpenPrototypeState!;
    act(() => original(reference, () => true));
    act(() => setViewingLine('p', { ref: 'main' as import('@open-design/contracts').WorkLine['ref'], kind: 'team', owner: null, title: 'Team', slug: null, head: null, aheadOfTeam: 0, behindTeam: 0, isCurrent: false, publish: null, mergedInto: null, pagesUrl: null, presence: [] }));
    expect(child.viewer!.onOpenPrototypeState).toBeUndefined();
    const before = changed.mock.calls.length;
    await act(async () => { finish(true); await pending; await Promise.resolve(); });
    expect(changed).toHaveBeenCalledTimes(before);
  });
  it('honors canceled manual settlement and rechecks the account after a pending settlement', async () => {
    render(docWorkspace()); await screen.findByTestId('workspace-file-state');
    act(() => child.viewer!.onManualEditExitHandlerChange!(doc.name, async () => false));
    await act(async () => child.viewer!.onOpenPrototypeState!(reference, () => true));
    expect(changed).not.toHaveBeenCalled();
    let finish!: (value: boolean) => void;
    const pending = new Promise<boolean>(resolve => { finish = resolve; });
    act(() => child.viewer!.onManualEditExitHandlerChange!(doc.name, () => pending));
    const original = child.viewer!.onOpenPrototypeState!;
    act(() => original(reference, () => true));
    await setMemorySubject('B');
    const before = changed.mock.calls.length;
    await act(async () => { finish(true); await pending; await Promise.resolve(); });
    expect(changed).toHaveBeenCalledTimes(before);
  });
});

describe('local project view modes', () => {
  const doc: ProjectFile = { ...file, name: 'docs/project.spec.html', path: 'docs/project.spec.html' };
  const secondDoc: ProjectFile = { ...file, name: 'business.html', path: 'business.html', artifactKind: 'html',
    artifactManifest: { version: 1, kind: 'html', renderer: 'html', entry: 'business.html', title: 'Business document', exports: [], sourceSkillId: 'prototype-spec-doc' } };
  const diagram: ProjectFile = { ...file, name: 'workflow.html', path: 'workflow.html', artifactKind: 'diagram' };
  function Modes({ files = [doc, secondDoc, diagram, file], viewerOnly = false, authoritative = true, generate = vi.fn(async () => true), request = null }: {
    files?: ProjectFile[]; viewerOnly?: boolean; authoritative?: boolean; generate?: () => Promise<boolean>;
    request?: ComponentProps<typeof FileWorkspace>['openRequest'];
  }) {
    const [tabsState, setTabsState] = useState<ComponentProps<typeof FileWorkspace>['tabsState']>({ tabs: [file.name], active: file.name, prototypeStates: [reference] });
    return <I18nProvider initial="zh-CN"><FileWorkspace projectId="p" projectKind="prototype" files={files} liveArtifacts={[]} isDeck={false}
      viewerOnly={viewerOnly} filesAuthoritative={authoritative} openRequest={request} onRefreshFiles={vi.fn()} onGenerateProjectDocument={generate} tabsState={tabsState}
      onTabsStateChange={next => { changed(next); setTabsState(next); }} /></I18nProvider>;
  }
  const selected = (mode: string) => expect(screen.getByTestId(`workspace-mode-${mode}`)).toHaveAttribute('aria-pressed', 'true');
  it('exposes explicit AI relationship generation through the existing authorized document Run only', async () => {
    const generate = vi.fn(async () => true);
    const view = render(<Modes generate={generate} />);
    fireEvent.click(screen.getByTestId('workspace-mode-flow'));
    await waitFor(() => expect(child.flow?.onGenerateDocument).toBeTypeOf('function'));
    expect(generate).not.toHaveBeenCalled();
    const captured = child.flow!.onGenerateDocument!;
    expect(await captured()).toBe(true);
    expect(generate).toHaveBeenCalledTimes(1);
    view.rerender(<Modes generate={generate} viewerOnly />);
    await waitFor(() => expect(child.flow?.onGenerateDocument).toBeUndefined());
    expect(await captured()).toBe(false);
    expect(generate).toHaveBeenCalledTimes(1);
    view.rerender(<Modes generate={generate} authoritative={false} />);
    await waitFor(() => expect(child.flow?.onGenerateDocument).toBeUndefined());
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it('opens an existing inferred page specification in Document without generating it again', async () => {
    const generate = vi.fn(async () => true);
    const name = 'docs/jenkinsfile-editor.spec.html';
    const existing: ProjectFile = { ...secondDoc, name, path: name,
      artifactManifest: { ...secondDoc.artifactManifest!, entry: name, metadata: { inferred: true } } };
    render(<Modes files={[file, existing, diagram]} generate={generate} />);
    fireEvent.click(screen.getByTestId('workspace-mode-document'));
    await waitFor(() => expect(changed.mock.calls.at(-1)?.[0].active).toBe(name));
    selected('document');
    expect(screen.queryByTestId('workspace-mode-empty')).toBeNull();
    expect(generate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('workspace-mode-interactive'));
    await waitFor(() => expect(changed.mock.calls.at(-1)?.[0].active).toBe(file.name));
    expect(screen.getByTestId('workspace-mode-file').querySelectorAll('option')).toHaveLength(1);
  });
  it('switches local modes, remembers each file and the exact named prototype state', async () => {
    render(<Modes />);
    selected('interactive');
    fireEvent.click(screen.getByTestId('workspace-mode-document'));
    await waitFor(() => expect(changed.mock.calls.at(-1)?.[0].active).toBe(doc.name));
    selected('document');
    fireEvent.change(screen.getByTestId('workspace-mode-file'), { target: { value: secondDoc.name } });
    await waitFor(() => expect(changed.mock.calls.at(-1)?.[0].active).toBe(secondDoc.name));
    fireEvent.click(screen.getByTestId('workspace-mode-interactive'));
    await waitFor(() => expect(changed.mock.calls.at(-1)?.[0]).toMatchObject({ active: file.name, prototypeStates: [reference] }));
    selected('interactive');
    expect(screen.getByTestId('workspace-mode-file').querySelectorAll('option')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('workspace-mode-flow'));
    await screen.findByTestId('workspace-flow'); selected('flow');
    fireEvent.click(screen.getByTestId('workspace-mode-document'));
    await waitFor(() => expect(changed.mock.calls.at(-1)?.[0].active).toBe(secondDoc.name));
    fireEvent.click(screen.getByRole('tab', { name: /^page\.html/u }));
    selected('interactive');
    expect(vi.mocked(fetch).mock.calls.some(([url, init]) => /\/flow\/(?:sync|edges|layout)$/.test(String(url)) && ['POST', 'PUT'].includes(init?.method ?? 'GET'))).toBe(false);
  });
  it('shows an explicit document empty state and opens the generated saved document', async () => {
    const generate = vi.fn(async () => true);
    const view = render(<Modes files={[file]} generate={generate} />);
    fireEvent.click(screen.getByTestId('workspace-mode-document'));
    await screen.findByTestId('workspace-mode-empty'); selected('document');
    expect(changed.mock.calls.at(-1)?.[0].active).toBe('__design_files__');
    fireEvent.click(screen.getByRole('button', { name: '生成项目文档' }));
    await waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('status')).toHaveTextContent('已提交生成');
    view.rerender(<Modes files={[file, doc]} generate={generate} />);
    await waitFor(() => expect(changed.mock.calls.at(-1)?.[0].active).toBe(doc.name));
    selected('document');
    expect(screen.queryByTestId('workspace-mode-empty')).toBeNull();
  });
  it('keeps missing HTML clear and readonly/history document generation unavailable', async () => {
    projectWorkStore.seed('p', null);
    const generate = vi.fn(async () => true);
    const view = render(<Modes files={[doc, diagram]} viewerOnly generate={generate} />);
    fireEvent.click(screen.getByTestId('workspace-mode-interactive'));
    expect(await screen.findByTestId('workspace-mode-empty')).toHaveTextContent('尚无原型 HTML 页面');
    fireEvent.click(screen.getByTestId('workspace-mode-document'));
    await waitFor(() => selected('document'));
    expect(screen.queryByRole('button', { name: '生成项目文档' })).toBeNull();
    view.rerender(<Modes files={[doc, file]} generate={generate} />);
    act(() => setViewingLine('p', { ref: 'main' as import('@open-design/contracts').WorkLine['ref'], kind: 'team', owner: null, title: 'Team', slug: null, head: null, aheadOfTeam: 0, behindTeam: 0, isCurrent: false, publish: null, mergedInto: null, pagesUrl: null, presence: [] }));
    expect(screen.queryByRole('button', { name: '生成项目文档' })).toBeNull();
    expect(generate).not.toHaveBeenCalled();
  });
  it('keeps the current view when manual settlement is canceled and rejects an old account continuation', async () => {
    render(<Modes />);
    await waitFor(() => expect(child.viewer?.prototypeStateReference).toEqual(reference));
    act(() => child.viewer!.onManualEditExitHandlerChange!(file.name, async () => false));
    fireEvent.click(screen.getByTestId('workspace-mode-document'));
    await act(async () => { await Promise.resolve(); });
    selected('interactive'); expect(changed).not.toHaveBeenCalled();
    let finish!: (value: boolean) => void;
    const pending = new Promise<boolean>(resolve => { finish = resolve; });
    act(() => child.viewer!.onManualEditExitHandlerChange!(file.name, () => pending));
    fireEvent.click(screen.getByTestId('workspace-mode-flow'));
    await setMemorySubject('B');
    const before = changed.mock.calls.length;
    await act(async () => { finish(true); await pending; await Promise.resolve(); });
    expect(changed).toHaveBeenCalledTimes(before);
    expect(screen.queryByTestId('workspace-flow')).toBeNull();
  });
  it('preserves newer tabs while a mode switch is waiting for manual settlement', async () => {
    let finish!: (value: boolean) => void;
    const pending = new Promise<boolean>(resolve => { finish = resolve; });
    const extra = { ...file, name: 'other.html', path: 'other.html' };
    function ConcurrentModes() {
      const [tabsState, setTabsState] = useState<ComponentProps<typeof FileWorkspace>['tabsState']>({ tabs: [file.name], active: file.name });
      return <I18nProvider initial="en"><button onClick={() => setTabsState({ tabs: [file.name, extra.name], active: file.name })}>Add concurrent tab</button>
        <FileWorkspace projectId="p" projectKind="prototype" files={[file, extra]} liveArtifacts={[]} isDeck={false} onRefreshFiles={vi.fn()}
          tabsState={tabsState} onTabsStateChange={next => { changed(next); setTabsState(next); }} /></I18nProvider>;
    }
    render(<ConcurrentModes />); await screen.findByTestId('workspace-file-state');
    act(() => child.viewer!.onManualEditExitHandlerChange!(file.name, () => pending));
    fireEvent.click(screen.getByTestId('workspace-mode-flow'));
    fireEvent.click(screen.getByRole('button', { name: 'Add concurrent tab' }));
    await act(async () => { finish(true); await pending; await Promise.resolve(); });
    expect(changed).toHaveBeenLastCalledWith({ tabs: [file.name, extra.name], active: PROJECT_FLOW_TAB });
  });
  it('does not steal a newer view or another account after generation was queued', async () => {
    let finish!: (value: boolean) => void;
    const pending = new Promise<boolean>(resolve => { finish = resolve; });
    const generate = vi.fn(() => pending);
    const view = render(<Modes files={[file]} generate={generate} />);
    fireEvent.click(screen.getByTestId('workspace-mode-document'));
    fireEvent.click(screen.getByRole('button', { name: '生成项目文档' }));
    fireEvent.click(screen.getByTestId('workspace-mode-flow'));
    await act(async () => { finish(true); await pending; await Promise.resolve(); });
    view.rerender(<Modes files={[file, doc]} generate={generate} />);
    selected('flow');
    expect(changed.mock.calls.at(-1)?.[0].active).toBe(PROJECT_FLOW_TAB);
    fireEvent.click(screen.getByTestId('workspace-mode-document'));
    let finishOther!: (value: boolean) => void;
    const otherPending = new Promise<boolean>(resolve => { finishOther = resolve; });
    generate.mockImplementationOnce(() => otherPending);
    view.rerender(<Modes files={[file]} generate={generate} />);
    fireEvent.click(screen.getByTestId('workspace-mode-document'));
    fireEvent.click(screen.getByRole('button', { name: '生成项目文档' }));
    await setMemorySubject('B');
    const before = changed.mock.calls.length;
    await act(async () => { finishOther(true); await otherPending; await Promise.resolve(); });
    view.rerender(<Modes files={[file, doc]} generate={generate} />);
    await act(async () => { await Promise.resolve(); });
    expect(changed).toHaveBeenCalledTimes(before);
  });
  it('waits for authoritative candidates and does not override a later route with the generated document', async () => {
    const generate = vi.fn(async () => true);
    const view = render(<Modes files={[file]} authoritative={false} generate={generate} />);
    expect(screen.getByTestId('workspace-mode-document')).toBeDisabled();
    expect(screen.getByTestId('workspace-mode-file')).toBeDisabled();
    view.rerender(<Modes files={[file]} generate={generate} />);
    fireEvent.click(screen.getByTestId('workspace-mode-document'));
    fireEvent.click(screen.getByRole('button', { name: '生成项目文档' }));
    await screen.findByRole('status');
    view.rerender(<Modes files={[file, doc]} generate={generate} request={{ name: file.name, nonce: 1, source: 'route' }} />);
    await waitFor(() => selected('interactive'));
    expect(changed.mock.calls.at(-1)?.[0].active).toBe(file.name);
  });
  it('keeps the pinned version and restore target aligned with each selected mode file', async () => {
    render(<Modes />);
    fireEvent.click(screen.getByRole('button', { name: '历史' }));
    const version: import('@open-design/contracts').ProjectVersionSummary = {
      versionId: 'a'.repeat(40) as import('@open-design/contracts').ProjectVersionId, kind: 'edit', title: 'Saved project', createdAt: 1,
      actor: { kind: 'local', displayName: 'Local' }, isCurrent: false,
      files: { added: 0, modified: 2, deleted: 0, renamed: 0, pages: [doc.name, file.name], pagesTruncated: false }, contended: false, skipped: [],
    };
    act(() => child.history!.onOpenFileAtVersion(version, doc.name));
    expect(await screen.findByTestId('workspace-pinned-file')).toHaveTextContent(doc.name);
    selected('document');
    fireEvent.click(screen.getByTestId('workspace-mode-interactive'));
    await waitFor(() => expect(child.version?.filePath).toBe(file.name));
    expect(child.version?.version.versionId).toBe(version.versionId);
    selected('interactive');
    expect(screen.queryByRole('button', { name: '生成项目文档' })).toBeNull();
    fireEvent.click(screen.getByTestId('workspace-mode-document'));
    await waitFor(() => expect(child.version?.filePath).toBe(doc.name));
    expect(child.version?.version.versionId).toBe(version.versionId);
  });
});
