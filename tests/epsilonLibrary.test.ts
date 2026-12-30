import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import {
  predictMoleculeUvProfile,
  applyMeasuredEpsilon,
  canonicalSmiles,
  clearMeasuredEpsilon,
  findMeasuredEpsilon,
  listMeasuredEpsilon,
  removeMeasuredEpsilon,
  upsertMeasuredEpsilon,
  predictPlateUv,
  BAND_MATCH_WINDOW_NM,
  type MeasuredEpsilonEntry,
} from '../src/engine/predictor';
import { buildSampleListPlate } from '../src/engine/predictor/sampleList';

let rdkit: any;

beforeAll(async () => {
  const mod: any = await import('@rdkit/rdkit');
  const initFn = mod.default || mod;
  rdkit = await initFn();
});

afterEach(() => {
  clearMeasuredEpsilon();
});

const entry = (over: Partial<MeasuredEpsilonEntry> = {}): MeasuredEpsilonEntry => ({
  smiles: 'O=Cc1ccccc1',
  name: 'Benzaldehyde',
  solvent: 'DMSO',
  source: 'NanoDrop',
  bands: [{ lambdaNm: 249, epsilon: 20000 }],
  updatedAt: Date.now(),
  ...over,
});

const band = (lambdaMaxNm: number, epsilonMax: number) => ({
  lambdaMaxNm,
  epsilonMax,
  fwhmNm: 30,
  transition: 'pi-pi*',
  label: 'Predicted',
});

describe('Matching a measured band to a predicted one', () => {
  it('replaces the predicted band when the two are the same band', () => {
    const out = applyMeasuredEpsilon([band(248, 13000)], entry());
    expect(out.applied).toBe(true);
    expect(out.bands).toHaveLength(1);
    expect(out.bands[0].lambdaMaxNm).toBe(249);
    expect(out.bands[0].epsilonMax).toBe(20000);
  });

  it('keeps the width and assignment of the band it replaced', () => {
    const predicted = { ...band(248, 13000), fwhmNm: 41, transition: 'n-pi*' };
    const out = applyMeasuredEpsilon([predicted], entry());
    expect(out.bands[0].fwhmNm).toBe(41);
    expect(out.bands[0].transition).toBe('n-pi*');
  });

  it('adds a band the model missed rather than moving a distant one onto it', () => {
    // Anthranilic acid: the model has a 65-epsilon n->pi* at 325 and a strong pi->pi* at 243. The
    // real charge-transfer band is ~4,400 at 335, which is 10 nm from the first and 92 from the
    // second. Only the near one may be touched.
    const out = applyMeasuredEpsilon(
      [band(243, 15400), band(278, 1600), band(325, 65)],
      entry({ bands: [{ lambdaNm: 335, epsilon: 4388 }] })
    );
    expect(out.bands.map((b) => b.lambdaMaxNm)).toEqual([243, 278, 335]);
    expect(out.bands.find((b) => b.lambdaMaxNm === 243)!.epsilonMax).toBe(15400);
    expect(out.bands.find((b) => b.lambdaMaxNm === 335)!.epsilonMax).toBe(4388);
  });

  it('leaves predicted bands the measurement says nothing about', () => {
    const out = applyMeasuredEpsilon([band(248, 13000), band(400, 90)], entry());
    expect(out.bands).toHaveLength(2);
    expect(out.bands.find((b) => b.lambdaMaxNm === 400)!.epsilonMax).toBe(90);
  });

  it('adds a measured band that falls just outside the match window', () => {
    const gap = BAND_MATCH_WINDOW_NM + 1;
    const out = applyMeasuredEpsilon(
      [band(250, 13000)],
      entry({ bands: [{ lambdaNm: 250 + gap, epsilon: 900 }] })
    );
    expect(out.bands).toHaveLength(2);
  });

  it('takes the nearest predicted band when two are in range', () => {
    const out = applyMeasuredEpsilon(
      [band(244, 5000), band(252, 9000)],
      entry({ bands: [{ lambdaNm: 251, epsilon: 30000 }] })
    );
    expect(out.bands.find((b) => b.epsilonMax === 30000)!.lambdaMaxNm).toBe(251);
    expect(out.bands.find((b) => b.lambdaMaxNm === 244)!.epsilonMax).toBe(5000);
  });

  it('does nothing at all without an entry', () => {
    const out = applyMeasuredEpsilon([band(248, 13000)], null);
    expect(out.applied).toBe(false);
    expect(out.notes).toEqual([]);
    expect(out.bands[0].epsilonMax).toBe(13000);
  });

  it('says in the notes what it replaced, so an override never looks predicted', () => {
    const out = applyMeasuredEpsilon([band(248, 13000)], entry());
    expect(out.notes.join(' ')).toMatch(/13,000/);
    expect(out.notes.join(' ')).toMatch(/20,000/);
    expect(out.notes.join(' ')).toMatch(/NanoDrop/);
  });

  it('flags a solvent mismatch instead of silently discarding the value', () => {
    const out = applyMeasuredEpsilon([band(248, 13000)], entry({ solvent: 'hexane' }), {
      solvent: 'DMSO',
    });
    expect(out.applied).toBe(true);
    expect(out.bands[0].epsilonMax).toBe(20000);
    expect(out.notes.join(' ')).toMatch(/hexane/);
    expect(out.notes.join(' ')).toMatch(/DMSO/);
  });
});

describe('The library, keyed by structure', () => {
  it('finds an entry written with a different but equivalent SMILES', () => {
    upsertMeasuredEpsilon(entry({ smiles: 'OCC', name: 'Ethanol' }), rdkit);
    expect(findMeasuredEpsilon('CCO', rdkit)).not.toBeNull();
    expect(findMeasuredEpsilon('OCC', rdkit)).not.toBeNull();
  });

  it('finds an entry by exact text even with no RDKit to canonicalise with', () => {
    upsertMeasuredEpsilon(entry({ smiles: 'CCO' }));
    expect(findMeasuredEpsilon('CCO')).not.toBeNull();
  });

  it('replaces rather than duplicates when the same structure is entered again', () => {
    upsertMeasuredEpsilon(entry({ smiles: 'CCO', bands: [{ lambdaNm: 210, epsilon: 100 }] }), rdkit);
    upsertMeasuredEpsilon(entry({ smiles: 'OCC', bands: [{ lambdaNm: 210, epsilon: 250 }] }), rdkit);
    expect(listMeasuredEpsilon()).toHaveLength(1);
    expect(findMeasuredEpsilon('CCO', rdkit)!.bands[0].epsilon).toBe(250);
  });

  it('removes an entry found under either spelling', () => {
    upsertMeasuredEpsilon(entry({ smiles: 'CCO' }), rdkit);
    removeMeasuredEpsilon('OCC', rdkit);
    expect(listMeasuredEpsilon()).toHaveLength(0);
  });

  it('refuses an entry with no usable band rather than storing an empty override', () => {
    upsertMeasuredEpsilon(entry({ bands: [] }), rdkit);
    upsertMeasuredEpsilon(entry({ smiles: 'c1ccccc1', bands: [{ lambdaNm: 5, epsilon: 10 }] }), rdkit);
    expect(listMeasuredEpsilon()).toHaveLength(0);
  });

  it('canonicalises to one key, and leaves a bad SMILES as typed', () => {
    expect(canonicalSmiles(rdkit, 'OCC')).toBe(canonicalSmiles(rdkit, 'CCO'));
    expect(canonicalSmiles(rdkit, 'not a molecule')).toBe('not a molecule');
  });
});

describe('A measured epsilon reaching the prediction', () => {
  it('moves the predicted profile onto the measured value', () => {
    const before = predictMoleculeUvProfile(rdkit, 'O=Cc1ccccc1', { solvent: 'DMSO' });
    expect(before.isEmpirical).toBe(true);
    const predictedEps = before.primaryEpsilon;

    upsertMeasuredEpsilon(entry({ bands: [{ lambdaNm: 249, epsilon: 20000 }] }), rdkit);

    const after = predictMoleculeUvProfile(rdkit, 'O=Cc1ccccc1', { solvent: 'DMSO' });
    expect(after.primaryEpsilon).not.toBe(predictedEps);
    expect(after.bands.find((b) => b.lambdaMaxNm === 249)!.epsilonMax).toBe(20000);
  });

  it('stops calling the profile empirical once a real number backs it', () => {
    upsertMeasuredEpsilon(entry(), rdkit);
    const after = predictMoleculeUvProfile(rdkit, 'O=Cc1ccccc1', { solvent: 'DMSO' });
    expect(after.isEmpirical).toBe(false);
  });

  it('leaves every other compound alone', () => {
    const otherBefore = predictMoleculeUvProfile(rdkit, 'c1ccc2ncccc2c1', { solvent: 'DMSO' });
    upsertMeasuredEpsilon(entry(), rdkit);
    const otherAfter = predictMoleculeUvProfile(rdkit, 'c1ccc2ncccc2c1', { solvent: 'DMSO' });
    expect(otherAfter.primaryEpsilon).toBe(otherBefore.primaryEpsilon);
    expect(otherAfter.isEmpirical).toBe(true);
  });

  it('is not defeated by the profile cache', () => {
    // The profile for this molecule is already cached by the assertions above, so an entry added
    // now has to invalidate it. Without the library revision in the cache key it would not.
    predictMoleculeUvProfile(rdkit, 'O=Cc1ccccc1', { solvent: 'DMSO' });
    upsertMeasuredEpsilon(entry({ bands: [{ lambdaNm: 249, epsilon: 44444 }] }), rdkit);
    const after = predictMoleculeUvProfile(rdkit, 'O=Cc1ccccc1', { solvent: 'DMSO' });
    expect(after.bands.find((b) => b.lambdaMaxNm === 249)!.epsilonMax).toBe(44444);
  });

  it('is left alone by the global ε scale, while everything else is scaled', () => {
    // The scale is a correction for class averages. Applying it on top of a measured number would
    // correct a value that has nothing to correct, so a measured species has to opt out.
    const rows = [
      {
        row: { name: 'Benzaldehyde', cas: '', smiles: 'O=Cc1ccccc1', concentrationMm: 10, raw: '', line: 1 },
        smiles: 'O=Cc1ccccc1',
        source: 'pasted' as const,
      },
      {
        row: { name: 'Quinoline', cas: '', smiles: 'c1ccc2ncccc2c1', concentrationMm: 10, raw: '', line: 2 },
        smiles: 'c1ccc2ncccc2c1',
        source: 'pasted' as const,
      },
    ];
    const built = buildSampleListPlate(rows, { solvent: 'ethanol' });
    const peakOf = (wellIdx: number, scale: number) => {
      const plate = predictPlateUv(rdkit, built.state, built.run, 0, new Map(), {
        pathlengthCm: 1,
        epsilonScale: scale,
      });
      return Math.max(...plate.wells[wellIdx].species[0].epsilonSpectrum);
    };

    upsertMeasuredEpsilon(entry({ solvent: 'ethanol' }), rdkit);

    // Benzaldehyde has a measured epsilon; quinoline does not.
    expect(peakOf(0, 2)).toBeCloseTo(peakOf(0, 1), 5);
    expect(peakOf(1, 2)).toBeCloseTo(peakOf(1, 1) * 2, 5);
  });

  it('goes back to the predicted value when the entry is removed', () => {
    const before = predictMoleculeUvProfile(rdkit, 'O=Cc1ccccc1', { solvent: 'DMSO' });
    upsertMeasuredEpsilon(entry(), rdkit);
    removeMeasuredEpsilon('O=Cc1ccccc1', rdkit);
    const after = predictMoleculeUvProfile(rdkit, 'O=Cc1ccccc1', { solvent: 'DMSO' });
    expect(after.primaryEpsilon).toBe(before.primaryEpsilon);
    expect(after.isEmpirical).toBe(true);
  });
});
