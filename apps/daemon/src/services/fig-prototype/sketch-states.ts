// These are secondary states, not destinations. One occurrence in the
// Sketch catalogue authorises each part. The actual dimensions, hierarchy
// and overrides are read from the source artboard for every generation.
import type { FigScreen } from '@open-design/contracts';
import frames from './dce6-frames.json' with { type: 'json' };

type Scene = NonNullable<FigScreen['scene']>;
type State = Exclude<NonNullable<Scene['state']>, 'deployment'>;
type Method = NonNullable<Scene['deployment']>['method'];

const methods: Record<Method, { board: string; group: string; suffix: string }> = {
  通用模板: { board: '2A5E09B6-2A77-431D-9696-54FDF26C32BF', group: 'DeployBase', suffix: 'general' },
  预置模板: { board: 'A838C744-A36C-40D0-B9D0-D0C38ED65674', group: 'HydraBase', suffix: 'preset' },
  '导入 YAML': { board: '09C5D082-A7B8-4CC0-9C51-10F4F5F5EB00', group: 'YamlInfo', suffix: 'custom' },
};

// Each supported method has a distinct source board. Clone only the route
// inputs before assembly so applyBoard re-reads every slot on the correct board.
export function deploymentVariants(pages: FigScreen[]): FigScreen[] {
  return pages.flatMap((page) => {
    const board = page.scene?.board;
    const hydra = board === methods.预置模板.board;
    if (page.scene?.state || (!hydra && board !== methods.通用模板.board)) return [];
    const variants: Method[] = hydra ? ['通用模板'] : ['预置模板', '导入 YAML'];
    return variants.map((method) => {
      const source = methods[method];
      const id = page.id + '-' + source.suffix;
      const mapped = (key: string) => (key.startsWith(page.id + '/') ? id + key.slice(page.id.length) : key);
      const variant = structuredClone(page);
      variant.id = id;
      variant.name = page.name + ' · ' + method;
      variant.scene = {
        board: source.board,
        state: 'deployment',
        terms: [method],
        deployment: { owner: page.id, method, hydra },
      };
      for (const e of variant.elements) {
        e.id = mapped(e.id);
        if (e.parent) e.parent = mapped(e.parent);
      }
      return variant;
    });
  });
}
type Template = {
  state: State;
  name: string;
  board: string;
  parts: string[];
  triggers: string[];
};
const service = ['ServiceSecondary', 'ServiceTopology'];
const tests = ['ModelTests', 'ServiceTests', 'TestDetails'];
const taskBoard = 'ECE503DE-D42B-44D8-89B9-BFCECB98B944';
const retryBoard = 'C9295800-5CD5-4C9D-AA63-E2733983A14C';

export const stateTemplates: Template[] = [
  // The Hydra launch cannot open an import form. Include the standalone
  // dialog in its own FIG. Other routes share the one on the import board.
  {
    state: 'yaml',
    name: '预览 YAML',
    board: methods['导入 YAML'].board,
    triggers: ['HydraBase'],
    parts: ['YamlBackdrop', 'YamlDialog'],
  },
  {
    state: 'sync',
    name: 'Sync 恢复',
    board: 'B45745C2-545D-45A1-BCC9-E4EDD72BBA7A',
    triggers: service,
    parts: [
      'SyncBackdrop',
      'SyncDialog',
      'SyncInfo',
      'SyncResources',
      'SyncCollapsed5',
      'SyncCollapsed4',
      'SyncOpen',
      'SyncRegion',
      'SyncSample',
      'SyncCurrent',
      'SyncDesired',
      'SyncContinuation',
    ],
  },
  {
    state: 'pause',
    name: '暂停更新',
    board: retryBoard,
    triggers: service,
    parts: ['TaskBackdrop', 'ConfirmDialog'],
  },
  {
    state: 'status',
    name: '服务状态',
    board: 'CA576A11-E732-4532-96DF-876BC698F4BC',
    triggers: service,
    parts: ['OutOfSyncTag', 'UnhealthyTag'],
  },
  {
    state: 'retry',
    name: '重新执行测试',
    board: retryBoard,
    triggers: tests,
    parts: ['TaskBackdrop', 'RetryDialog', 'RetryOption'],
  },
  {
    state: 'delete',
    name: '确认删除',
    board: taskBoard,
    triggers: [...service, ...tests, 'TemplateCard'],
    parts: ['TaskBackdrop', 'DeleteDialog'],
  },
];

export function stateSource(template: Template, kind: string) {
  // The confirm and retry dialogs use the same 1280 × 700 backdrop as
  // deletion. Cite that separately verified occurrence when composing.
  return kind === 'TaskBackdrop' ? taskBoard : template.board;
}

function kindOf(e: FigScreen['elements'][number]) {
  return (
    e.hints?.sketchGroupID && frames.entries.find((item) => item.groupId === e.hints?.sketchGroupID)?.kind
  );
}

export function interactionStates(pages: FigScreen[]) {
  const kinds = new Set(pages.flatMap((p) => p.elements.map(kindOf)));
  return stateTemplates.filter((t) => t.triggers.some((k) => kinds.has(k)));
}

export function compatibleState(screen: FigScreen) {
  const template = stateTemplates.find((t) => t.state === screen.scene?.state);
  const kinds = new Set(screen.elements.map(kindOf));
  if (screen.scene?.state === 'deployment') {
    const variant = screen.scene.deployment;
    if (!variant || !Object.hasOwn(methods, variant.method)) return false;
    const ref = methods[variant.method];
    return (
      screen.scene.board === ref.board &&
      screen.id === variant.owner + '-' + ref.suffix &&
      (variant.hydra ? variant.method === '通用模板' : variant.method !== '通用模板') &&
      kinds.has(ref.group) &&
      !!screen.scene.origin?.placements.length
    );
  }
  return !!template && template.board === screen.scene?.board && template.parts.every((k) => kinds.has(k));
}
