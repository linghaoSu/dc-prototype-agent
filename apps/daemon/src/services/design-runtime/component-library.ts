import { createHash } from 'node:crypto';
import {
  COMPONENT_LIBRARIES_FILE, ComponentLibrariesDocumentSchema, ComponentLibraryCatalogResponseSchema, LibraryComponentPreviewRequestSchema, LibraryComponentPreviewResponseSchema,
  type ComponentLibrariesDocument, type ComponentLibraryCatalogEntry, type ComponentLibraryCatalogResponse, type DesignSystemSourceFile, type LibraryComponent,
  type LibraryComponentPreviewRequest, type LibraryComponentPreviewResponse, type ValidationDiagnostic,
} from '@open-design/contracts';
import { satisfiesDesignSystemRange } from './design-system-version.js';
import { findInstalledLibraryPackage, readVueOptionsLibrary } from './component-library-catalog.js';
import { bundleLibraryComponent, LibraryPreviewError } from './component-library-bundler.js';

export interface ComponentLibraryAuthority {
  projectRoot?: string | undefined;
  readSourceFile(path: string): Promise<DesignSystemSourceFile>;
  assertCurrent(): Promise<void>;
  assertCurrentSync(): void;
}

const diagnostic = (code: 'ODDS8001' | 'ODDS8002' | 'ODDS8003', message: string, severity: ValidationDiagnostic['severity'] = 'error'): ValidationDiagnostic => ({ schemaVersion: 1, code, severity, message });

interface CatalogCacheEntry { key: string; value: { entries: ComponentLibraryCatalogEntry[]; diagnostics: ValidationDiagnostic[] } }

/**
 * Production component libraries a design system names in component-libraries.json.
 * Reading is declaration-only and previewing is sandboxed; installed packages are never
 * executed by the daemon and nothing here writes project files or runtime state.
 */
export function createComponentLibraryService(deps: { acquireAuthority(projectId: string): Promise<ComponentLibraryAuthority> }) {
  const catalogs = new Map<string, CatalogCacheEntry>();

  async function readDocument(authority: ComponentLibraryAuthority): Promise<{ document: ComponentLibrariesDocument | null; diagnostics: ValidationDiagnostic[] }> {
    let file: DesignSystemSourceFile;
    try { file = await authority.readSourceFile(COMPONENT_LIBRARIES_FILE); } catch { return { document: null, diagnostics: [] }; }
    try {
      const parsed = ComponentLibrariesDocumentSchema.safeParse(JSON.parse(file.encoding === 'base64' ? Buffer.from(file.content, 'base64').toString('utf8') : file.content));
      if (parsed.success) return { document: parsed.data, diagnostics: [] };
      return { document: null, diagnostics: [diagnostic('ODDS8001', `${COMPONENT_LIBRARIES_FILE} is invalid: ${parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`).join('; ')}`)] };
    } catch (error) {
      return { document: null, diagnostics: [diagnostic('ODDS8001', `${COMPONENT_LIBRARIES_FILE} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)] };
    }
  }

  async function catalog(projectRoot: string, document: ComponentLibrariesDocument) {
    const installed = await Promise.all(document.packages.map((pkg) => findInstalledLibraryPackage(projectRoot, pkg.name).catch(() => null)));
    // Installed versions and the declaration fully determine the catalogue.
    const key = createHash('sha256').update(JSON.stringify([projectRoot, document, installed.map((pkg) => pkg && [pkg.version, pkg.root])])).digest('hex');
    const cached = catalogs.get(projectRoot);
    if (cached?.key === key) return cached.value;
    const diagnostics: ValidationDiagnostic[] = [];
    const entries: ComponentLibraryCatalogEntry[] = [];
    for (const [index, library] of document.packages.entries()) {
      const pkg = installed[index];
      if (!pkg) {
        diagnostics.push(diagnostic('ODDS8002', `${library.name} is not installed in this project. Install ${library.name}@${library.version} with the project's package manager.`, 'warning'));
        entries.push({ id: library.id, packageName: library.name, declaredRange: library.version, installation: { status: 'missing' }, components: [] });
        continue;
      }
      const satisfies = satisfiesDesignSystemRange(pkg.version, library.version);
      if (!satisfies) diagnostics.push(diagnostic('ODDS8002', `${library.name}@${pkg.version} is installed but ${library.version} is declared.`, 'warning'));
      let components: LibraryComponent[] = [];
      try {
        const read = await readVueOptionsLibrary(pkg, library, document.examples);
        components = read.components;
        for (const warning of read.warnings.slice(0, 20)) diagnostics.push(diagnostic('ODDS8002', warning, 'warning'));
      } catch (error) {
        diagnostics.push(diagnostic('ODDS8002', `${library.name} declarations could not be read: ${error instanceof Error ? error.message : String(error)}`));
      }
      entries.push({ id: library.id, packageName: library.name, declaredRange: library.version, installation: { status: 'installed', version: pkg.version, satisfies }, components });
    }
    const known = new Set(entries.flatMap((entry) => entry.components.map((component) => component.id)));
    for (const example of document.examples) if (!known.has(example.component)) diagnostics.push(diagnostic('ODDS8002', `Example "${example.name}" names ${example.component}, which is not a catalogued component.`, 'warning'));
    const value = { entries, diagnostics };
    catalogs.set(projectRoot, { key, value });
    return value;
  }

  async function withAuthority<T>(projectId: string, run: (authority: ComponentLibraryAuthority, projectRoot: string | undefined) => Promise<T>, reauthorize: () => Promise<void>): Promise<T> {
    const authority = await deps.acquireAuthority(projectId); await authority.assertCurrent();
    const result = await run(authority, authority.projectRoot);
    await authority.assertCurrent(); await reauthorize(); authority.assertCurrentSync();
    return result;
  }

  return {
    async componentLibraries(projectId: string, reauthorize: () => Promise<void> = async () => {}): Promise<ComponentLibraryCatalogResponse> {
      return withAuthority(projectId, async (authority, projectRoot) => {
        const { document, diagnostics } = await readDocument(authority);
        if (!document) return ComponentLibraryCatalogResponseSchema.parse({ schemaVersion: 1, projectId, document: null, libraries: [], diagnostics });
        if (!projectRoot) return ComponentLibraryCatalogResponseSchema.parse({ schemaVersion: 1, projectId, document, libraries: [], diagnostics: [...diagnostics, diagnostic('ODDS8001', 'Installed packages cannot be read without daemon project authority.')] });
        const read = await catalog(projectRoot, document);
        return ComponentLibraryCatalogResponseSchema.parse({ schemaVersion: 1, projectId, document, libraries: read.entries, diagnostics: [...diagnostics, ...read.diagnostics] });
      }, reauthorize);
    },

    async previewLibraryComponent(projectId: string, raw: LibraryComponentPreviewRequest, reauthorize: () => Promise<void> = async () => {}): Promise<LibraryComponentPreviewResponse> {
      const request = LibraryComponentPreviewRequestSchema.parse(raw);
      return withAuthority(projectId, async (authority, projectRoot) => {
        const base = {
          schemaVersion: 1 as const, projectId, componentId: request.componentId,
          ...(request.example === undefined ? {} : { requestedExample: request.example }), ...(request.props === undefined ? {} : { requestedProps: request.props }),
        };
        const fail = (message: string, code: 'ODDS8001' | 'ODDS8002' | 'ODDS8003' = 'ODDS8002', component: LibraryComponent | null = null) => LibraryComponentPreviewResponseSchema.parse({
          ...base, component, selectedExample: null, effectiveProps: request.props ?? {}, bundle: null, sourceDigest: null, packages: [], diagnostics: [diagnostic(code, message)],
        });
        const { document, diagnostics } = await readDocument(authority);
        if (!document) return diagnostics.length ? LibraryComponentPreviewResponseSchema.parse({ ...base, component: null, selectedExample: null, effectiveProps: {}, bundle: null, sourceDigest: null, packages: [], diagnostics })
          : fail(`This project has no ${COMPONENT_LIBRARIES_FILE}.`, 'ODDS8001');
        if (!projectRoot) return fail('Installed packages cannot be read without daemon project authority.', 'ODDS8001');
        const read = await catalog(projectRoot, document);
        const component = read.entries.flatMap((entry) => entry.components).find((entry) => entry.id === request.componentId);
        if (!component) return fail(`${request.componentId} is not a catalogued component of an installed library.`, 'ODDS8001');
        const example = request.props === undefined
          ? document.examples.find((entry) => entry.component === component.id && (request.example === undefined || entry.name === request.example))
          : undefined;
        if (request.example !== undefined && request.props === undefined && !example) return fail(`${component.exportName} has no example named "${request.example}".`, 'ODDS8001', component);
        const effectiveProps = request.props ?? example?.props ?? {};
        try {
          const built = await bundleLibraryComponent({
            projectRoot, document, component,
            readAuthorizedFile: async (path) => { const file = await authority.readSourceFile(path); return Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8'); },
          });
          return LibraryComponentPreviewResponseSchema.parse({
            ...base, component, selectedExample: example?.name ?? null, effectiveProps,
            bundle: { javascript: built.javascript, css: built.css, digest: built.digest },
            sourceDigest: `sha256:${createHash('sha256').update(JSON.stringify(built.packages)).digest('hex')}`,
            packages: built.packages, diagnostics: [],
          });
        } catch (error) {
          return fail(error instanceof LibraryPreviewError ? error.message : `Library preview failed: ${error instanceof Error ? error.message : String(error)}`, 'ODDS8003', component);
        }
      }, reauthorize);
    },
  };
}
