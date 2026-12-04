// F14h §6.3 — human rendering for `od ds publish|publish-finish|dependents|upgrade|updates`.
// Pure: no I/O, no tag names, no refs, no git vocabulary (H7). The `--json`
// path echoes the contract DTOs verbatim and never comes through here.

import type {
  DesignSystemDependentRow,
  DesignSystemDependentsResponse,
  DesignSystemPublishResult,
  DesignSystemRepairCheckResponse,
  DesignSystemRepairResponse,
  DesignSystemUpgradeJob,
  DesignSystemVersionEntry,
  DesignSystemVersionWarning,
  DesignSystemVersionsResponse,
} from '@open-design/contracts';
import { designSystemVersionLabel } from '@open-design/contracts';

export function formatDsPublishResult(result: DesignSystemPublishResult, title: string): string {
  switch (result.kind) {
    case 'published': return `Published ${result.version} of ${title} · ${result.dependents} project${result.dependents === 1 ? '' : 's'} can update.`;
    case 'in_review': return `In review · ${result.version} · ${result.approvals.current} of ${result.approvals.required} approvals. Review #${result.iid}`;
    case 'review_updated': return `Review updated · ${result.version} · ${result.approvals.current} of ${result.approvals.required} approvals. Review #${result.iid}`;
    case 'nothing_to_publish': return `Your work already matches the team version. Nothing to publish for ${result.version}.`;
    default: return 'Done.';
  }
}

export function formatDsFinish(out: { version: string; adopted: boolean }, title: string): string {
  return out.adopted ? `Version ${out.version} of ${title} was already published.` : `Published ${out.version} of ${title}.`;
}

function impactLabel(row: DesignSystemDependentRow): string {
  if (row.localCopy) return 'Uses a local copy';
  const review = row.review;
  if (!review) return row.updateAvailable ? 'Not checked yet' : 'Up to date';
  if (review.impact === 'none') return 'no visual impact';
  if (review.impact === 'recipes') return `${review.affectedScreens.length} page${review.affectedScreens.length === 1 ? '' : 's'}, all handled automatically`;
  return `${review.affectedScreens.length} page${review.affectedScreens.length === 1 ? '' : 's'} · ${review.uncovered.length} need${review.uncovered.length === 1 ? 's' : ''} a look`;
}

export function jobStatusLabel(job: DesignSystemUpgradeJob | null, publish: DesignSystemDependentRow['publish']): string {
  if (!job) return '';
  switch (job.phase) {
    case 'review': return 'Checked';
    case 'apply': return 'Applying…';
    case 'published': return publish && publish.state === 'opened' ? `Applied, in review (${publish.approvals.required - publish.approvals.current} approval${publish.approvals.required - publish.approvals.current === 1 ? '' : 's'} needed)` : 'Applied';
    case 'needs-regeneration': return 'Needs a look';
    case 'failed': return `Failed (${job.errorCode ?? 'unknown'})`;
    default: return '';
  }
}

/** F16 — a dependent pinned to a version that was withdrawn in GitLab. */
export function versionWarningLabel(warning: DesignSystemVersionWarning | null | undefined): string {
  if (!warning) return '';
  return warning.code === 'version-retracted'
    ? `warning: ${warning.version} was withdrawn in GitLab; keeps its pinned copy`
    : `warning: ${warning.version} was withdrawn in GitLab and is no longer available; move to another version`;
}

export function formatDependentRow(row: DesignSystemDependentRow, latest: string | null): string {
  const arrow = latest && row.updateAvailable ? ` → ${latest}` : '';
  const status = jobStatusLabel(row.job, row.publish);
  const mode = row.mode === 'pinned' ? 'pinned' : row.mode === 'follow' ? 'follows the team' : '';
  return [`${row.title} · ${row.current.version}${arrow}`, mode, impactLabel(row), status, versionWarningLabel(row.warning)].filter(Boolean).join(' · ');
}

const STATE_LABEL: Record<DesignSystemVersionEntry['state'], string> = { current: 'published', retracted: 'withdrawn', invalid: 'not a version' };
const REASON_LABEL: Record<string, string> = {
  moved: 'moved in GitLab',
  deleted: 'removed in GitLab',
  duplicate: 'the same version is already published under another name',
  'not-on-team-version': 'not part of the team version',
  'package-invalid': 'not a valid design system',
  'not-a-commit': 'does not name a change',
};

/** F16 — `od ds versions`: label, state and reason; never a tag name or ref (H7). */
export function formatVersions(response: DesignSystemVersionsResponse, title: string): string {
  const latest = response.latest ? designSystemVersionLabel(response.latest.tag) : null;
  const lines = [`${title}${latest ? ` · latest ${latest}` : ' · no published version yet'}`];
  if (response.versions.length === 0) lines.push('No versions yet.');
  for (const v of response.versions) {
    const reason = v.reason ? REASON_LABEL[v.reason] ?? v.reason : '';
    lines.push(`  ${v.label} · ${STATE_LABEL[v.state]}${reason ? ` (${reason})` : ''}`);
  }
  return lines.join('\n');
}

export function formatDependents(response: DesignSystemDependentsResponse): string {
  const latest = response.designSystem.latest?.version ?? null;
  const lines = [`${response.designSystem.title}${latest ? ` · latest ${latest}` : ' · no published version yet'}`];
  if (response.pendingVersion) {
    lines.push(response.pendingVersion.finishPublishing === 'available'
      ? `${response.pendingVersion.version} is approved · run \`od ds publish-finish\` to finish publishing`
      : `${response.pendingVersion.version} is approved · waiting for a maintainer`);
  }
  if (response.dependents.length === 0) lines.push('No projects use this design system.');
  for (const row of response.dependents) lines.push(`  ${formatDependentRow(row, latest)}`);
  return lines.join('\n');
}

export function formatUpgradeJobs(version: string, jobs: DesignSystemUpgradeJob[], titles: Map<string, string>, warnings: Array<{ projectId: string } & DesignSystemVersionWarning> = []): string {
  const warningLines = warnings.map((w) => `${titles.get(w.projectId) ?? w.projectId} · ${versionWarningLabel(w)}`);
  if (jobs.length === 0) return [`Nothing to update to ${version}.`, ...warningLines].join('\n');
  return [...jobs.map((job) => {
    const title = titles.get(job.projectId) ?? job.projectId;
    const impact = job.review ? (job.review.impact === 'none' ? 'no visual impact' : job.review.impact === 'recipes' ? 'handled automatically' : `${job.review.uncovered.length} need${job.review.uncovered.length === 1 ? 's' : ''} a look`) : '';
    return [`${title} → ${version}`, impact, jobStatusLabel(job, job.iid ? { iid: job.iid, state: 'opened', approvals: { required: 0, current: 0 } } : null)].filter(Boolean).join(' · ');
  }), ...warningLines].join('\n');
}

export function formatUpdates(all: DesignSystemDependentsResponse[]): string {
  const withUpdates = all.filter((r) => r.dependents.some((d) => d.updateAvailable || d.warning) || r.pendingVersion);
  if (withUpdates.length === 0) return 'Every project is on the latest version of its design system.';
  return withUpdates.map((r) => formatDependents({ ...r, dependents: r.dependents.filter((d) => d.updateAvailable || d.warning) })).join('\n\n');
}

/** #65 `od ds repair --check` and the plan printed before a repair. */
export function formatDsRepairCheck(report: DesignSystemRepairCheckResponse, title: string): string {
  if (report.damaged.length === 0) return `${title} has no damaged binary files.`;
  const lines = [`${title}: ${report.damaged.length} damaged binary file${report.damaged.length === 1 ? '' : 's'} in the team version.`];
  for (const file of report.damaged) {
    const from = file.source
      ? file.source.kind === 'catalogue' ? 'original found in this design system\'s local copy' : `original found in design system ${file.source.designSystemId}`
      : 'no original found · upload it by hand';
    lines.push(`  ${file.path}\t${from}`);
  }
  if (report.repairable.length > 0) {
    lines.push(report.canRepair
      ? `Repair writes ${report.repairable.length} file${report.repairable.length === 1 ? '' : 's'} back and publishes them to the team version.`
      : 'A Maintainer of the repository can repair these files.');
  }
  return lines.join('\n');
}

/** #65 the outcome of `od ds repair --yes`. */
export function formatDsRepairResult(out: DesignSystemRepairResponse, title: string): string {
  const lines: string[] = [];
  const count = `${out.repaired.length} file${out.repaired.length === 1 ? '' : 's'}`;
  switch (out.publish.kind) {
    case 'merged': lines.push(`Repaired ${count} of ${title} in the team version. Publish a new version so projects using it can update.`); break;
    case 'in_review':
    case 'review_updated': lines.push(`Repair of ${count} of ${title} is in review · ${out.publish.approvals.current} of ${out.publish.approvals.required} approvals. Review #${out.publish.iid}`); break;
    default: lines.push(`${title} already has the repaired files in the team version.`);
  }
  if (out.manual.length > 0) lines.push(`Still damaged, upload by hand: ${out.manual.join(', ')}`);
  return lines.join('\n');
}
