/**
 * Presentation figures for a plate-vs-plate reproducibility comparison:
 *  - a whole-plate overview (6 × 9 tiles, each a mini overlay of both plates' lane traces),
 *  - a single-well slide figure (large overlay, peak Rf labels, match badge),
 *  - a standalone interactive HTML page combining both (click a tile to see the well).
 *
 * Everything is built as plain SVG / HTML strings so it can be downloaded as PNG, SVG or HTML
 * and dropped into slides. The curves use the same honest settings as the scores: measured
 * lane traces (smoothed for display only) with Plate B lined up as the report states.
 */
import {
  lineUpRfForLane,
  measuredLaneTrace,
  synthesizeDensitogram,
  type PlateAnalysisResult,
  type PlateReproducibilityReport,
  type TlcChannelViewMode,
  type WellReproducibilityCell,
} from './tlcAnalysisPipeline';

export interface FigureCurve {
  x: number[];
  y: number[];
}

export interface FigureWell {
  well: string;
  containerId: number;
  rowIdx: number;
  colIdx: number;
  matchPct: number;
  /** Match without line-up (traces only). */
  rawMatchPct: number | null;
  a: FigureCurve | null;
  /** Plate B as photographed. */
  bRaw: FigureCurve | null;
  /** Plate B lined up to Plate A. */
  b: FigureCurve | null;
  measured: boolean;
}

export interface ReproFigureData {
  nameA: string;
  nameB: string;
  basis: 'traces' | 'spots';
  matchPct: number;
  rawMatchPct: number | null;
  lineUpNote: string;
  wells: FigureWell[];
  rows: number;
  cols: number;
}

export const FIG_COLOR_A = '#2563eb';
export const FIG_COLOR_B = '#ea580c';
const FONT = "Inter, 'Segoe UI', Helvetica, Arial, sans-serif";

/** Short plate name for figures: drops "(Set 1)" and the "_tlc_analysis_plate_…" tail. */
export function shortPlateName(label: string): string {
  const s = label
    .replace(/\s*\(Set \d+\)\s*$/i, '')
    .replace(/_tlc_analysis.*$/i, '')
    .replace(/\.(csv|json)$/i, '')
    .trim();
  return s || label;
}

export function matchColor(pct: number): string {
  if (pct >= 90) return '#16a34a';
  if (pct >= 80) return '#0d9488';
  if (pct >= 68) return '#d97706';
  return '#dc2626';
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function laneCurve(
  an: PlateAnalysisResult,
  containerId: number,
  channelMode: TlcChannelViewMode
): { curve: FigureCurve; measured: boolean; laneId: number } | null {
  const lane = an.byContainerId[containerId];
  if (!lane) return null;
  const m = measuredLaneTrace(lane.lane, channelMode);
  if (m) return { curve: { x: m.rfGrid, y: m.values }, measured: true, laneId: lane.lane.laneId };
  if (!lane.spots.length) return null;
  const syn = synthesizeDensitogram(lane.spots, 201);
  const peak = Math.max(...syn.total, 1e-9);
  return { curve: { x: syn.rfGrid, y: syn.total.map((v) => v / peak) }, measured: false, laneId: lane.lane.laneId };
}

export function buildReproFigureData(options: {
  report: PlateReproducibilityReport;
  analysisA: PlateAnalysisResult;
  analysisB: PlateAnalysisResult;
  channelMode: TlcChannelViewMode;
  nameA?: string;
  nameB?: string;
}): ReproFigureData {
  const { report, analysisA, analysisB, channelMode } = options;
  const linedUp = report.alignment.some((a) => a.applied);
  const wells: FigureWell[] = report.wells
    .filter((w: WellReproducibilityCell) => w.status !== 'missing')
    .map((w) => {
      const a = laneCurve(analysisA, w.containerId, channelMode);
      const b = laneCurve(analysisB, w.containerId, channelMode);
      const bLined =
        b && linedUp ? { x: b.curve.x.map((rf) => lineUpRfForLane(report, b.laneId, rf)), y: b.curve.y } : b?.curve ?? null;
      return {
        well: w.well,
        containerId: w.containerId,
        rowIdx: w.rowIdx,
        colIdx: w.colIdx,
        matchPct: w.matchPct,
        rawMatchPct: w.traceSimilarityPct,
        a: a?.curve ?? null,
        bRaw: b?.curve ?? null,
        b: bLined,
        measured: !!a?.measured && !!b?.measured,
      };
    });
  const rows = Math.max(1, ...report.wells.map((w) => w.rowIdx + 1));
  const cols = Math.max(1, ...report.wells.map((w) => w.colIdx + 1));
  return {
    nameA: options.nameA?.trim() || shortPlateName(report.labelA),
    nameB: options.nameB?.trim() || shortPlateName(report.labelB),
    basis: report.matchBasis,
    matchPct: report.matchPct,
    rawMatchPct: report.matchBasis === 'traces' ? report.meanTraceSimPct : null,
    lineUpNote: linedUp ? report.alignmentSummary : '',
    wells,
    rows,
    cols,
  };
}

// ── Drawing helpers ─────────────────────────────────────────────────────────

/** Path for a curve inside a box (x in Rf 0..1, y 0..yMax), clipped to the box. */
function curvePaths(
  c: FigureCurve,
  box: { x: number; y: number; w: number; h: number },
  yMax: number
): { line: string; area: string } {
  const P: [number, number][] = [];
  for (let i = 0; i < c.x.length; i += 1) {
    const rf = c.x[i];
    if (!Number.isFinite(rf) || rf < -0.02 || rf > 1.02) continue;
    const px = box.x + Math.min(1, Math.max(0, rf)) * box.w;
    const py = box.y + box.h - (Math.min(yMax, Math.max(0, c.y[i])) / yMax) * box.h;
    P.push([px, py]);
  }
  if (P.length < 2) return { line: '', area: '' };
  // Smooth spline through the points (Catmull-Rom as cubic Béziers), kept inside the box.
  const top = box.y;
  const bottom = box.y + box.h;
  const cy = (v: number) => Math.min(bottom, Math.max(top, v));
  const f = (v: number) => v.toFixed(1);
  let line = `M${f(P[0][0])},${f(P[0][1])}`;
  for (let i = 0; i < P.length - 1; i += 1) {
    const p0 = P[Math.max(0, i - 1)];
    const p1 = P[i];
    const p2 = P[i + 1];
    const p3 = P[Math.min(P.length - 1, i + 2)];
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = cy(p1[1] + (p2[1] - p0[1]) / 6);
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = cy(p2[1] - (p3[1] - p1[1]) / 6);
    line += `C${f(c1x)},${f(c1y)} ${f(c2x)},${f(c2y)} ${f(p2[0])},${f(p2[1])}`;
  }
  const base = f(bottom);
  return { line, area: `${line}L${f(P[P.length - 1][0])},${base}L${f(P[0][0])},${base}Z` };
}

function curveMarkup(c: FigureCurve | null, color: string, box: { x: number; y: number; w: number; h: number }, yMax: number, lineW: number, fillOp: number): string {
  if (!c) return '';
  const { line, area } = curvePaths(c, box, yMax);
  if (!line) return '';
  return (
    `<path d="${area}" fill="${color}" fill-opacity="${fillOp}" stroke="none"/>` +
    `<path d="${line}" fill="none" stroke="${color}" stroke-width="${lineW}" stroke-linejoin="round" stroke-linecap="round"/>`
  );
}

/** Peaks worth labelling: local maxima (±4 samples) at least 15% of full height, Rf 0.03–0.97. */
export function figurePeaks(c: FigureCurve | null, minHeight = 0.15): { rf: number; y: number }[] {
  if (!c) return [];
  const out: { rf: number; y: number }[] = [];
  const n = c.y.length;
  const win = Math.max(2, Math.round(n / 50));
  for (let i = 1; i < n - 1; i += 1) {
    const y = c.y[i];
    if (y < minHeight || c.x[i] < 0.03 || c.x[i] > 0.97) continue;
    let isMax = true;
    let leftMin = y;
    let rightMin = y;
    for (let j = Math.max(0, i - win); j <= Math.min(n - 1, i + win); j += 1) {
      if (c.y[j] > y || (c.y[j] === y && j < i)) isMax = false;
    }
    if (!isMax) continue;
    for (let j = i - 1; j >= Math.max(0, i - win * 3); j -= 1) leftMin = Math.min(leftMin, c.y[j]);
    for (let j = i + 1; j <= Math.min(n - 1, i + win * 3); j += 1) rightMin = Math.min(rightMin, c.y[j]);
    if (y - Math.max(leftMin, rightMin) < 0.08) continue;
    out.push({ rf: c.x[i], y });
  }
  return out;
}

// ── Whole-plate overview ────────────────────────────────────────────────────

export function plateOverviewSvg(data: ReproFigureData, opts: { linedUp?: boolean; interactive?: boolean } = {}): {
  svg: string;
  width: number;
  height: number;
} {
  const linedUp = opts.linedUp !== false;
  const tileW = 150;
  const tileH = 112;
  const gap = 8;
  const left = 46;
  const top = 116;
  const width = left + data.cols * (tileW + gap) - gap + 28;
  const gridH = data.rows * (tileH + gap) - gap;
  const height = top + 26 + gridH + 118;
  const rowLetter = (r: number) => String.fromCharCode(65 + r);
  const parts: string[] = [];
  const basisWord = data.basis === 'traces' ? 'Lane-trace match' : 'Match';
  const strong = data.wells.filter((w) => w.matchPct >= 85).length;

  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`);
  parts.push(
    `<text x="${left - 18}" y="40" font-size="26" font-weight="700" fill="#111827">Plate reproducibility: ${esc(data.nameA)} vs ${esc(data.nameB)}</text>`
  );
  const head =
    `${basisWord} ${data.matchPct.toFixed(1)}%` +
    (linedUp && data.lineUpNote && data.rawMatchPct != null ? ` after line-up (${data.rawMatchPct.toFixed(1)}% as photographed)` : '') +
    ` · ${strong} of ${data.wells.length} wells ≥ 85%`;
  parts.push(`<text x="${left - 18}" y="70" font-size="16" fill="#374151">${esc(head)}</text>`);
  // Legend
  const ly = 96;
  parts.push(
    `<line x1="${left - 18}" y1="${ly}" x2="${left + 10}" y2="${ly}" stroke="${FIG_COLOR_A}" stroke-width="3"/>` +
      `<text x="${left + 16}" y="${ly + 5}" font-size="14" fill="#111827">${esc(data.nameA)}</text>`
  );
  const lx2 = left + 32 + Math.min(300, data.nameA.length * 8.2);
  parts.push(
    `<line x1="${lx2}" y1="${ly}" x2="${lx2 + 28}" y2="${ly}" stroke="${FIG_COLOR_B}" stroke-width="3"/>` +
      `<text x="${lx2 + 34}" y="${ly + 5}" font-size="14" fill="#111827">${esc(data.nameB)}${linedUp && data.lineUpNote ? ' (lined up)' : ''}</text>`
  );

  // Column numbers / row letters
  for (let c = 0; c < data.cols; c += 1) {
    parts.push(
      `<text x="${left + c * (tileW + gap) + tileW / 2}" y="${top + 16}" font-size="14" font-weight="600" fill="#6b7280" text-anchor="middle">${c + 1}</text>`
    );
  }
  for (let r = 0; r < data.rows; r += 1) {
    parts.push(
      `<text x="${left - 14}" y="${top + 26 + r * (tileH + gap) + tileH / 2 + 5}" font-size="15" font-weight="600" fill="#6b7280" text-anchor="middle">${rowLetter(r)}</text>`
    );
  }

  for (const w of data.wells) {
    const x = left + w.colIdx * (tileW + gap);
    const y = top + 26 + w.rowIdx * (tileH + gap);
    const col = matchColor(w.matchPct);
    const box = { x: x + 6, y: y + 24, w: tileW - 12, h: tileH - 30 };
    const b = linedUp ? w.b : w.bRaw;
    parts.push(
      `<g${opts.interactive ? ` class="tile" data-cid="${w.containerId}" style="cursor:pointer"` : ''}>` +
        `<rect x="${x}" y="${y}" width="${tileW}" height="${tileH}" rx="8" fill="${col}" fill-opacity="0.06" stroke="${col}" stroke-width="2"/>` +
        `<text x="${x + 8}" y="${y + 17}" font-size="13" font-weight="700" fill="#374151">${esc(w.well)}</text>` +
        `<text x="${x + tileW - 8}" y="${y + 18}" font-size="15" font-weight="800" fill="${col}" text-anchor="end">${Math.round(linedUp || w.rawMatchPct == null ? w.matchPct : w.rawMatchPct)}%</text>` +
        `<line x1="${box.x}" y1="${box.y + box.h}" x2="${box.x + box.w}" y2="${box.y + box.h}" stroke="#d1d5db" stroke-width="1"/>` +
        curveMarkup(w.a, FIG_COLOR_A, box, 1.1, 1.6, 0.16) +
        curveMarkup(b, FIG_COLOR_B, box, 1.1, 1.6, 0.16) +
        `</g>`
    );
  }

  // Colour key + footnotes
  const fy = top + 26 + gridH + 30;
  const keys: [string, string][] = [
    ['≥ 90%', matchColor(95)],
    ['80–90%', matchColor(85)],
    ['68–80%', matchColor(70)],
    ['< 68%', matchColor(50)],
  ];
  let kx = left - 18;
  parts.push(`<text x="${kx}" y="${fy}" font-size="13" fill="#374151" font-weight="600">Tile border = match:</text>`);
  kx += 140;
  for (const [label, colr] of keys) {
    parts.push(
      `<rect x="${kx}" y="${fy - 12}" width="16" height="16" rx="3" fill="${colr}" fill-opacity="0.12" stroke="${colr}" stroke-width="2"/>` +
        `<text x="${kx + 22}" y="${fy + 1}" font-size="13" fill="#374151">${esc(label)}</text>`
    );
    kx += 96;
  }
  const notes = [
    `Each tile: Rf 0 (origin) → 1 (front) left to right; ${
      data.basis === 'traces'
        ? 'curves are the measured lane traces from the photos (smoothed, background removed, for display).'
        : 'curves are drawn from the picked spot lists.'
    }`,
    linedUp && data.lineUpNote
      ? `Plate B lined up to Plate A: ${data.lineUpNote}.`
      : data.lineUpNote
        ? 'Plate B shown as photographed (no line-up).'
        : '',
  ].filter(Boolean);
  notes.forEach((t, i) =>
    parts.push(`<text x="${left - 18}" y="${fy + 28 + i * 20}" font-size="12.5" fill="#6b7280">${esc(t)}</text>`)
  );

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${FONT}">` +
    parts.join('') +
    `</svg>`;
  return { svg, width, height };
}

// ── Single-well slide figure ────────────────────────────────────────────────

export const WELL_FIG_PLOT = { x: 80, y: 120, w: 840, h: 340 };

export function wellFigureSvg(
  data: ReproFigureData,
  containerId: number,
  opts: { linedUp?: boolean } = {}
): { svg: string; width: number; height: number } | null {
  const w = data.wells.find((x) => x.containerId === containerId);
  if (!w) return null;
  const linedUp = opts.linedUp !== false;
  const width = 1000;
  const height = 580;
  const P = WELL_FIG_PLOT;
  const yMax = 1.15;
  const b = linedUp ? w.b : w.bRaw;
  const pct = linedUp || w.rawMatchPct == null ? w.matchPct : w.rawMatchPct;
  const col = matchColor(pct);
  const parts: string[] = [];
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`);
  parts.push(`<text x="${P.x - 50}" y="46" font-size="28" font-weight="700" fill="#111827">Well ${esc(w.well)}</text>`);
  parts.push(
    `<text x="${P.x - 50}" y="76" font-size="16" fill="#374151">${esc(data.nameA)} vs ${esc(data.nameB)}${linedUp && data.lineUpNote ? ' (lined up)' : ''}</text>`
  );
  // Match badge
  const label = `${data.basis === 'traces' ? 'Trace match' : 'Match'} ${pct.toFixed(0)}%`;
  const bw = 34 + label.length * 11.5;
  parts.push(
    `<rect x="${width - 40 - bw}" y="22" width="${bw}" height="46" rx="23" fill="${col}" fill-opacity="0.1" stroke="${col}" stroke-width="2.5"/>` +
      `<text x="${width - 40 - bw / 2}" y="53" font-size="21" font-weight="800" fill="${col}" text-anchor="middle">${label}</text>`
  );
  // Axes + grid
  for (let i = 0; i <= 10; i += 1) {
    const gx = P.x + (i / 10) * P.w;
    parts.push(
      `<line x1="${gx}" y1="${P.y}" x2="${gx}" y2="${P.y + P.h}" stroke="#eef0f3" stroke-width="1"/>` +
        (i % 2 === 0
          ? `<text x="${gx}" y="${P.y + P.h + 24}" font-size="15" fill="#4b5563" text-anchor="middle">${(i / 10).toFixed(1)}</text>`
          : '')
    );
  }
  parts.push(
    `<line x1="${P.x}" y1="${P.y + P.h}" x2="${P.x + P.w}" y2="${P.y + P.h}" stroke="#9ca3af" stroke-width="1.5"/>` +
      `<line x1="${P.x}" y1="${P.y}" x2="${P.x}" y2="${P.y + P.h}" stroke="#9ca3af" stroke-width="1.5"/>` +
      `<text x="${P.x + P.w / 2}" y="${P.y + P.h + 52}" font-size="16" fill="#374151" text-anchor="middle">Rf (origin 0 → solvent front 1)</text>` +
      `<text x="${P.x - 24}" y="${P.y + P.h / 2}" font-size="16" fill="#374151" text-anchor="middle" transform="rotate(-90 ${P.x - 24} ${P.y + P.h / 2})">Signal (normalised)</text>`
  );
  parts.push(curveMarkup(w.a, FIG_COLOR_A, P, yMax, 3, 0.14));
  parts.push(curveMarkup(b, FIG_COLOR_B, P, yMax, 3, 0.14));

  // Peak labels: A's peaks in blue; B's peaks only when no A peak is near.
  const peaksA = figurePeaks(w.a);
  const peaksB = figurePeaks(b).filter((p) => !peaksA.some((q) => Math.abs(q.rf - p.rf) < 0.025));
  const placed: { x: number; y: number }[] = [];
  const addLabel = (p: { rf: number; y: number }, color: string) => {
    const px = P.x + p.rf * P.w;
    let py = P.y + P.h - (Math.min(yMax, p.y) / yMax) * P.h - 10;
    while (placed.some((q) => Math.abs(q.x - px) < 38 && Math.abs(q.y - py) < 16)) py -= 17;
    py = Math.max(P.y - 4, py);
    placed.push({ x: px, y: py });
    parts.push(
      `<text x="${px.toFixed(1)}" y="${py.toFixed(1)}" font-size="13.5" font-weight="700" fill="${color}" text-anchor="middle" stroke="#ffffff" stroke-width="3" paint-order="stroke">${p.rf.toFixed(2)}</text>`
    );
  };
  [...peaksA].sort((a, z) => z.y - a.y).forEach((p) => addLabel(p, FIG_COLOR_A));
  [...peaksB].sort((a, z) => z.y - a.y).forEach((p) => addLabel(p, FIG_COLOR_B));

  // Legend + footnote
  const ly = height - 34;
  parts.push(
    `<line x1="${P.x - 50}" y1="${ly - 5}" x2="${P.x - 20}" y2="${ly - 5}" stroke="${FIG_COLOR_A}" stroke-width="3.5"/>` +
      `<text x="${P.x - 12}" y="${ly}" font-size="15" fill="#111827">${esc(data.nameA)}</text>`
  );
  const lx2 = P.x + Math.min(320, data.nameA.length * 9 + 20);
  parts.push(
    `<line x1="${lx2}" y1="${ly - 5}" x2="${lx2 + 30}" y2="${ly - 5}" stroke="${FIG_COLOR_B}" stroke-width="3.5"/>` +
      `<text x="${lx2 + 38}" y="${ly}" font-size="15" fill="#111827">${esc(data.nameB)}${linedUp && data.lineUpNote ? ' (lined up)' : ''}</text>`
  );
  const foot =
    linedUp && data.lineUpNote && w.rawMatchPct != null
      ? `As photographed: ${w.rawMatchPct.toFixed(0)}%. Plate B lined up to Plate A before comparing.`
      : w.measured
        ? 'Measured lane traces from the photos (smoothed for display).'
        : 'Curves drawn from the picked spot lists.';
  parts.push(`<text x="${width - 40}" y="${ly}" font-size="13" fill="#6b7280" text-anchor="end">${esc(foot)}</text>`);

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${FONT}" data-plot-x="${P.x}" data-plot-w="${P.w}" data-plot-y="${P.y}" data-plot-h="${P.h}">` +
    parts.join('') +
    `</svg>`;
  return { svg, width, height };
}

// ── Interactive HTML ────────────────────────────────────────────────────────

export function reproInteractiveHtml(data: ReproFigureData): string {
  const hasLineUp = !!data.lineUpNote;
  const overview = { on: plateOverviewSvg(data, { linedUp: true, interactive: true }).svg, off: plateOverviewSvg(data, { linedUp: false, interactive: true }).svg };
  const wells: Record<string, { on: string; off: string; well: string }> = {};
  for (const w of data.wells) {
    wells[w.containerId] = {
      well: w.well,
      on: wellFigureSvg(data, w.containerId, { linedUp: true })!.svg,
      off: wellFigureSvg(data, w.containerId, { linedUp: false })!.svg,
    };
  }
  // Curves for the hover read-out (Rf → signal of A and B).
  const curves: Record<string, { a: FigureCurve | null; b: FigureCurve | null; bRaw: FigureCurve | null }> = {};
  for (const w of data.wells) curves[w.containerId] = { a: w.a, b: w.b, bRaw: w.bRaw };
  const first = [...data.wells].sort((a, b) => a.rowIdx - b.rowIdx || a.colIdx - b.colIdx)[0];
  const payload = JSON.stringify({ overview, wells, curves, first: first?.containerId ?? null, hasLineUp }).replace(/</g, '\\u003c');
  const title = `${data.nameA} vs ${data.nameB}: TLC reproducibility`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  body{margin:0;background:#f3f4f6;font-family:${FONT};color:#111827}
  .wrap{max-width:1480px;margin:0 auto;padding:20px}
  .bar{display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-bottom:12px}
  .bar label{font-size:14px;display:flex;gap:6px;align-items:center;cursor:pointer}
  .hint{font-size:13px;color:#6b7280}
  .card{background:#fff;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.08);padding:10px;margin-bottom:16px;overflow:auto}
  .card svg{display:block;width:100%;height:auto}
  .tile:hover rect:first-child{stroke-width:4}
  .tile.sel rect:first-child{stroke:#111827;stroke-width:4}
  #well{position:relative}
  #readout{position:absolute;pointer-events:none;background:rgba(17,24,39,.9);color:#fff;font-size:13px;padding:6px 9px;border-radius:6px;display:none;white-space:nowrap}
  #cursor{position:absolute;pointer-events:none;width:1px;background:#111827;opacity:.35;display:none}
</style></head>
<body><div class="wrap">
  <div class="bar">
    ${hasLineUp ? '<label><input type="checkbox" id="lu" checked> Line up Plate B</label>' : ''}
    <span class="hint">Click any tile to see that well below. Hover the large plot to read Rf.</span>
  </div>
  <div class="card" id="ov"></div>
  <div class="card" id="well"><div id="wsvg"></div><div id="cursor"></div><div id="readout"></div></div>
</div>
<script>
const D=${payload};
let cid=D.first, on=true;
const ov=document.getElementById('ov'), ws=document.getElementById('wsvg');
function interp(c,rf){if(!c)return null;let best=null,bd=1e9;for(let i=0;i<c.x.length;i++){const d=Math.abs(c.x[i]-rf);if(d<bd){bd=d;best=c.y[i];}}return bd<0.02?best:null;}
function draw(){
  ov.innerHTML=on?D.overview.on:D.overview.off;
  ov.querySelectorAll('.tile').forEach(t=>{
    if(String(t.dataset.cid)===String(cid))t.classList.add('sel');
    t.addEventListener('click',()=>{cid=t.dataset.cid;draw();document.getElementById('well').scrollIntoView({behavior:'smooth',block:'nearest'});});
  });
  const w=D.wells[cid]; ws.innerHTML=w?(on?w.on:w.off):'';
}
const lu=document.getElementById('lu'); if(lu) lu.addEventListener('change',()=>{on=lu.checked;draw();});
const box=document.getElementById('well'), ro=document.getElementById('readout'), cur=document.getElementById('cursor');
box.addEventListener('mousemove',e=>{
  const svg=ws.querySelector('svg'); if(!svg){return;}
  const r=svg.getBoundingClientRect(), b=box.getBoundingClientRect(), k=r.width/svg.viewBox.baseVal.width;
  const px=+svg.dataset.plotX, pw=+svg.dataset.plotW, py=+svg.dataset.plotY, ph=+svg.dataset.plotH;
  const rf=((e.clientX-r.left)/k-px)/pw;
  if(rf<0||rf>1){ro.style.display='none';cur.style.display='none';return;}
  const c=D.curves[cid]; const a=interp(c.a,rf), bb=interp(on?c.b:c.bRaw,rf);
  cur.style.display='block'; cur.style.left=(r.left-b.left+(px+rf*pw)*k)+'px'; cur.style.top=(r.top-b.top+py*k)+'px'; cur.style.height=(ph*k)+'px';
  ro.style.display='block'; ro.style.left=(e.clientX-b.left+14)+'px'; ro.style.top=(e.clientY-b.top-10)+'px';
  ro.innerHTML='Rf '+rf.toFixed(3)+'<br><span style="color:#93c5fd">A '+(a==null?'–':a.toFixed(2))+'</span> · <span style="color:#fdba74">B '+(bb==null?'–':bb.toFixed(2))+'</span>';
});
box.addEventListener('mouseleave',()=>{ro.style.display='none';cur.style.display='none';});
draw();
</script></body></html>`;
}
