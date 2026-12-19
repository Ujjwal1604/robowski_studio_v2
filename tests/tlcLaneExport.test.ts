import { describe, it, expect } from 'vitest';
import { createDefaultLaneConfig, exportLaneConfigCsv, LANE_FRAME_WIDTH } from '../src/engine/tlcLanes';

const rows = (csv: string) => csv.trim().split('\n').map((r) => r.split(','));

describe('lane CSV export for the lab pipeline', () => {
  const cfg = createDefaultLaneConfig(LANE_FRAME_WIDTH);

  it('keeps the lab columns first, in the order get_lanes.py reads them', () => {
    expect(rows(exportLaneConfigCsv(cfg))[0].slice(0, 6)).toEqual(['id', 'x0', 'y0', 'length', 'width', 'direction_angle']);
  });

  it('narrows only the width column to the core fraction', () => {
    const full = rows(exportLaneConfigCsv(cfg));
    const lab = rows(exportLaneConfigCsv(cfg, { widthFraction: 0.35 }));
    expect(lab.length).toBe(full.length);
    for (let i = 1; i < full.length; i++) {
      expect(Number(lab[i][4])).toBe(Math.max(3, Math.round(Number(full[i][4]) * 0.35)));
      expect([...lab[i].slice(0, 4), ...lab[i].slice(5)]).toEqual([...full[i].slice(0, 4), ...full[i].slice(5)]);
    }
  });

  it('ignores a missing or out-of-range fraction', () => {
    const full = exportLaneConfigCsv(cfg);
    expect(exportLaneConfigCsv(cfg, {})).toBe(full);
    expect(exportLaneConfigCsv(cfg, { widthFraction: 1.5 })).toBe(full);
  });
});
