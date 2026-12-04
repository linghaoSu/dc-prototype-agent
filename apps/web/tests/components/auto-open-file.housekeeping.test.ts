// An agent writing housekeeping files (AGENTS.md, dot-directories, vendored
// libraries / design-system packages, snapshot trees, sidecars) must never
// open a tab, and a run's files open tabs only for the person who started it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  decideAgentFocusOpen,
  runArtifactMayOpenTab,
  decideAutoOpenAfterWrite,
  runOpensTabsForViewer,
  selectAutoOpenTurnArtifacts,
  selectBuildPreviewHtmlEntry,
} from '../../src/components/auto-open-file';

const file = (name: string, mtime = 1) => ({
  name,
  path: name,
  kind: name.endsWith('.html') ? 'html' : name.endsWith('.png') ? 'image' : 'text',
  mtime,
});

describe('agent writes never open housekeeping files', () => {
  it('declines AGENTS.md, vendored and dot-directory writes', () => {
    const files = [file('AGENTS.md'), file('vendor/ds/preview/index.html'), file('.od/notes.md'), file('index.html')];
    expect(decideAutoOpenAfterWrite('AGENTS.md', files)).toEqual({ shouldOpen: false, fileName: null });
    expect(decideAutoOpenAfterWrite('vendor/ds/preview/index.html', files)).toEqual({ shouldOpen: false, fileName: null });
    expect(decideAutoOpenAfterWrite('.od/notes.md', files)).toEqual({ shouldOpen: false, fileName: null });
    expect(decideAutoOpenAfterWrite('index.html', files)).toEqual({ shouldOpen: true, fileName: 'index.html' });
  });

  it('leaves housekeeping files out of a finished turn', () => {
    const produced = [file('AGENTS.md', 3), file('od-snapshots/spec/main.png', 4), file('docs/plan.md', 2)];
    expect(selectAutoOpenTurnArtifacts(produced, produced)).toEqual({ focused: 'docs/plan.md', open: ['docs/plan.md'] });
    expect(selectAutoOpenTurnArtifacts([file('AGENTS.md')], [file('AGENTS.md')])).toEqual({ focused: null, open: [] });
  });

  it('never watches a vendored preview page while building', () => {
    expect(selectBuildPreviewHtmlEntry([file('vendor/ds/index.html', 9)])).toBeNull();
    expect(selectBuildPreviewHtmlEntry([file('vendor/ds/index.html', 9), file('pages/a.html', 1)])).toBe('pages/a.html');
  });

  it('declines an explicit <od-focus> on a housekeeping file', () => {
    expect(decideAgentFocusOpen({
      declaredPath: 'CLAUDE.md',
      projectFiles: [file('CLAUDE.md')],
      preTurnFileNames: new Set(),
      userTookOverPreview: false,
    })).toEqual({ shouldOpen: false, fileName: null });
  });
});

describe("a run's files open tabs only for the person who started it", () => {
  it('opens for everyone on a single-user / local daemon', () => {
    expect(runOpensTabsForViewer(null, null)).toBe(true);
    expect(runOpensTabsForViewer('user-a', null)).toBe(true);
  });

  it('opens only for the starter on a multi-user daemon', () => {
    expect(runOpensTabsForViewer('user-a', 'user-a')).toBe(true);
    expect(runOpensTabsForViewer('user-a', 'user-b')).toBe(false);
    expect(runOpensTabsForViewer(null, 'user-b')).toBe(false);
    expect(runOpensTabsForViewer(undefined, 'user-b')).toBe(false);
  });
});

describe('an artifact saved while recovering a run opens a tab only for its starter', () => {
  it('opens for a run this tab sent and for the recorded starter', () => {
    expect(runArtifactMayOpenTab('viewer', 'user-b')).toBe(true);
    expect(runArtifactMayOpenTab({ actorUserId: 'user-b' }, 'user-b')).toBe(true);
    expect(runArtifactMayOpenTab({ actorUserId: 'user-a' }, null)).toBe(true);
  });

  it("never opens a teammate's recovered run, and shouldOpen still has the last word", () => {
    expect(runArtifactMayOpenTab({ actorUserId: 'user-a' }, 'user-b')).toBe(false);
    expect(runArtifactMayOpenTab({ actorUserId: null }, 'user-b')).toBe(false);
    expect(runArtifactMayOpenTab({ actorUserId: 'user-a' }, 'user-b', () => true)).toBe(false);
    expect(runArtifactMayOpenTab('viewer', 'user-b', () => false)).toBe(false);
  });

  it('every persistArtifact call in ProjectView names the run starter', () => {
    const source = readFileSync(join(process.cwd(), 'src/components/ProjectView.tsx'), 'utf8');
    const calls = source.split(/await persistArtifact\(/).slice(1);
    expect(calls.length).toBeGreaterThanOrEqual(5);
    for (const call of calls) {
      const args = call.slice(0, call.indexOf(');'));
      expect(args).toMatch(/runStarter:/);
    }
    // The open decision inside persistArtifact goes through the starter rule.
    expect(source).not.toMatch(/options\.shouldOpen\?\.\(\) !== false\) requestOpenFile/);
  });
});
