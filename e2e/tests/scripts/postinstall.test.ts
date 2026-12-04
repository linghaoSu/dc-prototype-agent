import { spawnSync } from "node:child_process";
import { describeSync, runSync } from "@/subprocess";
import { T } from "@/timeouts";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const e2eRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const workspaceRoot = dirname(e2eRoot);
const postinstallPath = join(workspaceRoot, "scripts", "postinstall.mjs");

type JsonObject = Record<string, unknown>;

type StubEvent = {
  args: string[];
  event: "start" | "done";
  target: string;
};

type TimingEvent = {
  durationMs: number;
  operation: string;
  phase: string;
  schemaVersion: number;
  startedAt: string;
  status: string;
  target?: string;
};

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(join(workspaceRoot, path), "utf8")) as unknown;
}

function readJsonObject(path: string): JsonObject {
  const value = readJson(path);
  if (typeof value !== "object" || value == null || Array.isArray(value)) {
    throw new Error(`${path} must contain a JSON object`);
  }
  return value as JsonObject;
}

function packageName(manifest: unknown): string {
  if (typeof manifest !== "object" || manifest == null || Array.isArray(manifest)) {
    throw new Error("package manifest must be an object");
  }
  const name = (manifest as { name?: unknown }).name;
  if (typeof name !== "string") {
    throw new Error("package manifest must define a string name");
  }
  return name;
}

function packageBinTargets(manifest: unknown): string[] {
  if (typeof manifest !== "object" || manifest == null || Array.isArray(manifest)) {
    throw new Error("package manifest must be an object");
  }
  const bin = (manifest as { bin?: unknown }).bin;
  if (typeof bin === "string") return [bin];
  if (typeof bin !== "object" || bin == null || Array.isArray(bin)) return [];
  return Object.values(bin).filter((value): value is string => typeof value === "string");
}

function dependencySpecifier(manifest: JsonObject, name: string): string | undefined {
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const dependencies = manifest[field];
    if (typeof dependencies !== "object" || dependencies == null || Array.isArray(dependencies)) continue;
    const specifier = (dependencies as JsonObject)[name];
    if (typeof specifier === "string") return specifier;
  }
  return undefined;
}

function workspaceDependencyNames(manifest: unknown, includeDevDependencies = false): Set<string> {
  if (typeof manifest !== "object" || manifest == null || Array.isArray(manifest)) {
    throw new Error("package manifest must be an object");
  }

  const dependencyFields = includeDevDependencies
    ? ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
    : ["dependencies", "optionalDependencies", "peerDependencies"];
  const names = new Set<string>();

  for (const field of dependencyFields) {
    const dependencies = (manifest as JsonObject)[field];
    if (typeof dependencies !== "object" || dependencies == null || Array.isArray(dependencies)) continue;
    for (const [name, version] of Object.entries(dependencies)) {
      if (typeof version === "string" && version.startsWith("workspace:")) {
        names.add(name);
      }
    }
  }

  return names;
}

function postinstallBuildTargetList(): string[] {
  const result = spawnSync(process.execPath, [postinstallPath, "describe"], {
    cwd: workspaceRoot,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(result.stderr);
  const targets = JSON.parse(result.stdout) as unknown;
  if (!Array.isArray(targets) || targets.some((target) => typeof target !== "string")) {
    throw new Error("postinstall describe requires string targets");
  }
  return targets;
}

function postinstallBuildTargets(): Set<string> {
  return new Set(postinstallBuildTargetList());
}

function workspacePackageDirectories(): string[] {
  const scopedPackageDirectories = ["apps", "packages", "tools"].flatMap((scope) =>
    readdirSync(join(workspaceRoot, scope), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${scope}/${entry.name}`),
  );
  return ["e2e", ...scopedPackageDirectories]
    .filter((directory) => existsSync(join(workspaceRoot, directory, "package.json")))
    .sort();
}

function distDelegatingBinTargets(directory: string, manifest: unknown): string[] {
  return packageBinTargets(manifest).filter((binTarget) => {
    if (binTarget.startsWith("./dist/")) return true;
    const binPath = join(workspaceRoot, directory, binTarget);
    if (!existsSync(binPath)) return true;
    const source = readFileSync(binPath, "utf8");
    return source.includes("../dist/") || source.includes("./dist/") || source.includes("/dist/");
  });
}

function createSandbox(): string {
  const sandbox = mkdtempSync(join(tmpdir(), "od-postinstall-"));
  mkdirSync(join(sandbox, "scripts"), { recursive: true });
  writeFileSync(join(sandbox, "scripts", "postinstall.mjs"), readFileSync(postinstallPath));
  return sandbox;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === "object" && value != null) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalValue((value as JsonObject)[key])]));
  }
  return value;
}

function writeExternalPlan(sandbox: string, targets: string[]): string {
  const canonical = {
    schemaVersion: 2,
    installProfile: "workspace",
    requestedTargets: targets,
    resolvedTargets: targets,
    requirements: { materializeDomToPptx: true, probeNativeDependencies: true },
  };
  const unsigned = {
    ...canonical,
    id: "fixture/postinstall",
    intent: "fixture",
    cacheTools: false,
    entries: {
      dependencies: { materializeDomToPptx: true, probeNativeDependencies: true, resolvedTargets: [], concurrency: 1 },
      build: { materializeDomToPptx: false, probeNativeDependencies: false, resolvedTargets: targets, concurrency: 1 },
      all: { materializeDomToPptx: true, probeNativeDependencies: true, resolvedTargets: targets, concurrency: 1 },
    },
  };
  const digest = createHash("sha256").update(JSON.stringify(canonicalValue(canonical))).digest("hex");
  const path = join(sandbox, "postinstall-plan.json");
  writeFileSync(path, `${JSON.stringify({ ...unsigned, digest })}\n`);
  return path;
}

function writeTarget(
  sandbox: string,
  target: string,
  manifest: { dependencies?: Record<string, string>; name: string; tsconfig?: boolean },
): void {
  mkdirSync(join(sandbox, target), { recursive: true });
  writeFileSync(
    join(sandbox, target, "package.json"),
    `${JSON.stringify(
      {
        name: manifest.name,
        ...(manifest.dependencies == null ? {} : { dependencies: manifest.dependencies }),
      },
      null,
      2,
    )}\n`,
  );
  if (manifest.tsconfig !== false) {
    writeFileSync(join(sandbox, target, "tsconfig.json"), "{}\n");
  }
}

function writePnpmStub(sandbox: string): string {
  const invocationLog = join(sandbox, "invocations.jsonl");
  writeFileSync(
    join(sandbox, "pnpm-stub.mjs"),
    [
      'import { appendFileSync } from "node:fs";',
      'import { setTimeout as delay } from "node:timers/promises";',
      "const args = process.argv.slice(2);",
      'const targetFlagIndex = args.indexOf("-C");',
      'const target = targetFlagIndex >= 0 ? args[targetFlagIndex + 1] ?? "" : "";',
      `const logPath = ${JSON.stringify(invocationLog)};`,
      'appendFileSync(logPath, JSON.stringify({ event: "start", target, args }) + "\\n");',
      'if (target === "packages/release") await delay(50);',
      'appendFileSync(logPath, JSON.stringify({ event: "done", target, args }) + "\\n");',
    ].join("\n"),
  );
  return invocationLog;
}

function runFixturePostinstall(sandbox: string, env: Record<string, string | undefined>): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [join(sandbox, "scripts", "postinstall.mjs")], {
    cwd: sandbox,
    encoding: "utf8",
    env: {
      ...process.env,
      npm_execpath: join(sandbox, "pnpm-stub.mjs"),
      OPEN_DESIGN_POSTINSTALL_ENTRY: undefined,
      OPEN_DESIGN_POSTINSTALL_PLAN_PATH: undefined,
      OPEN_DESIGN_POSTINSTALL_RECEIPT_PATH: undefined,
      OPEN_DESIGN_POSTINSTALL_TARGETS: undefined,
      OPEN_DESIGN_POSTINSTALL_TIMING_PATH: undefined,
      ...env,
    },
  });
}

function readTimingEvents(path: string): TimingEvent[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TimingEvent);
}

function readStubEvents(invocationLog: string): StubEvent[] {
  if (!existsSync(invocationLog)) return [];
  return readFileSync(invocationLog, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as StubEvent);
}

function eventIndex(events: StubEvent[], event: StubEvent["event"], target: string): number {
  const index = events.findIndex((entry) => entry.event === event && entry.target === target);
  expect(index, `${event} ${target}`).toBeGreaterThanOrEqual(0);
  return index;
}

describe("postinstall script contract", () => {
  it("[P2] separates dependency preparation, closure description and tool compilation", () => {
    const sandbox = createSandbox();
    try {
      writeTarget(sandbox, "packages/release", { name: "@open-design/release" });
      writeTarget(sandbox, "tools/dev", {
        name: "@open-design/tools-dev", dependencies: { "@open-design/release": "workspace:*" },
      });
      const log = writePnpmStub(sandbox);
      const env = { OPEN_DESIGN_POSTINSTALL_TARGETS: '["tools/dev"]' };
      const description = runFixturePostinstall(sandbox, { ...env, OPEN_DESIGN_POSTINSTALL_PHASE: "describe" });
      expect(description.status, String(description.stderr)).toBe(0);
      expect(JSON.parse(String(description.stdout))).toEqual(["packages/release", "tools/dev"]);
      expect(readStubEvents(log)).toEqual([]);
      const dependencies = runFixturePostinstall(sandbox, { ...env, OPEN_DESIGN_POSTINSTALL_PHASE: "dependencies" });
      expect(dependencies.status, String(dependencies.stderr)).toBe(0);
      expect(readStubEvents(log)).toEqual([]);
      const build = runFixturePostinstall(sandbox, { ...env, OPEN_DESIGN_POSTINSTALL_PHASE: "build" });
      expect(build.status, String(build.stderr)).toBe(0);
      expect(readStubEvents(log).filter((entry) => entry.event === "start").map((entry) => entry.target))
        .toEqual(["packages/release", "tools/dev"]);
      expect(runFixturePostinstall(sandbox, { ...env, OPEN_DESIGN_POSTINSTALL_PHASE: "invalid" }).status).not.toBe(0);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("[P2] selects a transitive tool build closure without compiling unrelated applications", () => {
    const sandbox = createSandbox();
    try {
      writeTarget(sandbox, "packages/release", { name: "@open-design/release" });
      writeTarget(sandbox, "packages/contracts", {
        name: "@open-design/contracts", dependencies: { "@open-design/release": "workspace:*" },
      });
      writeTarget(sandbox, "tools/dev", {
        name: "@open-design/tools-dev", dependencies: { "@open-design/contracts": "workspace:*" },
      });
      writeTarget(sandbox, "apps/daemon", { name: "@open-design/daemon" });
      const log = writePnpmStub(sandbox);
      const result = runFixturePostinstall(sandbox, {
        OPEN_DESIGN_POSTINSTALL_TARGETS: '["tools/dev","tools/dev"]',
        OPEN_DESIGN_POSTINSTALL_CONCURRENCY: "2",
      });
      expect(result.status, String(result.stderr)).toBe(0);
      expect(readStubEvents(log).filter((event) => event.event === "start").map((event) => event.target))
        .toEqual(["packages/release", "packages/contracts", "tools/dev"]);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it.each(['"tools/dev"', '["tools/missing"]', '[42]', '{'])
    ("[P2] rejects invalid install build scopes before invoking builds: %s", (scope) => {
      const sandbox = createSandbox();
      try {
        writeTarget(sandbox, "packages/release", { name: "@open-design/release" });
        const log = writePnpmStub(sandbox);
        const result = runFixturePostinstall(sandbox, { OPEN_DESIGN_POSTINSTALL_TARGETS: scope });
        expect(result.status).not.toBe(0);
        expect(readStubEvents(log)).toEqual([]);
      } finally {
        rmSync(sandbox, { recursive: true, force: true });
      }
    });

  it("[P2] keeps consumed workspace bin entries linkable before postinstall", () => {
    const manifests = new Map(workspacePackageDirectories().map((directory) => [directory, readJson(`${directory}/package.json`)]));
    const consumedWorkspacePackages = new Set<string>();
    for (const manifest of manifests.values()) {
      for (const name of workspaceDependencyNames(manifest)) {
        consumedWorkspacePackages.add(name);
      }
    }

    const unlinkableBins = [...manifests.entries()]
      .filter(([, manifest]) => consumedWorkspacePackages.has(packageName(manifest)))
      .flatMap(([directory, manifest]) =>
        packageBinTargets(manifest).map((binTarget) => ({
          binTarget,
          directory,
          resolvedPath: join(workspaceRoot, directory, binTarget),
        })),
      )
      .filter(({ resolvedPath }) => !existsSync(resolvedPath))
      .map(({ binTarget, directory }) => `${directory}:${binTarget}`);

    expect(unlinkableBins).toEqual([]);
  });

  it("[P2] keeps postinstall build targets aligned with dist-backed workspace bins", () => {
    const rootManifest = readJsonObject("package.json");
    const manifests = new Map(workspacePackageDirectories().map((directory) => [directory, readJson(`${directory}/package.json`)]));
    const consumedWorkspacePackages = new Set<string>();
    for (const name of workspaceDependencyNames(rootManifest, true)) {
      consumedWorkspacePackages.add(name);
    }
    for (const manifest of manifests.values()) {
      for (const name of workspaceDependencyNames(manifest)) {
        consumedWorkspacePackages.add(name);
      }
    }

    const missingBuildTargets = [...manifests.entries()]
      .filter(([, manifest]) => consumedWorkspacePackages.has(packageName(manifest)))
      .filter(([directory, manifest]) => distDelegatingBinTargets(directory, manifest).length > 0)
      .map(([directory]) => directory)
      .filter((directory) => !postinstallBuildTargets().has(directory));

    const missingTsconfigs = [...postinstallBuildTargets()]
      .filter((target) => existsSync(join(workspaceRoot, target, "package.json")))
      .filter((target) => !existsSync(join(workspaceRoot, target, "tsconfig.json")));

    const targets = postinstallBuildTargetList();
    expect(missingBuildTargets).toEqual([]);
    expect(missingTsconfigs).toEqual([]);
    expect(dependencySpecifier(rootManifest, "@open-design/daemon")).toBe("workspace:*");
    expect(targets.indexOf("packages/release")).toBeGreaterThanOrEqual(0);
    expect(targets.indexOf("packages/contracts")).toBeGreaterThanOrEqual(0);
    expect(targets.indexOf("packages/hub-client")).toBeGreaterThanOrEqual(0);
    expect(targets.indexOf("packages/contracts")).toBeLessThan(targets.indexOf("packages/hub-client"));
    expect(targets.indexOf("packages/hub-client")).toBeLessThan(targets.indexOf("apps/daemon"));
    expect(targets.indexOf("packages/release")).toBeLessThan(targets.indexOf("packages/contracts"));

  });

  it("[P1] builds the native Hub SDK and compat consumer from a workspace without dist", () => {
    const sandbox = createSandbox();
    const directories = ["packages/release", "packages/contracts", "packages/hub-client"];
    const packageDirectories = new Map(directories.map((directory) => [packageName(readJson(`${directory}/package.json`)), directory]));
    const link = (source: string, target: string) => {
      mkdirSync(dirname(target), { recursive: true });
      symlinkSync(realpathSync(source), target, process.platform === "win32" ? "junction" : "dir");
    };
    try {
      writeFileSync(join(sandbox, "package.json"), JSON.stringify({ private: true, packageManager: readJsonObject("package.json").packageManager }));
      writeFileSync(join(sandbox, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n  - apps/*\n");
      // Reuse installed external tools only; every workspace dependency resolves to fresh sandbox sources.
      link(join(workspaceRoot, "node_modules/.pnpm"), join(sandbox, "node_modules/.pnpm"));
      link(join(workspaceRoot, "node_modules/@types/node"), join(sandbox, "node_modules/@types/node"));
      for (const directory of directories) {
        const source = join(workspaceRoot, directory);
        const target = join(sandbox, directory);
        cpSync(source, target, {
          recursive: true,
          filter: (path) => !["dist", "node_modules", "tests"].some((entry) => path === join(source, entry) || path.startsWith(`${join(source, entry)}/`)),
        });
        const manifest = readJsonObject(`${directory}/package.json`);
        for (const field of ["dependencies", "devDependencies"]) {
          for (const [name, specifier] of Object.entries((manifest[field] ?? {}) as JsonObject)) {
            const workspaceDirectory = packageDirectories.get(name);
            link(typeof specifier === "string" && specifier.startsWith("workspace:") && workspaceDirectory != null
              ? join(sandbox, workspaceDirectory)
              : join(source, "node_modules", name), join(target, "node_modules", name));
          }
        }
        link(join(source, "node_modules", ".bin"), join(target, "node_modules", ".bin"));
      }
      const consumer = join(sandbox, "apps/daemon");
      mkdirSync(join(consumer, "src"), { recursive: true });
      writeFileSync(join(consumer, "package.json"), JSON.stringify({
        name: "@open-design/daemon", type: "module", dependencies: { "@design-loom/hub-client": "workspace:*" },
        scripts: { build: "tsc -p tsconfig.json && node dist/index.js" },
      }));
      writeFileSync(join(consumer, "tsconfig.json"), JSON.stringify({
        compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", target: "ES2024", outDir: "dist", rootDir: "src", strict: true, skipLibCheck: true, types: ["node"] },
        include: ["src/**/*.ts"],
      }));
      writeFileSync(join(consumer, "src/index.ts"), [
        'import assert from "node:assert/strict";',
        'import { realpathSync } from "node:fs";',
        'import { dirname, resolve } from "node:path";',
        'import { fileURLToPath } from "node:url";',
        'import { manifestDigest, type HubConnection } from "@design-loom/hub-client";',
        'import { parseArgs, ShimError } from "@design-loom/hub-client/commands";',
        'import { isResourceKind } from "@design-loom/hub-client/protocol";',
        'import { sha256Hex } from "@design-loom/hub-client/manifest";',
        'const connection: HubConnection = { apiUrl: "https://fixture.invalid", controlKey: null, workspaceId: null, invocationSource: "cold-bootstrap-witness" };',
        'assert.equal(connection.invocationSource, "cold-bootstrap-witness");',
        'const sdkRoot = realpathSync(resolve(process.cwd(), "../../packages/hub-client/dist"));',
        'for (const entry of ["@design-loom/hub-client", "@design-loom/hub-client/commands", "@design-loom/hub-client/protocol", "@design-loom/hub-client/manifest"]) assert.equal(dirname(fileURLToPath(import.meta.resolve(entry))), sdkRoot);',
        'assert.equal(manifestDigest([]), `sha256:${sha256Hex("")}`);',
        'assert.deepEqual(parseArgs(["project", "--json"], new Set()), { positionals: ["project"], flags: { json: true } });',
        'assert.equal(ShimError.notSupported("fixture").status, 501);',
        'assert.equal(isResourceKind("project"), true);',
        'console.log("native Hub SDK consumer: index/compat/protocol/manifest verified");',
      ].join("\n"));
      link(join(sandbox, "packages/hub-client"), join(consumer, "node_modules/@design-loom/hub-client"));
      for (const dependency of ["typescript", "@types/node", ".bin"]) {
        link(join(workspaceRoot, "packages/hub-client/node_modules", dependency), join(consumer, "node_modules", dependency));
      }
      for (const directory of [...directories, "apps/daemon"]) expect(existsSync(join(sandbox, directory, "dist"))).toBe(false);
      const timingPath = join(sandbox, "timings.jsonl");
      const result = runSync("postinstall build (native Hub SDK consumer)", process.execPath, [join(sandbox, "scripts/postinstall.mjs"), "build"], Math.ceil(90_000 * (T.xlong / 60_000)), {
        cwd: sandbox,
        env: {
          ...process.env,
          OPEN_DESIGN_POSTINSTALL_ENTRY: undefined, OPEN_DESIGN_POSTINSTALL_PLAN_PATH: undefined, OPEN_DESIGN_POSTINSTALL_RECEIPT_PATH: undefined,
          OPEN_DESIGN_POSTINSTALL_TARGETS: '["apps/daemon"]', OPEN_DESIGN_POSTINSTALL_CONCURRENCY: "2", OPEN_DESIGN_POSTINSTALL_TIMING_PATH: timingPath,
        },
      });
      expect(result.status, describeSync(result)).toBe(0);
      expect(result.stdout).toContain("native Hub SDK consumer: index/compat/protocol/manifest verified");
      expect(readTimingEvents(timingPath).filter(({ operation }) => operation === "workspace-build").map(({ target, status }) => ({ target, status })))
        .toEqual([...directories, "apps/daemon"].map((target) => ({ target, status: "success" })));
      for (const entry of ["index", "compat", "protocol", "manifest"]) {
        for (const extension of ["js", "d.ts"]) expect(existsSync(join(sandbox, "packages/hub-client/dist", `${entry}.${extension}`))).toBe(true);
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 120_000);

  it("[P2] skips absent tsconfig targets in partial install contexts on the default path", () => {
    const sandbox = createSandbox();
    try {
      writeTarget(sandbox, "packages/release", { name: "@open-design/release" });
      writeTarget(sandbox, "packages/contracts", {
        dependencies: { "@open-design/release": "workspace:*" },
        name: "@open-design/contracts",
      });
      writeTarget(sandbox, "packages/components", {
        dependencies: { "@open-design/contracts": "workspace:*" },
        name: "@open-design/components",
      });
      writeTarget(sandbox, "apps/daemon", { name: "@open-design/daemon", tsconfig: false });
      const invocationLog = writePnpmStub(sandbox);

      const result = runFixturePostinstall(sandbox, { OPEN_DESIGN_POSTINSTALL_CONCURRENCY: "" });
      expect(result.status, String(result.stderr)).toBe(0);
      expect(result.stdout).toContain("postinstall: dependency-aware parallel build enabled (concurrency=1)");
      expect(result.stdout).toContain("postinstall: skipping apps/daemon (no tsconfig.json in this context)");

      const events = readStubEvents(invocationLog);
      expect(events.filter((event) => event.event === "start").map((event) => event.target)).toEqual([
        "packages/release",
        "packages/contracts",
        "packages/components",
      ]);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("[P2] preserves workspace dependency ordering when postinstall builds in parallel", () => {
    const sandbox = createSandbox();
    try {
      writeTarget(sandbox, "packages/release", { name: "@open-design/release" });
      writeTarget(sandbox, "packages/contracts", {
        dependencies: { "@open-design/release": "workspace:*" },
        name: "@open-design/contracts",
      });
      writeTarget(sandbox, "packages/components", {
        dependencies: { "@open-design/contracts": "workspace:*" },
        name: "@open-design/components",
      });
      writeTarget(sandbox, "packages/diagnostics", { name: "@open-design/diagnostics" });
      const invocationLog = writePnpmStub(sandbox);

      const result = runFixturePostinstall(sandbox, { OPEN_DESIGN_POSTINSTALL_CONCURRENCY: "2" });
      expect(result.status, String(result.stderr)).toBe(0);
      expect(result.stdout).toContain("postinstall: dependency-aware parallel build enabled (concurrency=2)");

      const events = readStubEvents(invocationLog);
      expect(eventIndex(events, "done", "packages/release")).toBeLessThan(eventIndex(events, "start", "packages/contracts"));
      expect(eventIndex(events, "done", "packages/contracts")).toBeLessThan(eventIndex(events, "start", "packages/components"));
      expect(events.filter((event) => event.event === "start").map((event) => event.target)).toContain("packages/diagnostics");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("[P2] records optional postinstall timings without changing the build closure", () => {
    const sandbox = createSandbox();
    try {
      writeTarget(sandbox, "packages/release", { name: "@open-design/release" });
      writeTarget(sandbox, "tools/dev", {
        dependencies: { "@open-design/release": "workspace:*" },
        name: "@open-design/tools-dev",
      });
      const invocationLog = writePnpmStub(sandbox);
      const timingPath = join(sandbox, "observations", "postinstall.jsonl");

      const result = runFixturePostinstall(sandbox, {
        OPEN_DESIGN_POSTINSTALL_PHASE: "build",
        OPEN_DESIGN_POSTINSTALL_TARGETS: '["tools/dev"]',
        OPEN_DESIGN_POSTINSTALL_TIMING_PATH: timingPath,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      expect(readStubEvents(invocationLog).filter((event) => event.event === "start").map((event) => event.target))
        .toEqual(["packages/release", "tools/dev"]);

      const timings = readTimingEvents(timingPath);
      expect(timings.map(({ operation, target, status }) => ({ operation, target, status }))).toEqual([
        { operation: "workspace-build", status: "success", target: "packages/release" },
        { operation: "workspace-build", status: "success", target: "tools/dev" },
        { operation: "workspace-build-closure", status: "success", target: undefined },
        { operation: "postinstall", status: "success", target: undefined },
      ]);
      expect(timings.every((event) => event.schemaVersion === 1 && event.phase === "build")).toBe(true);
      expect(timings.every((event) => event.durationMs >= 0 && Number.isFinite(event.durationMs))).toBe(true);
      expect(timings.every((event) => !Number.isNaN(Date.parse(event.startedAt)))).toBe(true);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("[P2] does not fail postinstall when optional timing storage is unavailable", () => {
    const sandbox = createSandbox();
    try {
      writeTarget(sandbox, "packages/release", { name: "@open-design/release" });
      writePnpmStub(sandbox);
      const timingPath = join(sandbox, "timing-directory");
      mkdirSync(timingPath);

      const result = runFixturePostinstall(sandbox, {
        OPEN_DESIGN_POSTINSTALL_PHASE: "build",
        OPEN_DESIGN_POSTINSTALL_TIMING_PATH: timingPath,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      expect(result.stderr).toContain("could not write optional timing data");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it.each([undefined, "[]"])("[P2] retains native-addon validation with install build scope %s", (scope) => {
    const sandbox = createSandbox();
    try {
      writeTarget(sandbox, "apps/daemon", { name: "@open-design/daemon", tsconfig: false });
      const addonDirectory = join(sandbox, "apps/daemon/node_modules/better-sqlite3");
      mkdirSync(addonDirectory, { recursive: true });
      writeFileSync(join(addonDirectory, "package.json"), '{"name":"better-sqlite3","main":"index.cjs"}\n');
      writeFileSync(
        join(addonDirectory, "index.cjs"),
        'const error = new Error("native ABI mismatch"); error.code = "ERR_DLOPEN_FAILED"; throw error;\n',
      );
      const invocationLog = writePnpmStub(sandbox);

      const result = runFixturePostinstall(sandbox, { OPEN_DESIGN_POSTINSTALL_TARGETS: scope });
      expect(result.status, String(result.stderr)).toBe(0);
      expect(result.stdout).toContain("postinstall: rebuilding better-sqlite3");
      expect(readStubEvents(invocationLog)).toContainEqual({
        args: ["--filter", "@open-design/daemon", "rebuild", "better-sqlite3"],
        event: "start",
        target: "",
      });
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
