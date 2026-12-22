import {
  renderWorkbenchSectionsToMarkdown,
  requirementSectionTexts,
  requirementsContentSha,
  type FeishuRequirementDocResponse,
  type FeishuRequirementWriteResponse,
  type RequirementsStatusResponse,
  type RequirementsVersionResponse,
  type WorkspaceCollabContext,
} from '@open-design/contracts';
import { fetchProjectFileText } from '../providers/registry';
import type { RequirementItem, RequirementSection } from './types';

type DraftReceipt = Pick<FeishuRequirementWriteResponse, 'contentSha256' | 'revision' | 'sections'> & {
  feishu: { docToken: string };
  doc: { docToken: string };
};

// The status callout can advance the document revision. Feishu can also
// normalize Markdown, so compare the ordered remote sections in that case.
export function matchesFeishuWrite(
  write: DraftReceipt,
  read: DraftReceipt & Pick<FeishuRequirementDocResponse, 'markdown'>,
): boolean {
  const token = write.feishu.docToken;
  if (!token || write.doc.docToken !== token || read.feishu.docToken !== token || read.doc.docToken !== token ||
      !read.markdown.trim() || !read.contentSha256 || read.revision === null ||
      (write.revision !== null && read.revision < write.revision)) return false;
  if (write.contentSha256 === read.contentSha256) return true;
  return write.sections.length > 0 && write.sections.length === read.sections.length &&
    write.sections.every(({ heading, level, fp }, i) => {
      const section = read.sections[i];
      return Boolean(fp && section?.fp === fp && section.heading === heading && section.level === level);
    });
}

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
