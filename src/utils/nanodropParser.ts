// Browser-native Thermo NanoDrop UV-Vis XML (SpreadsheetML) & CSV/TSV parser,
// multi-file merger, spectral preprocessing (blank, baseline, Savitzky-Golay smoothing,
// normalization, 1st/2nd derivatives), local peak & QC anomaly detection,
// clean CSV exporter (matching robowski/zeus-pipetter/misc/nanodrop_xml_to_csv_simplified.py),
// and exact multi-component non-negative least-squares (NNLS) spectral deconvolution
// (matching robowski/zeus-pipetter/misc/UV-Vis_deconvolute.py).

import {
  DEFAULT_TARGET_MAX_AU,
  DEFAULT_TARGET_MIN_AU,
  TRUSTWORTHY_MAX_AU,
} from '../engine/predictor/uvTargets';

export interface ParsedSpectrum {
  id: string;
  name: string;
  originalName: string;
  isMarkedRemove: boolean;
  isDuplicate: boolean;
  timestamp?: string;
  sourceFile?: string;
  values: number[];
}

export interface ParsedNanoDropDataset {
  fileName: string;
  format: 'xml' | 'csv';
  wavelengths: number[];
  spectra: ParsedSpectrum[];
  duplicateNames: string[];
  removedCount: number;
  warnings: string[];
}

export interface SpectrumPeak {
  wavelength: number;
  absorbance: number;
  prominence: number;
}

export type BaselineMode = 'none' | 'ref_wl' | 'linear_endpoints';
export type DisplayTransform = 'absorbance' | 'normalized' | 'deriv1' | 'deriv2';

export interface SpectrumProcessOptions {
  blankValues: number[] | null;
  baselineMode: BaselineMode;
  baselineRefNm: number;
  smoothWindow: 0 | 5 | 9;
  transform: DisplayTransform;
  minNm: number;
  maxNm: number;
}

export type QcSeverity = 'ok' | 'warn' | 'bad';

export interface SpectrumQcFlag {
  code: 'saturated' | 'above_linear_window' | 'bubble_drop' | 'scatter_drift' | 'low_signal';
  severity: 'warn' | 'bad';
  label: string;
  detail: string;
}

export interface SpectrumQcReport {
  status: QcSeverity;
  flags: SpectrumQcFlag[];
  maxAbs: number;
  minAbs: number;
  tailAbs: number | null;
}

export interface DeconvolutionReference {
  id: string;
  name: string;
  values: number[];
  refConcMm?: number;
}

export interface DeconvolutionResult {
  weights: number[];
  concentrationsMm: Array<number | null>;
  fractionsPct: number[];
  baseline: number;
  slope: number;
  r2: number;
  rmse: number;
  fitted: number[];
  residual: number[];
  componentCurves: number[][];
  wavelengths: number[];
  measured: number[];
}

function getDirectChildrenByLocalName(parent: Element, localName: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < parent.children.length; i += 1) {
    const child = parent.children[i];
    if (child.localName === localName || child.nodeName.endsWith(`:${localName}`) || child.nodeName === localName) {
      out.push(child);
    }
  }
  return out;
}

function getCellText(cell: Element | undefined): string {
  if (!cell) return '';
  const dataEls = getDirectChildrenByLocalName(cell, 'Data');
  if (dataEls.length > 0) {
    return (dataEls[0].textContent || '').trim();
  }
  return (cell.textContent || '').trim();
}

function parseNanoDropXml(fileName: string, content: string): ParsedNanoDropDataset {
  const parser = new DOMParser();
  const doc = parser.parseFromString(content, 'application/xml');
  const parserErr = doc.getElementsByTagName('parsererror');
  if (parserErr && parserErr.length > 0) {
    throw new Error('This XML file could not be read. Make sure it is a Thermo NanoDrop .xml export.');
  }

  const root = doc.documentElement;
  if (!root) {
    throw new Error('XML file is empty.');
  }

  // Locate Worksheet elements (skip Styles, exact match to nanodrop_xml_to_csv_simplified.py)
  const worksheets = getDirectChildrenByLocalName(root, 'Worksheet');
  const warnings: string[] = [];

  if (worksheets.length === 0) {
    throw new Error('No NanoDrop worksheet data found in this XML file.');
  }

  const rawSamples: Array<{
    name: string;
    timestamp?: string;
    sourceFile: string;
    map: Map<number, number>;
  }> = [];
  const allWavelengthSet = new Set<number>();

  worksheets.forEach((ws, wsIdx) => {
    const tables = getDirectChildrenByLocalName(ws, 'Table');
    if (tables.length === 0) return;
    const rows = getDirectChildrenByLocalName(tables[0], 'Row');
    if (rows.length <= 2) return;

    const map = new Map<number, number>();
    let sampleTitle = '';
    let sampleTime = '';

    // Scan from row 0 so both standard row-5 NanoDrop XML and shorter header exports parse reliably
    for (let r = 0; r < rows.length; r += 1) {
      const cells = getDirectChildrenByLocalName(rows[r], 'Cell');
      if (cells.length < 2) continue;
      const wlRaw = getCellText(cells[0]);
      const absRaw = getCellText(cells[1]);
      const wl = Number(wlRaw);
      const abs = Number(absRaw);
      if (Number.isFinite(wl) && Number.isFinite(abs) && wl >= 100 && wl <= 1500) {
        map.set(wl, abs);
        allWavelengthSet.add(wl);
        if (!sampleTitle && cells.length >= 3) {
          const t = getCellText(cells[2]);
          if (t && !/^sample\s*(id|name)?$/i.test(t) && !/^\d{1,2}[:/-]\d{1,2}/.test(t)) {
            sampleTitle = t;
          }
        }
        if (!sampleTime && cells.length >= 4) {
          const ts = getCellText(cells[3]);
          if (ts) sampleTime = ts;
        }
      } else if (!sampleTitle && r < 12) {
        // Check Thermo NanoDrop XML header rows (e.g. ["Sample ID", "Well_A1"] or ["Sample Name", "A01"])
        if (/^sample\s*(id|name)?$/i.test(wlRaw) && absRaw && !/^sample\s*(id|name)?$/i.test(absRaw)) {
          sampleTitle = absRaw;
        } else if (cells.length >= 3) {
          const c2 = getCellText(cells[2]);
          if (/^sample\s*(id|name)?$/i.test(absRaw) && c2) {
            sampleTitle = c2;
          }
        }
      }
    }

    if (map.size > 0) {
      const wsNameAttr = ws.getAttribute('ss:Name') || ws.getAttribute('Name') || '';
      const cleanWsName = /^sheet\s*\d+$/i.test(wsNameAttr) ? '' : wsNameAttr;
      rawSamples.push({
        name: sampleTitle || cleanWsName || wsNameAttr || `Sample_${wsIdx + 1}`,
        timestamp: sampleTime || undefined,
        sourceFile: fileName,
        map,
      });
    }
  });

  if (rawSamples.length === 0 || allWavelengthSet.size === 0) {
    throw new Error('No wavelength/absorbance rows found inside this NanoDrop XML file.');
  }

  const wavelengths = Array.from(allWavelengthSet).sort((a, b) => a - b);
  return finalizeDataset(fileName, 'xml', wavelengths, rawSamples, warnings);
}

function splitCsvLine(line: string, delimiter: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function detectDelimiter(lines: string[]): string {
  const sample = lines.slice(0, 12);
  let tabs = 0;
  let commas = 0;
  let semis = 0;
  for (const l of sample) {
    tabs += (l.match(/\t/g) || []).length;
    commas += (l.match(/,/g) || []).length;
    semis += (l.match(/;/g) || []).length;
  }
  if (tabs >= commas && tabs >= semis && tabs > 0) return '\t';
  if (semis > commas && semis > 0) return ';';
  return ',';
}

function isNumericToken(tok: string): boolean {
  if (!tok) return false;
  const n = Number(tok);
  return Number.isFinite(n);
}

function parseNanoDropCsv(fileName: string, content: string): ParsedNanoDropDataset {
  const lines = content
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    throw new Error('File needs at least a header row and one wavelength row.');
  }

  const delimiter = detectDelimiter(lines);

  // Auto-locate the first numeric wavelength data row so leading NanoDrop metadata rows are skipped cleanly
  let firstDataIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const cols = splitCsvLine(lines[i], delimiter);
    if (cols.length >= 2 && isNumericToken(cols[0]) && isNumericToken(cols[1])) {
      const wl = Number(cols[0]);
      if (wl >= 100 && wl <= 1500) {
        firstDataIdx = i;
        break;
      }
    }
  }

  if (firstDataIdx < 0) {
    throw new Error('No numeric wavelength/absorbance rows found in this file.');
  }

  const headerIdx = firstDataIdx > 0 ? firstDataIdx - 1 : -1;
  const firstDataCols = splitCsvLine(lines[firstDataIdx], delimiter);
  const rawHeaders =
    headerIdx >= 0
      ? splitCsvLine(lines[headerIdx], delimiter)
      : firstDataCols.map((_, i) => (i === 0 ? 'wavelength' : `Sample_${i}`));

  // Try extracting Sample ID from leading Thermo NanoDrop metadata block if single-spectrum export
  let metadataSampleName = '';
  for (let i = 0; i < Math.max(0, headerIdx); i += 1) {
    const cols = splitCsvLine(lines[i], delimiter);
    if (cols.length >= 2 && /^sample\s*(id|name)?$/i.test(cols[0]) && cols[1]) {
      metadataSampleName = cols[1];
      break;
    }
  }

  const colCount = Math.max(rawHeaders.length, firstDataCols.length);
  const sampleMaps = Array.from({ length: Math.max(0, colCount - 1) }, (_, i) => {
    const rawH = rawHeaders[i + 1] || '';
    const useMetaName =
      colCount === 2 &&
      metadataSampleName &&
      (!rawH || /^(abs|absorbance|10mm\s*absorbance|a)$/i.test(rawH));
    return {
      name: useMetaName ? metadataSampleName : rawH || `Sample_${i + 1}`,
      timestamp: undefined as string | undefined,
      sourceFile: fileName,
      map: new Map<number, number>(),
    };
  });

  if (sampleMaps.length === 0) {
    throw new Error('File must have wavelength in the first column and at least one sample column.');
  }

  const wlSet = new Set<number>();

  for (let r = firstDataIdx; r < lines.length; r += 1) {
    const cols = splitCsvLine(lines[r], delimiter);
    if (cols.length < 2) continue;
    const wl = Number(cols[0]);
    if (!Number.isFinite(wl) || wl < 100 || wl > 1500) continue;
    wlSet.add(wl);
    for (let c = 1; c < cols.length && c - 1 < sampleMaps.length; c += 1) {
      const val = Number(cols[c]);
      if (Number.isFinite(val)) {
        sampleMaps[c - 1].map.set(wl, val);
      }
    }
  }

  const nonEmpty = sampleMaps.filter((s) => s.map.size > 0);
  if (nonEmpty.length === 0 || wlSet.size === 0) {
    throw new Error('No numeric wavelength/absorbance data found in this file.');
  }

  const wavelengths = Array.from(wlSet).sort((a, b) => a - b);
  return finalizeDataset(fileName, 'csv', wavelengths, nonEmpty, []);
}

function interpolateOnGrid(srcWl: number[], srcVals: number[], targetWl: number): number {
  const n = srcWl.length;
  if (n === 0) return 0;
  if (targetWl <= srcWl[0]) return srcVals[0];
  if (targetWl >= srcWl[n - 1]) return srcVals[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (srcWl[mid] <= targetWl) lo = mid;
    else hi = mid;
  }
  const x0 = srcWl[lo];
  const x1 = srcWl[hi];
  if (x1 === x0) return srcVals[lo];
  const t = (targetWl - x0) / (x1 - x0);
  return srcVals[lo] + t * (srcVals[hi] - srcVals[lo]);
}

function finalizeDataset(
  fileName: string,
  format: 'xml' | 'csv',
  wavelengths: number[],
  rawSamples: Array<{ name: string; timestamp?: string; sourceFile?: string; map: Map<number, number> }>,
  warnings: string[]
): ParsedNanoDropDataset {
  const counts = new Map<string, number>();
  for (const s of rawSamples) {
    counts.set(s.name, (counts.get(s.name) || 0) + 1);
  }
  const duplicateNames = Array.from(counts.entries())
    .filter(([, cnt]) => cnt > 1)
    .map(([name]) => name);

  const seenPerName = new Map<string, number>();
  // Ids are built per source file, not from the position in the list, so that appending a second
  // file leaves the first file's ids untouched. They are what the viewer remembers as the blank,
  // the shown curves and the reference slots; an id that moves when another file is added silently
  // clears all of that.
  const seenPerSource = new Map<string, number>();
  const usedIds = new Set<string>();
  let removedCount = 0;

  const spectra: ParsedSpectrum[] = rawSamples.map((s) => {
    const seen = (seenPerName.get(s.name) || 0) + 1;
    seenPerName.set(s.name, seen);
    const source = s.sourceFile || fileName;
    const sourceKey = `${source}\u0000${s.name}`;
    const occurrence = (seenPerSource.get(sourceKey) || 0) + 1;
    seenPerSource.set(sourceKey, occurrence);
    const isDuplicate = (counts.get(s.name) || 0) > 1;
    const isMarkedRemove = s.name.toLowerCase().includes('remove');
    if (isMarkedRemove) removedCount += 1;

    const displayName = isDuplicate ? `${s.name} (#${seen})` : s.name;
    // Build sorted pairs for linear interpolation if a spectrum has a missing wavelength point
    const ownWls = Array.from(s.map.keys()).sort((a, b) => a - b);
    const ownVals = ownWls.map((w) => s.map.get(w) ?? 0);
    const values = wavelengths.map((wl) => {
      const exact = s.map.get(wl);
      if (typeof exact === 'number' && Number.isFinite(exact)) return exact;
      return interpolateOnGrid(ownWls, ownVals, wl);
    });

    // The same file added twice would otherwise produce the same ids twice.
    let id = `sp|${source}|${s.name}|${occurrence}`;
    while (usedIds.has(id)) id += '~';
    usedIds.add(id);

    return {
      id,
      name: displayName,
      originalName: s.name,
      isMarkedRemove,
      isDuplicate,
      timestamp: s.timestamp,
      sourceFile: s.sourceFile,
      values,
    };
  });

  if (duplicateNames.length > 0) {
    warnings.push(
      `Found duplicate sample name(s): ${duplicateNames.join(', ')}. Numbered automatically so no spectra were lost.`
    );
  }

  return {
    fileName,
    format,
    wavelengths,
    spectra,
    duplicateNames,
    removedCount,
    warnings,
  };
}

export function parseNanoDropFile(fileName: string, content: string): ParsedNanoDropDataset {
  const trimmed = content.trim();
  if (!trimmed) {
    throw new Error('The selected file is empty.');
  }
  const looksXml =
    fileName.toLowerCase().endsWith('.xml') ||
    trimmed.startsWith('<?xml') ||
    trimmed.startsWith('<Workbook');
  return looksXml ? parseNanoDropXml(fileName, trimmed) : parseNanoDropCsv(fileName, trimmed);
}

/**
 * Merge a newly loaded NanoDrop dataset into an existing dataset onto a common wavelength grid
 * (useful when reference standards and reaction plates were exported in separate XML/CSV files).
 */
export function mergeNanoDropDatasets(
  base: ParsedNanoDropDataset,
  incoming: ParsedNanoDropDataset
): ParsedNanoDropDataset {
  const minOverlap = Math.max(base.wavelengths[0], incoming.wavelengths[0]);
  const maxOverlap = Math.min(
    base.wavelengths[base.wavelengths.length - 1],
    incoming.wavelengths[incoming.wavelengths.length - 1]
  );

  // Keep base grid inside overlapping span (or union if identical)
  const commonWls =
    minOverlap < maxOverlap
      ? base.wavelengths.filter((w) => w >= minOverlap && w <= maxOverlap)
      : base.wavelengths;
  const wavelengths = commonWls.length >= 3 ? commonWls : base.wavelengths;

  const rawSamples: Array<{
    name: string;
    timestamp?: string;
    sourceFile?: string;
    map: Map<number, number>;
  }> = [];

  for (const sp of base.spectra) {
    const map = new Map<number, number>();
    wavelengths.forEach((wl) => {
      map.set(wl, interpolateOnGrid(base.wavelengths, sp.values, wl));
    });
    rawSamples.push({
      name: sp.originalName,
      timestamp: sp.timestamp,
      sourceFile: sp.sourceFile || base.fileName,
      map,
    });
  }

  for (const sp of incoming.spectra) {
    const map = new Map<number, number>();
    wavelengths.forEach((wl) => {
      map.set(wl, interpolateOnGrid(incoming.wavelengths, sp.values, wl));
    });
    rawSamples.push({
      name: sp.originalName,
      timestamp: sp.timestamp,
      sourceFile: sp.sourceFile || incoming.fileName,
      map,
    });
  }

  const mergedName = base.fileName.includes(' + ')
    ? `${base.fileName} + ${incoming.fileName}`
    : `${base.fileName} + ${incoming.fileName}`;

  const warnings: string[] = [];
  if (
    base.wavelengths[0] !== incoming.wavelengths[0] ||
    base.wavelengths[base.wavelengths.length - 1] !== incoming.wavelengths[incoming.wavelengths.length - 1]
  ) {
    warnings.push(
      `Aligned merged files to overlapping wavelength grid (${wavelengths[0]}–${wavelengths[wavelengths.length - 1]} nm).`
    );
  }

  return finalizeDataset(mergedName, base.format, wavelengths, rawSamples, warnings);
}

export function subtractBlank(values: number[], blankValues: number[] | null): number[] {
  if (!blankValues || blankValues.length !== values.length) return values;
  return values.map((v, i) => v - blankValues[i]);
}

export function valueAtWavelength(wavelengths: number[], values: number[], targetNm: number): number | null {
  if (wavelengths.length === 0 || values.length !== wavelengths.length) return null;
  if (targetNm < wavelengths[0] || targetNm > wavelengths[wavelengths.length - 1]) return null;
  return interpolateOnGrid(wavelengths, values, targetNm);
}

/**
 * Savitzky-Golay cubic polynomial smoothing (5-point or 9-point window).
 * Preserves peak height and λ_max far better than a boxcar moving average.
 */
export function savitzkyGolaySmooth(values: number[], window: 0 | 5 | 9): number[] {
  if (window === 0 || values.length < window) return values;
  const coeffs =
    window === 5
      ? [-3, 12, 17, 12, -3]
      : [-21, 14, 39, 54, 59, 54, 39, 14, -21];
  const norm = window === 5 ? 35 : 231;
  const half = (window - 1) >> 1;
  const out = new Array<number>(values.length);
  for (let i = 0; i < values.length; i += 1) {
    if (i < half || i >= values.length - half) {
      out[i] = values[i];
      continue;
    }
    let acc = 0;
    for (let k = -half; k <= half; k += 1) {
      acc += coeffs[k + half] * values[i + k];
    }
    out[i] = acc / norm;
  }
  return out;
}

export function applyBaselineCorrection(
  wavelengths: number[],
  values: number[],
  mode: BaselineMode,
  refNm: number,
  minNm: number,
  maxNm: number
): number[] {
  if (mode === 'none' || wavelengths.length < 2) return values;
  if (mode === 'ref_wl') {
    const refVal = valueAtWavelength(wavelengths, values, refNm);
    if (refVal === null || !Number.isFinite(refVal)) return values;
    return values.map((v) => v - refVal);
  }
  // linear_endpoints: subtract straight line connecting window endpoints (minNm, maxNm)
  const clampedLo = Math.max(wavelengths[0], minNm);
  const clampedHi = Math.min(wavelengths[wavelengths.length - 1], maxNm);
  if (clampedHi <= clampedLo) return values;
  const yLo = interpolateOnGrid(wavelengths, values, clampedLo);
  const yHi = interpolateOnGrid(wavelengths, values, clampedHi);
  const span = clampedHi - clampedLo;
  return values.map((v, i) => {
    const base = yLo + ((wavelengths[i] - clampedLo) / span) * (yHi - yLo);
    return v - base;
  });
}

export function computeDerivative(wavelengths: number[], values: number[], order: 1 | 2): number[] {
  const n = values.length;
  if (n < 3) return values.map(() => 0);
  const d1 = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i += 1) {
    if (i === 0) {
      const dx = wavelengths[1] - wavelengths[0];
      d1[i] = dx !== 0 ? (values[1] - values[0]) / dx : 0;
    } else if (i === n - 1) {
      const dx = wavelengths[n - 1] - wavelengths[n - 2];
      d1[i] = dx !== 0 ? (values[n - 1] - values[n - 2]) / dx : 0;
    } else {
      const dx = wavelengths[i + 1] - wavelengths[i - 1];
      d1[i] = dx !== 0 ? (values[i + 1] - values[i - 1]) / dx : 0;
    }
  }
  if (order === 1) return d1;
  return computeDerivative(wavelengths, d1, 1);
}

/**
 * Full reproducible spectrum processing pipeline:
 *   raw -> blank subtraction -> baseline correction -> Savitzky-Golay smooth -> display transform.
 * Returns both absorbanceValues (before normalization/derivatives, for QC & Beer-Lambert)
 * and displayValues (for plotting).
 */
export function processSpectrum(
  wavelengths: number[],
  rawValues: number[],
  opts: SpectrumProcessOptions
): { absorbanceValues: number[]; displayValues: number[] } {
  const blanked = subtractBlank(rawValues, opts.blankValues);
  const baselined = applyBaselineCorrection(
    wavelengths,
    blanked,
    opts.baselineMode,
    opts.baselineRefNm,
    opts.minNm,
    opts.maxNm
  );
  const smoothed = savitzkyGolaySmooth(baselined, opts.smoothWindow);

  if (opts.transform === 'absorbance') {
    return { absorbanceValues: smoothed, displayValues: smoothed };
  }
  if (opts.transform === 'normalized') {
    let maxVal = -Infinity;
    for (let i = 0; i < wavelengths.length; i += 1) {
      if (wavelengths[i] >= opts.minNm && wavelengths[i] <= opts.maxNm) {
        if (smoothed[i] > maxVal) maxVal = smoothed[i];
      }
    }
    const scale = Number.isFinite(maxVal) && maxVal > 1e-6 ? maxVal : 1;
    return {
      absorbanceValues: smoothed,
      displayValues: smoothed.map((v) => v / scale),
    };
  }
  if (opts.transform === 'deriv1') {
    return {
      absorbanceValues: smoothed,
      displayValues: computeDerivative(wavelengths, smoothed, 1),
    };
  }
  return {
    absorbanceValues: smoothed,
    displayValues: computeDerivative(wavelengths, smoothed, 2),
  };
}

export function findSpectrumPeak(
  wavelengths: number[],
  values: number[],
  minNm: number,
  maxNm: number
): SpectrumPeak | null {
  let bestWl = -1;
  let bestAbs = -Infinity;
  for (let i = 0; i < wavelengths.length; i += 1) {
    const wl = wavelengths[i];
    if (wl < minNm || wl > maxNm) continue;
    const v = values[i];
    if (Number.isFinite(v) && v > bestAbs) {
      bestAbs = v;
      bestWl = wl;
    }
  }
  return bestWl >= 0 ? { wavelength: bestWl, absorbance: bestAbs, prominence: Math.max(0, bestAbs) } : null;
}

/**
 * Prominence-based local absorption maxima detector.
 * Ignores steep solvent-cutoff edges at minNm/maxNm so genuine chromophore peaks surface first.
 */
export function findLocalPeaks(
  wavelengths: number[],
  values: number[],
  minNm: number,
  maxNm: number,
  options?: { minProminence?: number; minDistanceNm?: number; maxPeaks?: number }
): SpectrumPeak[] {
  const minDistanceNm = options?.minDistanceNm ?? 14;
  const maxPeaks = options?.maxPeaks ?? 4;

  const idxs: number[] = [];
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < wavelengths.length; i += 1) {
    const wl = wavelengths[i];
    if (wl >= minNm && wl <= maxNm && Number.isFinite(values[i])) {
      idxs.push(i);
      if (values[i] < minVal) minVal = values[i];
      if (values[i] > maxVal) maxVal = values[i];
    }
  }
  if (idxs.length < 5) return [];

  const span = Math.max(0.01, maxVal - minVal);
  const minProm = options?.minProminence ?? Math.max(0.015, span * 0.05);

  const candidates: SpectrumPeak[] = [];
  for (let k = 2; k < idxs.length - 2; k += 1) {
    const idx = idxs[k];
    const v = values[idx];
    const vPrev = values[idxs[k - 1]];
    const vNext = values[idxs[k + 1]];
    if (v >= vPrev && v > vNext) {
      // Compute local prominence against nearest left/right valleys
      let leftMin = v;
      for (let j = k - 1; j >= 0; j -= 1) {
        const lv = values[idxs[j]];
        if (lv < leftMin) leftMin = lv;
        if (lv > v) break;
      }
      let rightMin = v;
      for (let j = k + 1; j < idxs.length; j += 1) {
        const rv = values[idxs[j]];
        if (rv < rightMin) rightMin = rv;
        if (rv > v) break;
      }
      const prominence = v - Math.max(leftMin, rightMin);
      if (prominence >= minProm && v > 0.01) {
        candidates.push({
          wavelength: wavelengths[idx],
          absorbance: v,
          prominence,
        });
      }
    }
  }

  candidates.sort((a, b) => b.absorbance - a.absorbance);
  const picked: SpectrumPeak[] = [];
  for (const cand of candidates) {
    if (picked.every((p) => Math.abs(p.wavelength - cand.wavelength) >= minDistanceNm)) {
      picked.push(cand);
      if (picked.length >= maxPeaks) break;
    }
  }
  return picked.sort((a, b) => a.wavelength - b.wavelength);
}

export interface DiagnoseSpectrumOptions {
  /** Instrument ceiling in AU. Separate from TRUSTWORTHY_MAX_AU, which is about Beer's law. */
  /** Saturation / linearity ceiling in AU (null disables saturation check). Default 2.8 when omitted. */
  saturationLimitAu?: number | null;
}

/**
 * Automated UV-Vis spectrum quality diagnostics for NanoDrop pedestal or cuvette measurements.
 */
export function diagnoseSpectrum(
  wavelengths: number[],
  absorbanceValues: number[],
  minNm: number,
  maxNm: number,
  options?: DiagnoseSpectrumOptions
): SpectrumQcReport {
  let maxAbs = -Infinity;
  let minAbs = Infinity;
  for (let i = 0; i < wavelengths.length; i += 1) {
    const wl = wavelengths[i];
    if (wl < minNm || wl > maxNm) continue;
    const v = absorbanceValues[i];
    if (!Number.isFinite(v)) continue;
    if (v > maxAbs) maxAbs = v;
    if (v < minAbs) minAbs = v;
  }
  if (!Number.isFinite(maxAbs)) maxAbs = 0;
  if (!Number.isFinite(minAbs)) minAbs = 0;

  // Check tail baseline around 680–750 nm (or top 10% of spectrum) for turbidity/scattering
  let tailSum = 0;
  let tailCnt = 0;
  for (let i = 0; i < wavelengths.length; i += 1) {
    if (wavelengths[i] >= 680 && wavelengths[i] <= 750 && Number.isFinite(absorbanceValues[i])) {
      tailSum += absorbanceValues[i];
      tailCnt += 1;
    }
  }
  const tailAbs = tailCnt > 0 ? tailSum / tailCnt : null;

  const satLimit = options && 'saturationLimitAu' in options ? options.saturationLimitAu : 2.8;
  const flags: SpectrumQcFlag[] = [];
  // Two different ceilings, and they are not the same question. The instrument limit is what the
  // hardware can register - 300 AU on a NanoDrop pedestal. TRUSTWORTHY_MAX_AU is where the
  // chemistry stops being linear, which is far lower and does not move with the instrument. A
  // 5 AU peak is comfortably inside a pedestal's range and still not a number to quantify from,
  // which is why the forecast tab was asking for a dilution the viewer saw no need for.
  if (maxAbs >= TRUSTWORTHY_MAX_AU && !(typeof satLimit === 'number' && satLimit > 0 && maxAbs >= satLimit)) {
    flags.push({
      code: 'above_linear_window',
      severity: 'warn',
      label: 'Above Linear Range',
      detail: `Peak ${maxAbs.toFixed(2)} AU is above ${TRUSTWORTHY_MAX_AU} AU, where stray light starts adding absorbance that is not in the sample. The instrument will still report a number; dilute before quantifying.`,
    });
  }
  if (typeof satLimit === 'number' && Number.isFinite(satLimit) && satLimit > 0 && maxAbs >= satLimit) {
    flags.push({
      code: 'saturated',
      severity: 'bad',
      label: 'Saturated',
      detail: `Peak ${maxAbs.toFixed(2)} AU exceeds configured ${satLimit} AU linearity limit; dilute before quantifying.`,
    });
  }
  if (minAbs <= -0.08) {
    flags.push({
      code: 'bubble_drop',
      severity: 'warn',
      label: 'Negative / Bubble',
      detail: `Minimum ${minAbs.toFixed(2)} AU suggests an air bubble, poor pedestal column, or mismatched blank.`,
    });
  }
  if (tailAbs !== null && Math.abs(tailAbs) >= 0.08) {
    flags.push({
      code: 'scatter_drift',
      severity: 'warn',
      label: 'Baseline Drift',
      detail: `Mean 680–750 nm baseline is ${tailAbs >= 0 ? '+' : ''}${tailAbs.toFixed(3)} AU (possible scatter/turbidity). Apply reference baseline correction.`,
    });
  }
  if (maxAbs < 0.02 && minAbs > -0.08) {
    flags.push({
      code: 'low_signal',
      severity: 'warn',
      label: 'Low Signal',
      detail: `Max absorbance is only ${maxAbs.toFixed(3)} AU (empty pedestal or very dilute sample).`,
    });
  }

  const status: QcSeverity = flags.some((f) => f.severity === 'bad')
    ? 'bad'
    : flags.length > 0
    ? 'warn'
    : 'ok';

  return { status, flags, maxAbs, minAbs, tailAbs };
}

/**
 * Generates a realistic synthetic reaction plate UV-Vis dataset (Blank + 2 pure standards +
 * 6 reaction mixtures at varying conversion + 1 saturated sample) for instant testing/demo.
 */
export function buildSampleUvVisDataset(): ParsedNanoDropDataset {
  const wavelengths: number[] = [];
  for (let wl = 220; wl <= 750; wl += 2) wavelengths.push(wl);

  const gauss = (wl: number, mu: number, sigma: number, amp: number) =>
    amp * Math.exp(-0.5 * Math.pow((wl - mu) / sigma, 2));

  const solventTail = (wl: number) => 0.14 * Math.exp(-(wl - 220) / 14);
  const refSubstrate = (wl: number) =>
    gauss(wl, 272, 16, 0.92) + gauss(wl, 336, 22, 0.48);
  const refProduct = (wl: number) =>
    gauss(wl, 294, 18, 0.64) + gauss(wl, 428, 30, 1.05);

  // Deterministic tiny ripple to mimic real CCD lamp noise without randomness
  const noise = (wl: number, seed: number) =>
    0.0022 * Math.sin(wl * 0.37 + seed * 1.9) + 0.0014 * Math.cos(wl * 0.71 - seed);

  const makeMap = (fn: (wl: number) => number) => {
    const m = new Map<number, number>();
    for (const wl of wavelengths) m.set(wl, Number(fn(wl).toFixed(5)));
    return m;
  };

  const rawSamples = [
    {
      name: 'Blank_EtOH',
      timestamp: '09:00:12',
      sourceFile: 'demo_reaction_plate.xml',
      map: makeMap((wl) => solventTail(wl) + 0.004 + noise(wl, 1)),
    },
    {
      name: 'Ref_Substrate_1mM',
      timestamp: '09:01:05',
      sourceFile: 'demo_reaction_plate.xml',
      map: makeMap((wl) => solventTail(wl) + refSubstrate(wl) + 0.005 + noise(wl, 2)),
    },
    {
      name: 'Ref_Product_1mM',
      timestamp: '09:01:48',
      sourceFile: 'demo_reaction_plate.xml',
      map: makeMap((wl) => solventTail(wl) + refProduct(wl) + 0.005 + noise(wl, 3)),
    },
    ...[
      { name: 'Well_A1_15pct', fSub: 0.85, fProd: 0.15, drift: 0.008, seed: 4 },
      { name: 'Well_A2_35pct', fSub: 0.65, fProd: 0.35, drift: 0.012, seed: 5 },
      { name: 'Well_A3_58pct', fSub: 0.42, fProd: 0.58, drift: 0.015, seed: 6 },
      { name: 'Well_A4_79pct', fSub: 0.21, fProd: 0.79, drift: 0.011, seed: 7 },
      { name: 'Well_A5_94pct', fSub: 0.06, fProd: 0.94, drift: 0.009, seed: 8 },
      { name: 'Well_A6_Turbid_QC', fSub: 0.32, fProd: 0.68, drift: 0.14, seed: 9 },
      { name: 'Well_B1_Concentrated_QC', fSub: 0.4, fProd: 2.95, drift: 0.01, seed: 10 },
    ].map((mix, idx) => ({
      name: mix.name,
      timestamp: `09:0${2 + idx}:20`,
      sourceFile: 'demo_reaction_plate.xml',
      map: makeMap(
        (wl) =>
          solventTail(wl) +
          mix.fSub * refSubstrate(wl) +
          mix.fProd * refProduct(wl) +
          mix.drift +
          noise(wl, mix.seed)
      ),
    })),
  ];

  return finalizeDataset('demo_reaction_plate.xml', 'xml', wavelengths, rawSamples, []);
}

function csvEscape(val: string): string {
  if (val.includes(',') || val.includes('"') || val.includes('\n')) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

export function buildCleanNanoDropCsv(
  dataset: ParsedNanoDropDataset,
  options: {
    skipRemove: boolean;
    blankId: string;
    minNm: number;
    maxNm: number;
    baselineMode?: BaselineMode;
    baselineRefNm?: number;
    smoothWindow?: 0 | 5 | 9;
  }
): string {
  const blankSpec = options.blankId
    ? dataset.spectra.find((s) => s.id === options.blankId) || null
    : null;
  const kept = dataset.spectra.filter((s) => {
    if (options.skipRemove && s.isMarkedRemove) return false;
    if (blankSpec && s.id === blankSpec.id) return false;
    return true;
  });

  const processed = kept.map((sp) =>
    processSpectrum(dataset.wavelengths, sp.values, {
      blankValues: blankSpec?.values || null,
      baselineMode: options.baselineMode ?? 'none',
      baselineRefNm: options.baselineRefNm ?? 700,
      smoothWindow: options.smoothWindow ?? 0,
      transform: 'absorbance',
      minNm: options.minNm,
      maxNm: options.maxNm,
    }).absorbanceValues
  );

  const header = ['wavelength', ...kept.map((s) => csvEscape(s.name))].join(',');
  const rows: string[] = [header];

  for (let i = 0; i < dataset.wavelengths.length; i += 1) {
    const wl = dataset.wavelengths[i];
    if (wl < options.minNm || wl > options.maxNm) continue;
    const cols = [String(wl)];
    for (let sIdx = 0; sIdx < processed.length; sIdx += 1) {
      const val = processed[sIdx][i];
      cols.push(Number.isFinite(val) ? val.toFixed(5) : '');
    }
    rows.push(cols.join(','));
  }

  return rows.join('\n');
}

// Small exact linear system solver (Gaussian elimination with partial pivoting)
function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  if (n === 0) return [];
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col += 1) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r += 1) {
      const v = Math.abs(M[r][col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-12) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }
    const pivot = M[col][col];
    for (let r = col + 1; r < n; r += 1) {
      const factor = M[r][col] / pivot;
      for (let c = col; c <= n; c += 1) {
        M[r][c] -= factor * M[col][c];
      }
    }
  }

  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r -= 1) {
    let sum = M[r][n];
    for (let c = r + 1; c < n; c += 1) {
      sum -= M[r][c] * x[c];
    }
    x[r] = sum / M[r][r];
    if (!Number.isFinite(x[r])) return null;
  }
  return x;
}

/**
 * Exact non-negative linear least squares for up to 4 reference spectra
 * plus an optional unconstrained constant or linear baseline:
 *   y(λ) ≈ Σ_{j=1..k} w_j * R_j(λ) + baseline + slope * u(λ),  w_j >= 0
 */
export function deconvolveMixture(
  wavelengths: number[],
  mixtureValues: number[],
  references: DeconvolutionReference[],
  options: { minNm: number; maxNm: number; includeBaseline: boolean; includeLinearDrift?: boolean }
): DeconvolutionResult | null {
  if (references.length === 0 || references.length > 4) return null;

  const indices: number[] = [];
  for (let i = 0; i < wavelengths.length; i += 1) {
    if (wavelengths[i] >= options.minNm && wavelengths[i] <= options.maxNm) {
      indices.push(i);
    }
  }
  if (indices.length < 3) return null;

  const wls = indices.map((i) => wavelengths[i]);
  const y = indices.map((i) => mixtureValues[i]);
  const R = references.map((ref) => indices.map((i) => ref.values[i]));
  const k = references.length;
  const n = y.length;
  const wlMid = 0.5 * (wls[0] + wls[n - 1]);
  const wlHalf = Math.max(1, 0.5 * (wls[n - 1] - wls[0]));
  const uNorm = wls.map((wl) => (wl - wlMid) / wlHalf);

  let bestSse = Infinity;
  let bestWeights = new Array<number>(k).fill(0);
  let bestBaseline = 0;
  let bestSlope = 0;

  const useConst = options.includeBaseline || Boolean(options.includeLinearDrift);
  const useSlope = Boolean(options.includeLinearDrift);

  // Evaluate all 2^k active reference subsets for exact global NNLS optimum
  const maskLimit = 1 << k;
  for (let mask = 0; mask < maskLimit; mask += 1) {
    const active: number[] = [];
    for (let j = 0; j < k; j += 1) {
      if ((mask & (1 << j)) !== 0) active.push(j);
    }
    const cols: number[][] = active.map((j) => R[j]);
    if (useConst) {
      cols.push(new Array<number>(n).fill(1));
    }
    if (useSlope) {
      cols.push(uNorm);
    }
    const p = cols.length;
    let sol: number[] = [];
    if (p > 0) {
      const ata: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
      const aty: number[] = new Array<number>(p).fill(0);
      for (let a = 0; a < p; a += 1) {
        let sY = 0;
        for (let i = 0; i < n; i += 1) sY += cols[a][i] * y[i];
        aty[a] = sY;
        for (let b = a; b < p; b += 1) {
          let sAB = 0;
          for (let i = 0; i < n; i += 1) sAB += cols[a][i] * cols[b][i];
          ata[a][b] = sAB;
          ata[b][a] = sAB;
        }
      }
      const solved = solveLinearSystem(ata, aty);
      if (!solved) continue;
      sol = solved;
    }

    // Check non-negativity on reference weights (baseline/slope may be any sign)
    let feasible = true;
    const weights = new Array<number>(k).fill(0);
    for (let idx = 0; idx < active.length; idx += 1) {
      if (sol[idx] < -1e-9) {
        feasible = false;
        break;
      }
      weights[active[idx]] = Math.max(0, sol[idx]);
    }
    if (!feasible) continue;

    const baseline = useConst ? sol[active.length] || 0 : 0;
    const slope = useSlope ? sol[active.length + (useConst ? 1 : 0)] || 0 : 0;
    let sse = 0;
    for (let i = 0; i < n; i += 1) {
      let pred = baseline + slope * uNorm[i];
      for (let j = 0; j < k; j += 1) pred += weights[j] * R[j][i];
      const diff = y[i] - pred;
      sse += diff * diff;
    }

    if (sse < bestSse) {
      bestSse = sse;
      bestWeights = weights;
      bestBaseline = baseline;
      bestSlope = slope;
    }
  }

  const fitted = new Array<number>(n);
  const residual = new Array<number>(n);
  const componentCurves: number[][] = Array.from({ length: k }, () => new Array<number>(n));
  let yMean = 0;
  for (let i = 0; i < n; i += 1) yMean += y[i];
  yMean /= n;

  let sst = 0;
  let sse = 0;
  for (let i = 0; i < n; i += 1) {
    let pred = bestBaseline + bestSlope * uNorm[i];
    for (let j = 0; j < k; j += 1) {
      const comp = bestWeights[j] * R[j][i];
      componentCurves[j][i] = comp;
      pred += comp;
    }
    fitted[i] = pred;
    residual[i] = y[i] - pred;
    sse += residual[i] * residual[i];
    const dy = y[i] - yMean;
    sst += dy * dy;
  }

  const r2 = sst > 1e-12 ? Math.max(0, Math.min(1, 1 - sse / sst)) : 1;
  const rmse = Math.sqrt(sse / n);

  const concentrationsMm = bestWeights.map((w, j) => {
    const rc = references[j].refConcMm;
    return typeof rc === 'number' && Number.isFinite(rc) && rc > 0 ? w * rc : null;
  });

  const weightSum = bestWeights.reduce((acc, w) => acc + w, 0);
  const fractionsPct = bestWeights.map((w) => (weightSum > 1e-9 ? (w / weightSum) * 100 : 0));

  return {
    weights: bestWeights,
    concentrationsMm,
    fractionsPct,
    baseline: bestBaseline,
    slope: bestSlope,
    r2,
    rmse,
    fitted,
    residual,
    componentCurves,
    wavelengths: wls,
    measured: y,
  };
}

export type DilutionSampleStatus = 'in_range' | 'dilute' | 'serial_dilute' | 'too_dilute' | 'no_signal';

export interface DilutionSampleInput {
  id: string;
  name: string;
  currentAu: number | null;
  referenceWl: number | null;
}

export interface DilutionStepRecipe {
  factor: number;
  sampleUl: number;
  solventUl: number;
}

export interface DilutionSamplePlan {
  id: string;
  name: string;
  currentAu: number | null;
  referenceWl: number | null;
  status: DilutionSampleStatus;
  /** Valid [min, max] dilution factor interval keeping predicted AU strictly inside [targetMinAu, targetMaxAu] */
  validFactorRange: [number, number] | null;
  /** Recommended dilution factor (1 = undiluted) */
  recommendedFactor: number;
  /** Predicted absorbance after applying recommendedFactor */
  predictedAu: number | null;
  /** Single-step pipetting recipe for finalVolumeUl */
  sampleUl: number;
  solventUl: number;
  /** Populated when single-step sampleUl < minPipetteUl */
  serialSteps: [DilutionStepRecipe, DilutionStepRecipe] | null;
  note: string;
}

export interface UniformDilutionSummary {
  /** Best single factor to apply across all samples */
  factor: number;
  /** True if this single factor puts 100% of measurable samples strictly inside [targetMinAu, targetMaxAu] */
  coversAll: boolean;
  /** Exact valid intersection interval across all measurable samples, when non-empty */
  commonRange: [number, number] | null;
  inRangeCount: number;
  tooHighCount: number;
  tooLowCount: number;
  noSignalCount: number;
  totalMeasurable: number;
  sampleUl: number;
  solventUl: number;
  serialSteps: [DilutionStepRecipe, DilutionStepRecipe] | null;
}

export interface DilutionPlanOptions {
  /** Strict lower absorbance bound (defaults to the window the whole UV section shares) */
  targetMinAu?: number;
  /** Strict upper absorbance bound (defaults to the window the whole UV section shares) */
  targetMaxAu?: number;
  /** Target final diluted volume per well in µL (default 300 µL) */
  finalVolumeUl?: number;
  /** Minimum reliable pipette transfer volume in µL before recommending 2-step serial dilution (default 10 µL) */
  minPipetteUl?: number;
  /** Snap factors to clean lab ratios when inside the strict [min, max] window (default true) */
  snapToNice?: boolean;
}

export interface DilutionPlanResult {
  targetMinAu: number;
  targetMaxAu: number;
  targetMidAu: number;
  finalVolumeUl: number;
  minPipetteUl: number;
  rows: DilutionSamplePlan[];
  uniform: UniformDilutionSummary | null;
  counts: {
    inRange: number;
    dilute: number;
    serial: number;
    tooDilute: number;
    noSignal: number;
  };
}

const NICE_DILUTION_LADDER = [
  1, 1.2, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4, 5, 6, 7.5, 8, 10, 12, 15, 20, 25, 30, 40, 50, 60, 75, 80, 100, 120, 150,
  200, 250, 300, 400, 500, 750, 1000,
];

function roundVol(v: number): number {
  return Math.round(v * 10) / 10;
}

function roundFactor(f: number): number {
  if (f >= 50) return Math.round(f);
  if (f >= 10) return Math.round(f * 10) / 10;
  return Math.round(f * 100) / 100;
}

function pickFactorInWindow(minF: number, maxF: number, idealF: number, snapToNice: boolean): number {
  const lo = Math.max(1, minF);
  const hi = Math.max(lo, maxF);
  const target = Math.max(lo, Math.min(hi, idealF));
  const eps = 1e-9;

  if (snapToNice) {
    let bestNice: number | null = null;
    let bestDist = Infinity;
    for (const f of NICE_DILUTION_LADDER) {
      if (f + eps >= lo && f - eps <= hi) {
        const dist = Math.abs(Math.log(f) - Math.log(target));
        if (dist < bestDist) {
          bestDist = dist;
          bestNice = f;
        }
      }
    }
    if (bestNice !== null) return bestNice;
  }

  // Try 1-decimal rounding first, then 2-decimal, always staying strictly inside [lo, hi]
  const r1 = Math.round(target * 10) / 10;
  if (r1 + eps >= lo && r1 - eps <= hi) return r1;
  const r2 = Math.round(target * 100) / 100;
  if (r2 + eps >= lo && r2 - eps <= hi) return r2;
  return roundFactor(lo + (hi - lo) * 0.5);
}

function buildSerialRecipe(
  factor: number,
  finalVolumeUl: number,
  minPipetteUl: number
): [DilutionStepRecipe, DilutionStepRecipe] | null {
  if (factor <= 1 || finalVolumeUl / factor >= minPipetteUl - 1e-6) return null;
  const maxStepFactor = Math.max(1.5, finalVolumeUl / Math.max(1, minPipetteUl));
  const root = Math.sqrt(factor);

  // Pick a clean first-step factor near sqrt(factor) that keeps both transfers >= minPipetteUl when feasible
  let step1 = root;
  let bestScore = Infinity;
  for (const f of NICE_DILUTION_LADDER) {
    if (f <= 1 || f >= factor) continue;
    const s2 = factor / f;
    if (f <= maxStepFactor + 1e-6 && s2 <= maxStepFactor + 1e-6) {
      const dist = Math.abs(Math.log(f) - Math.log(root));
      if (dist < bestScore) {
        bestScore = dist;
        step1 = f;
      }
    }
  }
  if (!Number.isFinite(bestScore)) {
    step1 = Math.max(2, roundFactor(root));
  }
  const step2 = roundFactor(factor / step1);
  const s1Sample = roundVol(finalVolumeUl / step1);
  const s1Solvent = roundVol(Math.max(0, finalVolumeUl - s1Sample));
  const s2Sample = roundVol(finalVolumeUl / step2);
  const s2Solvent = roundVol(Math.max(0, finalVolumeUl - s2Sample));
  return [
    { factor: step1, sampleUl: s1Sample, solventUl: s1Solvent },
    { factor: step2, sampleUl: s2Sample, solventUl: s2Solvent },
  ];
}

/**
 * Computes per-sample and single-uniform-plate dilution factors to bring UV-Vis absorbances
 * strictly into [targetMinAu, targetMaxAu], complete with pipetting volumes.
 */
export function computeDilutionPlan(
  samples: DilutionSampleInput[],
  options?: DilutionPlanOptions
): DilutionPlanResult {
  const rawMin = options?.targetMinAu ?? DEFAULT_TARGET_MIN_AU;
  const rawMax = options?.targetMaxAu ?? DEFAULT_TARGET_MAX_AU;
  const targetMinAu = Math.max(0.05, Math.min(rawMin, rawMax - 0.05));
  const targetMaxAu = Math.max(targetMinAu + 0.05, rawMax);
  const targetMidAu = (targetMinAu + targetMaxAu) / 2;
  const finalVolumeUl = Math.max(20, options?.finalVolumeUl ?? 300);
  const minPipetteUl = Math.max(0.5, options?.minPipetteUl ?? 10);
  const snapToNice = options?.snapToNice ?? true;

  const counts = { inRange: 0, dilute: 0, serial: 0, tooDilute: 0, noSignal: 0 };

  const rows: DilutionSamplePlan[] = samples.map((sp) => {
    const au = sp.currentAu;
    if (au === null || !Number.isFinite(au) || au <= 0.01) {
      counts.noSignal += 1;
      return {
        id: sp.id,
        name: sp.name,
        currentAu: au,
        referenceWl: sp.referenceWl,
        status: 'no_signal',
        validFactorRange: null,
        recommendedFactor: 1,
        predictedAu: au,
        sampleUl: roundVol(finalVolumeUl),
        solventUl: 0,
        serialSteps: null,
        note: 'No usable signal (blank / empty)',
      };
    }

    if (au < targetMinAu - 1e-6) {
      counts.tooDilute += 1;
      return {
        id: sp.id,
        name: sp.name,
        currentAu: au,
        referenceWl: sp.referenceWl,
        status: 'too_dilute',
        validFactorRange: null,
        recommendedFactor: 1,
        predictedAu: au,
        sampleUl: roundVol(finalVolumeUl),
        solventUl: 0,
        serialSteps: null,
        note: `Below ${targetMinAu.toFixed(2)} AU — use undiluted`,
      };
    }

    if (au <= targetMaxAu + 1e-6) {
      counts.inRange += 1;
      return {
        id: sp.id,
        name: sp.name,
        currentAu: au,
        referenceWl: sp.referenceWl,
        status: 'in_range',
        validFactorRange: [1, roundFactor(au / targetMinAu)],
        recommendedFactor: 1,
        predictedAu: au,
        sampleUl: roundVol(finalVolumeUl),
        solventUl: 0,
        serialSteps: null,
        note: 'Already in target range',
      };
    }

    // au > targetMaxAu: compute strict [minF, maxF] window
    const minF = au / targetMaxAu;
    const maxF = au / targetMinAu;
    const idealF = au / targetMidAu;
    const factor = pickFactorInWindow(minF, maxF, idealF, snapToNice);
    const sampleUl = roundVol(finalVolumeUl / factor);
    const solventUl = roundVol(Math.max(0, finalVolumeUl - sampleUl));
    const serialSteps = buildSerialRecipe(factor, finalVolumeUl, minPipetteUl);
    const predictedAu = au / factor;

    if (serialSteps) {
      counts.serial += 1;
    } else {
      counts.dilute += 1;
    }

    return {
      id: sp.id,
      name: sp.name,
      currentAu: au,
      referenceWl: sp.referenceWl,
      status: serialSteps ? 'serial_dilute' : 'dilute',
      validFactorRange: [roundFactor(minF), roundFactor(maxF)],
      recommendedFactor: factor,
      predictedAu,
      sampleUl,
      solventUl,
      serialSteps,
      note: serialSteps
        ? `2-step serial (${serialSteps[0].factor}× then ${serialSteps[1].factor}×; 1-step needs ${sampleUl} µL < ${minPipetteUl} µL)`
        : `${sampleUl} µL sample + ${solventUl} µL solvent`,
    };
  });

  // Compute optimal SINGLE UNIFORM plate dilution factor across all measurable samples
  const measurable = samples.filter((s) => s.currentAu !== null && Number.isFinite(s.currentAu) && s.currentAu > 0.01);
  const noSignalCount = samples.length - measurable.length;
  let uniform: UniformDilutionSummary | null = null;

  if (measurable.length > 0) {
    let commonLow = 1;
    let commonHigh = Infinity;
    for (const s of measurable) {
      const au = s.currentAu as number;
      commonLow = Math.max(commonLow, au / targetMaxAu);
      commonHigh = Math.min(commonHigh, au / targetMinAu);
    }

    let bestFactor = 1;
    let coversAll = false;
    let commonRange: [number, number] | null = null;

    if (commonLow <= commonHigh + 1e-9 && commonHigh >= 1 - 1e-9) {
      const lo = Math.max(1, commonLow);
      const hi = Math.max(lo, commonHigh);
      commonRange = [roundFactor(lo), roundFactor(hi)];
      bestFactor = pickFactorInWindow(lo, hi, Math.sqrt(lo * hi), snapToNice);
      coversAll = true;
    } else {
      // Search candidate factors to maximize samples strictly inside [targetMinAu, targetMaxAu]
      const maxAu = Math.max(...measurable.map((s) => s.currentAu as number));
      const candidateSet = new Set<number>([1]);
      for (const f of NICE_DILUTION_LADDER) {
        if (f <= Math.max(2, (maxAu / targetMinAu) * 1.1)) candidateSet.add(f);
      }
      for (const s of measurable) {
        const au = s.currentAu as number;
        if (au / targetMaxAu >= 1) candidateSet.add(roundFactor(au / targetMaxAu + 0.005));
        if (au / targetMidAu >= 1) candidateSet.add(roundFactor(au / targetMidAu));
        if (au / targetMinAu >= 1) candidateSet.add(Math.max(1, roundFactor(au / targetMinAu - 0.005)));
      }

      let bestInRange = -1;
      let bestTooHigh = Infinity;
      let bestErr = Infinity;
      let bestIsNice = false;

      for (const f of candidateSet) {
        if (f < 1) continue;
        let inR = 0;
        let hiC = 0;
        let logErr = 0;
        for (const s of measurable) {
          const pred = (s.currentAu as number) / f;
          if (pred >= targetMinAu - 1e-6 && pred <= targetMaxAu + 1e-6) {
            inR += 1;
            logErr += Math.abs(Math.log(pred) - Math.log(targetMidAu));
          } else if (pred > targetMaxAu + 1e-6) {
            hiC += 1;
          }
        }
        const meanErr = inR > 0 ? logErr / inR : Infinity;
        const isNice = NICE_DILUTION_LADDER.includes(f);
        const better =
          inR > bestInRange ||
          (inR === bestInRange && hiC < bestTooHigh) ||
          (inR === bestInRange && hiC === bestTooHigh && isNice && !bestIsNice && Math.abs(meanErr - bestErr) < 0.08) ||
          (inR === bestInRange && hiC === bestTooHigh && isNice === bestIsNice && meanErr < bestErr);
        if (better) {
          bestInRange = inR;
          bestTooHigh = hiC;
          bestErr = meanErr;
          bestIsNice = isNice;
          bestFactor = f;
        }
      }
    }

    let inRangeCount = 0;
    let tooHighCount = 0;
    let tooLowCount = 0;
    for (const s of measurable) {
      const pred = (s.currentAu as number) / bestFactor;
      if (pred >= targetMinAu - 1e-6 && pred <= targetMaxAu + 1e-6) inRangeCount += 1;
      else if (pred > targetMaxAu + 1e-6) tooHighCount += 1;
      else tooLowCount += 1;
    }

    const sampleUl = roundVol(finalVolumeUl / bestFactor);
    const solventUl = roundVol(Math.max(0, finalVolumeUl - sampleUl));
    const serialSteps = buildSerialRecipe(bestFactor, finalVolumeUl, minPipetteUl);

    uniform = {
      factor: bestFactor,
      coversAll,
      commonRange,
      inRangeCount,
      tooHighCount,
      tooLowCount,
      noSignalCount,
      totalMeasurable: measurable.length,
      sampleUl,
      solventUl,
      serialSteps,
    };
  }

  return {
    targetMinAu,
    targetMaxAu,
    targetMidAu,
    finalVolumeUl,
    minPipetteUl,
    rows,
    uniform,
    counts,
  };
}

