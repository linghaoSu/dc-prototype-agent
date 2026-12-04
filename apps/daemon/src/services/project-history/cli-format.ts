// F13e §10 — human rendering for `od project history|show|restore|compare`.
// Pure: no I/O, no git vocabulary (H9). History rows end with the version id —
// the handle `od project show|compare|restore` take. The `--json` path echoes the
// contract DTOs verbatim and never comes through here.

import { foldCanvasSnapshotVersions, foldFlowSnapshotChanges } from '@open-design/contracts';
import type {
  ProjectHistoryCompareResponse,
  ProjectHistoryResponse,
  ProjectVersionSummary,
  ProjectWorkResponse,
  WorkLine,
} from '@open-design/contracts';

const KIND_LABEL: Record<ProjectVersionSummary['kind'], string> = {
  run: 'Run',
  edit: 'Edit',
  revert: 'Restore',
  restore: 'Restore',
  chore: 'Change',
  import: 'Import',
};

export function formatVersionWhen(createdAt: number, now = Date.now()): string {
  const d = new Date(createdAt);
  const sameDay = new Date(now).toDateString() === d.toDateString();
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (sameDay) return `today ${time}`;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${time}`;
}

export function formatVersionRow(v: ProjectVersionSummary, now = Date.now()): string {
  const who = v.actor.displayName;
  const kind = KIND_LABEL[v.kind] ?? 'Change';
  const pages = v.files.pages.length > 0
    ? `${v.files.pages.join(', ')}${v.files.pagesTruncated ? ', …' : ''}`
    : `${v.files.added + v.files.modified + v.files.deleted + v.files.renamed} file(s)`;
  const flags = [v.isCurrent ? 'current' : null, v.contended ? 'shared with another run' : null].filter(Boolean);
  return `${formatVersionWhen(v.createdAt, now)}  ${who}  ${kind}  ${v.title}  ${pages}${flags.length ? `  [${flags.join(', ')}]` : ''}  ${v.versionId}`;
}

/** One line for every canvas-snapshot version on the page: count, newest time, newest id. */
export function formatCanvasSnapshotRow(versions: readonly ProjectVersionSummary[], now = Date.now()): string {
  const newest = versions[0]!;
  return `${formatVersionWhen(newest.createdAt, now)}  Canvas snapshots ×${versions.length}  ${newest.versionId}`;
}

/** Change rows, with Flow snapshot files folded into one trailing row. */
function foldedChangeRows<T>(items: readonly T[], pathOf: (item: T) => string, row: (item: T) => string): string[] {
  const { files, snapshots, curation } = foldFlowSnapshotChanges(items, pathOf);
  return [
    ...files.map(row),
    ...(snapshots.length ? [`  ${'canvas'.padEnd(8)} Canvas snapshots ×${snapshots.length}`] : []),
    ...(curation.length ? [`  ${'outline'.padEnd(8)} Outline rearranged ×${curation.length}`] : []),
  ];
}

/** A version's changed files, Flow snapshot files folded into one row (`od project show`). */
export function formatVersionFiles(files: ProjectHistoryCompareResponse['files']): string[] {
  return foldedChangeRows(files, (f) => f.path, (f) => `  ${f.status.padEnd(8)} ${f.status === 'renamed' && f.from ? `${f.from} → ${f.path}` : f.path}`);
}

export function formatHistory(response: ProjectHistoryResponse, now = Date.now(), opts: { line?: string } = {}): string {
  if (!response.available) {
    switch (response.reason) {
      case 'git-missing': return 'Version history needs git on this machine.';
      case 'mirror': return 'History is kept on the owner\'s side.';
      case 'quota': return 'Version history is paused: this project\'s history is over its size limit.';
      case 'repo-invalid': return 'Version history is unavailable: the project\'s .git entry is not a plain directory owned by this project.';
      default: return 'Version history is not enabled for this project. Enable it with `od project history enable <id>`.';
    }
  }
  if (response.versions.length === 0) return 'No versions yet. The first successful run will appear here.';
  // Flow saves fold into one row (the `--json` path keeps every version).
  const lines = foldCanvasSnapshotVersions(response.versions).map((row) => row.type === 'version'
    ? `${formatVersionRow(row.version, now)}${row.version.mergedInto ? '  [published]' : ''}`
    : row.fold === 'outline'
      ? `${formatVersionWhen(row.versions[0]!.createdAt, now)}  Outline rearranged ×${row.versions.length}  ${row.versions[0]!.versionId}`
      : formatCanvasSnapshotRow(row.versions, now));
  // F14e: a teammate line / the team version is read-only by construction; the F13e folder sentence is for imported folders.
  if (opts.line) lines.unshift(`History · ${opts.line} (read-only)`);
  else if (response.readOnly) lines.unshift('This folder keeps its own history. Design Loom shows it but will not write to it.');
  if (response.nextCursor) lines.push('(more versions available: pass --cursor to continue)');
  return lines.join('\n');
}

export function formatCompare(response: ProjectHistoryCompareResponse): string {
  const side = (s: ProjectHistoryCompareResponse['from']) => ('working' in s ? 'current files' : `${formatVersionWhen(s.createdAt)} · ${s.title}`);
  const head = `Compare: ${side(response.from)} → ${side(response.to)}`;
  if (response.files.length === 0) return `${head}\nNo differences.`;
  const label: Record<string, string> = { added: 'added', modified: 'changed', deleted: 'removed', renamed: 'renamed' };
  const rows = foldedChangeRows(response.files, (f) => f.path, (f) => `  ${(label[f.status] ?? f.status).padEnd(8)} ${f.status === 'renamed' && f.from ? `${f.from} → ${f.path}` : f.path}`);
  return [head, ...rows].join('\n');
}

export function formatRestorePlan(files: ProjectHistoryCompareResponse['files'], target: ProjectVersionSummary): string {
  // `files` is target → working, so `added` means "will be removed" and `deleted` means "will come back".
  const willChange = files.filter((f) => f.status === 'modified' || f.status === 'renamed').length;
  const willBeRemoved = files.filter((f) => f.status === 'added').length;
  const willComeBack = files.filter((f) => f.status === 'deleted').length;
  const parts = [
    `${willChange} page(s) will change`,
    `${willBeRemoved} will be removed`,
    `${willComeBack} will come back`,
  ];
  return `Restore the whole project to ${formatVersionWhen(target.createdAt)} · ${target.title}?\n${parts.join(', ')}.\nThis creates a new version; everything you have now stays in history and can be restored again.\nRe-run with --yes to confirm.`;
}

// ---------------------------------------------------------------------------
// F14d §9 — human rendering for `od project create --gitlab-*`, `scaffold-retry`,
// `sync`, `publish`, `branches`, `branch`. Same H9 rule: versions / your work /
// team version / publish / review; never sha, commit, branch, MR, push, repo.

import type { GitLabScaffoldStatus, GitLabScaffoldStep, ProjectBranches, PublishPreflight, PublishResult } from '@open-design/contracts';

export const SCAFFOLD_STEP_COPY: Record<GitLabScaffoldStep, string> = {
  inspect_repo: 'Checking the existing repository…',
  import_history: 'Preserving version history…',
  prepare_work_line: 'Preparing your work line…',
  verify_access: 'Checking your access to the team…',
  create_repo: 'Creating your project…',
  bootstrap: 'Saving the first version…',
  protect: 'Setting up team protection…',
  protect_tags: 'Protecting published versions…',
  own_line: 'Preparing your work…',
  probe_pages: 'Checking preview links…',
};

/** Plain-words explanation of a scaffold failure code. */
export function scaffoldFailureCopy(code: string | null): string {
  switch (code) {
    case 'GITLAB_MAINTAINER_REQUIRED': return 'You need to be able to manage this team\'s settings.';
    case 'GITLAB_PROJECT_EXISTS': return 'A project with that name already exists in the team.';
    case 'GITLAB_SCOPE_UPGRADE_REQUIRED': return 'Design Loom needs wider access to your GitLab projects first.';
    case 'GITLAB_SESSION_REVOKED': return 'Your GitLab sign-in is no longer valid; sign in again.';
    case 'DAEMON_RESTARTED': return 'The setup was interrupted by a restart.';
    case 'GITLAB_UNAVAILABLE': return 'The team space could not be reached.';
    default: return code ? `Something went wrong (${code}).` : 'Something went wrong.';
  }
}

export function formatScaffoldStatus(scaffold: GitLabScaffoldStatus | undefined | null, teamName: string | null): string {
  if (!scaffold) return 'Team space: ready.';
  const where = teamName ? ` in ${teamName}` : '';
  if (scaffold.state === 'ready') return `Team space${where}: ready.`;
  if (scaffold.state === 'pending') return `Setting up the team space${where}: ${SCAFFOLD_STEP_COPY[scaffold.step] ?? scaffold.step}`;
  return `Couldn't finish setting up${where}. ${scaffoldFailureCopy(scaffold.code)} Your project is here and safe; run \`od project scaffold-retry <id>\` to try again.`;
}

function pluralVersions(n: number): string {
  return `${n} version${n === 1 ? '' : 's'}`;
}

/**
 * F14i §6 step 2 — the plan `od project connect` prints before it asks. Same
 * H9 vocabulary rule as everything else here: versions, your work, the team
 * space; never a sha, a branch or a repository.
 */
export function formatConnectPlan(input: {
  name: string;
  teamName: string | null;
  versions: number;
  newestAt: number | null;
}, opts: { interactive?: boolean } = {}): string {
  const where = input.teamName ?? 'a team';
  const lines: string[] = [`Move "${input.name}" to ${where}?`];
  const when = input.newestAt ? ` the newest is from ${new Date(input.newestAt).toISOString().slice(0, 16).replace('T', ' ')}.` : '';
  lines.push(`${pluralVersions(input.versions)} come along;${when || ' they all come along.'}`);
  lines.push(`Your teammates in ${where} can open it.`);
  if (!opts.interactive) lines.push('Pass --yes to go ahead.');
  return lines.join('\n');
}

/** The result line once a connect reaches READY (or the words for a failure). */
export function formatConnectResult(scaffold: GitLabScaffoldStatus | undefined | null, teamName: string | null): string {
  const where = teamName ? ` to ${teamName}` : '';
  if (!scaffold || scaffold.state === 'ready') return `Moved${where}. Your versions came along, and your work is ready.`;
  if (scaffold.state === 'pending') return `Moving${where}: ${SCAFFOLD_STEP_COPY[scaffold.step] ?? scaffold.step}`;
  return `Couldn't finish moving${where}. ${scaffoldFailureCopy(scaffold.code)} Your project is here and safe; run \`od project scaffold-retry <id>\` to try again.`;
}

export function formatPreflight(pre: PublishPreflight, teamName: string | null): string {
  const lines: string[] = [];
  if (pre.aheadOfTeam === 0) lines.push('Your work already matches the team version.');
  else lines.push(`Your work is ${pluralVersions(pre.aheadOfTeam)} ahead of the team version${pre.aheadOfTeamCanvasSnapshots ? ` (including ${pre.aheadOfTeamCanvasSnapshots} canvas snapshot${pre.aheadOfTeamCanvasSnapshots === 1 ? '' : 's'})` : ''}.`);
  if (pre.behindTeam > 0) {
    lines.push(pre.clashes.length > 0
      ? `The team version moved and ${pre.clashes.length === 1 ? `${pre.clashes[0]} changed` : `${pre.clashes.length} pages changed`} on both sides. Resolve the clashes first.`
      : `The team version moved since you started (${pluralVersions(pre.behindTeam)}). They combine cleanly — a combined version is added to your work first.`);
  }
  const label: Record<string, string> = { A: 'new', M: 'changed', D: 'removed', R: 'renamed' };
  lines.push(...foldedChangeRows(pre.changes, (c) => c.path, (c) => `  ${(label[c.status] ?? c.status).padEnd(8)} ${c.path}`));
  const team = teamName ?? 'This team';
  if (pre.review) {
    lines.push(pre.review.canMerge
      ? `Approved · ${pre.review.approvals} of ${pre.review.required}. Publishing now updates the team version.`
      : `In review · ${pre.review.approvals} of ${pre.review.required} approvals. Publishing again updates the review with your latest versions.`);
  } else if (pre.policy.mergePolicy === 'requires_approval') {
    lines.push(`${team} needs ${pre.policy.requiredApprovals} approval${pre.policy.requiredApprovals === 1 ? '' : 's'} before the team version changes.`);
  } else {
    lines.push(`${team} publishes directly — the team version updates as soon as you confirm.`);
  }
  return lines.join('\n');
}

export function formatPublishResult(result: PublishResult, teamName: string | null): string {
  const team = teamName ?? 'the team';
  switch (result.kind) {
    case 'merged': return `Published to ${team}.${result.pagesUrl ? ` Preview: ${result.pagesUrl}` : ''}`;
    case 'in_review': return `Sent for review · ${result.approvals.current} of ${result.approvals.required} approvals. Open in GitLab: ${result.webUrl}`;
    case 'review_updated': return `Review updated · ${result.approvals.current} of ${result.approvals.required} approvals. Open in GitLab: ${result.webUrl}`;
    case 'nothing_to_publish': return 'Your work already matches the team version. Nothing to publish.';
    default: return 'Done.';
  }
}

export function formatBranches(b: ProjectBranches, now = Date.now()): string {
  const lines: string[] = [];
  lines.push(`Team version · ${b.team.updatedAt ? `checked ${formatVersionWhen(b.team.updatedAt, now)}` : 'not checked yet'}`);
  for (const m of b.mine) {
    const name = m.slug === 'main' ? 'Your work' : `Your work (${m.slug})`;
    const parts = [m.isCurrent ? 'current' : null, m.ahead > 0 ? `${pluralVersions(m.ahead)} not yet published` : 'matches the team version', m.review ? 'in review' : null].filter(Boolean);
    lines.push(`${name} · ${parts.join(' · ')}`);
  }
  for (const t of b.teammates) lines.push(`${t.owner.username}'s work${t.slug === 'main' ? '' : ` (${t.slug})`}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// F14e §7 — `od project work|view|copy-page`. A ref never renders (K6): rows
// are built from kind / owner / title / timestamps; `--json` echoes the DTO.

/** Human name of a line: "Team version", "Your work", "Mei's work" (slug appended when not `main`). */
export function workLineName(line: WorkLine): string {
  const slug = line.slug && line.slug !== 'main' ? ` (${line.slug})` : '';
  if (line.kind === 'team') return 'Team version';
  if (line.kind === 'mine') return `Your work${slug}`;
  return `${line.owner?.displayName ?? 'A teammate'}'s work${slug}`;
}

function presenceSentence(line: WorkLine): string | null {
  const active = line.presence.filter((p) => p.mode !== 'viewing');
  if (active.length === 0) return null;
  const first = active[0]!;
  const verb = first.mode === 'running' ? 'running a task' : 'editing';
  return active.length === 1 ? `${first.displayName} is ${verb} now` : `${first.displayName} and ${active.length - 1} more are here now`;
}

export function formatWorkLine(line: WorkLine, now = Date.now()): string {
  const parts: string[] = [];
  if (line.isCurrent) parts.push('current');
  if (line.kind === 'team') parts.push(line.head ? `updated ${formatVersionWhen(line.head.createdAt, now)} by ${line.head.actor.displayName}` : 'not checked yet');
  else if (line.kind === 'mine') {
    parts.push(line.aheadOfTeam > 0 ? `${pluralVersions(line.aheadOfTeam)} not yet published` : line.mergedInto ? 'published' : 'matches the team version');
    if (line.behindTeam > 0) parts.push(`team moved ${pluralVersions(line.behindTeam)}`);
    // F14e §4.3: the automatic update was held back; say why (it moves by itself once that clears).
    const hold = line.behindTeam > 0 ? line.autoUpdate ?? null : null;
    if (hold?.reason === 'run') parts.push('takes the team version when the running task finishes');
    else if (hold?.reason === 'unsaved') parts.push(`save or discard your edits on ${hold.paths.join(', ')} to take the team version`);
    else if (hold?.reason === 'failed') parts.push('could not take the team version automatically; run update-from-team');
    if (line.publish) parts.push(`in review · ${line.publish.approvals} of ${line.publish.required} approvals`);
  } else {
    if (line.mergedInto) parts.push(`published${line.head ? ` ${formatVersionWhen(line.head.createdAt, now)}` : ''}`);
    else if (line.head) parts.push(`updated ${formatVersionWhen(line.head.createdAt, now)}`);
    if (line.publish) parts.push(`in review · ${line.publish.approvals} of ${line.publish.required} approvals`);
  }
  const presence = presenceSentence(line);
  if (presence) parts.push(presence);
  return `${workLineName(line)} · ${parts.join(' · ')}`;
}

export function formatWork(work: ProjectWorkResponse, now = Date.now()): string {
  const lines: string[] = [formatWorkLine(work.team, now)];
  for (const m of work.mine) lines.push(formatWorkLine(m, now));
  for (const t of work.teammates) lines.push(formatWorkLine(t, now));
  if (work.presenceStale) lines.push("Who's here may be out of date.");
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// F14f §7 — `od project review list|show`, `approve|unapprove|request-changes|merge`.
// Human output speaks of reviews, approvals, the team version and "<Name>'s
// work"; never a version id or a ref (R7). The one GitLab noun is "GitLab".

import { reviewChangeLayout, reviewViaHint, type ProjectReview, type ProjectReviewList, type ProjectReviewListItem, type ReviewLayoutFile, type ReviewPageStatus } from '@open-design/contracts';

function approvalsPhrase(a: Pick<ProjectReview['approvals'], 'count' | 'required' | 'policy'>): string {
  if (a.policy === 'direct_merge') return 'no approval needed';
  return `${a.count} of ${a.required} approvals`;
}

export function formatReviewListItem(r: ProjectReviewListItem, now = Date.now()): string {
  const state = r.state === 'merged' ? 'published' : r.state === 'closed' ? 'closed' : approvalsPhrase(r.approvals);
  return `!${r.iid} · ${r.line.title} · ${r.title || '(untitled)'} · ${state} · sent ${formatVersionWhen(r.updatedAt, now)}`;
}

export function formatReviewList(list: ProjectReviewList, now = Date.now()): string {
  if (list.reviews.length === 0) return 'No open reviews.';
  return list.reviews.map((r) => formatReviewListItem(r, now)).join('\n');
}

/** Count of page-kind entries — the unit the plan sentence and the header use. */
export function reviewPageCount(review: ProjectReview): number {
  return review.changes.filter((c) => c.kind === 'page').length;
}

export function formatReview(review: ProjectReview, now = Date.now()): string {
  const lines: string[] = [];
  const stateWord = review.state === 'merged' ? `published to the team version${review.mergedAt ? ` ${formatVersionWhen(review.mergedAt, now)}` : ''}` : review.state === 'closed' ? 'closed' : approvalsPhrase(review.approvals);
  lines.push(`Review !${review.iid} · ${review.line.title} → Team version · ${review.title || '(untitled)'} · ${stateWord}`);
  if (review.note) lines.push(`  ${review.note.split('\n')[0]}`);
  lines.push(...formatReviewChanges(review));
  if (review.changes.length === 0 && review.state === 'opened') lines.push('  (no page differs from the team version)');
  if (review.approvals.approvedBy.length > 0) {
    lines.push(`  approved by ${review.approvals.approvedBy.map((a) => `${a.displayName}${a.gitlabId === review.author.gitlabId ? ' (author, not counted)' : ''}${a.staleApproval ? ' (an earlier version)' : ''}`).join(', ')}`);
  }
  for (const rc of review.requestedChanges) lines.push(`  changes requested by ${rc.by.displayName}: ${rc.note.split('\n')[0]}`);
  if (review.conflicts.blocked) lines.push(`  ${review.conflicts.paths.length} page${review.conflicts.paths.length === 1 ? '' : 's'} changed on both sides: ${review.conflicts.paths.join(', ')}`);
  if (review.state === 'opened') {
    const can: string[] = [];
    if (review.canApprove) can.push('approve');
    if (review.canUnapprove) can.push('withdraw approval');
    can.push('ask for changes');
    if (review.canMerge) can.push('publish');
    lines.push(`  you can: ${can.join(' | ')}`);
    if (!review.canMerge && review.mergeBlockedBy) lines.push(`  ${reviewBlockedSentence(review)}`);
  }
  return lines.join('\n');
}

const MARKS: Record<ReviewPageStatus, string> = { A: '+', M: '~', D: '-', R: '~', via: '~' };
const VIA_WORDS = { styles: 'styles', scripts: 'scripts', 'styles-scripts': 'styles & scripts', resources: 'resources' } as const;
const viaWords = (via: readonly string[]): string => VIA_WORDS[reviewViaHint(via) ?? 'resources'];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** B18: pages first (each once), then the shared files as one group naming the pages they affect — the review page's layout. */
function formatReviewChanges(review: ProjectReview): string[] {
  const layout = review.layout ?? reviewChangeLayout(review.changes);
  const lines: string[] = [];
  if (layout.pages.length > 0) {
    lines.push(`  Pages (${layout.pages.length})`);
    for (const p of layout.pages) {
      const note = p.renamedFrom ? ` (was ${p.renamedFrom})` : p.status === 'via' ? ` (via ${viaWords(p.via)})` : '';
      lines.push(`    ${MARKS[p.status]} ${p.path}${note}`);
    }
  }
  const { count, affectedPages, stylesAndScripts, resources } = layout.files;
  if (count > 0) {
    lines.push(`  Styles & scripts · ${plural(count, 'file')}${affectedPages > 0 ? ` · affects ${plural(affectedPages, 'page')}` : ''}`);
    const row = (f: ReviewLayoutFile) => `    ${MARKS[f.status]} ${f.path}${f.renamedFrom ? ` (was ${f.renamedFrom})` : ''}${f.affectsPages.length > 0 ? ` (affects ${f.affectsPages.join(', ')})` : ''}`;
    for (const f of stylesAndScripts) lines.push(row(f));
    if (resources.length > 0) {
      lines.push('    Resources');
      for (const f of resources) lines.push(`  ${row(f)}`);
    }
  }
  const snapshots = layout.snapshots ?? [];
  if (snapshots.length > 0) lines.push(`  Canvas snapshots ×${snapshots.length}`);
  return lines;
}

export function reviewBlockedSentence(review: ProjectReview): string {
  switch (review.mergeBlockedBy) {
    case 'approvals': return review.approvals.author ? 'Someone else needs to approve your work.' : `Publishing needs ${review.approvals.required} approval${review.approvals.required === 1 ? '' : 's'}.`;
    case 'conflicts': return `${review.author.displayName} needs to combine with the team version first.`;
    case 'moved': return `${review.line.title} moved since you looked; check again.`;
    case 'not-allowed': return 'GitLab does not let you publish here.';
    case 'merged': return 'Already published to the team version.';
    default: return '';
  }
}

export function formatReviewMergePlan(review: ProjectReview): string {
  const n = reviewPageCount(review);
  return `Publish ${review.line.title} (${n} page${n === 1 ? '' : 's'}) as the team version?\nRe-run with --yes to publish.`;
}

export function formatReviewActionResult(action: 'approve' | 'unapprove' | 'request-changes' | 'merge', review: ProjectReview): string {
  switch (action) {
    case 'approve': return `You approved ${review.line.title} · ${approvalsPhrase(review.approvals)}${review.canMerge ? ' · ready to publish' : ''}.`;
    case 'unapprove': return `Approval withdrawn · ${approvalsPhrase(review.approvals)}.`;
    case 'request-changes': return `Asked ${review.author.displayName} for changes.`;
    case 'merge': return `Published to the team version: ${review.line.title}${review.title ? ` · ${review.title}` : ''}.`;
    default: return '';
  }
}

// F14g §9 — `od project resolve <id> status|pick|accept|discard`. Never a
// version id; vocabulary: clash / your work / team version.
import type { ResolutionClash, ResolutionPick, ResolutionSession, ResolveAcceptResult } from '@open-design/contracts';

export function clashKindLabel(c: Pick<ResolutionClash, 'kind'>): string {
  switch (c.kind) {
    case 'mine-deleted': return 'you removed it · team changed it';
    case 'theirs-deleted': return 'you changed it · team removed it';
    case 'both-added': return 'added on both sides';
    case 'tree': return 'a file on one side, a folder on the other';
    default: return 'changed on both sides';
  }
}

export function pickLabel(c: Pick<ResolutionClash, 'kind'>, pick: ResolutionPick | undefined): string {
  const choice = pick?.choice ?? 'mine';
  if (choice === 'mine') return c.kind === 'mine-deleted' ? 'keep removed' : 'keep yours';
  if (choice === 'theirs') return c.kind === 'theirs-deleted' ? 'accept removal' : "take team's";
  if (choice === 'combined') return 'combined with the agent';
  if (choice === 'combining') return 'the agent is combining…';
  const reason = pick && pick.choice === 'unresolved' ? pick.reason : undefined;
  const why: Record<string, string> = { failed: 'the agent could not finish', cancelled: 'combining was cancelled', 'no-output': 'the agent wrote nothing', unchanged: 'the agent did not change the page', markers: 'the result was not usable', 'too-large': 'the result was too large' };
  return `needs a choice${reason ? ` (${why[reason] ?? reason})` : ''}`;
}

export function formatResolveStatus(s: ResolutionSession): string {
  const lines: string[] = [];
  const pages = s.clashes.filter((c) => c.fileKind === 'page').length;
  lines.push(`Resolving ${s.clashes.length} clash${s.clashes.length === 1 ? '' : 'es'} with the team version${pages > 0 ? ` (${pages} page${pages === 1 ? '' : 's'})` : ''} · ${s.state === 'ready' ? 'ready to accept' : s.state === 'combining' ? 'the agent is working' : `${s.pending} still need${s.pending === 1 ? 's' : ''} a choice`}`);
  const width = Math.max(10, ...s.clashes.map((c) => c.path.length));
  for (const c of s.clashes) {
    const extra = c.binary ? ' · binary' : c.fileKind === 'code' ? ' · text' : '';
    lines.push(`  ${c.path.padEnd(width)}  ${clashKindLabel(c)}${extra}  → ${pickLabel(c, s.picks[c.path])}`);
  }
  for (const p of s.autoKept) lines.push(`  ${p.padEnd(width)}  kept yours automatically`);
  return lines.join('\n');
}

export function formatResolveAcceptPlan(s: ResolutionSession, opts: { interactive?: boolean } = {}): string {
  const lines = [formatResolveStatus(s), '', 'Accept this resolution? This adds one version to your work that includes the team\'s changes. Nothing changes for the team until you publish.'];
  if (!opts.interactive) lines.push('Re-run with --yes to accept.');
  return lines.join('\n');
}

export function formatResolveAcceptResult(r: ResolveAcceptResult): string {
  const n = r.materialized.length;
  return `Combined with the team version · ${n} file${n === 1 ? '' : 's'} updated in your work.${r.pushed ? '' : ' Your work was saved here but not yet to the team space.'} Publish when ready.`;
}
