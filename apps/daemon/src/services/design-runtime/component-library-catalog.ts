import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { dirname, join, posix, relative, sep } from 'node:path';
import { parse } from '@babel/parser';
import type * as t from '@babel/types';
import {
  DesignSystemSemVerSchema,
  type ComponentLibrariesDocument, type ComponentLibraryPackage, type ComponentPreviewControl, type LibraryComponent,
} from '@open-design/contracts';

const MAX_DECLARATION = 4 * 1024 * 1024;
const MAX_DECLARATION_FILES = 2000;

export interface InstalledLibraryPackage { name: string; version: string; root: string; manifest: Record<string, unknown> }

const inside = (root: string, path: string) => { const rel = relative(root, path); return rel === '' || rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep); };

async function readBoundedText(path: string, limit: number): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new Error(`${path} is not a bounded regular file.`);
    const data = Buffer.alloc(info.size); let offset = 0;
    while (offset < data.length) { const { bytesRead } = await file.read(data, offset, data.length - offset, offset); if (!bytesRead) break; offset += bytesRead; }
    return data.subarray(0, offset).toString('utf8');
  } finally { await file.close(); }
}

/** Locates an installed package through the project's own node_modules chain; the result never leaves the project root. */
export async function findInstalledLibraryPackage(projectRoot: string, name: string): Promise<InstalledLibraryPackage | null> {
  const root = await realpath(projectRoot);
  for (let parent = root; inside(root, parent); parent = dirname(parent)) {
    const candidate = join(parent, 'node_modules', name);
    try { if (!(await stat(candidate)).isDirectory()) continue; } catch { if (parent === dirname(parent)) break; continue; }
    const resolved = await realpath(candidate);
    if (!inside(root, resolved)) return null;
    const manifest: unknown = JSON.parse(await readBoundedText(join(resolved, 'package.json'), 1024 * 1024));
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;
    const record = manifest as Record<string, unknown>; const version = DesignSystemSemVerSchema.safeParse(record.version);
    if (record.name !== name || !version.success) return null;
    return { name, version: version.data, root: resolved, manifest: record };
    // Only the project root's own node_modules is authorized.
  }
  return null;
}

function typesEntry(manifest: Record<string, unknown>): string | null {
  const exportsField = manifest.exports;
  if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
    const root = (exportsField as Record<string, unknown>)['.'];
    if (root && typeof root === 'object' && typeof (root as Record<string, unknown>).types === 'string') return (root as Record<string, string>).types!;
  }
  for (const field of ['types', 'typings']) if (typeof manifest[field] === 'string') return manifest[field] as string;
  return null;
}

type DeclarationFile = { path: string; program: t.Program };

/**
 * Reads published `.d.ts` files as data. Vue Options API components expose their
 * runtime prop objects and emits in `DefineComponent`/`ComponentOptionsBase` type
 * arguments; that is the only shape this adapter certifies.
 */
export async function readVueOptionsLibrary(pkg: InstalledLibraryPackage, library: ComponentLibraryPackage, examples: ComponentLibrariesDocument['examples']): Promise<{ components: LibraryComponent[]; warnings: string[] }> {
  const warnings: string[] = [];
  const files = new Map<string, DeclarationFile | null>();
  const load = async (path: string): Promise<DeclarationFile | null> => {
    if (files.has(path)) return files.get(path)!;
    if (files.size >= MAX_DECLARATION_FILES) throw new Error(`${pkg.name} declarations exceed ${MAX_DECLARATION_FILES} files.`);
    let value: DeclarationFile | null = null;
    try {
      const absolute = await realpath(join(pkg.root, path));
      if (inside(pkg.root, absolute)) value = { path, program: parse(await readBoundedText(absolute, MAX_DECLARATION), { sourceType: 'module', plugins: [['typescript', { dts: true }]] }).program };
    } catch { value = null; }
    files.set(path, value); return value;
  };
  const resolveModule = async (from: string, specifier: string): Promise<string | null> => {
    if (!specifier.startsWith('.')) return null;
    const base = posix.normalize(posix.join(posix.dirname(from), specifier));
    for (const candidate of [`${base}.d.ts`, `${base}/index.d.ts`, base.endsWith('.d.ts') ? base : null]) {
      if (candidate && !candidate.startsWith('..') && await load(candidate)) return candidate;
    }
    return null;
  };

  const entry = typesEntry(pkg.manifest);
  if (!entry) return { components: [], warnings: [`${pkg.name} publishes no type declarations; its components cannot be catalogued.`] };
  const entryPath = posix.normalize(entry.replace(/^\.\//, ''));
  const exported = new Map<string, { file: string; name: string }>();
  const visited = new Set<string>();
  async function collect(path: string): Promise<void> {
    if (visited.has(path)) return; visited.add(path);
    const file = await load(path); if (!file) return;
    for (const statement of file.program.body) {
      if (statement.type === 'ExportAllDeclaration' && !('exported' in statement && statement.exported)) {
        const target = await resolveModule(path, statement.source.value);
        if (target) await collect(target);
      } else if (statement.type === 'ExportNamedDeclaration') {
        if (statement.source) {
          const target = await resolveModule(path, statement.source.value);
          if (!target) continue;
          for (const specifier of statement.specifiers) {
            if (specifier.type !== 'ExportSpecifier') continue;
            const name = specifier.exported.type === 'Identifier' ? specifier.exported.name : specifier.exported.value;
            if (!exported.has(name)) exported.set(name, { file: target, name: specifier.local.name });
          }
        } else if (statement.declaration?.type === 'VariableDeclaration') {
          for (const declarator of statement.declaration.declarations) {
            if (declarator.id.type === 'Identifier' && !exported.has(declarator.id.name)) exported.set(declarator.id.name, { file: path, name: declarator.id.name });
          }
        } else {
          for (const specifier of statement.specifiers) {
            if (specifier.type !== 'ExportSpecifier') continue;
            const name = specifier.exported.type === 'Identifier' ? specifier.exported.name : specifier.exported.value;
            if (!exported.has(name)) exported.set(name, { file: path, name: specifier.local.name });
          }
        }
      }
    }
  }
  await collect(entryPath);

  const prefix = library.exportPrefix ?? '';
  const components: LibraryComponent[] = [];
  const names = [...exported.keys()].filter((name) => /^[A-Z][A-Za-z0-9]*$/.test(name) && name.startsWith(prefix) && name.length > prefix.length).sort();
  for (const exportName of names) {
    const origin = exported.get(exportName)!;
    const found = await componentType(origin.file, origin.name, new Set());
    if (!found) continue;
    const facts = componentFacts(found.type, await typeAliases(found.file, found.type));
    if (!facts) { warnings.push(`${exportName} in ${found.file} is not a Vue Options API component declaration.`); continue; }
    const id = `${library.id}/${exportName}`;
    components.push({
      id, libraryId: library.id, packageName: pkg.name, exportName, tag: kebab(exportName), declaration: found.file,
      controls: facts.controls, events: facts.events, slots: facts.slots,
      examples: examples.filter((example) => example.component === id).map((example) => example.name),
    });
    if (components.length >= 500) { warnings.push(`${pkg.name} has more than 500 components; the catalogue is truncated.`); break; }
  }
  return { components, warnings };

  /**
   * Resolves the aliases a component's `PropType<...>` arguments name, so enum props such as
   * `PropType<import("./props").ButtonType>` keep their literal choices. Only type aliases
   * declared in the package are read; nothing is instantiated.
   */
  async function typeAliases(path: string, type: t.TSType): Promise<Map<string, t.TSType>> {
    const aliases = new Map<string, t.TSType>();
    const wanted: { from: string; module?: string; name: string }[] = [];
    walk(type, (node) => {
      const reference = typeArguments(node);
      if (reference?.name !== 'PropType' || !reference.args[0]) return;
      const target = reference.args[0];
      if (target.type === 'TSImportType' && target.qualifier?.type === 'Identifier') wanted.push({ from: path, module: target.argument.value, name: target.qualifier.name });
      else if (target.type === 'TSTypeReference' && target.typeName.type === 'Identifier') wanted.push({ from: path, name: target.typeName.name });
    });
    for (const entry of wanted.slice(0, 200)) {
      const key = entry.module ? `${entry.module}#${entry.name}` : entry.name;
      if (aliases.has(key)) continue;
      const resolved = await resolveAlias(entry.module ? await resolveModule(entry.from, entry.module) : entry.from, entry.name, 0);
      if (resolved) aliases.set(key, resolved);
    }
    return aliases;
  }

  async function resolveAlias(path: string | null, name: string, depth: number): Promise<t.TSType | null> {
    if (!path || depth > 4) return null;
    const file = await load(path); if (!file) return null;
    for (const statement of file.program.body) {
      const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
      if (declaration?.type === 'TSTypeAliasDeclaration' && declaration.id.name === name) return declaration.typeAnnotation;
      if (statement.type === 'ImportDeclaration') {
        for (const specifier of statement.specifiers) {
          if (specifier.type === 'ImportSpecifier' && specifier.local.name === name) {
            return resolveAlias(await resolveModule(path, statement.source.value), specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value, depth + 1);
          }
        }
      }
      if (statement.type === 'ExportNamedDeclaration' && statement.source) {
        for (const specifier of statement.specifiers) {
          if (specifier.type === 'ExportSpecifier' && (specifier.exported.type === 'Identifier' ? specifier.exported.name : specifier.exported.value) === name) {
            return resolveAlias(await resolveModule(path, statement.source.value), specifier.local.name, depth + 1);
          }
        }
      }
    }
    for (const statement of file.program.body) {
      if (statement.type === 'ExportAllDeclaration' && !('exported' in statement && statement.exported)) {
        const found = await resolveAlias(await resolveModule(path, statement.source.value), name, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  /** Follows `export default X` / `export { default } from` to the declared component type. */
  async function componentType(path: string, name: string, seen: Set<string>): Promise<{ file: string; type: t.TSType } | null> {
    const key = `${path}#${name}`; if (seen.has(key) || seen.size > 16) return null; seen.add(key);
    const file = await load(path); if (!file) return null;
    let local = name;
    if (name === 'default') {
      local = '';
      for (const statement of file.program.body) {
        if (statement.type === 'ExportDefaultDeclaration' && statement.declaration.type === 'Identifier') local = statement.declaration.name;
        if (statement.type === 'ExportNamedDeclaration' && statement.source) {
          for (const specifier of statement.specifiers) {
            if (specifier.type === 'ExportSpecifier' && (specifier.exported.type === 'Identifier' ? specifier.exported.name : specifier.exported.value) === 'default') {
              const target = await resolveModule(path, statement.source.value);
              if (target) return componentType(target, specifier.local.name, seen);
            }
          }
        }
      }
      if (!local) return null;
    }
    // A local value declaration shadows a same-named type-only import.
    for (const statement of file.program.body) {
      const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
      if (declaration?.type === 'VariableDeclaration') {
        for (const declarator of declaration.declarations) {
          if (declarator.id.type === 'Identifier' && declarator.id.name === local && declarator.id.typeAnnotation?.type === 'TSTypeAnnotation') return { file: path, type: declarator.id.typeAnnotation.typeAnnotation };
        }
      }
    }
    for (const statement of file.program.body) {
      if (statement.type === 'ImportDeclaration') {
        for (const specifier of statement.specifiers) {
          if (specifier.local.name !== local) continue;
          const target = await resolveModule(path, statement.source.value);
          if (!target) return null;
          return componentType(target, specifier.type === 'ImportDefaultSpecifier' ? 'default' : specifier.type === 'ImportSpecifier' ? (specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value) : '*', seen);
        }
      }
    }
    return null;
  }
}

function kebab(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z])([A-Z][a-z])/g, '$1-$2').toLowerCase();
}

function referenceName(node: t.TSEntityName): string {
  return node.type === 'Identifier' ? node.name : node.type === 'TSQualifiedName' ? node.right.name : '';
}

/** `import("vue").X<...>` parses as TSImportType; plain `X<...>` as TSTypeReference. */
function typeArguments(node: t.Node): { name: string; args: t.TSType[] } | null {
  if (node.type === 'TSTypeReference') return { name: referenceName(node.typeName), args: node.typeParameters?.params ?? [] };
  if (node.type === 'TSImportType' && node.qualifier) return { name: referenceName(node.qualifier), args: node.typeParameters?.params ?? [] };
  return null;
}

function walk(node: unknown, visit: (node: t.Node) => boolean | void): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) walk(item, visit); return; }
  const value = node as t.Node & Record<string, unknown>;
  if (typeof value.type === 'string' && visit(value) === false) return;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'leadingComments' || key === 'trailingComments' || key === 'innerComments') continue;
    if (child && typeof child === 'object') walk(child, visit);
  }
}

/** A runtime prop object only appears inside `ExtractPropTypes<{...}>`; listener literals beside it are not props. */
function unwrapProps(node: t.TSType, extracted = false): t.TSTypeLiteral | null {
  let current: t.TSType | undefined = node;
  for (let depth = 0; current && depth < 6; depth++) {
    if (current.type === 'TSTypeLiteral') return extracted ? current : null;
    if (current.type === 'TSParenthesizedType') { current = current.typeAnnotation; continue; }
    if (current.type === 'TSIntersectionType') {
      for (const member of current.types) { const found = unwrapProps(member, extracted); if (found) return found; }
      return null;
    }
    const reference = typeArguments(current);
    if (!reference || !['Readonly', 'ExtractPropTypes', 'Partial'].includes(reference.name)) return null;
    extracted ||= reference.name === 'ExtractPropTypes';
    current = reference.args[0];
  }
  return null;
}

function memberName(member: t.TSTypeElement): string | null {
  if (member.type !== 'TSPropertySignature' || member.computed) return null;
  return member.key.type === 'Identifier' ? member.key.name : member.key.type === 'StringLiteral' ? member.key.value : null;
}

type Aliases = ReadonlyMap<string, t.TSType>;

function componentFacts(type: t.TSType, aliases: Aliases): { controls: ComponentPreviewControl[]; events: string[]; slots: string[] } | null {
  // DefineComponent<Props,...> takes raw options; ComponentOptionsBase<Readonly<ExtractPropTypes<Props>>,...> resolved ones.
  const isOptions = (node: t.Node) => {
    const reference = typeArguments(node);
    return reference && reference.args[0] && (reference.name === 'DefineComponent' && reference.args[0].type === 'TSTypeLiteral'
      || reference.name === 'ComponentOptionsBase' && unwrapProps(reference.args[0])) ? reference : null;
  };
  // Nested component types appear inside prop and instance types; the component's own
  // options are the outermost member of its declared type.
  const top = type.type === 'TSIntersectionType' ? type.types : [type];
  let found = top.map(isOptions).find(Boolean) ?? null;
  if (!found) walk(type, (node) => { if (!found) found = isOptions(node); return found ? false : undefined; });
  const slots = new Set<string>();
  for (const member of top) {
    walk(member, (node) => {
      if (node.type === 'TSPropertySignature' && memberName(node) === '$slots' && node.typeAnnotation?.typeAnnotation.type === 'TSTypeLiteral') {
        for (const slot of node.typeAnnotation.typeAnnotation.members) { const name = memberName(slot); if (name) slots.add(name); }
        return false;
      }
    });
  }
  if (!found) return null;
  const props = found.name === 'DefineComponent' ? found.args[0] as t.TSTypeLiteral : unwrapProps(found.args[0]!)!;
  const controls: ComponentPreviewControl[] = [];
  for (const member of props.members) {
    const name = memberName(member);
    if (!name || name === '__proto__' || member.type !== 'TSPropertySignature' || !member.typeAnnotation) continue;
    controls.push(propControl(name, member.typeAnnotation.typeAnnotation, aliases));
    if (controls.length >= 200) break;
  }
  // DefineComponent<Props, RawBindings, D, C, M, Mixin, Extends, E> / ComponentOptionsBase<Props, RawBindings, D, C, M, Mixin, Extends, E>
  return { controls, events: emitNames(found.args[7]), slots: [...slots].slice(0, 100) };
}

function propControl(name: string, definition: t.TSType, aliases: Aliases): ComponentPreviewControl {
  let runtime: t.TSType = definition; let hasDefault = false; let required = false;
  if (definition.type === 'TSTypeLiteral') {
    const typeMember = definition.members.find((member) => memberName(member) === 'type');
    if (typeMember?.type === 'TSPropertySignature' && typeMember.typeAnnotation) runtime = typeMember.typeAnnotation.typeAnnotation;
    hasDefault = definition.members.some((member) => memberName(member) === 'default');
    const requiredMember = definition.members.find((member) => memberName(member) === 'required');
    required = requiredMember?.type === 'TSPropertySignature' && requiredMember.typeAnnotation?.typeAnnotation.type === 'TSLiteralType'
      && requiredMember.typeAnnotation.typeAnnotation.literal.type === 'BooleanLiteral' && requiredMember.typeAnnotation.typeAnnotation.literal.value;
  }
  const kind = kindOf(runtime, aliases);
  return { name, kind: kind.kind, required, provenance: 'typescript', hasDefault, ...(kind.options ? { options: kind.options } : {}) };
}

const constructors: Record<string, ComponentPreviewControl['kind']> = {
  StringConstructor: 'string', NumberConstructor: 'number', BooleanConstructor: 'boolean',
  ArrayConstructor: 'array', ObjectConstructor: 'object', FunctionConstructor: 'function',
};

type Kind = { kind: ComponentPreviewControl['kind']; options?: (string | number | boolean)[] };

function kindOf(node: t.TSType, aliases: Aliases): Kind {
  const reference = typeArguments(node);
  if (reference && constructors[reference.name]) return { kind: constructors[reference.name]! };
  if (reference?.name === 'PropType' && reference.args[0]) return kindOfValue(reference.args[0], aliases, 0);
  if (node.type === 'TSArrayType' || node.type === 'TSTupleType') {
    // `[StringConstructor, NumberConstructor]` is a multi-type prop.
    const kinds = new Set((node.type === 'TSTupleType' ? node.elementTypes : [node.elementType]).map((element) => kindOf(element.type === 'TSNamedTupleMember' ? element.elementType : element, aliases).kind));
    return { kind: kinds.size === 1 ? [...kinds][0]! : 'unknown' };
  }
  return { kind: 'unknown' };
}

function kindOfValue(node: t.TSType, aliases: Aliases, depth: number): Kind {
  if (depth > 6) return { kind: 'unknown' };
  if (node.type === 'TSParenthesizedType') return kindOfValue(node.typeAnnotation, aliases, depth + 1);
  const alias = node.type === 'TSImportType' && node.qualifier?.type === 'Identifier' ? aliases.get(`${node.argument.value}#${node.qualifier.name}`)
    : node.type === 'TSTypeReference' && node.typeName.type === 'Identifier' ? aliases.get(node.typeName.name) : undefined;
  if (alias) return kindOfValue(alias, aliases, depth + 1);
  if (node.type === 'TSStringKeyword') return { kind: 'string' };
  if (node.type === 'TSNumberKeyword') return { kind: 'number' };
  if (node.type === 'TSBooleanKeyword') return { kind: 'boolean' };
  if (node.type === 'TSArrayType' || node.type === 'TSTupleType') return { kind: 'array' };
  if (node.type === 'TSFunctionType') return { kind: 'function' };
  if (node.type === 'TSTypeLiteral') return { kind: 'object' };
  if (node.type === 'TSLiteralType' && (node.literal.type === 'StringLiteral' || node.literal.type === 'NumericLiteral' || node.literal.type === 'BooleanLiteral')) return { kind: 'enum', options: [node.literal.value] };
  if (node.type === 'TSUnionType') {
    const options: (string | number | boolean)[] = [];
    for (const member of node.types) {
      if (member.type === 'TSLiteralType' && (member.literal.type === 'StringLiteral' || member.literal.type === 'NumericLiteral' || member.literal.type === 'BooleanLiteral')) options.push(member.literal.value);
      else if (member.type !== 'TSUndefinedKeyword' && member.type !== 'TSNullKeyword') return { kind: 'unknown' };
    }
    return options.length ? { kind: 'enum', options } : { kind: 'unknown' };
  }
  const reference = typeArguments(node);
  if (reference && ['Array', 'ReadonlyArray'].includes(reference.name)) return { kind: 'array' };
  if (reference && ['Record', 'Partial'].includes(reference.name)) return { kind: 'object' };
  return { kind: 'unknown' };
}

function emitNames(node: t.TSType | undefined): string[] {
  if (!node) return [];
  const names = new Set<string>();
  const literal = (value: t.TSType) => { if (value.type === 'TSLiteralType' && value.literal.type === 'StringLiteral') names.add(value.literal.value); };
  if (node.type === 'TSArrayType') {
    const element = node.elementType.type === 'TSParenthesizedType' ? node.elementType.typeAnnotation : node.elementType;
    if (element.type === 'TSUnionType') element.types.forEach(literal); else literal(element);
  } else if (node.type === 'TSTypeLiteral') {
    for (const member of node.members) { const name = memberName(member); if (name) names.add(name); }
  }
  return [...names].slice(0, 200);
}
