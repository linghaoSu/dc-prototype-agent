// #24a — scope-reference check for `apps/daemon/src/server.ts`.
//
// The file is `// @ts-nocheck`, so tsc never tells us when a closure reads a
// name that is not in scope; the first report is a `ReferenceError` in
// production, usually inside a try/catch that turns it into a feature that
// quietly stopped (H2's run-end backfill, cefdde6176). This script copies the
// file without the directive into a sibling probe module, type-checks ONLY
// that module (same tsconfig, imports resolve as before, ~13 s), and keeps the
// "Cannot find name" family of diagnostics — TS2304, TS2552, TS2663 — pinned
// at zero. Every other error class the file would produce (implicit any,
// assignability, …) is the long-standing debt #24b will repay by splitting the
// file; this check does not count them.
//
// Runs from `.gitlab-ci.yml` validate:static; locally:
//   pnpm exec tsx scripts/check-server-scope.ts
// `pnpm guard` also runs it whenever server.ts (or this script) changed since
// the last local pass (stamp under `.tmp/guard/`), so a merge that leaves a
// silent undefined name is caught before CI. `pnpm guard --with-scope` forces
// it, `--skip-scope` skips it with a notice. See `serverScopeGuardPlan`.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = path.resolve(import.meta.dirname, "..");
const PACKAGE_DIR = "apps/daemon";
const SOURCE = "src/server.ts";
const PROBE = "src/__server-scope-probe.ts";
const PROBE_TSCONFIG = "tsconfig.__server-scope-probe.json";
/** tsc codes that mean "this identifier does not exist in scope". */
export const UNDEFINED_NAME_CODES = new Set(["TS2304", "TS2552", "TS2663"]);

export interface UndefinedNameDiagnostic {
  /** 1-based line in the ORIGINAL file (the probe drops the directive line). */
  line: number;
  column: number;
  code: string;
  message: string;
}

/**
 * The undefined-name diagnostics tsc reported for the probe file, mapped back
 * to the original file's lines. Lines about other files are ignored: the probe
 * drags the whole import graph through the checker, and those files are already
 * checked by `pnpm typecheck`.
 */
export function undefinedNameDiagnostics(tscOutput: string, probePath: string, droppedLeadingLines: number): UndefinedNameDiagnostic[] {
  const out: UndefinedNameDiagnostic[] = [];
  const escaped = probePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${escaped}\\((\\d+),(\\d+)\\): error (TS\\d+): (.*)$`, "u");
  for (const rawLine of tscOutput.split(/\r?\n/u)) {
    const match = re.exec(rawLine.trim());
    if (!match || !UNDEFINED_NAME_CODES.has(match[3]!)) continue;
    out.push({ line: Number(match[1]) + droppedLeadingLines, column: Number(match[2]), code: match[3]!, message: match[4]! });
  }
  return out;
}

/** Strips a leading `// @ts-nocheck` line; returns the remaining source and how many lines were dropped. */
export function stripTsNocheck(source: string): { source: string; droppedLeadingLines: number } {
  const lines = source.split("\n");
  if (/^\s*\/\/\s*@ts-nocheck\b/u.test(lines[0] ?? "")) return { source: lines.slice(1).join("\n"), droppedLeadingLines: 1 };
  return { source, droppedLeadingLines: 0 };
}

export async function checkServerScope(root: string = repoRoot): Promise<boolean> {
  const packageRoot = path.join(root, PACKAGE_DIR);
  const sourcePath = path.join(packageRoot, SOURCE);
  if (!existsSync(sourcePath)) {
    console.log(`server.ts scope check skipped: ${PACKAGE_DIR}/${SOURCE} is gone (the split landed — retire this check).`);
    return true;
  }
  const original = await readFile(sourcePath, "utf8");
  const { source, droppedLeadingLines } = stripTsNocheck(original);
  if (droppedLeadingLines === 0) {
    console.log("server.ts scope check skipped: the file is no longer @ts-nocheck; pnpm typecheck covers it.");
    return true;
  }
  const probePath = path.join(packageRoot, PROBE);
  const tsconfigPath = path.join(packageRoot, PROBE_TSCONFIG);
  const tscBin = path.join(packageRoot, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
  try {
    await writeFile(probePath, source, "utf8");
    await writeFile(tsconfigPath, `${JSON.stringify({
      extends: "./tsconfig.json",
      compilerOptions: { noEmit: true, declaration: false, sourceMap: false, incremental: false },
      include: [PROBE],
    }, null, 2)}\n`, "utf8");
    const started = Date.now();
    const result = spawnSync(tscBin, ["-p", tsconfigPath, "--pretty", "false"], { cwd: packageRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (result.error) {
      console.error(`server.ts scope check could not run tsc: ${result.error.message}`);
      return false;
    }
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const findings = undefinedNameDiagnostics(output, PROBE, droppedLeadingLines);
    const total = (output.match(/error TS\d+/gu) ?? []).length;
    if (findings.length > 0) {
      console.error(`server.ts scope check failed: ${findings.length} undefined name(s) in ${PACKAGE_DIR}/${SOURCE} (tsc would say so if the file were checked):`);
      for (const finding of findings) console.error(`- ${PACKAGE_DIR}/${SOURCE}:${finding.line}:${finding.column} ${finding.code} ${finding.message}`);
      return false;
    }
    console.log(`server.ts scope check passed: 0 undefined names (tsc reported ${total} other diagnostics in the probe graph, not counted) in ${((Date.now() - started) / 1000).toFixed(1)}s.`);
    return true;
  } finally {
    await rm(probePath, { force: true });
    await rm(tsconfigPath, { force: true });
  }
}

/** Local stamp of the last passing scope check (git-ignored `.tmp/`). */
export const SERVER_SCOPE_STAMP = ".tmp/guard/server-scope.sha256";

export type ServerScopeGuardPlan =
  | { action: "run"; requireContracts: boolean }
  | { action: "skip"; message: string };

/**
 * Pure: whether `pnpm guard` runs the server.ts scope check.
 * - `--with-scope` always runs (it wins over `--skip-scope`), and a missing
 *   contracts build is a failure.
 * - `--skip-scope` skips with a notice that names how to run it.
 * - CI skips: validate:static runs the check as its own step after typecheck.
 * - Otherwise it runs only when server.ts changed since the last local pass,
 *   and a missing contracts build is reported as "not checked", not a failure.
 */
export function serverScopeGuardPlan(input: { argv: readonly string[]; ci: boolean; stampMatches: boolean }): ServerScopeGuardPlan {
  if (input.argv.includes("--with-scope")) return { action: "run", requireContracts: true };
  if (input.argv.includes("--skip-scope")) {
    return { action: "skip", message: "server.ts scope NOT checked (--skip-scope); run `pnpm guard --with-scope` before merging server.ts changes." };
  }
  if (input.ci) return { action: "skip", message: "server.ts scope check skipped in CI: validate:static runs it as its own step." };
  if (input.stampMatches) return { action: "skip", message: "server.ts scope check passed (unchanged since the last local pass)." };
  return { action: "run", requireContracts: false };
}

/**
 * Files the check's verdict depends on: server.ts, this script, the compiler
 * settings the probe extends, and the lockfile (which pins tsc and the
 * declarations server.ts imports).
 */
export const SERVER_SCOPE_DIGEST_INPUTS = [path.join(PACKAGE_DIR, SOURCE), "scripts/check-server-scope.ts", path.join(PACKAGE_DIR, "tsconfig.json"), "pnpm-lock.yaml"];

/** Digest of {@link SERVER_SCOPE_DIGEST_INPUTS}; a missing input hashes as "missing". */
export async function serverScopeDigest(root: string = repoRoot): Promise<string> {
  const hash = createHash("sha256");
  for (const file of SERVER_SCOPE_DIGEST_INPUTS) {
    const full = path.join(root, file);
    hash.update(file).update("\0").update(existsSync(full) ? await readFile(full) : "missing").update("\0");
  }
  return hash.digest("hex");
}

/** The `pnpm guard` entry: applies the plan, records a passing local run. */
export async function checkServerScopeForGuard(root: string = repoRoot, argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const stampPath = path.join(root, SERVER_SCOPE_STAMP);
  const digest = await serverScopeDigest(root);
  const stamp = existsSync(stampPath) ? (await readFile(stampPath, "utf8")).trim() : "";
  const plan = serverScopeGuardPlan({ argv, ci: Boolean(env.CI || env.GITLAB_CI), stampMatches: stamp === digest });
  if (plan.action === "skip") {
    console.log(plan.message);
    return true;
  }
  if (!existsSync(path.join(root, "packages/contracts/dist/index.d.ts"))) {
    const message = "server.ts scope NOT checked: build contracts first (`pnpm --filter @open-design/contracts build`), then rerun `pnpm guard --with-scope`.";
    if (plan.requireContracts) { console.error(message); return false; }
    console.warn(message);
    return true;
  }
  const ok = await checkServerScope(root);
  if (ok) {
    await mkdir(path.dirname(stampPath), { recursive: true });
    await writeFile(stampPath, `${digest}\n`, "utf8");
  }
  return ok;
}

const isMain = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (isMain) {
  checkServerScope().then((ok) => { process.exitCode = ok ? 0 : 1; }, (error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
