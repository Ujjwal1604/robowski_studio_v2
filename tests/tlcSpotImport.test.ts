import { describe, expect, it } from 'vitest';
import { spotsFromExportFile } from '../src/engine/tlcSpotImport';

const head = 'plate,set_name,well,tlc_lane,channel,origin_px,front_px,migration_span_px,rf_1,strength_1,area_pct_1,pos_px_1,rf_2,strength_2,area_pct_2,pos_px_2';
// Old-style export (no source columns). Lane 0: same hand-marked list in both channels.
// Lane 1: auto spots that differ a little between channels.
const oldCsv = [
  head,
  '1,Set 1,A1,0,UV 254 nm,100,960,860,0.3,0.5,20,358,0.6,0.81,12.5,616',
  '1,Set 1,A1,0,UV 366 nm,100,960,860,0.3,0.5,20,358,0.6,0.4,9,616',
  '1,Set 1,B1,1,UV 254 nm,100,960,860,0.2,0.9,30,272,,,,',
  '1,Set 1,B1,1,UV 366 nm,100,960,860,0.201,0.3,10,273,0.7,0.6,15,702',
  '1,Set 1,Z9,99,UV 254 nm,100,960,860,0.5,0.9,30,530,,,,',
].join('\n');

const geom = (laneId: number) => (laneId <= 1 ? { origin: 100, front: 960 } : null);

describe('loading spots back from an export', () => {
  it('merges channels, keeps hand-marked tags, skips unknown lanes', () => {
    const r = spotsFromExportFile('old.csv', oldCsv, geom, { setName: 'Set 1', plateNumber: 1 });
    expect(r.lanes).toHaveLength(2);
    expect(r.skippedLanes).toBe(1);
    const l0 = r.lanes.find((l) => l.laneId === 0)!.spots;
    expect(l0).toHaveLength(2);
    expect(l0[0].source).toBe('manual');
    expect(l0[0].pos).toBe(358);
    expect(l0[0].rf).toBeCloseTo(0.3, 2);
    expect(l0[1].source).toBe('auto');
    expect(l0[1].strength).toBe(0.81);
    expect(l0[1].channels).toEqual(['UV254', 'UV366']);
    const l1 = r.lanes.find((l) => l.laneId === 1)!.spots;
    expect(l1.map((s) => s.pos)).toEqual([272, 702]);
    expect(r.handMarkedCount).toBe(1);
    expect(r.medianOriginShiftPx).toBe(0);
  });

  it('re-computes Rf from the position when the origin/front moved', () => {
    const r = spotsFromExportFile('old.csv', oldCsv, () => ({ origin: 130, front: 960 }));
    const sp = r.lanes.find((l) => l.laneId === 0)!.spots[0];
    expect(sp.pos).toBe(358);
    expect(sp.rf).toBeCloseTo((358 - 130) / 830, 3);
    expect(r.medianOriginShiftPx).toBe(30);
  });

  it('uses the source column of new exports', () => {
    const csv = [
      'plate,set_name,well,tlc_lane,channel,origin_px,front_px,rf_1,strength_1,area_pct_1,pos_px_1,source_1',
      '1,Set 1,A1,0,UV 254 nm,100,960,0.3,0.12,4.2,358,manual',
    ].join('\n');
    const sp = spotsFromExportFile('new.csv', csv, geom).lanes[0].spots[0];
    expect(sp.source).toBe('manual');
    expect(sp.strength).toBe(0.12);
  });
});
