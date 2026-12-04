import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  buildManualEditBridge,
  buildManualEditBridgeStyle,
  buildManualEditKeyboardGuard,
  isMeaningfulManualEditElement,
  isManualEditHostNode,
  isSourceMappableManualEditElement,
  manualEditDomPathForElement,
  manualEditStableIdForElement,
} from '../../src/edit-mode/bridge';

describe('source target hierarchy', () => {
  it('publishes nearest included source parents while retaining hidden nodes and excluding runtime-only or tiny parents', async () => {
    const dom = new JSDOM(`<main data-od-source-path="path-0"><div data-od-source-path="path-0-0" id="tiny"><p data-od-source-path="path-0-0-0">Nested copy</p></div><nav hidden data-od-source-path="path-0-1"><span data-od-source-path="path-0-1-0">Hidden state</span></nav><div id="runtime"><p data-od-source-path="path-0-2">Mapped leaf</p></div></main>${buildManualEditBridge(false, 'page.html', { requireSourcePath: true })}`, { runScripts: 'dangerously', url: 'http://localhost' });
    dom.window.Element.prototype.getBoundingClientRect = function () { const size = this.id === 'tiny' ? 1 : 100; return { x: 0, y: 0, width: size, height: size, top: 0, left: 0, bottom: size, right: size, toJSON: () => ({}) }; };
    const posts = vi.fn(); dom.window.parent.postMessage = posts;
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'od-edit-mode', enabled: true } }));
    await new Promise<void>(resolve => dom.window.setTimeout(resolve, 0));
    const targets = posts.mock.calls.find(call => call[0].type === 'od-edit-targets')?.[0].targets;
    expect(targets.map((target: { id: string; parentId: string | null }) => ({ id: target.id, parentId: target.parentId }))).toEqual([
      { id: 'path-0', parentId: null }, { id: 'path-0-0-0', parentId: 'path-0' },
      { id: 'path-0-1', parentId: 'path-0' }, { id: 'path-0-1-0', parentId: 'path-0-1' },
      { id: 'path-0-2', parentId: 'path-0' },
    ]);
    expect(targets.find((target: { id: string }) => target.id === 'path-0-1-0').isHidden).toBe(true);
    dom.window.document.querySelector('p[data-od-source-path=\"path-0-0-0\"]')!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(posts.mock.calls.find(call => call[0].type === 'od-edit-select')?.[0].target.parentId).toBe('path-0');
    dom.window.close();
  });
});

describe('named URL source ownership', () => {
  it('detects delayed script text changes and refuses inline or host text edits', () => {
    const dom = new JSDOM(`<p data-od-source-path="path-0" data-od-source-text="Static">Static</p>${buildManualEditBridge(true, 'page.html', { requireSourcePath: true })}`, { runScripts: 'dangerously', url: 'http://localhost' });
    const text = dom.window.document.querySelector('p')!;
    const posts = vi.fn(); dom.window.parent.postMessage = posts;
    // A page script can change the text after the bridge has booted.
    text.textContent = 'Runtime';
    text.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(posts).toHaveBeenCalledWith(expect.objectContaining({ type: 'od-edit-select', target: expect.objectContaining({ kind: 'container', runtimeTextOwned: true }) }), '*');
    expect(text.hasAttribute('contenteditable')).toBe(false);
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'od-edit-preview-text', id: 'path-0', value: 'Host overwrite' } }));
    expect(text.textContent).toBe('Runtime');
    dom.window.close();
  });

  it('keeps user text edits editable and excludes dynamic explicit IDs without a source path', () => {
    const dom = new JSDOM(`<p data-od-source-path="path-0" data-od-source-text="Static">Static</p>${buildManualEditBridge(true, 'page.html', { requireSourcePath: true })}`, { runScripts: 'dangerously', url: 'http://localhost' });
    const text = dom.window.document.querySelector('p')!;
    const posts = vi.fn(); dom.window.parent.postMessage = posts;
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'od-edit-preview-text', id: 'path-0', value: 'User draft' } }));
    text.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(posts).toHaveBeenCalledWith(expect.objectContaining({ type: 'od-edit-select', target: expect.objectContaining({ kind: 'text', runtimeTextOwned: false }) }), '*');
    expect(text.hasAttribute('contenteditable')).toBe(true);
    text.textContent = 'Inline edit';
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'od-edit-text-finish', commit: true } }));
    text.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(posts.mock.calls.at(-2)?.[0].target).toMatchObject({ kind: 'text', runtimeTextOwned: false });
    expect(posts.mock.calls.find(call => call[0].type === 'od-edit-select')?.[0].target.outerHtml).not.toContain('data-od-source-text');
    const dynamic = dom.window.document.createElement('p'); dynamic.dataset.odId = 'dynamic'; dynamic.textContent = 'Dynamic'; dom.window.document.body.appendChild(dynamic);
    posts.mockClear(); dynamic.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(posts.mock.calls.some(call => call[0].type === 'od-edit-select')).toBe(false);
    expect(dynamic.hasAttribute('contenteditable')).toBe(false);
    dom.window.close();
  });
});

describe('manual edit pointer gesture lifecycle', () => {
  function fixture() {
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><div data-od-id="box" style="width:100px;height:80px"><span>Box</span></div></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const box = dom.window.document.querySelector('[data-od-id="box"]') as HTMLElement;
    box.getBoundingClientRect = () => ({ x: 10, y: 20, width: 100, height: 80, left: 10, top: 20, right: 110, bottom: 100, toJSON: () => ({}) } as DOMRect);
    box.setPointerCapture = vi.fn();
    box.releasePointerCapture = vi.fn();
    const posts: Array<{ type: string; id?: string; styles?: Record<string, string> }> = [];
    dom.window.parent.postMessage = ((message: unknown) => posts.push(message as typeof posts[number])) as typeof dom.window.parent.postMessage;
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'od-edit-selected-target', id: 'box' } }));
    const pointer = (target: EventTarget, type: string, x: number, y: number, pointerId = 7, isPrimary = true, shiftKey = false) => {
      const event = new dom.window.MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true, shiftKey });
      Object.defineProperties(event, { pointerId: { value: pointerId }, isPrimary: { value: isPrimary } });
      target.dispatchEvent(event);
    };
    return { dom, box, posts, pointer };
  }

  it.each([
    ['n', '100px', '65px', 'translate(0px, 15px)'],
    ['ne', '120px', '65px', 'translate(0px, 15px)'],
    ['e', '120px', '80px', ''],
    ['se', '120px', '95px', ''],
    ['s', '100px', '95px', ''],
    ['sw', '80px', '95px', 'translate(20px, 0px)'],
    ['w', '80px', '80px', 'translate(20px, 0px)'],
    ['nw', '80px', '65px', 'translate(20px, 15px)'],
  ])('resizes %s in iframe CSS pixels and commits exactly once', (direction, width, height, transform) => {
    const { dom, box, posts, pointer } = fixture();
    const handle = dom.window.document.querySelector(`[data-od-edit-resize-direction="${direction}"]`);
    expect(handle).not.toBeNull();
    pointer(handle!, 'pointerdown', 40, 40);
    pointer(box, 'pointermove', 60, 55);
    pointer(box, 'pointerup', 60, 55);
    pointer(box, 'pointerup', 60, 55);
    expect(box.style.width).toBe(width);
    expect(box.style.height).toBe(height);
    expect(box.style.transform).toBe(transform);
    const commits = posts.filter((message) => message.type === 'od-edit-resize-commit');
    expect(commits).toHaveLength(1);
    expect(commits[0]).toMatchObject({ id: 'box', styles: expect.objectContaining(/[we]/.test(direction) ? { width: expect.any(String) } : { height: expect.any(String) }) });
    expect(box.setPointerCapture).toHaveBeenCalledWith(7);
    expect(box.releasePointerCapture).toHaveBeenCalledTimes(1);
    expect(posts.at(-1)).toMatchObject({ type: 'od-edit-targets', targets: expect.arrayContaining([expect.objectContaining({ id: 'box', styles: expect.objectContaining({ width, height }) })]) });
    dom.window.close();
  });

  it('allows the first selection after the host clears a completed resize', () => {
    const { dom, box, posts, pointer } = fixture();
    const handle = dom.window.document.querySelector('[data-od-edit-resize-direction="e"]')!;
    pointer(handle, 'pointerdown', 40, 40);
    pointer(box, 'pointermove', 60, 40);
    pointer(box, 'pointerup', 60, 40);
    // The replaced handle does not receive a native click before Save clears it.
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'od-edit-selected-target', id: null } }));
    posts.length = 0;
    box.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(posts.filter((message) => message.type === 'od-edit-select')).toHaveLength(1);
    expect(box.getAttribute('data-od-edit-selected')).toBe('true');
    dom.window.close();
  });

  it.each(['pointercancel', 'lostpointercapture'])('restores exact authored styles on %s without committing', (type) => {
    const { dom, box, posts, pointer } = fixture();
    box.style.transform = 'rotate(12deg)';
    const original = box.getAttribute('style');
    pointer(box, 'pointerdown', 10, 20);
    pointer(box, 'pointermove', 40, 50);
    pointer(box, type, 40, 50);
    expect(box.getAttribute('style')).toBe(original);
    expect(posts.some((message) => message.type.endsWith('-commit'))).toBe(false);
    dom.window.close();
  });

  it('isolates the active pointer and cancels a pending gesture when edit mode exits', () => {
    const { dom, box, posts, pointer } = fixture();
    pointer(box, 'pointerdown', 10, 20);
    pointer(box, 'pointermove', 80, 90, 9, false);
    pointer(box, 'pointerup', 80, 90, 9, false);
    expect(box.style.transform).toBe('');
    pointer(box, 'pointermove', 30, 40);
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'od-edit-mode', enabled: false } }));
    expect(box.style.transform).toBe('');
    pointer(box, 'pointerup', 30, 40);
    expect(posts.some((message) => message.type.endsWith('-commit'))).toBe(false);
    dom.window.close();
  });

  it.each(['pointercancel', 'lostpointercapture', 'Escape', 'blur'])('restores resized dimensions and authored priorities on %s', (type) => {
    const { dom, box, posts, pointer } = fixture();
    box.style.setProperty('width', '100px', 'important');
    box.style.transform = 'rotate(12deg)';
    const original = box.getAttribute('style');
    const handle = dom.window.document.querySelector('[data-od-edit-resize-direction="nw"]')!;
    pointer(handle, 'pointerdown', 40, 40);
    pointer(box, 'pointermove', 60, 55);
    if (type === 'Escape') box.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    else if (type === 'blur') dom.window.dispatchEvent(new dom.window.Event('blur'));
    else pointer(box, type, 60, 55);
    pointer(box, 'pointerup', 60, 55);
    expect(box.getAttribute('style')).toBe(original);
    expect(posts.some((message) => message.type.endsWith('-commit'))).toBe(false);
    expect(box.releasePointerCapture).toHaveBeenCalledTimes(1);
    dom.window.close();
  });

  it('does not turn a handle click or tiny movement into a source change', () => {
    const { dom, box, posts, pointer } = fixture();
    const handle = dom.window.document.querySelector('[data-od-edit-resize-direction="se"]')!;
    pointer(handle, 'pointerdown', 40, 40);
    pointer(box, 'pointermove', 42, 43);
    pointer(box, 'pointerup', 42, 43);
    expect(box.style.width).toBe('100px');
    expect(box.style.height).toBe('80px');
    expect(posts.some((message) => message.type.endsWith('-commit'))).toBe(false);
    dom.window.close();
  });

  it.each(['row', 'column'])('keeps a resized %s flex item at its used size across consecutive gestures', (direction) => {
    const { dom, box, posts, pointer } = fixture();
    box.parentElement!.style.cssText = `display:flex;flex-direction:${direction}`;
    box.style.setProperty('flex-shrink', '1', 'important');
    const handleDirection = direction === 'row' ? 'e' : 's';
    const move = () => {
      const handle = dom.window.document.querySelector(`[data-od-edit-resize-direction="${handleDirection}"]`)!;
      pointer(handle, 'pointerdown', 40, 40);
      pointer(box, 'pointermove', direction === 'row' ? 60 : 40, direction === 'row' ? 40 : 60);
      pointer(box, 'pointerup', direction === 'row' ? 60 : 40, direction === 'row' ? 40 : 60);
    };
    move();
    expect(box.style.flex).toBe('0 0 auto');
    move();
    expect(direction === 'row' ? box.style.width : box.style.height).toBe(direction === 'row' ? '140px' : '120px');
    expect(posts.filter((message) => message.type === 'od-edit-resize-commit')).toHaveLength(2);
    expect(posts.filter((message) => message.type === 'od-edit-resize-commit')[0]?.styles).toMatchObject({ flex: 'none' });
    dom.window.close();
  });

  it('restores authored flex longhands and priorities on cancelled resize without changing the parent', () => {
    const { dom, box, pointer, posts } = fixture();
    box.parentElement!.style.cssText = 'display:flex;gap:12px';
    box.style.setProperty('flex-shrink', '1', 'important');
    box.style.setProperty('flex-basis', '40%', 'important');
    const original = box.getAttribute('style');
    const parent = box.parentElement!.getAttribute('style');
    const handle = dom.window.document.querySelector('[data-od-edit-resize-direction="e"]')!;
    pointer(handle, 'pointerdown', 40, 40);
    pointer(box, 'pointermove', 60, 40);
    expect(box.style.flexShrink).toBe('0');
    pointer(box, 'pointercancel', 60, 40);
    expect(box.getAttribute('style')).toBe(original);
    expect(box.parentElement!.getAttribute('style')).toBe(parent);
    expect(posts.some((message) => message.type === 'od-edit-resize-commit')).toBe(false);
    dom.window.close();
  });

  it('does not change flex sizing for a cross-axis resize', () => {
    const { dom, box, pointer, posts } = fixture();
    box.parentElement!.style.display = 'flex';
    box.style.flex = '1 1 50%';
    const handle = dom.window.document.querySelector('[data-od-edit-resize-direction="s"]')!;
    pointer(handle, 'pointerdown', 40, 40);
    pointer(box, 'pointermove', 40, 60);
    pointer(box, 'pointerup', 40, 60);
    expect(box.style.flex).toBe('1 1 50%');
    expect(posts.find((message) => message.type === 'od-edit-resize-commit')?.styles).not.toHaveProperty('flex');
    dom.window.close();
  });

  it('focuses the iframe gesture context so Escape works after a parent toolbar action', () => {
    const { dom, box, pointer } = fixture();
    const focus = vi.fn();
    dom.window.focus = focus;
    Object.defineProperty(dom.window, 'parent', { configurable: true, value: { postMessage: vi.fn() } });
    const handle = dom.window.document.querySelector('[data-od-edit-resize-direction="e"]')!;
    pointer(handle, 'pointerdown', 40, 40);
    expect(focus).toHaveBeenCalledOnce();
    pointer(box, 'pointercancel', 40, 40);
    dom.window.close();
  });

  it('does not commit irrelevant edge movement or a gesture returned to its origin', () => {
    const { dom, box, posts, pointer } = fixture();
    const east = dom.window.document.querySelector('[data-od-edit-resize-direction="e"]')!;
    pointer(east, 'pointerdown', 40, 40);
    pointer(box, 'pointermove', 40, 90);
    pointer(box, 'pointerup', 40, 90);
    const northWest = dom.window.document.querySelector('[data-od-edit-resize-direction="nw"]')!;
    const original = box.getAttribute('style');
    pointer(northWest, 'pointerdown', 40, 40);
    pointer(box, 'pointermove', 60, 60);
    pointer(box, 'pointermove', 40, 40);
    pointer(box, 'pointerup', 40, 40);
    expect(box.getAttribute('style')).toBe(original);
    expect(posts.some((message) => message.type.endsWith('-commit'))).toBe(false);
    dom.window.close();
  });

  it.each([
    ['se', '125px', '100px', ''],
    ['nw', '75px', '60px', 'translate(25px, 20px)'],
    ['e', '125px', '80px', ''],
  ])('constrains Shift %s corners proportionally while preserving edge behavior', (direction, width, height, transform) => {
    const { dom, box, pointer } = fixture();
    const handle = dom.window.document.querySelector(`[data-od-edit-resize-direction="${direction}"]`)!;
    pointer(handle, 'pointerdown', 40, 40);
    pointer(box, 'pointermove', 65, 50, 7, true, true);
    pointer(box, 'pointerup', 65, 50, 7, true, true);
    expect(box.style.width).toBe(width);
    expect(box.style.height).toBe(height);
    expect(box.style.transform).toBe(transform);
    dom.window.close();
  });

  it('preserves translate-before-rotate order across consecutive drags', () => {
    const { dom, box, pointer } = fixture();
    box.style.transform = 'translate(10px, 20px) rotate(45deg)';
    pointer(box, 'pointerdown', 10, 20);
    pointer(box, 'pointermove', 30, 40);
    pointer(box, 'pointerup', 30, 40);
    expect(box.style.transform).toBe('translate(10px, 20px) rotate(45deg) translate(20px, 20px)');
    pointer(box, 'pointerdown', 30, 40);
    pointer(box, 'pointermove', 40, 55);
    pointer(box, 'pointerup', 40, 55);
    expect(box.style.transform).toBe('translate(10px, 20px) rotate(45deg) translate(30px, 35px)');
    dom.window.close();
  });

  it('extracts only the last managed translate even when the authored prefix contains an identical translate', () => {
    const { dom, box, pointer } = fixture();
    box.style.transform = 'translate(10px, 20px) rotate(45deg) translate(10px, 20px)';
    pointer(box, 'pointerdown', 10, 20);
    pointer(box, 'pointermove', 30, 40);
    pointer(box, 'pointerup', 30, 40);
    expect(box.style.transform).toBe('translate(10px, 20px) rotate(45deg) translate(30px, 40px)');
    dom.window.close();
  });

  it.each(['content-box', 'border-box'])('resizes authored %s dimensions without counting padding twice', (boxSizing) => {
    const { dom, box, posts, pointer } = fixture();
    box.style.boxSizing = boxSizing;
    box.style.padding = '10px';
    box.style.border = '2px solid';
    const handle = dom.window.document.querySelector('[data-od-edit-resize-direction="se"]')!;
    pointer(handle, 'pointerdown', 40, 40);
    pointer(box, 'pointermove', 60, 55);
    pointer(box, 'pointerup', 60, 55);
    expect(posts.find((message) => message.type === 'od-edit-resize-commit')?.styles).toEqual({ width: '120px', height: '95px' });
    dom.window.close();
  });

  it('clamps a west/north resize and keeps the opposite edge anchored', () => {
    const { dom, box, posts, pointer } = fixture();
    const handle = dom.window.document.querySelector('[data-od-edit-resize-direction="nw"]')!;
    pointer(handle, 'pointerdown', 40, 40);
    pointer(box, 'pointermove', 240, 240);
    pointer(box, 'pointerup', 240, 240);
    expect(posts.find((message) => message.type === 'od-edit-resize-commit')?.styles).toEqual({ width: '1px', height: '1px', transform: 'translate(99px, 79px)' });
    dom.window.close();
  });

  it('preserves stylesheet transforms and uses ancestor scale for local resize dimensions', () => {
    const { dom, box, posts, pointer } = fixture();
    const stylesheet = dom.window.document.createElement('style');
    stylesheet.textContent = '.authored-transform { transform: matrix(1, 0, 0, 1, 12, 16) }';
    dom.window.document.head.appendChild(stylesheet);
    box.classList.add('authored-transform');
    box.parentElement!.style.transform = 'matrix(2, 0, 0, 2, 0, 0)';
    const handle = dom.window.document.querySelector('[data-od-edit-resize-direction="nw"]')!;
    pointer(handle, 'pointerdown', 40, 40);
    pointer(box, 'pointermove', 60, 60);
    pointer(box, 'pointerup', 60, 60);
    expect(posts.find((message) => message.type === 'od-edit-resize-commit')?.styles).toEqual({ width: '90px', height: '70px', transform: 'matrix(1, 0, 0, 1, 12, 16) translate(10px, 10px)' });
    dom.window.close();
  });

  it('cancels when the source element is replaced before pointerup', async () => {
    const { dom, box, posts, pointer } = fixture();
    const handle = dom.window.document.querySelector('[data-od-edit-resize-direction="se"]')!;
    pointer(handle, 'pointerdown', 40, 40);
    pointer(box, 'pointermove', 60, 55);
    box.replaceWith(box.cloneNode(true));
    await Promise.resolve();
    pointer(dom.window.document, 'pointerup', 60, 55);
    expect(posts.some((message) => message.type.endsWith('-commit'))).toBe(false);
    expect(box.style.width).toBe('100px');
    expect(box.releasePointerCapture).toHaveBeenCalledTimes(1);
    dom.window.close();
  });
});

describe('manual edit bridge target normalization', () => {
  it('prefers explicit data-od-id over generated ids', () => {
    const dom = new JSDOM('<main><h1 data-od-id="hero">Title</h1></main>');
    const target = dom.window.document.querySelector('h1')!;

    expect(manualEditStableIdForElement(target)).toBe('hero');
    expect(target.getAttribute('data-od-runtime-id')).toBeNull();
  });

  it('generates stable DOM path ids for unannotated elements', () => {
    const dom = new JSDOM('<main><section><p>First</p><p>Second</p></section></main>');
    const target = dom.window.document.querySelectorAll('p')[1]!;

    expect(manualEditDomPathForElement(target)).toBe('path-0-0-1');
    expect(manualEditStableIdForElement(target)).toBe('path-0-0-1');
    expect(manualEditStableIdForElement(target)).toBe('path-0-0-1');
    expect(target.getAttribute('data-od-runtime-id')).toBe('path-0-0-1');
  });

  it('generates DOM path ids against source-shaped children, ignoring host shim nodes', () => {
    const dom = new JSDOM(
      '<script data-od-sandbox-shim></script><main><section><p>First</p><p>Second</p></section></main><script data-od-edit-bridge></script>',
    );
    const target = dom.window.document.querySelectorAll('p')[1]!;

    expect(isManualEditHostNode(dom.window.document.querySelector('[data-od-sandbox-shim]')!)).toBe(true);
    expect(manualEditDomPathForElement(target)).toBe('path-0-0-1');
  });

  it('discovers meaningful elements and ignores tiny or irrelevant elements', () => {
    const dom = new JSDOM('<main><h1 data-od-source-path="path-0-0">Title</h1><script>1</script></main>');
    const title = dom.window.document.querySelector('h1')!;
    const script = dom.window.document.querySelector('script')!;

    expect(isMeaningfulManualEditElement(title, { width: 80, height: 24 })).toBe(true);
    expect(isMeaningfulManualEditElement(title, { width: 3, height: 24 })).toBe(false);
    expect(isMeaningfulManualEditElement(script, { width: 80, height: 24 })).toBe(false);
  });

  it('keeps source-mappable display:none targets available for the layers panel', async () => {
    const posts: Array<{ type?: string; targets?: Array<{ id: string; isHidden?: boolean }> }> = [];
    const dom = new JSDOM(
      `<main>
        <h1 data-od-source-path="path-0-0">Visible title</h1>
        <section data-od-source-path="path-0-1" style="display:none">
          <p data-od-source-path="path-0-1-0">Hidden author notes</p>
        </section>
      </main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const visible = dom.window.document.querySelector('h1')!;
    const hiddenSection = dom.window.document.querySelector('section')!;
    const hiddenParagraph = dom.window.document.querySelector('p')!;
    visible.getBoundingClientRect = () => ({
      x: 0, y: 0, width: 160, height: 32,
      top: 0, right: 160, bottom: 32, left: 0,
      toJSON: () => ({}),
    } as DOMRect);
    hiddenSection.getBoundingClientRect = () => ({
      x: 0, y: 0, width: 0, height: 0,
      top: 0, right: 0, bottom: 0, left: 0,
      toJSON: () => ({}),
    } as DOMRect);
    hiddenParagraph.getBoundingClientRect = hiddenSection.getBoundingClientRect;
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string; targets?: Array<{ id: string; isHidden?: boolean }> });
    }) as typeof dom.window.parent.postMessage;

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-mode', enabled: true },
    }));
    await new Promise((resolve) => dom.window.setTimeout(resolve, 0));

    const targetsMessage = posts.find((message) => message.type === 'od-edit-targets');
    expect(targetsMessage?.targets?.map((target) => target.id)).toEqual([
      'path-0-0',
      'path-0-1',
      'path-0-1-0',
    ]);
    expect(targetsMessage?.targets?.find((target) => target.id === 'path-0-1')?.isHidden).toBe(true);
    expect(targetsMessage?.targets?.find((target) => target.id === 'path-0-1-0')?.isHidden).toBe(true);

    dom.window.close();
  });

  it('treats hidden containers as layout editable targets', async () => {
    const posts: Array<{ type?: string; targets?: Array<{ id: string; isHidden?: boolean; isLayoutContainer?: boolean }> }> = [];
    const dom = new JSDOM(
      `<main>
        <section data-od-source-path="path-0-0" style="display:none">
          <p data-od-source-path="path-0-0-0">Hidden layout copy</p>
        </section>
      </main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const section = dom.window.document.querySelector('section')!;
    const paragraph = dom.window.document.querySelector('p')!;
    section.getBoundingClientRect = () => ({
      x: 0, y: 0, width: 0, height: 0,
      top: 0, right: 0, bottom: 0, left: 0,
      toJSON: () => ({}),
    } as DOMRect);
    paragraph.getBoundingClientRect = section.getBoundingClientRect;
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string; targets?: Array<{ id: string; isHidden?: boolean; isLayoutContainer?: boolean }> });
    }) as typeof dom.window.parent.postMessage;

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-mode', enabled: true },
    }));
    await new Promise((resolve) => dom.window.setTimeout(resolve, 0));

    const targetsMessage = posts.find((message) => message.type === 'od-edit-targets');
    const hiddenSection = targetsMessage?.targets?.find((target) => target.id === 'path-0-0');
    const hiddenParagraph = targetsMessage?.targets?.find((target) => target.id === 'path-0-0-0');
    expect(hiddenSection?.isHidden).toBe(true);
    expect(hiddenSection?.isLayoutContainer).toBe(true);
    expect(hiddenParagraph?.isLayoutContainer).toBe(false);

    dom.window.close();
  });

  it('does not treat visibility-hidden block containers as layout editable targets', async () => {
    const posts: Array<{ type?: string; targets?: Array<{ id: string; isHidden?: boolean; isLayoutContainer?: boolean }> }> = [];
    const dom = new JSDOM(
      `<main>
        <section data-od-source-path="path-0-0" style="visibility:hidden">
          <p data-od-source-path="path-0-0-0">Hidden block copy</p>
        </section>
      </main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const section = dom.window.document.querySelector('section')!;
    const paragraph = dom.window.document.querySelector('p')!;
    section.getBoundingClientRect = () => ({
      x: 0, y: 0, width: 160, height: 32,
      top: 0, right: 160, bottom: 32, left: 0,
      toJSON: () => ({}),
    } as DOMRect);
    paragraph.getBoundingClientRect = () => ({
      x: 8, y: 8, width: 140, height: 20,
      top: 8, right: 148, bottom: 28, left: 8,
      toJSON: () => ({}),
    } as DOMRect);
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string; targets?: Array<{ id: string; isHidden?: boolean; isLayoutContainer?: boolean }> });
    }) as typeof dom.window.parent.postMessage;

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-mode', enabled: true },
    }));
    await new Promise((resolve) => dom.window.setTimeout(resolve, 0));

    const targetsMessage = posts.find((message) => message.type === 'od-edit-targets');
    const hiddenSection = targetsMessage?.targets?.find((target) => target.id === 'path-0-0');
    expect(hiddenSection?.isHidden).toBe(true);
    expect(hiddenSection?.isLayoutContainer).toBe(false);

    dom.window.close();
  });

  it('does not treat block containers hidden only by an ancestor as layout editable targets', async () => {
    const posts: Array<{ type?: string; targets?: Array<{ id: string; isHidden?: boolean; isLayoutContainer?: boolean }> }> = [];
    const dom = new JSDOM(
      `<main>
        <div data-od-source-path="path-0-0" style="display:none">
          <section data-od-source-path="path-0-0-0">Nested hidden section</section>
        </div>
      </main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const wrapper = dom.window.document.querySelector('div')!;
    const section = dom.window.document.querySelector('section')!;
    wrapper.getBoundingClientRect = () => ({
      x: 0, y: 0, width: 0, height: 0,
      top: 0, right: 0, bottom: 0, left: 0,
      toJSON: () => ({}),
    } as DOMRect);
    section.getBoundingClientRect = wrapper.getBoundingClientRect;
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string; targets?: Array<{ id: string; isHidden?: boolean; isLayoutContainer?: boolean }> });
    }) as typeof dom.window.parent.postMessage;

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-mode', enabled: true },
    }));
    await new Promise((resolve) => dom.window.setTimeout(resolve, 0));

    const targetsMessage = posts.find((message) => message.type === 'od-edit-targets');
    const hiddenSection = targetsMessage?.targets?.find((target) => target.id === 'path-0-0-0');
    expect(hiddenSection?.isHidden).toBe(true);
    expect(hiddenSection?.isLayoutContainer).toBe(false);

    dom.window.close();
  });

  it('does not mark visibility:visible descendants as hidden', async () => {
    const posts: Array<{ type?: string; targets?: Array<{ id: string; isHidden?: boolean }> }> = [];
    const dom = new JSDOM(
      `<main>
        <section data-od-source-path="path-0-0" style="visibility:hidden">
          <p data-od-source-path="path-0-0-0" style="visibility:visible">Visible child copy</p>
        </section>
      </main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const section = dom.window.document.querySelector('section')!;
    const visibleChild = dom.window.document.querySelector('p')!;
    section.getBoundingClientRect = () => ({
      x: 0, y: 0, width: 160, height: 32,
      top: 0, right: 160, bottom: 32, left: 0,
      toJSON: () => ({}),
    } as DOMRect);
    visibleChild.getBoundingClientRect = () => ({
      x: 8, y: 8, width: 140, height: 20,
      top: 8, right: 148, bottom: 28, left: 8,
      toJSON: () => ({}),
    } as DOMRect);
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string; targets?: Array<{ id: string; isHidden?: boolean }> });
    }) as typeof dom.window.parent.postMessage;

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-mode', enabled: true },
    }));
    await new Promise((resolve) => dom.window.setTimeout(resolve, 0));

    const targetsMessage = posts.find((message) => message.type === 'od-edit-targets');
    expect(targetsMessage?.targets?.find((target) => target.id === 'path-0-0')?.isHidden).toBe(true);
    expect(targetsMessage?.targets?.find((target) => target.id === 'path-0-0-0')?.isHidden).toBe(false);

    dom.window.close();
  });

  it('does not expose runtime-only path targets unless they carry a source marker', () => {
    const dom = new JSDOM('<main><h1>Runtime title</h1><p data-od-source-path="path-0-1">Source text</p></main>');
    const runtimeTitle = dom.window.document.querySelector('h1')!;
    const sourceText = dom.window.document.querySelector('p')!;

    expect(isSourceMappableManualEditElement(runtimeTitle)).toBe(false);
    expect(isSourceMappableManualEditElement(sourceText)).toBe(true);
    expect(isMeaningfulManualEditElement(runtimeTitle, { width: 80, height: 24 })).toBe(false);
  });

  it('omits selected outerHTML from bulk target posts but includes it for selected targets', async () => {
    const dom = new JSDOM(`<h1 data-od-source-path="path-0">Plain title</h1>${buildManualEditBridge(false)}`, { runScripts: 'dangerously', url: 'http://localhost' });
    const heading = dom.window.document.querySelector('h1')!;
    heading.getBoundingClientRect = () => ({ x: 0, y: 0, width: 100, height: 30, top: 0, left: 0, bottom: 30, right: 100, toJSON: () => ({}) });
    const posts = vi.fn(); dom.window.parent.postMessage = posts;
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'od-edit-mode', enabled: true } }));
    await new Promise<void>(resolve => dom.window.setTimeout(resolve, 0));
    expect(posts.mock.calls.find(call => call[0].type === 'od-edit-targets')?.[0].targets[0].outerHtml).toBe('');
    heading.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(posts.mock.calls.find(call => call[0].type === 'od-edit-select')?.[0].target.outerHtml).toContain('Plain title');
    dom.window.close();
  });

  it('selects and announces ordinary HTML elements after srcdoc source-path annotation', () => {
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><section data-od-source-path="path-0-0"><h1 data-od-source-path="path-0-0-0">Plain title</h1><p data-od-source-path="path-0-0-1">Plain body</p></section></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('h1') as HTMLElement;
    title.getBoundingClientRect = () => ({
      x: 0, y: 0, width: 160, height: 36,
      top: 0, right: 160, bottom: 36, left: 0,
      toJSON: () => ({}),
    } as DOMRect);
    const postMessage = vi.spyOn(dom.window.parent, 'postMessage');

    title.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));
    title.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));

    expect(title.getAttribute('data-od-runtime-id')).toBe('path-0-0-0');
    expect(postMessage).toHaveBeenCalledWith({
      type: 'od-edit-hover',
      target: expect.objectContaining({ id: 'path-0-0-0', label: 'Plain title' }),
    }, '*');
    expect(postMessage).toHaveBeenCalledWith({
      type: 'od-edit-select',
      target: expect.objectContaining({ id: 'path-0-0-0', kind: 'text' }),
    }, '*');

    dom.window.close();
  });

  it('ignores runtime-inserted elements that are not present in source', () => {
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><h1 data-od-source-path="path-0-0">Source title</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const runtimePill = dom.window.document.createElement('span');
    runtimePill.className = 'status-pill ready';
    runtimePill.textContent = 'Brand ready';
    dom.window.document.body.appendChild(runtimePill);
    const postMessage = vi.spyOn(dom.window.parent, 'postMessage');

    runtimePill.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));
    runtimePill.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));

    expect(runtimePill.hasAttribute('data-od-runtime-id')).toBe(false);
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'od-edit-hover',
    }), '*');
    expect(postMessage).toHaveBeenCalledWith({ type: 'od-edit-background' }, '*');

    dom.window.close();
  });

  it('selects runtime-inserted brand kit elements that carry stable data-od-id markers', () => {
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><div id="root"></div></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.createElement('h1');
    title.setAttribute('data-od-id', 'brand-name');
    title.setAttribute('data-od-edit', 'text');
    title.textContent = 'Runtime brand';
    title.getBoundingClientRect = () => ({
      x: 0, y: 0, width: 180, height: 42,
      top: 0, right: 180, bottom: 42, left: 0,
      toJSON: () => ({}),
    } as DOMRect);
    dom.window.document.getElementById('root')?.appendChild(title);
    const postMessage = vi.spyOn(dom.window.parent, 'postMessage');

    title.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));
    title.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));

    expect(postMessage).toHaveBeenCalledWith({
      type: 'od-edit-hover',
      target: expect.objectContaining({ id: 'brand-name', label: 'Runtime brand' }),
    }, '*');
    expect(postMessage).toHaveBeenCalledWith({
      type: 'od-edit-select',
      target: expect.objectContaining({ id: 'brand-name', kind: 'text' }),
    }, '*');

    dom.window.close();
  });

  it('adds stable ids to legacy runtime brand kit elements before selection', () => {
    const dom = new JSDOM(
      `<script id="od-brand-payload" type="application/json">{"brand":{"name":"Runtime brand"}}</script><main data-od-source-path="path-0"><div id="root"></div></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.createElement('h1');
    title.className = 'kit-title';
    title.textContent = 'Runtime brand';
    title.getBoundingClientRect = () => ({
      x: 0, y: 0, width: 180, height: 42,
      top: 0, right: 180, bottom: 42, left: 0,
      toJSON: () => ({}),
    } as DOMRect);
    dom.window.document.getElementById('root')?.appendChild(title);
    const postMessage = vi.spyOn(dom.window.parent, 'postMessage');

    title.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));
    title.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));

    expect(title.getAttribute('data-od-id')).toBe('brand-name');
    expect(title.getAttribute('data-od-edit')).toBe('text');
    expect(postMessage).toHaveBeenCalledWith({
      type: 'od-edit-hover',
      target: expect.objectContaining({ id: 'brand-name', label: 'Runtime brand' }),
    }, '*');
    expect(postMessage).toHaveBeenCalledWith({
      type: 'od-edit-select',
      target: expect.objectContaining({ id: 'brand-name', kind: 'text' }),
    }, '*');

    dom.window.close();
  });

  it('draws hover reference guides through the hovered element edges without a selection', () => {
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><h1 data-od-source-path="path-0-0">Plain title</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('h1') as HTMLElement;
    title.getBoundingClientRect = () => ({
      x: 10, y: 20, width: 160, height: 36,
      top: 20, right: 170, bottom: 56, left: 10,
      toJSON: () => ({}),
    } as DOMRect);

    title.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));

    const layer = dom.window.document.querySelector('[data-od-edit-guides-layer]')!;
    expect(layer).not.toBeNull();
    const box = layer.querySelector('.od-edit-guide-box-hover') as HTMLElement;
    expect(box).not.toBeNull();
    expect(box.style.left).toBe('10px');
    expect(box.style.top).toBe('20px');
    expect(box.style.width).toBe('160px');
    expect(box.style.height).toBe('36px');
    const verticals = Array.from(
      layer.querySelectorAll('.od-edit-guide-line-v.od-edit-guide-line-reference'),
    ) as HTMLElement[];
    expect(verticals.map((line) => line.style.left)).toEqual(['10px', '170px']);
    const horizontals = Array.from(
      layer.querySelectorAll('.od-edit-guide-line-h.od-edit-guide-line-reference'),
    ) as HTMLElement[];
    expect(horizontals.map((line) => line.style.top)).toEqual(['20px', '56px']);

    dom.window.close();
  });

  it('draws the same element hover guides again after edit mode exits and re-enters', () => {
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><h1 data-od-source-path="path-0-0">Plain title</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('h1') as HTMLElement;
    title.getBoundingClientRect = () => ({
      x: 10, y: 20, width: 160, height: 36,
      top: 20, right: 170, bottom: 56, left: 10,
      toJSON: () => ({}),
    } as DOMRect);

    title.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));
    const layer = dom.window.document.querySelector('[data-od-edit-guides-layer]')!;
    expect(layer.children.length).toBeGreaterThan(0);

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-mode', enabled: false },
    }));
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-mode', enabled: true },
    }));
    expect(layer.children.length).toBe(0);

    title.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));
    expect(layer.querySelector('.od-edit-guide-box-hover')).not.toBeNull();

    dom.window.close();
  });

  it('recovers hover guides from pointer movement inside an element after edit mode re-enters', () => {
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><h1 data-od-source-path="path-0-0">Plain title</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('h1') as HTMLElement;
    title.getBoundingClientRect = () => ({
      x: 10, y: 20, width: 160, height: 36,
      top: 20, right: 170, bottom: 56, left: 10,
      toJSON: () => ({}),
    } as DOMRect);

    title.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));
    const layer = dom.window.document.querySelector('[data-od-edit-guides-layer]')!;

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-mode', enabled: false },
    }));
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-mode', enabled: true },
    }));
    expect(layer.children.length).toBe(0);

    // Electron can preserve the iframe's pointer hit target while the toolbar
    // toggles edit mode. In that case movement within the same element emits
    // pointermove but no fresh pointerover.
    title.dispatchEvent(new dom.window.Event('pointermove', { bubbles: true }));
    expect(layer.querySelector('.od-edit-guide-box-hover')).not.toBeNull();

    dom.window.close();
  });

  it('binds srcdoc query-only state links to the explicit current file and approved directory', () => {
    const posts: unknown[] = [];
    const dom = new JSDOM(`<base href="http://localhost/api/projects/p/preview/scope/pages/"><a href="?od-state=confirm">Confirm</a>${buildManualEditBridge(false, 'pages/orders.html')}`, { runScripts: 'dangerously', url: 'about:blank' });
    dom.window.parent.postMessage = ((value: unknown) => { posts.push(value); }) as typeof dom.window.parent.postMessage;
    const click = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    dom.window.document.querySelector('a')!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(posts).toContainEqual({ type: 'od:preview-open-file', fileName: 'pages/orders.html', search: '?od-state=confirm', hash: '' });
    dom.window.close();
  });

  it('does not map a srcdoc current file through a different approved directory', () => {
    const posts: unknown[] = [];
    const dom = new JSDOM(`<base href="http://localhost/api/projects/p/preview/scope/other/"><a href="?od-state=confirm">Confirm</a>${buildManualEditBridge(false, 'pages/orders.html')}`, { runScripts: 'dangerously', url: 'about:blank' });
    dom.window.parent.postMessage = ((value: unknown) => { posts.push(value); }) as typeof dom.window.parent.postMessage;
    dom.window.document.querySelector('a')!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    expect(posts.some(value => (value as { type?: string }).type === 'od:preview-open-file')).toBe(false);
    dom.window.close();
  });

  it('hands same-project HTML links to the host instead of losing the srcDoc edit bridge', () => {
    const posts: Array<{ type?: string; fileName?: string }> = [];
    const dom = new JSDOM(
      `<base href="http://localhost/api/projects/project-1/raw/today.html"><main data-od-source-path="path-0"><a href="discover.html?variant=a">Discover</a></main>${buildManualEditBridge(false)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string; fileName?: string });
    }) as typeof dom.window.parent.postMessage;
    const link = dom.window.document.querySelector('a')!;
    const click = new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });

    link.dispatchEvent(click);

    expect(click.defaultPrevented).toBe(true);
    expect(posts).toContainEqual({
      type: 'od:preview-open-file',
      fileName: 'discover.html',
      search: '?variant=a',
      hash: '',
    });

    dom.window.close();
  });

  it('hands capability-scoped preview links to the host without losing their project path', () => {
    const posts: Array<{ type?: string; fileName?: string }> = [];
    const dom = new JSDOM(
      `<base href="http://localhost/api/projects/project-1/preview/scope-1/pages/"><main data-od-source-path="path-0"><a href="profile.html?variant=a">Profile</a></main>${buildManualEditBridge(false)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string; fileName?: string });
    }) as typeof dom.window.parent.postMessage;
    const link = dom.window.document.querySelector('a')!;
    const click = new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });

    link.dispatchEvent(click);

    expect(click.defaultPrevented).toBe(true);
    expect(posts).toContainEqual({
      type: 'od:preview-open-file',
      fileName: 'pages/profile.html',
      search: '?variant=a',
      hash: '',
    });

    dom.window.close();
  });

  it('keeps a nested preview directory inside the project-relative link path', () => {
    const posts: Array<{ type?: string; fileName?: string }> = [];
    const dom = new JSDOM(
      `<base href="http://localhost/api/projects/project-1/preview/scope-1/preview/pages/index.html"><main data-od-source-path="path-0"><a href="profile.html">Profile</a></main>${buildManualEditBridge(false)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string; fileName?: string });
    }) as typeof dom.window.parent.postMessage;
    const link = dom.window.document.querySelector('a')!;
    const click = new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });

    link.dispatchEvent(click);

    expect(click.defaultPrevented).toBe(true);
    expect(posts).toContainEqual({
      type: 'od:preview-open-file',
      fileName: 'preview/pages/profile.html',
      search: '',
      hash: '',
    });

    dom.window.close();
  });

  it('drag-repositions an element via pointer drag and posts od-edit-drag-commit', () => {
    const posts: Array<{ type?: string; id?: string; transform?: string }> = [];
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><h1 data-od-source-path="path-0-0">Drag me</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('h1') as HTMLElement;
    title.getBoundingClientRect = () => ({
      x: 10, y: 20, width: 160, height: 36, top: 20, right: 170, bottom: 56, left: 10, toJSON: () => ({}),
    } as DOMRect);
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string; id?: string; transform?: string });
    }) as typeof dom.window.parent.postMessage;

    const pointer = (type: string, x: number, y: number) =>
      title.dispatchEvent(new dom.window.MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true }));
    pointer('pointerdown', 100, 100);
    pointer('pointermove', 130, 120); // dx=30, dy=20 — past the 4px threshold
    pointer('pointerup', 130, 120);

    // The element carries a live inline translate reflecting the drag delta…
    expect(title.style.transform).toContain('translate(30px, 20px)');
    // …and the host is told to persist that translate.
    const commit = posts.find((message) => message.type === 'od-edit-drag-commit');
    expect(commit).toMatchObject({ id: 'path-0-0' });
    expect(commit?.transform).toContain('translate(30px, 20px)');

    dom.window.close();
  });

  it('treats a sub-threshold press as a click, not a drag (no transform, no commit)', () => {
    const posts: Array<{ type?: string }> = [];
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><h1 data-od-source-path="path-0-0">Tap me</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('h1') as HTMLElement;
    title.getBoundingClientRect = () => ({
      x: 10, y: 20, width: 160, height: 36, top: 20, right: 170, bottom: 56, left: 10, toJSON: () => ({}),
    } as DOMRect);
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string });
    }) as typeof dom.window.parent.postMessage;

    const pointer = (type: string, x: number, y: number) =>
      title.dispatchEvent(new dom.window.MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true }));
    pointer('pointerdown', 100, 100);
    pointer('pointermove', 102, 101); // 2px — under the threshold
    pointer('pointerup', 102, 101);

    expect(title.style.transform).toBe('');
    expect(posts.some((message) => message.type === 'od-edit-drag-commit')).toBe(false);

    dom.window.close();
  });

  it('clears hover reference guides when the pointer leaves all targets', () => {
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><h1 data-od-source-path="path-0-0">Plain title</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('h1') as HTMLElement;
    title.getBoundingClientRect = () => ({
      x: 10, y: 20, width: 160, height: 36,
      top: 20, right: 170, bottom: 56, left: 10,
      toJSON: () => ({}),
    } as DOMRect);

    title.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));
    const layer = dom.window.document.querySelector('[data-od-edit-guides-layer]')!;
    expect(layer.children.length).toBeGreaterThan(0);

    dom.window.document.body.dispatchEvent(new dom.window.Event('pointermove', { bubbles: true }));
    expect(layer.children.length).toBe(0);

    dom.window.close();
  });

  it('clears hover reference guides on the host hover-reset signal', () => {
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><h1 data-od-source-path="path-0-0">Plain title</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('h1') as HTMLElement;
    title.getBoundingClientRect = () => ({
      x: 10, y: 20, width: 160, height: 36,
      top: 20, right: 170, bottom: 56, left: 10,
      toJSON: () => ({}),
    } as DOMRect);

    title.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));
    const layer = dom.window.document.querySelector('[data-od-edit-guides-layer]')!;
    expect(layer.children.length).toBeGreaterThan(0);

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-hover-reset' },
    }));
    expect(layer.children.length).toBe(0);

    dom.window.close();
  });

  it('restores the last hover reference guides for capture via od-edit-guides-restore', () => {
    const posts: Array<{ type?: string; id?: string | null; restored?: boolean }> = [];
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><h1 data-od-source-path="path-0-0">Plain title</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('h1') as HTMLElement;
    title.getBoundingClientRect = () => ({
      x: 10, y: 20, width: 160, height: 36,
      top: 20, right: 170, bottom: 56, left: 10,
      toJSON: () => ({}),
    } as DOMRect);
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string; id?: string | null; restored?: boolean });
    }) as typeof dom.window.parent.postMessage;

    title.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'od-edit-hover-reset' } }));
    const layer = dom.window.document.querySelector('[data-od-edit-guides-layer]')!;
    expect(layer.children.length).toBe(0);

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-guides-restore', id: 'cap-1', maxAgeMs: 60000 },
    }));

    expect(layer.querySelectorAll('.od-edit-guide-line-reference').length).toBe(4);
    expect(layer.querySelector('.od-edit-guide-box-hover')).not.toBeNull();
    const result = posts.find((message) => message.type === 'od-edit-guides-restore:result');
    // Restored from memory (hover already cleared) → not live: the host owes
    // a post-capture hover-reset.
    expect(result).toMatchObject({ id: 'cap-1', restored: true, live: false });

    // The host's post-capture hover-reset must clear the restored guides again.
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'od-edit-hover-reset' } }));
    expect(layer.children.length).toBe(0);

    dom.window.close();
  });

  it('does not restore guides when the hover memory is older than maxAgeMs', async () => {
    const posts: Array<{ type?: string; restored?: boolean }> = [];
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><h1 data-od-source-path="path-0-0">Plain title</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('h1') as HTMLElement;
    title.getBoundingClientRect = () => ({
      x: 10, y: 20, width: 160, height: 36,
      top: 20, right: 170, bottom: 56, left: 10,
      toJSON: () => ({}),
    } as DOMRect);
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string; restored?: boolean });
    }) as typeof dom.window.parent.postMessage;

    title.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'od-edit-hover-reset' } }));
    await new Promise((resolve) => setTimeout(resolve, 25));

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-guides-restore', maxAgeMs: 5 },
    }));

    const layer = dom.window.document.querySelector('[data-od-edit-guides-layer]')!;
    expect(layer.children.length).toBe(0);
    const result = posts.find((message) => message.type === 'od-edit-guides-restore:result');
    expect(result).toMatchObject({ restored: false });

    dom.window.close();
  });

  it('reports restored:false when no hover ever happened', () => {
    const posts: Array<{ type?: string; restored?: boolean }> = [];
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><h1 data-od-source-path="path-0-0">Plain title</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string; restored?: boolean });
    }) as typeof dom.window.parent.postMessage;

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-guides-restore', maxAgeMs: 60000 },
    }));

    const layer = dom.window.document.querySelector('[data-od-edit-guides-layer]');
    expect(layer?.children.length ?? 0).toBe(0);
    const result = posts.find((message) => message.type === 'od-edit-guides-restore:result');
    expect(result).toMatchObject({ restored: false });

    dom.window.close();
  });

  it('re-renders guides on restore while a hover is still live', () => {
    const posts: Array<{ type?: string; restored?: boolean }> = [];
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><h1 data-od-source-path="path-0-0">Plain title</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('h1') as HTMLElement;
    title.getBoundingClientRect = () => ({
      x: 10, y: 20, width: 160, height: 36,
      top: 20, right: 170, bottom: 56, left: 10,
      toJSON: () => ({}),
    } as DOMRect);
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string; restored?: boolean });
    }) as typeof dom.window.parent.postMessage;

    title.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-guides-restore', maxAgeMs: 60000 },
    }));

    const layer = dom.window.document.querySelector('[data-od-edit-guides-layer]')!;
    expect(layer.querySelectorAll('.od-edit-guide-line-reference').length).toBe(4);
    const result = posts.find((message) => message.type === 'od-edit-guides-restore:result');
    // Hover is still active → live: the host must NOT clear the guides after
    // the capture or they'd vanish under the stationary cursor.
    expect(result).toMatchObject({ restored: true, live: true });

    dom.window.close();
  });

  it('posts the screenshot hotkey on a double Command tap but not on the both-Metas chord', () => {
    const posts: Array<{ type?: string }> = [];
    const dom = new JSDOM(
      `<main data-od-source-path="path-0"><h1 data-od-source-path="path-0-0">Plain title</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string });
    }) as typeof dom.window.parent.postMessage;
    // Real key events target the focused element and pass documentElement on
    // the way — the detector deliberately sits there to escape the keyboard
    // guard's window/document wrapping, so dispatch from <body>, not window.
    const keydown = (key: string, code: string) =>
      dom.window.document.body.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', { key, code, bubbles: true }),
      );
    const keyup = (code: string) =>
      dom.window.document.body.dispatchEvent(
        new dom.window.KeyboardEvent('keyup', { key: 'Meta', code, bubbles: true }),
      );

    // Both-Metas chord (module capture gesture) must NOT fire the hotkey.
    keydown('Meta', 'MetaLeft');
    keydown('Meta', 'MetaRight');
    keyup('MetaLeft');
    keyup('MetaRight');
    expect(posts.some((message) => message.type === 'od-edit-screenshot-hotkey')).toBe(false);

    // A Meta chord like ⌘C cancels the pending tap.
    keydown('Meta', 'MetaLeft');
    keydown('c', 'KeyC');
    keyup('MetaLeft');
    keydown('Meta', 'MetaLeft');
    keyup('MetaLeft');
    expect(posts.some((message) => message.type === 'od-edit-screenshot-hotkey')).toBe(false);

    // Clear the pending tap left by the block above before the real gesture.
    keydown('Escape', 'Escape');

    // Two quick bare taps fire exactly once.
    keydown('Meta', 'MetaLeft');
    keyup('MetaLeft');
    keydown('Meta', 'MetaLeft');
    keyup('MetaLeft');
    expect(posts.filter((message) => message.type === 'od-edit-screenshot-hotkey').length).toBe(1);

    dom.window.close();
  });

  it('prefers the deepest source-mapped child over an annotated group on hover', async () => {
    const posts: Array<{ type?: string; target?: { id: string; label?: string } }> = [];
    const dom = new JSDOM(
      `<main>
        <section data-od-id="hero-group">
          <span data-od-source-path="path-0-0-0">Small label</span>
        </section>
      </main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const span = dom.window.document.querySelector('span')!;
    dom.window.parent.postMessage = ((message: unknown) => {
      posts.push(message as { type?: string; target?: { id: string; label?: string } });
    }) as typeof dom.window.parent.postMessage;

    span.dispatchEvent(new dom.window.Event('pointerover', { bubbles: true }));

    const hover = posts.find((message) => message.type === 'od-edit-hover');
    expect(hover?.target?.id).toBe('path-0-0-0');
    expect(hover?.target?.label).toBe('Small label');

    dom.window.close();
  });

  it('acks live preview style patches by id and version', () => {
    const bridge = buildManualEditBridge(true);

    expect(bridge).toContain("type: 'od-edit-preview-style-applied'");
    expect(bridge).toContain('version: Number(version) || 0, ok: true');
    expect(bridge).toContain("ok: false, error: 'Target not found'");
  });

  it('renders selection chrome through the guides layer instead of element outlines', () => {
    const style = buildManualEditBridgeStyle();

    // Hover/selection feedback moved off per-element outlines (which artifact
    // CSS resets could override) and onto a fixed, top-of-stack guides layer.
    expect(style).toContain('html[data-od-edit-mode] [data-od-edit-selected] {\n  outline: none !important;');
    expect(style).toContain('[data-od-edit-guides-layer] {');
    expect(style).toContain('z-index: 2147483646');
    expect(style).toContain('pointer-events: none');
    expect(style).toContain('[data-od-edit-guides-layer] .od-edit-guide-box-hover');
    expect(style).toContain('[data-od-edit-guides-layer] .od-edit-guide-box-selected');
    expect(style).toContain('[data-od-edit-guides-layer] .od-edit-guide-handle');
    expect(style).toContain('[data-od-edit-guides-layer] .od-edit-guide-measure');
  });

  it('moves the runtime selected marker between selected targets', () => {
    const dom = new JSDOM(
      `<main>
        <h1 data-od-id="title">Title</h1>
        <p data-od-id="body">Body</p>
      </main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('[data-od-id="title"]')!;
    const body = dom.window.document.querySelector('[data-od-id="body"]')!;

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-selected-target', id: 'title' },
    }));
    expect(title.getAttribute('data-od-edit-selected')).toBe('true');
    expect(body.hasAttribute('data-od-edit-selected')).toBe(false);

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-selected-target', id: 'body' },
    }));
    expect(title.hasAttribute('data-od-edit-selected')).toBe(false);
    expect(body.getAttribute('data-od-edit-selected')).toBe('true');

    dom.window.close();
  });

  it('clears runtime selected markers for null selection and edit-mode exit', () => {
    const dom = new JSDOM(
      `<main>
        <h1 data-od-id="title">Title</h1>
        <p data-od-id="body" data-od-edit-selected="true">Body</p>
      </main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const body = dom.window.document.querySelector('[data-od-id="body"]')!;

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-selected-target', id: null },
    }));
    expect(body.hasAttribute('data-od-edit-selected')).toBe(false);

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-selected-target', id: 'body' },
    }));
    expect(body.getAttribute('data-od-edit-selected')).toBe('true');

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-mode', enabled: false },
    }));
    expect(body.hasAttribute('data-od-edit-selected')).toBe(false);

    dom.window.close();
  });

  it('keeps runtime selection marker out of source-shaped target data', () => {
    const bridge = buildManualEditBridge(true);

    expect(bridge).toContain("attr.name === 'data-od-edit-selected'");
    expect(bridge).toContain('replace(/\\sdata-od-edit-selected="[^"]*"/g, \'\')');
    expect(bridge).toContain('[data-od-edit-selected]');
  });

  it('marks flex/grid targets as layout containers', () => {
    const bridge = buildManualEditBridge(true);

    expect(bridge).toContain('isLayoutContainer: isLayoutContainer(el)');
    expect(bridge).toContain("display.indexOf('flex') >= 0 || display.indexOf('grid') >= 0");
  });

  it('turns text targets into inline editors and commits changed text on explicit finish', () => {
    const dom = new JSDOM(
      `<main><h1 data-od-id="title">Original title</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('[data-od-id="title"]') as HTMLElement;
    const postMessage = vi.spyOn(dom.window.parent, 'postMessage');

    title.dispatchEvent(new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      clientX: 8,
      clientY: 8,
    }));
    expect(title.getAttribute('contenteditable')).toBe('plaintext-only');
    expect(title.getAttribute('data-od-editing')).toBe('true');
    expect(postMessage).toHaveBeenCalledWith({
      type: 'od-edit-select',
      target: expect.objectContaining({
        id: 'title',
        kind: 'text',
      }),
    }, '*');

    title.textContent = 'Edited title';

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-text-finish', commit: true },
    }));

    expect(title.hasAttribute('contenteditable')).toBe(false);
    expect(title.hasAttribute('data-od-editing')).toBe(false);
    expect(postMessage).toHaveBeenCalledWith({
      type: 'od-edit-text-commit',
      id: 'title',
      value: 'Edited title',
    }, '*');
    expect(postMessage).toHaveBeenCalledWith({
      type: 'od-edit-text-session',
      id: 'title',
      active: false,
      committed: true,
      changed: true,
    }, '*');

    dom.window.close();
  });

  // #3646 focus-loss half: once editing, blurring the iframe (e.g. moving the
  // pointer to the host's floating inspector) must NOT end the session or
  // commit. Only an explicit finish (Enter/Escape/od-edit-text-finish) commits.
  it('keeps the inline edit active on blur and commits only on explicit finish', () => {
    const dom = new JSDOM(
      `<main><h1 data-od-id="title">Original title</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('[data-od-id="title"]') as HTMLElement;
    const postMessage = vi.spyOn(dom.window.parent, 'postMessage');

    title.dispatchEvent(new dom.window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      clientX: 8,
      clientY: 8,
    }));
    title.textContent = 'Edited title';
    title.dispatchEvent(new dom.window.FocusEvent('blur', { bubbles: false }));

    // Blur is no longer a commit trigger — the session stays live.
    expect(title.getAttribute('contenteditable')).toBe('plaintext-only');
    expect(title.getAttribute('data-od-editing')).toBe('true');
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'od-edit-text-commit',
    }), '*');

    // The host drives the commit explicitly.
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'od-edit-text-finish', commit: true },
    }));

    expect(title.hasAttribute('contenteditable')).toBe(false);
    expect(postMessage).toHaveBeenCalledWith({
      type: 'od-edit-text-commit',
      id: 'title',
      value: 'Edited title',
    }, '*');

    dom.window.close();
  });

  // #3646 / review fix: clicking empty background while editing must commit and
  // end the session (and tell the host), so host and iframe never desync.
  it('commits an in-flight inline edit when clicking empty background', () => {
    const dom = new JSDOM(
      `<main><h1 data-od-id="title">Original</h1></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const title = dom.window.document.querySelector('[data-od-id="title"]') as HTMLElement;
    const postMessage = vi.spyOn(dom.window.parent, 'postMessage');

    title.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    title.textContent = 'Edited';
    dom.window.document.body.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));

    expect(postMessage).toHaveBeenCalledWith({
      type: 'od-edit-text-commit',
      id: 'title',
      value: 'Edited',
    }, '*');
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'od-edit-text-session',
      id: 'title',
      active: false,
    }), '*');
    expect(postMessage).toHaveBeenCalledWith({ type: 'od-edit-background' }, '*');
    expect(title.hasAttribute('contenteditable')).toBe(false);

    dom.window.close();
  });

  it('cancels inline text edits with Escape without posting a commit', () => {
    const dom = new JSDOM(
      `<main><p data-od-id="body">Original body</p></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const body = dom.window.document.querySelector('[data-od-id="body"]') as HTMLElement;
    const postMessage = vi.spyOn(dom.window.parent, 'postMessage');

    body.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    body.textContent = 'Draft body';
    body.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'Escape',
    }));

    expect(body.textContent).toBe('Original body');
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'od-edit-text-commit',
    }), '*');

    dom.window.close();
  });

  it('removes a window keydown listener registered with the original callback, so the wrapper is not left firing', () => {
    const guardHtml = buildManualEditKeyboardGuard();
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>${guardHtml}</body></html>`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const listener = vi.fn();

    dom.window.addEventListener('keydown', listener);
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'a' }));
    expect(listener).toHaveBeenCalledTimes(1);

    dom.window.removeEventListener('keydown', listener);
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'a' }));
    expect(listener).toHaveBeenCalledTimes(1);

    dom.window.close();
  });

  it('removes a document keydown listener registered with the original callback, so the wrapper is not left firing', () => {
    const guardHtml = buildManualEditKeyboardGuard();
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>${guardHtml}</body></html>`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const listener = vi.fn();

    dom.window.document.addEventListener('keydown', listener);
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'a' }));
    expect(listener).toHaveBeenCalledTimes(1);

    dom.window.document.removeEventListener('keydown', listener);
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'a' }));
    expect(listener).toHaveBeenCalledTimes(1);

    dom.window.close();
  });

  it('treats duplicate addEventListener with the same callback and capture as a no-op, matching native behavior', () => {
    const guardHtml = buildManualEditKeyboardGuard();
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>${guardHtml}</body></html>`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const listener = vi.fn();

    dom.window.addEventListener('keydown', listener, true);
    dom.window.addEventListener('keydown', listener, true); // duplicate — should be no-op
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'a' }));
    expect(listener).toHaveBeenCalledTimes(1); // fires once, not twice

    dom.window.removeEventListener('keydown', listener, true); // single remove clears it
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'a' }));
    expect(listener).toHaveBeenCalledTimes(1); // no longer fires

    dom.window.close();
  });

  it('matches the capture flag when removing a wrapped keydown listener', () => {
    const guardHtml = buildManualEditKeyboardGuard();
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>${guardHtml}</body></html>`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const bubbleListener = vi.fn();
    const captureListener = vi.fn();

    dom.window.addEventListener('keydown', bubbleListener, false);
    dom.window.addEventListener('keydown', captureListener, true);

    dom.window.removeEventListener('keydown', bubbleListener, false);
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'a' }));
    expect(bubbleListener).not.toHaveBeenCalled();
    expect(captureListener).toHaveBeenCalledTimes(1);

    dom.window.close();
  });

  it('cleans up wrapped entry after a once:true listener fires, allowing re-registration', () => {
    const guardHtml = buildManualEditKeyboardGuard();
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>${guardHtml}</body></html>`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const listener = vi.fn();

    dom.window.addEventListener('keydown', listener, { once: true, capture: true });
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'a' }));
    expect(listener).toHaveBeenCalledTimes(1); // once fires once

    // After once fires, the browser removed the handler; re-adding the same callback should work
    dom.window.addEventListener('keydown', listener, { once: true, capture: true });
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'b' }));
    expect(listener).toHaveBeenCalledTimes(2); // re-registered and fired again

    dom.window.close();
  });

  it('cleans up wrapped entry when an AbortSignal aborts, allowing re-registration', () => {
    const guardHtml = buildManualEditKeyboardGuard();
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>${guardHtml}</body></html>`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const listener = vi.fn();
    const controller = new dom.window.AbortController();

    dom.window.addEventListener('keydown', listener, { signal: controller.signal, capture: true });
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'a' }));
    expect(listener).toHaveBeenCalledTimes(1);

    controller.abort(); // browser removes the handler; our bookkeeping must also drop the entry

    // Re-adding the same callback/capture should now succeed (not be treated as a duplicate)
    const controller2 = new dom.window.AbortController();
    dom.window.addEventListener('keydown', listener, { signal: controller2.signal, capture: true });
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'b' }));
    expect(listener).toHaveBeenCalledTimes(2);

    dom.window.close();
  });

  it('allows re-adding a once listener after it was suppressed by the edit guard', () => {
    const guardHtml = buildManualEditKeyboardGuard();
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>${guardHtml}</body></html>`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const listener = vi.fn();

    // Set editingEl so shouldBlock() returns true for events inside it
    const editable = dom.window.document.createElement('div');
    editable.setAttribute('data-od-editing', 'true');
    dom.window.document.body.appendChild(editable);
    (dom.window as any).__odEditGuard.editingEl = editable;

    // Register a once listener on window (capture phase) — dispatch from inside editable so guard suppresses it
    dom.window.addEventListener('keydown', listener, { once: true, capture: true });
    editable.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    expect(listener).not.toHaveBeenCalled(); // suppressed by guard

    // The once handler was consumed (both by browser and our bookkeeping)
    // Re-adding the same callback should work
    (dom.window as any).__odEditGuard.editingEl = null; // clear guard so next event fires
    dom.window.addEventListener('keydown', listener, { once: true, capture: true });
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'b' }));
    expect(listener).toHaveBeenCalledTimes(1); // re-registered and fired

    dom.window.close();
  });

  it('does not leave a stale entry when addEventListener is called with an already-aborted signal', () => {
    const guardHtml = buildManualEditKeyboardGuard();
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>${guardHtml}</body></html>`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const listener = vi.fn();
    const controller = new dom.window.AbortController();
    controller.abort(); // already aborted before registration

    // Registering with an already-aborted signal should not leave a stale entry
    dom.window.addEventListener('keydown', listener, { signal: controller.signal, capture: true });

    // The listener should not fire (browser ignores registration with aborted signal)
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'a' }));
    expect(listener).not.toHaveBeenCalled();

    // Re-registering the same callback/capture should succeed (not be blocked by a stale dedup entry)
    dom.window.addEventListener('keydown', listener, { capture: true });
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'b' }));
    expect(listener).toHaveBeenCalledTimes(1);

    dom.window.close();
  });

  it('blocks clicks on unmapped elements while edit mode is enabled', () => {
    const dom = new JSDOM(
      `<main><button id="cta">Launch</button></main>${buildManualEditBridge(true)}`,
      { runScripts: 'dangerously', url: 'http://localhost' },
    );
    const button = dom.window.document.getElementById('cta') as HTMLButtonElement;
    const clicked = vi.fn();
    button.addEventListener('click', clicked);

    const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    const result = button.dispatchEvent(event);

    expect(result).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(clicked).not.toHaveBeenCalled();

    dom.window.close();
  });
});
