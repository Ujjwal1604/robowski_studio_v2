import { describe, it, expect } from 'vitest';
import {
  parseLabDensitogramCsv,
  labCurvesFromFiles,
  labCurvesFromBundle,
  countMovedLabLanes,
  getLabProfile,
  labCurvesSignature,
} from '../src/engine/tlcLabCurves';
import { channelScalar, labRgbToProfile } from '../src/engine/tlcVision2d';

// A lab file the way get_lanes.py writes it: index column, then <channel>_<blue|green|red>; row 0 = lane start.
function labCsv(rows: number, f: (j: number) => { r: number; g: number; b: number }) {
  const head = ',UV254_blue,UV254_green,UV254_red,UV366_blue,UV366_green,UV366_red,White_blue,White_green,White_red';
  const lines = [head];
  for (let j = 0; j < rows; j++) {
    const { r, g, b } = f(j);
    lines.push([j, b, g, r, b, g, r, b, g, r].join(','));
  }
  return lines.join('\n');
}

const lane = (id: number, extra: Partial<any> = {}) => ({ id, x0: 100, y0: 2000, length: 50, width: 72, angle: 0, ...extra }) as any;

describe('lab densitograms (get_lanes.py output)', () => {
  it('reads the CSV columns as R, G, B per row', () => {
    const c = parseLabDensitogramCsv(labCsv(3, (j) => ({ r: 10 + j, g: 20 + j, b: 30 + j })))!;
    expect(c.rows).toBe(3);
    expect(Array.from(c.rgb.UV254!)).toEqual([10, 20, 30, 11, 21, 31, 12, 22, 32]);
  });

  it('turns lab rows into the app profile, same direction, with the app formulas', () => {
    const rows = 50;
    const csv = labCsv(rows, (j) => ({ r: j, g: 100 + j, b: 2 * j }));
    const c = parseLabDensitogramCsv(csv)!;
    const uv254 = labRgbToProfile(c.rgb.UV254!, rows, rows, 'UV254');
    const uv366 = labRgbToProfile(c.rgb.UV366!, rows, rows, 'UV366');
    // both start at the lane start; an upward lane reads lab row i+1 at app row i
    expect(uv254[0]).toBe(101);
    expect(uv254[10]).toBe(111);
    expect(uv254[rows - 1]).toBe(149); // clamped at the end
    expect(uv366[10]).toBe(Math.max(11, 111, 22));
    // a downward lane (upper half of the plate) reads row i-1
    const down = labRgbToProfile(c.rgb.UV254!, rows, rows, 'UV254', 179.7);
    expect(down[10]).toBe(109);
    expect(down[0]).toBe(100);
  });

  it('uses the same White formula as photo strips', () => {
    const v = channelScalar('White', 120, 110, 90, 200, 200, 200);
    expect(v).toBeGreaterThanOrEqual(0);
    expect(v).toBeLessThan(200);
    expect(channelScalar('White', 200, 200, 200, 200, 200, 200)).toBeCloseTo(200, 6);
  });

  it('only replaces the photo curve when switched on, and changes the cache key', () => {
    const { curves } = labCurvesFromFiles([{ name: 'lane_3_densitogram.csv', text: labCsv(50, () => ({ r: 1, g: 2, b: 3 })) }], 'mean');
    const set: any = { labCurves: curves, labCurvesOn: false, labCurvesInfo: { loadedAt: 't' } };
    expect(getLabProfile(set, 'UV254', lane(3), 50)).toBeNull();
    expect(labCurvesSignature(set)).toBe('');
    set.labCurvesOn = true;
    expect(getLabProfile(set, 'UV254', lane(3), 50)![5]).toBe(2);
    expect(getLabProfile(set, 'UV254', lane(4), 50)).toBeNull(); // no lab curve for lane 4
    expect(labCurvesSignature(set)).not.toBe('');
  });

  it('flags lab lanes that sit somewhere else than the app lanes', () => {
    const cfgCsv = 'id,x0,y0,length,width,direction_angle\n1,100,2000,50,25,0\n2,150,2000,50,25,-4\n';
    const files = [
      { name: 'lane_1_densitogram.csv', text: labCsv(50, () => ({ r: 1, g: 1, b: 1 })) },
      { name: 'lane_2_densitogram.csv', text: labCsv(50, () => ({ r: 1, g: 1, b: 1 })) },
      { name: 'lane_config_used.csv', text: cfgCsv },
    ];
    const { curves } = labCurvesFromFiles(files, 'mean');
    const cfg: any = { lanes: [lane(1), lane(2, { x0: 150 })] };
    expect(countMovedLabLanes(curves, cfg)).toBe(1); // lane 2 is tilted by 4 deg in the lab file
    const noPos = labCurvesFromFiles(files.slice(0, 2), 'mean').curves;
    expect(countMovedLabLanes(noPos, cfg)).toBeNull(); // positions unknown, lengths match
  });

  it('reads the server bundle', () => {
    const c = labCurvesFromBundle({
      method: 'mean',
      lanes: [{ id: 5, rows: 2, x0: 1, y0: 2, width: 25, direction_angle: 0.5, UV254: [1, 2, 3, 4, 5, 6] }],
    });
    expect(c.lanes[5].rows).toBe(2);
    expect(c.lanes[5].angle).toBe(0.5);
    expect(Array.from(c.lanes[5].rgb.UV254!)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
