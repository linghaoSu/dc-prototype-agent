// @vitest-environment jsdom
// Document-first lifecycle — the web surfaces: the persistent requirements
// entry and the empty-project lead (visible with no pages and no document),
// the bar's role-gated Confirm with the open-annotation count and the
// other-changes opt-in, the team-ahead stop, and the page stale banner with
// the old/new section text and "mark as aligned".

import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  pageDesignedFromRecord,
  parseRequirementSections,
  requirementsContentSha,
  type RequirementsConfirmPreview,
  type RequirementsStatusResponse,
} from '@open-design/contracts';

import { I18nProvider } from '../../src/i18n';
import { RequirementsDocBar } from '../../src/components/requirements/RequirementsDocBar';
import { RequirementsEntry, RequirementsLead } from '../../src/components/requirements/RequirementsEntry';
import { RequirementsStaleBanner } from '../../src/components/requirements/RequirementsStaleBanner';
import { REQUIREMENTS_STAGE_INTENT_EVENT } from '../../src/providers/requirements-doc';
import { resetRequirementsStatusStore } from '../../src/components/requirements/use-requirements-status';
import { readAutoSendRequirements, setHomeRequirementsFirst, stampAutoSendRequirements } from '../../src/runtime/home-requirements-intent';

const V1 = '# R\n\n## 业务规则\n金额超过 1 万需要二级审批。\n';
const V2 = '# R\n\n## 业务规则\n金额超过 5 千需要二级审批。\n';

function status(over: Partial<RequirementsStatusResponse> = {}): RequirementsStatusResponse {
  return {
    reqId: 'main', title: 'R', path: 'docs/requirements.md', status: 'draft', contentSha256: requirementsContentSha(V1), sections: parseRequirementSections(V1),
    basedOn: null, current: null, pending: null, versions: [], openAnnotations: 2, team: true, changesSinceBase: [], teamAhead: null,
    permissions: { canConfirm: true, reason: null }, ...over,
  };
}

const PREVIEW: RequirementsConfirmPreview = {
  version: 1, replacesPending: null, openAnnotations: 2, otherChanges: ['pages/list.html'], teamAhead: null,
  permissions: { canConfirm: true, reason: null }, team: true,
};

let routes: Record<string, (body: unknown) => unknown>;
let calls: Array<{ method: string; url: string; body: unknown }>;

beforeEach(() => {
  resetRequirementsStatusStore();
  calls = [];
  routes = {};
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const handler = routes[`${method} ${url}`];
    if (!handler) return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'no route' } }), { status: 404 });
    return new Response(JSON.stringify(handler(body)), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const wrap = (node: React.ReactNode) => render(<I18nProvider initial="en">{node}</I18nProvider>);

describe('requirements entry and lead', () => {
  it('shows "No document yet" in a project with nothing, and "write with the agent" stages the author mode', async () => {
    routes['GET /api/projects/p1/requirements/main'] = () => status({ status: 'none', contentSha256: null, sections: [] });
    const staged: unknown[] = [];
    const onStage = (e: Event) => staged.push((e as CustomEvent).detail);
    window.addEventListener(REQUIREMENTS_STAGE_INTENT_EVENT, onStage);
    const onCreate = vi.fn(async () => true);
    wrap(<RequirementsEntry projectId="p1" workspaceContext={null} refreshKey={0} viewerOnly={false} hasPageSpec={false} onCreate={onCreate} />);
    await waitFor(() => expect(screen.getByTestId('requirements-entry-status').textContent).toBe('No document yet'));
    fireEvent.click(screen.getByTestId('requirements-entry-trigger'));
    fireEvent.click(screen.getByTestId('requirements-entry-write'));
    expect(staged).toEqual([{ ref: { mode: 'author' } }]);
    fireEvent.click(screen.getByTestId('requirements-entry-trigger'));
    fireEvent.click(screen.getByTestId('requirements-entry-create'));
    expect(onCreate).toHaveBeenCalledWith(expect.stringContaining('## Background and goals'));
    window.removeEventListener(REQUIREMENTS_STAGE_INTENT_EVENT, onStage);
  });

  it('the empty-project lead leads with the document and offers designing directly; it hides once a document exists', async () => {
    routes['GET /api/projects/p1/requirements/main'] = () => status({ status: 'none', contentSha256: null, sections: [] });
    const onSkip = vi.fn();
    const view = wrap(<RequirementsLead projectId="p1" workspaceContext={null} refreshKey={0} viewerOnly={false} hasPageSpec onCreate={async () => true} onSkip={onSkip} />);
    await screen.findByTestId('requirements-lead');
    expect(screen.getByText('Write the requirements first')).toBeTruthy();
    expect(screen.getByText('Draft it from the existing spec')).toBeTruthy();
    fireEvent.click(screen.getByTestId('requirements-lead-skip'));
    expect(onSkip).toHaveBeenCalled();
    view.unmount();
    resetRequirementsStatusStore();
    routes['GET /api/projects/p1/requirements/main'] = () => status();
    wrap(<RequirementsLead projectId="p1" workspaceContext={null} refreshKey={1} viewerOnly={false} hasPageSpec={false} onCreate={async () => true} />);
    await waitFor(() => expect(calls.length).toBeGreaterThan(1));
    expect(screen.queryByTestId('requirements-lead')).toBeNull();
  });
});

describe('requirements bar', () => {
  it('a Reporter sees Confirm disabled with the reason', async () => {
    routes['GET /api/projects/p1/requirements/main'] = () => status({ permissions: { canConfirm: false, reason: 'role' } });
    wrap(<RequirementsDocBar projectId="p1" fileName="docs/requirements.md" fileRevision="1" workspaceContext={null} viewerOnly={false} />);
    const confirm = await screen.findByTestId('requirements-confirm');
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('requirements-confirm-blocked').textContent).toMatch(/Developer or higher/);
  });

  it('the confirm sheet shows the annotation count (never gating) and needs the other-changes opt-in', async () => {
    routes['GET /api/projects/p1/requirements/main'] = () => status();
    routes['GET /api/projects/p1/requirements/main/confirm-preview'] = () => PREVIEW;
    routes['POST /api/projects/p1/requirements/main/confirm'] = () => ({ version: 1, outcome: 'confirmed', publish: null, status: status({ status: 'confirmed', current: 1 }) });
    wrap(<RequirementsDocBar projectId="p1" fileName="docs/requirements.md" fileRevision="1" workspaceContext={null} viewerOnly={false} />);
    fireEvent.click(await screen.findByTestId('requirements-confirm'));
    await screen.findByTestId('requirements-confirm-other-changes');
    expect(screen.getByTestId('requirements-confirm-annotations').textContent).toMatch(/2 annotations are still open/);
    const go = screen.getByTestId('requirements-confirm-go') as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.click(screen.getByTestId('requirements-include-other-changes'));
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ mode: 'direct', expectedContentSha256: requirementsContentSha(V1), includeOtherChanges: true });
  });

  it('a line behind the team version is stopped with "update from team"', async () => {
    routes['GET /api/projects/p1/requirements/main'] = () => status({ teamAhead: 3, current: 3 });
    wrap(<RequirementsDocBar projectId="p1" fileName="docs/requirements.md" fileRevision="1" workspaceContext={null} viewerOnly={false} />);
    await screen.findByTestId('requirements-team-ahead');
    expect(screen.getByTestId('requirements-update-from-team')).toBeTruthy();
    expect(screen.queryByTestId('requirements-confirm')).toBeNull();
  });
});

describe('page stale banner', () => {
  it('shows the old and new text of each changed section and marks the page aligned', async () => {
    routes['GET /api/projects/p1/requirements/main'] = () => status({
      status: 'confirmed', current: 2,
      versions: [
        { version: 2, contentSha256: requirementsContentSha(V2), sections: parseRequirementSections(V2), basedOn: 1, submittedBy: { id: 'pm', name: 'PM' }, submittedAt: 'x', request: 'direct', openAnnotations: 0, path: 'docs/requirements/v2.md', state: 'current', confirmed: { by: null, at: 'x' } },
        { version: 1, contentSha256: requirementsContentSha(V1), sections: parseRequirementSections(V1), basedOn: null, submittedBy: { id: 'pm', name: 'PM' }, submittedAt: 'x', request: 'direct', openAnnotations: 0, path: 'docs/requirements/v1.md', state: 'superseded', confirmed: { by: null, at: 'x' } },
      ],
    });
    routes['GET /api/projects/p1/requirements/main/versions/2'] = () => ({ content: V2 });
    routes['GET /api/projects/p1/requirements/main/versions/1'] = () => ({ content: V1 });
    routes['POST /api/projects/p1/requirements/main/pages/align'] = () => ({ file: 'pages/a.html', state: 'current', latest: 2, changedSections: [] });
    const designedFrom = pageDesignedFromRecord({ docVersion: 1, content: V1, at: '2026-11-16T10:00:00.000Z' });
    wrap(<RequirementsStaleBanner projectId="p1" file="pages/a.html" designedFrom={designedFrom} workspaceContext={null} viewerOnly={false} />);
    await screen.findByTestId('requirements-stale-banner');
    fireEvent.click(screen.getByTestId('requirements-stale-show'));
    await waitFor(() => expect(screen.getByTestId('requirements-stale-changes').textContent).toContain('1 万'));
    expect(screen.getByTestId('requirements-stale-changes').textContent).toContain('5 千');
    fireEvent.click(screen.getByTestId('requirements-stale-align'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/pages/align'))).toBe(true));
    expect(calls.find((c) => c.url.endsWith('/pages/align'))!.body).toEqual({ file: 'pages/a.html' });
  });
});

describe('shared status store', () => {
  it('several views of one project cost one status read', async () => {
    routes['GET /api/projects/p1/requirements/main'] = () => status({ status: 'none', contentSha256: null, sections: [] });
    wrap(<>
      <RequirementsEntry projectId="p1" workspaceContext={null} refreshKey={0} viewerOnly={false} hasPageSpec={false} onCreate={async () => true} />
      <RequirementsLead projectId="p1" workspaceContext={null} refreshKey={0} viewerOnly={false} hasPageSpec={false} onCreate={async () => true} />
      <RequirementsDocBar projectId="p1" fileName="docs/requirements.md" fileRevision="1" workspaceContext={null} viewerOnly={false} />
    </>);
    await screen.findByTestId('requirements-lead');
    expect(calls.filter((c) => c.url === '/api/projects/p1/requirements/main')).toHaveLength(1);
  });

  it('a user with no GitLab identity is told so, not that their role is too low', async () => {
    routes['GET /api/projects/p1/requirements/main'] = () => status({ permissions: { canConfirm: false, reason: 'identity' } });
    wrap(<RequirementsDocBar projectId="p1" fileName="docs/requirements.md" fileRevision="1" workspaceContext={null} viewerOnly={false} />);
    expect((await screen.findByTestId('requirements-confirm-blocked')).textContent).toMatch(/GitLab identity/);
  });
});

describe('home "write the requirements first"', () => {
  it('stamps the next created project as an author run and resets the toggle', () => {
    setHomeRequirementsFirst(true);
    stampAutoSendRequirements('p-new');
    expect(readAutoSendRequirements('p-new')).toEqual({ mode: 'author' });
    stampAutoSendRequirements('p-other');
    expect(readAutoSendRequirements('p-other')).toBeNull();
  });
});
