// @vitest-environment jsdom
// The shared design-system page thumbnail: a sandboxed, scaled iframe that
// mounts when the box is visible (or at once where IntersectionObserver is
// absent, as in jsdom), never with allow-same-origin.

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { DesignSystemPageThumb } from '../../../src/components/design-systems/DesignSystemPageThumb';

afterEach(cleanup);

describe('DesignSystemPageThumb', () => {
  it('renders a sandboxed iframe scaled into the box', () => {
    render(<DesignSystemPageThumb src="/api/design-systems/user%3Adce6/static/preview/app-create.html" title="创建命名空间" height={96} scale={0.25} />);
    const box = screen.getByTestId('design-system-page-thumb');
    expect(box.getAttribute('data-mounted')).toBe('true');
    expect(box.style.height).toBe('96px');
    const frame = box.querySelector('iframe')!;
    expect(frame.getAttribute('src')).toBe('/api/design-systems/user%3Adce6/static/preview/app-create.html');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('loading')).toBe('lazy');
    expect(frame.style.width).toBe('400%');
    expect(frame.style.transform).toBe('scale(0.25)');
  });
});
