import { FEISHU_RETURN_QUERY, isFeishuReturnResult } from '@open-design/contracts';
import type {
  ContextPanelTab,
  VersionSelector,
  WorkbenchRoute,
  WorkspaceStageMode,
} from './types';

const VALID_STAGE_MODES: readonly WorkspaceStageMode[] = [
  'document',
  'prototype',
  'compare',
  'review',
];

const VALID_CONTEXT_TABS: readonly ContextPanelTab[] = ['ai', 'annotations'];

const VALID_SETTINGS_SECTIONS = ['agents', 'feishu', 'design-system'] as const;
type SettingsSection = (typeof VALID_SETTINGS_SECTIONS)[number];

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function isStageMode(value: string | null): value is WorkspaceStageMode {
  return value !== null && (VALID_STAGE_MODES as readonly string[]).includes(value);
}

function isContextTab(value: string | null): value is ContextPanelTab {
  return value !== null && (VALID_CONTEXT_TABS as readonly string[]).includes(value);
}

function isSettingsSection(value: string | null): value is SettingsSection {
  return value !== null && (VALID_SETTINGS_SECTIONS as readonly string[]).includes(value);
}

function parseVersionSelector(raw: string | null): VersionSelector {
  if (!raw || raw === 'draft') return 'draft';
  if (/^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return 'draft';
}

/**
 * Parses a URL pathname and optional query string into a typed `WorkbenchRoute`.
 */
export function parseWorkbenchRoute(pathname: string, search: string = ''): WorkbenchRoute {
  let cleanPath = pathname.trim();
  let rawSearch = search.trim();

  const qIndex = cleanPath.indexOf('?');
  if (qIndex >= 0) {
    if (!rawSearch) {
      rawSearch = cleanPath.slice(qIndex + 1);
    }
    cleanPath = cleanPath.slice(0, qIndex);
  }

  const params = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch);
  const segments = cleanPath
    .split('/')
    .filter((seg) => seg.length > 0)
    .map(safeDecode);

  if (segments.length === 0) {
    return { page: 'workbench' };
  }

  const first = segments[0];
  if (first === 'memory') {
    const projectId = params.get('projectId') ?? params.get('project') ?? undefined;
    return projectId ? { page: 'memory', projectId } : { page: 'memory' };
  }

  if (first === 'automation') {
    const projectId = params.get('projectId') ?? params.get('project') ?? undefined;
    return projectId ? { page: 'automation', projectId } : { page: 'automation' };
  }

  if (first === 'settings') {
    const rawSection = isFeishuReturnResult(params.get(FEISHU_RETURN_QUERY)) ? 'feishu' : params.get('section');
    const projectId = params.get('projectId');
    return {
      page: 'settings',
      ...(isSettingsSection(rawSection) ? { section: rawSection } : {}),
      ...(projectId ? { projectId } : {}),
    };
  }

  if (first === 'projects') {
    const projectId = segments[1];
    if (!projectId) {
      return { page: 'workbench' };
    }

    if (segments.length === 2) {
      if (params.get('view') === 'prototype') {
        const screenId = params.get('screen');
        return { page: 'project', projectId, view: 'prototype', ...(screenId ? { screenId } : {}) };
      }
      return { page: 'project', projectId };
    }

    const third = segments[2];
    if ((third === 'new' || third === 'intake') && segments.length === 3) {
      const initialPrompt = params.get('prompt');
      return {
        page: 'intake', projectId,
        ...(initialPrompt ? { initialPrompt } : {}),
        ...(params.get('files') === '1' ? { expectsFiles: true } : {}),
      };
    }

    if ((third === 'req' || third === 'requirements') && segments.length === 4) {
      const reqId = segments[3];
      if (!reqId) {
        return { page: 'project', projectId };
      }
      const rawMode = params.get('mode');
      const rawTab = params.get('tab');
      const rawScreen = params.get('screen');
      const mode: WorkspaceStageMode = isStageMode(rawMode) ? rawMode : 'document';
      const version = parseVersionSelector(params.get('version'));
      const contextTab: ContextPanelTab = isContextTab(rawTab) ? rawTab : 'ai';

      return {
        page: 'requirement',
        projectId,
        reqId,
        mode,
        version,
        ...(rawScreen && rawScreen.length > 0 ? { screenId: rawScreen } : {}),
        contextTab,
      };
    }
  }

  return { page: 'workbench' };
}

/**
 * Serializes a `WorkbenchRoute` into a canonical pathname + query string.
 */
export function buildWorkbenchPath(route: WorkbenchRoute): string {
  switch (route.page) {
    case 'workbench':
      return '/';

    case 'project': {
      const base = `/projects/${encodeURIComponent(route.projectId)}`;
      if (route.view !== 'prototype') return base;
      const params = new URLSearchParams({ view: 'prototype' });
      if (route.screenId) params.set('screen', route.screenId);
      return `${base}?${params.toString()}`;
    }

    case 'intake': {
      const base = `/projects/${encodeURIComponent(route.projectId)}/new`;
      const params = new URLSearchParams();
      if (route.initialPrompt) params.set('prompt', route.initialPrompt);
      if (route.expectsFiles || route.initialFiles?.length) params.set('files', '1');
      if (!params.size) return base;
      return `${base}?${params.toString()}`;
    }

    case 'requirement': {
      const base = `/projects/${encodeURIComponent(route.projectId)}/req/${encodeURIComponent(route.reqId)}`;
      const params = new URLSearchParams();
      params.set('mode', route.mode);
      params.set('version', String(route.version));
      if (route.screenId) {
        params.set('screen', route.screenId);
      }
      params.set('tab', route.contextTab);
      return `${base}?${params.toString()}`;
    }

    case 'memory': {
      if (!route.projectId) return '/memory';
      const params = new URLSearchParams({ projectId: route.projectId });
      return `/memory?${params.toString()}`;
    }

    case 'automation': {
      if (!route.projectId) return '/automation';
      const params = new URLSearchParams({ projectId: route.projectId });
      return `/automation?${params.toString()}`;
    }

    case 'settings': {
      const params = new URLSearchParams();
      if (route.section) params.set('section', route.section);
      if (route.projectId) params.set('projectId', route.projectId);
      return params.size ? `/settings?${params.toString()}` : '/settings';
    }
  }
}
