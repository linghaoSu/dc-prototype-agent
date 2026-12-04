import { readFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { checkDesignConformance } from '../src/services/design-conformance/index.js';

const root = path.resolve(import.meta.dirname, '../../../design-systems');
const only = process.argv[2];
const dirs = readdirSync(root).filter((d) => !d.startsWith('_') && existsSync(path.join(root, d, 'components.html')) && existsSync(path.join(root, d, 'tokens.css')));
let total = 0;
const byKind: Record<string, number> = {};
for (const dir of dirs) {
  if (only && dir !== only) continue;
  const read = (f: string) => (existsSync(path.join(root, dir, f)) ? readFileSync(path.join(root, dir, f), 'utf8') : undefined);
  const html = read('components.html')!;
  const report = checkDesignConformance({
    html,
    sources: {
      tokensCss: read('tokens.css')!,
      ...(read('design-tokens.json') !== undefined ? { designTokensJson: read('design-tokens.json')! } : {}),
      ...(read('components.manifest.json') !== undefined ? { componentsManifestJson: read('components.manifest.json')! } : {}),
      ...(process.env.SELF === '0' ? {} : { componentsHtml: html }),
    },
    designSystem: { id: dir },
  });
  total += report.summary.issueCount;
  for (const [k, v] of Object.entries(report.summary.byKind)) byKind[k] = (byKind[k] ?? 0) + (v ?? 0);
  if (report.summary.issueCount > 0 || only) {
    console.log(`${dir}: ${report.summary.issueCount} issues; coverage ${report.summary.coverage.declarations.tokenized}/${report.summary.coverage.declarations.checked}; components ${report.summary.coverage.components.recognized} recognized / ${report.summary.coverage.components.unknown} unknown`);
    for (const i of report.issues.slice(0, only ? 100 : 6)) console.log(`   [${i.severity}] ${i.kind}/${i.detail} ${i.location.property ?? ''} ${i.actual} @${i.location.selector ?? i.location.kind} L${i.location.source?.line ?? '-'} -> ${i.suggestion?.token ?? i.suggestion?.component?.name ?? ''}`);
  }
}
console.log(`\n${dirs.length} design systems, ${total} issues`, byKind);
