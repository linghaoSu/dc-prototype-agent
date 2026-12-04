// H4 — which project paths the requirement spec owns.
//
// `docs/project.spec.json` is always daemon-owned: the model writes
// `od-spec/draft.json`, the merger writes the spec. `docs/project.spec.html`
// becomes daemon-owned the moment a spec.json exists (it is its rendering);
// before that the legacy `prototype-spec-doc` flow still writes it directly.

import { PROJECT_DOCUMENT_PATH, PROJECT_SPEC_DIAGRAM_DIR, PROJECT_SPEC_DIAGRAM_PREFIX, PROJECT_SPEC_PATH, PROJECT_SPEC_RESERVED_DIR } from '@open-design/contracts';

export function normalizeProjectRelPath(raw: string): string {
  return String(raw ?? '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^(\.\/)+/, '');
}

/** The JSON source of truth: never written through `POST /files` or by an agent. */
export function isProjectSpecSourcePath(rel: string): boolean {
  return normalizeProjectRelPath(rel) === PROJECT_SPEC_PATH;
}

/** The rendered document: daemon-owned once a spec.json exists. */
export function isProjectSpecDocumentPath(rel: string): boolean {
  return normalizeProjectRelPath(rel) === PROJECT_DOCUMENT_PATH;
}

export function isProjectSpecReservedPath(rel: string): boolean {
  const normalized = normalizeProjectRelPath(rel);
  return normalized === PROJECT_SPEC_RESERVED_DIR || normalized.startsWith(`${PROJECT_SPEC_RESERVED_DIR}/`);
}

/** A diagram the renderer derives from the spec (`docs/diagrams/spec-*.html`). */
export function isProjectSpecDiagramPath(rel: string): boolean {
  const normalized = normalizeProjectRelPath(rel);
  return normalized.startsWith(`${PROJECT_SPEC_DIAGRAM_DIR}/${PROJECT_SPEC_DIAGRAM_PREFIX}`) && /\.html$/.test(normalized) && !normalized.slice(PROJECT_SPEC_DIAGRAM_DIR.length + 1).includes('/');
}

/**
 * `true` when a write to `rel` must be refused because the requirement spec
 * owns it: the JSON always; the HTML and the derived diagrams when the JSON exists.
 */
export function isProjectSpecOwnedPath(rel: string, specExists: boolean): boolean {
  if (isProjectSpecSourcePath(rel)) return true;
  return specExists && (isProjectSpecDocumentPath(rel) || isProjectSpecDiagramPath(rel));
}
