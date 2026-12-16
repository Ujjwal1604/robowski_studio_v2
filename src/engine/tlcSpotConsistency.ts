// Robowski Studio - spot-picking consistency check for one TLC plate.
//
// When spots are picked lane by lane, the same-looking bump can get marked in one lane and
// skipped in another, or a broad/tailing spot can be split in two in some lanes only. This
// check looks at the whole plate at once and points at the lanes that were treated
// differently from the rest, so only those need a second look.
//
// It never changes anything by itself: it returns a list of suggestions.

import type { TlcSpot } from '../types';
import { laneSignalsForCheck, type SpotMeasureTrace } from './tlcLanes';

export interface ConsistencyLaneInput {
  laneId: number;
  /** 0 = lower half, 1 = upper half (the halves run from opposite ends, so they are checked apart). */
  half: number;
  /** The lane's current spots (as shown: Rf after any edge correction). */
  spots: TlcSpot[];
  /** Measuring traces (one per loaded channel). */
  traces: SpotMeasureTrace[];
  /** Lane pixel position of a shown Rf. */
  rfToPos: (rf: number) => number;
  /** Shown Rf of a lane pixel position. */
  posToRf: (pos: number) => number;
}

export type ConsistencyIssueKind = 'missed' | 'empty' | 'split';

export interface ConsistencyIssue {
  laneId: number;
  kind: ConsistencyIssueKind;
  /** Rf the issue is about. */
  rf: number;
  /** Lane position (pixels) for a suggested spot ('missed'), or of the spot concerned. */
  pos: number;
  /** For 'split': the two spot positions. */
  pairPos?: [number, number];
  /** For 'missed': a nearby marked spot that is probably this one placed a little off. */
  movePos?: number;
  /** How sure the check is (higher = clearer), for sorting. */
  score: number;
  message: string;
}

/** Spots within this Rf of each other count as "the same band" across lanes. */
const BAND_TOL = 0.025;

interface Probe {
  /** Peak height near pos / tallest point of the lane (0..1), clearest channel. */
  strength: number;
  /** True when that is a real local bump (not just a slope or a tail). */
  isPeak: boolean;
  /** Where the bump is (lane pixels). */
  peakPos: number;
  /** How far the bump rises above its surroundings, in units of the channel's noise. */
  snr: number;
  /** False when no channel could be read here (all over-exposed). */
  readable: boolean;
  /** True when some channel is over-exposed here (a strong spot could hide in it). */
  anyClipped: boolean;
}

/** The channel's pixel-to-pixel noise (from the photo profile). */
function noiseOf(s: { noise: number }): number {
  // Photo profiles are in 0–255 grey levels: below half a grey level is not real noise
  // (a flat, over-exposed stretch).
  return Math.max(0.5, s.noise);
}

function probe(signals: ReturnType<typeof laneSignalsForCheck>, pos: number, reachPx: number): Probe {
  let best: Probe = { strength: 0, isPeak: false, peakPos: Math.round(pos), snr: 0, readable: false, anyClipped: false };
  let anyClipped = false;
  for (const s of signals) {
    const p0 = Math.round(pos);
    const a = Math.max(s.lo, p0 - reachPx);
    const b = Math.min(s.hi, p0 + reachPx);
    if (b <= a) continue;
    let k = a;
    for (let i = a; i <= b; i += 1) if ((s.sig[i] ?? 0) > (s.sig[k] ?? 0)) k = i;
    const peak = Math.max(0, s.sig[k] ?? 0);
    // A real bump: the highest point is inside the window, and the signal drops by a clear
    // amount on both sides within about a spot's width (a tail or slope does not).
    const w = Math.max(4, Math.round(s.radius * 0.9));
    let leftMin = peak;
    for (let i = Math.max(s.lo, k - w); i < k; i += 1) leftMin = Math.min(leftMin, s.sig[i] ?? 0);
    let rightMin = peak;
    for (let i = k + 1; i <= Math.min(s.hi, k + w); i += 1) rightMin = Math.min(rightMin, s.sig[i] ?? 0);
    // …and it stands well clear of the channel's own point-to-point noise.
    const rise = peak - Math.max(leftMin, rightMin);
    const isPeak =
      k > a &&
      k < b &&
      peak > 0 &&
      peak - leftMin >= 0.3 * peak &&
      peak - rightMin >= 0.3 * peak &&
      rise >= 5 * noiseOf(s);
    // Near an over-exposed stretch this channel can't be read.
    let nearClip = false;
    for (let i = Math.max(s.lo, k - w); i <= Math.min(s.hi, k + w); i += 1) if (s.clipped[i]) nearClip = true;
    if (nearClip) {
      anyClipped = true;
      continue;
    }
    best.readable = true;
    const strength = peak / s.max;
    const snr = Math.max(0, rise) / Math.max(1e-9, noiseOf(s));
    if (isPeak && (!best.isPeak || strength > best.strength)) best = { strength, isPeak, peakPos: k, snr, readable: true, anyClipped };
    else if (!best.isPeak && strength > best.strength) best = { strength, isPeak, peakPos: k, snr, readable: true, anyClipped };
  }
  return { ...best, anyClipped };
}

function quantile(v: number[], q: number): number {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor((s.length - 1) * q)))];
}

/** Rf bands that were picked in many lanes of one half. */
function findBands(lanes: ConsistencyLaneInput[]): Array<{ rf: number; count: number }> {
  const rfs = lanes
    .flatMap((l) => l.spots.map((s) => s.rf))
    .filter((rf) => rf >= 0.05 && rf <= 0.95)
    .sort((a, b) => a - b);
  const bands: Array<{ rf: number; count: number }> = [];
  let group: number[] = [];
  const flush = () => {
    if (group.length) bands.push({ rf: quantile(group, 0.5), count: group.length });
    group = [];
  };
  for (const rf of rfs) {
    if (group.length && (rf - group[group.length - 1] > 0.02 || rf - group[0] > 0.05)) flush();
    group.push(rf);
  }
  flush();
  const minCount = Math.max(3, Math.ceil(lanes.length * 0.15));
  return bands.filter((b) => b.count >= minCount);
}

export function checkSpotConsistency(lanes: ConsistencyLaneInput[]): ConsistencyIssue[] {
  const issues: ConsistencyIssue[] = [];
  const signalsOf = new Map(lanes.map((l) => [l.laneId, laneSignalsForCheck(l.traces)]));
  // For "is anything there at all": under UV 366 nm a compound can glow or quench, so a spot
  // there may show bright or dark. (UV 254 and white light only ever show spots dark.)
  const anySignalsOf = new Map(
    lanes.map((l) => [
      l.laneId,
      laneSignalsForCheck(l.traces.flatMap((t) => (t.sign > 0 ? [t, { ...t, sign: -t.sign }] : [t]))),
    ])
  );

  for (const half of [...new Set(lanes.map((l) => l.half))]) {
    const halfLanes = lanes.filter((l) => l.half === half && (signalsOf.get(l.laneId)?.length ?? 0) > 0);
    if (halfLanes.length < 4) continue;

    // 1. A band picked in many lanes, but skipped in a lane that shows an equally clear bump.
    for (const band of findBands(halfLanes)) {
      // Each channel is judged against itself (a UV366 smear is not a UV254 spot).
      const nCh = Math.max(...halfLanes.map((l) => signalsOf.get(l.laneId)!.length));
      const picked: number[][] = Array.from({ length: nCh }, () => []);
      const unpicked: Array<{ lane: ConsistencyLaneInput; probes: Probe[] }> = [];
      for (const lane of halfLanes) {
        const sig = signalsOf.get(lane.laneId)!;
        const pos = lane.rfToPos(band.rf);
        const reach = Math.round(Math.max(4, Math.abs(lane.rfToPos(band.rf + BAND_TOL) - pos)));
        const has = lane.spots.some((s) => Math.abs(s.rf - band.rf) <= BAND_TOL);
        const probes = sig.map((one) => probe([one], pos, reach));
        if (has) probes.forEach((p, ci) => p.isPeak && picked[ci].push(p.snr));
        else unpicked.push({ lane, probes });
      }
      const pickedCount = halfLanes.filter((l) => l.spots.some((s) => Math.abs(s.rf - band.rf) <= BAND_TOL)).length;
      if (pickedCount < 3) continue;
      // The bar is a typical lane where you marked this band (median bump height over the
      // channel's noise), per channel; a channel where most marked lanes show no bump says nothing.
      const bars = picked.map((v) =>
        v.length >= 3 && v.length >= pickedCount * 0.5 ? Math.max(8, quantile(v, 0.5)) : Infinity
      );
      for (const { lane, probes } of unpicked) {
        let bestCi = -1;
        let bestRatio = 0;
        probes.forEach((p, ci) => {
          if (!p.isPeak || !Number.isFinite(bars[ci])) return;
          const ratio = p.snr / bars[ci];
          if (ratio >= 1 && ratio > bestRatio) {
            bestRatio = ratio;
            bestCi = ci;
          }
        });
        if (bestCi < 0) continue;
        const p = probes[bestCi];
        const rf = +lane.posToRf(p.peakPos).toFixed(3);
        if (rf < 0.06 || rf > 0.94) continue; // origin/front strip: not worth a flag
        // A spot already sits on (or right next to) this bump: it was marked, just placed a
        // little differently. Then fine.
        if (lane.spots.some((s) => Math.abs(s.rf - rf) <= BAND_TOL || Math.abs(s.pos - p.peakPos) <= 3)) continue;
        const near = lane.spots
          .filter((sp) => Math.abs(sp.rf - rf) <= 0.06)
          .sort((x, y) => Math.abs(x.rf - rf) - Math.abs(y.rf - rf))[0];
        // Only "move" a mark that isn't sitting on a bump of its own.
        const nearOnOwnBump =
          near && probe(signalsOf.get(lane.laneId)!, near.pos, Math.max(3, Math.round((signalsOf.get(lane.laneId)![0]?.radius ?? 24) * 0.35))).isPeak;
        const movePos = near && !nearOnOwnBump ? near.pos : undefined;
        issues.push({
          laneId: lane.laneId,
          kind: 'missed',
          rf,
          pos: p.peakPos,
          movePos,
          score: bestRatio,
          message:
            movePos !== undefined
              ? `The bump is at Rf ${rf.toFixed(2)}, but your spot is at ${near!.rf.toFixed(2)}: probably the same spot placed a little off (this band is marked in ${pickedCount} of ${halfLanes.length} lanes).`
              : `No spot at Rf ${rf.toFixed(2)}, but the lane has a bump there as clear as in a typical lane where you marked it (marked in ${pickedCount} of ${halfLanes.length} lanes).`,
        });
      }
    }

    for (const lane of halfLanes) {
      const sig = signalsOf.get(lane.laneId)!;
      const sorted = [...lane.spots].sort((a, b) => a.pos - b.pos);
      // 2. A marked spot where the photo shows (almost) nothing, in any channel or polarity.
      const anySig = anySignalsOf.get(lane.laneId)!;
      for (const sp of sorted) {
        if (sp.rf < 0.04 || sp.rf > 0.96) continue;
        const p = probe(anySig, sp.pos, Math.max(3, Math.round((sig[0]?.radius ?? 24) * 0.35)));
        if (p.readable && !p.anyClipped && !p.isPeak && p.strength < 0.04) {
          issues.push({
            laneId: lane.laneId,
            kind: 'empty',
            rf: sp.rf,
            pos: sp.pos,
            score: 1 + (0.04 - p.strength) * 10,
            message: `Spot at Rf ${sp.rf.toFixed(2)}: the photo shows almost nothing there in any channel.`,
          });
        }
      }
      // 3. Two marks with no dip between them: probably one broad or tailing spot.
      for (let i = 0; i + 1 < sorted.length; i += 1) {
        const a = sorted[i];
        const b = sorted[i + 1];
        if (Math.abs(b.rf - a.rf) > 0.03 || a.rf < 0.04 || b.rf > 0.96) continue;
        let noDip = true;
        for (const s of sig) {
          const va = s.sig[Math.round(a.pos)] ?? 0;
          const vb = s.sig[Math.round(b.pos)] ?? 0;
          let vMin = Infinity;
          for (let k = Math.round(a.pos); k <= Math.round(b.pos); k += 1) vMin = Math.min(vMin, s.sig[k] ?? 0);
          const lower = Math.min(va, vb);
          if (lower <= 0.05 * s.max || lower - vMin >= 0.08 * lower) noDip = false;
        }
        if (noDip) {
          issues.push({
            laneId: lane.laneId,
            kind: 'split',
            rf: +((a.rf + b.rf) / 2).toFixed(3),
            pos: Math.round((a.pos + b.pos) / 2),
            pairPos: [a.pos, b.pos],
            score: 1,
            message: `Spots at Rf ${a.rf.toFixed(2)} and ${b.rf.toFixed(2)} have no dip between them: probably one broad or tailing spot marked twice.`,
          });
        }
      }
    }
  }

  return issues.sort((x, y) => y.score - x.score || x.laneId - y.laneId);
}
