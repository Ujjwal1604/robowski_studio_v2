import { describe, expect, it } from 'vitest';
import { checkSpotConsistency, type ConsistencyLaneInput } from '../src/engine/tlcSpotConsistency';
import type { TlcSpot } from '../src/types';

const ORIGIN = 40;
const FRONT = 440;
const SPAN = FRONT - ORIGIN;

// UV254-style lane: bright silica (200), spots are dark dips.
const profileWith = (spots: Array<{ pos: number; depth: number; w?: number }>) =>
  Array.from({ length: 480 }, (_, i) =>
    // A little fixed "camera noise", as on a real photo.
    200 + (((i * 7919) % 13) / 13 - 0.5) * 1.2 -
    spots.reduce((acc, s) => acc + s.depth * Math.exp(-((i - s.pos) ** 2) / (2 * (s.w ?? 8) ** 2)), 0)
  );

const spot = (pos: number, strength = 0.6): TlcSpot => ({
  pos,
  rf: +((pos - ORIGIN) / SPAN).toFixed(3),
  strength,
  source: 'manual',
});

const lane = (laneId: number, prof: number[], spots: TlcSpot[]): ConsistencyLaneInput => ({
  laneId,
  half: 0,
  spots,
  traces: [{ profile: prof, sign: -1, origin: ORIGIN, front: FRONT, radius: 20 }],
  rfToPos: (rf) => ORIGIN + rf * SPAN,
  posToRf: (pos) => (pos - ORIGIN) / SPAN,
});

describe('spot consistency check', () => {
  it('flags a lane where a clear band was skipped, not the lanes where it was marked', () => {
    const lanes: ConsistencyLaneInput[] = [];
    for (let id = 0; id < 10; id += 1) {
      const prof = profileWith([
        { pos: 160, depth: 70 },
        { pos: 300, depth: 30 },
      ]);
      // Lane 7: the Rf 0.65 bump is just as clear, but was not marked.
      lanes.push(lane(id, prof, id === 7 ? [spot(160)] : [spot(160), spot(300, 0.4)]));
    }
    const issues = checkSpotConsistency(lanes);
    const missed = issues.filter((i) => i.kind === 'missed');
    expect(missed).toHaveLength(1);
    expect(missed[0].laneId).toBe(7);
    expect(Math.abs(missed[0].pos - 300)).toBeLessThanOrEqual(2);
  });

  it('does not ask to mark a bump fainter than any you marked elsewhere', () => {
    const lanes: ConsistencyLaneInput[] = [];
    for (let id = 0; id < 10; id += 1) {
      const depth = id === 3 ? 6 : 30; // lane 3 only has a trace of it
      lanes.push(lane(id, profileWith([{ pos: 160, depth: 70 }, { pos: 300, depth }]), id === 3 ? [spot(160)] : [spot(160), spot(300, 0.4)]));
    }
    expect(checkSpotConsistency(lanes).filter((i) => i.kind === 'missed')).toHaveLength(0);
  });

  it('flags a mark on blank silica and a broad spot marked twice', () => {
    const lanes: ConsistencyLaneInput[] = [];
    for (let id = 0; id < 6; id += 1) {
      const prof = profileWith([{ pos: 160, depth: 70 }, { pos: 320, depth: 60, w: 18 }]);
      let spots = [spot(160), spot(320)];
      if (id === 2) spots = [spot(160), spot(250, 0.5), spot(320)]; // 250: nothing there
      if (id === 4) spots = [spot(160), spot(314), spot(326)]; // one broad spot split in two
      lanes.push(lane(id, prof, spots));
    }
    const issues = checkSpotConsistency(lanes);
    expect(issues.some((i) => i.kind === 'empty' && i.laneId === 2 && i.pos === 250)).toBe(true);
    expect(issues.some((i) => i.kind === 'split' && i.laneId === 4)).toBe(true);
    expect(issues.filter((i) => i.laneId !== 2 && i.laneId !== 4)).toHaveLength(0);
  });
});
