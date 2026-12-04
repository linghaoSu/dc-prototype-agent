import { useEffect, useRef, useState } from 'react';
import { useDesignSystemPreviewFrame } from '../../runtime/design-system-preview-scope';
import styles from './DesignSystemPageThumb.module.css';

export interface DesignSystemPageThumbProps {
  /** Absolute, workspace-scoped URL of a package page on the design-system static route. */
  src: string;
  title: string;
  /** Rendered height in px; the page is laid out at `1 / scale` of the box and scaled down. */
  height: number;
  /** 0.25 shows a whole desktop page in a card; 0.4 suits a component fixture. */
  scale?: number;
  /** Mount the page only once the box is on screen (default). `false` mounts at once. */
  lazy?: boolean;
  className?: string;
}

/**
 * The one way the app shows a design-system page (template page, component
 * preview page) as a thumbnail: a sandboxed `allow-scripts` iframe — no
 * `allow-same-origin`, the page is user/team content and must not run as the
 * app origin — scaled into a fixed box, mounted when it scrolls into view so
 * a grid of twenty cards does not load twenty pages at once. The page's
 * styles resolve because the daemon rewrites its `<base>` to the static route
 * (`apps/daemon/src/design-systems/preview-base.ts`); nothing here injects CSS.
 */
export function DesignSystemPageThumb({ src: requestedSrc, title, height, scale = 0.25, lazy = true, className }: DesignSystemPageThumbProps) {
  const boxRef = useRef<HTMLSpanElement | null>(null);
  // #39: the scope in the URL is kept alive while the thumb is mounted and
  // swapped when the daemon issues a replacement; a frame that finds its page
  // gone (the iframe cannot tell us — its document is opaque) is probed once
  // and remounted on the recovered URL instead of staying blank.
  const { src, onLoad } = useDesignSystemPreviewFrame(requestedSrc);
  const [visible, setVisible] = useState(!lazy || typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (visible || !boxRef.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    }, { rootMargin: '200px' });
    observer.observe(boxRef.current);
    return () => observer.disconnect();
  }, [visible]);
  const pct = `${Math.round(100 / scale)}%`;
  return (
    <span
      ref={boxRef}
      className={className ? `${styles.box} ${className}` : styles.box}
      style={{ height }}
      data-testid="design-system-page-thumb"
      data-mounted={visible ? 'true' : 'false'}
      aria-hidden
    >
      {visible ? (
        <iframe
          key={src}
          src={src}
          title={title}
          tabIndex={-1}
          loading="lazy"
          onLoad={onLoad}
          sandbox="allow-scripts"
          style={{ width: pct, height: pct, transform: `scale(${scale})` }}
        />
      ) : null}
    </span>
  );
}
