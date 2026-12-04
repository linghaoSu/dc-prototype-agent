import { describe, expect, it } from 'vitest';
import { normalizePrototypeStateReference } from '@open-design/contracts';
import { observedPreviewNavigation } from '../../src/runtime/preview-flow-navigation';

const from = normalizePrototypeStateReference({ file: 'pages/orders.html', state: 'drawer', viewport: { width: 960, height: 640 } });
const message = (fileName: string, search = '') => ({ type: 'od:preview-open-file', fileName, search });
describe('observed preview navigation', () => {
  it('preserves same-file named state navigation at the actual source viewport', () => {
    const result = observedPreviewNavigation(message(from.file, '?od-state=confirm'), from);
    expect(result).toEqual({ from, to: normalizePrototypeStateReference({ file: from.file, state: 'confirm', viewport: from.viewport }), provenance: 'observed' });
  });
  it('resets to the destination default and discards origin, token, scope, ordinary query and hash fields', () => {
    const result = observedPreviewNavigation({ ...message('pages/status.html', '?token=secret&scope=old&variant=blue'), origin: 'https://old.invalid', hash: '#private', id: 'forged', from: 'forged' }, from);
    expect(result).toEqual({ from, to: normalizePrototypeStateReference({ file: 'pages/status.html', state: null, viewport: from.viewport }), provenance: 'observed' });
    expect(JSON.stringify(result)).not.toMatch(/secret|scope|old.invalid|private|forged|variant/);
  });
  it('rejects ambiguous state queries and unsafe paths or states rather than opening default silently', () => {
    for (const value of [message(from.file, '?od-state=a&od-state=b'), message('../outside.html'), message('pages/%2e%2e.html'), message('https://outside.invalid/a.html'), message(from.file, '?od-state=invalid%2Fstate'), message(from.file, `?od-state=${'x'.repeat(65)}`)]) expect(observedPreviewNavigation(value, from)).toBeNull();
    expect(observedPreviewNavigation(message(from.file), { ...from, viewport: { width: 0, height: 0 } })).toBeNull();
  });
});
