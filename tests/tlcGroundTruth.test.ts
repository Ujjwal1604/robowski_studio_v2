import { describe, it, expect } from 'vitest';
import {
  analyzeLaneStripRgb,
  analyzeProfileHistogram,
  BUILTIN_GT_DETECTORS,
  decodeArray,
  decodeStrip,
  encodeArray,
  encodeStrip,
  formatGroundTruthReport,
  groundTruthLanesCsv,
  matchSpots,
  parseGroundTruthFile,
  scoreGroundTruth,
  TLC_GT_FORMAT,
  TLC_GT_VERSION,
  type GtFile,
  type GtLane,
  type TlcSpot,
} from '../src/engine';

const W = 40;
const L = 600;
const ORIGIN = 50;
const FRONT = 560;

/** UV254-style lane: bright green silica, dark Gaussian spots at the given chromatographic positions. */
function makeStrip(spots: Array<{ pos: number; depth: number; sigma?: number }>): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(W * L * 4);
  for (let y = 0; y < L; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      rgba[i] = 40;
      rgba[i + 1] = 200;
      rgba[i + 2] = 60;
      rgba[i + 3] = 255;
    }
  }
  for (const s of spots) {
    const sy = s.sigma ?? 9;
    const sx = W * 0.18;
    for (let pos = 0; pos < L; pos++) {
      const dy = (pos - s.pos) / sy;
      if (Math.abs(dy) > 4) continue;
      const y = L - 1 - pos;
      for (let x = 0; x < W; x++) {
        const dx = (x - (W - 1) / 2) / sx;
        const w = Math.exp(-0.5 * (dx * dx + dy * dy));
        const i = (y * W + x) * 4;
        rgba[i + 1] = Math.max(0, Math.round(rgba[i + 1] - s.depth * w));
      }
    }
  }
  return rgba;
}

function makeLane(laneId: number, rgba: Uint8ClampedArray, truthPos: number[]): { lane: GtLane; profile: number[] } {
  const { profile } = analyzeLaneStripRgb(rgba, W, L, 'UV254', 0.35, false);
  const lane: GtLane = {
    laneId,
    well: `A${laneId + 1}`,
    half: 0,
    origin: ORIGIN,
    front: FRONT,
    originManual: true,
    frontManual: false,
    originAuto: ORIGIN + 6,
    frontAuto: null,
    radius: 24,
    truth: truthPos.map((pos) => ({ pos, rf: (pos - ORIGIN) / (FRONT - ORIGIN) })),
    channels: {
      UV254: {
        strip: encodeStrip(rgba, false),
        width: W,
        length: L,
        coreFraction: 0.35,
        profileCheck: encodeArray(profile, 'f32'),
      },
    },
  };
  return { lane, profile };
}

function makeFile(): GtFile {
  const a = makeLane(0, makeStrip([{ pos: 200, depth: 110 }, { pos: 400, depth: 90 }]), [200, 400]);
  const b = makeLane(1, makeStrip([{ pos: 300, depth: 120 }]), [300]);
  const c = makeLane(2, makeStrip([]), []); // verified blank lane
  const histogram = analyzeProfileHistogram([a.profile, b.profile, c.profile], -1, 0.06, 0.94);
  return {
    format: TLC_GT_FORMAT,
    version: TLC_GT_VERSION,
    exportedAt: '2026-12-16T00:00:00.000Z',
    app: { detectorMode: 'densitogram', spotProminence: 0.28, coreFraction: 0.35 },
    plates: [
      {
        setName: 'Set 1',
        plateIndex: 0,
        imageNames: { UV254: 'synthetic.png' },
        histograms: { UV254: histogram },
        lanes: [a.lane, b.lane, c.lane],
      },
    ],
  };
}

const spot = (pos: number, confidence = 0.8): TlcSpot => ({ pos, rf: 0, strength: 0.5, confidence });

describe('TLC ground-truth harness', () => {
  it('round-trips u8 and f32 strips and arrays losslessly', () => {
    const rgba = makeStrip([{ pos: 250, depth: 80 }]);
    const back = decodeStrip(encodeStrip(rgba, false));
    expect(back).toBeInstanceOf(Uint8ClampedArray);
    expect(Array.from(back)).toEqual(Array.from(rgba));

    const f = new Float32Array([0.5, 1.25, 300.75, 4, 0, 0, 0, 255]);
    const fb = decodeStrip(encodeStrip(f, true));
    expect(fb).toBeInstanceOf(Float32Array);
    expect(Array.from(fb)).toEqual([0.5, 1.25, 300.75, 255, 0, 0, 0, 255]);

    const prof = [1.5, -2.25, 1e-3, 254.9];
    const pb = decodeArray(encodeArray(prof, 'f32'));
    expect(Array.from(pb).map((v) => +v.toFixed(4))).toEqual([1.5, -2.25, 0.001, 254.9]);
  });

  it('matches closest pairs one-to-one within tolerance and reports FP / FN', () => {
    const span = 500;
    const m = matchSpots([100, 110, 300], [spot(104), spot(108, 0.3), spot(420)], 10, span);
    expect(m.matches.map((x) => [x.truthPos, x.detPos])).toEqual([
      [100, 104],
      [110, 108],
    ]);
    expect(m.matches[0].errRf).toBeCloseTo(4 / span, 6);
    expect(m.falseNegatives).toEqual([300]);
    expect(m.falsePositives.map((s) => s.pos)).toEqual([420]);
  });

  it('replays exported lanes exactly and scores every built-in detector', () => {
    const file = parseGroundTruthFile(JSON.stringify(makeFile()));
    const report = scoreGroundTruth([{ name: 'synthetic.tlcgt.json', data: file }], {
      tolerancesRf: [0.02, 0.05],
    });

    expect(report.lanes).toBe(3);
    expect(report.blankLanes).toBe(1);
    expect(report.truthSpots).toBe(3);
    expect(report.fidelity.samples).toBe(3);
    expect(report.fidelity.maxAbsDiff).toBeLessThan(1e-3);
    expect(report.originGeometry.lanes).toBe(3);
    expect(report.originGeometry.medianAbsErrPx).toBe(6);

    expect(report.rows).toHaveLength(BUILTIN_GT_DETECTORS.length * 2);
    const dens = report.rows.find((r) => r.detector === 'densitogram' && r.tolRf === 0.05)!;
    expect(dens.recall).toBe(1);
    expect(dens.fp).toBe(0);
    expect(dens.perfectLanes).toBe(3);
    expect(Math.abs(dens.meanSignedErrRf!)).toBeLessThan(0.01);

    const text = formatGroundTruthReport(report);
    expect(text).toContain('Replay fidelity: OK');
    expect(text).toContain('densitogram');
    const csv = groundTruthLanesCsv(report);
    expect(csv.split('\n')[0]).toContain('truth_rf');
    expect(csv.trim().split('\n')).toHaveLength(1 + 3 * BUILTIN_GT_DETECTORS.length);
  });

  it('evaluates a prominence sweep and flags a tampered profile as a fidelity problem', () => {
    const data = makeFile();
    const ch = data.plates[0].lanes[0].channels.UV254!;
    const prof = Array.from(decodeArray(ch.profileCheck));
    prof[300] += 5;
    ch.profileCheck = encodeArray(prof, 'f32');

    const report = scoreGroundTruth([{ name: 'x', data }], {
      detectors: BUILTIN_GT_DETECTORS.filter((d) => d.id === 'densitogram'),
      prominences: [0.1, 0.5],
      tolerancesRf: [0.03],
    });
    expect(report.rows.map((r) => r.prominence)).toEqual([0.1, 0.5]);
    expect(report.fidelity.maxAbsDiff).toBeGreaterThan(4);
    expect(report.fidelity.worst?.laneId).toBe(0);
  });

  it('rejects files that are not ground-truth exports', () => {
    expect(() => parseGroundTruthFile('{"format":"other"}')).toThrow(/ground-truth/);
  });
});
