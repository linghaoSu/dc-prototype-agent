import {
  renderWorkbenchSectionsToMarkdown,
  requirementSectionTexts,
  requirementsContentSha,
  type RequirementsStatusResponse,
  type RequirementsVersionResponse,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import { fetchProjectFileText } from '../providers/registry';
import type { RequirementItem, RequirementSection } from './types';

export function sectionsFromMarkdown(markdown: string): RequirementSection[] {
  return Object.entries(requirementSectionTexts(markdown)).flatMap(([id, section]) => {
    const body = (section.title
      ? section.text.split('\n').slice(1).join('\n')
      : section.text.replace(/^# [^\n]+(?:\n|$)/u, '')).trim();
    if (!section.title && !body) return [];
    const title = section.title ? { zh: section.title, en: section.title } : { zh: '概述', en: 'Overview' };
    return [{ id, key: id, title, body: { zh: body, en: body } }];
  });
}

export async function readWorkbenchRequirementDraft(
  projectId: string,
  status: RequirementsStatusResponse,
  signal?: AbortSignal,
  workspaceContext?: WorkspaceCollabContext | null,
): Promise<{ markdown: string; sections: RequirementSection[] }> {
  if (!status.contentSha256) return { markdown: '', sections: status.draftSections ?? [] };
  const markdown = status.draftContent ?? await fetchProjectFileText(projectId, status.path, {
    cache: 'no-store',
    ...(signal ? { signal } : {}),
    ...(workspaceContext ? { workspaceContext } : {}),
  });
  if (markdown === null || requirementsContentSha(markdown) !== status.contentSha256) {
    throw new Error('The requirements draft changed or could not be read. Reload the requirement and try again.');
  }
  const richSections = status.draftSections;
  const matchesRichSections = richSections && [status.title, status.titleI18n?.zh, status.titleI18n?.en]
    .some((title) => title && requirementsContentSha(renderWorkbenchSectionsToMarkdown(title, richSections)) === status.contentSha256);
  return { markdown, sections: richSections && matchesRichSections ? richSections : sectionsFromMarkdown(markdown) };
}

export function workbenchRequirementFromStatus(
  projectId: string,
  status: RequirementsStatusResponse,
  draftSections: RequirementSection[],
  snapshot: RequirementsVersionResponse | null,
): RequirementItem {
  return {
    id: status.reqId,
    projectId,
    groupId: status.groupId ?? '',
    title: status.titleI18n ?? { zh: status.title, en: status.title },
    status: status.status === 'in-review' ? 'in_review' : status.status === 'confirmed' ? 'confirmed' : 'draft',
    currentVersion: status.current,
    feishuDocToken: status.feishu?.docToken ?? status.feishuDoc?.token ?? null,
    feishuUrl: status.feishu?.url ?? status.feishuDoc?.url ?? null,
    feishuTitle: status.feishu?.title ?? status.feishuDoc?.title ?? null,
    updatedAt: status.versions[0]?.submittedAt ?? '',
    draftSections,
    draftPrototypeData: status.draftPrototypeData ?? {},
    contentSha256: status.contentSha256,
    versions: status.versions.filter((version) => version.state !== 'tampered').map((version) => ({
      version: version.version,
      status: version.state === 'pending' ? 'in_review' : 'confirmed',
      confirmedAt: version.confirmed?.at ?? version.submittedAt,
      confirmedBy: version.confirmed?.by?.name ?? version.submittedBy.name,
      sections: snapshot?.version === version.version ? sectionsFromMarkdown(snapshot.content) : [],
    })),
  };
}
