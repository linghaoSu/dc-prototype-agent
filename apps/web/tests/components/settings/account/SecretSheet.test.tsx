// @vitest-environment jsdom
// F14b L4 / B13 · the Secret sheet never offers a hub-only reveal name
// (GITLAB_ACCESS_TOKEN) as a storable secret even though the hub catalog lists it.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { HubSettingsCatalog, HubUserSettingsDoc } from '@open-design/contracts';

import { I18nProvider } from '../../../../src/i18n';
import { SecretSheet } from '../../../../src/components/settings/account/SecretSheet';

const catalog: HubSettingsCatalog = {
  fixed: ['ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'GITLAB_ACCESS_TOKEN', 'OPENAI_API_KEY'],
  prefixes: ['BYOK_API_KEY:', 'MEDIA_API_KEY:'],
  idPattern: '^[a-z0-9-]{1,32}$',
};
const settings: HubUserSettingsDoc = { schemaVersion: 1, agentEnv: {}, agentModels: {}, byokProfiles: [] };

describe('SecretSheet (F14b)', () => {
  afterEach(() => cleanup());

  it('filters hub-only reveal names out of the fixed <optgroup> and never pre-selects one', () => {
    render(
      <I18nProvider initial="en">
        <SecretSheet mode="add" host="hub.acme.internal" catalog={catalog} secrets={[]} settings={settings} onSave={async () => undefined} onClose={() => undefined} />
      </I18nProvider>,
    );
    const select = screen.getByTestId('secret-sheet-name') as HTMLSelectElement;
    const values = [...select.querySelectorAll('option')].map((o) => o.value);
    expect(values).not.toContain('GITLAB_ACCESS_TOKEN');
    expect(values).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'OPENAI_API_KEY']));
    expect(select.value).toBe('ANTHROPIC_API_KEY');
  });

  it('pre-selects the first STORABLE fixed name when the catalog lists the reveal name first', () => {
    render(
      <I18nProvider initial="en">
        <SecretSheet mode="add" host={null} catalog={{ ...catalog, fixed: ['GITLAB_ACCESS_TOKEN', 'OPENAI_API_KEY'] }} secrets={[]} settings={settings} onSave={async () => undefined} onClose={() => undefined} />
      </I18nProvider>,
    );
    expect((screen.getByTestId('secret-sheet-name') as HTMLSelectElement).value).toBe('OPENAI_API_KEY');
  });
});
