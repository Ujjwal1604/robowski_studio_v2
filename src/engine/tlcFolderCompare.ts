// Robowski Studio - Compare two plates straight from densitogram folders (get_lanes.py output).
//
// A folder of lane_<id>_densitogram.csv files has the lane curves but no origin or solvent front, so
// no Rf scale. For each lane and channel the app turns the R,G,B rows into its own channel curve (the
// same formula as for photos), finds the origin and the front on the curve, then smooths those across
// each half of the plate (all lanes of a half share one pencil line and one solvent front), and puts the
// curve on the Rf grid the app's own exports use. The result is a normal plate dataset, so the existing
// reproducibility scores and slide figures work on it unchanged.
import type { TlcChannelKey } from '../types';
import type { PipelineLane, TlcChannelNorm, TlcPlateDataset } from './tlcAnalysisPipeline';
import { labCurvesFromFiles } from './tlcLabCurves';
import {
  containerOfLane,
  detectFrontDetailed,
  detectOriginDetailed,
  laneTraceOnRfGrid,
  movingAvg,
  TLC_SIGNAL,
  wellLabel,
} from './tlcLanes';
import { labRgbToProfile } from './tlcVision2d';

const CHANNELS: TlcChannelKey[] = ['UV254', 'UV366', 'White'];
/** Lanes per plate half in the standard 6 x 9 layout (lane ids 0..26 and 27..53). */
const HALF = 27;

export interface FolderLaneGeometry {
  laneId: number;
  rows: number;
  origin: number;
  front: number;
  /** Origin/front found on this lane's own curve (false = taken from the plate-half fit). */
  originOwn: boolean;
  frontOwn: boolean;
}

export interface FolderPlate {
  dataset: TlcPlateDataset;
  method: string;
  laneCount: number;
  geometry: FolderLaneGeometry[];
  /** Lanes whose origin or front had to come from the plate-half fit. */
  fittedLanes: number;
  /** Lanes skipped because no origin/front could be placed. */
  skippedLanes: number[];
}

/**
 * Origin and front of one lane: what the channels agree on. Scores are not comparable between
 * channels (UV366 can score a spot edge higher than another channel's real front), so the
 * position found by the most channels wins: the median of the channel detections.
 */
function laneOriginFront(
  profiles: Partial<Record<TlcChannelKey, number[]>>,
  frontWindow?: FrontWindow | null
): {
  origin: number | null;
  originScore: number;
  front: number | null;
  frontScore: number;
} {
  const os: number[] = [];
  const fs: number[] = [];
  for (const ch of CHANNELS) {
    const p = profiles[ch];
    if (!p) continue;
    const sign = TLC_SIGNAL[ch].sign;
    const o = detectOriginDetailed(p, sign);
    if (o.pos > 0 && o.score > 0) os.push(o.pos);
    const f = frontWindow
      ? detectFrontDetailed(p, sign, undefined, frontWindow.hi, frontWindow.lo)
      : detectFrontDetailed(p, sign);
    if (f.pos > 0 && f.score > 0) fs.push(f.pos);
  }
  const consensus = (v: number[]): { pos: number | null; votes: number } => {
    if (!v.length) return { pos: null, votes: 0 };
    const s = [...v].sort((a, b) => a - b);
    const m = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
    // With two channels that disagree, neither is trusted on its own (the plate fit decides).
    const votes = s.filter((x) => Math.abs(x - m) <= 8).length;
    return { pos: votes >= Math.min(2, s.length) ? m : null, votes };
  };
  const o = consensus(os);
  const f = consensus(fs);
  return { origin: o.pos, originScore: o.votes, front: f.pos, frontScore: f.votes };
}

/** Rows of a lane where the solvent front is searched: near the drawn stop line of its plate half. */
interface FrontWindow {
  lo: number;
  hi: number;
}

/**
 * The drawn stop line of one plate half. On these plates two pencil lines border the middle label
 * strip and each half is run up to its own line (sometimes a little short or past it, never past the
 * other line). The line is the first sharp dip, counted from the origin side, in the last 15 % of the
 * lanes' median Visible curve (UV 254 nm if there is no Visible photo): the label writing beyond it is
 * further from the origin and so is not taken. Null when no dip is found.
 */
export function drawnStopLine(curves: number[][]): number | null {
  if (curves.length < 3) return null;
  const med = movingAvg(medianCurve(curves), 7);
  const n = med.length;
  const lo = Math.floor(0.85 * n);
  const hi = Math.floor(0.995 * n);
  const depth = (r: number) => {
    const w = med.slice(Math.max(0, r - 30), r + 31).sort((a, b) => a - b);
    return w[w.length >> 1] - med[r];
  };
  const dips: Array<{ r: number; d: number }> = [];
  for (let r = lo; r < hi; r += 1) {
    let isMin = true;
    for (let k = Math.max(0, r - 6); k <= Math.min(n - 1, r + 6); k += 1) if (med[k] < med[r]) isMin = false;
    const d = depth(r);
    if (isMin && d > 0) dips.push({ r, d });
  }
  if (!dips.length) return null;
  const deepest = Math.max(...dips.map((x) => x.d));
  return dips.find((x) => x.d >= 0.5 * deepest)!.r;
}

/**
 * Where to look for the front of a half: from about 1 cm short of the drawn line to about 0.6 cm past
 * it (rows scale with the lane: the origin-to-line distance is about 8 cm). Without it the finder can take
 * a row of recurring spots or a band far down the plate as the front.
 */
function frontWindowFor(halfLanes: Array<{ profiles: Partial<Record<TlcChannelKey, number[]>> }>): FrontWindow | null {
  const pick = (ch: TlcChannelKey) => halfLanes.map((l) => l.profiles[ch]).filter((p): p is number[] => !!p);
  const white = pick('White');
  const curves = white.length >= 3 ? white : pick('UV254');
  const line = drawnStopLine(curves);
  if (line == null) return null;
  const n = Math.min(...curves.map((c) => c.length));
  return { lo: Math.max(4, Math.round(line - 0.1 * n)), hi: Math.min(n - 4, Math.round(line + 0.06 * n)) };
}

/** Row-wise median of several equally long curves (spots in single lanes drop out, plate-wide lines stay). */
function medianCurve(curves: number[][]): number[] {
  const n = Math.min(...curves.map((c) => c.length));
  const out = new Array<number>(n);
  const buf = new Array<number>(curves.length);
  for (let i = 0; i < n; i += 1) {
    for (let k = 0; k < curves.length; k += 1) buf[k] = curves[k][i];
    const s = buf.slice(0, curves.length).sort((a, b) => a - b);
    out[i] = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  }
  return out;
}

/** Lanes per block when finding the origin and front lines (small, so an uneven front is followed). */
const BLOCK = 3;

/**
 * Origin and front lines of one plate half: found on the median curve of each small block of
 * neighbouring lanes (where the pencil line and the solvent front stand out and single spots wash
 * out), blocks that disagree with their neighbours dropped, then joined block to block so both a
 * tilted plate and an unevenly run front are followed.
 */
function blockFits(
  lanes: Array<{ id: number; profiles: Partial<Record<TlcChannelKey, number[]>> }>,
  u: (id: number) => number,
  frontWindow?: FrontWindow | null
): { o: ((u: number) => number) | null; f: ((u: number) => number) | null } {
  const sorted = [...lanes].sort((a, b) => a.id - b.id);
  if (sorted.length < 2) return { o: null, f: null };
  const blockCount = Math.max(1, Math.round(sorted.length / BLOCK));
  const oPts: Array<{ u: number; y: number }> = [];
  const fPts: Array<{ u: number; y: number }> = [];
  for (let b = 0; b < blockCount; b += 1) {
    const block = sorted.slice(Math.floor((b * sorted.length) / blockCount), Math.floor(((b + 1) * sorted.length) / blockCount));
    if (!block.length) continue;
    const profiles: Partial<Record<TlcChannelKey, number[]>> = {};
    for (const ch of CHANNELS) {
      const cs = block.map((l) => l.profiles[ch]).filter((p): p is number[] => !!p);
      if (cs.length) profiles[ch] = cs.length === 1 ? cs[0] : medianCurve(cs);
    }
    const det = laneOriginFront(profiles, frontWindow);
    const bu = block.reduce((s, l) => s + u(l.id), 0) / block.length;
    if (det.origin != null) oPts.push({ u: bu, y: det.origin });
    if (det.front != null) fPts.push({ u: bu, y: det.front });
  }
  return { o: joinPoints(dropOddPoints(oPts)), f: joinPoints(dropOddPoints(fPts)) };
}

/** Drops block positions far (> 40 px) from the median of their neighbours (2 on each side). */
function dropOddPoints(pts: Array<{ u: number; y: number }>): Array<{ u: number; y: number }> {
  if (pts.length < 3) return pts;
  return pts.filter((p, i) => {
    const nb = pts.filter((_, j) => j !== i && Math.abs(j - i) <= 2).map((q) => q.y).sort((a, b) => a - b);
    if (nb.length < 2) return true;
    const m = nb.length % 2 ? nb[(nb.length - 1) / 2] : (nb[nb.length / 2 - 1] + nb[nb.length / 2]) / 2;
    return Math.abs(p.y - m) <= 40;
  });
}

/** Joins points left to right with straight pieces; flat beyond the outermost points. */
function joinPoints(pts: Array<{ u: number; y: number }>): ((u: number) => number) | null {
  if (!pts.length) return null;
  const s = [...pts].sort((a, b) => a.u - b.u);
  return (x: number) => {
    if (x <= s[0].u) return s[0].y;
    if (x >= s[s.length - 1].u) return s[s.length - 1].y;
    for (let i = 1; i < s.length; i += 1) {
      if (x <= s[i].u) {
        const t = (x - s[i - 1].u) / Math.max(1e-9, s[i].u - s[i - 1].u);
        return s[i - 1].y + t * (s[i].y - s[i - 1].y);
      }
    }
    return s[s.length - 1].y;
  };
}
/** Origin and front lines of one plate half, as rows at the left end, middle and right end (u = -1, 0, 1). */
export interface HalfLines {
  origin: [number, number, number] | null;
  front: [number, number, number] | null;
}

interface ScannedLane {
  id: number;
  rows: number;
  profiles: Partial<Record<TlcChannelKey, number[]>>;
  origin: number | null;
  front: number | null;
}

/** A folder read once: the lane curves, each lane's own origin/front and the automatic half lines. */
export interface FolderScan {
  method: string;
  lanes: ScannedLane[];
  autoLines: [HalfLines, HalfLines];
}

const laneU = (id: number) => ((id % HALF) - (HALF - 1) / 2) / ((HALF - 1) / 2);
const halfOf = (id: number) => (id < HALF ? 0 : 1);

/** Reads a picked folder (its files as text): curves per lane and channel, detections, automatic lines. */
export function scanFolder(files: Array<{ name: string; text: string }>, method = 'mean'): FolderScan {
  const { curves } = labCurvesFromFiles(files, method);
  const ids = Object.keys(curves.lanes)
    .map(Number)
    .filter((id) => id >= 0 && id < 2 * HALF)
    .sort((a, b) => a - b);
  const read = ids.map((id) => {
    const l = curves.lanes[id];
    const profiles: Partial<Record<TlcChannelKey, number[]>> = {};
    for (const ch of CHANNELS) {
      const rgb = l.rgb[ch];
      if (rgb) profiles[ch] = labRgbToProfile(rgb, l.rows, l.rows, ch, l.angle ?? 0);
    }
    return { id, rows: l.rows, profiles };
  });
  const windows = [0, 1].map((h) => frontWindowFor(read.filter((l) => halfOf(l.id) === h)));
  const lanes: ScannedLane[] = read.map((l) => {
    const d = laneOriginFront(l.profiles, windows[halfOf(l.id)]);
    return { ...l, origin: d.origin, front: d.front };
  });
  const fits = [0, 1].map((h) => blockFits(lanes.filter((l) => halfOf(l.id) === h), laneU, windows[h]));
  const autoLines = [0, 1].map((h) => {
    const rows = lanes.find((l) => halfOf(l.id) === h)?.rows ?? lanes[0]?.rows ?? 1;
    const clamp = (v: number) => Math.round(Math.max(0, Math.min(rows - 1, v)));
    // A half where a line could not be found borrows the other half's (same plate, same run).
    const o = fits[h].o ?? fits[1 - h].o;
    const f = fits[h].f ?? fits[1 - h].f;
    const at = (fn: ((u: number) => number) | null): [number, number, number] | null =>
      fn ? [clamp(fn(-1)), clamp(fn(0)), clamp(fn(1))] : null;
    return { origin: at(o), front: at(f) };
  }) as [HalfLines, HalfLines];
  return { method, lanes, autoLines };
}

/**
 * Builds the comparable plate from a scan. `lines` (per half) replaces the automatic lines, e.g. after
 * the user moved them. Each lane keeps its own origin/front when within `tolerancePx` of the line.
 */
export function buildFolderPlate(
  scan: FolderScan,
  label: string,
  opts: { lines?: Partial<[HalfLines | null, HalfLines | null]>; tolerancePx?: number } = {}
): FolderPlate {
  const geometry: FolderLaneGeometry[] = [];
  for (const half of [0, 1] as const) {
    const user = opts.lines?.[half] ?? null;
    const lines = user ?? scan.autoLines[half];
    const tol = opts.tolerancePx ?? (user ? 6 : 10);
    const lineFn = (v: [number, number, number] | null) =>
      v ? joinPoints([{ u: -1, y: v[0] }, { u: 0, y: v[1] }, { u: 1, y: v[2] }]) : null;
    const oFit = lineFn(lines.origin);
    const fFit = lineFn(lines.front);
    for (const l of scan.lanes.filter((x) => halfOf(x.id) === half)) {
      const clampRow = (v: number | null) => (v == null ? null : Math.max(0, Math.min(l.rows - 1, v)));
      const oF = clampRow(oFit ? oFit(laneU(l.id)) : null);
      const fF = clampRow(fFit ? fFit(laneU(l.id)) : null);
      const originOwn = l.origin != null && (oF == null || Math.abs(l.origin - oF) <= tol);
      const frontOwn = l.front != null && (fF == null || Math.abs(l.front - fF) <= tol);
      const origin = originOwn ? l.origin! : oF;
      const front = frontOwn ? l.front! : fF;
      if (origin == null || front == null) continue;
      geometry.push({ laneId: l.id, rows: l.rows, origin: Math.round(origin), front: Math.round(front), originOwn, frontOwn });
    }
  }

  const lanes: PipelineLane[] = [];
  const skipped: number[] = [];
  const channels = new Set<TlcChannelNorm>();
  for (const l of scan.lanes) {
    const g = geometry.find((x) => x.laneId === l.id);
    if (!g || !(g.front > g.origin + 20)) {
      skipped.push(l.id);
      continue;
    }
    const traceByChannel: Partial<Record<TlcChannelNorm, number[]>> = {};
    for (const ch of CHANNELS) {
      const p = l.profiles[ch];
      if (!p) continue;
      const tr = laneTraceOnRfGrid(p, TLC_SIGNAL[ch].sign, g.origin, g.front);
      if (tr) {
        traceByChannel[ch] = tr;
        channels.add(ch);
      }
    }
    const containerId = containerOfLane(l.id);
    lanes.push({
      well: wellLabel(containerId),
      containerId,
      laneId: l.id,
      reactionIndex: null,
      reagents: {},
      solventUl: null,
      originPx: g.origin,
      frontPx: g.front,
      spanPx: g.front - g.origin,
      spotsByChannel: {},
      traceByChannel,
    });
  }

  return {
    dataset: {
      id: `folder:${label}`,
      label,
      sourceFile: label,
      format: 'csv',
      plateNumber: 1,
      setName: scan.method,
      channels: CHANNELS.filter((c) => channels.has(c)) as TlcChannelNorm[],
      reagentCodes: [],
      reagentNames: {},
      lanes,
    },
    method: scan.method,
    laneCount: lanes.length,
    geometry,
    fittedLanes: geometry.filter((g) => !g.originOwn || !g.frontOwn).length,
    skippedLanes: skipped,
  };
}

/** One step: read a folder and build the plate with the automatic lines. */
export function folderToPlate(
  files: Array<{ name: string; text: string }>,
  label: string,
  opts: { method?: string; tolerancePx?: number } = {}
): FolderPlate {
  return buildFolderPlate(scanFolder(files, opts.method || 'mean'), label, { tolerancePx: opts.tolerancePx });
}

/**
 * Picture of the plate rebuilt from its curves, for checking the origin and front lines: per lane a
 * column of grey values (dark = spot), `height` rows from lane start (bottom) to lane end (top).
 */
export function folderPlatePicture(
  scan: FolderScan,
  height = 220,
  channel: TlcChannelKey = 'UV254'
): { half: 0 | 1; laneId: number; values: number[] }[] {
  const all: number[] = [];
  const cols = scan.lanes.map((l) => {
    const p = l.profiles[channel] ?? l.profiles.White ?? l.profiles.UV366 ?? [];
    const sign = TLC_SIGNAL[l.profiles[channel] ? channel : l.profiles.White ? 'White' : 'UV366'].sign;
    const v: number[] = [];
    for (let k = 0; k < height; k += 1) {
      const a = Math.floor((k / height) * p.length);
      const b = Math.max(a + 1, Math.floor(((k + 1) / height) * p.length));
      let s = 0;
      for (let i = a; i < b && i < p.length; i += 1) s += p[i];
      // Spot = dark, whatever the channel's polarity.
      v.push((sign < 0 ? 1 : -1) * (s / Math.max(1, Math.min(b, p.length) - a)));
    }
    all.push(...v);
    return { half: halfOf(l.id) as 0 | 1, laneId: l.id, values: v };
  });
  const sorted = all.filter(Number.isFinite).sort((x, y) => x - y);
  const lo = sorted[Math.floor(sorted.length * 0.02)] ?? 0;
  const hi = sorted[Math.floor(sorted.length * 0.98)] ?? 1;
  return cols.map((c) => ({ ...c, values: c.values.map((x) => Math.max(0, Math.min(1, (x - lo) / Math.max(1e-6, hi - lo)))) }));
}