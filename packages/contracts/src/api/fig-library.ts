/** Shared OpenPencil library. All identifiers refer to the trusted library, never a project layer. */
export interface FigLibraryMaster {
  id: string;
  name: string;
  kind: 'symbol' | 'group' | 'part';
  sourceId?: string;
  width: number;
  height: number;
  designKey?: string;
  component?: string;
  package?: string;
  exampleProps?: string;
  /** Master or scene combinations referencing this part. */
  owners: string[];
  scenes: string[];
}

export interface FigLibraryRelease {
  /** Immutable publishing record. Rollbacks reuse content with a new record. */
  id: string;
  revision: string;
  sha256: string;
  createdAt: number;
  author?: string;
  restoredFrom?: string;
  repositoryCommit?: string;
}

export interface FigLibraryIndex {
  current: FigLibraryRelease;
  releases: FigLibraryRelease[];
  masters: FigLibraryMaster[];
  editorUrl?: string | null;
  writable: boolean;
  reason?: string;
  repository?: string;
}

export interface FigLibrarySelection {
  expected: string;
  /** FIG from OpenPencil or the canonical FIG returned by the last review. */
  fileBase64?: string;
  /** Restore an immutable published file as a new release. */
  restore?: string;
  master?: string;
}

export interface FigLibraryFile {
  current: FigLibraryRelease;
  fileBase64: string;
  master?: string;
}
export interface FigLibraryChange {
  master: string;
  name: string;
  layer: string;
  property: string;
  before: string;
  after: string;
  inherited: boolean;
}
export interface FigLibraryPreview {
  master: string;
  svg: string;
}
export interface FigLibraryReview extends FigLibraryFile {
  sha256: string;
  revision: string;
  changes: FigLibraryChange[];
  affected: string[];
  before?: FigLibraryPreview;
  after?: FigLibraryPreview;
}
export interface FigLibraryPublish extends FigLibrarySelection {
  /** Hash of the canonical, server-verified archive on the review screen. */
  approvedSha256: string;
}
export interface FigLibraryImpact {
  project: string;
  requirement: string;
  title: string;
  revision: number;
  current: string;
  available: string;
  screens: { id: string; name: string; instances: number }[];
  preserved: number;
  issues: string[];
  /** The FIG to sync is already up to date. */
  aligned: boolean;
}

export interface FigLibraryPlan {
  expected: string;
  /** A preview can target an uncommitted set of masters. Omit when synchronizing published releases. */
  affected?: string[];
}
export interface FigLibraryBatch {
  expected: string;
  items: { requirement: string; revision: number }[];
}
export interface FigLibrarySync {
  requirement: string;
  result: 'updated' | 'aligned' | 'conflict' | 'failed';
  revision?: number;
  message?: string;
}
