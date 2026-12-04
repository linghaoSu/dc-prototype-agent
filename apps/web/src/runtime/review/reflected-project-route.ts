import type { Route } from '../../router';
import { viewingParamsFromSearch } from '../team-work/viewing-url';

type ProjectRoute = Extract<Route, { kind: 'project' }>;

/**
 * The project route that reflects what a project view is showing (its active
 * conversation and tab) without changing which page the user is on.
 *
 * The open review (`/projects/:id/review/:iid`) is page state the user chose,
 * not something a view derives, so mirroring hydrated or auto-selected
 * conversation/tab state into the URL must carry it forward. Only an explicit
 * navigation (closing the review, picking a conversation) leaves it.
 *
 * The pinned viewing state (`?version=<id>&line=<token>`, F13e/F14e) is the
 * same kind of page state: a deep link to the Team version reflected into the
 * conversation URL must still open the Team version, so the current search's
 * pinned params are carried forward too.
 */
export function reflectedProjectRoute(
  state: Omit<ProjectRoute, 'kind' | 'review' | 'viewing'>,
  openReview: number | null | undefined,
  currentSearch = '',
): ProjectRoute {
  const route: ProjectRoute = { kind: 'project', ...state };
  if (openReview !== null && openReview !== undefined) route.review = openReview;
  const viewing = viewingParamsFromSearch(currentSearch);
  if (viewing.version || viewing.line) route.viewing = viewing;
  return route;
}
