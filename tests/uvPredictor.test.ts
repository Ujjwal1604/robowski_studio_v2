import { describe, it, expect, beforeAll } from 'vitest';
import {
  calibrateEpsilonScaleFromMeasured,
  compareMeasuredToPredictedWell,
  getSolventUvCutoff,
  isLikelyBlankSpectrumName,
  matchMeasuredDatasetToPlate,
  parseDilutionFactorFromName,
  parseWellContainerIdFromName,
  predictMoleculeUvProfile,
  predictWellReactions,
  predictWellUv,
  predictPlateUv,
  preprocessMeasuredForMatch,
  resolvePlateWellSpectra,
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

    // Applying the calibrated epsilonScale makes predicted neat absorbance match 10 * 0.75 = 7.5 AU.
    // The window is stated here rather than left to the default, so this stays a test of the
    // calibration and not of whatever target range the app happens to ship with.
    const recalibrated = predictWellUv(rdkit, state, row, 0, rxnPred, {
      pathlengthCm: 0.1,
      conversionFraction: 0.5,
      dilutionBasis: 'diagnostic',
      epsilonScale: cal!.scale,
      targetMinAu: 0.3,
      targetMaxAu: 0.7,
    });
    expect(recalibrated.sizingRefAu).toBeCloseTo(7.5, 0);
    // 7.5 AU into a 0.3-0.7 window is a 15x dilution, landing at 0.50 AU.
    expect(recalibrated.recommendedDilution).toBe(15);
    expect(recalibrated.projectedAbsAfterDilution).toBeGreaterThanOrEqual(0.3);
    expect(recalibrated.projectedAbsAfterDilution).toBeLessThanOrEqual(0.7);
  });

  it('quantitatively matches experimental spectra against predicted mixtures (scale-invariant conversion fit, reactant match, divergent peak, and plate auto-match)', () => {
    const base = exampleState();
    const state: RunState = {
      ...base,
      reactionSolvent: 'MeCN',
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
    const well = predictWellUv(rdkit, state, row, 0, rxnPred, { pathlengthCm: 0.1 });

    // 1. Synthetic experimental spectrum at 75% conversion measured at 10x dilution (scale-invariance test)
    const exp75Dil10 = UV_PRED_WAVELENGTHS.map(
      (_, i) => (0.25 * well.reactantAbs[i] + 0.75 * well.productMixAbs[i]) / 10
    );
    const match75 = compareMeasuredToPredictedWell(well, UV_PRED_WAVELENGTHS, exp75Dil10, {
      conversionFraction: 0.75,
      spectrumId: 's1',
      spectrumName: 'Well_A1_10x',
    });
    expect(match75).not.toBeNull();
    expect(match75!.cosinePct).toBeGreaterThan(99);
    expect(match75!.rSquared).toBeGreaterThan(0.98);
    expect(match75!.nRmsePct).toBeLessThan(2);
    expect(Math.abs(match75!.bestFitConversionPct - 75)).toBeLessThanOrEqual(4);
    expect(match75!.deltaLambdaNm).toBe(0);
    expect(match75!.verdict).toBe('product-match');

    // 2. Unreacted starting-material spectrum (0% conversion)
    const exp0 = UV_PRED_WAVELENGTHS.map((_, i) => well.reactantAbs[i] / 10);
    const match0 = compareMeasuredToPredictedWell(well, UV_PRED_WAVELENGTHS, exp0, {
      conversionFraction: 0.5,
      spectrumId: 's2',
      spectrumName: 'Well_A1_t0',
    });
    expect(match0).not.toBeNull();
    expect(match0!.bestFitConversionPct).toBeLessThanOrEqual(6);
    expect(match0!.reactantCosinePct).toBeGreaterThan(99);
    expect(match0!.verdict).toBe('reactant-match');

    // 3. Unpredicted visible chromophore band at 520 nm -> divergent
    const expDivergent = UV_PRED_WAVELENGTHS.map((wl) => 0.8 * Math.exp(-0.5 * Math.pow((wl - 520) / 22, 2)));
    const matchDiv = compareMeasuredToPredictedWell(well, UV_PRED_WAVELENGTHS, expDivergent, {
      conversionFraction: 0.5,
      spectrumId: 's3',
      spectrumName: 'Well_A1_side',
    });
    expect(matchDiv).not.toBeNull();
    expect(matchDiv!.verdict).toBe('divergent');
    expect(matchDiv!.measuredPeakWlNm).toBe(520);
    expect(Math.abs(matchDiv!.deltaLambdaNm!)).toBeGreaterThan(100);

    // 4. Plate-wide auto-matching by well label (A1)
    const mockRun = { rows: [row], plates: 1, totalConditions: 1 } as unknown as RunResult;
    const plateUv = predictPlateUv(rdkit, state, mockRun, 0, { 0: rxnPred }, { pathlengthCm: 0.1 });
    const plateMatch = matchMeasuredDatasetToPlate(
      plateUv,
      UV_PRED_WAVELENGTHS,
      [{ id: 's1', name: 'Plate1_A1_10x', values: exp75Dil10 }],
      { conversionFraction: 0.5 }
    );
    expect(plateMatch.matchedCount).toBe(1);
    expect(plateMatch.productMatchCount).toBe(1);
    expect(plateMatch.meanBestCosinePct).toBeGreaterThan(99);
    expect(plateMatch.byContainerId[0].bestFitConversionPct).toBeGreaterThanOrEqual(70);

    // 5. A real 75% spectrum resolves conversion; the sweep has to actually move to claim that.
    expect(match75!.conversionResolvable).toBe(true);
    expect(match75!.conversionSpreadPct).toBeGreaterThanOrEqual(2);
  });

  it('reads the dilution out of a sample name, and only when it is really there', () => {
    expect(parseDilutionFactorFromName('A1x10')).toBe(10);
    expect(parseDilutionFactorFromName('Well_B3dil25')).toBe(25);
    expect(parseDilutionFactorFromName('Rxn_10x')).toBe(10);
    expect(parseDilutionFactorFromName('C4 1:50')).toBe(50);
    expect(parseDilutionFactorFromName('D2_20-fold')).toBe(20);
    // Things that are not dilutions. A well label carries digits of its own, and 'x' inside a
    // word is a letter, not a multiplier.
    expect(parseDilutionFactorFromName('A1')).toBeNull();
    expect(parseDilutionFactorFromName('A10')).toBeNull();
    expect(parseDilutionFactorFromName('max20')).toBeNull();
    expect(parseDilutionFactorFromName('Sample_280nm')).toBeNull();
    expect(parseDilutionFactorFromName('')).toBeNull();
  });

  it('scores the size of a spectrum as well as its shape, and undoes the dilution first', () => {
    // A shape-only match cannot tell a correctly predicted well from one read ten times too
    // dilute: the fit stretches the predicted curve to fit whatever it is given. The magnitude
    // ratio is that stretch, reported instead of swallowed.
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
    const well = predictWellUv(rdkit, state, row, 0, rxnPred, { pathlengthCm: 0.1 });

    const neat = UV_PRED_WAVELENGTHS.map(
      (_, i) => 0.25 * well.reactantAbs[i] + 0.75 * well.productMixAbs[i]
    );
    const readAt10x = neat.map((v) => v / 10);

    const told = compareMeasuredToPredictedWell(well, UV_PRED_WAVELENGTHS, readAt10x, {
      conversionFraction: 0.75,
      measuredDilution: 10,
      spectrumName: 'A1',
    })!;
    const notTold = compareMeasuredToPredictedWell(well, UV_PRED_WAVELENGTHS, readAt10x, {
      conversionFraction: 0.75,
      spectrumName: 'A1',
    })!;

    // Told the dilution, the forecast is right about the size too.
    expect(told.measuredDilution).toBe(10);
    expect(told.magnitudeRatio).toBeCloseTo(1, 2);
    expect(told.magnitudeVerdict).toBe('on-scale');

    // Not told, the same curve is a tenth of what was predicted - and says so.
    expect(notTold.magnitudeRatio).toBeCloseTo(0.1, 2);
    expect(notTold.magnitudeVerdict).toBe('weaker');
    expect(notTold.verdictExplanation).toContain('10.0x weaker');

    // The shape score is the same either way, which is exactly why it cannot be the whole answer.
    expect(notTold.cosinePct).toBeCloseTo(told.cosinePct, 3);
    expect(notTold.verdict).toBe(told.verdict);

    // Three times too concentrated reads the other way.
    const tooStrong = compareMeasuredToPredictedWell(
      well,
      UV_PRED_WAVELENGTHS,
      neat.map((v) => v * 3),
      { conversionFraction: 0.75, spectrumName: 'A1' }
    )!;
    expect(tooStrong.magnitudeRatio).toBeCloseTo(3, 1);
    expect(tooStrong.magnitudeVerdict).toBe('stronger');

    // Weak signal is judged on what the detector saw, not on the number after scaling up.
    const noise = compareMeasuredToPredictedWell(
      well,
      UV_PRED_WAVELENGTHS,
      neat.map((v) => v / 5000),
      { conversionFraction: 0.75, measuredDilution: 5000, spectrumName: 'A1' }
    )!;
    expect(noise.verdict).toBe('weak-signal');
  });

  it('gives each well the dilution written in its own name, and lets one be overridden', () => {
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
    const mockRun = { rows: [row], plates: 1, totalConditions: 1 } as unknown as RunResult;
    const plateUv = predictPlateUv(rdkit, state, mockRun, 0, { 0: rxnPred }, { pathlengthCm: 0.1 });
    const well = plateUv.wells[0];
    const readAt10x = UV_PRED_WAVELENGTHS.map(
      (_, i) => (0.25 * well.reactantAbs[i] + 0.75 * well.productMixAbs[i]) / 10
    );

    const named = matchMeasuredDatasetToPlate(
      plateUv,
      UV_PRED_WAVELENGTHS,
      [{ id: 's1', name: 'A1x10', values: readAt10x }],
      { conversionFraction: 0.75 }
    );
    expect(named.dilutionByContainerId[0]).toBe(10);
    expect(named.byContainerId[0].magnitudeVerdict).toBe('on-scale');
    expect(named.magnitudeOffCount).toBe(0);

    // The same file with the dilution left out of the name is ten times too weak, and is counted.
    const unnamed = matchMeasuredDatasetToPlate(
      plateUv,
      UV_PRED_WAVELENGTHS,
      [{ id: 's1', name: 'A1', values: readAt10x }],
      { conversionFraction: 0.75 }
    );
    expect(unnamed.dilutionByContainerId[0]).toBe(1);
    expect(unnamed.byContainerId[0].magnitudeVerdict).toBe('weaker');
    expect(unnamed.magnitudeOffCount).toBe(1);

    // Typed in by hand, it lands back on scale without renaming the file.
    const overridden = matchMeasuredDatasetToPlate(
      plateUv,
      UV_PRED_WAVELENGTHS,
      [{ id: 's1', name: 'A1', values: readAt10x }],
      { conversionFraction: 0.75, dilutionByContainerId: { 0: 10 } }
    );
    expect(overridden.dilutionByContainerId[0]).toBe(10);
    expect(overridden.byContainerId[0].magnitudeVerdict).toBe('on-scale');
  });

  it('refuses to name a conversion when reactants and product absorb alike', () => {
    // A well whose predicted curve barely changes as the reaction runs: the only thing separating
    // 0% from 100% is a touch of noise. The objective mixes cosine with R², so it will still crown
    // some conversion - the point is that the result must not present that winner as an answer.
    const flatWell = {
      wellIndex: 0,
      wellLabel: 'A1',
      hasReactionPrediction: true,
      diagnosticCue: 'none',
      solvent: { solvent: 'DMSO', cutoffNm: 268 },
      reactantAbs: UV_PRED_WAVELENGTHS.map((wl) => Math.exp(-0.5 * Math.pow((wl - 320) / 30, 2))),
      productMixAbs: UV_PRED_WAVELENGTHS.map(
        (wl) => 1.001 * Math.exp(-0.5 * Math.pow((wl - 320.2) / 30 , 2))
      ),
    } as unknown as Parameters<typeof compareMeasuredToPredictedWell>[0];

    const measured = UV_PRED_WAVELENGTHS.map((wl) => 0.5 * Math.exp(-0.5 * Math.pow((wl - 320) / 30, 2)));
    const m = compareMeasuredToPredictedWell(flatWell, UV_PRED_WAVELENGTHS, measured, {
      conversionFraction: 0.5,
      spectrumId: 'flat',
      spectrumName: 'Flat',
    });

    expect(m).not.toBeNull();
    expect(m!.conversionSpreadPct).toBeLessThan(2);
    expect(m!.conversionResolvable).toBe(false);
  });

  it('matches real-world NanoDrop sample names (zero-padded, glued, numeric vials, by-order with SKIP wells) and applies blank/baseline preprocessing', () => {
    // 1. Flexible well-label parser
    expect(parseWellContainerIdFromName('A1')).toBe(0);
    expect(parseWellContainerIdFromName('A01')).toBe(0);
    expect(parseWellContainerIdFromName('WellA1')).toBe(0);
    expect(parseWellContainerIdFromName('P1-B03')).toBe(9 + 2); // B3 = 11
    expect(parseWellContainerIdFromName('C4dil10')).toBe(18 + 3); // C4 = 21
    expect(parseWellContainerIdFromName('A2x10')).toBe(1);
    expect(parseWellContainerIdFromName('R2C5')).toBe(9 + 4); // B5 = 13
    expect(parseWellContainerIdFromName('Blank_DMSO')).toBeNull();
    expect(parseWellContainerIdFromName('D2O')).toBeNull();
    expect(parseWellContainerIdFromName('C2H5OH')).toBeNull();
    expect(parseWellContainerIdFromName('A10')).toBeNull();
    expect(isLikelyBlankSpectrumName('Blank_DMSO')).toBe(true);

    // Build a 3-well plate where A1 (cid=0) is SKIP and A2 (cid=1), A3 (cid=2) are active
    const base = exampleState();
    const state: RunState = {
      ...base,
      reactionSolvent: 'MeCN',
      reagents: [
        { ...base.reagents[0], code: 'A', name: 'Benzaldehyde', smiles: 'O=Cc1ccccc1' },
        { ...base.reagents[1], code: 'B', name: 'Aniline', smiles: 'Nc1ccccc1' },
      ],
    };
    const mkRow = (cid: number, excluded = false): RunRow => ({
      global_index: cid,
      plate_number: 0,
      container_id: cid,
      excluded,
      solvent_volume: 500,
      total_volume: 700,
      recipe: [
        { code: 'A', name: 'Benzaldehyde', target_concentration: 50, transfer_volume: 100, equivalence: 1 },
        { code: 'B', name: 'Aniline', target_concentration: 50, transfer_volume: 100, equivalence: 1 },
      ],
    });
    const rows = [mkRow(0, true), mkRow(1, false), mkRow(2, false)];
    const ext = extractWellForPrediction(state, rows[1]);
    const rxnPred = predictWellReactions(rdkit, ext.substrates, ext.condition);
    const mockRun = { rows, plates: 1, totalConditions: 2 } as unknown as RunResult;
    const plateUv = predictPlateUv(rdkit, state, mockRun, 0, { 1: rxnPred, 2: rxnPred }, { pathlengthCm: 0.1 });

    const wellA2 = plateUv.wells[1];
    const cleanExp75 = UV_PRED_WAVELENGTHS.map(
      (_, i) => (0.25 * wellA2.reactantAbs[i] + 0.75 * wellA2.productMixAbs[i]) / 10
    );
    const blankCurve = UV_PRED_WAVELENGTHS.map((wl) => (wl < 250 ? 0.35 : 0.04));
    // Add blank + 0.18 AU pedestal baseline drift to simulate raw un-blanked NanoDrop XML
    const driftedRawExp = cleanExp75.map((v, i) => v + blankCurve[i] + 0.18);

    // 2. Preprocess blank + 650-720 nm baseline zeroing recovers the clean spectrum
    const cleaned = preprocessMeasuredForMatch(UV_PRED_WAVELENGTHS, driftedRawExp, {
      blankValues: blankCurve,
      zeroBaseline: true,
    });
    expect(cleaned[cleaned.length - 1]).toBeCloseTo(0, 3);
    const peakIdx = UV_PRED_WAVELENGTHS.findIndex((wl) => wl === wellA2.diagnosticWlNm);
    if (peakIdx >= 0) {
      expect(cleaned[peakIdx]).toBeCloseTo(cleanExp75[peakIdx], 2);
    }

    // 3. Auto mode matches zero-padded & glued names (A02, A3dil10) and skips Blank
    const byName = resolvePlateWellSpectra(plateUv.wells, [
      { id: 'b0', name: 'DMSO_Blank', values: blankCurve },
      { id: 's1', name: 'A02', values: driftedRawExp },
      { id: 's2', name: 'A3dil10', values: driftedRawExp },
    ]);
    expect(byName[0]).toBeUndefined(); // A1 is SKIP
    expect(byName[1]).toBe('s1');
    expect(byName[2]).toBe('s2');

    // 4. Auto mode matches 0-based numeric vial names (vial_0 -> SKIP A1, vial_1 -> A2, vial_2 -> A3)
    const byZeroVial = resolvePlateWellSpectra(plateUv.wells, [
      { id: 'v0', name: 'vial_0', values: cleanExp75 },
      { id: 'v1', name: 'vial_1', values: cleanExp75 },
      { id: 'v2', name: 'vial_2', values: cleanExp75 },
    ]);
    expect(byZeroVial[0]).toBeUndefined();
    expect(byZeroVial[1]).toBe('v1');
    expect(byZeroVial[2]).toBe('v2');

    // 5. Auto mode matches 1-based Sample numbering (Sample 2 -> cid 1 = A2)
    const byOneSample = resolvePlateWellSpectra(plateUv.wells, [
      { id: 'n1', name: 'Sample 1', values: cleanExp75 },
      { id: 'n2', name: 'Sample 2', values: cleanExp75 },
      { id: 'n3', name: 'Sample 3', values: cleanExp75 },
    ]);
    expect(byOneSample[1]).toBe('n2');
    expect(byOneSample[2]).toBe('n3');

    // 6. Match-by-Order pairs arbitrary non-blank names sequentially onto active wells (skipping A1)
    const orderMatch = matchMeasuredDatasetToPlate(
      plateUv,
      UV_PRED_WAVELENGTHS,
      [
        { id: 'b0', name: 'Solvent_Blank', values: blankCurve },
        { id: 'x1', name: 'my_custom_run_alpha', values: driftedRawExp },
        { id: 'x2', name: 'my_custom_run_beta', values: driftedRawExp },
      ],
      {
        conversionFraction: 0.75,
        mappingMode: 'order',
        blankId: 'b0',
        zeroBaseline: true,
      }
    );
    expect(orderMatch.assignedSpectrumIdByContainerId[1]).toBe('x1');
    expect(orderMatch.assignedSpectrumIdByContainerId[2]).toBe('x2');
    expect(orderMatch.matchedCount).toBe(2);
    expect(orderMatch.byContainerId[1].cosinePct).toBeGreaterThan(99);
    expect(orderMatch.byContainerId[1].verdict).toBe('product-match');

    // 7. Manual per-well override takes precedence
    const manualAssigned = resolvePlateWellSpectra(
      plateUv.wells,
      [
        { id: 'x1', name: 'custom_one', values: cleanExp75 },
        { id: 'x2', name: 'custom_two', values: cleanExp75 },
      ],
      { mappingMode: 'auto', manualByContainerId: { 1: 'x2' } }
    );
    expect(manualAssigned[1]).toBe('x2');
  });

  it('sizes predicted product on the reagents it is built from, so a catalyst no longer shrinks it', () => {
    const base = exampleState();
    const state: RunState = {
      ...base,
      reactionSolvent: 'Ethanol',
      reagents: [
        { ...base.reagents[0], code: 'A', name: 'Benzaldehyde', smiles: 'O=Cc1ccccc1' },
        { ...base.reagents[1], code: 'B', name: 'Aniline', smiles: 'Nc1ccccc1' },
        { ...base.reagents[2], code: 'C', name: 'Proline', smiles: 'OC(=O)C1CCCN1' },
      ],
    };

    const mkRow = (concByCode: Record<string, number>): RunRow =>
      ({
        global_index: 0,
        plate_number: 0,
        container_id: 0,
        solvent_volume: 500,
        total_volume: 700,
        recipe: Object.entries(concByCode)
          .filter(([, mm]) => mm > 0)
          .map(([code, mm]) => ({
            code,
            name: state.reagents.find((r) => r.code === code)!.name,
            target_concentration: mm,
            transfer_volume: 50,
          })),
      }) as unknown as RunRow;

    const uvFor = (row: RunRow, mutate?: (pred: any) => any) => {
      const ext = extractWellForPrediction(state, row);
      const raw = predictWellReactions(rdkit, ext.substrates, ext.condition);
      return predictWellUv(rdkit, state, row, 0, mutate ? mutate(raw) : raw, { pathlengthCm: 1.0 });
    };

    // Benzaldehyde + aniline, both at 50 mM, condense to ~50 mM of one imine
    const plain = uvFor(mkRow({ A: 50, B: 50 }));
    const imine = plain.species.find((s) => s.role === 'product');
    expect(imine).toBeTruthy();
    expect(imine!.concMm).toBeCloseTo(50, 1);

    // A 5 mM catalyst is consumed by nothing, so it must not cap the imine (or the dilution) at 5 mM
    const withCatalyst = uvFor(mkRow({ A: 50, B: 50, C: 5 }));
    const catalystImine = withCatalyst.species.find(
      (s) => s.role === 'product' && s.smiles === imine!.smiles
    );
    expect(catalystImine).toBeTruthy();
    expect(catalystImine!.concMm).toBeCloseTo(imine!.concMm, 1);
    expect(withCatalyst.recommendedDilution).toBe(plain.recommendedDilution);
    // ...and the catalyst itself is still in the well, unconsumed
    expect(withCatalyst.species.find((s) => s.code === 'C')!.concMm).toBe(5);

    // The imine is still capped by a reagent it IS built from
    const halfAldehyde = uvFor(mkRow({ A: 25, B: 50 }));
    const cappedImine = halfAldehyde.species.find(
      (s) => s.role === 'product' && s.smiles === imine!.smiles
    )!;
    expect(cappedImine.concMm).toBeLessThanOrEqual(25.01);
    expect(cappedImine.concMm).toBeLessThan(imine!.concMm);

    // Excess aniline is not consumed, so it still absorbs in the 100% conversion mixture.
    // Read it on aniline's own B-band at 280 nm, where 50 mM of leftover at ε 1430 is worth
    // about 70 AU over the stoichiometric case.
    const excessAniline = uvFor(mkRow({ A: 50, B: 100 }));
    const anilineBandIdx = UV_PRED_WAVELENGTHS.indexOf(280);
    expect(excessAniline.productMixAbs[anilineBandIdx]).toBeGreaterThan(
      plain.productMixAbs[anilineBandIdx] + 40
    );

    // Results that carry no `inventory` have no stoichiometry to go on and keep the old whole-well limit
    const noInventory = uvFor(mkRow({ A: 50, B: 50, C: 5 }), (pred) => ({
      ...pred,
      species: pred.species.map((s: any) => ({ ...s, inventory: undefined })),
    }));
    const fallbackImine = noInventory.species.find(
      (s) => s.role === 'product' && s.smiles === imine!.smiles
    )!;
    expect(fallbackImine.concMm).toBeCloseTo(5, 1);
  });
});

