// Robowski Studio - TLC spot-detection ground-truth harness
//
// 1. EXPORT (browser): for every lane the user has verified (lane.customSpots set — including an
//    empty list for "no spots"), capture the exact analysis-ready lane strip each channel's detector
//    sees, plus the plate-level detector inputs (histogram stats, near-front background), the
//    origin/front used, and the verified spot positions.
// 2. REPLAY (browser or Node): rebuild each lane's profile + 2D metrics from the stored pixels with
//    the same `analyzeLaneStripRgb` the app uses, run any registered detector, and score it against
//    the verified spots (precision / recall / F1 and Rf position error).
//
// Positions are compared in lane pixels (0 = origin end), so the score is independent of the
// edge-leveling Rf correction; Rf errors are |Δpos| / (front - origin).

import type {
  Lane2dMetrics,
  ProfileHistogramStats,
  TlcChannelKey,
  TlcLane,
  TlcSet,
  TlcSpot,
  TlcSpotDetectorMode,
} from '../types';
import {
  ALL_TLC_CHANNELS,
  TLC_SIGNAL,
  findSpots,
  getChannelFrontBandProfile,
  getChannelHistogram,
  mergeMultiChannelSpots,
  prepareLaneStripForAnalysis,
  tlcFront,
  tlcHalf,
  tlcOrigin,
  wellLabel,
  containerOfLane,
} from './tlcLanes';
import { analyzeLaneStripRgb } from './tlcVision2d';

export const TLC_GT_FORMAT = 'robowski-tlc-ground-truth';
export const TLC_GT_VERSION = 1;

// ---------------------------------------------------------------------------------------------
// File format
// ---------------------------------------------------------------------------------------------

export interface GtEncodedArray {
  dtype: 'u8' | 'f32';
  /** Number of elements */
  n: number;
  /** base64 of the little-endian element bytes */
  b64: string;
}

export interface GtChannelSample {
  /** Analysis-ready strip (RGB only, row 0 = front end / top, row L-1 = origin end), W x L x 3 */
  strip: GtEncodedArray;
  width: number;
  length: number;
  coreFraction: number;
  centerOffsets?: GtEncodedArray;
  /** Profile the app computed at export time — used to verify that replay reproduces the app exactly */
  profileCheck: GtEncodedArray;
  frontBandBg?: number[];
}

export interface GtLane {
  laneId: number;
  well: string;
  half: number;
  origin: number;
  front: number;
  /** True when origin came from a manual override (lane.zeroRf or set.originPx) */
  originManual: boolean;
  frontManual: boolean;
  /** Auto-detected origin/front (when cached by the app), for geometry error reporting */
  originAuto?: number | null;
  frontAuto?: number | null;
  radius: number;
  /** Verified spots (lane pixel positions, 0 = origin end). Empty = verified blank lane. */
  truth: Array<{ pos: number; rf: number; source?: string; channels?: TlcChannelKey[] }>;
  channels: Partial<Record<TlcChannelKey, GtChannelSample>>;
}

export interface GtPlate {
  setName: string;
  plateIndex: number;
  imageNames: Partial<Record<TlcChannelKey, string>>;
  histograms: Partial<Record<TlcChannelKey, ProfileHistogramStats>>;
  lanes: GtLane[];
}

export interface GtAppSettings {
  detectorMode: TlcSpotDetectorMode;
  spotProminence: number;
  minSpotWidthFrac?: number;
  coreFraction: number;
}

export interface GtFile {
  format: typeof TLC_GT_FORMAT;
  version: number;
  exportedAt: string;
  runName?: string;
  app: GtAppSettings;
  plates: GtPlate[];
}

// ---------------------------------------------------------------------------------------------
// Typed-array <-> base64
// ---------------------------------------------------------------------------------------------

function bytesToBase64(bytes: Uint8Array): string {
  const B = (globalThis as any).Buffer;
  if (B) return B.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CH)));
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const B = (globalThis as any).Buffer;
  if (B) {
    const buf = B.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function encodeArray(arr: ArrayLike<number>, dtype: 'u8' | 'f32'): GtEncodedArray {
  const typed = dtype === 'u8' ? Uint8Array.from(arr as ArrayLike<number>) : Float32Array.from(arr as ArrayLike<number>);
  const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
  return { dtype, n: typed.length, b64: bytesToBase64(bytes) };
}

export function decodeArray(enc: GtEncodedArray): Uint8Array | Float32Array {
  const bytes = base64ToBytes(enc.b64);
  // Copy into an aligned buffer (Buffer slices may be unaligned for Float32Array views)
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return enc.dtype === 'u8' ? copy : new Float32Array(copy.buffer, 0, enc.n);
}

/** RGBA strip -> RGB-only encoded array (alpha is always opaque for lane strips). */
export function encodeStrip(rgba: ArrayLike<number>, isFloat: boolean): GtEncodedArray {
  const px = Math.floor(rgba.length / 4);
  const rgb = isFloat ? new Float32Array(px * 3) : new Uint8Array(px * 3);
  for (let i = 0; i < px; i++) {
    rgb[i * 3] = rgba[i * 4];
    rgb[i * 3 + 1] = rgba[i * 4 + 1];
    rgb[i * 3 + 2] = rgba[i * 4 + 2];
  }
  return encodeArray(rgb, isFloat ? 'f32' : 'u8');
}

/** Encoded RGB strip -> RGBA array in the same element type analyzeLaneStripRgb received. */
export function decodeStrip(enc: GtEncodedArray): Uint8ClampedArray | Float32Array {
  const rgb = decodeArray(enc);
  const px = Math.floor(rgb.length / 3);
  const out = enc.dtype === 'f32' ? new Float32Array(px * 4) : new Uint8ClampedArray(px * 4);
  for (let i = 0; i < px; i++) {
    out[i * 4] = rgb[i * 3];
    out[i * 4 + 1] = rgb[i * 3 + 1];
    out[i * 4 + 2] = rgb[i * 3 + 2];
    out[i * 4 + 3] = 255;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Export (browser)
// ---------------------------------------------------------------------------------------------

/** Lanes the user has verified: any reaction lane whose spots were edited, accepted, or cleared. */
export function verifiedGroundTruthLanes(set: TlcSet): TlcLane[] {
  return (set.cfg?.lanes || []).filter(
    (l) => l.id >= 0 && l.id < 1000 && Array.isArray(l.customSpots)
  );
}

export interface BuildGtPlateOptions {
  set: TlcSet;
  plateIndex: number;
  coreFraction: number;
  getProfile: (set: TlcSet, key: TlcChannelKey, lane: TlcLane) => number[];
}

/**
 * Captures one plate slice's verified lanes. Must run where lane strips can be rendered (browser),
 * otherwise channels without float data are skipped.
 */
export function buildGroundTruthPlate(o: BuildGtPlateOptions): GtPlate {
  const { set, plateIndex, coreFraction, getProfile } = o;
  const channels = ALL_TLC_CHANNELS.filter((k) => !!set.imgs?.[k]);
  const histograms: GtPlate['histograms'] = {};
  const imageNames: GtPlate['imageNames'] = {};
  for (const ch of channels) {
    imageNames[ch] = set.imgs[ch]?.name;
    const h = getChannelHistogram(set, ch, getProfile);
    if (h) histograms[ch] = { ...h };
  }

  const lanes: GtLane[] = [];
  for (const lane of verifiedGroundTruthLanes(set)) {
    const half = tlcHalf(lane);
    const origin = tlcOrigin(set, lane, getProfile);
    const front = tlcFront(set, lane, getProfile);
    const originManual = (lane.zeroRf ?? 0) > 0 || (set.originPx ?? 0) > 0;
    const frontManual = (set.frontHalfPx?.[half] ?? 0) > 0 || (set.frontPx ?? 0) > 0;

    const chSamples: GtLane['channels'] = {};
    for (const ch of channels) {
      const prep = prepareLaneStripForAnalysis(set, ch, lane, coreFraction);
      if (!prep) continue;
      const profile = getProfile(set, ch, lane);
      const fBg = getChannelFrontBandProfile(set, ch, half, getProfile);
      chSamples[ch] = {
        strip: encodeStrip(prep.rgba, prep.rgba instanceof Float32Array),
        width: prep.width,
        length: prep.length,
        coreFraction: prep.coreFraction,
        ...(prep.centerOffsets ? { centerOffsets: encodeArray(prep.centerOffsets, 'f32') } : {}),
        profileCheck: encodeArray(profile, 'f32'),
        ...(fBg ? { frontBandBg: fBg.slice() } : {}),
      };
    }

    lanes.push({
      laneId: lane.id,
      well: wellLabel(containerOfLane(lane.id)),
      half,
      origin,
      front,
      originManual,
      frontManual,
      originAuto: set.originAutoByLane?.[lane.id] ?? set.originAuto?.[half] ?? null,
      frontAuto: set.frontAutoByLane?.[lane.id] ?? set.frontAuto?.[half] ?? null,
      radius: lane.spotRadius || 24,
      truth: (lane.customSpots || [])
        .map((s) => ({
          pos: s.pos,
          rf: s.rf,
          ...(s.source ? { source: s.source } : {}),
          ...(s.channels?.length ? { channels: s.channels.slice() } : {}),
        }))
        .sort((a, b) => a.pos - b.pos),
      channels: chSamples,
    });
  }

  return { setName: set.name || '', plateIndex, imageNames, histograms, lanes };
}

export function buildGroundTruthFile(
  plates: GtPlate[],
  app: GtAppSettings,
  runName?: string
): GtFile {
  return {
    format: TLC_GT_FORMAT,
    version: TLC_GT_VERSION,
    exportedAt: new Date().toISOString(),
    ...(runName ? { runName } : {}),
    app,
    plates,
  };
}

export function parseGroundTruthFile(text: string): GtFile {
  const obj = JSON.parse(text);
  if (!obj || obj.format !== TLC_GT_FORMAT) {
    throw new Error('Not a Robowski TLC ground-truth file');
  }
  if (obj.version > TLC_GT_VERSION) {
    throw new Error(`Ground-truth file version ${obj.version} is newer than this harness (${TLC_GT_VERSION})`);
  }
  return obj as GtFile;
}

// ---------------------------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------------------------

export interface GtChannelInput {
  key: TlcChannelKey;
  sign: number;
  profile: number[];
  lane2d: Lane2dMetrics;
  histogram?: ProfileHistogramStats;
  frontBandBg?: number[];
  /** Raw analysis-ready RGBA strip, for detectors that work on pixels directly */
  rgba: Uint8ClampedArray | Float32Array;
  width: number;
  length: number;
}

export interface GtLaneInput {
  laneId: number;
  well: string;
  origin: number;
  front: number;
  radius: number;
  channels: Partial<Record<TlcChannelKey, GtChannelInput>>;
}

export interface GtFidelity {
  /** Largest |replayed profile - exported profile| over all lanes/channels */
  maxAbsDiff: number;
  samples: number;
  worst?: { file: string; laneId: number; channel: TlcChannelKey; diff: number };
}

/** Rebuilds detector inputs for one lane from its stored pixels (same code path as the app). */
export function rebuildLaneInput(lane: GtLane, plate: GtPlate): { input: GtLaneInput; diffs: Array<[TlcChannelKey, number]> } {
  const channels: GtLaneInput['channels'] = {};
  const diffs: Array<[TlcChannelKey, number]> = [];
  for (const key of ALL_TLC_CHANNELS) {
    const s = lane.channels[key];
    if (!s) continue;
    const rgba = decodeStrip(s.strip);
    const centerOffsets = s.centerOffsets ? (decodeArray(s.centerOffsets) as Float32Array) : undefined;
    const { profile, metrics } = analyzeLaneStripRgb(
      rgba,
      s.width,
      s.length,
      key,
      s.coreFraction,
      false,
      centerOffsets
    );
    const check = decodeArray(s.profileCheck);
    let d = 0;
    const n = Math.min(check.length, profile.length);
    for (let i = 0; i < n; i++) d = Math.max(d, Math.abs(profile[i] - check[i]));
    if (check.length !== profile.length) d = Infinity;
    diffs.push([key, d]);
    channels[key] = {
      key,
      sign: TLC_SIGNAL[key].sign,
      profile,
      lane2d: metrics,
      histogram: plate.histograms[key],
      frontBandBg: s.frontBandBg,
      rgba,
      width: s.width,
      length: s.length,
    };
  }
  return {
    input: {
      laneId: lane.laneId,
      well: lane.well,
      origin: lane.origin,
      front: lane.front,
      radius: lane.radius,
      channels,
    },
    diffs,
  };
}

// ---------------------------------------------------------------------------------------------
// Detectors
// ---------------------------------------------------------------------------------------------

export interface GtDetectorParams {
  /** Detection threshold slider value (spotProminence in the app) */
  prominence: number;
  minSpotWidthFrac?: number;
}

export interface GtDetector {
  id: string;
  label: string;
  detect: (lane: GtLaneInput, params: GtDetectorParams) => TlcSpot[];
}

/** Runs one of the app's built-in modes on every channel and merges them as the app does. */
export function builtinDetector(mode: TlcSpotDetectorMode): GtDetector {
  return {
    id: mode,
    label: mode === '2d' ? '2D segmentation' : mode === 'densitogram' ? 'Densitogram' : '1D legacy',
    detect: (lane, params) => {
      const perChannel: Partial<Record<TlcChannelKey, TlcSpot[]>> = {};
      for (const key of ALL_TLC_CHANNELS) {
        const c = lane.channels[key];
        if (!c || c.profile.length < 10) continue;
        perChannel[key] = findSpots(c.profile, {
          sign: c.sign,
          origin: lane.origin,
          front: lane.front,
          radius: lane.radius,
          minProminence: params.prominence,
          plateHistogram: c.histogram,
          lane2d: c.lane2d,
          frontBandBg: c.frontBandBg,
          detectorMode: mode,
          minSpotWidthFrac: params.minSpotWidthFrac,
        });
      }
      return mergeMultiChannelSpots(perChannel, 0.024);
    },
  };
}

export const BUILTIN_GT_DETECTORS: GtDetector[] = [
  builtinDetector('2d'),
  builtinDetector('densitogram'),
  builtinDetector('1d'),
];

// ---------------------------------------------------------------------------------------------
// Matching & scoring
// ---------------------------------------------------------------------------------------------

export interface GtMatch {
  truthPos: number;
  detPos: number;
  /** Signed Rf error, detected - truth (positive = detected closer to the front) */
  errRf: number;
}

export interface GtMatchResult {
  matches: GtMatch[];
  /** Detected spots with no truth partner */
  falsePositives: TlcSpot[];
  /** Truth positions with no detected partner */
  falseNegatives: number[];
}

/**
 * One-to-one matching of detections to truth within `tolPx`, closest pairs first
 * (globally greedy on distance — optimal for the sparse, well-separated spots in a TLC lane).
 */
export function matchSpots(
  truthPos: number[],
  detected: TlcSpot[],
  tolPx: number,
  span: number
): GtMatchResult {
  const pairs: Array<{ t: number; d: number; dist: number }> = [];
  truthPos.forEach((tp, t) => {
    detected.forEach((sp, d) => {
      const dist = Math.abs(sp.pos - tp);
      if (dist <= tolPx) pairs.push({ t, d, dist });
    });
  });
  pairs.sort((a, b) => a.dist - b.dist);
  const usedT = new Set<number>();
  const usedD = new Set<number>();
  const matches: GtMatch[] = [];
  for (const p of pairs) {
    if (usedT.has(p.t) || usedD.has(p.d)) continue;
    usedT.add(p.t);
    usedD.add(p.d);
    matches.push({
      truthPos: truthPos[p.t],
      detPos: detected[p.d].pos,
      errRf: (detected[p.d].pos - truthPos[p.t]) / Math.max(1, span),
    });
  }
  matches.sort((a, b) => a.truthPos - b.truthPos);
  return {
    matches,
    falsePositives: detected.filter((_, i) => !usedD.has(i)),
    falseNegatives: truthPos.filter((_, i) => !usedT.has(i)),
  };
}

export interface GtScoreRow {
  detector: string;
  prominence: number;
  tolRf: number;
  lanes: number;
  truth: number;
  detected: number;
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
  /** False positives whose detector confidence was < 0.5 */
  fpLowConfidence: number;
  medianAbsErrRf: number | null;
  p90AbsErrRf: number | null;
  /** Mean signed error (positive = detector places spots closer to the front than you do) */
  meanSignedErrRf: number | null;
  /** Lanes where every truth spot was found and nothing extra was detected */
  perfectLanes: number;
}

export interface GtLaneResult {
  file: string;
  setName: string;
  plateIndex: number;
  laneId: number;
  well: string;
  detector: string;
  prominence: number;
  tolRf: number;
  span: number;
  truthRf: number[];
  detectedRf: number[];
  matches: Array<{ truthRf: number; detRf: number; errRf: number }>;
  fpRf: number[];
  fnRf: number[];
  /** fp + fn + (sum |errRf| / tolRf) — larger is worse, for ranking */
  badness: number;
}

export interface GtGeometryStats {
  lanes: number;
  medianAbsErrPx: number | null;
  medianAbsErrRf: number | null;
  maxAbsErrRf: number | null;
}

export interface GtReport {
  files: string[];
  lanes: number;
  truthSpots: number;
  blankLanes: number;
  fidelity: GtFidelity;
  /** Auto vs manual origin, for lanes whose origin was set manually and an auto value was cached */
  originGeometry: GtGeometryStats;
  frontGeometry: GtGeometryStats;
  rows: GtScoreRow[];
  laneResults: GtLaneResult[];
}

export interface GtScoreOptions {
  detectors?: GtDetector[];
  /** Prominence values to evaluate; default = each file's exported app setting */
  prominences?: number[];
  /** Matching tolerances in Rf units */
  tolerancesRf?: number[];
  /** Tolerance used for per-lane results (default: the middle tolerance) */
  laneTolRf?: number;
  /** Override minSpotWidthFrac; default = each file's exported app setting */
  minSpotWidthFrac?: number;
}

function quantile(sorted: number[], q: number): number | null {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))));
  return sorted[idx];
}

function geometryStats(pairs: Array<{ errPx: number; span: number }>): GtGeometryStats {
  const px = pairs.map((p) => Math.abs(p.errPx)).sort((a, b) => a - b);
  const rf = pairs.map((p) => Math.abs(p.errPx) / Math.max(1, p.span)).sort((a, b) => a - b);
  return {
    lanes: pairs.length,
    medianAbsErrPx: quantile(px, 0.5),
    medianAbsErrRf: quantile(rf, 0.5),
    maxAbsErrRf: rf.length ? rf[rf.length - 1] : null,
  };
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;

export function scoreGroundTruth(
  files: Array<{ name: string; data: GtFile }>,
  opts: GtScoreOptions = {}
): GtReport {
  const detectors = opts.detectors ?? BUILTIN_GT_DETECTORS;
  const tolerances = (opts.tolerancesRf ?? [0.02, 0.03, 0.05]).slice().sort((a, b) => a - b);
  const laneTol = opts.laneTolRf ?? tolerances[Math.floor(tolerances.length / 2)];
  const allTols = Array.from(new Set([...tolerances, laneTol])).sort((a, b) => a - b);

  const fidelity: GtFidelity = { maxAbsDiff: 0, samples: 0 };
  const originPairs: Array<{ errPx: number; span: number }> = [];
  const frontPairs: Array<{ errPx: number; span: number }> = [];

  type LaneCtx = { file: string; plate: GtPlate; lane: GtLane; input: GtLaneInput; app: GtAppSettings };
  const ctxs: LaneCtx[] = [];
  for (const f of files) {
    for (const plate of f.data.plates) {
      for (const lane of plate.lanes) {
        const { input, diffs } = rebuildLaneInput(lane, plate);
        for (const [ch, d] of diffs) {
          fidelity.samples++;
          if (d > fidelity.maxAbsDiff) {
            fidelity.maxAbsDiff = d;
            fidelity.worst = { file: f.name, laneId: lane.laneId, channel: ch, diff: d };
          }
        }
        const span = Math.max(1, lane.front - lane.origin);
        if (lane.originManual && lane.originAuto != null && lane.originAuto > 0) {
          originPairs.push({ errPx: lane.originAuto - lane.origin, span });
        }
        if (lane.frontManual && lane.frontAuto != null && lane.frontAuto > 0) {
          frontPairs.push({ errPx: lane.frontAuto - lane.front, span });
        }
        ctxs.push({ file: f.name, plate, lane, input, app: f.data.app });
      }
    }
  }

  const rows: GtScoreRow[] = [];
  const laneResults: GtLaneResult[] = [];

  const promSets: Array<number | null> = opts.prominences?.length ? opts.prominences : [null];
  for (const det of detectors) {
    for (const promOverride of promSets) {
      // Detect once per lane per prominence, then score at every tolerance
      const detections = ctxs.map((c) =>
        det.detect(c.input, {
          prominence: promOverride ?? c.app.spotProminence,
          minSpotWidthFrac: opts.minSpotWidthFrac ?? c.app.minSpotWidthFrac,
        })
      );
      const promLabel =
        promOverride ?? (ctxs.length ? ctxs[0].app.spotProminence : 0);

      for (const tol of allTols) {
        let truthN = 0, detN = 0, tp = 0, fp = 0, fn = 0, fpLow = 0, perfect = 0;
        const absErr: number[] = [];
        let signedSum = 0;
        ctxs.forEach((c, i) => {
          const span = Math.max(1, c.lane.front - c.lane.origin);
          const truthPos = c.lane.truth.map((t) => t.pos);
          const spots = detections[i];
          const m = matchSpots(truthPos, spots, tol * span, span);
          truthN += truthPos.length;
          detN += spots.length;
          tp += m.matches.length;
          fp += m.falsePositives.length;
          fn += m.falseNegatives.length;
          fpLow += m.falsePositives.filter((s) => (s.confidence ?? 1) < 0.5).length;
          if (!m.falsePositives.length && !m.falseNegatives.length) perfect++;
          for (const mm of m.matches) {
            absErr.push(Math.abs(mm.errRf));
            signedSum += mm.errRf;
          }
          if (tol === laneTol) {
            const toRf = (p: number) => r3((p - c.lane.origin) / span);
            const errSum = m.matches.reduce((a, mm) => a + Math.abs(mm.errRf), 0);
            laneResults.push({
              file: c.file,
              setName: c.plate.setName,
              plateIndex: c.plate.plateIndex,
              laneId: c.lane.laneId,
              well: c.lane.well,
              detector: det.id,
              prominence: promOverride ?? c.app.spotProminence,
              tolRf: tol,
              span,
              truthRf: truthPos.map(toRf),
              detectedRf: spots.map((s) => toRf(s.pos)),
              matches: m.matches.map((mm) => ({
                truthRf: toRf(mm.truthPos),
                detRf: toRf(mm.detPos),
                errRf: r3(mm.errRf),
              })),
              fpRf: m.falsePositives.map((s) => toRf(s.pos)),
              fnRf: m.falseNegatives.map(toRf),
              badness: r3(m.falsePositives.length + m.falseNegatives.length + errSum / Math.max(1e-6, tol)),
            });
          }
        });
        if (!tolerances.includes(tol)) continue;
        absErr.sort((a, b) => a - b);
        const precision = detN ? tp / detN : truthN ? 0 : 1;
        const recall = truthN ? tp / truthN : 1;
        rows.push({
          detector: det.id,
          prominence: promLabel,
          tolRf: tol,
          lanes: ctxs.length,
          truth: truthN,
          detected: detN,
          tp,
          fp,
          fn,
          precision: r3(precision),
          recall: r3(recall),
          f1: r3(precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0),
          fpLowConfidence: fpLow,
          medianAbsErrRf: absErr.length ? r3(quantile(absErr, 0.5)!) : null,
          p90AbsErrRf: absErr.length ? r3(quantile(absErr, 0.9)!) : null,
          meanSignedErrRf: tp ? r3(signedSum / tp) : null,
          perfectLanes: perfect,
        });
      }
    }
  }

  laneResults.sort((a, b) => b.badness - a.badness);

  return {
    files: files.map((f) => f.name),
    lanes: ctxs.length,
    truthSpots: ctxs.reduce((a, c) => a + c.lane.truth.length, 0),
    blankLanes: ctxs.filter((c) => c.lane.truth.length === 0).length,
    fidelity,
    originGeometry: geometryStats(originPairs),
    frontGeometry: geometryStats(frontPairs),
    rows,
    laneResults,
  };
}

// ---------------------------------------------------------------------------------------------
// Text / CSV reports
// ---------------------------------------------------------------------------------------------

function pad(s: string, n: number, right = false): string {
  return right ? s.padStart(n) : s.padEnd(n);
}

const fmt = (v: number | null, d = 3) => (v == null ? '—' : v.toFixed(d));

export function formatGroundTruthReport(report: GtReport, worstLanes = 15): string {
  const out: string[] = [];
  out.push(
    `TLC ground truth: ${report.lanes} lanes (${report.blankLanes} blank), ${report.truthSpots} verified spots, ${report.files.length} file(s)`
  );
  const fid = report.fidelity;
  out.push(
    fid.samples === 0
      ? 'Replay fidelity: no channel samples'
      : fid.maxAbsDiff <= 1e-3
      ? `Replay fidelity: OK (${fid.samples} lane-channels reproduce the app's profiles exactly)`
      : `Replay fidelity: WARNING max profile diff ${fid.maxAbsDiff.toFixed(3)} (file ${fid.worst?.file}, lane ${fid.worst?.laneId}, ${fid.worst?.channel})`
  );
  const geo = (label: string, g: GtGeometryStats) =>
    g.lanes
      ? `${label}: auto vs manual over ${g.lanes} lanes — median ${fmt(g.medianAbsErrPx, 1)} px (${fmt(g.medianAbsErrRf)} Rf), max ${fmt(g.maxAbsErrRf)} Rf`
      : `${label}: no manually set lanes with a cached auto value`;
  out.push(geo('Origin', report.originGeometry));
  out.push(geo('Front ', report.frontGeometry));
  out.push('');

  const head = ['detector', 'prom', 'tolRf', 'TP', 'FP', 'FN', 'prec', 'recall', 'F1', 'FP<0.5c', '|err| med', '|err| p90', 'bias', 'perfect'];
  const widths = [12, 5, 6, 5, 5, 5, 6, 6, 6, 8, 9, 9, 7, 8];
  out.push(head.map((h, i) => pad(h, widths[i], i > 0)).join(' '));
  out.push(widths.map((w) => '-'.repeat(w)).join(' '));
  for (const r of report.rows) {
    const cells = [
      r.detector,
      r.prominence.toFixed(2),
      r.tolRf.toFixed(3),
      String(r.tp),
      String(r.fp),
      String(r.fn),
      r.precision.toFixed(3),
      r.recall.toFixed(3),
      r.f1.toFixed(3),
      String(r.fpLowConfidence),
      fmt(r.medianAbsErrRf),
      fmt(r.p90AbsErrRf),
      r.meanSignedErrRf == null ? '—' : (r.meanSignedErrRf >= 0 ? '+' : '') + r.meanSignedErrRf.toFixed(3),
      `${r.perfectLanes}/${r.lanes}`,
    ];
    out.push(cells.map((c, i) => pad(c, widths[i], i > 0)).join(' '));
  }

  const bad = report.laneResults.filter((x) => x.badness > 0);
  if (worstLanes > 0 && report.laneResults.length) {
    out.push('');
    if (!bad.length) {
      out.push(`All lanes match within ${report.laneResults[0].tolRf} Rf.`);
      return out.join('\n');
    }
    out.push(`Worst lanes (tolerance ${report.laneResults[0].tolRf} Rf):`);
    const list = (a: number[]) => (a.length ? a.map((v) => v.toFixed(2)).join(', ') : '—');
    for (const l of bad.slice(0, worstLanes)) {
      out.push(
        `  ${pad(l.detector, 11)} p=${l.prominence.toFixed(2)} ${pad(l.file, 1)} [${l.setName} plate ${l.plateIndex + 1}] lane ${l.laneId} ${l.well}: ` +
          `truth [${list(l.truthRf)}] detected [${list(l.detectedRf)}]` +
          (l.fpRf.length ? ` FP [${list(l.fpRf)}]` : '') +
          (l.fnRf.length ? ` MISSED [${list(l.fnRf)}]` : '') +
          (l.matches.some((m) => Math.abs(m.errRf) >= 0.01)
            ? ` shift [${l.matches.map((m) => (m.errRf >= 0 ? '+' : '') + m.errRf.toFixed(3)).join(', ')}]`
            : '')
      );
    }
  }
  return out.join('\n');
}

export function groundTruthLanesCsv(report: GtReport): string {
  const esc = (v: string | number) => {
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const list = (a: number[]) => a.map((v) => v.toFixed(3)).join(' ');
  const lines = [
    'file,set,plate,lane,well,detector,prominence,tol_rf,truth_rf,detected_rf,fp_rf,missed_rf,shift_rf,badness',
  ];
  for (const l of report.laneResults) {
    lines.push(
      [
        l.file,
        l.setName,
        l.plateIndex + 1,
        l.laneId,
        l.well,
        l.detector,
        l.prominence,
        l.tolRf,
        list(l.truthRf),
        list(l.detectedRf),
        list(l.fpRf),
        list(l.fnRf),
        l.matches.map((m) => m.errRf.toFixed(3)).join(' '),
        l.badness,
      ]
        .map(esc)
        .join(',')
    );
  }
  return lines.join('\n') + '\n';
}
