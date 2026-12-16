// Universal scientific chart copy & export utilities
// Supports:
// - High-DPI PNG copy to clipboard (with automatic download fallback)
// - High-DPI PNG download
// - Publication-ready CSS-resolved vector SVG download
// - Standalone interactive HTML curve/scatter/viewer export (zoom, crosshair hover, legend toggle, pin)
// - Tab-separated (TSV) curve data copy for Excel / Origin / GraphPad Prism & CSV download

export interface InteractiveLineSeries {
  name: string;
  color: string;
  dashed?: boolean;
  fillOpacity?: number;
  points: Array<{ x: number; y: number }>;
}

export interface InteractiveRefLine {
  value: number;
  label: string;
  color?: string;
  dashed?: boolean;
}

export interface InteractiveLineChartSpec {
  kind: 'line';
  title: string;
  subtitle?: string;
  xLabel: string;
  yLabel: string;
  xUnit?: string;
  yUnit?: string;
  xDecimals?: number;
  yDecimals?: number;
  xMin?: number;
  xMax?: number;
  yMin?: number;
  yMax?: number;
  vLines?: InteractiveRefLine[];
  hLines?: InteractiveRefLine[];
  series: InteractiveLineSeries[];
}

export interface InteractiveScatterPoint {
  x: number;
  y: number;
  label: string;
  detail?: string;
  color: string;
}

export interface InteractiveScatterChartSpec {
  kind: 'scatter';
  title: string;
  subtitle?: string;
  xLabel: string;
  yLabel: string;
  xDecimals?: number;
  yDecimals?: number;
  xMin?: number;
  xMax?: number;
  yMin?: number;
  yMax?: number;
  diagonal?: boolean;
  tolBand?: number;
  hLines?: InteractiveRefLine[];
  trendLine?: Array<{ x: number; y: number }>;
  points: InteractiveScatterPoint[];
}

export type InteractiveChartSpec = InteractiveLineChartSpec | InteractiveScatterChartSpec;

export function sanitizeFileStem(name: string): string {
  const cleaned = String(name || 'chart')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (cleaned || 'chart').slice(0, 72);
}

function triggerDownloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function escapeXml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function resolveCssVarsInString(
  raw: string,
  rootStyle: CSSStyleDeclaration | null,
  fallbackTextColor: string
): string {
  if (!raw || !raw.includes('var(')) return raw;
  return raw.replace(/var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([^)]+))?\)/g, (_m, varName, fallback) => {
    const val = rootStyle ? rootStyle.getPropertyValue(varName).trim() : '';
    if (val) return val;
    if (fallback) return fallback.trim();
    if (varName.includes('bg') || varName.includes('panel') || varName.includes('soft')) return '#ffffff';
    if (varName.includes('line')) return '#e2e8f0';
    if (varName.includes('acc')) return '#2563eb';
    return fallbackTextColor;
  });
}

function parseViewBox(svgEl: SVGSVGElement): { x: number; y: number; w: number; h: number } {
  const vb = svgEl.getAttribute('viewBox');
  if (vb) {
    const parts = vb
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2] > 0 && parts[3] > 0) {
      return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
    }
  }
  const rect = svgEl.getBoundingClientRect();
  const w = Number(svgEl.getAttribute('width')) || rect.width || 640;
  const h = Number(svgEl.getAttribute('height')) || rect.height || 360;
  return { x: 0, y: 0, w: Math.max(100, w), h: Math.max(80, h) };
}

let _measureCanvasCtx: CanvasRenderingContext2D | null | undefined;

function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (_measureCanvasCtx !== undefined) return _measureCanvasCtx;
  if (typeof document === 'undefined') {
    _measureCanvasCtx = null;
    return null;
  }
  try {
    const c = document.createElement('canvas');
    _measureCanvasCtx = c.getContext('2d');
  } catch {
    _measureCanvasCtx = null;
  }
  return _measureCanvasCtx;
}

function estimateTextWidth(
  text: string,
  fontSize: number,
  bold: boolean,
  fontFamily: string
): number {
  if (!text) return 0;
  const ctx = getMeasureCtx();
  if (ctx) {
    ctx.font = `${bold ? '700 ' : ''}${fontSize}px ${fontFamily}`;
    const measured = ctx.measureText(text).width;
    if (Number.isFinite(measured) && measured > 0) {
      return measured * 1.04; // small buffer for SVG vs Canvas kerning differences
    }
  }
  let units = 0;
  for (const ch of text) {
    if (' iIl1.,:;|!·\'"`()[]'.includes(ch)) units += 0.36;
    else if ('WMm@%&'.includes(ch)) units += 0.88;
    else if (/[A-Z0-9_+-=]/.test(ch)) units += 0.65;
    else units += 0.56;
  }
  return units * fontSize * (bold ? 1.07 : 1.0);
}

/**
 * Wraps header text to fit strictly within `maxWidthPx`, breaking gracefully on
 * whitespace first and on filename separators (`_`, `-`, `/`) for long tokens.
 */
export function wrapSvgHeaderLines(
  rawText: string,
  maxWidthPx: number,
  fontSize: number,
  bold: boolean,
  fontFamily = 'Inter, system-ui, sans-serif',
  maxLines = 3
): string[] {
  const clean = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const limit = Math.max(fontSize * 6, maxWidthPx);
  const measure = (s: string) => estimateTextWidth(s, fontSize, bold, fontFamily);

  if (measure(clean) <= limit) return [clean];

  // Expand into tokens that preserve natural spaces while allowing breaks inside long filename segments
  const rawWords = clean.split(' ');
  const atoms: Array<{ text: string; joinWithSpace: boolean }> = [];
  for (let i = 0; i < rawWords.length; i++) {
    const word = rawWords[i];
    if (measure(word) <= limit) {
      atoms.push({ text: word, joinWithSpace: i > 0 });
    } else {
      const parts = word.split(/(?<=[_\-/·])/g).filter(Boolean);
      parts.forEach((part, pIdx) => {
        if (measure(part) <= limit) {
          atoms.push({ text: part, joinWithSpace: i > 0 && pIdx === 0 });
        } else {
          // Hard character split as a last resort for unbroken giant strings
          let chunk = '';
          let firstChunk = true;
          for (const ch of part) {
            if (chunk && measure(chunk + ch) > limit) {
              atoms.push({ text: chunk, joinWithSpace: i > 0 && pIdx === 0 && firstChunk });
              chunk = ch;
              firstChunk = false;
            } else {
              chunk += ch;
            }
          }
          if (chunk) {
            atoms.push({ text: chunk, joinWithSpace: i > 0 && pIdx === 0 && firstChunk });
          }
        }
      });
    }
  }

  const lines: string[] = [];
  let current = '';

  for (const atom of atoms) {
    const sep = current && atom.joinWithSpace ? ' ' : '';
    const candidate = current ? current + sep + atom.text : atom.text;
    if (!current || measure(candidate) <= limit) {
      current = candidate;
    } else {
      lines.push(current);
      current = atom.text;
      if (lines.length === maxLines - 1) {
        // We are now filling the final allowed line; continue packing remaining atoms
      }
    }
  }
  if (current) lines.push(current);

  if (lines.length <= maxLines) return lines;

  // Truncate overflow cleanly onto the final line with an ellipsis
  const kept = lines.slice(0, maxLines);
  let last = kept[maxLines - 1];
  while (last.length > 1 && measure(`${last}…`) > limit) {
    last = last.slice(0, -1).trimEnd();
  }
  kept[maxLines - 1] = `${last}…`;
  return kept;
}

/**
 * Clones an in-DOM <svg>, resolves all CSS variables (`var(--*)`) and fonts,
 * adds an opaque theme-matched background and optional crisp, auto-wrapped title header,
 * and returns standalone publication-ready SVG markup + dimensions.
 */
export function serializeResolvedSvg(
  svgEl: SVGSVGElement,
  options?: { title?: string; subtitle?: string; background?: string }
): { svgMarkup: string; width: number; height: number } {
  const rootStyle =
    typeof window !== 'undefined' ? window.getComputedStyle(document.documentElement) : null;
  const svgStyle = typeof window !== 'undefined' ? window.getComputedStyle(svgEl) : null;

  const inlineBg = (svgEl.style?.backgroundColor || svgEl.style?.background || '').trim();
  const hasExplicitBg = Boolean(inlineBg && inlineBg !== 'transparent' && inlineBg !== 'none');
  const panelBg =
    options?.background ||
    (hasExplicitBg ? resolveCssVarsInString(inlineBg, rootStyle, '#ffffff') : '') ||
    (rootStyle?.getPropertyValue('--panel').trim() || '#ffffff');
  const isDarkBg =
    /^#(0|1|2)[0-9a-f]/i.test(panelBg) ||
    /^rgb\(\s*([0-4]?\d)\s*,\s*([0-4]?\d)\s*,\s*([0-4]?\d)/i.test(panelBg);
  const fgColor = isDarkBg
    ? '#f8fafc'
    : rootStyle?.getPropertyValue('--fg').trim() || '#0f172a';
  const mutColor = isDarkBg
    ? '#94a3b8'
    : rootStyle?.getPropertyValue('--mut').trim() || '#64748b';
  const baseFont =
    svgStyle?.fontFamily || 'Inter, system-ui, -apple-system, BlinkMacSystemFont, sans-serif';
  const monoFont =
    'JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

  const { x: vbX, y: vbY, w: vbW, h: vbH } = parseViewBox(svgEl);
  const pad = Math.max(8, Math.min(14, Math.round(vbW * 0.028)));
  const outW = Math.round(vbW + pad * 2);
  const availableHeaderW = Math.max(120, outW - pad * 2);

  // Scale header typography proportionally to the chart's own viewBox coordinate system
  const titleFontSize = Math.max(9.5, Math.min(13, Math.round(vbW * 0.024 * 2) / 2));
  const subFontSize = Math.max(8, Math.min(10.5, Math.round(titleFontSize * 0.82 * 2) / 2));
  const titleLineH = Math.round(titleFontSize * 1.32 * 10) / 10;
  const subLineH = Math.round(subFontSize * 1.32 * 10) / 10;

  const titleLines = options?.title
    ? wrapSvgHeaderLines(options.title, availableHeaderW, titleFontSize, true, baseFont, 3)
    : [];
  const subLines =
    titleLines.length > 0 && options?.subtitle
      ? wrapSvgHeaderLines(options.subtitle, availableHeaderW, subFontSize, false, baseFont, 2)
      : [];

  const hasHeader = titleLines.length > 0;
  const headerGap = subLines.length > 0 ? 3 : 0;
  const headerBottomPad = hasHeader ? 8 : 0;
  const headerH = hasHeader
    ? Math.ceil(titleLines.length * titleLineH + headerGap + subLines.length * subLineH + headerBottomPad)
    : 0;
  const outH = Math.round(vbH + headerH + pad * 2);

  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  const resolveAttr = (v: string) => resolveCssVarsInString(v, rootStyle, fgColor);

  const walk = (el: Element) => {
    const attrs = Array.from(el.attributes);
    for (const attr of attrs) {
      if (attr.value.includes('var(')) {
        el.setAttribute(attr.name, resolveAttr(attr.value));
      } else if (attr.value === 'currentColor') {
        el.setAttribute(attr.name, fgColor);
      }
    }

    const cls = el.getAttribute('class') || '';
    const tag = el.tagName.toLowerCase();
    if (tag === 'text' || tag === 'tspan') {
      const existingFont = el.getAttribute('font-family');
      if (!existingFont) {
        el.setAttribute('font-family', cls.includes('mono') ? monoFont : baseFont);
      }
      if (!el.getAttribute('fill') && !(el.getAttribute('style') || '').includes('fill')) {
        el.setAttribute('fill', fgColor);
      }
    }

    for (const child of Array.from(el.children)) {
      walk(child);
    }
  };
  walk(clone);

  const innerContent = clone.innerHTML;
  const headerSvgParts: string[] = [];
  if (hasHeader) {
    let cursorY = pad + titleFontSize;
    for (const line of titleLines) {
      headerSvgParts.push(
        `<text x="${pad}" y="${cursorY.toFixed(1)}" font-family="${escapeXml(baseFont)}" font-size="${titleFontSize}" font-weight="700" fill="${escapeXml(fgColor)}">${escapeXml(line)}</text>`
      );
      cursorY += titleLineH;
    }
    if (subLines.length > 0) {
      cursorY += headerGap - (titleLineH - subLineH);
      for (const line of subLines) {
        headerSvgParts.push(
          `<text x="${pad}" y="${cursorY.toFixed(1)}" font-family="${escapeXml(baseFont)}" font-size="${subFontSize}" fill="${escapeXml(mutColor)}">${escapeXml(line)}</text>`
        );
        cursorY += subLineH;
      }
    }
  }
  const titleBlock = headerSvgParts.join('\n');

  const svgMarkup = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${outW}" height="${outH}" viewBox="0 0 ${outW} ${outH}">`,
    `<rect x="0" y="0" width="${outW}" height="${outH}" fill="${escapeXml(panelBg)}" />`,
    titleBlock,
    `<g transform="translate(${pad - vbX}, ${pad + headerH - vbY})">${innerContent}</g>`,
    `</svg>`,
  ].join('\n');

  return { svgMarkup, width: outW, height: outH };
}

/**
 * Renders a standalone SVG string onto an offscreen canvas at high DPI (`scale`, default 3×)
 * and returns a PNG Blob.
 */
export async function renderSvgMarkupToPngBlob(
  svgMarkup: string,
  width: number,
  height: number,
  scale = 3
): Promise<Blob> {
  const safeScale = Math.min(4, Math.max(1, scale));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * safeScale));
  canvas.height = Math.max(1, Math.round(height * safeScale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable.');

  const svgBlob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Could not rasterize SVG chart to PNG.'));
      image.src = url;
    });

    ctx.scale(safeScale, safeScale);
    ctx.drawImage(img, 0, 0, width, height);

    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Failed to encode PNG image.'))),
        'image/png'
      );
    });
    return pngBlob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function copySvgAsPng(
  svgEl: SVGSVGElement,
  filenameStem: string,
  options?: { title?: string; subtitle?: string; scale?: number }
): Promise<{ method: 'clipboard' | 'fallback-download' }> {
  const { svgMarkup, width, height } = serializeResolvedSvg(svgEl, options);
  const pngBlob = await renderSvgMarkupToPngBlob(svgMarkup, width, height, options?.scale ?? 3);

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof ClipboardItem !== 'undefined') {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      return { method: 'clipboard' };
    }
  } catch {
    // Fall through to download when browser/iframe clipboard permission blocks binary image copy
  }

  triggerDownloadBlob(`${sanitizeFileStem(filenameStem)}.png`, pngBlob);
  return { method: 'fallback-download' };
}

export async function downloadSvgAsPng(
  svgEl: SVGSVGElement,
  filenameStem: string,
  options?: { title?: string; subtitle?: string; scale?: number }
): Promise<void> {
  const { svgMarkup, width, height } = serializeResolvedSvg(svgEl, options);
  const pngBlob = await renderSvgMarkupToPngBlob(svgMarkup, width, height, options?.scale ?? 3);
  triggerDownloadBlob(`${sanitizeFileStem(filenameStem)}.png`, pngBlob);
}

export function downloadSvgFile(
  svgEl: SVGSVGElement,
  filenameStem: string,
  options?: { title?: string; subtitle?: string }
): void {
  const { svgMarkup } = serializeResolvedSvg(svgEl, options);
  const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
  triggerDownloadBlob(`${sanitizeFileStem(filenameStem)}.svg`, blob);
}

// ---------------------------------------------------------------------------
// TABULAR CURVE DATA EXPORT (TSV FOR EXCEL / PRISM / ORIGIN + CSV)
// ---------------------------------------------------------------------------

function csvQuote(v: string | number): string {
  const s = String(v);
  return /[,"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Formats an InteractiveChartSpec into delimited text (TSV for clipboard paste into
 * Excel/Origin/GraphPad Prism, or CSV for download).
 */
export function buildInteractiveChartTableText(
  spec: InteractiveChartSpec,
  delimiter: '\t' | ',' = '\t'
): string {
  const fmtCell = (v: string | number) => (delimiter === ',' ? csvQuote(v) : String(v));

  if (spec.kind === 'scatter') {
    const header = [spec.xLabel, spec.yLabel, 'Label', 'Detail'].map(fmtCell).join(delimiter);
    const rows = spec.points.map((p) =>
      [
        Number.isFinite(p.x) ? p.x.toFixed(spec.xDecimals ?? 4) : '',
        Number.isFinite(p.y) ? p.y.toFixed(spec.yDecimals ?? 4) : '',
        p.label,
        p.detail || '',
      ]
        .map(fmtCell)
        .join(delimiter)
    );
    return [header, ...rows].join('\n');
  }

  // Line chart: unify X grid across series (preserve exact sorted unique X values)
  const xDecimals = spec.xDecimals ?? 3;
  const yDecimals = spec.yDecimals ?? 4;
  const xSet = new Set<number>();
  const maps = spec.series.map((s) => {
    const m = new Map<string, number>();
    for (const pt of s.points) {
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
      const key = pt.x.toFixed(xDecimals);
      xSet.add(Number(key));
      m.set(key, pt.y);
    }
    return m;
  });

  const sortedX = Array.from(xSet).sort((a, b) => a - b);
  const header = [spec.xLabel, ...spec.series.map((s) => s.name)].map(fmtCell).join(delimiter);
  const rows = sortedX.map((xv) => {
    const key = xv.toFixed(xDecimals);
    const cols: Array<string | number> = [key];
    for (const m of maps) {
      const yv = m.get(key);
      cols.push(yv !== undefined ? yv.toFixed(yDecimals) : '');
    }
    return cols.map(fmtCell).join(delimiter);
  });

  return [header, ...rows].join('\n');
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback textarea copy below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function downloadInteractiveChartCsv(spec: InteractiveChartSpec, filenameStem: string): void {
  const csv = buildInteractiveChartTableText(spec, ',');
  triggerDownloadBlob(`${sanitizeFileStem(filenameStem)}_data.csv`, new Blob([csv], { type: 'text/csv;charset=utf-8' }));
}

// ---------------------------------------------------------------------------
// STANDALONE INTERACTIVE HTML CHART GENERATOR (ZERO EXTERNAL DEPENDENCIES)
// ---------------------------------------------------------------------------

function safeJsonForHtmlScript(obj: unknown): string {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

/**
 * Generates a self-contained, zero-dependency interactive HTML document for any
 * curve/scatter chart spec (live hover crosshair, click-to-pin points, legend trace toggle,
 * brush-to-zoom & reset, built-in PNG/SVG/CSV export) OR wraps a resolved SVG in an
 * interactive pan-and-zoom HTML viewer when no structured series spec is provided.
 */
export function buildInteractiveChartHtml(options: {
  spec?: InteractiveChartSpec | null;
  fallbackSvgMarkup?: string;
  title: string;
  subtitle?: string;
}): string {
  const titleSafe = escapeXml(options.title || 'Interactive Scientific Chart');
  const subSafe = options.subtitle ? escapeXml(options.subtitle) : '';

  if (!options.spec && options.fallbackSvgMarkup) {
    const encodedSvg = safeJsonForHtmlScript(options.fallbackSvgMarkup);
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${titleSafe}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Inter, system-ui, -apple-system, sans-serif; background: #f8fafc; color: #0f172a; }
  .shell { max-width: 1180px; margin: 20px auto; padding: 0 16px; }
  .card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden; box-shadow: 0 1px 3px rgba(15,23,42,0.06); }
  .hdr { padding: 12px 16px; border-bottom: 1px solid #e2e8f0; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
  .ttl { font-size: 14px; font-weight: 700; overflow-wrap: anywhere; word-break: break-word; line-height: 1.3; }
  .sub { font-size: 12px; color: #64748b; margin-top: 2px; overflow-wrap: anywhere; word-break: break-word; }
  .bar { display: flex; gap: 6px; flex-wrap: wrap; }
  button { height: 28px; padding: 0 10px; border-radius: 6px; border: 1px solid #cbd5e1; background: #fff; color: #0f172a; font-size: 12px; cursor: pointer; }
  button:hover { background: #f1f5f9; }
  .stage { position: relative; height: 74vh; min-height: 420px; overflow: hidden; cursor: grab; background: #ffffff; }
  .stage:active { cursor: grabbing; }
  .inner { transform-origin: 0 0; display: inline-block; padding: 16px; }
  .hint { padding: 8px 16px; border-top: 1px solid #f1f5f9; font-size: 11.5px; color: #64748b; display: flex; justify-content: space-between; }
</style>
</head>
<body>
<div class="shell">
  <div class="card">
    <div class="hdr">
      <div>
        <div class="ttl">${titleSafe}</div>
        ${subSafe ? `<div class="sub">${subSafe}</div>` : ''}
      </div>
      <div class="bar">
        <button id="zi">Zoom +</button>
        <button id="zo">Zoom −</button>
        <button id="zr">Reset View</button>
        <button id="dlSvg">Download SVG</button>
      </div>
    </div>
    <div class="stage" id="stage"><div class="inner" id="inner"></div></div>
    <div class="hint"><span>Scroll to zoom · Drag to pan</span><span id="zlbl">100%</span></div>
  </div>
</div>
<script>
const SVG_MARKUP = ${encodedSvg};
const inner = document.getElementById('inner');
const stage = document.getElementById('stage');
const zlbl = document.getElementById('zlbl');
inner.innerHTML = SVG_MARKUP;
let scale = 1, tx = 0, ty = 0, dragging = false, sx = 0, sy = 0;
function apply() {
  inner.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
  zlbl.textContent = Math.round(scale * 100) + '%';
}
stage.addEventListener('wheel', (e) => {
  e.preventDefault();
  const f = e.deltaY < 0 ? 1.12 : 0.89;
  scale = Math.max(0.35, Math.min(8, scale * f));
  apply();
}, { passive: false });
stage.addEventListener('mousedown', (e) => { dragging = true; sx = e.clientX - tx; sy = e.clientY - ty; });
window.addEventListener('mousemove', (e) => { if (!dragging) return; tx = e.clientX - sx; ty = e.clientY - sy; apply(); });
window.addEventListener('mouseup', () => { dragging = false; });
document.getElementById('zi').onclick = () => { scale = Math.min(8, scale * 1.25); apply(); };
document.getElementById('zo').onclick = () => { scale = Math.max(0.35, scale * 0.8); apply(); };
document.getElementById('zr').onclick = () => { scale = 1; tx = 0; ty = 0; apply(); };
document.getElementById('dlSvg').onclick = () => {
  const b = new Blob([SVG_MARKUP], { type: 'image/svg+xml;charset=utf-8' });
  const u = URL.createObjectURL(b); const a = document.createElement('a');
  a.href = u; a.download = '${sanitizeFileStem(options.title)}.svg'; a.click();
  setTimeout(() => URL.revokeObjectURL(u), 1000);
};
</script>
</body>
</html>`;
  }

  const spec = options.spec!;
  const specJson = safeJsonForHtmlScript(spec);
  const csvJson = safeJsonForHtmlScript(buildInteractiveChartTableText(spec, ','));

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${titleSafe}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Inter, system-ui, -apple-system, sans-serif; background: #f8fafc; color: #0f172a; }
  .shell { max-width: 1080px; margin: 22px auto; padding: 0 16px; }
  .card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; box-shadow: 0 1px 3px rgba(15,23,42,0.06); }
  .top { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 10px; margin-bottom: 12px; }
  .ttl { font-size: 15px; font-weight: 700; overflow-wrap: anywhere; word-break: break-word; line-height: 1.3; }
  .sub { font-size: 12px; color: #64748b; margin-top: 2px; overflow-wrap: anywhere; word-break: break-word; }
  .tools { display: flex; flex-wrap: wrap; gap: 6px; }
  button { height: 28px; padding: 0 10px; border-radius: 6px; border: 1px solid #cbd5e1; background: #fff; color: #0f172a; font-size: 12px; cursor: pointer; }
  button:hover { background: #f1f5f9; }
  .legend { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 10px; font-size: 12px; }
  .leg-item { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; padding: 3px 7px; border-radius: 5px; border: 1px solid #e2e8f0; user-select: none; }
  .leg-item.off { opacity: 0.4; text-decoration: line-through; }
  .swatch { width: 12px; height: 3px; border-radius: 2px; display: inline-block; }
  .plot-wrap { position: relative; }
  svg { width: 100%; height: auto; display: block; user-select: none; }
  .hud { margin-top: 10px; padding: 8px 10px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #334155; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; }
  .pins { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 8px; font-family: ui-monospace, monospace; font-size: 11.5px; }
  .pin { padding: 3px 8px; border: 1px solid #cbd5e1; border-radius: 5px; background: #fff; display: inline-flex; align-items: center; gap: 6px; }
</style>
</head>
<body>
<div class="shell">
  <div class="card">
    <div class="top">
      <div>
        <div class="ttl">${titleSafe}</div>
        ${subSafe ? `<div class="sub">${subSafe}</div>` : ''}
      </div>
      <div class="tools">
        <button id="btnReset">Reset Zoom</button>
        <button id="btnClearPins">Clear Pins</button>
        <button id="btnPng">Download PNG</button>
        <button id="btnSvg">Download SVG</button>
        <button id="btnCsv">Download CSV</button>
      </div>
    </div>
    <div class="legend" id="legend"></div>
    <div class="plot-wrap">
      <svg id="chart" viewBox="0 0 920 440"></svg>
    </div>
    <div class="hud" id="hud"><span>Hover over curve for live readout · Drag horizontally to zoom · Click to pin a value</span><span></span></div>
    <div class="pins" id="pins"></div>
  </div>
</div>
<script>
const SPEC = ${specJson};
const CSV_DATA = ${csvJson};
const svg = document.getElementById('chart');
const hud = document.getElementById('hud');
const legendEl = document.getElementById('legend');
const pinsEl = document.getElementById('pins');
const W = 920, H = 440, PL = 64, PR = 24, PT = 22, PB = 48;
const PW = W - PL - PR, PH = H - PT - PB;
const hidden = new Set();
let pins = [];
let zoomX = null;
let dragStart = null, dragCur = null;

function el(tag, attrs, text) {
  const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, String(v));
  if (text !== undefined) n.textContent = text;
  return n;
}

function getBounds() {
  let xs = [], ys = [];
  if (SPEC.kind === 'line') {
    SPEC.series.forEach((s, i) => {
      if (hidden.has(i)) return;
      s.points.forEach((p) => { if (Number.isFinite(p.x) && Number.isFinite(p.y)) { xs.push(p.x); ys.push(p.y); } });
    });
  } else {
    SPEC.points.forEach((p) => { if (Number.isFinite(p.x) && Number.isFinite(p.y)) { xs.push(p.x); ys.push(p.y); } });
  }
  let xMin = zoomX ? zoomX[0] : (SPEC.xMin !== undefined ? SPEC.xMin : (xs.length ? Math.min(...xs) : 0));
  let xMax = zoomX ? zoomX[1] : (SPEC.xMax !== undefined ? SPEC.xMax : (xs.length ? Math.max(...xs) : 1));
  if (xMax <= xMin) { xMin -= 1; xMax += 1; }
  let yMin = SPEC.yMin !== undefined ? SPEC.yMin : (ys.length ? Math.min(...ys) : 0);
  let yMax = SPEC.yMax !== undefined ? SPEC.yMax : (ys.length ? Math.max(...ys) : 1);
  if (SPEC.yMin === undefined && SPEC.yMax === undefined) {
    const pad = (yMax - yMin) * 0.08 || 0.1;
    yMin -= pad; yMax += pad;
  }
  if (yMax <= yMin) { yMin -= 1; yMax += 1; }
  return { xMin, xMax, yMin, yMax };
}

function renderLegend() {
  legendEl.innerHTML = '';
  if (SPEC.kind !== 'line') return;
  SPEC.series.forEach((s, idx) => {
    const item = document.createElement('div');
    item.className = 'leg-item' + (hidden.has(idx) ? ' off' : '');
    item.innerHTML = '<span class="swatch" style="background:' + s.color + '"></span><span>' + s.name + '</span>';
    item.onclick = () => { if (hidden.has(idx)) hidden.delete(idx); else hidden.add(idx); renderLegend(); render(); };
    legendEl.appendChild(item);
  });
}

function renderPins() {
  pinsEl.innerHTML = '';
  pins.forEach((p, i) => {
    const d = document.createElement('span');
    d.className = 'pin';
    d.innerHTML = '<span>' + p.text + '</span><a href="#" style="color:#64748b;text-decoration:none;">×</a>';
    d.querySelector('a').onclick = (e) => { e.preventDefault(); pins.splice(i, 1); renderPins(); render(); };
    pinsEl.appendChild(d);
  });
}

function render(hoverX, hoverPt) {
  svg.innerHTML = '';
  const { xMin, xMax, yMin, yMax } = getBounds();
  const px = (x) => PL + ((x - xMin) / (xMax - xMin)) * PW;
  const py = (y) => PT + (1 - (y - yMin) / (yMax - yMin)) * PH;
  const xDec = SPEC.xDecimals ?? 2;
  const yDec = SPEC.yDecimals ?? 3;

  svg.appendChild(el('rect', { x: 0, y: 0, width: W, height: H, fill: '#ffffff' }));
  svg.appendChild(el('rect', { x: PL, y: PT, width: PW, height: PH, fill: '#fcfcfd', stroke: '#e2e8f0' }));

  // Grid & ticks
  for (let i = 0; i <= 5; i++) {
    const t = i / 5;
    const xv = xMin + t * (xMax - xMin);
    const yv = yMin + t * (yMax - yMin);
    svg.appendChild(el('line', { x1: px(xv), y1: PT, x2: px(xv), y2: PT + PH, stroke: '#eef2f6' }));
    svg.appendChild(el('line', { x1: PL, y1: py(yv), x2: PL + PW, y2: py(yv), stroke: '#eef2f6' }));
    svg.appendChild(el('text', { x: px(xv), y: PT + PH + 16, 'text-anchor': 'middle', 'font-size': 11, fill: '#64748b', 'font-family': 'ui-monospace,monospace' }, xv.toFixed(xDec)));
    svg.appendChild(el('text', { x: PL - 8, y: py(yv) + 4, 'text-anchor': 'end', 'font-size': 11, fill: '#64748b', 'font-family': 'ui-monospace,monospace' }, yv.toFixed(yDec)));
  }

  // Reference hLines / vLines
  (SPEC.hLines || []).forEach((hl) => {
    if (hl.value < yMin || hl.value > yMax) return;
    const yy = py(hl.value);
    svg.appendChild(el('line', { x1: PL, y1: yy, x2: PL + PW, y2: yy, stroke: hl.color || '#64748b', 'stroke-width': 1.2, 'stroke-dasharray': hl.dashed ? '5 4' : '' }));
    if (hl.label) svg.appendChild(el('text', { x: PL + PW - 4, y: yy - 4, 'text-anchor': 'end', 'font-size': 10.5, fill: hl.color || '#64748b' }, hl.label));
  });
  (SPEC.vLines || []).forEach((vl) => {
    if (vl.value < xMin || vl.value > xMax) return;
    const xx = px(vl.value);
    svg.appendChild(el('line', { x1: xx, y1: PT, x2: xx, y2: PT + PH, stroke: vl.color || '#64748b', 'stroke-width': 1.2, 'stroke-dasharray': vl.dashed ? '5 4' : '' }));
    if (vl.label) svg.appendChild(el('text', { x: xx + 4, y: PT + 13, 'font-size': 10.5, fill: vl.color || '#64748b' }, vl.label));
  });

  // Clip path for plotted curves
  const defs = el('defs');
  const clip = el('clipPath', { id: 'pclip' });
  clip.appendChild(el('rect', { x: PL, y: PT, width: PW, height: PH }));
  defs.appendChild(clip);
  svg.appendChild(defs);
  const gPlot = el('g', { 'clip-path': 'url(#pclip)' });

  if (SPEC.kind === 'line') {
    SPEC.series.forEach((s, idx) => {
      if (hidden.has(idx) || !s.points.length) return;
      const d = s.points.map((p, k) => (k === 0 ? 'M' : 'L') + px(p.x).toFixed(2) + ',' + py(p.y).toFixed(2)).join(' ');
      if (s.fillOpacity) {
        const areaD = d + ' L' + px(s.points[s.points.length - 1].x).toFixed(2) + ',' + py(Math.max(yMin, 0)).toFixed(2) + ' L' + px(s.points[0].x).toFixed(2) + ',' + py(Math.max(yMin, 0)).toFixed(2) + ' Z';
        gPlot.appendChild(el('path', { d: areaD, fill: s.color, 'fill-opacity': s.fillOpacity }));
      }
      gPlot.appendChild(el('path', { d, fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-dasharray': s.dashed ? '6 4' : '' }));
    });
  } else {
    if (SPEC.diagonal && SPEC.tolBand) {
      const t = SPEC.tolBand;
      const pts = [
        [xMin, Math.min(yMax, xMin + t)], [Math.min(xMax, yMax - t), yMax], [xMax, yMax],
        [xMax, Math.max(yMin, xMax - t)], [Math.max(xMin, yMin + t), yMin], [xMin, yMin]
      ].map((q) => px(q[0]).toFixed(1) + ',' + py(q[1]).toFixed(1)).join(' ');
      gPlot.appendChild(el('polygon', { points: pts, fill: 'rgba(22,163,74,0.1)' }));
    }
    if (SPEC.diagonal) {
      gPlot.appendChild(el('line', { x1: px(xMin), y1: py(xMin), x2: px(xMax), y2: py(xMax), stroke: '#94a3b8', 'stroke-width': 1.2, 'stroke-dasharray': '5 4' }));
    }
    if (SPEC.trendLine && SPEC.trendLine.length >= 2) {
      const td = SPEC.trendLine.map((p, k) => (k === 0 ? 'M' : 'L') + px(p.x).toFixed(1) + ',' + py(p.y).toFixed(1)).join(' ');
      gPlot.appendChild(el('path', { d: td, fill: 'none', stroke: '#2563eb', 'stroke-width': 2 }));
    }
    SPEC.points.forEach((p) => {
      const isHov = hoverPt === p;
      gPlot.appendChild(el('circle', { cx: px(p.x), cy: py(p.y), r: isHov ? 6 : 4, fill: p.color, 'fill-opacity': isHov ? 1 : 0.82, stroke: isHov ? '#0f172a' : '#fff', 'stroke-width': isHov ? 1.8 : 0.9 }));
    });
  }

  // Pinned markers
  pins.forEach((pin) => {
    if (pin.x >= xMin && pin.x <= xMax) {
      gPlot.appendChild(el('line', { x1: px(pin.x), y1: PT, x2: px(pin.x), y2: PT + PH, stroke: '#0f172a', 'stroke-width': 1, 'stroke-dasharray': '3 3' }));
      if (pin.y !== undefined) gPlot.appendChild(el('circle', { cx: px(pin.x), cy: py(pin.y), r: 4.5, fill: '#0f172a' }));
    }
  });

  // Brush zoom rect
  if (dragStart !== null && dragCur !== null && Math.abs(dragCur - dragStart) > 4) {
    const bx = Math.min(dragStart, dragCur), bw = Math.abs(dragCur - dragStart);
    gPlot.appendChild(el('rect', { x: bx, y: PT, width: bw, height: PH, fill: 'rgba(37,99,235,0.14)', stroke: '#2563eb', 'stroke-width': 1 }));
  }

  // Hover crosshair
  if (hoverX !== undefined && hoverX >= xMin && hoverX <= xMax) {
    gPlot.appendChild(el('line', { x1: px(hoverX), y1: PT, x2: px(hoverX), y2: PT + PH, stroke: '#475569', 'stroke-width': 1, 'stroke-dasharray': '3 3' }));
  }

  svg.appendChild(gPlot);
  svg.appendChild(el('text', { x: PL + PW / 2, y: H - 10, 'text-anchor': 'middle', 'font-size': 12, fill: '#334155', 'font-weight': 600 }, SPEC.xLabel));
  svg.appendChild(el('text', { x: 18, y: PT + PH / 2, 'text-anchor': 'middle', 'font-size': 12, fill: '#334155', 'font-weight': 600, transform: 'rotate(-90 18 ' + (PT + PH / 2) + ')' }, SPEC.yLabel));
}

function svgXFromEvent(e) {
  const r = svg.getBoundingClientRect();
  return ((e.clientX - r.left) / r.width) * W;
}
function svgYFromEvent(e) {
  const r = svg.getBoundingClientRect();
  return ((e.clientY - r.top) / r.height) * H;
}

function nearestAtX(xVal) {
  const xDec = SPEC.xDecimals ?? 2;
  const yDec = SPEC.yDecimals ?? 3;
  const parts = [SPEC.xLabel + ': ' + xVal.toFixed(xDec) + (SPEC.xUnit ? ' ' + SPEC.xUnit : '')];
  let firstY;
  SPEC.series.forEach((s, idx) => {
    if (hidden.has(idx) || !s.points.length) return;
    let best = s.points[0], bd = Infinity;
    for (const p of s.points) { const d = Math.abs(p.x - xVal); if (d < bd) { bd = d; best = p; } }
    if (firstY === undefined) firstY = best.y;
    parts.push(s.name + ': ' + best.y.toFixed(yDec) + (SPEC.yUnit ? ' ' + SPEC.yUnit : ''));
  });
  return { text: parts.join('  ·  '), y: firstY };
}

svg.addEventListener('mousemove', (e) => {
  const sx = svgXFromEvent(e), sy = svgYFromEvent(e);
  if (dragStart !== null) { dragCur = Math.max(PL, Math.min(PL + PW, sx)); render(); return; }
  if (sx < PL || sx > PL + PW || sy < PT || sy > PT + PH) return;
  const { xMin, xMax, yMin, yMax } = getBounds();
  const xVal = xMin + ((sx - PL) / PW) * (xMax - xMin);
  if (SPEC.kind === 'line') {
    const info = nearestAtX(xVal);
    hud.firstElementChild.textContent = info.text;
    render(xVal);
  } else {
    const px = (x) => PL + ((x - xMin) / (xMax - xMin)) * PW;
    const py = (y) => PT + (1 - (y - yMin) / (yMax - yMin)) * PH;
    let best = null, bd = 24;
    for (const p of SPEC.points) {
      const dist = Math.hypot(px(p.x) - sx, py(p.y) - sy);
      if (dist < bd) { bd = dist; best = p; }
    }
    hud.firstElementChild.textContent = best
      ? best.label + ' · ' + SPEC.xLabel + '=' + best.x.toFixed(SPEC.xDecimals ?? 3) + ' · ' + SPEC.yLabel + '=' + best.y.toFixed(SPEC.yDecimals ?? 3) + (best.detail ? ' · ' + best.detail : '')
      : 'Hover near a point for exact coordinates · Drag horizontally to zoom';
    render(undefined, best);
  }
});

svg.addEventListener('mousedown', (e) => {
  const sx = svgXFromEvent(e);
  if (sx >= PL && sx <= PL + PW) { dragStart = sx; dragCur = sx; }
});
window.addEventListener('mouseup', (e) => {
  if (dragStart === null) return;
  const { xMin, xMax } = getBounds();
  const dx = Math.abs((dragCur ?? dragStart) - dragStart);
  if (dx > 10) {
    const a = Math.min(dragStart, dragCur), b = Math.max(dragStart, dragCur);
    zoomX = [xMin + ((a - PL) / PW) * (xMax - xMin), xMin + ((b - PL) / PW) * (xMax - xMin)];
  } else {
    const xVal = xMin + ((dragStart - PL) / PW) * (xMax - xMin);
    if (SPEC.kind === 'line') {
      const info = nearestAtX(xVal);
      pins.push({ x: xVal, y: info.y, text: info.text });
      renderPins();
    }
  }
  dragStart = null; dragCur = null;
  render();
});

document.getElementById('btnReset').onclick = () => { zoomX = null; render(); };
document.getElementById('btnClearPins').onclick = () => { pins = []; renderPins(); render(); };
document.getElementById('btnSvg').onclick = () => {
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\\n' + svg.outerHTML.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ');
  const u = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml;charset=utf-8' }));
  const a = document.createElement('a'); a.href = u; a.download = '${sanitizeFileStem(options.title)}.svg'; a.click();
  setTimeout(() => URL.revokeObjectURL(u), 1000);
};
document.getElementById('btnPng').onclick = () => {
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\\n' + svg.outerHTML.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="440" ');
  const u = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml;charset=utf-8' }));
  const img = new Image();
  img.onload = () => {
    const c = document.createElement('canvas'); c.width = 920 * 2; c.height = 440 * 2;
    const ctx = c.getContext('2d'); ctx.scale(2, 2); ctx.drawImage(img, 0, 0);
    c.toBlob((b) => { const pu = URL.createObjectURL(b); const a = document.createElement('a'); a.href = pu; a.download = '${sanitizeFileStem(options.title)}.png'; a.click(); setTimeout(() => URL.revokeObjectURL(pu), 1000); });
    URL.revokeObjectURL(u);
  };
  img.src = u;
};
document.getElementById('btnCsv').onclick = () => {
  const u = URL.createObjectURL(new Blob([CSV_DATA], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a'); a.href = u; a.download = '${sanitizeFileStem(options.title)}_data.csv'; a.click();
  setTimeout(() => URL.revokeObjectURL(u), 1000);
};

renderLegend();
render();
</script>
</body>
</html>`;
}

export function downloadInteractiveChartHtml(options: {
  svgEl?: SVGSVGElement | null;
  spec?: InteractiveChartSpec | null;
  filenameStem: string;
  title: string;
  subtitle?: string;
}): void {
  const fallbackSvgMarkup =
    !options.spec && options.svgEl
      ? serializeResolvedSvg(options.svgEl, {
          title: options.title,
          subtitle: options.subtitle,
        }).svgMarkup
      : undefined;

  const html = buildInteractiveChartHtml({
    spec: options.spec,
    fallbackSvgMarkup,
    title: options.title,
    subtitle: options.subtitle,
  });

  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  triggerDownloadBlob(`${sanitizeFileStem(options.filenameStem)}_interactive.html`, blob);
}

export async function copyInteractiveChartHtml(options: {
  svgEl?: SVGSVGElement | null;
  spec?: InteractiveChartSpec | null;
  title: string;
  subtitle?: string;
}): Promise<boolean> {
  const fallbackSvgMarkup =
    !options.spec && options.svgEl
      ? serializeResolvedSvg(options.svgEl, {
          title: options.title,
          subtitle: options.subtitle,
        }).svgMarkup
      : undefined;

  const html = buildInteractiveChartHtml({
    spec: options.spec,
    fallbackSvgMarkup,
    title: options.title,
    subtitle: options.subtitle,
  });

  return copyTextToClipboard(html);
}
