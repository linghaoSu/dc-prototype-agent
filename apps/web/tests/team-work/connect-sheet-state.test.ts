// F14i W-sheet — states A–G table for the "Move to a team…" sheet's pure
// state, plus the hard lifecycle-authority routing predicates.
import { describe, expect, it } from 'vitest';

import {
  connectMenuRoutesToSheet,
  connectMenuVisible,
  connectSheetView,
  type ConnectSheetPhase,
} from '../../src/runtime/team-work/connect-sheet-state';
import type { GitLabNamespaceChoice } from '../../src/components/new-project/GitLabNamespacePicker';

const MANAGED: GitLabNamespaceChoice = { kind: 'managed' };
const PERSONAL: GitLabNamespaceChoice = { kind: 'personal' };
const GROUP: GitLabNamespaceChoice = { kind: 'group', groupId: 7, fullPath: 'platform-design', fullName: 'Platform Design', mergePolicy: 'direct_merge', requiredApprovals: 0 };

describe('connectSheetView (W-sheet, states A–G)', () => {
  it('A · picker: CTA disabled until a real namespace is chosen', () => {
    const picking: ConnectSheetPhase = { kind: 'picking' };
    expect(connectSheetView(picking, MANAGED)).toEqual({ mode: 'picker', ctaDisabled: true, ctaBusy: false, reasonKey: null });
    expect(connectSheetView(picking, PERSONAL)).toEqual({ mode: 'picker', ctaDisabled: false, ctaBusy: false, reasonKey: null });
    expect(connectSheetView(picking, GROUP)).toEqual({ mode: 'picker', ctaDisabled: false, ctaBusy: false, reasonKey: null });
  });

  it('picker: connecting disables the CTA and marks it busy', () => {
    const connecting: ConnectSheetPhase = { kind: 'connecting' };
    expect(connectSheetView(connecting, GROUP)).toEqual({ mode: 'picker', ctaDisabled: true, ctaBusy: true, reasonKey: null });
  });

  it('B · 428 GITLAB_SCOPE_UPGRADE_REQUIRED → need-scope, creation waits for reconnection', () => {
    const err: ConnectSheetPhase = { kind: 'error', code: 'GITLAB_SCOPE_UPGRADE_REQUIRED', message: 'connect first' };
    expect(connectSheetView(err, PERSONAL)).toEqual({ mode: 'need-scope', ctaDisabled: true, ctaBusy: false, reasonKey: 'gitlabRepository.failed' });
  });

  it('E · failed: GITLAB_MAINTAINER_REQUIRED / GITLAB_PROJECT_EXISTS / HISTORY_REF_MOVED map to their reason keys', () => {
    expect(connectSheetView({ kind: 'error', code: 'GITLAB_MAINTAINER_REQUIRED', message: 'x' }, GROUP))
      .toEqual({ mode: 'failed', ctaDisabled: false, ctaBusy: false, reasonKey: 'gitlabRepository.forbidden' });
    expect(connectSheetView({ kind: 'error', code: 'GITLAB_PROJECT_EXISTS', message: 'x' }, GROUP))
      .toEqual({ mode: 'failed', ctaDisabled: false, ctaBusy: false, reasonKey: 'gitlabRepository.nameTaken' });
    expect(connectSheetView({ kind: 'error', code: 'HISTORY_REF_MOVED', message: 'x' }, GROUP))
      .toEqual({ mode: 'failed', ctaDisabled: false, ctaBusy: false, reasonKey: 'gitlabRepository.historyMoved' });
  });

  it('a preflight refusal (already GitLab / imported / forbidden / not-owner-copy / history-invalid / in-progress) is a distinct "error" mode, not "failed"', () => {
    for (const code of ['GITLAB_CONNECT_ALREADY_GITLAB', 'GITLAB_CONNECT_IMPORTED_FOLDER', 'GITLAB_CONNECT_FORBIDDEN', 'GITLAB_CONNECT_NOT_OWNER_COPY', 'GITLAB_CONNECT_HISTORY_INVALID', 'SCAFFOLD_IN_PROGRESS']) {
      expect(connectSheetView({ kind: 'error', code, message: 'x' }, GROUP).mode).toBe('error');
    }
  });

  it('an unrecognized code falls back to the generic reason', () => {
    expect(connectSheetView({ kind: 'error', code: 'SOMETHING_ELSE', message: 'x' }, GROUP).reasonKey).toBe('gitlabRepository.failed');
  });
});

describe('connectMenuVisible (F · menu gating)', () => {
  it('hidden in single-user, for GitLab-backed projects, imported folders, and non-owned projects', () => {
    expect(connectMenuVisible({ multiUser: false, isGitLabBacked: false, isImportedFolder: false, ownedByViewer: true })).toBe(false);
    expect(connectMenuVisible({ multiUser: true, isGitLabBacked: true, isImportedFolder: false, ownedByViewer: true })).toBe(false);
    expect(connectMenuVisible({ multiUser: true, isGitLabBacked: false, isImportedFolder: true, ownedByViewer: true })).toBe(false);
    expect(connectMenuVisible({ multiUser: true, isGitLabBacked: false, isImportedFolder: false, ownedByViewer: false })).toBe(false);
  });

  it('visible for a multi-user, non-GitLab, non-imported, owned project', () => {
    expect(connectMenuVisible({ multiUser: true, isGitLabBacked: false, isImportedFolder: false, ownedByViewer: true })).toBe(true);
  });
});

describe('connectMenuRoutesToSheet (G · authority routing)', () => {
  it('routes every Native Hub lifecycle state to the sheet, independent of access readiness', () => {
    expect(connectMenuRoutesToSheet(true)).toBe(true);
    expect(connectMenuRoutesToSheet(false)).toBe(false);
  });
});
