/** Coordinates and typography use design pixels. The projection is read from the saved FIG. */
export interface FigAppearance {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
  fill: string;
  text: string;
  fontSize: number;
  fontWeight: number;
  color: string;
  border?: string;
  borderWidth?: number;
}

export type FigCommand =
  | 'deployment'
  | 'monitor'
  | 'kpanda'
  | 'logs'
  | 'actions'
  | 'delete'
  | 'duplicate'
  | 'retry'
  | 'pause'
  | 'resume'
  | 'sync'
  | 'topology'
  | 'results'
  | 'upload'
  | 'report'
  | 'cases'
  | 'resources'
  | 'rollback'
  | 'yaml'
  | 'copy'
  | 'changeStatus'
  | 'confirmStatus'
  | 'nextPage'
  | 'prevPage'
  | 'filters'
  | 'publish'
  | 'complete';
export interface FigNavigationLink {
  label: string;
  target?: string;
  destination?: FigElement['destination'];
  command?: FigCommand;
}

export interface FigSymbolControl {
  action: 'previous' | 'next' | 'size' | 'navigate' | 'activate';
  x: number;
  y: number;
  width: number;
  height: number;
  link?: FigNavigationLink;
  disabled?: boolean;
  selected?: boolean;
}

export interface FigNavigationPattern {
  workspace: 'selector' | 'context' | 'none';
  depth: 'product' | 'detail';
  bottom: { heading: string; actions: string[] };
}

export interface FigSceneOrigin {
  sourceDigest: string;
  page: string;
  width: number;
  height: number;
  navigation?: FigNavigationPattern;
  patterns: string[];
  placements: {
    role: string;
    /** A separately verified occurrence used to complete a partial sketch. */
    sourceBoard?: string;
    path: string[];
    symbolId?: string;
    groupId?: string;
    rect: number[];
    overrides: string;
    members?: string[];
    maximumChannelDifference: number;
    sketchPixelsOver16: number;
  }[];
}

export interface FigElement extends FigAppearance {
  /** Actions keyed by original label, never by screen-space hitboxes. */
  links?: FigNavigationLink[];
  /** Derived from the opened FIG. Never accept SVG as a design input. */
  nativePreview?: {
    svg: string;
    columns?: FigTableColumn[];
    steps?: string[];
    controls: FigSymbolControl[];
    /** Interactive slots resolved from the visible descendants of this FIG instance.
     * All coordinates are relative to the instance. Never independent drawn layers. */
    fields?: FigElement[];
  };
  align?: 'left' | 'right';
  choice?: { key: string; value: string; selected: boolean };
  destination?:
    | 'services'
    | 'monitor'
    | 'tests'
    | 'templates'
    | 'deploy'
    | 'createTest'
    | 'testDetail'
    | 'editTest';
  caseName?: string;
  resultGroup?: string;
  resultCell?: { row: number; column: number };
  sceneSymbol?: string;
  /** Read from the referenced native master, never accepted from a preview. */
  librarySource?: { key: string; revision: string; master: string; symbolId?: string; groupId?: string };
  command?: FigCommand;
  rowIndex?: number;
  initialValue?: string;
  readonly?: boolean;
  caseGroups?: Record<string, string[]>;
  dataset?: Record<string, string>;
  commands?: FigCommand[];
  operation?: 'create' | 'update' | 'export';

  parent?: string;
  /** Preview input is untrusted. The daemon resolves library bindings. */
  designKey?: string;
  hints?: Record<string, string | boolean | number>;
  iconPng?: string;
  clip?: boolean;
  shadow?: boolean;
  id: string;
  kind: 'text' | 'button' | 'input' | 'select' | 'panel';
  name: string;
  dataKey?: string;
  required?: boolean;
  options?: string[];
  action?: 'navigate' | 'submit' | 'filter';
  target?: string;
  component?: string;
  props?: Record<string, string | boolean | number>;
  variant?: string;
  masterId?: string;
}

/** A verified Sketch occurrence inventory. Names identify provenance only.
 * Represent content, chrome and overlays independently so two products can
 * share a table without sharing navigation, labels or destination routes. */
export interface FigToolbarLayout {
  compact: boolean;
  selectWidth: number;
  labelGap: number;
  gap: number;
  searchMin: number;
  searchMax: number;
}
export interface FigToolbarTemplate {
  title: string;
  symbolId: string;
  sourceName: string;
  width: number;
  height: number;
  rules: FigToolbarLayout;
  handoff: FigComponentSpec;
  original: { select: number[]; search: number; svg: string; maxDelta: number; sketchOver16: number };
  frontend: { select: number[]; search: number; svg: string; maxDelta: number };
  // A detached example establishes a layout only. An instance can prove the
  // placement of this exact Symbol. Neither is blanket authorisation to place it.
  precedents: { board: string; name: string; layer: string; rect: number[]; type: 'group'|'instance' }[];
}
export interface FigToolbarReport {
  sourceDigest: string;
  sha256: string;
  templates: FigToolbarTemplate[];
  fileBase64?: string;
}
export interface FigSample {
  board: string;
  sourceName: string;
  width: number;
  height: number;
  navigation?: FigNavigationPattern;
  patterns: string[];
  parts: {
    area: '框架' | '内容' | '操作' | '浮层';
    label: string;
    symbolId?: string;
    groupId?: string;
    rect: number[];
  }[];
  grid?: { columns: number; rows: number; filters: number };
  toolbar?: FigToolbarLayout & {
    width: number;
    height: number;
    sourceSelectWidths: number[];
    actions: number;
    /** Placed button width and the text metrics of its verified Symbol master. */
    primary?: { width: number; padding: number; fontSize: number };
    search: boolean;
  };
  emptyBody?: { width: number; height: number };
  /** An observed pattern alone cannot authorize instance construction. */
  unavailable?: string;
}
export interface FigSampleFit {
  board: string;
  matched: string[];
  adjustments: string[];
  missing: string[];
}
export interface FigSamplePage {
  name: string;
  needs: string[];
  candidates: FigSampleFit[];
  /** Bindings are assigned only after all required slots can be filled. */
  selections: { area: string; board: string; parts: string[] }[];
  blockers: string[];
}
export interface FigSampleReport {
  digest: string;
  sourceDigest: string;
  samples: FigSample[];
  pages: FigSamplePage[];
}
export interface FigRecordFlow {
  group?: string;
  groupName?: string;
  pageName?: string;
  groupRevision?: number;
  placeholder?:boolean;
  directPage?:import('../prompts/fig-groups.js').FigProgram['pages'][number];
  generationMode?: 'standard'|'agent';
  pendingPages?:string[];
  related?:string;
  edit?:boolean;
  view: 'list' | 'create' | 'detail' | 'confirm' | 'empty';
  /** Stable field keys survive changes to the displayed column labels. */
  key: string;
  status?: string;
  search?: string;
  filters?: string[];
  defaults?: Record<string, string>;
  transition?: {
    from: string;
    to: string;
    /** Initial labels. Playback takes the edited captions from the actual button slots. */
    action?: string;
    confirm?: string;
    /** Ordered field keys, resolved against the selected row when the dialog opens. */
    context?: string[];
    hideWhenUnavailable?: boolean;
    success?: string;
    repeat?: string;
  };
}
export interface FigScreen {
  background?: string;
  scene?: {
    board: string;
    terms: string[];
    origin?: FigSceneOrigin;
    composition?: FigSamplePage;
    records?: FigRecordFlow;
    /** Auxiliary artboard in the same FIG, available to the native editor and player. */
    state?: 'sync' | 'pause' | 'retry' | 'delete' | 'status' | 'deployment' | 'yaml' | 'confirm' | 'empty';
    /** A complete form state, anchored to the route that owns the submission. */
    deployment?: { owner: string; method: '通用模板' | '预置模板' | '导入 YAML'; hydra: boolean };
  };
  libraryRevision?: string;
  id: string;
  name: string;
  width: number;
  height: number;
  elements: FigElement[];
}

export interface FigTableColumn {
  id: string;
  header: string;
  defaultWidth: number;
}

export interface FigComponentSpec {
  variant?: string;
  designKey: string;
  package: string;
  component: string;
  props: Record<string, string | boolean | number | string[] | FigTableColumn[]> & {
    title?: string;
    type?: string;
  };
  children?: {
    package: string;
    component: string;
    props: NonNullable<FigElement['props']>;
    slots?: Record<string,string>;
    nativeEvents?: 'click'[];
    /** Dynamic component inputs, supplied by the implementing application. */
    bindings?: string[];
  }[];
  attrs?: Record<string, string>;
  events?: string[];
  /** Native DOM listeners forwarded by Vue to the component root. */
  nativeEvents?: 'click'[];
  slots?: Record<string, string>;
  /** Scoped-slot values are expressions from the parent, never literal CSS classes. */
  slotComponents?: Record<string, {
    component: string;
    props: Record<string, string>;
    bindings?: Record<string, string>;
    labelClassBinding?: string;
  }>;
  bindings?: string[];
}

/** A curated reference for a combination, not a deployable component.
 * No coordinates are consumed by generation. The bound Sketch is checked
 * separately for each new FIG and every design system upgrade. */
export interface FigPrecedent {
  section: string;
  label: string;
  note: string;
  product: string;
  board: string;
  focus: string;
  navigation?: FigNavigationPattern;
  parts: {
    role: string;
    label: string;
    path: string[];
    symbolId?: string;
    rect: number[];
  }[];
}

export interface FigSceneTemplate {
  scene: string;
  name: string;
  board: string;
  terms: string[];
  designKeys: string[];
  width: number;
  height: number;
  components: {
    width: number;
    height: number;
    slots: number[][];
    name: string;
    symbolID: string;
    designKeys: string[];
  }[];
}

/** Subheading and paragraph views can have the same ordinal but different text. */
export type FigAnchor = {
  section: string;
  block?: { id: string; granularity: 'subheading' | 'block' };
};
export type FigLink = FigAnchor & {
  screen: string;
  node: string;
};
/** Editor-only requirement context. Never part of a public preview or the FIG file. */
export type FigSource = {
  title: string;
  markdown: string;
  digest: string;
  source: 'feishu' | 'draft' | 'confirmed';
};
export interface FigRequirement {
  markdown: string;
  digest: string;
  links: (FigLink & { origin: 'source' | 'manual' })[];
  unresolved: FigLink[];
}

export interface FigEditScope {
  source: 'feishu' | 'draft' | 'confirmed';
  expectedDigest?:string;
  screen?:string;
  node?:string;
}

export interface FigRevisionInfo {
  assistant?: boolean;
  /** A verified refresh whose design changes are confined to this board and its form states. */
  onlyScreen?: string;
  action: FigMutation['action'];
  author?: string;
  restoredFrom?: number;
}

export interface FigNodeDiff {
  screen: string;
  page: string;
  node?: string;
  name: string;
  kind: 'added' | 'removed' | 'changed';
  properties: { property: string; before?: string; after?: string }[];
}

export interface FigDiff {
  from: number;
  to: number;
  beforeMarkdown?: string;
  beforeDigest?: string;
  afterDigest?: string;
  changes: FigNodeDiff[];
}

export interface FigPrototype {
  revisionInfo?: FigRevisionInfo;
  requirement?: FigRequirement;
  sceneLibrary?: {
    templates: FigSceneTemplate[];
    precedents?: { sourceDigest: string; examples: FigPrecedent[] };
    origins?: { screen: string; board: string; evidence: FigSceneOrigin }[];
    recommendations: {
      applied?: string[];
      screen: string;
      board: string;
      terms: string[];
      sharedKeys: string[];
    }[];
  };
  library?: {
    current: string;
    available: string;
    incompatible: string[];
    changes?: string[];
    impact?: { screen: string; name: string; components: number; derived: number; issues: string[] }[];
  };
  handoff?: FigComponentSpec[];
  /** Editor-only references, deliberately excluded from the component export. */
  handoffIndex?: Record<string, number>;
  revision: number;
  createdAt: number;
  source: 'feishu' | 'draft' | 'confirmed';
  sourceDigest: string;
  title: string;
  screens: FigScreen[];
  /** Projected from FIG state frames, excluded from the navigation tree. */
  states?: FigScreen[];
  fileBase64: string;
  history: number[];
  conflicts: string[];
  previewChanges?: FigChange[];
}

export interface FigChange {
  /** Present on the first layer of a page projection. */
  screen?: { file: string; width: number };
  id: string;
  attributes: Partial<FigAppearance>;
  parent?: string;
  /** Optional project-local button component. */
  variant?: string;
  masterId?: string;
}
export type FigMutation =
  | { action: 'assistant'; expected:number; scope:FigEditScope; plan:string }
  | {
      action: 'component';
      expected: number;
      id: string;
      operation: 'derive' | 'attach' | 'detach' | 'reset';
      name?: string;
      masterId?: string;
    }
  | { action: 'capture'; expected: number; screen: FigScreen }
  | { action: 'native'; expected: number; fileBase64: string }
  | { action: 'generate'; expected: number; source: FigPrototype['source']; expectedDigest?: string; onlyScreen?:string; groups?:{revision:number; ids:string[];mode:'standard'|'agent';program?:import('../prompts/fig-groups.js').FigProgram} }
  | { action: 'link'; expected: number; link: FigLink; remove?: boolean }
  | { action: 'edit'; expected: number; changes: FigChange[] }
  | { action: 'upgrade'; expected: number; libraryRevision: string }
  | { action: 'restore'; expected: number; revision: number };
export interface FigResponse {
  /** The write precondition even when the requested requirement has no FIG yet. */
  headRevision?: number;
  /** Deployment setting for the editor. A rejected setting disables the build fallback. */
  editorUrl?: string | null;
  document: FigPrototype | null;
  linked: boolean;
}

/** A null requirementVersion explicitly freezes a working document.
 * Only the server may attest a confirmed requirement against its stored digest. */
export interface FigFreezeRequest {
  revision: number;
  requirementDigest: string;
  requirementVersion: number | null;
  libraryRevision: string;
}
export interface FigDeliverySummary extends FigFreezeRequest {
  id: string;
  title: string;
  source: FigPrototype['source'];
  createdAt: number;
  author?: string;
  figSha256: string;
  mappingSha256: string;
  componentCount: number;
  unmapped: string[];
}
export interface FigDelivery extends FigDeliverySummary {
  components: FigComponentSpec[];
  /** Only on explicit request. Bytes from the pinned FIG, never a regenerated archive. */
  fileBase64?: string;
}
export interface FigDeliveries {
  deliveries: FigDeliverySummary[];
  confirmed: {version: number; digest: string}[];
}
