// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { moveIframeElement } from '../../src/components/IframeKeepAlivePool';

describe('moveIframeElement', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('moves a connected frame with the state-preserving moveBefore when available', () => {
    const from = document.createElement('div');
    const to = document.createElement('div');
    document.body.append(from, to);
    const frame = document.createElement('iframe');
    from.appendChild(frame);
    const appendChild = vi.spyOn(to, 'appendChild');
    const moveBefore = vi.fn((node: Node) => {
      // Model the DOM effect of the atomic move for the assertion below.
      Node.prototype.appendChild.call(to, node);
    });
    Object.assign(to, { moveBefore });

    moveIframeElement(to, frame);

    expect(moveBefore).toHaveBeenCalledWith(frame, null);
    expect(appendChild).not.toHaveBeenCalled();
    expect(frame.parentNode).toBe(to);
  });

  it('inserts a not-yet-connected frame with appendChild', () => {
    const to = document.createElement('div');
    document.body.append(to);
    const moveBefore = vi.fn();
    Object.assign(to, { moveBefore });
    const frame = document.createElement('iframe');

    moveIframeElement(to, frame);

    expect(moveBefore).not.toHaveBeenCalled();
    expect(frame.parentNode).toBe(to);
  });

  it('falls back to appendChild when moveBefore throws or is missing', () => {
    const from = document.createElement('div');
    const to = document.createElement('div');
    document.body.append(from, to);
    const frame = document.createElement('iframe');
    from.appendChild(frame);
    Object.assign(to, { moveBefore: () => { throw new DOMException('nope', 'HierarchyRequestError'); } });

    moveIframeElement(to, frame);

    expect(frame.parentNode).toBe(to);
  });

  it('does nothing when the frame is already the host\'s last child', () => {
    const to = document.createElement('div');
    document.body.append(to);
    const frame = document.createElement('iframe');
    to.appendChild(frame);
    const moveBefore = vi.fn();
    Object.assign(to, { moveBefore });
    const appendChild = vi.spyOn(to, 'appendChild');

    moveIframeElement(to, frame);

    expect(moveBefore).not.toHaveBeenCalled();
    expect(appendChild).not.toHaveBeenCalled();
  });
});
