import type { RobotPlatePreset } from '../engine/predictor/backendClient';

export const ROW_LETTERS = 'ABCDEFGHIJKLMNOP';

export interface PlateFormatOption {
  id: string;
  name: string;
  plateSlot: 0 | 1 | 2;
  rows: number;
  cols: number;
  defaultZ: number;
  isBuiltIn: boolean;
  preset?: RobotPlatePreset;
}

export interface CornerGeometryCheck {
  valid: boolean;
  colPitchMm: number;
  rowPitchMm: number;
  angleDeg: number;
  oppositeCornerXY: [number, number];
  oppositeLabel: string;
  expectedStandardPitchMm: number | null;
  pitchStatus: 'ok' | 'warn' | 'invalid';
  pitchNote: string;
}

export function rowLetter(rowIdx: number): string {
  return ROW_LETTERS[rowIdx] || `R${rowIdx + 1}`;
}

export function formatWellCode(wellIdx: number, cols: number): string {
  const safeCols = Math.max(1, cols);
  const r = Math.floor(wellIdx / safeCols);
  const c = (wellIdx % safeCols) + 1;
  return `${rowLetter(r)}${c}`;
}

export function parseWellCode(code: string, rows: number, cols: number): number | null {
  const clean = code.trim().toUpperCase();
  if (!clean) return null;
  const match = clean.match(/^([A-P])\s*(\d{1,2})$/);
  if (match) {
    const r = ROW_LETTERS.indexOf(match[1]);
    const c = parseInt(match[2], 10) - 1;
    if (r >= 0 && r < rows && c >= 0 && c < cols) {
      return r * cols + c;
    }
    return null;
  }
  if (/^\d+$/.test(clean)) {
    const n = parseInt(clean, 10);
    if (n >= 0 && n < rows * cols) return n;
  }
  return null;
}

export function buildPlateFormatOptions(
  plateSlot: 0 | 1 | 2,
  presets: RobotPlatePreset[] = []
): PlateFormatOption[] {
  const opts: PlateFormatOption[] = [
    {
      id: 'default_54',
      name: '54-vial rack (6×9 · built-in)',
      plateSlot,
      rows: 6,
      cols: 9,
      defaultZ: 2100,
      isBuiltIn: true,
    },
  ];
  for (const p of presets) {
    if (p.plateSlot === plateSlot) {
      opts.push({
        id: p.id,
        name: `${p.name} (${p.rows}×${p.cols})`,
        plateSlot,
        rows: p.rows,
        cols: p.cols,
        defaultZ: p.defaultZ,
        isBuiltIn: false,
        preset: p,
      });
    }
  }
  return opts;
}

export function resolvePlateFormat(
  plateSlot: 0 | 1 | 2,
  presetId: string,
  presets: RobotPlatePreset[] = []
): PlateFormatOption {
  const list = buildPlateFormatOptions(plateSlot, presets);
  return list.find((o) => o.id === presetId) || list[0];
}

export function analyzeThreeCorners(
  rows: number,
  cols: number,
  a1: [number, number],
  tr: [number, number],
  bl: [number, number]
): CornerGeometryCheck {
  const safeRows = Math.max(1, Math.min(16, Math.round(rows)));
  const safeCols = Math.max(1, Math.min(24, Math.round(cols)));
  const colSpan = Math.hypot(tr[0] - a1[0], tr[1] - a1[1]);
  const rowSpan = Math.hypot(bl[0] - a1[0], bl[1] - a1[1]);
  const colPitchMm = safeCols > 1 ? colSpan / (safeCols - 1) : 0;
  const rowPitchMm = safeRows > 1 ? rowSpan / (safeRows - 1) : 0;

  let angleDeg = 0;
  if (safeCols > 1) {
    const dx = tr[0] - a1[0];
    const dy = tr[1] - a1[1];
    angleDeg =
      Math.abs(dx) >= Math.abs(dy)
        ? (Math.atan2(dy, Math.abs(dx)) * 180) / Math.PI
        : (Math.atan2(dx, Math.abs(dy)) * 180) / Math.PI;
  }

  const oppX = a1[0] + (tr[0] - a1[0]) + (bl[0] - a1[0]);
  const oppY = a1[1] + (tr[1] - a1[1]) + (bl[1] - a1[1]);
  const oppositeLabel = `${rowLetter(safeRows - 1)}${safeCols}`;

  let expectedStandardPitchMm: number | null = null;
  if (safeRows === 8 && safeCols === 12) expectedStandardPitchMm = 9.0;
  else if (safeRows === 4 && safeCols === 6) expectedStandardPitchMm = 19.3;
  else if (safeRows === 6 && safeCols === 8) expectedStandardPitchMm = 13.08;

  const colOk = safeCols <= 1 || (colPitchMm >= 2.0 && colPitchMm <= 80.0);
  const rowOk = safeRows <= 1 || (rowPitchMm >= 2.0 && rowPitchMm <= 80.0);
  const coordsOk =
    [a1[0], a1[1], tr[0], tr[1], bl[0], bl[1]].every(
      (n) => Number.isFinite(n) && n >= -600 && n <= 600
    );

  if (!coordsOk || !colOk || !rowOk) {
    return {
      valid: false,
      colPitchMm,
      rowPitchMm,
      angleDeg,
      oppositeCornerXY: [Number(oppX.toFixed(2)), Number(oppY.toFixed(2))],
      oppositeLabel,
      expectedStandardPitchMm,
      pitchStatus: 'invalid',
      pitchNote:
        'Move to A1, top-right, and bottom-left corners first — well gap must be between 2 and 80 mm.',
    };
  }

  let pitchStatus: 'ok' | 'warn' = 'ok';
  let pitchNote = `Auto-calculated gap: ${colPitchMm.toFixed(2)} mm across × ${rowPitchMm.toFixed(2)} mm down`;
  if (expectedStandardPitchMm !== null) {
    const maxDiff = Math.max(
      Math.abs(colPitchMm - expectedStandardPitchMm),
      Math.abs(rowPitchMm - expectedStandardPitchMm)
    );
    if (maxDiff > 1.0) {
      pitchStatus = 'warn';
      pitchNote = `Standard ${safeRows}×${safeCols} plates are ~${expectedStandardPitchMm} mm, but your corners give ${colPitchMm.toFixed(2)} × ${rowPitchMm.toFixed(2)} mm — double-check corners or dry-run ${oppositeLabel}.`;
    } else {
      pitchNote = `Matches standard ${safeRows}×${safeCols} spacing (~${expectedStandardPitchMm} mm): ${colPitchMm.toFixed(2)} × ${rowPitchMm.toFixed(2)} mm.`;
    }
  } else if (safeRows > 1 && safeCols > 1 && Math.abs(colPitchMm - rowPitchMm) > 2.5) {
    pitchStatus = 'warn';
    pitchNote = `Row gap (${rowPitchMm.toFixed(2)} mm) and column gap (${colPitchMm.toFixed(2)} mm) differ — verify with a dry-run move to ${oppositeLabel}.`;
  }

  return {
    valid: true,
    colPitchMm,
    rowPitchMm,
    angleDeg,
    oppositeCornerXY: [Number(oppX.toFixed(2)), Number(oppY.toFixed(2))],
    oppositeLabel,
    expectedStandardPitchMm,
    pitchStatus,
    pitchNote,
  };
}

/**
 * Generates ordered destination well indices starting at `startDstIdx`
 * in either row-major (A1, A2, ...) or column-major (A1, B1, ...) order.
 */
export function buildDestinationSequence(
  dstRows: number,
  dstCols: number,
  startDstIdx: number,
  fillOrder: 'row' | 'col'
): number[] {
  const total = dstRows * dstCols;
  const ordered: number[] = [];
  if (fillOrder === 'row') {
    for (let i = 0; i < total; i += 1) ordered.push(i);
  } else {
    for (let c = 0; c < dstCols; c += 1) {
      for (let r = 0; r < dstRows; r += 1) {
        ordered.push(r * dstCols + c);
      }
    }
  }
  const startPos = ordered.indexOf(startDstIdx);
  if (startPos <= 0) return ordered;
  return ordered.slice(startPos);
}

export function buildTransferPairs(
  selectedSrcWells: number[],
  srcRows: number,
  srcCols: number,
  dstRows: number,
  dstCols: number,
  useSamePosition: boolean,
  startDstIdx: number,
  fillOrder: 'row' | 'col'
): {
  pairs: Array<[number, number]>;
  overflowCount: number;
} {
  const sameShape = srcRows === dstRows && srcCols === dstCols;
  if (sameShape && useSamePosition) {
    const pairs: Array<[number, number]> = selectedSrcWells.map((w) => [w, w]);
    return { pairs, overflowCount: 0 };
  }
  const seq = buildDestinationSequence(dstRows, dstCols, startDstIdx, fillOrder);
  const count = Math.min(selectedSrcWells.length, seq.length);
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < count; i += 1) {
    pairs.push([selectedSrcWells[i], seq[i]]);
  }
  return {
    pairs,
    overflowCount: Math.max(0, selectedSrcWells.length - seq.length),
  };
}

export type TransferMappingMode = 'layout' | 'transpose' | 'serial' | 'custom';
export type ReplicateLayout = 'row' | 'col' | 'stamp';

export interface FlexibleTransferOptions {
  mode: TransferMappingMode;
  startDstIdx: number;
  fillOrder: 'row' | 'col';
  replicates: 1 | 2 | 3 | 4;
  replicateLayout: ReplicateLayout;
  trimSelectionOffset: boolean;
  customPairs?: Array<[number, number]>;
}

export interface FlexibleTransferResult {
  pairs: Array<[number, number]>;
  overflowCount: number;
  overflowSrcWells: number[];
}

export function buildFlexibleTransferPairs(
  selectedSrcWells: number[],
  srcRows: number,
  srcCols: number,
  dstRows: number,
  dstCols: number,
  opts: FlexibleTransferOptions
): FlexibleTransferResult {
  const srcTotal = srcRows * srcCols;
  const dstTotal = dstRows * dstCols;
  const reps = Math.max(1, Math.min(4, Math.round(opts.replicates || 1)));

  if (opts.mode === 'custom') {
    const seen = new Set<string>();
    const pairs: Array<[number, number]> = [];
    for (const [sw, dw] of opts.customPairs || []) {
      if (sw >= 0 && sw < srcTotal && dw >= 0 && dw < dstTotal) {
        const key = `${sw}:${dw}`;
        if (!seen.has(key)) {
          seen.add(key);
          pairs.push([sw, dw]);
        }
      }
    }
    return { pairs, overflowCount: 0, overflowSrcWells: [] };
  }

  const validSrc = selectedSrcWells.filter((w) => w >= 0 && w < srcTotal);
  if (validSrc.length === 0) {
    return { pairs: [], overflowCount: 0, overflowSrcWells: [] };
  }

  if (opts.mode === 'serial') {
    const seq = buildDestinationSequence(dstRows, dstCols, opts.startDstIdx, opts.fillOrder);
    const pairs: Array<[number, number]> = [];
    const overflowSrcSet = new Set<number>();
    let seqPos = 0;
    let overflowCount = 0;

    for (const sw of validSrc) {
      for (let r = 0; r < reps; r += 1) {
        if (seqPos < seq.length) {
          pairs.push([sw, seq[seqPos]]);
          seqPos += 1;
        } else {
          overflowCount += 1;
          overflowSrcSet.add(sw);
        }
      }
    }
    return {
      pairs,
      overflowCount,
      overflowSrcWells: Array.from(overflowSrcSet),
    };
  }

  // Grid-preserving modes: 'layout' (same orientation) or 'transpose' (rows <-> cols)
  const startR = Math.floor(opts.startDstIdx / Math.max(1, dstCols));
  const startC = opts.startDstIdx % Math.max(1, dstCols);

  let originR = 0;
  let originC = 0;
  let blockRows = srcRows;
  let blockCols = srcCols;

  if (opts.trimSelectionOffset) {
    let minR = srcRows;
    let maxR = 0;
    let minC = srcCols;
    let maxC = 0;
    for (const sw of validSrc) {
      const r = Math.floor(sw / srcCols);
      const c = sw % srcCols;
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
      if (c < minC) minC = c;
      if (c > maxC) maxC = c;
    }
    originR = minR;
    originC = minC;
    blockRows = Math.max(1, maxR - minR + 1);
    blockCols = Math.max(1, maxC - minC + 1);
  }

  const isTranspose = opts.mode === 'transpose';
  const effBlockRows = isTranspose ? blockCols : blockRows;
  const effBlockCols = isTranspose ? blockRows : blockCols;

  const pairs: Array<[number, number]> = [];
  const seen = new Set<string>();
  const overflowSrcSet = new Set<number>();
  let overflowCount = 0;

  const pushIfFits = (sw: number, dr: number, dc: number) => {
    if (dr >= 0 && dr < dstRows && dc >= 0 && dc < dstCols) {
      const dw = dr * dstCols + dc;
      const key = `${sw}:${dw}`;
      if (!seen.has(key)) {
        seen.add(key);
        pairs.push([sw, dw]);
      }
    } else {
      overflowCount += 1;
      overflowSrcSet.add(sw);
    }
  };

  if (reps > 1 && opts.replicateLayout === 'stamp') {
    const availCols = Math.max(0, dstCols - startC);
    const copiesX = Math.max(1, Math.floor(availCols / Math.max(1, effBlockCols)));
    for (let k = 0; k < reps; k += 1) {
      const tileC = k % copiesX;
      const tileR = Math.floor(k / copiesX);
      const baseR = startR + tileR * effBlockRows;
      const baseC = startC + tileC * effBlockCols;
      for (const sw of validSrc) {
        const sr = Math.floor(sw / srcCols) - originR;
        const sc = (sw % srcCols) - originC;
        const relR = isTranspose ? sc : sr;
        const relC = isTranspose ? sr : sc;
        pushIfFits(sw, baseR + relR, baseC + relC);
      }
    }
  } else {
    for (const sw of validSrc) {
      const sr = Math.floor(sw / srcCols) - originR;
      const sc = (sw % srcCols) - originC;
      const relR = isTranspose ? sc : sr;
      const relC = isTranspose ? sr : sc;
      for (let rep = 0; rep < reps; rep += 1) {
        const dr =
          reps > 1 && opts.replicateLayout === 'col'
            ? startR + relR * reps + rep
            : startR + relR;
        const dc =
          reps > 1 && opts.replicateLayout === 'row'
            ? startC + relC * reps + rep
            : startC + relC;
        pushIfFits(sw, dr, dc);
      }
    }
  }

  return {
    pairs,
    overflowCount,
    overflowSrcWells: Array.from(overflowSrcSet),
  };
}

export interface PlacementAnchor {
  label: string;
  dstIdx: number;
}

/**
 * Generates helpful 1-click destination anchor shortcuts (e.g., Q1–Q4 for 24->96,
 * or Top-Left / Center / Bottom-Right for 54->96, or Left/Right half for 48->96 transposed).
 */
export function buildPlacementAnchors(
  blockRows: number,
  blockCols: number,
  dstRows: number,
  dstCols: number
): PlacementAnchor[] {
  if (blockRows > dstRows || blockCols > dstCols) {
    return [{ label: 'A1', dstIdx: 0 }];
  }
  const maxR = dstRows - blockRows;
  const maxC = dstCols - blockCols;
  if (maxR === 0 && maxC === 0) return [];

  // Exact 2x2 quadrant fit (e.g. 24-well 4x6 into 96-well 8x12)
  if (blockRows * 2 === dstRows && blockCols * 2 === dstCols) {
    return [
      { label: `Q1 (${formatWellCode(0, dstCols)})`, dstIdx: 0 },
      { label: `Q2 (${formatWellCode(blockCols, dstCols)})`, dstIdx: blockCols },
      { label: `Q3 (${formatWellCode(blockRows * dstCols, dstCols)})`, dstIdx: blockRows * dstCols },
      {
        label: `Q4 (${formatWellCode(blockRows * dstCols + blockCols, dstCols)})`,
        dstIdx: blockRows * dstCols + blockCols,
      },
    ];
  }

  // Exact left/right halves (e.g. 48-well transposed 8x6 into 96-well 8x12)
  if (blockRows === dstRows && blockCols * 2 === dstCols) {
    return [
      { label: `Left (${formatWellCode(0, dstCols)})`, dstIdx: 0 },
      { label: `Right (${formatWellCode(blockCols, dstCols)})`, dstIdx: blockCols },
    ];
  }

  // Exact top/bottom halves (e.g. 4x12 into 8x12)
  if (blockCols === dstCols && blockRows * 2 === dstRows) {
    return [
      { label: `Top (${formatWellCode(0, dstCols)})`, dstIdx: 0 },
      { label: `Bottom (${formatWellCode(blockRows * dstCols, dstCols)})`, dstIdx: blockRows * dstCols },
    ];
  }

  const anchors: PlacementAnchor[] = [];
  const addUnique = (label: string, r: number, c: number) => {
    const idx = r * dstCols + c;
    if (!anchors.some((a) => a.dstIdx === idx)) {
      anchors.push({ label: `${label} (${formatWellCode(idx, dstCols)})`, dstIdx: idx });
    }
  };

  addUnique('Top-Left', 0, 0);
  if (maxC > 0) addUnique('Top-Right', 0, maxC);
  if (maxR > 0) addUnique('Bottom-Left', maxR, 0);
  if (maxR > 0 && maxC > 0) {
    addUnique('Center', Math.floor(maxR / 2), Math.floor(maxC / 2));
    addUnique('Bottom-Right', maxR, maxC);
  }
  return anchors;
}
