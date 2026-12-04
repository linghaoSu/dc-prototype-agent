/**
 * Display copy for the server-rendered Flow reader
 * (`project-flow-viewer.ts`). The reader is an HTML document the daemon
 * renders for `GET /api/projects/:id/flow/viewer?locale=`, so its text cannot
 * come from the web dictionary; it carries one entry per web UI locale
 * (`apps/web/src/i18n/locales/*.ts`: `en` and `zh-CN`) and falls back to
 * English for any other tag. Keep the locale list in step with the web's.
 */
export interface ProjectFlowViewerCopy {
  title: string;
  subtitle: string;
  defaultState: string;
  /** `{count}` is replaced with the number of viewport sizes. */
  sizes: string;
  retiredState: string;
  aiInference: string;
  businessRelationships: string;
  originalRelationships: string;
  prototypeSize: string;
  openPrototype: string;
}

const en: ProjectFlowViewerCopy = {
  title: 'Project prototype flow',
  subtitle: 'Select a state to inspect branches. Double click to open its prototype at a chosen size.',
  defaultState: 'Default state',
  sizes: '{count} sizes',
  retiredState: 'Retired state',
  aiInference: 'AI inference',
  businessRelationships: 'Business relationships',
  originalRelationships: 'Original relationships',
  prototypeSize: 'Prototype size',
  openPrototype: 'Open prototype',
};

export const PROJECT_FLOW_VIEWER_COPY: Readonly<Record<string, ProjectFlowViewerCopy>> = {
  en,
  'zh-CN': {
    title: '项目原型流程',
    subtitle: '选择状态查看分支；双击进入原型，可选择不同尺寸。',
    defaultState: '默认状态',
    sizes: '{count} 种尺寸',
    retiredState: '历史状态',
    aiInference: 'AI 推断',
    businessRelationships: '业务关系',
    originalRelationships: '原始关系',
    prototypeSize: '原型尺寸',
    openPrototype: '打开原型',
  },
};

/** Any Chinese tag (`zh`, `zh-Hans`, `zh-TW`, …) → `zh-CN`; everything else → English. */
export function projectFlowViewerCopy(locale: string | undefined): ProjectFlowViewerCopy {
  const tag = (locale ?? '').trim();
  if (!tag) return en;
  const language = tag.split(/[-_]/u)[0]!.toLowerCase();
  return language === 'zh' ? PROJECT_FLOW_VIEWER_COPY['zh-CN']! : en;
}
