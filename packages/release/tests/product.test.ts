import { describe, expect, it } from 'vitest';
import { DESIGN_LOOM_PRODUCT, assertDesignLoomNamespace, designLoomInstallIdentity } from '../src/index.js';

describe('Design Loom distribution identity', () => {
  it('has its own installer, protocol, repository and disabled update policy', () => {
    expect(DESIGN_LOOM_PRODUCT).toMatchObject({ name: 'Design Loom', appId: 'io.github.linghaosu.designloom', protocol: 'designloom', namespace: 'design-loom', updatesEnabled: false, upstreamExperienceSurveyEnabled: false });
    expect(new URL(DESIGN_LOOM_PRODUCT.repositoryUrl).pathname).toBe('/linghaoSu/dc-prototype-agent');
    expect(Object.isFrozen(DESIGN_LOOM_PRODUCT)).toBe(true);
  });
  it.each(['default', 'open-design', 'release-stable', 'release-beta', 'design-loom-/../../open-design', 'design-loom-'])('rejects foreign or unsafe namespace %s', (namespace) => {
    expect(() => assertDesignLoomNamespace(namespace)).toThrow();
  });
  it('accepts the product and explicit isolated validation namespaces', () => {
    expect(() => assertDesignLoomNamespace('design-loom')).not.toThrow();
    expect(() => assertDesignLoomNamespace('design-loom-acceptance')).not.toThrow();
  });
  it('keeps stable identity compatible and separates all experimental app identities', () => {
    const identities = ['stable', 'beta', 'prerelease', 'preview'].map((channel) =>
      designLoomInstallIdentity(channel as 'stable' | 'beta' | 'prerelease' | 'preview'));
    expect(identities[0]).toEqual({ appId: DESIGN_LOOM_PRODUCT.appId, productName: 'Design Loom', executableName: 'Design Loom' });
    expect(new Set(identities.map(({ appId }) => appId)).size).toBe(4);
    expect(identities.map(({ productName }) => productName)).toEqual(['Design Loom', 'Design Loom Beta', 'Design Loom Prerelease', 'Design Loom Preview']);
  });
  it.each([['nightly', 'Nightly'], ['canary2', 'Canary2'], ['a', 'A'], ['012345678901', '012345678901']])('supports an independent exact-name identity for %s', (channel, label) => {
    expect(designLoomInstallIdentity(channel)).toEqual({
      appId: `${DESIGN_LOOM_PRODUCT.appId}.${channel}`,
      productName: `Design Loom ${label}`,
      executableName: `Design Loom ${label}`,
    });
  });
  it.each(['', 'local', 'Nightly', 'nightly-beta', 'stable.', 'preview/foo', 'abcdefghijklm', null, undefined, 42])('rejects an invalid channel at the identity entry point: %s', (channel) => {
    expect(() => designLoomInstallIdentity(channel as string)).toThrow('RELEASE_CHANNEL');
  });
});
