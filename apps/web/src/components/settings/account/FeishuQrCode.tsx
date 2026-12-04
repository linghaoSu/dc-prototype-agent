import qrcode from 'qrcode-generator';
import { useMemo } from 'react';

/**
 * A QR code as an SVG of dark modules (no innerHTML). `text` is the Feishu
 * registration URL the user scans with the Feishu app.
 */
export function FeishuQrCode({ text, size = 176, label, className }: { text: string; size?: number; label: string; className?: string }) {
  const { count, path } = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = '';
    for (let row = 0; row < n; row += 1) {
      for (let col = 0; col < n; col += 1) if (qr.isDark(row, col)) d += `M${col + 2} ${row + 2}h1v1h-1z`;
    }
    return { count: n + 4, path: d };
  }, [text]);
  return (
    <svg className={className} role="img" aria-label={label} width={size} height={size} viewBox={`0 0 ${count} ${count}`} shapeRendering="crispEdges" data-testid="feishu-qr-code">
      <rect width={count} height={count} fill="var(--qr-ground)" />
      <path d={path} fill="var(--qr-ink)" />
    </svg>
  );
}
