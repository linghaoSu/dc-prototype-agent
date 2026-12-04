/**
 * Template pages (H3): the design system's complete sample pages a designer
 * starts a new page from, and the `basedOn` record a derived page keeps in
 * its `*.artifact.json` sidecar (`metadata.basedOn`).
 */

import type { DesignTemplatePage } from '../design-systems/template-pages.js';

/** `GET /api/design-systems/:id/templates`. */
export interface DesignTemplatePagesResponse {
  designSystemId: string;
  templates: Array<DesignTemplatePage & {
    /** Daemon URL that serves `page` (the design-system static route). */
    previewUrl: string;
  }>;
}

/** `ChatRequest.designTemplate`: start (or re-base) the page on a template page. */
export interface ChatDesignTemplateRef {
  /** Defaults to the run's effective design system. */
  designSystemId?: string | null;
  templateId: string;
}

/**
 * Sidecar record (`metadata.basedOn`) written when a run that was started
 * with a template finishes: which template page the page follows.
 */
export interface PageBasedOn {
  version: 1;
  designSystemId: string;
  templateId: string;
  /** Package-relative page path of the template at the time it was recorded. */
  templatePage: string;
  /** Designer-facing name at the time it was recorded. */
  displayName?: string;
  /** ISO time the record was written. */
  at: string;
  /** Run that produced the page from the template, when known. */
  runId?: string;
}

/** `GET /api/projects/:id/files/<file>/based-on`. */
export interface PageBasedOnResponse {
  file: string;
  basedOn: PageBasedOn | null;
  /** The template as the design system describes it today, when it still exists. */
  template: (DesignTemplatePage & { previewUrl: string }) | null;
  /** Skeleton region ids of the template the page no longer carries; empty when it follows the template. */
  missingRegions?: string[];
  /**
   * How many skeleton regions the template declares (`data-od-id` on its
   * landmarks). `0` means drift cannot be detected for this template, so an
   * empty `missingRegions` says nothing.
   */
  skeletonRegions?: number;
}

export function isPageBasedOn(value: unknown): value is PageBasedOn {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.version === 1
    && typeof record.designSystemId === 'string'
    && typeof record.templateId === 'string'
    && typeof record.templatePage === 'string'
    && typeof record.at === 'string';
}

/**
 * Design-system preview scopes (`/api/design-systems/:id/preview/<scope>/…`)
 * are bearer capabilities that expire. The host renews the ones its open
 * pickers and thumbnails use through `POST …/preview/<scope>/renew` (host
 * header `x-od-preview-scope-renewal: 1`): a live scope is extended in place;
 * an expired one gets a replacement for the same holder, and the old scope
 * keeps serving for `DESIGN_SYSTEM_PREVIEW_SCOPE_GRACE_MS` so thumbnails
 * already on screen do not blank while the client swaps.
 */
export interface DesignSystemPreviewScopeRenewResponse {
  /** The scope to use from now on: the same one, or a replacement. */
  scope: string;
  /** Unix epoch milliseconds the returned scope expires at. */
  expiresAt: number;
  /** True when `scope` differs from the one renewed (the old one is in its grace). */
  replaced: boolean;
}

/** How long an expired design-system preview scope still serves. */
export const DESIGN_SYSTEM_PREVIEW_SCOPE_GRACE_MS = 5 * 60 * 1000;
/** The host renews a design-system preview scope this long before it expires. */
export const DESIGN_SYSTEM_PREVIEW_SCOPE_RENEW_LEAD_MS = 10 * 60 * 1000;

/** `(designSystemId, scope)` of a design-system preview URL, or null for any other URL. */
export function parseDesignSystemPreviewUrl(url: string): { designSystemId: string; scope: string; path: string } | null {
  const match = /^(?:https?:\/\/[^/]+)?\/api\/design-systems\/([^/]+)\/preview\/([^/]+)\/(.*)$/u.exec(url);
  if (!match) return null;
  try {
    return { designSystemId: decodeURIComponent(match[1]!), scope: match[2]!, path: match[3]! };
  } catch {
    return null;
  }
}

/** The same URL addressed through another scope. */
export function withDesignSystemPreviewScope(url: string, scope: string): string {
  return url.replace(/(\/api\/design-systems\/[^/]+\/preview\/)[^/]+\//u, `$1${encodeURIComponent(scope)}/`);
}
