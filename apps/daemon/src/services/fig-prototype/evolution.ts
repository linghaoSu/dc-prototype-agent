import type { FigScreen, FigElement } from '@open-design/contracts';
import { bindDce6 } from './dce6.js';
import { sceneCompatible } from './scenes.js';

// Only normalize explicitly equivalent Vue bindings. Renamed components,
// unknown properties and conflicting values require a designer's decision.
import rules from './dce6-aliases.json' with { type: 'json' };
const aliases: Record<string, Record<string, string>> = rules;
export function planUpgrade(screens: FigScreen[]) {
  const incompatible = new Set<string>(),
    changes = new Set<string>();
  const byId = new Map(screens.flatMap((s) => s.elements.map((el) => [el.id, el] as const)));
  function migrate(el: FigElement, issues: Set<string>) {
    if (el.masterId) {
      const master = byId.get(el.masterId);
      if (!master?.variant || master.masterId || master.component !== el.component) {
        issues.add(el.name + ' · 母组件已失效');
      }
    }
    if (!el.component) return el;
    const key = el.designKey ?? el.component;
    const props = { ...el.props };
    for (const [from, to] of Object.entries(aliases[el.component] ?? {})) {
      if (!Object.hasOwn(props, from)) continue;
      if (Object.hasOwn(props, to) && props[from] !== props[to]) {
        issues.add(key + '.' + from);
        return el;
      }
      props[to] = props[from]!;
      delete props[from];
      changes.add(key + ' · ' + from + ' → ' + to);
    }
    const next = bindDce6({ ...el, hints: { ...el.hints, ...props } });
    if (next.component !== el.component || !next.props) {
      issues.add(key);
      return el;
    }
    for (const [name, value] of Object.entries(props)) {
      if (!Object.hasOwn(next.props, name) || next.props[name] !== value) issues.add(key + '.' + name);
    }
    for (const name of Object.keys(next.props)) {
      if (!Object.hasOwn(props, name)) changes.add(key + ' · 新增 ' + name);
    }
    return { ...el, props: next.props };
  }
  const impact = [];
  const migrated: FigScreen[] = [];
  for (const screen of screens) {
    const issues = new Set<string>();
    if (!sceneCompatible(screen)) issues.add(screen.name + ' · 样板或场景组件已移除');
    const elements = screen.elements.map((el) => migrate(el, issues));
    for (const issue of issues) incompatible.add(issue);
    impact.push({
      screen: screen.id,
      name: screen.name,
      components: elements.filter((e) => e.component).length,
      derived: elements.filter((e) => e.variant || e.masterId).length,
      issues: [...issues],
    });
    migrated.push({ ...screen, elements });
  }
  return { screens: migrated, impact, changes: [...changes], incompatible: [...incompatible] };
}
