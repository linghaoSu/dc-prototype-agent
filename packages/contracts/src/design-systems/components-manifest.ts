export const COMPONENTS_MANIFEST_SCHEMA_VERSION = 1 as const;

export type ComponentsManifestSchemaVersion = typeof COMPONENTS_MANIFEST_SCHEMA_VERSION;

export type ComponentManifestGroupId =
  | 'buttons'
  | 'inputs'
  | 'cards'
  | 'badges'
  | 'links'
  | 'keyboard'
  | 'icons'
  | 'typography'
  | 'layout';

export type ComponentManifestGroup = {
  id: ComponentManifestGroupId;
  label: string;
  present: boolean;
  selectors: string[];
  classes: string[];
  elements: string[];
  tokenReferences: string[];
};

export type ComponentManifestLiteralInventory = {
  colorExpressions: number;
  pixelValues: number;
  hardcodedFontFamilies: number;
};

/**
 * A component library the design system's components come from (the hand-refined
 * manifest layer). `id` is what each `components[].lib` points at; the rest is
 * what a designer sees instead of the id.
 */
export type ComponentManifestLib = {
  id: string;
  /** Designer-facing library name. The design-system owner writes `name`; `displayName` is the earlier spelling and still read. */
  name?: string;
  displayName?: string;
  /** Repository: a GitLab URL or `group/project` on the instance Design Loom uses (resolved read-only, as `od gitlab resolve`). */
  gitlab?: string | null;
  /** Documentation site root. `docs` is the owner-facing spelling; `docsUrl` the earlier one. */
  docs?: string | null;
  docsUrl?: string | null;
  /** The docs site's `llms.txt` (LLM-oriented docs index) — coding agents read it before `docs`. */
  llms?: string | null;
  /**
   * Exported component names the library declares (e.g. `dao-button`). When
   * present, a `dao-style` component's `export ?? tag` must be one of them.
   */
  exports?: string[] | null;
};

/** How a component exists in code: a library export, or only in the design (allowed, reported). */
export type ComponentManifestImplementation = 'dao-style' | 'design-only';

export const COMPONENT_MANIFEST_IMPLEMENTATIONS: readonly ComponentManifestImplementation[] = ['dao-style', 'design-only'];

/** The Sketch symbols a component was drawn from, by Sketch `symbolID` (survives renames). */
export type ComponentManifestSketchLink = {
  symbolIds: string[];
  /**
   * Sketch name prefixes (`Button`, `Form Elements / Radio`) whose symbols belong
   * to this component. Authoritative for `link-sketch`: new symbols under a
   * family are added on the next run. May be written by hand to map a family no
   * name rule finds.
   */
  families?: string[];
};

/**
 * A Sketch family deliberately mapped to no component — annotations, redlines,
 * page mock-ups — so updates stop asking about it. `family` is a name prefix
 * like `components[].sketch.families`; `reason` says why for the reviewer.
 */
export type ComponentsManifestSketchIgnoredFamily = {
  family: string;
  reason: string;
};

/**
 * Which Sketch file the manifest's `components[].sketch.symbolIds` were linked
 * against. Identified by content (sha256, size) and a caller label only — never
 * by a path: the file lives in the deployment's file storage.
 */
export type ComponentsManifestSketchSource = {
  kind: 'sketch';
  /** Version label given to `od tools sketch extract --label`, e.g. `dce6-20261112`. */
  label: string;
  /** Lowercase hex sha256 of the .sketch file. */
  sha256: string;
  /** Size of the .sketch file in bytes. */
  bytes: number;
  /** `generator.version` of the extraction the links were made from. */
  extractorVersion: string;
  /** ISO timestamp, only when the caller supplies one (the extraction itself carries none). */
  extractedAt?: string;
};

/**
 * One named component of the design system (the hand-refined manifest layer).
 * `name` is the manifest identity a generated artifact points at through
 * `data-od-component="<lib>/<name>"`; `tag` is the code-side element name and
 * only ever shows up under "developer info" or in exports.
 */
export type ComponentManifestComponent = {
  name: string;
  /** Code element name, e.g. `dao-button`. */
  tag?: string | null;
  /** `ComponentManifestLib.id` this component belongs to. */
  lib?: string | null;
  /** Designer-facing name (localized). Falls back to the fixture heading, then `name`. */
  displayName?: string | null;
  /** Package-relative preview page, e.g. `preview/components/core/button.html`. */
  page?: string | null;
  /** `data-od-id` of the section in `components.html` that shows this component. */
  fixture?: string | null;
  /** One-line metrics/colors spec for the model. */
  spec?: string | null;
  /** Explicit CSS selectors that identify an instance root in generated HTML. */
  selectors?: string[] | null;
  /** Sketch symbols this component was drawn from (`od tools design-systems link-sketch`). */
  sketch?: ComponentManifestSketchLink | null;
  /** `dao-style`: implemented by `lib`'s `export ?? tag`. `design-only`: no code counterpart. */
  implementation?: ComponentManifestImplementation | null;
  /** Code export for a `dao-style` component when it differs from `tag`. */
  export?: string | null;
};

/** The page archetype a template page shows; drives grouping in the picker. */
export type DesignTemplatePageKind =
  | 'shell'
  | 'list'
  | 'detail'
  | 'form'
  | 'wizard'
  | 'tabs'
  | 'cards'
  | 'other';

/**
 * One template page of the design system (the hand-refined manifest layer): a
 * complete sample page (`preview/app-create.html`) a designer can start a new
 * page from. When a package declares none, `inferDesignTemplatePages` derives
 * them from `preview/app-*.html`.
 */
export type ComponentManifestTemplate = {
  id: string;
  displayName: string;
  description?: string | null;
  /** Package-relative page, e.g. `preview/app-create.html`. */
  page: string;
  kind?: DesignTemplatePageKind | null;
  tags?: string[] | null;
};

export type ComponentsManifest = {
  schemaVersion: ComponentsManifestSchemaVersion;
  brandId: string;
  source: {
    componentsHtml: 'components.html';
    tokensCss?: 'tokens.css';
    /** Provenance of `components[].sketch` (hand-refined layer; see `ComponentsManifestSketchSource`). */
    sketch?: ComponentsManifestSketchSource;
  };
  /**
   * Optional hand-refined layers. `extractComponentsManifest` never emits them;
   * an imported/refined package adds them on top of the derived cache.
   */
  libs?: ComponentManifestLib[];
  components?: ComponentManifestComponent[];
  templates?: ComponentManifestTemplate[];
  /** Sketch families that are not components (hand-maintained; see `ComponentsManifestSketchIgnoredFamily`). */
  sketchIgnoredFamilies?: ComponentsManifestSketchIgnoredFamily[];
  fixture: {
    title?: string;
    description?: string;
    styleBlockCount: number;
    selectorCount: number;
    classCount: number;
    elementCount: number;
  };
  tokens: {
    declared: string[];
    referenced: string[];
    unusedDeclared: string[];
    undeclaredReferenced: string[];
  };
  selectors: string[];
  classes: string[];
  elements: string[];
  groups: ComponentManifestGroup[];
  literals: ComponentManifestLiteralInventory;
};

export type ExtractComponentsManifestInput = {
  brandId: string;
  fixtureHtml: string;
  tokensCss?: string;
};

type ComponentGroupDefinition = {
  id: ComponentManifestGroupId;
  label: string;
  selectorMatchers: RegExp[];
  classMatchers: RegExp[];
  elementMatchers: RegExp[];
};

const COMPONENT_GROUPS: ComponentGroupDefinition[] = [
  {
    id: 'buttons',
    label: 'Buttons and calls to action',
    selectorMatchers: [/\bbutton\b/i, /\.btn(?:\b|[-_:])/i, /\[type=["']?(?:button|submit|reset)/i],
    classMatchers: [/^btn(?:$|-)/i, /button/i, /cta/i],
    elementMatchers: [/^button$/i],
  },
  {
    id: 'inputs',
    label: 'Form fields and controls',
    selectorMatchers: [/\binput\b/i, /\btextarea\b/i, /\bselect\b/i, /\.field(?:\b|[-_:])/i, /\blabel\b/i],
    classMatchers: [/^field(?:$|-)/i, /input/i, /control/i, /form/i],
    elementMatchers: [/^(input|textarea|select|label|form)$/i],
  },
  {
    id: 'cards',
    label: 'Cards and panels',
    selectorMatchers: [/\.card(?:\b|[-_:])/i, /\.panel(?:\b|[-_:])/i, /\.tile(?:\b|[-_:])/i],
    classMatchers: [/^card(?:$|-)/i, /^panel(?:$|-)/i, /^tile(?:$|-)/i],
    elementMatchers: [],
  },
  {
    id: 'badges',
    label: 'Badges, chips, and status labels',
    selectorMatchers: [/\.badge(?:\b|[-_:])/i, /\.chip(?:\b|[-_:])/i, /\.tag(?:\b|[-_:])/i, /\.pill(?:\b|[-_:])/i],
    classMatchers: [/^badge(?:$|-)/i, /^chip(?:$|-)/i, /^tag(?:$|-)/i, /^pill(?:$|-)/i, /status/i],
    elementMatchers: [],
  },
  {
    id: 'links',
    label: 'Links and inline actions',
    selectorMatchers: [/\ba\b/i, /\.link(?:\b|[-_:])/i],
    classMatchers: [/^link(?:$|-)/i],
    elementMatchers: [/^a$/i],
  },
  {
    id: 'keyboard',
    label: 'Keyboard hints',
    selectorMatchers: [/\bkbd\b/i, /\.kbd(?:\b|[-_:])/i],
    classMatchers: [/^kbd(?:$|-)/i, /keyboard/i, /shortcut/i],
    elementMatchers: [/^kbd$/i],
  },
  {
    id: 'icons',
    label: 'Icon slots',
    selectorMatchers: [/\.icon(?:\b|[-_:])/i, /\[aria-hidden=["']true["']\]/i],
    classMatchers: [/^icon(?:$|-)/i],
    elementMatchers: [/^svg$/i],
  },
  {
    id: 'typography',
    label: 'Typography scale and text utilities',
    selectorMatchers: [/\bh[1-6]\b/i, /\.lead(?:\b|[-_:])/i, /\.eyebrow(?:\b|[-_:])/i, /\.body-(?:muted|sm|small)\b/i],
    classMatchers: [/^lead$/i, /^eyebrow$/i, /^body-(?:muted|sm|small)$/i, /caption/i],
    elementMatchers: [/^h[1-6]$/i, /^p$/i],
  },
  {
    id: 'layout',
    label: 'Layout primitives',
    selectorMatchers: [
      /\.container(?:\b|[-_:])/i,
      /\.stack-\d+\b/i,
      /\.row-(?:between|center|start|end)\b/i,
      /\bsection\b/i,
      /\bmain\b/i,
      /\bnav\b/i,
    ],
    classMatchers: [/^container$/i, /^stack-\d+$/i, /^row-(?:between|center|start|end)$/i, /grid/i, /layout/i],
    elementMatchers: [/^(main|section|nav|header|footer)$/i],
  },
];

export function extractComponentsManifest({
  brandId,
  fixtureHtml,
  tokensCss,
}: ExtractComponentsManifestInput): ComponentsManifest {
  const styleBlocks = extractStyleBlocks(fixtureHtml);
  const css = styleBlocks.join('\n\n');
  const selectors = extractCssSelectors(css);
  const selectorTokenReferences = extractSelectorTokenReferences(css);
  const classes = extractHtmlClasses(fixtureHtml);
  const elements = extractHtmlElements(fixtureHtml);
  const declaredTokens = parseTokenNames(tokensCss ?? extractFirstRootBody(css) ?? '');
  const referencedTokens = extractTokenReferences(fixtureHtml);

  return {
    schemaVersion: COMPONENTS_MANIFEST_SCHEMA_VERSION,
    brandId,
    source:
      tokensCss === undefined
        ? { componentsHtml: 'components.html' }
        : { componentsHtml: 'components.html', tokensCss: 'tokens.css' },
    fixture: {
      ...optionalText('title', extractTitle(fixtureHtml)),
      ...optionalText('description', extractMetaDescription(fixtureHtml)),
      styleBlockCount: styleBlocks.length,
      selectorCount: selectors.length,
      classCount: classes.length,
      elementCount: elements.length,
    },
    tokens: {
      declared: declaredTokens,
      referenced: referencedTokens,
      unusedDeclared: declaredTokens.filter((token) => !referencedTokens.includes(token)),
      undeclaredReferenced:
        declaredTokens.length === 0 ? [] : referencedTokens.filter((token) => !declaredTokens.includes(token)),
    },
    selectors,
    classes,
    elements,
    groups: COMPONENT_GROUPS.map((definition) =>
      buildGroupManifest(definition, {
        selectors,
        selectorTokenReferences,
        classes,
        elements,
        referencedTokens,
      }),
    ),
    literals: countLiterals(stripRootBlocks(stripCssComments(css))),
  };
}

export function summarizeComponentsManifestForPrompt(manifest: ComponentsManifest): string {
  // Hand-refined manifests may trim the derived arrays; read them defensively.
  const presentGroups = (manifest.groups ?? [])
    .filter((group) => group.present)
    .map((group) => {
      const selectors = (group.selectors ?? []).slice(0, 8).join(', ') || 'none';
      const tokens = (group.tokenReferences ?? []).slice(0, 10).join(', ') || 'none';
      return `- ${group.label}: selectors ${selectors}; tokens ${tokens}`;
    });

  return [
    `components.manifest schema v${manifest.schemaVersion} for ${manifest.brandId}`,
    `Fixture: ${manifest.fixture?.selectorCount ?? 0} selectors, ${manifest.fixture?.classCount ?? 0} classes, ${manifest.tokens?.declared?.length ?? 0} declared tokens, ${manifest.tokens?.referenced?.length ?? 0} referenced tokens.`,
    'Available component groups:',
    ...(presentGroups.length > 0 ? presentGroups : ['- none detected']),
  ].join('\n');
}

function buildGroupManifest(
  definition: ComponentGroupDefinition,
  inventory: {
    selectors: string[];
    selectorTokenReferences: Map<string, string[]>;
    classes: string[];
    elements: string[];
    referencedTokens: string[];
  },
): ComponentManifestGroup {
  const selectors = inventory.selectors.filter((selector) =>
    definition.selectorMatchers.some((matcher) => matcher.test(selector)),
  );
  const classes = inventory.classes.filter((className) =>
    definition.classMatchers.some((matcher) => matcher.test(className)),
  );
  const elements = inventory.elements.filter((element) =>
    definition.elementMatchers.some((matcher) => matcher.test(element)),
  );
  const tokenReferences = uniqueSorted(
    selectors.flatMap((selector) => inventory.selectorTokenReferences.get(selector) ?? []),
  );

  return {
    id: definition.id,
    label: definition.label,
    present: selectors.length > 0 || classes.length > 0 || elements.length > 0,
    selectors,
    classes,
    elements,
    tokenReferences: tokenReferences.filter((token) => inventory.referencedTokens.includes(token)),
  };
}

function extractStyleBlocks(html: string): string[] {
  const blocks: string[] = [];
  const stylePattern = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let match: RegExpExecArray | null;
  while ((match = stylePattern.exec(html)) !== null) {
    blocks.push((match[1] ?? '').trim());
  }
  return blocks;
}

function extractCssSelectors(css: string): string[] {
  const selectors = new Set<string>();
  const commentlessCss = stripContainerAtRuleHeaders(stripCssComments(css));
  const selectorPattern = /(?:^|[{}])\s*([^@{}][^{}]*?)\s*\{/g;
  let match: RegExpExecArray | null;

  while ((match = selectorPattern.exec(commentlessCss)) !== null) {
    const rawSelectorList = match[1]?.trim();
    if (rawSelectorList == null || rawSelectorList.length === 0) continue;
    if (rawSelectorList.includes(':root')) continue;
    if (/^(?:from|to|\d+(?:\.\d+)?%)$/i.test(rawSelectorList)) continue;

    for (const selector of splitSelectorList(rawSelectorList)) {
      const normalized = normalizeSelector(selector);
      if (normalized.length > 0 && !normalized.startsWith('@')) {
        selectors.add(normalized);
      }
    }
  }

  return [...selectors].sort((a, b) => a.localeCompare(b));
}

function extractSelectorTokenReferences(css: string): Map<string, string[]> {
  const referencesBySelector = new Map<string, Set<string>>();
  const commentlessCss = stripContainerAtRuleHeaders(stripCssComments(css));
  const rulePattern = /(?:^|[{}])\s*([^@{}][^{}]*?)\s*\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;

  while ((match = rulePattern.exec(commentlessCss)) !== null) {
    const rawSelectorList = match[1]?.trim();
    const rawBody = match[2] ?? '';
    if (rawSelectorList == null || rawSelectorList.length === 0) continue;
    if (rawSelectorList.includes(':root')) continue;
    if (/^(?:from|to|\d+(?:\.\d+)?%)$/i.test(rawSelectorList)) continue;

    const tokenReferences = extractTokenReferences(rawBody);
    if (tokenReferences.length === 0) continue;

    for (const selector of splitSelectorList(rawSelectorList)) {
      const normalized = normalizeSelector(selector);
      if (normalized.length === 0 || normalized.startsWith('@')) continue;
      const selectorReferences = referencesBySelector.get(normalized) ?? new Set<string>();
      for (const token of tokenReferences) {
        selectorReferences.add(token);
      }
      referencesBySelector.set(normalized, selectorReferences);
    }
  }

  return new Map(
    [...referencesBySelector.entries()]
      .map(([selector, references]) => [selector, [...references].sort((a, b) => a.localeCompare(b))] as const)
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

function splitSelectorList(selectorList: string): string[] {
  const selectors: string[] = [];
  let depth = 0;
  let start = 0;

  for (let index = 0; index < selectorList.length; index += 1) {
    const char = selectorList[index];
    if (char === '(' || char === '[') {
      depth += 1;
      continue;
    }
    if (char === ')' || char === ']') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (char === ',' && depth === 0) {
      selectors.push(selectorList.slice(start, index));
      start = index + 1;
    }
  }

  selectors.push(selectorList.slice(start));
  return selectors;
}

function normalizeSelector(selector: string): string {
  return selector.trim().replace(/\s+/g, ' ');
}

function extractHtmlClasses(html: string): string[] {
  const classes = new Set<string>();
  const classPattern = /\bclass\s*=\s*(["'])(.*?)\1/gis;
  let match: RegExpExecArray | null;
  while ((match = classPattern.exec(html)) !== null) {
    const classValue = match[2] ?? '';
    for (const className of classValue.split(/\s+/)) {
      if (className.length > 0) classes.add(className);
    }
  }
  return [...classes].sort((a, b) => a.localeCompare(b));
}

function extractHtmlElements(html: string): string[] {
  const elements = new Set<string>();
  const elementPattern = /<\s*([a-z][a-z0-9-]*)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = elementPattern.exec(html)) !== null) {
    const element = match[1]?.toLowerCase();
    if (element == null || element.startsWith('!')) continue;
    elements.add(element);
  }
  return [...elements].sort((a, b) => a.localeCompare(b));
}

function parseTokenNames(css: string): string[] {
  const tokens = new Set<string>();
  const tokenPattern = /(--[a-zA-Z0-9_-]+)\s*:/g;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(stripCssComments(css))) !== null) {
    const token = match[1];
    if (token != null) tokens.add(token);
  }
  return [...tokens].sort((a, b) => a.localeCompare(b));
}

function extractTokenReferences(source: string): string[] {
  const tokens = new Set<string>();
  const tokenPattern = /var\(\s*(--[a-zA-Z0-9_-]+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(source)) !== null) {
    const token = match[1];
    if (token != null) tokens.add(token);
  }
  return [...tokens].sort((a, b) => a.localeCompare(b));
}

function extractFirstRootBody(css: string): string | null {
  return stripCssComments(css).match(/:root(?!\[)\s*\{([\s\S]*?)\}/)?.[1] ?? null;
}

function stripRootBlocks(css: string): string {
  return css.replace(/:root(?:\[[^\]]+\])?\s*\{[\s\S]*?\}/g, '');
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function stripContainerAtRuleHeaders(css: string): string {
  return css.replace(/@(media|supports|container|layer)\b[^{]*\{/gi, '{');
}

function countLiterals(css: string): ComponentManifestLiteralInventory {
  return {
    colorExpressions: countMatches(
      css,
      /(?:#[0-9a-f]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)|oklch\([^)]*\)|color-mix\([^)]*\))/gi,
    ),
    pixelValues: countMatches(css, /(?<![\w-])-?\d*\.?\d+px\b/g),
    hardcodedFontFamilies: countMatches(css, /\bfont-family\s*:\s*(?!var\()/gi),
  };
}

function countMatches(source: string, pattern: RegExp): number {
  return [...source.matchAll(pattern)].length;
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function extractTitle(html: string): string | undefined {
  const value = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim().replace(/\s+/g, ' ');
  return value == null || value.length === 0 ? undefined : decodeBasicEntities(value);
}

function extractMetaDescription(html: string): string | undefined {
  const match = /<meta\b(?=[^>]*\bname\s*=\s*["']description["'])(?=[^>]*\bcontent\s*=\s*(["'])([\s\S]*?)\1)[^>]*>/i.exec(html);
  const value = match?.[2]?.trim().replace(/\s+/g, ' ');
  return value == null || value.length === 0 ? undefined : decodeBasicEntities(value);
}

function decodeBasicEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function optionalText<Key extends string>(key: Key, value: string | undefined): Record<Key, string> | Record<string, never> {
  return value === undefined ? {} : { [key]: value } as Record<Key, string>;
}
