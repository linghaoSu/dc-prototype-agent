// F14d T-pages — `pages-ci.ts`: the capability probe (`enterprise` ∧ version
// ≥ 17.9 ∧ `/pages` 200 → `path-prefix`, else `subfolder`; disabled → `none`;
// error → `unknown`), the byte-exact CE-safe CI file, `refSlug` mirroring
// `CI_COMMIT_REF_SLUG`, and the daemon-owned `.gitlab-ci.yml` (POST /files 400,
// stagePaths keeps it). T-pages-c runs the job script against a bare repo.

import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  PROJECT_HISTORY_GITLAB_CI_V1,
  ciFileFor,
  pagesJobScript,
  probePagesMode,
  refSlug,
} from '../../src/services/gitlab/pages-ci.js';
import { createGitLabApi } from '../../src/services/gitlab/gitlab-api.js';
import { DAEMON_OWNED_HISTORY_FILES } from '../../src/services/project-history/repo.js';
import { isReservedProjectFilePath } from '../../src/projects.js';
import { gitAvailable } from './helpers.js';

function fakeFetch(routes: Record<string, { status: number; body?: unknown }>) {
  const calls: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    const p = new URL(url).pathname.replace(/^\/api\/v4\//u, '');
    calls.push(p);
    const key = Object.keys(routes).find((k) => p === k || p.startsWith(`${k}?`));
    const r = key ? routes[key]! : { status: 404, body: { message: '404' } };
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe('pages probe (T-pages-a)', () => {
  const api = (routes: Record<string, { status: number; body?: unknown }>) => {
    const f = fakeFetch(routes);
    return { api: createGitLabApi({ gitlabUrl: () => 'https://gitlab.example.test', fetchImpl: f.impl }), calls: f.calls };
  };
  const project = (level = 'private') => ({ status: 200, body: { id: 7, path_with_namespace: 'g/p', web_url: 'https://gitlab.example.test/g/p', default_branch: 'main', empty_repo: false, creator_id: 1, pages_access_level: level } });

  it('CE 17.9 with pages 200 → subfolder; EE 17.9 + 200 → path-prefix; EE 17.2 → subfolder', async () => {
    const ce = api({ metadata: { status: 200, body: { version: '17.9.0', enterprise: false } }, 'projects/7': project(), 'projects/7/pages': { status: 200, body: { url: 'https://pages.example.test/g/p' } } });
    expect(await probePagesMode(ce.api, 'tok', 7, { pagesUrlOverride: null, pathWithNamespace: 'g/p', gitlabUrl: 'https://gitlab.example.test' })).toEqual({ pagesMode: 'subfolder', pagesUrl: 'https://pages.example.test/g/p', warnings: [] });
    const ee = api({ metadata: { status: 200, body: { version: '17.9.2-ee', enterprise: true } }, 'projects/7': project(), 'projects/7/pages': { status: 200, body: { url: 'https://pages.example.test/g/p' } } });
    expect((await probePagesMode(ee.api, 'tok', 7, { pagesUrlOverride: null, pathWithNamespace: 'g/p', gitlabUrl: 'https://gitlab.example.test' })).pagesMode).toBe('path-prefix');
    const old = api({ metadata: { status: 200, body: { version: '17.2.0-ee', enterprise: true } }, 'projects/7': project(), 'projects/7/pages': { status: 200, body: { url: 'https://pages.example.test/g/p' } } });
    expect((await probePagesMode(old.api, 'tok', 7, { pagesUrlOverride: null, pathWithNamespace: 'g/p', gitlabUrl: 'https://gitlab.example.test' })).pagesMode).toBe('subfolder');
    // EE + version ok but /pages 404 → subfolder with URL derived from the hub override when set, else null.
    const noPages = api({ metadata: { status: 200, body: { version: '17.9.0-ee', enterprise: true } }, 'projects/7': project(), 'projects/7/pages': { status: 404 } });
    expect(await probePagesMode(noPages.api, 'tok', 7, { pagesUrlOverride: null, pathWithNamespace: 'g/p', gitlabUrl: 'https://gitlab.example.test' })).toEqual({ pagesMode: 'subfolder', pagesUrl: null, warnings: [] });
    expect((await probePagesMode(noPages.api, 'tok', 7, { pagesUrlOverride: 'https://pages.example.test', pathWithNamespace: 'g/p', gitlabUrl: 'https://gitlab.example.test' })).pagesUrl).toBe('https://pages.example.test/g/p/');
    // The hub override wins over GitLab's own answer.
    const override = api({ metadata: { status: 200, body: { version: '17.9.0', enterprise: false } }, 'projects/7': project(), 'projects/7/pages': { status: 200, body: { url: 'https://gl-says.example.test/g/p' } } });
    expect((await probePagesMode(override.api, 'tok', 7, { pagesUrlOverride: 'https://pages.example.test', pathWithNamespace: 'g/p', gitlabUrl: 'https://gitlab.example.test' })).pagesUrl).toBe('https://pages.example.test/g/p/');
  });

  it('pages_access_level disabled → none; metadata 404 → treated as CE; thrown error → unknown with a warning', async () => {
    const disabled = api({ metadata: { status: 200, body: { version: '17.9.0-ee', enterprise: true } }, 'projects/7': project('disabled') });
    expect(await probePagesMode(disabled.api, 'tok', 7, { pagesUrlOverride: null, pathWithNamespace: 'g/p', gitlabUrl: 'https://gitlab.example.test' })).toEqual({ pagesMode: 'none', pagesUrl: null, warnings: [] });
    const noMeta = api({ metadata: { status: 404 }, 'projects/7': project(), 'projects/7/pages': { status: 200, body: { url: 'https://pages.example.test/g/p' } } });
    expect((await probePagesMode(noMeta.api, 'tok', 7, { pagesUrlOverride: null, pathWithNamespace: 'g/p', gitlabUrl: 'https://gitlab.example.test' })).pagesMode).toBe('subfolder');
    const broken = api({ metadata: { status: 200, body: { version: '17.9.0', enterprise: false } }, 'projects/7': { status: 503, body: { message: 'boom' } } });
    expect(await probePagesMode(broken.api, 'tok', 7, { pagesUrlOverride: null, pathWithNamespace: 'g/p', gitlabUrl: 'https://gitlab.example.test' })).toEqual({ pagesMode: 'unknown', pagesUrl: null, warnings: ['pages_probe_failed'] });
  });

  it('the committed file is the frozen constant: tags [docker], alpine/git, GIT_DEPTH "0", full rebuild of main/od/* with a resource_group', () => {
    const sub = PROJECT_HISTORY_GITLAB_CI_V1.subfolder;
    expect(ciFileFor('subfolder')).toBe(sub);
    expect(ciFileFor('none')).toBe(sub);
    expect(ciFileFor('unknown')).toBe(sub);
    expect(ciFileFor('path-prefix')).toBe(PROJECT_HISTORY_GITLAB_CI_V1['path-prefix']);
    for (const text of [sub, PROJECT_HISTORY_GITLAB_CI_V1['path-prefix']]) {
      expect(text).toContain('tags: [docker]');
      // alpine/git has ENTRYPOINT ["git"]; the docker executor needs an overridable entrypoint to start a shell.
      // Pulled through the intranet mirror; alpine/git has ENTRYPOINT ["git"], so the entrypoint is overridden.
      expect(text).toContain('image:\n    name: m.daocloud.io/docker.io/alpine/git:latest\n    entrypoint: [""]');
      expect(text).not.toMatch(/name: alpine\/git/u);
      // Icon fonts and other static assets a page references must survive the allowlist.
      for (const ext of ['woff2', 'woff', 'ttf', 'otf', 'eot', 'gif', 'ico', 'artifact.json']) expect(text, ext).toContain(`'*.${ext}'`);
      expect(text.endsWith('\n')).toBe(true);
    }
    expect(sub).toContain('GIT_DEPTH: "0"');
    expect(sub).toContain('resource_group: pages');
    expect(sub).toContain("main|od/*) ;;");
    expect(sub).not.toContain('path_prefix');
    expect(sub).not.toContain('--wildcards');
    expect(PROJECT_HISTORY_GITLAB_CI_V1['path-prefix']).toContain('path_prefix: "$CI_COMMIT_REF_SLUG"');
  });
});

describe('daemon-owned .gitlab-ci.yml (T-pages-b)', () => {
  it('is in DAEMON_OWNED_HISTORY_FILES (POST /files refuses through that set; stagePaths keeps it)', () => {
    expect(DAEMON_OWNED_HISTORY_FILES.has('.gitlab-ci.yml')).toBe(true);
    expect(DAEMON_OWNED_HISTORY_FILES.has('.gitattributes')).toBe(true);
    // It is not a reserved *segment*: reads and history listings still see it.
    expect(isReservedProjectFilePath('.gitlab-ci.yml')).toBe(false);
  });
});

describe.skipIf(!gitAvailable())('refSlug mirrors the CI shell and the job rebuilds every line (T-pages-c)', () => {
  let dir: string | null = null;
  afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); dir = null; });

  it('refSlug table', () => {
    expect(refSlug('main')).toBe('main');
    expect(refSlug('od/12-mei/main')).toBe('od-12-mei-main');
    expect(refSlug('od/7-Ann_B/Hero.v2')).toBe('od-7-ann-b-hero-v2');
    expect(refSlug('refs/heads/od/12-mei/main')).toBe('od-12-mei-main');
    expect(refSlug('-lead-')).toBe('lead');
    expect(refSlug('a'.repeat(80)).length).toBe(63);
    // A cut that lands on a dash: no trailing dash (GitLab strips after the cut).
    expect(refSlug(`od/1-${'a'.repeat(57)}/main`)).toBe(`od-1-${'a'.repeat(57)}`);
  });

  it('shell slug equals refSlug and the script materializes public/<slug>/ with only allowlisted files; a second run rebuilds the others', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'od-pages-'));
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dir, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@e.t', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@e.t' };
    const sh = (cwd: string, cmd: string) => execFileSync('sh', ['-c', cmd], { cwd, encoding: 'utf8', env });
    const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim();
    // Shell slug for each name == refSlug.
    for (const name of ['main', 'od/12-mei/main', 'od/7-Ann_B/Hero.v2', `od/1-${'a'.repeat(57)}/main`, `od/1-${'b'.repeat(70)}/main`]) {
      const out = sh(dir, `printf '%s' "${name}" | tr 'A-Z' 'a-z' | sed 's/[^a-z0-9]/-/g; s/^-*//' | cut -c1-63 | sed 's/-*$//'`).trim();
      expect(out, name).toBe(refSlug(name));
      expect(pagesJobScript()).toContain("| cut -c1-63 | sed 's/-*$//')");
    }
    // Bare "origin" with three refs.
    const bare = path.join(dir, 'origin.git');
    git(dir, ['init', '-q', '--bare', '--initial-branch=main', bare]);
    const seed = async (ref: string, files: Record<string, string>) => {
      const work = path.join(dir!, `w-${refSlug(ref)}`);
      await mkdir(work, { recursive: true });
      git(work, ['init', '-q', '--initial-branch=main']);
      for (const [rel, body] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(work, rel)), { recursive: true });
        await writeFile(path.join(work, rel), body);
      }
      git(work, ['add', '-A']);
      git(work, ['commit', '-q', '-m', ref]);
      git(work, ['push', '-q', bare, `HEAD:refs/heads/${ref}`]);
    };
    await seed('main', { 'index.html': '<h1>main</h1>', 'notes.md': 'x', '.gitlab-ci.yml': 'y', 'assets/app.css': 'body{}', 'assets/fonts/Icon.woff2': 'w', 'assets/fonts/Icon.ttf': 't' });
    await seed('od/12-mei/main', { 'index.html': '<h1>mei</h1>', 'secret.env': 'k=v', 'img/logo.png': 'png' });
    await seed('od/7-Ann_B/Hero.v2', { 'hero.html': '<h1>ann</h1>', 'data.json': '{}', 'card.artifact.json': '{}' });
    await seed('feature/ignored', { 'index.html': 'nope' });
    // Job clone dir: like the runner, a clone with `origin` pointing at the bare repo.
    const job = path.join(dir, 'job');
    git(dir, ['clone', '-q', bare, job]);
    const run = () => sh(job, pagesJobScript());
    run();
    const top = (await readdir(path.join(job, 'public'))).sort();
    expect(top).toEqual(['index.html', 'main', 'od-12-mei-main', 'od-7-ann-b-hero-v2']);
    // The site root is not a 404: it forwards to the default line and lists every line.
    const rootIndex = await readFile(path.join(job, 'public', 'index.html'), 'utf8');
    expect(rootIndex).toContain('url=./main/');
    for (const slug of ['main', 'od-12-mei-main', 'od-7-ann-b-hero-v2']) expect(rootIndex).toContain(`href="./${slug}/"`);
    const files = async (slug: string) => {
      const out: string[] = [];
      const walk = async (d: string, rel: string) => {
        for (const e of await readdir(d, { withFileTypes: true })) {
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) await walk(path.join(d, e.name), r); else out.push(r);
        }
      };
      await walk(path.join(job, 'public', slug), '');
      return out.sort();
    };
    expect(await files('main')).toEqual(['assets/app.css', 'assets/fonts/Icon.ttf', 'assets/fonts/Icon.woff2', 'index.html']);
    expect(await files('od-12-mei-main')).toEqual(['img/logo.png', 'index.html']);
    expect(await files('od-7-ann-b-hero-v2')).toEqual(['card.artifact.json', 'hero.html']);
    // Remove one line upstream; the next run still rebuilds the others (no artifact inheritance needed).
    git(bare, ['update-ref', '-d', 'refs/heads/od/7-Ann_B/Hero.v2']);
    run();
    expect((await readdir(path.join(job, 'public'))).sort()).toEqual(['index.html', 'main', 'od-12-mei-main']);
    expect(await readFile(path.join(job, 'public', 'index.html'), 'utf8')).not.toContain('od-7-ann-b-hero-v2');
  });
});
