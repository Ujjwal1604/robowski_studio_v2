import { describe, expect, it } from 'vitest';
import { getEffectiveLaneSpots, laneTraceOnRfGrid, measureSpotOnTraces, spotMeasureTraces } from '../src/engine/tlcLanes';
import type { TlcLane, TlcSpot } from '../src/types';

// A UV254-style lane trace: bright silica (200) with a dark spot at 150 (deep) and a faint
// one at 260 (shallow). Origin at 40, front at 380.
const makeProfile = () =>
  Array.from({ length: 420 }, (_, i) => {
    const deep = 80 * Math.exp(-((i - 150) ** 2) / (2 * 9 ** 2));
    const faint = 18 * Math.exp(-((i - 260) ** 2) / (2 * 9 ** 2));
    return 200 - deep - faint;
  });

const lane = (customSpots?: TlcSpot[]): TlcLane =>
  ({
    id: 3,
    x0: 0,
    y0: 0,
    length: 420,
    width: 40,
    angle: 0,
    spotRadius: 24,
    zeroRf: null,
    customSpots,
  }) as unknown as TlcLane;

describe('hand-marked spots are measured on the lane, not given a fixed darkness', () => {
  const traces = spotMeasureTraces({ UV254: makeProfile() }, 40, 380, 24);

  it('a faint hand-marked spot comes out faint, a dark one dark', () => {
    const dark = measureSpotOnTraces(150, [260], traces)!;
    const faint = measureSpotOnTraces(260, [150], traces)!;
    expect(dark.strength).toBeGreaterThan(0.9);
    expect(faint.strength).toBeLessThan(0.4);
    expect(faint.strength).toBeGreaterThan(0.1);
    expect(dark.areaPct).toBeGreaterThan(faint.areaPct * 2.5);
  });

  it('finds the spot even when the click is a few pixels off', () => {
    const offBy = measureSpotOnTraces(155, [260], traces)!;
    expect(offBy.strength).toBeGreaterThan(0.9);
  });

  it('a mark on blank silica counts as almost nothing', () => {
    const blank = measureSpotOnTraces(340, [150, 260], traces)!;
    expect(blank.strength).toBeLessThan(0.1);
  });

  it('measures hand-marked and moved spots, but leaves automatic ones as detected', () => {
    const custom: TlcSpot[] = [
      { pos: 150, rf: 0.32, strength: 0.77, areaPct: 55, source: 'auto' },
      { pos: 260, rf: 0.65, strength: 0.5, areaPct: 20, source: 'manual' },
    ];
    const spots = getEffectiveLaneSpots(lane(custom), [], traces);
    expect(spots[0].strength).toBe(0.77);
    expect(spots[0].areaPct).toBe(55);
    expect(spots[1].strength).toBeLessThan(0.4);
    expect(spots[1].areaPct).not.toBe(20);
    // Stored data is untouched: measuring happens when the spots are read.
    expect(custom[1].strength).toBe(0.5);
  });

  it('without traces it falls back to the stored values', () => {
    const custom: TlcSpot[] = [{ pos: 260, rf: 0.65, strength: 0.5, areaPct: 20, source: 'manual' }];
    expect(getEffectiveLaneSpots(lane(custom), [])[0].strength).toBe(0.5);
  });
});

describe('lane trace for export', () => {
  it('puts the lane densitogram on a 101-point Rf grid with spots at the right Rf', () => {
    const tr = laneTraceOnRfGrid(makeProfile(), -1, 40, 380)!;
    expect(tr).toHaveLength(101);
    const peakIdx = tr.indexOf(Math.max(...tr));
    // Dark spot at pixel 150 → Rf (150 − 40) / 340 ≈ 0.32
    expect(peakIdx).toBeGreaterThanOrEqual(31);
    expect(peakIdx).toBeLessThanOrEqual(33);
    expect(tr[peakIdx]).toBeGreaterThan(30);
    expect(Math.abs(tr[90])).toBeLessThan(5);
  });
});
