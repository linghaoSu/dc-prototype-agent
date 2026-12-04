// #24a — governance of the `@ts-nocheck` `apps/daemon/src/server.ts`:
// (1) pnpm guard's "server.ts swallowed catch" rule: a catch that only logs,
//     or does nothing, is a silent failure unless it carries an explicit
//     `guard:swallow-ok <reason>` marker;
// (2) scripts/check-server-scope.ts: the tsc "Cannot find name" family over a
//     probe copy of the file without its directive, mapped back to the
//     original's lines.

import { describe, expect, test } from "vitest";

import { subprocessExitFoldViolations, swallowedCatchFindings, swallowedCatchViolations } from "../../../scripts/guard.ts";
import { SERVER_SCOPE_DIGEST_INPUTS, serverScopeGuardPlan, stripTsNocheck, undefinedNameDiagnostics } from "../../../scripts/check-server-scope.ts";

describe("server.ts swallowed catch guard (#24a)", () => {
  test("flags empty and console-only catch blocks with their line, and nothing else", () => {
    const source = [
      "async function run() {",
      "  try { a(); } catch (err) { console.warn('[x] failed', err); }", // 2: console-only
      "  try { b(); } catch { /* best effort */ }",                        // 3: empty
      "  try { c(); } catch (err) { console.error(err); console.log('again'); }", // 4: console-only
      "  try { d(); } catch (err) { design.runs.emit(run, 'diagnostic', { type: 'd_failed' }); }",
      "  try { e(); } catch (err) { console.warn(err); throw err; }",
      "  try { f(); } catch (err) { return sendApiError(res, 500, 'X', String(err)); }",
      "  try { g(); } catch (err) { recorded = err; }",
      "  try { h(); } catch (err) { void reject(err); }",
      "  try { i(); } catch (err) { /* guard:swallow-ok the run may already be finalized */ console.warn(err); }",
      "  try { j(); } catch { /* guard:swallow-ok optional cleanup */ }",
      "}",
    ].join("\n");
    expect(swallowedCatchFindings(source)).toEqual([
      { line: 2, shape: "console-only" },
      { line: 3, shape: "empty" },
      { line: 4, shape: "console-only" },
    ]);
    const violations = swallowedCatchViolations(new Map([["apps/daemon/src/server.ts", source]]));
    expect(violations).toHaveLength(3);
    expect(violations[0]).toContain("apps/daemon/src/server.ts:2 catch block is console-only");
    expect(violations[1]).toContain("apps/daemon/src/server.ts:3 catch block is empty");
    expect(violations[1]).toContain("guard:swallow-ok <reason>");
  });

  test("the H2 shape that shipped — a hook whose ReferenceError only reached console.warn — is a violation", () => {
    const source = [
      "const annotateBeforeSuccess = async () => {",
      "  try {",
      "    await annotate(activeDesignSystemId);",
      "  } catch (err) {",
      "    console.warn('[design-components] run-end annotate failed', err);",
      "  }",
      "};",
    ].join("\n");
    expect(swallowedCatchFindings(source)).toEqual([{ line: 4, shape: "console-only" }]);
  });
});

describe("server.ts scope check (#24a)", () => {
  test("keeps only Cannot-find-name diagnostics of the probe and maps lines back to the original file", () => {
    const output = [
      "src/__server-scope-probe.ts(10728,76): error TS2552: Cannot find name 'DesignSystemGitLabRecord'. Did you mean 'DesignSystemGitLabRegistry'?",
      "src/__server-scope-probe.ts(14921,15): error TS2304: Cannot find name 'activeDesignSystemId'.",
      "src/__server-scope-probe.ts(20,3): error TS7006: Parameter 'req' implicitly has an 'any' type.",
      "src/app-config.ts(27,3): error TS2304: Cannot find name 'elsewhere'.",
      "src/__server-scope-probe.ts(30,1): error TS2322: Type 'string' is not assignable to type 'number'.",
    ].join("\n");
    expect(undefinedNameDiagnostics(output, "src/__server-scope-probe.ts", 1)).toEqual([
      { line: 10729, column: 76, code: "TS2552", message: "Cannot find name 'DesignSystemGitLabRecord'. Did you mean 'DesignSystemGitLabRegistry'?" },
      { line: 14922, column: 15, code: "TS2304", message: "Cannot find name 'activeDesignSystemId'." },
    ]);
    expect(undefinedNameDiagnostics("", "src/__server-scope-probe.ts", 1)).toEqual([]);
  });

  test("strips exactly one leading @ts-nocheck line", () => {
    expect(stripTsNocheck("// @ts-nocheck\nimport a from 'a';\n")).toEqual({ source: "import a from 'a';\n", droppedLeadingLines: 1 });
    expect(stripTsNocheck("import a from 'a';\n")).toEqual({ source: "import a from 'a';\n", droppedLeadingLines: 0 });
  });
});

describe("server.ts scope check inside pnpm guard (#45)", () => {
  test("runs locally when server.ts changed, without demanding a contracts build", () => {
    expect(serverScopeGuardPlan({ argv: [], ci: false, stampMatches: false })).toEqual({ action: "run", requireContracts: false });
  });

  test("skips an unchanged server.ts with a pass line", () => {
    expect(serverScopeGuardPlan({ argv: [], ci: false, stampMatches: true })).toEqual({ action: "skip", message: "server.ts scope check passed (unchanged since the last local pass)." });
  });

  test("--with-scope always runs and requires the contracts build, even in CI or with a fresh stamp", () => {
    for (const ci of [false, true]) {
      expect(serverScopeGuardPlan({ argv: ["--with-scope"], ci, stampMatches: true })).toEqual({ action: "run", requireContracts: true });
    }
  });

  test("--with-scope wins over --skip-scope", () => {
    for (const argv of [["--skip-scope", "--with-scope"], ["--with-scope", "--skip-scope"]]) {
      expect(serverScopeGuardPlan({ argv, ci: false, stampMatches: true })).toEqual({ action: "run", requireContracts: true });
    }
  });

  test("the cached pass is invalidated by server.ts, the script, the daemon tsconfig and the lockfile", () => {
    expect(SERVER_SCOPE_DIGEST_INPUTS.map((file) => file.split("\\").join("/"))).toEqual([
      "apps/daemon/src/server.ts", "scripts/check-server-scope.ts", "apps/daemon/tsconfig.json", "pnpm-lock.yaml",
    ]);
  });

  test("--skip-scope and CI never stay silent about it", () => {
    const skipped = serverScopeGuardPlan({ argv: ["--skip-scope"], ci: false, stampMatches: false });
    expect(skipped).toMatchObject({ action: "skip" });
    expect(skipped.action === "skip" && skipped.message).toMatch(/NOT checked.*pnpm guard --with-scope/);
    const ci = serverScopeGuardPlan({ argv: [], ci: true, stampMatches: false });
    expect(ci.action === "skip" && ci.message).toMatch(/validate:static runs it as its own step/);
  });
});

describe("subprocess exit folding guard (#26a)", () => {
  // Assembled so this file does not itself contain the pattern the guard scans for.
  const fold = "?" + "? 1";
  test("flags a test helper that turns a killed or unstartable child into exit 1", () => {
    const sources = new Map([
      ["apps/daemon/tests/a.test.ts", `    return { code: failed.code ${fold}, stdout };\n`],
      ["e2e/tests/b.test.ts", `  status = failure.status ${fold};\n`],
    ]);
    expect(subprocessExitFoldViolations(sources)).toEqual([
      "apps/daemon/tests/a.test.ts:1 folds a failed subprocess into exit 1 (`?? 1`); use exitCodeOrThrow / exitStatusOrThrow or the runSubprocess / runAsync helpers",
      "e2e/tests/b.test.ts:1 folds a failed subprocess into exit 1 (`?? 1`); use exitCodeOrThrow / exitStatusOrThrow or the runSubprocess / runAsync helpers",
    ]);
  });

  test("leaves a fake CLI reporting its own exit, comments and other defaults alone", () => {
    const sources = new Map([["apps/daemon/tests/c.test.ts", [
      `    process.exit(init.status ${fold});`,
      ` * \`failed.code ${fold}\` turned those into exit 1`,
      `// status ${fold} was the bug`,
      "  const retries = options.count ?? 1;",
      "  return { code: exitCodeOrThrow(failed, 'od CLI') };",
    ].join("\n")]]);
    expect(subprocessExitFoldViolations(sources)).toEqual([]);
  });
});
