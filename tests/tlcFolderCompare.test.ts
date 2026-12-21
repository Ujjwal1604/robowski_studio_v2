import { describe, expect, it } from 'vitest';
import { buildFolderPlate, folderPlatePicture, scanFolder } from '../src/engine/tlcFolderCompare';
import { analyzeTlcDataset, evaluatePlateReproducibility } from '../src/engine/tlcAnalysisPipeline';

const ROWS = 600;
const ORIGIN = 80;
const FRONT = 520;

/** A lab-style densitogram CSV: bright silica, a dark pencil/spot line at the origin, a wet/dry step and
 * thin line at the front, and dark spots at the given Rf values (UV254 = green channel darkening). */
function laneCsv(spots: number[], frontAt = FRONT, seed = 1): string {
  const head = ',UV254_blue,UV254_green,UV254_red,UV366_blue,UV366_green,UV366_red,White_blue,White_green,White_red';
  const out = [head];
  let r = seed;
  const noise = () => {
    r = (r * 16807) % 2147483647;
    return (r / 2147483647 - 0.5) * 1.5;
  };
  for (let j = 0; j < ROWS; j++) {
    let g = j <= frontAt ? 170 : 182; // wet below the front, dry above
    g -= 70 * Math.exp(-(((j - ORIGIN) / 4) ** 2)); // origin
    g -= 25 * Math.exp(-(((j - frontAt) / 1.5) ** 2)); // front line
    for (const rf of spots) g -= 60 * Math.exp(-(((j - (ORIGIN + rf * (frontAt - ORIGIN))) / 9) ** 2));
    g += noise();
    const w = 200 + noise();
    out.push([j, 40, g.toFixed(2), 40, 20, 20, 20, w.toFixed(2), w.toFixed(2), w.toFixed(2)].join(','));
  }
  return out.join('\n');
}

const folder = (spotsFor: (id: number) => number[], seed: number) =>
  Array.from({ length: 54 }, (_, id) => ({ name: `lane_${id}_densitogram.csv`, text: laneCsv(spotsFor(id), FRONT, seed + id) }));

describe('densitogram folder comparison', () => {
  const spots = (id: number) => [0.2 + (id % 5) * 0.12, 0.75 - (id % 3) * 0.1];

  it('finds the origin and front on the curves and builds a plate with Rf traces', () => {
    const scan = scanFolder(folder(spots, 1));
    expect(scan.lanes).toHaveLength(54);
    for (const half of [0, 1] as const) {
      expect(Math.abs(scan.autoLines[half].origin![1] - ORIGIN)).toBeLessThan(6);
      expect(Math.abs(scan.autoLines[half].front![1] - FRONT)).toBeLessThan(6);
    }
    const plate = buildFolderPlate(scan, 'A');
    expect(plate.laneCount).toBe(54);
    expect(plate.skippedLanes).toHaveLength(0);
    const lane = plate.dataset.lanes.find((l) => l.laneId === 7)!;
    expect(lane.well).toBe('B2');
    const tr = lane.traceByChannel!.UV254!;
    expect(tr).toHaveLength(101);
    // The strongest point of the trace sits on one of the lane's spots.
    const peak = tr.indexOf(Math.max(...tr.slice(5, 95)));
    expect(Math.min(...spots(7).map((rf) => Math.abs(peak / 100 - rf)))).toBeLessThan(0.03);
    expect(folderPlatePicture(scan, 50)).toHaveLength(54);
  });

  it('uses a line the user moved, and two copies of the same plate match', () => {
    const scan = scanFolder(folder(spots, 1));
    const moved = buildFolderPlate(scan, 'A', {
      lines: [{ origin: scan.autoLines[0].origin, front: [400, 400, 400] }, null],
    });
    const g = moved.geometry.find((x) => x.laneId === 3)!;
    expect(g.front).toBe(400);
    expect(moved.geometry.find((x) => x.laneId === 40)!.front).toBeGreaterThan(FRONT - 6);

    const opts = { channelMode: 'merged' as const, rfTolerance: 0.03, minStrength: 0.15, referenceBands: [] };
    const a = analyzeTlcDataset(buildFolderPlate(scan, 'A').dataset, opts);
    const b = analyzeTlcDataset(buildFolderPlate(scanFolder(folder(spots, 99)), 'B').dataset, opts);
    const rep = evaluatePlateReproducibility(a, b, 0.03);
    expect(rep.byContainerId[0].traceByChannel!.UV254!.aligned).toBeGreaterThan(95);
  });
});
