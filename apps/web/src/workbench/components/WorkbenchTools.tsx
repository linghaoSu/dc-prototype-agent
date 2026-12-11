import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DevTicketItem,
  LocalizedText,
  ProjectSummary,
  PrototypeScreen,
  RequirementItem,
  ShareLinkConfig,
  VersionSelector,
  WorkbenchLocale,
} from '../types';

function tr(text: LocalizedText, locale: WorkbenchLocale): string {
  return locale === 'en' ? text.en : text.zh;
}

function formatName(
  name: LocalizedText | string | undefined,
  locale: WorkbenchLocale,
): string {
  if (!name) return '';
  return typeof name === 'string' ? name : tr(name, locale);
}

/* ============================================================================
 * 1. SketchEditorModal
 * ========================================================================== */

export interface SketchSavePayload {
  dataUrl: string;
  summary: string;
  strokeCount: number;
}

export interface SketchEditorModalProps {
  open: boolean;
  locale?: WorkbenchLocale;
  screenName?: LocalizedText | string;
  initialNote?: string;
  onClose: () => void;
  onSave: (payload: SketchSavePayload) => void;
}

interface StrokePoint {
  x: number;
  y: number;
}

interface SketchStroke {
  points: StrokePoint[];
  cssVar: string;
  width: number;
}

const PEN_TOKEN_SWATCHES = [
  { id: 'ink', cssVar: '--text-strong', labelZh: '深墨', labelEn: 'Ink' },
  { id: 'blue', cssVar: '--blue', labelZh: '标注蓝', labelEn: 'Blue' },
  { id: 'red', cssVar: '--red', labelZh: '高亮红', labelEn: 'Red' },
  { id: 'green', cssVar: '--green', labelZh: '确认绿', labelEn: 'Green' },
] as const;

const PEN_WIDTHS = [2, 4, 8] as const;

function resolveCssVarColor(cssVar: string): string {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return 'CanvasText';
  }
  const value = window
    .getComputedStyle(document.documentElement)
    .getPropertyValue(cssVar)
    .trim();
  return value || 'CanvasText';
}

export const SketchEditorModal: React.FC<SketchEditorModalProps> = ({
  open,
  locale = 'zh',
  screenName,
  initialNote = '',
  onClose,
  onSave,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [strokes, setStrokes] = useState<SketchStroke[]>([]);
  const [activeStroke, setActiveStroke] = useState<SketchStroke | null>(null);
  const [selectedCssVar, setSelectedCssVar] = useState<string>('--text-strong');
  const [penWidth, setPenWidth] = useState<number>(4);
  const [note, setNote] = useState<string>(initialNote);

  useEffect(() => {
    if (open) {
      setNote(initialNote);
    }
  }, [open, initialNote]);

  useEffect(() => {
    if (!open) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const bgColor = resolveCssVarColor('--bg');
    ctx.fillStyle = bgColor === 'CanvasText' ? 'Canvas' : bgColor;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const allStrokes = activeStroke ? [...strokes, activeStroke] : strokes;
    for (const stroke of allStrokes) {
      const first = stroke.points[0];
      if (!first) continue;
      ctx.beginPath();
      ctx.strokeStyle = resolveCssVarColor(stroke.cssVar);
      ctx.lineWidth = stroke.width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.moveTo(first.x, first.y);
      for (let i = 1; i < stroke.points.length; i += 1) {
        const pt = stroke.points[i];
        if (pt) ctx.lineTo(pt.x, pt.y);
      }
      if (stroke.points.length === 1) {
        ctx.lineTo(first.x + 0.1, first.y + 0.1);
      }
      ctx.stroke();
    }
  }, [open, strokes, activeStroke]);

  if (!open) return null;

  const getCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>): StrokePoint => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? canvas.width / rect.width : 1;
    const scaleY = rect.height > 0 ? canvas.height / rect.height : 1;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const pt = getCanvasPoint(e);
    setActiveStroke({
      points: [pt],
      cssVar: selectedCssVar,
      width: penWidth,
    });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!activeStroke) return;
    const pt = getCanvasPoint(e);
    setActiveStroke((prev) => (prev ? { ...prev, points: [...prev.points, pt] } : null));
  };

  const commitActiveStroke = () => {
    if (!activeStroke) return;
    setStrokes((prev) => [...prev, activeStroke]);
    setActiveStroke(null);
  };

  const handleUndo = () => {
    setStrokes((prev) => prev.slice(0, -1));
  };

  const handleClear = () => {
    setStrokes([]);
    setActiveStroke(null);
  };

  const handleSave = () => {
    const canvas = canvasRef.current;
    let dataUrl = 'data:image/png;base64,';
    if (canvas) {
      try {
        dataUrl = canvas.toDataURL('image/png');
      } catch {
        dataUrl = 'data:image/png;base64,';
      }
    }
    const trimmedNote = note.trim();
    const summary =
      trimmedNote ||
      (locale === 'en'
        ? `Attached sketch (${strokes.length} strokes)`
        : `手绘草图示意（共 ${strokes.length} 笔）`);
    onSave({
      dataUrl,
      summary,
      strokeCount: strokes.length,
    });
    onClose();
  };

  const targetTitle = formatName(screenName, locale);

  return (
    <div className="wb-modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="wb-modal wb-modal--sketch"
        role="dialog"
        aria-modal="true"
        aria-label={locale === 'en' ? 'Sketch Editor' : '草图绘制器'}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="wb-modal-header">
          <div>
            <h3 className="wb-modal-title">
              {locale === 'en' ? 'Quick Wireframe Sketch' : '轻量原型草图板'}
            </h3>
            {targetTitle && <p className="wb-modal-subtitle">{targetTitle}</p>}
          </div>
          <button type="button" className="wb-btn wb-btn--ghost wb-btn--xs" onClick={onClose}>
            {locale === 'en' ? 'Close' : '关闭'}
          </button>
        </header>

        <div className="wb-sketch-toolbar">
          <div className="wb-sketch-swatches" role="group" aria-label={locale === 'en' ? 'Pen Color' : '画笔颜色'}>
            {PEN_TOKEN_SWATCHES.map((swatch) => (
              <button
                key={swatch.id}
                type="button"
                aria-pressed={selectedCssVar === swatch.cssVar}
                className={`wb-chip-btn ${selectedCssVar === swatch.cssVar ? 'wb-chip-btn--active' : ''}`}
                onClick={() => setSelectedCssVar(swatch.cssVar)}
              >
                <span
                  className="wb-swatch-dot"
                  style={{ backgroundColor: `var(${swatch.cssVar})` }}
                />
                <span>{locale === 'en' ? swatch.labelEn : swatch.labelZh}</span>
              </button>
            ))}
          </div>

          <div className="wb-sketch-widths" role="group" aria-label={locale === 'en' ? 'Brush Width' : '线宽'}>
            {PEN_WIDTHS.map((w) => (
              <button
                key={w}
                type="button"
                aria-pressed={penWidth === w}
                className={`wb-chip-btn ${penWidth === w ? 'wb-chip-btn--active' : ''}`}
                onClick={() => setPenWidth(w)}
              >
                {w}px
              </button>
            ))}
          </div>

          <div className="wb-sketch-canvas-actions">
            <button
              type="button"
              className="wb-btn wb-btn--ghost wb-btn--xs"
              disabled={strokes.length === 0}
              onClick={handleUndo}
            >
              {locale === 'en' ? 'Undo' : '撤销'}
            </button>
            <button
              type="button"
              className="wb-btn wb-btn--ghost wb-btn--xs"
              disabled={strokes.length === 0}
              onClick={handleClear}
            >
              {locale === 'en' ? 'Clear' : '清空'}
            </button>
          </div>
        </div>

        <div className="wb-sketch-canvas-wrap">
          <canvas
            ref={canvasRef}
            width={640}
            height={340}
            className="wb-sketch-canvas"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={commitActiveStroke}
            onPointerLeave={commitActiveStroke}
          />
        </div>

        <div className="wb-modal-field">
          <label className="wb-field-label" htmlFor="wb-sketch-note">
            {locale === 'en' ? 'Sketch Summary / Intent' : '草图说明（将随消息发送给 AI）'}
          </label>
          <input
            id="wb-sketch-note"
            type="text"
            className="wb-input"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={
              locale === 'en'
                ? 'e.g. Move filter bar above the summary table and highlight drift badge'
                : '例如：将筛选栏移到概览列表上方，并在右侧增加抽屉对比区'
            }
          />
        </div>

        <footer className="wb-modal-footer">
          <span className="wb-modal-hint">
            {locale === 'en' ? `${strokes.length} strokes` : `当前 ${strokes.length} 笔`}
          </span>
          <div className="wb-modal-footer-actions">
            <button type="button" className="wb-btn wb-btn--ghost" onClick={onClose}>
              {locale === 'en' ? 'Cancel' : '取消'}
            </button>
            <button type="button" className="wb-btn wb-btn--primary" onClick={handleSave}>
              {locale === 'en' ? 'Attach Sketch' : '保存并附加草图'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
};

/* ============================================================================
 * 2. HandoffExportModal (Pure TS uncompressed STORE ZIP Blob generator)
 * ========================================================================== */

export interface HandoffBundleEntry {
  path: string;
  content: string;
}

export interface HandoffExportResult {
  filename: string;
  fileCount: number;
  byteSize: number;
}

export interface HandoffExportModalProps {
  open: boolean;
  locale?: WorkbenchLocale;
  liveProjectId?: string;
  project: ProjectSummary | null;
  requirement: RequirementItem | null;
  screens: PrototypeScreen[];
  devTickets?: readonly DevTicketItem[];
  version: VersionSelector;
  boundPrototypeData?: Record<string, Record<string, unknown>>;
  onClose: () => void;
  onExportComplete?: (result: HandoffExportResult) => void;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] ?? 0;
    const tableVal = CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0;
    crc = (tableVal ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function getDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Builds a valid uncompressed (compression method 0 / STORE) PKZIP archive Blob.
 */
export function createUncompressedZipBlob(entries: HandoffBundleEntry[]): Blob {
  const encoder = new TextEncoder();
  const { dosTime, dosDate } = getDosDateTime(new Date());

  interface EncodedEntry {
    nameBytes: Uint8Array;
    dataBytes: Uint8Array;
    crc: number;
    localOffset: number;
  }

  const encoded: EncodedEntry[] = [];
  let localTotalSize = 0;
  let centralTotalSize = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.path);
    const dataBytes = encoder.encode(entry.content);
    const crc = crc32(dataBytes);
    encoded.push({
      nameBytes,
      dataBytes,
      crc,
      localOffset: localTotalSize,
    });
    localTotalSize += 30 + nameBytes.length + dataBytes.length;
    centralTotalSize += 46 + nameBytes.length;
  }

  const eocdSize = 22;
  const totalSize = localTotalSize + centralTotalSize + eocdSize;
  const buffer = new ArrayBuffer(totalSize);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  let offset = 0;
  for (const item of encoded) {
    // Local file header signature
    view.setUint32(offset, 0x04034b50, true);
    view.setUint16(offset + 4, 20, true); // version needed to extract (2.0)
    view.setUint16(offset + 6, 0x0800, true); // UTF-8 filename flag
    view.setUint16(offset + 8, 0, true); // compression method: 0 = STORE
    view.setUint16(offset + 10, dosTime, true);
    view.setUint16(offset + 12, dosDate, true);
    view.setUint32(offset + 14, item.crc, true);
    view.setUint32(offset + 18, item.dataBytes.length, true);
    view.setUint32(offset + 22, item.dataBytes.length, true);
    view.setUint16(offset + 26, item.nameBytes.length, true);
    view.setUint16(offset + 28, 0, true); // extra field length
    offset += 30;

    bytes.set(item.nameBytes, offset);
    offset += item.nameBytes.length;
    bytes.set(item.dataBytes, offset);
    offset += item.dataBytes.length;
  }

  const cdStartOffset = offset;
  for (const item of encoded) {
    view.setUint32(offset, 0x02014b50, true);
    view.setUint16(offset + 4, 20, true); // version made by
    view.setUint16(offset + 6, 20, true); // version needed
    view.setUint16(offset + 8, 0x0800, true); // UTF-8 flag
    view.setUint16(offset + 10, 0, true); // STORE
    view.setUint16(offset + 12, dosTime, true);
    view.setUint16(offset + 14, dosDate, true);
    view.setUint32(offset + 16, item.crc, true);
    view.setUint32(offset + 20, item.dataBytes.length, true);
    view.setUint32(offset + 24, item.dataBytes.length, true);
    view.setUint16(offset + 28, item.nameBytes.length, true);
    view.setUint16(offset + 30, 0, true); // extra len
    view.setUint16(offset + 32, 0, true); // comment len
    view.setUint16(offset + 34, 0, true); // disk number start
    view.setUint16(offset + 36, 0, true); // internal file attrs
    view.setUint32(offset + 38, 0, true); // external file attrs
    view.setUint32(offset + 42, item.localOffset, true);
    offset += 46;

    bytes.set(item.nameBytes, offset);
    offset += item.nameBytes.length;
  }

  // End of central directory record
  view.setUint32(offset, 0x06054b50, true);
  view.setUint16(offset + 4, 0, true); // disk number
  view.setUint16(offset + 6, 0, true); // cd start disk
  view.setUint16(offset + 8, encoded.length, true);
  view.setUint16(offset + 10, encoded.length, true);
  view.setUint32(offset + 12, centralTotalSize, true);
  view.setUint32(offset + 16, cdStartOffset, true);
  view.setUint16(offset + 20, 0, true); // comment length

  return new Blob([buffer], { type: 'application/zip' });
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function buildWireframeHtml(
  screen: PrototypeScreen,
  version: VersionSelector,
  boundData: Record<string, unknown> | undefined,
): string {
  const versionText = version === 'draft' ? 'draft' : `v${version}`;
  const rowsHtml = screen.dataSchema.rows
    .map((row) => {
      const boundVal = boundData?.[row.id];
      const valueText =
        typeof boundVal === 'string' || typeof boundVal === 'number' || typeof boundVal === 'boolean'
          ? String(boundVal)
          : row.value.zh;
      return `<tr><td>${escapeHtml(row.label.zh)}</td><td>${escapeHtml(valueText)}</td><td><code>${escapeHtml(row.reqId)} · ${escapeHtml(row.sectionId)}</code></td><td>${escapeHtml(row.detail.zh)}</td></tr>`;
    })
    .join('\n        ');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(screen.name.zh)} (${escapeHtml(versionText)})</title>
  <style>
    :root { color-scheme: light dark; }
    body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; color: CanvasText; background: Canvas; }
    header { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1px solid ButtonBorder; padding-bottom: 12px; margin-bottom: 16px; }
    table { width: 100%; border-collapse: collapse; }
    th, td { border: 1px solid ButtonBorder; padding: 8px 10px; text-align: left; font-size: 14px; }
    code { font-family: ui-monospace, monospace; font-size: 12px; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>${escapeHtml(screen.name.zh)}</h1>
      <p>${escapeHtml(screen.description.zh)}</p>
    </div>
    <code>${escapeHtml(screen.id)}.html · ${escapeHtml(versionText)}</code>
  </header>
  <table>
    <thead>
      <tr>
        <th>${escapeHtml(screen.dataSchema.columns[0].zh)}</th>
        <th>${escapeHtml(screen.dataSchema.columns[1].zh)}</th>
        <th>${escapeHtml(screen.dataSchema.columns[2].zh)}</th>
        <th>Detail</th>
      </tr>
    </thead>
    <tbody>
        ${rowsHtml}
    </tbody>
  </table>
</body>
</html>
`;
}

export const HandoffExportModal: React.FC<HandoffExportModalProps> = ({
  open,
  locale = 'zh',
  liveProjectId,
  project,
  requirement,
  screens,
  devTickets = [],
  version,
  boundPrototypeData,
  onClose,
  onExportComplete,
}) => {
  const [lastResult, setLastResult] = useState<HandoffExportResult | null>(null);
  const [exporting, setExporting] = useState(false);

  const bundleEntries = useMemo<HandoffBundleEntry[]>(() => {
    const versionLabel = version === 'draft' ? 'draft' : `v${version}`;
    const activeSnapshot =
      typeof version === 'number'
        ? requirement?.versions.find((v) => v.version === version)
        : undefined;

    const manifest = {
      exportedAt: new Date().toISOString(),
      boundVersion: versionLabel,
      project: project
        ? {
            id: project.id,
            name: project.name,
            repoSlug: project.repoSlug,
          }
        : null,
      requirement: requirement
        ? {
            id: requirement.id,
            title: requirement.title,
            status: requirement.status,
            currentVersion: requirement.currentVersion,
            feishuDocToken: requirement.feishuDocToken,
            feishuUrl: requirement.feishuUrl,
            sections: activeSnapshot?.sections ?? requirement.draftSections,
          }
        : null,
      screens: screens.map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        status: s.status,
        dependencies: s.dependencies,
        mockDataFile: `data/${s.id}.mock.json`,
        wireframeFile: `wireframes/${s.id}.html`,
      })),
    };

    const entries: HandoffBundleEntry[] = [
      {
        path: 'manifest.json',
        content: JSON.stringify(manifest, null, 2),
      },
    ];

    if (requirement) {
      const sections = activeSnapshot?.sections ?? requirement.draftSections;
      const prdMd = [
        `# ${requirement.title[locale] || requirement.title.zh}`,
        '',
        requirement.feishuUrl ? `> 飞书需求文档: ${requirement.feishuUrl}` : '',
        '',
        ...sections.flatMap((sec) => [
          `## ${sec.title[locale] || sec.title.zh || sec.key}`,
          '',
          sec.body[locale] || sec.body.zh || '',
          '',
        ]),
      ].join('\n');
      entries.push({
        path: `prd/${requirement.id}.md`,
        content: prdMd,
      });
    }

    if (devTickets.length > 0) {
      entries.push({
        path: 'dev-tickets.json',
        content: JSON.stringify(
          devTickets.map((t) => ({
            id: t.id,
            moduleTag: t.moduleTag,
            title: t.title,
            status: t.status,
            provider: t.provider,
            externalId: t.externalId,
            externalUrl: t.externalUrl,
          })),
          null,
          2,
        ),
      });
    }

    for (const screen of screens) {
      const overrides =
        boundPrototypeData?.[screen.id] ??
        activeSnapshot?.prototypeData?.[screen.id] ??
        requirement?.draftPrototypeData?.[screen.id];

      const mockJson = {
        screenId: screen.id,
        name: screen.name,
        kind: screen.kind,
        boundVersion: versionLabel,
        columns: screen.dataSchema.columns,
        rows: screen.dataSchema.rows,
        boundOverrides: overrides ?? {},
      };

      entries.push({
        path: `data/${screen.id}.mock.json`,
        content: JSON.stringify(mockJson, null, 2),
      });

      entries.push({
        path: `wireframes/${screen.id}.html`,
        content: buildWireframeHtml(screen, version, overrides),
      });
    }

    return entries;
  }, [project, requirement, screens, devTickets, version, boundPrototypeData, locale]);

  if (!open) return null;

  const versionSlug = version === 'draft' ? 'draft' : `v${version}`;
  const reqSlug = requirement?.id ?? project?.id ?? 'workbench';
  const archiveFilename = `${reqSlug}-${versionSlug}-handoff.zip`;

  const handleDownloadZip = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const finalEntries: HandoffBundleEntry[] = [...bundleEntries];
      if (liveProjectId) {
        const fetchRaw = async (relPath: string): Promise<string | null> => {
          try {
            const resp = await fetch(
              `/api/projects/${encodeURIComponent(liveProjectId)}/raw/${relPath.split('/').map(encodeURIComponent).join('/')}`,
              { credentials: 'same-origin' },
            );
            if (!resp.ok) return null;
            return await resp.text();
          } catch {
            return null;
          }
        };
        const rawCandidates = [
          ...screens.map((s) => s.id),
          'app.js',
          'data.js',
          'styles.css',
        ];
        const fetched = await Promise.all(
          Array.from(new Set(rawCandidates)).map(async (rel) => ({ rel, content: await fetchRaw(rel) })),
        );
        for (const item of fetched) {
          if (item.content !== null) {
            finalEntries.push({ path: `prototypes/${item.rel}`, content: item.content });
          }
        }
      }

      const blob = createUncompressedZipBlob(finalEntries);
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = archiveFilename;
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }

      const result: HandoffExportResult = {
        filename: archiveFilename,
        fileCount: finalEntries.length,
        byteSize: blob.size,
      };
      setLastResult(result);
      onExportComplete?.(result);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="wb-modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="wb-modal wb-modal--handoff"
        role="dialog"
        aria-modal="true"
        aria-label={locale === 'en' ? 'Engineering Handoff Export' : '研发交付打包导出'}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="wb-modal-header">
          <div>
            <h3 className="wb-modal-title">
              {locale === 'en' ? 'Engineering Handoff Package (ZIP)' : '研发交付打包导出（ZIP）'}
            </h3>
            <p className="wb-modal-subtitle">
              {locale === 'en'
                ? `Includes requirement version manifest, JSON mock schemas, and ${screens.length} HTML wireframes.`
                : `包含需求版本清单 manifest.json、JSON Mock 数据及 ${screens.length} 份 HTML 原型线框稿。`}
            </p>
          </div>
          <button type="button" className="wb-btn wb-btn--ghost wb-btn--xs" onClick={onClose}>
            {locale === 'en' ? 'Close' : '关闭'}
          </button>
        </header>

        <div className="wb-handoff-summary">
          <span className="wb-chip wb-chip--subtle">{archiveFilename}</span>
          <span className="wb-chip wb-chip--subtle">
            {locale === 'en' ? `${bundleEntries.length} files` : `共 ${bundleEntries.length} 个文件`}
          </span>
        </div>

        <ul className="wb-handoff-file-list">
          {bundleEntries.map((entry) => (
            <li key={entry.path} className="wb-handoff-file-row">
              <code>{entry.path}</code>
              <span>{entry.content.length} chars</span>
            </li>
          ))}
        </ul>

        {lastResult && (
          <div className="wb-handoff-status" role="status">
            {locale === 'en'
              ? `Downloaded ${lastResult.filename} (${lastResult.fileCount} files, ${lastResult.byteSize} bytes).`
              : `已触发下载 ${lastResult.filename}（${lastResult.fileCount} 个文件，${lastResult.byteSize} bytes）。`}
          </div>
        )}

        <footer className="wb-modal-footer">
          <button type="button" className="wb-btn wb-btn--ghost" onClick={onClose}>
            {locale === 'en' ? 'Close' : '关闭'}
          </button>
          <button type="button" className="wb-btn wb-btn--primary" onClick={handleDownloadZip}>
            {locale === 'en' ? 'Download Handoff ZIP' : '下载 Handoff ZIP'}
          </button>
        </footer>
      </div>
    </div>
  );
};

/* ============================================================================
 * 3. ShareLinkModal
 * ========================================================================== */

export interface ShareLinkModalProps {
  open: boolean;
  locale?: WorkbenchLocale;
  shareLink: ShareLinkConfig | null;
  projectName?: LocalizedText | string;
  onClose: () => void;
  onUpdateShareLink: (patch: { access: 'team' | 'public'; expiryDays: number }) => void;
  onRegenerateLink?: () => void;
}

const EXPIRY_DAY_OPTIONS = [7, 30, 90] as const;

export const ShareLinkModal: React.FC<ShareLinkModalProps> = ({
  open,
  locale = 'zh',
  shareLink,
  projectName,
  onClose,
  onUpdateShareLink,
  onRegenerateLink,
}) => {
  const [expiryDays, setExpiryDays] = useState<number>(30);
  const [copied, setCopied] = useState(false);

  if (!open) return null;

  const access = shareLink?.access ?? 'team';
  const shareUrl = shareLink?.url ?? '';
  const targetTitle = formatName(projectName, locale);

  const handleCopyUrl = async () => {
    if (!shareUrl) return;
    try {
      await navigator.clipboard?.writeText(shareUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="wb-modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="wb-modal wb-modal--share"
        role="dialog"
        aria-modal="true"
        aria-label={locale === 'en' ? 'Share Preview Link' : '分享原型与需求链接'}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="wb-modal-header">
          <div>
            <h3 className="wb-modal-title">
              {locale === 'en' ? 'Share Workbench Link' : '分享工作台链接'}
            </h3>
            {targetTitle && <p className="wb-modal-subtitle">{targetTitle}</p>}
          </div>
          <button type="button" className="wb-btn wb-btn--ghost wb-btn--xs" onClick={onClose}>
            {locale === 'en' ? 'Close' : '关闭'}
          </button>
        </header>

        <div className="wb-modal-field">
          <span className="wb-field-label">
            {locale === 'en' ? 'Access Scope' : '访问权限'}
          </span>
          <div className="wb-segmented" role="group" aria-label={locale === 'en' ? 'Access Scope' : '访问权限'}>
            <button
              type="button"
              aria-pressed={access === 'team'}
              className={`wb-seg-btn ${access === 'team' ? 'wb-seg-btn--active' : ''}`}
              onClick={() => onUpdateShareLink({ access: 'team', expiryDays })}
            >
              {locale === 'en' ? 'Team Only' : '仅团队成员'}
            </button>
            <button
              type="button"
              aria-pressed={access === 'public'}
              className={`wb-seg-btn ${access === 'public' ? 'wb-seg-btn--active' : ''}`}
              onClick={() => onUpdateShareLink({ access: 'public', expiryDays })}
            >
              {locale === 'en' ? 'Public Link' : '持链接公开访问'}
            </button>
          </div>
        </div>

        <div className="wb-modal-field">
          <span className="wb-field-label">
            {locale === 'en' ? 'Link Expiry' : '链接有效期'}
          </span>
          <div className="wb-segmented" role="group" aria-label={locale === 'en' ? 'Link Expiry' : '链接有效期'}>
            {EXPIRY_DAY_OPTIONS.map((days) => (
              <button
                key={days}
                type="button"
                aria-pressed={expiryDays === days}
                className={`wb-seg-btn ${expiryDays === days ? 'wb-seg-btn--active' : ''}`}
                onClick={() => {
                  setExpiryDays(days);
                  onUpdateShareLink({ access, expiryDays: days });
                }}
              >
                {locale === 'en' ? `${days} days` : `${days} 天`}
              </button>
            ))}
          </div>
          {shareLink?.expiresAt && (
            <span className="wb-modal-hint">
              {locale === 'en'
                ? `Expires at: ${shareLink.expiresAt}`
                : `过期时间：${shareLink.expiresAt}`}
            </span>
          )}
        </div>

        <div className="wb-modal-field">
          <label className="wb-field-label" htmlFor="wb-share-url-input">
            {locale === 'en' ? 'Share URL' : '分享链接地址'}
          </label>
          <div className="wb-share-url-row">
            <input
              id="wb-share-url-input"
              type="text"
              readOnly
              className="wb-input"
              value={shareUrl}
            />
            <button
              type="button"
              className="wb-btn wb-btn--primary"
              disabled={!shareUrl}
              onClick={handleCopyUrl}
            >
              {copied
                ? locale === 'en'
                  ? 'Copied'
                  : '已复制'
                : locale === 'en'
                  ? 'Copy URL'
                  : '复制链接'}
            </button>
          </div>
        </div>

        <footer className="wb-modal-footer">
          {onRegenerateLink ? (
            <button
              type="button"
              className="wb-btn wb-btn--ghost"
              onClick={onRegenerateLink}
            >
              {locale === 'en' ? 'Regenerate Token' : '重新生成链接'}
            </button>
          ) : (
            <span />
          )}
          <button type="button" className="wb-btn wb-btn--secondary" onClick={onClose}>
            {locale === 'en' ? 'Done' : '完成'}
          </button>
        </footer>
      </div>
    </div>
  );
};
