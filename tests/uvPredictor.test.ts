import { describe, it, expect, beforeAll } from 'vitest';
import {
  calibrateEpsilonScaleFromMeasured,
  getSolventUvCutoff,
  predictMoleculeUvProfile,
  predictWellReactions,
  predictWellUv,
  predictPlateUv,
  extractWellForPrediction,
  UV_PRED_WAVELENGTHS,
} from '../src/engine/predictor';
import { exampleState } from '../src/context/runPayload';
import type { RunResult, RunRow, RunState } from '../src/types';

let rdkit: any;

beforeAll(async () => {
  const mod: any = await import('@rdkit/rdkit');
  const initFn = mod.default || mod;
  rdkit = await initFn();
});

describe('RDKit Chromophore & Beer-Lambert Plate UV-Vis Predictor', () => {
  it('resolves accurate UV cutoffs for common lab solvents', () => {
    expect(getSolventUvCutoff('DMSO').cutoffNm).toBe(268);
    expect(getSolventUvCutoff('Acetonitrile').cutoffNm).toBe(190);
    expect(getSolventUvCutoff('Ethanol').cutoffNm).toBe(205);
    expect(getSolventUvCutoff('Toluene').cutoffNm).toBe(284);
    expect(getSolventUvCutoff('Acetone').cutoffNm).toBe(330);
  });

  it('classifies aliphatic UV-silent molecules vs conjugated aromatic chromophores', () => {
    const pentanol = predictMoleculeUvProfile(rdkit, 'CCCCCO', { solvent: 'Ethanol' });
    expect(pentanol.uvActive).toBe(false);

    const benzaldehyde = predictMoleculeUvProfile(rdkit, 'O=Cc1ccccc1', { solvent: 'Ethanol' });
    expect(benzaldehyde.uvActive).toBe(true);
    expect(benzaldehyde.primaryLambdaNm).toBeGreaterThanOrEqual(240);
    expect(benzaldehyde.primaryLambdaNm).toBeLessThanOrEqual(295);

    const schiffBase = predictMoleculeUvProfile(rdkit, 'c1ccc(C=Nc2ccccc2)cc1', { solvent: 'Ethanol' });
    expect(schiffBase.uvActive).toBe(true);
    expect(schiffBase.primaryLambdaNm).toBeGreaterThan(300);
    expect(schiffBase.primaryEpsilon).toBeGreaterThan(10000);
  });

  it('models acid-base bathochromic shift for 4-nitrophenol in base vs neutral medium', () => {
    const neutral = predictMoleculeUvProfile(rdkit, 'O=[N+]([O-])c1ccc(O)cc1', {
      solvent: 'Ethanol',
      medium: 'neutral',
    });
    const basic = predictMoleculeUvProfile(rdkit, 'O=[N+]([O-])c1ccc(O)cc1', {
      solvent: 'Ethanol',
      medium: 'base',
    });
    expect(basic.primaryLambdaNm!).toBeGreaterThan((neutral.primaryLambdaNm || 0) + 50);
    expect(basic.primaryLambdaNm!).toBeGreaterThanOrEqual(385);
    expect(basic.visibleColorHint).toBeTruthy();
  });

  it('predicts bathochromic product shift and strict 0.50-1.00 AU dilution for benzaldehyde + aniline well', () => {
    const base = exampleState();
    const state: RunState = {
      ...base,
      reactionSolvent: 'Ethanol',
      reagents: [
        { ...base.reagents[0], code: 'A', name: 'Benzaldehyde', smiles: 'O=Cc1ccccc1' },
        { ...base.reagents[1], code: 'B', name: 'Aniline', smiles: 'Nc1ccccc1' },
      ],
    };

    const row: RunRow = {
      global_index: 0,
      plate_number: 0,
      container_id: 0,
      solvent_volume: 500,
      total_volume: 700,
      recipe: [
        { code: 'A', name: 'Benzaldehyde', target_concentration: 50, transfer_volume: 100, equivalence: 1 },
        { code: 'B', name: 'Aniline', target_concentration: 50, transfer_volume: 100, equivalence: 1 },
      ],
    };

    const ext = extractWellForPrediction(state, row);
    const rxnPred = predictWellReactions(rdkit, ext.substrates, ext.condition);
    expect(rxnPred.species.length).toBeGreaterThan(0);

    const uv = predictWellUv(rdkit, state, row, 0, rxnPred, {
      pathlengthCm: 1.0,
      targetMinAu: 0.5,
      targetMaxAu: 1.0,
    });

    expect(uv.excluded).toBe(false);
    expect(uv.hasReactionPrediction).toBe(true);
    expect(uv.diagnosticCue).toBe('red-shift');
    expect(uv.diagnosticWlNm).toBeGreaterThanOrEqual(305);
    expect(uv.diagnosticDeltaAu).toBeGreaterThan(1);

    // 50 mM chromophore at 1 cm pathlength requires substantial dilution to land in 0.50-1.00 AU
    expect(uv.recommendedDilution).toBeGreaterThan(100);
    expect(uv.projectedAbsAfterDilution).toBeGreaterThanOrEqual(0.45);
    expect(uv.projectedAbsAfterDilution).toBeLessThanOrEqual(1.05);
  });

  it('respects excluded wells, measured reagent reference calibration, and plate summary metrics', () => {
    const base = exampleState();
    const state: RunState = {
      ...base,
      reactionSolvent: 'DMSO',
      reagents: [
        { ...base.reagents[0], code: 'A', name: 'Benzaldehyde', smiles: 'O=Cc1ccccc1' },
        { ...base.reagents[1], code: 'B', name: 'Aniline', smiles: 'Nc1ccccc1' },
      ],
    };

    const activeRow: RunRow = {
      global_index: 0,
      plate_number: 0,
      container_id: 0,
      solvent_volume: 600,
      total_volume: 700,
      recipe: [
        { code: 'A', name: 'Benzaldehyde', target_concentration: 20, transfer_volume: 50, equivalence: 1 },
        { code: 'B', name: 'Aniline', target_concentration: 20, transfer_volume: 50, equivalence: 1 },
      ],
    };
    const skippedRow: RunRow = {
      ...activeRow,
      global_index: 1,
      container_id: 1,
      excluded: true,
    };

    const mockRun = {
      rows: [activeRow, skippedRow],
      plates: 1,
    } as unknown as RunResult;

    // Provide a measured reference spectrum for reagent A peaking at 340 nm
    const refValues = UV_PRED_WAVELENGTHS.map((wl) => Math.exp(-0.5 * Math.pow((wl - 340) / 18, 2)));
    const summary = predictPlateUv(rdkit, state, mockRun, 0, {}, {
      pathlengthCm: 1.0,
      targetMinAu: 0.5,
      targetMaxAu: 1.0,
      measuredRefs: {
        A: {
          spectrumId: 'meas_A',
          sampleName: 'Pure Benzaldehyde Ref',
          wavelengths: UV_PRED_WAVELENGTHS,
          values: refValues,
          refConcMm: 0.2,
          pathlengthCm: 1.0,
        },
      },
    });

    expect(summary.solvent.cutoffNm).toBe(268);
    expect(summary.wells.length).toBe(2);
    expect(summary.wells[1].excluded).toBe(true);
    expect(summary.wells[1].recommendedDilution).toBe(1);

    const reagA = summary.wells[0].species.find((s) => s.code === 'A')!;
    expect(reagA.profile.isEmpirical).toBe(false);
    expect(reagA.profile.primaryLambdaNm).toBe(340);
    expect(summary.uniformDilutionFactor).toBeGreaterThan(1);
  });

  it('supports NanoDrop 0.005 cm auto-range pathlength, conversion-aware sizing, and measured-well calibration', () => {
    const base = exampleState();
    const state: RunState = {
      ...base,
      reactionSolvent: 'DMSO',
      reagents: [
        { ...base.reagents[0], code: 'A', name: 'Benzaldehyde', smiles: 'O=Cc1ccccc1' },
        { ...base.reagents[1], code: 'B', name: 'Aniline', smiles: 'Nc1ccccc1' },
      ],
    };
    const row: RunRow = {
      global_index: 0,
      plate_number: 0,
      container_id: 0,
      solvent_volume: 500,
      total_volume: 700,
      recipe: [
        { code: 'A', name: 'Benzaldehyde', target_concentration: 50, transfer_volume: 100, equivalence: 1 },
        { code: 'B', name: 'Aniline', target_concentration: 50, transfer_volume: 100, equivalence: 1 },
      ],
    };

    const ext = extractWellForPrediction(state, row);
    const rxnPred = predictWellReactions(rdkit, ext.substrates, ext.condition);

    const ped1mm = predictWellUv(rdkit, state, row, 0, rxnPred, {
      pathlengthCm: 0.1,
      conversionFraction: 0.5,
      dilutionBasis: 'diagnostic',
    });
    const ndAuto005mm = predictWellUv(rdkit, state, row, 0, rxnPred, {
      pathlengthCm: 0.005,
      conversionFraction: 0.5,
      dilutionBasis: 'diagnostic',
    });
    const worstCase1mm = predictWellUv(rdkit, state, row, 0, rxnPred, {
      pathlengthCm: 0.1,
      conversionFraction: 0.25,
      dilutionBasis: 'worst-case',
    });
    const lowConvDiag1mm = predictWellUv(rdkit, state, row, 0, rxnPred, {
      pathlengthCm: 0.1,
      conversionFraction: 0.25,
      dilutionBasis: 'diagnostic',
    });

    // 0.05 mm (0.005 cm) is 20x shorter than 1 mm (0.1 cm)
    expect(ped1mm.sizingRefAu / ndAuto005mm.sizingRefAu).toBeCloseTo(20, 1);
    expect(ndAuto005mm.recommendedDilution).toBeLessThan(ped1mm.recommendedDilution);
    // Low-conversion monitoring-λ sizing is much lower than conservative worst-case 100%
    expect(lowConvDiag1mm.recommendedDilution).toBeLessThan(worstCase1mm.recommendedDilution);

    // Calibrate from a synthetic measured spectrum taken at 10x dilution showing 0.75 AU at diagnosticWlNm
    const anchorWl = ped1mm.sizingWlNm!;
    const measuredVals = UV_PRED_WAVELENGTHS.map((wl) =>
      0.75 * Math.exp(-0.5 * Math.pow((wl - anchorWl) / 25, 2))
    );
    const cal = calibrateEpsilonScaleFromMeasured(ped1mm, UV_PRED_WAVELENGTHS, measuredVals, {
      measuredDilution: 10,
      conversionFraction: 0.5,
      currentEpsilonScale: 1.0,
    });
    expect(cal).not.toBeNull();
    expect(cal!.anchorWlNm).toBe(anchorWl);

    // Applying calibrated epsilonScale makes predicted neat absorbance match 10 * 0.75 = 7.5 AU -> ~10x dilution
    const recalibrated = predictWellUv(rdkit, state, row, 0, rxnPred, {
      pathlengthCm: 0.1,
      conversionFraction: 0.5,
      dilutionBasis: 'diagnostic',
      epsilonScale: cal!.scale,
    });
    expect(recalibrated.sizingRefAu).toBeCloseTo(7.5, 0);
    expect(recalibrated.recommendedDilution).toBe(10);
  });
});
