import type { ReactElement, ReactNode } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { DocumentMarkdownBody } from './DocumentMarkdownBody';
import type {
  LocalizedText,
  RequirementItem,
  RequirementSection,
  VersionSelector,
  WorkbenchLocale,
} from '../types';

export interface ComparePrototypePaneContext {
  version: VersionSelector;
  highlightedSectionId: string | null;
}

export interface CompareStageProps {
  locale?: WorkbenchLocale;
  version: VersionSelector;
  sections?: readonly RequirementSection[];
  requirement?: RequirementItem;
  highlightedSectionId?: string | null;
  activeDocSectionId?: string | null;
  linkedSourceLabel?: string | null;
  onHighlightFromDoc: (sectionId: string) => void;
  onClearHighlight?: () => void;
  renderPrototypePane: ReactNode | ((context: ComparePrototypePaneContext) => ReactNode);
  className?: string;
}

function pickText(text: LocalizedText, locale: WorkbenchLocale): string {
  return locale === 'en' ? text.en : text.zh;
}

function formatVersionLabel(version: VersionSelector, locale: WorkbenchLocale): string {
  if (version === 'draft') {
    return locale === 'en' ? 'Current Draft' : '当前草稿';
  }
  return `v${version}`;
}

function resolveSections(
  sections: readonly RequirementSection[] | undefined,
  requirement: RequirementItem | undefined,
  version: VersionSelector,
): readonly RequirementSection[] {
  if (sections) {
    return sections;
  }
  if (!requirement) {
    return [];
  }
  if (version === 'draft') {
    return requirement.draftSections;
  }
  return requirement.versions.find((v) => v.version === version)?.sections ?? [];
}

/**
 * Side-by-side Compare stage pairing the read-only PRD sections for a single
 * `VersionSelector` with the matching prototype pane for that exact version.
 * Supports bidirectional highlight linkage without remounting either pane.
 */
export function CompareStage({
  locale = 'zh',
  version,
  sections,
  requirement,
  highlightedSectionId = null,
  activeDocSectionId,
  linkedSourceLabel = null,
  onHighlightFromDoc,
  onClearHighlight,
  renderPrototypePane,
  className,
}: CompareStageProps): ReactElement {
  const [internalDocSectionId, setInternalDocSectionId] = useState<string | null>(null);
  const sectionRefs = useRef<Map<string, HTMLElement>>(new Map());

  const resolvedSections = useMemo(
    () => resolveSections(sections, requirement, version),
    [sections, requirement, version],
  );

  const selectedDocSectionId =
    activeDocSectionId !== undefined ? activeDocSectionId : internalDocSectionId;

  useEffect(() => {
    if (!highlightedSectionId) {
      return;
    }
    const target = sectionRefs.current.get(highlightedSectionId);
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'nearest' });
    }
  }, [highlightedSectionId]);

  const versionLabel = formatVersionLabel(version, locale);
  const versionAttr = String(version);

  const prototypeContent =
    typeof renderPrototypePane === 'function'
      ? renderPrototypePane({ version, highlightedSectionId: highlightedSectionId ?? null })
      : renderPrototypePane;

  return (
    <div
      className={['wb-split-compare', className].filter(Boolean).join(' ')}
      data-compare-version={versionAttr}
    >
      <section
        className="wb-compare-pane wb-compare-left"
        aria-label={locale === 'en' ? 'Requirement sections' : '需求文档对照区'}
        data-compare-version={versionAttr}
      >
        <header className="wb-compare-pane-header">
          <div className="wb-compare-pane-title-group">
            <span className="wb-compare-pane-title">
              {locale === 'en' ? 'Requirement Document' : '需求文档'}
            </span>
            <span className="wb-compare-version-badge">{versionLabel}</span>
          </div>
          {(highlightedSectionId || linkedSourceLabel) && (
            <div className="wb-compare-link-status">
              <span className="wb-link-dot" aria-hidden="true" />
              <span className="wb-compare-link-label">
                {linkedSourceLabel ??
                  (locale === 'en' ? 'Linked from prototype' : '已关联原型定位')}
              </span>
              {onClearHighlight && (
                <button
                  type="button"
                  className="wb-compare-link-clear"
                  aria-label={locale === 'en' ? 'Clear highlight' : '清除定位'}
                  onClick={() => {
                    if (activeDocSectionId === undefined) {
                      setInternalDocSectionId(null);
                    }
                    onClearHighlight();
                  }}
                >
                  ×
                </button>
              )}
            </div>
          )}
        </header>

        <div className="wb-compare-left-body">
          {resolvedSections.length === 0 ? (
            <div className="wb-compare-empty">
              {locale === 'en'
                ? `No sections available for ${versionLabel}.`
                : `${versionLabel} 暂无可对照的需求章节。`}
            </div>
          ) : (
            resolvedSections.map((section) => {
              const isHighlightedFromProto = highlightedSectionId === section.id;
              const isSelectedFromDoc = selectedDocSectionId === section.id;
              const isActive = isHighlightedFromProto || isSelectedFromDoc;

              const sectionClasses = [
                'wb-compare-section',
                isHighlightedFromProto ? 'is-highlighted' : '',
                isSelectedFromDoc ? 'is-selected' : '',
              ]
                .filter(Boolean)
                .join(' ');

              const bodyText = pickText(section.body, locale);

              const handleSelectSection = () => {
                if (activeDocSectionId === undefined) {
                  setInternalDocSectionId(section.id);
                }
                onHighlightFromDoc(section.id);
              };

              return (
                <article
                  key={section.id}
                  ref={(el) => {
                    if (el) {
                      sectionRefs.current.set(section.id, el);
                    } else {
                      sectionRefs.current.delete(section.id);
                    }
                  }}
                  className={sectionClasses}
                  data-section-id={section.id}
                >
                  <div
                    role="button"
                    tabIndex={0}
                    className="wb-compare-section-trigger"
                    aria-pressed={isActive}
                    onClick={(event) => {
                      if ((event.target as HTMLElement | null)?.closest('a')) {
                        return;
                      }
                      handleSelectSection();
                    }}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) {
                        return;
                      }
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        handleSelectSection();
                      }
                    }}
                  >
                    <div className="wb-compare-section-head">
                      <span className="wb-compare-section-key">{section.key}</span>
                      <span className="wb-compare-section-title">
                        {pickText(section.title, locale)}
                      </span>
                      {isHighlightedFromProto && (
                        <span className="wb-link-dot" aria-hidden="true" />
                      )}
                    </div>
                    <div className="wb-compare-section-body">
                      <DocumentMarkdownBody content={bodyText} sectionId={`cmp-${section.id}`} />
                    </div>
                  </div>
                </article>
              );
            })
          )}
        </div>
      </section>

      <section
        className="wb-compare-pane wb-compare-right"
        aria-label={locale === 'en' ? 'Prototype preview' : '原型对照区'}
        data-compare-version={versionAttr}
      >
        <header className="wb-compare-pane-header">
          <div className="wb-compare-pane-title-group">
            <span className="wb-compare-pane-title">
              {locale === 'en' ? 'Prototype Preview' : '交互原型'}
            </span>
            <span className="wb-compare-version-badge">{versionLabel}</span>
          </div>
        </header>
        <div className="wb-compare-right-body">{prototypeContent}</div>
      </section>
    </div>
  );
}
