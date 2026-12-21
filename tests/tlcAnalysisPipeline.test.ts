import {
  buildReproFigureData,
  figurePeaks,
  plateOverviewSvg,
  reproInteractiveHtml,
  shortPlateName,
  similarityFigureSvg,
  similaritySummaries,
  wellFigureSvg,
} from '../src/engine/tlcReproFigures';
import { describe, expect, it } from 'vitest';
import {
  analyzeTlcDataset,
  buildDemoReplicateTlcDatasets,
  buildDemoTlcComparisonDatasets,
  buildPlateReproducibilityMatrix,
  compareTwoLanes,
  compareTwoPlates,
  computeChromatogramSimilarityPct,
  evaluatePlateReproducibility,
  exportReproducibilityReportCsv,
  exportTlcComparisonCsv,
  parseTlcExportFile,
  resolveLaneSpots,
  rfEdgeWeight,
  type TlcPlateDataset,
  synthesizeDensitogram,
} from '../src/engine/tlcAnalysisPipeline';

describe('TLC Data Analysis & Visual Comparison Pipeline', () => {
  it('parses Robowski exported TLC CSV with multiple channels and reagent columns', () => {
    const csv = [
      'plate,set_name,well,tlc_lane,reaction,A_mM,B_mM,solvent_uL,channel,origin_px,front_px,migration_span_px,spot_count,primary_rf,delta_rf,rf_1,strength_1,area_pct_1,pos_px_1,rf_2,strength_2,area_pct_2,pos_px_2',
      '1,EtOAc_Hex_1_3,A1,0,1,50,0,500,UV 254 nm,60,620,560,1,0.720,,0.720,0.85,100,403,,,,',
      '1,EtOAc_Hex_1_3,A2,1,2,50,50,450,UV 254 nm,60,620,560,2,0.410,0.310,0.410,0.80,75,230,0.720,0.30,25,403',
      '1,EtOAc_Hex_1_3,A2,1,2,50,50,450,UV 366 nm,60,620,560,1,0.415,,0.415,0.65,100,232,,,,',
    ].join('\n');

    const datasets = parseTlcExportFile('plate1_tlc_analysis.csv', csv);
    expect(datasets).toHaveLength(1);
    const ds = datasets[0];
    expect(ds.format).toBe('csv');
    expect(ds.reagentCodes).toEqual(['A', 'B']);
    expect(ds.channels).toContain('UV254');
    expect(ds.channels).toContain('UV366');
    expect(ds.lanes).toHaveLength(2);
    expect(ds.lanes[1].well).toBe('A2');
    expect(ds.lanes[1].reagents).toEqual({ A: 50, B: 50 });

    // Merging UV254 (0.410) + UV366 (0.415) collapses co-eluting peaks into one spot with both channels
    const merged = resolveLaneSpots(ds.lanes[1], 'merged', 0.03, 0.1);
    expect(merged).toHaveLength(2);
    expect(merged[0].rf).toBeCloseTo(0.412, 2);
    expect(merged[0].channels).toContain('UV254');
    expect(merged[0].channels).toContain('UV366');
  });

  it('parses Robowski exported TLC JSON with runInfo and multiple plate sets', () => {
    const jsonPayload = {
      format: 'Robowski-TLC-Analysis-Export',
      version: '1.0',
      plateNumber: 1,
      runInfo: {
        runName: 'Mannich_Screen',
        reagents: [
          { code: 'A', name: 'Propiophenone', stock: 500, solvent: 'DMSO' },
          { code: 'B', name: 'Formaldehyde', stock: 500, solvent: 'DMSO' },
        ],
      },
      plates: [
        {
          setName: 'Run_25C',
          channelsLoaded: ['UV254'],
          lanes: [
            {
              laneId: 0,
              well: 'A1',
              vialId: 0,
              reactionNumber: 1,
              reagents: [{ code: 'A', targetConcentration_mM: 50 }],
              channels: {
                UV254: {
                  channelKey: 'UV254',
                  spots: [{ rf: 0.72, strength: 0.9, areaPct: 100 }],
                },
              },
            },
            {
              laneId: 1,
              well: 'A2',
              vialId: 1,
              reactionNumber: 2,
              reagents: [
                { code: 'A', targetConcentration_mM: 50 },
                { code: 'B', targetConcentration_mM: 75 },
              ],
              channels: {
                UV254: {
                  channelKey: 'UV254',
                  spots: [{ rf: 0.36, strength: 0.85, areaPct: 100 }],
                },
              },
            },
          ],
        },
      ],
    };

    const datasets = parseTlcExportFile('mannich_tlc.json', JSON.stringify(jsonPayload));
    expect(datasets).toHaveLength(1);
    expect(datasets[0].reagentNames.A).toBe('Propiophenone');
    expect(datasets[0].lanes[1].reagents.B).toBe(75);
  });

  it('classifies SM vs product outcomes, purification ΔRf, Rf clusters, densitograms, and Plate A vs B diffs', () => {
    const [plate25C, plate80C] = buildDemoTlcComparisonDatasets();
    const referenceBands = [
      { id: 'sm1', rf: 0.72, role: 'sm' as const, label: 'SM 0.72' },
      { id: 'sm2', rf: 0.24, role: 'sm' as const, label: 'SM 0.24' },
      { id: 'tgt1', rf: 0.41, role: 'target' as const, label: 'Target 0.41' },
    ];

    const anA = analyzeTlcDataset(plate25C, {
      channelMode: 'merged',
      rfTolerance: 0.03,
      minStrength: 0.15,
      referenceBands,
    });
    const anB = analyzeTlcDataset(plate80C, {
      channelMode: 'merged',
      rfTolerance: 0.03,
      minStrength: 0.15,
      referenceBands,
    });

    // A1 and A2 are SM-only controls; F9 is empty
    expect(anA.byContainerId[0].outcome).toBe('sm-only');
    expect(anA.byContainerId[1].outcome).toBe('sm-only');
    expect(anA.byContainerId[53].outcome).toBe('empty');

    // Higher temperature plate should show higher mean new product share
    expect(anB.meanNewProductPct).toBeGreaterThan(anA.meanNewProductPct);
    expect(anA.clusters.length).toBeGreaterThanOrEqual(3);

    // Purification ΔRf for a fully converted hit at Rf 0.41 vs SM 0.24 / 0.72 should be ~0.17
    const hitLane = anB.lanes.find((l) => l.outcome === 'clean-hit' && l.targetHit && l.smSpotCount === 0)!;
    expect(hitLane).toBeDefined();
    expect(hitLane.separationDeltaRf).toBeGreaterThan(0.12);

    // Synthetic densitogram peaks near the lane's primary Rf
    const dens = synthesizeDensitogram(hitLane.spots, 201);
    expect(dens.rfGrid).toHaveLength(201);
    let maxIdx = 0;
    for (let i = 1; i < dens.total.length; i += 1) {
      if (dens.total[i] > dens.total[maxIdx]) maxIdx = i;
    }
    expect(Math.abs(dens.rfGrid[maxIdx] - hitLane.primaryRf!)).toBeLessThan(0.03);

    // Identical lane similarity = 100%, pure SM control vs fully-converted clean hit is near 0%
    expect(computeChromatogramSimilarityPct(hitLane.spots, hitLane.spots)).toBeCloseTo(100, 1);
    const pair = compareTwoLanes(anA.byContainerId[0], 'A1', hitLane, hitLane.lane.well, 0.03);
    expect(pair.similarityPct).toBeLessThan(10);

    // Plate-to-plate diff detects progression from 25°C to 80°C
    const diff = compareTwoPlates(anA, anB, 0.03);
    const changedWells = Object.values(diff).filter(
      (d) => d.status !== 'unchanged' && d.status !== 'missing'
    );
    expect(changedWells.length).toBeGreaterThan(10);

    // Comparison CSV export includes diff columns
    const csvOut = exportTlcComparisonCsv(anA, anB, diff);
    expect(csvOut.split('\n')[0]).toContain('Purification_Delta_Rf');
    expect(csvOut.split('\n')[0]).toContain('Fingerprint_Similarity_Pct');
  });

  it('evaluates plate reproducibility, systematic Rf shift, column front tilt, and N×N replicate matrix', () => {
    const [rep1, rep2, rep3] = buildDemoReplicateTlcDatasets();
    const opts = {
      channelMode: 'merged' as const,
      rfTolerance: 0.03,
      minStrength: 0.15,
      referenceBands: [],
    };
    const an1 = analyzeTlcDataset(rep1, opts);
    const an2 = analyzeTlcDataset(rep2, opts);
    const an3 = analyzeTlcDataset(rep3, opts);

    // Self-comparison must be 100% reproducible with 0 RMSD
    const selfRep = evaluatePlateReproducibility(an1, an1, 0.03);
    expect(selfRep.verdict).toBe('high');
    expect(selfRep.meanSimilarityPct).toBe(100);
    expect(selfRep.spotF1Pct).toBe(100);
    expect(selfRep.rfRmsd).toBe(0);

    // Uniform +0.045 Rf chamber drift should be classified as 'systematic-drift' with ~100% drift-corrected similarity
    const shiftedDataset = {
      ...rep1,
      id: 'shifted_demo',
      label: 'Uniform +0.045 Shift',
      lanes: rep1.lanes.map((lane) => ({
        ...lane,
        spotsByChannel: {
          UV254: (lane.spotsByChannel.UV254 || []).map((s) => ({
            ...s,
            rf: Math.min(0.98, +(s.rf + 0.045).toFixed(3)),
          })),
          UV366: (lane.spotsByChannel.UV366 || []).map((s) => ({
            ...s,
            rf: Math.min(0.98, +(s.rf + 0.045).toFixed(3)),
          })),
        },
      })),
    };
    const anShifted = analyzeTlcDataset(shiftedDataset, opts);
    const driftRep = evaluatePlateReproducibility(an1, anShifted, 0.03);
    expect(driftRep.verdict).toBe('systematic-drift');
    expect(driftRep.rfBias).toBeCloseTo(0.045, 2);
    expect(driftRep.driftCorrectedMeanSimPct).toBeGreaterThan(98);
    expect(driftRep.driftCorrectedSpotF1Pct).toBeGreaterThan(98);

    // Rep 1 vs Rep 2: highly reproducible overall, with B8, D4, F2 ranked at top of discrepant wells
    const rep12 = evaluatePlateReproducibility(an1, an2, 0.03);
    expect(rep12.verdict).toBe('high');
    expect(rep12.meanSimilarityPct).toBeGreaterThan(88);
    expect(rep12.spotF1Pct).toBeGreaterThan(90);
    const topOutliers = rep12.discrepantWells.slice(0, 4).map((w) => w.well);
    expect(topOutliers).toContain('B8');
    expect(topOutliers).toContain('D4');

    // Rep 1 vs Rep 3: lower similarity and clear left-to-right column ΔRf tilt (Col 1 negative, Col 9 positive)
    const rep13 = evaluatePlateReproducibility(an1, an3, 0.03);
    expect(rep13.meanSimilarityPct).toBeLessThan(rep12.meanSimilarityPct);
    expect(rep13.columnMeanDeltaRf[0]!).toBeLessThan(-0.015);
    expect(rep13.columnMeanDeltaRf[8]!).toBeGreaterThan(0.015);

    // 3×3 N×N matrix has 100% diagonal and matches pairwise similarity
    const matrix = buildPlateReproducibilityMatrix([an1, an2, an3], 0.03);
    expect(matrix).toHaveLength(3);
    expect(matrix[0][0].meanSimilarityPct).toBe(100);
    expect(matrix[1][1].meanSimilarityPct).toBe(100);
    expect(matrix[2][2].meanSimilarityPct).toBe(100);
    expect(matrix[0][1].meanSimilarityPct).toBe(rep12.meanSimilarityPct);
    expect(matrix[0][2].meanSimilarityPct).toBe(rep13.meanSimilarityPct);

    // Reproducibility CSV export contains summary + per-well headers
    const reproCsv = exportReproducibilityReportCsv(rep12);
    expect(reproCsv).toContain('# Reproducibility Summary');
    expect(reproCsv).toContain('Drift_Corrected_Similarity_Pct');
    expect(reproCsv).toContain('Mean_Delta_Rf_B_minus_A');
  });
});

describe('plate reproducibility: line-up, origin/front weighting, spot counts', () => {
  const opts = { channelMode: 'merged' as const, rfTolerance: 0.03, minStrength: 0.15, referenceBands: [] };

  // 54-lane head-to-head plate: lanes 0–26 lower half, 27–53 upper half. Every lane carries
  // a different but realistic set of spots so the line-up has many anchors.
  const baseSpots = (lane: number) => {
    const r = (k: number) => ((lane * 37 + k * 17) % 23) / 23;
    return [
      { rf: 0.04, strength: 0.4 }, // origin residue
      { rf: 0.2 + 0.08 * r(1), strength: 1.0 },
      { rf: 0.42 + 0.08 * r(2), strength: 0.7 },
      { rf: 0.66 + 0.08 * r(3), strength: 0.8 },
    ];
  };
  const makePlate = (
    id: string,
    spotsFor: (lane: number) => Array<{ rf: number; strength: number }>
  ): TlcPlateDataset => ({
    id,
    label: id,
    sourceFile: `${id}.csv`,
    format: 'csv',
    plateNumber: 1,
    setName: 'Set 1',
    channels: ['UV254'],
    reagentCodes: [],
    reagentNames: {},
    lanes: Array.from({ length: 54 }, (_, lane) => ({
      well: `W${lane}`,
      containerId: lane,
      laneId: lane,
      reactionIndex: lane,
      reagents: {},
      solventUl: null,
      originPx: 140,
      frontPx: 1000,
      spanPx: 860,
      spotsByChannel: {
        UV254: spotsFor(lane).map((s) => ({
          rf: +Math.max(0, Math.min(1, s.rf)).toFixed(3),
          strength: s.strength,
          areaPct: null,
          posPx: null,
          channel: 'UV254' as const,
          channels: ['UV254' as const],
        })),
      },
    })),
  });
  // Plate B ran higher: +0.035 on the lower half, +0.02 on the upper half, plus a solvent
  // front that is uneven from side to side (up to ±0.02 across each half).
  const shiftFor = (lane: number) => {
    const inUpper = lane >= 27;
    const pos = inUpper ? (lane - 27) / 26 : lane / 26;
    return (inUpper ? 0.02 : 0.035) + 0.02 * (pos * 2 - 1);
  };
  const moved = (lane: number) =>
    baseSpots(lane).map((s) => (s.rf < 0.08 ? s : { ...s, rf: s.rf + shiftFor(lane) }));

  it('gives origin and front spots less weight than mid-plate spots', () => {
    expect(rfEdgeWeight(0.5)).toBe(1);
    expect(rfEdgeWeight(0.15)).toBe(1);
    expect(rfEdgeWeight(0.02)).toBeCloseTo(0.3, 5);
    expect(rfEdgeWeight(0.98)).toBeCloseTo(0.3, 5);
    expect(rfEdgeWeight(0.05)).toBeGreaterThan(0.3);
    expect(rfEdgeWeight(0.05)).toBeLessThan(1);
  });

  it('lines up each half separately, including an uneven front, and calls it a shift not a failure', () => {
    const A = analyzeTlcDataset(makePlate('A', baseSpots), opts);
    const B = analyzeTlcDataset(makePlate('B', moved), opts);
    const rep = evaluatePlateReproducibility(A, B, 0.03);
    expect(rep.verdict).toBe('systematic-drift');
    expect(rep.driftCorrectedMeanSimPct).toBeGreaterThan(95);
    expect(rep.driftCorrectedSpotF1Pct).toBeGreaterThan(95);
    expect(rep.divergentWellCount).toBe(0);
    const lower = rep.alignment.find((a) => a.group === 'lower')!;
    const upper = rep.alignment.find((a) => a.group === 'upper')!;
    expect(lower.shiftAtMidRf).toBeCloseTo(0.035, 2);
    expect(upper.shiftAtMidRf).toBeCloseTo(0.02, 2);
    expect(lower.tiltSpanRf).toBeGreaterThan(0.012);
    expect(rep.alignmentSummary).toContain('lower half');
    expect(rep.verdictExplanation).toContain('different height');
  });

  it('does not fail a well over an extra faint spot or an extra spot on the origin/front', () => {
    const A = analyzeTlcDataset(makePlate('A', baseSpots), opts);
    const B = analyzeTlcDataset(
      makePlate('B', (lane) => {
        const s = baseSpots(lane);
        if (lane === 5) s.push({ rf: 0.97, strength: 0.7 }); // front artefact
        if (lane === 6) s.push({ rf: 0.31, strength: 0.18 }); // barely-there spot
        return s;
      }),
      opts
    );
    const rep = evaluatePlateReproducibility(A, B, 0.03);
    expect(rep.byContainerId[5].status).toBe('reproducible');
    expect(rep.byContainerId[6].status).toBe('reproducible');
    expect(rep.verdict).toBe('high');
  });

  it('still flags a lane with a real new spot, even after lining the plates up', () => {
    const A = analyzeTlcDataset(makePlate('A', baseSpots), opts);
    const B = analyzeTlcDataset(
      makePlate('B', (lane) => {
        const s = moved(lane);
        if (lane === 10) s.push({ rf: 0.56 + shiftFor(lane), strength: 0.9 }); // new product
        if (lane === 40) s.splice(2, 1); // a strong spot disappeared
        return s;
      }),
      opts
    );
    const rep = evaluatePlateReproducibility(A, B, 0.03);
    expect(rep.byContainerId[10].status).toBe('divergent');
    expect(rep.byContainerId[40].status).toBe('divergent');
    expect(rep.divergentWellCount).toBe(2);
  });
});


describe('plate reproducibility from lane traces', () => {
  const opts = { channelMode: 'merged' as const, rfTolerance: 0.03, minStrength: 0.15, referenceBands: [] };
  const gauss = (rf: number, at: number, h: number, w = 0.025) => h * Math.exp(-((rf - at) ** 2) / (2 * w * w));
  // A trace on the 101-point Rf grid, with a little deterministic "noise".
  const traceOf = (peaks: Array<[number, number]>, seed: number) =>
    Array.from({ length: 101 }, (_, i) => {
      const rf = i / 100;
      const noise = (((i * 7919 + seed * 104729) % 97) / 97 - 0.5) * 0.6;
      return +(peaks.reduce((acc, [at, h]) => acc + gauss(rf, at, h), 0) + noise).toFixed(1);
    });
  const lanePeaks = (lane: number): Array<[number, number]> => {
    const r = (k: number) => ((lane * 37 + k * 17) % 23) / 23;
    return [
      [0.2 + 0.1 * r(1), 60],
      [0.45 + 0.1 * r(2), 35],
      [0.7 + 0.1 * r(3), 25],
    ];
  };
  const plate = (id: string, peaksFor: (lane: number) => Array<[number, number]>, seed: number): TlcPlateDataset => ({
    id,
    label: id,
    sourceFile: `${id}.csv`,
    format: 'csv',
    plateNumber: 1,
    setName: 'Set 1',
    channels: ['UV254'],
    reagentCodes: [],
    reagentNames: {},
    lanes: Array.from({ length: 54 }, (_, lane) => ({
      well: `W${lane}`,
      containerId: lane,
      laneId: lane,
      reactionIndex: lane,
      reagents: {},
      solventUl: null,
      originPx: 140,
      frontPx: 1000,
      spanPx: 860,
      // Spot lists deliberately disagree (as hand-picked lists can); traces should decide.
      spotsByChannel: {
        UV254: (seed % 2 ? lanePeaks(lane).slice(0, 2) : lanePeaks(lane)).map(([rf]) => ({
          rf,
          strength: 0.3,
          areaPct: null,
          posPx: null,
          channel: 'UV254' as const,
          channels: ['UV254' as const],
        })),
      },
      traceByChannel: { UV254: traceOf(peaksFor(lane), seed + lane) },
    })),
  });

  it('reads lane traces from an exported CSV', () => {
    const traceHead = Array.from({ length: 101 }, (_, i) => `trace_rf_${String(i).padStart(3, '0')}`);
    const vals = Array.from({ length: 101 }, (_, i) => (i === 40 ? 50 : 0));
    const csv = [
      ['plate', 'set_name', 'well', 'tlc_lane', 'channel', 'rf_1', 'strength_1', ...traceHead].join(','),
      ['1', 'Set 1', 'A1', '0', 'UV 254 nm', '0.4', '1', ...vals].join(','),
    ].join('\n');
    const [ds] = parseTlcExportFile('t.csv', csv);
    const tr = ds.lanes[0].traceByChannel?.UV254;
    expect(tr).toHaveLength(101);
    expect(tr![40]).toBe(50);
    expect(tr![0]).toBe(0);
  });

  it('two plates with the same traces are highly reproducible even when the spot lists disagree', () => {
    const A = analyzeTlcDataset(plate('A', lanePeaks, 0), opts);
    const B = analyzeTlcDataset(plate('B', lanePeaks, 1), opts);
    const rep = evaluatePlateReproducibility(A, B, 0.03);
    expect(rep.traceWellCount).toBe(54);
    expect(rep.meanTraceSimPct!).toBeGreaterThan(95);
    expect(rep.verdict).toBe('high');
    expect(rep.divergentWellCount).toBe(0);
  });

  it('lines traces up when plate B ran higher, and still catches a lane with a new spot', () => {
    const shifted = (lane: number) => {
      const d = lane >= 27 ? 0.04 : 0.025;
      const peaks = lanePeaks(lane).map(([at, h]) => [at + d, h] as [number, number]);
      if (lane === 12) peaks.push([0.6 + d, 55]); // new product only on plate B
      return peaks;
    };
    const A = analyzeTlcDataset(plate('A', lanePeaks, 0), opts);
    const B = analyzeTlcDataset(plate('B', shifted, 2), opts);
    const rep = evaluatePlateReproducibility(A, B, 0.03);
    expect(rep.meanTraceAlignedSimPct!).toBeGreaterThan(rep.meanTraceSimPct! + 3);
    expect(rep.verdict).toBe('systematic-drift');
    expect(rep.byContainerId[12].status).toBe('divergent');
    expect(rep.divergentWellCount).toBe(1);
    const upper = rep.alignment.find((a) => a.group === 'upper')!;
    expect(upper.shiftAtMidRf).toBeCloseTo(0.04, 2);
  });

  it('builds slide figures: plate overview, single well and interactive page, with Plate B lined up', () => {
    const shifted = (lane: number) =>
      lanePeaks(lane).map(([at, h]) => [at + (lane >= 27 ? 0.04 : 0.025), h] as [number, number]);
    const A = analyzeTlcDataset(plate('A', lanePeaks, 0), opts);
    const B = analyzeTlcDataset(plate('B', shifted, 2), opts);
    const rep = evaluatePlateReproducibility(A, B, 0.03);
    const data = buildReproFigureData({ report: rep, analysisA: A, analysisB: B, channelMode: 'merged', nameA: 'Run 1 <a>' });
    expect(data.wells).toHaveLength(54);
    expect(data.nameA).toBe('Run 1 <a>');
    // Lined-up B peaks sit on A's peaks; as photographed they do not.
    const w = data.wells[30];
    const pkA = figurePeaks(w.a)[0].rf;
    const near = (c: typeof w.b) => Math.min(...figurePeaks(c).map((p) => Math.abs(p.rf - pkA)));
    expect(near(w.b)).toBeLessThan(0.015);
    expect(near(w.bRaw)).toBeGreaterThan(0.025);

    const ov = plateOverviewSvg(data);
    expect(ov.svg.startsWith('<svg')).toBe(true);
    expect(ov.svg).toContain('Run 1 &lt;a&gt;');
    expect(ov.svg).not.toContain('Run 1 <a>');
    expect((ov.svg.match(/<rect [^>]*rx="8"/g) || []).length).toBe(54);
    const well = wellFigureSvg(data, w.containerId)!;
    expect(well.svg).toContain('Trace match');
    const html = reproInteractiveHtml(data);
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('Line up Plate B');
    expect(shortPlateName('UJG-R0037_tlc_analysis_plate_1_2026-12-16 (Set 1)')).toBe('UJG-R0037');
  });

  it('scores whole densitograms per channel and draws the similarity slide', () => {
    const shifted = (lane: number) => {
      const peaks = lanePeaks(lane).map(([at, h]) => [at + (lane >= 27 ? 0.04 : 0.025), h] as [number, number]);
      if (lane === 12) peaks.push([0.6, 55]); // a new spot only on plate B
      return peaks;
    };
    const A = analyzeTlcDataset(plate('A', lanePeaks, 0), opts);
    const B = analyzeTlcDataset(plate('B', shifted, 2), opts);
    const rep = evaluatePlateReproducibility(A, B, 0.03);
    const c = rep.byContainerId[30].traceByChannel!.UV254!;
    expect(c.aligned).toBeGreaterThan(95);
    expect(c.aligned).toBeGreaterThan(c.raw);
    expect(c.signal).toBeGreaterThan(2);
    expect(rep.byContainerId[12].traceByChannel!.UV254!.aligned).toBeLessThan(c.aligned - 5);

    const data = buildReproFigureData({ report: rep, analysisA: A, analysisB: B, channelMode: 'merged' });
    const sums = similaritySummaries(data);
    const uv = sums.find((x) => x.key === 'UV254')!;
    expect(uv.scores).toHaveLength(54);
    expect(uv.median!).toBeGreaterThan(95);
    expect(sums.find((x) => x.key === 'UV366')).toBeUndefined(); // channel not in the export: not drawn
    expect(similaritySummaries(data, false).find((x) => x.key === 'UV254')!.median!).toBeLessThan(uv.median!);

    const fig = similarityFigureSvg(data, { interactive: true });
    expect(fig.svg.startsWith('<svg')).toBe(true);
    expect(fig.svg).toContain('Whole-densitogram similarity');
    expect(fig.svg).toContain('Weakest match: well W12');
    expect((fig.svg.match(/class="tile"/g) || []).length).toBe(54 * 2); // UV254 + combined
    expect(reproInteractiveHtml(data)).toContain('Densitogram similarity');
  });
});
