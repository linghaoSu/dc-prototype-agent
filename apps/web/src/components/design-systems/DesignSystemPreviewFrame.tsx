import type { IframeHTMLAttributes } from 'react';
import { useDesignSystemPreviewFrame } from '../../runtime/design-system-preview-scope';

type Props = Omit<IframeHTMLAttributes<HTMLIFrameElement>, 'src' | 'onLoad'> & { src: string; 'data-testid'?: string };

/**
 * #72: an iframe on a design-system package page. A scoped URL
 * (`/api/design-systems/:id/preview/<scope>/…`) is kept alive while mounted,
 * follows its scope's replacement, and remounts on a fresh scope when the
 * daemon forgot it; any other URL passes through unchanged.
 */
export function DesignSystemPreviewFrame({ src: requestedSrc, ...rest }: Props) {
  const { src, onLoad } = useDesignSystemPreviewFrame(requestedSrc);
  return <iframe key={src} {...rest} src={src} onLoad={onLoad} />;
}
