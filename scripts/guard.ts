import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

import { checkCrossAppImports } from "./check-cross-app-imports.ts";
import { checkTsNocheckImports } from "./check-ts-nocheck-imports.ts";
import { checkServerScopeForGuard } from "./check-server-scope.ts";
import { checkDesignSystemManifests } from "./check-design-system-manifests.ts";
import { checkDesignSystemPackageQuality } from "./check-design-system-package-quality.ts";
import { checkDesignSystemComponentFixtureReport } from "./check-components-fixtures.ts";
import { checkDesignSystemFlagParity } from "./check-design-system-flag-parity.ts";
import { checkComponentsManifestExtraction } from "./check-components-manifest-extraction.ts";
import { checkHtmlPluginPreviewContracts } from "./check-html-plugin-preview-contracts.ts";
import { checkPluginPreviewManifest } from "./check-plugin-preview-manifest.ts";
import {
  checkDesignSystemA1RequiredTokens,
  checkDesignSystemA2DefaultsParity,
  checkDesignSystemA2RequiredTokens,
  checkDesignSystemBSlotRequiredTokens,
  checkDesignSystemTokenFixtureSync,
  checkDesignSystemUnknownTokens,
} from "./check-tokens-fixture-sync.ts";
import { checkCraftReferences } from "./lint-craft-references.ts";
import { checkWhatsNewDocument } from "./check-whats-new-document.ts";
import { collectCssHardcodedColorMatches, cssWideAndSpecialColorKeywords, realNamedColors } from "./style-policy.ts";
import { checkScriptsLibraryArchitecture } from "./lib/guard/architecture.ts";
import { runGuardChecks, type GuardCheck, type GuardContext } from "./lib/guard/core.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const allowedE2eScripts = new Set([
  "e2e/scripts/artifact-render-parity.ts",
  "e2e/scripts/playwright.ts",
  // Explicit opt-in local daemon acceptance; not part of hermetic CI test discovery.
  "e2e/scripts/syntax-acceptance.ts",
  "e2e/scripts/visual-report.ts",
]);

function toRepositoryPath(filePath: string): string {
  return path.relative(repoRoot, filePath).split(path.sep).join("/");
}

const residualExtensions = new Set([".js", ".mjs", ".cjs"]);

const residualSkippedDirectories = new Set([
  ".agents",
  ".astro",
  ".claude",
  ".claude-sessions",
  ".codex",
  ".cursor",
  ".git",
  ".od",
  ".od-e2e",
  ".opencode",
  // Local agent deepwork/worktree scratch (git-ignored; not product source).
  ".slim",
  ".task",
  ".tmp",
  ".vite",
  "dist",
  "node_modules",
  "out",
]);

const residualAllowedExactPaths = new Set([
  // esbuild config entrypoints are executed directly by Node before package
  // dist output exists.
  "packages/agui-adapter/esbuild.config.mjs",
  "packages/contracts/esbuild.config.mjs",
  "packages/diagnostics/esbuild.config.mjs",
  "packages/host/esbuild.config.mjs",
  "packages/metatool/esbuild.config.mjs",
  "packages/platform/esbuild.config.mjs",
  "packages/plugin-runtime/esbuild.config.mjs",
  "packages/registry-protocol/esbuild.config.mjs",
  "packages/sidecar/esbuild.config.mjs",
  "packages/sidecar-proto/esbuild.config.mjs",
  // Maintainer utility scripts ported from the media branch. They are
  // executed directly by Node and are not loaded by the app runtime.
  "scripts/import-prompt-templates.mjs",
  "scripts/postinstall.mjs",
  // F13c agent image build scripts: run INSIDE the image build (no TS toolchain there).
  "deploy/agent-image/check-versions.mjs",
  "deploy/agent-image/write-manifest.mjs",
  // Checked-in bin shim so pnpm can link `od` before daemon dist output exists.
  "apps/daemon/bin/od.mjs",
  // Browser service workers must be served as JavaScript files.
  "apps/web/public/od-notifications-sw.js",
  // PostCSS loads Tailwind through a web-local .mjs compatibility config entry.
  "apps/web/postcss.config.mjs",
  "scripts/bake-html-ppt-examples.mjs",
  // CI-only plugin-preview renderer. Kept .mjs and run directly by Node so its
  // runtime deps (puppeteer-core + a headless Chrome + ffmpeg) are provided by
  // the CI environment and never pulled into the daemon/web TS build or bundle.
  "scripts/bake-plugin-previews.mjs",
  // Manifest diff guard + its node:test coverage. Run directly by Node from the
  // bake workflows (no TS build step there) to decide whether a `previews` entry
  // actually changed, ignoring the per-run `generatedAt` timestamp.
  "scripts/plugin-previews-diff.mjs",
  "scripts/plugin-previews-diff.test.mjs",
  // CI-only R2 garbage collector for orphaned preview clips + its node:test.
  "scripts/plugin-previews-gc.mjs",
  "scripts/plugin-previews-gc.test.mjs",
  "scripts/scaffold-html-ppt-skills.mjs",
  "scripts/sync-hyperframes-skill.mjs",
  "scripts/verify-media-models.mjs",
  "tools/dev/bin/tools-dev.mjs",
  "tools/dev/esbuild.config.mjs",
  "tools/od-hub/bin/od-hub.mjs",
  "tools/od-hub/esbuild.config.mjs",
  // Bundled DCE6 design system's browser-loadable data-ds interaction runtime
  // loaded directly by components.html and preview/*.html fixtures.
  "design-systems/dce6/interactions.js",
]);

const residualAllowedPathPrefixes = [
  "apps/daemon/dist/",
  "apps/web/.next/",
  "apps/web/out/",
  "generated/",
  "e2e/playwright-report/",
  "e2e/reports/html/",
  "e2e/reports/playwright-html-report/",
  "e2e/reports/test-results/",
  "e2e/ui/.od-data/",
  "e2e/ui/reports/playwright-html-report/",
  "e2e/ui/reports/test-results/",
  "e2e/ui/test-results/",
  // Vendored upstream HyperFrames helper scripts (design template).
  "design-templates/hyperframes/scripts/",
  // Vendored upstream Web Clone skill helper scripts. These are portable
  // Node-run skill utilities executed from user workspaces via explicit script
  // paths, and stay as `.mjs` to preserve the upstream skill packaging.
  "skills/web-clone/scripts/",
  // Vendored upstream Archify diagram renderer (tt-a1i/archify, MIT) used by
  // the prototype-spec-doc skill; zero-dependency Node .mjs, see VENDORED.md.
  "skills/prototype-spec-doc/vendor/archify/",
  // Vendored upstream Last30Days runtime helper used by the engine (design template).
  "design-templates/last30days/scripts/lib/vendor/",
  // Vendored upstream html-ppt runtime assets (lewislulu/html-ppt-skill, design template).
  "design-templates/html-ppt/assets/",
  // Vendored upstream website-clone recon/mirror/audit helpers
  // (Jane-xiaoer/claude-skill-web-clone). Global skill assets staged into the
  // project cwd for direct `node scripts/...` execution by the agent.
  "skills/web-clone/scripts/",
  // Replay-based mock CLIs that impersonate the agent CLIs OD spawns
  // (claude/codex/cursor-agent). They must be directly executable via Node
  // so `child_process.spawn` from test harnesses and PATH-overlay shells work
  // without any transform step. `mocks/scripts/` holds the maintainer-facing
  // helpers (manifest math, fetch from R2), also pure-node single-file
  // modules. See `mocks/README.md`.
  "mocks/lib/",
  "mocks/mock-agent.mjs",
  "mocks/scripts/",
  // OD Clipper - a standalone Chrome MV3 extension subproject (not a pnpm
  // workspace package, no build step). It ships hand-written browser-loadable
  // JavaScript (service worker, content script, popup) the same way as the
  // web notifications service worker; it must not be retypecast to TypeScript.
  "clipper/",
  // OD Figma Import - a standalone Figma plugin subproject (no build step,
  // not a pnpm workspace package). Figma plugins load hand-written
  // browser-loadable JavaScript (`code.js` sandbox + `ui.html`); same
  // precedent as the clipper, and it must not be retypecast to TypeScript.
  "figma-plugin/",
  // ChatPanel 评审载体:场景模拟器与它的出图脚本(`docs/design/chat-sim/`、
  // `docs/design/chat-panel-diagrams/`)。模拟器是**双击即开的浏览器页面** ——
  // 设计与产品要在没有构建步骤、没有服务的情况下打开单文件 HTML 评审,
  // 所以那些脚本必须是浏览器可直接加载的 JS,不能改成 TypeScript(改了就得先编译,
  // 评审载体也就没法直接发人了)。出图脚本(`shoot.mjs` / `topng.mjs`)是同一批
  // 一次性工具,用 Node 直接跑、只读 mermaid 源码出 SVG/PNG。
  // 这批是 docs 下的设计评审产物,不参与产品运行时。见
  // `docs/design/chat-sim/README.md` 与 `docs/design/chat-panel-diagrams/README.md`。
  // `docs/design/chat-mirror/` 是同一批里的第三个:用我们的组件渲染的镜像陈列页
  // 与它的逐格出图脚本(`shoot.mjs`,走无头 Chrome 的 CDP)。
  // 见 `docs/design/chat-mirror/README.md`。
  "docs/design/chat-sim/",
  "docs/design/chat-panel-diagrams/",
  "docs/design/chat-mirror/",
  "test-results/",
  "vendor/",
];

const residualAllowedPathPatterns: RegExp[] = [
  // Vendored upstream Zara template runtimes — one design template per template,
  // name prefix `html-ppt-zhangzara-` (zarazhangrui/beautiful-html-templates).
  // Only the vendored deck-stage runtime asset is allowlisted; any other
  // JavaScript under these design-template directories must still be converted
  // to TypeScript or explicitly listed in `residualAllowedExactPaths`.
  /^design-templates\/html-ppt-zhangzara-[^/]+\/assets\/deck-stage\.js$/,
  // Bundled example/skill plugins copy the upstream skill's `assets/`
  // and `references/` directories verbatim so the daemon's preview
  // surface can render the baked HTML without staging detours. Those
  // assets are vendored runtime, never project-owned code, and must
  // not be retypecasted to TypeScript.
  /^plugins\/_official\/examples\/[^/]+\/(assets|references)\/.+$/,
];

function isResidualAllowedPath(repositoryPath: string): boolean {
  if (residualAllowedExactPaths.has(repositoryPath)) return true;
  if (residualAllowedPathPrefixes.some((prefix) => repositoryPath.startsWith(prefix))) return true;
  return residualAllowedPathPatterns.some((pattern) => pattern.test(repositoryPath));
}

function isResidualSkippedDirectoryName(directoryName: string): boolean {
  return (
    residualSkippedDirectories.has(directoryName) || directoryName === ".next" || directoryName.startsWith(".next-")
  );
}

async function collectResidualJavaScript(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const residualFiles: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    const repositoryPath = toRepositoryPath(fullPath);

    if (entry.isDirectory()) {
      if (isResidualSkippedDirectoryName(entry.name) || isResidualAllowedPath(`${repositoryPath}/`)) {
        continue;
      }

      residualFiles.push(...(await collectResidualJavaScript(fullPath)));
      continue;
    }

    if (!entry.isFile() || !residualExtensions.has(path.extname(entry.name))) {
      continue;
    }

    if (isResidualAllowedPath(repositoryPath)) {
      continue;
    }

    residualFiles.push(repositoryPath);
  }

  return residualFiles;
}

async function checkResidualJavaScript(): Promise<boolean> {
  const residualFiles = await collectResidualJavaScript(repoRoot);

  if (residualFiles.length > 0) {
    console.error("Residual project-owned JavaScript files found:");
    for (const filePath of residualFiles) {
      console.error(`- ${filePath}`);
    }
    console.error("Convert these files to TypeScript or add a documented generated/vendor/output allowlist entry.");
    return false;
  }

  console.log("Residual JavaScript check passed: project-owned code is TypeScript-only.");
  return true;
}

export async function checkRootPackageManagerLockfiles(root: string = repoRoot): Promise<boolean> {
  const entries = await readdir(root);
  if (entries.includes("bun.lock")) {
    console.error("Unexpected root bun.lock found.");
    console.error("pnpm-lock.yaml is the repository's only dependency lockfile; remove bun.lock.");
    return false;
  }

  console.log("Root package-manager lockfile check passed: no bun.lock found.");
  return true;
}

const sourcePackageManifestRootPaths = ["package.json", "e2e/package.json"];
const sourcePackageManifestScopedDirectories = ["apps", "packages", "tools"];
const packageDependencySections = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];
const packageManagerOverridePaths = ["pnpm.overrides", "overrides", "resolutions"];
const exactVersionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const exactNpmAliasPattern = /^npm:(?:@[^/]+\/)?[^@]+@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

type DependencySpecViolation = {
  filePath: string;
  fieldPath: string;
  name: string;
  spec: unknown;
  reason: string;
};

type DependencySpecStats = {
  exact: number;
  externalHostPeer: number;
  manifests: number;
  total: number;
  workspace: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAllowedDependencySpec(spec: string): boolean {
  return spec === "workspace:*" || exactVersionPattern.test(spec) || exactNpmAliasPattern.test(spec);
}

// Manifests published for an EXTERNAL host to load as a plugin, where
// `peerDependencies` describes packages the host supplies rather than
// anything this repository installs or can pin.
//
// Exact specs are right everywhere else: they keep our own installs
// reproducible. A peer range aimed at a third-party host is the opposite
// case — the host's version is chosen by the user, so an exact peer means
// any host upgrade leaves the peer unsatisfiable and the plugin refuses to
// install at all. `@open-design/dsh-runtime` hit exactly that: pinned to a
// single DeepSeek Harness release candidate, it became uninstallable the
// moment the upstream shipped the next one.
//
// This exemption covers `peerDependencies` only. `dependencies` and
// `devDependencies` in these manifests are still installed by us and still
// have to be exact.
const externalHostPluginManifests = new Set(["packages/dsh-runtime/package.json"]);

function isExternalHostPeerSpec(filePath: string, fieldPath: string): boolean {
  return (
    externalHostPluginManifests.has(filePath) &&
    fieldPath.split(".")[0] === "peerDependencies"
  );
}

function dependencySpecReason(spec: string): string {
  if (spec.startsWith("workspace:") && spec !== "workspace:*") {
    return "workspace dependencies must use exactly workspace:*";
  }

  return "dependency specs must be exact versions like 1.2.3 or workspace:*";
}

function dependencySpecFieldValue(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

async function collectScopedPackageManifestPaths(scopeDirectory: string): Promise<string[]> {
  const scopeRoot = path.join(repoRoot, scopeDirectory);
  const entries = await readdir(scopeRoot, { withFileTypes: true });
  const manifestPaths: string[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const packageDirectory = path.join(scopeRoot, entry.name);
    const packageEntries = await readdir(packageDirectory, { withFileTypes: true });
    if (packageEntries.some((packageEntry) => packageEntry.isFile() && packageEntry.name === "package.json")) {
      manifestPaths.push(`${scopeDirectory}/${entry.name}/package.json`);
    }
  }

  return manifestPaths;
}

async function collectSourcePackageManifestPaths(): Promise<string[]> {
  const scopedManifestPaths = (
    await Promise.all(sourcePackageManifestScopedDirectories.map((scope) => collectScopedPackageManifestPaths(scope)))
  ).flat();

  return [...sourcePackageManifestRootPaths, ...scopedManifestPaths].sort();
}

function getPackageJsonField(packageJson: Record<string, unknown>, fieldPath: string): unknown {
  let current: unknown = packageJson;
  for (const part of fieldPath.split(".")) {
    if (!isRecord(current)) return undefined;
    current = current[part];
  }
  return current;
}

function checkDependencySpecRecord(
  record: Record<string, unknown>,
  filePath: string,
  fieldPath: string,
  violations: DependencySpecViolation[],
  stats: DependencySpecStats,
): void {
  for (const [name, spec] of Object.entries(record).sort(([left], [right]) => left.localeCompare(right))) {
    if (isRecord(spec)) {
      checkDependencySpecRecord(spec, filePath, `${fieldPath}.${name}`, violations, stats);
      continue;
    }

    stats.total += 1;
    if (typeof spec !== "string") {
      violations.push({
        filePath,
        fieldPath,
        name,
        spec,
        reason: "dependency specs must be strings",
      });
      continue;
    }

    if (spec === "workspace:*") {
      stats.workspace += 1;
      continue;
    }

    if (isAllowedDependencySpec(spec)) {
      stats.exact += 1;
      continue;
    }

    if (isExternalHostPeerSpec(filePath, fieldPath)) {
      stats.externalHostPeer += 1;
      continue;
    }

    violations.push({
      filePath,
      fieldPath,
      name,
      spec,
      reason: dependencySpecReason(spec),
    });
  }
}

async function checkPackageDependencySpecs(): Promise<boolean> {
  const manifestPaths = await collectSourcePackageManifestPaths();
  const violations: DependencySpecViolation[] = [];
  const stats: DependencySpecStats = {
    exact: 0,
    externalHostPeer: 0,
    manifests: manifestPaths.length,
    total: 0,
    workspace: 0,
  };

  for (const manifestPath of manifestPaths) {
    const packageJson = JSON.parse(await readFile(path.join(repoRoot, manifestPath), "utf8")) as Record<string, unknown>;

    for (const section of packageDependencySections) {
      const value = packageJson[section];
      if (value === undefined) continue;
      if (!isRecord(value)) {
        violations.push({
          filePath: manifestPath,
          fieldPath: section,
          name: section,
          spec: value,
          reason: "dependency sections must be objects",
        });
        continue;
      }

      checkDependencySpecRecord(value, manifestPath, section, violations, stats);
    }

    for (const overridePath of packageManagerOverridePaths) {
      const value = getPackageJsonField(packageJson, overridePath);
      if (value === undefined) continue;
      if (!isRecord(value)) {
        violations.push({
          filePath: manifestPath,
          fieldPath: overridePath,
          name: overridePath,
          spec: value,
          reason: "package-manager override sections must be objects",
        });
        continue;
      }

      checkDependencySpecRecord(value, manifestPath, overridePath, violations, stats);
    }
  }

  if (violations.length > 0) {
    console.error("Package dependency spec violations found:");
    for (const violation of violations) {
      console.error(
        `- ${violation.filePath} ${violation.fieldPath}.${violation.name}=${dependencySpecFieldValue(violation.spec)} -> ${violation.reason}`,
      );
    }
    return false;
  }

  console.log(
    `Package dependency spec check passed: ${stats.manifests} package.json files, ${stats.exact} exact specs, ${stats.workspace} workspace:* specs, ${stats.externalHostPeer} external-host peer ranges.`,
  );
  return true;
}

const testLayoutScopedDirectories = ["apps", "packages", "tools"];
const testLayoutSkippedDirectories = new Set([".next", ".od-data", "dist", "node_modules", "out", "reports", "test-results"]);

function isTestFile(fileName: string): boolean {
  return /\.test\.tsx?$/.test(fileName);
}

function expectedTestPath(repositoryPath: string): string {
  const [scope, project, ...relativeParts] = repositoryPath.split("/");
  if (!testLayoutScopedDirectories.includes(scope ?? "") || project == null || relativeParts.length === 0) {
    return repositoryPath;
  }

  const normalizedRelativeParts = relativeParts[0] === "src" ? relativeParts.slice(1) : relativeParts;
  return [scope, project, "tests", ...normalizedRelativeParts].join("/");
}

function isAllowedScopedTestPath(repositoryPath: string): boolean {
  const [scope, project, directory] = repositoryPath.split("/");
  return testLayoutScopedDirectories.includes(scope ?? "") && project != null && directory === "tests";
}

async function collectTestLayoutViolations(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const violations: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      if (testLayoutSkippedDirectories.has(entry.name)) {
        continue;
      }

      violations.push(...(await collectTestLayoutViolations(fullPath)));
      continue;
    }

    if (!entry.isFile() || !isTestFile(entry.name)) {
      continue;
    }

    const repositoryPath = toRepositoryPath(fullPath);
    if (!isAllowedScopedTestPath(repositoryPath)) {
      violations.push(repositoryPath);
    }
  }

  return violations;
}

async function checkScriptsTestFree(): Promise<boolean> {
  const scriptsFiles = await collectRepositoryFiles(path.join(repoRoot, "scripts"), testLayoutSkippedDirectories);
  const violations = scriptsFiles.filter(isScriptTestFile);

  if (violations.length > 0) {
    console.error(
      "Root scripts/ is test-free: move behavior-contract coverage to e2e/tests/scripts/ (see e2e/AGENTS.md):",
    );
    for (const violation of violations) {
      console.error(`- ${violation}`);
    }
    return false;
  }

  console.log("Scripts test-free check passed: no test files under root scripts/.");
  return true;
}

export function isScriptTestFile(repositoryPath: string): boolean {
  return /\.test\.[^/]+$/.test(repositoryPath);
}

async function checkTestLayout(): Promise<boolean> {
  const violations = (
    await Promise.all(
      testLayoutScopedDirectories.map((directory) => collectTestLayoutViolations(path.join(repoRoot, directory))),
    )
  ).flat();

  if (violations.length > 0) {
    console.error("Test files under apps/, packages/, and tools/ must live in tests/ sibling to src/:");
    for (const violation of violations) {
      console.error(`- ${violation} -> ${expectedTestPath(violation)}`);
    }
    return false;
  }

  console.log("Test layout check passed: apps/packages/tools tests live in sibling tests directories.");
  return true;
}

const e2ePackageJsonPath = path.join(repoRoot, "e2e", "package.json");
const e2eSkippedDirectories = new Set([".od-data", "node_modules", "reports", "test-results"]);
const e2eAllowedScripts = [
  "test",
  "test:p0",
  "test:p0p1",
  "test:p1",
  "test:p2",
  "test:ui",
  "test:ui:critical",
  "test:ui:extended",
  "test:ui:p0",
  "test:ui:p0p1",
  "test:ui:p1",
  "test:ui:p2",
  "typecheck",
];

async function collectRepositoryFiles(directory: string, skippedDirectoryNames = new Set<string>()): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (skippedDirectoryNames.has(entry.name)) continue;
      files.push(...(await collectRepositoryFiles(fullPath, skippedDirectoryNames)));
      continue;
    }
    if (entry.isFile()) files.push(toRepositoryPath(fullPath));
  }

  return files;
}

const productNeutralitySkippedDirectories = new Set([
  ".git",
  ".od",
  ".tmp",
  "dist",
  "node_modules",
  "out",
  "test-results",
]);
// Public contracts, help/prompt strings, docs, and shipped content should
// describe the integration role, not name a private deployment. The default
// check blocks named "orchestrator such as ..." examples; private forks can
// add stricter local terms through OD_PRODUCT_NEUTRALITY_FORBIDDEN_TERMS.
const productNeutralityCheckedPathPrefixes = [
  "apps/daemon/src/",
  "apps/web/app/",
  "apps/web/src/",
  "craft/",
  "design-systems/",
  "design-templates/",
  "docs/",
  "packages/contracts/src/",
  "skills/",
];
const productNeutralityTextExtensions = new Set([".md", ".mdx", ".ts", ".tsx"]);
const productNeutralityDocFilePattern =
  /(?:^|\/)(?:AGENTS|CLAUDE|CONTRIBUTING(?:\.[^.]+)?|QUICKSTART|README(?:\.[^.]+)?)\.md$/;
const namedOrchestratorExamplePattern =
  /\borchestrator\s+(?:such as|like|for example,?)\s+[`"']?[A-Z][A-Za-z0-9_-]+/gi;

type ProductNeutralityViolation = {
  filePath: string;
  lineNumber: number;
  reason: string;
};

export function isProductNeutralityCheckedPath(repositoryPath: string): boolean {
  return (
    productNeutralityCheckedPathPrefixes.some((prefix) => repositoryPath.startsWith(prefix)) ||
    productNeutralityDocFilePattern.test(repositoryPath)
  );
}

function isProductNeutralityTextFile(repositoryPath: string): boolean {
  return productNeutralityTextExtensions.has(path.extname(repositoryPath));
}

function productNeutralityForbiddenTerms(): string[] {
  return String(process.env.OD_PRODUCT_NEUTRALITY_FORBIDDEN_TERMS ?? "")
    .split(",")
    .map((term) => term.trim())
    .filter((term) => term.length > 0);
}

export function collectProductNeutralityViolationsFromSource(
  repositoryPath: string,
  source: string,
  forbiddenTerms = productNeutralityForbiddenTerms(),
): ProductNeutralityViolation[] {
  if (!isProductNeutralityCheckedPath(repositoryPath) || !isProductNeutralityTextFile(repositoryPath)) {
    return [];
  }

  const lowerSource = source.toLowerCase();
  const violations: ProductNeutralityViolation[] = [];

  for (const match of source.matchAll(namedOrchestratorExamplePattern)) {
    violations.push({
      filePath: repositoryPath,
      lineNumber: lineNumberForIndex(source, match.index ?? 0),
      reason: "use generic \"external orchestrator\" phrasing instead of named orchestrator examples",
    });
  }

  for (const term of forbiddenTerms) {
    const lowerTerm = term.toLowerCase();
    let index = lowerSource.indexOf(lowerTerm);

    while (index !== -1) {
      violations.push({
        filePath: repositoryPath,
        lineNumber: lineNumberForIndex(source, index),
        reason: "use generic \"external orchestrator\" phrasing instead of private deployment names",
      });
      index = lowerSource.indexOf(lowerTerm, index + lowerTerm.length);
    }
  }

  return violations;
}

async function checkProductNeutrality(): Promise<boolean> {
  const violations: ProductNeutralityViolation[] = [];

  for (const repositoryPath of await collectRepositoryFiles(repoRoot, productNeutralitySkippedDirectories)) {
    if (!isProductNeutralityCheckedPath(repositoryPath) || !isProductNeutralityTextFile(repositoryPath)) {
      continue;
    }
    const source = await readFile(path.join(repoRoot, repositoryPath), "utf8");
    violations.push(...collectProductNeutralityViolationsFromSource(repositoryPath, source));
  }

  if (violations.length > 0) {
    console.error("Product-neutrality violations found:");
    for (const violation of violations) {
      console.error(`${violation.filePath}:${violation.lineNumber} -> ${violation.reason}`);
    }
    return false;
  }

  console.log("Product-neutrality check passed: public docs, contracts, and prompts use generic orchestrator naming.");
  return true;
}

async function checkE2eLayout(): Promise<boolean> {
  const violations: string[] = [];
  const packageJson = JSON.parse(await readFile(e2ePackageJsonPath, "utf8")) as {
    scripts?: Record<string, unknown>;
  };
  const scriptNames = Object.keys(packageJson.scripts ?? {}).sort();
  if (scriptNames.join("\0") !== e2eAllowedScripts.join("\0")) {
    violations.push(
      `e2e/package.json scripts must be exactly ${e2eAllowedScripts.join(", ")} (found: ${scriptNames.join(", ")})`,
    );
  }

  const e2eRoot = path.join(repoRoot, "e2e");
  for (const repositoryPath of await collectRepositoryFiles(e2eRoot, e2eSkippedDirectories)) {
    if (
      repositoryPath === "e2e/package.json" ||
      repositoryPath === "e2e/tsconfig.json" ||
      repositoryPath === "e2e/vitest.config.ts" ||
      repositoryPath === "e2e/playwright.config.ts" ||
      repositoryPath === "e2e/playwright.visual.config.ts" ||
      repositoryPath === "e2e/AGENTS.md"
    ) {
      continue;
    }

    if (repositoryPath.startsWith("e2e/specs/")) {
      if (!/\.spec\.ts$/.test(repositoryPath)) {
        violations.push(`${repositoryPath} -> e2e specs must be *.spec.ts`);
      }
      continue;
    }

    if (repositoryPath.startsWith("e2e/tests/")) {
      if (!/\.test\.ts$/.test(repositoryPath)) {
        violations.push(`${repositoryPath} -> e2e tests must be *.test.ts`);
      }
      continue;
    }

    if (repositoryPath.startsWith("e2e/ui/")) {
      const relativePath = repositoryPath.slice("e2e/ui/".length);
      if (relativePath.includes("/") || !/\.test\.ts$/.test(repositoryPath)) {
        violations.push(`${repositoryPath} -> e2e UI files must be flat Playwright *.test.ts files under ui/`);
      }
      continue;
    }

    if (repositoryPath.startsWith("e2e/resources/")) {
      const relativePath = repositoryPath.slice("e2e/resources/".length);
      if (relativePath.includes("/") || !/\.ts$/.test(repositoryPath)) {
        violations.push(`${repositoryPath} -> e2e resources must be flat TypeScript files under resources/`);
      }
      continue;
    }

    if (repositoryPath.startsWith("e2e/lib/")) {
      if (!/\.ts$/.test(repositoryPath)) {
        violations.push(`${repositoryPath} -> e2e lib files must be TypeScript`);
      }
      continue;
    }

    if (repositoryPath.startsWith("e2e/scripts/")) {
      if (!allowedE2eScripts.has(repositoryPath)) {
        violations.push(`${repositoryPath} -> e2e scripts must be an approved package-owned entrypoint`);
      }
      continue;
    }

    violations.push(`${repositoryPath} -> e2e source files must live in specs/, tests/, ui/, resources/, lib/, or approved scripts`);
  }

  if (violations.length > 0) {
    console.error("E2E package layout violations found:");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }

  console.log("E2E layout check passed: Vitest, Playwright UI, resources, lib, and scripts stay in their lanes.");
  return true;
}

const webTestSkippedDirectories = new Set([".od-data", "reports", "test-results"]);

async function checkWebTestLayout(): Promise<boolean> {
  const violations: string[] = [];
  const webTestsRoot = path.join(repoRoot, "apps", "web", "tests");

  for (const repositoryPath of await collectRepositoryFiles(webTestsRoot, webTestSkippedDirectories)) {
    if (repositoryPath.startsWith("apps/web/tests/vitest/") || repositoryPath.startsWith("apps/web/tests/playwright/")) {
      violations.push(`${repositoryPath} -> web tests should stay lightweight under apps/web/tests/ without vitest/playwright nesting`);
      continue;
    }

    if (/\.(spec|test)\.tsx?$/.test(repositoryPath) && !/\.test\.tsx?$/.test(repositoryPath)) {
      violations.push(`${repositoryPath} -> web Vitest test files must be *.test.ts or *.test.tsx`);
    }
  }

  if (violations.length > 0) {
    console.error("Web test layout violations found:");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }

  console.log("Web test layout check passed: web tests stay lightweight and Vitest-only.");
  return true;
}

const webImportIsolationSourcePrefixes = ["apps/web/app/", "apps/web/src/"];
const webImportIsolationExtensions = new Set([".ts", ".tsx"]);
const webImportIsolationSkippedDirectories = new Set([
  ".next",
  "dist",
  "node_modules",
  "out",
  "reports",
  "test-results",
]);
const webImportIsolationForbiddenPackages = [
  "@open-design/platform",
  "@open-design/sidecar",
  "@open-design/sidecar-proto",
];
const webImportIsolationForbiddenDaemonRoots = [
  "apps/daemon/src",
  "apps/daemon/tests",
];
const webImportIsolationForbiddenPackageRoots = [
  "packages/platform",
  "packages/sidecar",
  "packages/sidecar-proto",
];

type WebImportIsolationViolation = {
  filePath: string;
  lineNumber: number;
  specifier: string;
  reason: string;
};

type SourceImportSpecifier = {
  lineNumber: number;
  specifier: string;
};

export function isWebImportIsolationSourcePath(repositoryPath: string): boolean {
  return (
    webImportIsolationSourcePrefixes.some((prefix) => repositoryPath.startsWith(prefix)) &&
    webImportIsolationExtensions.has(path.extname(repositoryPath))
  );
}

function pushStringSpecifier(
  imports: SourceImportSpecifier[],
  sourceFile: ts.SourceFile,
  node: ts.Node | undefined,
): void {
  if (!node) return;
  if (!ts.isStringLiteral(node) && !ts.isNoSubstitutionTemplateLiteral(node)) return;

  imports.push({
    lineNumber: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
    specifier: node.text,
  });
}

function collectImportSpecifiersFromSource(repositoryPath: string, source: string): SourceImportSpecifier[] {
  const sourceFile = ts.createSourceFile(
    repositoryPath,
    source,
    ts.ScriptTarget.Latest,
    true,
    repositoryPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const imports: SourceImportSpecifier[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      pushStringSpecifier(imports, sourceFile, node.moduleSpecifier);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      pushStringSpecifier(imports, sourceFile, node.argument.literal);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      pushStringSpecifier(imports, sourceFile, node.arguments[0]);
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return imports;
}

function isPackageOrSubpath(specifier: string, packageName: string): boolean {
  return specifier === packageName || specifier.startsWith(`${packageName}/`);
}

function isPathOrDescendant(repositoryPath: string, root: string): boolean {
  return repositoryPath === root || repositoryPath.startsWith(`${root}/`);
}

function resolveWebImportRepositoryPath(fromRepositoryPath: string, specifier: string): string | null {
  const pathOnly = specifier.split(/[?#]/, 1)[0];
  if (!pathOnly) return null;

  if (pathOnly.startsWith("@/")) {
    return path.posix.normalize(path.posix.join("apps/web", pathOnly.slice("@/".length)));
  }

  if (!pathOnly.startsWith(".")) return null;
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromRepositoryPath), pathOnly));
}

function webImportIsolationViolationReason(fromRepositoryPath: string, specifier: string): string | null {
  if (webImportIsolationForbiddenPackages.some((packageName) => isPackageOrSubpath(specifier, packageName))) {
    return "apps/web must not import sidecar or platform control-plane packages directly";
  }

  const resolvedPath = resolveWebImportRepositoryPath(fromRepositoryPath, specifier);
  if (!resolvedPath) return null;

  if (webImportIsolationForbiddenDaemonRoots.some((root) => isPathOrDescendant(resolvedPath, root))) {
    return "apps/web must use daemon HTTP APIs or @open-design/contracts instead of daemon private source";
  }

  if (webImportIsolationForbiddenPackageRoots.some((root) => isPathOrDescendant(resolvedPath, root))) {
    return "apps/web must not import sidecar or platform control-plane source directly";
  }

  return null;
}

export function collectWebImportIsolationViolationsFromSource(
  repositoryPath: string,
  source: string,
): WebImportIsolationViolation[] {
  if (!isWebImportIsolationSourcePath(repositoryPath)) return [];

  return collectImportSpecifiersFromSource(repositoryPath, source).flatMap((sourceImport) => {
    const reason = webImportIsolationViolationReason(repositoryPath, sourceImport.specifier);
    if (!reason) return [];
    return [{
      filePath: repositoryPath,
      lineNumber: sourceImport.lineNumber,
      specifier: sourceImport.specifier,
      reason,
    }];
  });
}

async function checkWebImportIsolation(): Promise<boolean> {
  const violations: WebImportIsolationViolation[] = [];

  for (const repositoryPrefix of webImportIsolationSourcePrefixes) {
    const repositoryDirectory = repositoryPrefix.replace(/\/$/, "");
    if (!(await repositoryDirectoryExists(repositoryDirectory))) continue;

    for (const repositoryPath of await collectRepositoryFiles(
      path.join(repoRoot, repositoryDirectory),
      webImportIsolationSkippedDirectories,
    )) {
      if (!isWebImportIsolationSourcePath(repositoryPath)) continue;
      const source = await readFile(path.join(repoRoot, repositoryPath), "utf8");
      violations.push(...collectWebImportIsolationViolationsFromSource(repositoryPath, source));
    }
  }

  if (violations.length > 0) {
    console.error("Web import isolation violations found:");
    for (const violation of violations) {
      console.error(`- ${violation.filePath}:${violation.lineNumber} \`${violation.specifier}\` -> ${violation.reason}`);
    }
    return false;
  }

  console.log("Web import isolation check passed: web runtime imports stay behind contracts and daemon HTTP APIs.");
  return true;
}

const toolsRootAllowlist = new Map<string, "directory" | "file">([
  // Keep top-level tools intentionally small. `tools/launcher` was an incoming
  // Windows shim experiment from PR #683 and is not an active repo boundary.
  ["AGENTS.md", "file"],
  ["dev", "directory"],
  ["od-hub", "directory"],
]);

async function checkToolsLayout(): Promise<boolean> {
  const toolsRoot = path.join(repoRoot, "tools");
  const entries = await readdir(toolsRoot, { withFileTypes: true });
  const seen = new Set<string>();
  const violations: string[] = [];

  for (const entry of entries) {
    const expected = toolsRootAllowlist.get(entry.name);
    const repositoryPath = `tools/${entry.name}${entry.isDirectory() ? "/" : ""}`;

    if (expected == null) {
      violations.push(`${repositoryPath} -> tools/ top-level entries are allowlisted; expected only AGENTS.md, dev/, and od-hub/`);
      continue;
    }

    seen.add(entry.name);
    if (expected === "directory" && !entry.isDirectory()) {
      violations.push(`${repositoryPath} -> expected tools/${entry.name}/ to be a directory`);
    }
    if (expected === "file" && !entry.isFile()) {
      violations.push(`${repositoryPath} -> expected tools/${entry.name} to be a file`);
    }
  }

  for (const [entryName, expected] of toolsRootAllowlist) {
    if (!seen.has(entryName)) {
      violations.push(`tools/${entryName}${expected === "directory" ? "/" : ""} -> required tools boundary is missing`);
    }
  }

  if (violations.length > 0) {
    console.error("Tools layout violations found:");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }

  console.log("Tools layout check passed: tools/ top-level entries match the active boundary allowlist.");
  return true;
}

const stylePolicySkippedDirectories = new Set([
  ".next",
  ".od-data",
  "dist",
  "node_modules",
  "out",
  "reports",
  "test-results",
]);

const stylePolicySourcePrefixes = ["apps/web/app/", "apps/web/src/"];
const stylePolicyHardcodedColorEnforcedPrefixes = ["scripts/guard-style-policy-fixtures/"];
const stylePolicyCheckedDirectoryPrefixes = [
  ...new Set([...stylePolicySourcePrefixes, ...stylePolicyHardcodedColorEnforcedPrefixes]),
];
const stylePolicyExtensions = new Set([".css", ".ts", ".tsx"]);
const tailwindDefaultColorNames = [
  "slate",
  "gray",
  "zinc",
  "neutral",
  "stone",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
  "white",
  "black",
].join("|");
const tailwindDefaultPaletteClassPrefixes = [
  "bg",
  "text",
  "border(?:-(?:x|y|s|e|t|r|b|l))?",
  "divide",
  "placeholder",
  "marker",
  "from",
  "via",
  "to",
  "ring(?:-offset)?",
  "outline",
  "decoration",
  "(?:inset-|text-|drop-)?shadow",
  "accent",
  "caret",
  "fill",
  "stroke",
].join("|");
const defaultTailwindPaletteClassPattern = new RegExp(
  `\\b(?:${tailwindDefaultPaletteClassPrefixes})-(?:${tailwindDefaultColorNames})(?:-\\d{2,3})?\\b`,
  "g",
);

const hardcodedColorPattern = new RegExp(
  `#[0-9a-fA-F]{3,8}\\b|rgba?\\([^)]*\\)|hsla?\\([^)]*\\)|(?<quote>['"])\\s*(?<named>${realNamedColors.join("|")}|transparent|currentColor|currentcolor|inherit|initial|unset|revert)\\s*\\k<quote>`,
  "g",
);

type StylePolicyAllowlistEntry = {
  pathPattern: RegExp;
  valuePattern: RegExp;
  reason: string;
};

const hardcodedColorAllowlist: StylePolicyAllowlistEntry[] = [
  {
    pathPattern: /^apps\/web\/src\/index\.css$/,
    valuePattern: /^(?:#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\))$/,
    reason: "global token definitions, shadows, overlays, and retained migration inventory live in the CSS source of truth",
  },
  {
    pathPattern: /^apps\/web\/src\/components\/(?:AgentIcon|PetSettings|SettingsDialog)\.tsx$/,
    valuePattern: /^(?:#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\))$/,
    reason: "brand accents, user accent choices, and legacy token fallbacks are classified as Phase 1 migration inventory",
  },
  {
    pathPattern: /^apps\/web\/src\/components\/(?:SketchEditor|SketchPreview|NewProjectPanel)\.tsx$/,
    valuePattern: /^(?:#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)|['\"](?:none|currentColor|currentcolor|transparent)['\"])$/,
    reason: "sketch/canvas data and SVG illustrations keep narrow hardcoded color exceptions until their migration slice",
  },
  {
    pathPattern: /^apps\/web\/src\/components\/(?:FileViewer|ManualEditPanel)\.tsx$/,
    valuePattern: /^(?:#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\))$/,
    reason: "user-authored file, inspect, and editable style colors are handled by the file/viewer migration slice",
  },
  {
    pathPattern: /^apps\/web\/src\/components\/(?:MemorySection|MemoryModelInline|MemoryToast)\.tsx$/,
    valuePattern: /^(?:#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\))$/,
    reason: "memory UI legacy color fallbacks are classified as Phase 1 migration inventory",
  },
  {
    pathPattern: /^apps\/web\/tests\//,
    valuePattern: /.*/,
    reason: "tests and fixtures may assert rejected colors explicitly",
  },
];

type StylePolicyViolation = {
  filePath: string;
  lineNumber: number;
  match: string;
  reason: string;
};

function lineNumberForIndex(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

function isStylePolicySource(repositoryPath: string): boolean {
  return stylePolicySourcePrefixes.some((prefix) => repositoryPath.startsWith(prefix));
}

function isHardcodedColorEnforcedPath(repositoryPath: string): boolean {
  return stylePolicyHardcodedColorEnforcedPrefixes.some((prefix) => repositoryPath.startsWith(prefix));
}

function isHardcodedColorAllowlisted(repositoryPath: string, match: string): boolean {
  const normalizedMatch = match.trim();
  const unquotedMatch = normalizedMatch.replace(/^['"]|['"]$/g, "");
  if (cssWideAndSpecialColorKeywords.has(unquotedMatch.toLowerCase())) return true;

  return hardcodedColorAllowlist.some(
    (entry) => entry.pathPattern.test(repositoryPath) && entry.valuePattern.test(normalizedMatch),
  );
}

function addStylePolicyViolation(
  violations: StylePolicyViolation[],
  repositoryPath: string,
  source: string,
  index: number,
  match: string,
  reason: string,
): void {
  violations.push({
    filePath: repositoryPath,
    lineNumber: lineNumberForIndex(source, index),
    match,
    reason,
  });
}

function collectStylePolicyViolationsFromSource(repositoryPath: string, source: string): StylePolicyViolation[] {
  const violations: StylePolicyViolation[] = [];

  if (isStylePolicySource(repositoryPath)) {
    for (const match of source.matchAll(defaultTailwindPaletteClassPattern)) {
      violations.push({
        filePath: repositoryPath,
        lineNumber: lineNumberForIndex(source, match.index ?? 0),
        match: match[0],
        reason: "default Tailwind palette classes must use OpenDesign token utilities instead",
      });
    }
  }

  if (isStylePolicySource(repositoryPath) || isHardcodedColorEnforcedPath(repositoryPath)) {
    if (repositoryPath.endsWith(".css") && isHardcodedColorEnforcedPath(repositoryPath)) {
      for (const match of collectCssHardcodedColorMatches(source)) {
        const value = match.value;
        if (value === undefined || isHardcodedColorAllowlisted(repositoryPath, value)) continue;

        addStylePolicyViolation(
          violations,
          repositoryPath,
          source,
          match.index,
          value,
          "unregistered hardcoded UI colors must use OpenDesign tokens or an explicit allowlist entry",
        );
      }
    } else {
      for (const match of source.matchAll(hardcodedColorPattern)) {
        const value = match[0];
        if (isHardcodedColorAllowlisted(repositoryPath, value)) continue;
        if (!isHardcodedColorEnforcedPath(repositoryPath)) continue;

        addStylePolicyViolation(
          violations,
          repositoryPath,
          source,
          match.index ?? 0,
          value,
          "unregistered hardcoded UI colors must use OpenDesign tokens or an explicit allowlist entry",
        );
      }
    }
  }

  return violations;
}

async function collectStylePolicyViolations(directory: string): Promise<StylePolicyViolation[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const violations: StylePolicyViolation[] = [];

  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (stylePolicySkippedDirectories.has(entry.name)) continue;
      violations.push(...(await collectStylePolicyViolations(fullPath)));
      continue;
    }

    if (!entry.isFile() || !stylePolicyExtensions.has(path.extname(entry.name))) continue;

    const repositoryPath = toRepositoryPath(fullPath);
    if (!isStylePolicySource(repositoryPath) && !isHardcodedColorEnforcedPath(repositoryPath)) continue;

    violations.push(...collectStylePolicyViolationsFromSource(repositoryPath, await readFile(fullPath, "utf8")));
  }

  return violations;
}

async function repositoryDirectoryExists(repositoryPath: string): Promise<boolean> {
  const parentPath = path.join(repoRoot, path.dirname(repositoryPath));
  const directoryName = path.basename(repositoryPath);
  const entries = await readdir(parentPath, { withFileTypes: true });

  return entries.some((entry) => entry.name === directoryName && entry.isDirectory());
}

async function collectStylePolicyViolationsFromCheckedPaths(): Promise<StylePolicyViolation[]> {
  const violations: StylePolicyViolation[] = [];

  for (const repositoryPrefix of stylePolicyCheckedDirectoryPrefixes) {
    const repositoryDirectory = repositoryPrefix.replace(/\/$/, "");
    if (!(await repositoryDirectoryExists(repositoryDirectory))) continue;

    violations.push(...(await collectStylePolicyViolations(path.join(repoRoot, repositoryDirectory))));
  }

  return violations;
}

async function checkStylePolicy(): Promise<boolean> {
  const violations = await collectStylePolicyViolationsFromCheckedPaths();

  if (violations.length > 0) {
    console.error("Style policy violations found:");
    for (const violation of violations) {
      console.error(`- ${violation.filePath}:${violation.lineNumber} \`${violation.match}\` -> ${violation.reason}`);
    }
    console.error("Use OpenDesign token utilities/CSS variables or add a narrow allowlist entry with a reason.");
    return false;
  }

  console.log("Style policy check passed: Tailwind palette classes and enforced hardcoded UI colors stay token-first.");
  return true;
}

// ---------------------------------------------------------------------------
// HTML structural boundary lookups
//
// Preview and export splice bridges into an artifact's own bytes, so they need
// the offset of a real `<head>` / `</body>` / `<base>` / `<title>`. Finding one
// with a plain text match is what broke nexu-io/open-design#7410: those tags
// are also ordinary content, and any prototype that builds an HTML document
// string writes them into a script or an attribute. The injected markup then
// lands inside the author's string and silently truncates their page.
//
// That defect reappeared in six separate files because each one hand-rolled its
// own lookup. `@open-design/contracts/runtime/html-injection-points` is now the
// single implementation, and this check is what keeps the next one from being
// written: a grep-driven sweep already missed an entire app once.
// ---------------------------------------------------------------------------

const htmlBoundaryOwnerPath = "packages/contracts/src/runtime/html-injection-points.ts";
const htmlBoundarySkippedDirectories = new Set([".git", ".od", ".tmp", "dist", "node_modules", "out", "test-results"]);
const htmlBoundaryCheckedPathPrefixes = [
  "apps/daemon/src/",
  "apps/web/src/",
  "packages/",
  "tools/",
];
const htmlBoundarySourceExtensions = new Set([".ts", ".tsx", ".mjs", ".cjs", ".js"]);
/**
 * A boundary tag reached by pattern-matching the raw text. These are always
 * wrong: the match lands wherever the tag first appears, content or not.
 */
const htmlBoundaryPatternOpPattern = new RegExp(
  [
    // `html.replace(/<\/body>/i, …)` — operation first, literal second. The
    // escaped slash matters: a close-tag regex is always written `<\/body`,
    // and that backslash is what an earlier version of this check missed,
    // leaving the exact shape of #7410 invisible to it.
    String.raw`(?:replace|replaceAll|split|search|exec|match|test)\s*\(\s*(?:\/|['"\`])\s*<\s*\\?\/?\s*(?:body|head|html|base|title)\b`,
    // `/<\/body>/i.test(html)` — literal first, operation second.
    String.raw`(?:\/|['"\`])\s*<\s*\\?\/?\s*(?:body|head|html|base|title)\b[^/\n]*\/[gimsuy]*\s*\.\s*(?:test|exec)`,
  ].join("|"),
  "i",
);
/**
 * A boundary tag reached by a plain index scan. Legitimate as a *continuation*
 * — once the shared locator has found an element's start, walking forward to
 * its close tag is correct — so this only fires in files that never import the
 * locator at all.
 */
const htmlBoundaryIndexOpPattern =
  /(?:indexOf|lastIndexOf)\s*\(\s*['"`]\s*<\s*\/?\s*(?:body|head|html|base|title)\b/i;
const htmlBoundaryLocatorImport = "runtime/html-injection-points";
/**
 * An anchored pattern asks "does this text start/end with the tag", which is a
 * shape assertion on a buffer, not a search for a boundary inside a document.
 * It cannot find the wrong one, because the anchor pins the position.
 */
const htmlBoundaryAnchoredPattern = /\/\^|\$\s*\/[gimsuy]*/;

async function checkHtmlBoundaryLookups(): Promise<boolean> {
  const files = await collectRepositoryFiles(repoRoot, htmlBoundarySkippedDirectories);
  const violations: { filePath: string; lineNumber: number; line: string }[] = [];

  for (const filePath of files) {
    if (filePath === htmlBoundaryOwnerPath) continue;
    if (!htmlBoundaryCheckedPathPrefixes.some((prefix) => filePath.startsWith(prefix))) continue;
    if (!htmlBoundarySourceExtensions.has(path.extname(filePath))) continue;
    // Tests are where these shapes get *asserted against*, so they may say them.
    if (isTestFile(path.basename(filePath)) || filePath.includes("/tests/")) continue;

    const contents = await readFile(path.join(repoRoot, filePath), "utf8");
    const usesLocator = contents.includes(htmlBoundaryLocatorImport);
    contents.split("\n").forEach((line, index) => {
      const offending =
        !htmlBoundaryAnchoredPattern.test(line) &&
        (htmlBoundaryPatternOpPattern.test(line) || (!usesLocator && htmlBoundaryIndexOpPattern.test(line)));
      if (offending) {
        violations.push({ filePath, lineNumber: index + 1, line: line.trim().slice(0, 120) });
      }
    });
  }

  if (violations.length > 0) {
    console.error("HTML structural boundary check failed.");
    console.error(
      "These locate a `<head>`/`</body>`/`<base>`/`<title>` by text match. A tag an author",
    );
    console.error(
      "wrote into a script string or an attribute would match first, and the injection would",
    );
    console.error("land inside their content (nexu-io/open-design#7410). Use findRealTagOffset /");
    console.error(`findRealTagEnd from ${htmlBoundaryOwnerPath} instead.`);
    for (const violation of violations) {
      console.error(`- ${violation.filePath}:${violation.lineNumber}: ${violation.line}`);
    }
    return false;
  }

  console.log(`HTML structural boundary check passed: no hand-rolled boundary lookups outside ${htmlBoundaryOwnerPath}.`);
  return true;
}

let crossAppImportsResult: Promise<boolean> | undefined;

function checkCrossAppImportsOnce(): Promise<boolean> {
  crossAppImportsResult ??= Promise.resolve(checkCrossAppImports());
  return crossAppImportsResult;
}


// Only the internal run-creation service may start a physical Run.
//
// The run analytics lifecycle is installed there, once, for every Run. Four
// daemon-internal callers used to reach past it and call the run registry
// directly; each of those Runs reported no `run_created` and no `run_finished`,
// and nothing said so (OPEND-2365). The service's `start` now requires the
// caller to declare its analytics identity, but that only binds callers who go
// through it — this check is what keeps the bypass from coming back.
const RUN_START_BYPASS_ALLOWLIST = new Set([
  "apps/daemon/src/services/internal-run-service.ts",
]);

async function checkRunStartChokePoint(): Promise<boolean> {
  const violations: string[] = [];
  const daemonSource = path.join(repoRoot, "apps", "daemon", "src");
  if (!(await repositoryDirectoryExists("apps/daemon/src"))) return true;

  for (const repositoryPath of await collectRepositoryFiles(daemonSource)) {
    if (!repositoryPath.endsWith(".ts")) continue;
    if (RUN_START_BYPASS_ALLOWLIST.has(repositoryPath)) continue;
    const source = await readFile(path.join(repoRoot, repositoryPath), "utf8");
    source.split("\n").forEach((line, index) => {
      if (!/\.runs\.start\s*\(/.test(line)) return;
      violations.push(`${repositoryPath}:${index + 1} ${line.trim()}`);
    });
  }

  if (violations.length > 0) {
    console.error("Run start choke-point violations found:");
    console.error("Start physical Runs through `internalRunCreation.start(run, analytics, starter, actor)`");
    console.error("so the Run analytics lifecycle is installed. See AGENTS.md -> Starting a physical Run.");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }

  console.log("Run start choke-point check passed: every physical Run starts through the internal run-creation service.");
  return true;
}

// The workspace-context selector has one implementation seam so multi-user
// deployments cannot bypass Native Hub authority with an ad-hoc env read.
const WORKSPACE_CONTEXT_SOURCE_LITERAL_ALLOWLIST = new Set([
  "apps/daemon/src/collab/workspace-context-source.ts",
  "apps/daemon/src/auth/multi-user-preflight.ts",
]);

export function workspaceContextSourceLiteralViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [repositoryPath, source] of sources) {
    if (!repositoryPath.endsWith(".ts")) continue;
    source.split("\n").forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
      if (
        !WORKSPACE_CONTEXT_SOURCE_LITERAL_ALLOWLIST.has(repositoryPath)
        && line.includes("OD_WORKSPACE_CONTEXT_SOURCE")
      ) {
        violations.push(`${repositoryPath}:${index + 1} OD_WORKSPACE_CONTEXT_SOURCE literal — use workspaceContextSourceIsHub()`);
      }
    });
  }
  return violations;
}

// F11c invariant C1 — one seam turns an agent id into credential-bearing env.
//
// `services/run-credentials.ts` is the only module allowed to hand an
// `agentCliEnvForAgent(` result to a child process unstripped. Everywhere else
// the call must be wrapped by `stripCredentialEnv(` ON THE SAME LINE, so a
// reader that only needs `*_BIN` / base URLs cannot quietly become a second
// credential path. Purely syntactic on purpose: no marker comments, no
// per-file exemptions beyond this allowlist.
const CREDENTIAL_ENV_READER_ALLOWLIST = new Set([
  "apps/daemon/src/app-config.ts",
  "apps/daemon/src/services/run-credentials.ts",
  "apps/daemon/src/cli.ts",
]);

export function credentialEnvReaderViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [repositoryPath, source] of sources) {
    if (!repositoryPath.endsWith(".ts")) continue;
    if (!repositoryPath.startsWith("apps/daemon/src/")) continue;
    if (repositoryPath.startsWith("apps/daemon/tests/")) continue;
    if (CREDENTIAL_ENV_READER_ALLOWLIST.has(repositoryPath)) continue;
    source.split("\n").forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
      if (!line.includes("agentCliEnvForAgent(")) return;
      if (line.includes("stripCredentialEnv(")) return;
      violations.push(`${repositoryPath}:${index + 1} agentCliEnvForAgent( without stripCredentialEnv( — credentials reach a child only through services/run-credentials.ts`);
    });
  }
  return violations;
}

// F14b invariant L4 — the GitLab token is a hub-only reveal name and must
// never take the agent-env path. `GITLAB_ACCESS_TOKEN` lives in contracts'
// `HUB_ONLY_REVEAL_NAMES` (not `CREDENTIAL_ENV_NAMES`, which is what
// `run-credentials.ts` / `app-config.ts` export into child processes). This
// rule keeps the literal out of every daemon module that also touches the
// agent-env seam (imports or calls `agentCliEnvForAgent` / `stripCredentialEnv`) and out of
// the run-credentials service itself. Purely syntactic on purpose. Comment
// lines are skipped so a module may document the rule without tripping it.
const GITLAB_TOKEN_LITERAL = "GITLAB_ACCESS_TOKEN";
const AGENT_ENV_SEAM_MARKERS = ["agentCliEnvForAgent", "stripCredentialEnv"];
const GITLAB_TOKEN_ALWAYS_GUARDED = new Set(["apps/daemon/src/services/run-credentials.ts"]);

export function gitlabTokenAgentEnvViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [repositoryPath, source] of sources) {
    if (!repositoryPath.endsWith(".ts")) continue;
    if (!repositoryPath.startsWith("apps/daemon/src/")) continue;
    const touchesSeam = GITLAB_TOKEN_ALWAYS_GUARDED.has(repositoryPath) || AGENT_ENV_SEAM_MARKERS.some((marker) => source.includes(marker));
    if (!touchesSeam) continue;
    source.split("\n").forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
      if (!line.includes(GITLAB_TOKEN_LITERAL)) return;
      violations.push(`${repositoryPath}:${index + 1} ${GITLAB_TOKEN_LITERAL} in a module that touches the agent-env seam — it is a HUB_ONLY_REVEAL_NAMES entry and must never reach a child process (F14b L4)`);
    });
  }
  return violations;
}

async function checkGitLabTokenAgentEnv(): Promise<boolean> {
  const daemonSource = path.join(repoRoot, "apps", "daemon", "src");
  if (!(await repositoryDirectoryExists("apps/daemon/src"))) return true;
  const sources = new Map<string, string>();
  for (const repositoryPath of await collectRepositoryFiles(daemonSource)) {
    if (!repositoryPath.endsWith(".ts")) continue;
    sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8"));
  }
  const violations = gitlabTokenAgentEnvViolations(sources);
  if (violations.length > 0) {
    console.error("GitLab token agent-env violations found:");
    console.error("GITLAB_ACCESS_TOKEN is revealed to the daemon only and never exported into agent env (F14b L4).");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log("GitLab token agent-env check passed: the lease name never meets the agent-env seam.");
  return true;
}

async function checkCredentialEnvReaders(): Promise<boolean> {
  const daemonSource = path.join(repoRoot, "apps", "daemon", "src");
  if (!(await repositoryDirectoryExists("apps/daemon/src"))) return true;
  const sources = new Map<string, string>();
  for (const repositoryPath of await collectRepositoryFiles(daemonSource)) {
    if (!repositoryPath.endsWith(".ts")) continue;
    sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8"));
  }
  const violations = credentialEnvReaderViolations(sources);
  if (violations.length > 0) {
    console.error("Credential env reader violations found:");
    console.error("Only services/run-credentials.ts may turn an agent id into credential-bearing child env (F11c C1).");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log("Credential env reader check passed: every agentCliEnvForAgent( outside the seam is stripped.");
  return true;
}

// F13a invariant M1 — media keys are read only through the seam.
//
// `readProviderCredentialUnscoped` (media/config.ts) merges env → shared
// media-config.json → daemon-home OAuth borrows with no idea WHO is asking.
// Under `apps/daemon/src/**` only `services/media-credentials.ts` may call or
// import it (clause A); the `media-config.json` file literal may appear only
// there plus the execution-isolation projection and the legacy migrator
// (clause B); `readMaskedConfig(` is the seam's too — routes and memory-llm go
// through `describe()` (clause C); and `cli.ts` never imports `./media/config.js`
// (clause D). Purely syntactic, comment lines skipped, tests excluded.
const MEDIA_CONFIG_READER_SEAM = new Set([
  "apps/daemon/src/media/config.ts",
  "apps/daemon/src/services/media-credentials.ts",
]);
const MEDIA_CONFIG_FILE_LITERAL_ALLOWLIST = new Set([
  ...MEDIA_CONFIG_READER_SEAM,
  "apps/daemon/src/services/execution-isolation/kubernetes.ts",
  "apps/daemon/src/services/execution-isolation/projection.ts",
  "apps/daemon/src/migration/legacy-data-migrator.ts",
]);

export function mediaProviderConfigReaderViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  const isComment = (line: string): boolean => {
    const trimmed = line.trim();
    return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
  };
  for (const [repositoryPath, source] of sources) {
    if (!repositoryPath.endsWith(".ts")) continue;
    if (!repositoryPath.startsWith("apps/daemon/src/")) continue;
    if (repositoryPath.startsWith("apps/daemon/tests/")) continue;
    const inSeam = MEDIA_CONFIG_READER_SEAM.has(repositoryPath);
    const mayNameFile = MEDIA_CONFIG_FILE_LITERAL_ALLOWLIST.has(repositoryPath);
    const isCli = repositoryPath === "apps/daemon/src/cli.ts";
    source.split("\n").forEach((line, index) => {
      if (isComment(line)) return;
      const where = `${repositoryPath}:${index + 1}`;
      if (!inSeam && line.includes("readProviderCredentialUnscoped")) {
        violations.push(`${where} readProviderCredentialUnscoped — media keys are read only through services/media-credentials.ts (F13a M1)`);
      }
      if (!mayNameFile && line.includes("media-config.json")) {
        violations.push(`${where} media-config.json literal — only the seam, the isolation projection and the legacy migrator may name the shared file (F13a M1)`);
      }
      if (!inSeam && (line.includes("readMaskedConfig(") || /\bimport\b.*\breadMaskedConfig\b/.test(line) || /\breadMaskedConfig\b.*\bfrom\b/.test(line))) {
        violations.push(`${where} readMaskedConfig — routes and memory-llm describe media credentials through MediaCredentialResolver.describe() (F13a M1)`);
      }
      if (isCli && /from\s+['"]\.\/media\/config\.js['"]/.test(line)) {
        violations.push(`${where} cli.ts imports ./media/config.js — the CLI is an HTTP client of the daemon and never reads media credentials (F13a M1)`);
      }
    });
  }
  return violations;
}

async function checkMediaProviderConfigReaders(): Promise<boolean> {
  const daemonSource = path.join(repoRoot, "apps", "daemon", "src");
  if (!(await repositoryDirectoryExists("apps/daemon/src"))) return true;
  const sources = new Map<string, string>();
  for (const repositoryPath of await collectRepositoryFiles(daemonSource)) {
    if (!repositoryPath.endsWith(".ts")) continue;
    sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8"));
  }
  const violations = mediaProviderConfigReaderViolations(sources);
  if (violations.length > 0) {
    console.error("Media provider config reader violations found:");
    console.error("Only services/media-credentials.ts may turn a media provider id into a usable key (F13a M1).");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log("Media provider config reader check passed: the unscoped reader, the shared file and the masked reader stay inside the seam.");
  return true;
}

// F13c invariant 1 — one spawn, one kill path.
//
// Agent children are spawned and signalled only through
// `apps/daemon/src/services/execution-isolation/`. Under `apps/daemon/src/**`
// the host process-group signal `process.kill(-pgid, …)` may appear only in
// `services/execution-isolation/process.ts` (the only impl that owns host
// pgids), and `server.ts` may not call `spawn(` imported from
// `node:child_process` (the run seam is `executionIsolation.spawn(`).
// Purely syntactic, like the credential-env rule above.
const EXECUTION_ISOLATION_KILL_PATH_ALLOWLIST = new Set([
  "apps/daemon/src/services/execution-isolation/process.ts",
]);

export function executionIsolationKillPathViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  const isComment = (line: string): boolean => {
    const trimmed = line.trim();
    return trimmed.startsWith("//") || trimmed.startsWith("*");
  };
  for (const [repositoryPath, source] of sources) {
    if (!repositoryPath.endsWith(".ts")) continue;
    if (!repositoryPath.startsWith("apps/daemon/src/")) continue;
    const lines = source.split("\n");
    if (!EXECUTION_ISOLATION_KILL_PATH_ALLOWLIST.has(repositoryPath)) {
      lines.forEach((line, index) => {
        if (isComment(line)) return;
        if (!/process\.kill\s*\(\s*-/.test(line)) return;
        violations.push(`${repositoryPath}:${index + 1} process.kill(- outside services/execution-isolation/process.ts — signal runs through ExecutionIsolation.signal (F13c)`);
      });
    }
    if (repositoryPath === "apps/daemon/src/server.ts") {
      const importsSpawn = lines.some((line) =>
        /^\s*import\s*\{[^}]*\bspawn\b[^}]*\}\s*from\s*['"]node:child_process['"]/.test(line)
        || /^\s*import\s*\{[^}]*\bspawn\b[^}]*\}\s*from\s*['"]child_process['"]/.test(line));
      if (importsSpawn) {
        lines.forEach((line, index) => {
          if (isComment(line)) return;
          if (/^\s*import\b/.test(line)) return;
          if (!/(^|[^.\w])spawn\s*\(/.test(line)) return;
          violations.push(`${repositoryPath}:${index + 1} spawn( from node:child_process in server.ts — agent children spawn through executionIsolation.spawn( (F13c)`);
        });
      }
    }
  }
  return violations;
}

// F15 G9 — one module spells where a user's login file lives on disk.
//
// Under `apps/daemon/src/**` the login-file leaf names (`'auth.json'`,
// `'.credentials.json'`)
// may appear only in `services/login-files.ts` (subject paths, derived from the
// per-user homes) and `cli/auth-push-sources.ts` (the user's LOCAL laptop
// paths `od auth push` reads). `media/config.ts` predates F15 and reads the
// daemon HOST's own `~/.codex/auth.json` as a single-user media-key fallback
// (not a per-user login file); it stays allowlisted rather than rewritten.
// login-files.ts must also never write to the console: bytes it handles must
// not be able to leak through a log line.
const LOGIN_FILE_PATH_ALLOWLIST = new Set([
  "apps/daemon/src/services/login-files.ts",
  "apps/daemon/src/cli/auth-push-sources.ts",
  "apps/daemon/src/media/config.ts",
]);
const LOGIN_FILE_PATH_LITERALS = [/['"]\.credentials\.json['"]/, /['"]auth\.json['"]/, /['"]antigravity-oauth-token['"]/];

export function loginFilePathLiteralViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  const isComment = (line: string): boolean => {
    const trimmed = line.trim();
    return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
  };
  for (const [repositoryPath, source] of sources) {
    if (!repositoryPath.endsWith(".ts")) continue;
    if (!repositoryPath.startsWith("apps/daemon/src/")) continue;
    const lines = source.split("\n");
    if (repositoryPath === "apps/daemon/src/services/login-files.ts") {
      lines.forEach((line, index) => {
        if (isComment(line)) return;
        if (/\bconsole\s*\./.test(line)) violations.push(`${repositoryPath}:${index + 1} console.* in login-files.ts — this module must never log (F15 G9)`);
        if (/from\s+['"][^'"]*hub-client(\.js)?['"]/.test(line)) violations.push(`${repositoryPath}:${index + 1} login-files.ts imports the hub client — the seam is filesystem-only; bytes come in through run-credentials (F15 G9)`);
      });
      continue;
    }
    if (LOGIN_FILE_PATH_ALLOWLIST.has(repositoryPath)) continue;
    lines.forEach((line, index) => {
      if (isComment(line)) return;
      if (!LOGIN_FILE_PATH_LITERALS.some((re) => re.test(line))) return;
      violations.push(`${repositoryPath}:${index + 1} login-file path literal outside services/login-files.ts — derive the location from LOGIN_FILE_TABLE (F15 G9)`);
    });
  }
  return violations;
}

async function checkLoginFilePathLiterals(): Promise<boolean> {
  const daemonSource = path.join(repoRoot, "apps", "daemon", "src");
  if (!(await repositoryDirectoryExists("apps/daemon/src"))) return true;
  const sources = new Map<string, string>();
  for (const repositoryPath of await collectRepositoryFiles(daemonSource)) {
    if (!repositoryPath.endsWith(".ts")) continue;
    sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8"));
  }
  const violations = loginFilePathLiteralViolations(sources);
  if (violations.length > 0) {
    console.error("Login-file path literal violations found:");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log("Login-file path literal check passed: on-disk login locations stay inside services/login-files.ts.");
  return true;
}

async function checkExecutionIsolationKillPath(): Promise<boolean> {
  const daemonSource = path.join(repoRoot, "apps", "daemon", "src");
  if (!(await repositoryDirectoryExists("apps/daemon/src"))) return true;
  const sources = new Map<string, string>();
  for (const repositoryPath of await collectRepositoryFiles(daemonSource)) {
    if (!repositoryPath.endsWith(".ts")) continue;
    sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8"));
  }
  const violations = executionIsolationKillPathViolations(sources);
  if (violations.length > 0) {
    console.error("Execution isolation kill path violations found:");
    console.error("Agent children are spawned and signalled only through apps/daemon/src/services/execution-isolation/ (F13c).");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log("Execution isolation kill path check passed: no host pgid signal or child spawn outside the isolation layer.");
  return true;
}

async function checkWorkspaceContextSourceLiterals(): Promise<boolean> {
  const daemonSource = path.join(repoRoot, "apps", "daemon", "src");
  if (!(await repositoryDirectoryExists("apps/daemon/src"))) return true;
  const sources = new Map<string, string>();
  for (const repositoryPath of await collectRepositoryFiles(daemonSource)) {
    if (!repositoryPath.endsWith(".ts")) continue;
    sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8"));
  }
  const violations = workspaceContextSourceLiteralViolations(sources);
  if (violations.length > 0) {
    console.error("Workspace-context source literal violations found:");
    console.error("Gate the workspace-context source through collab/workspace-context-source.ts.");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log("Workspace-context source check passed: the selector is read only by sanctioned modules.");
  return true;
}

// F14c guard rule "project dir actor": under apps/daemon/src every statement
// that calls `resolveProjectDir(` / `ensureProject(` / `resolveProjectFilePath(`
// (the projects.ts functions, not a same-named member of an injected object)
// must carry the token `actor` inside the call — either a request/run actor
// or an explicit `{ actor: null }` for background/unreachable-for-GitLab rows.
// GitLab-backed projects resolve to the REQUESTER's clone, so a call that
// forgets the actor would either 403 or, worse, silently pick a wrong tree.
// Purely syntactic: the call text is scanned from `(` to its matching `)`.
const PROJECT_DIR_ACTOR_ALLOWLIST = new Set([
  "apps/daemon/src/projects.ts",
]);
// M7: every projects.ts wrapper that resolves the dir through `dirOpts(opts)`
// is in scope too — an omitted `actor` there is `undefined`, which the
// multi-user resolver hook refuses with GITLAB_ACTOR_REQUIRED.
const PROJECT_DIR_CALL_NAMES = "resolveProjectDir|ensureProject|resolveProjectFilePath|listFiles|listProjectFolders|createProjectFolder|ensureProjectSubdir|deleteProjectFolder|buildProjectArchive|createProjectArchiveStream|buildBatchArchive|createBatchArchiveStream|readProjectFile|writeProjectFile|reconcileHtmlArtifactManifest|deleteProjectFile|renameProjectFile|searchProjectFiles";
const PROJECT_DIR_CALL_RE = new RegExp(`(?<![.\\w$])(${PROJECT_DIR_CALL_NAMES})\\s*\\(`, "gu");

export function projectDirActorViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [repositoryPath, source] of sources) {
    if (!repositoryPath.endsWith(".ts")) continue;
    if (!repositoryPath.startsWith("apps/daemon/src/")) continue;
    if (PROJECT_DIR_ACTOR_ALLOWLIST.has(repositoryPath)) continue;
    for (const match of source.matchAll(PROJECT_DIR_CALL_RE)) {
      const start = match.index ?? 0;
      // Skip declarations, imports/exports, and comment lines.
      const lineStart = source.lastIndexOf("\n", start) + 1;
      const lineEnd = source.indexOf("\n", start);
      const line = source.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
      if (/\b(function|import|export|type|interface)\b/u.test(line.slice(0, start - lineStart))) continue;
      if (new RegExp(`^\\s*(?:readonly\\s+)?(${PROJECT_DIR_CALL_NAMES})\\s*[:?]`, "u").test(line)) continue;
      const open = start + match[0].length - 1;
      let depth = 0;
      let end = -1;
      for (let i = open; i < source.length; i += 1) {
        const ch = source[i];
        if (ch === "(") depth += 1;
        else if (ch === ")") {
          depth -= 1;
          if (depth === 0) { end = i; break; }
        }
      }
      const callText = end === -1 ? source.slice(open) : source.slice(open, end + 1);
      // A bare `(` `)` with only a type annotation is a declaration (`: (a, b) => string`).
      if (/=>/u.test(source.slice(end + 1, end + 6)) && !/\bawait\b|=/u.test(line.slice(0, start - lineStart))) continue;
      if (/\bactor\b/u.test(callText)) continue;
      const lineNumber = source.slice(0, start).split("\n").length;
      violations.push(`${repositoryPath}:${lineNumber} ${match[1]}( without an actor — pass \`{ actor }\` (request/run actor or an explicit null) so GitLab-backed projects resolve to the requester's clone (F14c)`);
    }
  }
  return violations;
}

async function checkProjectDirActor(): Promise<boolean> {
  const daemonSource = path.join(repoRoot, "apps", "daemon", "src");
  if (!(await repositoryDirectoryExists("apps/daemon/src"))) return true;
  const sources = new Map<string, string>();
  for (const repositoryPath of await collectRepositoryFiles(daemonSource)) {
    if (!repositoryPath.endsWith(".ts")) continue;
    sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8"));
  }
  const violations = projectDirActorViolations(sources);
  if (violations.length > 0) {
    console.error("Project dir actor violations found:");
    console.error("Every resolveProjectDir/ensureProject/resolveProjectFilePath call outside projects.ts must carry an actor (F14c §5).");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log("Project dir actor check passed: every project-dir resolution names its actor.");
  return true;
}

// F14c guard rule "gitlab credential env": `OD_GIT_CREDENTIAL` is the one env
// key that carries a leased GitLab token into a daemon-spawned git child. It
// may appear only in the seam that sets it, the only consumer of the
// `credential:` option, and the daemon-only env key list that drops it from
// agent children. `process.env.GITLAB_*` never appears in daemon source: the
// daemon has no GitLab config of its own (the hub reports the URL, the lease
// carries the token).
const GITLAB_CREDENTIAL_ENV_ALLOWLIST = new Set([
  "apps/daemon/src/services/project-history/git.ts",
  "apps/daemon/src/services/gitlab/git-remote.ts",
  "apps/daemon/src/runtimes/env.ts",
]);

export function gitlabCredentialEnvViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [repositoryPath, source] of sources) {
    if (!repositoryPath.endsWith(".ts")) continue;
    if (!repositoryPath.startsWith("apps/daemon/src/")) continue;
    source.split("\n").forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
      if (line.includes("OD_GIT_CREDENTIAL") && !GITLAB_CREDENTIAL_ENV_ALLOWLIST.has(repositoryPath)) {
        violations.push(`${repositoryPath}:${index + 1} OD_GIT_CREDENTIAL outside the git seam (F14c I1)`);
      }
      if (/process\.env\.GITLAB_|process\.env\[['"]GITLAB_/u.test(line)) {
        violations.push(`${repositoryPath}:${index + 1} process.env.GITLAB_* — the daemon has no GitLab config; the hub reports the URL and the lease carries the token (F14c)`);
      }
    });
  }
  return violations;
}

async function checkGitLabCredentialEnv(): Promise<boolean> {
  const daemonSource = path.join(repoRoot, "apps", "daemon", "src");
  if (!(await repositoryDirectoryExists("apps/daemon/src"))) return true;
  const sources = new Map<string, string>();
  for (const repositoryPath of await collectRepositoryFiles(daemonSource)) {
    if (!repositoryPath.endsWith(".ts")) continue;
    sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8"));
  }
  const violations = gitlabCredentialEnvViolations(sources);
  if (violations.length > 0) {
    console.error("GitLab credential env violations found:");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log("GitLab credential env check passed: OD_GIT_CREDENTIAL stays inside the git seam and no daemon module reads GITLAB_* env.");
  return true;
}

// F13e guard rule G1 "project history git seam": under apps/daemon/src the
// only module that may spawn `git` for project history is
// `services/project-history/git.ts`. Pre-existing, unrelated git callers
// (library clone, design-system GitHub import, live-artifact refresh, CLI
// publish helpers, design-system GitHub intake in tools-design-intake-cli) stay
// on an explicit allowlist. Purely
// syntactic: a call whose first argument is the literal `'git'`/`"git"`.
const PROJECT_HISTORY_GIT_SEAM_ALLOWLIST = new Set([
  "apps/daemon/src/services/project-history/git.ts",
  "apps/daemon/src/library-install.ts",
  "apps/daemon/src/live-artifacts/refresh.ts",
  "apps/daemon/src/cli.ts",
  "apps/daemon/src/tools-design-intake-cli.ts",
  "apps/daemon/src/connectionTest.ts",
]);

export function projectHistoryGitSeamViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  const spawnLike = /\b(?:execFile|execFileSync|spawn|spawnSync|exec|execSync|execFileAsync|execFileBuffered|runProcessBuffered|runQuietCommand)\s*\(\s*['"]git['"]/u;
  for (const [repositoryPath, source] of sources) {
    if (!repositoryPath.endsWith(".ts")) continue;
    if (!repositoryPath.startsWith("apps/daemon/src/")) continue;
    if (PROJECT_HISTORY_GIT_SEAM_ALLOWLIST.has(repositoryPath)) continue;
    source.split("\n").forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
      if (!spawnLike.test(line)) return;
      violations.push(`${repositoryPath}:${index + 1} spawns git outside services/project-history/git.ts (F13e G1)`);
    });
  }
  return violations;
}

async function checkProjectHistoryGitSeam(): Promise<boolean> {
  const daemonSource = path.join(repoRoot, "apps", "daemon", "src");
  if (!(await repositoryDirectoryExists("apps/daemon/src"))) return true;
  const sources = new Map<string, string>();
  for (const repositoryPath of await collectRepositoryFiles(daemonSource)) {
    if (!repositoryPath.endsWith(".ts")) continue;
    sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8"));
  }
  const violations = projectHistoryGitSeamViolations(sources);
  if (violations.length > 0) {
    console.error("Project history git seam violations found:");
    console.error("Project history spawns git only through apps/daemon/src/services/project-history/git.ts (F13e).");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log("Project history git seam check passed: no git spawn outside the seam and its allowlist.");
  return true;
}

// F13e guard rule G2 "project history vocabulary": no git vocabulary in any
// `projectHistory.*` locale value. Git is an implementation detail; the UI
// speaks of versions, runs, restore, compare.
const PROJECT_HISTORY_VOCABULARY_RE = /\b(?:sha|commit|branch|HEAD|revert|checkout)\b/iu;
// F14d: the team-work namespaces extend H9 (parent §5.0); "GitLab" is the one allowed product noun.
// F14g: `resolve.*` joins them and the pattern gains conflict/marker (the user reads "clash").
const TEAM_WORK_VOCABULARY_RE = /\b(?:sha|commit|branch|HEAD|revert|checkout|merge|rebase|push|pull|clone|MR|repo|conflicts?|markers?)\b/u;

export function projectHistoryVocabularyViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [repositoryPath, source] of sources) {
    if (!/^apps\/web\/src\/i18n\/locales\/[^/]+\.ts$/u.test(repositoryPath)) continue;
    source.split("\n").forEach((line, index) => {
      const m = /^\s*['"]?(projectHistory\.[A-Za-z0-9_.]+)['"]?\s*:\s*(.*)$/u.exec(line);
      if (m) {
        const value = m[2] ?? "";
        if (PROJECT_HISTORY_VOCABULARY_RE.test(value)) {
          violations.push(`${repositoryPath}:${index + 1} ${m[1]} uses git vocabulary (F13e H9)`);
        }
        return;
      }
      // F14f: `review.*` joins the team-work namespaces (R7); F14g: `resolve.*`; F14h H7: `dsPublish.*` / `dsUpgrade.*`.
      const team = /^\s*['"]?((?:teamWork|publish|review|resolve|dsPublish|dsUpgrade)\.[A-Za-z0-9_.]+|newProject\.where[A-Za-z0-9_.]*)['"]?\s*:\s*(.*)$/u.exec(line);
      if (!team) return;
      const key = team[1] ?? "";
      const value = (team[2] ?? "").replace(/GitLab/gu, "");
      if (TEAM_WORK_VOCABULARY_RE.test(value)) {
        violations.push(`${repositoryPath}:${index + 1} ${key} uses git vocabulary (${key.startsWith("ds") ? "F14h H7" : "F14d H9"})`);
      }
    });
  }
  return violations;
}

async function checkProjectHistoryVocabulary(): Promise<boolean> {
  const localesDir = path.join(repoRoot, "apps", "web", "src", "i18n", "locales");
  if (!(await repositoryDirectoryExists("apps/web/src/i18n/locales"))) return true;
  const sources = new Map<string, string>();
  for (const repositoryPath of await collectRepositoryFiles(localesDir)) {
    if (!repositoryPath.endsWith(".ts")) continue;
    sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8"));
  }
  const violations = projectHistoryVocabularyViolations(sources);
  if (violations.length > 0) {
    console.error("Project history vocabulary violations found:");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log("Project history vocabulary check passed: no git vocabulary in projectHistory.* locale values.");
  return true;
}

// F14f R3 guard rule "review merge choke point": `PUT …/merge` is issued in
// exactly one place — `mergeWithPrecondition` in `services/gitlab/publish.ts`
// (count ≥ required, `sha` well-formed and equal to the head the caller looked
// at, one PUT per request). The review `merge` action calls that function; a
// second `deps.api.merge(` / `api.merge(` call site anywhere in the daemon is a
// second merge path and fails the guard.
const REVIEW_MERGE_CHOKE_POINT_FILE = "apps/daemon/src/services/gitlab/publish.ts";
const API_MERGE_CALL_RE = /\b(?:deps\.)?api\.merge\s*\(/u;

export function reviewMergeChokePointViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  let chokePointCalls = 0;
  for (const [repositoryPath, source] of sources) {
    if (!repositoryPath.startsWith("apps/daemon/src/") || !repositoryPath.endsWith(".ts")) continue;
    // The client itself defines `merge(` but never calls `api.merge(`.
    if (repositoryPath === "apps/daemon/src/services/gitlab/gitlab-api.ts") continue;
    source.split("\n").forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
      if (!API_MERGE_CALL_RE.test(line)) return;
      if (repositoryPath === REVIEW_MERGE_CHOKE_POINT_FILE) {
        chokePointCalls += 1;
        if (chokePointCalls > 1) violations.push(`${repositoryPath}:${index + 1} second api.merge( call site in the choke-point file (F14f R3)`);
        return;
      }
      violations.push(`${repositoryPath}:${index + 1} api.merge( outside mergeWithPrecondition (F14f R3)`);
    });
  }
  return violations;
}

async function checkReviewMergeChokePoint(): Promise<boolean> {
  const daemonSource = path.join(repoRoot, "apps", "daemon", "src");
  if (!(await repositoryDirectoryExists("apps/daemon/src"))) return true;
  const sources = new Map<string, string>();
  for (const repositoryPath of await collectRepositoryFiles(daemonSource)) {
    if (!repositoryPath.endsWith(".ts")) continue;
    sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8"));
  }
  const violations = reviewMergeChokePointViolations(sources);
  if (violations.length > 0) {
    console.error("Review merge choke-point violations found:");
    console.error("`PUT …/merge` is issued only by `mergeWithPrecondition` in services/gitlab/publish.ts (F14f R3).");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log("Review merge choke-point check passed: api.merge( appears only inside mergeWithPrecondition.");
  return true;
}

// F14 G8 guard rule "gitlab host literal": no hard-coded GitLab SaaS host in
// product source. Every GitLab URL derives from the hub-reported base through
// `packages/contracts/src/gitlab/urls.ts`. Deploy docs, fixtures and tests may
// mention gitlab.com; a source line may opt out with `guard-allow: gitlab-host`.
const GITLAB_HOST_LITERAL_RE = /gitlab\\?\.com\b/iu;
const GITLAB_HOST_GUARDED_ROOTS = ["apps/daemon/src/", "apps/web/src/", "packages/contracts/src/", "tools/od-hub/src/"];

export function gitlabHostLiteralViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [repositoryPath, source] of sources) {
    if (!GITLAB_HOST_GUARDED_ROOTS.some((root) => repositoryPath.startsWith(root))) continue;
    if (!/\.(?:ts|tsx)$/u.test(repositoryPath)) continue;
    if (/\.test\.tsx?$/u.test(repositoryPath) || /\/(?:tests|fixtures|__fixtures__)\//u.test(repositoryPath)) continue;
    source.split("\n").forEach((line, index) => {
      if (!GITLAB_HOST_LITERAL_RE.test(line)) return;
      if (line.includes("guard-allow: gitlab-host")) return;
      violations.push(`${repositoryPath}:${index + 1} hard-codes a GitLab SaaS host (F14 G8: derive URLs via gitlabUrls())`);
    });
  }
  return violations;
}

async function checkGitLabHostLiteral(): Promise<boolean> {
  const sources = new Map<string, string>();
  for (const root of GITLAB_HOST_GUARDED_ROOTS) {
    const relative = root.replace(/\/$/u, "");
    if (!(await repositoryDirectoryExists(relative))) continue;
    for (const repositoryPath of await collectRepositoryFiles(path.join(repoRoot, relative))) {
      if (!/\.(?:ts|tsx)$/u.test(repositoryPath)) continue;
      sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8"));
    }
  }
  const violations = gitlabHostLiteralViolations(sources);
  if (violations.length > 0) {
    console.error("GitLab host literal violations found:");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log("GitLab host literal check passed: no hard-coded GitLab SaaS host in product source.");
  return true;
}

// F14d guard rule G8 "gitlab bootstrap gate": the identifiers that can move
// the default branch of a GitLab project — `bootstrapRefspec`, `pushBootstrap`,
// `claimBootstrapTicket` — may appear only in the four files that form the
// scaffold's bootstrap choke point (plus tests); and `/api/v4` is spelled only
// by the typed REST client. Purely syntactic.
const GITLAB_BOOTSTRAP_IDENTIFIER_RE = /\b(?:bootstrapRefspec|pushBootstrap|claimBootstrapTicket)\b/u;
const GITLAB_BOOTSTRAP_ALLOWLIST = new Set([
  "apps/daemon/src/services/gitlab/refs.ts",
  "apps/daemon/src/services/gitlab/git-remote.ts",
  "apps/daemon/src/services/gitlab/scaffold.ts",
  "apps/daemon/src/services/gitlab/scaffold-store.ts",
  // F14i D3: connect reuses the SAME ticketed push rather than minting a second
  // brand, so its one file joins the choke point and nothing else does.
  "apps/daemon/src/services/gitlab/connect.ts",
]);
const GITLAB_API_V4_ALLOWLIST = new Set(["apps/daemon/src/services/gitlab/gitlab-api.ts"]);
// F14i M4: `metadata.gitlab` is daemon-owned and appears only when the scaffold
// machine reaches READY. `patchGitLabMetadata` is therefore callable only from
// the machine, its store, and the one place that wires them — never from a
// route, so no request body can make a project look GitLab-backed.
const GITLAB_METADATA_PATCH_RE = /\bpatchGitLabMetadata\s*\(/u;
const GITLAB_METADATA_PATCH_ALLOWLIST = new Set([
  "apps/daemon/src/services/gitlab/scaffold.ts",
  "apps/daemon/src/services/gitlab/scaffold-store.ts",
  "apps/daemon/src/server.ts",
]);

export function gitlabBootstrapGateViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [repositoryPath, source] of sources) {
    if (!repositoryPath.startsWith("apps/daemon/src/") || !repositoryPath.endsWith(".ts")) continue;
    source.split("\n").forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
      if (GITLAB_BOOTSTRAP_IDENTIFIER_RE.test(line) && !GITLAB_BOOTSTRAP_ALLOWLIST.has(repositoryPath)) {
        violations.push(`${repositoryPath}:${index + 1} names a bootstrap-gate identifier outside the scaffold choke point (F14d G8)`);
      }
      if (line.includes("/api/v4") && !GITLAB_API_V4_ALLOWLIST.has(repositoryPath)) {
        violations.push(`${repositoryPath}:${index + 1} spells /api/v4 outside services/gitlab/gitlab-api.ts (F14d G8)`);
      }
      if (GITLAB_METADATA_PATCH_RE.test(line) && !GITLAB_METADATA_PATCH_ALLOWLIST.has(repositoryPath)) {
        violations.push(`${repositoryPath}:${index + 1} calls patchGitLabMetadata outside the scaffold choke point (F14i M4)`);
      }
    });
  }
  return violations;
}

async function checkGitLabBootstrapGate(): Promise<boolean> {
  const daemonSource = path.join(repoRoot, "apps", "daemon", "src");
  if (!(await repositoryDirectoryExists("apps/daemon/src"))) return true;
  const sources = new Map<string, string>();
  for (const repositoryPath of await collectRepositoryFiles(daemonSource)) {
    if (!repositoryPath.endsWith(".ts")) continue;
    sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8"));
  }
  const violations = gitlabBootstrapGateViolations(sources);
  if (violations.length > 0) {
    console.error("GitLab bootstrap gate violations found:");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log("GitLab bootstrap gate check passed: bootstrap identifiers and /api/v4 stay in their choke points.");
  return true;
}

// #27 guard rule "agent gitlab read seam": the agent read-only GitLab seam
// (`services/gitlab/agent-read/`) is read-only by structure, because the token
// it leases (`api write_repository`) is not. Under that directory: leases name
// only `operation:'read'`; GitLab is reached only through the GET-only
// `GitLabReadApi` (never `GitLabApi` / `createGitLabApi` / `GitLabRepositoryApi`);
// the raw transport (`createGitLabTransport`, which can send any method) and
// the push-capable remote seam (`git-remote`) are never named; a git tool is
// created only with an explicit `subcommands` narrowing and never runs a write
// verb; and no write HTTP method is spelled. Purely syntactic, per line.
const AGENT_GITLAB_READ_DIR = "apps/daemon/src/services/gitlab/agent-read/";
const AGENT_READ_OPERATION_RE = /\boperation\s*:\s*['"]([A-Za-z0-9_-]+)['"]/u;
const AGENT_READ_FULL_CLIENT_RE = /\b(?:GitLabApi|createGitLabApi|GitLabRepositoryApi|createGitLabTransport)\b/u;
const AGENT_READ_REMOTE_IMPORT_RE = /from\s+['"][^'"]*\/git-remote(?:\.js)?['"]/u;
const AGENT_READ_GIT_TOOL_RE = /\bcreateGitTool\s*\(/u;
const AGENT_READ_WRITE_GIT_RE = /\.run\(\s*['"](?:push|tag|update-ref|remote|commit-tree|symbolic-ref|update-index|write-tree|read-tree|hash-object|unpack-objects|pack-objects|gc|merge-tree)['"]/u;
const AGENT_READ_WRITE_METHOD_RE = /['"](?:POST|PUT|PATCH|DELETE)['"]/u;

export function agentGitLabReadSeamViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [repositoryPath, source] of sources) {
    if (!repositoryPath.startsWith(AGENT_GITLAB_READ_DIR) || !repositoryPath.endsWith(".ts")) continue;
    source.split("\n").forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
      const at = `${repositoryPath}:${index + 1}`;
      const operation = AGENT_READ_OPERATION_RE.exec(line);
      if (operation && operation[1] !== "read") violations.push(`${at} leases operation '${operation[1]}'; the agent read seam leases only 'read' (#27)`);
      else if (AGENT_READ_FULL_CLIENT_RE.test(line)) violations.push(`${at} names the full GitLab client; the agent read seam uses GitLabReadApi only (#27)`);
      else if (AGENT_READ_REMOTE_IMPORT_RE.test(line)) violations.push(`${at} imports the push-capable git remote seam (#27)`);
      else if (AGENT_READ_GIT_TOOL_RE.test(line) && !/\bsubcommands\b/u.test(line)) violations.push(`${at} creates a git tool without a subcommands narrowing (#27)`);
      else if (AGENT_READ_WRITE_GIT_RE.test(line)) violations.push(`${at} runs a git write verb in the agent read seam (#27)`);
      else if (AGENT_READ_WRITE_METHOD_RE.test(line)) violations.push(`${at} spells a write HTTP method in the agent read seam (#27)`);
    });
  }
  return violations;
}

async function checkAgentGitLabReadSeam(): Promise<boolean> {
  if (!(await repositoryDirectoryExists(AGENT_GITLAB_READ_DIR.replace(/\/$/u, "")))) return true;
  const sources = new Map<string, string>();
  for (const repositoryPath of await collectRepositoryFiles(path.join(repoRoot, AGENT_GITLAB_READ_DIR))) {
    if (!repositoryPath.endsWith(".ts")) continue;
    sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8"));
  }
  const violations = agentGitLabReadSeamViolations(sources);
  if (violations.length > 0) {
    console.error("Agent GitLab read seam violations found:");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log(`Agent GitLab read seam check passed: ${sources.size} seam modules lease only 'read' through the GET-only client.`);
  return true;
}

// #30 guard rule "gitlab ci test paths": every test file `.gitlab-ci.yml`
// names explicitly must exist. A lane that lists a file a later commit removed
// (H4-B retired `tests/services/project-document-delivery.test.ts`) fails on
// the Runner with "No test files found", twenty minutes after push, instead
// of here. Paths resolve against the package a step's `pnpm --filter <name>`
// names (its workspace directory), or the repository root for bare `node
// --test deploy/tests/…` steps.
const CI_TEST_PATH_RE = /(?:^|[\s"'=,])((?:[A-Za-z0-9_./-]*\/)?tests\/[A-Za-z0-9_./-]+\.test\.(?:ts|tsx|mts|js|mjs))(?=$|[\s"',])/gu;
const CI_FILTER_RE = /--filter\s+(@?[A-Za-z0-9_./-]+)/u;
const CI_JOB_RE = /^([A-Za-z0-9][A-Za-z0-9:_.-]*):\s*$/u;

export interface GitLabCiTestPathReference {
  job: string;
  line: number;
  packageName: string | null;
  /** Repository-relative path after resolving the package directory. */
  repositoryPath: string;
}

/**
 * Every explicit test-file reference in a GitLab CI document, resolved to a
 * repository path through `packageDirs` (workspace package name → directory).
 * A `--filter` scopes the list item it appears in (a `- >-` folded block is one
 * item); references outside any `--filter` resolve against the repository root.
 */
export function gitlabCiTestPathReferences(yaml: string, packageDirs: ReadonlyMap<string, string>): GitLabCiTestPathReference[] {
  const references: GitLabCiTestPathReference[] = [];
  const lines = yaml.split(/\r?\n/u);
  let job = "(top level)";
  let itemIndent = -1;
  let itemFilter: string | null = null;
  let itemLines: Array<{ line: number; text: string }> = [];
  const flush = () => {
    const packageName = itemFilter;
    const packageDir = packageName ? packageDirs.get(packageName) ?? null : null;
    for (const { line, text } of itemLines) {
      // A `# …` comment names files for the reader, not the Runner.
      const code = text.replace(/(^|\s)#.*$/u, "");
      for (const match of code.matchAll(CI_TEST_PATH_RE)) {
        const raw = match[1]!;
        if (raw.includes("*") || raw.includes("$")) continue;
        const repositoryPath = packageDir ? path.posix.join(packageDir, raw) : raw;
        references.push({ job, line, packageName, repositoryPath });
      }
    }
    itemLines = [];
    itemFilter = null;
  };
  lines.forEach((text, index) => {
    const line = index + 1;
    const jobMatch = CI_JOB_RE.exec(text);
    if (jobMatch && !text.startsWith(" ")) { flush(); itemIndent = -1; job = jobMatch[1]!; return; }
    const item = /^(\s*)-\s/u.exec(text);
    if (item && (itemIndent === -1 || item[1]!.length <= itemIndent)) { flush(); itemIndent = item[1]!.length; }
    const filter = CI_FILTER_RE.exec(text);
    if (filter) itemFilter = filter[1]!;
    itemLines.push({ line, text });
  });
  flush();
  return references;
}

export function gitlabCiTestPathViolations(
  yaml: string,
  packageDirs: ReadonlyMap<string, string>,
  exists: (repositoryPath: string) => boolean,
): string[] {
  const violations: string[] = [];
  const seen = new Set<string>();
  for (const reference of gitlabCiTestPathReferences(yaml, packageDirs)) {
    if (exists(reference.repositoryPath)) continue;
    const key = `${reference.job}\u0000${reference.repositoryPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const scope = reference.packageName ? ` (pnpm --filter ${reference.packageName})` : "";
    violations.push(`.gitlab-ci.yml:${reference.line} job ${reference.job}${scope} lists ${reference.repositoryPath}, which does not exist`);
  }
  return violations;
}

async function workspacePackageDirectories(): Promise<Map<string, string>> {
  const dirs = new Map<string, string>();
  const workspace = await readFile(path.join(repoRoot, "pnpm-workspace.yaml"), "utf8");
  const globs = [...workspace.matchAll(/^\s*-\s+["']?([^"'\s#]+)["']?\s*$/gmu)].map((m) => m[1]!).filter((g) => !g.startsWith("!"));
  for (const glob of globs) {
    const candidates = glob.endsWith("/*")
      ? (await readdir(path.join(repoRoot, glob.slice(0, -2)), { withFileTypes: true }).catch(() => []))
        .filter((entry) => entry.isDirectory()).map((entry) => `${glob.slice(0, -2)}/${entry.name}`)
      : [glob];
    for (const dir of candidates) {
      try {
        const manifest = JSON.parse(await readFile(path.join(repoRoot, dir, "package.json"), "utf8")) as { name?: string };
        if (manifest.name) dirs.set(manifest.name, dir);
      } catch {
        // Not a package directory.
      }
    }
  }
  return dirs;
}

async function checkGitLabCiTestPaths(): Promise<boolean> {
  const ciPath = path.join(repoRoot, ".gitlab-ci.yml");
  let yaml: string;
  try { yaml = await readFile(ciPath, "utf8"); }
  catch { console.log("GitLab CI test paths check skipped: no .gitlab-ci.yml."); return true; }
  const packageDirs = await workspacePackageDirectories();
  const violations = gitlabCiTestPathViolations(yaml, packageDirs, (repositoryPath) => existsSync(path.join(repoRoot, repositoryPath)));
  if (violations.length > 0) {
    console.error("GitLab CI test path violations found:");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  const count = gitlabCiTestPathReferences(yaml, packageDirs).length;
  console.log(`GitLab CI test paths check passed: ${count} explicit test file references resolve to existing files.`);
  return true;
}

// #24a guard rule "server.ts swallowed catch": `apps/daemon/src/server.ts` is
// `@ts-nocheck`, so a hook that reads a variable from the wrong closure throws
// `ReferenceError` at run time, and a `catch` that only logs turns that into a
// feature that silently stopped working (H2's run-end backfill, fixed in
// cefdde6176). Every catch in that file must therefore do something an operator
// or a test can see: emit a diagnostic / event, send an error response, rethrow,
// reject, record a failure, or hand the error on. A catch whose body is empty or
// only `console.*` calls is reported with its line. Pre-existing sites carry an
// explicit `// guard:swallow-ok <reason>` marker inside the block; new code may
// not add one without a reason a reviewer can weigh. The clusters #24b step 4
// moves out of `startServer` into `apps/daemon/src/server/compose-*.ts` keep
// the same rule (they are type-checked, but a catch that only logs still hides
// a feature that stopped), so the file list is the root plus that directory.
const SWALLOW_OK_MARKER = "guard:swallow-ok";
const SWALLOWED_CATCH_ROOT = "apps/daemon/src/server.ts";
const SWALLOWED_CATCH_COMPOSE_DIR = "apps/daemon/src/server";
// #24b step 5: run START moved out of the root as well; same rule.
const SWALLOWED_CATCH_RUN_START_DIR = "apps/daemon/src/runtimes";
async function swallowedCatchFiles(): Promise<string[]> {
  const files = [SWALLOWED_CATCH_ROOT];
  try {
    for (const entry of (await readdir(path.join(repoRoot, SWALLOWED_CATCH_RUN_START_DIR))).sort()) {
      if (/^chat-run-start.*\.ts$/u.test(entry)) files.push(`${SWALLOWED_CATCH_RUN_START_DIR}/${entry}`);
    }
  } catch { /* no runtimes directory */ }
  try {
    for (const entry of (await readdir(path.join(repoRoot, SWALLOWED_CATCH_COMPOSE_DIR))).sort()) {
      if (/^compose-.*\.ts$/u.test(entry)) files.push(`${SWALLOWED_CATCH_COMPOSE_DIR}/${entry}`);
    }
  } catch { /* no compose directory yet */ }
  return files;
}

function catchBlockOnlyLogs(block: ts.Block): boolean {
  for (const statement of block.statements) {
    if (ts.isEmptyStatement(statement)) continue;
    if (!ts.isExpressionStatement(statement)) return false;
    let expression: ts.Expression = statement.expression;
    while (ts.isAwaitExpression(expression) || ts.isVoidExpression(expression)) expression = expression.expression;
    if (!ts.isCallExpression(expression)) return false;
    const callee = expression.expression;
    const isConsole = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "console";
    if (!isConsole) return false;
  }
  return true;
}

export interface SwallowedCatchFinding {
  line: number;
  /** `console.warn`, `empty`, … — what the block does instead of reporting. */
  shape: "empty" | "console-only";
}

/** Catch clauses in `source` whose block only logs (or does nothing) and carry no `guard:swallow-ok` marker. */
export function swallowedCatchFindings(source: string, fileName = "server.ts"): SwallowedCatchFinding[] {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const findings: SwallowedCatchFinding[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node)) {
      const block = node.block;
      if (catchBlockOnlyLogs(block)) {
        const text = source.slice(block.getFullStart(), block.getEnd());
        const headerLine = source.slice(node.getStart(sourceFile), block.getStart(sourceFile));
        if (!text.includes(SWALLOW_OK_MARKER) && !headerLine.includes(SWALLOW_OK_MARKER)) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          const hasStatements = block.statements.some((statement) => !ts.isEmptyStatement(statement));
          findings.push({ line: line + 1, shape: hasStatements ? "console-only" : "empty" });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
}

export function swallowedCatchViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [repositoryPath, source] of sources) {
    for (const finding of swallowedCatchFindings(source, repositoryPath)) {
      violations.push(`${repositoryPath}:${finding.line} catch block is ${finding.shape === "empty" ? "empty" : "console-only"}; emit a diagnostic, send an error, rethrow, or mark it \`// ${SWALLOW_OK_MARKER} <reason>\``);
    }
  }
  return violations;
}

// #26a guard rule "subprocess exit folding": a test helper that maps a failed
// child's `code`/`status` to 1 with `?? 1` turns an execFile/spawnSync timeout
// (signal, `code: null`) or a child that never started into "exit 1" — a slow
// Runner then reads as a failing CLI, and a test that expects a non-zero exit
// passes on a hang (e2e gitlab scaffold, cli-deploy). Tests use
// `exitCodeOrThrow` / `runSubprocess` (apps/daemon/tests/helpers/subprocess.ts)
// or `exitStatusOrThrow` / `runAsync` (e2e/lib/subprocess.ts). A fake CLI's own
// `process.exit(x.status ?? 1)` is the child reporting, not a test helper.
const SUBPROCESS_EXIT_FOLD_ROOTS = ["apps/daemon/tests", "e2e/tests", "e2e/lib"];

export function subprocessExitFoldViolations(sources: ReadonlyMap<string, string>): string[] {
  const violations: string[] = [];
  for (const [repositoryPath, source] of sources) {
    source.split(/\r?\n/u).forEach((line, index) => {
      const code = line.trim();
      if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) return;
      if (!/\.(?:code|status)\s*\?\?\s*1\b/u.test(code) || /\bprocess\.exit\(/u.test(code)) return;
      violations.push(`${repositoryPath}:${index + 1} folds a failed subprocess into exit 1 (\`?? 1\`); use exitCodeOrThrow / exitStatusOrThrow or the runSubprocess / runAsync helpers`);
    });
  }
  return violations;
}

async function checkSubprocessExitFolding(): Promise<boolean> {
  const sources = new Map<string, string>();
  const walk = async (directory: string): Promise<void> => {
    let entries;
    try { entries = await readdir(path.join(repoRoot, directory), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const child = path.posix.join(directory, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== "fixtures") await walk(child); }
      else if (/\.(?:ts|tsx|mts)$/u.test(entry.name)) sources.set(child, await readFile(path.join(repoRoot, child), "utf8"));
    }
  };
  for (const root of SUBPROCESS_EXIT_FOLD_ROOTS) await walk(root);
  const violations = subprocessExitFoldViolations(sources);
  if (violations.length > 0) {
    console.error("Subprocess exit folding found:");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  console.log(`Subprocess exit folding check passed: ${sources.size} test files never turn a killed or unstartable child into exit 1.`);
  return true;
}

async function checkSwallowedCatches(): Promise<boolean> {
  const sources = new Map<string, string>();
  for (const repositoryPath of await swallowedCatchFiles()) {
    try { sources.set(repositoryPath, await readFile(path.join(repoRoot, repositoryPath), "utf8")); }
    catch { /* a removed file has nothing to swallow */ }
  }
  const violations = swallowedCatchViolations(sources);
  if (violations.length > 0) {
    console.error("server.ts swallowed catch violations found:");
    for (const violation of violations) console.error(`- ${violation}`);
    return false;
  }
  const marked = [...sources.values()].reduce((n, source) => n + source.split(SWALLOW_OK_MARKER).length - 1, 0);
  console.log(`server.ts swallowed catch check passed: every catch reports or carries a ${SWALLOW_OK_MARKER} marker (${marked} marked).`);
  return true;
}

const checks: GuardCheck[] = [
  { name: "residual JavaScript", run: checkResidualJavaScript },
  { name: "root package-manager lockfile", run: ({ repoRoot: root }) => checkRootPackageManagerLockfiles(root) },
  { name: "package dependency specs", run: checkPackageDependencySpecs },
  { name: "product neutrality", run: checkProductNeutrality },
  { name: "cross-app imports", run: checkCrossAppImportsOnce },
  { name: "HTML structural boundaries", run: checkHtmlBoundaryLookups },
  { name: "@ts-nocheck import resolution", run: checkTsNocheckImports },
  { name: "test layout", run: checkTestLayout },
  { name: "scripts test-free", run: checkScriptsTestFree },
  { name: "scripts library architecture", run: checkScriptsLibraryArchitecture },
  { name: "e2e layout", run: checkE2eLayout },
  { name: "gitlab ci test paths", run: checkGitLabCiTestPaths },
  { name: "server.ts swallowed catch", run: checkSwallowedCatches },
  { name: "subprocess exit folding", run: checkSubprocessExitFolding },
  { name: "server.ts scope", run: ({ repoRoot: root }) => checkServerScopeForGuard(root) },
  { name: "web test layout", run: checkWebTestLayout },
  { name: "web import isolation", run: checkWebImportIsolation },
  { name: "run start choke point", run: checkRunStartChokePoint },
  { name: "workspace context source literals", run: checkWorkspaceContextSourceLiterals },
  { name: "credential env readers", run: checkCredentialEnvReaders },
  { name: "gitlab token never in agent env", run: checkGitLabTokenAgentEnv },
  { name: "media provider config readers", run: checkMediaProviderConfigReaders },
  { name: "execution isolation kill path", run: checkExecutionIsolationKillPath },
  { name: "login file path literals", run: checkLoginFilePathLiterals },
  { name: "project history git seam", run: checkProjectHistoryGitSeam },
  { name: "project dir actor", run: checkProjectDirActor },
  { name: "gitlab credential env", run: checkGitLabCredentialEnv },
  { name: "project history vocabulary", run: checkProjectHistoryVocabulary },
  { name: "review merge choke point", run: checkReviewMergeChokePoint },
  { name: "gitlab host literal", run: checkGitLabHostLiteral },
  { name: "gitlab bootstrap gate", run: checkGitLabBootstrapGate },
  { name: "agent gitlab read seam", run: checkAgentGitLabReadSeam },
  { name: "tools layout", run: checkToolsLayout },
  { name: "style policy", run: checkStylePolicy },
  { name: "craft references", run: checkCraftReferences },
  { name: "what's new document", run: ({ repoRoot: root }) => checkWhatsNewDocument(root) },
  { name: "HTML plugin preview contracts", run: ({ repoRoot: root }) => checkHtmlPluginPreviewContracts(root) },
  { name: "plugin preview manifest", run: checkPluginPreviewManifest },
  { name: "design system manifests", run: checkDesignSystemManifests },
  { name: "design system package quality", run: checkDesignSystemPackageQuality },
  { name: "design system component fixture report", run: checkDesignSystemComponentFixtureReport },
  { name: "design system token-fixture sync", run: checkDesignSystemTokenFixtureSync },
  { name: "design system A1 required tokens", run: checkDesignSystemA1RequiredTokens },
  { name: "design system A2 required tokens", run: checkDesignSystemA2RequiredTokens },
  { name: "design system B-slot required tokens", run: checkDesignSystemBSlotRequiredTokens },
  { name: "design system unknown token allowlist", run: checkDesignSystemUnknownTokens },
  { name: "design system A2 defaults parity", run: checkDesignSystemA2DefaultsParity },
  { name: "design system flag parity", run: checkDesignSystemFlagParity },
  { name: "design system component manifest extraction", run: checkComponentsManifestExtraction },
];

const isMain = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (isMain) {
  // `--list-checks` is the machine-readable registry of repository guard checks.
  if (process.argv[2] === "--list-checks") {
    for (const check of checks) console.log(check.name);
  } else if (!(await runGuardChecks(checks, { repoRoot }))) {
    process.exitCode = 1;
  }
}
