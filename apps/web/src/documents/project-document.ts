import { projectModeFileNames, type ProjectFile } from '@open-design/contracts';

export { PROJECT_DOCUMENT_PATH } from '@open-design/contracts';

/**
 * The files the 文档 mode lists: the project outline's classifier
 * (`isModeDocument`, contracts) — the requirements document and its versions,
 * the requirement spec and document artefacts (exact output plus current
 * server metadata; an HTML filename alone is not a document claim), and
 * documents a person wrote. The generation prompt itself is composed by the
 * daemon (`POST /api/projects/:id/spec/update`, H4); this list only tells the
 * UI which files are documents.
 */
export function projectDocumentContextFiles(files: readonly ProjectFile[]): string[] {
  return projectModeFileNames(files).documents;
}
