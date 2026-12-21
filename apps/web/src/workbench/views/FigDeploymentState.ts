import type { FigScreen } from '@open-design/contracts';
import type { Row } from './FigTasks';

// The approved forms expose two compute positions followed by two
// routing positions. Use the same bindings in the form, YAML and transfers.
export function roleSlots(data: Row) {
  const dynamo = data.编排框架?.toLowerCase() === 'dynamo';
  const split = data.推理模式?.replace(/\s/g, '') === 'PD分离';
  return new Map<string, string | undefined>([
    ['Prefill', split ? 'Prefill' : dynamo ? 'Worker pool' : 'model-server'],
    ['Decode', split ? 'Decode' : undefined],
    ['routing proxy', dynamo ? 'frontend' : split ? 'routing proxy' : 'llm-d router'],
    ['llm-d router', split && !dynamo ? 'llm-d router' : undefined],
  ]);
}

export function roles(mode: string, framework: string) {
  return [...roleSlots({ 推理模式: mode, 编排框架: framework }).values()].filter(
    (role): role is string => !!role,
  );
}

// A method is a full artboard in the same document. The owning route
// remains the destination for links in other requirements.
export function deploymentFrame(screens: FigScreen[], owner: string, method: string) {
  return screens.find((s) =>
    s.id === owner
      ? s.elements.some((e) => e.hints?.deployMethod === method)
      : s.scene?.deployment?.owner === owner && s.scene.deployment.method === method,
  );
}

export function deploymentValues(target: FigScreen, source: Row, values: Row) {
  const next = { ...values };
  const slots = roleSlots(source);
  for (const f of target.elements) {
    const key = f.dataKey;
    if (!key || f.action === 'filter' || f.choice || key === '挂载路径') continue;
    const alias = key === '存储目录' ? '模型子路径' : key === '模型子路径' ? '存储目录' : key;
    const original = f.hints?.role;
    const role = typeof original === 'string' && slots.get(original);
    const v =
      (role ? source[role + key.slice(String(original).length)] : undefined) ?? source[key] ?? source[alias];
    if (v !== undefined) next[f.id] = v;
  }
  return next;
}

export function serviceNameFromModel(model: string) {
  return (
    model
      .split('/')
      .at(-1)
      ?.toLowerCase()
      .replace(/[^a-z\d]+/g, '-')
      .replace(/^-+/, '')
      .slice(0, 32)
      .replace(/-+$/, '') ?? ''
  );
}
