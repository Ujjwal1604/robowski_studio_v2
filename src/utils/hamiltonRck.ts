/**
 * Parser for Hamilton VENUS / Instinct V (Vantage) custom labware rack (.rck) files.
 *
 * Extracts plate geometry (rows, columns, X/Y well-to-well spacing, outer dimensions,
 * and A1 offset) so Robowski Studio's New Plate Setup can pre-fill the layout and
 * compute exact expected corner positions once A1 is aligned on Robowski's deck.
 *
 * Supports:
 *  - Classic Hamilton HxCfgFil / VENUS text & control-byte delimited .rck files
 *  - INI / key=value .rck exports
 *  - XML-based Instinct V / Vantage .rck files
 *  - Coordinate-list .rck files (Cntr.1.x / Cntr.1.y ... Cntr.N.x / Cntr.N.y)
 */

export interface HamiltonRckData {
  fileName: string;
  plateName: string;
  rows: number;
  cols: number;
  /** Well-to-well spacing across columns (A1 -> A2) in mm */
  colPitchMm: number;
  /** Well-to-well spacing down rows (A1 -> B1) in mm */
  rowPitchMm: number;
  /** Outer footprint dimensions (mm), if present in the .rck file */
  dimDxMm: number | null;
  dimDyMm: number | null;
  dimDzMm: number | null;
  /** Offset of first well (A1) relative to rack origin (mm), if present */
  originOffsetXMm: number | null;
  originOffsetYMm: number | null;
  /** True when pitch/grid was inferred from per-well Cntr.N.x/y coordinates */
  inferredFromCoords: boolean;
  /** Non-fatal notes (e.g. if pitch fell back to standard ANSI/SLAS) */
  warnings: string[];
}

export type HamiltonRckParseResult =
  | { ok: true; data: HamiltonRckData }
  | { ok: false; error: string };

function cleanFileNameToPlateName(fileName: string): string {
  const base = fileName
    .replace(/^.*[\\/]/, '')
    .replace(/\.(rck|rckx|xml|txt)$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return base || 'Hamilton Plate';
}

function defaultPitchFallback(rows: number, cols: number): number {
  if (rows === 8 && cols === 12) return 9.0;
  if (rows === 16 && cols === 24) return 4.5;
  if (rows === 4 && cols === 6) return 19.3;
  if (rows === 6 && cols === 8) return 13.08;
  if (rows === 6 && cols === 9) return 14.0;
  if (cols >= 10) return 9.0;
  if (cols >= 7) return 13.0;
  return 18.0;
}

/** Cluster sorted numeric coordinates within `tol` mm and return cluster medians. */
function clusterCoords(values: number[], tol = 0.2): number[] {
  if (values.length === 0) return [];
  const sorted = [...values].sort((a, b) => a - b);
  const clusters: number[][] = [[sorted[0]]];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = clusters[clusters.length - 1];
    if (Math.abs(sorted[i] - cur[cur.length - 1]) <= tol) {
      cur.push(sorted[i]);
    } else {
      clusters.push([sorted[i]]);
    }
  }
  return clusters.map((c) => c[Math.floor(c.length / 2)]);
}

function medianStep(sortedCenters: number[]): number | null {
  if (sortedCenters.length < 2) return null;
  const diffs: number[] = [];
  for (let i = 1; i < sortedCenters.length; i += 1) {
    const d = Math.abs(sortedCenters[i] - sortedCenters[i - 1]);
    if (d >= 1.0 && d <= 80.0) diffs.push(d);
  }
  if (diffs.length === 0) return null;
  diffs.sort((a, b) => a - b);
  return Number(diffs[Math.floor(diffs.length / 2)].toFixed(3));
}

function parseFiniteNum(raw: string | undefined | null): number | null {
  if (!raw) return null;
  const normalized = raw.trim().replace(',', '.');
  if (!/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(normalized)) return null;
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

/**
 * Extract key -> value pairs from Hamilton HxCfgFil / VENUS / INI text formats.
 *
 * Hamilton HxCfgFil3 files typically look like:
 *   HxCfgFil3 ...
 *   DataDef,HxCfgFil,3,...
 *   Columns<sep>12
 *   Rows<sep>8
 *   Bgn2BgnX<sep>9
 *   Bgn2BgnY<sep>9
 *   Dim.Dx<sep>127.76
 *   Cntr.1.x<sep>14.38
 * where <sep> may be spaces, tabs, '=', ':', or control/high bytes (0x01, 0x86, etc.),
 * sometimes with an integer type code (e.g. `1` or `2` or `3`) between key and value.
 */
function extractKeyValues(raw: string): {
  nums: Record<string, number>;
  strs: Record<string, string>;
  cntrCoords: Array<{ idx: number; x?: number; y?: number }>;
} {
  const nums: Record<string, number> = {};
  const strs: Record<string, string> = {};
  const cntrMap = new Map<number, { idx: number; x?: number; y?: number }>();

  // Replace binary/control separators (common in Hamilton HxCfgFil: 0x00..0x1f except \r\n\t, and 0x80..0x9f like 0x86)
  // with a clean field separator so regexes can parse every key/value reliably.
  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00a7]+/g, ' | ');

  // 1) Line-by-line key=value or key <sep> value parsing
  const lines = cleaned.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Split on '|' (from control bytes) or '=' or whitespace
    // Pattern A: KEY = VALUE
    const eqMatch = trimmed.match(/^([A-Za-z][A-Za-z0-9_.-]{1,48})\s*[:=]\s*(.+)$/);
    if (eqMatch) {
      const k = eqMatch[1];
      const v = eqMatch[2].replace(/\s*\|.*$/, '').trim().replace(/^["']|["']$/g, '');
      const kLow = k.toLowerCase();
      const num = parseFiniteNum(v);
      if (num !== null && nums[kLow] === undefined) nums[kLow] = num;
      if (v && strs[kLow] === undefined) strs[kLow] = v;
    }

    // Pattern B: HxCfgFil tokenized segments: Key | [optional type digit 1..9] | Value
    // Also supports space/tab separated: `Bgn2BgnX   9.0` or `Columns  12`
    const tokens = trimmed
      .split(/\s*\|\s*|\t+|(?:\s{2,})/)
      .map((t) => t.trim())
      .filter(Boolean);

    if (tokens.length >= 2) {
      for (let i = 0; i < tokens.length - 1; i += 1) {
        const keyCand = tokens[i];
        if (!/^[A-Za-z][A-Za-z0-9_.-]{1,48}$/.test(keyCand)) continue;
        const kLow = keyCand.toLowerCase();
        // Skip single-digit Hamilton type indicator (e.g. "1", "2", "3", "4") if followed by actual value
        let valCand = tokens[i + 1];
        if (
          /^[0-9]$/.test(valCand) &&
          i + 2 < tokens.length &&
          /^-?\d+(?:\.\d+)?$/.test(tokens[i + 2]) &&
          !['rows', 'columns', 'cols', 'stagger', 'orientation'].includes(kLow)
        ) {
          valCand = tokens[i + 2];
        }
        const num = parseFiniteNum(valCand);
        if (num !== null && nums[kLow] === undefined) {
          nums[kLow] = num;
        } else if (
          valCand &&
          valCand.length <= 120 &&
          !/^[0-9]$/.test(valCand) &&
          strs[kLow] === undefined
        ) {
          strs[kLow] = valCand.replace(/^["']|["']$/g, '');
        }
      }
    }

    // Pattern C: simple two-token space-separated line `Key 12.5`
    const spMatch = trimmed.match(/^([A-Za-z][A-Za-z0-9_.-]{1,48})\s+(-?\d+(?:[.,]\d+)?)$/);
    if (spMatch) {
      const kLow = spMatch[1].toLowerCase();
      const num = parseFiniteNum(spMatch[2]);
      if (num !== null && nums[kLow] === undefined) nums[kLow] = num;
    }
  }

  // 2) Targeted scan across the whole cleaned text for well-known Hamilton numeric keys
  //    (catches inline/comma/binary-packed HxCfgFil3 records like `Bgn2BgnX,1,9.0` or `Columns | 12`)
  const knownNumKeys = [
    'Columns',
    'Cols',
    'NumberOfColumns',
    'ColCount',
    'Rows',
    'NumberOfRows',
    'RowCount',
    'Bgn2BgnX',
    'Bgn2BgnY',
    'PitchX',
    'PitchY',
    'ColumnDistance',
    'RowDistance',
    'WellDistanceX',
    'WellDistanceY',
    'Dx',
    'Dy',
    'Dim.Dx',
    'Dim.Dy',
    'Dim.Dz',
    'DimX',
    'DimY',
    'DimZ',
    'SizeX',
    'SizeY',
    'SizeZ',
    'Bgn.x',
    'Bgn.y',
    'Cntr.1.x',
    'Cntr.1.y',
    'Cntr.1.dx',
    'Cntr.1.dy',
    'FirstWellX',
    'FirstWellY',
  ];

  for (const key of knownNumKeys) {
    const kLow = key.toLowerCase();
    if (nums[kLow] !== undefined) continue;
    const escaped = key.replace(/\./g, '\\.');
    // Match XML tag <Key>num</Key> OR Key [sep] [optional HxCfg type byte 1..4 sep] num
    const xmlRe = new RegExp(`<${escaped}[^>]*>\\s*(-?\\d+(?:[.,]\\d+)?)\\s*</${escaped}>`, 'i');
    const xmlM = raw.match(xmlRe);
    if (xmlM) {
      const n = parseFiniteNum(xmlM[1]);
      if (n !== null) {
        nums[kLow] = n;
        continue;
      }
    }

    const kvRe = new RegExp(
      `(?:^|[^A-Za-z0-9_.])` +
        escaped +
        `(?:\\s*[=:,|]\\s*|\\s+)(?:(?:[1-4])\\s*[,|]\\s*)?(-?\\d+(?:[.,]\\d+)?)`,
      'i'
    );
    const kvM = cleaned.match(kvRe);
    if (kvM) {
      const n = parseFiniteNum(kvM[1]);
      if (n !== null) nums[kLow] = n;
    }
  }

  // 3) Targeted scan for XML or key-value plate Name / Description
  const strKeys = ['RackName', 'LabwareName', 'Description', 'Name'];
  for (const key of strKeys) {
    const kLow = key.toLowerCase();
    if (strs[kLow]) continue;
    const xmlM = raw.match(new RegExp(`<${key}[^>]*>\\s*([^<]{2,100})\\s*</${key}>`, 'i'));
    if (xmlM && xmlM[1].trim()) {
      strs[kLow] = xmlM[1].trim();
    }
  }

  // 4) Scan explicit container coordinates Cntr.<n>.x / Cntr.<n>.y (for custom coordinate-list racks)
  const cntrRe = /\bCntr\.(\d+)\.(x|y)(?:\s*[=:,|]\s*|\s+)(?:[1-4]\s*[,|]\s*)?(-?\d+(?:[.,]\d+)?)/gi;
  let m: RegExpExecArray | null;
  while ((m = cntrRe.exec(cleaned)) !== null) {
    const idx = Number(m[1]);
    const axis = m[2].toLowerCase() as 'x' | 'y';
    const val = parseFiniteNum(m[3]);
    if (!Number.isFinite(idx) || val === null) continue;
    const entry = cntrMap.get(idx) || { idx };
    entry[axis] = val;
    cntrMap.set(idx, entry);
  }

  return {
    nums,
    strs,
    cntrCoords: Array.from(cntrMap.values()),
  };
}

function firstNum(nums: Record<string, number>, keys: string[]): number | null {
  for (const k of keys) {
    const v = nums[k.toLowerCase()];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

export function parseHamiltonRck(rawContent: string, fileName = 'plate.rck'): HamiltonRckParseResult {
  if (!rawContent || !rawContent.trim()) {
    return { ok: false, error: 'The selected .rck file is empty.' };
  }

  const { nums, strs, cntrCoords } = extractKeyValues(rawContent);
  const warnings: string[] = [];

  let rowsRaw = firstNum(nums, ['Rows', 'NumberOfRows', 'RowCount']);
  let colsRaw = firstNum(nums, ['Columns', 'Cols', 'NumberOfColumns', 'ColCount']);
  let colPitchRaw = firstNum(nums, ['Bgn2BgnX', 'ColumnDistance', 'PitchX', 'WellDistanceX', 'Cntr.1.dx', 'Dx']);
  let rowPitchRaw = firstNum(nums, ['Bgn2BgnY', 'RowDistance', 'PitchY', 'WellDistanceY', 'Cntr.1.dy', 'Dy']);

  const dimDx = firstNum(nums, ['Dim.Dx', 'DimX', 'SizeX']);
  const dimDy = firstNum(nums, ['Dim.Dy', 'DimY', 'SizeY']);
  const dimDz = firstNum(nums, ['Dim.Dz', 'DimZ', 'SizeZ']);
  const originX = firstNum(nums, ['Bgn.x', 'Cntr.1.x', 'FirstWellX']);
  const originY = firstNum(nums, ['Bgn.y', 'Cntr.1.y', 'FirstWellY']);

  // Infer from explicit Cntr.N.x / Cntr.N.y coordinate lists if available
  let inferredFromCoords = false;
  const xs = cntrCoords.map((c) => c.x).filter((v): v is number => typeof v === 'number');
  const ys = cntrCoords.map((c) => c.y).filter((v): v is number => typeof v === 'number');

  if (xs.length >= 2 || ys.length >= 2) {
    const xClusters = clusterCoords(xs);
    const yClusters = clusterCoords(ys);
    if ((colsRaw === null || colsRaw < 1) && xClusters.length >= 1) {
      colsRaw = xClusters.length;
      inferredFromCoords = true;
    }
    if ((rowsRaw === null || rowsRaw < 1) && yClusters.length >= 1) {
      rowsRaw = yClusters.length;
      inferredFromCoords = true;
    }
    const stepX = medianStep(xClusters);
    const stepY = medianStep(yClusters);
    if ((colPitchRaw === null || Math.abs(colPitchRaw) < 0.5) && stepX !== null) {
      colPitchRaw = stepX;
      inferredFromCoords = true;
    }
    if ((rowPitchRaw === null || Math.abs(rowPitchRaw) < 0.5) && stepY !== null) {
      rowPitchRaw = stepY;
      inferredFromCoords = true;
    }
  }

  // Guard against invalid/corrupted binary files where nothing recognizable was found
  if (rowsRaw === null && colsRaw === null) {
    return {
      ok: false,
      error:
        'Could not find Rows/Columns or well coordinates in this file. Make sure it is a Hamilton .rck (text/XML) labware file.',
    };
  }

  const rows = Math.max(1, Math.min(16, Math.round(rowsRaw ?? 1)));
  const cols = Math.max(1, Math.min(24, Math.round(colsRaw ?? 1)));

  if ((rowsRaw ?? 1) > 16 || (colsRaw ?? 1) > 24) {
    warnings.push(
      `Grid ${Math.round(rowsRaw ?? 1)}×${Math.round(colsRaw ?? 1)} exceeded Robowski's 16×24 calibration limit and was clamped to ${rows}×${cols}.`
    );
  }

  let colPitchMm =
    colPitchRaw !== null && Math.abs(colPitchRaw) >= 1.0 && Math.abs(colPitchRaw) <= 80.0
      ? Number(Math.abs(colPitchRaw).toFixed(3))
      : null;
  let rowPitchMm =
    rowPitchRaw !== null && Math.abs(rowPitchRaw) >= 1.0 && Math.abs(rowPitchRaw) <= 80.0
      ? Number(Math.abs(rowPitchRaw).toFixed(3))
      : null;

  if (colPitchMm === null && rowPitchMm !== null) {
    colPitchMm = rowPitchMm;
    warnings.push(`Column spacing was not specified; matched row spacing (${rowPitchMm} mm).`);
  } else if (rowPitchMm === null && colPitchMm !== null) {
    rowPitchMm = colPitchMm;
    warnings.push(`Row spacing was not specified; matched column spacing (${colPitchMm} mm).`);
  } else if (colPitchMm === null && rowPitchMm === null) {
    const fb = defaultPitchFallback(rows, cols);
    colPitchMm = fb;
    rowPitchMm = fb;
    warnings.push(
      `Well spacing (Bgn2BgnX/Y) was not present in this .rck file; defaulted to ${fb} mm standard pitch.`
    );
  }

  // Prefer clean human description/name if present and not generic Hamilton boilerplate
  const candidateName = strs['rackname'] || strs['labwarename'] || strs['description'] || strs['name'] || '';
  const genericNoise = /^(hxcfgfil|rack|data|default|container|1|0)$/i.test(candidateName.trim());
  const plateName =
    candidateName && !genericNoise && candidateName.length >= 2 && candidateName.length <= 64
      ? candidateName.trim()
      : cleanFileNameToPlateName(fileName);

  return {
    ok: true,
    data: {
      fileName: fileName.replace(/^.*[\\/]/, ''),
      plateName,
      rows,
      cols,
      colPitchMm,
      rowPitchMm,
      dimDxMm: dimDx !== null && dimDx > 5 && dimDx < 500 ? Number(dimDx.toFixed(2)) : null,
      dimDyMm: dimDy !== null && dimDy > 5 && dimDy < 500 ? Number(dimDy.toFixed(2)) : null,
      dimDzMm: dimDz !== null && dimDz > 1 && dimDz < 300 ? Number(dimDz.toFixed(2)) : null,
      originOffsetXMm: originX !== null ? Number(originX.toFixed(2)) : null,
      originOffsetYMm: originY !== null ? Number(originY.toFixed(2)) : null,
      inferredFromCoords,
      warnings,
    },
  };
}
