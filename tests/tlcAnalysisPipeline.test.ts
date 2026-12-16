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

