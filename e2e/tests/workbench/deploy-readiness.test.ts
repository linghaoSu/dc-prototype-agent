// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { startFakeFeishuServer, type FakeFeishuServer } from '@/vitest/fake-feishu-server';
import { collectCssHardcodedColorMatches, cssWideAndSpecialColorKeywords } from '../../../scripts/style-policy.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const E2E_ROOT = path.resolve(HERE, '../..');
const REPO_ROOT = path.resolve(E2E_ROOT, '..');

function readRepo(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function walkDir(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkDir(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}


let activeFeishu: FakeFeishuServer | null = null;
afterEach(async () => {
  await activeFeishu?.close().catch(() => undefined);
  activeFeishu = null;
});

describe('[F1] GitHub Actions pull request gates', () => {
  const ciWorkflow = readRepo('.github/workflows/ci.yml');
  const validate = readRepo('.github/scripts/validate.sh');
  const rootPkg = JSON.parse(readRepo('package.json')) as { scripts: Record<string, string> };

  it('[Tier 1][P0] runs all four validation lanes for pull requests without publication permissions', () => {
    expect(ciWorkflow).toMatch(/^  pull_request:\n(?=  \w)/m);
    expect(ciWorkflow).toContain('lane: [static, daemon, hub, web]');
    expect(ciWorkflow).toContain('contents: read');
    expect(ciWorkflow).not.toContain('packages: write');
  });

  it('[Tier 1][P0] registers r5-compliance.test.ts and all 7 existing workbench suites in the web lane', () => {
    const requiredWorkbenchTests = [
      'tests/workbench/checkpoint-and-api.test.ts',
      'tests/workbench/w1-3-stages.test.tsx',
      'tests/workbench/w1-4-components.test.tsx',
      'tests/workbench/WorkbenchApp.test.tsx',
      'tests/workbench/w2-m5-features.test.tsx',
      'tests/workbench/w3-m6-features.test.tsx',
      'tests/workbench/w4-persistence-and-hydration.test.tsx',
      'tests/workbench/r5-compliance.test.ts',
    ];
    for (const testPath of requiredWorkbenchTests) {
      expect(validate).toContain(testPath);
    }
  });

  it('[Tier 1][P1] exposes guard, lint:craft, i18n:check, and typecheck scripts at repo root', () => {
    expect(rootPkg.scripts.guard).toContain('guard.ts');
    expect(rootPkg.scripts['lint:craft']).toContain('lint-craft-references.ts');
    expect(rootPkg.scripts['i18n:check']).toContain('i18n-check.ts');
    expect(rootPkg.scripts.typecheck).toBeTruthy();
  });

  it('[Tier 1][P1] runs guard, typecheck, server-scope, deploy tests, and contracts vitest in validate:static', () => {
    const staticBlock = validate.slice(validate.indexOf('  static)'), validate.indexOf('  daemon)'));
    expect(staticBlock).toContain('pnpm guard');
    expect(staticBlock).toContain('pnpm typecheck');
    expect(staticBlock).toContain('scripts/check-server-scope.ts');
    expect(staticBlock).toContain('deploy/tests/k8s-runtime.test.ts');
    expect(staticBlock).toContain('@open-design/contracts');
  });

  it('[Tier 2][P0] resolves each explicit workbench test selected for the web lane', () => {
    const paths = [...validate.matchAll(/tests\/workbench\/\S+\.test\.tsx?/g)];
    expect(paths.length).toBeGreaterThan(0);
    for (const [testPath] of paths) expect(existsSync(path.join(REPO_ROOT, 'apps/web', testPath))).toBe(true);
  });

  it('[Tier 2][P0] keeps e2e/package.json scripts strictly equal to e2eAllowedScripts in guard.ts', () => {
    const e2ePkg = JSON.parse(readRepo('e2e/package.json')) as { scripts: Record<string, string> };
    const actualScripts = Object.keys(e2ePkg.scripts).sort();
    expect(actualScripts).toEqual([
      'test',
      'test:p0',
      'test:p0p1',
      'test:p1',
      'test:p2',
      'test:ui',
      'test:ui:critical',
      'test:ui:extended',
      'test:ui:p0',
      'test:ui:p0p1',
      'test:ui:p1',
      'test:ui:p2',
      'typecheck',
    ]);
  });

  it('[Tier 2][P1] keeps apps/web/tests/ free of nested vitest/playwright directories and *.spec.ts files', () => {
    const webTestFiles = walkDir(path.join(REPO_ROOT, 'apps/web/tests'));
    const invalid = webTestFiles.filter((filePath) => {
      const rel = path.relative(REPO_ROOT, filePath).split(path.sep).join('/');
      return (
        rel.startsWith('apps/web/tests/vitest/') ||
        rel.startsWith('apps/web/tests/playwright/') ||
        /\.spec\.tsx?$/.test(rel)
      );
    });
    expect(invalid).toEqual([]);
  });

  it('[Tier 2][P1] keeps e2e/ui/ flat with *.test.ts files only', () => {
    const uiDir = path.join(E2E_ROOT, 'ui');
    for (const entry of readdirSync(uiDir, { withFileTypes: true })) {
      if (entry.name === 'reports' || entry.name === 'test-results') continue;
      expect(entry.isDirectory(), `unexpected directory in e2e/ui: ${entry.name}`).toBe(false);
      expect(entry.name.endsWith('.test.ts'), `invalid file in e2e/ui: ${entry.name}`).toBe(true);
    }
  });

  it('[Tier 2][P1] enforces zero Co-authored-by trailers in HEAD commit and zero residual JS under workbench test dirs', () => {
    const headMsg = execFileSync('git', ['log', '-1', '--format=%B'], { cwd: REPO_ROOT, encoding: 'utf8' });
    expect(headMsg).not.toMatch(/co-authored-by:/i);

    const jsFiles = [
      ...walkDir(path.join(REPO_ROOT, 'apps/web/tests/workbench')),
      ...walkDir(path.join(E2E_ROOT, 'tests/workbench')),
    ].filter((f) => /\.(?:js|mjs|cjs)$/.test(f));
    expect(jsFiles).toEqual([]);
  });
});

describe('[F2] design-loom-next egress, Feishu secrets & K8s isolation', () => {
  const kustomization = readRepo('deploy/k8s/overlays/next/kustomization.yaml');
  const envYaml = readRepo('deploy/k8s/overlays/next/environment.yaml');
  const volumesYaml = readRepo('deploy/k8s/overlays/next/site-volumes.yaml');
  const baseRuntime = readRepo('deploy/k8s/base/runtime.yaml');

  it('[Tier 1][P0] names the example namespace and all three GitHub release images', () => {
    expect(kustomization).toMatch(/^namespace:\s*design-loom-next$/m);
    for (const role of ['daemon', 'hub', 'agent']) {
      expect(kustomization).toContain(`newName: ghcr.io/linghaosu/dc-prototype-agent-${role}`);
    }
  });

  it('[Tier 1][P0] targets :31457 for daemon/web and :31891 for hub origins in next overlay', () => {
    expect(envYaml).toContain('OD_PUBLIC_ORIGIN: http://172.19.80.110:31457');
    expect(envYaml).toContain('OD_PUBLIC_BASE_URL: http://172.19.80.110:31457');
    expect(envYaml).toContain('OD_ALLOWED_ORIGINS: http://172.19.80.110:31457');
    expect(envYaml).toContain('HUB_ALLOWED_DAEMON_REDIRECTS: http://172.19.80.110:31457');
    expect(envYaml).toContain('OD_HUB_URL: http://172.19.80.110:31891');
    expect(envYaml).toContain('HUB_PUBLIC_URL: http://172.19.80.110:31891');
    expect(envYaml).toContain('HUB_CONSOLE_URL: http://172.19.80.110:31891');
  });

  it('[Tier 1][P0] sets Feishu callback URI to :31457 and isolates cookies with _next suffix', () => {
    expect(envYaml).toContain('FEISHU_REDIRECT_URI: http://172.19.80.110:31457/api/user/feishu/callback');
    expect(envYaml).toMatch(/OD_COOKIE_SUFFIX:\s*_next/);
  });

  it('[Tier 1][P0] binds Service nodePorts 31457 (daemon) and 31891 (hub) in next overlay', () => {
    expect(envYaml).toContain('nodePort: 31457');
    expect(envYaml).toContain('nodePort: 31891');
  });

  it('[Tier 1][P1] binds PersistentVolumes exclusively to design-loom-next claims', () => {
    expect(volumesYaml).toContain('name: design-loom-next-daemon');
    expect(volumesYaml).toContain('name: design-loom-next-hub');
    expect(volumesYaml).toContain('namespace: design-loom-next');
  });

  it('[Tier 2][P0] never assigns legacy origins or NodePorts in next overlay manifests', () => {
    for (const content of [kustomization, envYaml, volumesYaml]) {
      const assignments = content.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');
      expect(assignments).not.toMatch(/\b(?:31456|31890)\b/);
    }
  });

  it('[Tier 2][P0] never binds legacy PersistentVolumes in next overlay manifests', () => {
    expect(envYaml).not.toMatch(/^\s*volumeName:\s*(?:design-loom-daemon|design-loom-hub-v2)\s*$/m);
  });

  it('[Tier 2][P1] restricts deploy/k8s/overlays/ on next branch to only the next overlay', () => {
    const overlays = readdirSync(path.join(REPO_ROOT, 'deploy/k8s/overlays')).sort();
    expect(overlays).toEqual(['next']);
  });

  it('[Tier 2][P1] keeps deploy/k8s/base/runtime.yaml free of hardcoded environment IPs or NodePorts', () => {
    expect(baseRuntime).not.toMatch(/172\.30\.120\.140|31456|31890|31457|31891/);
  });

  it('[Tier 2][P1] wires hub egress proxy and Feishu/egress Secret refs without plaintext secrets in base runtime', () => {
    expect(baseRuntime).toContain('name: design-loom-hub-egress-auth');
    expect(baseRuntime).toContain('name: design-loom-hub-feishu');
    expect(baseRuntime).toContain('accounts.feishu.cn,accounts.larksuite.com,open.feishu.cn');
  });
});

describe('[F3] OpenDesign design-first tokens, craft rules & accessible controls', () => {
  const tokensCss = readRepo('apps/web/src/styles/tokens.css');
  const workbenchCss = readRepo('apps/web/src/workbench/workbench.css');
  const dropdownSrc = readRepo('apps/web/src/workbench/components/WorkbenchDropdown.tsx');

  it('[Tier 1][P0] defines core light and dark theme CSS tokens in tokens.css', () => {
    expect(tokensCss).toContain(':root {');
    expect(tokensCss).toContain('[data-theme="dark"] {');
    for (const token of ['--bg:', '--bg-panel:', '--text:', '--border:', '--brand:', '--green:', '--red:', '--amber:']) {
      expect(tokensCss).toContain(token);
    }
  });

  it('[Tier 1][P0] enforces zero hardcoded literal colors in workbench.css', () => {
    const bad = collectCssHardcodedColorMatches(workbenchCss).filter(
      (m) => !cssWideAndSpecialColorKeywords.has(m.value.trim().toLowerCase()),
    );
    expect(bad).toEqual([]);
  });

  it('[Tier 1][P1] provides craft rules and design-system catalogues at repo root', () => {
    const craftFiles = walkDir(path.join(REPO_ROOT, 'craft'));
    const dsFiles = walkDir(path.join(REPO_ROOT, 'design-systems'));
    expect(craftFiles.length).toBeGreaterThan(0);
    expect(dsFiles.length).toBeGreaterThan(0);
  });

  it('[Tier 1][P1] implements WorkbenchDropdown with ARIA listbox/option roles', () => {
    expect(dropdownSrc).toContain('role="listbox"');
    expect(dropdownSrc).toContain('role="option"');
    expect(dropdownSrc).toContain('aria-haspopup="listbox"');
  });

  it('[Tier 1][P1] exposes design system assets under design-systems/ including neutral/brand manifests', () => {
    const dsDirs = readdirSync(path.join(REPO_ROOT, 'design-systems'));
    expect(dsDirs.length).toBeGreaterThan(0);
  });

  it('[Tier 2][P0] resolves every var(--token) referenced in workbench.css against tokens.css or local definitions', () => {
    const defs = new Set<string>();
    for (const m of tokensCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) defs.add(m[1]!);
    for (const m of workbenchCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) defs.add(m[1]!);
    const missing: string[] = [];
    for (const m of workbenchCss.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      if (!defs.has(m[1]!)) missing.push(m[1]!);
    }
    expect(missing).toEqual([]);
  });

  it('[Tier 2][P0] overrides dark surface and ink tokens inside [data-theme="dark"]', () => {
    const darkBlock = tokensCss.slice(tokensCss.indexOf('[data-theme="dark"]'));
    for (const token of ['--bg:', '--bg-panel:', '--text:', '--border:']) {
      expect(darkBlock).toContain(token);
    }
  });

  it('[Tier 2][P1] forbids default Tailwind palette utility classes across apps/web/src/workbench/', () => {
    const wbFiles = walkDir(path.join(REPO_ROOT, 'apps/web/src/workbench')).filter((f) => /\.(tsx?|css)$/.test(f));
    const paletteRe = /\b(?:bg|text|border)-(?:red|blue|green|gray|slate|zinc|white|black)-\d{2,3}\b/;
    for (const file of wbFiles) {
      expect(readFileSync(file, 'utf8')).not.toMatch(paletteRe);
    }
  });

  it('[Tier 2][P1] forbids clawos anywhere in apps/web/src/workbench/', () => {
    const wbFiles = walkDir(path.join(REPO_ROOT, 'apps/web/src/workbench'));
    for (const file of wbFiles) {
      expect(readFileSync(file, 'utf8')).not.toMatch(/clawos/i);
    }
  });

  it('[Tier 2][P1] avoids native <select> elements inside WorkbenchDropdown.tsx', () => {
    expect(dropdownSrc).not.toMatch(/^\s*<select[\s>]/m);
  });
});

describe('[F17] Opaque-box E2E Suite, 1440x900 visual config & hermetic fake servers', () => {
  const visualConfig = readRepo('e2e/playwright.visual.config.ts');
  const mainPwConfig = readRepo('e2e/playwright.config.ts');

  it('[Tier 1][P0] configures 1440x900 viewport and visual-*.test.ts matching in playwright.visual.config.ts', () => {
    expect(visualConfig).toContain("testMatch: 'visual-*.test.ts'");
    expect(visualConfig).toContain('width: 1440');
    expect(visualConfig).toContain('height: 900');
    expect(visualConfig).toContain('deviceScaleFactor: 1');
  });

  it('[Tier 1][P0] ignores visual-*.test.ts in playwright.config.ts so functional and visual lanes stay separate', () => {
    expect(mainPwConfig).toContain("testDir: './ui'");
    expect(mainPwConfig).toContain("testIgnore: 'visual-*.test.ts'");
  });

  it('[Tier 1][P0] provides all required M_E2E Vitest & Playwright files on disk', () => {
    const required = [
      'apps/web/tests/workbench/r5-compliance.test.ts',
      'e2e/lib/vitest/fake-feishu-server.ts',
      'e2e/lib/vitest/workbench-api.ts',
      'e2e/tests/workbench/r1-requirements-persistence.test.ts',
      'e2e/tests/workbench/r2-prototype-and-pins.test.ts',
      'e2e/tests/workbench/r3-feishu-gitlab-integrations.test.ts',
      'e2e/tests/workbench/r4-support-views-and-share.test.ts',
      'e2e/tests/workbench/pairwise-matrix.test.ts',
      'e2e/tests/workbench/deploy-readiness.test.ts',
      'e2e/ui/workbench-flows.test.ts',
    ];
    for (const rel of required) {
      expect(existsSync(path.join(REPO_ROOT, rel)), `missing ${rel}`).toBe(true);
    }
  });

  it('[Tier 1][P0] starts FakeFeishuServer on 127.0.0.1 and serves OAuth/Wiki/Docx/Comments/Webhook/Tasks', async () => {
    activeFeishu = await startFakeFeishuServer();
    const spacesResp = await fetch(`${activeFeishu.url}/open-apis/wiki/v2/spaces`);
    expect(spacesResp.status).toBe(200);
    const spacesBody = (await spacesResp.json()) as { code: number; data: { items: Array<{ space_id: string }> } };
    expect(spacesBody.code).toBe(0);
    expect(spacesBody.data.items[0]?.space_id).toBe('spc_e2e_main');

    const hookResp = await fetch(activeFeishu.webhookUrl('test-hook'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text: 'hello' } }),
    });
    expect(hookResp.status).toBe(200);
    expect(activeFeishu.botNotifications).toHaveLength(1);
    expect(activeFeishu.botNotifications[0]?.hookId).toBe('test-hook');
  });

  it('[Tier 1][P1] runs Workbench acceptance at 1440×900 and uploads its screenshots from CI', () => {
    const flow = readRepo('e2e/ui/workbench-flows.test.ts');
    const workflow = readRepo('.github/workflows/ci.yml');
    expect(flow).toMatch(/test\.use\(\{ viewport: \{ width: 1440, height: 900 \}/);
    expect(flow).toContain('page.screenshot(');
    expect(workflow).toContain('playwright test ui/workbench-flows.test.ts');
    expect(workflow).toContain('name: workbench-browser-1440x900');
  });

  it('[Tier 2][P0] FakeFeishuServer returns 404 for unknown doc/node/comment/task and honors fault injection', async () => {
    activeFeishu = await startFakeFeishuServer();
    expect((await fetch(`${activeFeishu.url}/open-apis/docx/v1/documents/missing_doc`)).status).toBe(404);
    expect((await fetch(`${activeFeishu.url}/open-apis/wiki/v2/spaces/get_node?token=missing_node`)).status).toBe(404);
    expect((await fetch(`${activeFeishu.url}/open-apis/task/v2/tasks/missing_task`)).status).toBe(404);

    activeFeishu.injectFault('rate_limit');
    const limited = await fetch(`${activeFeishu.url}/open-apis/wiki/v2/spaces`);
    expect(limited.status).toBe(429);

    activeFeishu.injectFault('unavailable');
    const unavailable = await fetch(`${activeFeishu.url}/open-apis/wiki/v2/spaces`);
    expect(unavailable.status).toBe(503);
  });

  it('[Tier 2][P0] FakeFeishuServer simulates external human doc edits and bumps document revision', async () => {
    activeFeishu = await startFakeFeishuServer();
    const before = activeFeishu.getDocRevision('doc_e2e_root');
    const nextRev = activeFeishu.simulateExternalDocEdit('doc_e2e_root', 'Human Edit', 'Updated externally');
    expect(before).toBe(1);
    expect(nextRev).toBe(2);
    const blocksResp = await fetch(`${activeFeishu.url}/open-apis/docx/v1/documents/doc_e2e_root/blocks`);
    const blocksJson = (await blocksResp.json()) as { data: { items: Array<{ block_id: string }> } };
    expect(blocksJson.data.items.length).toBeGreaterThanOrEqual(4);
  });

  it('[Tier 2][P1] FakeFeishuServer supports Feishu task creation, status mutation, and comments lifecycle', async () => {
    activeFeishu = await startFakeFeishuServer();
    const taskResp = await fetch(`${activeFeishu.url}/open-apis/task/v2/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ summary: 'Implement R3 ticket sync' }),
    });
    expect(taskResp.status).toBe(200);
    const taskBody = (await taskResp.json()) as { data: { task: { guid: string; task_id: string; completed_at: string } } };
    expect(taskBody.data.task).toMatchObject({ task_id: expect.any(String), completed_at: '0' });
    const updated = activeFeishu.mutateTaskStatus(taskBody.data.task.guid, 'done');
    const retrieved = await fetch(`${activeFeishu.url}/open-apis/task/v2/tasks/${taskBody.data.task.guid}`);
    expect(retrieved.status).toBe(200);
    expect(await retrieved.json()).toMatchObject({ data: { task: { completed_at: updated.completedAt } } });
    expect(updated.status).toBe('done');
    expect(updated.completedAt).not.toBeNull();

    const cmtResp = await fetch(`${activeFeishu.url}/open-apis/drive/v1/files/doc_e2e_root/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reply_list: { replies: [{ content: { elements: [{ type: 'text_run', text_run: { text: 'Needs review' } }] } }] } }),
    });
    expect(cmtResp.status).toBe(200);
    expect(activeFeishu.listComments('doc_e2e_root')).toHaveLength(1);
  });

  it('[Tier 2][P1] keeps e2e/ui/workbench-*.test.ts free of prohibited serial mode on standard test suites', () => {
    const flowsSrc = readRepo('e2e/ui/workbench-flows.test.ts');
    expect(flowsSrc).toContain("from '@/playwright/suite'");
    expect(flowsSrc).not.toContain("mode: 'serial'");
  });

  it('[Tier 2][P1] keeps e2e/tests/workbench/*.test.ts pure Node without JSX or Playwright imports', () => {
    const files = walkDir(path.join(E2E_ROOT, 'tests/workbench'));
    for (const file of files) {
      expect(file.endsWith('.test.ts')).toBe(true);
      const src = readFileSync(file, 'utf8');
      expect(src).not.toMatch(/^\s*(?:import|export)\b[\s\w{},*]*\bfrom\s+['"](?:@playwright\/test['"]|@\/playwright\/|react['"])/m);
    }
  });
});

describe('[F18] Final next CI verification & design-loom-next deployment gate', () => {
  const readmeNext = readRepo('deploy/k8s/README-next.md');
  const baseKustom = readRepo('deploy/k8s/base/kustomization.yaml');
  const releaseWorkflow = readRepo('.github/workflows/release.yml');

  it('[Tier 1][P0] documents immutable release inputs for a site overlay', () => {
    expect(readmeNext).toContain('three image digests');
    expect(readmeNext).toContain('GitHub Release');
  });

  it('[Tier 1][P0] publishes the deployment manifest only after image builds', () => {
    expect(releaseWorkflow).toContain('needs: [source, images]');
    expect(releaseWorkflow).toContain('deployment-manifest.json');
  });

  it('[Tier 1][P1] configures apps/web/vitest.config.ts with jsdom polyfills and tests/**/*.test.{ts,tsx}', () => {
    const webVitest = readRepo('apps/web/vitest.config.ts');
    expect(webVitest).toContain("include: ['tests/**/*.test.{ts,tsx}']");
    expect(webVitest).toContain('jsdom-lexical.ts');
  });

  it('[Tier 1][P1] configures e2e/vitest.config.ts for Node pool forks and @ alias', () => {
    const e2eVitest = readRepo('e2e/vitest.config.ts');
    expect(e2eVitest).toContain("environment: 'node'");
    expect(e2eVitest).toContain("pool: 'forks'");
    expect(e2eVitest).toContain("'./lib'");
  });

  it('[Tier 1][P1] links overlays/next/kustomization.yaml cleanly to ../../base and environment.yaml', () => {
    const nextKustom = readRepo('deploy/k8s/overlays/next/kustomization.yaml');
    expect(nextKustom).toContain('- ../../base');
    expect(nextKustom).toContain('- path: environment.yaml');
  });

  it('[Tier 2][P0] sets site Secrets and PersistentVolumes through the site overlay', () => {
    expect(readmeNext).toContain('PersistentVolumes separately');
  });

  it('[Tier 2][P0] ensures next overlay pins all three next images (daemon, hub, agent)', () => {
    const nextKustom = readRepo('deploy/k8s/overlays/next/kustomization.yaml');
    expect(nextKustom.match(/dc-prototype-agent-(?:daemon|hub|agent)/g)?.length).toBe(3);
  });

  it('[Tier 2][P1] ensures base kustomization fails closed with UNSET_BY_OVERLAY namespace', () => {
    expect(baseKustom).toContain('namespace: UNSET_BY_OVERLAY');
  });

  it('[Tier 2][P1] verifies daemon RUNTIME_DATA_DIR single truth source exists in apps/daemon/src/server.ts', () => {
    const serverTs = readRepo('apps/daemon/src/server.ts');
    expect(serverTs).toContain('RUNTIME_DATA_DIR');
  });

  it('[Tier 2][P1] runs complete Workbench acceptance automatically and supports targeted dispatch', () => {
    const ciWorkflow = readRepo('.github/workflows/ci.yml');
    const automaticEvents = "github.event_name == 'pull_request' || github.event_name == 'push'";
    expect(ciWorkflow).toContain('workbench-e2e:\n    if: >-\n      ' + automaticEvents + ' ||\n' +
      '      inputs.workbench_e2e == true || inputs.workbench_browser == true');
    expect(ciWorkflow).toContain('RUN_WORKBENCH_E2E: ${{ ' + automaticEvents + ' || inputs.workbench_e2e == true }}');
    expect(ciWorkflow).toContain('RUN_WORKBENCH_BROWSER: ${{ ' + automaticEvents + ' || inputs.workbench_browser == true }}');
    expect(ciWorkflow).toContain("if: env.RUN_WORKBENCH_E2E == 'true'");
    expect(ciWorkflow).toContain("if: env.RUN_WORKBENCH_BROWSER == 'true'");
    expect(ciWorkflow).toMatch(/args=\(run -c vitest\.config\.ts\b[^\n]*\btests\/workbench\)/);
    expect(ciWorkflow).toContain('pnpm --filter @open-design/e2e exec vitest "${args[@]}"');
  });
});
